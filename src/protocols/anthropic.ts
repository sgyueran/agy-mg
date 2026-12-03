import type {
  ModelProfile,
  TokenUsage,
  UnifiedFinishReason,
  UnifiedMessage,
  UnifiedRequest,
  UnifiedResponse,
  UnifiedThinkingBlock,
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
import { extractBase64Payload } from "./images.js";

const ANTHROPIC_DEFAULT_PATH = "/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;
const MAX_AUTO_THINKING_TOKENS = 32_768;
const MIN_THINKING_OUTPUT_HEADROOM = 1024;

const THINKING_BUDGET_MAP: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 16_384,
  max: 32_768,
};

interface AnthropicCacheControl {
  type: "ephemeral";
}

type AnthropicContentBlock =
  | { type: "text"; text: string; cache_control?: AnthropicCacheControl }
  | {
      type: "image";
      source:
        | { type: "base64"; media_type: string; data: string }
        | { type: "url"; url: string };
      cache_control?: AnthropicCacheControl;
    }
  | { type: "thinking"; thinking: string; signature?: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string;
      is_error?: boolean;
      cache_control?: AnthropicCacheControl;
    };

interface AnthropicMessagePayload {
  role: "user" | "assistant";
  content: AnthropicContentBlock[];
}

interface AnthropicResponseBlock {
  type?: string;
  text?: string;
  thinking?: string;
  signature?: string;
  data?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

interface AnthropicResponse {
  id?: string;
  model?: string;
  role?: string;
  content?: AnthropicResponseBlock[];
  stop_reason?: string | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

function buildSystemAndMessages(
  messages: UnifiedMessage[],
  systemPrompt?: string,
  thinkingEnabled = false,
): { system?: string; anthropicMessages: AnthropicMessagePayload[] } {
  const systemParts: string[] = [];
  if (systemPrompt?.trim()) {
    systemParts.push(systemPrompt.trim());
  }

  const anthropicMessages: AnthropicMessagePayload[] = [];

  const pushBlocks = (
    role: "user" | "assistant",
    blocks: AnthropicContentBlock[],
  ) => {
    if (blocks.length === 0) return;
    const prev = anthropicMessages[anthropicMessages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      anthropicMessages.push({ role, content: [...blocks] });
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
      const blocks: AnthropicContentBlock[] = [];
      if (msg.images && msg.images.length > 0) {
        for (const img of msg.images) {
          const b64 = extractBase64Payload(img);
          if (b64) {
            blocks.push({
              type: "image",
              source: {
                type: "base64",
                media_type: b64.mimeType,
                data: b64.base64,
              },
            });
          } else if (img.url) {
            blocks.push({
              type: "image",
              source: { type: "url", url: img.url },
            });
          }
        }
      }
      if (msg.content || blocks.length === 0) {
        blocks.push({ type: "text", text: msg.content });
      }
      pushBlocks("user", blocks);
      continue;
    }

    if (msg.role === "assistant") {
      const blocks: AnthropicContentBlock[] = [];
      if (thinkingEnabled && msg.thinkingBlocks && msg.thinkingBlocks.length > 0) {
        for (const tb of msg.thinkingBlocks) {
          if (
            tb.type === "redacted_thinking" &&
            typeof tb.data === "string" &&
            tb.data.length > 0
          ) {
            blocks.push({ type: "redacted_thinking", data: tb.data });
          } else if (
            tb.type === "thinking" &&
            typeof tb.thinking === "string" &&
            typeof tb.signature === "string" &&
            tb.signature.trim().length > 0
          ) {
            blocks.push({
              type: "thinking",
              thinking: tb.thinking,
              signature: tb.signature,
            });
          }
        }
      }
      if (msg.content.length > 0) {
        blocks.push({ type: "text", text: msg.content });
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: tc.arguments ?? {},
          });
        }
      }
      if (blocks.length === 0) {
        blocks.push({ type: "text", text: "" });
      }
      pushBlocks("assistant", blocks);
      continue;
    }

    if (msg.role === "tool") {
      const block: AnthropicContentBlock = {
        type: "tool_result",
        tool_use_id: msg.toolCallId ?? "",
        content: msg.content,
        ...(msg.isError ? { is_error: true } : {}),
      };
      pushBlocks("user", [block]);
    }
  }

  return {
    system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    anthropicMessages,
  };
}

function mapFinishReason(
  stopReason: string | null | undefined,
  hasToolCalls: boolean,
): UnifiedFinishReason {
  if (stopReason === "tool_use" || hasToolCalls) {
    return "tool_calls";
  }
  switch (stopReason) {
    case "end_turn":
    case "stop_sequence":
    case "pause_turn":
      return "stop";
    case "max_tokens":
      return "length";
    case "refusal":
      return "content_filter";
    default:
      return "unknown";
  }
}

function extractUsage(
  raw: AnthropicResponse["usage"],
): TokenUsage | undefined {
  if (!raw) return undefined;
  const uncachedInput = raw.input_tokens ?? 0;
  const cacheRead = raw.cache_read_input_tokens;
  const cacheCreation = raw.cache_creation_input_tokens;
  const inputTokens = uncachedInput + (cacheRead ?? 0) + (cacheCreation ?? 0);
  const outputTokens = raw.output_tokens ?? 0;
  const usage: TokenUsage = {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
  if (cacheRead !== undefined) {
    usage.cachedInputTokens = cacheRead;
  }
  if (cacheCreation !== undefined) {
    usage.cacheCreationInputTokens = cacheCreation;
  }
  return usage;
}

export async function invokeAnthropic(
  profile: ModelProfile,
  apiKey: string | undefined,
  request: UnifiedRequest,
  signal?: AbortSignal,
): Promise<UnifiedResponse> {
  const url = joinEndpointUrl(
    profile.baseUrl,
    profile.endpointPath,
    ANTHROPIC_DEFAULT_PATH,
    "anthropic",
  );

  const explicitMaxTokens = request.maxTokens ?? profile.maxTokens;
  let maxTokens = explicitMaxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS;

  const reasoningEffort = (
    request.reasoningEffort ?? profile.reasoningEffort
  )?.trim().toLowerCase();

  let thinkingEnabled = false;
  let thinkingConfig: { type: "enabled"; budget_tokens: number } | undefined;
  if (reasoningEffort && reasoningEffort !== "none") {
    const desiredBudget = THINKING_BUDGET_MAP[reasoningEffort] ?? 4096;
    const maxTokensCap = Math.max(
      MAX_AUTO_THINKING_TOKENS,
      explicitMaxTokens ?? 0,
    );
    const budgetTokens = Math.max(
      1024,
      Math.min(desiredBudget, maxTokensCap - MIN_THINKING_OUTPUT_HEADROOM),
    );
    if (maxTokens <= budgetTokens) {
      maxTokens = Math.min(
        maxTokensCap,
        budgetTokens + MIN_THINKING_OUTPUT_HEADROOM,
      );
    }
    thinkingConfig = {
      type: "enabled",
      budget_tokens: budgetTokens,
    };
    thinkingEnabled = true;
  }

  const systemPrompt =
    request.systemPrompt !== undefined ? request.systemPrompt : profile.systemPrompt;
  const { system, anthropicMessages } = buildSystemAndMessages(
    request.messages,
    systemPrompt,
    thinkingEnabled,
  );

  const payload: Record<string, unknown> = {
    model: profile.modelId,
    max_tokens: maxTokens,
    messages: anthropicMessages,
  };

  const enablePromptCache = request.enablePromptCache !== false;

  if (system) {
    payload.system = enablePromptCache
      ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }]
      : system;
  }

  if (request.tools && request.tools.length > 0) {
    const mappedTools: Array<Record<string, unknown>> = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema:
        tool.parameters && typeof tool.parameters === "object"
          ? { type: "object", ...tool.parameters }
          : { type: "object", properties: {} },
    }));
    if (enablePromptCache && mappedTools.length > 0) {
      mappedTools[mappedTools.length - 1]!.cache_control = { type: "ephemeral" };
    }
    payload.tools = mappedTools;

    if (request.toolChoice !== undefined) {
      if (request.toolChoice === "auto") {
        payload.tool_choice = { type: "auto" };
      } else if (request.toolChoice === "required") {
        payload.tool_choice = { type: "any" };
      } else if (request.toolChoice === "none") {
        payload.tool_choice = { type: "none" };
      } else {
        payload.tool_choice = { type: "tool", name: request.toolChoice.name };
      }
    }
  }

  // Sliding ephemeral cache breakpoint on the latest user/tool turn for multi-step agent loops
  if (enablePromptCache && anthropicMessages.length > 0) {
    for (let i = anthropicMessages.length - 1; i >= 0; i--) {
      const m = anthropicMessages[i]!;
      if (m.role === "user" && m.content.length > 0) {
        const lastBlock = m.content[m.content.length - 1]!;
        if (
          lastBlock.type === "text" ||
          lastBlock.type === "tool_result" ||
          lastBlock.type === "image"
        ) {
          lastBlock.cache_control = { type: "ephemeral" };
        }
        break;
      }
    }
  }

  if (thinkingConfig) {
    payload.thinking = thinkingConfig;
  }

  const temperature = request.temperature ?? profile.temperature;
  if (temperature !== undefined && !thinkingEnabled) {
    payload.temperature = temperature;
  }

  const wantStream = request.stream !== false;
  if (wantStream) {
    payload.stream = true;
  }

  const merged = mergeHeaders(
    {
      "content-type": "application/json",
      "anthropic-version": ANTHROPIC_VERSION,
    },
    profile.headers,
  );

  if (
    apiKey &&
    !hasHeader(merged, "x-api-key") &&
    !hasHeader(merged, "authorization")
  ) {
    if (/^Bearer\s+/i.test(apiKey)) {
      merged["authorization"] = apiKey;
    } else {
      merged["x-api-key"] = apiKey;
    }
  }

  const startMs = Date.now();
  const timeoutMs = request.timeoutMs ?? profile.timeoutMs;
  const result = await postJsonOrSse<AnthropicResponse>(url, payload, {
    provider: "anthropic",
    headers: merged,
    apiKey,
    timeoutMs,
    idleTimeoutMs: timeoutMs,
    signal,
  });

  if (result.mode === "sse") {
    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    const thinkingBlocks: UnifiedThinkingBlock[] = [];
    const toolCalls: UnifiedToolCall[] = [];
    const activeBlocks = new Map<
      number,
      {
        type: string;
        id?: string;
        name?: string;
        text: string;
        thinking: string;
        signature: string;
        data?: string;
        inputJson: string;
        inputObj?: Record<string, unknown>;
      }
    >();

    let responseId: string | undefined;
    let modelName: string | undefined;
    let stopReason: string | undefined;
    let uncachedInputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens: number | undefined;
    let cacheCreationInputTokens: number | undefined;
    let sawUsage = false;

    for await (const ev of result.stream) {
      const trimmed = ev.data.trim();
      if (!trimmed || trimmed === "[DONE]") continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      const evType =
        (typeof parsed.type === "string" ? parsed.type : undefined) ?? ev.event ?? "";

      if (evType === "error" || parsed.error) {
        const rawErr = parsed.error as { message?: string; type?: string } | string | undefined;
        const errMsg =
          typeof rawErr === "string"
            ? rawErr
            : rawErr?.message || JSON.stringify(rawErr ?? parsed);
        throw new ProtocolError(`anthropic stream error: ${errMsg}`, {
          provider: "anthropic",
          retryable: true,
          code: "STREAM_ERROR",
          secrets: [apiKey],
        });
      }

      if (evType === "message_start") {
        const msg = parsed.message as AnthropicResponse | undefined;
        if (msg?.id) responseId = msg.id;
        if (msg?.model) modelName = msg.model;
        if (msg?.usage) {
          sawUsage = true;
          if (msg.usage.input_tokens !== undefined) {
            uncachedInputTokens = msg.usage.input_tokens;
          }
          if (msg.usage.output_tokens !== undefined) {
            outputTokens = msg.usage.output_tokens;
          }
          if (msg.usage.cache_read_input_tokens !== undefined) {
            cachedInputTokens = msg.usage.cache_read_input_tokens;
          }
          if (msg.usage.cache_creation_input_tokens !== undefined) {
            cacheCreationInputTokens = msg.usage.cache_creation_input_tokens;
          }
        }
      } else if (evType === "content_block_start") {
        const idx = typeof parsed.index === "number" ? parsed.index : activeBlocks.size;
        const cb = parsed.content_block as AnthropicResponseBlock | undefined;
        activeBlocks.set(idx, {
          type: cb?.type ?? "text",
          id: cb?.id,
          name: cb?.name,
          text: typeof cb?.text === "string" ? cb.text : "",
          thinking: typeof cb?.thinking === "string" ? cb.thinking : "",
          signature: typeof cb?.signature === "string" ? cb.signature : "",
          data: typeof cb?.data === "string" ? cb.data : undefined,
          inputJson: "",
          inputObj:
            cb?.input && typeof cb.input === "object" && !Array.isArray(cb.input)
              ? cb.input
              : undefined,
        });
      } else if (evType === "content_block_delta") {
        const idx = typeof parsed.index === "number" ? parsed.index : 0;
        const block = activeBlocks.get(idx);
        const delta = parsed.delta as Record<string, unknown> | undefined;
        if (!block || !delta) continue;
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          block.text += delta.text;
          request.onDelta?.({ text: delta.text });
        } else if (
          delta.type === "thinking_delta" &&
          typeof delta.thinking === "string"
        ) {
          block.thinking += delta.thinking;
          request.onDelta?.({ reasoning: delta.thinking });
        } else if (
          delta.type === "signature_delta" &&
          typeof delta.signature === "string"
        ) {
          block.signature += delta.signature;
        } else if (
          delta.type === "input_json_delta" &&
          typeof delta.partial_json === "string"
        ) {
          block.inputJson += delta.partial_json;
        }
      } else if (evType === "message_delta") {
        const delta = parsed.delta as { stop_reason?: string } | undefined;
        if (delta?.stop_reason) stopReason = delta.stop_reason;
        const u = parsed.usage as AnthropicResponse["usage"] | undefined;
        if (u) {
          sawUsage = true;
          if (u.output_tokens !== undefined) outputTokens = u.output_tokens;
          if (u.input_tokens !== undefined) uncachedInputTokens = u.input_tokens;
          if (u.cache_read_input_tokens !== undefined) {
            cachedInputTokens = u.cache_read_input_tokens;
          }
          if (u.cache_creation_input_tokens !== undefined) {
            cacheCreationInputTokens = u.cache_creation_input_tokens;
          }
        }
      }
    }

    for (const [idx, block] of Array.from(activeBlocks.entries()).sort((a, b) => a[0] - b[0])) {
      if (block.type === "text" && block.text) {
        textParts.push(block.text);
      } else if (block.type === "thinking") {
        if (block.thinking) thinkingParts.push(block.thinking);
        thinkingBlocks.push({
          type: "thinking",
          thinking: block.thinking,
          ...(block.signature ? { signature: block.signature } : {}),
        });
      } else if (block.type === "redacted_thinking" && block.data !== undefined) {
        thinkingBlocks.push({
          type: "redacted_thinking",
          data: block.data,
        });
      } else if (block.type === "tool_use" && block.name) {
        const parsedArgs = block.inputJson
          ? parseToolArguments(block.inputJson).args
          : block.inputObj ?? {};
        toolCalls.push({
          id: block.id || `toolu_${idx}`,
          name: block.name,
          arguments: parsedArgs,
        });
      }
    }

    const totalInputTokens =
      uncachedInputTokens + (cachedInputTokens ?? 0) + (cacheCreationInputTokens ?? 0);
    const usage: TokenUsage | undefined =
      sawUsage ||
      totalInputTokens > 0 ||
      outputTokens > 0 ||
      cachedInputTokens !== undefined ||
      cacheCreationInputTokens !== undefined
        ? {
            inputTokens: totalInputTokens,
            outputTokens,
            totalTokens: totalInputTokens + outputTokens,
            ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
            ...(cacheCreationInputTokens !== undefined
              ? { cacheCreationInputTokens }
              : {}),
          }
        : undefined;
    const reasoning =
      thinkingParts.length > 0 ? thinkingParts.join("\n") : undefined;

    return {
      text: textParts.join(""),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
      toolCalls,
      finishReason: mapFinishReason(stopReason, toolCalls.length > 0),
      usage,
      responseId,
      rawFinishReason: stopReason,
      model: modelName ?? profile.modelId,
      latencyMs: Date.now() - startMs,
      streamed: true,
    };
  }

  const { data, latencyMs } = result;
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const thinkingBlocks: UnifiedThinkingBlock[] = [];
  const toolCalls: UnifiedToolCall[] = [];

  if (Array.isArray(data.content)) {
    data.content.forEach((block, index) => {
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (
        block.type === "thinking" &&
        typeof block.thinking === "string"
      ) {
        thinkingParts.push(block.thinking);
        thinkingBlocks.push({
          type: "thinking",
          thinking: block.thinking,
          ...(typeof block.signature === "string" && block.signature
            ? { signature: block.signature }
            : {}),
        });
      } else if (
        block.type === "redacted_thinking" &&
        typeof block.data === "string"
      ) {
        thinkingBlocks.push({
          type: "redacted_thinking",
          data: block.data,
        });
      } else if (block.type === "tool_use" && block.name) {
        toolCalls.push({
          id: block.id || `toolu_${index}`,
          name: block.name,
          arguments:
            block.input && typeof block.input === "object" && !Array.isArray(block.input)
              ? block.input
              : {},
        });
      }
    });
  }

  const reasoning =
    thinkingParts.length > 0 ? thinkingParts.join("\n") : undefined;

  return {
    text: textParts.join(""),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
    toolCalls,
    finishReason: mapFinishReason(data.stop_reason, toolCalls.length > 0),
    usage: extractUsage(data.usage),
    responseId: data.id,
    rawFinishReason: data.stop_reason ?? undefined,
    model: data.model ?? profile.modelId,
    latencyMs,
  };
}
