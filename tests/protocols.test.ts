import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ProtocolError,
  decideSystemOne,
  fetchRemoteModels,
  invokeModel,
  joinEndpointUrl,
  postJson,
  postSse,
  sanitizeGeminiSchema,
  testModelConnection,
  testModelToolCalling,
} from "../src/protocols/index.js";
import {
  MAX_RETRY_AFTER_MS,
  computeRetryDelayMs,
  parseSseStream,
  postJsonOrSse,
} from "../src/protocols/http.js";
import { clearOpenAiQuirksCache } from "../src/protocols/openai.js";
import {
  inferImageMimeType,
  resolveImageAttachments,
} from "../src/protocols/images.js";
import type { ModelProfile, SystemOneRequest, UnifiedRequest } from "../src/types.js";

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  body: Record<string, unknown>;
}

type RouteHandler = (
  req: RecordedRequest,
  res: http.ServerResponse,
) => void | Promise<void>;

let server: http.Server;
let baseUrl: string;
let requests: RecordedRequest[] = [];
let routeHandler: RouteHandler | undefined;

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    ...extraHeaders,
  });
  res.end(text);
}

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const bodyText = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    if (bodyText.trim()) {
      try {
        body = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }

    const recorded: RecordedRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
      bodyText,
      body,
    };
    requests.push(recorded);

    if (!routeHandler) {
      sendJson(res, 500, { error: "No mock route handler registered" });
      return;
    }

    await routeHandler(recorded, res);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

beforeEach(() => {
  requests = [];
  routeHandler = undefined;
});

function makeProfile(overrides: Partial<ModelProfile>): ModelProfile {
  return {
    name: "test-model",
    protocol: "openai",
    engine: "agent",
    baseUrl,
    modelId: "test-model-id",
    timeoutMs: 10_000,
    ...overrides,
  };
}

describe("joinEndpointUrl", () => {
  it("joins baseUrl and endpoint paths without double slashes or duplicate versions", () => {
    expect(
      joinEndpointUrl("https://api.openai.com/v1", undefined, "/v1/chat/completions"),
    ).toBe("https://api.openai.com/v1/chat/completions");

    expect(
      joinEndpointUrl("https://api.openai.com/v1/", undefined, "/v1/chat/completions"),
    ).toBe("https://api.openai.com/v1/chat/completions");

    expect(
      joinEndpointUrl("https://api.deepseek.com", undefined, "/v1/chat/completions"),
    ).toBe("https://api.deepseek.com/v1/chat/completions");

    expect(
      joinEndpointUrl("https://openrouter.ai/api/v1", undefined, "/v1/chat/completions"),
    ).toBe("https://openrouter.ai/api/v1/chat/completions");

    expect(
      joinEndpointUrl("https://api.anthropic.com/v1", undefined, "/v1/messages"),
    ).toBe("https://api.anthropic.com/v1/messages");

    expect(
      joinEndpointUrl(
        "https://generativelanguage.googleapis.com/v1beta",
        undefined,
        "/v1beta/models/gemini-2.5-pro:generateContent",
      ),
    ).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
    );

    expect(
      joinEndpointUrl(
        "https://example.azure.com/openai/v1?api-version=2024-06-01",
        "/chat/completions",
        "/v1/chat/completions",
      ),
    ).toBe(
      "https://example.azure.com/openai/v1/chat/completions?api-version=2024-06-01",
    );

    expect(
      joinEndpointUrl("http://127.0.0.1:8080/v1/decisions", undefined, "/v1/decisions"),
    ).toBe("http://127.0.0.1:8080/v1/decisions");

    expect(
      joinEndpointUrl("http://127.0.0.1:8080", "https://override.local/custom", "/v1/x"),
    ).toBe("https://override.local/custom");
  });
});

describe("OpenAI Chat Completions protocol", () => {
  it("sends proper payload, auth headers, and extracts content, reasoning, tool calls, and usage", async () => {
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        id: "chatcmpl-123",
        model: "deepseek-reasoner",
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "Let me read that file.",
              reasoning_content: "I should inspect package.json first.",
              tool_calls: [
                {
                  id: "call_abc",
                  type: "function",
                  function: {
                    name: "read_file",
                    arguments: JSON.stringify({ path: "package.json" }),
                  },
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 45,
          total_tokens: 165,
          prompt_tokens_details: { cached_tokens: 20 },
          completion_tokens_details: { reasoning_tokens: 18 },
        },
      });
    };

    const profile = makeProfile({
      protocol: "openai",
      baseUrl: `${baseUrl}/v1`,
      modelId: "deepseek-reasoner",
      temperature: 0.2,
      maxTokens: 2048,
      reasoningEffort: "medium",
    });

    const req: UnifiedRequest = {
      systemPrompt: "You are a coding worker.",
      messages: [{ role: "user", content: "Check package.json" }],
      tools: [
        {
          name: "read_file",
          description: "Read a file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      ],
      toolChoice: "auto",
    };

    const result = await invokeModel(profile, "sk-openai-secret-9999", req);

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("/v1/chat/completions");
    expect(requests[0].headers.authorization).toBe("Bearer sk-openai-secret-9999");
    expect(requests[0].body.model).toBe("deepseek-reasoner");
    expect(requests[0].body.temperature).toBe(0.2);
    expect(requests[0].body.max_tokens).toBe(2048);
    expect(requests[0].body.reasoning_effort).toBe("medium");
    expect(requests[0].body.tool_choice).toBe("auto");
    expect(requests[0].body.messages).toEqual([
      { role: "system", content: "You are a coding worker." },
      { role: "user", content: "Check package.json" },
    ]);

    expect(result.text).toBe("Let me read that file.");
    expect(result.reasoning).toBe("I should inspect package.json first.");
    expect(result.finishReason).toBe("tool_calls");
    expect(result.responseId).toBe("chatcmpl-123");
    expect(result.toolCalls).toEqual([
      {
        id: "call_abc",
        name: "read_file",
        arguments: { path: "package.json" },
        rawArguments: '{"path":"package.json"}',
      },
    ]);
    expect(result.usage).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165,
      cachedInputTokens: 20,
      reasoningTokens: 18,
    });
  });

  it("handles tool call -> tool result round-trip and malformed tool JSON gracefully", async () => {
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        id: "chatcmpl-2",
        choices: [
          {
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: "Done! Version is 0.1.0.",
            },
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 },
      });
    };

    const profile = makeProfile({ protocol: "openai", baseUrl });
    const res = await invokeModel(profile, undefined, {
      messages: [
        { role: "user", content: "What version?" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "call_1", name: "read_file", arguments: { path: "package.json" } },
          ],
        },
        {
          role: "tool",
          toolCallId: "call_1",
          toolName: "read_file",
          content: '{"version":"0.1.0"}',
        },
      ],
    });

    expect(requests[0].url).toBe("/v1/chat/completions");
    expect(requests[0].headers.authorization).toBeUndefined();
    const sentMessages = requests[0].body.messages as Array<Record<string, unknown>>;
    expect(sentMessages[1]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"package.json"}' },
        },
      ],
    });
    expect(sentMessages[2]).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      name: "read_file",
      content: '{"version":"0.1.0"}',
    });
    expect(res.text).toBe("Done! Version is 0.1.0.");
    expect(res.finishReason).toBe("stop");

    // Also verify malformed JSON tool arguments fall back cleanly without throwing
    routeHandler = (_req, res2) => {
      sendJson(res2, 200, {
        id: "chatcmpl-bad-args",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_bad",
                  type: "function",
                  function: { name: "edit_file", arguments: "{not-valid-json" },
                },
              ],
            },
          },
        ],
      });
    };

    const badRes = await invokeModel(profile, undefined, {
      messages: [{ role: "user", content: "edit" }],
    });
    expect(badRes.finishReason).toBe("tool_calls");
    expect(badRes.toolCalls[0]).toEqual({
      id: "call_bad",
      name: "edit_file",
      arguments: { _raw: "{not-valid-json" },
      rawArguments: "{not-valid-json",
    });
  });
});

describe("OpenAI Responses API protocol", () => {
  it("maps instructions, input, tools, reasoning and parses message/reasoning/function_call output", async () => {
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        id: "resp_001",
        model: "gpt-5-codex",
        status: "completed",
        output: [
          {
            type: "reasoning",
            summary: [{ type: "summary_text", text: "Need to inspect tests first." }],
          },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Running search now." }],
          },
          {
            type: "function_call",
            id: "fc_1",
            call_id: "call_resp_1",
            name: "search_files",
            arguments: '{"pattern":"invokeModel"}',
          },
        ],
        usage: {
          input_tokens: 150,
          output_tokens: 60,
          total_tokens: 210,
          output_tokens_details: { reasoning_tokens: 25 },
        },
      });
    };

    const profile = makeProfile({
      protocol: "responses",
      baseUrl: `${baseUrl}/v1`,
      modelId: "gpt-5-codex",
      reasoningEffort: "high",
      maxTokens: 4096,
    });

    const result = await invokeModel(profile, "sk-resp-key-12345", {
      systemPrompt: "Follow the plan.",
      messages: [
        { role: "user", content: "Find invokeModel" },
        {
          role: "assistant",
          content: "Checking",
          toolCalls: [{ id: "call_prev", name: "list_dir", arguments: { path: "src" } }],
        },
        {
          role: "tool",
          toolCallId: "call_prev",
          content: "protocols/",
        },
      ],
      tools: [
        {
          name: "search_files",
          description: "Search files",
          parameters: { type: "object", properties: { pattern: { type: "string" } } },
        },
      ],
      toolChoice: { name: "search_files" },
    });

    expect(requests[0].url).toBe("/v1/responses");
    expect(requests[0].headers.authorization).toBe("Bearer sk-resp-key-12345");
    expect(requests[0].body.instructions).toBe("Follow the plan.");
    expect(requests[0].body.max_output_tokens).toBe(4096);
    expect(requests[0].body.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(requests[0].body.temperature).toBeUndefined();
    expect(requests[0].body.tool_choice).toEqual({
      type: "function",
      name: "search_files",
    });
    expect(requests[0].body.input).toEqual([
      { role: "user", content: "Find invokeModel" },
      { role: "assistant", content: "Checking" },
      {
        type: "function_call",
        call_id: "call_prev",
        name: "list_dir",
        arguments: '{"path":"src"}',
      },
      {
        type: "function_call_output",
        call_id: "call_prev",
        output: "protocols/",
      },
    ]);

    expect(result.responseId).toBe("resp_001");
    expect(result.text).toBe("Running search now.");
    expect(result.reasoning).toBe("Need to inspect tests first.");
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toEqual([
      {
        id: "call_resp_1",
        name: "search_files",
        arguments: { pattern: "invokeModel" },
        rawArguments: '{"pattern":"invokeModel"}',
      },
    ]);
    expect(result.usage).toEqual({
      inputTokens: 150,
      outputTokens: 60,
      totalTokens: 210,
      reasoningTokens: 25,
    });
  });

  it("falls back to top-level output_text when output items have no text message", async () => {
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        id: "resp_002",
        status: "completed",
        output: [],
        output_text: "Fallback summary text.",
      });
    };

    const profile = makeProfile({ protocol: "responses", baseUrl });
    const result = await invokeModel(profile, "sk-resp", {
      messages: [{ role: "user", content: "hi" }],
    });

    expect(result.text).toBe("Fallback summary text.");
    expect(result.finishReason).toBe("stop");
  });
});

describe("Anthropic Messages API protocol", () => {
  it("sends x-api-key, anthropic-version, merges consecutive tool results, and parses thinking + tool_use", async () => {
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        id: "msg_001",
        model: "claude-sonnet-4-5",
        role: "assistant",
        stop_reason: "tool_use",
        content: [
          { type: "thinking", thinking: "Both files looked clean; now edit index.ts." },
          { type: "text", text: "Applying edit." },
          {
            type: "tool_use",
            id: "toolu_99",
            name: "edit_file",
            input: { path: "src/index.ts", target: "a", replacement: "b" },
          },
        ],
        usage: {
          input_tokens: 300,
          output_tokens: 95,
          cache_read_input_tokens: 100,
        },
      });
    };

    const profile = makeProfile({
      protocol: "anthropic",
      baseUrl: `${baseUrl}/v1`,
      modelId: "claude-sonnet-4-5",
      temperature: 0.3,
      reasoningEffort: "low",
    });

    const result = await invokeModel(profile, "sk-ant-secret-7777", {
      systemPrompt: "Be concise.",
      messages: [
        { role: "user", content: "Inspect a.ts and b.ts" },
        {
          role: "assistant",
          content: "Reading both.",
          toolCalls: [
            { id: "toolu_1", name: "read_file", arguments: { path: "a.ts" } },
            { id: "toolu_2", name: "read_file", arguments: { path: "b.ts" } },
          ],
        },
        { role: "tool", toolCallId: "toolu_1", content: "export const a = 1;" },
        { role: "tool", toolCallId: "toolu_2", content: "ENOENT", isError: true },
      ],
      tools: [
        {
          name: "edit_file",
          description: "Edit a file",
          parameters: { properties: { path: { type: "string" } }, required: ["path"] },
        },
      ],
      toolChoice: "required",
    });

    expect(requests[0].url).toBe("/v1/messages");
    expect(requests[0].headers["anthropic-version"]).toBe("2023-06-01");
    expect(requests[0].headers["x-api-key"]).toBe("sk-ant-secret-7777");
    // Prompt caching defaults to enabled when enablePromptCache is omitted
    expect(requests[0].body.system).toEqual([
      {
        type: "text",
        text: "Be concise.",
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(requests[0].body.max_tokens).toBe(4096);
    expect(requests[0].body.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
    // Temperature must be omitted when extended thinking is enabled
    expect(requests[0].body.temperature).toBeUndefined();
    expect(requests[0].body.tool_choice).toEqual({ type: "any" });

    // Consecutive tool results must be merged into a single user message
    const sentMessages = requests[0].body.messages as Array<{
      role: string;
      content: unknown[];
    }>;
    expect(sentMessages).toHaveLength(3);
    expect(sentMessages[2]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: "export const a = 1;" },
        {
          type: "tool_result",
          tool_use_id: "toolu_2",
          content: "ENOENT",
          is_error: true,
          cache_control: { type: "ephemeral" },
        },
      ],
    });

    expect(result.text).toBe("Applying edit.");
    expect(result.reasoning).toBe("Both files looked clean; now edit index.ts.");
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toEqual([
      {
        id: "toolu_99",
        name: "edit_file",
        arguments: { path: "src/index.ts", target: "a", replacement: "b" },
      },
    ]);
    expect(result.usage).toEqual({
      inputTokens: 400,
      outputTokens: 95,
      totalTokens: 495,
      cachedInputTokens: 100,
    });
  });

  it("sends plain string system and omits cache_control when enablePromptCache is false", async () => {
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        id: "msg_nocache",
        model: "claude-sonnet-4-5",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "ok" }],
      });
    };

    const profile = makeProfile({
      protocol: "anthropic",
      baseUrl: `${baseUrl}/v1`,
      modelId: "claude-sonnet-4-5",
    });

    await invokeModel(profile, "sk-ant-test", {
      systemPrompt: "Plain system prompt.",
      enablePromptCache: false,
      tools: [
        {
          name: "read_file",
          description: "Read file",
          parameters: { properties: { path: { type: "string" } } },
        },
      ],
      messages: [{ role: "user", content: "hi" }],
    });

    expect(requests[0].body.system).toBe("Plain system prompt.");
    const sentTools = requests[0].body.tools as Array<Record<string, unknown>>;
    expect(sentTools[0].cache_control).toBeUndefined();
    const sentMsgs = requests[0].body.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    expect(sentMsgs[0].content[0].cache_control).toBeUndefined();
  });

  it("accounts for cache_creation_input_tokens and cache_read_input_tokens in JSON and SSE responses", async () => {
    // Non-streaming JSON response
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        id: "msg_usage_json",
        model: "claude-sonnet-4-5",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "json ok" }],
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 800,
          cache_creation_input_tokens: 300,
          output_tokens: 50,
        },
      });
    };

    const profile = makeProfile({
      protocol: "anthropic",
      baseUrl: `${baseUrl}/v1`,
      modelId: "claude-sonnet-4-5",
    });

    const jsonRes = await invokeModel(profile, "sk-ant-test", {
      stream: false,
      messages: [{ role: "user", content: "count tokens" }],
    });

    expect(jsonRes.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 50,
      totalTokens: 1250,
      cachedInputTokens: 800,
      cacheCreationInputTokens: 300,
    });
    expect(jsonRes.usage!.cachedInputTokens!).toBeLessThanOrEqual(
      jsonRes.usage!.inputTokens,
    );

    // Streaming SSE response
    routeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_usage_sse",
            model: "claude-sonnet-4-5",
            usage: {
              input_tokens: 50,
              cache_read_input_tokens: 900,
              cache_creation_input_tokens: 250,
            },
          },
        })}\n\n`,
      );
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "sse ok" },
        })}\n\n`,
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 40 },
        })}\n\n`,
      );
      res.end();
    };

    const sseRes = await invokeModel(profile, "sk-ant-test", {
      stream: true,
      messages: [{ role: "user", content: "count sse tokens" }],
    });

    expect(sseRes.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 40,
      totalTokens: 1240,
      cachedInputTokens: 900,
      cacheCreationInputTokens: 250,
    });
    expect(sseRes.usage!.cachedInputTokens!).toBeLessThanOrEqual(
      sseRes.usage!.inputTokens,
    );
  });

  it("sanitizes thinkingBlocks when thinking is disabled or unsigned, and clamps max thinking budget safely", async () => {
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        id: "msg_think_sanitize",
        model: "claude-sonnet-4-5",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "sanitized" }],
      });
    };

    const baseProfile = makeProfile({
      protocol: "anthropic",
      baseUrl: `${baseUrl}/v1`,
      modelId: "claude-sonnet-4-5",
    });

    const historyWithThinking: UnifiedRequest["messages"] = [
      { role: "user", content: "Step 1" },
      {
        role: "assistant",
        content: "Answer 1",
        thinkingBlocks: [
          { type: "thinking", thinking: "Signed thought", signature: "sig_valid" },
          { type: "thinking", thinking: "Unsigned thought" },
          { type: "thinking", thinking: "Blank sig", signature: "   " },
          { type: "redacted_thinking", data: "opaque_blob" },
        ],
      },
      { role: "user", content: "Step 2" },
    ];

    // 1. Thinking disabled -> all thinking & redacted_thinking blocks stripped
    await invokeModel(baseProfile, "sk-ant-test", {
      messages: historyWithThinking,
    });
    let sentMsgs = requests[0].body.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    expect(sentMsgs[1].content).toEqual([{ type: "text", text: "Answer 1" }]);

    // 2. Thinking enabled -> only signed thinking & non-empty redacted_thinking preserved
    await invokeModel(baseProfile, "sk-ant-test", {
      reasoningEffort: "medium",
      messages: historyWithThinking,
    });
    sentMsgs = requests[1].body.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    expect(sentMsgs[1].content).toEqual([
      { type: "thinking", thinking: "Signed thought", signature: "sig_valid" },
      { type: "redacted_thinking", data: "opaque_blob" },
      { type: "text", text: "Answer 1" },
    ]);

    // 3. reasoningEffort="max" without explicit maxTokens does NOT exceed 32768
    await invokeModel(baseProfile, "sk-ant-test", {
      reasoningEffort: "max",
      messages: [{ role: "user", content: "Think hard" }],
    });
    const maxReqBody = requests[2].body as {
      max_tokens: number;
      thinking: { type: string; budget_tokens: number };
    };
    expect(maxReqBody.max_tokens).toBeLessThanOrEqual(32_768);
    expect(maxReqBody.thinking.budget_tokens).toBeLessThan(maxReqBody.max_tokens);
    expect(maxReqBody.thinking.budget_tokens).toBe(31_744);
    expect(maxReqBody.max_tokens).toBe(32_768);

    // 4. Explicit maxTokens > 32768 is honored with full 32768 thinking budget
    await invokeModel(baseProfile, "sk-ant-test", {
      reasoningEffort: "max",
      maxTokens: 64_000,
      messages: [{ role: "user", content: "Think even harder" }],
    });
    const explicitMaxBody = requests[3].body as {
      max_tokens: number;
      thinking: { type: string; budget_tokens: number };
    };
    expect(explicitMaxBody.max_tokens).toBe(64_000);
    expect(explicitMaxBody.thinking.budget_tokens).toBe(32_768);
  });

  it("supports Authorization Bearer auth when custom header or Bearer token is used", async () => {
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        id: "msg_002",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "ok" }],
      });
    };

    const profile = makeProfile({ protocol: "anthropic", baseUrl });
    await invokeModel(profile, "Bearer oauth-claude-token", {
      messages: [{ role: "user", content: "ping" }],
    });

    expect(requests[0].headers.authorization).toBe("Bearer oauth-claude-token");
    expect(requests[0].headers["x-api-key"]).toBeUndefined();
  });
});

describe("Google Gemini REST API protocol", () => {
  it("sanitizes JSON Schema without mutating the original object", () => {
    const original: Record<string, unknown> = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", default: "README.md", $comment: "target path" },
        mode: { const: "strict" },
        optionalNote: { type: ["string", "null"] },
      },
      required: ["path", "missingProp"],
    };
    const snapshot = JSON.stringify(original);

    const sanitized = sanitizeGeminiSchema(original);

    // Original must be completely untouched
    expect(JSON.stringify(original)).toBe(snapshot);
    expect(sanitized.$schema).toBeUndefined();
    expect(sanitized.additionalProperties).toBeUndefined();
    expect(sanitized.required).toEqual(["path"]);
    const props = sanitized.properties as Record<string, Record<string, unknown>>;
    expect(props.path.default).toBeUndefined();
    expect(props.path.$comment).toBeUndefined();
    expect(props.mode).toEqual({ enum: ["strict"] });
    expect(props.optionalNote).toEqual({ type: "string", nullable: true });
  });

  it("sends x-goog-api-key, systemInstruction, contents, sanitized tools, and parses thoughts + functionCall", async () => {
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        responseId: "gem-resp-1",
        modelVersion: "gemini-2.5-pro",
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [
                { thought: true, text: "I will verify tests next." },
                { text: "Running test command." },
                {
                  functionCall: {
                    name: "run_command",
                    args: { command: "npm test" },
                  },
                },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 180,
          candidatesTokenCount: 40,
          thoughtsTokenCount: 30,
          totalTokenCount: 250,
        },
      });
    };

    const profile = makeProfile({
      protocol: "gemini",
      baseUrl,
      modelId: "models/gemini-2.5-pro",
      temperature: 0.1,
      maxTokens: 4096,
      reasoningEffort: "medium",
    });

    const result = await invokeModel(profile, "AIzaSySecretGeminiKey999", {
      stream: false,
      systemPrompt: "Verify carefully.",
      messages: [
        { role: "user", content: "Run tests" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "tc_1", name: "read_file", arguments: { path: "package.json" } }],
        },
        {
          role: "tool",
          toolCallId: "tc_1",
          content: '{"scripts":{"test":"vitest run"}}',
        },
      ],
      tools: [
        {
          name: "run_command",
          description: "Execute command",
          parameters: {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "object",
            additionalProperties: false,
            properties: { command: { type: "string" } },
            required: ["command"],
          },
        },
      ],
      toolChoice: "auto",
    });

    expect(requests[0].url).toBe(
      "/v1beta/models/gemini-2.5-pro:generateContent",
    );
    expect(requests[0].headers["x-goog-api-key"]).toBe("AIzaSySecretGeminiKey999");
    expect(requests[0].body.systemInstruction).toEqual({
      parts: [{ text: "Verify carefully." }],
    });
    expect(requests[0].body.generationConfig).toEqual({
      temperature: 0.1,
      maxOutputTokens: 4096,
      thinkingConfig: { thinkingBudget: 4096, includeThoughts: true },
    });

    const contents = requests[0].body.contents as Array<{
      role: string;
      parts: unknown[];
    }>;
    expect(contents[1]).toEqual({
      role: "model",
      parts: [{ functionCall: { id: "tc_1", name: "read_file", args: { path: "package.json" } } }],
    });
    // Resolved function name via toolCallId and parsed JSON object response
    expect(contents[2]).toEqual({
      role: "user",
      parts: [
        {
          functionResponse: {
            id: "tc_1",
            name: "read_file",
            response: { scripts: { test: "vitest run" } },
          },
        },
      ],
    });

    expect(result.text).toBe("Running test command.");
    expect(result.reasoning).toBe("I will verify tests next.");
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toEqual([
      {
        id: "gemini_call_2",
        name: "run_command",
        arguments: { command: "npm test" },
      },
    ]);
    expect(result.usage).toEqual({
      inputTokens: 180,
      outputTokens: 40,
      totalTokens: 250,
      reasoningTokens: 30,
    });
  });

  it("uses Authorization Bearer when key looks like a Google OAuth token (ya29.*)", async () => {
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: "hi" }] } }],
      });
    };

    const profile = makeProfile({
      protocol: "gemini",
      baseUrl: `${baseUrl}/v1beta`,
      modelId: "gemini-2.5-flash",
    });

    await invokeModel(profile, "ya29.oauth-access-token-value", {
      stream: false,
      messages: [{ role: "user", content: "hello" }],
    });

    expect(requests[0].url).toBe(
      "/v1beta/models/gemini-2.5-flash:generateContent",
    );
    expect(requests[0].headers.authorization).toBe(
      "Bearer ya29.oauth-access-token-value",
    );
    expect(requests[0].headers["x-goog-api-key"]).toBeUndefined();
  });
});

describe("System One Decision protocol (/v1/systemone and /v1/decisions)", () => {
  const allFourQuestions: SystemOneRequest = {
    state: "Worker wants to edit src/auth.ts and click the Submit button.",
    imageUrl: "data:image/png;base64,iVBORw0KGgo=",
    questions: [
      {
        id: "safe",
        type: "noul",
        question: "Is this action safe and within scope?",
        threshold: 0.6,
      },
      {
        id: "route",
        type: "choice",
        question: "Which review tier is needed?",
        options: ["auto", "peer", "security"],
      },
      {
        id: "risk",
        type: "score",
        question: "Rate change risk",
        levels: ["low", "medium", "high"],
        minScore: 0,
        maxScore: 2,
      },
      {
        id: "submit_btn",
        type: "box",
        question: "Locate the Submit button",
        target: "Submit button",
      },
    ],
  };

  it("supports systemone dialect (/v1/systemone) for noul, choice, score, and box", async () => {
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        model: "jev-s1-v1",
        answers: [
          { id: "safe", type: "noul", probability: 0.91, rationale: "Scoped edit" },
          {
            id: "route",
            type: "choice",
            probabilities: { auto: 0.15, peer: 0.72, security: 0.13 },
          },
          {
            id: "risk",
            type: "score",
            score: 1,
            level: "medium",
            probabilities: { low: 0.2, medium: 0.65, high: 0.15 },
          },
          {
            id: "submit_btn",
            type: "box",
            box: { top: 100, bottom: 140, left: 200, right: 320, confidence: 0.94 },
          },
        ],
        usage: { input_tokens: 40, output_tokens: 12, total_tokens: 52 },
      });
    };

    const profile = makeProfile({
      protocol: "system_one",
      engine: "direct",
      baseUrl,
      modelId: "jev-s1-v1",
      systemOneDialect: "systemone",
    });

    const result = await decideSystemOne(profile, "s1-secret-token", allFourQuestions);

    expect(requests[0].url).toBe("/v1/systemone");
    expect(requests[0].headers.authorization).toBe("Bearer s1-secret-token");
    expect(requests[0].body.state).toBe(allFourQuestions.state);
    expect(Array.isArray(requests[0].body.questions)).toBe(true);

    expect(result.dialectUsed).toBe("systemone");
    expect(result.model).toBe("jev-s1-v1");
    expect(result.usage).toEqual({ inputTokens: 40, outputTokens: 12, totalTokens: 52 });

    expect(result.answers[0]).toMatchObject({
      id: "safe",
      type: "noul",
      probability: 0.91,
      value: true,
      rationale: "Scoped edit",
    });
    expect(result.answers[1]).toMatchObject({
      id: "route",
      type: "choice",
      choice: "peer",
      confidence: 0.72,
    });
    expect(result.answers[2]).toMatchObject({
      id: "risk",
      type: "score",
      score: 1,
      level: "medium",
      confidence: 0.65,
    });
    expect(result.answers[3]).toMatchObject({
      id: "submit_btn",
      type: "box",
      box: { top: 100, bottom: 140, left: 200, right: 320, confidence: 0.94 },
      confidence: 0.94,
    });
  });

  it("supports decisions dialect (/v1/decisions) for noul, choice, score, and box", async () => {
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        model: "gemini-decisions-1",
        decisions: [
          { id: "safe", probability: 0.35 },
          { id: "route", winner: "security", probabilities: [0.05, 0.15, 0.8] },
          { id: "risk", score: 2, confidence: 0.88 },
          {
            id: "submit_btn",
            bbox: { ymin: 10, ymax: 50, xmin: 20, xmax: 90, label: "Submit" },
          },
        ],
      });
    };

    const profile = makeProfile({
      protocol: "system_one",
      engine: "direct",
      baseUrl,
      modelId: "gemini-decisions-1",
      systemOneDialect: "decisions",
    });

    const result = await decideSystemOne(profile, "dec-key", allFourQuestions);

    expect(requests[0].url).toBe("/v1/decisions");
    expect(requests[0].body.input).toEqual({
      text: allFourQuestions.state,
      image_url: allFourQuestions.imageUrl,
    });
    expect(Array.isArray(requests[0].body.decisions)).toBe(true);

    expect(result.dialectUsed).toBe("decisions");
    // probability 0.35 < threshold 0.6 => value false
    expect(result.answers[0]).toMatchObject({
      id: "safe",
      type: "noul",
      probability: 0.35,
      value: false,
    });
    expect(result.answers[1]).toMatchObject({
      id: "route",
      type: "choice",
      choice: "security",
      probabilities: { auto: 0.05, peer: 0.15, security: 0.8 },
    });
    expect(result.answers[2]).toMatchObject({
      id: "risk",
      type: "score",
      score: 2,
      level: "high",
      confidence: 0.88,
    });
    expect(result.answers[3]).toMatchObject({
      id: "submit_btn",
      type: "box",
      box: { top: 10, bottom: 50, left: 20, right: 90, label: "Submit" },
    });
  });

  it("auto dialect infers decisions from URL and falls back to /v1/decisions on 404", async () => {
    routeHandler = (req, res) => {
      if (req.url === "/v1/systemone") {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      if (req.url === "/v1/decisions") {
        sendJson(res, 200, {
          decisions: [{ id: "q1", probability: 0.8 }],
        });
        return;
      }
      sendJson(res, 404, { error: "unknown" });
    };

    const profile = makeProfile({
      protocol: "system_one",
      engine: "direct",
      baseUrl,
      systemOneDialect: "auto",
    });

    const result = await decideSystemOne(profile, undefined, {
      state: "Check fallback",
      questions: [{ id: "q1", type: "noul", question: "Works?" }],
    });

    expect(requests.map((r) => r.url)).toEqual(["/v1/systemone", "/v1/decisions"]);
    expect(result.dialectUsed).toBe("decisions");
    expect(result.answers[0].value).toBe(true);
  });

  it("handles invokeModel() on system_one gracefully (guidance text and JSON decision wrapper)", async () => {
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        answers: [{ id: "ok", probability: 0.95 }],
      });
    };

    const profile = makeProfile({
      name: "guard",
      protocol: "system_one",
      engine: "direct",
      baseUrl,
      systemOneDialect: "systemone",
    });

    // Plain prompt -> returns clear guidance without making an invalid call
    const guidance = await invokeModel(profile, undefined, {
      messages: [{ role: "user", content: "Hello there" }],
    });
    expect(requests).toHaveLength(0);
    expect(guidance.text).toContain("decide");

    // Structured JSON prompt -> runs decideSystemOne
    const executed = await invokeModel(profile, undefined, {
      messages: [
        {
          role: "user",
          content: JSON.stringify({
            state: "Check safety",
            questions: [{ id: "ok", type: "noul", question: "Safe?" }],
          }),
        },
      ],
    });
    expect(requests).toHaveLength(1);
    const parsed = JSON.parse(executed.text) as { answers: Array<{ value: boolean }> };
    expect(parsed.answers[0].value).toBe(true);
  });
});

describe("testModelConnection", () => {
  it("probes all 5 HTTP protocols and skips HTTP for CLI bridge profiles", async () => {
    routeHandler = (req, res) => {
      if (req.url === "/v1/chat/completions") {
        sendJson(res, 200, {
          model: "gpt-4.1",
          choices: [{ finish_reason: "stop", message: { content: "pong" } }],
        });
      } else if (req.url === "/v1/responses") {
        sendJson(res, 200, {
          model: "gpt-5-codex",
          status: "completed",
          output_text: "pong",
        });
      } else if (req.url === "/v1/messages") {
        sendJson(res, 200, {
          model: "claude-sonnet-4-5",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "pong" }],
        });
      } else if (req.url.includes(":generateContent")) {
        sendJson(res, 200, {
          modelVersion: "gemini-2.5-pro",
          candidates: [
            { finishReason: "STOP", content: { parts: [{ text: "pong" }] } },
          ],
        });
      } else if (req.url === "/v1/systemone") {
        sendJson(res, 200, {
          model: "system-one-fast",
          answers: [{ id: "ping", probability: 0.99 }],
        });
      } else {
        sendJson(res, 404, { error: "unexpected" });
      }
    };

    const profiles: ModelProfile[] = [
      makeProfile({ name: "oai", protocol: "openai", modelId: "gpt-4.1" }),
      makeProfile({ name: "resp", protocol: "responses", modelId: "gpt-5-codex" }),
      makeProfile({ name: "ant", protocol: "anthropic", modelId: "claude-sonnet-4-5" }),
      makeProfile({ name: "gem", protocol: "gemini", modelId: "gemini-2.5-pro" }),
      makeProfile({
        name: "s1",
        protocol: "system_one",
        engine: "direct",
        modelId: "system-one-fast",
      }),
    ];

    for (const profile of profiles) {
      const result = await testModelConnection(profile, "sk-probe-key-12345");
      expect(result.ok).toBe(true);
      expect(result.protocol).toBe(profile.protocol);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      expect(result.replyPreview).toBeTruthy();
    }

    const cliOk = await testModelConnection(
      makeProfile({
        name: "node-cli",
        protocol: "anthropic",
        engine: "cli",
        baseUrl: "",
        cliBridge: { command: process.execPath, promptMode: "stdin" },
      }),
      undefined,
    );
    expect(cliOk.ok).toBe(true);
    expect(cliOk.message).toContain(process.execPath);

    const cliMissing = await testModelConnection(
      makeProfile({
        name: "missing-cli",
        protocol: "anthropic",
        engine: "cli",
        baseUrl: "",
        cliBridge: { command: "nonexistent-agy-mg-cli-xyz-999", promptMode: "stdin" },
      }),
      undefined,
    );
    expect(cliMissing.ok).toBe(false);
    expect(cliMissing.error).toContain("nonexistent-agy-mg-cli-xyz-999");
  });
});

describe("HTTP reliability, SSE parsing, and secret redaction", () => {
  it("automatically retries on transient HTTP 503 with Retry-After and succeeds", async () => {
    let attempts = 0;
    routeHandler = (_req, res) => {
      attempts++;
      if (attempts <= 2) {
        sendJson(
          res,
          503,
          { error: "Service temporarily overloaded" },
          { "Retry-After": "0" },
        );
        return;
      }
      sendJson(res, 200, {
        choices: [{ finish_reason: "stop", message: { content: "recovered" } }],
      });
    };

    const profile = makeProfile({ protocol: "openai", baseUrl });
    const res = await invokeModel(profile, "sk-retry-test", {
      messages: [{ role: "user", content: "hello" }],
    });

    expect(attempts).toBe(3);
    expect(res.text).toBe("recovered");
  });

  it("strictly redacts API keys and auth headers on 401 and 500 errors", async () => {
    const secretKey = "sk-super-secret-live-key-987654321";
    const altHeaderSecret = "x-custom-bearer-token-abcdef1234";

    routeHandler = (req, res) => {
      if (req.url === "/v1/chat/completions") {
        sendJson(res, 401, {
          error: `Unauthorized: invalid key ${secretKey} in Authorization: Bearer ${altHeaderSecret}`,
        });
        return;
      }
      sendJson(res, 500, {
        error: `Upstream crash for x-api-key: ${secretKey} at ?key=${secretKey}`,
      });
    };

    // 401 test via invokeModel
    const oaiProfile = makeProfile({
      protocol: "openai",
      baseUrl,
      headers: { Authorization: `Bearer ${altHeaderSecret}` },
    });

    let caught401: unknown;
    try {
      await invokeModel(oaiProfile, secretKey, {
        messages: [{ role: "user", content: "hi" }],
      });
    } catch (err) {
      caught401 = err;
    }

    expect(caught401).toBeInstanceOf(ProtocolError);
    const err401 = caught401 as ProtocolError;
    expect(err401.status).toBe(401);
    expect(err401.message).not.toContain(secretKey);
    expect(err401.message).not.toContain(altHeaderSecret);
    expect(err401.snippet).not.toContain(secretKey);
    expect(err401.snippet).not.toContain(altHeaderSecret);
    expect(err401.message).toContain("[REDACTED]");

    // 500 test via testModelConnection on Anthropic
    const antProfile = makeProfile({ protocol: "anthropic", baseUrl });
    const testRes = await testModelConnection(antProfile, secretKey);
    expect(testRes.ok).toBe(false);
    expect(testRes.statusCode).toBe(500);
    expect(testRes.message).not.toContain(secretKey);
    expect(testRes.error).not.toContain(secretKey);
    expect(testRes.error).toContain("[REDACTED]");
  });

  it("aborts cleanly when timeout is exceeded", async () => {
    routeHandler = (_req, res) => {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          sendJson(res, 200, { choices: [] });
        }
      }, 2000);
      res.on("close", () => clearTimeout(timer));
    };

    const profile = makeProfile({
      protocol: "openai",
      baseUrl,
      timeoutMs: 80,
    });

    await expect(
      invokeModel(profile, undefined, {
        messages: [{ role: "user", content: "slow" }],
      }),
    ).rejects.toMatchObject({
      name: "ProtocolError",
      code: "TIMEOUT",
    });
  });

  it("parses Server-Sent Events streams cleanly with postSse", async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: delta\ndata: {"text":"hel"}\n\n');
      res.write('event: delta\ndata: {"text":"lo"}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
    };

    const events: Array<{ event?: string; data: string }> = [];
    for await (const ev of postSse(
      `${baseUrl}/v1/stream`,
      { stream: true },
      { provider: "openai", headers: {} },
    )) {
      events.push(ev);
    }

    expect(events).toEqual([
      { event: "delta", id: undefined, data: '{"text":"hel"}' },
      { event: "delta", id: undefined, data: '{"text":"lo"}' },
      { event: undefined, id: undefined, data: "[DONE]" },
    ]);
  });

  it("fetches remote model catalogs across OpenAI, Anthropic, and Gemini endpoints with secret redaction", async () => {
    routeHandler = (req, res) => {
      if (req.method === "GET" && req.url === "/v1/models" && req.headers["anthropic-version"]) {
        sendJson(res, 200, {
          data: [
            { id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" },
            { id: "claude-opus-4-5", display_name: "Claude Opus 4.5" },
          ],
        });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/models") {
        sendJson(res, 200, {
          data: [
            { id: "deepseek-chat", owned_by: "deepseek" },
            { id: "gpt-4.1", owned_by: "openai" },
          ],
        });
        return;
      }
      if (req.method === "GET" && req.url.startsWith("/v1beta/models")) {
        sendJson(res, 200, {
          models: [
            {
              name: "models/gemini-2.5-pro",
              displayName: "Gemini 2.5 Pro",
              supportedGenerationMethods: ["generateContent", "countTokens"],
            },
            {
              name: "models/text-embedding-004",
              displayName: "Embedding Only",
              supportedGenerationMethods: ["embedContent"],
            },
          ],
        });
        return;
      }
      sendJson(res, 401, { error: "Invalid key sk-fetch-secret-999" });
    };

    const openaiRes = await fetchRemoteModels({
      protocol: "openai",
      baseUrl: `${baseUrl}/v1`,
      apiKey: "sk-fetch-secret-999",
    });
    expect(openaiRes.ok).toBe(true);
    expect(openaiRes.models.map((m) => m.id)).toEqual(["deepseek-chat", "gpt-4.1"]);

    const anthRes = await fetchRemoteModels({
      protocol: "anthropic",
      baseUrl,
      apiKey: "sk-ant-fetch-111",
    });
    expect(anthRes.ok).toBe(true);
    expect(anthRes.models[0]).toMatchObject({
      id: "claude-opus-4-5",
      displayName: "Claude Opus 4.5",
    });

    const gemRes = await fetchRemoteModels({
      protocol: "gemini",
      baseUrl,
      apiKey: "gem-key-222",
    });
    expect(gemRes.ok).toBe(true);
    expect(gemRes.models).toEqual([
      {
        id: "gemini-2.5-pro",
        displayName: "Gemini 2.5 Pro",
        supportedThinkingLevels: ["low", "medium", "high"],
      },
    ]);

    const errRes = await fetchRemoteModels({
      protocol: "openai",
      baseUrl: `${baseUrl}/bad-path/v1`,
      apiKey: "sk-fetch-secret-999",
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.error).not.toContain("sk-fetch-secret-999");
    expect(errRes.error).toContain("[REDACTED]");
  });

  it("probes tool-calling compatibility (supported vs plain-text-only)", async () => {
    let returnToolCall = true;
    routeHandler = (_req, res) => {
      if (returnToolCall) {
        sendJson(res, 200, {
          id: "cmpl-tool-probe",
          model: "mock-tool-capable",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_ping_1",
                    type: "function",
                    function: {
                      name: "echo_ping",
                      arguments: JSON.stringify({ token: "agy-mg-tool-ok" }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        });
      } else {
        sendJson(res, 200, {
          id: "cmpl-text-only",
          model: "mock-text-only",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "agy-mg-tool-ok" },
              finish_reason: "stop",
            },
          ],
        });
      }
    };

    const profile = makeProfile({
      protocol: "openai",
      baseUrl: `${baseUrl}/v1`,
      modelId: "mock-tool-capable",
    });

    const okProbe = await testModelToolCalling(profile, "sk-test");
    expect(okProbe.ok).toBe(true);
    expect(okProbe.supported).toBe(true);
    expect(okProbe.toolNameCalled).toBe("echo_ping");

    returnToolCall = false;
    const unsupportedProbe = await testModelToolCalling(profile, "sk-test");
    expect(unsupportedProbe.ok).toBe(true);
    expect(unsupportedProbe.supported).toBe(false);

    const sysOneProbe = await testModelToolCalling(
      makeProfile({ protocol: "system_one", engine: "direct", baseUrl }),
      "sk-test",
    );
    expect(sysOneProbe.supported).toBe(false);
  });

  it("streams OpenAI SSE chunks, echoes reasoning_content on tool turns, and sends vision images", async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-sse-1",
          model: "deepseek-v4",
          choices: [{ index: 0, delta: { reasoning_content: "Think 1. " } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-sse-1",
          model: "deepseek-v4",
          choices: [
            {
              index: 0,
              delta: {
                content: "Done.",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_stream_1",
                    type: "function",
                    function: { name: "read_", arguments: '{"pa' },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-sse-1",
          model: "deepseek-v4",
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: { name: "file", arguments: 'th":"a.ts"}' },
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            total_tokens: 120,
            prompt_tokens_details: { cached_tokens: 80 },
          },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    };

    const deltas: string[] = [];
    const profile = makeProfile({
      protocol: "openai",
      baseUrl: `${baseUrl}/v1`,
      modelId: "deepseek-v4",
    });

    const result = await invokeModel(profile, "sk-test", {
      messages: [
        {
          role: "user",
          content: "Inspect screenshot",
          images: [{ base64: "iVBORw0KGgo=", mimeType: "image/png" }],
        },
        {
          role: "assistant",
          content: "",
          reasoning: "Prior step reasoning",
          toolCalls: [{ id: "tc_prev", name: "list_dir", arguments: {} }],
        },
        { role: "tool", toolCallId: "tc_prev", content: "a.ts" },
      ],
      onDelta: (d) => {
        if (d.text) deltas.push(`T:${d.text}`);
        if (d.reasoning) deltas.push(`R:${d.reasoning}`);
      },
    });

    expect(requests[0].body.stream).toBe(true);
    const sentMessages = requests[0].body.messages as Array<Record<string, unknown>>;
    expect(sentMessages[0].content).toEqual([
      { type: "text", text: "Inspect screenshot" },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
    ]);
    expect(sentMessages[1].reasoning_content).toBe("Prior step reasoning");

    expect(result.streamed).toBe(true);
    expect(result.text).toBe("Done.");
    expect(result.reasoning).toBe("Think 1. ");
    expect(result.toolCalls).toEqual([
      {
        id: "call_stream_1",
        name: "read_file",
        arguments: { path: "a.ts" },
        rawArguments: '{"path":"a.ts"}',
      },
    ]);
    expect(result.usage?.cachedInputTokens).toBe(80);
    expect(deltas).toEqual(["R:Think 1. ", "T:Done."]);
  });

  it("supports Anthropic SSE streaming, prompt cache breakpoints, thinking signature round-trip, and images", async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_sse_1",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 200, cache_read_input_tokens: 150 },
          },
        })}\n\n`,
      );
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Deep thought" },
        })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig_xyz_123" },
        })}\n\n`,
      );
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "" },
        })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Looks sharp!" },
        })}\n\n`,
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 35 },
        })}\n\n`,
      );
      res.end();
    };

    const profile = makeProfile({
      protocol: "anthropic",
      baseUrl: `${baseUrl}/v1`,
      modelId: "claude-sonnet-4-5",
      reasoningEffort: "low",
    });

    const result = await invokeModel(profile, "sk-ant-test", {
      systemPrompt: "Audit carefully.",
      enablePromptCache: true,
      tools: [
        {
          name: "read_file",
          description: "Read file",
          parameters: { properties: { path: { type: "string" } } },
        },
      ],
      messages: [
        {
          role: "user",
          content: "Check UI",
          images: [{ base64: "AAAA", mimeType: "image/jpeg" }],
        },
        {
          role: "assistant",
          content: "",
          thinkingBlocks: [
            { type: "thinking", thinking: "Old thought", signature: "sig_prev" },
          ],
          toolCalls: [{ id: "toolu_1", name: "read_file", arguments: { path: "index.html" } }],
        },
        { role: "tool", toolCallId: "toolu_1", content: "<div/>" },
      ],
    });

    expect(requests[0].body.system).toEqual([
      {
        type: "text",
        text: "Audit carefully.",
        cache_control: { type: "ephemeral" },
      },
    ]);
    const sentTools = requests[0].body.tools as Array<Record<string, unknown>>;
    expect(sentTools[0].cache_control).toEqual({ type: "ephemeral" });

    const sentMsgs = requests[0].body.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    expect(sentMsgs[0].content[0]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: "AAAA" },
    });
    expect(sentMsgs[1].content[0]).toEqual({
      type: "thinking",
      thinking: "Old thought",
      signature: "sig_prev",
    });
    expect(sentMsgs[2].content[0].cache_control).toEqual({ type: "ephemeral" });

    expect(result.streamed).toBe(true);
    expect(result.text).toBe("Looks sharp!");
    expect(result.thinkingBlocks).toEqual([
      { type: "thinking", thinking: "Deep thought", signature: "sig_xyz_123" },
    ]);
    expect(result.usage?.cachedInputTokens).toBe(150);
    expect(result.usage?.inputTokens).toBe(350);
    expect(result.usage?.totalTokens).toBe(385);
  });

  it("supports Gemini SSE streaming, thoughtSignature round-trip, and inlineData images", async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          responseId: "gem-sse-1",
          modelVersion: "gemini-2.5-pro",
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: "Checking..." },
                  {
                    functionCall: { name: "glob_files", args: { pattern: "*.ts" } },
                    thoughtSignature: "tsig_999",
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 120,
            candidatesTokenCount: 15,
            cachedContentTokenCount: 90,
            totalTokenCount: 135,
          },
        })}\n\n`,
      );
      res.end();
    };

    const profile = makeProfile({
      protocol: "gemini",
      baseUrl,
      modelId: "gemini-2.5-pro",
    });

    const result = await invokeModel(profile, "AIzaTest", {
      stream: true,
      messages: [
        {
          role: "user",
          content: "Inspect image",
          images: [{ base64: "BBBB", mimeType: "image/webp" }],
        },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "g_1",
              name: "list_dir",
              arguments: {},
              thoughtSignature: "tsig_prev",
            },
          ],
        },
        { role: "tool", toolCallId: "g_1", toolName: "list_dir", content: "ok" },
      ],
    });

    expect(requests[0].url).toBe(
      "/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );
    const contents = requests[0].body.contents as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    expect(contents[0].parts[0]).toEqual({
      inlineData: { mimeType: "image/webp", data: "BBBB" },
    });
    expect(contents[1].parts[0]).toEqual({
      functionCall: { id: "g_1", name: "list_dir", args: {} },
      thoughtSignature: "tsig_prev",
    });

    expect(result.streamed).toBe(true);
    expect(result.toolCalls[0].thoughtSignature).toBe("tsig_999");
    expect(result.usage?.cachedInputTokens).toBe(90);
  });

  it("throws retryable STREAM_ERROR when SSE returns a mid-stream error payload", async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          error: { message: "upstream server_error mid-stream", type: "server_error" },
        })}\n\n`,
      );
      res.end();
    };

    const openaiProfile = makeProfile({
      protocol: "openai",
      baseUrl: `${baseUrl}/v1`,
      modelId: "deepseek-v4",
    });

    await expect(
      invokeModel(openaiProfile, "sk-test", {
        messages: [{ role: "user", content: "hello" }],
      }),
    ).rejects.toMatchObject({
      name: "ProtocolError",
      code: "STREAM_ERROR",
      retryable: true,
    });

    routeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: error\ndata: ${JSON.stringify({
          type: "error",
          error: { type: "overloaded_error", message: "Overloaded" },
        })}\n\n`,
      );
      res.end();
    };

    const anthProfile = makeProfile({
      protocol: "anthropic",
      baseUrl: `${baseUrl}/v1`,
      modelId: "claude-sonnet-4-5",
    });

    await expect(
      invokeModel(anthProfile, "sk-ant-test", {
        messages: [{ role: "user", content: "hello" }],
      }),
    ).rejects.toMatchObject({
      name: "ProtocolError",
      code: "STREAM_ERROR",
      retryable: true,
    });
  });

  it("retries HTTP 529 overloaded responses and honors Retry-After clamping + equal jitter", async () => {
    let attempts = 0;
    routeHandler = (_req, res) => {
      attempts++;
      if (attempts <= 2) {
        sendJson(
          res,
          529,
          { error: { type: "overloaded_error", message: "Anthropic overloaded" } },
          { "Retry-After": "0" },
        );
        return;
      }
      sendJson(res, 200, {
        id: "msg_529_ok",
        model: "claude-sonnet-4-5",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "recovered-from-529" }],
      });
    };

    const profile = makeProfile({
      protocol: "anthropic",
      baseUrl: `${baseUrl}/v1`,
      modelId: "claude-sonnet-4-5",
    });

    const res = await invokeModel(profile, "sk-ant-529", {
      stream: false,
      messages: [{ role: "user", content: "ping" }],
    });

    expect(attempts).toBe(3);
    expect(res.text).toBe("recovered-from-529");

    // Verify Retry-After honors values up to MAX_RETRY_AFTER_MS (10s) and clamps > 10s
    expect(computeRetryDelayMs(0, "8", 200, 5_000)).toBe(8_000);
    expect(computeRetryDelayMs(0, "60", 200, 5_000)).toBe(MAX_RETRY_AFTER_MS);
    expect(computeRetryDelayMs(0, "0", 200, 5_000)).toBe(0);

    // Verify equal jitter stays within [0.5x, 1.0x] of exponential cap
    for (let i = 0; i < 20; i++) {
      const d = computeRetryDelayMs(2, null, 200, 5_000); // exp = 800
      expect(d).toBeGreaterThanOrEqual(400);
      expect(d).toBeLessThanOrEqual(800);
    }
  });

  it("retries TIMEOUT up to maxRetries and enforces timeout through non-SSE response body reads", async () => {
    // 1. TIMEOUT retry succeeds on second attempt
    let timeoutAttempts = 0;
    routeHandler = (_req, res) => {
      timeoutAttempts++;
      if (timeoutAttempts === 1) {
        const timer = setTimeout(() => {
          if (!res.writableEnded) sendJson(res, 200, { ok: true });
        }, 1000);
        res.on("close", () => clearTimeout(timer));
        return;
      }
      sendJson(res, 200, { ok: true });
    };

    const retryRes = await postJson<{ ok: boolean }>(
      `${baseUrl}/v1/test-timeout-retry`,
      { ping: 1 },
      { provider: "openai", headers: {}, timeoutMs: 80, maxRetries: 2 },
    );
    expect(timeoutAttempts).toBe(2);
    expect(retryRes.attempts).toBe(2);
    expect(retryRes.data).toEqual({ ok: true });

    // 2. Non-SSE body timeout: headers arrive immediately as 200 application/json, body stalls
    routeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"partial":');
      const timer = setTimeout(() => {
        if (!res.writableEnded) res.end("true}");
      }, 2000);
      res.on("close", () => clearTimeout(timer));
    };

    const startJson = Date.now();
    await expect(
      postJson(
        `${baseUrl}/v1/stalled-body`,
        { ping: 1 },
        { provider: "openai", headers: {}, timeoutMs: 80, maxRetries: 0 },
      ),
    ).rejects.toMatchObject({
      name: "ProtocolError",
      code: "TIMEOUT",
      retryable: true,
    });
    expect(Date.now() - startJson).toBeLessThan(1000);

    const startDual = Date.now();
    await expect(
      postJsonOrSse(
        `${baseUrl}/v1/stalled-body-dual`,
        { ping: 1 },
        { provider: "openai", headers: {}, timeoutMs: 80, maxRetries: 0 },
      ),
    ).rejects.toMatchObject({
      name: "ProtocolError",
      code: "TIMEOUT",
      retryable: true,
    });
    expect(Date.now() - startDual).toBeLessThan(1000);
  });

  it("cancels SSE reader cleanly on idle timeout and enforces max SSE buffer cap", async () => {
    // 1. Buffer cap overflow
    const bigChunk = new TextEncoder().encode(`data: ${"x".repeat(2048)}`);
    let overflowCancelled = false;
    const overflowStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bigChunk);
      },
      cancel() {
        overflowCancelled = true;
      },
    });

    const consumeOverflow = async () => {
      for await (const _ev of parseSseStream(overflowStream, {
        provider: "test-sse",
        maxBufferChars: 1024,
      })) {
        // should throw before yielding
      }
    };

    await expect(consumeOverflow()).rejects.toMatchObject({
      name: "ProtocolError",
      code: "STREAM_BUFFER_OVERFLOW",
      retryable: false,
    });
    expect(overflowCancelled).toBe(true);

    // 2. Idle timeout cleanly cancels reader before releasing lock
    let idleCancelled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      start() {
        // never enqueues or closes
      },
      cancel() {
        idleCancelled = true;
      },
    });

    const consumeIdle = async () => {
      for await (const _ev of parseSseStream(stalledStream, {
        provider: "test-sse",
        idleTimeoutMs: 60,
      })) {
        // should timeout
      }
    };

    await expect(consumeIdle()).rejects.toMatchObject({
      name: "ProtocolError",
      code: "TIMEOUT",
      retryable: true,
    });
    expect(idleCancelled).toBe(true);

    // 3. External AbortSignal cleanly cancels reader before releasing lock
    let abortCancelled = false;
    const abortableStream = new ReadableStream<Uint8Array>({
      start() {
        // stays open until aborted
      },
      cancel() {
        abortCancelled = true;
      },
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("user cancelled")), 25);

    const consumeAbort = async () => {
      for await (const _ev of parseSseStream(abortableStream, {
        provider: "test-sse",
        signal: ac.signal,
      })) {
        // should abort
      }
    };

    await expect(consumeAbort()).rejects.toMatchObject({
      name: "ProtocolError",
      code: "ABORTED",
      retryable: false,
    });
    expect(abortCancelled).toBe(true);
  });

  it("throws retryable STREAM_ERROR on OpenAI Responses SSE response.failed events", async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: response.failed\ndata: ${JSON.stringify({
          type: "response.failed",
          response: {
            id: "resp_fail_1",
            status: "failed",
            error: {
              code: "server_error",
              message: "Upstream responses worker crashed",
            },
          },
        })}\n\n`,
      );
      res.end();
    };

    const respProfile = makeProfile({
      protocol: "responses",
      baseUrl: `${baseUrl}/v1`,
      modelId: "gpt-5-codex",
    });

    await expect(
      invokeModel(respProfile, "sk-resp-test", {
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      }),
    ).rejects.toMatchObject({
      name: "ProtocolError",
      code: "STREAM_ERROR",
      retryable: true,
      message: expect.stringContaining("Upstream responses worker crashed"),
    });

    // Also handle top-level parsed.error.message on response.failed
    routeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: response.failed\ndata: ${JSON.stringify({
          type: "response.failed",
          error: { message: "Top-level failed payload" },
        })}\n\n`,
      );
      res.end();
    };

    await expect(
      invokeModel(respProfile, "sk-resp-test", {
        stream: true,
        messages: [{ role: "user", content: "hello again" }],
      }),
    ).rejects.toMatchObject({
      name: "ProtocolError",
      code: "STREAM_ERROR",
      retryable: true,
      message: expect.stringContaining("Top-level failed payload"),
    });
  });

  it("enforces image magic-byte validation, rejects SVG, and blocks workspace path escapes", async () => {
    expect(inferImageMimeType("vector.svg")).not.toBe("image/svg+xml");

    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-mg-img-"));
    const workspaceDir = path.join(rootDir, "workspace");
    const outsideDir = path.join(rootDir, "outside");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    try {
      const validPngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      ]);
      const validJpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const validGifBytes = Buffer.from("GIF89a\x01\x00\x01\x00", "binary");
      const validWebpBytes = Buffer.concat([
        Buffer.from("RIFF", "ascii"),
        Buffer.from([0x24, 0x00, 0x00, 0x00]),
        Buffer.from("WEBP", "ascii"),
        Buffer.from("VP8 ", "ascii"),
      ]);
      const validBmpBytes = Buffer.from([
        0x42, 0x4d, 0x3a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00,
        0x00, 0x00,
      ]);

      await fs.writeFile(path.join(workspaceDir, "ok.png"), validPngBytes);
      await fs.writeFile(path.join(workspaceDir, "ok.jpg"), validJpegBytes);
      await fs.writeFile(path.join(workspaceDir, "ok.gif"), validGifBytes);
      await fs.writeFile(path.join(workspaceDir, "ok.webp"), validWebpBytes);
      await fs.writeFile(path.join(workspaceDir, "ok.bmp"), validBmpBytes);
      await fs.writeFile(
        path.join(workspaceDir, "fake.png"),
        "SECRET_API_KEY=not-an-image",
        "utf8",
      );
      await fs.writeFile(
        path.join(workspaceDir, "icon.svg"),
        "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
        "utf8",
      );
      await fs.writeFile(path.join(outsideDir, "secret.png"), validPngBytes);

      const resolved = await resolveImageAttachments(
        ["ok.png", "ok.jpg", "ok.gif", "ok.webp", "ok.bmp"],
        workspaceDir,
      );
      expect(resolved.map((r) => r.mimeType)).toEqual([
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "image/bmp",
      ]);

      // Non-image text disguised as .png must be rejected
      await expect(
        resolveImageAttachments(["fake.png"], workspaceDir),
      ).rejects.toThrow(/magic bytes|Unsupported or invalid image/i);

      // SVG files must be rejected
      await expect(
        resolveImageAttachments(["icon.svg"], workspaceDir),
      ).rejects.toThrow(/magic bytes|Unsupported or invalid image/i);

      // Relative path escape outside cwd must be rejected
      await expect(
        resolveImageAttachments(["../outside/secret.png"], workspaceDir),
      ).rejects.toThrow(/outside the allowed workspace/i);

      // Absolute path outside cwd must be rejected
      await expect(
        resolveImageAttachments(
          [path.join(outsideDir, "secret.png")],
          workspaceDir,
        ),
      ).rejects.toThrow(/outside the allowed workspace/i);
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("auto-negotiates OpenAI HTTP 400 quirks, caches them per baseUrl|modelId, widens max_completion_tokens, and handles missing tc.index", async () => {
    clearOpenAiQuirksCache();

    // 1. Auto-negotiate unsupported temperature, max_tokens -> max_completion_tokens, reasoning_effort, reasoning_content
    let callCount = 0;
    routeHandler = (req, res) => {
      callCount++;
      const body = req.body as Record<string, unknown>;
      const msgs = (body.messages as Array<Record<string, unknown>>) ?? [];
      const hasReasoningContent = msgs.some((m) => "reasoning_content" in m);
      if ("temperature" in body || "max_tokens" in body || "reasoning_effort" in body || hasReasoningContent) {
        sendJson(res, 400, {
          error: {
            message:
              "Unsupported parameters: temperature, reasoning_effort, reasoning_content. Use max_completion_tokens instead of max_tokens.",
          },
        });
        return;
      }
      sendJson(res, 200, {
        id: `chatcmpl-quirk-${callCount}`,
        choices: [{ finish_reason: "stop", message: { content: "negotiated-ok" } }],
      });
    };

    const quirkProfile = makeProfile({
      protocol: "openai",
      baseUrl: `${baseUrl}/relay/v1`,
      modelId: "custom-strict-model",
      temperature: 0.3,
      maxTokens: 1024,
      reasoningEffort: "medium",
    });

    const first = await invokeModel(quirkProfile, "sk-test", {
      stream: false,
      messages: [
        { role: "user", content: "run" },
        {
          role: "assistant",
          content: "",
          reasoning: "prior thinking",
          toolCalls: [{ id: "tc_1", name: "list_dir", arguments: {} }],
        },
        { role: "tool", toolCallId: "tc_1", content: "ok" },
      ],
    });
    expect(first.text).toBe("negotiated-ok");
    expect(callCount).toBe(2); // 1st failed 400, 2nd succeeded with negotiated payload
    expect(requests[1].body.temperature).toBeUndefined();
    expect(requests[1].body.max_tokens).toBeUndefined();
    expect(requests[1].body.max_completion_tokens).toBe(1024);
    expect(requests[1].body.reasoning_effort).toBeUndefined();
    expect(
      (requests[1].body.messages as Array<Record<string, unknown>>)[1].reasoning_content,
    ).toBeUndefined();

    // Second call uses cached quirks immediately (zero 400 round-trips)
    const second = await invokeModel(quirkProfile, "sk-test", {
      stream: false,
      messages: [{ role: "user", content: "second" }],
    });
    expect(second.text).toBe("negotiated-ok");
    expect(callCount).toBe(3);

    // 2. Widened shouldUseMaxCompletionTokens applies on proxies/relays for openai/o3-mini
    requests = [];
    routeHandler = (_req, res) => {
      sendJson(res, 200, {
        id: "chatcmpl-o3",
        choices: [{ finish_reason: "stop", message: { content: "o3-ok" } }],
      });
    };
    const proxyO3 = makeProfile({
      protocol: "openai",
      baseUrl: `${baseUrl}/openrouter/v1`,
      modelId: "openai/o3-mini",
      maxTokens: 2048,
    });
    await invokeModel(proxyO3, "sk-test", {
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(requests[0].body.max_completion_tokens).toBe(2048);
    expect(requests[0].body.max_tokens).toBeUndefined();

    // 3. Streamed tool call deltas missing tc.index reuse last active tool index
    routeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  { id: "call_noindex_1", type: "function", function: { name: "read_file", arguments: '{"pa' } },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              delta: {
                tool_calls: [
                  { function: { arguments: 'th":"README.md"}' } },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    };

    const streamedNoIndex = await invokeModel(
      makeProfile({ protocol: "openai", baseUrl: `${baseUrl}/v1`, modelId: "deepseek-chat" }),
      "sk-test",
      { stream: true, messages: [{ role: "user", content: "read readme" }] },
    );
    expect(streamedNoIndex.toolCalls).toEqual([
      {
        id: "call_noindex_1",
        name: "read_file",
        arguments: { path: "README.md" },
        rawArguments: '{"path":"README.md"}',
      },
    ]);
  });

  it("omits temperature on Responses reasoning, includes summary:auto, and handles response.output_item.done SSE", async () => {
    routeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: response.output_item.done\ndata: ${JSON.stringify({
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "reasoning",
            summary: [{ type: "summary_text", text: "Analyzed request." }],
          },
        })}\n\n`,
      );
      res.write(
        `event: response.output_item.done\ndata: ${JSON.stringify({
          type: "response.output_item.done",
          output_index: 1,
          item: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Calling tool now." }],
          },
        })}\n\n`,
      );
      res.write(
        `event: response.output_item.done\ndata: ${JSON.stringify({
          type: "response.output_item.done",
          output_index: 2,
          item: {
            type: "function_call",
            id: "fc_done_1",
            call_id: "call_done_1",
            name: "read_file",
            arguments: '{"path":"src/index.ts"}',
          },
        })}\n\n`,
      );
      res.end();
    };

    const profile = makeProfile({
      protocol: "responses",
      baseUrl: `${baseUrl}/v1`,
      modelId: "o3-mini",
      temperature: 0.5,
      reasoningEffort: "medium",
    });

    const res = await invokeModel(profile, "sk-resp", {
      stream: true,
      messages: [{ role: "user", content: "check index" }],
    });

    expect(requests[0].body.temperature).toBeUndefined();
    expect(requests[0].body.reasoning).toEqual({ effort: "medium", summary: "auto" });
    expect(res.text).toBe("Calling tool now.");
    expect(res.reasoning).toBe("Analyzed request.");
    expect(res.finishReason).toBe("tool_calls");
    expect(res.toolCalls).toEqual([
      {
        id: "call_done_1",
        name: "read_file",
        arguments: { path: "src/index.ts" },
        rawArguments: '{"path":"src/index.ts"}',
      },
    ]);
  });

  it("inlines local $ref/$defs in sanitizeGeminiSchema, defaults Gemini to streaming, and avoids thinkingBudget:0 on gemini-2.5-pro", async () => {
    const schemaWithRefs: Record<string, unknown> = {
      type: "object",
      $defs: {
        Filter: {
          type: "object",
          properties: {
            field: { type: "string" },
            node: { $ref: "#/$defs/Filter" },
          },
          required: ["field"],
        },
      },
      properties: {
        filter: { $ref: "#/$defs/Filter", description: "Root filter" },
      },
      required: ["filter"],
    };
    const snapshot = JSON.stringify(schemaWithRefs);
    const sanitized = sanitizeGeminiSchema(schemaWithRefs);
    expect(JSON.stringify(schemaWithRefs)).toBe(snapshot);
    expect(sanitized.$defs).toBeUndefined();
    const filterSchema = (sanitized.properties as Record<string, Record<string, unknown>>).filter;
    expect(filterSchema.type).toBe("object");
    expect(filterSchema.description).toBe("Root filter");
    expect(filterSchema.required).toEqual(["field"]);
    expect((filterSchema.properties as Record<string, Record<string, unknown>>).field).toEqual({
      type: "string",
    });

    // Default Gemini request streams via :streamGenerateContent?alt=sse and omits thinkingBudget:0 on gemini-2.5-pro
    routeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: "streamed-gem" }] } }],
        })}\n\n`,
      );
      res.end();
    };

    const gemPro = makeProfile({
      protocol: "gemini",
      baseUrl,
      modelId: "gemini-2.5-pro",
      reasoningEffort: "none",
    });
    const gemRes = await invokeModel(gemPro, "AIzaKey", {
      messages: [{ role: "user", content: "hi" }],
    });
    expect(requests[0].url).toBe(
      "/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );
    expect(
      (requests[0].body.generationConfig as Record<string, unknown> | undefined)?.thinkingConfig,
    ).toBeUndefined();
    expect(gemRes.text).toBe("streamed-gem");
    expect(gemRes.streamed).toBe(true);
  });

  it("paginates Anthropic & Gemini catalogs, parses capabilities/pricing metadata, and omits temperature on reasoning tool probes", async () => {
    routeHandler = (req, res) => {
      if (req.headers["anthropic-version"] && req.url === "/v1/models") {
        sendJson(res, 200, {
          data: [{ id: "claude-opus-4-6", display_name: "Claude Opus 4.6" }],
          has_more: true,
          last_id: "claude-opus-4-6",
        });
        return;
      }
      if (req.headers["anthropic-version"] && req.url === "/v1/models?after_id=claude-opus-4-6") {
        sendJson(res, 200, {
          data: [{ id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" }],
          has_more: false,
        });
        return;
      }
      if (req.url === "/v1beta/models?pageSize=200") {
        sendJson(res, 200, {
          models: [
            {
              name: "models/gemini-custom-nothink",
              displayName: "NoThink",
              supportedGenerationMethods: ["generateContent"],
              thinking: false,
              inputTokenLimit: 1_048_576,
              outputTokenLimit: 8192,
            },
          ],
          nextPageToken: "page_2_tok",
        });
        return;
      }
      if (req.url === "/v1beta/models?pageSize=200&pageToken=page_2_tok") {
        sendJson(res, 200, {
          models: [
            {
              name: "models/gemini-2.5-pro",
              displayName: "Gemini 2.5 Pro",
              supportedGenerationMethods: ["generateContent"],
              inputTokenLimit: 2_000_000,
              outputTokenLimit: 65536,
            },
          ],
        });
        return;
      }
      if (req.url === "/openrouter/v1/models") {
        sendJson(res, 200, {
          data: [
            {
              id: "anthropic/claude-sonnet-4.5",
              name: "Claude Sonnet 4.5",
              context_length: 200_000,
              top_provider: { max_completion_tokens: 16_384 },
              pricing: {
                prompt: "0.000003",
                completion: "0.000015",
                input_cache_read: "0.0000003",
                input_cache_write: "0.00000375",
              },
              supported_parameters: ["tools", "reasoning", "temperature"],
              architecture: { input_modalities: ["text", "image"] },
            },
          ],
        });
        return;
      }
      if (req.url === "/v1/chat/completions") {
        sendJson(res, 200, {
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "call_r1",
                    type: "function",
                    function: { name: "echo_ping", arguments: '{"token":"agy-mg-tool-ok"}' },
                  },
                ],
              },
            },
          ],
        });
        return;
      }
      sendJson(res, 404, { error: "unexpected" });
    };

    const anthCatalog = await fetchRemoteModels({
      protocol: "anthropic",
      baseUrl,
      apiKey: "sk-ant-key",
    });
    expect(anthCatalog.ok).toBe(true);
    expect(anthCatalog.models.map((m) => m.id)).toEqual([
      "claude-opus-4-6",
      "claude-sonnet-4-6",
    ]);

    const gemCatalog = await fetchRemoteModels({
      protocol: "gemini",
      baseUrl,
      apiKey: "AIzaKey",
    });
    expect(gemCatalog.ok).toBe(true);
    expect(gemCatalog.models).toEqual([
      {
        id: "gemini-2.5-pro",
        displayName: "Gemini 2.5 Pro",
        supportedThinkingLevels: ["low", "medium", "high"],
        contextWindow: 2_000_000,
        maxOutputTokens: 65536,
      },
      {
        id: "gemini-custom-nothink",
        displayName: "NoThink",
        supportedThinkingLevels: [],
        contextWindow: 1_048_576,
        maxOutputTokens: 8192,
      },
    ]);

    const orCatalog = await fetchRemoteModels({
      protocol: "openai",
      baseUrl: `${baseUrl}/openrouter/v1`,
      apiKey: "sk-or-key",
    });
    expect(orCatalog.ok).toBe(true);
    expect(orCatalog.models[0]).toMatchObject({
      id: "anthropic/claude-sonnet-4.5",
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      supportsTools: true,
      supportsVision: true,
      pricing: {
        inputPer1M: 3,
        outputPer1M: 15,
        cachedInputPer1M: 0.3,
        cacheWritePer1M: 3.75,
      },
    });

    // Reasoning model tool probe omits temperature: 0
    requests = [];
    const probe = await testModelToolCalling(
      makeProfile({ protocol: "openai", baseUrl, modelId: "o3-mini" }),
      "sk-test",
    );
    expect(probe.ok).toBe(true);
    expect(probe.supported).toBe(true);
    expect(requests[0].body.temperature).toBeUndefined();
  });
});
