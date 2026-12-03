import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { redactSecretText, resolveDataDir } from "../config/store.js";
import type { RunSummary, ToolPolicy, WorkerRunResult, WorkerSession } from "../types.js";

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_RUN_FILES = 150;
const MAX_INDEX_ENTRIES = MAX_RUN_FILES;
const MAX_SESSION_FILES = 100;
const RENAME_RETRY_DELAYS_MS = [25, 60, 120];

export interface SessionIndexEntry {
  sessionId: string;
  model: string;
  cwd: string;
  policy: ToolPolicy;
  createdAt: string;
  updatedAt: string;
  runIds: string[];
  messageCount: number;
}

/** Per-path serialization queue for index.json updates */
const indexQueues = new Map<string, Promise<unknown>>();

function enqueueIndexOp<T>(queueKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = indexQueues.get(queueKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  indexQueues.set(queueKey, next);
  next.finally(() => {
    if (indexQueues.get(queueKey) === next) {
      indexQueues.delete(queueKey);
    }
  });
  return next;
}

export function generateRunId(): string {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString("hex");
  return `run_${ts}_${rand}`;
}

export function generateSessionId(): string {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString("hex");
  return `sess_${ts}_${rand}`;
}

export function assertValidStorageId(id: string, kind: "sessionId" | "runId"): string {
  const trimmed = id?.trim();
  if (!trimmed || !SAFE_ID_RE.test(trimmed) || trimmed === "." || trimmed === "..") {
    throw new Error(
      `Invalid ${kind} "${id}". Expected 1-128 characters matching [A-Za-z0-9._-].`,
    );
  }
  return trimmed;
}

function getSessionsDir(dataDir?: string): string {
  return path.join(resolveDataDir(dataDir), "sessions");
}

function getSessionsIndexPath(dataDir?: string): string {
  return path.join(getSessionsDir(dataDir), "index.json");
}

function getRunsDir(dataDir?: string): string {
  return path.join(resolveDataDir(dataDir), "runs");
}

function getRunsIndexPath(dataDir?: string): string {
  return path.join(getRunsDir(dataDir), "index.json");
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const suffix = `${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = `${filePath}.${suffix}`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  await fs.writeFile(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
  let lastErr: unknown;
  for (let attempt = 0; attempt < RENAME_RETRY_DELAYS_MS.length; attempt++) {
    try {
      await fs.rename(tmpPath, filePath);
      return;
    } catch (err: unknown) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EPERM" && code !== "EACCES" && code !== "EEXIST") {
        await fs.unlink(tmpPath).catch(() => undefined);
        throw err;
      }
      await new Promise((r) => setTimeout(r, RENAME_RETRY_DELAYS_MS[attempt]));
    }
  }
  try {
    await fs.copyFile(tmpPath, filePath);
    await fs.unlink(tmpPath).catch(() => undefined);
  } catch {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw lastErr;
  }
}

function redactDeep<T>(value: T, secrets: Array<string | undefined>): T {
  if (typeof value === "string") {
    return redactSecretText(value, secrets) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, secrets)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeep(v, secrets);
    }
    return out as T;
  }
  return value;
}

export function toRunSummary(run: WorkerRunResult): RunSummary {
  return {
    runId: run.runId,
    sessionId: run.sessionId,
    model: run.model,
    modelId: run.modelId,
    protocol: run.protocol,
    engine: run.engine,
    cwd: run.cwd,
    task: run.task,
    label: run.label,
    status: run.status,
    summary: run.summary.length > 500 ? `${run.summary.slice(0, 500)}...` : run.summary,
    filesChanged: [...run.filesChanged],
    totalSteps: run.totalSteps,
    usage: { ...run.usage },
    ...(run.fallbacks && run.fallbacks.length > 0 ? { fallbacks: [...run.fallbacks] } : {}),
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    durationMs: run.durationMs,
  };
}

/**
 * Best-effort disk rotation so `runs/` and `sessions/` never grow unbounded.
 */
export async function pruneOldJsonFiles(
  dir: string,
  maxFiles: number,
  protectedNames: Set<string> = new Set(),
): Promise<number> {
  if (maxFiles <= 0) return 0;
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return 0;
  }
  const candidates = names.filter(
    (name) => name.endsWith(".json") && !protectedNames.has(name),
  );
  if (candidates.length + protectedNames.size <= maxFiles) {
    return 0;
  }

  const withMtime = await Promise.all(
    candidates.map(async (name) => {
      const fullPath = path.join(dir, name);
      const st = await fs.stat(fullPath).catch(() => undefined);
      return { name, fullPath, mtimeMs: st?.mtimeMs ?? 0 };
    }),
  );
  withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const keepCount = Math.max(0, maxFiles - protectedNames.size);
  const toDelete = withMtime.slice(keepCount);
  let removed = 0;
  for (const entry of toDelete) {
    try {
      await fs.unlink(entry.fullPath);
      removed++;
    } catch {
      // ignore concurrent delete
    }
  }
  return removed;
}

const MAX_PERSISTED_IMAGE_BASE64_CHARS = 256 * 1024;

export function trimOversizedImagesForDisk(session: WorkerSession): WorkerSession {
  return {
    ...session,
    messages: session.messages.map((msg) => {
      if (!msg.images || msg.images.length === 0) return msg;
      const keptImages = msg.images
        .map((img) => {
          const next = { ...img };
          if (next.base64 && next.base64.length > MAX_PERSISTED_IMAGE_BASE64_CHARS) {
            delete next.base64;
          }
          if (
            next.url &&
            next.url.startsWith("data:") &&
            next.url.length > MAX_PERSISTED_IMAGE_BASE64_CHARS
          ) {
            delete next.url;
          }
          return next;
        })
        .filter((img) => Boolean(img.base64 || img.url));

      if (keptImages.length === 0) {
        const { images: _dropped, ...rest } = msg;
        return rest;
      }
      return {
        ...msg,
        images: keptImages,
      };
    }),
  };
}

function toSessionIndexEntry(session: WorkerSession): SessionIndexEntry {
  return {
    sessionId: session.sessionId,
    model: session.model,
    cwd: session.cwd,
    policy: session.policy,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    runIds: [...session.runIds],
    messageCount: session.messages.length,
  };
}

async function rebuildSessionsIndex(dataDir?: string): Promise<SessionIndexEntry[]> {
  const dir = getSessionsDir(dataDir);
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return [];
    throw err;
  }

  const entries: SessionIndexEntry[] = [];
  for (const name of files) {
    if (!name.endsWith(".json") || name === "index.json") continue;
    try {
      const raw = await fs.readFile(path.join(dir, name), "utf8");
      const parsed = JSON.parse(raw) as WorkerSession;
      if (parsed && typeof parsed.sessionId === "string") {
        entries.push(
          toSessionIndexEntry({
            ...parsed,
            messages: Array.isArray(parsed.messages) ? parsed.messages : [],
            runIds: Array.isArray(parsed.runIds) ? parsed.runIds : [],
          }),
        );
      }
    } catch {
      // skip corrupt session entry
    }
  }
  entries.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  return entries.slice(0, MAX_SESSION_FILES);
}

async function readSessionsIndex(dataDir?: string): Promise<SessionIndexEntry[]> {
  const indexPath = getSessionsIndexPath(dataDir);
  try {
    const raw = await fs.readFile(indexPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed as SessionIndexEntry[];
    }
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      // rebuild below on parse/read issue
    }
  }
  return rebuildSessionsIndex(dataDir);
}

export async function saveSession(
  dataDir: string | undefined,
  session: WorkerSession,
  secrets: Array<string | undefined> = [],
): Promise<string> {
  const safeId = assertValidStorageId(session.sessionId, "sessionId");
  const resolved = resolveDataDir(dataDir);
  const sessionsDir = getSessionsDir(resolved);
  const filePath = path.join(sessionsDir, `${safeId}.json`);
  const compactedSession = trimOversizedImagesForDisk({
    ...session,
    sessionId: safeId,
  });
  const sanitized = redactDeep(compactedSession, secrets);
  await atomicWriteJson(filePath, sanitized);

  const indexEntry = toSessionIndexEntry(sanitized);
  await enqueueIndexOp(`sessions:${resolved}`, async () => {
    const existing = await readSessionsIndex(resolved);
    const filtered = existing.filter((item) => item.sessionId !== indexEntry.sessionId);
    const next = [indexEntry, ...filtered]
      .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))
      .slice(0, MAX_SESSION_FILES);
    await atomicWriteJson(getSessionsIndexPath(resolved), next);
    await pruneOldJsonFiles(
      sessionsDir,
      MAX_SESSION_FILES + 1,
      new Set(["index.json", `${safeId}.json`]),
    );
  });

  return filePath;
}

export async function loadSession(
  dataDir: string | undefined,
  sessionId: string,
): Promise<WorkerSession | undefined> {
  const safeId = assertValidStorageId(sessionId, "sessionId");
  const filePath = path.join(getSessionsDir(dataDir), `${safeId}.json`);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as WorkerSession;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.messages)) {
      return undefined;
    }
    return parsed;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

export async function listSessions(
  dataDir: string | undefined,
  limit = 50,
): Promise<WorkerSession[]> {
  const resolved = resolveDataDir(dataDir);
  const entries = await readSessionsIndex(resolved);
  return entries.slice(0, Math.max(1, limit)).map((entry) => ({
    sessionId: entry.sessionId,
    model: entry.model,
    cwd: entry.cwd,
    policy: entry.policy,
    messages: [],
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    runIds: Array.isArray(entry.runIds) ? [...entry.runIds] : [],
  }));
}

async function rebuildRunsIndex(dataDir?: string): Promise<RunSummary[]> {
  const dir = getRunsDir(dataDir);
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return [];
    throw err;
  }

  const summaries: RunSummary[] = [];
  for (const name of files) {
    if (!name.endsWith(".json") || name === "index.json") continue;
    try {
      const raw = await fs.readFile(path.join(dir, name), "utf8");
      const parsed = JSON.parse(raw) as WorkerRunResult;
      if (parsed && typeof parsed.runId === "string") {
        summaries.push(toRunSummary(parsed));
      }
    } catch {
      // ignore corrupt/partial file
    }
  }
  summaries.sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || ""));
  return summaries.slice(0, MAX_INDEX_ENTRIES);
}

async function readRunsIndex(dataDir?: string): Promise<RunSummary[]> {
  const indexPath = getRunsIndexPath(dataDir);
  try {
    const raw = await fs.readFile(indexPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed as RunSummary[];
    }
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      // rebuild below on parse/read issue
    }
  }
  return rebuildRunsIndex(dataDir);
}

export async function saveRun(
  dataDir: string | undefined,
  run: WorkerRunResult,
  secrets: Array<string | undefined> = [],
): Promise<string> {
  const safeId = assertValidStorageId(run.runId, "runId");
  const resolved = resolveDataDir(dataDir);
  const filePath = path.join(getRunsDir(resolved), `${safeId}.json`);
  const sanitized = redactDeep(
    {
      ...run,
      runId: safeId,
    },
    secrets,
  );
  await atomicWriteJson(filePath, sanitized);

  const summary = toRunSummary(sanitized);
  await enqueueIndexOp(`runs:${resolved}`, async () => {
    const existing = await readRunsIndex(resolved);
    const filtered = existing.filter((item) => item.runId !== summary.runId);
    const next = [summary, ...filtered]
      .sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || ""))
      .slice(0, MAX_INDEX_ENTRIES);
    await atomicWriteJson(getRunsIndexPath(resolved), next);
    await pruneOldJsonFiles(
      getRunsDir(resolved),
      MAX_RUN_FILES + 1,
      new Set(["index.json", `${safeId}.json`]),
    );
  });

  return filePath;
}

export async function listRuns(
  dataDir: string | undefined,
  limit = 50,
): Promise<RunSummary[]> {
  const resolved = resolveDataDir(dataDir);
  const entries = await readRunsIndex(resolved);
  return entries.slice(0, Math.max(1, limit));
}

export async function getRun(
  dataDir: string | undefined,
  runId: string,
): Promise<WorkerRunResult | undefined> {
  const safeId = assertValidStorageId(runId, "runId");
  const filePath = path.join(getRunsDir(dataDir), `${safeId}.json`);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as WorkerRunResult;
    if (!parsed || typeof parsed !== "object" || typeof parsed.runId !== "string") {
      return undefined;
    }
    return parsed;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}
