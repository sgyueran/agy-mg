import path from "node:path";
import { redactSecretText, resolveApiKey, resolveHeaders } from "../config/store.js";
import { decideSystemOne, invokeModel } from "../protocols/index.js";
import { resolveImageAttachments } from "../protocols/images.js";
import type {
  ModelProfile,
  SystemOneRequest,
  TokenUsage,
  ToolPolicy,
  UnifiedMessage,
  UnifiedRequest,
  WorkerRunOptions,
  WorkerRunResult,
  WorkerSession,
  WorkerStepEvent,
} from "../types.js";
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
} from "./tools.js";

const DEFAULT_MAX_STEPS = 20;
const HARD_MAX_STEPS = 60;
const MAX_STEP_TOOL_OUTPUT_CHARS = 8_000;
const DEFAULT_GUARDRAIL_THRESHOLD = 0.5;
/** Trigger older tool-output compaction only once conversation grows past this char threshold */
const CONTEXT_COMPACT_CHAR_THRESHOLD = 120_000;
const CONTEXT_KEEP_RECENT_TOOL_OUTPUTS = 6;
const CONTEXT_COMPACT_MIN_TOOL_CHARS = 1_200;

export function isRetryableFallbackError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:HTTP\s*(?:429|502|503|504)|rate\s*limit|too\s*many\s*requests|timed?\s*out|idle\s*timeout|stream\s*error|overloaded|server_error|ETIMEDOUT|ECONNRESET|ECONNREFUSED|does\s*not\s*support\s*tools|tool_choice|tools?\s*(?:is|are)\s*not\s*supported)/i.test(
    msg,
  );
}

/**
 * Compacts stale large tool outputs when a long-running worker session grows past
 * `CONTEXT_COMPACT_CHAR_THRESHOLD`. Below the threshold, returns the original array
 * untouched so prompt-prefix caching stays byte-identical on normal runs.
 */
export function compactMessagesForContext(
  messages: UnifiedMessage[],
  thresholdChars = CONTEXT_COMPACT_CHAR_THRESHOLD,
): UnifiedMessage[] {
  let totalChars = 0;
  for (const m of messages) {
    totalChars += m.content.length + (m.reasoning?.length ?? 0);
  }
  if (totalChars <= thresholdChars) {
    return messages;
  }

  const toolIndices: number[] = [];
  messages.forEach((m, idx) => {
    if (m.role === "tool") toolIndices.push(idx);
  });
  const keepSet = new Set(toolIndices.slice(-CONTEXT_KEEP_RECENT_TOOL_OUTPUTS));

  return messages.map((m, idx) => {
    if (
      m.role === "tool" &&
      !keepSet.has(idx) &&
      m.content.length > CONTEXT_COMPACT_MIN_TOOL_CHARS
    ) {
      const preview = m.content.slice(0, 400).trimEnd();
      const omitted = m.content.length - preview.length;
      return {
        ...m,
        content: `${preview}\n... [compacted ${omitted} chars from ${m.toolName || "tool"}; re-read if needed]`,
      };
    }
    return m;
  });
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

function addTokenUsage(target: TokenUsage, delta?: TokenUsage): void {
  if (!delta) return;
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
}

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
      `Writable path scope (enforced — edits/writes/deletes outside these paths will be rejected):\n${options.writablePaths.map((p) => `- ${p}`).join("\n")}`,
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

  const emitStep = (event: WorkerStepEvent) => {
    steps.push(event);
    options.onStep?.(event);
  };

  for (let step = 1; step <= maxSteps; step++) {
    if (options.signal?.aborted) {
      status = "aborted";
      error = "Worker run aborted.";
      summary = lastAssistantText || error;
      break;
    }

    turnsExecuted = step;
    const stepStart = Date.now();
    const requestMessages = compactMessagesForContext(messages);

    let response;
    while (true) {
      const request: UnifiedRequest = {
        systemPrompt,
        messages: requestMessages,
        tools: toolDefs.length > 0 ? toolDefs : undefined,
        toolChoice: toolDefs.length > 0 ? "auto" : undefined,
        temperature: activeProfile.temperature,
        maxTokens: activeProfile.maxTokens,
        reasoningEffort: activeProfile.reasoningEffort,
        timeoutMs: options.timeoutMs ?? activeProfile.timeoutMs,
        stream: true,
        enablePromptCache: true,
      };

      try {
        response = await callModel(activeProfile, activeApiKey, request, options.signal);
        break;
      } catch (err: unknown) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = redactSecretText(rawMsg, secretsToRedact);
        if (isAbortError(err, options.signal)) {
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

    addTokenUsage(totalUsage, response.usage);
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
      usage: response.usage,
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
      status = "completed";
      summary = safeText.trim() || safeReasoning?.trim() || "(worker completed without text output)";
      break;
    }

    // If all tool calls in this turn are strictly read-only, execute them concurrently
    // while keeping steps & tool messages in deterministic original order.
    const allReadOnly =
      normalizedToolCalls.length > 1 &&
      normalizedToolCalls.every((tc) => !isMutatingTool(tc.name));

    if (allReadOnly) {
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
          const toolStart = Date.now();
          const execRes = await runtime.execute(tc.name, tc.arguments, options.signal);
          return { tc, execRes, toolDurationMs: Date.now() - toolStart };
        }),
      );

      for (const { tc, execRes, toolDurationMs } of parallelResults) {
        const redactedOutput = redactSecretText(execRes.output, secretsToRedact);
        const modelOutput = truncateToolOutput(redactedOutput);
        const stepOutput = truncateToolOutput(redactedOutput, MAX_STEP_TOOL_OUTPUT_CHARS);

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
    } else {
      // Execute mutating or single tool calls sequentially so edits & commands happen in deterministic order
      for (const tc of normalizedToolCalls) {
        if (options.signal?.aborted) {
          status = "aborted";
          error = "Worker run aborted during tool execution.";
          summary = lastAssistantText || error;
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
            options.signal,
          );
          addTokenUsage(totalUsage, guardRes.usage);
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
          const deniedMsg = `Tool call "${tc.name}" denied by System One guardrail: ${reason}`;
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
          continue;
        }
      }

      const toolStart = Date.now();
      const execRes = await runtime.execute(tc.name, tc.arguments, options.signal);
      const toolDurationMs = Date.now() - toolStart;
      const redactedOutput = redactSecretText(execRes.output, secretsToRedact);
      const modelOutput = truncateToolOutput(redactedOutput);
      const stepOutput = truncateToolOutput(redactedOutput, MAX_STEP_TOOL_OUTPUT_CHARS);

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
    }

    if (status === "aborted") {
      break;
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
}
