/**
 * Token cost estimation and run-history usage analytics (cache hit rate,
 * latency percentiles, fallback counts, and estimated spend per model).
 */

import type { ModelPricing, RunSummary, TokenUsage } from "../types.js";
import { listRuns } from "./session-store.js";

export interface UsageBucket {
  key: string;
  runs: number;
  completed: number;
  failed: number;
  fallbacks: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  estimatedCostUsd: number;
  p50DurationMs: number;
  p95DurationMs: number;
}

export interface UsageReport {
  sinceDays?: number;
  totalRuns: number;
  totals: UsageBucket;
  byModel: UsageBucket[];
}

function isFiniteRate(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/**
 * Estimates USD cost for a TokenUsage record given per-1M token pricing.
 * Returns `undefined` when usage or pricing rates are unavailable.
 */
export function estimateTokenCostUsd(
  usage?: TokenUsage,
  pricing?: ModelPricing,
): number | undefined {
  if (!usage || !pricing) return undefined;
  const hasAnyRate =
    isFiniteRate(pricing.inputPer1M) ||
    isFiniteRate(pricing.outputPer1M) ||
    isFiniteRate(pricing.cachedInputPer1M) ||
    isFiniteRate(pricing.cacheWritePer1M);
  if (!hasAnyRate) return undefined;

  const inputTokens = Math.max(0, Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0);
  const outputTokens = Math.max(0, Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0);
  const cachedIn = Math.max(
    0,
    typeof usage.cachedInputTokens === "number" && Number.isFinite(usage.cachedInputTokens)
      ? usage.cachedInputTokens
      : 0,
  );
  const cacheWrite = Math.max(
    0,
    typeof usage.cacheCreationInputTokens === "number" &&
      Number.isFinite(usage.cacheCreationInputTokens)
      ? usage.cacheCreationInputTokens
      : 0,
  );
  const uncachedIn = Math.max(0, inputTokens - cachedIn - cacheWrite);

  const inputRate = isFiniteRate(pricing.inputPer1M) ? pricing.inputPer1M : 0;
  const outputRate = isFiniteRate(pricing.outputPer1M) ? pricing.outputPer1M : 0;
  const cachedRate = isFiniteRate(pricing.cachedInputPer1M)
    ? pricing.cachedInputPer1M
    : inputRate * 0.1;
  const cacheWriteRate = isFiniteRate(pricing.cacheWritePer1M)
    ? pricing.cacheWritePer1M
    : inputRate * 1.25;

  const rawUsd =
    (uncachedIn * inputRate +
      cachedIn * cachedRate +
      cacheWrite * cacheWriteRate +
      outputTokens * outputRate) /
    1_000_000;

  if (!Number.isFinite(rawUsd)) return undefined;
  return Math.max(0, Number(rawUsd.toFixed(9)));
}

function computePercentile(values: number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return Math.round(sorted[idx]!);
}

function buildUsageBucket(key: string, runs: RunSummary[]): UsageBucket {
  let completed = 0;
  let failed = 0;
  let fallbacks = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationInputTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let estimatedCostUsd = 0;
  const durations: number[] = [];

  for (const run of runs) {
    if (run.status === "completed") {
      completed++;
    } else {
      failed++;
    }
    if (run.fallbacks && run.fallbacks.length > 0) {
      fallbacks += run.fallbacks.length;
    }

    const u = run.usage;
    if (u) {
      inputTokens += Math.max(0, u.inputTokens || 0);
      outputTokens += Math.max(0, u.outputTokens || 0);
      cachedInputTokens += Math.max(0, u.cachedInputTokens || 0);
      cacheCreationInputTokens += Math.max(0, u.cacheCreationInputTokens || 0);
      reasoningTokens += Math.max(0, u.reasoningTokens || 0);
      totalTokens += Math.max(0, u.totalTokens || 0);
      if (typeof u.estimatedCostUsd === "number" && Number.isFinite(u.estimatedCostUsd)) {
        estimatedCostUsd += Math.max(0, u.estimatedCostUsd);
      }
    }

    if (typeof run.durationMs === "number" && Number.isFinite(run.durationMs) && run.durationMs >= 0) {
      durations.push(run.durationMs);
    }
  }

  const rawCacheHitRate = inputTokens > 0 ? (cachedInputTokens / inputTokens) * 100 : 0;
  const cacheHitRate = Math.min(100, Math.max(0, Number(rawCacheHitRate.toFixed(2))));

  return {
    key,
    runs: runs.length,
    completed,
    failed,
    fallbacks,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    reasoningTokens,
    totalTokens,
    cacheHitRate,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(8)),
    p50DurationMs: computePercentile(durations, 50),
    p95DurationMs: computePercentile(durations, 95),
  };
}

/**
 * Aggregates usage metrics from persisted run summaries in `dataDir`.
 */
export async function aggregateUsageStats(
  dataDir: string | undefined,
  options?: { sinceDays?: number; limit?: number },
): Promise<UsageReport> {
  const limit = options?.limit ?? 150;
  const allRuns = await listRuns(dataDir, limit);

  let filtered = allRuns;
  if (
    typeof options?.sinceDays === "number" &&
    Number.isFinite(options.sinceDays) &&
    options.sinceDays > 0
  ) {
    const cutoffMs = Date.now() - options.sinceDays * 24 * 60 * 60 * 1000;
    filtered = allRuns.filter((run) => {
      const ts = Date.parse(run.startedAt);
      return Number.isFinite(ts) && ts >= cutoffMs;
    });
  }

  const byModelMap = new Map<string, RunSummary[]>();
  for (const run of filtered) {
    const modelKey = run.model || "unknown";
    const list = byModelMap.get(modelKey);
    if (list) {
      list.push(run);
    } else {
      byModelMap.set(modelKey, [run]);
    }
  }

  const byModel = Array.from(byModelMap.entries())
    .map(([key, modelRuns]) => buildUsageBucket(key, modelRuns))
    .sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
      if (b.runs !== a.runs) return b.runs - a.runs;
      return a.key.localeCompare(b.key);
    });

  return {
    ...(options?.sinceDays !== undefined ? { sinceDays: options.sinceDays } : {}),
    totalRuns: filtered.length,
    totals: buildUsageBucket("all", filtered),
    byModel,
  };
}
