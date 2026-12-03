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
  parseToolArguments,
  postJsonOrSse,
} from "./http.js";
import { toImageDataUriOrUrl } from "./images.js";

const OPENAI_DEFAULT_PATH = "/v1/chat/completions";
const MAX_COMPLETION_TOKENS_MODEL_RE =
  /(?:^|\/)(?:o[134](?:[-.]|$)|gpt-5(?:[-.]|$))/i;

interface OpenAiEndpointQuirks {
  noStreamOptions?: boolean;
  noTemperature?: boolean;
  useMaxCompletionTokens?: boolean;
  useMaxTokens?: boolean;
  noReasoningEffort?: boolean;
  noReasoningContent?: boolean;
}

const MAX_QUIRKS_CACHE_ENTRIES = 512;
const endpointQuirksCache = new Map<string, OpenAiEndpointQuirks>();

export function clearOpenAiQuirksCache(): void {
  endpointQuirksCache.clear();
}

function getQuirksKey(profile: Pick<ModelProfile, "baseUrl" | "modelId">): string {
  return `${profile.baseUrl.trim().replace(/\/+$/, "").toLowerCase()}|${profile.modelId.trim().toLowerCase()}`;
}

function saveQuirks(key: string, quirks: OpenAiEndpointQuirks): void {
  if (!endpointQuirksCache.has(key) && endpointQuirksCache.size >= MAX_QUIRKS_CACHE_ENTRIES) {
    const oldest = endpointQuirksCache.keys().next().value;
    if (oldest !== undefined) endpointQuirksCache.delete(oldest);
  }
  endpointQuirksCache.set(key, quirks);
}

interface OpenAiChatMessagePayload {
  role: "system" | "user" | "assistant" | "tool";
  content: string | Array<Record<string, unknown>> | null;
  reasoning_content?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: {
      name: string;
      arguments: string;
    };
  }>;
  tool_call_id?: string;
  name?: string;
}

interface OpenAiStreamChunk {
  id?: string;
  model?: string;
  choices?: Array<{
    index?: number;
    finish_reason?: string | null;
    delta?: {
      role?: string;
      content?: string | Array<{ type?: string; text?: string }> | null;
      reasoning_content?: string | null;
      reasoning?: string | Array<{ text?: string; summary?: string }> | null;
      thinking?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
      function_call?: {
        name?: string;
        arguments?: string;
      };
    };
  }>;
  usage?: OpenAiChatResponse["usage"];
  error?: { message?: string; type?: string; code?: string } | string;
}

interface OpenAiChatResponse {
  id?: string;
  model?: string;
  choices?: Array<{
    index?: number;
    finish_reason?: string | null;
    message?: {
      role?: string;
      content?: string | Array<{ type?: string; text?: string }> | null;
      reasoning_content?: string | null;
      reasoning?: string | Array<{ text?: string; summary?: string }> | null;
      thinking?: string | null;
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string | Record<string, unknown>;
        };
      }>;
      function_call?: {
        name?: string;
        arguments?: string | Record<string, unknown>;
      };
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
}

function isOfficialOpenAiHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "api.openai.com" || host.endsWith(".openai.com");
  } catch {
    return false;
  }
}

function shouldUseMaxCompletionTokens(
  profile: ModelProfile,
  quirks?: OpenAiEndpointQuirks,
): boolean {
  if (quirks?.useMaxTokens) return false;
  if (quirks?.useMaxCompletionTokens) return true;
  return MAX_COMPLETION_TOKENS_MODEL_RE.test(profile.modelId.trim());
}

function mapMessages(
  messages: UnifiedMessage[],
  systemPrompt?: string,
  includeReasoningContent = true,
): OpenAiChatMessagePayload[] {
  const out: OpenAiChatMessagePayload[] = [];
  const trimmedSystem = systemPrompt?.trim();

  if (trimmedSystem) {
    const firstIsSameSystem =
      messages.length > 0 &&
      messages[0].role === "system" &&
      messages[0].content.trim() === trimmedSystem;
    if (!firstIsSameSystem) {
      out.push({ role: "system", content: trimmedSystem });
    }
  }

  for (const msg of messages) {
    if (msg.role === "system") {
      out.push({ role: "system", content: msg.content });
    } else if (msg.role === "user") {
      if (msg.images && msg.images.length > 0) {
        const parts: Array<Record<string, unknown>> = [];
        if (msg.content) {
          parts.push({ type: "text", text: msg.content });
        }
        for (const img of msg.images) {
          const url = toImageDataUriOrUrl(img);
          if (url) {
            parts.push({ type: "image_url", image_url: { url } });
          }
        }
        out.push({ role: "user", content: parts });
      } else {
        out.push({ role: "user", content: msg.content });
      }
    } else if (msg.role === "assistant") {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const assistantPayload: OpenAiChatMessagePayload = {
          role: "assistant",
          content: msg.content.length > 0 ? msg.content : null,
          tool_calls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments:
                tc.rawArguments !== undefined
                  ? tc.rawArguments
                  : JSON.stringify(tc.arguments ?? {}),
            },
          })),
        };
        if (includeReasoningContent && msg.reasoning && msg.reasoning.length > 0) {
          assistantPayload.reasoning_content = msg.reasoning;
        }
        out.push(assistantPayload);
      } else {
        out.push({ role: "assistant", content: msg.content });
      }
    } else if (msg.role === "tool") {
      const payload: OpenAiChatMessagePayload = {
        role: "tool",
        tool_call_id: msg.toolCallId ?? "",
        content: msg.content,
      };
      if (msg.toolName) {
        payload.name = msg.toolName;
      }
      out.push(payload);
    }
  }

  return out;
}

function extractTextContent(
  content: string | Array<{ type?: string; text?: string }> | null | undefined,
): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("");
  }
  return "";
}

function extractReasoning(
  message: NonNullable<NonNullable<OpenAiChatResponse["choices"]>[number]["message"]> | undefined,
): string | undefined {
  if (!message) return undefined;
  const candidate = message.reasoning_content ?? message.reasoning ?? message.thinking;
  if (typeof candidate === "string") {
    return candidate.length > 0 ? candidate : undefined;
  }
  if (Array.isArray(candidate)) {
    const joined = candidate
      .map((item) => item?.text ?? item?.summary ?? "")
      .filter(Boolean)
      .join("\n");
    return joined.length > 0 ? joined : undefined;
  }
  return undefined;
}

function mapFinishReason(
  rawReason: string | null | undefined,
  hasToolCalls: boolean,
): UnifiedFinishReason {
  if (rawReason === "tool_calls" || rawReason === "function_call") {
    return "tool_calls";
  }
  if (hasToolCalls) {
    return "tool_calls";
  }
  switch (rawReason) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    default:
      return "unknown";
  }
}

function extractUsage(raw: OpenAiChatResponse["usage"]): TokenUsage | undefined {
  if (!raw) return undefined;
  const inputTokens = raw.prompt_tokens ?? 0;
  const outputTokens = raw.completion_tokens ?? 0;
  const totalTokens = raw.total_tokens ?? inputTokens + outputTokens;
  const usage: TokenUsage = {
    inputTokens,
    outputTokens,
    totalTokens,
  };
  if (raw.completion_tokens_details?.reasoning_tokens !== undefined) {
    usage.reasoningTokens = raw.completion_tokens_details.reasoning_tokens;
  }
  if (raw.prompt_tokens_details?.cached_tokens !== undefined) {
    usage.cachedInputTokens = raw.prompt_tokens_details.cached_tokens;
  }
  return usage;
}

export async function invokeOpenAi(
  profile: ModelProfile,
  apiKey: string | undefined,
  request: UnifiedRequest,
  signal?: AbortSignal,
): Promise<UnifiedResponse> {
  const url = joinEndpointUrl(
    profile.baseUrl,
    profile.endpointPath,
    OPENAI_DEFAULT_PATH,
    "openai",
  );

  const systemPrompt =
    request.systemPrompt !== undefined ? request.systemPrompt : profile.systemPrompt;

  const quirksKey = getQuirksKey(profile);
  const quirks: OpenAiEndpointQuirks = {
    ...(endpointQuirksCache.get(quirksKey) ?? {}),
  };

  let includeReasoningContent =
    !isOfficialOpenAiHost(profile.baseUrl) && !quirks.noReasoningContent;
  const payload: Record<string, unknown> = {
    model: profile.modelId,
    messages: mapMessages(request.messages, systemPrompt, includeReasoningContent),
  };

  if (request.tools && request.tools.length > 0) {
    payload.tools = request.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));

    if (request.toolChoice !== undefined) {
      if (typeof request.toolChoice === "string") {
        payload.tool_choice = request.toolChoice;
      } else {
        payload.tool_choice = {
          type: "function",
          function: { name: request.toolChoice.name },
        };
      }
    }
  }

  const temperature = request.temperature ?? profile.temperature;
  if (temperature !== undefined && !quirks.noTemperature) {
    payload.temperature = temperature;
  }

  const maxTokens = request.maxTokens ?? profile.maxTokens;
  if (maxTokens !== undefined) {
    if (shouldUseMaxCompletionTokens(profile, quirks)) {
      payload.max_completion_tokens = maxTokens;
    } else {
      payload.max_tokens = maxTokens;
    }
  }

  const reasoningEffort = request.reasoningEffort ?? profile.reasoningEffort;
  if (
    reasoningEffort !== undefined &&
    reasoningEffort !== "" &&
    !quirks.noReasoningEffort
  ) {
    payload.reasoning_effort = reasoningEffort;
  }

  const wantStream = request.stream !== false;
  if (wantStream) {
    payload.stream = true;
    if (!quirks.noStreamOptions) {
      payload.stream_options = { include_usage: true };
    }
  }

  const baseHeaders: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const merged = mergeHeaders(baseHeaders, profile.headers);
  if (apiKey && !hasHeader(merged, "authorization")) {
    merged["Authorization"] = /^Bearer\s+/i.test(apiKey)
      ? apiKey
      : `Bearer ${apiKey}`;
  }

  const startMs = Date.now();
  const timeoutMs = request.timeoutMs ?? profile.timeoutMs;
  const maxCompatRetries = 2;
  let result;
  for (let compatAttempt = 0; ; compatAttempt++) {
    try {
      result = await postJsonOrSse<OpenAiChatResponse>(url, payload, {
        provider: "openai",
        headers: merged,
        apiKey,
        timeoutMs,
        idleTimeoutMs: timeoutMs,
        signal,
      });
      break;
    } catch (err) {
      if (
        compatAttempt >= maxCompatRetries ||
        !(err instanceof ProtocolError) ||
        err.status !== 400
      ) {
        throw err;
      }

      const errText = `${err.message} ${err.snippet ?? ""}`;
      let mutated = false;

      if ("stream_options" in payload && /stream_options/i.test(errText)) {
        delete payload.stream_options;
        quirks.noStreamOptions = true;
        mutated = true;
      }
      if ("temperature" in payload && /\btemperature\b/i.test(errText)) {
        delete payload.temperature;
        quirks.noTemperature = true;
        mutated = true;
      }
      if (
        "max_tokens" in payload &&
        (/max_completion_tokens/i.test(errText) ||
          (/\bmax_tokens\b/i.test(errText) &&
            /unsupported|not supported|invalid|deprecated|use\s+['"`]?max_completion_tokens/i.test(
              errText,
            )))
      ) {
        payload.max_completion_tokens = payload.max_tokens;
        delete payload.max_tokens;
        quirks.useMaxCompletionTokens = true;
        quirks.useMaxTokens = false;
        mutated = true;
      } else if (
        "max_completion_tokens" in payload &&
        /max_completion_tokens/i.test(errText)
      ) {
        payload.max_tokens = payload.max_completion_tokens;
        delete payload.max_completion_tokens;
        quirks.useMaxTokens = true;
        quirks.useMaxCompletionTokens = false;
        mutated = true;
      }
      if (
        "reasoning_effort" in payload &&
        /reasoning_effort/i.test(errText)
      ) {
        delete payload.reasoning_effort;
        quirks.noReasoningEffort = true;
        mutated = true;
      }
      if (includeReasoningContent && /reasoning_content/i.test(errText)) {
        includeReasoningContent = false;
        quirks.noReasoningContent = true;
        payload.messages = mapMessages(request.messages, systemPrompt, false);
        mutated = true;
      }

      if (!mutated) {
        throw err;
      }
      saveQuirks(quirksKey, quirks);
    }
  }

  if (result.mode === "sse") {
    const textParts: string[] = [];
    const reasoningParts: string[] = [];
    const toolAcc = new Map<
      number,
      { id: string; name: string; rawArguments: string }
    >();
    let lastToolIndex: number | undefined;
    let fnCallName = "";
    let fnCallArgs = "";
    let rawFinishReason: string | undefined;
    let responseId: string | undefined;
    let modelName: string | undefined;
    let usage: TokenUsage | undefined;

    for await (const ev of result.stream) {
      const trimmed = ev.data.trim();
      if (!trimmed || trimmed === "[DONE]") continue;
      let chunk: OpenAiStreamChunk;
      try {
        chunk = JSON.parse(trimmed) as OpenAiStreamChunk;
      } catch {
        continue;
      }

      if (chunk.error) {
        const errMsg =
          typeof chunk.error === "string"
            ? chunk.error
            : chunk.error.message || JSON.stringify(chunk.error);
        throw new ProtocolError(`openai stream error: ${errMsg}`, {
          provider: "openai",
          retryable: true,
          code: "STREAM_ERROR",
          secrets: [apiKey],
        });
      }

      if (chunk.id) responseId = chunk.id;
      if (chunk.model) modelName = chunk.model;
      if (chunk.usage) usage = extractUsage(chunk.usage);

      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) {
        rawFinishReason = choice.finish_reason;
      }
      const delta = choice.delta;
      if (!delta) continue;

      const deltaText = extractTextContent(delta.content);
      const deltaReasoning = extractReasoning(delta);
      if (deltaText) textParts.push(deltaText);
      if (deltaReasoning) reasoningParts.push(deltaReasoning);
      if (deltaText || deltaReasoning) {
        request.onDelta?.({
          ...(deltaText ? { text: deltaText } : {}),
          ...(deltaReasoning ? { reasoning: deltaReasoning } : {}),
        });
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          let idx: number;
          if (typeof tc.index === "number") {
            idx = tc.index;
          } else if (tc.id) {
            const matched = Array.from(toolAcc.entries()).find(
              ([, entry]) => entry.id === tc.id,
            );
            idx = matched ? matched[0] : toolAcc.size;
          } else if (lastToolIndex !== undefined) {
            idx = lastToolIndex;
          } else {
            idx = toolAcc.size;
          }
          lastToolIndex = idx;
          const existing = toolAcc.get(idx) ?? {
            id: tc.id || `call_${idx}`,
            name: "",
            rawArguments: "",
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (typeof tc.function?.arguments === "string") {
            existing.rawArguments += tc.function.arguments;
          }
          toolAcc.set(idx, existing);
        }
      } else if (delta.function_call) {
        if (delta.function_call.name) fnCallName += delta.function_call.name;
        if (typeof delta.function_call.arguments === "string") {
          fnCallArgs += delta.function_call.arguments;
        }
      }
    }

    const toolCalls: UnifiedToolCall[] = [];
    if (toolAcc.size > 0) {
      for (const [idx, entry] of Array.from(toolAcc.entries()).sort((a, b) => a[0] - b[0])) {
        if (!entry.name) continue;
        const { args, rawArguments } = parseToolArguments(entry.rawArguments);
        toolCalls.push({
          id: entry.id || `call_${idx}`,
          name: entry.name,
          arguments: args,
          ...(rawArguments !== undefined ? { rawArguments } : {}),
        });
      }
    } else if (fnCallName) {
      const { args, rawArguments } = parseToolArguments(fnCallArgs);
      toolCalls.push({
        id: "call_0",
        name: fnCallName,
        arguments: args,
        ...(rawArguments !== undefined ? { rawArguments } : {}),
      });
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
      model: modelName ?? profile.modelId,
      latencyMs: Date.now() - startMs,
      streamed: true,
    };
  }

  const { data, latencyMs } = result;
  const choice = data.choices?.[0];
  const message = choice?.message;
  const text = extractTextContent(message?.content);
  const reasoning = extractReasoning(message);

  const toolCalls: UnifiedToolCall[] = [];
  if (Array.isArray(message?.tool_calls)) {
    message.tool_calls.forEach((tc, index) => {
      const fnName = tc.function?.name;
      if (!fnName) return;
      const { args, rawArguments } = parseToolArguments(tc.function?.arguments);
      toolCalls.push({
        id: tc.id || `call_${index}`,
        name: fnName,
        arguments: args,
        ...(rawArguments !== undefined ? { rawArguments } : {}),
      });
    });
  } else if (message?.function_call?.name) {
    const { args, rawArguments } = parseToolArguments(
      message.function_call.arguments,
    );
    toolCalls.push({
      id: "call_0",
      name: message.function_call.name,
      arguments: args,
      ...(rawArguments !== undefined ? { rawArguments } : {}),
    });
  }

  return {
    text,
    ...(reasoning !== undefined ? { reasoning } : {}),
    toolCalls,
    finishReason: mapFinishReason(choice?.finish_reason, toolCalls.length > 0),
    usage: extractUsage(data.usage),
    responseId: data.id,
    rawFinishReason: choice?.finish_reason ?? undefined,
    model: data.model ?? profile.modelId,
    latencyMs,
  };
}
