import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgyMgConfig, ModelProfile } from "../src/types.js";
import { compactMessagesForContext } from "../src/worker/agent-loop.js";
import {
  askModel,
  dispatchParallelWorkers,
  dispatchWorker,
  runSystemOneDecision,
} from "../src/worker/dispatcher.js";
import {
  getRun,
  listRuns,
  loadSession,
  pruneOldJsonFiles,
} from "../src/worker/session-store.js";
import {
  checkDestructiveCommand,
  createWorkerToolRuntime,
} from "../src/worker/tools.js";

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
    expect(roToolNames).toEqual(["read_file", "list_dir", "search_files", "glob_files"]);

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
});
