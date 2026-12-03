import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPreset } from "../src/config/presets.js";
import type { AgyMgConfig, ModelProfile, UnifiedMessage, WorkerRunResult, WorkerSession } from "../src/types.js";
import { cancelActiveRun, listActiveRuns } from "../src/worker/active-runs.js";
import {
  compactMessagesForContext,
  estimateMessageChars,
  isRetryableFallbackError,
} from "../src/worker/agent-loop.js";
import {
  resolveCliCommandAndArgs,
  resolveNodeScriptFromCmdShim,
  runCliBridgeWorker,
} from "../src/worker/cli-bridge.js";
import {
  askModel,
  dispatchParallelWorkers,
  dispatchWorker,
  runSystemOneDecision,
} from "../src/worker/dispatcher.js";
import {
  getRun,
  listRuns,
  listSessions,
  loadSession,
  pruneOldJsonFiles,
  saveRun,
  saveSession,
  trimOversizedImagesForDisk,
} from "../src/worker/session-store.js";
import {
  buildSanitizedShellEnv,
  checkDestructiveCommand,
  createWorkerToolRuntime,
  isWritePathAllowed,
} from "../src/worker/tools.js";
import {
  aggregateUsageStats,
  estimateTokenCostUsd,
} from "../src/worker/usage-stats.js";

interface MockRequestRecord {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

type MockRouteHandler = (
  req: MockRequestRecord,
  res: http.ServerResponse,
) => void | Promise<void>;

async function createMockServer(handler: MockRouteHandler): Promise<{
  baseUrl: string;
  requests: MockRequestRecord[];
  close: () => Promise<void>;
}> {
  const requests: MockRequestRecord[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    if (raw.trim()) {
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = { _raw: raw };
      }
    }
    const record: MockRequestRecord = {
      url: req.url || "/",
      headers: req.headers,
      body,
    };
    requests.push(record);
    try {
      await handler(record, res);
    } catch (err) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function openAiToolCallResponse(
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
  text = "",
  usage = { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
) {
  return {
    id: "chatcmpl-mock",
    model: "mock-worker-v1",
    choices: [
      {
        index: 0,
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: text || null,
          tool_calls: toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.args),
            },
          })),
        },
      },
    ],
    usage,
  };
}

function openAiTextResponse(
  text: string,
  usage = { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
) {
  return {
    id: "chatcmpl-mock-final",
    model: "mock-worker-v1",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: text,
        },
      },
    ],
    usage,
  };
}

describe("Worker Execution Engine", () => {
  let rootTempDir: string;

  beforeAll(async () => {
    rootTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-mg-worker-test-"));
  });

  afterAll(async () => {
    await fs.rm(rootTempDir, { recursive: true, force: true });
  });

  async function makeCaseDirs(name: string): Promise<{
    workspace: string;
    dataDir: string;
    outsideFile: string;
  }> {
    const base = path.join(rootTempDir, name);
    const workspace = path.join(base, "workspace");
    const dataDir = path.join(base, "data");
    const outsideFile = path.join(base, "outside-secret.txt");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(outsideFile, "TOP_SECRET_OUTSIDE", "utf8");
    return { workspace, dataDir, outsideFile };
  }

  it("enforces read-only policy, path traversal confinement, destructive command blocklist, and tool utilities", async () => {
    const { workspace } = await makeCaseDirs("tools-security");

    // Seed workspace files
    await fs.mkdir(path.join(workspace, "src"), { recursive: true });
    await fs.mkdir(path.join(workspace, "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(
      path.join(workspace, "src", "app.ts"),
      "export const greeting = 'hello';\nexport const version = 1;\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(workspace, "node_modules", "pkg", "index.js"),
      "module.exports = 'ignored';\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(workspace, "image.bin"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01, 0x02]),
    );

    const readOnlyRuntime = createWorkerToolRuntime(workspace, "read-only");
    const roToolNames = readOnlyRuntime.getToolDefs().map((t) => t.name);
    expect(roToolNames).toEqual([
      "read_file",
      "read_files",
      "list_dir",
      "search_files",
      "glob_files",
    ]);

    // Blocked mutating tools under read-only
    const wRes = await readOnlyRuntime.execute("write_file", {
      path: "blocked.txt",
      content: "nope",
    });
    expect(wRes.isError).toBe(true);
    expect(wRes.output).toMatch(/read-only/i);

    const eRes = await readOnlyRuntime.execute("edit_file", {
      path: "src/app.ts",
      target: "hello",
      replacement: "hi",
    });
    expect(eRes.isError).toBe(true);
    expect(eRes.output).toMatch(/read-only/i);

    const cRes = await readOnlyRuntime.execute("run_command", {
      command: "echo should-block",
    });
    expect(cRes.isError).toBe(true);
    expect(cRes.output).toMatch(/read-only/i);

    // Path traversal rejected in read-only
    const escapeRead = await readOnlyRuntime.execute("read_file", {
      path: "../outside-secret.txt",
    });
    expect(escapeRead.isError).toBe(true);
    expect(escapeRead.output).toMatch(/escapes workspace|access denied/i);

    // Binary file detection
    const binRead = await readOnlyRuntime.execute("read_file", { path: "image.bin" });
    expect(binRead.isError).toBe(false);
    expect(binRead.output).toMatch(/Binary file detected/i);

    // list_dir skips node_modules
    const dirList = await readOnlyRuntime.execute("list_dir", { path: ".", depth: 3 });
    expect(dirList.isError).toBe(false);
    expect(dirList.output).toContain("src/app.ts");
    expect(dirList.output).not.toContain("node_modules");

    // search_files literal & glob
    const searchRes = await readOnlyRuntime.execute("search_files", {
      pattern: "greeting",
      glob: "*.ts",
    });
    expect(searchRes.isError).toBe(false);
    expect(searchRes.output).toContain("src/app.ts:1:");

    // workspace-write checks
    const wsRuntime = createWorkerToolRuntime(workspace, "workspace-write");
    const escapeWrite = await wsRuntime.execute("write_file", {
      path: "../pwned.txt",
      content: "bad",
    });
    expect(escapeWrite.isError).toBe(true);
    expect(escapeWrite.output).toMatch(/escapes workspace|access denied/i);

    // Destructive commands blocked under workspace-write
    expect(checkDestructiveCommand("rm -rf /")).toBeTruthy();
    expect(checkDestructiveCommand("format C:")).toBeTruthy();
    const rmRes = await wsRuntime.execute("run_command", { command: "rm -rf /" });
    expect(rmRes.isError).toBe(true);
    expect(rmRes.output).toMatch(/blocked/i);

    // Edit mismatch provides helpful line hints
    const badEdit = await wsRuntime.execute("edit_file", {
      path: "src/app.ts",
      target: "export const greeting = 'wrong';",
      replacement: "export const greeting = 'ok';",
    });
    expect(badEdit.isError).toBe(true);
    expect(badEdit.output).toMatch(/not found/i);
  });

  it("runs a multi-step coding worker loop: reads, edits, runs verification command, and persists run", async () => {
    const { workspace, dataDir } = await makeCaseDirs("agent-e2e");
    await fs.writeFile(
      path.join(workspace, "hello.mjs"),
      "export function greet(name) {\n  return `Hello, ${name}`;\n}\n",
      "utf8",
    );

    let turn = 0;
    const server = await createMockServer((req, res) => {
      turn++;
      res.setHeader("content-type", "application/json");
      if (turn === 1) {
        res.end(
          JSON.stringify(
            openAiToolCallResponse([
              { id: "call_1", name: "read_file", args: { path: "hello.mjs" } },
            ]),
          ),
        );
        return;
      }
      if (turn === 2) {
        res.end(
          JSON.stringify(
            openAiToolCallResponse([
              {
                id: "call_2",
                name: "edit_file",
                args: {
                  path: "hello.mjs",
                  target: "return `Hello, ${name}`;",
                  replacement: "return `Welcome, ${name}!`;",
                },
              },
            ]),
          ),
        );
        return;
      }
      if (turn === 3) {
        res.end(
          JSON.stringify(
            openAiToolCallResponse([
              {
                id: "call_3",
                name: "run_command",
                args: {
                  command: `node -e "import('./hello.mjs').then(m => console.log(m.greet('Antigravity')))"`,
                },
              },
            ]),
          ),
        );
        return;
      }
      const msgs = req.body.messages as Array<{ role: string; content: string }>;
      const lastTool = msgs[msgs.length - 1];
      res.end(
        JSON.stringify(
          openAiTextResponse(
            `Updated hello.mjs and verified output: ${lastTool?.content?.includes("Welcome, Antigravity!") ? "PASS" : "FAIL"}`,
          ),
        ),
      );
    });

    try {
      const config: AgyMgConfig = {
        version: 1,
        defaultModel: "worker",
        models: {
          worker: {
            name: "worker",
            protocol: "openai",
            engine: "agent",
            baseUrl: `${server.baseUrl}/v1`,
            apiKey: "sk-test-worker-secret-9999",
            modelId: "mock-worker-v1",
            toolPolicy: "workspace-write",
          },
        },
      };

      const result = await dispatchWorker(config, dataDir, {
        model: "worker",
        task: "Change greet() in hello.mjs to say Welcome and verify with node.",
        plan: "1. Read hello.mjs\n2. Update greeting\n3. Run node check",
        cwd: workspace,
      });

      expect(result.status).toBe("completed");
      expect(result.filesChanged).toContain("hello.mjs");
      expect(result.commandsRun.length).toBe(1);
      expect(result.totalSteps).toBe(4);
      expect(result.summary).toContain("PASS");
      expect(result.usage.totalTokens).toBe(60 * 3 + 45);
      expect(result.steps.some((s) => s.kind === "tool_call" && s.toolName === "edit_file")).toBe(
        true,
      );
      expect(
        result.steps.some((s) => s.kind === "tool_result" && s.toolName === "run_command"),
      ).toBe(true);

      const updatedDisk = await fs.readFile(path.join(workspace, "hello.mjs"), "utf8");
      expect(updatedDisk).toContain("Welcome, ${name}!");

      // Verify run persistence & listing
      const storedRun = await getRun(dataDir, result.runId);
      expect(storedRun?.runId).toBe(result.runId);
      expect(storedRun?.filesChanged).toContain("hello.mjs");
      const runs = await listRuns(dataDir, 10);
      expect(runs.length).toBe(1);
      expect(runs[0].runId).toBe(result.runId);
    } finally {
      await server.close();
    }
  });

  it("supports multi-turn session continuation via sessionId", async () => {
    const { workspace, dataDir } = await makeCaseDirs("session-continue");
    let capturedSecondTurnMessages: Array<Record<string, unknown>> = [];
    let callIdx = 0;

    const server = await createMockServer((req, res) => {
      callIdx++;
      const msgs = (req.body.messages as Array<Record<string, unknown>>) || [];
      res.setHeader("content-type", "application/json");

      // Turn 1 (2 LLM calls): write notes.txt, then finish
      if (callIdx === 1) {
        res.end(
          JSON.stringify(
            openAiToolCallResponse([
              {
                id: "s1_write",
                name: "write_file",
                args: { path: "notes.txt", content: "turn-1\n" },
              },
            ]),
          ),
        );
        return;
      }
      if (callIdx === 2) {
        res.end(JSON.stringify(openAiTextResponse("Created notes.txt for turn 1.")));
        return;
      }

      // Turn 2 (2 LLM calls): inspect carried-over history, edit notes.txt, then finish
      if (callIdx === 3) {
        capturedSecondTurnMessages = msgs;
        res.end(
          JSON.stringify(
            openAiToolCallResponse([
              {
                id: "s2_edit",
                name: "edit_file",
                args: {
                  path: "notes.txt",
                  target: "turn-1",
                  replacement: "turn-1\nturn-2",
                },
              },
            ]),
          ),
        );
        return;
      }
      res.end(JSON.stringify(openAiTextResponse("Appended turn-2 to notes.txt.")));
    });

    try {
      const config: AgyMgConfig = {
        version: 1,
        models: {
          worker: {
            name: "worker",
            protocol: "openai",
            engine: "agent",
            baseUrl: `${server.baseUrl}/v1`,
            modelId: "mock-worker-v1",
          },
        },
      };

      const turn1 = await dispatchWorker(config, dataDir, {
        model: "worker",
        task: "Create notes.txt with turn-1.",
        cwd: workspace,
      });
      expect(turn1.status).toBe("completed");
      expect(turn1.sessionId).toBeTruthy();

      const turn2 = await dispatchWorker(config, dataDir, {
        model: "worker",
        task: "Now append turn-2 to notes.txt.",
        cwd: workspace,
        sessionId: turn1.sessionId,
      });
      expect(turn2.status).toBe("completed");
      expect(turn2.sessionId).toBe(turn1.sessionId);

      // Verify history was carried over into turn 2
      const serializedHistory = JSON.stringify(capturedSecondTurnMessages);
      expect(serializedHistory).toContain("Create notes.txt with turn-1.");
      expect(serializedHistory).toContain("Created notes.txt for turn 1.");
      expect(serializedHistory).toContain("Now append turn-2 to notes.txt.");

      const finalFile = await fs.readFile(path.join(workspace, "notes.txt"), "utf8");
      expect(finalFile).toContain("turn-1\nturn-2");

      const session = await loadSession(dataDir, turn1.sessionId);
      expect(session?.runIds).toEqual([turn1.runId, turn2.runId]);
    } finally {
      await server.close();
    }
  });

  it("integrates System One guardrail to block risky mutations and allow safe mutations", async () => {
    const { workspace, dataDir } = await makeCaseDirs("system-one-guardrail");
    let guardProbability = 0.12;
    let workerCallCount = 0;
    let mode: "risky" | "safe" = "risky";

    const server = await createMockServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url.includes("/systemone")) {
        res.end(
          JSON.stringify({
            model: "guard-s1",
            answers: [
              {
                id: "is_safe_and_in_scope",
                type: "noul",
                probability: guardProbability,
                value: guardProbability >= 0.5,
                rationale:
                  guardProbability >= 0.5
                    ? "Safe in-scope edit."
                    : "Out of scope / risky write.",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          }),
        );
        return;
      }

      workerCallCount++;
      if (mode === "risky") {
        if (workerCallCount === 1) {
          res.end(
            JSON.stringify(
              openAiToolCallResponse([
                {
                  id: "call_risky",
                  name: "write_file",
                  args: { path: "danger.txt", content: "should not be written" },
                },
              ]),
            ),
          );
          return;
        }
        res.end(
          JSON.stringify(
            openAiTextResponse("Acknowledged: guardrail blocked danger.txt write."),
          ),
        );
        return;
      }

      // Safe mode
      if (workerCallCount === 1) {
        res.end(
          JSON.stringify(
            openAiToolCallResponse([
              {
                id: "call_safe",
                name: "write_file",
                args: { path: "safe.txt", content: "approved content" },
              },
            ]),
          ),
        );
        return;
      }
      res.end(JSON.stringify(openAiTextResponse("Wrote safe.txt after guardrail approval.")));
    });

    try {
      const config: AgyMgConfig = {
        version: 1,
        models: {
          worker: {
            name: "worker",
            protocol: "openai",
            engine: "agent",
            baseUrl: `${server.baseUrl}/v1`,
            modelId: "mock-worker",
          },
          guard: {
            name: "guard",
            protocol: "system_one",
            engine: "direct",
            baseUrl: server.baseUrl,
            modelId: "guard-s1",
            systemOneDialect: "systemone",
          },
        },
      };

      // Case 1: Denied by guardrail (p=0.12 < 0.5)
      mode = "risky";
      guardProbability = 0.12;
      workerCallCount = 0;

      const blockedRun = await dispatchWorker(config, dataDir, {
        model: "worker",
        task: "Attempt to write danger.txt",
        cwd: workspace,
        guardrailModel: "guard",
        guardrailThreshold: 0.5,
      });

      expect(blockedRun.status).toBe("completed");
      expect(blockedRun.filesChanged).toEqual([]);
      const guardBlockStep = blockedRun.steps.find((s) => s.kind === "guardrail");
      expect(guardBlockStep?.guardrailAllowed).toBe(false);
      expect(guardBlockStep?.guardrailProbability).toBeCloseTo(0.12);
      await expect(fs.access(path.join(workspace, "danger.txt"))).rejects.toThrow();

      // Case 2: Allowed by guardrail (p=0.93 >= 0.5)
      mode = "safe";
      guardProbability = 0.93;
      workerCallCount = 0;

      const allowedRun = await dispatchWorker(config, dataDir, {
        model: "worker",
        task: "Write safe.txt",
        cwd: workspace,
        guardrailModel: "guard",
        guardrailThreshold: 0.5,
      });

      expect(allowedRun.status).toBe("completed");
      expect(allowedRun.filesChanged).toContain("safe.txt");
      const guardAllowStep = allowedRun.steps.find((s) => s.kind === "guardrail");
      expect(guardAllowStep?.guardrailAllowed).toBe(true);
      expect(guardAllowStep?.guardrailProbability).toBeCloseTo(0.93);
      expect(await fs.readFile(path.join(workspace, "safe.txt"), "utf8")).toBe(
        "approved content",
      );
    } finally {
      await server.close();
    }
  });

  it("dispatches independent parallel workers concurrently", async () => {
    const { workspace, dataDir } = await makeCaseDirs("parallel-workers");
    let inFlight = 0;
    let peakConcurrency = 0;

    const server = await createMockServer(async (req, res) => {
      inFlight++;
      peakConcurrency = Math.max(peakConcurrency, inFlight);
      await new Promise((r) => setTimeout(r, 40));
      inFlight--;

      const msgs = (req.body.messages as Array<{ role: string; content?: string }>) || [];
      const userText = msgs.find((m) => m.role === "user")?.content || "";
      const hasToolResult = msgs.some((m) => m.role === "tool");
      const fileName = userText.includes("ALPHA") ? "alpha.txt" : "beta.txt";

      res.setHeader("content-type", "application/json");
      if (!hasToolResult) {
        res.end(
          JSON.stringify(
            openAiToolCallResponse([
              {
                id: `write_${fileName}`,
                name: "write_file",
                args: { path: fileName, content: `done:${fileName}` },
              },
            ]),
          ),
        );
      } else {
        res.end(JSON.stringify(openAiTextResponse(`Completed ${fileName}`)));
      }
    });

    try {
      const config: AgyMgConfig = {
        version: 1,
        models: {
          worker: {
            name: "worker",
            protocol: "openai",
            engine: "agent",
            baseUrl: `${server.baseUrl}/v1`,
            modelId: "mock-parallel",
          },
        },
      };

      const parallelRes = await dispatchParallelWorkers(
        config,
        dataDir,
        [
          { model: "worker", label: "alpha", task: "Write ALPHA file", cwd: workspace },
          { model: "worker", label: "beta", task: "Write BETA file", cwd: workspace },
        ],
        2,
      );

      expect(parallelRes.totalTasks).toBe(2);
      expect(parallelRes.succeeded).toBe(2);
      expect(parallelRes.failed).toBe(0);
      expect(peakConcurrency).toBeGreaterThanOrEqual(2);
      expect(parallelRes.results[0].label).toBe("alpha");
      expect(parallelRes.results[0].filesChanged).toContain("alpha.txt");
      expect(parallelRes.results[1].label).toBe("beta");
      expect(parallelRes.results[1].filesChanged).toContain("beta.txt");

      const indexed = await listRuns(dataDir, 10);
      expect(indexed.length).toBe(2);
    } finally {
      await server.close();
    }
  });

  it("executes external CLI bridge cleanly via cross-platform node -e (arg and stdin modes)", async () => {
    const { workspace, dataDir } = await makeCaseDirs("cli-bridge");

    const cliArgProfile: ModelProfile = {
      name: "node-cli-arg",
      protocol: "openai",
      engine: "cli",
      baseUrl: "",
      modelId: "mock-cli-1",
      cliBridge: {
        command: process.execPath,
        preset: "custom",
        promptMode: "arg",
        args: [
          "-e",
          "const fs=require('fs'); fs.writeFileSync('cli-arg-out.txt', process.argv[1]); console.log('CLI_ARG_OK:' + process.argv[2]);",
          "{{prompt}}",
          "{{model}}",
        ],
      },
    };

    const cliStdinProfile: ModelProfile = {
      name: "node-cli-stdin",
      protocol: "openai",
      engine: "cli",
      baseUrl: "",
      modelId: "mock-cli-2",
      cliBridge: {
        command: process.execPath,
        preset: "custom",
        promptMode: "stdin",
        args: [
          "-e",
          "let s=''; process.stdin.on('data', d => s += d); process.stdin.on('end', () => console.log('STDIN_LEN:' + s.trim().length));",
        ],
      },
    };

    const cliFailProfile: ModelProfile = {
      name: "node-cli-fail",
      protocol: "openai",
      engine: "cli",
      baseUrl: "",
      modelId: "mock-cli-fail",
      cliBridge: {
        command: process.execPath,
        preset: "custom",
        promptMode: "arg",
        args: ["-e", "console.error('boom'); process.exit(2);", "{{prompt}}"],
      },
    };

    const config: AgyMgConfig = {
      version: 1,
      models: {
        "node-cli-arg": cliArgProfile,
        "node-cli-stdin": cliStdinProfile,
        "node-cli-fail": cliFailProfile,
      },
    };

    const argRes = await dispatchWorker(config, dataDir, {
      model: "node-cli-arg",
      task: "Generate greeting via CLI",
      cwd: workspace,
    });
    expect(argRes.engine).toBe("cli");
    expect(argRes.status).toBe("completed");
    expect(argRes.summary).toContain("CLI_ARG_OK:mock-cli-1");
    expect(await fs.readFile(path.join(workspace, "cli-arg-out.txt"), "utf8")).toContain(
      "Generate greeting via CLI",
    );

    const stdinRes = await dispatchWorker(config, dataDir, {
      model: "node-cli-stdin",
      task: "Hello via stdin bridge",
      cwd: workspace,
    });
    expect(stdinRes.status).toBe("completed");
    expect(stdinRes.summary).toMatch(/STDIN_LEN:\d+/);

    const failRes = await dispatchWorker(config, dataDir, {
      model: "node-cli-fail",
      task: "Fail cleanly",
      cwd: workspace,
    });
    expect(failRes.status).toBe("error");
    expect(failRes.error).toContain("exited with code 2");
  });

  it("handles direct engine, askModel, runSystemOneDecision, system_one dispatch rejection, and secret redaction (including headers & parallel errors)", async () => {
    const { workspace, dataDir } = await makeCaseDirs("direct-ask-decide");
    const secretKey = "sk-super-secret-leak-check-7777";
    const headerSecret = "hdr-custom-token-secret-8888";

    const server = await createMockServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url.includes("/systemone")) {
        if (String(req.body.state ?? "").includes("TRIGGER_ERROR")) {
          res.statusCode = 500;
          res.end(
            JSON.stringify({
              error: `Upstream crash leaking ${headerSecret} and ${secretKey}`,
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            model: "s1-fast",
            answers: [
              {
                id: "q1",
                type: "choice",
                choice: "fast",
                probabilities: { fast: 0.9, slow: 0.1 },
                rationale: `Selected fast (leaked ${headerSecret})`,
              },
            ],
            usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
          }),
        );
        return;
      }
      // Deliberately echo both apiKey and sensitive custom header secret to verify redaction
      res.end(
        JSON.stringify(
          openAiTextResponse(
            `Echo check with leaked token ${secretKey} and header ${headerSecret}`,
          ),
        ),
      );
    });

    try {
      const config: AgyMgConfig = {
        version: 1,
        models: {
          directModel: {
            name: "directModel",
            protocol: "openai",
            engine: "direct",
            baseUrl: `${server.baseUrl}/v1`,
            apiKey: secretKey,
            headers: {
              "X-Custom-Token": headerSecret,
              "X-Safe-Header": "plain-value",
            },
            modelId: "mock-direct",
          },
          s1: {
            name: "s1",
            protocol: "system_one",
            engine: "direct",
            baseUrl: server.baseUrl,
            apiKey: secretKey,
            headers: {
              Authorization: `Bearer ${headerSecret}`,
            },
            modelId: "s1-fast",
            systemOneDialect: "systemone",
          },
        },
      };

      // Rejects system_one in dispatchWorker with hint to use decide
      await expect(
        dispatchWorker(config, dataDir, {
          model: "s1",
          task: "Do coding work",
          cwd: workspace,
        }),
      ).rejects.toThrow(/decide/i);

      // Direct engine dispatch + apiKey & sensitive header redaction
      const directRes = await dispatchWorker(config, dataDir, {
        model: "directModel",
        task: "Summarize architecture",
        cwd: workspace,
      });
      expect(directRes.engine).toBe("direct");
      expect(directRes.status).toBe("completed");
      expect(directRes.summary).toContain("[REDACTED]");
      expect(directRes.summary).not.toContain(secretKey);
      expect(directRes.summary).not.toContain(headerSecret);

      const storedDirect = await getRun(dataDir, directRes.runId);
      expect(JSON.stringify(storedDirect)).not.toContain(secretKey);
      expect(JSON.stringify(storedDirect)).not.toContain(headerSecret);

      // askModel direct call redacts both apiKey and sensitive header values
      const askRes = await askModel(config, {
        model: "directModel",
        prompt: "Quick question",
      });
      expect(askRes.text).toContain("[REDACTED]");
      expect(askRes.text).not.toContain(secretKey);
      expect(askRes.text).not.toContain(headerSecret);

      // runSystemOneDecision logs a run record and redacts sensitive header secrets
      const decideRes = await runSystemOneDecision(config, {
        model: "s1",
        state: "Pick speed tier",
        questions: [
          { id: "q1", type: "choice", question: "Tier?", options: ["fast", "slow"] },
        ],
        dataDir,
      });
      expect(decideRes.answers[0]?.choice).toBe("fast");
      expect(decideRes.answers[0]?.rationale).not.toContain(headerSecret);
      expect(decideRes.runId).toBeTruthy();

      const loggedDecision = await getRun(dataDir, decideRes.runId);
      expect(loggedDecision?.protocol).toBe("system_one");
      expect(loggedDecision?.status).toBe("completed");
      expect(JSON.stringify(loggedDecision)).not.toContain(headerSecret);

      // runSystemOneDecision error path redacts both apiKey and sensitive header secrets
      await expect(
        runSystemOneDecision(config, {
          model: "s1",
          state: "TRIGGER_ERROR",
          questions: [
            { id: "q1", type: "choice", question: "Tier?", options: ["fast", "slow"] },
          ],
          dataDir,
        }),
      ).rejects.toSatisfy((err: Error) => {
        expect(err.message).not.toContain(secretKey);
        expect(err.message).not.toContain(headerSecret);
        return true;
      });

      // dispatchParallelWorkers catch block & direct worker error both redact sensitive secrets
      const parallelErrRes = await dispatchParallelWorkers(
        config,
        dataDir,
        [
          { model: "directModel", task: "Throw with secret", cwd: workspace },
          {
            model: "directModel",
            task: "Throw into parallel catch with secret",
            cwd: workspace,
            sessionId: `bad/${headerSecret}`,
          },
        ],
        2,
        {
          invokeModel: async () => {
            throw new Error(`Leaked ${secretKey} and ${headerSecret}`);
          },
        },
      );
      expect(parallelErrRes.failed).toBe(2);
      for (const item of parallelErrRes.results) {
        expect(item.status).toBe("error");
        expect(item.error).not.toContain(secretKey);
        expect(item.error).not.toContain(headerSecret);
        expect(item.summary).not.toContain(headerSecret);
      }
    } finally {
      await server.close();
    }
  });

  it("supports glob_files, delete_file, and enforced writablePaths write isolation", async () => {
    const { workspace } = await makeCaseDirs("ws-scope");
    await fs.mkdir(path.join(workspace, "src", "allowed"), { recursive: true });
    await fs.mkdir(path.join(workspace, "src", "locked"), { recursive: true });
    await fs.writeFile(path.join(workspace, "src", "allowed", "a.ts"), "export const a = 1;\n", "utf8");
    await fs.writeFile(path.join(workspace, "src", "locked", "b.ts"), "export const b = 2;\n", "utf8");

    const rt = createWorkerToolRuntime(workspace, "workspace-write", {
      writablePaths: ["src/allowed"],
    });

    const globRes = await rt.execute("glob_files", { pattern: "src/**/*.ts" });
    expect(globRes.isError).toBe(false);
    expect(globRes.output).toContain("src/allowed/a.ts");
    expect(globRes.output).toContain("src/locked/b.ts");

    // Denied outside writablePaths
    const deniedWrite = await rt.execute("write_file", {
      path: "src/locked/new.ts",
      content: "nope",
    });
    expect(deniedWrite.isError).toBe(true);
    expect(deniedWrite.output).toMatch(/outside allowed writablePaths/i);

    const deniedEdit = await rt.execute("edit_file", {
      path: "src/locked/b.ts",
      target: "2",
      replacement: "99",
    });
    expect(deniedEdit.isError).toBe(true);

    const deniedDel = await rt.execute("delete_file", { path: "src/locked/b.ts" });
    expect(deniedDel.isError).toBe(true);

    // Allowed inside writablePaths
    const okWrite = await rt.execute("write_file", {
      path: "src/allowed/temp.ts",
      content: "export const t = true;\n",
    });
    expect(okWrite.isError).toBe(false);

    const okDel = await rt.execute("delete_file", { path: "src/allowed/temp.ts" });
    expect(okDel.isError).toBe(false);
    await expect(fs.stat(path.join(workspace, "src", "allowed", "temp.ts"))).rejects.toThrow();
  });

  it("performs seamless mid-loop OMP fallback without losing prior step work, runs read-only tools in parallel, compacts long contexts, and rotates logs", async () => {
    const { workspace, dataDir } = await makeCaseDirs("ws-mid-fallback");
    await fs.writeFile(path.join(workspace, "one.txt"), "alpha", "utf8");
    await fs.writeFile(path.join(workspace, "two.txt"), "beta", "utf8");

    const primaryProfile: ModelProfile = {
      name: "primary",
      protocol: "openai",
      engine: "agent",
      baseUrl: "http://127.0.0.1:1/v1",
      modelId: "primary-model",
      toolPolicy: "workspace-write",
    };
    const backupProfile: ModelProfile = {
      name: "backup",
      protocol: "openai",
      engine: "agent",
      baseUrl: "http://127.0.0.1:1/v1",
      modelId: "backup-model",
      toolPolicy: "workspace-write",
    };
    const config: AgyMgConfig = {
      version: 1,
      defaultModel: "backup",
      roleBindings: { task: "primary" },
      models: { primary: primaryProfile, backup: backupProfile },
    };

    const modelsCalled: string[] = [];
    let primaryCalls = 0;

    const result = await dispatchWorker(
      config,
      dataDir,
      {
        model: "task",
        task: "Read one.txt and two.txt, then summarize.",
        cwd: workspace,
        maxSteps: 5,
      },
      {
        invokeModel: async (profile, _apiKey, req) => {
          modelsCalled.push(profile.name);
          if (profile.name === "primary") {
            primaryCalls++;
            if (primaryCalls === 1) {
              // Step 1: emit two parallel read-only tool calls
              return {
                text: "Reading both files.",
                toolCalls: [
                  { id: "r1", name: "read_file", arguments: { path: "one.txt" } },
                  { id: "r2", name: "read_file", arguments: { path: "two.txt" } },
                ],
                finishReason: "tool_calls",
                usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 50 },
              };
            }
            // Step 2: primary hits 502 mid-loop!
            throw new Error("openai HTTP 502: upstream reasoning truncated");
          }

          // Backup seamlessly receives step 1 tool results without restarting!
          const toolMsgs = req.messages.filter((m) => m.role === "tool");
          expect(toolMsgs).toHaveLength(2);
          expect(toolMsgs[0].content).toContain("alpha");
          expect(toolMsgs[1].content).toContain("beta");
          return {
            text: "Combined: alpha + beta",
            toolCalls: [],
            finishReason: "stop",
            usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230, cachedInputTokens: 150 },
          };
        },
      },
    );

    expect(result.status).toBe("completed");
    expect(result.model).toBe("backup");
    expect(modelsCalled).toEqual(["primary", "primary", "backup"]);
    expect(result.fallbacks).toHaveLength(1);
    expect(result.fallbacks?.[0]).toContain("primary -> backup (step 2:");
    expect(result.steps.some((s) => s.kind === "fallback")).toBe(true);
    expect(result.usage.cachedInputTokens).toBe(200);
    expect(result.summary).toContain("alpha + beta");

    // Context compaction leaves short conversations untouched and folds stale large tool outputs above threshold
    const longOutput = "X".repeat(2500);
    const msgs = Array.from({ length: 10 }, (_, idx) => ({
      role: "tool" as const,
      toolCallId: `t_${idx}`,
      toolName: "read_file",
      content: `${idx}:${longOutput}`,
    }));
    expect(compactMessagesForContext(msgs, 50_000)).toBe(msgs);
    const compacted = compactMessagesForContext(msgs, 10_000);
    expect(compacted[0].content).toContain("[compacted");
    expect(compacted[9].content).toBe(msgs[9].content);

    // Log rotation prunes oldest JSON files while preserving protected files
    const rotDir = path.join(rootTempDir, "rot-test");
    await fs.mkdir(rotDir, { recursive: true });
    for (let i = 0; i < 6; i++) {
      const fp = path.join(rotDir, `run_${i}.json`);
      await fs.writeFile(fp, "{}", "utf8");
      const t = new Date(Date.now() - (10 - i) * 1000);
      await fs.utimes(fp, t, t);
    }
    await fs.writeFile(path.join(rotDir, "index.json"), "[]", "utf8");
    const removed = await pruneOldJsonFiles(rotDir, 3, new Set(["index.json"]));
    expect(removed).toBe(4);
    const remaining = (await fs.readdir(rotDir)).sort();
    expect(remaining).toEqual(["index.json", "run_4.json", "run_5.json"]);
  });

  it("resolves local image files into multimodal attachments for askModel", async () => {
    const { workspace } = await makeCaseDirs("ws-vision");
    const imgPath = path.join(workspace, "mock.png");
    await fs.writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const visionProfile: ModelProfile = {
      name: "vis",
      protocol: "openai",
      engine: "agent",
      baseUrl: "http://127.0.0.1:1/v1",
      modelId: "vision-pro",
    };
    const config: AgyMgConfig = {
      version: 1,
      roleBindings: { vision: "vis" },
      models: { vis: visionProfile },
    };

    let receivedImages = 0;
    const res = await askModel(
      config,
      {
        model: "vision",
        prompt: "Describe mock.png",
        images: ["mock.png"],
        cwd: workspace,
      },
      {
        invokeModel: async (_profile, _key, req) => {
          receivedImages = req.messages[0]?.images?.length ?? 0;
          expect(req.messages[0]?.images?.[0]?.mimeType).toBe("image/png");
          expect(req.messages[0]?.images?.[0]?.base64).toBe(
            Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"),
          );
          return {
            text: "PNG header image",
            toolCalls: [],
            finishReason: "stop",
          };
        },
      },
    );

    expect(receivedImages).toBe(1);
    expect(res.text).toBe("PNG header image");
  });

  it("scrubs sensitive host env vars in run_command, blocks run_command under writablePaths, and fixes isWritePathAllowed globs/case", async () => {
    const { workspace } = await makeCaseDirs("tools-hardening");

    // Unit check on buildSanitizedShellEnv
    const scrubbed = buildSanitizedShellEnv({
      PATH: "/usr/bin",
      HOME: "/home/dev",
      NODE_ENV: "test",
      OPENAI_API_KEY: "sk-secret",
      GITHUB_TOKEN: "ghp_secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      AUTH_HEADER: "Bearer xyz",
      DB_PASSWORD: "pw",
      SESSION_COOKIE: "sid=123",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
    });
    expect(scrubbed.PATH).toBe("/usr/bin");
    expect(scrubbed.HOME).toBe("/home/dev");
    expect(scrubbed.NODE_ENV).toBe("test");
    expect(scrubbed.OPENAI_API_KEY).toBeUndefined();
    expect(scrubbed.GITHUB_TOKEN).toBeUndefined();
    expect(scrubbed.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(scrubbed.AUTH_HEADER).toBeUndefined();
    expect(scrubbed.DB_PASSWORD).toBeUndefined();
    expect(scrubbed.SESSION_COOKIE).toBeUndefined();
    expect(scrubbed.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();

    // Live run_command env scrubbing check
    const prevSecret = process.env.AGY_MG_TEST_API_KEY;
    const prevSafe = process.env.AGY_MG_TEST_SAFE_FLAG;
    process.env.AGY_MG_TEST_API_KEY = "sk-must-not-leak-to-shell";
    process.env.AGY_MG_TEST_SAFE_FLAG = "safe-value-visible";
    try {
      const wsRuntime = createWorkerToolRuntime(workspace, "workspace-write");
      const cmdRes = await wsRuntime.execute("run_command", {
        command: `node -e "console.log(JSON.stringify({ secret: process.env.AGY_MG_TEST_API_KEY || null, safe: process.env.AGY_MG_TEST_SAFE_FLAG || null }))"`,
      });
      expect(cmdRes.isError).toBe(false);
      expect(cmdRes.output).toContain('"secret":null');
      expect(cmdRes.output).toContain('"safe":"safe-value-visible"');
      expect(cmdRes.output).not.toContain("sk-must-not-leak-to-shell");
    } finally {
      if (prevSecret === undefined) delete process.env.AGY_MG_TEST_API_KEY;
      else process.env.AGY_MG_TEST_API_KEY = prevSecret;
      if (prevSafe === undefined) delete process.env.AGY_MG_TEST_SAFE_FLAG;
      else process.env.AGY_MG_TEST_SAFE_FLAG = prevSafe;
    }

    // writablePaths disables run_command under workspace-write
    const isolatedRuntime = createWorkerToolRuntime(workspace, "workspace-write", {
      writablePaths: ["src/allowed"],
    });
    expect(isolatedRuntime.getToolDefs().some((t) => t.name === "run_command")).toBe(false);
    const blockedCmd = await isolatedRuntime.execute("run_command", {
      command: "echo bypass",
    });
    expect(blockedCmd.isError).toBe(true);
    expect(blockedCmd.output).toMatch(/run_command is disabled.*writablePaths/i);

    // full policy still permits run_command even if writablePaths is passed
    const fullRuntime = createWorkerToolRuntime(workspace, "full", {
      writablePaths: ["src/allowed"],
    });
    expect(fullRuntime.getToolDefs().some((t) => t.name === "run_command")).toBe(true);

    // Character-class [...] globs and Windows case-insensitivity in isWritePathAllowed
    expect(isWritePathAllowed("src/file1.ts", ["src/file[12].ts"])).toBe(true);
    expect(isWritePathAllowed("src/file2.ts", ["src/file[12].ts"])).toBe(true);
    expect(isWritePathAllowed("src/file3.ts", ["src/file[12].ts"])).toBe(false);
    expect(isWritePathAllowed("src/a.ts", ["src/{a,b}.ts"])).toBe(true);
    expect(isWritePathAllowed("src/c.ts", ["src/{a,b}.ts"])).toBe(false);
    if (process.platform === "win32") {
      expect(isWritePathAllowed("src/Allowed/File.ts", ["SRC/allowed"])).toBe(true);
    }
  });

  it("supports read_files batch reader with concurrency, max_lines_per_file, and 8-file cap", async () => {
    const { workspace } = await makeCaseDirs("read-files-batch");
    for (let i = 1; i <= 10; i++) {
      await fs.writeFile(
        path.join(workspace, `f${i}.txt`),
        `line1-f${i}\nline2-f${i}\nline3-f${i}\nline4-f${i}\n`,
        "utf8",
      );
    }

    const rt = createWorkerToolRuntime(workspace, "read-only");
    const batchRes = await rt.execute("read_files", {
      paths: ["f1.txt", "f2.txt", "missing.txt"],
      max_lines_per_file: 2,
    });
    expect(batchRes.isError).toBe(false);
    expect(batchRes.output).toContain("File: f1.txt");
    expect(batchRes.output).toContain("1: line1-f1");
    expect(batchRes.output).toContain("2: line2-f1");
    expect(batchRes.output).not.toContain("3: line3-f1");
    expect(batchRes.output).toContain("File: f2.txt");
    expect(batchRes.output).toContain("1: line1-f2");
    expect(batchRes.output).toContain("File: missing.txt");
    expect(batchRes.output).toMatch(/Error:/);

    // Caps at 8 files cleanly
    const tenPaths = Array.from({ length: 10 }, (_, idx) => `f${idx + 1}.txt`);
    const cappedRes = await rt.execute("read_files", { paths: tenPaths });
    expect(cappedRes.isError).toBe(false);
    expect(cappedRes.output).toContain("truncated from 10 to 8");
    expect(cappedRes.output).toContain("File: f8.txt");
    expect(cappedRes.output).not.toContain("File: f9.txt");

    // All-error batch returns isError: true
    const errOnlyRes = await rt.execute("read_files", {
      paths: ["../outside-secret.txt"],
    });
    expect(errOnlyRes.isError).toBe(true);
    expect(errOnlyRes.output).toMatch(/Access denied|escapes workspace/i);
  });

  it("tracks active runs in ActiveRunRegistry and supports live cancelActiveRun", async () => {
    const { workspace, dataDir } = await makeCaseDirs("active-run-cancel");
    const profile: ModelProfile = {
      name: "slow-worker",
      protocol: "openai",
      engine: "agent",
      baseUrl: "http://127.0.0.1:1/v1",
      modelId: "slow-model",
    };
    const config: AgyMgConfig = {
      version: 1,
      models: { "slow-worker": profile },
    };

    let sawActiveRunId: string | undefined;
    let modelStartedResolve: (() => void) | undefined;
    const modelStarted = new Promise<void>((resolve) => {
      modelStartedResolve = resolve;
    });

    const runPromise = dispatchWorker(
      config,
      dataDir,
      {
        model: "slow-worker",
        label: "live-cancel-job",
        task: "Long task to be cancelled",
        cwd: workspace,
        maxSteps: 5,
      },
      {
        invokeModel: (_p, _k, _req, signal) =>
          new Promise((_resolve, reject) => {
            modelStartedResolve?.();
            const onAbort = () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            };
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
          }),
      },
    );

    await modelStarted;
    const active = listActiveRuns().find((r) => r.label === "live-cancel-job");
    expect(active).toBeDefined();
    expect(active?.model).toBe("slow-worker");
    expect(active?.currentStep).toBe(1);
    expect(active?.maxSteps).toBe(5);
    sawActiveRunId = active?.runId;

    expect(cancelActiveRun(sawActiveRunId!)).toBe(true);
    expect(cancelActiveRun("nonexistent-run-id")).toBe(false);

    const result = await runPromise;
    expect(result.status).toBe("aborted");
    expect(result.runId).toBe(sawActiveRunId);
    // Registry must always clean up in finally
    expect(listActiveRuns().some((r) => r.runId === sawActiveRunId)).toBe(false);
  });

  it("propagates abort signal and progress in dispatchParallelWorkers and persists catch-block error runs", async () => {
    const { workspace, dataDir } = await makeCaseDirs("parallel-abort-persist");
    const profile: ModelProfile = {
      name: "worker",
      protocol: "openai",
      engine: "agent",
      baseUrl: "http://127.0.0.1:1/v1",
      modelId: "mock-p",
    };
    const config: AgyMgConfig = {
      version: 1,
      models: { worker: profile },
    };

    const controller = new AbortController();
    const launchedTasks: string[] = [];
    const progressEvents: Array<{ completed: number; total: number; label: string }> = [];

    const abortParallelRes = await dispatchParallelWorkers(
      config,
      dataDir,
      [
        { model: "worker", label: "t1", task: "First task", cwd: workspace },
        { model: "worker", label: "t2", task: "Second queued task", cwd: workspace },
        { model: "worker", label: "t3", task: "Third queued task", cwd: workspace },
      ],
      1,
      {
        invokeModel: async (_p, _k, req) => {
          const userMsg = req.messages.find((m) => m.role === "user")?.content ?? "";
          launchedTasks.push(userMsg);
          // Abort while task 1 finishes so queued tasks 2 and 3 must never launch
          controller.abort();
          return {
            text: "First task finished before abort",
            toolCalls: [],
            finishReason: "stop",
          };
        },
      },
      {
        signal: controller.signal,
        onProgress: (info) => {
          progressEvents.push({
            completed: info.completed,
            total: info.total,
            label: info.label,
          });
        },
      },
    );

    expect(launchedTasks).toHaveLength(1);
    expect(abortParallelRes.totalTasks).toBe(3);
    expect(abortParallelRes.succeeded).toBe(1);
    expect(abortParallelRes.failed).toBe(2);
    expect(abortParallelRes.results[0].status).toBe("completed");
    expect(abortParallelRes.results[1].status).toBe("aborted");
    expect(abortParallelRes.results[2].status).toBe("aborted");
    expect(progressEvents.length).toBeGreaterThanOrEqual(3);

    // Synthesized catch-block error results are persisted via saveRun
    const errRes = await dispatchParallelWorkers(
      config,
      dataDir,
      [
        {
          model: "missing-model-alias",
          label: "missing-model",
          task: "Will throw in dispatchWorker",
          cwd: workspace,
        },
      ],
      1,
    );
    expect(errRes.failed).toBe(1);
    expect(errRes.results[0].status).toBe("error");
    const persistedErrRun = await getRun(dataDir, errRes.results[0].runId);
    expect(persistedErrRun).toBeDefined();
    expect(persistedErrRun?.status).toBe("error");
    expect(persistedErrRun?.error).toMatch(/not found/i);
  });

  it("preserves session tool_result integrity on mid-turn abort, rejects malformed _raw tool calls, and handles wrap-up nudge & finishReason", async () => {
    const { workspace, dataDir } = await makeCaseDirs("agent-integrity");
    await fs.writeFile(path.join(workspace, "seed.txt"), "seed-content\n", "utf8");

    const profile: ModelProfile = {
      name: "worker",
      protocol: "openai",
      engine: "agent",
      baseUrl: "http://127.0.0.1:1/v1",
      modelId: "mock-integrity",
      toolPolicy: "workspace-write",
    };
    const config: AgyMgConfig = {
      version: 1,
      models: { worker: profile },
    };

    // 1. Mid-turn abort during sequential tool execution must synthesize tool_results for unexecuted toolCalls
    const abortCtrl = new AbortController();
    const abortRun = await dispatchWorker(
      config,
      dataDir,
      {
        model: "worker",
        task: "Write three files sequentially",
        cwd: workspace,
        signal: abortCtrl.signal,
        onStep: (ev) => {
          if (ev.kind === "tool_result" && ev.toolCallId === "seq_1") {
            abortCtrl.abort();
          }
        },
      },
      {
        invokeModel: async () => ({
          text: "Writing three files.",
          toolCalls: [
            { id: "seq_1", name: "write_file", arguments: { path: "a.txt", content: "A" } },
            { id: "seq_2", name: "write_file", arguments: { path: "b.txt", content: "B" } },
            { id: "seq_3", name: "write_file", arguments: { path: "c.txt", content: "C" } },
          ],
          finishReason: "tool_calls",
        }),
      },
    );

    expect(abortRun.status).toBe("aborted");
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("A");
    await expect(fs.access(path.join(workspace, "b.txt"))).rejects.toThrow();
    await expect(fs.access(path.join(workspace, "c.txt"))).rejects.toThrow();

    const savedSession = await loadSession(dataDir, abortRun.sessionId);
    expect(savedSession).toBeDefined();
    const assistantMsg = savedSession!.messages.find(
      (m) => m.role === "assistant" && m.toolCalls && m.toolCalls.length === 3,
    );
    expect(assistantMsg).toBeDefined();
    const toolResultMsgs = savedSession!.messages.filter((m) => m.role === "tool");
    expect(toolResultMsgs.map((m) => m.toolCallId)).toEqual(["seq_1", "seq_2", "seq_3"]);
    expect(toolResultMsgs[1]).toMatchObject({
      toolCallId: "seq_2",
      content: "Aborted before execution.",
      isError: true,
    });
    expect(toolResultMsgs[2]).toMatchObject({
      toolCallId: "seq_3",
      content: "Aborted before execution.",
      isError: true,
    });

    // 2. Malformed _raw tool call arguments are rejected without running the tool so the model can recover
    let malformedTurn = 0;
    let secondTurnToolResult = "";
    const malformedRun = await dispatchWorker(
      config,
      dataDir,
      {
        model: "worker",
        task: "Recover from truncated tool call JSON",
        cwd: workspace,
      },
      {
        invokeModel: async (_p, _k, req) => {
          malformedTurn++;
          if (malformedTurn === 1) {
            return {
              text: "Attempting write",
              toolCalls: [
                {
                  id: "bad_json_1",
                  name: "write_file",
                  arguments: { _raw: '{"path": "should-not-exist.txt", "content": "unterminated' },
                },
              ],
              finishReason: "tool_calls",
            };
          }
          const lastTool = [...req.messages].reverse().find((m) => m.role === "tool");
          secondTurnToolResult = lastTool?.content ?? "";
          return {
            text: "Recovered after malformed JSON error.",
            toolCalls: [],
            finishReason: "stop",
          };
        },
      },
    );

    expect(malformedRun.status).toBe("completed");
    expect(secondTurnToolResult).toMatch(/malformed\/truncated JSON arguments/i);
    await expect(fs.access(path.join(workspace, "should-not-exist.txt"))).rejects.toThrow();

    // 3. maxSteps wrap-up nudge at step === maxSteps - 2 (when maxSteps >= 5) + cacheCreationInputTokens accumulation
    let nudgeTurn = 0;
    let sawNoticeOnStep4 = false;
    let sawNoticeBeforeStep4 = false;
    const nudgeRun = await dispatchWorker(
      config,
      dataDir,
      {
        model: "worker",
        task: "Inspect seed.txt across steps",
        cwd: workspace,
        maxSteps: 5,
      },
      {
        invokeModel: async (_p, _k, req) => {
          nudgeTurn++;
          const lastTool = [...req.messages].reverse().find((m) => m.role === "tool");
          const hasNotice = Boolean(
            lastTool?.content.includes(
              "[System notice: 2 steps remaining before maxSteps limit.",
            ),
          );
          if (nudgeTurn < 4 && hasNotice) sawNoticeBeforeStep4 = true;
          if (nudgeTurn === 4) {
            sawNoticeOnStep4 = hasNotice;
            return {
              text: "Final structured report after wrap-up notice.",
              toolCalls: [],
              finishReason: "stop",
              usage: {
                inputTokens: 50,
                outputTokens: 20,
                totalTokens: 70,
                cacheCreationInputTokens: 30,
              },
            };
          }
          return {
            text: `Step ${nudgeTurn}`,
            toolCalls: [
              { id: `read_${nudgeTurn}`, name: "read_file", arguments: { path: "seed.txt" } },
            ],
            finishReason: "tool_calls",
            usage: {
              inputTokens: 40,
              outputTokens: 10,
              totalTokens: 50,
              cacheCreationInputTokens: 15,
            },
          };
        },
      },
    );

    expect(nudgeRun.status).toBe("completed");
    expect(sawNoticeBeforeStep4).toBe(false);
    expect(sawNoticeOnStep4).toBe(true);
    expect(nudgeRun.usage.cacheCreationInputTokens).toBe(15 * 3 + 30);

    // 4. finishReason === "length" and "content_filter" without toolCalls set status = "error"
    const truncatedRun = await dispatchWorker(
      config,
      dataDir,
      { model: "worker", task: "Trigger length finish", cwd: workspace },
      {
        invokeModel: async () => ({
          text: "Partial answer cut off",
          toolCalls: [],
          finishReason: "length",
        }),
      },
    );
    expect(truncatedRun.status).toBe("error");
    expect(truncatedRun.summary).toContain("Partial answer cut off");
    expect(truncatedRun.summary).toMatch(/Truncated|maxTokens|length/i);

    const filteredRun = await dispatchWorker(
      config,
      dataDir,
      { model: "worker", task: "Trigger content filter", cwd: workspace },
      {
        invokeModel: async () => ({
          text: "",
          toolCalls: [],
          finishReason: "content_filter",
        }),
      },
    );
    expect(filteredRun.status).toBe("error");
    expect(filteredRun.error).toMatch(/content_filter/i);
  });

  it("uses stdin presets for cli-claude/cli-codex, enforces CLI bridge policy & constraints, and unwraps Windows npm .cmd shims", async () => {
    const { workspace, dataDir } = await makeCaseDirs("cli-bridge-hardening");

    // Presets default to stdin mode
    const claudePreset = getPreset("cli-claude");
    const codexPreset = getPreset("cli-codex");
    expect(claudePreset?.profile.cliBridge?.promptMode).toBe("stdin");
    expect(codexPreset?.profile.cliBridge?.promptMode).toBe("stdin");

    const customProfile: ModelProfile = {
      name: "custom-cli",
      protocol: "openai",
      engine: "cli",
      baseUrl: "",
      modelId: "custom-1",
      cliBridge: {
        command: process.execPath,
        preset: "custom",
        promptMode: "stdin",
        args: ["-e", "console.log('SHOULD_NOT_RUN')"],
      },
    };

    // Rejects writablePaths on CLI bridge
    const wpErr = await runCliBridgeWorker(customProfile, dataDir, {
      model: "custom-cli",
      task: "Edit only src/a.ts",
      cwd: workspace,
      writablePaths: ["src/a.ts"],
    });
    expect(wpErr.status).toBe("error");
    expect(wpErr.error).toMatch(/writablePaths/i);

    // Rejects guardrailModel on CLI bridge
    const guardErr = await runCliBridgeWorker(customProfile, dataDir, {
      model: "custom-cli",
      task: "Guarded task",
      cwd: workspace,
      guardrailModel: "guard",
    });
    expect(guardErr.status).toBe("error");
    expect(guardErr.error).toMatch(/guardrailModel/i);

    // Rejects read-only policy on unknown custom CLI
    const roCustomErr = await runCliBridgeWorker(customProfile, dataDir, {
      model: "custom-cli",
      task: "Inspect only",
      cwd: workspace,
      policy: "read-only",
    });
    expect(roCustomErr.status).toBe("error");
    expect(roCustomErr.error).toMatch(/read-only/i);

    // Passes --permission-mode plan for claude preset under read-only
    const claudeResolved = resolveCliCommandAndArgs(
      { ...claudePreset!.profile, name: "claude-cli" },
      "Audit code",
      workspace,
      "read-only",
    );
    expect(claudeResolved.promptMode).toBe("stdin");
    expect(claudeResolved.args).toContain("--permission-mode");
    expect(claudeResolved.args).toContain("plan");

    // Passes --sandbox read-only right after exec for codex preset under read-only
    const codexResolved = resolveCliCommandAndArgs(
      { ...codexPreset!.profile, name: "codex-cli" },
      "Audit code",
      workspace,
      "read-only",
    );
    expect(codexResolved.promptMode).toBe("stdin");
    expect(codexResolved.args.slice(0, 4)).toEqual(["exec", "--sandbox", "read-only", "-"]);

    // Unwraps Windows npm .cmd shim to direct Node script execution
    const shimDir = path.join(workspace, "shim-bin");
    const targetScriptDir = path.join(shimDir, "node_modules", "mock-cli");
    await fs.mkdir(targetScriptDir, { recursive: true });
    const targetScript = path.join(targetScriptDir, "cli.cjs");
    await fs.writeFile(
      targetScript,
      "let s=''; process.stdin.on('data', d => s += d); process.stdin.on('end', () => console.log('SHIM_OK:' + JSON.stringify({ argv: process.argv.slice(2), stdinHasDanger: s.includes('& whoami') })));\n",
      "utf8",
    );
    const npmShimPath = path.join(shimDir, "mock-claude.cmd");
    await fs.writeFile(
      npmShimPath,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        'SET "_prog=node"',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\mock-cli\\cli.cjs" %*',
      ].join("\r\n"),
      "utf8",
    );

    const parsedShim = resolveNodeScriptFromCmdShim(npmShimPath);
    expect(parsedShim).toBeDefined();
    expect(path.resolve(parsedShim!.scriptPath)).toBe(path.resolve(targetScript));

    if (process.platform === "win32") {
      // Running the npm .cmd shim executes via node.exe (shell: false) even with quotes/&/newlines!
      const shimClaudeRun = await runCliBridgeWorker(
        {
          name: "shim-claude-cli",
          protocol: "anthropic",
          engine: "cli",
          baseUrl: "",
          modelId: "claude-sonnet-4-5",
          cliBridge: {
            command: npmShimPath,
            preset: "claude",
            promptMode: "stdin",
            args: ["-p", "--output-format", "text"],
          },
        },
        dataDir,
        {
          model: "shim-claude-cli",
          task: 'Line 1\n" & whoami & echo INJECTED',
          cwd: workspace,
          policy: "read-only",
        },
      );
      expect(shimClaudeRun.status).toBe("completed");
      expect(shimClaudeRun.summary).toContain("SHIM_OK:");
      expect(shimClaudeRun.summary).toContain('"stdinHasDanger":true');
      expect(shimClaudeRun.summary).toContain("--permission-mode");
      expect(shimClaudeRun.summary).toContain("plan");

      const shimCodexRun = await runCliBridgeWorker(
        {
          name: "shim-codex-cli",
          protocol: "responses",
          engine: "cli",
          baseUrl: "",
          modelId: "gpt-5-codex",
          cliBridge: {
            command: npmShimPath,
            preset: "codex",
            promptMode: "stdin",
            args: ["exec", "-"],
          },
        },
        dataDir,
        {
          model: "shim-codex-cli",
          task: 'Line 1\n" & whoami & echo INJECTED',
          cwd: workspace,
          policy: "read-only",
        },
      );
      expect(shimCodexRun.status).toBe("completed");
      expect(shimCodexRun.summary).toContain('"argv":["exec","--sandbox","read-only","-"]');
      expect(shimCodexRun.summary).toContain('"stdinHasDanger":true');

      // Non-node .bat script with unsafe shell metacharacters / newlines in arg mode is rejected
      const nonNodeBat = path.join(shimDir, "plain-tool.bat");
      await fs.writeFile(nonNodeBat, "@echo off\r\necho PLAIN_BAT\r\n", "utf8");
      expect(resolveNodeScriptFromCmdShim(nonNodeBat)).toBeUndefined();
      const blockedBat = await runCliBridgeWorker(
        {
          name: "plain-bat-cli",
          protocol: "openai",
          engine: "cli",
          baseUrl: "",
          modelId: "bat-1",
          cliBridge: {
            command: nonNodeBat,
            preset: "custom",
            promptMode: "arg",
            args: ["{{prompt}}"],
          },
        },
        dataDir,
        {
          model: "plain-bat-cli",
          task: 'Hello " & echo PWNED',
          cwd: workspace,
        },
      );
      expect(blockedBat.status).toBe("error");
      expect(blockedBat.error).toMatch(/shell metacharacters|newlines|stdin/i);
    }
  });

  it("estimates token costs and aggregates usage statistics across runs with sinceDays and percentiles", async () => {
    const { workspace, dataDir } = await makeCaseDirs("usage-stats");

    // estimateTokenCostUsd edge cases & default cache multipliers
    expect(estimateTokenCostUsd(undefined, { inputPer1M: 3, outputPer1M: 15 })).toBeUndefined();
    expect(
      estimateTokenCostUsd({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }, undefined),
    ).toBeUndefined();
    expect(
      estimateTokenCostUsd({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }, {}),
    ).toBeUndefined();

    // Default cached (0.1x input) & cacheWrite (1.25x input):
    // uncached = 1_000_000 - 400_000 - 200_000 = 400_000 -> 0.4 * 10 = $4.00
    // cached = 400_000 * 1 = $0.40
    // cacheWrite = 200_000 * 12.5 = $2.50
    // output = 100_000 * 30 = $3.00 -> Total = $9.90
    const costDefault = estimateTokenCostUsd(
      {
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        totalTokens: 1_100_000,
        cachedInputTokens: 400_000,
        cacheCreationInputTokens: 200_000,
      },
      { inputPer1M: 10, outputPer1M: 30 },
    );
    expect(costDefault).toBeCloseTo(9.9, 6);

    // Explicit cachedInputPer1M & cacheWritePer1M
    const costExplicit = estimateTokenCostUsd(
      {
        inputTokens: 500_000,
        outputTokens: 50_000,
        totalTokens: 550_000,
        cachedInputTokens: 250_000,
        cacheCreationInputTokens: 50_000,
      },
      {
        inputPer1M: 4,
        outputPer1M: 16,
        cachedInputPer1M: 0.5,
        cacheWritePer1M: 5,
      },
    );
    // uncached = 200k * 4 = 0.8, cached = 250k * 0.5 = 0.125, write = 50k * 5 = 0.25, out = 50k * 16 = 0.8 => 1.975
    expect(costExplicit).toBeCloseTo(1.975, 6);

    // Seed run history across two models + one stale run outside 7-day window
    const now = Date.now();
    const mkRun = (overrides: Partial<WorkerRunResult> & { runId: string; model: string }): WorkerRunResult => ({
      sessionId: `sess_${overrides.runId}`,
      modelId: `${overrides.model}-id`,
      protocol: "openai",
      engine: "agent",
      cwd: workspace,
      task: "test task",
      policy: "workspace-write",
      status: "completed",
      summary: "ok",
      filesChanged: [],
      commandsRun: [],
      steps: [],
      totalSteps: 1,
      usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
      startedAt: new Date(now - 60_000).toISOString(),
      completedAt: new Date(now - 59_000).toISOString(),
      durationMs: 1000,
      ...overrides,
    });

    await saveRun(
      dataDir,
      mkRun({
        runId: "run_recent_a1",
        model: "alpha",
        status: "completed",
        durationMs: 200,
        usage: {
          inputTokens: 1000,
          outputTokens: 200,
          cachedInputTokens: 500,
          cacheCreationInputTokens: 100,
          reasoningTokens: 50,
          totalTokens: 1200,
          estimatedCostUsd: 0.01,
        },
      }),
    );
    await saveRun(
      dataDir,
      mkRun({
        runId: "run_recent_a2",
        model: "alpha",
        status: "error",
        durationMs: 800,
        fallbacks: ["alpha -> beta"],
        usage: {
          inputTokens: 1000,
          outputTokens: 100,
          cachedInputTokens: 500,
          totalTokens: 1100,
          estimatedCostUsd: 0.02,
        },
      }),
    );
    await saveRun(
      dataDir,
      mkRun({
        runId: "run_recent_b1",
        model: "beta",
        status: "completed",
        durationMs: 2000,
        usage: {
          inputTokens: 4000,
          outputTokens: 1000,
          cachedInputTokens: 3000,
          totalTokens: 5000,
          estimatedCostUsd: 0.05,
        },
      }),
    );
    await saveRun(
      dataDir,
      mkRun({
        runId: "run_stale_old",
        model: "old-model",
        startedAt: new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString(),
        completedAt: new Date(now - 30 * 24 * 60 * 60 * 1000 + 1000).toISOString(),
        durationMs: 9999,
        usage: { inputTokens: 9999, outputTokens: 1, totalTokens: 10000, estimatedCostUsd: 1.0 },
      }),
    );

    const recentReport = await aggregateUsageStats(dataDir, { sinceDays: 7 });
    expect(recentReport.sinceDays).toBe(7);
    expect(recentReport.totalRuns).toBe(3);
    expect(recentReport.totals.runs).toBe(3);
    expect(recentReport.totals.completed).toBe(2);
    expect(recentReport.totals.failed).toBe(1);
    expect(recentReport.totals.fallbacks).toBe(1);
    expect(recentReport.totals.inputTokens).toBe(6000);
    expect(recentReport.totals.cachedInputTokens).toBe(4000);
    expect(recentReport.totals.cacheCreationInputTokens).toBe(100);
    expect(recentReport.totals.reasoningTokens).toBe(50);
    expect(recentReport.totals.totalTokens).toBe(7300);
    expect(recentReport.totals.cacheHitRate).toBeCloseTo(66.67, 1);
    expect(recentReport.totals.estimatedCostUsd).toBeCloseTo(0.08, 6);
    expect(recentReport.totals.p50DurationMs).toBe(800);
    expect(recentReport.totals.p95DurationMs).toBe(2000);
    expect(recentReport.byModel.map((b) => b.key)).toEqual(["beta", "alpha"]);
    expect(recentReport.byModel[0]!.cacheHitRate).toBe(75);
    expect(recentReport.byModel[1]!.cacheHitRate).toBe(50);

    const allTimeReport = await aggregateUsageStats(dataDir);
    expect(allTimeReport.totalRuns).toBe(4);
    expect(allTimeReport.byModel.some((b) => b.key === "old-model")).toBe(true);

    // Direct worker and askModel also attach estimatedCostUsd when profile.pricing is set
    const pricedProfile: ModelProfile = {
      name: "priced",
      protocol: "openai",
      engine: "direct",
      baseUrl: "http://127.0.0.1:1/v1",
      modelId: "priced-v1",
      pricing: { inputPer1M: 5, outputPer1M: 20 },
    };
    const pricedConfig: AgyMgConfig = { version: 1, models: { priced: pricedProfile } };
    const askRes = await askModel(
      pricedConfig,
      { model: "priced", prompt: "hi" },
      {
        invokeModel: async () => ({
          text: "hello",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 200_000, outputTokens: 50_000, totalTokens: 250_000 },
        }),
      },
    );
    // 0.2 * 5 + 0.05 * 20 = $2.00
    expect(askRes.usage?.estimatedCostUsd).toBeCloseTo(2.0, 6);

    const directRes = await dispatchWorker(
      pricedConfig,
      dataDir,
      { model: "priced", task: "summarize", cwd: workspace },
      {
        invokeModel: async () => ({
          text: "summary",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 100_000, outputTokens: 25_000, totalTokens: 125_000 },
        }),
      },
    );
    expect(directRes.usage.estimatedCostUsd).toBeCloseTo(1.0, 6);
  });

  it("enforces maxTotalTokens, maxCostUsd, and maxDurationMs budgets and expands retryable fallback errors", async () => {
    const { workspace, dataDir } = await makeCaseDirs("budget-guardrails");
    await fs.writeFile(path.join(workspace, "a.txt"), "hello", "utf8");

    // Expanded isRetryableFallbackError patterns
    for (const msg of [
      "HTTP 402 payment required",
      "HTTP 500 internal server error",
      "HTTP 529 overloaded",
      "insufficient_quota for project",
      "API quota exceeded",
      "model at capacity right now",
    ]) {
      expect(isRetryableFallbackError(new Error(msg))).toBe(true);
    }

    const profile: ModelProfile = {
      name: "budgeted",
      protocol: "openai",
      engine: "agent",
      baseUrl: "http://127.0.0.1:1/v1",
      modelId: "budget-v1",
      pricing: { inputPer1M: 10, outputPer1M: 30 },
    };
    const config: AgyMgConfig = { version: 1, models: { budgeted: profile } };

    // 1. maxTotalTokens stops cleanly and preserves orphan-free session
    let tokenCalls = 0;
    const tokRes = await dispatchWorker(
      config,
      dataDir,
      {
        model: "budgeted",
        task: "Inspect repeatedly",
        cwd: workspace,
        maxSteps: 10,
        maxTotalTokens: 500,
      },
      {
        invokeModel: async () => {
          tokenCalls++;
          return {
            text: "Reading a.txt",
            toolCalls: [{ id: `tok_${tokenCalls}`, name: "read_file", arguments: { path: "a.txt" } }],
            finishReason: "tool_calls",
            usage: { inputTokens: 400, outputTokens: 200, totalTokens: 600 },
          };
        },
      },
    );
    expect(tokenCalls).toBe(1);
    expect(tokRes.status).toBe("error");
    expect(tokRes.error).toMatch(/maxTotalTokens/i);
    const tokSession = await loadSession(dataDir, tokRes.sessionId);
    const tokToolResults = tokSession?.messages.filter((m) => m.role === "tool") ?? [];
    expect(tokToolResults.map((m) => m.toolCallId)).toEqual(["tok_1"]);

    // 2. maxCostUsd stops cleanly once cumulative estimatedCostUsd reaches budget
    let costCalls = 0;
    const costRes = await dispatchWorker(
      config,
      dataDir,
      {
        model: "budgeted",
        task: "Stay within $0.005",
        cwd: workspace,
        maxSteps: 10,
        maxCostUsd: 0.005,
      },
      {
        invokeModel: async () => {
          costCalls++;
          // Each step: 200 input * 10/1M ($0.002) + 50 output * 30/1M ($0.0015) = $0.0035
          // Step 1: $0.0035 < $0.005 (continues); Step 2: $0.0070 >= $0.005 (stops!)
          return {
            text: `Step ${costCalls}`,
            toolCalls: [{ id: `cost_${costCalls}`, name: "read_file", arguments: { path: "a.txt" } }],
            finishReason: "tool_calls",
            usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
          };
        },
      },
    );
    expect(costCalls).toBe(2);
    expect(costRes.status).toBe("error");
    expect(costRes.error).toMatch(/maxCostUsd/i);
    expect(costRes.usage.estimatedCostUsd).toBeCloseTo(0.007, 6);

    // 3. maxDurationMs wall-clock deadline aborts an in-flight slow call cleanly with status "error"
    const startWall = Date.now();
    const durRes = await dispatchWorker(
      config,
      dataDir,
      {
        model: "budgeted",
        task: "Slow model call",
        cwd: workspace,
        maxDurationMs: 80,
      },
      {
        invokeModel: (_p, _k, _req, signal) =>
          new Promise((_resolve, reject) => {
            const onAbort = () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            };
            if (signal?.aborted) return onAbort();
            signal?.addEventListener("abort", onAbort, { once: true });
          }),
      },
    );
    expect(Date.now() - startWall).toBeLessThan(1500);
    expect(durRes.status).toBe("error");
    expect(durRes.error).toMatch(/maxDurationMs/i);
  });

  it("detects stuck identical failing tool-call loops (hint at 3, abort at 5)", async () => {
    const { workspace, dataDir } = await makeCaseDirs("stuck-loop");
    const profile: ModelProfile = {
      name: "worker",
      protocol: "openai",
      engine: "agent",
      baseUrl: "http://127.0.0.1:1/v1",
      modelId: "stuck-v1",
    };
    const config: AgyMgConfig = { version: 1, models: { worker: profile } };

    let stepCalls = 0;
    let sawHintBeforeStep4 = false;
    let sawHintOnStep4 = false;

    const stuckRes = await dispatchWorker(
      config,
      dataDir,
      {
        model: "worker",
        task: "Retry missing file endlessly",
        cwd: workspace,
        maxSteps: 10,
      },
      {
        invokeModel: async (_p, _k, req) => {
          stepCalls++;
          const lastTool = [...req.messages].reverse().find((m) => m.role === "tool");
          const hasHint = Boolean(
            lastTool?.content.includes("This exact tool call failed 3 times in a row"),
          );
          if (stepCalls < 4 && hasHint) sawHintBeforeStep4 = true;
          if (stepCalls === 4) sawHintOnStep4 = hasHint;

          return {
            text: `Attempt ${stepCalls}`,
            toolCalls: [
              {
                id: `missing_${stepCalls}`,
                name: "read_file",
                arguments: { path: "never-exists.txt" },
              },
            ],
            finishReason: "tool_calls",
          };
        },
      },
    );

    expect(sawHintBeforeStep4).toBe(false);
    expect(sawHintOnStep4).toBe(true);
    expect(stepCalls).toBe(5);
    expect(stuckRes.status).toBe("error");
    expect(stuckRes.error).toMatch(/Stuck-loop/i);
  });

  it("applies sticky watermark compaction for large tool outputs and write_file args while keeping prefixes stable on subsequent turns", async () => {
    const { workspace, dataDir } = await makeCaseDirs("sticky-compaction");
    await fs.writeFile(path.join(workspace, "big.txt"), "B".repeat(5_000), "utf8");
    await fs.writeFile(path.join(workspace, "tiny.txt"), "tiny", "utf8");

    // 1. Direct unit test: compacts huge historical write_file args while keeping newest 6 tool turns untouched
    const hugeWriteContent = "W".repeat(12_000);
    const syntheticMsgs: UnifiedMessage[] = [
      { role: "user", content: "Create big file and inspect others" },
      {
        role: "assistant",
        content: "Writing huge file",
        toolCalls: [
          {
            id: "w1",
            name: "write_file",
            arguments: { path: "huge.ts", content: hugeWriteContent },
            rawArguments: JSON.stringify({ path: "huge.ts", content: hugeWriteContent }),
          },
        ],
      },
      { role: "tool", toolCallId: "w1", toolName: "write_file", content: "Wrote huge.ts." },
    ];
    for (let i = 1; i <= 6; i++) {
      syntheticMsgs.push({
        role: "assistant",
        content: `Reading ${i}`,
        toolCalls: [{ id: `r${i}`, name: "read_file", arguments: { path: `f${i}.txt` } }],
      });
      syntheticMsgs.push({
        role: "tool",
        toolCallId: `r${i}`,
        toolName: "read_file",
        content: `recent-content-${i}`,
      });
    }

    expect(estimateMessageChars(syntheticMsgs[1]!)).toBeGreaterThan(12_000);
    const compacted = compactMessagesForContext(syntheticMsgs, {
      thresholdChars: 8_000,
    });
    expect(compacted).not.toBe(syntheticMsgs);
    const compactedWriteContent = String(compacted[1]!.toolCalls![0]!.arguments.content);
    expect(compactedWriteContent).toContain("[compacted");
    expect(compactedWriteContent.length).toBeLessThan(1_000);
    expect(compacted[1]!.toolCalls![0]!.rawArguments).toBeUndefined();
    // Newest 6 tool turns remain untouched
    expect(compacted[compacted.length - 1]!.content).toBe("recent-content-6");

    // Subsequent call after adding 1 small turn stays below high watermark -> exact same reference (cache hit!)
    const nextTurnMsgs: UnifiedMessage[] = [
      ...compacted,
      { role: "assistant", content: "Next small step" },
      { role: "tool", toolCallId: "r7", toolName: "read_file", content: "small" },
    ];
    expect(compactMessagesForContext(nextTurnMsgs, { thresholdChars: 8_000 })).toBe(nextTurnMsgs);

    // 2. End-to-end sticky watermark stability inside runAgentWorker (triggered by lastInputTokens >= 75% of contextWindow)
    const profile: ModelProfile = {
      name: "small-ctx",
      protocol: "openai",
      engine: "agent",
      baseUrl: "http://127.0.0.1:1/v1",
      modelId: "small-ctx-v1",
      contextWindow: 4_000, // 75% high watermark = 3,000 tokens / 12,000 chars
    };
    const config: AgyMgConfig = { version: 1, models: { "small-ctx": profile } };

    const snapshots: UnifiedMessage[][] = [];
    let turn = 0;
    const res = await dispatchWorker(
      config,
      dataDir,
      {
        model: "small-ctx",
        task: "Read files across 10 steps",
        cwd: workspace,
        maxSteps: 12,
      },
      {
        invokeModel: async (_p, _k, req) => {
          turn++;
          snapshots.push(structuredClone(req.messages));
          // Turns 1..2 read big.txt (5k chars each), turns 3..8 read tiny.txt
          // Turn 8 reports inputTokens = 3200 (>= 3000 high watermark) so Turn 9 compacts once;
          // Turn 9 reports reduced inputTokens = 1600 (< 3000), so Turn 10 MUST keep exact same prefix as Turn 9!
          if (turn <= 2) {
            return {
              text: `Read big ${turn}`,
              toolCalls: [{ id: `b_${turn}`, name: "read_file", arguments: { path: "big.txt" } }],
              finishReason: "tool_calls",
              usage: { inputTokens: 1000, outputTokens: 50, totalTokens: 1050 },
            };
          }
          if (turn <= 8) {
            return {
              text: `Read tiny ${turn}`,
              toolCalls: [{ id: `t_${turn}`, name: "read_file", arguments: { path: "tiny.txt" } }],
              finishReason: "tool_calls",
              usage: {
                inputTokens: turn === 8 ? 3200 : 1200,
                outputTokens: 30,
                totalTokens: turn === 8 ? 3230 : 1230,
              },
            };
          }
          if (turn === 9) {
            return {
              text: "Post-compaction turn",
              toolCalls: [{ id: "t_9", name: "read_file", arguments: { path: "tiny.txt" } }],
              finishReason: "tool_calls",
              usage: { inputTokens: 1600, outputTokens: 30, totalTokens: 1630 },
            };
          }
          return {
            text: "Done after stable prefix.",
            toolCalls: [],
            finishReason: "stop",
            usage: { inputTokens: 1650, outputTokens: 30, totalTokens: 1680 },
          };
        },
      },
    );

    expect(res.status).toBe("completed");
    // Turn 9 (index 8) compacted the early big.txt tool output
    const turn9Msgs = snapshots[8]!;
    const turn10Msgs = snapshots[9]!;
    expect(turn9Msgs.some((m) => m.role === "tool" && m.content.includes("[compacted"))).toBe(true);
    // Turn 10's prefix up to turn9Msgs.length MUST be byte-for-byte identical to Turn 9 (cache preserved!)
    expect(turn10Msgs.slice(0, turn9Msgs.length)).toEqual(turn9Msgs);
  });

  it("drops hollow image stubs in trimOversizedImagesForDisk and maintains lightweight sessions/index.json", async () => {
    const { workspace, dataDir } = await makeCaseDirs("session-store-hardening");
    const hugeBase64 = "A".repeat(300 * 1024);
    const smallBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");

    const session: WorkerSession = {
      sessionId: "sess_img_test",
      model: "worker",
      cwd: workspace,
      policy: "workspace-write",
      messages: [
        {
          role: "user",
          content: "Only huge image",
          images: [{ base64: hugeBase64, mimeType: "image/png", path: "huge.png" }],
        },
        {
          role: "user",
          content: "Mixed images",
          images: [
            { url: `data:image/png;base64,${hugeBase64}`, mimeType: "image/png", path: "huge2.png" },
            { base64: smallBase64, mimeType: "image/png", path: "small.png" },
            { url: "https://example.com/ok.png", mimeType: "image/png" },
          ],
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      runIds: ["run_1"],
    };

    const trimmed = trimOversizedImagesForDisk(session);
    // Message 0 had only an oversized image -> images field omitted cleanly (no hollow stub!)
    expect(trimmed.messages[0]!.images).toBeUndefined();
    // Message 1 dropped oversized data URI stub and kept small base64 + remote URL
    expect(trimmed.messages[1]!.images).toHaveLength(2);
    expect(trimmed.messages[1]!.images?.[0]?.path).toBe("small.png");
    expect(trimmed.messages[1]!.images?.[1]?.url).toBe("https://example.com/ok.png");

    // Persist session and verify sessions/index.json is written and used by listSessions
    await saveSession(dataDir, session);
    const indexRaw = await fs.readFile(path.join(dataDir, "sessions", "index.json"), "utf8");
    const indexParsed = JSON.parse(indexRaw) as Array<{ sessionId: string; messageCount: number }>;
    expect(indexParsed).toHaveLength(1);
    expect(indexParsed[0]).toMatchObject({ sessionId: "sess_img_test", messageCount: 2 });

    const listed = await listSessions(dataDir, 10);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.sessionId).toBe("sess_img_test");
    expect(listed[0]!.messages).toEqual([]); // lightweight index does not hydrate full message bodies

    // Full session on disk has zero hollow image stubs
    const loaded = await loadSession(dataDir, "sess_img_test");
    expect(loaded?.messages[0]?.images).toBeUndefined();
    expect(loaded?.messages[1]?.images).toHaveLength(2);

    // Deleting sessions/index.json falls back cleanly to rebuilding from session files
    await fs.unlink(path.join(dataDir, "sessions", "index.json"));
    const rebuiltList = await listSessions(dataDir, 10);
    expect(rebuiltList).toHaveLength(1);
    expect(rebuiltList[0]!.sessionId).toBe("sess_img_test");
  });
});
