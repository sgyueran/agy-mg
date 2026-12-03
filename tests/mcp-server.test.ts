import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.js";
import { loadConfig } from "../src/config/store.js";
import {
  APP_RESOURCE_MIME_TYPE,
  APP_RESOURCE_URI,
  loadAppHtml,
} from "../src/server/app-html.js";
import {
  createAgyMgServer,
  formatParallelTextSummary,
  parallelSummaryBudget,
} from "../src/server/index.js";
import type { ParallelRunResult, WorkerRunResult } from "../src/types.js";

interface MockHttpServer {
  url: string;
  requests: Array<{ path: string; headers: http.IncomingHttpHeaders; body: unknown }>;
  waitForSlowRequestStart: () => Promise<void>;
  waitForSlowRequestAbort: () => Promise<void>;
  close: () => Promise<void>;
}

async function startMockServer(): Promise<MockHttpServer> {
  const requests: Array<{
    path: string;
    headers: http.IncomingHttpHeaders;
    body: unknown;
  }> = [];
  const openTimers = new Set<NodeJS.Timeout>();
  const slowStartResolvers: Array<() => void> = [];
  const slowAbortResolvers: Array<() => void> = [];
  let slowStarted = false;
  let slowAborted = false;

  const notifySlowStart = () => {
    slowStarted = true;
    while (slowStartResolvers.length > 0) slowStartResolvers.shift()?.();
  };
  const notifySlowAbort = () => {
    slowAborted = true;
    while (slowAbortResolvers.length > 0) slowAbortResolvers.shift()?.();
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = raw;
      }
      const reqPath = req.url ?? "/";
      requests.push({ path: reqPath, headers: req.headers, body });

      if (req.method === "GET" && reqPath.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "mock-gpt", owned_by: "mock" },
              { id: "mock-deepseek", owned_by: "mock" },
            ],
          }),
        );
        return;
      }

      if (reqPath.endsWith("/chat/completions")) {
        const b = body as {
          messages?: Array<{ role: string; content?: string }>;
          tools?: Array<{ function?: { name?: string } }>;
        };
        const msgs = b.messages ?? [];
        const hasToolResult = msgs.some((m) => m.role === "tool");
        const lastUser = [...msgs].reverse().find((m) => m.role === "user")?.content ?? "";

        // Hold request open until client aborts (for cancel & abort-propagation tests)
        if (lastUser.includes("HOLD_UNTIL_ABORT")) {
          notifySlowStart();
          const timer = setTimeout(() => {
            openTimers.delete(timer);
            if (!res.writableEnded) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  id: "chatcmpl-slow-done",
                  model: "mock-gpt",
                  choices: [
                    {
                      index: 0,
                      message: { role: "assistant", content: "Slow request timed out naturally." },
                      finish_reason: "stop",
                    },
                  ],
                  usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
                }),
              );
            }
          }, 10_000);
          openTimers.add(timer);
          req.on("close", () => {
            if (!res.writableEnded) {
              clearTimeout(timer);
              openTimers.delete(timer);
              notifySlowAbort();
            }
          });
          return;
        }

        // Long multi-line summary response for parallel summary truncation test
        if (lastUser.includes("LONG_SUMMARY")) {
          const longBody = [
            "## Research Findings",
            "1. Finding alpha: " + "A".repeat(400),
            "2. Finding beta: " + "B".repeat(400),
            "3. Finding gamma: " + "C".repeat(400),
          ].join("\n");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-long-summary",
              model: "mock-gpt",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: longBody },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 50, completion_tokens: 300, total_tokens: 350 },
            }),
          );
          return;
        }

        // Tool-calling compatibility probe
        if (b.tools?.some((t) => t.function?.name === "echo_ping")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-tool-probe",
              model: "mock-gpt",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_echo_1",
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
            }),
          );
          return;
        }

        // Connectivity probe or plain ask without tools
        if (!b.tools || b.tools.length === 0) {
          const reply = lastUser.includes("ping")
            ? "pong"
            : `Echo: ${lastUser.slice(0, 80)}`;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-mock-ask",
              model: "mock-gpt",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: reply },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
            }),
          );
          return;
        }

        // Agent loop turn 1: write a file in workspace
        if (!hasToolResult) {
          const targetFile = lastUser.includes("second.txt") ? "second.txt" : "hello.txt";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-mock-tool",
              model: "mock-gpt",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: "Writing requested file.",
                    tool_calls: [
                      {
                        id: "call_write_1",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            path: targetFile,
                            content: `created by agy-mg worker for ${targetFile}\n`,
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
            }),
          );
          return;
        }

        // Agent loop turn 2: final summary
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-mock-done",
            model: "mock-gpt",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "Completed file creation cleanly.",
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 45, completion_tokens: 15, total_tokens: 60 },
          }),
        );
        return;
      }

      if (reqPath.endsWith("/v1/systemone")) {
        const b = body as {
          model?: string;
          questions?: Array<{ id: string; type: string; options?: string[] }>;
        };
        const answers = (b.questions ?? []).map((q) => {
          if (q.type === "noul") {
            return { id: q.id, type: "noul", probability: 0.92, value: true };
          }
          if (q.type === "choice") {
            const winner = q.options?.[0] ?? "proceed";
            return {
              id: q.id,
              type: "choice",
              choice: winner,
              probabilities: { [winner]: 0.88 },
            };
          }
          if (q.type === "score") {
            return { id: q.id, type: "score", score: 4.5, level: "high" };
          }
          return {
            id: q.id,
            type: "box",
            box: { top: 0.1, left: 0.1, bottom: 0.5, right: 0.5 },
          };
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: b.model ?? "system-one-mock",
            answers,
            usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
          }),
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `Unexpected path: ${reqPath}` }));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock HTTP server");
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    waitForSlowRequestStart: () =>
      slowStarted
        ? Promise.resolve()
        : new Promise<void>((resolve) => slowStartResolvers.push(resolve)),
    waitForSlowRequestAbort: () =>
      slowAborted
        ? Promise.resolve()
        : new Promise<void>((resolve) => slowAbortResolvers.push(resolve)),
    close: () => {
      for (const t of openTimers) clearTimeout(t);
      openTimers.clear();
      return new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

describe("agy-mg MCP server, MCP App tools, and CLI", () => {
  let tempRoot: string;
  let dataDir: string;
  let workDir: string;
  let mockHttp: MockHttpServer;
  let client: Client;
  let closeMcp: () => Promise<void>;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-mg-mcp-test-"));
    dataDir = path.join(tempRoot, "data");
    workDir = path.join(tempRoot, "workspace");
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(workDir, { recursive: true });

    mockHttp = await startMockServer();

    const server = createAgyMgServer({ dataDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "agy-mg-test-client", version: "1.0.0" });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    closeMcp = async () => {
      await client.close();
      await server.close();
    };
  });

  afterEach(async () => {
    await closeMcp();
    await mockHttp.close();
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("registers all model-visible tools, app-only tools, and MCP App UI resource metadata", async () => {
    const toolsRes = await client.listTools();
    const byName = new Map(toolsRes.tools.map((t) => [t.name, t]));

    for (const expected of [
      "dispatch",
      "parallel",
      "ask",
      "decide",
      "models",
      "panel",
      "app_get_state",
      "app_save_model",
      "app_delete_model",
      "app_test_model",
      "app_test_tools",
      "app_fetch_remote_models",
      "app_batch_save_models",
      "app_update_settings",
      "app_get_run_detail",
      "app_list_active_runs",
      "app_cancel_run",
      "app_run_doctor",
      "app_get_usage_stats",
      "app_import_magpie",
    ]) {
      expect(byName.has(expected), `tool ${expected} should be registered`).toBe(true);
    }

    // Tool annotations on model-visible tools
    expect(byName.get("dispatch")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(byName.get("parallel")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(byName.get("ask")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    });
    expect(byName.get("decide")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    });
    expect(byName.get("models")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(byName.get("panel")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });

    // Panel entrypoints & UI resource URI
    const panelMeta = byName.get("panel")?._meta as Record<string, unknown>;
    expect(panelMeta?.ui).toEqual({ resourceUri: APP_RESOURCE_URI });
    expect(panelMeta?.["com.google.antigravity/ui"]).toEqual({
      entrypoints: [
        { type: "aux_pane", title: "agy-mg 模型" },
        { type: "global", title: "agy-mg 模型" },
      ],
    });

    // Dispatch & parallel inline card resource URI
    expect((byName.get("dispatch")?._meta as Record<string, unknown>)?.ui).toEqual({
      resourceUri: APP_RESOURCE_URI,
    });
    expect((byName.get("parallel")?._meta as Record<string, unknown>)?.ui).toEqual({
      resourceUri: APP_RESOURCE_URI,
    });

    // App-only visibility
    for (const appTool of [
      "app_get_state",
      "app_save_model",
      "app_delete_model",
      "app_test_model",
      "app_test_tools",
      "app_fetch_remote_models",
      "app_batch_save_models",
      "app_update_settings",
      "app_get_run_detail",
      "app_list_active_runs",
      "app_cancel_run",
      "app_run_doctor",
      "app_get_usage_stats",
      "app_import_magpie",
    ]) {
      const meta = byName.get(appTool)?._meta as Record<string, unknown>;
      expect(meta?.ui).toEqual({ visibility: ["app"] });
    }

    // Resource listing & reading
    const resourcesRes = await client.listResources();
    const panelRes = resourcesRes.resources.find((r) => r.uri === APP_RESOURCE_URI);
    expect(panelRes).toBeDefined();
    expect(panelRes?.mimeType).toBe(APP_RESOURCE_MIME_TYPE);
    expect((panelRes?._meta as Record<string, unknown>)?.ui).toEqual({
      prefersBorder: false,
    });

    const readRes = await client.readResource({ uri: APP_RESOURCE_URI });
    expect(readRes.contents.length).toBe(1);
    const first = readRes.contents[0] as {
      uri: string;
      mimeType?: string;
      text?: string;
    };
    expect(first.mimeType).toBe(APP_RESOURCE_MIME_TYPE);
    expect(first.text).toContain("<!doctype html>");

    // Panel must work when called with empty {} (entrypoint launch contract)
    const openPanel = await client.callTool({ name: "panel", arguments: {} });
    expect(openPanel.isError).not.toBe(true);
    const panelStruct = openPanel.structuredContent as Record<string, unknown>;
    expect(panelStruct.kind).toBe("panel_state");
    expect(Array.isArray(panelStruct.presets)).toBe(true);
    expect(Array.isArray(panelStruct.activeRuns)).toBe(true);
  });

  it("handles models CRUD and strictly masks API secrets across all outputs", async () => {
    const rawSecret = "sk-top-secret-key-987654321";

    const addRes = await client.callTool({
      name: "models",
      arguments: {
        action: "add",
        name: "worker",
        protocol: "openai",
        engine: "agent",
        baseUrl: `${mockHttp.url}/v1`,
        modelId: "mock-gpt",
        apiKey: rawSecret,
      },
    });
    expect(addRes.isError).not.toBe(true);
    const addSerialized = JSON.stringify(addRes);
    expect(addSerialized).not.toContain(rawSecret);
    const addProfile = (addRes.structuredContent as Record<string, unknown>)
      .profile as Record<string, unknown>;
    expect(addProfile.apiKeyMasked).toBe("sk-t...4321");
    expect(addProfile.hasApiKey).toBe(true);

    const listRes = await client.callTool({
      name: "models",
      arguments: { action: "list" },
    });
    expect(JSON.stringify(listRes)).not.toContain(rawSecret);

    // Update description without apiKey -> must preserve rawSecret on disk
    const updRes = await client.callTool({
      name: "models",
      arguments: {
        action: "update",
        name: "worker",
        description: "Updated coding worker",
      },
    });
    expect(updRes.isError).not.toBe(true);
    expect(JSON.stringify(updRes)).not.toContain(rawSecret);

    const diskAfterUpdate = await loadConfig(dataDir);
    expect(diskAfterUpdate.models.worker?.apiKey).toBe(rawSecret);
    expect(diskAfterUpdate.models.worker?.description).toBe("Updated coding worker");

    // Live connectivity test against mock HTTP server
    const testRes = await client.callTool({
      name: "models",
      arguments: { action: "test", name: "worker" },
    });
    expect(testRes.isError).not.toBe(true);
    const testResult = (testRes.structuredContent as Record<string, unknown>)
      .result as Record<string, unknown>;
    expect(testResult.ok).toBe(true);
    expect(testResult.replyPreview).toBe("pong");

    // Remove alias
    const rmRes = await client.callTool({
      name: "models",
      arguments: { action: "remove", name: "worker" },
    });
    expect(rmRes.isError).not.toBe(true);
    const diskAfterRemove = await loadConfig(dataDir);
    expect(diskAfterRemove.models.worker).toBeUndefined();
  });

  it("supports app_get_state and app_save_model preserving secret on partial/masked updates", async () => {
    const rawSecret = "sk-panel-secret-abcdef99";

    const save1 = await client.callTool({
      name: "app_save_model",
      arguments: {
        name: "worker",
        protocol: "openai",
        engine: "agent",
        baseUrl: `${mockHttp.url}/v1`,
        modelId: "mock-gpt",
        apiKey: rawSecret,
        headers: { "X-Custom": "keep-me" },
      },
    });
    expect(save1.isError).not.toBe(true);
    expect(JSON.stringify(save1)).not.toContain(rawSecret);

    const stateRes = await client.callTool({
      name: "app_get_state",
      arguments: {},
    });
    expect(stateRes.isError).not.toBe(true);
    expect(JSON.stringify(stateRes)).not.toContain(rawSecret);
    const st = stateRes.structuredContent as {
      config: { models: Record<string, { apiKeyMasked: string }> };
      presets: unknown[];
    };
    expect(st.config.models.worker.apiKeyMasked).toBe("sk-p...ef99");
    expect(st.presets.length).toBeGreaterThan(0);

    // Partial edit omitting apiKey
    await client.callTool({
      name: "app_save_model",
      arguments: {
        name: "worker",
        protocol: "openai",
        engine: "agent",
        baseUrl: `${mockHttp.url}/v1`,
        modelId: "mock-gpt-v2",
      },
    });
    let onDisk = await loadConfig(dataDir);
    expect(onDisk.models.worker?.apiKey).toBe(rawSecret);
    expect(onDisk.models.worker?.modelId).toBe("mock-gpt-v2");
    expect(onDisk.models.worker?.headers).toEqual({ "X-Custom": "keep-me" });

    // Edit passing masked placeholder back from UI -> still preserves real secret
    await client.callTool({
      name: "app_save_model",
      arguments: {
        name: "worker",
        protocol: "openai",
        engine: "agent",
        baseUrl: `${mockHttp.url}/v1`,
        modelId: "mock-gpt-v3",
        apiKey: "sk-p...ef99",
      },
    });
    onDisk = await loadConfig(dataDir);
    expect(onDisk.models.worker?.apiKey).toBe(rawSecret);
    expect(onDisk.models.worker?.modelId).toBe("mock-gpt-v3");

    // App test, tool-calling test, remote model fetch, batch save, and settings toggle
    const appTest = await client.callTool({
      name: "app_test_model",
      arguments: { name: "worker" },
    });
    expect(appTest.isError).not.toBe(true);

    const appToolTest = await client.callTool({
      name: "app_test_tools",
      arguments: { name: "worker" },
    });
    expect(appToolTest.isError).not.toBe(true);
    expect(
      (appToolTest.structuredContent as { result: { supported: boolean } }).result.supported,
    ).toBe(true);

    const fetched = await client.callTool({
      name: "app_fetch_remote_models",
      arguments: {
        protocol: "openai",
        baseUrl: `${mockHttp.url}/v1`,
        existingName: "worker",
      },
    });
    expect(fetched.isError).not.toBe(true);
    expect(
      (fetched.structuredContent as { result: { models: Array<{ id: string }> } }).result.models.map(
        (m) => m.id,
      ),
    ).toEqual(["mock-deepseek", "mock-gpt"]);

    const batchSaved = await client.callTool({
      name: "app_batch_save_models",
      arguments: {
        protocol: "openai",
        engine: "agent",
        baseUrl: `${mockHttp.url}/v1`,
        existingName: "worker",
        modelIds: ["mock-deepseek"],
      },
    });
    expect(batchSaved.isError).not.toBe(true);
    expect(JSON.stringify(batchSaved)).not.toContain(rawSecret);
    expect((await loadConfig(dataDir)).models["mock-deepseek"]?.apiKey).toBe(rawSecret);

    const settingsRes = await client.callTool({
      name: "app_update_settings",
      arguments: { enhanceNativeSwarm: true },
    });
    expect(settingsRes.isError).not.toBe(true);
    expect((await loadConfig(dataDir)).enhanceNativeSwarm).toBe(true);

    const appDel = await client.callTool({
      name: "app_delete_model",
      arguments: { name: "worker" },
    });
    expect(appDel.isError).not.toBe(true);
    expect((await loadConfig(dataDir)).models.worker).toBeUndefined();
  });

  it("executes dispatch, parallel, ask, decide, and app_get_run_detail against mock HTTP server", async () => {
    // Configure worker + System One guard models
    await client.callTool({
      name: "models",
      arguments: {
        action: "add",
        name: "worker",
        protocol: "openai",
        engine: "agent",
        baseUrl: `${mockHttp.url}/v1`,
        modelId: "mock-gpt",
        apiKey: "sk-mock-worker-1234",
      },
    });
    await client.callTool({
      name: "models",
      arguments: {
        action: "add",
        name: "guard",
        protocol: "system_one",
        engine: "direct",
        baseUrl: mockHttp.url,
        modelId: "system-one-mock",
        apiKey: "sk-mock-guard-5678",
        systemOneDialect: "systemone",
      },
    });

    // 1. dispatch
    const dispatchRes = await client.callTool({
      name: "dispatch",
      arguments: {
        model: "worker",
        task: "Create hello.txt with a greeting",
        plan: "1. Write hello.txt\n2. Report completion",
        cwd: workDir,
        policy: "workspace-write",
      },
    });
    expect(dispatchRes.isError).not.toBe(true);
    const dispatchStruct = dispatchRes.structuredContent as {
      kind: string;
      run: {
        runId: string;
        sessionId: string;
        status: string;
        filesChanged: string[];
      };
    };
    expect(dispatchStruct.kind).toBe("dispatch_result");
    expect(dispatchStruct.run.status).toBe("completed");
    expect(dispatchStruct.run.filesChanged).toContain("hello.txt");

    const written = await fs.readFile(path.join(workDir, "hello.txt"), "utf8");
    expect(written).toContain("created by agy-mg worker");

    // 2. app_get_run_detail retrieves full persisted trace
    const detailRes = await client.callTool({
      name: "app_get_run_detail",
      arguments: { runId: dispatchStruct.run.runId },
    });
    expect(detailRes.isError).not.toBe(true);
    const detailStruct = detailRes.structuredContent as {
      run: { runId: string; steps: unknown[] };
    };
    expect(detailStruct.run.runId).toBe(dispatchStruct.run.runId);
    expect(detailStruct.run.steps.length).toBeGreaterThan(0);

    // 3. parallel
    const parallelRes = await client.callTool({
      name: "parallel",
      arguments: {
        tasks: [
          {
            model: "worker",
            task: "Create second.txt",
            cwd: workDir,
            label: "task-second",
          },
        ],
        concurrency: 2,
      },
    });
    expect(parallelRes.isError).not.toBe(true);
    const parStruct = parallelRes.structuredContent as {
      kind: string;
      parallel: { succeeded: number; totalTasks: number };
    };
    expect(parStruct.kind).toBe("parallel_result");
    expect(parStruct.parallel.succeeded).toBe(1);
    expect(
      await fs.readFile(path.join(workDir, "second.txt"), "utf8"),
    ).toContain("second.txt");

    // 4. ask
    const askRes = await client.callTool({
      name: "ask",
      arguments: {
        model: "worker",
        prompt: "What is 2+2?",
      },
    });
    expect(askRes.isError).not.toBe(true);
    expect(
      (askRes.structuredContent as { text: string }).text,
    ).toContain("Echo: What is 2+2?");

    // 5. decide (System One)
    const decideRes = await client.callTool({
      name: "decide",
      arguments: {
        model: "guard",
        state: "Proposed edit touches only hello.txt inside workspace.",
        questions: [
          {
            id: "safe",
            type: "noul",
            question: "Is this edit safe?",
          },
          {
            id: "route",
            type: "choice",
            question: "Next step?",
            options: ["proceed", "abort"],
          },
        ],
      },
    });
    expect(decideRes.isError).not.toBe(true);
    const decideStruct = decideRes.structuredContent as {
      dialectUsed: string;
      answers: Array<{ id: string; value?: boolean; probability?: number; choice?: string }>;
    };
    expect(decideStruct.dialectUsed).toBe("systemone");
    expect(decideStruct.answers[0]).toMatchObject({
      id: "safe",
      value: true,
      probability: 0.92,
    });
    expect(decideStruct.answers[1]).toMatchObject({
      id: "route",
      choice: "proceed",
    });
  });

  it("runs CLI --help, models add/list --json, presets, runs, and returns non-zero on error", async () => {
    const capture = async (argv: string[]) => {
      let stdout = "";
      let stderr = "";
      const code = await runCli(argv, {
        stdout: (t) => {
          stdout += t;
        },
        stderr: (t) => {
          stderr += t;
        },
      });
      return { code, stdout, stderr };
    };

    const help = await capture(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("agy-mg");
    expect(help.stdout).toContain("models list");
    expect(help.stdout).toContain("decide");

    const add = await capture([
      "models",
      "add",
      "cli-worker",
      "--data-dir",
      dataDir,
      "--protocol",
      "openai",
      "--engine",
      "agent",
      "--base-url",
      `${mockHttp.url}/v1`,
      "--model-id",
      "mock-gpt",
      "--api-key",
      "sk-cli-secret-778899",
      "--json",
    ]);
    expect(add.code).toBe(0);
    expect(add.stdout).not.toContain("sk-cli-secret-778899");

    const list = await capture([
      "models",
      "list",
      "--data-dir",
      dataDir,
      "--json",
    ]);
    expect(list.code).toBe(0);
    expect(list.stdout).not.toContain("sk-cli-secret-778899");
    const parsedList = JSON.parse(list.stdout) as {
      models: Record<string, { apiKeyMasked: string; modelId: string }>;
    };
    expect(parsedList.models["cli-worker"].modelId).toBe("mock-gpt");
    expect(parsedList.models["cli-worker"].apiKeyMasked).toBe("sk-c...8899");

    const presets = await capture(["models", "presets", "--json"]);
    expect(presets.code).toBe(0);
    const parsedPresets = JSON.parse(presets.stdout) as { presets: unknown[] };
    expect(parsedPresets.presets.length).toBeGreaterThanOrEqual(5);

    const askRes = await capture([
      "ask",
      "cli-worker",
      "Hello from CLI",
      "--data-dir",
      dataDir,
      "--json",
    ]);
    expect(askRes.code).toBe(0);
    expect(JSON.parse(askRes.stdout).text).toContain("Echo: Hello from CLI");

    const addGuard = await capture([
      "models",
      "add",
      "cli-guard",
      "--data-dir",
      dataDir,
      "--protocol",
      "system_one",
      "--engine",
      "direct",
      "--base-url",
      mockHttp.url,
      "--model-id",
      "system-one-mock",
      "--dialect",
      "systemone",
    ]);
    expect(addGuard.code).toBe(0);

    const decideCli = await capture([
      "decide",
      "cli-guard",
      "--data-dir",
      dataDir,
      "--state",
      "CLI guardrail check",
      "--question",
      JSON.stringify({ id: "ok", type: "noul", question: "Safe?" }),
      "--json",
    ]);
    expect(decideCli.code).toBe(0);
    const parsedDecide = JSON.parse(decideCli.stdout) as {
      runId: string;
      answers: Array<{ id: string; value: boolean }>;
    };
    expect(parsedDecide.answers[0]).toMatchObject({ id: "ok", value: true });

    const runsCli = await capture(["runs", "--data-dir", dataDir, "--json"]);
    expect(runsCli.code).toBe(0);
    expect(
      (JSON.parse(runsCli.stdout) as { runs: Array<{ runId: string }> }).runs.some(
        (r) => r.runId === parsedDecide.runId,
      ),
    ).toBe(true);

    const rmCli = await capture(["models", "rm", "cli-worker", "--data-dir", dataDir]);
    expect(rmCli.code).toBe(0);

    const bad = await capture(["unknown-subcommand"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("Unknown command");
  });

  it("supports AGY_MG_APP_HTML env override in loadAppHtml and handles unknown runId cleanly", async () => {
    const customHtmlPath = path.join(tempRoot, "custom-panel.html");
    await fs.writeFile(customHtmlPath, "<!doctype html><html><body>custom-agy-mg</body></html>", "utf8");
    const prev = process.env.AGY_MG_APP_HTML;
    process.env.AGY_MG_APP_HTML = customHtmlPath;
    try {
      const loaded = await loadAppHtml();
      expect(loaded).toContain("custom-agy-mg");
    } finally {
      if (prev === undefined) {
        delete process.env.AGY_MG_APP_HTML;
      } else {
        process.env.AGY_MG_APP_HTML = prev;
      }
    }

    const missing = await client.callTool({
      name: "app_get_run_detail",
      arguments: { runId: "run_does_not_exist" },
    });
    expect(missing.isError).not.toBe(true);
    expect((missing.structuredContent as { run: unknown }).run).toBeNull();
  });

  it("preserves >240-char multi-line summaries with adaptive budget in formatParallelTextSummary", async () => {
    expect(parallelSummaryBudget(1)).toBe(4000);
    expect(parallelSummaryBudget(2)).toBe(4000);
    expect(parallelSummaryBudget(4)).toBe(3000);
    expect(parallelSummaryBudget(12)).toBe(1200);

    const makeRun = (id: string, label: string, summary: string): WorkerRunResult => ({
      runId: id,
      sessionId: `sess_${id}`,
      model: "worker",
      modelId: "mock-gpt",
      protocol: "openai",
      engine: "agent",
      cwd: workDir,
      task: "research",
      label,
      policy: "read-only",
      status: "completed",
      summary,
      filesChanged: [],
      commandsRun: [],
      steps: [],
      totalSteps: 1,
      usage: { inputTokens: 100, outputTokens: 200, totalTokens: 300 },
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      durationMs: 120,
    });

    const multiLine = [
      "### Architecture Review",
      "- Section 1: " + "x".repeat(450),
      "- Section 2: " + "y".repeat(450),
      "- Section 3: " + "z".repeat(450),
    ].join("\n");

    const parallelRes: ParallelRunResult = {
      totalTasks: 2,
      succeeded: 2,
      failed: 0,
      durationMs: 250,
      results: [
        makeRun("run_a", "reviewer-a", multiLine),
        makeRun("run_b", "reviewer-b", "w".repeat(5000)),
      ],
    };

    const formatted = formatParallelTextSummary(parallelRes);
    // Preserves full >240-char multi-line content and newlines for reviewer-a
    expect(formatted).toContain("  ### Architecture Review\n  - Section 1: ");
    expect(formatted).toContain("z".repeat(450));
    expect(formatted.length).toBeGreaterThan(2000);
    // Caps very long summaries cleanly around the 4000-char adaptive budget
    expect(formatted).toContain("truncated 1000 chars");

    // Also verify end-to-end via MCP `parallel` tool
    await client.callTool({
      name: "models",
      arguments: {
        action: "add",
        name: "worker",
        protocol: "openai",
        engine: "agent",
        baseUrl: `${mockHttp.url}/v1`,
        modelId: "mock-gpt",
        apiKey: "sk-mock-parallel-summary",
      },
    });
    const parCall = await client.callTool({
      name: "parallel",
      arguments: {
        tasks: [
          {
            model: "worker",
            task: "LONG_SUMMARY please analyze",
            cwd: workDir,
            policy: "read-only",
            label: "research-1",
          },
        ],
      },
    });
    expect(parCall.isError).not.toBe(true);
    const textContent = (parCall.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(textContent).toContain("## Research Findings");
    expect(textContent).toContain("3. Finding gamma: " + "C".repeat(400));
  });

  it("exposes app_list_active_runs and app_cancel_run and emits progress notifications", async () => {
    await client.callTool({
      name: "models",
      arguments: {
        action: "add",
        name: "worker",
        protocol: "openai",
        engine: "agent",
        baseUrl: `${mockHttp.url}/v1`,
        modelId: "mock-gpt",
        apiKey: "sk-mock-active-runs",
      },
    });

    // Empty when idle
    const idleList = await client.callTool({ name: "app_list_active_runs", arguments: {} });
    expect(idleList.isError).not.toBe(true);
    expect((idleList.structuredContent as { activeRuns: unknown[] }).activeRuns).toEqual([]);

    // Cancelling unknown run returns cancelled: false cleanly
    const cancelUnknown = await client.callTool({
      name: "app_cancel_run",
      arguments: { runId: "run_not_running" },
    });
    expect(cancelUnknown.isError).not.toBe(true);
    expect(cancelUnknown.structuredContent).toEqual({
      ok: true,
      cancelled: false,
      runId: "run_not_running",
    });

    // Progress notifications emitted during dispatch when progressToken is requested
    const dispatchProgress: Array<{ progress: number; total?: number; message?: string }> = [];
    const dispatchRes = await client.callTool(
      {
        name: "dispatch",
        arguments: {
          model: "worker",
          task: "Create hello.txt",
          cwd: workDir,
          maxSteps: 10,
        },
      },
      undefined,
      {
        onprogress: (p) => {
          dispatchProgress.push(p);
        },
      },
    );
    expect(dispatchRes.isError).not.toBe(true);
    expect(dispatchProgress.length).toBeGreaterThan(0);
    expect(dispatchProgress[0].total).toBe(10);

    // Start a slow in-flight dispatch, inspect via app_list_active_runs, and cancel via app_cancel_run
    const slowDispatchPromise = client.callTool({
      name: "dispatch",
      arguments: {
        model: "worker",
        task: "HOLD_UNTIL_ABORT live cancel test",
        cwd: workDir,
        label: "cancellable-worker",
      },
    });

    await mockHttp.waitForSlowRequestStart();

    const activeRes = await client.callTool({ name: "app_list_active_runs", arguments: {} });
    expect(activeRes.isError).not.toBe(true);
    const activeRuns = (
      activeRes.structuredContent as {
        activeRuns: Array<{ runId: string; model: string; label?: string }>;
      }
    ).activeRuns;
    const target = activeRuns.find((r) => r.label === "cancellable-worker");
    expect(target).toBeDefined();

    const cancelRes = await client.callTool({
      name: "app_cancel_run",
      arguments: { runId: target!.runId },
    });
    expect(cancelRes.isError).not.toBe(true);
    expect(cancelRes.structuredContent).toEqual({
      ok: true,
      cancelled: true,
      runId: target!.runId,
    });

    const slowResult = await slowDispatchPromise;
    const runStatus = (slowResult.structuredContent as { run: { status: string } }).run.status;
    expect(runStatus).toBe("aborted");

    // Cleaned up after completion
    const afterList = await client.callTool({ name: "app_list_active_runs", arguments: {} });
    expect((afterList.structuredContent as { activeRuns: unknown[] }).activeRuns).toEqual([]);
  });

  it("propagates abort signal and progress notifications in parallel tool", async () => {
    await client.callTool({
      name: "models",
      arguments: {
        action: "add",
        name: "worker",
        protocol: "openai",
        engine: "agent",
        baseUrl: `${mockHttp.url}/v1`,
        modelId: "mock-gpt",
        apiKey: "sk-mock-parallel-abort",
      },
    });

    // 1. Progress notifications during parallel run
    const parallelProgress: Array<{ progress: number; total?: number; message?: string }> = [];
    const okPar = await client.callTool(
      {
        name: "parallel",
        arguments: {
          tasks: [
            { model: "worker", task: "Create second.txt", cwd: workDir, label: "p1" },
          ],
          concurrency: 2,
        },
      },
      undefined,
      {
        onprogress: (p) => {
          parallelProgress.push(p);
        },
      },
    );
    expect(okPar.isError).not.toBe(true);
    expect(parallelProgress.length).toBeGreaterThan(0);

    // 2. Abort signal propagation through MCP parallel tool to underlying worker HTTP request
    const ac = new AbortController();
    const abortStart = Date.now();
    const slowParPromise = client.callTool(
      {
        name: "parallel",
        arguments: {
          tasks: [
            {
              model: "worker",
              task: "HOLD_UNTIL_ABORT parallel abort propagation",
              cwd: workDir,
              label: "abort-me",
            },
          ],
          concurrency: 1,
        },
      },
      undefined,
      { signal: ac.signal },
    );

    await mockHttp.waitForSlowRequestStart();
    ac.abort(new Error("user cancelled parallel"));

    await expect(slowParPromise).rejects.toThrow();
    // Downstream mock HTTP request must see early socket abort (proving extra.signal reached fetch)
    await Promise.race([
      mockHttp.waitForSlowRequestAbort(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("parallel did not propagate abort signal to worker fetch")), 3000),
      ),
    ]);
    expect(Date.now() - abortStart).toBeLessThan(4000);

    // Wait for aborted worker teardown (git diff + saveRun + unregisterActiveRun) before afterEach cleanup
    const waitDeadline = Date.now() + 3000;
    let remaining: unknown[] = [];
    while (Date.now() < waitDeadline) {
      const listRes = await client.callTool({ name: "app_list_active_runs", arguments: {} });
      remaining = (listRes.structuredContent as { activeRuns: unknown[] }).activeRuns;
      if (remaining.length === 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(remaining).toEqual([]);
  });

  it("supports app_run_doctor, app_get_usage_stats, contextWindow/pricing persistence, and budget params", async () => {
    // 1. Save model with contextWindow and pricing via app_save_model
    const saveRes = await client.callTool({
      name: "app_save_model",
      arguments: {
        name: "budget-worker",
        protocol: "openai",
        engine: "agent",
        baseUrl: `${mockHttp.url}/v1`,
        modelId: "mock-gpt",
        apiKey: "sk-mock-budget-1234",
        contextWindow: 128_000,
        pricing: {
          inputPer1M: 2.5,
          outputPer1M: 10,
          cachedInputPer1M: 0.25,
        },
      },
    });
    expect(saveRes.isError).not.toBe(true);
    const savedConfig = await loadConfig(dataDir);
    expect(savedConfig.models["budget-worker"]?.contextWindow).toBe(128_000);
    expect(savedConfig.models["budget-worker"]?.pricing).toEqual({
      inputPer1M: 2.5,
      outputPer1M: 10,
      cachedInputPer1M: 0.25,
    });

    // 2. Run a normal dispatch and a parallel run accepting budget params
    const okDispatch = await client.callTool({
      name: "dispatch",
      arguments: {
        model: "budget-worker",
        task: "Create hello.txt",
        cwd: workDir,
        maxCostUsd: 1.0,
        maxTotalTokens: 100_000,
        maxDurationMs: 60_000,
      },
    });
    expect(okDispatch.isError).not.toBe(true);

    // Tight token budget on dispatch must stop cleanly before completion
    const overBudget = await client.callTool({
      name: "dispatch",
      arguments: {
        model: "budget-worker",
        task: "Create second.txt",
        cwd: workDir,
        maxTotalTokens: 1,
      },
    });
    const overRun = (overBudget.structuredContent as { run: { status: string; error?: string } }).run;
    expect(overRun.status).toBe("error");
    expect(overRun.error ?? "").toMatch(/token|budget/i);

    const parBudget = await client.callTool({
      name: "parallel",
      arguments: {
        tasks: [
          {
            model: "budget-worker",
            task: "Create second.txt",
            cwd: workDir,
            maxCostUsd: 1.0,
            maxTotalTokens: 100_000,
            maxDurationMs: 60_000,
            label: "budget-p1",
          },
        ],
      },
    });
    expect(parBudget.isError).not.toBe(true);

    // 3. app_get_usage_stats aggregates recorded runs
    const usageRes = await client.callTool({
      name: "app_get_usage_stats",
      arguments: { sinceDays: 7 },
    });
    expect(usageRes.isError).not.toBe(true);
    const usageStruct = usageRes.structuredContent as {
      usage: {
        sinceDays?: number;
        totalRuns: number;
        totals: { runs: number; totalTokens: number; estimatedCostUsd: number };
        byModel: Array<{ key: string; runs: number; totalTokens: number }>;
      };
    };
    expect(usageStruct.usage.sinceDays).toBe(7);
    expect(usageStruct.usage.totalRuns).toBeGreaterThanOrEqual(2);
    expect(usageStruct.usage.totals.totalTokens).toBeGreaterThan(0);
    expect(usageStruct.usage.totals.estimatedCostUsd).toBeGreaterThan(0);
    expect(usageStruct.usage.byModel.some((b) => b.key === "budget-worker")).toBe(true);

    // 4. app_run_doctor returns structured DoctorReport
    const doctorRes = await client.callTool({
      name: "app_run_doctor",
      arguments: { probeNetwork: false },
    });
    expect(doctorRes.isError).not.toBe(true);
    const doctorStruct = doctorRes.structuredContent as {
      report: {
        ok: boolean;
        nodeVersion: string;
        dataDir: string;
        pluginDir: string;
        checks: Array<{ id: string; status: string; label: string; detail: string }>;
      };
    };
    expect(typeof doctorStruct.report.ok).toBe("boolean");
    expect(doctorStruct.report.dataDir).toBe(dataDir);
    expect(doctorStruct.report.checks.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(doctorRes)).not.toContain("sk-mock-budget-1234");
  });
});
