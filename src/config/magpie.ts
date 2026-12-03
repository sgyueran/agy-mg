import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { inferSupportedThinkingLevels } from "./store.js";
import type {
  MagpieModelEntry,
  MagpieProviderEntry,
  MagpieStatus,
  ModelProfile,
} from "../types.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_MAGPIE_GATEWAY_URL = "http://127.0.0.1:3425/v1";

interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

function getMagpieCandidates(): string[] {
  const candidates: string[] =
    process.platform === "win32" ? ["magpie.com", "magpie.exe", "magpie"] : ["magpie"];
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      candidates.push(
        path.join(localAppData, "Programs", "magpie", "magpie.com"),
        path.join(localAppData, "Programs", "magpie", "magpie.exe"),
        path.join(localAppData, "magpie", "magpie.exe"),
      );
    }
  } else if (process.platform === "darwin") {
    candidates.push("/Applications/magpie.app/Contents/MacOS/magpie");
  }
  return candidates;
}

async function runBinary(
  binary: string,
  args: string[],
  timeoutMs = 4000,
): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(binary, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (err: unknown) {
    const execErr = err as {
      stdout?: string;
      stderr?: string;
      message?: string;
      code?: string | number;
    };
    return {
      ok: false,
      stdout: execErr.stdout ?? "",
      stderr: execErr.stderr ?? "",
      error: execErr.message ?? String(err),
    };
  }
}

async function resolveMagpieBinary(
  explicitBinary?: string,
  timeoutMs = 4000,
): Promise<{ binary?: string; version?: string }> {
  const candidates = explicitBinary ? [explicitBinary] : getMagpieCandidates();
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) {
      continue;
    }
    const res = await runBinary(candidate, ["--version"], timeoutMs);
    if (res.ok) {
      const versionLine = (res.stdout || res.stderr).trim().split(/\r?\n/)[0]?.trim();
      return { binary: candidate, version: versionLine || undefined };
    }
  }
  return {};
}

const EFFORT_LIST_RE =
  /\s+((?:none|minimal|low|medium|high|xhigh|max)(?:\/(?:none|minimal|low|medium|high|xhigh|max))*)$/i;

/**
 * Pure parser for `magpie models` output.
 * Extracts gateway URL (when printed) and exposed model/group entries.
 */
export function parseMagpieModelsOutput(stdout: string): {
  gatewayUrl?: string;
  models: MagpieModelEntry[];
} {
  const models: MagpieModelEntry[] = [];
  const seen = new Set<string>();
  let gatewayUrl: string | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // Detect gateway URL footer (e.g. "http://127.0.0.1:3425/v1")
    if (/^https?:\/\/\S+$/i.test(line)) {
      gatewayUrl = line.replace(/\/+$/, "");
      continue;
    }

    // Skip footer hints ("Zed: 1 more model...", "magpie provider models ...")
    if (
      line.startsWith("magpie ") ||
      line.includes("more model") ||
      line.includes("not exposed")
    ) {
      continue;
    }

    // Model lines always start with an ID containing `/` (e.g. "group/worker", "zed/gpt-6-luna")
    const match = /^([A-Za-z0-9._-]+\/[A-Za-z0-9._:/-]+)(?:\s{2,}(.+))?$/.exec(line);
    if (!match) continue;

    const id = match[1];
    if (seen.has(id)) continue;
    seen.add(id);

    const rest = (match[2] ?? "").trim();
    let displayName = rest || id;
    let efforts: string[] | undefined;

    if (rest) {
      const effortMatch = EFFORT_LIST_RE.exec(rest);
      if (effortMatch) {
        efforts = effortMatch[1].toLowerCase().split("/");
        displayName = rest.slice(0, effortMatch.index).trim() || id;
      }
    }

    const slashIdx = id.indexOf("/");
    const provider = slashIdx >= 0 ? id.slice(0, slashIdx) : "magpie";
    models.push({
      id,
      provider,
      displayName,
      efforts,
      isGroup: provider === "group",
    });
  }

  return { gatewayUrl, models };
}

export interface MagpieGroupMeta {
  id: string;
  displayName: string;
  routing?: string;
  members?: string;
  note?: string;
}

/**
 * Pure parser for `magpie groups` output.
 * Extracts routing strategy, member chain, and optional note lines for `group/*` entries.
 */
export function parseMagpieGroupsOutput(stdout: string): Record<string, MagpieGroupMeta> {
  const result: Record<string, MagpieGroupMeta> = {};
  let currentGroupId: string | null = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // Stop before footer sections ("removed: ...", "found groups are off ...")
    if (
      line.startsWith("removed:") ||
      line.startsWith("found groups ") ||
      line.startsWith("(each is a ")
    ) {
      currentGroupId = null;
      continue;
    }

    // Main group line: "<name>   group/<slug>   <routing>   <members>"
    const groupMatch = /^(.+?)\s{2,}(group\/[A-Za-z0-9._-]+)\s{2,}(.+)$/.exec(line);
    if (groupMatch) {
      const displayName = groupMatch[1].trim();
      const id = groupMatch[2].trim();
      const tail = groupMatch[3].trim();
      const tailParts = tail.split(/\s{2,}/).map((p) => p.trim()).filter(Boolean);
      const routing = tailParts[0];
      const members = tailParts.slice(1).join(" · ") || undefined;
      result[id] = {
        id,
        displayName,
        routing,
        members,
      };
      currentGroupId = id;
      continue;
    }

    // Continuation note line belonging to the immediately preceding group
    if (currentGroupId && result[currentGroupId] && !line.includes("group/")) {
      const prevNote = result[currentGroupId].note;
      result[currentGroupId].note = prevNote ? `${prevNote}；${line}` : line;
    }
  }

  return result;
}

/**
 * Pure parser for `magpie providers` output.
 */
export function parseMagpieProvidersOutput(stdout: string): MagpieProviderEntry[] {
  const providers: MagpieProviderEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // Lines typically have status marker ● (active) or ○ (disabled)
    const markerIdx = line.indexOf("●") >= 0 ? line.indexOf("●") : line.indexOf("○");
    if (markerIdx < 0) continue;

    const enabled = line[markerIdx] === "●";
    const left = line.slice(0, markerIdx).trim();
    const statusText = line.slice(markerIdx + 1).trim();

    const cols = left.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (cols.length === 0) continue;

    const name = cols[0];
    const id = cols[1] ?? name.toLowerCase().replace(/\s+/g, "-");
    const endpoint = cols[2];

    providers.push({
      id,
      name,
      endpoint,
      enabled,
      statusText,
    });
  }
  return providers;
}

export interface DetectMagpieOptions {
  binaryPath?: string;
  timeoutMs?: number;
  forceRefresh?: boolean;
}

const MAGPIE_CACHE_TTL_MS = 30_000;
const magpieStatusCache = new Map<
  string,
  { status: MagpieStatus; fetchedAt: number }
>();

export function clearMagpieDetectionCache(): void {
  magpieStatusCache.clear();
}

function cloneMagpieStatus(status: MagpieStatus): MagpieStatus {
  return {
    ...status,
    models: status.models.map((m) => ({
      ...m,
      ...(m.efforts ? { efforts: [...m.efforts] } : {}),
    })),
    providers: status.providers.map((p) => ({ ...p })),
  };
}

/**
 * Safely detects local `magpie` CLI and gateway state without throwing.
 * Caches results for 30s unless `forceRefresh: true` is passed.
 */
export async function detectMagpie(
  options: DetectMagpieOptions = {},
): Promise<MagpieStatus> {
  const cacheKey = options.binaryPath?.trim() || "__default__";
  if (!options.forceRefresh) {
    const cached = magpieStatusCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < MAGPIE_CACHE_TTL_MS) {
      return cloneMagpieStatus(cached.status);
    }
  }

  const timeoutMs = options.timeoutMs ?? 4000;
  let result: MagpieStatus;
  try {
    const found = await resolveMagpieBinary(options.binaryPath, timeoutMs);
    if (!found.binary) {
      result = {
        installed: false,
        running: false,
        gatewayUrl: DEFAULT_MAGPIE_GATEWAY_URL,
        models: [],
        providers: [],
      };
      magpieStatusCache.set(cacheKey, { status: result, fetchedAt: Date.now() });
      return cloneMagpieStatus(result);
    }

    const [healthRes, modelsRes, providersRes, groupsRes] = await Promise.all([
      runBinary(found.binary, ["healthcheck"], timeoutMs),
      runBinary(found.binary, ["models"], timeoutMs),
      runBinary(found.binary, ["providers"], timeoutMs),
      runBinary(found.binary, ["groups"], timeoutMs),
    ]);

    const parsedModels = parseMagpieModelsOutput(modelsRes.stdout);
    const providers = parseMagpieProvidersOutput(providersRes.stdout);
    const groupMetaMap = groupsRes.ok ? parseMagpieGroupsOutput(groupsRes.stdout) : {};

    const enrichedModels = parsedModels.models.map((entry) => {
      const meta = groupMetaMap[entry.id];
      if (!meta) return entry;
      return {
        ...entry,
        displayName: meta.displayName || entry.displayName,
        routing: meta.routing,
        note: meta.note,
        members: meta.members,
      };
    });

    result = {
      installed: true,
      running: healthRes.ok,
      binaryPath: found.binary,
      version: found.version,
      gatewayUrl: parsedModels.gatewayUrl ?? DEFAULT_MAGPIE_GATEWAY_URL,
      models: enrichedModels,
      providers,
      error: healthRes.ok
        ? undefined
        : (healthRes.stderr || healthRes.error || "Magpie gateway is not running").trim(),
    };
  } catch (err: unknown) {
    result = {
      installed: false,
      running: false,
      gatewayUrl: DEFAULT_MAGPIE_GATEWAY_URL,
      models: [],
      providers: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  magpieStatusCache.set(cacheKey, { status: result, fetchedAt: Date.now() });
  return cloneMagpieStatus(result);
}

function slugifyAlias(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 48) || "magpie-model";
}

export interface BuildMagpieProfilesOptions {
  /** Only import specific Magpie model IDs (e.g. ["group/worker", "zed/gpt-6-luna"]) */
  onlyModelIds?: string[];
  /** Existing aliases to avoid clobbering unless overwrite is true */
  existingAliases?: Iterable<string>;
  /** Prefix for generated non-group aliases (default "magpie-") */
  prefix?: string;
}

/**
 * Converts detected Magpie models into ready-to-save `ModelProfile` entries.
 */
export function buildMagpieModelProfiles(
  status: MagpieStatus,
  options: BuildMagpieProfilesOptions = {},
): ModelProfile[] {
  const onlySet = options.onlyModelIds
    ? new Set(options.onlyModelIds)
    : undefined;
  const taken = new Set<string>(options.existingAliases ?? []);
  const prefix = options.prefix ?? "magpie-";

  const profiles: ModelProfile[] = [];
  for (const entry of status.models) {
    if (onlySet && !onlySet.has(entry.id)) continue;

    let baseAlias: string;
    if (entry.isGroup) {
      const groupName = entry.id.slice("group/".length);
      baseAlias = taken.has(groupName)
        ? slugifyAlias(`${prefix}${groupName}`)
        : slugifyAlias(groupName);
    } else {
      const shortModel = entry.id.split("/").pop() ?? entry.id;
      baseAlias = slugifyAlias(`${prefix}${shortModel}`);
    }

    let alias = baseAlias;
    let suffix = 2;
    while (taken.has(alias)) {
      alias = `${baseAlias.slice(0, 42)}-${suffix++}`;
    }
    taken.add(alias);

    const descParts = [
      `Magpie ${entry.isGroup ? "路由组" : entry.provider}: ${entry.displayName}`,
    ];
    if (entry.note) {
      descParts.push(entry.note);
    } else if (entry.routing) {
      descParts.push(entry.routing);
    }

    profiles.push({
      name: alias,
      protocol: "openai",
      engine: "agent",
      baseUrl: status.gatewayUrl || DEFAULT_MAGPIE_GATEWAY_URL,
      apiKey: "magpie-local",
      modelId: entry.id,
      supportedThinkingLevels: inferSupportedThinkingLevels(
        entry.id,
        "openai",
        entry.efforts && entry.efforts.length > 0
          ? { reasoning_efforts: entry.efforts }
          : undefined,
      ),
      temperature: 0.2,
      maxTokens: 32_768,
      maxSteps: 20,
      timeoutMs: 180_000,
      toolPolicy: "workspace-write",
      description: descParts.join(" · "),
      tags: ["magpie", entry.isGroup ? "group" : entry.provider],
    });
  }

  return profiles;
}
