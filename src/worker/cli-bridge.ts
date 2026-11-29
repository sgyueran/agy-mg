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
  ModelProfile,
  ToolPolicy,
  WorkerRunOptions,
  WorkerRunResult,
  WorkerStepEvent,
} from "../types.js";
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

function resolveCliCommandAndArgs(
  profile: ModelProfile,
  prompt: string,
  cwd: string,
): { command: string; args: string[]; promptMode: "arg" | "stdin" } {
  const cfg: CliBridgeConfig = profile.cliBridge ?? {
    command: "claude",
    promptMode: "arg",
    preset: "claude",
  };
  const preset = cfg.preset ?? "custom";
  const promptMode = cfg.promptMode ?? "arg";
  const modelId = profile.modelId?.trim() ?? "";
  const command = (cfg.command || preset || "claude").trim();

  if (cfg.args && cfg.args.length > 0) {
    let sawPromptPlaceholder = false;
    const replaced = cfg.args.map((rawArg) => {
      if (rawArg.includes("{{prompt}}")) {
        sawPromptPlaceholder = true;
      }
      return rawArg
        .replace(/\{\{prompt\}\}/g, prompt)
        .replace(/\{\{cwd\}\}/g, cwd)
        .replace(/\{\{model\}\}/g, modelId);
    });
    if (promptMode === "arg" && !sawPromptPlaceholder) {
      replaced.push(prompt);
    }
    return { command, args: replaced, promptMode };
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
      return { command: cfg.command || "claude", args, promptMode };
    }
    case "codex": {
      const args = ["exec"];
      if (modelId && modelId !== "default" && modelId !== "codex") {
        args.push("--model", modelId);
      }
      if (promptMode === "arg") {
        args.push(prompt);
      }
      return { command: cfg.command || "codex", args, promptMode };
    }
    case "opencode": {
      const args = ["run"];
      if (modelId && modelId !== "default" && modelId !== "opencode") {
        args.push("--model", modelId);
      }
      if (promptMode === "arg") {
        args.push(prompt);
      }
      return { command: cfg.command || "opencode", args, promptMode };
    }
    case "custom":
    default: {
      const args = promptMode === "arg" ? [prompt] : [];
      return { command, args, promptMode };
    }
  }
}

/**
 * Resolves bare command names on Windows against PATH + PATHEXT so `.exe`/`.com`
 * can be spawned directly with shell: false, and detects `.cmd`/`.bat` shims.
 */
function resolveExecutableForPlatform(command: string): {
  executable: string;
  isWindowsBatchShim: boolean;
} {
  if (process.platform !== "win32") {
    return { executable: command, isWindowsBatchShim: false };
  }
  const hasDirSep = command.includes("\\") || command.includes("/");
  const lower = command.toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    return { executable: command, isWindowsBatchShim: true };
  }
  if (lower.endsWith(".exe") || lower.endsWith(".com")) {
    return { executable: command, isWindowsBatchShim: false };
  }

  const pathext = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean);

  if (hasDirSep) {
    if (fs.existsSync(command)) {
      return { executable: command, isWindowsBatchShim: false };
    }
    for (const ext of pathext) {
      const candidate = `${command}${ext}`;
      if (fs.existsSync(candidate)) {
        const extLower = ext.toLowerCase();
        return {
          executable: candidate,
          isWindowsBatchShim: extLower === ".cmd" || extLower === ".bat",
        };
      }
    }
    return { executable: command, isWindowsBatchShim: false };
  }

  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const ext of pathext) {
      const candidate = path.join(dir, `${command}${ext}`);
      if (fs.existsSync(candidate)) {
        const extLower = ext.toLowerCase();
        return {
          executable: candidate,
          isWindowsBatchShim: extLower === ".cmd" || extLower === ".bat",
        };
      }
    }
  }
  return { executable: command, isWindowsBatchShim: false };
}

function escapeCmdArg(arg: string): string {
  // Quote argument safely for cmd.exe /c without permitting metacharacter injection
  const escaped = arg
    .replace(/\r?\n/g, " ")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%");
  return `"${escaped}"`;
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
  const { command, args, promptMode } = resolveCliCommandAndArgs(
    profile,
    prompt,
    resolvedCwd,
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

  const resolvedExe = resolveExecutableForPlatform(command);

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
    let spawnArgs = args;
    if (resolvedExe.isWindowsBatchShim) {
      // Node 20+ blocks direct spawn of .cmd/.bat without shell; invoke cmd.exe safely
      spawnCmd = process.env.ComSpec || "cmd.exe";
      const cmdLine = [escapeCmdArg(resolvedExe.executable), ...args.map(escapeCmdArg)].join(" ");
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
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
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

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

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
}
