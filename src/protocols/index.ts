import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { inferSupportedThinkingLevels } from "../config/store.js";
import type {
  FetchRemoteModelsResult,
  ModelPricing,
  ModelProfile,
  ModelTestResult,
  ProtocolType,
  RemoteModelEntry,
  SystemOneRequest,
  SystemOneResponse,
  ToolCallTestResult,
  UnifiedRequest,
  UnifiedResponse,
  UnifiedToolDef,
} from "../types.js";
import { invokeAnthropic } from "./anthropic.js";
import { invokeGemini, sanitizeGeminiSchema } from "./gemini.js";
import {
  ProtocolError,
  getJson,
  hasHeader,
  joinEndpointUrl,
  mergeHeaders,
  postJson,
  postSse,
  redactErrorText,
} from "./http.js";
import { invokeOpenAi } from "./openai.js";
import { invokeResponses } from "./responses.js";
import {
  decideSystemOne,
  invokeSystemOne,
  resolveSystemOneDialect,
} from "./system-one.js";

export {
  ProtocolError,
  decideSystemOne,
  getJson,
  invokeAnthropic,
  invokeGemini,
  invokeOpenAi,
  invokeResponses,
  invokeSystemOne,
  joinEndpointUrl,
  postJson,
  postSse,
  resolveSystemOneDialect,
  sanitizeGeminiSchema,
};

/**
 * Unified single-turn invocation across all 5 supported wire protocols.
 */
export async function invokeModel(
  profile: ModelProfile,
  apiKey: string | undefined,
  request: UnifiedRequest,
  signal?: AbortSignal,
): Promise<UnifiedResponse> {
  switch (profile.protocol) {
    case "openai":
      return invokeOpenAi(profile, apiKey, request, signal);
    case "responses":
      return invokeResponses(profile, apiKey, request, signal);
    case "anthropic":
      return invokeAnthropic(profile, apiKey, request, signal);
    case "gemini":
      return invokeGemini(profile, apiKey, request, signal);
    case "system_one":
      return invokeSystemOne(profile, apiKey, request, signal);
    default: {
      const unknownProtocol: never = profile.protocol;
      throw new ProtocolError(
        `Unsupported protocol: ${String(unknownProtocol)}`,
        {
          provider: "protocols",
          retryable: false,
          code: "UNSUPPORTED_PROTOCOL",
        },
      );
    }
  }
}

async function resolveExecutableOnPath(command: string): Promise<string | undefined> {
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  const isExecutableFile = async (candidate: string): Promise<boolean> => {
    try {
      const st = await fs.stat(candidate);
      if (!st.isFile()) return false;
      if (process.platform !== "win32") {
        await fs.access(candidate, fsConstants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  };

  const pathext =
    process.platform === "win32"
      ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((ext) => ext.trim())
          .filter(Boolean)
      : [""];

  const expandCandidates = (base: string): string[] => {
    if (process.platform !== "win32") return [base];
    const lower = base.toLowerCase();
    const hasExt = pathext.some((ext) => lower.endsWith(ext.toLowerCase()));
    return hasExt ? [base] : [base, ...pathext.map((ext) => `${base}${ext}`)];
  };

  if (trimmed.includes("/") || trimmed.includes("\\") || path.isAbsolute(trimmed)) {
    const resolved = path.resolve(trimmed);
    for (const candidate of expandCandidates(resolved)) {
      if (await isExecutableFile(candidate)) return candidate;
    }
    return undefined;
  }

  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const base = path.join(dir, trimmed);
    for (const candidate of expandCandidates(base)) {
      if (await isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Runs a minimal live connectivity probe against any configured model profile.
 * Never leaks secrets in returned messages or errors.
 */
export async function testModelConnection(
  profile: ModelProfile,
  apiKey: string | undefined,
  signal?: AbortSignal,
): Promise<ModelTestResult> {
  const start = Date.now();

  if (profile.engine === "cli") {
    const command = profile.cliBridge?.command?.trim();
    if (!command) {
      return {
        ok: false,
        model: profile.name,
        modelId: profile.modelId,
        protocol: profile.protocol,
        engine: profile.engine,
        latencyMs: Date.now() - start,
        message: "CLI bridge profile is missing cliBridge.command.",
        error: "Missing cliBridge.command",
      };
    }
    const resolvedPath = await resolveExecutableOnPath(command);
    const latencyMs = Date.now() - start;
    if (!resolvedPath) {
      return {
        ok: false,
        model: profile.name,
        modelId: profile.modelId,
        protocol: profile.protocol,
        engine: profile.engine,
        latencyMs,
        message: `CLI executable "${command}" was not found on PATH or filesystem.`,
        error: `CLI executable not found: ${command}`,
      };
    }
    return {
      ok: true,
      model: profile.name,
      modelId: profile.modelId,
      protocol: profile.protocol,
      engine: profile.engine,
      latencyMs,
      message: `CLI bridge executable "${command}" resolved at ${resolvedPath} (HTTP probe skipped).`,
      replyPreview: resolvedPath,
    };
  }

  const probeTimeoutMs = Math.min(profile.timeoutMs ?? 15_000, 15_000);

  try {
    if (profile.protocol === "system_one") {
      const probeReq: SystemOneRequest = {
        state: "Connectivity probe ping.",
        questions: [
          {
            id: "ping",
            type: "noul",
            question: "Is the service reachable and healthy?",
          },
        ],
        timeoutMs: probeTimeoutMs,
      };
      const res: SystemOneResponse = await decideSystemOne(
        profile,
        apiKey,
        probeReq,
        signal,
      );
      const latencyMs = res.latencyMs ?? Date.now() - start;
      const first = res.answers[0];
      const preview = first
        ? `dialect=${res.dialectUsed} value=${String(first.value)} p=${
            first.probability !== undefined ? first.probability.toFixed(2) : "n/a"
          }`
        : `dialect=${res.dialectUsed} answers=${res.answers.length}`;

      return {
        ok: true,
        model: profile.name,
        modelId: res.model || profile.modelId,
        protocol: profile.protocol,
        engine: profile.engine,
        latencyMs,
        message: `Connected via System One (${res.dialectUsed}) in ${latencyMs}ms.`,
        replyPreview: preview,
      };
    }

    // Use a minimal probe profile without profile-level reasoning/temperature overrides
    // so tiny probes stay fast and avoid extended-thinking/maxTokens conflicts.
    const probeProfile: ModelProfile = {
      ...profile,
      systemPrompt: undefined,
      temperature: undefined,
      reasoningEffort: undefined,
      maxTokens: 16,
    };

    const res = await invokeModel(
      probeProfile,
      apiKey,
      {
        messages: [{ role: "user", content: "ping" }],
        maxTokens: 16,
        timeoutMs: probeTimeoutMs,
        stream: false,
      },
      signal,
    );

    const latencyMs = res.latencyMs ?? Date.now() - start;
    const rawPreview = (res.text || res.reasoning || "(empty response)")
      .replace(/\s+/g, " ")
      .trim();
    const replyPreview =
      rawPreview.length > 160 ? `${rawPreview.slice(0, 157)}...` : rawPreview;

    return {
      ok: true,
      model: profile.name,
      modelId: res.model || profile.modelId,
      protocol: profile.protocol,
      engine: profile.engine,
      latencyMs,
      message: `Connected to ${profile.protocol} (${res.model || profile.modelId}) in ${latencyMs}ms.`,
      replyPreview,
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const statusCode = err instanceof ProtocolError ? err.status : undefined;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeError = redactErrorText(rawMsg, [apiKey]);

    return {
      ok: false,
      model: profile.name,
      modelId: profile.modelId,
      protocol: profile.protocol,
      engine: profile.engine,
      latencyMs,
      statusCode,
      message: `Connection failed (${profile.protocol}): ${safeError}`,
      error: safeError,
    };
  }
}

const TOOL_PROBE_TOKEN = "agy-mg-tool-ok";

const TOOL_PROBE_DEF: UnifiedToolDef = {
  name: "echo_ping",
  description: "Echoes a verification token back to confirm tool calling support.",
  parameters: {
    type: "object",
    properties: {
      token: {
        type: "string",
        description: "The verification token to echo.",
      },
    },
    required: ["token"],
  },
};

/**
 * Tests whether a configured model supports structured tool / function calling.
 * Useful before running autonomous `agent` loops against relays or third-party catalogs.
 */
export async function testModelToolCalling(
  profile: ModelProfile,
  apiKey: string | undefined,
  signal?: AbortSignal,
): Promise<ToolCallTestResult> {
  const start = Date.now();

  if (profile.engine === "cli") {
    return {
      ok: true,
      supported: true,
      model: profile.name,
      modelId: profile.modelId,
      protocol: profile.protocol,
      engine: profile.engine,
      latencyMs: Date.now() - start,
      message: "CLI 桥接模式由外部 CLI 自带工具链管理，无需单独检测 HTTP 工具调用。",
    };
  }

  if (profile.protocol === "system_one") {
    return {
      ok: false,
      supported: false,
      model: profile.name,
      modelId: profile.modelId,
      protocol: profile.protocol,
      engine: profile.engine,
      latencyMs: Date.now() - start,
      message: "System One 为专用快速决策协议（decide），不支持编码代理工具调用。",
    };
  }

  const probeTimeoutMs = Math.min(profile.timeoutMs ?? 25_000, 25_000);
  const isReasoningModel =
    Boolean(
      profile.reasoningEffort &&
        profile.reasoningEffort.trim().toLowerCase() !== "none",
    ) ||
    /(?:^|\/)(?:o[134](?:[-.]|$)|gpt-5(?:[-.]|$))|deepseek-r1|deepseek-reasoner|\bqwq\b|reasoner|thinking/i.test(
      profile.modelId.trim(),
    );
  const probeProfile: ModelProfile = {
    ...profile,
    systemPrompt: undefined,
    temperature: isReasoningModel ? undefined : 0,
    reasoningEffort: undefined,
    maxTokens: Math.max(profile.maxTokens ?? 256, 256),
  };

  try {
    const res = await invokeModel(
      probeProfile,
      apiKey,
      {
        systemPrompt:
          "You are running a tool-calling compatibility test. Call the `echo_ping` tool immediately with the requested token and do not answer with plain text alone.",
        messages: [
          {
            role: "user",
            content: `Call the echo_ping tool with {"token": "${TOOL_PROBE_TOKEN}"}.`,
          },
        ],
        tools: [TOOL_PROBE_DEF],
        toolChoice: "auto",
        maxTokens: 256,
        timeoutMs: probeTimeoutMs,
        stream: false,
      },
      signal,
    );

    const latencyMs = res.latencyMs ?? Date.now() - start;
    const matchedCall =
      res.toolCalls.find((c) => c.name === "echo_ping") ?? res.toolCalls[0];

    if (matchedCall) {
      const tokenVal =
        typeof matchedCall.arguments?.token === "string"
          ? matchedCall.arguments.token
          : undefined;
      return {
        ok: true,
        supported: true,
        model: profile.name,
        modelId: res.model || profile.modelId,
        protocol: profile.protocol,
        engine: profile.engine,
        latencyMs,
        toolNameCalled: matchedCall.name,
        toolArgs: matchedCall.arguments,
        message: `支持工具调用：成功触发 ${matchedCall.name}(${
          tokenVal ? `token="${tokenVal}"` : JSON.stringify(matchedCall.arguments)
        })，耗时 ${latencyMs}ms。`,
      };
    }

    const preview = (res.text || res.reasoning || "(empty response)")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 140);

    return {
      ok: true,
      supported: false,
      model: profile.name,
      modelId: res.model || profile.modelId,
      protocol: profile.protocol,
      engine: profile.engine,
      latencyMs,
      replyPreview: preview,
      message: `接口可达但未返回工具调用（finishReason=${res.finishReason}），可能不支持 Function Calling，建议仅用于 direct / ask 模式。`,
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const statusCode = err instanceof ProtocolError ? err.status : undefined;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeError = redactErrorText(rawMsg, [apiKey]);

    return {
      ok: false,
      supported: false,
      model: profile.name,
      modelId: profile.modelId,
      protocol: profile.protocol,
      engine: profile.engine,
      latencyMs,
      statusCode,
      message: `工具调用测试失败 (${profile.protocol}): ${safeError}`,
      error: safeError,
    };
  }
}

export interface FetchRemoteModelsOptions {
  protocol: ProtocolType;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const MAX_CATALOG_PAGES = 5;

function withQueryParam(urlStr: string, key: string, value: string): string {
  const parsed = new URL(urlStr);
  parsed.searchParams.set(key, value);
  return parsed.toString();
}

function mergeCatalogEntries(pages: RemoteModelEntry[][]): RemoteModelEntry[] {
  const seen = new Set<string>();
  const out: RemoteModelEntry[] = [];
  for (const list of pages) {
    for (const entry of list) {
      if (!entry.id || seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push(entry);
    }
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/**
 * Queries the provider's model catalog endpoint (e.g. GET /v1/models or GET /v1beta/models)
 * so users with any baseUrl + apiKey can browse and pick models without hand-typing IDs.
 */
export async function fetchRemoteModels(
  options: FetchRemoteModelsOptions,
): Promise<FetchRemoteModelsResult> {
  const start = Date.now();
  const { protocol, baseUrl, apiKey, headers: customHeaders, signal } = options;
  const timeoutMs = Math.min(options.timeoutMs ?? 15_000, 30_000);

  let endpoint = "";
  try {
    const baseHeaders: Record<string, string> = {
      Accept: "application/json",
    };

    if (protocol === "anthropic") {
      endpoint = joinEndpointUrl(baseUrl, undefined, "/v1/models", "anthropic");
      baseHeaders["anthropic-version"] = "2023-06-01";
      const merged = mergeHeaders(baseHeaders, customHeaders);
      if (apiKey?.trim() && !hasHeader(merged, "x-api-key") && !hasHeader(merged, "authorization")) {
        merged["x-api-key"] = apiKey.trim();
      }
      const pages: RemoteModelEntry[][] = [];
      let pageUrl = endpoint;
      let lastCursor: string | undefined;
      for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
        const res = await getJson<unknown>(pageUrl, {
          provider: "anthropic",
          headers: merged,
          apiKey,
          timeoutMs,
          maxRetries: 1,
          signal,
        });
        pages.push(parseRemoteModelCatalog(res.data, "anthropic"));
        const rec =
          res.data && typeof res.data === "object"
            ? (res.data as Record<string, unknown>)
            : undefined;
        const hasMore = rec?.has_more === true;
        const nextCursor =
          typeof rec?.last_id === "string" ? rec.last_id.trim() : "";
        if (!hasMore || !nextCursor || nextCursor === lastCursor) {
          break;
        }
        lastCursor = nextCursor;
        pageUrl = withQueryParam(endpoint, "after_id", nextCursor);
      }
      const models = mergeCatalogEntries(pages);
      return {
        ok: true,
        protocol,
        endpoint,
        models,
        latencyMs: Date.now() - start,
        message: `从 ${endpoint} 拉取到 ${models.length} 个模型。`,
      };
    }

    if (protocol === "gemini") {
      endpoint = joinEndpointUrl(baseUrl, undefined, "/v1beta/models?pageSize=200", "gemini");
      const merged = mergeHeaders(baseHeaders, customHeaders);
      if (apiKey?.trim() && !hasHeader(merged, "x-goog-api-key") && !hasHeader(merged, "authorization")) {
        if (apiKey.trim().startsWith("ya29.")) {
          merged.Authorization = `Bearer ${apiKey.trim()}`;
        } else {
          merged["x-goog-api-key"] = apiKey.trim();
        }
      }
      const pages: RemoteModelEntry[][] = [];
      let pageUrl = endpoint;
      let lastToken: string | undefined;
      for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
        const res = await getJson<unknown>(pageUrl, {
          provider: "gemini",
          headers: merged,
          apiKey,
          timeoutMs,
          maxRetries: 1,
          signal,
        });
        pages.push(parseRemoteModelCatalog(res.data, "gemini"));
        const rec =
          res.data && typeof res.data === "object"
            ? (res.data as Record<string, unknown>)
            : undefined;
        const nextToken =
          typeof rec?.nextPageToken === "string" ? rec.nextPageToken.trim() : "";
        if (!nextToken || nextToken === lastToken) {
          break;
        }
        lastToken = nextToken;
        pageUrl = withQueryParam(endpoint, "pageToken", nextToken);
      }
      const models = mergeCatalogEntries(pages);
      return {
        ok: true,
        protocol,
        endpoint,
        models,
        latencyMs: Date.now() - start,
        message: `从 ${endpoint} 拉取到 ${models.length} 个模型。`,
      };
    }

    // openai, responses, system_one -> standard GET /v1/models (or /models when baseUrl already has /v1)
    const defaultPath = /\/v\d+(?:alpha|beta)?\/?$/i.test(baseUrl.trim())
      ? "/models"
      : "/v1/models";
    endpoint = joinEndpointUrl(baseUrl, undefined, defaultPath, protocol);
    const merged = mergeHeaders(baseHeaders, customHeaders);
    if (apiKey?.trim() && !hasHeader(merged, "authorization") && !hasHeader(merged, "api-key")) {
      merged.Authorization = `Bearer ${apiKey.trim()}`;
    }

    const res = await getJson<unknown>(endpoint, {
      provider: protocol,
      headers: merged,
      apiKey,
      timeoutMs,
      maxRetries: 1,
      signal,
    });
    const models = parseRemoteModelCatalog(res.data, protocol);
    return {
      ok: true,
      protocol,
      endpoint,
      models,
      latencyMs: res.latencyMs,
      message: `从 ${endpoint} 拉取到 ${models.length} 个模型。`,
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const statusCode = err instanceof ProtocolError ? err.status : undefined;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeError = redactErrorText(rawMsg, [apiKey]);
    return {
      ok: false,
      protocol,
      endpoint,
      models: [],
      latencyMs,
      statusCode,
      message: `拉取模型列表失败: ${safeError}`,
      error: safeError,
    };
  }
}

function parsePositiveInt(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return Math.round(val);
  }
  if (typeof val === "string" && val.trim()) {
    const n = Number(val.trim());
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  }
  return undefined;
}

function parseNonNegNumber(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
    return val;
  }
  if (typeof val === "string" && val.trim()) {
    const n = Number(val.trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

function roundPrice(per1M: number): number {
  return Math.round(per1M * 1_000_000) / 1_000_000;
}

function extractCatalogPricing(
  rawMeta?: Record<string, unknown>,
): ModelPricing | undefined {
  if (!rawMeta || !rawMeta.pricing || typeof rawMeta.pricing !== "object") {
    return undefined;
  }
  const p = rawMeta.pricing as Record<string, unknown>;
  const pricing: ModelPricing = {};

  // Direct per-1M fields take precedence when explicitly provided
  const directIn = parseNonNegNumber(p.inputPer1M ?? p.input_per_1m);
  const directOut = parseNonNegNumber(p.outputPer1M ?? p.output_per_1m);
  const directCacheRead = parseNonNegNumber(
    p.cachedInputPer1M ?? p.cached_input_per_1m,
  );
  const directCacheWrite = parseNonNegNumber(
    p.cacheWritePer1M ?? p.cache_write_per_1m,
  );

  // OpenRouter-style per-token prices (strings or numbers in USD/token)
  const promptPerToken = parseNonNegNumber(p.prompt);
  const completionPerToken = parseNonNegNumber(p.completion);
  const cacheReadPerToken = parseNonNegNumber(
    p.input_cache_read ?? p.cache_read,
  );
  const cacheWritePerToken = parseNonNegNumber(
    p.input_cache_write ?? p.cache_write,
  );

  if (directIn !== undefined) {
    pricing.inputPer1M = roundPrice(directIn);
  } else if (promptPerToken !== undefined) {
    pricing.inputPer1M = roundPrice(promptPerToken * 1_000_000);
  }

  if (directOut !== undefined) {
    pricing.outputPer1M = roundPrice(directOut);
  } else if (completionPerToken !== undefined) {
    pricing.outputPer1M = roundPrice(completionPerToken * 1_000_000);
  }

  if (directCacheRead !== undefined) {
    pricing.cachedInputPer1M = roundPrice(directCacheRead);
  } else if (cacheReadPerToken !== undefined) {
    pricing.cachedInputPer1M = roundPrice(cacheReadPerToken * 1_000_000);
  }

  if (directCacheWrite !== undefined) {
    pricing.cacheWritePer1M = roundPrice(directCacheWrite);
  } else if (cacheWritePerToken !== undefined) {
    pricing.cacheWritePer1M = roundPrice(cacheWritePerToken * 1_000_000);
  }

  return Object.keys(pricing).length > 0 ? pricing : undefined;
}

function extractCatalogCapabilities(
  rawMeta?: Record<string, unknown>,
): Pick<
  RemoteModelEntry,
  "contextWindow" | "maxOutputTokens" | "pricing" | "supportsTools" | "supportsVision"
> {
  if (!rawMeta) return {};
  const topProvider =
    rawMeta.top_provider && typeof rawMeta.top_provider === "object"
      ? (rawMeta.top_provider as Record<string, unknown>)
      : undefined;
  const capabilities =
    rawMeta.capabilities && typeof rawMeta.capabilities === "object"
      ? (rawMeta.capabilities as Record<string, unknown>)
      : undefined;
  const architecture =
    rawMeta.architecture && typeof rawMeta.architecture === "object"
      ? (rawMeta.architecture as Record<string, unknown>)
      : undefined;

  const contextWindow =
    parsePositiveInt(rawMeta.context_length) ??
    parsePositiveInt(rawMeta.context_window) ??
    parsePositiveInt(rawMeta.contextWindow) ??
    parsePositiveInt(rawMeta.inputTokenLimit) ??
    parsePositiveInt(rawMeta.max_context_tokens) ??
    parsePositiveInt(topProvider?.context_length);

  const maxOutputTokens =
    parsePositiveInt(rawMeta.max_output_tokens) ??
    parsePositiveInt(rawMeta.max_completion_tokens) ??
    parsePositiveInt(rawMeta.maxOutputTokens) ??
    parsePositiveInt(rawMeta.outputTokenLimit) ??
    parsePositiveInt(topProvider?.max_completion_tokens);

  const pricing = extractCatalogPricing(rawMeta);

  let supportsTools: boolean | undefined;
  if (typeof rawMeta.supports_tools === "boolean") {
    supportsTools = rawMeta.supports_tools;
  } else if (typeof rawMeta.supportsTools === "boolean") {
    supportsTools = rawMeta.supportsTools;
  } else if (typeof capabilities?.function_calling === "boolean") {
    supportsTools = capabilities.function_calling;
  } else if (typeof capabilities?.tools === "boolean") {
    supportsTools = capabilities.tools;
  } else if (Array.isArray(rawMeta.supported_parameters) && rawMeta.supported_parameters.length > 0) {
    const params = rawMeta.supported_parameters.map((p) => String(p).toLowerCase());
    supportsTools = params.includes("tools") || params.includes("tool_choice");
  }

  let supportsVision: boolean | undefined;
  if (typeof rawMeta.supports_vision === "boolean") {
    supportsVision = rawMeta.supports_vision;
  } else if (typeof rawMeta.supportsVision === "boolean") {
    supportsVision = rawMeta.supportsVision;
  } else if (typeof capabilities?.vision === "boolean") {
    supportsVision = capabilities.vision;
  } else if (Array.isArray(architecture?.input_modalities)) {
    supportsVision = architecture.input_modalities
      .map((m) => String(m).toLowerCase())
      .includes("image");
  } else if (Array.isArray(rawMeta.input_modalities)) {
    supportsVision = rawMeta.input_modalities
      .map((m) => String(m).toLowerCase())
      .includes("image");
  } else if (typeof architecture?.modality === "string") {
    const inputSide = architecture.modality.split("->")[0] ?? "";
    supportsVision = /image/i.test(inputSide);
  }

  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(pricing !== undefined ? { pricing } : {}),
    ...(supportsTools !== undefined ? { supportsTools } : {}),
    ...(supportsVision !== undefined ? { supportsVision } : {}),
  };
}

function parseRemoteModelCatalog(
  payload: unknown,
  protocol: ProtocolType,
): RemoteModelEntry[] {
  const seen = new Set<string>();
  const out: RemoteModelEntry[] = [];

  const push = (
    id: string,
    displayName?: string,
    ownedBy?: string,
    rawMeta?: Record<string, unknown>,
  ) => {
    const cleanId = id.trim();
    if (!cleanId || seen.has(cleanId)) return;
    seen.add(cleanId);
    const extras = extractCatalogCapabilities(rawMeta);
    out.push({
      id: cleanId,
      ...(displayName && displayName.trim() && displayName.trim() !== cleanId
        ? { displayName: displayName.trim() }
        : {}),
      ...(ownedBy && ownedBy.trim() ? { ownedBy: ownedBy.trim() } : {}),
      supportedThinkingLevels: inferSupportedThinkingLevels(cleanId, protocol, rawMeta),
      ...extras,
    });
  };

  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (typeof item === "string") {
        push(item);
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (typeof rec.id === "string") {
          push(
            rec.id,
            typeof rec.display_name === "string"
              ? rec.display_name
              : typeof rec.name === "string"
                ? rec.name
                : undefined,
            typeof rec.owned_by === "string" ? rec.owned_by : undefined,
            rec,
          );
        }
      }
    }
  } else if (payload && typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.data)) {
      for (const item of rec.data) {
        if (typeof item === "string") {
          push(item);
        } else if (item && typeof item === "object") {
          const m = item as Record<string, unknown>;
          if (typeof m.id === "string") {
            push(
              m.id,
              typeof m.display_name === "string"
                ? m.display_name
                : typeof m.name === "string"
                  ? m.name
                  : undefined,
              typeof m.owned_by === "string" ? m.owned_by : undefined,
              m,
            );
          }
        }
      }
    } else if (Array.isArray(rec.models)) {
      for (const item of rec.models) {
        if (typeof item === "string") {
          push(item.replace(/^models\//, ""));
        } else if (item && typeof item === "object") {
          const m = item as Record<string, unknown>;
          if (protocol === "gemini" && Array.isArray(m.supportedGenerationMethods)) {
            const methods = m.supportedGenerationMethods.filter(
              (x): x is string => typeof x === "string",
            );
            if (methods.length > 0 && !methods.includes("generateContent")) {
              continue;
            }
          }
          const rawName =
            typeof m.id === "string"
              ? m.id
              : typeof m.name === "string"
                ? m.name
                : "";
          const cleanId =
            protocol === "gemini" ? rawName.replace(/^models\//, "") : rawName;
          push(
            cleanId,
            typeof m.displayName === "string"
              ? m.displayName
              : typeof m.display_name === "string"
                ? m.display_name
                : undefined,
            typeof m.owned_by === "string" ? m.owned_by : undefined,
            m,
          );
        }
      }
    }
  }

  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}
