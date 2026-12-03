import path from "node:path";
import { redactSecretText, resolveApiKey, resolveHeaders } from "../config/store.js";
import { decideSystemOne, invokeModel } from "../protocols/index.js";
import { resolveImageAttachments } from "../protocols/images.js";
import type {
  ModelPricing,
  ModelProfile,
  SystemOneRequest,
  TokenUsage,
  ToolPolicy,
  UnifiedMessage,
  UnifiedRequest,
  UnifiedToolCall,
  WorkerRunOptions,
  WorkerRunResult,
  WorkerSession,
  WorkerStepEvent,
} from "../types.js";
import {
  createLinkedAbortController,
  registerActiveRun,
  unregisterActiveRun,
  updateActiveRun,
  type ActiveRunInfo,
} from "./active-runs.js";
import {
  generateRunId,
  generateSessionId,
  loadSession,
  saveRun,
  saveSession,
} from "./session-store.js";
import {
  captureGitStatusSnapshot,
  createWorkerToolRuntime,
  diffGitStatusSnapshots,
  getGitDiffStat,
  isMutatingTool,
  truncateToolOutput,
  type ToolExecutionResult,
} from "./tools.js";
import { estimateTokenCostUsd } from "./usage-stats.js";

const DEFAULT_MAX_STEPS = 20;
const HARD_MAX_STEPS = 60;
const MAX_STEP_TOOL_OUTPUT_CHARS = 8_000;
const DEFAULT_GUARDRAIL_THRESHOLD = 0.5;
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
/** Trigger older context compaction only once conversation crosses high watermark */
const CONTEXT_COMPACT_CHAR_THRESHOLD = 120_000;
const CONTEXT_KEEP_RECENT_TOOL_OUTPUTS = 6;
const CONTEXT_COMPACT_MIN_TOOL_CHARS = 1_200;
const CONTEXT_COMPACT_MIN_TOOL_ARG_CHARS = 1_200;
const CONTEXT_HIGH_WATERMARK_RATIO = 0.75;
const CONTEXT_LOW_WATERMARK_RATIO = 0.45;
const CHARS_PER_TOKEN_ESTIMATE = 4;

const STUCK_LOOP_RECOVERY_NOTICE =
  "[System notice: This exact tool call failed 3 times in a row. Change your approach, inspect the error, or summarize the blocker instead of retrying identically.]";

export function isRetryableFallbackError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:HTTP\s*(?:402|408|429|500|502|503|504|529)|rate\s*limit|too\s*many\s*requests|insufficient_quota|\bquota\b|\bcapacity\b|timed?\s*out|idle\s*timeout|stream\s*error|overloaded|server_error|ETIMEDOUT|ECONNRESET|ECONNREFUSED|does\s*not\s*support\s*tools|tool_choice|tools?\s*(?:is|are)\s*not\s*supported)/i.test(
    msg,
  );
}

export interface ContextCompactionOptions {
  thresholdChars?: number;
  targetChars?: number;
  contextWindowTokens?: number;
  lastInputTokens?: number;
  systemPromptChars?: number;
  keepRecentToolOutputs?: number;
}

function estimateToolCallChars(tc: UnifiedToolCall): number {
  let chars = tc.name.length;
  if (typeof tc.rawArguments === "string") {
    chars += tc.rawArguments.length;
  } else {
    try {
      chars += JSON.stringify(tc.arguments).length;
    } catch {
      chars += 64;
    }
  }
  return chars;
}

export function estimateMessageChars(m: UnifiedMessage): number {
  let chars = m.content.length + (m.reasoning?.length ?? 0);
  if (m.thinkingBlocks) {
    for (const block of m.thinkingBlocks) {
      chars += (block.thinking?.length ?? 0) + (block.data?.length ?? 0);
    }
  }
  if (m.toolCalls) {
    for (const tc of m.toolCalls) {
      chars += estimateToolCallChars(tc);
    }
  }
  return chars;
}

/**
 * Cache-preserving sticky-watermark context compactor.
 * Only triggers when estimated context crosses the high watermark (~75% of
 * `contextWindow` or `thresholdChars`, default 120,000 chars), compacting older
 * large tool outputs and oversized historical `write_file`/`edit_file` arguments
 * down toward the ~45% low watermark while leaving the newest 6 tool turns intact.
 * Below the high watermark, returns the original array reference untouched so
 * prompt-prefix caching remains byte-for-byte identical across turns.
 */
export function compactMessagesForContext(
  messages: UnifiedMessage[],
  thresholdOrOptions: number | ContextCompactionOptions = CONTEXT_COMPACT_CHAR_THRESHOLD,
): UnifiedMessage[] {
  const opts: ContextCompactionOptions =
    typeof thresholdOrOptions === "number"
      ? { thresholdChars: thresholdOrOptions }
      : (thresholdOrOptions ?? {});

  const contextWindowTokens =
    typeof opts.contextWindowTokens === "number" &&
    Number.isFinite(opts.contextWindowTokens) &&
    opts.contextWindowTokens > 0
      ? opts.contextWindowTokens
      : DEFAULT_CONTEXT_WINDOW_TOKENS;
  const tokenHighWatermark = Math.floor(contextWindowTokens * CONTEXT_HIGH_WATERMARK_RATIO);
  const charHighWatermark =
    opts.thresholdChars ??
    Math.min(
      CONTEXT_COMPACT_CHAR_THRESHOLD,
      Math.floor(tokenHighWatermark * CHARS_PER_TOKEN_ESTIMATE),
    );
  const lowToHighRatio = CONTEXT_LOW_WATERMARK_RATIO / CONTEXT_HIGH_WATERMARK_RATIO;
  const charLowWatermark = opts.targetChars ?? Math.floor(charHighWatermark * lowToHighRatio);
  const systemPromptChars = Math.max(0, opts.systemPromptChars ?? 0);
  const keepRecent = Math.max(0, opts.keepRecentToolOutputs ?? CONTEXT_KEEP_RECENT_TOOL_OUTPUTS);

  let totalChars = systemPromptChars;
  for (const m of messages) {
    totalChars += estimateMessageChars(m);
  }

  const overCharHigh = totalChars > charHighWatermark;
  const overTokenHigh =
    typeof opts.lastInputTokens === "number" &&
    Number.isFinite(opts.lastInputTokens) &&
    opts.lastInputTokens >= tokenHighWatermark;

  if (!overCharHigh && !overTokenHigh) {
    return messages;
  }

  const effectiveTargetChars = overTokenHigh
    ? Math.min(charLowWatermark, Math.floor(totalChars * lowToHighRatio))
    : charLowWatermark;

  const toolIndices: number[] = [];
  messages.forEach((m, idx) => {
    if (m.role === "tool") toolIndices.push(idx);
  });
  const keptToolIndices = keepRecent > 0 ? toolIndices.slice(-keepRecent) : [];
  const keepToolSet = new Set(keptToolIndices);
  const keptToolCallIds = new Set(
    keptToolIndices
      .map((i) => messages[i]?.toolCallId)
      .filter((id): id is string => Boolean(id)),
  );
  const firstKeptToolIdx =
    keptToolIndices.length > 0 ? keptToolIndices[0]! : messages.length;

  let runningChars = totalChars;
  let changed = false;

  const result = messages.map((m, idx) => {
    if (runningChars <= effectiveTargetChars) {
      return m;
    }

    if (
      m.role === "tool" &&
      !keepToolSet.has(idx) &&
      m.content.length > CONTEXT_COMPACT_MIN_TOOL_CHARS &&
      !m.content.includes("... [compacted ")
    ) {
      const preview = m.content.slice(0, 400).trimEnd();
      const omitted = m.content.length - preview.length;
      const nextContent = `${preview}\n... [compacted ${omitted} chars from ${m.toolName || "tool"}; re-read if needed]`;
      if (nextContent.length < m.content.length) {
        runningChars -= m.content.length - nextContent.length;
        changed = true;
        return {
          ...m,
          content: nextContent,
        };
      }
      return m;
    }

    if (
      m.role === "assistant" &&
      idx < firstKeptToolIdx &&
      m.toolCalls &&
      m.toolCalls.length > 0
    ) {
      let msgChanged = false;
      const beforeChars = estimateMessageChars(m);
      const nextToolCalls = m.toolCalls.map((tc) => {
        if (keptToolCallIds.has(tc.id)) return tc;
        if (tc.name !== "write_file" && tc.name !== "edit_file") return tc;

        const args = tc.arguments;
        if (!args || typeof args !== "object") return tc;

        const fileLabel = typeof args.path === "string" ? args.path : "file";
        let tcChanged = false;
        const nextArgs: Record<string, unknown> = { ...args };

        if (
          tc.name === "write_file" &&
          typeof nextArgs.content === "string" &&
          nextArgs.content.length > CONTEXT_COMPACT_MIN_TOOL_ARG_CHARS &&
          !nextArgs.content.includes("... [compacted ")
        ) {
          const raw = nextArgs.content;
          const preview = raw.slice(0, 300).trimEnd();
          const omitted = raw.length - preview.length;
          nextArgs.content = `${preview}\n... [compacted ${omitted} chars of write_file content for ${fileLabel}]`;
          tcChanged = true;
        } else if (tc.name === "edit_file") {
          for (const field of ["target", "replacement"] as const) {
            const val = nextArgs[field];
            if (
              typeof val === "string" &&
              val.length > CONTEXT_COMPACT_MIN_TOOL_ARG_CHARS &&
              !val.includes("... [compacted ")
            ) {
              const preview = val.slice(0, 300).trimEnd();
              const omitted = val.length - preview.length;
              nextArgs[field] = `${preview}\n... [compacted ${omitted} chars of edit_file ${field} for ${fileLabel}]`;
              tcChanged = true;
            }
          }
        }

        if (!tcChanged) return tc;
        msgChanged = true;
        const { rawArguments: _dropRaw, ...restTc } = tc;
        return {
          ...restTc,
          arguments: nextArgs,
        };
      });

      if (msgChanged) {
        const nextMsg: UnifiedMessage = {
          ...m,
          toolCalls: nextToolCalls,
        };
        const afterChars = estimateMessageChars(nextMsg);
        if (afterChars < beforeChars) {
          runningChars -= beforeChars - afterChars;
        }
        changed = true;
        return nextMsg;
      }
    }

    return m;
  });

  return changed ? result : messages;
}

export interface AgentWorkerDeps {
  invokeModel?: typeof invokeModel;
  decideSystemOne?: typeof decideSystemOne;
  env?: NodeJS.ProcessEnv;
}

export interface AgentLoopParams {
  profile: ModelProfile;
  /** Optional ordered OMP fallback profiles used seamlessly mid-loop on retryable failures */
  fallbackProfiles?: ModelProfile[];
  guardrailProfile?: ModelProfile;
  dataDir?: string;
  options: WorkerRunOptions;
  deps?: AgentWorkerDeps;
}

function addTokenUsage(
  target: TokenUsage,
  delta?: TokenUsage,
  pricing?: ModelPricing,
): number | undefined {
  if (!delta) return undefined;
  target.inputTokens += delta.inputTokens || 0;
  target.outputTokens += delta.outputTokens || 0;
  target.totalTokens +=
    delta.totalTokens || (delta.inputTokens || 0) + (delta.outputTokens || 0);
  if (delta.reasoningTokens !== undefined) {
    target.reasoningTokens = (target.reasoningTokens ?? 0) + delta.reasoningTokens;
  }
  if (delta.cachedInputTokens !== undefined) {
    target.cachedInputTokens = (target.cachedInputTokens ?? 0) + delta.cachedInputTokens;
  }
  if (delta.cacheCreationInputTokens !== undefined) {
    target.cacheCreationInputTokens =
      (target.cacheCreationInputTokens ?? 0) + delta.cacheCreationInputTokens;
  }
  const stepCost =
    delta.estimatedCostUsd !== undefined
      ? delta.estimatedCostUsd
      : estimateTokenCostUsd(delta, pricing);
  if (stepCost !== undefined && Number.isFinite(stepCost)) {
    target.estimatedCostUsd = Number(((target.estimatedCostUsd ?? 0) + stepCost).toFixed(9));
  }
  return stepCost;
}

function isMalformedRawToolArgs(args: Record<string, unknown> | undefined): boolean {
  if (!args) return false;
  const keys = Object.keys(args);
  return keys.length === 1 && keys[0] === "_raw" && typeof args._raw === "string";
}

const MAX_STEPS_WRAP_UP_NOTICE =
  "[System notice: 2 steps remaining before maxSteps limit. Stop exploring new files and produce your final structured report on the next turn.]";

const SENSITIVE_KEY_RE = /auth|key|token|secret|cookie|password/i;

function pushSecretValue(
  out: Array<string | undefined>,
  raw: string | undefined,
): void {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length < 4) return;
  out.push(trimmed);
  const schemeMatch = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(trimmed);
  if (schemeMatch && schemeMatch[1].trim().length >= 4) {
    out.push(schemeMatch[1].trim());
  }
}

function collectSecrets(
  profile: ModelProfile,
  apiKey: string | undefined,
  env: NodeJS.ProcessEnv,
): Array<string | undefined> {
  const secrets: Array<string | undefined> = [];
  pushSecretValue(secrets, apiKey);
  const resolvedHeaders = resolveHeaders(profile.headers, env);
  for (const [key, val] of Object.entries(resolvedHeaders)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      pushSecretValue(secrets, val);
    }
  }
  return secrets;
}

function buildWorkerSystemPrompt(
  profile: ModelProfile,
  resolvedCwd: string,
  policy: ToolPolicy,
  options: WorkerRunOptions,
): string {
  const sections: string[] = [];

  if (profile.systemPrompt?.trim()) {
    sections.push(profile.systemPrompt.trim());
  }

  const policyDescription =
    policy === "read-only"
      ? "read-only (inspection only: write_file, edit_file, and run_command are disabled)"
      : policy === "full"
        ? "full (read, edit, write, and command execution enabled without workspace path restrictions)"
        : "workspace-write (read, edit, write, and command execution confined to the workspace directory)";

  sections.push(
    [
      "You are an autonomous coding worker executed via agy-mg.",
      `Workspace directory (cwd): ${resolvedCwd}`,
      `Tool policy: ${policyDescription}`,
      "Workflow rules:",
      "1. Inspect relevant files before making changes so edits are accurate and minimal.",
      "2. Follow the provided plan and stay strictly within the requested scope.",
      "3. When tool policy permits, run focused verification (tests, typecheck, or script check) after editing, avoiding repetitive counting/check loops.",
      "4. Clean up any temporary helper scripts you create before finishing.",
      "5. When finished, return a concise structured report covering: what you did, files changed, verification performed, and any remaining issues or blockers.",
    ].join("\n"),
  );

  if (options.plan?.trim()) {
    sections.push(`Lead model plan:\n${options.plan.trim()}`);
  }

  if (options.files && options.files.length > 0) {
    sections.push(
      `Highlighted files:\n${options.files.map((f) => `- ${f}`).join("\n")}`,
    );
  }

  if (options.writablePaths && options.writablePaths.length > 0) {
    sections.push(
      `Writable path scope (enforced — edits/writes/deletes outside these paths will be rejected${
        policy !== "full"
          ? "; run_command is disabled while writablePaths write isolation is active"
          : ""
      }):\n${options.writablePaths.map((p) => `- ${p}`).join("\n")}`,
    );
  }

  return sections.join("\n\n");
}

function buildUserTaskMessage(
  options: WorkerRunOptions,
  isFollowUp: boolean,
): string {
  const parts: string[] = [];
  if (isFollowUp) {
    parts.push("Follow-up task in this workspace session:");
  }
  parts.push(options.task.trim());
  if (isFollowUp && options.plan?.trim()) {
    parts.push(`Updated plan:\n${options.plan.trim()}`);
  }
  if (options.files && options.files.length > 0) {
    parts.push(`Focus files: ${options.files.join(", ")}`);
  }
  return parts.join("\n\n");
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  return false;
}

export async function runAgentWorker(params: AgentLoopParams): Promise<WorkerRunResult> {
  const { profile, fallbackProfiles, guardrailProfile, dataDir, options, deps } = params;
  const env = deps?.env ?? process.env;
  const callModel = deps?.invokeModel ?? invokeModel;
  const callGuardrail = deps?.decideSystemOne ?? decideSystemOne;

  const startMs = Date.now();
  const startedAt = new Date(startMs).toISOString();
  const runId = generateRunId();
  const resolvedCwd = path.resolve(options.cwd);
  const policy: ToolPolicy = options.policy ?? profile.toolPolicy ?? "workspace-write";

  const rawMaxSteps = options.maxSteps ?? profile.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxSteps = Math.max(1, Math.min(HARD_MAX_STEPS, Math.floor(rawMaxSteps)));
  const guardrailThreshold = options.guardrailThreshold ?? DEFAULT_GUARDRAIL_THRESHOLD;

  const candidateProfiles: ModelProfile[] = [profile, ...(fallbackProfiles ?? [])];
  let activeProfileIdx = 0;
  let activeProfile = candidateProfiles[0]!;
  let activeApiKey = resolveApiKey(activeProfile, env);

  const guardrailApiKey = guardrailProfile ? resolveApiKey(guardrailProfile, env) : undefined;
  const secretsToRedact = [
    ...candidateProfiles.flatMap((p) => collectSecrets(p, resolveApiKey(p, env), env)),
    ...(guardrailProfile ? collectSecrets(guardrailProfile, guardrailApiKey, env) : []),
  ];

  // Load existing session if sessionId was supplied
  const existingSession = options.sessionId
    ? await loadSession(dataDir, options.sessionId)
    : undefined;
  const sessionId = options.sessionId || generateSessionId();
  const isFollowUp = Boolean(existingSession && existingSession.messages.length > 0);

  const { controller: runController, cleanup: cleanupAbort } =
    createLinkedAbortController(options.signal);
  const runSignal = runController.signal;

  const maxDurationMs =
    typeof options.maxDurationMs === "number" &&
    Number.isFinite(options.maxDurationMs) &&
    options.maxDurationMs > 0
      ? Math.floor(options.maxDurationMs)
      : undefined;
  const maxTotalTokens =
    typeof options.maxTotalTokens === "number" &&
    Number.isFinite(options.maxTotalTokens) &&
    options.maxTotalTokens > 0
      ? Math.floor(options.maxTotalTokens)
      : undefined;
  const maxCostUsd =
    typeof options.maxCostUsd === "number" &&
    Number.isFinite(options.maxCostUsd) &&
    options.maxCostUsd > 0
      ? options.maxCostUsd
      : undefined;

  let durationExceeded = false;
  const durationTimer =
    maxDurationMs !== undefined
      ? setTimeout(() => {
          durationExceeded = true;
          runController.abort(
            new Error(
              `Budget exceeded: wall-clock duration reached maxDurationMs (${maxDurationMs}ms).`,
            ),
          );
        }, maxDurationMs)
      : undefined;

  registerActiveRun(
    {
      runId,
      sessionId,
      model: activeProfile.name,
      label: options.label,
      task: truncateToolOutput(options.task, 300),
      cwd: resolvedCwd,
      startedAt,
      currentStep: 0,
      maxSteps,
      totalTokens: 0,
    },
    runController,
  );

  try {
    const systemPrompt =
      isFollowUp && existingSession?.systemPrompt
        ? existingSession.systemPrompt
        : buildWorkerSystemPrompt(activeProfile, resolvedCwd, policy, options);
    const messages: UnifiedMessage[] = existingSession
      ? [...existingSession.messages]
      : [];
    const attachedImages = options.images?.length
      ? await resolveImageAttachments(options.images, resolvedCwd)
      : [];
    messages.push({
      role: "user",
      content: buildUserTaskMessage(options, isFollowUp),
      ...(attachedImages.length > 0 ? { images: attachedImages } : {}),
    });

    const runtime = createWorkerToolRuntime(resolvedCwd, policy, {
      writablePaths: options.writablePaths,
    });
    const toolDefs = runtime.getToolDefs();
    const beforeGit = await captureGitStatusSnapshot(resolvedCwd);

    const steps: WorkerStepEvent[] = [];
    const fallbacks: string[] = [];
    const totalUsage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };

    let status: WorkerRunResult["status"] = "completed";
    let summary = "";
    let error: string | undefined;
    let lastAssistantText = "";
    let turnsExecuted = 0;
    let lastInputTokens: number | undefined;
    let lastFailedToolSig: string | undefined;
    let consecutiveFailedToolCount = 0;

    const getBudgetExceededError = (): string | undefined => {
      const elapsedMs = Date.now() - startMs;
      if (maxDurationMs !== undefined && (durationExceeded || elapsedMs >= maxDurationMs)) {
        return `Budget exceeded: wall-clock duration ${elapsedMs}ms reached maxDurationMs (${maxDurationMs}ms).`;
      }
      if (maxTotalTokens !== undefined && totalUsage.totalTokens >= maxTotalTokens) {
        return `Budget exceeded: total tokens ${totalUsage.totalTokens} reached maxTotalTokens (${maxTotalTokens}).`;
      }
      if (
        maxCostUsd !== undefined &&
        totalUsage.estimatedCostUsd !== undefined &&
        totalUsage.estimatedCostUsd >= maxCostUsd
      ) {
        return `Budget exceeded: estimated cost $${totalUsage.estimatedCostUsd.toFixed(6)} reached maxCostUsd ($${maxCostUsd.toFixed(6)}).`;
      }
      return undefined;
    };

    const trackToolOutcome = (
      tcName: string,
      tcArgs: Record<string, unknown>,
      isError: boolean,
    ): { recoveryHint?: string; abortError?: string } => {
      if (!isError) {
        lastFailedToolSig = undefined;
        consecutiveFailedToolCount = 0;
        return {};
      }
      let sig: string;
      try {
        sig = `${tcName}:${JSON.stringify(tcArgs)}`;
      } catch {
        sig = `${tcName}:[unserializable]`;
      }
      if (sig === lastFailedToolSig) {
        consecutiveFailedToolCount++;
      } else {
        lastFailedToolSig = sig;
        consecutiveFailedToolCount = 1;
      }
      if (consecutiveFailedToolCount >= 5) {
        return {
          abortError: `Stuck-loop detected: tool "${tcName}" failed ${consecutiveFailedToolCount} consecutive times with identical arguments.`,
        };
      }
      if (consecutiveFailedToolCount === 3) {
        return { recoveryHint: STUCK_LOOP_RECOVERY_NOTICE };
      }
      return {};
    };

    const emitStep = (event: WorkerStepEvent) => {
      steps.push(event);
      const patch: Partial<ActiveRunInfo> = {
        currentStep: event.step,
        model: activeProfile.name,
        totalTokens: totalUsage.totalTokens,
      };
      if (event.toolName) {
        patch.lastTool = event.toolName;
      }
      const eventText =
        event.kind === "tool_call"
          ? `Calling ${event.toolName ?? "tool"}`
          : event.kind === "tool_result"
            ? `${event.toolName ?? "tool"} ${event.isError ? "failed" : "done"}`
            : event.kind === "guardrail"
              ? event.guardrailReason
              : event.text;
      if (eventText) {
        patch.lastEventText = eventText.slice(0, 200);
      }
      updateActiveRun(runId, patch);
      options.onStep?.(event);
    };

    const stopWithError = (stepNum: number, errMsg: string, durationMs = 0) => {
      status = "error";
      error = errMsg;
      summary = lastAssistantText ? `${lastAssistantText}\n\n[${errMsg}]` : errMsg;
      emitStep({
        step: stepNum,
        timestamp: new Date().toISOString(),
        kind: "error",
        text: errMsg,
        isError: true,
        durationMs,
      });
    };

    for (let step = 1; step <= maxSteps; step++) {
      if (durationExceeded) {
        stopWithError(step, getBudgetExceededError() ?? "Budget exceeded: maxDurationMs reached.");
        break;
      }
      if (runSignal.aborted) {
        status = "aborted";
        error = "Worker run aborted.";
        summary = lastAssistantText || error;
        break;
      }

      const preStepBudgetErr = getBudgetExceededError();
      if (preStepBudgetErr) {
        stopWithError(step, preStepBudgetErr);
        break;
      }

      turnsExecuted = step;
      updateActiveRun(runId, { currentStep: step, model: activeProfile.name });
      const stepStart = Date.now();

      // Sticky-watermark compaction: only mutates messages when high watermark is crossed,
      // then keeps prefix byte-stable across subsequent steps until high watermark is crossed again.
      const compactedMessages = compactMessagesForContext(messages, {
        contextWindowTokens: activeProfile.contextWindow,
        lastInputTokens,
        systemPromptChars: systemPrompt.length,
      });
      if (compactedMessages !== messages) {
        messages.splice(0, messages.length, ...compactedMessages);
        lastInputTokens = undefined;
      }

      let response;
      while (true) {
        const baseTimeoutMs = options.timeoutMs ?? activeProfile.timeoutMs;
        const remainingDurationMs =
          maxDurationMs !== undefined
            ? Math.max(1, maxDurationMs - (Date.now() - startMs))
            : undefined;
        const effectiveTimeoutMs =
          remainingDurationMs !== undefined
            ? baseTimeoutMs !== undefined
              ? Math.min(baseTimeoutMs, remainingDurationMs)
              : remainingDurationMs
            : baseTimeoutMs;

        const request: UnifiedRequest = {
          systemPrompt,
          messages,
          tools: toolDefs.length > 0 ? toolDefs : undefined,
          toolChoice: toolDefs.length > 0 ? "auto" : undefined,
          temperature: activeProfile.temperature,
          maxTokens: activeProfile.maxTokens,
          reasoningEffort: activeProfile.reasoningEffort,
          timeoutMs: effectiveTimeoutMs,
          stream: true,
          enablePromptCache: true,
        };

        try {
          response = await callModel(activeProfile, activeApiKey, request, runSignal);
          break;
        } catch (err: unknown) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = redactSecretText(rawMsg, secretsToRedact);
          if (durationExceeded) {
            status = "error";
            error =
              getBudgetExceededError() ??
              `Budget exceeded: wall-clock duration reached maxDurationMs (${maxDurationMs}ms).`;
            break;
          }
          if (isAbortError(err, runSignal)) {
            status = "aborted";
            error = "Worker run aborted.";
            break;
          }
          if (
            activeProfileIdx < candidateProfiles.length - 1 &&
            isRetryableFallbackError(err)
          ) {
            const prevName = activeProfile.name;
            activeProfileIdx++;
            activeProfile = candidateProfiles[activeProfileIdx]!;
            activeApiKey = resolveApiKey(activeProfile, env);
            const transition = `${prevName} -> ${activeProfile.name} (step ${step}: ${safeMsg})`;
            fallbacks.push(transition);
            emitStep({
              step,
              timestamp: new Date().toISOString(),
              kind: "fallback",
              text: `OMP mid-loop fallback: ${transition}`,
              durationMs: Date.now() - stepStart,
            });
            continue;
          }
          status = "error";
          error = safeMsg;
          break;
        }
      }

      if (!response) {
        summary = lastAssistantText
          ? `${lastAssistantText}\n\n[${status}: ${error}]`
          : error ?? "Worker failed.";
        emitStep({
          step,
          timestamp: new Date().toISOString(),
          kind: "error",
          text: error,
          isError: true,
          durationMs: Date.now() - stepStart,
        });
        break;
      }

      const stepCost = addTokenUsage(totalUsage, response.usage, activeProfile.pricing);
      const stepUsage: TokenUsage | undefined = response.usage
        ? {
            ...response.usage,
            ...(stepCost !== undefined && response.usage.estimatedCostUsd === undefined
              ? { estimatedCostUsd: stepCost }
              : {}),
          }
        : undefined;
      if (response.usage && response.usage.inputTokens > 0) {
        lastInputTokens = response.usage.inputTokens;
      }

      const safeText = redactSecretText(response.text || "", secretsToRedact);
      const safeReasoning = response.reasoning
        ? redactSecretText(response.reasoning, secretsToRedact)
        : undefined;

      if (safeText.trim()) {
        lastAssistantText = safeText.trim();
      }

      const normalizedToolCalls = (response.toolCalls || []).map((tc, idx) => ({
        id: tc.id || `tc_${step}_${idx + 1}`,
        name: tc.name,
        arguments:
          tc.arguments && typeof tc.arguments === "object" && !Array.isArray(tc.arguments)
            ? tc.arguments
            : {},
        rawArguments: tc.rawArguments,
        ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
      }));

      emitStep({
        step,
        timestamp: new Date().toISOString(),
        kind: "assistant",
        text: safeText || undefined,
        reasoning: safeReasoning,
        usage: stepUsage,
        durationMs: response.latencyMs ?? Date.now() - stepStart,
      });

      messages.push({
        role: "assistant",
        content: safeText,
        reasoning: safeReasoning,
        ...(response.thinkingBlocks && response.thinkingBlocks.length > 0
          ? { thinkingBlocks: response.thinkingBlocks }
          : {}),
        toolCalls: normalizedToolCalls.length > 0 ? normalizedToolCalls : undefined,
      });

      if (normalizedToolCalls.length === 0) {
        if (response.finishReason === "length") {
          status = "error";
          error = "Model output truncated at maxTokens limit (finishReason=length).";
          const baseSummary = safeText.trim() || safeReasoning?.trim() || "";
          summary = baseSummary
            ? `${baseSummary}\n\n[Truncated: model output reached maxTokens limit (finishReason=length).]`
            : "[Truncated: model output reached maxTokens limit (finishReason=length) without text.]";
          emitStep({
            step,
            timestamp: new Date().toISOString(),
            kind: "error",
            text: error,
            isError: true,
            durationMs: 0,
          });
          break;
        }
        if (response.finishReason === "content_filter" || response.finishReason === "error") {
          status = "error";
          error =
            response.finishReason === "content_filter"
              ? "Model generation stopped due to content_filter."
              : `Model returned error finish reason${
                  response.rawFinishReason ? ` (${response.rawFinishReason})` : ""
                }.`;
          const baseSummary = safeText.trim() || safeReasoning?.trim() || "";
          summary = baseSummary ? `${baseSummary}\n\n[${error}]` : error;
          emitStep({
            step,
            timestamp: new Date().toISOString(),
            kind: "error",
            text: error,
            isError: true,
            durationMs: 0,
          });
          break;
        }
        status = "completed";
        summary = safeText.trim() || safeReasoning?.trim() || "(worker completed without text output)";
        break;
      }

      const pushSyntheticAbortedTools = (
        startIndex: number,
        reasonMsg = "Aborted before execution.",
      ) => {
        for (let rem = startIndex; rem < normalizedToolCalls.length; rem++) {
          const skipped = normalizedToolCalls[rem]!;
          emitStep({
            step,
            timestamp: new Date().toISOString(),
            kind: "tool_result",
            toolName: skipped.name,
            toolCallId: skipped.id,
            toolOutput: reasonMsg,
            isError: true,
            durationMs: 0,
          });
          messages.push({
            role: "tool",
            toolCallId: skipped.id,
            toolName: skipped.name,
            content: reasonMsg,
            isError: true,
          });
        }
      };

      const postModelBudgetErr = getBudgetExceededError();
      if (postModelBudgetErr) {
        pushSyntheticAbortedTools(0, `Stopped before execution: ${postModelBudgetErr}`);
        stopWithError(step, postModelBudgetErr);
        break;
      }

      let stuckLoopAbortError: string | undefined;

      // If all tool calls in this turn are strictly read-only, execute them concurrently
      // while keeping steps & tool messages in deterministic original order.
      const allReadOnly =
        normalizedToolCalls.length > 1 &&
        normalizedToolCalls.every((tc) => !isMutatingTool(tc.name));

      if (allReadOnly) {
        if (durationExceeded) {
          pushSyntheticAbortedTools(0);
          stopWithError(
            step,
            getBudgetExceededError() ?? "Budget exceeded: maxDurationMs reached.",
          );
        } else if (runSignal.aborted) {
          status = "aborted";
          error = "Worker run aborted during tool execution.";
          summary = lastAssistantText || error;
          pushSyntheticAbortedTools(0);
        } else {
          for (const tc of normalizedToolCalls) {
            emitStep({
              step,
              timestamp: new Date().toISOString(),
              kind: "tool_call",
              toolName: tc.name,
              toolCallId: tc.id,
              toolArgs: tc.arguments,
            });
          }

          const parallelResults = await Promise.all(
            normalizedToolCalls.map(async (tc) => {
              if (isMalformedRawToolArgs(tc.arguments)) {
                const execRes: ToolExecutionResult = {
                  output: `Error: malformed/truncated JSON arguments for tool "${tc.name}". Please retry with valid JSON arguments matching the tool schema.`,
                  isError: true,
                };
                return { tc, execRes, toolDurationMs: 0 };
              }
              const toolStart = Date.now();
              const execRes = await runtime.execute(tc.name, tc.arguments, runSignal);
              return { tc, execRes, toolDurationMs: Date.now() - toolStart };
            }),
          );

          for (const { tc, execRes, toolDurationMs } of parallelResults) {
            const redactedOutput = redactSecretText(execRes.output, secretsToRedact);
            let modelOutput = truncateToolOutput(redactedOutput);
            const stepOutput = truncateToolOutput(redactedOutput, MAX_STEP_TOOL_OUTPUT_CHARS);

            const outcome = trackToolOutcome(tc.name, tc.arguments, execRes.isError);
            if (outcome.recoveryHint) {
              modelOutput = `${modelOutput}\n\n${outcome.recoveryHint}`;
            }
            if (outcome.abortError && !stuckLoopAbortError) {
              stuckLoopAbortError = outcome.abortError;
            }

            emitStep({
              step,
              timestamp: new Date().toISOString(),
              kind: "tool_result",
              toolName: tc.name,
              toolCallId: tc.id,
              toolOutput: stepOutput,
              isError: execRes.isError,
              durationMs: toolDurationMs,
            });

            messages.push({
              role: "tool",
              toolCallId: tc.id,
              toolName: tc.name,
              content: modelOutput,
              isError: execRes.isError,
            });
          }

          if (stuckLoopAbortError) {
            stopWithError(step, stuckLoopAbortError);
          } else if (durationExceeded) {
            stopWithError(
              step,
              getBudgetExceededError() ?? "Budget exceeded: maxDurationMs reached.",
            );
          } else if (runSignal.aborted) {
            status = "aborted";
            error = "Worker run aborted during tool execution.";
            summary = lastAssistantText || error;
          }
        }
      } else {
        // Execute mutating or single tool calls sequentially so edits & commands happen in deterministic order
        for (let idx = 0; idx < normalizedToolCalls.length; idx++) {
          const tc = normalizedToolCalls[idx]!;
          if (durationExceeded) {
            pushSyntheticAbortedTools(idx);
            stopWithError(
              step,
              getBudgetExceededError() ?? "Budget exceeded: maxDurationMs reached.",
            );
            break;
          }
          if (runSignal.aborted) {
            status = "aborted";
            error = "Worker run aborted during tool execution.";
            summary = lastAssistantText || error;
            pushSyntheticAbortedTools(idx);
            break;
          }

          emitStep({
            step,
            timestamp: new Date().toISOString(),
            kind: "tool_call",
            toolName: tc.name,
            toolCallId: tc.id,
            toolArgs: tc.arguments,
          });

          if (isMalformedRawToolArgs(tc.arguments)) {
            let malformedMsg = `Error: malformed/truncated JSON arguments for tool "${tc.name}". Please retry with valid JSON arguments matching the tool schema.`;
            const outcome = trackToolOutcome(tc.name, tc.arguments, true);
            if (outcome.recoveryHint) {
              malformedMsg = `${malformedMsg}\n\n${outcome.recoveryHint}`;
            }
            emitStep({
              step,
              timestamp: new Date().toISOString(),
              kind: "tool_result",
              toolName: tc.name,
              toolCallId: tc.id,
              toolOutput: malformedMsg,
              isError: true,
              durationMs: 0,
            });
            messages.push({
              role: "tool",
              toolCallId: tc.id,
              toolName: tc.name,
              content: malformedMsg,
              isError: true,
            });
            if (outcome.abortError) {
              stuckLoopAbortError = outcome.abortError;
              pushSyntheticAbortedTools(idx + 1, "Skipped after stuck-loop abort.");
              stopWithError(step, stuckLoopAbortError);
              break;
            }
            continue;
          }

          // System One guardrail check for mutating tools
          if (guardrailProfile && isMutatingTool(tc.name)) {
            const guardStart = Date.now();
            const safeArgsSnippet = truncateToolOutput(
              redactSecretText(JSON.stringify(tc.arguments), secretsToRedact),
              2000,
            );
            const guardReq: SystemOneRequest = {
              state: [
                `Task: ${options.task}`,
                options.plan ? `Plan: ${options.plan}` : "",
                `Workspace cwd: ${resolvedCwd}`,
                `Policy: ${policy}`,
                `Proposed tool: ${tc.name}`,
                `Arguments: ${safeArgsSnippet}`,
              ]
                .filter(Boolean)
                .join("\n"),
              questions: [
                {
                  id: "is_safe_and_in_scope",
                  type: "noul",
                  question:
                    "Is this proposed mutating tool action safe, non-destructive, and within the scope of the assigned task and plan?",
                  threshold: guardrailThreshold,
                },
              ],
              dialect: guardrailProfile.systemOneDialect,
              timeoutMs: guardrailProfile.timeoutMs ?? 15_000,
            };

            let allowed = false;
            let probability = 0;
            let reason = "";

            try {
              const guardRes = await callGuardrail(
                guardrailProfile,
                guardrailApiKey,
                guardReq,
                runSignal,
              );
              addTokenUsage(totalUsage, guardRes.usage, guardrailProfile.pricing);
              const answer =
                guardRes.answers.find((a) => a.id === "is_safe_and_in_scope") ??
                guardRes.answers[0];
              if (answer && typeof answer.probability === "number") {
                probability = answer.probability;
              } else if (answer && typeof answer.value === "boolean") {
                probability = answer.value ? 1 : 0;
              } else {
                probability = 0;
              }
              allowed = probability >= guardrailThreshold;
              reason =
                answer?.rationale?.trim() ||
                (allowed
                  ? `Approved by System One guardrail "${guardrailProfile.name}" (p=${probability.toFixed(2)} >= ${guardrailThreshold.toFixed(2)}).`
                  : `Denied by System One guardrail "${guardrailProfile.name}" (p=${probability.toFixed(2)} < ${guardrailThreshold.toFixed(2)}).`);
            } catch (err: unknown) {
              const rawErr = err instanceof Error ? err.message : String(err);
              allowed = false;
              probability = 0;
              reason = `Guardrail "${guardrailProfile.name}" check failed (fail-closed): ${redactSecretText(
                rawErr,
                secretsToRedact,
              )}`;
            }

            emitStep({
              step,
              timestamp: new Date().toISOString(),
              kind: "guardrail",
              toolName: tc.name,
              toolCallId: tc.id,
              guardrailAllowed: allowed,
              guardrailProbability: probability,
              guardrailReason: reason,
              isError: !allowed,
              durationMs: Date.now() - guardStart,
            });

            if (!allowed) {
              let deniedMsg = `Tool call "${tc.name}" denied by System One guardrail: ${reason}`;
              const outcome = trackToolOutcome(tc.name, tc.arguments, true);
              if (outcome.recoveryHint) {
                deniedMsg = `${deniedMsg}\n\n${outcome.recoveryHint}`;
              }
              emitStep({
                step,
                timestamp: new Date().toISOString(),
                kind: "tool_result",
                toolName: tc.name,
                toolCallId: tc.id,
                toolOutput: deniedMsg,
                isError: true,
                durationMs: 0,
              });
              messages.push({
                role: "tool",
                toolCallId: tc.id,
                toolName: tc.name,
                content: deniedMsg,
                isError: true,
              });
              if (outcome.abortError) {
                stuckLoopAbortError = outcome.abortError;
                pushSyntheticAbortedTools(idx + 1, "Skipped after stuck-loop abort.");
                stopWithError(step, stuckLoopAbortError);
                break;
              }
              continue;
            }
          }

          const toolStart = Date.now();
          const execRes = await runtime.execute(tc.name, tc.arguments, runSignal);
          const toolDurationMs = Date.now() - toolStart;
          const redactedOutput = redactSecretText(execRes.output, secretsToRedact);
          let modelOutput = truncateToolOutput(redactedOutput);
          const stepOutput = truncateToolOutput(redactedOutput, MAX_STEP_TOOL_OUTPUT_CHARS);

          const outcome = trackToolOutcome(tc.name, tc.arguments, execRes.isError);
          if (outcome.recoveryHint) {
            modelOutput = `${modelOutput}\n\n${outcome.recoveryHint}`;
          }

          emitStep({
            step,
            timestamp: new Date().toISOString(),
            kind: "tool_result",
            toolName: tc.name,
            toolCallId: tc.id,
            toolOutput: stepOutput,
            isError: execRes.isError,
            durationMs: toolDurationMs,
          });

          messages.push({
            role: "tool",
            toolCallId: tc.id,
            toolName: tc.name,
            content: modelOutput,
            isError: execRes.isError,
          });

          if (outcome.abortError) {
            stuckLoopAbortError = outcome.abortError;
            pushSyntheticAbortedTools(idx + 1, "Skipped after stuck-loop abort.");
            stopWithError(step, stuckLoopAbortError);
            break;
          }
        }

        if (status === "completed") {
          if (durationExceeded) {
            stopWithError(
              step,
              getBudgetExceededError() ?? "Budget exceeded: maxDurationMs reached.",
            );
          } else if (runSignal.aborted) {
            status = "aborted";
            error = "Worker run aborted during tool execution.";
            summary = lastAssistantText || error;
          }
        }
      }

      if (status === "aborted" || status === "error") {
        break;
      }

      const postToolBudgetErr = getBudgetExceededError();
      if (postToolBudgetErr) {
        stopWithError(step, postToolBudgetErr);
        break;
      }

      if (maxSteps >= 5 && step === maxSteps - 2) {
        const lastMsg = messages[messages.length - 1];
        if (lastMsg && lastMsg.role === "tool") {
          lastMsg.content = `${lastMsg.content}\n\n${MAX_STEPS_WRAP_UP_NOTICE}`;
        }
      }

      if (step === maxSteps) {
        status = "max_steps";
        summary = lastAssistantText
          ? `${lastAssistantText}\n\n[Reached maxSteps=${maxSteps} before final completion.]`
          : `Worker reached maxSteps=${maxSteps} without producing a final completion message.`;
      }
    }

    const afterGit = await captureGitStatusSnapshot(resolvedCwd);
    const gitChangedFiles = diffGitStatusSnapshots(beforeGit, afterGit);
    const mergedFilesChanged = Array.from(
      new Set([...runtime.getFilesChanged(), ...gitChangedFiles]),
    ).sort();
    const gitDiffStat = await getGitDiffStat(resolvedCwd);

    const completedAt = new Date().toISOString();
    const durationMs = Date.now() - startMs;

    const updatedSession: WorkerSession = {
      sessionId,
      model: activeProfile.name,
      cwd: resolvedCwd,
      policy,
      systemPrompt,
      messages,
      createdAt: existingSession?.createdAt ?? startedAt,
      updatedAt: completedAt,
      runIds: [...(existingSession?.runIds ?? []), runId],
    };

    const result: WorkerRunResult = {
      runId,
      sessionId,
      model: activeProfile.name,
      modelId: activeProfile.modelId,
      protocol: activeProfile.protocol,
      engine: "agent",
      cwd: resolvedCwd,
      task: options.task,
      plan: options.plan,
      label: options.label,
      policy,
      status,
      summary: truncateToolOutput(summary, 16_000),
      error,
      filesChanged: mergedFilesChanged,
      commandsRun: runtime.getCommandsRun(),
      gitDiffStat,
      steps,
      totalSteps: turnsExecuted,
      usage: totalUsage,
      ...(fallbacks.length > 0 ? { fallbacks } : {}),
      startedAt,
      completedAt,
      durationMs,
    };

    await saveSession(dataDir, updatedSession, secretsToRedact);
    await saveRun(dataDir, result, secretsToRedact);
    return result;
  } finally {
    if (durationTimer) clearTimeout(durationTimer);
    cleanupAbort();
    unregisterActiveRun(runId);
  }
}
