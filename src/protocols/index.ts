import { inferSupportedThinkingLevels } from "../config/store.js";
import type {
  FetchRemoteModelsResult,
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
    const latencyMs = Date.now() - start;
    if (!command) {
      return {
        ok: false,
        model: profile.name,
        modelId: profile.modelId,
        protocol: profile.protocol,
        engine: profile.engine,
        latencyMs,
        message: "CLI bridge profile is missing cliBridge.command.",
        error: "Missing cliBridge.command",
      };
    }
    return {
      ok: true,
      model: profile.name,
      modelId: profile.modelId,
      protocol: profile.protocol,
      engine: profile.engine,
      latencyMs,
      message: `CLI bridge profile configured for command "${command}" (HTTP probe skipped).`,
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
  const probeProfile: ModelProfile = {
    ...profile,
    systemPrompt: undefined,
    temperature: 0,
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
      const res = await getJson<unknown>(endpoint, {
        provider: "anthropic",
        headers: merged,
        apiKey,
        timeoutMs,
        maxRetries: 1,
        signal,
      });
      const models = parseRemoteModelCatalog(res.data, "anthropic");
      return {
        ok: true,
        protocol,
        endpoint,
        models,
        latencyMs: res.latencyMs,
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
      const res = await getJson<unknown>(endpoint, {
        provider: "gemini",
        headers: merged,
        apiKey,
        timeoutMs,
        maxRetries: 1,
        signal,
      });
      const models = parseRemoteModelCatalog(res.data, "gemini");
      return {
        ok: true,
        protocol,
        endpoint,
        models,
        latencyMs: res.latencyMs,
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
    out.push({
      id: cleanId,
      ...(displayName && displayName.trim() && displayName.trim() !== cleanId
        ? { displayName: displayName.trim() }
        : {}),
      ...(ownedBy && ownedBy.trim() ? { ownedBy: ownedBy.trim() } : {}),
      supportedThinkingLevels: inferSupportedThinkingLevels(cleanId, protocol, rawMeta),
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
          );
        }
      }
    }
  }

  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}
