import type {
  ModelProfile,
  TokenUsage,
  UnifiedFinishReason,
  UnifiedMessage,
  UnifiedRequest,
  UnifiedResponse,
  UnifiedToolCall,
} from "../types.js";
import {
  ProtocolError,
  hasHeader,
  joinEndpointUrl,
  mergeHeaders,
  postJsonOrSse,
} from "./http.js";
import { extractBase64Payload } from "./images.js";

const UNSUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "$id",
  "$ref",
  "$defs",
  "$comment",
  "definitions",
  "additionalProperties",
  "default",
  "examples",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "const",
]);

const GEMINI_THINKING_BUDGET_MAP: Record<string, number> = {
  none: 0,
  minimal: 512,
  low: 1024,
  medium: 4096,
  high: 8192,
  xhigh: 16_384,
  max: 24_576,
};

interface GeminiPart {
  text?: string;
  thought?: boolean | string;
  thoughtSignature?: string;
  inlineData?: {
    mimeType: string;
    data: string;
  };
  fileData?: {
    mimeType?: string;
    fileUri: string;
  };
  functionCall?: {
    id?: string;
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    id?: string;
    name: string;
    response: Record<string, unknown>;
  };
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiGenerateContentResponse {
  responseId?: string;
  modelVersion?: string;
  candidates?: Array<{
    content?: {
      role?: string;
      parts?: GeminiPart[];
    };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
}

/**
 * Recursively clones, inlines local `#/$defs/...` and `#/definitions/...` `$ref` targets,
 * and strips JSON Schema keywords unsupported by the Gemini REST API without mutating input.
 */
export function sanitizeGeminiSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const resolveLocalRef = (ref: string): unknown => {
    if (!ref.startsWith("#/")) return undefined;
    const segments = ref
      .slice(2)
      .split("/")
      .map((seg) => seg.replace(/~1/g, "/").replace(/~0/g, "~"));
    let current: unknown = schema;
    for (const seg of segments) {
      if (!current || typeof current !== "object" || Array.isArray(current)) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[seg];
    }
    return current;
  };

  const cloneValue = (value: unknown, activeRefs: Set<string>): unknown => {
    if (Array.isArray(value)) {
      return value.map((item) => cloneValue(item, activeRefs));
    }
    if (!value || typeof value !== "object") {
      return value;
    }

    const input = value as Record<string, unknown>;
    if (typeof input.$ref === "string" && input.$ref.startsWith("#/")) {
      const refKey = input.$ref;
      if (!activeRefs.has(refKey)) {
        const target = resolveLocalRef(refKey);
        if (target && typeof target === "object" && !Array.isArray(target)) {
          const nextRefs = new Set(activeRefs);
          nextRefs.add(refKey);
          const { $ref: _ignored, ...siblings } = input;
          return cloneValue(
            { ...(target as Record<string, unknown>), ...siblings },
            nextRefs,
          );
        }
      }
    }

    const out: Record<string, unknown> = {};

    for (const [key, rawVal] of Object.entries(input)) {
      if (UNSUPPORTED_SCHEMA_KEYS.has(key)) {
        if (key === "const" && out.enum === undefined) {
          out.enum = [rawVal];
        }
        continue;
      }

      if (key === "type" && Array.isArray(rawVal)) {
        const nonNull = rawVal.filter((entry) => entry !== "null");
        if (nonNull.length > 0) {
          out.type = nonNull[0];
        }
        if (rawVal.includes("null")) {
          out.nullable = true;
        }
        continue;
      }

      if (key === "properties" && rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)) {
        const propsOut: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(
          rawVal as Record<string, unknown>,
        )) {
          propsOut[propName] = cloneValue(propSchema, activeRefs);
        }
        out.properties = propsOut;
        continue;
      }

      out[key] = cloneValue(rawVal, activeRefs);
    }

    if (
      Array.isArray(out.required) &&
      out.properties &&
      typeof out.properties === "object"
    ) {
      const propKeys = new Set(Object.keys(out.properties as Record<string, unknown>));
      const filteredRequired = out.required.filter(
        (name): name is string => typeof name === "string" && propKeys.has(name),
      );
      if (filteredRequired.length > 0) {
        out.required = filteredRequired;
      } else {
        delete out.required;
      }
    }

    return out;
  };

  return cloneValue(schema, new Set()) as Record<string, unknown>;
}

function formatToolResponseObject(
  content: string,
  isError?: boolean,
): Record<string, unknown> {
  if (isError) {
    return { error: content };
  }
  const trimmed = content.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to string wrapper
    }
  }
  return { result: content };
}

function buildSystemAndContents(
  messages: UnifiedMessage[],
  systemPrompt?: string,
): { systemText?: string; contents: GeminiContent[] } {
  const systemParts: string[] = [];
  if (systemPrompt?.trim()) {
    systemParts.push(systemPrompt.trim());
  }

  const toolCallIdToName = new Map<string, string>();
  for (const msg of messages) {
    if (msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        if (tc.id && tc.name) {
          toolCallIdToName.set(tc.id, tc.name);
        }
      }
    }
  }

  const contents: GeminiContent[] = [];
  const pushParts = (role: "user" | "model", parts: GeminiPart[]) => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts: [...parts] });
    }
  };

  for (const msg of messages) {
    if (msg.role === "system") {
      const trimmed = msg.content.trim();
      if (trimmed && !systemParts.includes(trimmed)) {
        systemParts.push(trimmed);
      }
      continue;
    }

    if (msg.role === "user") {
      const parts: GeminiPart[] = [];
      if (msg.images && msg.images.length > 0) {
        for (const img of msg.images) {
          const b64 = extractBase64Payload(img);
          if (b64) {
            parts.push({
              inlineData: {
                mimeType: b64.mimeType,
                data: b64.base64,
              },
            });
          } else if (img.url) {
            parts.push({
              fileData: {
                ...(img.mimeType ? { mimeType: img.mimeType } : {}),
                fileUri: img.url,
              },
            });
          }
        }
      }
      if (msg.content || parts.length === 0) {
        parts.push({ text: msg.content });
      }
      pushParts("user", parts);
      continue;
    }

    if (msg.role === "assistant") {
      const parts: GeminiPart[] = [];
      if (msg.content.length > 0) {
        parts.push({ text: msg.content });
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          parts.push({
            functionCall: {
              ...(tc.id ? { id: tc.id } : {}),
              name: tc.name,
              args: tc.arguments ?? {},
            },
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
          });
        }
      }
      if (parts.length === 0) {
        parts.push({ text: "" });
      }
      pushParts("model", parts);
      continue;
    }

    if (msg.role === "tool") {
      const fnName =
        msg.toolName ||
        (msg.toolCallId ? toolCallIdToName.get(msg.toolCallId) : undefined) ||
        "unknown_tool";
      pushParts("user", [
        {
          functionResponse: {
            ...(msg.toolCallId ? { id: msg.toolCallId } : {}),
            name: fnName,
            response: formatToolResponseObject(msg.content, msg.isError),
          },
        },
      ]);
    }
  }

  return {
    systemText: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    contents,
  };
}

function mapFinishReason(
  rawReason: string | undefined,
  hasToolCalls: boolean,
): UnifiedFinishReason {
  if (hasToolCalls) {
    return "tool_calls";
  }
  switch (rawReason) {
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "PROHIBITED_CONTENT":
    case "BLOCKLIST":
    case "SPII":
      return "content_filter";
    case "MALFORMED_FUNCTION_CALL":
    case "UNEXPECTED_TOOL_CALL":
      return "error";
    default:
      return "unknown";
  }
}

function extractUsage(
  meta: GeminiGenerateContentResponse["usageMetadata"],
): TokenUsage | undefined {
  if (!meta) return undefined;
  const inputTokens = meta.promptTokenCount ?? 0;
  const outputTokens = meta.candidatesTokenCount ?? 0;
  const totalTokens =
    meta.totalTokenCount ??
    inputTokens + outputTokens + (meta.thoughtsTokenCount ?? 0);
  const usage: TokenUsage = {
    inputTokens,
    outputTokens,
    totalTokens,
  };
  if (meta.thoughtsTokenCount !== undefined) {
    usage.reasoningTokens = meta.thoughtsTokenCount;
  }
  if (meta.cachedContentTokenCount !== undefined) {
    usage.cachedInputTokens = meta.cachedContentTokenCount;
  }
  return usage;
}

function resolveGeminiEndpoint(profile: ModelProfile, stream = false): string {
  const cleanModel = profile.modelId.trim().replace(/^models\//i, "");
  const encodedModel = encodeURIComponent(cleanModel);
  const action = stream ? "streamGenerateContent" : "generateContent";
  const defaultPath = `/v1beta/models/${encodedModel}:${action}`;
  const customEndpoint = profile.endpointPath
    ? profile.endpointPath.replace(/\{model\}/g, encodedModel)
    : undefined;
  const baseJoined = joinEndpointUrl(
    profile.baseUrl,
    customEndpoint,
    defaultPath,
    "gemini",
  );
  if (stream && !baseJoined.includes("alt=sse")) {
    return `${baseJoined}${baseJoined.includes("?") ? "&" : "?"}alt=sse`;
  }
  return baseJoined;
}

export async function invokeGemini(
  profile: ModelProfile,
  apiKey: string | undefined,
  request: UnifiedRequest,
  signal?: AbortSignal,
): Promise<UnifiedResponse> {
  const hasNonStreamCustomPath = Boolean(
    profile.endpointPath && !profile.endpointPath.includes("streamGenerateContent"),
  );
  const wantStream = request.stream !== false && !hasNonStreamCustomPath;
  const url = resolveGeminiEndpoint(profile, wantStream);

  const systemPrompt =
    request.systemPrompt !== undefined ? request.systemPrompt : profile.systemPrompt;
  const { systemText, contents } = buildSystemAndContents(
    request.messages,
    systemPrompt,
  );

  const payload: Record<string, unknown> = {
    contents,
  };

  if (systemText) {
    payload.systemInstruction = {
      parts: [{ text: systemText }],
    };
  }

  if (request.tools && request.tools.length > 0) {
    payload.tools = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: sanitizeGeminiSchema(tool.parameters),
        })),
      },
    ];

    if (request.toolChoice !== undefined) {
      if (request.toolChoice === "auto") {
        payload.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
      } else if (request.toolChoice === "none") {
        payload.toolConfig = { functionCallingConfig: { mode: "NONE" } };
      } else if (request.toolChoice === "required") {
        payload.toolConfig = { functionCallingConfig: { mode: "ANY" } };
      } else {
        payload.toolConfig = {
          functionCallingConfig: {
            mode: "ANY",
            allowedFunctionNames: [request.toolChoice.name],
          },
        };
      }
    }
  }

  const generationConfig: Record<string, unknown> = {};
  const temperature = request.temperature ?? profile.temperature;
  if (temperature !== undefined) {
    generationConfig.temperature = temperature;
  }

  const maxTokens = request.maxTokens ?? profile.maxTokens;
  if (maxTokens !== undefined) {
    generationConfig.maxOutputTokens = maxTokens;
  }

  const reasoningEffort = (
    request.reasoningEffort ?? profile.reasoningEffort
  )?.trim().toLowerCase();
  if (reasoningEffort) {
    const budget = GEMINI_THINKING_BUDGET_MAP[reasoningEffort] ?? 4096;
    const isGemini25Pro = /gemini-2\.5-pro/i.test(profile.modelId);
    if (budget === 0) {
      // Gemini 2.5 Pro rejects thinkingBudget: 0 with HTTP 400; omit thinkingConfig instead.
      if (!isGemini25Pro) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }
    } else {
      generationConfig.thinkingConfig = {
        thinkingBudget: budget,
        includeThoughts: true,
      };
    }
  }

  if (Object.keys(generationConfig).length > 0) {
    payload.generationConfig = generationConfig;
  }

  const merged = mergeHeaders(
    { "Content-Type": "application/json" },
    profile.headers,
  );

  if (
    apiKey &&
    !hasHeader(merged, "x-goog-api-key") &&
    !hasHeader(merged, "authorization")
  ) {
    if (/^Bearer\s+/i.test(apiKey)) {
      merged["Authorization"] = apiKey;
    } else if (/^ya29\./.test(apiKey)) {
      merged["Authorization"] = `Bearer ${apiKey}`;
    } else {
      merged["x-goog-api-key"] = apiKey;
    }
  }

  const startMs = Date.now();
  const timeoutMs = request.timeoutMs ?? profile.timeoutMs;
  const result = await postJsonOrSse<GeminiGenerateContentResponse>(url, payload, {
    provider: "gemini",
    headers: merged,
    apiKey,
    timeoutMs,
    idleTimeoutMs: timeoutMs,
    signal,
  });

  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: UnifiedToolCall[] = [];

  let partCounter = 0;

  const absorbParts = (parts: GeminiPart[]) => {
    parts.forEach((part) => {
      const partIdx = partCounter++;
      if (part.thought === true && typeof part.text === "string") {
        reasoningParts.push(part.text);
        request.onDelta?.({ reasoning: part.text });
      } else if (typeof part.thought === "string" && part.thought.length > 0) {
        reasoningParts.push(part.thought);
        request.onDelta?.({ reasoning: part.thought });
      } else if (typeof part.text === "string") {
        textParts.push(part.text);
        request.onDelta?.({ text: part.text });
      }

      if (part.functionCall?.name) {
        toolCalls.push({
          id: part.functionCall.id || `gemini_call_${partIdx}`,
          name: part.functionCall.name,
          arguments:
            part.functionCall.args &&
            typeof part.functionCall.args === "object" &&
            !Array.isArray(part.functionCall.args)
              ? part.functionCall.args
              : {},
          ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
        });
      }
    });
  };

  if (result.mode === "sse") {
    let rawFinishReason: string | undefined;
    let usage: TokenUsage | undefined;
    let responseId: string | undefined;
    let modelVersion: string | undefined;

    for await (const ev of result.stream) {
      const trimmed = ev.data.trim();
      if (!trimmed || trimmed === "[DONE]") continue;
      let chunk: GeminiGenerateContentResponse & {
        error?: { message?: string; code?: number; status?: string } | string;
      };
      try {
        chunk = JSON.parse(trimmed) as GeminiGenerateContentResponse & {
          error?: { message?: string; code?: number; status?: string } | string;
        };
      } catch {
        continue;
      }
      if (chunk.error) {
        const errMsg =
          typeof chunk.error === "string"
            ? chunk.error
            : chunk.error.message || JSON.stringify(chunk.error);
        throw new ProtocolError(`gemini stream error: ${errMsg}`, {
          provider: "gemini",
          retryable: true,
          code: "STREAM_ERROR",
          secrets: [apiKey],
        });
      }
      if (chunk.responseId) responseId = chunk.responseId;
      if (chunk.modelVersion) modelVersion = chunk.modelVersion;
      if (chunk.usageMetadata) usage = extractUsage(chunk.usageMetadata);
      const candidate = chunk.candidates?.[0];
      if (candidate?.finishReason) rawFinishReason = candidate.finishReason;
      if (candidate?.content?.parts) {
        absorbParts(candidate.content.parts);
      }
    }

    const reasoning =
      reasoningParts.length > 0 ? reasoningParts.join("") : undefined;
    return {
      text: textParts.join(""),
      ...(reasoning !== undefined ? { reasoning } : {}),
      toolCalls,
      finishReason: mapFinishReason(rawFinishReason, toolCalls.length > 0),
      usage,
      responseId,
      rawFinishReason,
      model: modelVersion ?? profile.modelId,
      latencyMs: Date.now() - startMs,
      streamed: true,
    };
  }

  const { data, latencyMs } = result;
  const candidate = data.candidates?.[0];
  absorbParts(candidate?.content?.parts ?? []);

  const reasoning =
    reasoningParts.length > 0 ? reasoningParts.join("\n") : undefined;

  return {
    text: textParts.join(""),
    ...(reasoning !== undefined ? { reasoning } : {}),
    toolCalls,
    finishReason: mapFinishReason(candidate?.finishReason, toolCalls.length > 0),
    usage: extractUsage(data.usageMetadata),
    responseId: data.responseId,
    rawFinishReason: candidate?.finishReason,
    model: data.modelVersion ?? profile.modelId,
    latencyMs,
  };
}
