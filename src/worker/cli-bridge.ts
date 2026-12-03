import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  expandEnvString,
  redactSecretText,
  resolveApiKey,
  resolveHeaders,
} from "../config/store.js";
import type {
  CliBridgeConfig,
  CliPresetType,
  ModelProfile,
  ToolPolicy,
  WorkerRunOptions,
  WorkerRunResult,
  WorkerStepEvent,
} from "../types.js";
import {
  createLinkedAbortController,
  registerActiveRun,
  unregisterActiveRun,
} from "./active-runs.js";
import { generateRunId, generateSessionId, saveRun } from "./session-store.js";
import {
  captureGitStatusSnapshot,
  diffGitStatusSnapshots,
  getGitDiffStat,
  truncateToolOutput,
} from "./tools.js";

const DEFAULT_CLI_TIMEOUT_MS = 180_000;
const MAX_CAPTURE_BYTES = 512 * 1024;

function buildCliPrompt(options: WorkerRunOptions, profile: ModelProfile): string {
  const parts: string[] = [];
  if (profile.systemPrompt?.trim()) {
    parts.push(`System instructions:\n${profile.systemPrompt.trim()}`);
  }
  if (options.plan?.trim()) {
    parts.push(`Plan:\n${options.plan.trim()}`);
  }
  if (options.files && options.files.length > 0) {
    parts.push(`Relevant files:\n${options.files.map((f) => `- ${f}`).join("\n")}`);
  }
  parts.push(`Task:\n${options.task.trim()}`);
  return parts.join("\n\n");
}

const UNSAFE_CMD_METACHAR_RE = /[\r\n"&|<>^%!\0]/;

function applyReadOnlyPolicyFlags(
  preset: CliPresetType,
  args: string[],
  policy: ToolPolicy,
): string[] {
  if (policy !== "read-only") return args;
  if (preset === "claude") {
    if (args.includes("--permission-mode")) return args;
    const out = [...args];
    const sepIdx = out.indexOf("--");
    if (sepIdx >= 0) {
      out.splice(sepIdx, 0, "--permission-mode", "plan");
    } else {
      out.push("--permission-mode", "plan");
    }
    return out;
  }
  if (preset === "codex") {
    if (args.includes("--sandbox") || args.includes("-s")) return args;
    const out = [...args];
    if (out[0] === "exec") {
      out.splice(1, 0, "--sandbox", "read-only");
    } else {
      out.unshift("--sandbox", "read-only");
    }
    return out;
  }
  return args;
}

export function resolveCliCommandAndArgs(
  profile: ModelProfile,
  prompt: string,
  cwd: string,
  policy: ToolPolicy = "workspace-write",
): { command: string; args: string[]; promptMode: "arg" | "stdin"; preset: CliPresetType } {
  const cfg: CliBridgeConfig = profile.cliBridge ?? {
    command: "claude",
    promptMode: "stdin",
    preset: "claude",
  };
  const preset: CliPresetType = cfg.preset ?? "custom";
  const promptMode = cfg.promptMode ?? "arg";
  const modelId = profile.modelId?.trim() ?? "";
  const command = (cfg.command || preset || "claude").trim();

  if (cfg.args && cfg.args.length > 0) {
    let sawPromptPlaceholder = false;
    const replaced: string[] = [];
    for (const rawArg of cfg.args) {
      if (rawArg === "{{prompt}}" && promptMode === "stdin") {
        // Avoid passing the full prompt on argv when stdin mode is enabled
        continue;
      }
      if (rawArg.includes("{{prompt}}")) {
        sawPromptPlaceholder = true;
      }
      replaced.push(
        rawArg
          .replace(/\{\{prompt\}\}/g, promptMode === "arg" ? prompt : "")
          .replace(/\{\{cwd\}\}/g, cwd)
          .replace(/\{\{model\}\}/g, modelId),
      );
    }
    if (promptMode === "arg" && !sawPromptPlaceholder) {
      replaced.push(prompt);
    }
    return {
      command,
      args: applyReadOnlyPolicyFlags(preset, replaced, policy),
      promptMode,
      preset,
    };
  }

  switch (preset) {
    case "claude": {
      const args = ["-p"];
      if (promptMode === "arg") {
        args.push(prompt);
      }
      args.push("--output-format", "text");
      if (modelId && modelId !== "default" && modelId !== "claude") {
        args.push("--model", modelId);
      }
      return {
        command: cfg.command || "claude",
        args: applyReadOnlyPolicyFlags(preset, args, policy),
        promptMode,
        preset,
      };
    }
    case "codex": {
      const args = ["exec"];
      if (modelId && modelId !== "default" && modelId !== "codex") {
        args.push("--model", modelId);
      }
      if (promptMode === "arg") {
        args.push(prompt);
      } else {
        args.push("-");
      }
      return {
        command: cfg.command || "codex",
        args: applyReadOnlyPolicyFlags(preset, args, policy),
        promptMode,
        preset,
      };
    }
    case "opencode": {
      const args = ["run"];
      if (modelId && modelId !== "default" && modelId !== "opencode") {
        args.push("--model", modelId);
      }
      if (promptMode === "arg") {
        args.push(prompt);
      }
      return { command: cfg.command || "opencode", args, promptMode, preset };
    }
    case "custom":
    default: {
      const args = promptMode === "arg" ? [prompt] : [];
      return { command, args, promptMode, preset };
    }
  }
}

export interface ParsedNodeShim {
  scriptPath: string;
  nodeFlags: string[];
}

/**
 * Parses a Windows npm/pnpm/yarn `.cmd`/`.bat` shim to extract the underlying
 * `.js`/`.mjs`/`.cjs` entrypoint so we can spawn `process.execPath` directly
 * with `shell: false` (eliminating `cmd.exe` quoting & 8,191-char hazards).
 */
export function resolveNodeScriptFromCmdShim(shimPath: string): ParsedNodeShim | undefined {
  let content: string;
  try {
    content = fs.readFileSync(shimPath, "utf8");
  } catch {
    return undefined;
  }
  if (!/(?:\bnode(?:\.exe)?\b|%_prog%)/i.test(content)) {
    return undefined;
  }

  const shimDir = path.dirname(path.resolve(shimPath));
  const lines = content.split(/\r?\n/);

  const resolveCandidatePath = (raw: string): string | undefined => {
    const trimmed = raw.trim().replace(/^"+|"+$/g, "");
    if (!/\.(?:m|c)?js$/i.test(trimmed)) return undefined;
    const expanded = trimmed
      .replace(/%~dp0[\\/]?/gi, `${shimDir}${path.sep}`)
      .replace(/%dp0%[\\/]?/gi, `${shimDir}${path.sep}`)
      .replace(/\\/g, path.sep);
    const candidate = path.resolve(shimDir, expanded);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const nodeInvokeRe =
    /(?:"%_prog%"|"%~dp0[\\/]?node\.exe"|"%dp0%[\\/]?node\.exe"|\bnode(?:\.exe)?\b)\s+((?:--[A-Za-z0-9_=-]+\s+)*)(?:"([^"\r\n]+\.(?:m|c)?js)"|([^\s"'\r\n]+\.(?:m|c)?js))/i;

  for (const line of lines) {
    const match = nodeInvokeRe.exec(line);
    if (!match) continue;
    const rawFlags = (match[1] ?? "").trim();
    const rawTarget = match[2] ?? match[3] ?? "";
    const scriptPath = resolveCandidatePath(rawTarget);
    if (scriptPath) {
      const nodeFlags = rawFlags ? rawFlags.split(/\s+/).filter(Boolean) : [];
      return { scriptPath, nodeFlags };
    }
  }

  const fallbackRe =
    /"((?:%~dp0|%dp0%)[^"\r\n]+\.(?:m|c)?js)"|((?:%~dp0|%dp0%)[^\s"'\r\n]+\.(?:m|c)?js)/gi;
  let fbMatch: RegExpExecArray | null;
  while ((fbMatch = fallbackRe.exec(content)) !== null) {
    const rawTarget = fbMatch[1] ?? fbMatch[2] ?? "";
    const scriptPath = resolveCandidatePath(rawTarget);
    if (scriptPath) {
      return { scriptPath, nodeFlags: [] };
    }
  }

  return undefined;
}

export interface ResolvedCliExecutable {
  executable: string;
  prefixArgs: string[];
  isWindowsBatchShim: boolean;
}

function finalizeWindowsExecutable(
  candidate: string,
  isBatch: boolean,
): ResolvedCliExecutable {
  if (isBatch) {
    const nodeShim = resolveNodeScriptFromCmdShim(candidate);
    if (nodeShim) {
      return {
        executable: process.execPath,
        prefixArgs: [...nodeShim.nodeFlags, nodeShim.scriptPath],
        isWindowsBatchShim: false,
      };
    }
  }
  return {
    executable: candidate,
    prefixArgs: [],
    isWindowsBatchShim: isBatch,
  };
}

/**
 * Resolves bare command names on Windows against PATH + PATHEXT so `.exe`/`.com`
 * (and unwrapped npm `.cmd` Node shims) can be spawned directly with shell: false,
 * and flags non-Node `.cmd`/`.bat` scripts.
 */
function resolveExecutableForPlatform(command: string): ResolvedCliExecutable {
  if (process.platform !== "win32") {
    return { executable: command, prefixArgs: [], isWindowsBatchShim: false };
  }
  const hasDirSep = command.includes("\\") || command.includes("/");
  const lower = command.toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    return finalizeWindowsExecutable(command, true);
  }
  if (lower.endsWith(".exe") || lower.endsWith(".com")) {
    return { executable: command, prefixArgs: [], isWindowsBatchShim: false };
  }

  const pathext = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean);

  if (hasDirSep) {
    if (fs.existsSync(command)) {
      return { executable: command, prefixArgs: [], isWindowsBatchShim: false };
    }
    for (const ext of pathext) {
      const candidate = `${command}${ext}`;
      if (fs.existsSync(candidate)) {
        const extLower = ext.toLowerCase();
        return finalizeWindowsExecutable(
          candidate,
          extLower === ".cmd" || extLower === ".bat",
        );
      }
    }
    return { executable: command, prefixArgs: [], isWindowsBatchShim: false };
  }

  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const ext of pathext) {
      const candidate = path.join(dir, `${command}${ext}`);
      if (fs.existsSync(candidate)) {
        const extLower = ext.toLowerCase();
        return finalizeWindowsExecutable(
          candidate,
          extLower === ".cmd" || extLower === ".bat",
        );
      }
    }
  }
  return { executable: command, prefixArgs: [], isWindowsBatchShim: false };
}

function escapeValidatedCmdArg(arg: string): string {
  // Only called after rejecting UNSAFE_CMD_METACHAR_RE (newlines, quotes, &, |, <, >, ^, %, !, NUL)
  return `"${arg}"`;
}

async function killTree(pid: number | undefined): Promise<void> {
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
        // ignore
      }
    }
  }
}

export async function runCliBridgeWorker(
  profile: ModelProfile,
  dataDir: string | undefined,
  options: WorkerRunOptions,
): Promise<WorkerRunResult> {
  const startedAtDate = new Date();
  const startedAt = startedAtDate.toISOString();
  const startMs = Date.now();
  const runId = generateRunId();
  const sessionId = options.sessionId || generateSessionId();
  const resolvedCwd = path.resolve(options.cwd);
  const policy: ToolPolicy = options.policy ?? profile.toolPolicy ?? "workspace-write";
  const timeoutMs =
    options.timeoutMs ??
    profile.cliBridge?.timeoutMs ??
    profile.timeoutMs ??
    DEFAULT_CLI_TIMEOUT_MS;

  const prompt = buildCliPrompt(options, profile);
  const { command, args, promptMode, preset } = resolveCliCommandAndArgs(
    profile,
    prompt,
    resolvedCwd,
    policy,
  );

  // Prepare runtime environment (never mutate process.env)
  const env: NodeJS.ProcessEnv = { ...process.env };
  const secretsToRedact: Array<string | undefined> = [];
  const pushSecret = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed || trimmed.length < 4) return;
    secretsToRedact.push(trimmed);
    const scheme = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(trimmed);
    if (scheme && scheme[1].trim().length >= 4) {
      secretsToRedact.push(scheme[1].trim());
    }
  };
  pushSecret(resolveApiKey(profile));
  for (const [key, val] of Object.entries(resolveHeaders(profile.headers, process.env))) {
    if (/auth|key|token|secret|cookie|password/i.test(key)) {
      pushSecret(val);
    }
  }
  if (profile.cliBridge?.env) {
    for (const [key, rawVal] of Object.entries(profile.cliBridge.env)) {
      const expanded = expandEnvString(rawVal, process.env);
      env[key] = expanded;
      if (/key|token|secret|auth|cookie|password/i.test(key) && expanded) {
        pushSecret(expanded);
      }
    }
  }
  env.AGY_MG_CWD = resolvedCwd;
  env.AGY_MG_MODEL = profile.modelId;

  const failPreflight = async (reason: string): Promise<WorkerRunResult> => {
    const safeErr = redactSecretText(reason, secretsToRedact);
    const completedAt = new Date().toISOString();
    const durationMs = Date.now() - startMs;
    const errStep: WorkerStepEvent = {
      step: 1,
      timestamp: completedAt,
      kind: "error",
      toolName: command,
      text: safeErr,
      isError: true,
      durationMs,
    };
    options.onStep?.(errStep);
    const errResult: WorkerRunResult = {
      runId,
      sessionId,
      model: profile.name,
      modelId: profile.modelId,
      protocol: profile.protocol,
      engine: "cli",
      cwd: resolvedCwd,
      task: options.task,
      plan: options.plan,
      label: options.label,
      policy,
      status: "error",
      summary: safeErr,
      error: safeErr,
      filesChanged: [],
      commandsRun: [],
      steps: [errStep],
      totalSteps: 1,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      startedAt,
      completedAt,
      durationMs,
    };
    await saveRun(dataDir, errResult, secretsToRedact);
    return errResult;
  };

  // Enforce security constraints that external CLIs cannot uphold silently
  if (options.writablePaths && options.writablePaths.length > 0) {
    return failPreflight(
      `CLI bridge ("${command}") cannot enforce writablePaths isolation (${options.writablePaths.join(", ")}). Use an "agent" engine model when writablePaths is set.`,
    );
  }
  if (options.guardrailModel) {
    return failPreflight(
      `CLI bridge ("${command}") does not support guardrailModel ("${options.guardrailModel}") because external CLI tool calls cannot be intercepted. Use an "agent" engine model with guardrailModel.`,
    );
  }
  if (policy === "read-only" && preset !== "claude" && preset !== "codex") {
    return failPreflight(
      `CLI bridge preset "${preset}" ("${command}") cannot enforce "read-only" policy safely. Use an "agent" engine model or a supported CLI preset ("claude" or "codex") for read-only tasks.`,
    );
  }

  const resolvedExe = resolveExecutableForPlatform(command);

  if (resolvedExe.isWindowsBatchShim) {
    const hasUnsafeExe = UNSAFE_CMD_METACHAR_RE.test(resolvedExe.executable);
    const hasUnsafeArg = args.some((a) => UNSAFE_CMD_METACHAR_RE.test(a));
    if (hasUnsafeExe || hasUnsafeArg) {
      if (promptMode === "arg") {
        return failPreflight(
          `Refusing to execute Windows batch script "${command}" in "arg" mode with shell metacharacters or newlines. Switch cliBridge.promptMode to "stdin" or use a direct executable instead of a .bat/.cmd script.`,
        );
      }
      return failPreflight(
        `Refusing to pass unsafe shell metacharacters or newlines in CLI arguments to Windows batch script "${command}".`,
      );
    }
  }

  const { controller: runController, cleanup: cleanupAbort } =
    createLinkedAbortController(options.signal);
  const runSignal = runController.signal;

  registerActiveRun(
    {
      runId,
      sessionId,
      model: profile.name,
      label: options.label,
      task: truncateToolOutput(options.task, 300),
      cwd: resolvedCwd,
      startedAt,
      currentStep: 1,
      maxSteps: 1,
      lastTool: command,
      lastEventText: `Running CLI ${command}`,
      totalTokens: 0,
    },
    runController,
  );

  try {
    const beforeGit = await captureGitStatusSnapshot(resolvedCwd);
    const steps: WorkerStepEvent[] = [];

    const displayArgs = args.map((a) =>
      a === prompt
        ? `<prompt:${prompt.length} chars>`
        : a.length > 160
          ? `${a.slice(0, 160)}...`
          : a,
    );
    const commandSummary = `${command} ${displayArgs.join(" ")}`.trim();

    const execResult = await new Promise<{
      stdout: string;
      stderr: string;
      exitCode: number | null;
      timedOut: boolean;
      aborted: boolean;
      spawnError?: string;
    }>((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;

      let spawnCmd = resolvedExe.executable;
      let spawnArgs = [...resolvedExe.prefixArgs, ...args];
      if (resolvedExe.isWindowsBatchShim) {
        // Non-Node .cmd/.bat script (arguments already verified free of shell metacharacters)
        spawnCmd = process.env.ComSpec || "cmd.exe";
        const cmdLine = [
          escapeValidatedCmdArg(resolvedExe.executable),
          ...args.map(escapeValidatedCmdArg),
        ].join(" ");
        spawnArgs = ["/d", "/s", "/c", `"${cmdLine}"`];
      }

      const child = spawn(spawnCmd, spawnArgs, {
        cwd: resolvedCwd,
        env,
        stdio: [promptMode === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: resolvedExe.isWindowsBatchShim,
        detached: process.platform !== "win32",
      });

      const finish = (exitCode: number | null, spawnError?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        runSignal.removeEventListener("abort", onAbort);
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          exitCode,
          timedOut,
          aborted,
          spawnError,
        });
      };

      const onAbort = () => {
        aborted = true;
        void killTree(child.pid).finally(() => finish(null));
      };

      if (runSignal.aborted) {
        onAbort();
        return;
      }
      runSignal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        void killTree(child.pid).finally(() => finish(null));
      }, Math.max(1000, timeoutMs));

      if (promptMode === "stdin" && child.stdin) {
        child.stdin.on("error", () => undefined);
        child.stdin.write(prompt, "utf8");
        child.stdin.end();
      }

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBytes < MAX_CAPTURE_BYTES) {
          const remaining = MAX_CAPTURE_BYTES - stdoutBytes;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          stdoutChunks.push(slice);
          stdoutBytes += slice.length;
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBytes < MAX_CAPTURE_BYTES) {
          const remaining = MAX_CAPTURE_BYTES - stderrBytes;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          stderrChunks.push(slice);
          stderrBytes += slice.length;
        }
      });

      child.on("error", (err) => {
        finish(null, err.message);
      });

      child.on("close", (code) => {
        finish(code);
      });
    });

    const afterGit = await captureGitStatusSnapshot(resolvedCwd);
    const filesChanged = diffGitStatusSnapshots(beforeGit, afterGit);
    const gitDiffStat = await getGitDiffStat(resolvedCwd);

    const durationMs = Date.now() - startMs;
    const completedAt = new Date().toISOString();

    const cleanStdout = redactSecretText(execResult.stdout.trim(), secretsToRedact);
    const cleanStderr = redactSecretText(execResult.stderr.trim(), secretsToRedact);

    let status: WorkerRunResult["status"] = "completed";
    let error: string | undefined;

    if (execResult.aborted) {
      status = "aborted";
      error = "CLI worker run aborted.";
    } else if (execResult.spawnError) {
      status = "error";
      error = redactSecretText(
        `Failed to spawn CLI "${command}": ${execResult.spawnError}`,
        secretsToRedact,
      );
    } else if (execResult.timedOut) {
      status = "error";
      error = `CLI "${command}" timed out after ${timeoutMs}ms.`;
    } else if (execResult.exitCode !== 0) {
      status = "error";
      error = `CLI "${command}" exited with code ${execResult.exitCode}.${cleanStderr ? ` ${truncateToolOutput(cleanStderr, 1000)}` : ""}`;
    }

    const combinedOutput = [
      cleanStdout,
      cleanStderr ? `[stderr]\n${cleanStderr}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const cliStep: WorkerStepEvent = {
      step: 1,
      timestamp: completedAt,
      kind: status === "error" ? "error" : "cli",
      toolName: command,
      text: truncateToolOutput(combinedOutput || error || "(no output)", 8000),
      isError: status === "error" || status === "aborted",
      durationMs,
    };
    steps.push(cliStep);
    options.onStep?.(cliStep);

    const summary =
      cleanStdout ||
      (error ? error : cleanStderr) ||
      `CLI "${command}" finished with status ${status}.`;

    const result: WorkerRunResult = {
      runId,
      sessionId,
      model: profile.name,
      modelId: profile.modelId,
      protocol: profile.protocol,
      engine: "cli",
      cwd: resolvedCwd,
      task: options.task,
      plan: options.plan,
      label: options.label,
      policy,
      status,
      summary: truncateToolOutput(summary, 16_000),
      error,
      filesChanged,
      commandsRun: [redactSecretText(commandSummary, secretsToRedact)],
      gitDiffStat,
      steps,
      totalSteps: steps.length,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      startedAt,
      completedAt,
      durationMs,
    };

    await saveRun(dataDir, result, secretsToRedact);
    return result;
  } finally {
    cleanupAbort();
    unregisterActiveRun(runId);
  }
}
