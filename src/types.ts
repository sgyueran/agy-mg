/**
 * Shared types for agy-mg: multi-protocol worker model dispatch for Antigravity.
 */

export type ProtocolType =
  | "openai"
  | "responses"
  | "anthropic"
  | "gemini"
  | "system_one";

export type EngineType = "agent" | "direct" | "cli";

export type ToolPolicy = "read-only" | "workspace-write" | "full";

export type SystemOneDialect = "auto" | "systemone" | "decisions";

export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export type CliPresetType = "claude" | "codex" | "opencode" | "custom";

export interface CliBridgeConfig {
  /** Executable command (e.g. "claude", "codex", "opencode", or custom binary) */
  command: string;
  /** Arguments array; supports {{prompt}}, {{cwd}}, {{model}} placeholders */
  args?: string[];
  /** Extra environment variables (supports ${ENV_VAR} expansion at runtime) */
  env?: Record<string, string>;
  /** How the prompt is delivered to the external CLI */
  promptMode: "arg" | "stdin";
  /** Preset flavor for CLI argument generation */
  preset?: CliPresetType;
  /** Timeout in milliseconds */
  timeoutMs?: number;
}

export interface ModelPricing {
  /** USD per 1M uncached input tokens */
  inputPer1M?: number;
  /** USD per 1M output tokens */
  outputPer1M?: number;
  /** USD per 1M cached input read tokens */
  cachedInputPer1M?: number;
  /** USD per 1M cache creation write tokens */
  cacheWritePer1M?: number;
}

export interface ModelProfile {
  /** Short alias invoked via `agy mg <name>` (e.g. "worker", "fast", "guard") */
  name: string;
  /** Wire protocol adapter */
  protocol: ProtocolType;
  /** Execution engine: built-in agent loop, single-turn direct call, or external CLI bridge */
  engine: EngineType;
  /** Base URL for HTTP protocols (empty string allowed for pure CLI bridge) */
  baseUrl: string;
  /** API key or `${ENV_VAR}` placeholder (expanded at runtime only, never persisted expanded) */
  apiKey?: string;
  /** Remote model identifier (e.g. "gpt-4.1", "claude-sonnet-4-5", "group/worker") */
  modelId: string;
  /** Optional custom endpoint path overriding the protocol default */
  endpointPath?: string;
  /** Optional extra HTTP headers (values support `${ENV_VAR}` expansion at runtime) */
  headers?: Record<string, string>;
  /** Optional default system prompt prepended for this model */
  systemPrompt?: string;
  /** Sampling temperature */
  temperature?: number;
  /** Maximum output tokens */
  maxTokens?: number;
  /** Maximum context window size in tokens (used for compaction/budgeting) */
  contextWindow?: number;
  /** Optional token pricing (USD per 1M tokens) for cost estimation & budgets */
  pricing?: ModelPricing;
  /** Reasoning effort hint (when supported by protocol/model) */
  reasoningEffort?: ReasoningEffort | string;
  /** Supported thinking/reasoning effort bounds detected at add/import time (empty array = does not support thinking effort) */
  supportedThinkingLevels?: ReasoningEffort[];
  /** Default max agent loop steps */
  maxSteps?: number;
  /** Request or run timeout in milliseconds */
  timeoutMs?: number;
  /** Default tool permission policy for worker execution */
  toolPolicy?: ToolPolicy;
  /** System One protocol dialect */
  systemOneDialect?: SystemOneDialect;
  /** External CLI bridge configuration (used when engine === "cli") */
  cliBridge?: CliBridgeConfig;
  /** Optional human-readable description */
  description?: string;
  /** Optional organizational tags */
  tags?: string[];
}

export interface MaskedModelProfile extends Omit<ModelProfile, "apiKey"> {
  /** Masked representation safe for UI/LLM output (never contains raw secret) */
  apiKeyMasked: string;
  /** Whether an apiKey value is configured on this profile */
  hasApiKey: boolean;
  /** If apiKey uses `${ENV_VAR}`, the referenced env var name */
  apiKeyEnvVar?: string;
  /** Whether the configured apiKey resolves to a non-empty runtime secret */
  apiKeyResolved: boolean;
}

export interface AgyMgConfig {
  version: 1;
  defaultModel?: string;
  /** When true, native `/swarm` also triggers the chat model-picker prompt via PreInvocation hook */
  enhanceNativeSwarm?: boolean;
  /** Maps routing role slots (fast, worker, smart, compact, lead, guardrail) to configured model aliases */
  roleBindings?: Record<string, string>;
  models: Record<string, ModelProfile>;
}

export interface MaskedAgyMgConfig {
  version: 1;
  defaultModel?: string;
  enhanceNativeSwarm?: boolean;
  roleBindings?: Record<string, string>;
  models: Record<string, MaskedModelProfile>;
}

export interface ModelPreset {
  id: string;
  label: string;
  description: string;
  profile: Omit<ModelProfile, "name"> & { name?: string };
}

// ============================================================================
// Unified LLM IR
// ============================================================================

export type UnifiedRole = "system" | "user" | "assistant" | "tool";

export interface UnifiedToolDef {
  name: string;
  description: string;
  /** JSON Schema object describing parameters */
  parameters: Record<string, unknown>;
}

export interface UnifiedImageAttachment {
  /** Remote URL (`https://...`) or data URI (`data:image/png;base64,...`) */
  url?: string;
  /** Raw base64 payload (without data URI prefix) */
  base64?: string;
  /** MIME type (e.g. "image/png", "image/jpeg", "image/webp") */
  mimeType?: string;
  /** Optional local path label for logging */
  path?: string;
}

export interface UnifiedThinkingBlock {
  type: "thinking" | "redacted_thinking";
  thinking?: string;
  signature?: string;
  data?: string;
}

export interface UnifiedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Optional raw JSON arguments string as returned by provider */
  rawArguments?: string;
  /** Optional Gemini 2.5/3.x thoughtSignature echoed back on functionCall turns */
  thoughtSignature?: string;
}

export interface UnifiedMessage {
  role: UnifiedRole;
  content: string;
  images?: UnifiedImageAttachment[];
  toolCalls?: UnifiedToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  reasoning?: string;
  /** Preserved Anthropic extended thinking / redacted_thinking blocks for multi-turn tool use */
  thinkingBlocks?: UnifiedThinkingBlock[];
}

export interface UnifiedRequest {
  systemPrompt?: string;
  messages: UnifiedMessage[];
  tools?: UnifiedToolDef[];
  toolChoice?: "auto" | "none" | "required" | { name: string };
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort | string;
  timeoutMs?: number;
  /** Enable SSE streaming with idle-timeout reset (default true when supported) */
  stream?: boolean;
  /** Enable Anthropic ephemeral prompt-cache breakpoints (default true) */
  enablePromptCache?: boolean;
  /** Optional streaming token callback */
  onDelta?: (delta: { text?: string; reasoning?: string }) => void;
  metadata?: Record<string, unknown>;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  estimatedCostUsd?: number;
}

export type UnifiedFinishReason =
  | "stop"
  | "tool_calls"
  | "length"
  | "content_filter"
  | "error"
  | "unknown";

export interface UnifiedResponse {
  text: string;
  reasoning?: string;
  thinkingBlocks?: UnifiedThinkingBlock[];
  toolCalls: UnifiedToolCall[];
  finishReason: UnifiedFinishReason;
  usage?: TokenUsage;
  responseId?: string;
  rawFinishReason?: string;
  model?: string;
  latencyMs?: number;
  streamed?: boolean;
}

// ============================================================================
// System One IR (/v1/systemone + /v1/decisions)
// ============================================================================

export type SystemOneQuestionType = "noul" | "choice" | "score" | "box";

export interface SystemOneQuestion {
  id: string;
  type: SystemOneQuestionType;
  question: string;
  /** Closed set of candidate labels for "choice" questions */
  options?: string[];
  /** Ordered rating labels for "score" questions (e.g. ["low","medium","high"]) */
  levels?: string[];
  /** Optional numeric lower bound for "score" questions */
  minScore?: number;
  /** Optional numeric upper bound for "score" questions */
  maxScore?: number;
  /** Optional target object description for "box" questions */
  target?: string;
  /** Optional image URL or data URI for "box" / visual questions */
  imageUrl?: string;
  /** Optional probability threshold for "noul" boolean interpretation (default 0.5) */
  threshold?: number;
}

export interface SystemOneRequest {
  state: string;
  questions: SystemOneQuestion[];
  dialect?: SystemOneDialect;
  imageUrl?: string;
  timeoutMs?: number;
  context?: Record<string, unknown>;
}

export interface SystemOneBox {
  top: number;
  bottom: number;
  left: number;
  right: number;
  label?: string;
  confidence?: number;
}

export interface SystemOneAnswer {
  id: string;
  type: SystemOneQuestionType;
  /** For "noul": yes probability in [0, 1] */
  probability?: number;
  /** For "noul": boolean outcome (probability >= threshold) */
  value?: boolean;
  /** For "choice": selected winning option */
  choice?: string;
  /** For "choice" / "score": probability distribution across options/levels */
  probabilities?: Record<string, number>;
  /** For "score": numeric score value */
  score?: number;
  /** For "score": selected level label if levels were supplied */
  level?: string;
  /** For "box": primary bounding box */
  box?: SystemOneBox;
  /** For "box": optional list of bounding boxes */
  boxes?: SystemOneBox[];
  /** Overall confidence in [0, 1] when reported */
  confidence?: number;
  /** Optional short explanation if provided by server */
  rationale?: string;
  /** Raw provider answer object for debugging */
  raw?: unknown;
}

export interface SystemOneResponse {
  dialectUsed: "systemone" | "decisions";
  model: string;
  answers: SystemOneAnswer[];
  usage?: TokenUsage;
  latencyMs?: number;
  raw?: unknown;
}

// ============================================================================
// Worker & Session & Run IR
// ============================================================================

export type WorkerStepKind =
  | "assistant"
  | "tool_call"
  | "tool_result"
  | "guardrail"
  | "fallback"
  | "cli"
  | "error";

export interface WorkerStepEvent {
  step: number;
  timestamp: string;
  kind: WorkerStepKind;
  text?: string;
  reasoning?: string;
  toolName?: string;
  toolCallId?: string;
  toolArgs?: Record<string, unknown>;
  toolOutput?: string;
  isError?: boolean;
  guardrailAllowed?: boolean;
  guardrailProbability?: number;
  guardrailReason?: string;
  usage?: TokenUsage;
  durationMs?: number;
}

export type WorkerRunStatus = "completed" | "max_steps" | "error" | "aborted";

export interface WorkerRunOptions {
  /** Model alias from config */
  model: string;
  /** Concrete task instructions for the worker */
  task: string;
  /** Optional high-level plan drafted by the lead model */
  plan?: string;
  /** Working directory for file operations and shell commands */
  cwd: string;
  /** Existing session ID to resume conversation context */
  sessionId?: string;
  /** Tool permission policy override */
  policy?: ToolPolicy;
  /** Maximum loop iterations override */
  maxSteps?: number;
  /** Optional list of relevant file paths to highlight in context */
  files?: string[];
  /** Optional write-scope whitelist (relative path prefixes or globs) enforced on write_file/edit_file/delete_file */
  writablePaths?: string[];
  /** Optional image attachments (local file paths, data URIs, or URLs) for vision tasks */
  images?: string[];
  /** Optional System One model alias used as a mutating-tool safety guardrail */
  guardrailModel?: string;
  /** Minimum noul probability to allow a guarded tool call (default 0.5) */
  guardrailThreshold?: number;
  /** Overall or per-request timeout override in ms */
  timeoutMs?: number;
  /** Optional wall-clock duration budget across the full worker run in ms */
  maxDurationMs?: number;
  /** Optional cumulative token budget across the worker run */
  maxTotalTokens?: number;
  /** Optional estimated USD cost cap across the worker run */
  maxCostUsd?: number;
  /** Optional human-readable label (useful for parallel tasks) */
  label?: string;
  /** Optional abort signal */
  signal?: AbortSignal;
  /** Optional streaming step callback */
  onStep?: (event: WorkerStepEvent) => void;
}

export interface WorkerRunResult {
  runId: string;
  sessionId: string;
  model: string;
  modelId: string;
  protocol: ProtocolType;
  engine: EngineType;
  cwd: string;
  task: string;
  plan?: string;
  label?: string;
  policy: ToolPolicy;
  status: WorkerRunStatus;
  summary: string;
  error?: string;
  filesChanged: string[];
  commandsRun: string[];
  gitDiffStat?: string;
  steps: WorkerStepEvent[];
  totalSteps: number;
  usage: TokenUsage;
  /** Optional record of OMP mid-loop or outer model fallbacks */
  fallbacks?: string[];
  startedAt: string;
  completedAt: string;
  durationMs: number;
}

export interface RunSummary {
  runId: string;
  sessionId: string;
  model: string;
  modelId: string;
  protocol: ProtocolType;
  engine: EngineType;
  cwd: string;
  task: string;
  label?: string;
  status: WorkerRunStatus;
  summary: string;
  filesChanged: string[];
  totalSteps: number;
  usage: TokenUsage;
  fallbacks?: string[];
  startedAt: string;
  completedAt: string;
  durationMs: number;
}

export interface WorkerSession {
  sessionId: string;
  model: string;
  cwd: string;
  policy: ToolPolicy;
  systemPrompt?: string;
  messages: UnifiedMessage[];
  createdAt: string;
  updatedAt: string;
  runIds: string[];
}

export interface ParallelTaskSpec {
  model: string;
  task: string;
  plan?: string;
  cwd: string;
  sessionId?: string;
  policy?: ToolPolicy;
  maxSteps?: number;
  files?: string[];
  writablePaths?: string[];
  images?: string[];
  guardrailModel?: string;
  guardrailThreshold?: number;
  timeoutMs?: number;
  maxDurationMs?: number;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  label?: string;
}

export interface ParallelRunResult {
  totalTasks: number;
  succeeded: number;
  failed: number;
  durationMs: number;
  results: WorkerRunResult[];
}

export interface AskModelOptions {
  model: string;
  prompt: string;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort | string;
  images?: string[];
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AskModelResult {
  model: string;
  modelId: string;
  protocol: ProtocolType;
  text: string;
  reasoning?: string;
  usage?: TokenUsage;
  latencyMs: number;
}

export interface ModelTestResult {
  ok: boolean;
  model: string;
  modelId: string;
  protocol: ProtocolType;
  engine: EngineType;
  latencyMs: number;
  message: string;
  replyPreview?: string;
  statusCode?: number;
  error?: string;
}

export interface ToolCallTestResult {
  ok: boolean;
  supported: boolean;
  model: string;
  modelId: string;
  protocol: ProtocolType;
  engine: EngineType;
  latencyMs: number;
  message: string;
  toolNameCalled?: string;
  toolArgs?: Record<string, unknown>;
  replyPreview?: string;
  statusCode?: number;
  error?: string;
}

export interface RemoteModelEntry {
  id: string;
  displayName?: string;
  ownedBy?: string;
  supportedThinkingLevels?: ReasoningEffort[];
  contextWindow?: number;
  maxOutputTokens?: number;
  pricing?: ModelPricing;
  supportsTools?: boolean;
  supportsVision?: boolean;
}

export interface FetchRemoteModelsResult {
  ok: boolean;
  protocol: ProtocolType;
  endpoint: string;
  models: RemoteModelEntry[];
  latencyMs: number;
  message: string;
  statusCode?: number;
  error?: string;
}

// ============================================================================
// Magpie Gateway Detection IR
// ============================================================================

export interface MagpieModelEntry {
  /** Full model id as accepted by Magpie gateway (e.g. "group/worker", "zed/gpt-6-luna") */
  id: string;
  /** Provider or "group" prefix */
  provider: string;
  /** Human-readable label reported by Magpie */
  displayName: string;
  /** Supported reasoning effort values if listed */
  efforts?: string[];
  /** True for routing groups (`group/*`) */
  isGroup: boolean;
  /** Routing strategy summary from `magpie groups` (e.g. "order · 7 rules") */
  routing?: string;
  /** Optional user note/description from `magpie groups` */
  note?: string;
  /** Member chain summary from `magpie groups` */
  members?: string;
}

export interface MagpieProviderEntry {
  id: string;
  name: string;
  endpoint?: string;
  enabled: boolean;
  statusText: string;
}

export interface MagpieStatus {
  installed: boolean;
  running: boolean;
  binaryPath?: string;
  version?: string;
  gatewayUrl: string;
  models: MagpieModelEntry[];
  providers: MagpieProviderEntry[];
  error?: string;
}

// ============================================================================
// Doctor Diagnostics IR
// ============================================================================

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  detail: string;
  fixHint?: string;
}

export interface DoctorReport {
  ok: boolean;
  checkedAt: string;
  nodeVersion: string;
  dataDir: string;
  pluginDir: string;
  checks: DoctorCheckItem[];
}
