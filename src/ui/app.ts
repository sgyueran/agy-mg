import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import type {
  CliPresetType,
  DoctorReport,
  EngineType,
  FetchRemoteModelsResult,
  MagpieStatus,
  MaskedAgyMgConfig,
  MaskedModelProfile,
  ModelPreset,
  ModelPricing,
  ModelTestResult,
  ParallelRunResult,
  ProtocolType,
  ReasoningEffort,
  RemoteModelEntry,
  RunSummary,
  SystemOneDialect,
  ToolCallTestResult,
  ToolPolicy,
  WorkerRunResult,
  WorkerStepEvent,
} from "../types.js";
import type { UsageBucket, UsageReport } from "../worker/usage-stats.js";

type TabId = "models" | "runs";

interface ActiveRunInfo {
  runId: string;
  sessionId: string;
  model: string;
  label?: string;
  task: string;
  cwd: string;
  startedAt: string;
  currentStep: number;
  maxSteps: number;
  lastTool?: string;
  lastEventText?: string;
  totalTokens: number;
}

interface PanelStatePayload {
  kind?: "panel_state";
  activeTab?: TabId;
  selectedRunId?: string;
  config: MaskedAgyMgConfig;
  presets: ModelPreset[];
  magpie: MagpieStatus;
  runs: RunSummary[];
  activeRuns?: ActiveRunInfo[];
  dataDir?: string;
}

interface DispatchPayload {
  kind: "dispatch_result";
  run: WorkerRunResult;
  truncated?: boolean;
}

interface ParallelPayload {
  kind: "parallel_result";
  parallel: ParallelRunResult;
  truncated?: boolean;
}

interface ToastState {
  tone: "info" | "success" | "error";
  text: string;
}

interface ModelFormDraft {
  isEditing: boolean;
  originalName?: string;
  name: string;
  protocol: ProtocolType;
  engine: EngineType;
  modelId: string;
  baseUrl: string;
  apiKey: string;
  apiKeyHint: string;
  endpointPath: string;
  toolPolicy: ToolPolicy;
  maxSteps: string;
  temperature: string;
  maxTokens: string;
  contextWindow: string;
  priceInputPer1M: string;
  priceOutputPer1M: string;
  priceCachedInputPer1M: string;
  priceCacheWritePer1M: string;
  timeoutMs: string;
  reasoningEffort: string;
  supportedThinkingLevels?: ReasoningEffort[];
  systemOneDialect: SystemOneDialect;
  cliPreset: CliPresetType;
  cliCommand: string;
  cliArgs: string;
  cliPromptMode: "arg" | "stdin";
  systemPrompt: string;
  description: string;
  setAsDefault: boolean;
}

interface UiState {
  connected: boolean;
  loading: boolean;
  mode: "panel" | "inline_dispatch" | "inline_parallel";
  tab: TabId;
  config: MaskedAgyMgConfig;
  presets: ModelPreset[];
  magpie: MagpieStatus | null;
  runs: RunSummary[];
  activeRuns: ActiveRunInfo[];
  cancellingRunIds: string[];
  dataDir: string;
  inlineRun: WorkerRunResult | null;
  inlineParallel: ParallelRunResult | null;
  selectedRunId: string | null;
  selectedRunDetail: WorkerRunResult | null;
  loadingRunDetail: boolean;
  testResults: Record<string, ModelTestResult | { testing: true }>;
  toolTestResults: Record<string, ToolCallTestResult | { testing: true }>;
  confirmDelete: string | null;
  importingMagpie: boolean;
  magpiePickerOpen: boolean;
  magpieSelectedIds: string[];
  fetchingRemoteModels: boolean;
  remoteModels: RemoteModelEntry[];
  remoteModelsEndpoint: string;
  remoteModelsFilter: string;
  remoteSelectedIds: string[];
  batchSavingRemote: boolean;
  savingSettings: boolean;
  bindingSlotRole: string | null;
  slotThinkingLevel: string;
  testingAll: boolean;
  testAllDone: number;
  testAllTotal: number;
  savingModel: boolean;
  draft: ModelFormDraft | null;
  toast: ToastState | null;
  pendingToolInput: Record<string, unknown> | null;
  inlineInFlight: boolean;
  usageStats: UsageReport | null;
  usageSinceDays: number | undefined;
  loadingUsageStats: boolean;
  doctorReport: DoctorReport | null;
  runningDoctor: boolean;
}

const PROTOCOL_LABELS: Record<ProtocolType, string> = {
  openai: "OpenAI",
  responses: "Responses",
  anthropic: "Anthropic",
  gemini: "Gemini",
  system_one: "System One",
};

const ENGINE_LABELS: Record<EngineType, string> = {
  agent: "内置代理",
  direct: "直连单轮",
  cli: "外部 CLI",
};

const STATUS_LABELS: Record<string, string> = {
  completed: "已完成",
  max_steps: "达到步数上限",
  error: "失败",
  aborted: "已中止",
};

function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

const state: UiState = {
  connected: false,
  loading: true,
  mode: "panel",
  tab: "models",
  config: { version: 1, models: {} },
  presets: [],
  magpie: null,
  runs: [],
  activeRuns: [],
  cancellingRunIds: [],
  dataDir: "",
  inlineRun: null,
  inlineParallel: null,
  selectedRunId: null,
  selectedRunDetail: null,
  loadingRunDetail: false,
  testResults: {},
  toolTestResults: {},
  confirmDelete: null,
  importingMagpie: false,
  magpiePickerOpen: false,
  magpieSelectedIds: [],
  fetchingRemoteModels: false,
  remoteModels: [],
  remoteModelsEndpoint: "",
  remoteModelsFilter: "",
  remoteSelectedIds: [],
  batchSavingRemote: false,
  savingSettings: false,
  bindingSlotRole: null,
  slotThinkingLevel: "",
  testingAll: false,
  testAllDone: 0,
  testAllTotal: 0,
  savingModel: false,
  draft: null,
  toast: null,
  pendingToolInput: null,
  inlineInFlight: false,
  usageStats: null,
  usageSinceDays: 7,
  loadingUsageStats: false,
  doctorReport: null,
  runningDoctor: false,
};

const app = new App({ name: "agy-mg", version: "0.3.0" }, {});
let toastTimer: number | undefined;
let stateFetchInFlight: Promise<void> | null = null;
let receivedToolResult = false;
let runDetailRequestSeq = 0;
let usageStatsRequestSeq = 0;
let activeRunsPollTimer: number | undefined;
let activeRunsPollInFlight = false;
let lastActiveRunsSignature = "";
let renderedDraftRef: ModelFormDraft | null = null;
let skipNextDraftSync = false;

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDuration(ms?: number): string {
  if (ms === undefined || Number.isNaN(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${rem}s`;
}

interface TokenUsageDisplay {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningTokens?: number;
  estimatedCostUsd?: number;
}

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function formatCostUsd(usd?: number): string {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return "—";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

function formatTokens(usage?: TokenUsageDisplay): string {
  if (!usage) return "0 tok";
  const total = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  const base = `${formatTokenCount(total)} tok`;
  const parts: string[] = [base];
  const cached = usage.cachedInputTokens ?? 0;
  const cacheCreate = usage.cacheCreationInputTokens ?? 0;
  const input = usage.inputTokens ?? 0;
  if (cached > 0 && input > 0) {
    const pct = Math.min(100, (cached / input) * 100).toFixed(0);
    parts.push(`缓存 ${pct}%`);
  }
  if (cacheCreate > 0) {
    parts.push(`写入缓存 ${formatTokenCount(cacheCreate)}`);
  }
  if ((usage.reasoningTokens ?? 0) > 0) {
    parts.push(`思考 ${formatTokenCount(usage.reasoningTokens!)}`);
  }
  if (typeof usage.estimatedCostUsd === "number" && usage.estimatedCostUsd > 0) {
    parts.push(formatCostUsd(usage.estimatedCostUsd));
  }
  return parts.join(" · ");
}

function formatTokensTooltip(usage?: TokenUsageDisplay): string {
  if (!usage) return "";
  const segs: string[] = [];
  if (usage.inputTokens !== undefined) segs.push(`输入: ${usage.inputTokens}`);
  if (usage.outputTokens !== undefined) segs.push(`输出: ${usage.outputTokens}`);
  if ((usage.cachedInputTokens ?? 0) > 0) segs.push(`缓存命中: ${usage.cachedInputTokens}`);
  if ((usage.cacheCreationInputTokens ?? 0) > 0) {
    segs.push(`缓存写入: ${usage.cacheCreationInputTokens}`);
  }
  if ((usage.reasoningTokens ?? 0) > 0) segs.push(`思考: ${usage.reasoningTokens}`);
  if (typeof usage.estimatedCostUsd === "number" && usage.estimatedCostUsd > 0) {
    segs.push(`预估费用: ${formatCostUsd(usage.estimatedCostUsd)}`);
  }
  return segs.join(" | ");
}

function formatTime(iso?: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return iso;
  }
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case "completed":
      return "badge-success";
    case "max_steps":
      return "badge-warning";
    case "error":
    case "aborted":
      return "badge-danger";
    default:
      return "badge-info";
  }
}

function renderToast(): void {
  const toastRoot = document.getElementById("toast-root");
  if (!toastRoot) return;
  if (!state.toast) {
    toastRoot.innerHTML = "";
    return;
  }
  toastRoot.innerHTML = `
    <div class="toast ${state.toast.tone}">
      <span>${esc(state.toast.text)}</span>
      <button type="button" class="toast-close" data-action="dismiss-toast" aria-label="关闭通知">&times;</button>
    </div>
  `;
}

function dismissToast(): void {
  if (toastTimer !== undefined) {
    window.clearTimeout(toastTimer);
    toastTimer = undefined;
  }
  state.toast = null;
  renderToast();
}

function showToast(tone: ToastState["tone"], text: string, durationMs = 4500): void {
  state.toast = { tone, text };
  if (toastTimer !== undefined) {
    window.clearTimeout(toastTimer);
  }
  toastTimer = window.setTimeout(() => {
    state.toast = null;
    toastTimer = undefined;
    renderToast();
  }, durationMs);
  renderToast();
}

function applyPanelState(payload: PanelStatePayload): void {
  state.config = payload.config ?? { version: 1, models: {} };
  if (Array.isArray(payload.presets)) {
    state.presets = payload.presets;
  }
  if (payload.magpie) {
    state.magpie = payload.magpie;
  }
  if (Array.isArray(payload.runs)) {
    state.runs = payload.runs;
  }
  if (Array.isArray(payload.activeRuns)) {
    state.activeRuns = payload.activeRuns;
    lastActiveRunsSignature = JSON.stringify(payload.activeRuns);
  }
  if (typeof payload.dataDir === "string") {
    state.dataDir = payload.dataDir;
  }
  if (payload.activeTab === "models" || payload.activeTab === "runs") {
    state.tab = payload.activeTab;
  }
  if (payload.selectedRunId) {
    state.selectedRunId = payload.selectedRunId;
  }
  syncActiveRunsPolling();
}

function shouldPollActiveRuns(): boolean {
  return state.connected && (state.activeRuns.length > 0 || state.inlineInFlight);
}

function syncActiveRunsPolling(): void {
  if (shouldPollActiveRuns()) {
    if (activeRunsPollTimer === undefined) {
      activeRunsPollTimer = window.setInterval(() => {
        void pollActiveRuns();
      }, 2500);
    }
  } else if (activeRunsPollTimer !== undefined) {
    window.clearInterval(activeRunsPollTimer);
    activeRunsPollTimer = undefined;
  }
}

function updateRunsTabLiveIndicator(): void {
  const host = document.getElementById("runs-tab-live-slot");
  if (!host) return;
  host.innerHTML =
    state.activeRuns.length > 0
      ? `<span class="tab-live"><span class="live-dot"></span>${state.activeRuns.length}</span>`
      : "";
}

async function pollActiveRuns(): Promise<void> {
  if (!state.connected || activeRunsPollInFlight) return;
  activeRunsPollInFlight = true;
  const prevCount = state.activeRuns.length;
  try {
    const res = await app.callServerTool({
      name: "app_list_active_runs",
      arguments: {},
    });
    if (res.isError) return;
    const data = extractStructured(res) as { activeRuns?: ActiveRunInfo[] } | null;
    const nextRuns = Array.isArray(data?.activeRuns) ? data.activeRuns : [];
    const activeIdSet = new Set(nextRuns.map((r) => r.runId));
    state.cancellingRunIds = state.cancellingRunIds.filter((id) => activeIdSet.has(id));

    const sig = JSON.stringify(nextRuns);
    const changed = sig !== lastActiveRunsSignature;
    state.activeRuns = nextRuns;
    lastActiveRunsSignature = sig;

    if (prevCount > 0 && nextRuns.length === 0 && state.mode === "panel" && !state.inlineInFlight) {
      void fetchFullState(true);
    }

    if (changed) {
      if (state.inlineInFlight) {
        render();
      } else if (state.mode === "panel") {
        if (state.tab === "runs") {
          render();
        } else if (state.draft) {
          // Avoid disrupting active form editing; update the live indicator in place
          updateRunsTabLiveIndicator();
        } else {
          render();
        }
      }
    }
  } catch {
    // Transient polling errors should stay silent
  } finally {
    activeRunsPollInFlight = false;
    syncActiveRunsPolling();
  }
}

async function cancelRunById(runId: string): Promise<void> {
  if (!runId || state.cancellingRunIds.includes(runId)) return;
  state.cancellingRunIds = [...state.cancellingRunIds, runId];
  render();
  try {
    const res = await app.callServerTool({
      name: "app_cancel_run",
      arguments: { runId },
    });
    if (res.isError) {
      state.cancellingRunIds = state.cancellingRunIds.filter((id) => id !== runId);
      showToast("error", extractErrorText(res, `停止运行 ${runId} 失败。`));
      render();
      return;
    }
    const data = extractStructured(res) as { ok?: boolean; cancelled?: boolean } | null;
    if (data?.cancelled) {
      showToast("info", `已请求停止运行 ${runId}…`);
    } else {
      state.cancellingRunIds = state.cancellingRunIds.filter((id) => id !== runId);
      showToast("info", `运行 ${runId} 已结束或不在执行中。`);
    }
    void pollActiveRuns();
  } catch (err) {
    state.cancellingRunIds = state.cancellingRunIds.filter((id) => id !== runId);
    showToast("error", err instanceof Error ? err.message : String(err));
    render();
  }
}

function extractStructured(result: unknown): Record<string, unknown> | null {
  if (!result || typeof result !== "object") return null;
  const r = result as {
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };
  if (r.structuredContent && typeof r.structuredContent === "object") {
    return r.structuredContent as Record<string, unknown>;
  }
  const firstText = r.content?.find((c) => c.type === "text" && typeof c.text === "string")?.text;
  if (firstText) {
    try {
      const parsed = JSON.parse(firstText) as unknown;
      if (parsed && typeof parsed === "object") {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Plain text content
    }
  }
  return null;
}

function extractErrorText(result: unknown, fallback: string): string {
  if (!result || typeof result !== "object") return fallback;
  const r = result as { content?: Array<{ type?: string; text?: string }> };
  const txt = r.content?.find((c) => c.type === "text" && typeof c.text === "string")?.text;
  return txt || fallback;
}

async function fetchFullState(silent = false): Promise<void> {
  if (!state.connected) return;
  if (stateFetchInFlight) return stateFetchInFlight;

  stateFetchInFlight = (async () => {
    if (!silent) {
      state.loading = true;
      render();
    }
    try {
      const res = await app.callServerTool({
        name: "app_get_state",
        arguments: {},
      });
      if (res.isError) {
        showToast("error", extractErrorText(res, "加载 agy-mg 状态失败。"));
        return;
      }
      const data = extractStructured(res) as PanelStatePayload | null;
      if (data) {
        applyPanelState(data);
      }
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      state.loading = false;
      stateFetchInFlight = null;
      render();
    }
  })();

  return stateFetchInFlight;
}

async function loadRunDetail(runId: string): Promise<void> {
  const seq = ++runDetailRequestSeq;
  state.selectedRunId = runId;
  state.loadingRunDetail = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_get_run_detail",
      arguments: { runId },
    });
    if (seq !== runDetailRequestSeq) return;
    if (res.isError) {
      showToast("error", extractErrorText(res, `加载运行记录 ${runId} 失败。`));
      return;
    }
    const data = extractStructured(res) as { run?: WorkerRunResult | null; error?: string } | null;
    if (seq !== runDetailRequestSeq) return;
    state.selectedRunDetail = data?.run ?? null;
    if (data?.error) {
      showToast("error", data.error);
    }
  } catch (err) {
    if (seq !== runDetailRequestSeq) return;
    showToast("error", err instanceof Error ? err.message : String(err));
  } finally {
    if (seq === runDetailRequestSeq) {
      state.loadingRunDetail = false;
      render();
    }
  }
}

async function loadUsageStats(sinceDays: number | undefined = state.usageSinceDays): Promise<void> {
  const seq = ++usageStatsRequestSeq;
  state.usageSinceDays = sinceDays;
  state.loadingUsageStats = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_get_usage_stats",
      arguments: sinceDays !== undefined ? { sinceDays } : {},
    });
    if (seq !== usageStatsRequestSeq) return;
    if (res.isError) {
      showToast("error", extractErrorText(res, "加载用量统计失败。"));
      return;
    }
    const data = extractStructured(res) as { usage?: UsageReport } | null;
    if (seq !== usageStatsRequestSeq) return;
    if (data?.usage) {
      state.usageStats = data.usage;
    }
  } catch (err) {
    if (seq !== usageStatsRequestSeq) return;
    showToast("error", err instanceof Error ? err.message : String(err));
  } finally {
    if (seq === usageStatsRequestSeq) {
      state.loadingUsageStats = false;
      render();
    }
  }
}

async function runDoctorCheck(probeNetwork = false): Promise<void> {
  if (state.runningDoctor) return;
  state.runningDoctor = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_run_doctor",
      arguments: probeNetwork ? { probeNetwork: true } : {},
    });
    if (res.isError) {
      showToast("error", extractErrorText(res, "环境自检失败。"));
      return;
    }
    const data = extractStructured(res) as { report?: DoctorReport } | null;
    if (data?.report) {
      state.doctorReport = data.report;
      const fails = data.report.checks.filter((c) => c.status === "fail").length;
      const warns = data.report.checks.filter((c) => c.status === "warn").length;
      showToast(
        data.report.ok ? "success" : "error",
        data.report.ok
          ? warns > 0
            ? `自检通过（${warns} 项提醒）`
            : "自检全部通过"
          : `自检发现 ${fails} 项异常，${warns} 项提醒`,
      );
    }
  } catch (err) {
    showToast("error", err instanceof Error ? err.message : String(err));
  } finally {
    state.runningDoctor = false;
    render();
  }
}

async function runModelTest(name: string, silentToast = false): Promise<boolean> {
  state.testResults[name] = { testing: true };
  render();
  let ok = false;
  try {
    const res = await app.callServerTool({
      name: "app_test_model",
      arguments: { name },
    });
    const data = extractStructured(res) as { result?: ModelTestResult } | null;
    if (data?.result) {
      state.testResults[name] = data.result;
      ok = Boolean(data.result.ok);
      if (!silentToast) {
        showToast(
          data.result.ok ? "success" : "error",
          data.result.ok
            ? `${name}: 连通成功（${formatDuration(data.result.latencyMs)}）`
            : `${name}: ${data.result.error || data.result.message}`,
        );
      }
    } else if (res.isError) {
      const msg = extractErrorText(res, "连通性测试失败。");
      state.testResults[name] = {
        ok: false,
        model: name,
        modelId: state.config.models[name]?.modelId ?? "",
        protocol: state.config.models[name]?.protocol ?? "openai",
        engine: state.config.models[name]?.engine ?? "agent",
        latencyMs: 0,
        message: msg,
        error: msg,
      };
      if (!silentToast) {
        showToast("error", msg);
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    state.testResults[name] = {
      ok: false,
      model: name,
      modelId: state.config.models[name]?.modelId ?? "",
      protocol: state.config.models[name]?.protocol ?? "openai",
      engine: state.config.models[name]?.engine ?? "agent",
      latencyMs: 0,
      message: msg,
      error: msg,
    };
    if (!silentToast) {
      showToast("error", `${name}: ${msg}`);
    }
  }
  render();
  return ok;
}

async function runTestAllModels(): Promise<void> {
  if (state.testingAll) return;
  const names = Object.keys(state.config.models);
  if (names.length === 0) return;

  state.testingAll = true;
  state.testAllDone = 0;
  state.testAllTotal = names.length;
  for (const name of names) {
    state.testResults[name] = { testing: true };
  }
  render();

  let passed = 0;
  let failed = 0;
  let cursor = 0;
  const concurrency = Math.min(4, names.length);

  async function worker(): Promise<void> {
    while (cursor < names.length) {
      const name = names[cursor++]!;
      const ok = await runModelTest(name, true);
      if (ok) passed++;
      else failed++;
      state.testAllDone++;
      render();
    }
  }

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    showToast(
      failed === 0 ? "success" : passed > 0 ? "info" : "error",
      failed === 0
        ? `一键测试完成：全部 ${passed} 个模型均连通。`
        : `一键测试完成：${passed} 个连通，${failed} 个失败。`,
    );
  } finally {
    state.testingAll = false;
    render();
  }
}

async function runToolCallingTest(name: string): Promise<void> {
  state.toolTestResults[name] = { testing: true };
  render();
  try {
    const res = await app.callServerTool({
      name: "app_test_tools",
      arguments: { name },
    });
    const data = extractStructured(res) as { result?: ToolCallTestResult } | null;
    if (data?.result) {
      state.toolTestResults[name] = data.result;
      showToast(
        data.result.supported ? "success" : "error",
        `${name}: ${data.result.message}`,
      );
    } else if (res.isError) {
      const msg = extractErrorText(res, "工具调用检测失败。");
      state.toolTestResults[name] = {
        ok: false,
        supported: false,
        model: name,
        modelId: state.config.models[name]?.modelId ?? "",
        protocol: state.config.models[name]?.protocol ?? "openai",
        engine: state.config.models[name]?.engine ?? "agent",
        latencyMs: 0,
        message: msg,
        error: msg,
      };
      showToast("error", msg);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showToast("error", `${name}: ${msg}`);
    delete state.toolTestResults[name];
  }
  render();
}

async function fetchRemoteModelsFromDraft(): Promise<void> {
  if (!state.draft || state.fetchingRemoteModels) return;
  syncDraftFromDom();
  const baseUrl = state.draft.baseUrl.trim();
  if (!baseUrl) {
    showToast("error", "请先填写 Base URL 再拉取模型列表。");
    return;
  }
  state.fetchingRemoteModels = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_fetch_remote_models",
      arguments: {
        protocol: state.draft.protocol,
        baseUrl,
        ...(state.draft.apiKey.trim() ? { apiKey: state.draft.apiKey.trim() } : {}),
        ...(state.draft.isEditing && state.draft.originalName
          ? { existingName: state.draft.originalName }
          : {}),
      },
    });
    const data = extractStructured(res) as { result?: FetchRemoteModelsResult } | null;
    if (res.isError || !data?.result?.ok) {
      showToast(
        "error",
        data?.result?.message || extractErrorText(res, "拉取远端模型列表失败。"),
      );
      return;
    }
    state.remoteModels = data.result.models;
    state.remoteModelsEndpoint = data.result.endpoint;
    state.remoteSelectedIds = [];
    state.remoteModelsFilter = "";
    showToast(
      data.result.models.length > 0 ? "success" : "info",
      data.result.models.length > 0
        ? `已拉取 ${data.result.models.length} 个模型（${formatDuration(data.result.latencyMs)}），可填入单个或勾选批量添加。`
        : "接口可达，但返回的模型列表为空。",
    );
  } catch (err) {
    showToast("error", err instanceof Error ? err.message : String(err));
  } finally {
    state.fetchingRemoteModels = false;
    render();
  }
}

async function batchAddRemoteModels(): Promise<void> {
  if (!state.draft || state.batchSavingRemote) return;
  syncDraftFromDom();
  const selected = state.remoteSelectedIds.filter(Boolean);
  if (selected.length === 0) {
    showToast("info", "请先勾选至少一个远端模型。");
    return;
  }
  const baseUrl = state.draft.baseUrl.trim();
  if (!baseUrl) {
    showToast("error", "Base URL 不能为空。");
    return;
  }

  const parseNum = (v: string): number | undefined => {
    const n = Number(v.trim());
    return v.trim() && Number.isFinite(n) ? n : undefined;
  };

  state.batchSavingRemote = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_batch_save_models",
      arguments: {
        protocol: state.draft.protocol,
        engine: state.draft.engine,
        baseUrl,
        ...(state.draft.apiKey.trim() ? { apiKey: state.draft.apiKey.trim() } : {}),
        ...(state.draft.isEditing && state.draft.originalName
          ? { existingName: state.draft.originalName }
          : {}),
        toolPolicy: state.draft.toolPolicy,
        maxSteps: parseNum(state.draft.maxSteps),
        temperature: parseNum(state.draft.temperature),
        maxTokens: parseNum(state.draft.maxTokens),
        timeoutMs: parseNum(state.draft.timeoutMs),
        ...(state.draft.reasoningEffort ? { reasoningEffort: state.draft.reasoningEffort } : {}),
        modelIds: selected,
      },
    });
    if (res.isError) {
      showToast("error", extractErrorText(res, "批量添加模型失败。"));
      return;
    }
    const data = extractStructured(res) as {
      created?: MaskedModelProfile[];
      config?: MaskedAgyMgConfig;
    } | null;
    if (data?.config) state.config = data.config;
    const count = data?.created?.length ?? selected.length;
    state.remoteSelectedIds = [];
    state.remoteModels = [];
    state.draft = null;
    showToast("success", `已批量添加 ${count} 个外部模型别名。`);
  } catch (err) {
    showToast("error", err instanceof Error ? err.message : String(err));
  } finally {
    state.batchSavingRemote = false;
    render();
  }
}

async function toggleEnhanceNativeSwarm(enabled: boolean): Promise<void> {
  if (state.savingSettings) return;
  state.savingSettings = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_update_settings",
      arguments: { enhanceNativeSwarm: enabled },
    });
    if (res.isError) {
      showToast("error", extractErrorText(res, "更新设置失败。"));
      return;
    }
    const data = extractStructured(res) as { config?: MaskedAgyMgConfig } | null;
    if (data?.config) {
      state.config = data.config;
    } else {
      state.config.enhanceNativeSwarm = enabled;
    }
    showToast(
      "success",
      enabled
        ? "已开启：使用原生 /swarm 时将直接按控制台 OMP 职能槽位自动分流（不弹窗）。"
        : "已关闭：原生 /swarm 恢复默认行为（/mg-swarm 仍随时可用）。",
    );
  } catch (err) {
    showToast("error", err instanceof Error ? err.message : String(err));
  } finally {
    state.savingSettings = false;
    render();
  }
}

async function bindSlotToAlias(
  role: string,
  targetValue: string | null,
  keepPickerOpen = false,
): Promise<void> {
  if (state.savingSettings) return;
  state.savingSettings = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_update_settings",
      arguments: { roleBindings: { [role]: targetValue } },
    });
    if (res.isError) {
      showToast("error", extractErrorText(res, "更新分流槽位绑定失败。"));
      return;
    }
    const data = extractStructured(res) as { config?: MaskedAgyMgConfig } | null;
    if (data?.config) {
      state.config = data.config;
    }
    const persisted = targetValue
      ? state.config.roleBindings?.[role] === targetValue
      : !state.config.roleBindings?.[role];
    if (!persisted) {
      showToast(
        "error",
        "后端 MCP 服务尚未加载最新版本，请在插件页重连/刷新 agy-mg 服务后再试。",
      );
      return;
    }
    if (!keepPickerOpen) {
      state.bindingSlotRole = null;
    }
    showToast(
      "success",
      targetValue ? `已将「${targetValue}」分配给槽位 ${role}。` : `已解除槽位 ${role} 的绑定。`,
    );
  } catch (err) {
    showToast("error", err instanceof Error ? err.message : String(err));
  } finally {
    state.savingSettings = false;
    render();
  }
}

async function deleteModelAlias(name: string): Promise<void> {
  try {
    const res = await app.callServerTool({
      name: "app_delete_model",
      arguments: { name },
    });
    if (res.isError) {
      showToast("error", extractErrorText(res, `删除「${name}」失败。`));
      return;
    }
    const data = extractStructured(res) as { config?: MaskedAgyMgConfig } | null;
    if (data?.config) {
      state.config = data.config;
    }
    state.confirmDelete = null;
    delete state.testResults[name];
    showToast("success", `已删除模型别名「${name}」。`);
    render();
  } catch (err) {
    showToast("error", err instanceof Error ? err.message : String(err));
  }
}

async function importMagpieModels(): Promise<void> {
  if (state.importingMagpie) return;
  const selected = state.magpieSelectedIds.filter(Boolean);
  if (selected.length === 0) {
    showToast("info", "请先勾选需要导入的 Magpie 模型或路由组。");
    return;
  }
  state.importingMagpie = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_import_magpie",
      arguments: { onlyModelIds: selected },
    });
    if (res.isError) {
      showToast("error", extractErrorText(res, "Magpie 导入失败。"));
      return;
    }
    const data = extractStructured(res) as {
      imported?: MaskedModelProfile[];
      magpie?: MagpieStatus;
      config?: MaskedAgyMgConfig;
    } | null;
    if (data?.config) state.config = data.config;
    if (data?.magpie) state.magpie = data.magpie;
    const count = data?.imported?.length ?? 0;
    state.magpieSelectedIds = [];
    state.magpiePickerOpen = false;
    showToast(
      count > 0 ? "success" : "info",
      count > 0
        ? `已从本机 Magpie 导入 ${count} 个选中的模型。`
        : "所选 Magpie 模型均已配置，无需重复导入。",
    );
  } catch (err) {
    showToast("error", err instanceof Error ? err.message : String(err));
  } finally {
    state.importingMagpie = false;
    render();
  }
}

function createDraftFromPreset(preset?: ModelPreset): ModelFormDraft {
  const p = preset?.profile;
  return {
    isEditing: false,
    name: p?.name ?? "worker",
    protocol: p?.protocol ?? "openai",
    engine: p?.engine ?? "agent",
    modelId: p?.modelId ?? "gpt-4.1",
    baseUrl: p?.baseUrl ?? "https://api.openai.com/v1",
    apiKey: p?.apiKey ?? "${OPENAI_API_KEY}",
    apiKeyHint: "填写 API Key 或 ${ENV_VAR} 环境变量占位符",
    endpointPath: p?.endpointPath ?? "",
    toolPolicy: p?.toolPolicy ?? "workspace-write",
    maxSteps: p?.maxSteps !== undefined ? String(p.maxSteps) : "20",
    temperature: p?.temperature !== undefined ? String(p.temperature) : "0.2",
    maxTokens: p?.maxTokens !== undefined ? String(p.maxTokens) : "32768",
    contextWindow: p?.contextWindow !== undefined ? String(p.contextWindow) : "",
    priceInputPer1M: p?.pricing?.inputPer1M !== undefined ? String(p.pricing.inputPer1M) : "",
    priceOutputPer1M: p?.pricing?.outputPer1M !== undefined ? String(p.pricing.outputPer1M) : "",
    priceCachedInputPer1M:
      p?.pricing?.cachedInputPer1M !== undefined ? String(p.pricing.cachedInputPer1M) : "",
    priceCacheWritePer1M:
      p?.pricing?.cacheWritePer1M !== undefined ? String(p.pricing.cacheWritePer1M) : "",
    timeoutMs: p?.timeoutMs !== undefined ? String(p.timeoutMs) : "120000",
    reasoningEffort: p?.reasoningEffort ?? "",
    systemOneDialect: p?.systemOneDialect ?? "auto",
    cliPreset: p?.cliBridge?.preset ?? "claude",
    cliCommand: p?.cliBridge?.command ?? "claude",
    cliArgs: p?.cliBridge?.args?.join(" ") ?? "-p --output-format text",
    cliPromptMode: p?.cliBridge?.promptMode ?? "stdin",
    systemPrompt: p?.systemPrompt ?? "",
    description: p?.description ?? "",
    setAsDefault: Object.keys(state.config.models).length === 0,
  };
}

function createDraftFromExisting(profile: MaskedModelProfile): ModelFormDraft {
  return {
    isEditing: true,
    originalName: profile.name,
    name: profile.name,
    protocol: profile.protocol,
    engine: profile.engine,
    modelId: profile.modelId,
    baseUrl: profile.baseUrl,
    apiKey: profile.apiKeyEnvVar ? `\${${profile.apiKeyEnvVar}}` : "",
    apiKeyHint: profile.hasApiKey
      ? `已保存密钥: ${profile.apiKeyMasked}（留空则保留原有密钥）`
      : "未配置 API Key（本机网关或 CLI 可留空）",
    endpointPath: profile.endpointPath ?? "",
    toolPolicy: profile.toolPolicy ?? "workspace-write",
    maxSteps: profile.maxSteps !== undefined ? String(profile.maxSteps) : "",
    temperature: profile.temperature !== undefined ? String(profile.temperature) : "",
    maxTokens: profile.maxTokens !== undefined ? String(profile.maxTokens) : "",
    contextWindow: profile.contextWindow !== undefined ? String(profile.contextWindow) : "",
    priceInputPer1M:
      profile.pricing?.inputPer1M !== undefined ? String(profile.pricing.inputPer1M) : "",
    priceOutputPer1M:
      profile.pricing?.outputPer1M !== undefined ? String(profile.pricing.outputPer1M) : "",
    priceCachedInputPer1M:
      profile.pricing?.cachedInputPer1M !== undefined
        ? String(profile.pricing.cachedInputPer1M)
        : "",
    priceCacheWritePer1M:
      profile.pricing?.cacheWritePer1M !== undefined
        ? String(profile.pricing.cacheWritePer1M)
        : "",
    timeoutMs: profile.timeoutMs !== undefined ? String(profile.timeoutMs) : "",
    reasoningEffort: profile.reasoningEffort ?? "",
    supportedThinkingLevels:
      profile.supportedThinkingLevels !== undefined
        ? [...profile.supportedThinkingLevels]
        : undefined,
    systemOneDialect: profile.systemOneDialect ?? "auto",
    cliPreset: profile.cliBridge?.preset ?? "custom",
    cliCommand: profile.cliBridge?.command ?? "",
    cliArgs: profile.cliBridge?.args?.join(" ") ?? "",
    cliPromptMode: profile.cliBridge ? (profile.cliBridge.promptMode ?? "arg") : "stdin",
    systemPrompt: profile.systemPrompt ?? "",
    description: profile.description ?? "",
    setAsDefault: state.config.defaultModel === profile.name,
  };
}

async function saveDraftModel(form: HTMLFormElement): Promise<void> {
  if (!state.draft || state.savingModel) return;
  const fd = new FormData(form);
  const str = (key: string): string => String(fd.get(key) ?? "").trim();
  const num = (key: string): number | undefined => {
    const raw = str(key);
    if (!raw) return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  };

  const name = str("name");
  const protocol = str("protocol") as ProtocolType;
  const engine = str("engine") as EngineType;
  const modelId = str("modelId");
  const baseUrl = str("baseUrl");
  const apiKey = str("apiKey");

  if (!name) {
    showToast("error", "请填写模型别名。");
    return;
  }
  if (!modelId && engine !== "cli") {
    showToast("error", "请填写远端 Model ID。");
    return;
  }
  if (!baseUrl && engine !== "cli") {
    showToast("error", "HTTP 协议必须填写 Base URL。");
    return;
  }

  const argsPayload: Record<string, unknown> = {
    name,
    protocol,
    engine,
    modelId: modelId || str("cliCommand") || name,
    baseUrl,
    toolPolicy: (str("toolPolicy") || "workspace-write") as ToolPolicy,
    setAsDefault: fd.get("setAsDefault") === "on",
  };

  if (apiKey) {
    argsPayload.apiKey = apiKey;
  }
  const endpointPath = str("endpointPath");
  if (endpointPath) argsPayload.endpointPath = endpointPath;

  const maxSteps = num("maxSteps");
  if (maxSteps !== undefined) argsPayload.maxSteps = maxSteps;

  const temperature = num("temperature");
  if (temperature !== undefined) argsPayload.temperature = temperature;

  const maxTokens = num("maxTokens");
  if (maxTokens !== undefined) argsPayload.maxTokens = maxTokens;

  const contextWindow = num("contextWindow");
  if (contextWindow !== undefined && contextWindow > 0) {
    argsPayload.contextWindow = Math.round(contextWindow);
  }

  const priceInputPer1M = num("priceInputPer1M");
  const priceOutputPer1M = num("priceOutputPer1M");
  const priceCachedInputPer1M = num("priceCachedInputPer1M");
  const priceCacheWritePer1M = num("priceCacheWritePer1M");
  const pricing: ModelPricing = {};
  if (priceInputPer1M !== undefined && priceInputPer1M >= 0) pricing.inputPer1M = priceInputPer1M;
  if (priceOutputPer1M !== undefined && priceOutputPer1M >= 0) pricing.outputPer1M = priceOutputPer1M;
  if (priceCachedInputPer1M !== undefined && priceCachedInputPer1M >= 0) {
    pricing.cachedInputPer1M = priceCachedInputPer1M;
  }
  if (priceCacheWritePer1M !== undefined && priceCacheWritePer1M >= 0) {
    pricing.cacheWritePer1M = priceCacheWritePer1M;
  }
  if (Object.keys(pricing).length > 0) {
    argsPayload.pricing = pricing;
  }

  const timeoutMs = num("timeoutMs");
  if (timeoutMs !== undefined) argsPayload.timeoutMs = timeoutMs;

  const reasoningEffort = str("reasoningEffort");
  if (reasoningEffort) argsPayload.reasoningEffort = reasoningEffort;

  if (state.draft?.supportedThinkingLevels !== undefined) {
    argsPayload.supportedThinkingLevels = state.draft.supportedThinkingLevels;
  }

  if (protocol === "system_one") {
    argsPayload.systemOneDialect = (str("systemOneDialect") || "auto") as SystemOneDialect;
  }

  if (engine === "cli") {
    const cliCommand = str("cliCommand") || str("cliPreset") || "claude";
    const cliArgsRaw = str("cliArgs");
    const cliArgs = cliArgsRaw ? cliArgsRaw.split(/\s+/).filter(Boolean) : undefined;
    argsPayload.cliBridge = {
      command: cliCommand,
      args: cliArgs,
      promptMode: (str("cliPromptMode") || "arg") as "arg" | "stdin",
      preset: (str("cliPreset") || "custom") as CliPresetType,
      timeoutMs: timeoutMs ?? 300_000,
    };
  }

  const systemPrompt = str("systemPrompt");
  if (systemPrompt) argsPayload.systemPrompt = systemPrompt;

  const description = str("description");
  if (description) argsPayload.description = description;

  if (state.draft?.isEditing && state.draft.originalName && state.draft.originalName !== name) {
    argsPayload.renameFrom = state.draft.originalName;
  }

  state.savingModel = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_save_model",
      arguments: argsPayload,
    });
    if (res.isError) {
      showToast("error", extractErrorText(res, "保存模型配置失败。"));
      return;
    }
    const data = extractStructured(res) as { config?: MaskedAgyMgConfig } | null;
    if (data?.config) {
      state.config = data.config;
    }
    state.draft = null;
    showToast("success", `已保存模型别名「${name}」。`);
  } catch (err) {
    showToast("error", err instanceof Error ? err.message : String(err));
  } finally {
    state.savingModel = false;
    render();
  }
}

async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToast("success", "已复制到剪贴板。");
      return;
    }
  } catch {
    // Fallback below
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
    showToast("success", "已复制到剪贴板。");
  } catch {
    showToast("error", "当前容器不支持剪贴板写入。");
  } finally {
    document.body.removeChild(ta);
  }
}

// ============================================================================
// Renderers
// ============================================================================

function renderStepItem(step: WorkerStepEvent, openByDefault = false): string {
  const kindBadge =
    step.kind === "error"
      ? "badge-danger"
      : step.kind === "fallback"
        ? "badge-warning"
        : step.kind === "guardrail"
          ? step.guardrailAllowed
            ? "badge-success"
            : "badge-danger"
          : step.kind === "tool_call"
            ? "badge-info"
            : step.kind === "tool_result" && step.isError
              ? "badge-warning"
              : "";

  const headline =
    step.kind === "tool_call"
      ? `调用工具: ${step.toolName ?? "unknown"}`
      : step.kind === "tool_result"
        ? `工具返回: ${step.toolName ?? "unknown"}${step.isError ? "（出错）" : ""}`
        : step.kind === "guardrail"
          ? `安全护栏: ${step.guardrailAllowed ? "放行" : "拦截"}${
              step.guardrailProbability !== undefined
                ? ` (p=${step.guardrailProbability.toFixed(2)})`
                : ""
            }`
          : step.kind === "fallback"
            ? "OMP 模型回退"
            : step.kind === "cli"
              ? "外部 CLI 执行"
              : step.kind === "error"
                ? "错误"
                : "模型输出";

  const bodyParts: string[] = [];
  if (step.reasoning) {
    bodyParts.push(
      `<div><div class="kv-key">思考过程</div><pre class="code-block">${esc(step.reasoning)}</pre></div>`,
    );
  }
  if (step.text) {
    bodyParts.push(
      `<div><div class="kv-key">输出文本</div><pre class="code-block">${esc(step.text)}</pre></div>`,
    );
  }
  if (step.toolArgs) {
    bodyParts.push(
      `<div><div class="kv-key">调用参数</div><pre class="code-block">${esc(
        JSON.stringify(step.toolArgs, null, 2),
      )}</pre></div>`,
    );
  }
  if (step.toolOutput !== undefined) {
    bodyParts.push(
      `<div><div class="kv-key">执行输出</div><pre class="code-block">${esc(step.toolOutput)}</pre></div>`,
    );
  }
  if (step.guardrailReason) {
    bodyParts.push(
      `<div><div class="kv-key">护栏判定依据</div><pre class="code-block">${esc(step.guardrailReason)}</pre></div>`,
    );
  }

  return `
    <details class="step-item" ${openByDefault ? "open" : ""}>
      <summary>
        <span class="badges">
          <span class="badge ${kindBadge}">#${step.step} ${esc(step.kind)}</span>
          <span>${esc(headline)}</span>
        </span>
        <span class="run-meta-row">
          ${step.durationMs !== undefined ? `<span>${esc(formatDuration(step.durationMs))}</span>` : ""}
          <span>${esc(formatTime(step.timestamp))}</span>
        </span>
      </summary>
      <div class="step-body">
        ${bodyParts.length > 0 ? bodyParts.join("") : `<span class="muted">无额外输出。</span>`}
      </div>
    </details>
  `;
}

function renderInlineDispatchCard(run: WorkerRunResult): string {
  const filesHtml =
    run.filesChanged.length > 0
      ? `<div class="chips">${run.filesChanged.map((f) => `<span class="chip">${esc(f)}</span>`).join("")}</div>`
      : `<span class="muted">未修改文件</span>`;

  return `
    <div class="inline-card">
      <div class="inline-head">
        <div class="badges">
          <span class="brand-mark">mg</span>
          <span class="alias-name">${esc(run.model)}</span>
          <span class="badge ${statusBadgeClass(run.status)}">${esc(statusLabel(run.status))}</span>
          <span class="badge badge-info">${esc(PROTOCOL_LABELS[run.protocol] ?? run.protocol)}</span>
          <span class="badge">${esc(ENGINE_LABELS[run.engine] ?? run.engine)}</span>
        </div>
        <div class="card-actions">
          <button class="btn btn-sm" data-action="copy-session" data-session="${esc(run.sessionId)}">复制 sessionId</button>
          <button class="btn btn-sm" data-action="expand-panel" data-run-id="${esc(run.runId)}">打开控制台</button>
        </div>
      </div>

      <div class="run-meta-row">
        <span>步数: ${run.totalSteps}</span>
        <span>耗时: ${esc(formatDuration(run.durationMs))}</span>
        <span title="${esc(formatTokensTooltip(run.usage))}">用量: ${esc(formatTokens(run.usage))}</span>
        <span>策略: ${esc(run.policy)}</span>
        <span>运行 ID: ${esc(run.runId)}</span>
      </div>

      ${
        run.fallbacks && run.fallbacks.length > 0
          ? `<div class="toast warning">OMP 回退: ${esc(run.fallbacks.join(" ; "))}</div>`
          : ""
      }

      ${run.error ? `<div class="toast error">${esc(run.error)}</div>` : ""}

      <div class="inline-summary">${esc(run.summary || "（未返回摘要）")}</div>

      <div>
        <div class="kv-key" style="margin-bottom:4px;">变更文件 (${run.filesChanged.length})</div>
        ${filesHtml}
      </div>

      ${
        run.gitDiffStat
          ? `<div><div class="kv-key" style="margin-bottom:4px;">Git Diff 统计</div><pre class="code-block">${esc(run.gitDiffStat)}</pre></div>`
          : ""
      }

      ${
        run.commandsRun.length > 0
          ? `<div><div class="kv-key" style="margin-bottom:4px;">执行命令 (${run.commandsRun.length})</div><pre class="code-block">${esc(run.commandsRun.join("\n"))}</pre></div>`
          : ""
      }

      ${
        run.steps.length > 0
          ? `<details class="step-item">
               <summary>
                 <span><strong>执行轨迹</strong> (${run.steps.length} 步)</span>
                 <span class="muted">展开</span>
               </summary>
               <div class="step-body">
                 <div class="step-list">
                   ${run.steps.map((s) => renderStepItem(s)).join("")}
                 </div>
               </div>
             </details>`
          : ""
      }
    </div>
  `;
}

function renderInlineParallelCard(parallel: ParallelRunResult): string {
  return `
    <div class="inline-card">
      <div class="inline-head">
        <div class="badges">
          <span class="brand-mark">mg</span>
          <span class="alias-name">并发派单</span>
          <span class="badge ${parallel.failed === 0 ? "badge-success" : "badge-warning"}">${parallel.succeeded}/${parallel.totalTasks} 成功</span>
          <span class="badge">${esc(formatDuration(parallel.durationMs))}</span>
        </div>
        <button class="btn btn-sm" data-action="expand-panel">打开控制台</button>
      </div>
      <div class="cards-grid">
        ${parallel.results
          .map(
            (r) => `
          <div class="card card-flat">
            <div class="card-header">
              <span class="alias-name">${esc(r.label || r.model)}</span>
              <span class="badge ${statusBadgeClass(r.status)}">${esc(statusLabel(r.status))}</span>
            </div>
            <div class="run-meta-row">
              <span>${esc(r.model)}</span>
              <span>${esc(formatDuration(r.durationMs))}</span>
              <span title="${esc(formatTokensTooltip(r.usage))}">${esc(formatTokens(r.usage))}</span>
              <span>${r.filesChanged.length} 个文件</span>
            </div>
            <p class="card-desc">${esc(r.summary || r.error || "（无摘要）")}</p>
            <div class="card-footer">
              <span class="kv-key mono">${esc(r.runId)}</span>
              <button class="btn btn-sm" data-action="expand-panel" data-run-id="${esc(r.runId)}">查看详情</button>
            </div>
          </div>
        `,
          )
          .join("")}
      </div>
    </div>
  `;
}

function renderModelEditor(draft: ModelFormDraft): string {
  const showSystemOne = draft.protocol === "system_one";
  const showCli = draft.engine === "cli";

  return `
    <div class="editor-panel">
      <div class="section-head">
        <span class="section-title">${draft.isEditing ? `编辑模型「${esc(draft.originalName)}」` : "新增外部模型"}</span>
        <button class="btn btn-sm btn-ghost" type="button" data-action="cancel-edit">关闭</button>
      </div>

      ${
        !draft.isEditing && state.presets.length > 0
          ? `
        <div class="preset-strip">
          <span class="kv-key">快捷预设:</span>
          ${state.presets
            .map(
              (p) =>
                `<button type="button" class="preset-chip" data-action="apply-preset" data-preset="${esc(p.id)}" title="${esc(p.description)}">${esc(p.label)}</button>`,
            )
            .join("")}
        </div>
      `
          : ""
      }

      <form id="model-form">
        <div class="form-grid">
          <div class="field">
            <label for="f-name">模型别名 *</label>
            <input id="f-name" name="name" value="${esc(draft.name)}" placeholder="worker" required />
            <span class="field-hint">${
              draft.isEditing
                ? "可直接修改别名，保存时自动同步更新默认模型与槽位绑定"
                : "通过 <code>agy mg &lt;别名&gt;</code> 或槽位调用"
            }</span>
          </div>

          <div class="field">
            <label for="f-protocol">接口协议 *</label>
            <select id="f-protocol" name="protocol">
              ${(["openai", "responses", "anthropic", "gemini", "system_one"] as ProtocolType[])
                .map(
                  (proto) =>
                    `<option value="${proto}" ${draft.protocol === proto ? "selected" : ""}>${esc(PROTOCOL_LABELS[proto])} (${proto})</option>`,
                )
                .join("")}
            </select>
          </div>

          <div class="field">
            <label for="f-engine">执行引擎 *</label>
            <select id="f-engine" name="engine">
              ${(["agent", "direct", "cli"] as EngineType[])
                .map(
                  (eng) =>
                    `<option value="${eng}" ${draft.engine === eng ? "selected" : ""}>${esc(ENGINE_LABELS[eng])} (${eng})</option>`,
                )
                .join("")}
            </select>
          </div>

          <div class="field">
            <label for="f-modelId">远端 Model ID *</label>
            <input id="f-modelId" name="modelId" value="${esc(draft.modelId)}" placeholder="gpt-4.1 / claude-sonnet-4-5 / group/worker" />
          </div>

          <div class="field full">
            <label for="f-baseUrl">接口地址 Base URL ${showCli ? "（CLI 模式可留空）" : "*"}</label>
            <div class="input-row">
              <input id="f-baseUrl" name="baseUrl" value="${esc(draft.baseUrl)}" placeholder="https://api.openai.com/v1" />
              ${
                !showCli
                  ? `<button type="button" class="btn btn-sm" data-action="fetch-remote-models" ${
                      state.fetchingRemoteModels ? "disabled" : ""
                    }>${state.fetchingRemoteModels ? "拉取中…" : "获取模型"}</button>`
                  : ""
              }
            </div>
          </div>

          <div class="field full">
            <label for="f-apiKey">API Key 或 \${ENV_VAR}</label>
            <input id="f-apiKey" name="apiKey" type="password" autocomplete="off" value="${esc(draft.apiKey)}" placeholder="${esc(draft.apiKeyHint)}" />
            <span class="field-hint">${esc(draft.apiKeyHint)}</span>
          </div>

          ${
            !showCli && state.remoteModels.length > 0
              ? (() => {
                  const kw = state.remoteModelsFilter.trim().toLowerCase();
                  const filtered = kw
                    ? state.remoteModels.filter(
                        (rm) =>
                          rm.id.toLowerCase().includes(kw) ||
                          (rm.displayName?.toLowerCase().includes(kw) ?? false),
                      )
                    : state.remoteModels;
                  const visible = filtered.slice(0, 80);
                  const selectedSet = new Set(state.remoteSelectedIds);
                  return `
            <div class="field full">
              <div class="remote-catalog">
                <div class="remote-catalog-head">
                  <span class="kv-key">远端模型列表（共 ${state.remoteModels.length} 个${kw ? `，匹配 ${filtered.length} 个` : ""}）</span>
                  <div class="card-actions">
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      data-action="batch-add-remote"
                      ${state.batchSavingRemote || selectedSet.size === 0 ? "disabled" : ""}
                    >
                      ${state.batchSavingRemote ? "添加中…" : `批量添加已选 (${selectedSet.size})`}
                    </button>
                    <button type="button" class="btn btn-sm btn-ghost" data-action="close-remote-models">收起</button>
                  </div>
                </div>
                <div class="remote-catalog-controls">
                  <input
                    id="remote-filter"
                    type="text"
                    value="${esc(state.remoteModelsFilter)}"
                    placeholder="按关键词筛选模型 ID（如 deepseek / gpt / claude / gemini）..."
                  />
                </div>
                <div class="remote-catalog-list">
                  ${
                    visible.length === 0
                      ? `<span class="muted">无匹配模型。</span>`
                      : visible
                          .map((rm) => {
                            const checked = selectedSet.has(rm.id);
                            return `
                        <div class="remote-model-row ${checked ? "selected" : ""}">
                          <label class="remote-model-left">
                            <input type="checkbox" data-remote-id="${esc(rm.id)}" ${checked ? "checked" : ""} />
                            <span class="remote-model-id" title="${esc(rm.id)}">${esc(rm.id)}</span>
                            ${rm.displayName ? `<span class="muted">${esc(rm.displayName)}</span>` : ""}
                            ${
                              rm.supportedThinkingLevels !== undefined
                                ? `<span class="badge">${
                                    rm.supportedThinkingLevels.length > 0
                                      ? `思考: ${esc(formatThinkingRangeSummary(rm.supportedThinkingLevels))}`
                                      : "不支持思考调节"
                                  }</span>`
                                : ""
                            }
                          </label>
                          <button type="button" class="btn btn-sm btn-ghost" data-action="pick-remote-model" data-model-id="${esc(rm.id)}">填入</button>
                        </div>
                      `;
                          })
                          .join("")
                  }
                  ${
                    filtered.length > visible.length
                      ? `<span class="field-hint">仅展示前 ${visible.length} 项，请用上方搜索框缩小范围。</span>`
                      : ""
                  }
                </div>
              </div>
            </div>
          `;
                })()
              : ""
          }

          <div class="field">
            <label for="f-endpointPath">自定义路径 Endpoint Path</label>
            <input id="f-endpointPath" name="endpointPath" value="${esc(draft.endpointPath)}" placeholder="留空则使用协议默认路径" />
          </div>

          <div class="field">
            <label for="f-toolPolicy">默认工具权限策略</label>
            <select id="f-toolPolicy" name="toolPolicy">
              ${(["workspace-write", "read-only", "full"] as ToolPolicy[])
                .map(
                  (pol) =>
                    `<option value="${pol}" ${draft.toolPolicy === pol ? "selected" : ""}>${pol}</option>`,
                )
                .join("")}
            </select>
          </div>

          <div class="field">
            <label for="f-maxSteps">最大执行步数</label>
            <input id="f-maxSteps" name="maxSteps" type="number" min="1" max="60" value="${esc(draft.maxSteps)}" />
          </div>

          <div class="field">
            <label for="f-temperature">采样温度 Temperature</label>
            <input id="f-temperature" name="temperature" type="number" step="0.05" min="0" max="2" value="${esc(draft.temperature)}" />
          </div>

          <div class="field">
            <label for="f-maxTokens">最大输出 Max Tokens</label>
            <input id="f-maxTokens" name="maxTokens" type="number" min="1" value="${esc(draft.maxTokens)}" />
          </div>

          <div class="field">
            <label for="f-contextWindow">上下文窗口 Context Window</label>
            <input id="f-contextWindow" name="contextWindow" type="number" min="1024" step="1024" value="${esc(draft.contextWindow)}" placeholder="128000" />
          </div>

          <div class="field">
            <label for="f-timeoutMs">超时时间 (ms)</label>
            <input id="f-timeoutMs" name="timeoutMs" type="number" min="1000" value="${esc(draft.timeoutMs)}" />
          </div>

          <div class="field">
            <label for="f-reasoningEffort">默认推理强度 Reasoning Effort</label>
            <select id="f-reasoningEffort" name="reasoningEffort">
              <option value="" ${!draft.reasoningEffort ? "selected" : ""}>（不指定）</option>
              ${["none", "minimal", "low", "medium", "high", "xhigh", "max"]
                .map(
                  (eff) =>
                    `<option value="${eff}" ${draft.reasoningEffort === eff ? "selected" : ""}>${esc(formatThinkingLabel(eff))}</option>`,
                )
                .join("")}
            </select>
          </div>

          <div class="field full">
            <label>支持的思考强度范围（添加时按 Model ID / 远端元数据自动检索，可按需微调）</label>
            <div class="thinking-pills">
              ${(["none", "minimal", "low", "medium", "high", "xhigh", "max"] as ReasoningEffort[])
                .map((lvl) => {
                  const active = (draft.supportedThinkingLevels ?? []).includes(lvl);
                  return `
                    <button
                      type="button"
                      class="thinking-pill ${active ? "active" : ""}"
                      data-action="toggle-draft-thinking"
                      data-thinking="${lvl}"
                    >
                      ${esc(formatThinkingLabel(lvl))}
                    </button>
                  `;
                })
                .join("")}
              <button type="button" class="btn btn-sm btn-ghost" data-action="reset-draft-thinking">
                保存时自动检索
              </button>
            </div>
            <span class="field-hint">${
              draft.supportedThinkingLevels === undefined
                ? "当前为「自动检索」：保存时将根据 Model ID 与协议自动识别该模型的思考上下限。"
                : draft.supportedThinkingLevels.length === 0
                  ? "已标记为：该模型不支持思考强度调节。"
                  : `当前允许范围：${esc(draft.supportedThinkingLevels.map(formatThinkingLabel).join(" / "))}`
            }</span>
          </div>

          ${
            showSystemOne
              ? `
            <div class="field">
              <label for="f-systemOneDialect">System One 方言</label>
              <select id="f-systemOneDialect" name="systemOneDialect">
                ${(["auto", "systemone", "decisions"] as SystemOneDialect[])
                  .map(
                    (d) =>
                      `<option value="${d}" ${draft.systemOneDialect === d ? "selected" : ""}>${d}</option>`,
                  )
                  .join("")}
              </select>
            </div>
          `
              : ""
          }

          ${
            showCli
              ? `
            <div class="field">
              <label for="f-cliPreset">CLI 预设</label>
              <select id="f-cliPreset" name="cliPreset">
                ${(["claude", "codex", "opencode", "custom"] as CliPresetType[])
                  .map(
                    (cp) =>
                      `<option value="${cp}" ${draft.cliPreset === cp ? "selected" : ""}>${cp}</option>`,
                  )
                  .join("")}
              </select>
            </div>
            <div class="field">
              <label for="f-cliCommand">CLI 命令</label>
              <input id="f-cliCommand" name="cliCommand" value="${esc(draft.cliCommand)}" placeholder="claude / codex / opencode" />
            </div>
            <div class="field">
              <label for="f-cliPromptMode">提示词传递方式</label>
              <select id="f-cliPromptMode" name="cliPromptMode">
                <option value="arg" ${draft.cliPromptMode === "arg" ? "selected" : ""}>命令行参数 ({{prompt}})</option>
                <option value="stdin" ${draft.cliPromptMode === "stdin" ? "selected" : ""}>标准输入 (stdin)</option>
              </select>
            </div>
            <div class="field full">
              <label for="f-cliArgs">CLI 参数（空格分隔）</label>
              <input id="f-cliArgs" name="cliArgs" value="${esc(draft.cliArgs)}" placeholder="-p --output-format text" />
            </div>
          `
              : ""
          }

          <div class="field full">
            <details class="pricing-details" ${
              draft.priceInputPer1M ||
              draft.priceOutputPer1M ||
              draft.priceCachedInputPer1M ||
              draft.priceCacheWritePer1M
                ? "open"
                : ""
            }>
              <summary>费用单价配置（可选，USD / 1M tokens，用于预算与成本估算）</summary>
              <div class="form-grid pricing-grid">
                <div class="field">
                  <label for="f-priceInputPer1M">输入单价 ($/1M)</label>
                  <input id="f-priceInputPer1M" name="priceInputPer1M" type="number" min="0" step="0.01" value="${esc(draft.priceInputPer1M)}" placeholder="3.00" />
                </div>
                <div class="field">
                  <label for="f-priceOutputPer1M">输出单价 ($/1M)</label>
                  <input id="f-priceOutputPer1M" name="priceOutputPer1M" type="number" min="0" step="0.01" value="${esc(draft.priceOutputPer1M)}" placeholder="15.00" />
                </div>
                <div class="field">
                  <label for="f-priceCachedInputPer1M">缓存命中 ($/1M)</label>
                  <input id="f-priceCachedInputPer1M" name="priceCachedInputPer1M" type="number" min="0" step="0.01" value="${esc(draft.priceCachedInputPer1M)}" placeholder="默认 0.1x 输入" />
                </div>
                <div class="field">
                  <label for="f-priceCacheWritePer1M">缓存写入 ($/1M)</label>
                  <input id="f-priceCacheWritePer1M" name="priceCacheWritePer1M" type="number" min="0" step="0.01" value="${esc(draft.priceCacheWritePer1M)}" placeholder="默认 1.25x 输入" />
                </div>
              </div>
            </details>
          </div>

          <div class="field full">
            <label for="f-description">备注说明</label>
            <input id="f-description" name="description" value="${esc(draft.description)}" placeholder="简短描述这个模型的用途" />
          </div>

          <div class="field full">
            <label for="f-systemPrompt">默认系统提示词（可选）</label>
            <textarea id="f-systemPrompt" name="systemPrompt" placeholder="可选：每次派发给该模型时自动附加的指令...">${esc(draft.systemPrompt)}</textarea>
          </div>
        </div>

        <label class="checkbox-row">
          <input type="checkbox" name="setAsDefault" ${draft.setAsDefault ? "checked" : ""} />
          <span>设为默认模型别名</span>
        </label>

        <div class="form-actions">
          <button type="button" class="btn" data-action="cancel-edit">取消</button>
          <button type="submit" class="btn btn-primary" ${state.savingModel ? "disabled" : ""}>
            ${state.savingModel ? "保存中…" : "保存模型"}
          </button>
        </div>
      </form>
    </div>
  `;
}

function renderMagpieBanner(): string {
  const m = state.magpie;
  if (!m || !m.installed) return "";

  const groupEntries = m.models.filter((x) => x.isGroup);
  const singleEntries = m.models.filter((x) => !x.isGroup);
  const totalCount = m.models.length;

  const existingIds = new Set(
    Object.values(state.config.models)
      .filter((cfg) => cfg.baseUrl === m.gatewayUrl)
      .map((cfg) => cfg.modelId),
  );
  const selectedSet = new Set(state.magpieSelectedIds);

  const renderRow = (entry: (typeof m.models)[number]): string => {
    const checked = selectedSet.has(entry.id);
    const alreadyImported = existingIds.has(entry.id);
    const noteParts = [entry.note, entry.members].filter(Boolean);
    return `
      <label class="magpie-pick-row ${checked ? "selected" : ""}">
        <input
          type="checkbox"
          data-magpie-id="${esc(entry.id)}"
          ${checked ? "checked" : ""}
        />
        <div class="magpie-pick-main">
          <div class="magpie-pick-top">
            <span class="alias-name">${esc(entry.displayName)}</span>
            <span class="badge mono">${esc(entry.id)}</span>
            ${entry.routing ? `<span class="badge badge-info">${esc(entry.routing)}</span>` : ""}
            ${alreadyImported ? `<span class="badge badge-success">已导入</span>` : ""}
          </div>
          ${noteParts.length > 0 ? `<div class="magpie-pick-note">${esc(noteParts.join(" · "))}</div>` : ""}
        </div>
      </label>
    `;
  };

  return `
    <div class="magpie-banner ${m.running ? "" : "offline"}">
      <div class="magpie-meta">
        <div class="magpie-title">
          <span>已检测到本机 Magpie 网关</span>
          <span class="badge ${m.running ? "badge-success" : "badge-warning"}">${m.running ? "运行中" : "已停止"}</span>
          ${m.version ? `<span class="badge">${esc(m.version)}</span>` : ""}
        </div>
        <div class="magpie-sub">
          <span class="mono">${esc(m.gatewayUrl)}</span>
          · 共 ${totalCount} 个可用模型${groupEntries.length > 0 ? `（含 ${groupEntries.length} 个路由组）` : ""}
          ${!m.running && m.error ? ` · ${esc(m.error)}` : ""}
        </div>
      </div>
      <div class="card-actions">
        <button
          class="btn ${state.magpiePickerOpen ? "" : "btn-primary"} btn-sm"
          data-action="toggle-magpie-picker"
          ${totalCount === 0 ? "disabled" : ""}
        >
          ${state.magpiePickerOpen ? "收起列表" : "选择导入模型"}
        </button>
      </div>
    </div>

    ${
      state.magpiePickerOpen && totalCount > 0
        ? `
      <div class="magpie-picker">
        <div class="magpie-picker-head">
          <span class="section-title">勾选需要导入的 Magpie 模型 / 路由组（已选 ${selectedSet.size} 个）</span>
          <div class="card-actions">
            ${
              groupEntries.length > 0
                ? `<button type="button" class="btn btn-sm" data-action="magpie-select-groups">全选路由组</button>`
                : ""
            }
            <button type="button" class="btn btn-sm btn-ghost" data-action="magpie-clear-selection">清空</button>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              data-action="import-magpie"
              ${state.importingMagpie || selectedSet.size === 0 ? "disabled" : ""}
            >
              ${state.importingMagpie ? "导入中…" : `导入已选 (${selectedSet.size})`}
            </button>
          </div>
        </div>

        <div class="magpie-picker-list">
          ${
            groupEntries.length > 0
              ? `<div class="magpie-picker-group-label">路由组 (${groupEntries.length})</div>
                 ${groupEntries.map(renderRow).join("")}`
              : ""
          }
          ${
            singleEntries.length > 0
              ? `<div class="magpie-picker-group-label">单模型 (${singleEntries.length})</div>
                 ${singleEntries.map(renderRow).join("")}`
              : ""
          }
        </div>
      </div>
    `
        : ""
    }
  `;
}

function renderSwarmSettingsBar(): string {
  const enabled = Boolean(state.config.enhanceNativeSwarm);
  return `
    <div class="settings-bar">
      <div class="settings-bar-text">
        <div class="settings-bar-title">增强原生 <code>/swarm</code>（按控制台职能槽位自动分流，不弹窗）</div>
        <div class="settings-bar-sub">所有模型配置统一在下方控制台槽位中调整；开启后原生 <code>/swarm</code> 会直接按已绑定的 OMP 职能槽位（<code>plan</code>/<code>task</code>/<code>designer</code>/<code>advisor</code> 等）自动派发，不再弹出选模型卡片。</div>
      </div>
      <label class="toggle-switch">
        <input
          id="toggle-enhance-swarm"
          type="checkbox"
          ${enabled ? "checked" : ""}
          ${state.savingSettings ? "disabled" : ""}
        />
        <span>${enabled ? "已开启" : "已关闭"}</span>
      </label>
    </div>
  `;
}

interface RoutingSlotSpec {
  group: "core" | "subagent" | "specialized";
  role: string;
  label: string;
  rule: string;
  badge: string;
  presetId?: string;
}

const ROUTING_GROUPS: Array<{ id: RoutingSlotSpec["group"]; title: string }> = [
  { id: "core", title: "1. 核心对话与推理职能" },
  { id: "subagent", title: "2. 子代理与监督职能" },
  { id: "specialized", title: "3. 专项能力职能" },
];

const ROUTING_SLOTS: RoutingSlotSpec[] = [
  // 1. 核心对话与推理职能
  {
    group: "core",
    role: "default",
    label: "默认主力",
    badge: "日常编码 / workspace-write",
    rule: "日常编码、工具调用循环、文件读写修改和常规交互的主力模型。",
    presetId: "openai",
  },
  {
    group: "core",
    role: "slow",
    label: "深度推理",
    badge: "重型推理 / 排错",
    rule: "用于复杂代码库分析、棘手逻辑排错、深度重构或高难度推理任务的重型模型。",
    presetId: "anthropic",
  },
  {
    group: "core",
    role: "plan",
    label: "规划架构",
    badge: "方案拆解 / read-only",
    rule: "进入规划方案模式或需要拆解架构、制定多步骤执行方案时使用的模型。",
    presetId: "anthropic",
  },
  {
    group: "core",
    role: "smol",
    label: "轻量快速",
    badge: "ask / 轻量扇出",
    rule: "性价比高、响应快的轻量模型，用于简单的辅助任务或轻量级子代理（subagent）扇出。",
    presetId: "openai",
  },
  {
    group: "core",
    role: "tiny",
    label: "极简任务",
    badge: "极低复杂度 / ask",
    rule: "比 smol 更轻量的极小模型，用于标题生成、状态标签、简单摘要等极低复杂度的后台操作。",
    presetId: "openai",
  },
  // 2. 子代理与监督职能
  {
    group: "subagent",
    role: "task",
    label: "子代理执行",
    badge: "parallel / worktree",
    rule: "当任务被委派给后台并行运行的子代理（如隔离在 worktree 中的任务）时使用的模型。",
    presetId: "openai",
  },
  {
    group: "subagent",
    role: "advisor",
    label: "顾问 / 监督",
    badge: "read-only / 护栏",
    rule: "在后台观察每轮执行的辅助审查模型，可在发现问题或风险时主动介入提示（支持 System One 护栏）。",
    presetId: "system_one",
  },
  // 3. 专项能力职能
  {
    group: "specialized",
    role: "commit",
    label: "提交信息",
    badge: "git diff / ask",
    rule: "专门用于根据 git diff / 暂存区变更生成规范的 Git commit message 和变更摘要。",
    presetId: "openai",
  },
  {
    group: "specialized",
    role: "vision",
    label: "视觉 / 多模态",
    badge: "图片 / 界面分析",
    rule: "当主模型为纯文本模型时，专门负责处理图片输入、界面分析或计算机视觉相关任务。",
    presetId: "gemini",
  },
  {
    group: "specialized",
    role: "designer",
    label: "设计 / 前端",
    badge: "UI / UX 前端",
    rule: "偏向 UI/UX 与界面设计类前端任务的模型。",
    presetId: "anthropic",
  },
  {
    group: "specialized",
    role: "web",
    label: "网页搜索",
    badge: "联网检索",
    rule: "用于内置网页搜索集成的模型角色（例如配置 web/keenable 等搜索后端）。",
    presetId: "openai",
  },
  {
    group: "specialized",
    role: "memory",
    label: "记忆处理",
    badge: "记忆提取 / 整理",
    rule: "用于记忆提取、整理或相关后台记忆任务的模型角色。",
    presetId: "openai",
  },
];

const NATIVE_ANTIGRAVITY_OPTIONS: Array<{
  id: string;
  label: string;
  desc: string;
  supportedThinking: string[];
}> = [
  {
    id: "native:inherit",
    label: "当前主模型",
    desc: "沿用当前 Antigravity 主对话模型（low / medium / high / extra high）",
    supportedThinking: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "native:gemini-4-neon",
    label: "Gemini 4 Neon",
    desc: "支持 low / medium / high / extra high",
    supportedThinking: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "native:gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    desc: "支持 low / medium / high / extra high",
    supportedThinking: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "native:gemini-4-carbon",
    label: "Gemini 4 Carbon",
    desc: "支持 low / medium / high",
    supportedThinking: ["low", "medium", "high"],
  },
  {
    id: "native:gemini-4-argon",
    label: "Gemini 4 Argon",
    desc: "支持 low / medium / high",
    supportedThinking: ["low", "medium", "high"],
  },
  {
    id: "native:gemini-3.8-flash",
    label: "Gemini 3.8 Flash",
    desc: "高速轻量，支持 low / medium / high",
    supportedThinking: ["low", "medium", "high"],
  },
  {
    id: "native:claude-opus-5-5",
    label: "Claude Opus 5.5",
    desc: "支持 low / medium / high",
    supportedThinking: ["low", "medium", "high"],
  },
  {
    id: "native:claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    desc: "支持 low / medium / high",
    supportedThinking: ["low", "medium", "high"],
  },
  {
    id: "native:gpt-oss-120b",
    label: "GPT-OSS 120B",
    desc: "仅支持 medium",
    supportedThinking: ["medium"],
  },
];

const THINKING_DISPLAY_LABELS: Record<string, string> = {
  "": "默认",
  none: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "extra high",
  max: "max",
};

const THINKING_LEVEL_SET = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

function formatThinkingLabel(level: string): string {
  return THINKING_DISPLAY_LABELS[level] ?? level;
}

function formatThinkingRangeSummary(levels: string[]): string {
  if (levels.length === 0) return "不支持";
  if (levels.length === 1) return formatThinkingLabel(levels[0]!);
  return `${formatThinkingLabel(levels[0]!)} ~ ${formatThinkingLabel(levels[levels.length - 1]!)}`;
}

function getAllowedThinkingLevelsForTarget(base: string): string[] {
  if (!base) return [];
  if (base.startsWith("native:")) {
    const spec = NATIVE_ANTIGRAVITY_OPTIONS.find((n) => n.id === base);
    return spec ? spec.supportedThinking : ["low", "medium", "high", "xhigh"];
  }
  const ext = state.config.models[base];
  if (!ext) return [];
  return ext.supportedThinkingLevels ?? ["low", "medium", "high"];
}

function parseUiBinding(raw?: string): { base: string; thinking: string; isNative: boolean } {
  if (!raw) return { base: "", thinking: "", isNative: false };
  const trimmed = raw.trim();
  let base = trimmed;
  let thinking = "";
  const idx = trimmed.lastIndexOf(":");
  if (idx > 0) {
    const suffix = trimmed.slice(idx + 1).toLowerCase();
    if (THINKING_LEVEL_SET.has(suffix)) {
      thinking = suffix;
      base = trimmed.slice(0, idx);
    }
  }
  return { base, thinking, isNative: base.startsWith("native:") };
}

function formatUiBinding(base: string, thinking: string): string {
  return thinking ? `${base}:${thinking}` : base;
}

function renderRoutingSlots(): string {
  const configuredModels = Object.values(state.config.models);

  const renderSlotRow = (slot: RoutingSlotSpec): string => {
    const explicitRaw = state.config.roleBindings?.[slot.role];
    const parsedExplicit = parseUiBinding(explicitRaw);
    const boundBase =
      parsedExplicit.base ||
      (slot.role === "default" && state.config.defaultModel
        ? state.config.defaultModel
        : state.config.models[slot.role]
          ? slot.role
          : "");
    const boundThinking = parsedExplicit.thinking;
    const isNativeBound = boundBase.startsWith("native:");
    const nativeSpec = isNativeBound
      ? NATIVE_ANTIGRAVITY_OPTIONS.find((n) => n.id === boundBase)
      : undefined;
    const boundExternal = !isNativeBound && boundBase ? state.config.models[boundBase] : undefined;
    const isBound = Boolean(nativeSpec || boundExternal);
    const isPicking = state.bindingSlotRole === slot.role;

    let boundBadgeHtml = `<span class="badge">未绑定（自动回退）</span>`;
    if (nativeSpec) {
      boundBadgeHtml = `<span class="badge badge-info" title="${esc(nativeSpec.desc)}">已绑定 · ${esc(nativeSpec.label)}${
        boundThinking ? ` · ${esc(formatThinkingLabel(boundThinking))}` : ""
      }</span>`;
    } else if (boundExternal) {
      boundBadgeHtml = `<span class="badge badge-success" title="${esc(boundExternal.modelId)}">已绑定 · ${esc(boundBase)}${
        boundThinking ? ` · ${esc(formatThinkingLabel(boundThinking))}` : ""
      }</span>`;
    }

    const activeThinking = isPicking ? state.slotThinkingLevel : boundThinking;
    const allowedThinking = getAllowedThinkingLevelsForTarget(boundBase);

    const thinkingSectionHtml = !boundBase
      ? `<span class="routing-slot-picker-title">请先在上方点击选择一个模型，再调整该模型支持的思考强度。</span>`
      : allowedThinking.length === 0
        ? `<span class="routing-slot-picker-title">当前所选模型（${esc(boundBase)}）不支持思考强度调节。</span>`
        : `
          <div class="thinking-pills">
            ${["", ...allowedThinking]
              .map((lvl) => {
                const isAct = activeThinking === lvl;
                return `
                  <button
                    type="button"
                    class="thinking-pill ${isAct ? "active" : ""}"
                    data-action="set-slot-thinking"
                    data-role="${esc(slot.role)}"
                    data-thinking="${esc(lvl)}"
                    ${state.savingSettings ? "disabled" : ""}
                  >
                    ${esc(formatThinkingLabel(lvl))}
                  </button>
                `;
              })
              .join("")}
          </div>
        `;

    const pickerHtml = isPicking
      ? `
        <div class="routing-slot-picker">
          <div class="routing-slot-section-label">1. 反重力内置官方模型（点击选择，窗口保持展开以便继续设思考强度）：</div>
          <div class="routing-slot-picker-list">
            ${NATIVE_ANTIGRAVITY_OPTIONS.map((n) => {
              const isSelected = boundBase === n.id;
              return `
                <button
                  type="button"
                  class="btn btn-sm ${isSelected ? "btn-primary" : "btn-secondary"}"
                  data-action="assign-slot"
                  data-role="${esc(slot.role)}"
                  data-alias="${esc(n.id)}"
                  ${state.savingSettings ? "disabled" : ""}
                  title="${esc(n.desc)}"
                >
                  ${isSelected ? "✓ " : ""}${esc(n.label)}
                </button>
              `;
            }).join("")}
          </div>

          <div class="routing-slot-section-label">2. 已配置的外部模型（悬停查看完整 Model ID 与支持范围）：</div>
          <div class="routing-slot-picker-list">
            ${
              configuredModels.length > 0
                ? configuredModels
                    .map((m) => {
                      const isSelected = boundBase === m.name;
                      const rangeDesc = formatThinkingRangeSummary(
                        m.supportedThinkingLevels ?? ["low", "medium", "high"],
                      );
                      return `
                        <button
                          type="button"
                          class="btn btn-sm ${isSelected ? "btn-primary" : "btn-secondary"}"
                          data-action="assign-slot"
                          data-role="${esc(slot.role)}"
                          data-alias="${esc(m.name)}"
                          ${state.savingSettings ? "disabled" : ""}
                          title="${esc(m.modelId)} · 思考范围: ${esc(rangeDesc)}"
                        >
                          ${isSelected ? "✓ " : ""}${esc(m.name)}
                        </button>
                      `;
                    })
                    .join("")
                : `<span class="routing-slot-picker-title">暂无外部模型，可点击下方新增或从 Magpie 导入</span>`
            }
          </div>

          <div class="routing-slot-section-label">3. 思考强度（自动按所选模型上下限过滤）：</div>
          ${thinkingSectionHtml}

          <div class="routing-slot-picker-list">
            ${
              explicitRaw
                ? `<button type="button" class="btn btn-sm btn-danger" data-action="unbind-slot" data-role="${esc(slot.role)}" ${state.savingSettings ? "disabled" : ""}>解绑</button>`
                : ""
            }
            <button type="button" class="btn btn-sm btn-secondary" data-action="new-for-slot" data-role="${esc(slot.role)}">+ 新建外部模型并绑定</button>
            <button type="button" class="btn btn-sm btn-primary" data-action="cancel-bind-slot">完成 / 收起</button>
          </div>
        </div>
      `
      : "";

    return `
      <div class="routing-slot-row">
        <div class="routing-slot-main">
          <div class="routing-slot-title">
            <code>${esc(slot.role)}</code>
            <span>${esc(slot.label)}</span>
            <span class="badge">${esc(slot.badge)}</span>
            ${boundBadgeHtml}
          </div>
          <div class="routing-slot-rule">${esc(slot.rule)}</div>
        </div>
        <div class="routing-slot-actions">
          <button type="button" class="btn ${isBound ? "btn-secondary" : "btn-primary"} btn-sm" data-action="bind-slot" data-role="${esc(slot.role)}">
            ${isPicking ? "收起" : isBound ? "更换 / 思考度" : "+ 绑定模型"}
          </button>
        </div>
        ${pickerHtml}
      </div>
    `;
  };

  const groupedHtml = ROUTING_GROUPS.map((group) => {
    const groupSlots = ROUTING_SLOTS.filter((s) => s.group === group.id);
    return `
      <div class="routing-group-title">${esc(group.title)}</div>
      ${groupSlots.map(renderSlotRow).join("")}
    `;
  }).join("");

  return `
    <div class="routing-slots-box">
      <div class="routing-slots-head">
        <span class="section-title">分流角色槽位 · model-roles（支持反重力内置模型 + 外部模型 + 思考程度）</span>
        <span class="routing-slots-sub">可选择反重力内置官方模型（Neon / Hydrogen / Carbon / Argon / 3.8 Flash / Opus 5.5 / Sonnet 5.5 等）或下方外部模型，并为每个槽位指定思考程度。</span>
      </div>
      <div class="routing-slots-list">${groupedHtml}</div>
    </div>
  `;
}

function renderModelsTab(): string {
  const models = Object.values(state.config.models);

  return `
    ${renderSwarmSettingsBar()}
    ${renderMagpieBanner()}
    ${renderRoutingSlots()}
    ${state.draft ? renderModelEditor(state.draft) : ""}

    <div class="section-head">
      <span class="section-title">已配置的模型别名 (${models.length})</span>
      <div class="section-head-actions">
        ${
          models.length > 0
            ? `<button class="btn btn-secondary btn-sm" data-action="test-all-models" ${
                state.testingAll ? "disabled" : ""
              }>${
                state.testingAll
                  ? `测试中 (${state.testAllDone}/${state.testAllTotal})…`
                  : "一键测试"
              }</button>`
            : ""
        }
        <button class="btn btn-primary btn-sm" data-action="new-model">+ 新增模型</button>
      </div>
    </div>

    ${
      models.length === 0
        ? `
      <div class="empty-state">
        <strong>尚未配置任何外部模型</strong>
        <p>点击下方按钮，填写 <code>baseUrl + apiKey</code> 并点「获取模型」快速接入 OpenAI、Responses、Anthropic、Gemini、System One 或外部 CLI，也可从本机 Magpie 勾选导入。</p>
        <button class="btn btn-primary" data-action="new-model">+ 添加第一个模型</button>
      </div>
    `
        : `
      <div class="cards-grid">
        ${models
          .map((m) => {
            const testState = state.testResults[m.name];
            const toolState = state.toolTestResults[m.name];
            const isDefault = state.config.defaultModel === m.name;
            const isConfirming = state.confirmDelete === m.name;
            const canTestTools = m.engine !== "cli" && m.protocol !== "system_one";
            const keyDisplay = m.hasApiKey
              ? `${m.apiKeyMasked}${m.apiKeyEnvVar ? (m.apiKeyResolved ? " ✓" : "（环境变量未设置）") : ""}`
              : "（未设置）";

            let testPill = "";
            if (testState) {
              if ("testing" in testState) {
                testPill = `<span class="badge badge-info">测试中…</span>`;
              } else if (testState.ok) {
                testPill = `<span class="badge badge-success" title="${esc(testState.replyPreview || testState.message)}">连通 · ${esc(formatDuration(testState.latencyMs))}</span>`;
              } else {
                testPill = `<span class="badge badge-danger" title="${esc(testState.error || testState.message)}">失败</span>`;
              }
            }

            let toolPill = "";
            if (toolState) {
              if ("testing" in toolState) {
                toolPill = `<span class="badge badge-info">测工具中…</span>`;
              } else if (toolState.supported) {
                toolPill = `<span class="badge badge-success" title="${esc(toolState.message)}">工具 ✓ · ${esc(formatDuration(toolState.latencyMs))}</span>`;
              } else {
                toolPill = `<span class="badge badge-warning" title="${esc(toolState.error || toolState.message)}">不支持工具</span>`;
              }
            }

            return `
              <div class="card">
                <div class="card-header">
                  <div>
                    <div class="alias-name">
                      <span>${esc(m.name)}</span>
                      ${isDefault ? `<span class="badge badge-success">默认</span>` : ""}
                    </div>
                  </div>
                  <div class="badges">
                    <span class="badge badge-info">${esc(PROTOCOL_LABELS[m.protocol] ?? m.protocol)}</span>
                    <span class="badge">${esc(ENGINE_LABELS[m.engine] ?? m.engine)}</span>
                  </div>
                </div>

                <div class="kv-list">
                  <span class="kv-key">模型 ID</span>
                  <span class="kv-val" title="${esc(m.modelId)}">${esc(m.modelId)}</span>
                  <span class="kv-key">${m.engine === "cli" ? "命令" : "接口地址"}</span>
                  <span class="kv-val" title="${esc(m.engine === "cli" ? m.cliBridge?.command ?? "" : m.baseUrl)}">${esc(
                    m.engine === "cli" ? m.cliBridge?.command ?? "(cli)" : m.baseUrl || "—",
                  )}</span>
                  <span class="kv-key">密钥</span>
                  <span class="kv-val">${esc(keyDisplay)}</span>
                  <span class="kv-key">策略</span>
                  <span class="kv-val">${esc(m.toolPolicy ?? "workspace-write")}${m.maxSteps ? ` · 最多 ${m.maxSteps} 步` : ""}${m.contextWindow ? ` · ${formatTokenCount(m.contextWindow)} ctx` : ""}</span>
                </div>

                ${m.description ? `<p class="card-desc">${esc(m.description)}</p>` : ""}

                <div class="card-footer">
                  <div class="badges">${testPill}${toolPill}</div>
                  <div class="card-actions">
                    <button class="btn btn-sm" data-action="test-model" data-name="${esc(m.name)}" ${
                      testState && "testing" in testState ? "disabled" : ""
                    }>测试</button>
                    ${
                      canTestTools
                        ? `<button class="btn btn-sm" data-action="test-tools" data-name="${esc(m.name)}" ${
                            toolState && "testing" in toolState ? "disabled" : ""
                          }>测工具</button>`
                        : ""
                    }
                    <button class="btn btn-sm" data-action="edit-model" data-name="${esc(m.name)}">编辑</button>
                    ${
                      isConfirming
                        ? `<button class="btn btn-sm btn-danger" data-action="confirm-delete" data-name="${esc(m.name)}">确认删除</button>
                           <button class="btn btn-sm btn-ghost" data-action="cancel-delete">取消</button>`
                        : `<button class="btn btn-sm btn-ghost" data-action="ask-delete" data-name="${esc(m.name)}">删除</button>`
                    }
                  </div>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `
    }
  `;
}

function renderActiveRunsBanner(runs: ActiveRunInfo[], title = "正在执行中的任务"): string {
  if (runs.length === 0) return "";
  const now = Date.now();
  return `
    <section class="active-runs" aria-label="${esc(title)}">
      <div class="active-runs-head">
        <span class="live-dot" aria-hidden="true"></span>
        <span>${esc(title)} (${runs.length})</span>
      </div>
      ${runs
        .map((r) => {
          const cancelling = state.cancellingRunIds.includes(r.runId);
          const startedMs = Date.parse(r.startedAt);
          const elapsed = Number.isNaN(startedMs) ? undefined : Math.max(0, now - startedMs);
          const maxSteps = Math.max(1, r.maxSteps || 20);
          const pct = Math.max(4, Math.min(100, Math.round((r.currentStep / maxSteps) * 100)));
          const displayName = r.label ? `${r.label} (${r.model})` : r.model;
          return `
            <div class="active-run">
              <div class="active-run-title">
                <span class="spinner" aria-hidden="true"></span>
                <span class="alias-name">${esc(displayName)}</span>
                <span class="badge badge-info">步骤 ${r.currentStep}/${maxSteps}</span>
              </div>
              <button
                type="button"
                class="btn btn-danger btn-sm"
                data-action="cancel-run"
                data-run-id="${esc(r.runId)}"
                ${cancelling ? "disabled" : ""}
              >
                ${cancelling ? "停止中…" : "停止"}
              </button>
              <div class="progress-track" aria-hidden="true">
                <div class="progress-fill" style="width:${pct}%"></div>
              </div>
              <div class="active-run-task" title="${esc(r.task)}">${esc(r.task)}</div>
              <div class="active-run-meta">
                <span>耗时 ${esc(formatDuration(elapsed))}</span>
                <span>${esc(formatTokens({ totalTokens: r.totalTokens }))}</span>
                ${r.lastTool ? `<span>工具: ${esc(r.lastTool)}</span>` : ""}
                <span>${esc(r.runId)}</span>
              </div>
              ${
                r.lastEventText
                  ? `<div class="active-run-last" title="${esc(r.lastEventText)}">${esc(r.lastEventText)}</div>`
                  : ""
              }
            </div>
          `;
        })
        .join("")}
    </section>
  `;
}

function renderInlineLoadingCard(): string {
  const input = state.pendingToolInput ?? {};
  const rawTasks = Array.isArray(input.tasks)
    ? (input.tasks as Array<{ model?: string; label?: string; task?: string }>)
    : null;

  if (rawTasks) {
    const preview = rawTasks
      .slice(0, 6)
      .map((t, idx) => {
        const name = t.label ? `${t.label} (${t.model ?? "?"})` : t.model ?? `任务 ${idx + 1}`;
        return `<span class="chip" title="${esc(t.task ?? "")}">${esc(name)}</span>`;
      })
      .join("");
    return `
      <div class="inline-card pending-card">
        <div class="pending-head">
          <span class="brand-mark">mg</span>
          <div class="spinner" aria-hidden="true"></div>
          <span>并发派单执行中（${rawTasks.length} 个任务）…</span>
        </div>
        <div class="chips">${preview}${rawTasks.length > 6 ? `<span class="chip">+${rawTasks.length - 6}</span>` : ""}</div>
        ${
          state.activeRuns.length > 0
            ? renderActiveRunsBanner(state.activeRuns, "实时执行进度")
            : `<div class="muted">正在启动工作协程，稍候将显示实时步骤与停止控制…</div>`
        }
      </div>
    `;
  }

  const model = typeof input.model === "string" ? input.model : "worker";
  const label = typeof input.label === "string" && input.label.trim() ? input.label.trim() : "";
  const task = typeof input.task === "string" ? input.task : "";
  const policy = typeof input.policy === "string" ? input.policy : "";
  const maxSteps = typeof input.maxSteps === "number" ? input.maxSteps : undefined;
  const heading = label ? `${label} (${model})` : model;

  return `
    <div class="inline-card pending-card">
      <div class="pending-head">
        <span class="brand-mark">mg</span>
        <div class="spinner" aria-hidden="true"></div>
        <span class="alias-name">${esc(heading)}</span>
        <span class="badge badge-info">执行中</span>
        ${policy ? `<span class="badge">${esc(policy)}</span>` : ""}
        ${maxSteps ? `<span class="badge">上限 ${maxSteps} 步</span>` : ""}
      </div>
      ${task ? `<div class="pending-task">${esc(task)}</div>` : ""}
      ${
        state.activeRuns.length > 0
          ? renderActiveRunsBanner(state.activeRuns, "实时执行进度")
          : `<div class="muted">正在等待模型响应首步…</div>`
      }
    </div>
  `;
}

function renderDoctorCard(): string {
  if (!state.doctorReport && !state.runningDoctor) return "";
  if (state.runningDoctor && !state.doctorReport) {
    return `
      <section class="doctor-card" aria-label="环境自检结果">
        <div class="doctor-head">
          <div class="badges">
            <span class="spinner" aria-hidden="true"></span>
            <span class="section-title">正在运行环境自检…</span>
          </div>
        </div>
      </section>
    `;
  }
  const report = state.doctorReport!;
  const badgeFor = (status: "pass" | "warn" | "fail"): { cls: string; text: string } => {
    if (status === "pass") return { cls: "badge-success", text: "PASS" };
    if (status === "warn") return { cls: "badge-warning", text: "WARN" };
    return { cls: "badge-danger", text: "FAIL" };
  };

  return `
    <section class="doctor-card" aria-label="环境自检结果">
      <div class="doctor-head">
        <div class="badges">
          <span class="section-title">环境自检 (Doctor)</span>
          <span class="badge ${report.ok ? "badge-success" : "badge-danger"}">${report.ok ? "通过" : "存在异常"}</span>
          <span class="badge">Node ${esc(report.nodeVersion)}</span>
        </div>
        <div class="card-actions">
          <button type="button" class="btn btn-sm" data-action="run-doctor-probe" ${state.runningDoctor ? "disabled" : ""}>
            ${state.runningDoctor ? "检测中…" : "附加联网探测"}
          </button>
          <button type="button" class="btn btn-sm btn-ghost" data-action="dismiss-doctor">关闭</button>
        </div>
      </div>
      <div class="doctor-paths">
        <span title="${esc(report.dataDir)}">dataDir: ${esc(report.dataDir)}</span>
        <span title="${esc(report.pluginDir)}">pluginDir: ${esc(report.pluginDir)}</span>
      </div>
      <div class="doctor-checks">
        ${report.checks
          .map((item) => {
            const b = badgeFor(item.status);
            return `
              <div class="doctor-row">
                <span class="badge ${b.cls}">${b.text}</span>
                <div class="doctor-row-body">
                  <div class="doctor-row-main">
                    <strong>${esc(item.label)}</strong>
                    <span class="doctor-detail">${esc(item.detail)}</span>
                  </div>
                  ${item.fixHint ? `<div class="doctor-hint">建议：${esc(item.fixHint)}</div>` : ""}
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    </section>
  `;
}

function renderUsageStatsCard(): string {
  const ranges: Array<{ key: string; label: string; days: number | undefined }> = [
    { key: "7", label: "7天", days: 7 },
    { key: "30", label: "30天", days: 30 },
    { key: "all", label: "全部", days: undefined },
  ];
  const stats = state.usageStats;
  const totals: UsageBucket | undefined = stats?.totals;

  return `
    <section class="usage-card" aria-label="用量与缓存统计">
      <div class="usage-head">
        <div class="badges">
          <span class="section-title">用量与缓存统计</span>
          ${state.loadingUsageStats ? `<span class="spinner" aria-hidden="true"></span>` : ""}
        </div>
        <div class="usage-range-group" role="group" aria-label="统计时间范围">
          ${ranges
            .map((r) => {
              const active = state.usageSinceDays === r.days;
              return `
                <button
                  type="button"
                  class="btn btn-sm ${active ? "btn-primary" : "btn-ghost"}"
                  data-action="usage-range"
                  data-days="${r.key}"
                  aria-pressed="${active ? "true" : "false"}"
                >${r.label}</button>
              `;
            })
            .join("")}
        </div>
      </div>
      ${
        !stats || !totals
          ? `<div class="muted">${state.loadingUsageStats ? "正在汇总近期运行用量…" : "暂无统计数据。"}</div>`
          : `
        <div class="usage-kpis">
          <div class="usage-kpi">
            <span class="kv-key">运行次数</span>
            <strong class="usage-kpi-val">${totals.runs} <span class="muted">(${totals.completed} 成功)</span></strong>
          </div>
          <div class="usage-kpi">
            <span class="kv-key">总 Token</span>
            <strong class="usage-kpi-val" title="输入 ${totals.inputTokens} / 输出 ${totals.outputTokens}">${esc(formatTokenCount(totals.totalTokens))}</strong>
          </div>
          <div class="usage-kpi">
            <span class="kv-key">缓存命中率</span>
            <strong class="usage-kpi-val" title="缓存命中 ${totals.cachedInputTokens} / 写入 ${totals.cacheCreationInputTokens}">${totals.cacheHitRate.toFixed(1)}%</strong>
          </div>
          <div class="usage-kpi">
            <span class="kv-key">延迟 p50 / p95</span>
            <strong class="usage-kpi-val">${esc(formatDuration(totals.p50DurationMs))} / ${esc(formatDuration(totals.p95DurationMs))}</strong>
          </div>
          <div class="usage-kpi">
            <span class="kv-key">预估费用</span>
            <strong class="usage-kpi-val">${esc(formatCostUsd(totals.estimatedCostUsd))}</strong>
          </div>
        </div>
        ${
          stats.byModel.length > 0
            ? `
          <div class="usage-table-wrap">
            <table class="usage-table">
              <thead>
                <tr>
                  <th>模型</th>
                  <th>次数</th>
                  <th>Token</th>
                  <th>缓存命中</th>
                  <th>p50 / p95</th>
                  <th>预估费用</th>
                </tr>
              </thead>
              <tbody>
                ${stats.byModel
                  .slice(0, 8)
                  .map(
                    (row) => `
                  <tr>
                    <td class="mono">${esc(row.key)}</td>
                    <td class="mono">${row.runs} <span class="muted">(${row.completed}/${row.failed})</span></td>
                    <td class="mono" title="输入 ${row.inputTokens} / 输出 ${row.outputTokens}">${esc(formatTokenCount(row.totalTokens))}</td>
                    <td class="mono">${row.cacheHitRate.toFixed(1)}%</td>
                    <td class="mono">${esc(formatDuration(row.p50DurationMs))} / ${esc(formatDuration(row.p95DurationMs))}</td>
                    <td class="mono">${esc(formatCostUsd(row.estimatedCostUsd))}</td>
                  </tr>
                `,
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        `
            : ""
        }
      `
      }
    </section>
  `;
}

function renderRunsTab(): string {
  const activeHtml = renderActiveRunsBanner(state.activeRuns);
  const usageHtml = renderUsageStatsCard();

  if (state.runs.length === 0) {
    return `
      ${activeHtml}
      ${usageHtml}
      <div class="empty-state">
        <strong>${state.activeRuns.length > 0 ? "尚无已完成的历史运行记录" : "暂无模型运行记录"}</strong>
        <p>在对话中使用 <code>/mg-swarm</code>、<code>@slow</code> / <code>@smol</code> 或自然语言（如「交给外部模型」）派发任务后，可在此查看执行记录与步骤轨迹。</p>
      </div>
    `;
  }

  const detail = state.selectedRunDetail;

  return `
    ${activeHtml}
    ${usageHtml}
    <div class="runs-layout">
      <div class="run-list">
        ${state.runs
          .map(
            (r) => `
          <button
            type="button"
            class="run-item ${state.selectedRunId === r.runId ? "selected" : ""}"
            data-action="select-run"
            data-run-id="${esc(r.runId)}"
          >
            <div class="run-item-top">
              <span class="alias-name">${esc(r.label || r.model)}</span>
              <span class="badge ${statusBadgeClass(r.status)}">${esc(statusLabel(r.status))}</span>
            </div>
            <div class="run-task">${esc(r.task)}</div>
            <div class="run-meta-row">
              <span>${esc(PROTOCOL_LABELS[r.protocol] ?? r.protocol)}</span>
              <span>${esc(formatDuration(r.durationMs))}</span>
              <span title="${esc(formatTokensTooltip(r.usage))}">${esc(formatTokens(r.usage))}</span>
              <span>${r.filesChanged.length} 个文件</span>
            </div>
          </button>
        `,
          )
          .join("")}
      </div>

      <div class="detail-pane">
        ${
          state.loadingRunDetail
            ? `<div class="boot-state"><div class="spinner"></div><span>正在加载执行轨迹…</span></div>`
            : !detail
              ? `<div class="muted">请在左侧选择一条运行记录，查看逐步工具调用、Diff 统计与最终输出。</div>`
              : `
          <div class="inline-head">
            <div class="badges">
              <span class="alias-name">${esc(detail.model)}</span>
              <span class="badge ${statusBadgeClass(detail.status)}">${esc(statusLabel(detail.status))}</span>
              <span class="badge badge-info">${esc(PROTOCOL_LABELS[detail.protocol] ?? detail.protocol)}</span>
              <span class="badge">${esc(ENGINE_LABELS[detail.engine] ?? detail.engine)}</span>
            </div>
            <button class="btn btn-sm" data-action="copy-session" data-session="${esc(detail.sessionId)}">复制 sessionId</button>
          </div>

          <div class="kv-list">
            <span class="kv-key">运行 ID</span><span class="kv-val">${esc(detail.runId)}</span>
            <span class="kv-key">会话 ID</span><span class="kv-val">${esc(detail.sessionId)}</span>
            <span class="kv-key">模型 ID</span><span class="kv-val">${esc(detail.modelId)}</span>
            <span class="kv-key">工作目录</span><span class="kv-val" title="${esc(detail.cwd)}">${esc(detail.cwd)}</span>
            <span class="kv-key">统计</span><span class="kv-val" title="${esc(formatTokensTooltip(detail.usage))}">${detail.totalSteps} 步 · ${esc(formatDuration(detail.durationMs))} · ${esc(formatTokens(detail.usage))} · 策略=${esc(detail.policy)}</span>
            ${
              detail.fallbacks && detail.fallbacks.length > 0
                ? `<span class="kv-key">回退记录</span><span class="kv-val">${esc(detail.fallbacks.join(" ; "))}</span>`
                : ""
            }
          </div>

          <div>
            <div class="kv-key" style="margin-bottom:4px;">任务内容</div>
            <pre class="code-block">${esc(detail.task)}</pre>
          </div>

          ${
            detail.plan
              ? `<div><div class="kv-key" style="margin-bottom:4px;">主模型方案</div><pre class="code-block">${esc(detail.plan)}</pre></div>`
              : ""
          }

          ${detail.error ? `<div class="toast error">${esc(detail.error)}</div>` : ""}

          <div>
            <div class="kv-key" style="margin-bottom:4px;">执行摘要</div>
            <pre class="code-block">${esc(detail.summary || "（无摘要）")}</pre>
          </div>

          <div>
            <div class="kv-key" style="margin-bottom:4px;">变更文件 (${detail.filesChanged.length})</div>
            ${
              detail.filesChanged.length > 0
                ? `<div class="chips">${detail.filesChanged.map((f) => `<span class="chip">${esc(f)}</span>`).join("")}</div>`
                : `<span class="muted">无</span>`
            }
          </div>

          ${
            detail.gitDiffStat
              ? `<div><div class="kv-key" style="margin-bottom:4px;">Git Diff 统计</div><pre class="code-block">${esc(detail.gitDiffStat)}</pre></div>`
              : ""
          }

          ${
            detail.commandsRun.length > 0
              ? `<div><div class="kv-key" style="margin-bottom:4px;">执行命令 (${detail.commandsRun.length})</div><pre class="code-block">${esc(detail.commandsRun.join("\n"))}</pre></div>`
              : ""
          }

          <div>
            <div class="kv-key" style="margin-bottom:6px;">分步执行轨迹 (${detail.steps.length})</div>
            <div class="step-list">
              ${
                detail.steps.length > 0
                  ? detail.steps.map((s, idx) => renderStepItem(s, idx === detail.steps.length - 1)).join("")
                  : `<span class="muted">暂无步骤记录。</span>`
              }
            </div>
          </div>
        `
        }
      </div>
    </div>
  `;
}

function finishRender(
  activeId: string | null,
  selStart: number | null,
  selEnd: number | null,
): void {
  renderedDraftRef = state.draft && document.getElementById("model-form") ? state.draft : null;
  if (!activeId) return;
  const restored = document.getElementById(activeId);
  if (!(restored instanceof HTMLElement)) return;
  restored.focus({ preventScroll: true });
  if (
    (restored instanceof HTMLInputElement || restored instanceof HTMLTextAreaElement) &&
    selStart !== null &&
    selEnd !== null
  ) {
    try {
      restored.setSelectionRange(selStart, selEnd);
    } catch {
      // Non-text inputs (number, checkbox, etc.) do not support setSelectionRange
    }
  }
}

function render(): void {
  const root = document.getElementById("root");
  if (!root) return;

  if (state.draft && renderedDraftRef === state.draft && !skipNextDraftSync) {
    syncDraftFromDom();
  }
  skipNextDraftSync = false;

  const activeEl = document.activeElement as HTMLElement | null;
  const activeId = activeEl && root.contains(activeEl) && activeEl.id ? activeEl.id : null;
  const selStart =
    activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement
      ? activeEl.selectionStart
      : null;
  const selEnd =
    activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement
      ? activeEl.selectionEnd
      : null;

  if (state.mode === "inline_dispatch" && state.inlineRun) {
    root.className = "app-shell compact-mode";
    root.innerHTML = renderInlineDispatchCard(state.inlineRun);
    finishRender(null, null, null);
    return;
  }

  if (state.mode === "inline_parallel" && state.inlineParallel) {
    root.className = "app-shell compact-mode";
    root.innerHTML = renderInlineParallelCard(state.inlineParallel);
    finishRender(null, null, null);
    return;
  }

  if (state.inlineInFlight && state.pendingToolInput) {
    root.className = "app-shell compact-mode";
    root.innerHTML = renderInlineLoadingCard();
    finishRender(null, null, null);
    return;
  }

  root.className = "app-shell";
  const modelCount = Object.keys(state.config.models).length;
  const runCount = state.runs.length;
  const activeCount = state.activeRuns.length;

  let bodyHtml = "";
  if (state.loading && modelCount === 0 && runCount === 0 && activeCount === 0) {
    bodyHtml = `<div class="boot-state"><div class="spinner"></div><span>正在加载 agy-mg 配置…</span></div>`;
  } else if (state.tab === "runs") {
    bodyHtml = renderRunsTab();
  } else {
    bodyHtml = renderModelsTab();
  }

  root.innerHTML = `
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark">mg</div>
        <div>
          <div class="brand-title">agy-mg 模型控制台</div>
          <div class="brand-sub">多协议外部模型与 OMP 职能调度</div>
        </div>
      </div>

      <nav class="tabs" role="tablist" aria-label="控制台视图">
        <button
          id="tab-models"
          type="button"
          role="tab"
          aria-selected="${state.tab === "models" ? "true" : "false"}"
          tabindex="${state.tab === "models" ? "0" : "-1"}"
          class="tab-btn ${state.tab === "models" ? "active" : ""}"
          data-action="tab"
          data-tab="models"
        >
          模型管理 <span class="tab-count">${modelCount}</span>
        </button>
        <button
          id="tab-runs"
          type="button"
          role="tab"
          aria-selected="${state.tab === "runs" ? "true" : "false"}"
          tabindex="${state.tab === "runs" ? "0" : "-1"}"
          class="tab-btn ${state.tab === "runs" ? "active" : ""}"
          data-action="tab"
          data-tab="runs"
        >
          运行记录 <span class="tab-count">${runCount}</span>
          <span id="runs-tab-live-slot">${
            activeCount > 0
              ? `<span class="tab-live"><span class="live-dot"></span>${activeCount}</span>`
              : ""
          }</span>
        </button>
      </nav>

      <div class="topbar-actions">
        <button type="button" class="btn btn-sm" data-action="run-doctor" ${state.runningDoctor ? "disabled" : ""}>
          ${state.runningDoctor ? "自检中…" : "自检"}
        </button>
        <button type="button" class="btn btn-sm" data-action="refresh" ${state.loading ? "disabled" : ""}>
          ${state.loading ? "刷新中…" : "刷新"}
        </button>
      </div>
    </header>

    <main role="tabpanel" aria-labelledby="tab-${state.tab}">
      ${renderDoctorCard()}
      ${bodyHtml}
    </main>
  `;
  finishRender(activeId, selStart, selEnd);
}

// ============================================================================
// Event Delegation
// ============================================================================

function syncDraftFromDom(): void {
  if (!state.draft) return;
  const form = document.getElementById("model-form") as HTMLFormElement | null;
  if (!form) return;
  const fd = new FormData(form);
  const str = (k: string): string => String(fd.get(k) ?? "");
  state.draft.name = str("name");
  state.draft.protocol = (str("protocol") as ProtocolType) || state.draft.protocol;
  state.draft.engine = (str("engine") as EngineType) || state.draft.engine;
  state.draft.modelId = str("modelId");
  state.draft.baseUrl = str("baseUrl");
  state.draft.apiKey = str("apiKey");
  state.draft.endpointPath = str("endpointPath");
  state.draft.toolPolicy = (str("toolPolicy") as ToolPolicy) || state.draft.toolPolicy;
  state.draft.maxSteps = str("maxSteps");
  state.draft.temperature = str("temperature");
  state.draft.maxTokens = str("maxTokens");
  if (fd.has("contextWindow")) state.draft.contextWindow = str("contextWindow");
  if (fd.has("priceInputPer1M")) state.draft.priceInputPer1M = str("priceInputPer1M");
  if (fd.has("priceOutputPer1M")) state.draft.priceOutputPer1M = str("priceOutputPer1M");
  if (fd.has("priceCachedInputPer1M")) {
    state.draft.priceCachedInputPer1M = str("priceCachedInputPer1M");
  }
  if (fd.has("priceCacheWritePer1M")) {
    state.draft.priceCacheWritePer1M = str("priceCacheWritePer1M");
  }
  state.draft.timeoutMs = str("timeoutMs");
  state.draft.reasoningEffort = str("reasoningEffort");
  if (fd.has("systemOneDialect")) {
    state.draft.systemOneDialect = str("systemOneDialect") as SystemOneDialect;
  }
  if (fd.has("cliPreset")) {
    state.draft.cliPreset = str("cliPreset") as CliPresetType;
  }
  if (fd.has("cliCommand")) state.draft.cliCommand = str("cliCommand");
  if (fd.has("cliArgs")) state.draft.cliArgs = str("cliArgs");
  if (fd.has("cliPromptMode")) {
    state.draft.cliPromptMode = str("cliPromptMode") as "arg" | "stdin";
  }
  state.draft.systemPrompt = str("systemPrompt");
  state.draft.description = str("description");
  state.draft.setAsDefault = fd.get("setAsDefault") === "on";
}

document.addEventListener("click", (ev) => {
  const target = (ev.target as HTMLElement | null)?.closest<HTMLElement>("[data-action]");
  if (!target) return;
  const action = target.dataset.action;

  switch (action) {
    case "dismiss-toast":
      dismissToast();
      break;
    case "run-doctor":
      void runDoctorCheck(false);
      break;
    case "run-doctor-probe":
      void runDoctorCheck(true);
      break;
    case "dismiss-doctor":
      state.doctorReport = null;
      render();
      break;
    case "usage-range": {
      const raw = target.dataset.days;
      const days = raw === "all" || !raw ? undefined : Number(raw);
      void loadUsageStats(Number.isFinite(days) ? days : undefined);
      break;
    }
    case "cancel-run": {
      const runId = target.dataset.runId;
      if (runId) void cancelRunById(runId);
      break;
    }
    case "tab": {
      const next = target.dataset.tab as TabId | undefined;
      if (next) {
        state.tab = next;
        render();
        if (next === "runs") {
          void pollActiveRuns();
          if (!state.usageStats) {
            void loadUsageStats(state.usageSinceDays);
          }
          if (state.runs.length > 0 && !state.selectedRunDetail) {
            void loadRunDetail(state.selectedRunId ?? state.runs[0].runId);
          }
        }
      }
      break;
    }
    case "refresh":
      void fetchFullState(false);
      if (state.tab === "runs") {
        void loadUsageStats(state.usageSinceDays);
      }
      break;
    case "new-model": {
      const defaultPreset = state.presets.find((p) => p.id === "openai") ?? state.presets[0];
      state.draft = createDraftFromPreset(defaultPreset);
      state.remoteModels = [];
      state.remoteSelectedIds = [];
      state.remoteModelsFilter = "";
      render();
      break;
    }
    case "test-all-models": {
      void runTestAllModels();
      break;
    }
    case "bind-slot": {
      const role = target.dataset.role ?? null;
      if (state.bindingSlotRole === role) {
        state.bindingSlotRole = null;
      } else {
        state.bindingSlotRole = role;
        const currentRaw = role ? state.config.roleBindings?.[role] : undefined;
        state.slotThinkingLevel = parseUiBinding(currentRaw).thinking;
      }
      render();
      break;
    }
    case "set-slot-thinking": {
      const role = target.dataset.role;
      const thinking = target.dataset.thinking ?? "";
      state.slotThinkingLevel = thinking;
      if (role) {
        const currentRaw = state.config.roleBindings?.[role];
        const parsed = parseUiBinding(currentRaw);
        const existingBase =
          parsed.base ||
          (role === "default" && state.config.defaultModel
            ? state.config.defaultModel
            : state.config.models[role]
              ? role
              : "");
        if (existingBase) {
          void bindSlotToAlias(role, formatUiBinding(existingBase, thinking), true);
          break;
        }
      }
      render();
      break;
    }
    case "cancel-bind-slot": {
      state.bindingSlotRole = null;
      render();
      break;
    }
    case "assign-slot": {
      const role = target.dataset.role;
      const alias = target.dataset.alias;
      if (role && alias) {
        const allowed = getAllowedThinkingLevelsForTarget(alias);
        const nextThinking =
          state.slotThinkingLevel && allowed.includes(state.slotThinkingLevel)
            ? state.slotThinkingLevel
            : "";
        state.slotThinkingLevel = nextThinking;
        void bindSlotToAlias(role, formatUiBinding(alias, nextThinking), true);
      }
      break;
    }
    case "unbind-slot": {
      const role = target.dataset.role;
      if (role) {
        void bindSlotToAlias(role, null);
      }
      break;
    }
    case "new-for-slot": {
      const role = target.dataset.role;
      const slot = ROUTING_SLOTS.find((s) => s.role === role);
      const preset =
        (slot?.presetId ? state.presets.find((p) => p.id === slot.presetId) : undefined) ??
        state.presets.find((p) => p.id === "openai") ??
        state.presets[0];
      const draft = createDraftFromPreset(preset);
      if (slot) {
        draft.name = slot.role;
        draft.description = `${slot.label}：${slot.rule}`;
        if (slot.role === "guardrail") {
          draft.protocol = "system_one";
          draft.engine = "direct";
        }
      }
      state.bindingSlotRole = null;
      state.draft = draft;
      state.remoteModels = [];
      state.remoteSelectedIds = [];
      state.remoteModelsFilter = "";
      render();
      break;
    }
    case "apply-preset": {
      const presetId = target.dataset.preset;
      const preset = state.presets.find((p) => p.id === presetId);
      if (preset) {
        state.draft = createDraftFromPreset(preset);
        state.remoteModels = [];
        state.remoteSelectedIds = [];
        state.remoteModelsFilter = "";
        render();
      }
      break;
    }
    case "edit-model": {
      const name = target.dataset.name;
      if (name && state.config.models[name]) {
        state.draft = createDraftFromExisting(state.config.models[name]);
        state.remoteModels = [];
        state.remoteSelectedIds = [];
        state.remoteModelsFilter = "";
        render();
      }
      break;
    }
    case "cancel-edit":
      state.draft = null;
      state.remoteModels = [];
      state.remoteSelectedIds = [];
      state.remoteModelsFilter = "";
      render();
      break;
    case "test-model": {
      const name = target.dataset.name;
      if (name) void runModelTest(name);
      break;
    }
    case "test-tools": {
      const name = target.dataset.name;
      if (name) void runToolCallingTest(name);
      break;
    }
    case "fetch-remote-models":
      void fetchRemoteModelsFromDraft();
      break;
    case "batch-add-remote":
      void batchAddRemoteModels();
      break;
    case "close-remote-models":
      state.remoteModels = [];
      state.remoteSelectedIds = [];
      state.remoteModelsFilter = "";
      render();
      break;
    case "pick-remote-model": {
      const pickedId = target.dataset.modelId;
      if (pickedId && state.draft) {
        syncDraftFromDom();
        state.draft.modelId = pickedId;
        const matched = state.remoteModels.find((rm) => rm.id === pickedId);
        if (matched?.supportedThinkingLevels !== undefined) {
          state.draft.supportedThinkingLevels = [...matched.supportedThinkingLevels];
        } else {
          state.draft.supportedThinkingLevels = undefined;
        }
        if (matched?.contextWindow !== undefined) {
          state.draft.contextWindow = String(matched.contextWindow);
        }
        if (matched?.maxOutputTokens !== undefined && !state.draft.maxTokens) {
          state.draft.maxTokens = String(matched.maxOutputTokens);
        }
        if (matched?.pricing) {
          if (matched.pricing.inputPer1M !== undefined) {
            state.draft.priceInputPer1M = String(matched.pricing.inputPer1M);
          }
          if (matched.pricing.outputPer1M !== undefined) {
            state.draft.priceOutputPer1M = String(matched.pricing.outputPer1M);
          }
          if (matched.pricing.cachedInputPer1M !== undefined) {
            state.draft.priceCachedInputPer1M = String(matched.pricing.cachedInputPer1M);
          }
          if (matched.pricing.cacheWritePer1M !== undefined) {
            state.draft.priceCacheWritePer1M = String(matched.pricing.cacheWritePer1M);
          }
        }
        if (!state.draft.isEditing && (!state.draft.name || state.draft.name === "worker")) {
          const tail = pickedId.split("/").pop() ?? pickedId;
          const slug = tail
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 48);
          if (slug) state.draft.name = slug;
        }
        skipNextDraftSync = true;
        render();
      }
      break;
    }
    case "toggle-draft-thinking": {
      const lvl = target.dataset.thinking as ReasoningEffort | undefined;
      if (lvl && state.draft) {
        syncDraftFromDom();
        const cur = new Set<ReasoningEffort>(state.draft.supportedThinkingLevels ?? []);
        if (cur.has(lvl)) cur.delete(lvl);
        else cur.add(lvl);
        const order: ReasoningEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
        state.draft.supportedThinkingLevels = order.filter((x) => cur.has(x));
        render();
      }
      break;
    }
    case "reset-draft-thinking": {
      if (state.draft) {
        syncDraftFromDom();
        state.draft.supportedThinkingLevels = undefined;
        render();
      }
      break;
    }
    case "ask-delete":
      state.confirmDelete = target.dataset.name ?? null;
      render();
      break;
    case "cancel-delete":
      state.confirmDelete = null;
      render();
      break;
    case "confirm-delete": {
      const name = target.dataset.name;
      if (name) void deleteModelAlias(name);
      break;
    }
    case "toggle-magpie-picker":
      state.magpiePickerOpen = !state.magpiePickerOpen;
      render();
      break;
    case "magpie-select-groups": {
      const m = state.magpie;
      if (m) {
        const existingIds = new Set(
          Object.values(state.config.models)
            .filter((cfg) => cfg.baseUrl === m.gatewayUrl)
            .map((cfg) => cfg.modelId),
        );
        const groups = m.models
          .filter((x) => x.isGroup && !existingIds.has(x.id))
          .map((x) => x.id);
        state.magpieSelectedIds =
          groups.length > 0 ? groups : m.models.filter((x) => x.isGroup).map((x) => x.id);
        render();
      }
      break;
    }
    case "magpie-clear-selection":
      state.magpieSelectedIds = [];
      render();
      break;
    case "import-magpie":
      void importMagpieModels();
      break;
    case "select-run": {
      const runId = target.dataset.runId;
      if (runId) void loadRunDetail(runId);
      break;
    }
    case "expand-panel": {
      const runId = target.dataset.runId;
      state.mode = "panel";
      state.tab = runId ? "runs" : "models";
      render();
      void fetchFullState(false).then(() => {
        if (state.tab === "runs") {
          void loadUsageStats(state.usageSinceDays);
        }
        if (runId) {
          void loadRunDetail(runId);
        }
      });
      break;
    }
    case "copy-session": {
      const sessionId = target.dataset.session;
      if (sessionId) void copyText(sessionId);
      break;
    }
  }
});

document.addEventListener("change", (ev) => {
  const el = ev.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
  if (!el) return;

  if (el.id === "toggle-enhance-swarm" && el instanceof HTMLInputElement) {
    void toggleEnhanceNativeSwarm(el.checked);
    return;
  }

  const remoteId = el.dataset.remoteId;
  if (remoteId && el instanceof HTMLInputElement && el.type === "checkbox") {
    syncDraftFromDom();
    const next = new Set(state.remoteSelectedIds);
    if (el.checked) {
      next.add(remoteId);
    } else {
      next.delete(remoteId);
    }
    state.remoteSelectedIds = Array.from(next);
    render();
    return;
  }

  const magpieId = el.dataset.magpieId;
  if (magpieId && el instanceof HTMLInputElement && el.type === "checkbox") {
    const next = new Set(state.magpieSelectedIds);
    if (el.checked) {
      next.add(magpieId);
    } else {
      next.delete(magpieId);
    }
    state.magpieSelectedIds = Array.from(next);
    render();
    return;
  }

  if (el.id === "f-protocol" || el.id === "f-engine" || el.id === "f-cliPreset") {
    syncDraftFromDom();
    if (state.draft) {
      if (el.id === "f-protocol" && state.draft.protocol === "system_one") {
        state.draft.engine = "direct";
      }
      if (el.id === "f-cliPreset" && state.draft.engine === "cli") {
        const preset = state.draft.cliPreset;
        if (preset === "claude") {
          state.draft.cliCommand = "claude";
          state.draft.cliArgs = "-p --output-format text";
          state.draft.cliPromptMode = "stdin";
        } else if (preset === "codex") {
          state.draft.cliCommand = "codex";
          state.draft.cliArgs = "exec -";
          state.draft.cliPromptMode = "stdin";
        } else if (preset === "opencode") {
          state.draft.cliCommand = "opencode";
          state.draft.cliArgs = "run {{prompt}}";
          state.draft.cliPromptMode = "arg";
        }
      }
    }
    skipNextDraftSync = true;
    render();
    return;
  }

  if (state.draft && el.closest("#model-form")) {
    syncDraftFromDom();
  }
});

document.addEventListener("input", (ev) => {
  const el = ev.target as HTMLInputElement | HTMLTextAreaElement | null;
  if (!el) return;
  if (el.id === "remote-filter" && el instanceof HTMLInputElement) {
    syncDraftFromDom();
    state.remoteModelsFilter = el.value;
    const cursorPos = el.selectionStart ?? el.value.length;
    render();
    const reFocused = document.getElementById("remote-filter") as HTMLInputElement | null;
    if (reFocused) {
      reFocused.focus();
      reFocused.setSelectionRange(cursorPos, cursorPos);
    }
    return;
  }
  if (state.draft && el.closest("#model-form")) {
    syncDraftFromDom();
  }
});

document.addEventListener("keydown", (ev) => {
  const target = ev.target as HTMLElement | null;
  if (!target || target.getAttribute("role") !== "tab") return;
  if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight" && ev.key !== "Home" && ev.key !== "End") {
    return;
  }
  ev.preventDefault();
  const nextTab: TabId =
    ev.key === "Home"
      ? "models"
      : ev.key === "End"
        ? "runs"
        : state.tab === "models"
          ? "runs"
          : "models";
  if (nextTab !== state.tab) {
    state.tab = nextTab;
    render();
    if (nextTab === "runs") {
      void pollActiveRuns();
      if (!state.usageStats) void loadUsageStats(state.usageSinceDays);
      if (state.runs.length > 0 && !state.selectedRunDetail) {
        void loadRunDetail(state.selectedRunId ?? state.runs[0].runId);
      }
    }
  }
  document.getElementById(`tab-${nextTab}`)?.focus();
});

document.addEventListener("submit", (ev) => {
  const form = ev.target as HTMLFormElement | null;
  if (form?.id === "model-form") {
    ev.preventDefault();
    void saveDraftModel(form);
  }
});

// ============================================================================
// MCP App Lifecycle — Register ALL handlers BEFORE app.connect()
// ============================================================================

app.ontoolinput = ({ arguments: args }) => {
  state.pendingToolInput = args ?? null;
  const isDispatch =
    args && typeof args === "object" && "task" in args && "model" in args;
  const isParallel =
    args && typeof args === "object" && "tasks" in args && Array.isArray(args.tasks);
  if (isDispatch || isParallel) {
    state.inlineInFlight = true;
    state.loading = true;
    render();
    syncActiveRunsPolling();
    window.setTimeout(() => {
      if (state.inlineInFlight) void pollActiveRuns();
    }, 350);
  }
};

app.ontoolresult = (result) => {
  receivedToolResult = true;
  state.inlineInFlight = false;
  state.pendingToolInput = null;
  syncActiveRunsPolling();

  const data = extractStructured(result);
  if (!data) {
    void fetchFullState(false);
    return;
  }

  if (data.kind === "dispatch_result" && data.run && typeof data.run === "object") {
    const payload = data as unknown as DispatchPayload;
    state.mode = "inline_dispatch";
    state.inlineRun = payload.run;
    state.loading = false;
    render();
    return;
  }

  if (data.kind === "parallel_result" && data.parallel && typeof data.parallel === "object") {
    const payload = data as unknown as ParallelPayload;
    state.mode = "inline_parallel";
    state.inlineParallel = payload.parallel;
    state.loading = false;
    render();
    return;
  }

  if (data.kind === "panel_state" || "config" in data) {
    state.mode = "panel";
    applyPanelState(data as unknown as PanelStatePayload);
    state.loading = false;
    render();
    if (state.tab === "runs") {
      void loadUsageStats(state.usageSinceDays);
      if (state.selectedRunId) {
        void loadRunDetail(state.selectedRunId);
      }
    }
    return;
  }

  void fetchFullState(false);
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function bootstrap(): Promise<void> {
  try {
    await app.connect();
    state.connected = true;

    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    render();
    syncActiveRunsPolling();
    if (state.inlineInFlight) {
      window.setTimeout(() => {
        if (state.inlineInFlight) void pollActiveRuns();
      }, 350);
    }

    // If the host does not push an initial ontoolresult shortly after handshake, fetch state directly
    window.setTimeout(() => {
      if (
        !receivedToolResult &&
        !state.inlineInFlight &&
        state.mode === "panel" &&
        Object.keys(state.config.models).length === 0 &&
        state.presets.length === 0
      ) {
        void fetchFullState(false);
      }
    }, 120);
  } catch (err) {
    state.loading = false;
    state.toast = {
      tone: "error",
      text: `连接 MCP App 宿主失败: ${err instanceof Error ? err.message : String(err)}`,
    };
    render();
    renderToast();
  }
}

void bootstrap();
