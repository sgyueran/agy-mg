import path from "node:path";
import {
  expandEnvString,
  getModel,
  getNativeRoleBinding,
  redactSecretText,
  resolveApiKey,
  resolveHeaders,
  resolveRoleChain,
} from "../config/store.js";
import { decideSystemOne, invokeModel } from "../protocols/index.js";
import { resolveImageAttachments } from "../protocols/images.js";
import type {
  AgyMgConfig,
  AskModelOptions,
  AskModelResult,
  ModelProfile,
  ParallelRunResult,
  ParallelTaskSpec,
  SystemOneDialect,
  SystemOneQuestion,
  SystemOneResponse,
  TokenUsage,
  ToolPolicy,
  UnifiedMessage,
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
} from "./active-runs.js";
import {
  isRetryableFallbackError,
  runAgentWorker,
  type AgentWorkerDeps,
} from "./agent-loop.js";
import { runCliBridgeWorker } from "./cli-bridge.js";
import {
  generateRunId,
  generateSessionId,
  loadSession,
  saveRun,
  saveSession,
} from "./session-store.js";
import { truncateToolOutput } from "./tools.js";
import { estimateTokenCostUsd } from "./usage-stats.js";

export type WorkerDispatchDeps = AgentWorkerDeps;

export interface AskModelRequestOptions extends AskModelOptions {
  /** Optional multi-turn message history (if provided, prompt is appended when non-empty) */
  messages?: UnifiedMessage[];
}

export interface SystemOneDecisionOptions {
  model: string;
  state: string;
  questions: SystemOneQuestion[];
  dialect?: SystemOneDialect;
  imageUrl?: string;
  timeoutMs?: number;
  context?: Record<string, unknown>;
  /** Optional dataDir for logging the decision run record */
  dataDir?: string;
  /** Optional cwd recorded on the run record */
  cwd?: string;
  signal?: AbortSignal;
}

export interface SystemOneDecisionResult extends SystemOneResponse {
  runId: string;
  modelAlias: string;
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

function collectProfileSecrets(
  profile: ModelProfile | undefined,
  apiKey: string | undefined,
  env: NodeJS.ProcessEnv,
): Array<string | undefined> {
  const secrets: Array<string | undefined> = [];
  pushSecretValue(secrets, apiKey);
  if (!profile) return secrets;
  if (!apiKey) {
    pushSecretValue(secrets, resolveApiKey(profile, env));
  }
  const resolvedHeaders = resolveHeaders(profile.headers, env);
  for (const [key, val] of Object.entries(resolvedHeaders)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      pushSecretValue(secrets, val);
    }
  }
  if (profile.cliBridge?.env) {
    for (const [key, rawVal] of Object.entries(profile.cliBridge.env)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        pushSecretValue(secrets, expandEnvString(rawVal, env));
      }
    }
  }
  return secrets;
}

function requireConfiguredModel(config: AgyMgConfig, modelAlias: string): ModelProfile {
  const profile = getModel(config, modelAlias);
  if (!profile) {
    const available = Object.keys(config.models);
    const hint =
      available.length > 0
        ? `Available models: ${available.join(", ")}.`
        : "No models are configured yet. Add one via `models` tool or `agy-mg models add`.";
    throw new Error(`Model "${modelAlias}" not found in agy-mg config. ${hint}`);
  }
  return profile;
}

async function runDirectWorker(
  profile: ModelProfile,
  dataDir: string | undefined,
  options: WorkerRunOptions,
  deps?: WorkerDispatchDeps,
): Promise<WorkerRunResult> {
  const env = deps?.env ?? process.env;
  const callModel = deps?.invokeModel ?? invokeModel;

  const startMs = Date.now();
  const startedAt = new Date(startMs).toISOString();
  const runId = generateRunId();
  const resolvedCwd = path.resolve(options.cwd);
  const policy: ToolPolicy = options.policy ?? profile.toolPolicy ?? "read-only";
  const apiKey = resolveApiKey(profile, env);
  const secrets = collectProfileSecrets(profile, apiKey, env);

  const existingSession = options.sessionId
    ? await loadSession(dataDir, options.sessionId)
    : undefined;
  const sessionId = options.sessionId || generateSessionId();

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
      totalTokens: 0,
    },
    runController,
  );

  try {
    const systemParts: string[] = [];
    if (profile.systemPrompt?.trim()) systemParts.push(profile.systemPrompt.trim());
    if (options.plan?.trim()) systemParts.push(`Lead model plan:\n${options.plan.trim()}`);
    if (options.files && options.files.length > 0) {
      systemParts.push(`Relevant files:\n${options.files.map((f) => `- ${f}`).join("\n")}`);
    }
    const systemPrompt =
      existingSession?.systemPrompt ?? (systemParts.join("\n\n") || undefined);

    const messages: UnifiedMessage[] = existingSession
      ? [...existingSession.messages]
      : [];
    const attachedImages = options.images?.length
      ? await resolveImageAttachments(options.images, resolvedCwd)
      : [];
    messages.push({
      role: "user",
      content: options.task,
      ...(attachedImages.length > 0 ? { images: attachedImages } : {}),
    });

    const steps: WorkerStepEvent[] = [];
    let status: WorkerRunResult["status"] = "completed";
    let summary = "";
    let error: string | undefined;
    let usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

    try {
      const res = await callModel(
        profile,
        apiKey,
        {
          systemPrompt,
          messages,
          temperature: profile.temperature,
          maxTokens: profile.maxTokens,
          reasoningEffort: profile.reasoningEffort,
          timeoutMs: options.timeoutMs ?? profile.timeoutMs,
          stream: true,
          enablePromptCache: true,
        },
        runSignal,
      );

      const safeText = redactSecretText(res.text || "", secrets);
      const safeReasoning = res.reasoning
        ? redactSecretText(res.reasoning, secrets)
        : undefined;
      if (res.usage) {
        const cost =
          res.usage.estimatedCostUsd ?? estimateTokenCostUsd(res.usage, profile.pricing);
        usage = {
          ...res.usage,
          ...(cost !== undefined ? { estimatedCostUsd: cost } : {}),
        };
        updateActiveRun(runId, { totalTokens: usage.totalTokens });
      }
      summary = safeText.trim() || safeReasoning?.trim() || "(empty response)";
      messages.push({
        role: "assistant",
        content: safeText,
        reasoning: safeReasoning,
      });

      const stepEvent: WorkerStepEvent = {
        step: 1,
        timestamp: new Date().toISOString(),
        kind: "assistant",
        text: safeText || undefined,
        reasoning: safeReasoning,
        usage: res.usage ? usage : undefined,
        durationMs: res.latencyMs ?? Date.now() - startMs,
      };
      steps.push(stepEvent);
      options.onStep?.(stepEvent);
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactSecretText(rawMsg, secrets);
      if (runSignal.aborted || (err instanceof Error && err.name === "AbortError")) {
        status = "aborted";
        error = "Direct worker run aborted.";
      } else {
        status = "error";
        error = safeMsg;
      }
      summary = error;
      const errEvent: WorkerStepEvent = {
        step: 1,
        timestamp: new Date().toISOString(),
        kind: "error",
        text: error,
        isError: true,
        durationMs: Date.now() - startMs,
      };
      steps.push(errEvent);
      options.onStep?.(errEvent);
    }

    const completedAt = new Date().toISOString();
    const durationMs = Date.now() - startMs;

    const updatedSession: WorkerSession = {
      sessionId,
      model: profile.name,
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
      model: profile.name,
      modelId: profile.modelId,
      protocol: profile.protocol,
      engine: "direct",
      cwd: resolvedCwd,
      task: options.task,
      plan: options.plan,
      label: options.label,
      policy,
      status,
      summary: truncateToolOutput(summary, 16_000),
      error,
      filesChanged: [],
      commandsRun: [],
      steps,
      totalSteps: 1,
      usage,
      startedAt,
      completedAt,
      durationMs,
    };

    await saveSession(dataDir, updatedSession, secrets);
    await saveRun(dataDir, result, secrets);
    return result;
  } finally {
    cleanupAbort();
    unregisterActiveRun(runId);
  }
}

/**
 * High-level worker dispatcher routing across `agent`, `direct`, and `cli` engines.
 * Rejects `system_one` profiles with a clear hint to use `decide` / `runSystemOneDecision`.
 */
export async function dispatchWorker(
  config: AgyMgConfig,
  dataDir: string | undefined,
  options: WorkerRunOptions,
  deps?: WorkerDispatchDeps,
): Promise<WorkerRunResult> {
  const nativeBinding = getNativeRoleBinding(config, options.model);
  if (nativeBinding) {
    const swarmHint = nativeBinding.swarmModelId ? ` (swarm model="${nativeBinding.swarmModelId}")` : "";
    throw new Error(
      `Role "${nativeBinding.role}" is bound to Antigravity built-in model "${nativeBinding.native.label}" (${nativeBinding.native.id}${
        nativeBinding.thinkingLevel ? `:${nativeBinding.thinkingLevel}` : ""
      })${swarmHint}. Execute this role natively in Antigravity (e.g. swarm model="${
        nativeBinding.swarmModelId ?? nativeBinding.native.subagentModel
      }" or invoke_subagent Model="${nativeBinding.native.subagentModel}") instead of external mg_dispatch.`,
    );
  }

  const chain = resolveRoleChain(config, options.model);
  if (chain.length === 0) {
    requireConfiguredModel(config, options.model);
  }
  const runnableChain = chain.filter((c) => c.profile.protocol !== "system_one");
  if (runnableChain.length === 0) {
    const first = chain[0]!.profile;
    throw new Error(
      `Model "${first.name}" uses protocol "system_one", which is designed for fast structured decisions (noul/choice/score/box) rather than coding worker execution. Use the "decide" tool (or runSystemOneDecision) instead, or pass "${first.name}" as guardrailModel on a coding worker.`,
    );
  }

  let guardrailProfile: ModelProfile | undefined;
  if (options.guardrailModel) {
    guardrailProfile = requireConfiguredModel(config, options.guardrailModel);
    if (guardrailProfile.protocol !== "system_one") {
      throw new Error(
        `Guardrail model "${guardrailProfile.name}" has protocol "${guardrailProfile.protocol}", but guardrailModel requires a "system_one" profile.`,
      );
    }
  }

  const firstProfile = runnableChain[0]!.profile;

  // For `agent` engine, run mid-loop single-step fallback inside runAgentWorker so
  // partial edits & conversation context are preserved instead of restarting from step 1.
  if (firstProfile.engine === "agent") {
    const agentFallbacks = runnableChain
      .slice(1)
      .map((c) => c.profile)
      .filter((p) => p.engine === "agent");
    return runAgentWorker({
      profile: firstProfile,
      fallbackProfiles: agentFallbacks,
      guardrailProfile,
      dataDir,
      options,
      deps,
    });
  }

  const executeOne = async (profile: ModelProfile): Promise<WorkerRunResult> => {
    if (profile.engine === "cli") {
      return runCliBridgeWorker(profile, dataDir, options);
    }
    if (profile.engine === "direct") {
      return runDirectWorker(profile, dataDir, options, deps);
    }
    return runAgentWorker({
      profile,
      guardrailProfile,
      dataDir,
      options,
      deps,
    });
  };

  const canFallback = !options.sessionId && runnableChain.length > 1;
  let lastError: unknown;
  let fallbackReason: string | undefined;

  for (let i = 0; i < runnableChain.length; i++) {
    const candidate = runnableChain[i]!;
    try {
      const result = await executeOne(candidate.profile);
      if (
        result.status === "error" &&
        canFallback &&
        i < runnableChain.length - 1 &&
        isRetryableFallbackError(result.error ?? result.summary)
      ) {
        fallbackReason = `${candidate.profile.name} failed (${result.error ?? result.summary})`;
        continue;
      }
      if (i > 0 && fallbackReason) {
        result.fallbacks = [...(result.fallbacks ?? []), `${runnableChain[0]!.profile.name} -> ${candidate.profile.name} (${fallbackReason})`];
        result.summary = `[OMP fallback -> ${candidate.profile.name}; previous: ${fallbackReason}]\n${result.summary}`;
      }
      return result;
    } catch (err: unknown) {
      lastError = err;
      if (canFallback && i < runnableChain.length - 1 && isRetryableFallbackError(err)) {
        fallbackReason = `${candidate.profile.name} threw (${err instanceof Error ? err.message : String(err)})`;
        continue;
      }
      throw err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export interface ParallelDispatchOptions {
  signal?: AbortSignal;
  onProgress?: (info: {
    completed: number;
    total: number;
    taskIndex: number;
    label: string;
    event: WorkerStepEvent;
  }) => void;
}

/**
 * Dispatches multiple independent worker tasks concurrently with bounded concurrency.
 */
export async function dispatchParallelWorkers(
  config: AgyMgConfig,
  dataDir: string | undefined,
  tasks: ParallelTaskSpec[],
  concurrency = 3,
  deps?: WorkerDispatchDeps,
  runOptions?: ParallelDispatchOptions,
): Promise<ParallelRunResult> {
  const startMs = Date.now();
  if (tasks.length === 0) {
    return {
      totalTasks: 0,
      succeeded: 0,
      failed: 0,
      durationMs: 0,
      results: [],
    };
  }

  const total = tasks.length;
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 3, 16, total));
  const results = new Array<WorkerRunResult>(total);
  let nextIndex = 0;
  let completedCount = 0;

  async function workerSlot(): Promise<void> {
    while (true) {
      const idx = nextIndex++;
      if (idx >= total) return;
      const spec = tasks[idx]!;
      const label = spec.label || spec.model || `task-${idx + 1}`;
      const taskStart = Date.now();
      const env = deps?.env ?? process.env;
      const profile = getModel(config, spec.model);
      const guardrailProfile = spec.guardrailModel
        ? getModel(config, spec.guardrailModel)
        : undefined;
      const secrets = [
        ...collectProfileSecrets(profile, undefined, env),
        ...collectProfileSecrets(guardrailProfile, undefined, env),
      ];

      // Skip launching queued tasks if the parallel batch was already aborted
      if (runOptions?.signal?.aborted) {
        const now = new Date().toISOString();
        const abortMessage = "Parallel worker task aborted before launch.";
        const abortEvent: WorkerStepEvent = {
          step: 1,
          timestamp: now,
          kind: "error",
          text: abortMessage,
          isError: true,
          durationMs: 0,
        };
        const abortedRun: WorkerRunResult = {
          runId: generateRunId(),
          sessionId: redactSecretText(spec.sessionId || generateSessionId(), secrets),
          model: spec.model,
          modelId: profile?.modelId ?? spec.model,
          protocol: profile?.protocol ?? "openai",
          engine: profile?.engine ?? "agent",
          cwd: path.resolve(spec.cwd),
          task: spec.task,
          plan: spec.plan,
          label: spec.label,
          policy: spec.policy ?? profile?.toolPolicy ?? "workspace-write",
          status: "aborted",
          summary: abortMessage,
          error: abortMessage,
          filesChanged: [],
          commandsRun: [],
          steps: [abortEvent],
          totalSteps: 0,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          startedAt: now,
          completedAt: now,
          durationMs: 0,
        };
        await saveRun(dataDir, abortedRun, secrets).catch(() => undefined);
        results[idx] = abortedRun;
        completedCount++;
        runOptions?.onProgress?.({
          completed: completedCount,
          total,
          taskIndex: idx,
          label,
          event: abortEvent,
        });
        continue;
      }

      try {
        results[idx] = await dispatchWorker(
          config,
          dataDir,
          {
            ...spec,
            signal: runOptions?.signal,
            onStep: runOptions?.onProgress
              ? (event) => {
                  runOptions.onProgress?.({
                    completed: completedCount,
                    total,
                    taskIndex: idx,
                    label,
                    event,
                  });
                }
              : undefined,
          },
          deps,
        );
        completedCount++;
      } catch (err: unknown) {
        const now = new Date().toISOString();
        const rawMessage = err instanceof Error ? err.message : String(err);
        const message = redactSecretText(rawMessage, secrets);
        const isAborted =
          Boolean(runOptions?.signal?.aborted) ||
          (err instanceof Error && err.name === "AbortError");
        const errEvent: WorkerStepEvent = {
          step: 1,
          timestamp: now,
          kind: "error",
          text: message,
          isError: true,
          durationMs: Date.now() - taskStart,
        };
        const errorRun: WorkerRunResult = {
          runId: generateRunId(),
          sessionId: redactSecretText(spec.sessionId || generateSessionId(), secrets),
          model: spec.model,
          modelId: profile?.modelId ?? spec.model,
          protocol: profile?.protocol ?? "openai",
          engine: profile?.engine ?? "agent",
          cwd: path.resolve(spec.cwd),
          task: spec.task,
          plan: spec.plan,
          label: spec.label,
          policy: spec.policy ?? profile?.toolPolicy ?? "workspace-write",
          status: isAborted ? "aborted" : "error",
          summary: message,
          error: message,
          filesChanged: [],
          commandsRun: [],
          steps: [errEvent],
          totalSteps: 1,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          startedAt: new Date(taskStart).toISOString(),
          completedAt: now,
          durationMs: Date.now() - taskStart,
        };
        await saveRun(dataDir, errorRun, secrets).catch(() => undefined);
        results[idx] = errorRun;
        completedCount++;
        runOptions?.onProgress?.({
          completed: completedCount,
          total,
          taskIndex: idx,
          label,
          event: errEvent,
        });
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => workerSlot()));

  const succeeded = results.filter((r) => r.status === "completed").length;
  const failed = results.length - succeeded;

  return {
    totalTasks: results.length,
    succeeded,
    failed,
    durationMs: Date.now() - startMs,
    results,
  };
}

/**
 * Direct single-turn or multi-turn model call without running the worker tool loop.
 */
export async function askModel(
  config: AgyMgConfig,
  options: AskModelRequestOptions,
  deps?: WorkerDispatchDeps,
): Promise<AskModelResult> {
  const env = deps?.env ?? process.env;
  const callModel = deps?.invokeModel ?? invokeModel;
  const nativeBinding = getNativeRoleBinding(config, options.model);
  if (nativeBinding) {
    const swarmHint = nativeBinding.swarmModelId ? ` (swarm model="${nativeBinding.swarmModelId}")` : "";
    throw new Error(
      `Role "${nativeBinding.role}" is bound to Antigravity built-in model "${nativeBinding.native.label}" (${nativeBinding.native.id}${
        nativeBinding.thinkingLevel ? `:${nativeBinding.thinkingLevel}` : ""
      })${swarmHint}. Execute this role natively in Antigravity (e.g. swarm model="${
        nativeBinding.swarmModelId ?? nativeBinding.native.subagentModel
      }" or invoke_subagent Model="${nativeBinding.native.subagentModel}") instead of external mg_dispatch.`,
    );
  }

  const chain = resolveRoleChain(config, options.model);
  if (chain.length === 0) {
    requireConfiguredModel(config, options.model);
  }
  const runnableChain = chain.filter((c) => c.profile.engine !== "cli");
  if (runnableChain.length === 0) {
    const first = chain[0]!.profile;
    throw new Error(
      `Model "${first.name}" uses engine "cli". Use dispatchWorker (or the "dispatch" tool) instead of askModel.`,
    );
  }

  const messages: UnifiedMessage[] = options.messages ? [...options.messages] : [];
  const attachedImages = options.images?.length
    ? await resolveImageAttachments(options.images, options.cwd)
    : [];
  if (options.prompt && options.prompt.length > 0) {
    messages.push({
      role: "user",
      content: options.prompt,
      ...(attachedImages.length > 0 ? { images: attachedImages } : {}),
    });
  } else if (attachedImages.length > 0) {
    messages.push({
      role: "user",
      content: "",
      images: attachedImages,
    });
  }
  if (messages.length === 0) {
    throw new Error("askModel requires a non-empty prompt or messages array.");
  }

  const startMs = Date.now();
  let lastError: unknown;

  for (let i = 0; i < runnableChain.length; i++) {
    const profile = runnableChain[i]!.profile;
    const apiKey = resolveApiKey(profile, env);
    const systemPrompt =
      options.systemPrompt !== undefined ? options.systemPrompt : profile.systemPrompt;
    const secrets = collectProfileSecrets(profile, apiKey, env);

    try {
      const res = await callModel(
        profile,
        apiKey,
        {
          systemPrompt,
          messages,
          temperature: options.temperature ?? profile.temperature,
          maxTokens: options.maxTokens ?? profile.maxTokens,
          reasoningEffort: options.reasoningEffort ?? profile.reasoningEffort,
          timeoutMs: options.timeoutMs ?? profile.timeoutMs,
          stream: true,
          enablePromptCache: true,
        },
        options.signal,
      );

      const usageWithCost: TokenUsage | undefined = res.usage
        ? {
            ...res.usage,
            ...(() => {
              const cost =
                res.usage.estimatedCostUsd ??
                estimateTokenCostUsd(res.usage, profile.pricing);
              return cost !== undefined ? { estimatedCostUsd: cost } : {};
            })(),
          }
        : undefined;

      return {
        model: profile.name,
        modelId: res.model || profile.modelId,
        protocol: profile.protocol,
        text: redactSecretText(res.text || "", secrets),
        reasoning: res.reasoning ? redactSecretText(res.reasoning, secrets) : undefined,
        usage: usageWithCost,
        latencyMs: res.latencyMs ?? Date.now() - startMs,
      };
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactSecretText(rawMsg, secrets);
      const safeErr = safeMsg !== rawMsg ? new Error(safeMsg) : err;
      lastError = safeErr;
      if (i < runnableChain.length - 1 && isRetryableFallbackError(safeErr)) {
        continue;
      }
      throw safeErr;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Executes a System One structured decision request and persists a run record.
 */
export async function runSystemOneDecision(
  config: AgyMgConfig,
  options: SystemOneDecisionOptions,
  dataDirOverride?: string,
  deps?: WorkerDispatchDeps,
): Promise<SystemOneDecisionResult> {
  const env = deps?.env ?? process.env;
  const callDecide = deps?.decideSystemOne ?? decideSystemOne;
  const profile = requireConfiguredModel(config, options.model);

  if (profile.protocol !== "system_one") {
    throw new Error(
      `Model "${profile.name}" has protocol "${profile.protocol}", expected "system_one". Configure a System One model profile to use decide.`,
    );
  }

  const apiKey = resolveApiKey(profile, env);
  const secrets = collectProfileSecrets(profile, apiKey, env);
  const dataDir = dataDirOverride ?? options.dataDir;
  const startMs = Date.now();
  const startedAt = new Date(startMs).toISOString();
  const runId = generateRunId();
  const sessionId = generateSessionId();
  const cwd = path.resolve(options.cwd ?? process.cwd());

  try {
    const res = await callDecide(
      profile,
      apiKey,
      {
        state: options.state,
        questions: options.questions,
        dialect: options.dialect ?? profile.systemOneDialect,
        imageUrl: options.imageUrl,
        timeoutMs: options.timeoutMs ?? profile.timeoutMs,
        context: options.context,
      },
      options.signal,
    );

    const completedAt = new Date().toISOString();
    const durationMs = res.latencyMs ?? Date.now() - startMs;
    const summaryLines = res.answers.map((ans) => {
      if (ans.type === "noul") {
        return `${ans.id}: ${String(ans.value)} (p=${
          ans.probability !== undefined ? ans.probability.toFixed(3) : "n/a"
        })`;
      }
      if (ans.type === "choice") {
        return `${ans.id}: ${ans.choice ?? "n/a"}`;
      }
      if (ans.type === "score") {
        return `${ans.id}: ${ans.level ?? ans.score ?? "n/a"}`;
      }
      return `${ans.id}: box=${JSON.stringify(ans.box ?? ans.boxes ?? null)}`;
    });

    const summaryText = redactSecretText(
      summaryLines.length > 0
        ? `System One (${res.dialectUsed}): ${summaryLines.join("; ")}`
        : `System One (${res.dialectUsed}) returned 0 answers.`,
      secrets,
    );

    const decisionUsage: TokenUsage = res.usage
      ? {
          ...res.usage,
          ...(() => {
            const cost =
              res.usage.estimatedCostUsd ??
              estimateTokenCostUsd(res.usage, profile.pricing);
            return cost !== undefined ? { estimatedCostUsd: cost } : {};
          })(),
        }
      : { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

    const runRecord: WorkerRunResult = {
      runId,
      sessionId,
      model: profile.name,
      modelId: res.model || profile.modelId,
      protocol: "system_one",
      engine: profile.engine,
      cwd,
      task: truncateToolOutput(options.state, 1000),
      policy: "read-only",
      status: "completed",
      summary: summaryText,
      filesChanged: [],
      commandsRun: [],
      steps: [
        {
          step: 1,
          timestamp: completedAt,
          kind: "assistant",
          text: summaryText,
          usage: res.usage ? decisionUsage : undefined,
          durationMs,
        },
      ],
      totalSteps: 1,
      usage: decisionUsage,
      startedAt,
      completedAt,
      durationMs,
    };

    await saveRun(dataDir, runRecord, secrets);

    return {
      ...res,
      usage: res.usage ? decisionUsage : undefined,
      answers: res.answers.map((ans) =>
        ans.rationale
          ? { ...ans, rationale: redactSecretText(ans.rationale, secrets) }
          : ans,
      ),
      runId,
      modelAlias: profile.name,
    };
  } catch (err: unknown) {
    const completedAt = new Date().toISOString();
    const durationMs = Date.now() - startMs;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactSecretText(rawMsg, secrets);

    const runRecord: WorkerRunResult = {
      runId,
      sessionId,
      model: profile.name,
      modelId: profile.modelId,
      protocol: "system_one",
      engine: profile.engine,
      cwd,
      task: truncateToolOutput(options.state, 1000),
      policy: "read-only",
      status: "error",
      summary: safeMsg,
      error: safeMsg,
      filesChanged: [],
      commandsRun: [],
      steps: [
        {
          step: 1,
          timestamp: completedAt,
          kind: "error",
          text: safeMsg,
          isError: true,
          durationMs,
        },
      ],
      totalSteps: 1,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      startedAt,
      completedAt,
      durationMs,
    };

    await saveRun(dataDir, runRecord, secrets);
    if (safeMsg !== rawMsg) {
      throw new Error(safeMsg);
    }
    throw err;
  }
}
