import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { runDoctor } from "../config/doctor.js";
import { buildMagpieModelProfiles, detectMagpie } from "../config/magpie.js";
import { MODEL_PRESETS, createProfileFromPreset } from "../config/presets.js";
import {
  deleteModel,
  expandEnvString,
  getModel,
  isMaskedPlaceholder,
  loadConfig,
  maskConfig,
  maskModelProfile,
  redactSecretText,
  resolveApiKey,
  resolveDataDir,
  updateSettings,
  upsertModel,
} from "../config/store.js";
import {
  fetchRemoteModels,
  testModelConnection,
  testModelToolCalling,
} from "../protocols/index.js";
import type {
  CliBridgeConfig,
  MaskedModelProfile,
  ModelPricing,
  ModelProfile,
  ParallelRunResult,
  ParallelTaskSpec,
  SystemOneQuestion,
  WorkerRunResult,
  WorkerStepEvent,
} from "../types.js";
import {
  askModel,
  dispatchParallelWorkers,
  dispatchWorker,
  runSystemOneDecision,
} from "../worker/dispatcher.js";
import { cancelActiveRun, listActiveRuns } from "../worker/active-runs.js";
import { getRun, listRuns } from "../worker/session-store.js";
import { aggregateUsageStats } from "../worker/usage-stats.js";
import {
  APP_RESOURCE_MIME_TYPE,
  APP_RESOURCE_URI,
  loadAppHtml,
} from "./app-html.js";

const SERVER_NAME = "agy-mg";
const SERVER_VERSION = "0.3.0";

/** Keep CallToolResult well below Antigravity's 1 MiB trajectory cap */
const MAX_STRUCTURED_BYTES = 260_000;
const MAX_STEP_TEXT_CHARS = 4_000;
const MAX_DETAIL_BYTES = 750_000;

const PROTOCOL_SCHEMA = z.enum([
  "openai",
  "responses",
  "anthropic",
  "gemini",
  "system_one",
]);
const ENGINE_SCHEMA = z.enum(["agent", "direct", "cli"]);
const POLICY_SCHEMA = z.enum(["read-only", "workspace-write", "full"]);
const DIALECT_SCHEMA = z.enum(["auto", "systemone", "decisions"]);
const CLI_PRESET_SCHEMA = z.enum(["claude", "codex", "opencode", "custom"]);

const CLI_BRIDGE_SCHEMA = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  promptMode: z.enum(["arg", "stdin"]).default("arg"),
  preset: CLI_PRESET_SCHEMA.optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const MODEL_PRICING_SCHEMA = z.object({
  inputPer1M: z.number().min(0).optional(),
  outputPer1M: z.number().min(0).optional(),
  cachedInputPer1M: z.number().min(0).optional(),
  cacheWritePer1M: z.number().min(0).optional(),
});

const SYSTEM_ONE_QUESTION_SCHEMA = z.object({
  id: z.string().min(1),
  type: z.enum(["noul", "choice", "score", "box"]),
  question: z.string().min(1),
  options: z.array(z.string()).optional(),
  levels: z.array(z.string()).optional(),
  minScore: z.number().optional(),
  maxScore: z.number().optional(),
  target: z.string().optional(),
  imageUrl: z.string().optional(),
  threshold: z.number().min(0).max(1).optional(),
});

const PARALLEL_TASK_SCHEMA = z.object({
  model: z.string().min(1),
  task: z.string().min(1),
  plan: z.string().optional(),
  cwd: z.string().min(1),
  sessionId: z.string().optional(),
  policy: POLICY_SCHEMA.optional(),
  maxSteps: z.number().int().min(1).max(60).optional(),
  files: z.array(z.string()).optional(),
  writablePaths: z.array(z.string()).optional(),
  images: z.array(z.string()).optional(),
  guardrailModel: z.string().optional(),
  guardrailThreshold: z.number().min(0).max(1).optional(),
  timeoutMs: z.number().int().positive().optional(),
  maxCostUsd: z.number().positive().optional(),
  maxTotalTokens: z.number().int().positive().optional(),
  maxDurationMs: z.number().int().positive().optional(),
  label: z.string().optional(),
});

export interface AgyMgServerOptions {
  dataDir?: string;
}

function truncateText(text: string | undefined, maxChars: number): {
  value: string | undefined;
  truncated: boolean;
} {
  if (text === undefined) return { value: undefined, truncated: false };
  if (text.length <= maxChars) return { value: text, truncated: false };
  return {
    value: `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`,
    truncated: true,
  };
}

function compactStep(step: WorkerStepEvent, maxChars: number): {
  step: WorkerStepEvent;
  truncated: boolean;
} {
  const tText = truncateText(step.text, maxChars);
  const tReasoning = truncateText(step.reasoning, maxChars);
  const tOut = truncateText(step.toolOutput, maxChars);
  const tReason = truncateText(step.guardrailReason, maxChars);
  return {
    step: {
      ...step,
      text: tText.value,
      reasoning: tReasoning.value,
      toolOutput: tOut.value,
      guardrailReason: tReason.value,
    },
    truncated:
      tText.truncated ||
      tReasoning.truncated ||
      tOut.truncated ||
      tReason.truncated,
  };
}

function boundWorkerRunForTransport(
  run: WorkerRunResult,
  byteBudget = MAX_STRUCTURED_BYTES,
): { run: WorkerRunResult; truncated: boolean } {
  let truncated = false;
  const tSummary = truncateText(run.summary, 16_000);
  const tDiff = truncateText(run.gitDiffStat, 16_000);
  if (tSummary.truncated || tDiff.truncated) truncated = true;

  let steps = run.steps.map((s) => {
    const c = compactStep(s, MAX_STEP_TEXT_CHARS);
    if (c.truncated) truncated = true;
    return c.step;
  });

  let candidate: WorkerRunResult = {
    ...run,
    summary: tSummary.value ?? "",
    gitDiffStat: tDiff.value,
    steps,
  };

  if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= byteBudget) {
    return { run: candidate, truncated };
  }

  // Tighter pass on step payloads if still over budget
  truncated = true;
  steps = run.steps.map((s) => compactStep(s, 800).step);
  candidate = { ...candidate, steps };
  if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= byteBudget) {
    return { run: candidate, truncated };
  }

  // Keep head + tail steps so result always stays safely under Antigravity's 1 MiB cap
  const trimmedSteps =
    steps.length > 20 ? [...steps.slice(0, 6), ...steps.slice(-14)] : steps;
  candidate = {
    ...candidate,
    summary: truncateText(candidate.summary, 4_000).value ?? "",
    gitDiffStat: truncateText(candidate.gitDiffStat, 4_000).value,
    steps: trimmedSteps.map((s) => compactStep(s, 300).step),
  };
  return { run: candidate, truncated: true };
}

function boundParallelResultForTransport(
  parallel: ParallelRunResult,
): { parallel: ParallelRunResult; truncated: boolean } {
  const perTaskBudget = Math.max(
    16_000,
    Math.floor(MAX_STRUCTURED_BYTES / Math.max(1, parallel.results.length)),
  );
  let truncated = false;
  const results = parallel.results.map((r) => {
    const bounded = boundWorkerRunForTransport(r, perTaskBudget);
    if (bounded.truncated) truncated = true;
    return bounded.run;
  });
  return {
    parallel: {
      ...parallel,
      results,
    },
    truncated,
  };
}

function formatCacheStats(usage?: {
  inputTokens?: number;
  cachedInputTokens?: number;
}): string {
  const cached = usage?.cachedInputTokens ?? 0;
  const input = usage?.inputTokens ?? 0;
  if (cached <= 0 || input <= 0) return "";
  const pct = Math.min(100, (cached / input) * 100).toFixed(1);
  return `, cache=${cached} (${pct}%)`;
}

function formatDispatchTextSummary(run: WorkerRunResult): string {
  const cachePart = formatCacheStats(run.usage);
  const costPart =
    typeof run.usage.estimatedCostUsd === "number" && run.usage.estimatedCostUsd > 0
      ? ` | cost: ~$${run.usage.estimatedCostUsd.toFixed(4)}`
      : "";
  const lines: string[] = [
    `[agy-mg] ${run.model} (${run.protocol}/${run.engine}) — ${run.status}`,
    `runId: ${run.runId} | sessionId: ${run.sessionId}`,
    `steps: ${run.totalSteps} | duration: ${run.durationMs}ms | tokens: ${run.usage.totalTokens} (in=${run.usage.inputTokens}, out=${run.usage.outputTokens}${cachePart})${costPart} | policy: ${run.policy}`,
  ];
  if (run.fallbacks && run.fallbacks.length > 0) {
    lines.push(`fallbacks: ${run.fallbacks.join(" ; ")}`);
  }
  if (run.error) {
    lines.push(`error: ${run.error}`);
  }
  lines.push("", "Summary:", run.summary || "(empty summary)");
  if (run.filesChanged.length > 0) {
    lines.push("", `Files changed (${run.filesChanged.length}):`, ...run.filesChanged.map((f) => `- ${f}`));
  } else {
    lines.push("", "Files changed: none");
  }
  if (run.gitDiffStat) {
    lines.push("", "Git diff stat:", run.gitDiffStat);
  }
  if (run.commandsRun.length > 0) {
    lines.push("", `Commands run (${run.commandsRun.length}):`, ...run.commandsRun.map((c) => `- ${c}`));
  }
  return lines.join("\n");
}

/** Adaptive per-task inline summary budget: 1200..4000 chars, ~12k chars total */
export function parallelSummaryBudget(taskCount: number): number {
  return Math.max(1200, Math.min(4000, Math.floor(12000 / Math.max(1, taskCount))));
}

function normalizeSummaryText(text: string, maxChars: number): string {
  const cleaned = text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars).trimEnd()}\n… [truncated ${cleaned.length - maxChars} chars; see runId for full trace]`;
}

export function formatParallelTextSummary(parallel: ParallelRunResult): string {
  const budget = parallelSummaryBudget(parallel.results.length);
  const lines: string[] = [
    `[agy-mg parallel] ${parallel.succeeded}/${parallel.totalTasks} succeeded (${parallel.failed} failed) in ${parallel.durationMs}ms`,
  ];
  for (const r of parallel.results) {
    const tag = r.label ? `${r.label} (${r.model})` : r.model;
    const files = r.filesChanged.length > 0 ? r.filesChanged.join(", ") : "none";
    const cachePart = formatCacheStats(r.usage);
    const fbPart = r.fallbacks?.length ? ` | fallbacks=${r.fallbacks.length}` : "";
    lines.push(
      "",
      `- ${tag}: ${r.status} | runId=${r.runId} | sessionId=${r.sessionId} | tok=${r.usage.totalTokens}${cachePart}${fbPart} | files=${files}`,
    );
    if (r.error && r.error !== r.summary) {
      lines.push(`  error: ${normalizeSummaryText(r.error, 600).replace(/\n/g, "\n  ")}`);
    }
    const summary = normalizeSummaryText(r.summary || r.error || "", budget);
    if (summary) {
      lines.push(summary.replace(/^/gm, "  "));
    } else {
      lines.push("  (empty summary)");
    }
  }
  return lines.join("\n");
}

type ProgressExtra = {
  _meta?: { progressToken?: string | number };
  sendNotification: (notification: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }) => Promise<void>;
};

function describeStepEvent(event: WorkerStepEvent): string {
  const parts: string[] = [event.kind];
  if (event.toolName) parts.push(event.toolName);
  const text = (event.text ?? event.toolOutput ?? event.guardrailReason ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const head = parts.join(" ");
  return text ? `${head}: ${text.slice(0, 160)}` : head;
}

/**
 * Builds a progress notifier that never throws and keeps progress strictly
 * increasing (MCP spec) even when several events share the same step number.
 */
function createProgressNotifier(extra: ProgressExtra) {
  const token = extra._meta?.progressToken;
  let last = 0;
  return (progress: number, total: number | undefined, message: string): void => {
    if (token === undefined) return;
    let next = Math.max(progress, last + 0.001);
    if (total !== undefined && progress < total) next = Math.min(next, total - 0.001);
    if (next <= last) next = last + 0.0001;
    last = next;
    try {
      void extra
        .sendNotification({
          method: "notifications/progress",
          params: {
            progressToken: token,
            progress: Number(next.toFixed(4)),
            ...(total !== undefined ? { total } : {}),
            message: redactSecretText(message).slice(0, 400),
          },
        })
        .catch(() => undefined);
    } catch {
      // Notification failures must never break worker runs
    }
  };
}

function formatModelsListText(
  models: Record<string, MaskedModelProfile>,
  defaultModel?: string,
  roleBindings?: Record<string, string>,
): string {
  const entries = Object.values(models);
  if (entries.length === 0) {
    return "No agy-mg worker models configured yet. Add one with `models` (`action: \"add\"`) or open `panel`.";
  }
  const lines = [`Configured agy-mg models (${entries.length}):`];
  for (const m of entries) {
    const defTag = defaultModel === m.name ? " [default]" : "";
    const target = m.engine === "cli" ? m.cliBridge?.command ?? "cli" : m.baseUrl;
    const keyInfo = m.hasApiKey
      ? `${m.apiKeyMasked}${m.apiKeyEnvVar ? (m.apiKeyResolved ? " (resolved)" : " (unset)") : ""}`
      : "none";
    lines.push(
      `- ${m.name}${defTag}: ${m.protocol}/${m.engine} modelId=${m.modelId} endpoint=${target} apiKey=${keyInfo} policy=${m.toolPolicy ?? "workspace-write"}`,
    );
  }
  const bindings = Object.entries(roleBindings ?? {});
  if (bindings.length > 0) {
    lines.push(
      `Role routing bindings: ${bindings.map(([r, a]) => `${r}->${a}`).join(", ")}`,
    );
  }
  return lines.join("\n");
}

function formatDecideText(result: {
  runId: string;
  modelAlias: string;
  dialectUsed: string;
  answers: Array<{
    id: string;
    type: string;
    probability?: number;
    value?: boolean;
    choice?: string;
    score?: number;
    level?: string;
    box?: unknown;
    boxes?: unknown;
    rationale?: string;
  }>;
  latencyMs?: number;
}): string {
  const lines = [
    `[agy-mg decide] ${result.modelAlias} (${result.dialectUsed}) | runId=${result.runId}${
      result.latencyMs !== undefined ? ` | ${result.latencyMs}ms` : ""
    }`,
  ];
  for (const a of result.answers) {
    if (a.type === "noul") {
      lines.push(
        `- ${a.id} [noul]: ${String(a.value)} (p=${
          a.probability !== undefined ? a.probability.toFixed(3) : "n/a"
        })${a.rationale ? ` — ${a.rationale}` : ""}`,
      );
    } else if (a.type === "choice") {
      lines.push(
        `- ${a.id} [choice]: ${a.choice ?? "n/a"}${a.rationale ? ` — ${a.rationale}` : ""}`,
      );
    } else if (a.type === "score") {
      lines.push(
        `- ${a.id} [score]: ${a.level ?? a.score ?? "n/a"}${
          a.score !== undefined && a.level ? ` (${a.score})` : ""
        }${a.rationale ? ` — ${a.rationale}` : ""}`,
      );
    } else {
      lines.push(
        `- ${a.id} [box]: ${JSON.stringify(a.box ?? a.boxes ?? null)}${
          a.rationale ? ` — ${a.rationale}` : ""
        }`,
      );
    }
  }
  return lines.join("\n");
}

function toolError(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

interface SaveModelInput {
  name: string;
  renameFrom?: string;
  preset?: string;
  protocol?: ModelProfile["protocol"];
  engine?: ModelProfile["engine"];
  baseUrl?: string;
  apiKey?: string;
  modelId?: string;
  endpointPath?: string;
  headers?: Record<string, string>;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  contextWindow?: number;
  pricing?: ModelPricing;
  reasoningEffort?: string;
  supportedThinkingLevels?: ModelProfile["supportedThinkingLevels"];
  maxSteps?: number;
  timeoutMs?: number;
  toolPolicy?: ModelProfile["toolPolicy"];
  systemOneDialect?: ModelProfile["systemOneDialect"];
  cliBridge?: CliBridgeConfig;
  description?: string;
  tags?: string[];
  setAsDefault?: boolean;
}

async function saveModelProfileInput(
  dataDir: string,
  input: SaveModelInput,
  mode: "upsert" | "add" | "update",
): Promise<{
  profile: MaskedModelProfile;
  config: ReturnType<typeof maskConfig>;
}> {
  const currentConfig = await loadConfig(dataDir);
  const renameFrom = input.renameFrom?.trim();
  const lookupName = renameFrom || input.name;
  const existing = currentConfig.models[lookupName];

  if (mode === "update" && !existing) {
    throw new Error(
      `Model alias "${lookupName}" does not exist. Use action "add" to create it.`,
    );
  }

  let baseProfile: ModelProfile;
  if (input.preset) {
    baseProfile = createProfileFromPreset(input.preset, input.name);
  } else if (existing) {
    baseProfile = { ...existing };
  } else {
    const protocol = input.protocol ?? "openai";
    const engine =
      input.engine ?? (protocol === "system_one" ? "direct" : "agent");
    baseProfile = {
      name: input.name,
      protocol,
      engine,
      baseUrl: input.baseUrl ?? "",
      modelId: input.modelId ?? "",
    };
  }

  const next: ModelProfile = {
    ...baseProfile,
    name: input.name,
    protocol: input.protocol ?? baseProfile.protocol,
    engine: input.engine ?? baseProfile.engine,
    baseUrl: input.baseUrl !== undefined ? input.baseUrl : baseProfile.baseUrl,
    modelId: input.modelId !== undefined ? input.modelId : baseProfile.modelId,
    apiKey: input.apiKey !== undefined ? input.apiKey : baseProfile.apiKey,
    endpointPath:
      input.endpointPath !== undefined ? input.endpointPath : baseProfile.endpointPath,
    headers: input.headers !== undefined ? input.headers : baseProfile.headers,
    systemPrompt:
      input.systemPrompt !== undefined ? input.systemPrompt : baseProfile.systemPrompt,
    temperature:
      input.temperature !== undefined ? input.temperature : baseProfile.temperature,
    maxTokens: input.maxTokens !== undefined ? input.maxTokens : baseProfile.maxTokens,
    contextWindow:
      input.contextWindow !== undefined ? input.contextWindow : baseProfile.contextWindow,
    pricing: input.pricing !== undefined ? input.pricing : baseProfile.pricing,
    reasoningEffort:
      input.reasoningEffort !== undefined
        ? input.reasoningEffort
        : baseProfile.reasoningEffort,
    supportedThinkingLevels:
      input.supportedThinkingLevels !== undefined
        ? input.supportedThinkingLevels
        : baseProfile.supportedThinkingLevels,
    maxSteps: input.maxSteps !== undefined ? input.maxSteps : baseProfile.maxSteps,
    timeoutMs: input.timeoutMs !== undefined ? input.timeoutMs : baseProfile.timeoutMs,
    toolPolicy:
      input.toolPolicy !== undefined ? input.toolPolicy : baseProfile.toolPolicy,
    systemOneDialect:
      input.systemOneDialect !== undefined
        ? input.systemOneDialect
        : baseProfile.systemOneDialect,
    cliBridge: input.cliBridge !== undefined ? input.cliBridge : baseProfile.cliBridge,
    description:
      input.description !== undefined ? input.description : baseProfile.description,
    tags: input.tags !== undefined ? input.tags : baseProfile.tags,
  };

  if (next.engine !== "cli" && !next.baseUrl.trim()) {
    throw new Error(
      `Model "${next.name}" requires baseUrl for protocol "${next.protocol}" (engine "${next.engine}").`,
    );
  }
  if (!next.modelId.trim() && next.engine !== "cli") {
    throw new Error(`Model "${next.name}" requires modelId.`);
  }
  if (next.engine === "cli" && !next.cliBridge?.command?.trim()) {
    throw new Error(`Model "${next.name}" with engine "cli" requires cliBridge.command.`);
  }

  const saved = await upsertModel(dataDir, next, {
    preserveSecretIfEmpty: true,
    setAsDefault: input.setAsDefault,
    renameFrom: renameFrom && renameFrom !== next.name ? renameFrom : undefined,
  });

  return {
    profile: maskModelProfile(saved.profile),
    config: maskConfig(saved.config),
  };
}

async function importFromMagpie(
  dataDir: string,
  options: { onlyModelIds?: string[]; prefix?: string } = {},
) {
  const magpie = await detectMagpie();
  const currentConfig = await loadConfig(dataDir);

  if (!magpie.installed) {
    return {
      ok: false,
      imported: [] as MaskedModelProfile[],
      skipped: [] as string[],
      magpie,
      config: maskConfig(currentConfig),
      message: "Local Magpie CLI was not detected on this machine.",
    };
  }

  if (magpie.models.length === 0) {
    return {
      ok: false,
      imported: [] as MaskedModelProfile[],
      skipped: [] as string[],
      magpie,
      config: maskConfig(currentConfig),
      message: magpie.running
        ? "Magpie is running but exposes 0 models."
        : `Magpie is installed (${magpie.version ?? "unknown"}) but not running or returned no models.`,
    };
  }

  const existingModelIds = new Set(
    Object.values(currentConfig.models)
      .filter((m) => m.baseUrl === magpie.gatewayUrl)
      .map((m) => m.modelId),
  );

  const skipped: string[] = [];
  const filteredIds = options.onlyModelIds
    ? options.onlyModelIds
    : magpie.models
        .filter((entry) => {
          if (existingModelIds.has(entry.id)) {
            skipped.push(entry.id);
            return false;
          }
          return true;
        })
        .map((e) => e.id);

  const profilesToSave =
    filteredIds.length > 0
      ? buildMagpieModelProfiles(magpie, {
          onlyModelIds: filteredIds,
          existingAliases: Object.keys(currentConfig.models),
          prefix: options.prefix,
        })
      : [];

  const imported: MaskedModelProfile[] = [];
  let latestConfig = currentConfig;
  for (const profile of profilesToSave) {
    const saved = await upsertModel(dataDir, profile, {
      preserveSecretIfEmpty: false,
    });
    latestConfig = saved.config;
    imported.push(maskModelProfile(saved.profile));
  }

  return {
    ok: true,
    imported,
    skipped,
    magpie,
    config: maskConfig(latestConfig),
    message:
      imported.length > 0
        ? `Imported ${imported.length} model(s) from Magpie (${imported.map((m) => m.name).join(", ")}).`
        : "All detected Magpie models are already configured.",
  };
}

async function buildPanelState(
  dataDir: string,
  options: { activeTab?: "models" | "runs"; selectedRunId?: string; runsLimit?: number } = {},
) {
  const [config, magpie, runs] = await Promise.all([
    loadConfig(dataDir),
    detectMagpie(),
    listRuns(dataDir, options.runsLimit ?? 40),
  ]);

  return {
    kind: "panel_state" as const,
    activeTab: options.activeTab,
    selectedRunId: options.selectedRunId,
    config: maskConfig(config),
    presets: MODEL_PRESETS,
    magpie,
    runs,
    activeRuns: listActiveRuns(),
    dataDir,
  };
}

export function createAgyMgServer(options: AgyMgServerOptions = {}): McpServer {
  const dataDir = resolveDataDir(options.dataDir);

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
      },
    },
  );

  // --------------------------------------------------------------------------
  // MCP App Resource: ui://agy-mg/panel.html
  // --------------------------------------------------------------------------
  server.registerResource(
    "agy-mg-panel",
    APP_RESOURCE_URI,
    {
      title: "agy-mg Workers Control Panel",
      description:
        "Interactive Antigravity MCP App panel for managing multi-protocol worker models, Magpie imports, and step-by-step worker run traces.",
      mimeType: APP_RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async (uri) => {
      const html = await loadAppHtml();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: APP_RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    },
  );

  // --------------------------------------------------------------------------
  // Model-Visible Tool 1: dispatch
  // --------------------------------------------------------------------------
  server.registerTool(
    "dispatch",
    {
      title: "Dispatch Worker Task",
      description:
        "Dispatch a planned task to a configured worker alias (e.g. 'worker' or 'lead'). Returns summary, changed files, diff stat, commands, sessionId, and runId.",
      inputSchema: {
        model: z.string().min(1).describe("Model alias"),
        task: z.string().min(1).describe("Task instructions"),
        plan: z.string().optional().describe("Lead plan"),
        cwd: z.string().min(1).describe("Absolute working dir"),
        sessionId: z.string().optional().describe("Resume prior session"),
        policy: POLICY_SCHEMA.optional().describe("read-only|workspace-write|full"),
        maxSteps: z.number().int().min(1).max(60).optional().describe("Max steps"),
        files: z.array(z.string()).optional().describe("Focus files"),
        writablePaths: z
          .array(z.string())
          .optional()
          .describe("Enforced write-scope whitelist (relative path prefixes or globs)"),
        images: z
          .array(z.string())
          .optional()
          .describe("Optional image attachments (local paths, data URIs, or URLs) for vision tasks"),
        guardrailModel: z.string().optional().describe("System One guardrail alias"),
        guardrailThreshold: z.number().min(0).max(1).optional().describe("Guardrail threshold"),
        timeoutMs: z.number().int().positive().optional().describe("Timeout ms"),
        maxCostUsd: z.number().positive().optional().describe("Max estimated cost budget in USD"),
        maxTotalTokens: z.number().int().positive().optional().describe("Max total token budget"),
        maxDurationMs: z.number().int().positive().optional().describe("Max wall-clock duration ms"),
        label: z.string().optional().describe("Run label"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
      },
    },
    async (args, extra) => {
      try {
        const config = await loadConfig(dataDir);
        const notify = createProgressNotifier(extra as unknown as ProgressExtra);
        const maxSteps = args.maxSteps ?? getModel(config, args.model)?.maxSteps ?? 20;
        const result = await dispatchWorker(config, dataDir, {
          model: args.model,
          task: args.task,
          plan: args.plan,
          cwd: args.cwd,
          sessionId: args.sessionId,
          policy: args.policy,
          maxSteps: args.maxSteps,
          files: args.files,
          writablePaths: args.writablePaths,
          images: args.images,
          guardrailModel: args.guardrailModel,
          guardrailThreshold: args.guardrailThreshold,
          timeoutMs: args.timeoutMs,
          maxCostUsd: args.maxCostUsd,
          maxTotalTokens: args.maxTotalTokens,
          maxDurationMs: args.maxDurationMs,
          label: args.label,
          signal: extra.signal,
          onStep: (event) => {
            notify(
              event.step,
              maxSteps,
              `[${args.label ?? args.model}] step ${event.step}/${maxSteps} ${describeStepEvent(event)}`,
            );
          },
        });

        const bounded = boundWorkerRunForTransport(result);
        return {
          content: [{ type: "text", text: formatDispatchTextSummary(result) }],
          structuredContent: {
            kind: "dispatch_result",
            run: bounded.run,
            truncated: bounded.truncated,
          },
          isError: result.status === "error",
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Dispatch failed: ${redactSecretText(msg)}`);
      }
    },
  );

  // --------------------------------------------------------------------------
  // Model-Visible Tool 2: parallel
  // --------------------------------------------------------------------------
  server.registerTool(
    "parallel",
    {
      title: "Dispatch Parallel Worker Tasks",
      description:
        "Dispatches multiple independent tasks concurrently across configured worker models with bounded concurrency. Assign disjoint file ownership to concurrent write tasks.",
      inputSchema: {
        tasks: z.array(PARALLEL_TASK_SCHEMA).min(1).max(32),
        concurrency: z.number().int().min(1).max(16).optional().describe("Max concurrent worker executions (default 3)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
      },
    },
    async (args, extra) => {
      try {
        const config = await loadConfig(dataDir);
        const specs: ParallelTaskSpec[] = args.tasks.map((t) => ({ ...t }));
        const notify = createProgressNotifier(extra as unknown as ProgressExtra);
        const parallel = await dispatchParallelWorkers(
          config,
          dataDir,
          specs,
          args.concurrency ?? 3,
          undefined,
          {
            signal: extra.signal,
            onProgress: (info) => {
              notify(
                info.completed,
                info.total,
                `${info.completed}/${info.total} done | [${info.label}] step ${info.event.step} ${describeStepEvent(info.event)}`,
              );
            },
          },
        );
        const bounded = boundParallelResultForTransport(parallel);
        return {
          content: [{ type: "text", text: formatParallelTextSummary(parallel) }],
          structuredContent: {
            kind: "parallel_result",
            parallel: bounded.parallel,
            truncated: bounded.truncated,
          },
          isError: parallel.failed > 0 && parallel.succeeded === 0,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Parallel dispatch failed: ${redactSecretText(msg)}`);
      }
    },
  );

  // --------------------------------------------------------------------------
  // Model-Visible Tool 3: ask
  // --------------------------------------------------------------------------
  server.registerTool(
    "ask",
    {
      title: "Ask Configured Model Directly",
      description:
        "Sends a direct single-turn or multi-turn prompt to any configured model alias without running the coding worker tool loop.",
      inputSchema: {
        model: z.string().min(1).describe("Configured model alias"),
        prompt: z.string().min(1).describe("User prompt to send to the model"),
        systemPrompt: z.string().optional().describe("Optional system prompt override"),
        temperature: z.number().min(0).max(2).optional(),
        maxTokens: z.number().int().positive().optional(),
        reasoningEffort: z.string().optional(),
        supportedThinkingLevels: z
          .array(z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]))
          .optional(),
        images: z
          .array(z.string())
          .optional()
          .describe("Optional image attachments (local paths, data URIs, or URLs) for vision tasks"),
        cwd: z
          .string()
          .optional()
          .describe("Optional working directory for resolving relative image paths"),
        timeoutMs: z.number().int().positive().optional(),
        messages: z
          .array(
            z.object({
              role: z.enum(["system", "user", "assistant"]),
              content: z.string(),
            }),
          )
          .optional()
          .describe("Optional prior conversation history"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      try {
        const config = await loadConfig(dataDir);
        const res = await askModel(config, {
          model: args.model,
          prompt: args.prompt,
          systemPrompt: args.systemPrompt,
          temperature: args.temperature,
          maxTokens: args.maxTokens,
          reasoningEffort: args.reasoningEffort,
          images: args.images,
          cwd: args.cwd,
          timeoutMs: args.timeoutMs,
          messages: args.messages,
          signal: extra.signal,
        });

        const textLines: string[] = [res.text || "(empty response)"];
        if (res.usage) {
          textLines.push(
            "",
            `[${res.model} (${res.protocol}/${res.modelId}) · ${res.latencyMs}ms · tokens=${res.usage.totalTokens}]`,
          );
        }

        return {
          content: [{ type: "text", text: textLines.join("\n") }],
          structuredContent: {
            model: res.model,
            modelId: res.modelId,
            protocol: res.protocol,
            text: res.text,
            reasoning: res.reasoning,
            usage: res.usage,
            latencyMs: res.latencyMs,
          },
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Ask failed: ${redactSecretText(msg)}`);
      }
    },
  );

  // --------------------------------------------------------------------------
  // Model-Visible Tool 4: decide (System One)
  // --------------------------------------------------------------------------
  server.registerTool(
    "decide",
    {
      title: "System One Structured Decision",
      description:
        "Fast System One structured decision call supporting noul (yes/no probability), choice, score, and box questions via /v1/systemone or /v1/decisions.",
      inputSchema: {
        model: z.string().min(1).describe("Configured system_one model alias"),
        state: z.string().min(1).describe("Context / state description to evaluate"),
        questions: z.array(SYSTEM_ONE_QUESTION_SCHEMA).min(1),
        dialect: DIALECT_SCHEMA.optional().describe("Dialect override: auto, systemone, or decisions"),
        imageUrl: z.string().optional().describe("Optional image URL or data URI for visual/box questions"),
        timeoutMs: z.number().int().positive().optional(),
        context: z.record(z.string(), z.unknown()).optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      try {
        const config = await loadConfig(dataDir);
        const questions: SystemOneQuestion[] = args.questions.map((q) => ({ ...q }));
        const res = await runSystemOneDecision(
          config,
          {
            model: args.model,
            state: args.state,
            questions,
            dialect: args.dialect,
            imageUrl: args.imageUrl,
            timeoutMs: args.timeoutMs,
            context: args.context,
            signal: extra.signal,
          },
          dataDir,
        );

        return {
          content: [{ type: "text", text: formatDecideText(res) }],
          structuredContent: {
            runId: res.runId,
            modelAlias: res.modelAlias,
            model: res.model,
            dialectUsed: res.dialectUsed,
            answers: res.answers,
            usage: res.usage,
            latencyMs: res.latencyMs,
          },
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`System One decision failed: ${redactSecretText(msg)}`);
      }
    },
  );

  // --------------------------------------------------------------------------
  // Model-Visible Tool 5: models
  // --------------------------------------------------------------------------
  server.registerTool(
    "models",
    {
      title: "Manage Worker Models",
      description:
        "List, add, update, remove, test, inspect presets, check local Magpie gateway status, or import Magpie models. API keys are always masked in outputs.",
      inputSchema: {
        action: z.enum([
          "list",
          "add",
          "update",
          "remove",
          "test",
          "test_tools",
          "fetch_models",
          "settings",
          "bind_roles",
          "presets",
          "magpie_status",
          "magpie_import",
        ]),
        name: z.string().optional().describe("Model alias (e.g. 'worker')"),
        preset: z.string().optional().describe("Optional preset ID for action 'add' (openai, responses, anthropic, gemini, system_one, magpie-local, cli-claude, cli-codex)"),
        protocol: PROTOCOL_SCHEMA.optional(),
        engine: ENGINE_SCHEMA.optional(),
        baseUrl: z.string().optional(),
        apiKey: z.string().optional().describe("API key or ${ENV_VAR} placeholder (never echoed back unmasked)"),
        modelId: z.string().optional(),
        endpointPath: z.string().optional(),
        headers: z.record(z.string(), z.string()).optional(),
        systemPrompt: z.string().optional(),
        temperature: z.number().min(0).max(2).optional(),
        maxTokens: z.number().int().positive().optional(),
        contextWindow: z.number().int().positive().optional().describe("Context window size in tokens"),
        pricing: MODEL_PRICING_SCHEMA.optional().describe("Token pricing (USD per 1M tokens)"),
        reasoningEffort: z.string().optional(),
        supportedThinkingLevels: z
          .array(z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]))
          .optional(),
        maxSteps: z.number().int().min(1).max(60).optional(),
        timeoutMs: z.number().int().positive().optional(),
        toolPolicy: POLICY_SCHEMA.optional(),
        systemOneDialect: DIALECT_SCHEMA.optional(),
        cliBridge: CLI_BRIDGE_SCHEMA.optional(),
        description: z.string().optional(),
        tags: z.array(z.string()).optional(),
        setAsDefault: z.boolean().optional(),
        enhanceNativeSwarm: z.boolean().optional().describe("Optional toggle for action 'settings': whether native /swarm automatically routes workers using console OMP roleBindings (no chat popup)"),
        roleBindings: z.record(z.string(), z.string().nullable()).optional().describe("OMP model-roles bindings for 'bind_roles' or 'settings' (set alias string to bind, null to unbind)"),
        onlyModelIds: z.array(z.string()).optional().describe("Optional filter list for magpie_import"),
        prefix: z.string().optional().describe("Optional alias prefix for magpie_import"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      try {
        switch (args.action) {
          case "list": {
            const config = await loadConfig(dataDir);
            const masked = maskConfig(config);
            return {
              content: [
                {
                  type: "text",
                  text: formatModelsListText(
                    masked.models,
                    masked.defaultModel,
                    masked.roleBindings,
                  ),
                },
              ],
              structuredContent: {
                action: "list",
                config: masked,
                dataDir,
              },
            };
          }

          case "presets": {
            const lines = [
              `Available agy-mg presets (${MODEL_PRESETS.length}):`,
              ...MODEL_PRESETS.map(
                (p) =>
                  `- ${p.id} (${p.label}): protocol=${p.profile.protocol}, engine=${p.profile.engine}, defaultModelId=${p.profile.modelId} — ${p.description}`,
              ),
            ];
            return {
              content: [{ type: "text", text: lines.join("\n") }],
              structuredContent: {
                action: "presets",
                presets: MODEL_PRESETS,
              },
            };
          }

          case "add":
          case "update": {
            if (!args.name?.trim()) {
              return toolError(`Action "${args.action}" requires "name".`);
            }
            const saved = await saveModelProfileInput(
              dataDir,
              {
                name: args.name.trim(),
                preset: args.preset,
                protocol: args.protocol,
                engine: args.engine,
                baseUrl: args.baseUrl,
                apiKey: args.apiKey,
                modelId: args.modelId,
                endpointPath: args.endpointPath,
                headers: args.headers,
                systemPrompt: args.systemPrompt,
                temperature: args.temperature,
                maxTokens: args.maxTokens,
                contextWindow: args.contextWindow,
                pricing: args.pricing,
                reasoningEffort: args.reasoningEffort,
                supportedThinkingLevels: args.supportedThinkingLevels,
                maxSteps: args.maxSteps,
                timeoutMs: args.timeoutMs,
                toolPolicy: args.toolPolicy,
                systemOneDialect: args.systemOneDialect,
                cliBridge: args.cliBridge,
                description: args.description,
                tags: args.tags,
                setAsDefault: args.setAsDefault,
              },
              args.action,
            );
            return {
              content: [
                {
                  type: "text",
                  text: `Saved model alias "${saved.profile.name}" (${saved.profile.protocol}/${saved.profile.engine}, modelId=${saved.profile.modelId}, apiKey=${saved.profile.apiKeyMasked || "none"}).`,
                },
              ],
              structuredContent: {
                action: args.action,
                profile: saved.profile,
                config: saved.config,
              },
            };
          }

          case "remove": {
            if (!args.name?.trim()) {
              return toolError('Action "remove" requires "name".');
            }
            const res = await deleteModel(dataDir, args.name.trim());
            const masked = maskConfig(res.config);
            return {
              content: [
                {
                  type: "text",
                  text: res.deleted
                    ? `Removed model alias "${args.name.trim()}".`
                    : `Model alias "${args.name.trim()}" was not found.`,
                },
              ],
              structuredContent: {
                action: "remove",
                name: args.name.trim(),
                deleted: res.deleted,
                config: masked,
              },
            };
          }

          case "test": {
            if (!args.name?.trim()) {
              return toolError('Action "test" requires "name".');
            }
            const config = await loadConfig(dataDir);
            const profile = getModel(config, args.name.trim());
            if (!profile) {
              return toolError(
                `Model alias "${args.name.trim()}" not found. Configured: ${
                  Object.keys(config.models).join(", ") || "(none)"
                }`,
              );
            }
            const apiKey = resolveApiKey(profile);
            const result = await testModelConnection(profile, apiKey, extra.signal);
            return {
              content: [
                {
                  type: "text",
                  text: `${result.ok ? "OK" : "FAILED"} — ${result.message}${
                    result.replyPreview ? ` | preview: ${result.replyPreview}` : ""
                  }`,
                },
              ],
              structuredContent: {
                action: "test",
                result,
              },
              isError: !result.ok,
            };
          }

          case "test_tools": {
            if (!args.name?.trim()) {
              return toolError('Action "test_tools" requires "name".');
            }
            const config = await loadConfig(dataDir);
            const profile = getModel(config, args.name.trim());
            if (!profile) {
              return toolError(
                `Model alias "${args.name.trim()}" not found. Configured: ${
                  Object.keys(config.models).join(", ") || "(none)"
                }`,
              );
            }
            const apiKey = resolveApiKey(profile);
            const result = await testModelToolCalling(profile, apiKey, extra.signal);
            return {
              content: [
                {
                  type: "text",
                  text: `${result.supported ? "TOOL-CALL OK" : "UNSUPPORTED/FAILED"} — ${result.message}`,
                },
              ],
              structuredContent: {
                action: "test_tools",
                result,
              },
              isError: !result.ok,
            };
          }

          case "fetch_models": {
            const config = await loadConfig(dataDir);
            const existing = args.name?.trim() ? getModel(config, args.name.trim()) : undefined;
            const protocol = args.protocol ?? existing?.protocol ?? "openai";
            const baseUrl = (args.baseUrl ?? existing?.baseUrl ?? "").trim();
            if (!baseUrl) {
              return toolError('Action "fetch_models" requires "baseUrl" (or an existing model "name").');
            }
            let rawKey = args.apiKey?.trim();
            if ((!rawKey || isMaskedPlaceholder(rawKey)) && existing) {
              rawKey = existing.apiKey;
            }
            const resolvedKey = rawKey ? expandEnvString(rawKey).trim() : undefined;
            const result = await fetchRemoteModels({
              protocol,
              baseUrl,
              apiKey: resolvedKey,
              headers: args.headers ?? existing?.headers,
              timeoutMs: args.timeoutMs,
              signal: extra.signal,
            });
            return {
              content: [
                {
                  type: "text",
                  text: result.ok
                    ? `${result.message}\n${result.models
                        .slice(0, 50)
                        .map((m) => `- ${m.id}${m.displayName ? ` (${m.displayName})` : ""}`)
                        .join("\n")}${
                        result.models.length > 50
                          ? `\n... (+${result.models.length - 50} more)`
                          : ""
                      }`
                    : result.message,
                },
              ],
              structuredContent: {
                action: "fetch_models",
                result,
              },
              isError: !result.ok,
            };
          }

          case "settings":
          case "bind_roles": {
            const hasPatch =
              args.enhanceNativeSwarm !== undefined || args.roleBindings !== undefined;
            const updated = hasPatch
              ? await updateSettings(dataDir, {
                  enhanceNativeSwarm: args.enhanceNativeSwarm,
                  roleBindings: args.roleBindings,
                })
              : await loadConfig(dataDir);
            const masked = maskConfig(updated);
            const bindingsSummary = Object.entries(masked.roleBindings ?? {})
              .map(([r, a]) => `${r}->${a}`)
              .join(", ");
            return {
              content: [
                {
                  type: "text",
                  text: `agy-mg settings: enhanceNativeSwarm=${Boolean(masked.enhanceNativeSwarm)}${
                    bindingsSummary ? ` | roleBindings: ${bindingsSummary}` : " | roleBindings: (none)"
                  }`,
                },
              ],
              structuredContent: {
                action: args.action,
                enhanceNativeSwarm: Boolean(masked.enhanceNativeSwarm),
                roleBindings: masked.roleBindings ?? {},
                config: masked,
              },
            };
          }

          case "magpie_status": {
            const magpie = await detectMagpie();
            const text = !magpie.installed
              ? "Magpie CLI is not installed on this machine."
              : [
                  `Magpie ${magpie.version ?? ""} — ${magpie.running ? "RUNNING" : "STOPPED"} (${magpie.gatewayUrl})`,
                  `Exposed models (${magpie.models.length}): ${
                    magpie.models.map((m) => m.id).join(", ") || "none"
                  }`,
                  magpie.error ? `Note: ${magpie.error}` : "",
                ]
                  .filter(Boolean)
                  .join("\n");
            return {
              content: [{ type: "text", text }],
              structuredContent: {
                action: "magpie_status",
                magpie,
              },
            };
          }

          case "magpie_import": {
            const outcome = await importFromMagpie(dataDir, {
              onlyModelIds: args.onlyModelIds,
              prefix: args.prefix,
            });
            return {
              content: [{ type: "text", text: outcome.message }],
              structuredContent: {
                action: "magpie_import",
                ok: outcome.ok,
                imported: outcome.imported,
                skipped: outcome.skipped,
                magpie: outcome.magpie,
                config: outcome.config,
              },
              isError: !outcome.ok,
            };
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`models ${args.action} failed: ${redactSecretText(msg)}`);
      }
    },
  );

  // --------------------------------------------------------------------------
  // Model-Visible Tool 6: panel (Antigravity MCP App Entrypoint)
  // --------------------------------------------------------------------------
  server.registerTool(
    "panel",
    {
      title: "agy-mg 模型控制台",
      description:
        "打开可视化的 agy-mg 模型控制台，管理多协议外部模型别名、按 OMP 角色槽位绑定模型、一键导入 Magpie、测试连通性并查看运行轨迹。",
      inputSchema: {
        tab: z.enum(["models", "runs"]).optional().describe("可选初始标签页"),
        runId: z.string().optional().describe("可选，在运行记录标签页聚焦的 runId"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "agy-mg 模型" },
            { type: "global", title: "agy-mg 模型" },
          ],
        },
      },
    },
    async (args) => {
      try {
        const panelState = await buildPanelState(dataDir, {
          activeTab: args?.tab ?? (args?.runId ? "runs" : "models"),
          selectedRunId: args?.runId,
        });
        const modelCount = Object.keys(panelState.config.models).length;
        const runCount = panelState.runs.length;
        return {
          content: [
            {
              type: "text",
              text: `已打开 agy-mg 模型控制台（已配置 ${modelCount} 个模型，近期 ${runCount} 条运行记录${
                panelState.magpie.installed
                  ? `，Magpie ${panelState.magpie.running ? "运行中" : "已停止"}`
                  : ""
              }）。`,
            },
          ],
          structuredContent: panelState,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`打开控制台失败: ${redactSecretText(msg)}`);
      }
    },
  );

  // --------------------------------------------------------------------------
  // App-Only Tools (_meta.ui.visibility = ["app"])
  // --------------------------------------------------------------------------
  const APP_ONLY_META = {
    ui: {
      visibility: ["app"] as const,
    },
  };

  server.registerTool(
    "app_get_state",
    {
      title: "Get agy-mg UI State",
      description: "Returns masked models, presets, Magpie status, and recent worker runs for the MCP App UI.",
      inputSchema: {
        runsLimit: z.number().int().min(1).max(200).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const panelState = await buildPanelState(dataDir, {
          runsLimit: args?.runsLimit ?? 40,
        });
        return {
          content: [{ type: "text", text: "Loaded agy-mg state." }],
          structuredContent: panelState,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Failed to load state: ${redactSecretText(msg)}`);
      }
    },
  );

  server.registerTool(
    "app_save_model",
    {
      title: "Save Model Profile (App)",
      description:
        "Creates or updates a model profile from the Control Panel UI. Preserves existing API key if omitted or masked placeholder.",
      inputSchema: {
        name: z.string().min(1),
        renameFrom: z.string().min(1).optional(),
        preset: z.string().optional(),
        protocol: PROTOCOL_SCHEMA.optional(),
        engine: ENGINE_SCHEMA.optional(),
        baseUrl: z.string().optional(),
        apiKey: z.string().optional(),
        modelId: z.string().optional(),
        endpointPath: z.string().optional(),
        headers: z.record(z.string(), z.string()).optional(),
        systemPrompt: z.string().optional(),
        temperature: z.number().min(0).max(2).optional(),
        maxTokens: z.number().int().positive().optional(),
        contextWindow: z.number().int().positive().optional(),
        pricing: MODEL_PRICING_SCHEMA.optional(),
        reasoningEffort: z.string().optional(),
        supportedThinkingLevels: z
          .array(z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]))
          .optional(),
        maxSteps: z.number().int().min(1).max(60).optional(),
        timeoutMs: z.number().int().positive().optional(),
        toolPolicy: POLICY_SCHEMA.optional(),
        systemOneDialect: DIALECT_SCHEMA.optional(),
        cliBridge: CLI_BRIDGE_SCHEMA.optional(),
        description: z.string().optional(),
        tags: z.array(z.string()).optional(),
        setAsDefault: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const saved = await saveModelProfileInput(dataDir, args, "upsert");
        return {
          content: [{ type: "text", text: `Saved model "${saved.profile.name}".` }],
          structuredContent: {
            ok: true,
            profile: saved.profile,
            config: saved.config,
          },
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Failed to save model: ${redactSecretText(msg)}`);
      }
    },
  );

  server.registerTool(
    "app_delete_model",
    {
      title: "Delete Model Profile (App)",
      description: "Deletes a model alias from agy-mg configuration.",
      inputSchema: {
        name: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await deleteModel(dataDir, args.name.trim());
        return {
          content: [
            {
              type: "text",
              text: res.deleted
                ? `Deleted model "${args.name.trim()}".`
                : `Model "${args.name.trim()}" not found.`,
            },
          ],
          structuredContent: {
            ok: true,
            deleted: res.deleted,
            name: args.name.trim(),
            config: maskConfig(res.config),
          },
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Failed to delete model: ${redactSecretText(msg)}`);
      }
    },
  );

  server.registerTool(
    "app_test_model",
    {
      title: "Test Model Connectivity (App)",
      description: "Runs a live connectivity probe on a configured model alias.",
      inputSchema: {
        name: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      try {
        const config = await loadConfig(dataDir);
        const profile = getModel(config, args.name.trim());
        if (!profile) {
          return toolError(`Model alias "${args.name.trim()}" not found.`);
        }
        const apiKey = resolveApiKey(profile);
        const result = await testModelConnection(profile, apiKey, extra.signal);
        return {
          content: [{ type: "text", text: result.message }],
          structuredContent: { result },
          isError: !result.ok,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Model test failed: ${redactSecretText(msg)}`);
      }
    },
  );

  server.registerTool(
    "app_get_run_detail",
    {
      title: "Get Worker Run Detail (App)",
      description: "Fetches the step-by-step trace, diffs, and tool outputs for a recorded runId.",
      inputSchema: {
        runId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const run = await getRun(dataDir, args.runId.trim());
        if (!run) {
          return {
            content: [{ type: "text", text: `Run "${args.runId}" not found.` }],
            structuredContent: {
              run: null,
              error: `Run "${args.runId}" not found.`,
            },
          };
        }
        const bounded = boundWorkerRunForTransport(run, MAX_DETAIL_BYTES);
        return {
          content: [{ type: "text", text: `Loaded run ${run.runId}.` }],
          structuredContent: {
            run: bounded.run,
            truncated: bounded.truncated,
          },
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Failed to load run detail: ${redactSecretText(msg)}`);
      }
    },
  );

  server.registerTool(
    "app_list_active_runs",
    {
      title: "List Active Worker Runs (App)",
      description: "Returns in-flight worker runs (step, last tool, tokens) for live UI progress.",
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const activeRuns = listActiveRuns();
        return {
          content: [{ type: "text", text: `${activeRuns.length} active run(s).` }],
          structuredContent: { activeRuns },
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Failed to list active runs: ${redactSecretText(msg)}`);
      }
    },
  );

  server.registerTool(
    "app_cancel_run",
    {
      title: "Cancel Active Worker Run (App)",
      description: "Aborts an in-flight worker run by runId.",
      inputSchema: {
        runId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const runId = args.runId.trim();
        const cancelled = cancelActiveRun(runId);
        return {
          content: [
            {
              type: "text",
              text: cancelled ? `Cancel requested for run ${runId}.` : `Run ${runId} is not active.`,
            },
          ],
          structuredContent: { ok: true, cancelled, runId },
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Failed to cancel run: ${redactSecretText(msg)}`);
      }
    },
  );

  server.registerTool(
    "app_run_doctor",
    {
      title: "Run agy-mg Doctor Diagnostics (App)",
      description: "Checks Node.js version, plugin install integrity, dataDir consistency, model env vars, and role bindings.",
      inputSchema: {
        probeNetwork: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const report = await runDoctor({
          dataDir,
          probeNetwork: args?.probeNetwork,
        });
        const failCount = report.checks.filter((c) => c.status === "fail").length;
        const warnCount = report.checks.filter((c) => c.status === "warn").length;
        return {
          content: [
            {
              type: "text",
              text: report.ok
                ? `Doctor passed (${report.checks.length} checks, ${warnCount} warnings).`
                : `Doctor found ${failCount} failure(s) and ${warnCount} warning(s).`,
            },
          ],
          structuredContent: { report },
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Failed to run doctor: ${redactSecretText(msg)}`);
      }
    },
  );

  server.registerTool(
    "app_get_usage_stats",
    {
      title: "Get Usage & Cache Statistics (App)",
      description: "Aggregates recent worker run token usage, cache hit rate, latency percentiles, and estimated USD spend.",
      inputSchema: {
        sinceDays: z.number().positive().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const usage = await aggregateUsageStats(dataDir, {
          sinceDays: args?.sinceDays,
          limit: args?.limit,
        });
        return {
          content: [
            {
              type: "text",
              text: `Aggregated ${usage.totalRuns} run(s), ${usage.totals.totalTokens} tokens, ${usage.totals.cacheHitRate.toFixed(1)}% cache hit.`,
            },
          ],
          structuredContent: { usage },
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Failed to aggregate usage stats: ${redactSecretText(msg)}`);
      }
    },
  );

  server.registerTool(
    "app_import_magpie",
    {
      title: "Import Local Magpie Models (App)",
      description: "Imports detected local Magpie gateway routing groups and models into agy-mg config.",
      inputSchema: {
        onlyModelIds: z.array(z.string()).optional(),
        prefix: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const outcome = await importFromMagpie(dataDir, {
          onlyModelIds: args?.onlyModelIds,
          prefix: args?.prefix,
        });
        return {
          content: [{ type: "text", text: outcome.message }],
          structuredContent: {
            ok: outcome.ok,
            imported: outcome.imported,
            skipped: outcome.skipped,
            magpie: outcome.magpie,
            config: outcome.config,
          },
          isError: !outcome.ok,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Magpie import failed: ${redactSecretText(msg)}`);
      }
    },
  );

  server.registerTool(
    "app_test_tools",
    {
      title: "Test Model Tool Calling Compatibility (App)",
      description:
        "Runs a minimal single-tool probe to verify whether a configured model supports function/tool calling.",
      inputSchema: {
        name: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      try {
        const config = await loadConfig(dataDir);
        const profile = getModel(config, args.name.trim());
        if (!profile) {
          return toolError(`Model alias "${args.name.trim()}" not found.`);
        }
        const apiKey = resolveApiKey(profile);
        const result = await testModelToolCalling(profile, apiKey, extra.signal);
        return {
          content: [{ type: "text", text: result.message }],
          structuredContent: { result },
          isError: !result.ok,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Tool-call probe failed: ${redactSecretText(msg)}`);
      }
    },
  );

  server.registerTool(
    "app_fetch_remote_models",
    {
      title: "Fetch Remote Model Catalog (App)",
      description:
        "Queries GET /v1/models (or /v1beta/models for Gemini) using baseUrl + apiKey so users can pick models without hand-typing IDs.",
      inputSchema: {
        protocol: PROTOCOL_SCHEMA,
        baseUrl: z.string().min(1),
        apiKey: z.string().optional(),
        existingName: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      try {
        const config = await loadConfig(dataDir);
        const existing = args.existingName?.trim()
          ? getModel(config, args.existingName.trim())
          : undefined;
        let rawKey = args.apiKey?.trim();
        if ((!rawKey || isMaskedPlaceholder(rawKey)) && existing) {
          rawKey = existing.apiKey;
        }
        const resolvedKey = rawKey ? expandEnvString(rawKey).trim() : undefined;
        const result = await fetchRemoteModels({
          protocol: args.protocol,
          baseUrl: args.baseUrl.trim(),
          apiKey: resolvedKey,
          headers: existing?.headers,
          signal: extra.signal,
        });
        return {
          content: [{ type: "text", text: result.message }],
          structuredContent: { result },
          isError: !result.ok,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Failed to fetch remote models: ${redactSecretText(msg)}`);
      }
    },
  );

  server.registerTool(
    "app_batch_save_models",
    {
      title: "Batch Save Remote Models (App)",
      description:
        "Creates multiple worker aliases sharing the same protocol, baseUrl, and apiKey from a fetched remote model catalog.",
      inputSchema: {
        protocol: PROTOCOL_SCHEMA,
        engine: ENGINE_SCHEMA,
        baseUrl: z.string().min(1),
        apiKey: z.string().optional(),
        existingName: z.string().optional(),
        toolPolicy: POLICY_SCHEMA.optional(),
        maxSteps: z.number().int().min(1).max(60).optional(),
        temperature: z.number().min(0).max(2).optional(),
        maxTokens: z.number().int().positive().optional(),
        timeoutMs: z.number().int().positive().optional(),
        reasoningEffort: z.string().optional(),
        supportedThinkingLevels: z
          .array(z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]))
          .optional(),
        prefix: z.string().optional(),
        modelIds: z.array(z.string().min(1)).min(1).max(50),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const current = await loadConfig(dataDir);
        const existing = args.existingName?.trim()
          ? getModel(current, args.existingName.trim())
          : undefined;
        let apiKeyToStore = args.apiKey?.trim();
        if ((!apiKeyToStore || isMaskedPlaceholder(apiKeyToStore)) && existing) {
          apiKeyToStore = existing.apiKey;
        }

        const taken = new Set<string>(Object.keys(current.models));
        const cleanPrefix = (args.prefix ?? "").trim().replace(/[^a-zA-Z0-9._-]+/g, "-");
        const created: MaskedModelProfile[] = [];
        let latestConfig = current;

        for (const rawModelId of args.modelIds) {
          const modelId = rawModelId.trim();
          if (!modelId) continue;
          const tail = modelId.split("/").pop() ?? modelId;
          const rawSlug = `${cleanPrefix ? `${cleanPrefix}-` : ""}${tail}`
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 48);
          const baseAlias = rawSlug || "worker";
          let alias = baseAlias;
          let idx = 2;
          while (taken.has(alias)) {
            alias = `${baseAlias.slice(0, 42)}-${idx++}`;
          }
          taken.add(alias);

          const saved = await upsertModel(
            dataDir,
            {
              name: alias,
              protocol: args.protocol,
              engine: args.protocol === "system_one" ? "direct" : args.engine,
              baseUrl: args.baseUrl.trim(),
              apiKey: apiKeyToStore || undefined,
              modelId,
              toolPolicy: args.toolPolicy ?? "workspace-write",
              maxSteps: args.maxSteps ?? 20,
              temperature: args.temperature,
              maxTokens: args.maxTokens,
              timeoutMs: args.timeoutMs ?? 120_000,
              reasoningEffort: args.reasoningEffort,
              description: `${args.protocol}: ${modelId}`,
            },
            { preserveSecretIfEmpty: false },
          );
          latestConfig = saved.config;
          created.push(maskModelProfile(saved.profile));
        }

        return {
          content: [
            {
              type: "text",
              text: `已批量添加 ${created.length} 个模型别名：${created.map((m) => m.name).join(", ")}。`,
            },
          ],
          structuredContent: {
            created,
            config: maskConfig(latestConfig),
          },
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Batch save failed: ${redactSecretText(msg)}`);
      }
    },
  );

  server.registerTool(
    "app_update_settings",
    {
      title: "Update agy-mg Plugin Settings (App)",
      description: "Updates plugin-wide settings such as enhanceNativeSwarm.",
      inputSchema: {
        enhanceNativeSwarm: z.boolean().optional(),
        roleBindings: z.record(z.string(), z.string().nullable()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const updated = await updateSettings(dataDir, {
          enhanceNativeSwarm: args.enhanceNativeSwarm,
          roleBindings: args.roleBindings,
        });
        const masked = maskConfig(updated);
        return {
          content: [
            {
              type: "text",
              text: `已更新设置：enhanceNativeSwarm=${Boolean(masked.enhanceNativeSwarm)}`,
            },
          ],
          structuredContent: {
            config: masked,
          },
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError(`Failed to update settings: ${redactSecretText(msg)}`);
      }
    },
  );

  return server;
}

export function parseServerCliArgs(argv: string[]): AgyMgServerOptions {
  let dataDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data-dir" || arg === "--data_dir") {
      dataDir = argv[++i];
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg.startsWith("--data_dir=")) {
      dataDir = arg.slice("--data_dir=".length);
    }
  }
  return { dataDir };
}

export async function startStdioServer(argv = process.argv.slice(2)): Promise<void> {
  const options = parseServerCliArgs(argv);
  const server = createAgyMgServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function isMainEntrypoint(): boolean {
  if (process.env.VITEST === "true" || !process.argv[1]) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const entryPath = path.resolve(process.argv[1]);
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  }
}

if (isMainEntrypoint()) {
  startStdioServer().catch((err) => {
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    process.stderr.write(`[agy-mg mcp-server] Fatal error: ${redactSecretText(msg)}\n`);
    process.exit(1);
  });
}
