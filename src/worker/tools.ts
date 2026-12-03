import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { ToolPolicy, UnifiedToolDef } from "../types.js";

export const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 16_000;
const READ_FILE_MAX_LINES = 400;
const READ_FILE_MAX_BYTES = 32_768;
const READ_FILES_MAX_BATCH = 8;
const READ_FILES_DEFAULT_MAX_LINES = 200;
const MAX_READ_BYTES_FROM_DISK = 4 * 1024 * 1024; // 4 MiB safety cap
const SEARCH_MAX_FILE_BYTES = 2 * 1024 * 1024;
const LIST_DIR_MAX_ENTRIES = 300;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const MAX_COMMAND_TIMEOUT_MS = 300_000;
const MAX_COMMAND_CAPTURE_BYTES = 256 * 1024;

const SENSITIVE_SHELL_ENV_RE = /key|token|secret|auth|password|cookie|credential/i;

export function buildSanitizedShellEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (SENSITIVE_SHELL_ENV_RE.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

const DEFAULT_SKIP_DIRS = new Set(["node_modules", ".git", ".hg", ".svn"]);

export const MUTATING_TOOLS = new Set<string>([
  "write_file",
  "edit_file",
  "delete_file",
  "run_command",
]);

export function isMutatingTool(toolName: string): boolean {
  return MUTATING_TOOLS.has(toolName);
}

export interface ToolExecutionResult {
  output: string;
  isError: boolean;
}

export interface WorkerToolRuntime {
  cwd: string;
  policy: ToolPolicy;
  getToolDefs(): UnifiedToolDef[];
  execute(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolExecutionResult>;
  getFilesChanged(): string[];
  getCommandsRun(): string[];
  resolvePath(inputPath: string): Promise<{ fullPath: string; displayPath: string }>;
}

const READ_ONLY_TOOL_DEFS: UnifiedToolDef[] = [
  {
    name: "read_file",
    description:
      "Read a text file in the workspace with 1-based line numbers. Supports optional start_line and end_line ranges.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the file, relative to workspace cwd (or absolute if allowed).",
        },
        start_line: {
          type: "integer",
          description: "1-based starting line number (inclusive).",
        },
        end_line: {
          type: "integer",
          description: "1-based ending line number (inclusive).",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "read_files",
    description:
      "Batch-read up to 8 text files concurrently with 1-based line numbers. Useful for inspecting multiple related files in one turn.",
    parameters: {
      type: "object",
      properties: {
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Array of workspace-relative file paths to read (up to 8 files).",
        },
        max_lines_per_file: {
          type: "integer",
          description: "Maximum number of lines to read from line 1 per file (default 200, max 400).",
        },
      },
      required: ["paths"],
    },
  },
  {
    name: "list_dir",
    description:
      "List files and subdirectories in the workspace up to a given depth (skips node_modules and .git by default).",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Directory path relative to workspace cwd (default '.').",
        },
        depth: {
          type: "integer",
          description: "Maximum traversal depth (1-6, default 2).",
        },
      },
      required: [],
    },
  },
  {
    name: "search_files",
    description:
      "Recursively search text files in the workspace for a literal substring or regular expression.",
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Literal string or regex pattern to search for.",
        },
        path: {
          type: "string",
          description: "Subdirectory or file path relative to workspace cwd (default '.').",
        },
        glob: {
          type: "string",
          description: "Optional filename/path glob filter (e.g. '*.ts', 'src/**/*.tsx').",
        },
        is_regex: {
          type: "boolean",
          description: "If true, interpret pattern as a JavaScript RegExp (default false).",
        },
        max_results: {
          type: "integer",
          description: "Maximum matching lines to return (default 50, max 200).",
        },
      },
      required: ["pattern"],
    },
  },
  {
    name: "glob_files",
    description:
      "Find files in the workspace whose relative path matches a glob pattern (e.g. 'src/**/*.ts', '*.json'). Skips node_modules and .git.",
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Glob pattern to match workspace-relative POSIX paths.",
        },
        path: {
          type: "string",
          description: "Optional subdirectory relative to workspace cwd (default '.').",
        },
        max_results: {
          type: "integer",
          description: "Maximum file paths to return (default 100, max 300).",
        },
      },
      required: ["pattern"],
    },
  },
];

const MUTATING_TOOL_DEFS: UnifiedToolDef[] = [
  {
    name: "write_file",
    description:
      "Create or overwrite a text file in the workspace. Automatically creates parent directories.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to workspace cwd.",
        },
        content: {
          type: "string",
          description: "Full UTF-8 file contents to write.",
        },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description:
      "Replace exact target text in an existing file. Fails with line hints if target is not found or matches multiple times without replace_all.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to workspace cwd.",
        },
        target: {
          type: "string",
          description: "Exact existing substring to replace.",
        },
        replacement: {
          type: "string",
          description: "Replacement substring.",
        },
        replace_all: {
          type: "boolean",
          description: "Replace all occurrences of target instead of requiring a unique match.",
        },
      },
      required: ["path", "target", "replacement"],
    },
  },
  {
    name: "delete_file",
    description:
      "Delete an existing file (not a directory) inside the workspace.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to workspace cwd.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "run_command",
    description:
      "Execute a shell command inside the workspace directory and return exit code plus stdout/stderr.",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Shell command to run inside cwd.",
        },
        timeout_ms: {
          type: "integer",
          description: "Timeout in milliseconds (default 30000, max 300000).",
        },
      },
      required: ["command"],
    },
  },
];

export function getWorkerToolDefs(
  policy: ToolPolicy,
  options?: { writablePaths?: string[] },
): UnifiedToolDef[] {
  if (policy === "read-only") {
    return [...READ_ONLY_TOOL_DEFS];
  }
  const hasWritableScope =
    Boolean(options?.writablePaths?.some((p) => p.trim().length > 0)) && policy !== "full";
  if (hasWritableScope) {
    return [
      ...READ_ONLY_TOOL_DEFS,
      ...MUTATING_TOOL_DEFS.filter((t) => t.name !== "run_command"),
    ];
  }
  return [...READ_ONLY_TOOL_DEFS, ...MUTATING_TOOL_DEFS];
}

export function truncateToolOutput(
  output: string,
  maxChars: number = DEFAULT_MAX_TOOL_OUTPUT_CHARS,
): string {
  if (output.length <= maxChars) {
    return output;
  }
  const headChars = Math.max(200, Math.floor(maxChars * 0.7));
  const tailChars = Math.max(100, maxChars - headChars - 120);
  const omitted = output.length - headChars - tailChars;
  return `${output.slice(0, headChars)}\n\n... [truncated ${omitted} chars] ...\n\n${output.slice(
    output.length - tailChars,
  )}`;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  if (sampleLen === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i];
    if (b === 0) return true;
    // Control bytes other than tab (9), LF (10), FF (12), CR (13)
    if (b < 32 && b !== 9 && b !== 10 && b !== 12 && b !== 13) {
      suspicious++;
    }
  }
  return suspicious / sampleLen > 0.15;
}

function toPosixDisplay(baseCwd: string, fullPath: string): string {
  const rel = path.relative(baseCwd, fullPath);
  if (!rel) return ".";
  if (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`)) {
    return rel.split(path.sep).join("/");
  }
  return fullPath;
}

function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
  const normRoot = path.resolve(rootPath);
  const normCandidate = path.resolve(candidatePath);
  const rel = path.relative(normRoot, normCandidate);
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || rel.startsWith("../")) {
    return false;
  }
  return true;
}

async function resolveRealWithNonExistentTail(targetPath: string): Promise<string> {
  const missingSegments: string[] = [];
  let cursor = path.resolve(targetPath);

  while (true) {
    try {
      const real = await fs.realpath(cursor);
      return missingSegments.length > 0
        ? path.join(real, ...missingSegments.reverse())
        : real;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new Error(
          `Access denied: unable to verify real path for "${targetPath}" (${code ?? "unknown error"}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        throw new Error(
          `Access denied: unable to resolve real path root for "${targetPath}" (${code ?? "ENOENT"}).`,
        );
      }
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export async function resolveWorkspacePath(
  cwd: string,
  inputPath: string,
  policy: ToolPolicy,
): Promise<{ fullPath: string; displayPath: string }> {
  const baseCwd = path.resolve(cwd);
  const trimmed = (inputPath ?? ".").trim() || ".";
  const fullPath = path.resolve(baseCwd, trimmed);

  if (policy !== "full") {
    if (!isPathInsideRoot(baseCwd, fullPath)) {
      throw new Error(
        `Access denied: path "${inputPath}" escapes workspace directory "${baseCwd}" under "${policy}" policy.`,
      );
    }
    const realRoot = await resolveRealWithNonExistentTail(baseCwd);
    const realTarget = await resolveRealWithNonExistentTail(fullPath);
    if (!isPathInsideRoot(realRoot, realTarget)) {
      throw new Error(
        `Access denied: symlink path "${inputPath}" resolves outside workspace directory "${baseCwd}" under "${policy}" policy.`,
      );
    }
  }

  return {
    fullPath,
    displayPath: toPosixDisplay(baseCwd, fullPath),
  };
}

const DESTRUCTIVE_COMMAND_PATTERNS: Array<{ regex: RegExp; reason: string }> = [
  {
    regex: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+){1,2}(?:\/(?:\*|\s|$)|~(?:\/|\s|$)|[A-Za-z]:\\?(?:\*|\s|$))/i,
    reason: "recursive deletion of root, home, or drive root",
  },
  {
    regex: /\brm\s+--no-preserve-root\b/i,
    reason: "rm --no-preserve-root is blocked",
  },
  {
    regex: /\b(?:Remove-Item|ri|del|erase)\b[^\n]*(?:-[rR]ecurse|\/[sS])[^\n]*(?:[A-Za-z]:\\(?:\*|\s|$)|\/(?:\*|\s|$))/i,
    reason: "recursive deletion of root drive",
  },
  {
    regex: /\b(?:rd|rmdir)\s+\/s\b[^\n]*[A-Za-z]:\\?(?:\s|$)/i,
    reason: "recursive Windows drive directory deletion",
  },
  {
    regex: /\bformat\s+[A-Za-z]:/i,
    reason: "disk formatting command",
  },
  {
    regex: /\b(?:mkfs(?:\.[a-z0-9]+)?|diskpart|bcdedit)\b/i,
    reason: "disk/partition/boot modification command",
  },
  {
    regex: /\bdd\b[^\n]*\bof=\/dev\/(?:sd|nvme|hd|vd|disk)/i,
    reason: "raw block device write",
  },
  {
    regex: /\b(?:shutdown|reboot|poweroff|halt)\b(?:\s|$)/i,
    reason: "system shutdown or reboot command",
  },
  {
    regex: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: "fork bomb pattern",
  },
  {
    regex: /\breg\s+delete\s+(?:HKLM|HKCR|HKEY_LOCAL_MACHINE)\b/i,
    reason: "system registry hive deletion",
  },
];

export function checkDestructiveCommand(command: string): string | undefined {
  for (const entry of DESTRUCTIVE_COMMAND_PATTERNS) {
    if (entry.regex.test(command)) {
      return entry.reason;
    }
  }
  return undefined;
}

function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, "/").trim();
  let regexStr = "";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 3;
          continue;
        }
        regexStr += ".*";
        i += 2;
        continue;
      }
      regexStr += "[^/]*";
      i++;
      continue;
    }
    if (ch === "?") {
      regexStr += "[^/]";
      i++;
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      let negated = false;
      if (j < normalized.length && (normalized[j] === "!" || normalized[j] === "^")) {
        negated = true;
        j++;
      }
      if (j < normalized.length && normalized[j] === "]") {
        j++;
      }
      while (j < normalized.length && normalized[j] !== "]") {
        j++;
      }
      if (j < normalized.length && normalized[j] === "]") {
        const rawClass = normalized.slice(i + 1 + (negated ? 1 : 0), j);
        const escapedClass = rawClass.replace(/[\\[\]]/g, "\\$&");
        if (negated) {
          regexStr += `[^/${escapedClass}]`;
        } else {
          regexStr += `(?!\\/)[${escapedClass}]`;
        }
        i = j + 1;
        continue;
      }
    }
    if (ch === "{") {
      const closeIdx = normalized.indexOf("}", i + 1);
      if (closeIdx > i) {
        const inner = normalized
          .slice(i + 1, closeIdx)
          .split(",")
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("|");
        regexStr += `(?:${inner})`;
        i = closeIdx + 1;
        continue;
      }
    }
    regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    i++;
  }
  // If glob has no slash, allow matching either basename or relative path
  const anchored = normalized.includes("/") ? `^${regexStr}$` : `(?:^|/)${regexStr}$`;
  return new RegExp(anchored, process.platform === "win32" ? "i" : undefined);
}

function getLineNumberForOffset(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function findTargetMismatchHints(content: string, target: string): string {
  const targetLines = target
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length >= 3);
  if (targetLines.length === 0) {
    return "No partial line hints available.";
  }
  const needle = targetLines[0];
  const fileLines = content.replace(/\r\n/g, "\n").split("\n");
  const matches: string[] = [];
  for (let i = 0; i < fileLines.length; i++) {
    if (fileLines[i].includes(needle)) {
      matches.push(`L${i + 1}: ${fileLines[i].trim().slice(0, 120)}`);
      if (matches.length >= 5) break;
    }
  }
  if (matches.length === 0) {
    return `Could not find even the first line "${needle.slice(0, 80)}" in the file. Read the file first to verify exact text.`;
  }
  return `Closest lines matching "${needle.slice(0, 80)}":\n${matches.join("\n")}`;
}

async function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => resolve());
      killer.on("close", () => resolve());
    });
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }
}

export async function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; aborted: boolean }> {
  const clampedTimeout = Math.max(1000, Math.min(timeoutMs || DEFAULT_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS));
  const isWin = process.platform === "win32";
  const shellExe = isWin ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
  const shellArgs = isWin ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command];

  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutTruncated = false;
    let stderrTruncated = false;

    const child = spawn(shellExe, shellArgs, {
      cwd,
      env: buildSanitizedShellEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: isWin,
      detached: !isWin,
    });

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      let stdout = Buffer.concat(stdoutChunks).toString("utf8");
      let stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (stdoutTruncated) stdout += "\n... [stdout truncated at capture limit]";
      if (stderrTruncated) stderr += "\n... [stderr truncated at capture limit]";
      resolve({ stdout, stderr, exitCode, timedOut, aborted });
    };

    const onAbort = () => {
      aborted = true;
      void killProcessTree(child.pid).finally(() => finish(null));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(child.pid).finally(() => finish(null));
    }, clampedTimeout);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_COMMAND_CAPTURE_BYTES) {
        stdoutTruncated = true;
        return;
      }
      const remaining = MAX_COMMAND_CAPTURE_BYTES - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
      if (chunk.length > remaining) stdoutTruncated = true;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_COMMAND_CAPTURE_BYTES) {
        stderrTruncated = true;
        return;
      }
      const remaining = MAX_COMMAND_CAPTURE_BYTES - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
      if (chunk.length > remaining) stderrTruncated = true;
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      finish(code);
    });
  });
}

/**
 * Best-effort git helper for summarizing repository changes without failing outside git repos.
 */
async function runGitCommand(cwd: string, args: string[], timeoutMs = 8000): Promise<string | undefined> {
  return new Promise((resolve) => {
    let done = false;
    const chunks: Buffer[] = [];
    let bytes = 0;

    const child = spawn("git", args, {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        child.kill();
        resolve(undefined);
      }
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (bytes < 128 * 1024) {
        chunks.push(chunk);
        bytes += chunk.length;
      }
    });

    child.on("error", () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(undefined);
      }
    });

    child.on("close", (code) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        if (code !== 0) {
          resolve(undefined);
        } else {
          resolve(Buffer.concat(chunks).toString("utf8"));
        }
      }
    });
  });
}

export async function getGitDiffStat(cwd: string): Promise<string | undefined> {
  const unstaged = await runGitCommand(cwd, ["diff", "--stat"]);
  const staged = await runGitCommand(cwd, ["diff", "--cached", "--stat"]);
  const parts: string[] = [];
  if (staged && staged.trim()) parts.push(`[staged]\n${staged.trim()}`);
  if (unstaged && unstaged.trim()) parts.push(unstaged.trim());
  const combined = parts.join("\n");
  return combined.length > 0 ? truncateToolOutput(combined, 4000) : undefined;
}

export interface GitStatusSnapshot {
  isGitRepo: boolean;
  entries: Map<string, { status: string; mtimeMs: number; size: number }>;
}

export async function captureGitStatusSnapshot(cwd: string): Promise<GitStatusSnapshot> {
  const raw = await runGitCommand(cwd, ["status", "--porcelain", "-uall"]);
  if (raw === undefined) {
    return { isGitRepo: false, entries: new Map() };
  }
  const entries = new Map<string, { status: string; mtimeMs: number; size: number }>();
  for (const line of raw.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const status = line.slice(0, 2);
    let filePath = line.slice(3).trim();
    const arrowIdx = filePath.indexOf(" -> ");
    if (arrowIdx >= 0) {
      filePath = filePath.slice(arrowIdx + 4).trim();
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    if (!filePath) continue;
    const stat = await fs.stat(path.resolve(cwd, filePath)).catch(() => undefined);
    entries.set(filePath.replace(/\\/g, "/"), {
      status,
      mtimeMs: stat?.mtimeMs ?? 0,
      size: stat?.size ?? -1,
    });
  }
  return { isGitRepo: true, entries };
}

export function diffGitStatusSnapshots(
  before: GitStatusSnapshot,
  after: GitStatusSnapshot,
): string[] {
  if (!after.isGitRepo) return [];
  const changed = new Set<string>();
  for (const [filePath, afterInfo] of after.entries.entries()) {
    const beforeInfo = before.entries.get(filePath);
    if (
      !beforeInfo ||
      beforeInfo.status !== afterInfo.status ||
      beforeInfo.mtimeMs !== afterInfo.mtimeMs ||
      beforeInfo.size !== afterInfo.size
    ) {
      changed.add(filePath);
    }
  }
  return Array.from(changed).sort();
}

export interface WorkerToolRuntimeOptions {
  /** Optional write-scope whitelist (workspace-relative file paths, dir prefixes, or globs) */
  writablePaths?: string[];
}

function normalizeScopePath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

export function isWritePathAllowed(
  displayPath: string,
  writablePaths: string[] | undefined,
): boolean {
  if (!writablePaths || writablePaths.length === 0) return true;
  const normalizedTarget = normalizeScopePath(displayPath);
  const isWin = process.platform === "win32";
  const targetCmp = isWin ? normalizedTarget.toLowerCase() : normalizedTarget;
  for (const rawRule of writablePaths) {
    const rule = normalizeScopePath(rawRule);
    if (!rule || rule === ".") return true;
    if (/[*?[\]{}]/.test(rule)) {
      if (globToRegExp(rule).test(normalizedTarget)) return true;
    } else {
      const ruleCmp = isWin ? rule.toLowerCase() : rule;
      if (targetCmp === ruleCmp || targetCmp.startsWith(`${ruleCmp}/`)) {
        return true;
      }
    }
  }
  return false;
}

export function createWorkerToolRuntime(
  cwd: string,
  policy: ToolPolicy = "workspace-write",
  runtimeOptions: WorkerToolRuntimeOptions = {},
): WorkerToolRuntime {
  const resolvedCwd = path.resolve(cwd);
  const filesChanged = new Set<string>();
  const commandsRun: string[] = [];
  const writablePaths = runtimeOptions.writablePaths?.filter((p) => p.trim().length > 0);

  async function resolvePath(inputPath: string) {
    return resolveWorkspacePath(resolvedCwd, inputPath, policy);
  }

  function checkWriteScope(displayPath: string, toolName: string): ToolExecutionResult | undefined {
    if (!isWritePathAllowed(displayPath, writablePaths)) {
      return {
        output: `Error: ${toolName} denied — "${displayPath}" is outside allowed writablePaths (${writablePaths?.join(", ")}).`,
        isError: true,
      };
    }
    return undefined;
  }

  async function handleReadFile(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    const rawPath = typeof args.path === "string" ? args.path : "";
    if (!rawPath.trim()) {
      return { output: "Error: 'path' is required for read_file.", isError: true };
    }
    const { fullPath, displayPath } = await resolvePath(rawPath);
    const stat = await fs.stat(fullPath);
    if (stat.isDirectory()) {
      return {
        output: `Error: "${displayPath}" is a directory. Use list_dir instead.`,
        isError: true,
      };
    }

    const fh = await fs.open(fullPath, "r");
    let buf: Buffer;
    let diskTruncated = false;
    try {
      const readLen = Math.min(stat.size, MAX_READ_BYTES_FROM_DISK);
      diskTruncated = stat.size > MAX_READ_BYTES_FROM_DISK;
      buf = Buffer.alloc(readLen);
      if (readLen > 0) {
        await fh.read(buf, 0, readLen, 0);
      }
    } finally {
      await fh.close();
    }

    if (isBinaryBuffer(buf)) {
      return {
        output: `[Binary file detected: ${displayPath} (${stat.size} bytes). Cannot read as UTF-8 text.]`,
        isError: false,
      };
    }

    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    const totalLines = lines.length;
    const rawStart = typeof args.start_line === "number" ? Math.floor(args.start_line) : 1;
    const startLine = Math.max(1, Math.min(rawStart, Math.max(1, totalLines)));
    const defaultEnd = Math.min(totalLines, startLine + READ_FILE_MAX_LINES - 1);
    const rawEnd = typeof args.end_line === "number" ? Math.floor(args.end_line) : defaultEnd;
    const endLine = Math.max(startLine, Math.min(rawEnd, startLine + READ_FILE_MAX_LINES - 1, totalLines));

    const outLines: string[] = [];
    let byteCount = 0;
    let byteTruncated = false;
    let lastIncludedLine = startLine - 1;

    for (let ln = startLine; ln <= endLine; ln++) {
      const formatted = `${ln}: ${lines[ln - 1] ?? ""}`;
      const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
      if (byteCount + lineBytes > READ_FILE_MAX_BYTES && outLines.length > 0) {
        byteTruncated = true;
        break;
      }
      outLines.push(formatted);
      byteCount += lineBytes;
      lastIncludedLine = ln;
    }

    const notes: string[] = [];
    if (lastIncludedLine < totalLines || byteTruncated) {
      notes.push(
        `Showing lines ${startLine}-${lastIncludedLine} of ${totalLines}${diskTruncated ? "+" : ""} (truncated; pass start_line/end_line to read more).`,
      );
    } else {
      notes.push(`Showing lines ${startLine}-${lastIncludedLine} of ${totalLines}.`);
    }

    return {
      output: `File: ${displayPath}\n${notes.join(" ")}\n${outLines.join("\n")}`,
      isError: false,
    };
  }

  async function handleReadFiles(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    if (!Array.isArray(args.paths) || args.paths.length === 0) {
      return {
        output: "Error: 'paths' must be a non-empty array of file paths for read_files.",
        isError: true,
      };
    }

    const rawPaths = args.paths
      .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      .map((p) => p.trim());
    if (rawPaths.length === 0) {
      return {
        output: "Error: 'paths' must contain at least one non-empty file path string for read_files.",
        isError: true,
      };
    }

    const capped = rawPaths.length > READ_FILES_MAX_BATCH;
    const selectedPaths = rawPaths.slice(0, READ_FILES_MAX_BATCH);
    const rawMaxLines =
      typeof args.max_lines_per_file === "number" && Number.isFinite(args.max_lines_per_file)
        ? Math.floor(args.max_lines_per_file)
        : READ_FILES_DEFAULT_MAX_LINES;
    const maxLinesPerFile = Math.max(1, Math.min(rawMaxLines, READ_FILE_MAX_LINES));

    const results = await Promise.all(
      selectedPaths.map(async (rawPath): Promise<ToolExecutionResult> => {
        try {
          return await handleReadFile({
            path: rawPath,
            start_line: 1,
            end_line: maxLinesPerFile,
          });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          return {
            output: `File: ${rawPath}\nError: ${message}`,
            isError: true,
          };
        }
      }),
    );

    const sections: string[] = [];
    if (capped) {
      sections.push(
        `[Note: read_files processes at most ${READ_FILES_MAX_BATCH} files per call; truncated from ${rawPaths.length} to ${READ_FILES_MAX_BATCH}.]`,
      );
    }
    for (const res of results) {
      sections.push(res.output);
    }

    const allErrored = results.every((r) => r.isError);
    return {
      output: sections.join("\n\n---\n\n"),
      isError: allErrored,
    };
  }

  async function handleWriteFile(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    if (policy === "read-only") {
      return {
        output: 'Error: write_file is blocked under "read-only" policy.',
        isError: true,
      };
    }
    const rawPath = typeof args.path === "string" ? args.path : "";
    if (!rawPath.trim()) {
      return { output: "Error: 'path' is required for write_file.", isError: true };
    }
    if (typeof args.content !== "string") {
      return { output: "Error: 'content' must be a string for write_file.", isError: true };
    }

    const { fullPath, displayPath } = await resolvePath(rawPath);
    const scopeDenied = checkWriteScope(displayPath, "write_file");
    if (scopeDenied) return scopeDenied;
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, args.content, "utf8");
    filesChanged.add(displayPath);

    const bytes = Buffer.byteLength(args.content, "utf8");
    const lineCount = args.content.length === 0 ? 0 : args.content.split(/\r?\n/).length;
    return {
      output: `Wrote ${displayPath} (${bytes} bytes, ${lineCount} lines).`,
      isError: false,
    };
  }

  async function handleEditFile(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    if (policy === "read-only") {
      return {
        output: 'Error: edit_file is blocked under "read-only" policy.',
        isError: true,
      };
    }
    const rawPath = typeof args.path === "string" ? args.path : "";
    const target = typeof args.target === "string" ? args.target : "";
    const replacement = typeof args.replacement === "string" ? args.replacement : undefined;
    const replaceAll = Boolean(args.replace_all);

    if (!rawPath.trim()) {
      return { output: "Error: 'path' is required for edit_file.", isError: true };
    }
    if (!target) {
      return { output: "Error: 'target' must be a non-empty string for edit_file.", isError: true };
    }
    if (replacement === undefined) {
      return { output: "Error: 'replacement' must be a string for edit_file.", isError: true };
    }

    const { fullPath, displayPath } = await resolvePath(rawPath);
    const scopeDenied = checkWriteScope(displayPath, "edit_file");
    if (scopeDenied) return scopeDenied;
    const original = await fs.readFile(fullPath, "utf8");

    let workingContent = original;
    let workingTarget = target;
    let workingReplacement = replacement;
    let restoreCrlf = false;

    if (!workingContent.includes(workingTarget) && original.includes("\r\n")) {
      const normalizedContent = original.replace(/\r\n/g, "\n");
      const normalizedTarget = target.replace(/\r\n/g, "\n");
      if (normalizedContent.includes(normalizedTarget)) {
        workingContent = normalizedContent;
        workingTarget = normalizedTarget;
        workingReplacement = replacement.replace(/\r\n/g, "\n");
        restoreCrlf = true;
      }
    }

    const matchPositions: number[] = [];
    let searchFrom = 0;
    while (true) {
      const idx = workingContent.indexOf(workingTarget, searchFrom);
      if (idx === -1) break;
      matchPositions.push(idx);
      searchFrom = idx + workingTarget.length;
      if (matchPositions.length >= 25) break;
    }

    if (matchPositions.length === 0) {
      const hints = findTargetMismatchHints(original, target);
      return {
        output: `Error: target text not found in ${displayPath}.\n${hints}`,
        isError: true,
      };
    }

    if (matchPositions.length > 1 && !replaceAll) {
      const lineList = matchPositions
        .map((pos) => `L${getLineNumberForOffset(workingContent, pos)}`)
        .join(", ");
      return {
        output: `Error: target text matched ${matchPositions.length} locations in ${displayPath} (${lineList}). Provide more surrounding context or set replace_all: true.`,
        isError: true,
      };
    }

    const replacementsMade = replaceAll ? matchPositions.length : 1;
    let updated: string;
    if (replaceAll) {
      updated = workingContent.split(workingTarget).join(workingReplacement);
    } else {
      const idx = matchPositions[0];
      updated =
        workingContent.slice(0, idx) +
        workingReplacement +
        workingContent.slice(idx + workingTarget.length);
    }

    if (restoreCrlf) {
      updated = updated.replace(/\n/g, "\r\n");
    }

    await fs.writeFile(fullPath, updated, "utf8");
    filesChanged.add(displayPath);

    return {
      output: `Edited ${displayPath}: replaced ${replacementsMade} occurrence(s).`,
      isError: false,
    };
  }

  async function handleListDir(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    const rawPath = typeof args.path === "string" && args.path.trim() ? args.path : ".";
    const rawDepth = typeof args.depth === "number" ? Math.floor(args.depth) : 2;
    const maxDepth = Math.max(1, Math.min(rawDepth, 6));

    const { fullPath, displayPath } = await resolvePath(rawPath);
    const stat = await fs.stat(fullPath);
    if (!stat.isDirectory()) {
      return { output: `Error: "${displayPath}" is not a directory.`, isError: true };
    }

    const entries: string[] = [];
    let truncated = false;

    async function walk(currentDir: string, relPrefix: string, depth: number): Promise<void> {
      if (truncated) return;
      const dirents = await fs.readdir(currentDir, { withFileTypes: true });
      dirents.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      for (const entry of dirents) {
        if (entries.length >= LIST_DIR_MAX_ENTRIES) {
          truncated = true;
          return;
        }
        if (entry.isDirectory() && DEFAULT_SKIP_DIRS.has(entry.name)) {
          continue;
        }
        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          entries.push(`${relPath}/`);
          if (depth < maxDepth) {
            await walk(path.join(currentDir, entry.name), relPath, depth + 1);
          }
        } else {
          entries.push(relPath);
        }
      }
    }

    await walk(fullPath, "", 1);

    if (entries.length === 0) {
      return { output: `Directory "${displayPath}" is empty.`, isError: false };
    }

    const suffix = truncated
      ? `\n... [truncated at ${LIST_DIR_MAX_ENTRIES} entries]`
      : "";
    return {
      output: `Directory: ${displayPath} (depth <= ${maxDepth})\n${entries.join("\n")}${suffix}`,
      isError: false,
    };
  }

  async function handleSearchFiles(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    const pattern = typeof args.pattern === "string" ? args.pattern : "";
    if (!pattern) {
      return { output: "Error: 'pattern' is required for search_files.", isError: true };
    }
    const rawPath = typeof args.path === "string" && args.path.trim() ? args.path : ".";
    const glob = typeof args.glob === "string" && args.glob.trim() ? args.glob.trim() : undefined;
    const isRegex = Boolean(args.is_regex);
    const rawMax = typeof args.max_results === "number" ? Math.floor(args.max_results) : 50;
    const maxResults = Math.max(1, Math.min(rawMax, 200));

    let matcher: (line: string) => boolean;
    if (isRegex) {
      try {
        const re = new RegExp(pattern);
        matcher = (line: string) => re.test(line);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { output: `Error: invalid regex "${pattern}": ${msg}`, isError: true };
      }
    } else {
      matcher = (line: string) => line.includes(pattern);
    }

    const globRegex = glob ? globToRegExp(glob) : undefined;
    const { fullPath, displayPath } = await resolvePath(rawPath);
    const stat = await fs.stat(fullPath);

    const results: string[] = [];
    let filesScanned = 0;

    async function searchFile(filePath: string): Promise<void> {
      if (results.length >= maxResults) return;
      const relDisplay = toPosixDisplay(resolvedCwd, filePath);
      if (globRegex && !globRegex.test(relDisplay)) {
        return;
      }
      const fstat = await fs.stat(filePath).catch(() => undefined);
      if (!fstat || !fstat.isFile() || fstat.size > SEARCH_MAX_FILE_BYTES) {
        return;
      }
      const buf = await fs.readFile(filePath).catch(() => undefined);
      if (!buf || isBinaryBuffer(buf)) return;
      filesScanned++;

      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (matcher(lines[i])) {
          const snippet = lines[i].length > 300 ? `${lines[i].slice(0, 300)}...` : lines[i];
          results.push(`${relDisplay}:${i + 1}: ${snippet}`);
          if (results.length >= maxResults) return;
        }
      }
    }

    async function walk(dir: string): Promise<void> {
      if (results.length >= maxResults) return;
      const dirents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of dirents) {
        if (results.length >= maxResults) return;
        const childPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (DEFAULT_SKIP_DIRS.has(entry.name)) continue;
          await walk(childPath);
        } else if (entry.isFile()) {
          await searchFile(childPath);
        }
      }
    }

    if (stat.isFile()) {
      await searchFile(fullPath);
    } else {
      await walk(fullPath);
    }

    if (results.length === 0) {
      return {
        output: `No matches for "${pattern}" in ${displayPath} (scanned ${filesScanned} files).`,
        isError: false,
      };
    }

    const capNote =
      results.length >= maxResults ? `\n... [reached max_results=${maxResults}]` : "";
    return {
      output: `Matches (${results.length}, scanned ${filesScanned} files):\n${results.join("\n")}${capNote}`,
      isError: false,
    };
  }

  async function handleRunCommand(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolExecutionResult> {
    if (policy === "read-only") {
      return {
        output: 'Error: run_command is blocked under "read-only" policy.',
        isError: true,
      };
    }
    if (writablePaths && writablePaths.length > 0 && policy !== "full") {
      return {
        output: `Error: run_command is disabled when writablePaths write isolation is active (${writablePaths.join(", ")}). Use policy "full" if unrestricted shell execution is explicitly required.`,
        isError: true,
      };
    }
    const command = typeof args.command === "string" ? args.command.trim() : "";
    if (!command) {
      return { output: "Error: 'command' is required for run_command.", isError: true };
    }
    if (policy !== "full") {
      const blockedReason = checkDestructiveCommand(command);
      if (blockedReason) {
        return {
          output: `Error: command blocked under "${policy}" policy (${blockedReason}). Use "full" policy if this is intentional.`,
          isError: true,
        };
      }
    }

    const timeoutMs =
      typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
        ? args.timeout_ms
        : DEFAULT_COMMAND_TIMEOUT_MS;

    commandsRun.push(command);
    const res = await runShellCommand(command, resolvedCwd, timeoutMs, signal);

    const sections: string[] = [];
    if (res.timedOut) {
      sections.push(`Command timed out after ${timeoutMs}ms.`);
    } else if (res.aborted) {
      sections.push("Command aborted.");
    } else {
      sections.push(`Exit code: ${res.exitCode ?? "null"}`);
    }
    if (res.stdout.trim()) {
      sections.push(`--- stdout ---\n${res.stdout.trimEnd()}`);
    }
    if (res.stderr.trim()) {
      sections.push(`--- stderr ---\n${res.stderr.trimEnd()}`);
    }

    const output = truncateToolOutput(sections.join("\n"));
    return {
      output,
      isError: res.timedOut || res.aborted || res.exitCode !== 0,
    };
  }

  async function handleGlobFiles(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
    if (!pattern) {
      return { output: "Error: 'pattern' is required for glob_files.", isError: true };
    }
    const rawPath = typeof args.path === "string" && args.path.trim() ? args.path : ".";
    const rawMax = typeof args.max_results === "number" ? Math.floor(args.max_results) : 100;
    const maxResults = Math.max(1, Math.min(rawMax, 300));
    const globRegex = globToRegExp(pattern);
    const { fullPath, displayPath } = await resolvePath(rawPath);
    const stat = await fs.stat(fullPath);

    const matches: string[] = [];
    async function walk(dir: string): Promise<void> {
      if (matches.length >= maxResults) return;
      const dirents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of dirents) {
        if (matches.length >= maxResults) return;
        const childPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (DEFAULT_SKIP_DIRS.has(entry.name)) continue;
          await walk(childPath);
        } else if (entry.isFile()) {
          const relDisplay = toPosixDisplay(resolvedCwd, childPath);
          if (globRegex.test(relDisplay)) {
            matches.push(relDisplay);
          }
        }
      }
    }

    if (stat.isFile()) {
      const relDisplay = toPosixDisplay(resolvedCwd, fullPath);
      if (globRegex.test(relDisplay)) matches.push(relDisplay);
    } else {
      await walk(fullPath);
    }

    if (matches.length === 0) {
      return { output: `No files matching "${pattern}" in ${displayPath}.`, isError: false };
    }
    const capNote =
      matches.length >= maxResults ? `\n... [reached max_results=${maxResults}]` : "";
    return {
      output: `Files (${matches.length}):\n${matches.join("\n")}${capNote}`,
      isError: false,
    };
  }

  async function handleDeleteFile(args: Record<string, unknown>): Promise<ToolExecutionResult> {
    if (policy === "read-only") {
      return {
        output: 'Error: delete_file is blocked under "read-only" policy.',
        isError: true,
      };
    }
    const rawPath = typeof args.path === "string" ? args.path : "";
    if (!rawPath.trim()) {
      return { output: "Error: 'path' is required for delete_file.", isError: true };
    }
    const { fullPath, displayPath } = await resolvePath(rawPath);
    const scopeDenied = checkWriteScope(displayPath, "delete_file");
    if (scopeDenied) return scopeDenied;

    const stat = await fs.stat(fullPath);
    if (stat.isDirectory()) {
      return {
        output: `Error: "${displayPath}" is a directory. delete_file only removes files.`,
        isError: true,
      };
    }
    await fs.unlink(fullPath);
    filesChanged.add(displayPath);
    return {
      output: `Deleted ${displayPath}.`,
      isError: false,
    };
  }

  return {
    cwd: resolvedCwd,
    policy,
    getToolDefs() {
      return getWorkerToolDefs(policy, { writablePaths });
    },
    resolvePath,
    async execute(
      toolName: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<ToolExecutionResult> {
      try {
        switch (toolName) {
          case "read_file":
            return await handleReadFile(args);
          case "read_files":
            return await handleReadFiles(args);
          case "write_file":
            return await handleWriteFile(args);
          case "edit_file":
            return await handleEditFile(args);
          case "delete_file":
            return await handleDeleteFile(args);
          case "list_dir":
            return await handleListDir(args);
          case "search_files":
            return await handleSearchFiles(args);
          case "glob_files":
            return await handleGlobFiles(args);
          case "run_command":
            return await handleRunCommand(args, signal);
          default:
            return {
              output: `Error: unknown tool "${toolName}".`,
              isError: true,
            };
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          output: `Error executing ${toolName}: ${message}`,
          isError: true,
        };
      }
    },
    getFilesChanged() {
      return Array.from(filesChanged).sort();
    },
    getCommandsRun() {
      return [...commandsRun];
    },
  };
}
