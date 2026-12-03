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
  collectSecretValues,
  hasHeader,
  joinEndpointUrl,
  mergeHeaders,
  parseToolArguments,
  postJsonOrSse,
} from "./http.js";
import { toImageDataUriOrUrl } from "./images.js";

const RESPONSES_DEFAULT_PATH = "/v1/responses";

interface ResponsesApiOutputItem {
  type?: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string | Record<string, unknown>;
  role?: string;
  content?: Array<{
    type?: string;
    text?: string;
    refusal?: string;
  }>;
  summary?: Array<string | { type?: string; text?: string }>;
  text?: string;
}

interface ResponsesApiResponse {
  id?: string;
  model?: string;
  status?: string;
  output_text?: string;
  output?: ResponsesApiOutputItem[];
  incomplete_details?: {
    reason?: string;
  } | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    input_tokens_details?: {
      cached_tokens?: number;
    };
    output_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
}

function buildInstructionsAndInput(
  messages: UnifiedMessage[],
  systemPrompt?: string,
): { instructions?: string; input: Array<Record<string, unknown>> } {
  const instructionParts: string[] = [];
  if (systemPrompt?.trim()) {
    instructionParts.push(systemPrompt.trim());
  }

  const input: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      const trimmed = msg.content.trim();
      if (trimmed && !instructionParts.includes(trimmed)) {
        instructionParts.push(trimmed);
      }
      continue;
    }

    if (msg.role === "user") {
      if (msg.images && msg.images.length > 0) {
        const parts: Array<Record<string, unknown>> = [];
        if (msg.content) {
          parts.push({ type: "input_text", text: msg.content });
        }
        for (const img of msg.images) {
          const url = toImageDataUriOrUrl(img);
          if (url) {
            parts.push({ type: "input_image", image_url: url });
          }
        }
        input.push({
          role: "user",
          content: parts,
        });
      } else {
        input.push({
          role: "user",
          content: msg.content,
        });
      }
      continue;
    }

    if (msg.role === "assistant") {
      if (msg.content.length > 0 || !msg.toolCalls || msg.toolCalls.length === 0) {
        input.push({
          role: "assistant",
          content: msg.content,
        });
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          input.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.name,
            arguments:
              tc.rawArguments !== undefined
                ? tc.rawArguments
                : JSON.stringify(tc.arguments ?? {}),
          });
        }
      }
      continue;
    }

    if (msg.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: msg.toolCallId ?? "",
        output: msg.content,
      });
    }
  }

  return {
    instructions:
      instructionParts.length > 0 ? instructionParts.join("\n\n") : undefined,
    input,
  };
}

function mapFinishReason(
  data: ResponsesApiResponse,
  hasToolCalls: boolean,
): UnifiedFinishReason {
  if (hasToolCalls) {
    return "tool_calls";
  }
  const incompleteReason = data.incomplete_details?.reason;
  if (incompleteReason === "max_output_tokens") {
    return "length";
  }
  if (incompleteReason === "content_filter") {
    return "content_filter";
  }
  switch (data.status) {
    case "completed":
      return "stop";
    case "incomplete":
      return "length";
    case "failed":
      return "error";
    default:
      return data.output_text || (data.output && data.output.length > 0)
        ? "stop"
        : "unknown";
  }
}

function extractUsage(
  raw: ResponsesApiResponse["usage"],
): TokenUsage | undefined {
  if (!raw) return undefined;
  const inputTokens = raw.input_tokens ?? 0;
  const outputTokens = raw.output_tokens ?? 0;
  const totalTokens = raw.total_tokens ?? inputTokens + outputTokens;
  const usage: TokenUsage = {
    inputTokens,
    outputTokens,
    totalTokens,
  };
  if (raw.output_tokens_details?.reasoning_tokens !== undefined) {
    usage.reasoningTokens = raw.output_tokens_details.reasoning_tokens;
  }
  if (raw.input_tokens_details?.cached_tokens !== undefined) {
    usage.cachedInputTokens = raw.input_tokens_details.cached_tokens;
  }
  return usage;
}

export async function invokeResponses(
  profile: ModelProfile,
  apiKey: string | undefined,
  request: UnifiedRequest,
  signal?: AbortSignal,
): Promise<UnifiedResponse> {
  const url = joinEndpointUrl(
    profile.baseUrl,
    profile.endpointPath,
    RESPONSES_DEFAULT_PATH,
    "responses",
  );

  const systemPrompt =
    request.systemPrompt !== undefined ? request.systemPrompt : profile.systemPrompt;
  const { instructions, input } = buildInstructionsAndInput(
    request.messages,
    systemPrompt,
  );

  const payload: Record<string, unknown> = {
    model: profile.modelId,
    input,
  };

  if (instructions) {
    payload.instructions = instructions;
  }

  if (request.tools && request.tools.length > 0) {
    payload.tools = request.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));

    if (request.toolChoice !== undefined) {
      if (typeof request.toolChoice === "string") {
        payload.tool_choice = request.toolChoice;
      } else {
        payload.tool_choice = {
          type: "function",
          name: request.toolChoice.name,
        };
      }
    }
  }

  const maxTokens = request.maxTokens ?? profile.maxTokens;
  if (maxTokens !== undefined) {
    payload.max_output_tokens = maxTokens;
  }

  const reasoningEffort = (
    request.reasoningEffort ?? profile.reasoningEffort
  )?.trim();
  const hasActiveReasoning = Boolean(
    reasoningEffort && reasoningEffort.toLowerCase() !== "none",
  );
  if (reasoningEffort !== undefined && reasoningEffort !== "") {
    payload.reasoning = hasActiveReasoning
      ? { effort: reasoningEffort, summary: "auto" }
      : { effort: reasoningEffort };
  }

  const temperature = request.temperature ?? profile.temperature;
  if (temperature !== undefined && !hasActiveReasoning) {
    payload.temperature = temperature;
  }

  const wantStream = request.stream !== false;
  if (wantStream) {
    payload.stream = true;
  }

  const merged = mergeHeaders(
    { "Content-Type": "application/json" },
    profile.headers,
  );
  if (apiKey && !hasHeader(merged, "authorization")) {
    merged["Authorization"] = /^Bearer\s+/i.test(apiKey)
      ? apiKey
      : `Bearer ${apiKey}`;
  }

  const startMs = Date.now();
  const timeoutMs = request.timeoutMs ?? profile.timeoutMs;
  const result = await postJsonOrSse<ResponsesApiResponse>(url, payload, {
    provider: "responses",
    headers: merged,
    apiKey,
    timeoutMs,
    idleTimeoutMs: timeoutMs,
    signal,
  });

  const extractFromResponse = (
    data: ResponsesApiResponse,
    latencyMs: number,
    streamed?: boolean,
  ): UnifiedResponse => {
    const textParts: string[] = [];
    const reasoningParts: string[] = [];
    const toolCalls: UnifiedToolCall[] = [];

    if (Array.isArray(data.output)) {
      data.output.forEach((item, index) => {
        if (item.type === "message" && Array.isArray(item.content)) {
          for (const part of item.content) {
            if (
              (part.type === "output_text" || part.type === "text") &&
              typeof part.text === "string"
            ) {
              textParts.push(part.text);
            } else if (part.type === "refusal" && typeof part.refusal === "string") {
              textParts.push(part.refusal);
            }
          }
        } else if (item.type === "function_call" && item.name) {
          const { args, rawArguments } = parseToolArguments(item.arguments);
          toolCalls.push({
            id: item.call_id || item.id || `call_${index}`,
            name: item.name,
            arguments: args,
            ...(rawArguments !== undefined ? { rawArguments } : {}),
          });
        } else if (item.type === "reasoning") {
          if (Array.isArray(item.summary)) {
            for (const entry of item.summary) {
              if (typeof entry === "string") {
                if (entry) reasoningParts.push(entry);
              } else if (entry && typeof entry.text === "string" && entry.text) {
                reasoningParts.push(entry.text);
              }
            }
          }
          if (Array.isArray(item.content)) {
            for (const part of item.content) {
              if (typeof part.text === "string" && part.text) {
                reasoningParts.push(part.text);
              }
            }
          }
          if (typeof item.text === "string" && item.text) {
            reasoningParts.push(item.text);
          }
        }
      });
    }

    const text =
      textParts.length > 0
        ? textParts.join("")
        : typeof data.output_text === "string"
          ? data.output_text
          : "";
    const reasoning =
      reasoningParts.length > 0 ? reasoningParts.join("\n") : undefined;

    return {
      text,
      ...(reasoning !== undefined ? { reasoning } : {}),
      toolCalls,
      finishReason: mapFinishReason(data, toolCalls.length > 0),
      usage: extractUsage(data.usage),
      responseId: data.id,
      rawFinishReason: data.incomplete_details?.reason ?? data.status,
      model: data.model ?? profile.modelId,
      latencyMs,
      ...(streamed ? { streamed: true } : {}),
    };
  };

  if (result.mode === "sse") {
    const textParts: string[] = [];
    const reasoningParts: string[] = [];
    const doneTextParts: string[] = [];
    const doneReasoningParts: string[] = [];
    const fnCalls = new Map<
      string,
      { id: string; name: string; rawArguments: string; order: number }
    >();
    let fnOrder = 0;
    let finalResponse: ResponsesApiResponse | undefined;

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

      if (
        evType === "error" ||
        evType === "response.failed" ||
        (parsed.error && evType !== "response.completed")
      ) {
        const respObj =
          parsed.response && typeof parsed.response === "object"
            ? (parsed.response as {
                error?: { message?: string; code?: string } | string;
              })
            : undefined;
        const rawErr = (respObj?.error ?? parsed.error) as
          | { message?: string; code?: string }
          | string
          | undefined;
        const errMsg =
          typeof rawErr === "string"
            ? rawErr
            : rawErr?.message ||
              (typeof parsed.message === "string"
                ? parsed.message
                : rawErr?.code || JSON.stringify(parsed));
        throw new ProtocolError(`responses stream error: ${errMsg}`, {
          provider: "responses",
          retryable: true,
          code: "STREAM_ERROR",
          secrets: collectSecretValues(apiKey, merged),
        });
      }

      if (evType === "response.output_text.delta" && typeof parsed.delta === "string") {
        textParts.push(parsed.delta);
        request.onDelta?.({ text: parsed.delta });
      } else if (
        (evType === "response.reasoning_summary_text.delta" ||
          evType === "response.reasoning_text.delta") &&
        typeof parsed.delta === "string"
      ) {
        reasoningParts.push(parsed.delta);
        request.onDelta?.({ reasoning: parsed.delta });
      } else if (evType === "response.output_item.added") {
        const item = parsed.item as ResponsesApiOutputItem | undefined;
        if (item?.type === "function_call") {
          const key = item.id || item.call_id || `idx_${String(parsed.output_index ?? fnOrder)}`;
          fnCalls.set(key, {
            id: item.call_id || item.id || key,
            name: item.name || "",
            rawArguments: typeof item.arguments === "string" ? item.arguments : "",
            order: fnOrder++,
          });
        }
      } else if (evType === "response.function_call_arguments.delta") {
        const key = String(parsed.item_id ?? `idx_${String(parsed.output_index ?? 0)}`);
        const entry = fnCalls.get(key);
        if (entry && typeof parsed.delta === "string") {
          entry.rawArguments += parsed.delta;
        }
      } else if (evType === "response.function_call_arguments.done") {
        const key = String(parsed.item_id ?? `idx_${String(parsed.output_index ?? 0)}`);
        const entry = fnCalls.get(key);
        if (entry && typeof parsed.arguments === "string") {
          entry.rawArguments = parsed.arguments;
        }
      } else if (evType === "response.output_item.done") {
        const item = parsed.item as ResponsesApiOutputItem | undefined;
        if (item?.type === "function_call") {
          const fallbackKey = `idx_${String(parsed.output_index ?? fnOrder)}`;
          const primaryKey = item.id || item.call_id || fallbackKey;
          const existing =
            (item.id ? fnCalls.get(item.id) : undefined) ??
            (item.call_id ? fnCalls.get(item.call_id) : undefined) ??
            fnCalls.get(fallbackKey);
          const argsStr =
            typeof item.arguments === "string"
              ? item.arguments
              : item.arguments && typeof item.arguments === "object"
                ? JSON.stringify(item.arguments)
                : "";
          if (existing) {
            if (item.call_id || item.id) {
              existing.id = item.call_id || item.id || existing.id;
            }
            if (item.name) existing.name = item.name;
            if (argsStr) existing.rawArguments = argsStr;
          } else if (item.name) {
            fnCalls.set(primaryKey, {
              id: item.call_id || item.id || primaryKey,
              name: item.name,
              rawArguments: argsStr,
              order: fnOrder++,
            });
          }
        } else if (item?.type === "message" && Array.isArray(item.content)) {
          for (const part of item.content) {
            if (
              (part.type === "output_text" || part.type === "text") &&
              typeof part.text === "string" &&
              part.text
            ) {
              doneTextParts.push(part.text);
            } else if (part.type === "refusal" && typeof part.refusal === "string" && part.refusal) {
              doneTextParts.push(part.refusal);
            }
          }
        } else if (item?.type === "reasoning") {
          if (Array.isArray(item.summary)) {
            for (const entry of item.summary) {
              if (typeof entry === "string" && entry) {
                doneReasoningParts.push(entry);
              } else if (
                entry &&
                typeof entry === "object" &&
                typeof entry.text === "string" &&
                entry.text
              ) {
                doneReasoningParts.push(entry.text);
              }
            }
          }
          if (Array.isArray(item.content)) {
            for (const part of item.content) {
              if (typeof part.text === "string" && part.text) {
                doneReasoningParts.push(part.text);
              }
            }
          }
          if (typeof item.text === "string" && item.text) {
            doneReasoningParts.push(item.text);
          }
        }
      } else if (
        evType === "response.completed" ||
        evType === "response.incomplete"
      ) {
        if (parsed.response && typeof parsed.response === "object") {
          finalResponse = parsed.response as ResponsesApiResponse;
        }
      }
    }

    const assembledToolCalls = (): UnifiedToolCall[] =>
      Array.from(fnCalls.values())
        .sort((a, b) => a.order - b.order)
        .filter((entry) => Boolean(entry.name))
        .map((entry) => {
          const { args, rawArguments } = parseToolArguments(entry.rawArguments);
          return {
            id: entry.id,
            name: entry.name,
            arguments: args,
            ...(rawArguments !== undefined ? { rawArguments } : {}),
          };
        });

    const totalLatency = Date.now() - startMs;
    if (finalResponse) {
      const extracted = extractFromResponse(finalResponse, totalLatency, true);
      if (!extracted.text) {
        if (textParts.length > 0) extracted.text = textParts.join("");
        else if (doneTextParts.length > 0) extracted.text = doneTextParts.join("");
      }
      if (!extracted.reasoning) {
        if (reasoningParts.length > 0) extracted.reasoning = reasoningParts.join("");
        else if (doneReasoningParts.length > 0) {
          extracted.reasoning = doneReasoningParts.join("\n");
        }
      }
      if (extracted.toolCalls.length === 0 && fnCalls.size > 0) {
        extracted.toolCalls = assembledToolCalls();
        if (extracted.toolCalls.length > 0) {
          extracted.finishReason = "tool_calls";
        }
      }
      return extracted;
    }

    const toolCalls = assembledToolCalls();
    const reasoning =
      reasoningParts.length > 0
        ? reasoningParts.join("")
        : doneReasoningParts.length > 0
          ? doneReasoningParts.join("\n")
          : undefined;
    const text =
      textParts.length > 0 ? textParts.join("") : doneTextParts.join("");
    return {
      text,
      ...(reasoning !== undefined ? { reasoning } : {}),
      toolCalls,
      finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
      model: profile.modelId,
      latencyMs: totalLatency,
      streamed: true,
    };
  }

  return extractFromResponse(result.data, result.latencyMs);
}
