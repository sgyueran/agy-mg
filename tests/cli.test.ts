import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.js";
import { upsertModel } from "../src/config/store.js";
import { askModel, dispatchWorker } from "../src/worker/dispatcher.js";
import { saveRun } from "../src/worker/session-store.js";

vi.mock("../src/worker/dispatcher.js", () => ({
  askModel: vi.fn(),
  dispatchWorker: vi.fn(),
  runSystemOneDecision: vi.fn(),
}));

const exec = promisify(execFile);
const repoDir = fileURLToPath(new URL("../", import.meta.url));
const pluginFiles = {
  "plugin/plugin.json": JSON.stringify({ name: "agy-mg" }),
  "plugin/mcp_config.json": "{}",
  "plugin/hooks.json": "{}",
  "plugin/hooks/pre-invocation.mjs": "export {};",
  "dist/mcp-server.mjs": "export {};",
  "dist/ui/app.html": "<!doctype html>",
};
let cliBundle: Uint8Array;
let tempDir: string;

beforeAll(async () => {
  const result = await build({
    absWorkingDir: repoDir,
    entryPoints: ["src/cli/index.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    write: false,
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
  });
  cliBundle = result.outputFiles[0].contents;
});

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-mg-cli-test-"));
  vi.resetAllMocks();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tempDir, { recursive: true, force: true });
});

async function capture(argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(["--data-dir", path.join(tempDir, "config"), ...argv], {
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
  });
  return { code, stdout, stderr };
}

async function createPackage() {
  const packageDir = path.join(tempDir, "package");
  const cliPath = path.join(packageDir, "dist", "cli.mjs");
  const scriptPath = path.join(packageDir, "scripts", "install-plugin.mjs");
  for (const [rel, contents] of Object.entries({ ...pluginFiles, "dist/cli.mjs": cliBundle })) {
    const dest = path.join(packageDir, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, contents);
  }
  await fs.mkdir(path.dirname(scriptPath));
  await fs.copyFile(path.join(repoDir, "scripts", "install-plugin.mjs"), scriptPath);
  return { packageDir, cliPath, scriptPath };
}

it.each(["space", "equals"])("installs and uninstalls a custom target with %s syntax", async (syntax) => {
  const { cliPath } = await createPackage();
  const target = path.join(tempDir, "custom plugin");
  const home = path.join(tempDir, "home");
  const defaultTarget = path.join(home, ".gemini", "config", "plugins", "agy-mg");
  const defaultManifest = JSON.stringify({ name: "agy-mg", sentinel: true });
  await fs.mkdir(defaultTarget, { recursive: true });
  await fs.writeFile(path.join(defaultTarget, "plugin.json"), defaultManifest);
  const targetArgs = syntax === "space" ? ["--target", target] : [`--target=${target}`];
  const options = { env: { ...process.env, VITEST: "", HOME: home, USERPROFILE: home } };

  const install = await exec(process.execPath, [cliPath, "install-plugin", ...targetArgs, "--json"], options);
  expect(JSON.parse(install.stdout)).toMatchObject({ ok: true, targetDir: target });
  expect(await fs.readFile(path.join(target, "plugin.json"), "utf8")).toBe(pluginFiles["plugin/plugin.json"]);
  expect(await fs.readFile(path.join(target, "dist", "ui", "app.html"), "utf8")).toBe(pluginFiles["dist/ui/app.html"]);
  expect(await fs.readdir(defaultTarget)).toEqual(["plugin.json"]);
  expect(await fs.readFile(path.join(defaultTarget, "plugin.json"), "utf8")).toBe(defaultManifest);

  const uninstall = await exec(process.execPath, [cliPath, "uninstall-plugin", ...targetArgs, "--json"], options);
  expect(JSON.parse(uninstall.stdout)).toMatchObject({ ok: true, removed: true, targetDir: target });
  await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(path.join(defaultTarget, "plugin.json"), "utf8")).toBe(defaultManifest);
});

it.each([undefined, "{", '{"name":"another-plugin"}'])("refuses to uninstall a directory with manifest %s", async (manifest) => {
  await fs.writeFile(path.join(tempDir, "keep.txt"), "keep me");
  if (manifest !== undefined) await fs.writeFile(path.join(tempDir, "plugin.json"), manifest);

  const result = await capture(["uninstall-plugin", "--target", tempDir]);

  expect(result.code).toBe(1);
  expect(result.stderr).toContain("not an agy-mg plugin directory");
  expect(await fs.readFile(path.join(tempDir, "keep.txt"), "utf8")).toBe("keep me");
});

it("reports permission errors separately from an absent uninstall target", async () => {
  const target = path.join(tempDir, "unreadable");
  const absent = await capture(["uninstall-plugin", "--target", target, "--json"]);
  expect(absent.code).toBe(0);
  expect(JSON.parse(absent.stdout)).toMatchObject({ removed: false, targetDir: target });

  vi.spyOn(fs, "lstat").mockRejectedValueOnce(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
  const denied = await capture(["uninstall-plugin", "--target", target]);
  expect(denied.code).toBe(1);
  expect(denied.stderr).toContain("EACCES: permission denied");
});

it.each(["install-plugin", "uninstall-plugin"])("rejects extra positional arguments to %s", async (command) => {
  const result = await capture([command, "extra"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Unexpected positional argument "extra"');
});

it("passes separate and equals-form writable paths and images to run", async () => {
  vi.mocked(dispatchWorker).mockRejectedValueOnce(new Error("stop after checking dispatch"));
  await capture([
    "run", "worker", "check output", "--writable-path", "output folder",
    "--writable-path=reports", "--image", "input photo.png", "--image=second.png",
  ]);
  expect(dispatchWorker).toHaveBeenCalledOnce();
  expect(dispatchWorker).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.objectContaining({
    task: "check output",
    writablePaths: ["output folder", "reports"],
    images: ["input photo.png", "second.png"],
  }));
});

it("passes separate and equals-form images to ask", async () => {
  vi.mocked(askModel).mockRejectedValueOnce(new Error("stop after checking dispatch"));
  await capture(["ask", "worker", "describe these", "--image", "first photo.png", "--image=second.png"]);
  expect(askModel).toHaveBeenCalledOnce();
  expect(askModel).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    prompt: "describe these",
    images: ["first photo.png", "second.png"],
  }));
});

it.each([{ trailing: ["--json"] }, { trailing: [] }])("rejects a missing flag value with trailing arguments $trailing", async ({ trailing }) => {
  const result = await capture(["install-plugin", "--target", ...trailing]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Flag "--target" requires a value');
});

it("rejects an invalid run policy before dispatch", async () => {
  const result = await capture(["run", "worker", "task", "--policy", "invalid"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Flag "--policy" must be one of read-only|workspace-write|full');
  expect(dispatchWorker).not.toHaveBeenCalled();
});

it.each(["policy", "protocol", "engine", "dialect", "cli-preset", "prompt-mode"])("rejects invalid model %s before saving config", async (name) => {
  const result = await capture(["models", "add", "worker", `--${name}=invalid`]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`Flag "--${name}" must be one of`);
  await expect(fs.stat(path.join(tempDir, "config", "config.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("documents --writable-path, --image, and plugin install/uninstall targets in --help", async () => {
  const result = await capture(["--help"]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("--writable-path <path>");
  expect(result.stdout).toContain("--image <path>");
  expect(result.stdout).toContain("install-plugin [--target <dir>]");
  expect(result.stdout).toContain("uninstall-plugin [--target <dir>]");
});

it("refuses empty --target= values and non-directory uninstall targets", async () => {
  const emptyTarget = await capture(["install-plugin", "--target="]);
  expect(emptyTarget.code).toBe(1);
  expect(emptyTarget.stderr).toContain('Flag "--target" requires a value');

  const fileTarget = path.join(tempDir, "not-a-dir.txt");
  await fs.writeFile(fileTarget, "keep");
  const fileUninstall = await capture(["uninstall-plugin", "--target", fileTarget]);
  expect(fileUninstall.code).toBe(1);
  expect(fileUninstall.stderr).toContain("not an agy-mg plugin directory");
  expect(await fs.readFile(fileTarget, "utf8")).toBe("keep");
});

it("preflights the standalone installer and cleanly replaces managed directories", async () => {
  const { packageDir, scriptPath } = await createPackage();
  const target = path.join(tempDir, "installed");
  const oldManifest = '{"name":"agy-mg","version":"old"}';
  await fs.mkdir(path.join(target, "hooks"), { recursive: true });
  await fs.writeFile(path.join(target, "hooks", "stale.mjs"), "old hook");
  await fs.writeFile(path.join(target, "plugin.json"), oldManifest);
  await fs.writeFile(path.join(target, "keep.txt"), "unmanaged");
  const hooksConfig = path.join(packageDir, "plugin", "hooks.json");
  await fs.rm(hooksConfig);

  await expect(exec(process.execPath, [scriptPath, "--target", target])).rejects.toMatchObject({
    stderr: expect.stringContaining("hooks.json"),
  });
  expect(await fs.readFile(path.join(target, "plugin.json"), "utf8")).toBe(oldManifest);
  expect(await fs.readdir(path.join(target, "hooks"))).toEqual(["stale.mjs"]);
  expect(await fs.readdir(tempDir)).toEqual(["installed", "package"]);

  await fs.writeFile(hooksConfig, pluginFiles["plugin/hooks.json"]);
  await exec(process.execPath, [scriptPath, `--target=${target}`]);
  expect(await fs.readdir(path.join(target, "hooks"))).toEqual(["pre-invocation.mjs"]);
  expect(await fs.readFile(path.join(target, "keep.txt"), "utf8")).toBe("unmanaged");
  expect(await fs.readFile(path.join(target, "plugin.json"), "utf8")).toBe(pluginFiles["plugin/plugin.json"]);
  expect(await fs.readdir(tempDir)).toEqual(["installed", "package"]);
});

it("passes --max-cost-usd, --max-tokens-budget, and --max-duration-ms to run and documents doctor/usage in --help", async () => {
  vi.mocked(dispatchWorker).mockRejectedValueOnce(new Error("stop after checking budget flags"));
  await capture([
    "run",
    "worker",
    "budgeted task",
    "--max-cost-usd",
    "0.5",
    "--max-tokens-budget",
    "50000",
    "--max-duration-ms",
    "45000",
  ]);
  expect(dispatchWorker).toHaveBeenCalledOnce();
  expect(dispatchWorker).toHaveBeenCalledWith(
    expect.anything(),
    expect.any(String),
    expect.objectContaining({
      task: "budgeted task",
      maxCostUsd: 0.5,
      maxTotalTokens: 50000,
      maxDurationMs: 45000,
    }),
  );

  const badBudget = await capture(["run", "worker", "task", "--max-cost-usd", "0"]);
  expect(badBudget.code).toBe(1);
  expect(badBudget.stderr).toContain("--max-cost-usd");

  const help = await capture(["--help"]);
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("doctor [--target <dir>] [--probe]");
  expect(help.stdout).toContain("usage [--since <days>] [--limit <n>]");
  expect(help.stdout).toContain("--max-cost-usd <n>");
  expect(help.stdout).toContain("--max-tokens-budget <n>");
  expect(help.stdout).toContain("--max-duration-ms <n>");
});

it("runs agy-mg doctor with pass/fail exit codes and clear formatting", async () => {
  const brokenPluginDir = path.join(tempDir, "missing-plugin");
  const failRes = await capture(["doctor", "--target", brokenPluginDir, "--json"]);
  expect(failRes.code).toBe(1);
  const failReport = JSON.parse(failRes.stdout) as {
    ok: boolean;
    checks: Array<{ id: string; status: string }>;
  };
  expect(failReport.ok).toBe(false);
  expect(failReport.checks.some((c) => c.status === "fail")).toBe(true);

  const failText = await capture(["doctor", "--target", brokenPluginDir]);
  expect(failText.code).toBe(1);
  expect(failText.stdout).toContain("[FAIL]");

  // Populate a valid plugin directory matching package.json version
  const pkgJson = JSON.parse(await fs.readFile(path.join(repoDir, "package.json"), "utf8")) as {
    version: string;
  };
  const validPluginDir = path.join(tempDir, "valid-plugin");
  const validFiles: Record<string, string> = {
    "plugin.json": JSON.stringify({ name: "agy-mg", version: pkgJson.version }),
    "mcp_config.json": "{}",
    "hooks.json": "{}",
    "hooks/pre-invocation.mjs": "export {};",
    "dist/mcp-server.mjs": "export {};",
    "dist/cli.mjs": "export {};",
    "dist/ui/app.html": "<!doctype html>",
  };
  for (const [rel, body] of Object.entries(validFiles)) {
    const dest = path.join(validPluginDir, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, body, "utf8");
  }

  const okRes = await capture(["doctor", "--target", validPluginDir, "--json"]);
  expect(okRes.code).toBe(0);
  const okReport = JSON.parse(okRes.stdout) as { ok: boolean };
  expect(okReport.ok).toBe(true);
});

it("runs agy-mg usage and summarizes persisted runs in JSON and table format", async () => {
  const cfgDir = path.join(tempDir, "config");
  const now = new Date().toISOString();
  await saveRun(cfgDir, {
    runId: "run_usage_1",
    sessionId: "sess_usage_1",
    model: "worker-alpha",
    modelId: "gpt-4.1",
    protocol: "openai",
    engine: "agent",
    cwd: tempDir,
    task: "Run usage aggregation test",
    policy: "read-only",
    status: "completed",
    summary: "ok",
    filesChanged: [],
    commandsRun: [],
    steps: [],
    totalSteps: 2,
    usage: {
      inputTokens: 1000,
      outputTokens: 200,
      cachedInputTokens: 600,
      cacheCreationInputTokens: 100,
      totalTokens: 1200,
      estimatedCostUsd: 0.0125,
    },
    startedAt: now,
    completedAt: now,
    durationMs: 850,
  });

  const jsonRes = await capture(["usage", "--since", "7", "--json"]);
  expect(jsonRes.code).toBe(0);
  const report = JSON.parse(jsonRes.stdout) as {
    sinceDays: number;
    totalRuns: number;
    totals: { totalTokens: number; cacheHitRate: number; estimatedCostUsd: number };
    byModel: Array<{ key: string; runs: number }>;
  };
  expect(report.sinceDays).toBe(7);
  expect(report.totalRuns).toBe(1);
  expect(report.totals.totalTokens).toBe(1200);
  expect(report.totals.cacheHitRate).toBe(60);
  expect(report.totals.estimatedCostUsd).toBeCloseTo(0.0125, 4);
  expect(report.byModel[0]?.key).toBe("worker-alpha");

  const textRes = await capture(["usage", "--since", "7"]);
  expect(textRes.code).toBe(0);
  expect(textRes.stdout).toContain("worker-alpha");
  expect(textRes.stdout).toContain("60.0%");
  expect(textRes.stdout).toContain("$0.013");
});

async function runPreInvocationHook(
  payload: Record<string, unknown>,
  dataDir: string,
): Promise<Record<string, unknown>> {
  const hookPath = path.join(repoDir, "plugin", "hooks", "pre-invocation.mjs");
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath], {
      env: { ...process.env, AGY_MG_DATA_DIR: dataDir, PLUGIN_DATA: dataDir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Hook exited with ${code}: ${err}`));
        return;
      }
      try {
        resolve(JSON.parse(out.trim() || "{}") as Record<string, unknown>);
      } catch (parseErr) {
        reject(new Error(`Invalid hook JSON "${out}": ${String(parseErr)}`));
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

it("prevents false positives and supports English/custom/wildcard routing in pre-invocation hook", async () => {
  const cfgDir = path.join(tempDir, "hook-data");
  await upsertModel(cfgDir, {
    name: "my-deepseek",
    protocol: "openai",
    engine: "agent",
    baseUrl: "https://api.example.com/v1",
    modelId: "deepseek-chat",
  });

  const falsePositives = [
    "让我看看界面设计",
    "用中文写 commit message",
    "帮我看看这张图怎么排版",
    "```\n@designer fix this button\n```",
    "请不要触发 `@slow` 或 `agy mg worker`",
    "@coordinator [done] finished @designer review",
    "@s1-engine [stall] waiting on @advisor",
    "use a plan to organize the work",
    "ask the team to commit the code",
    "@lead 检查一下这个架构",
  ];
  for (const input of falsePositives) {
    const res = await runPreInvocationHook({ lastUserInput: input, invocationNum: 1 }, cfgDir);
    expect(res, `expected no trigger for: ${input}`).toEqual({});
  }

  // Deduplication on invocationNum > 1
  const dedup = await runPreInvocationHook(
    { lastUserInput: "@designer 优化按钮样式", invocationNum: 2 },
    cfgDir,
  );
  expect(dedup).toEqual({});

  // True positives
  const cases: Array<[string, string]> = [
    ["@designer 优化按钮样式", "@designer"],
    ["@my-deepseek 重构这个模块", "`my-deepseek`"],
    ["@* 并行审查所有模块", "(*)"],
    ["pi/*:high 全面审计", "(*)"],
    ["交给深度推理排查死锁", "slow"],
    ["用轻量模型总结", "smol"],
    ["delegate to advisor for security review", "advisor"],
    ["use my-deepseek to fix the failing tests", "`my-deepseek`"],
    ["run with smol", "smol"],
  ];
  for (const [input, expectedFragment] of cases) {
    const res = await runPreInvocationHook({ lastUserInput: input, invocationNum: 1 }, cfgDir);
    const msg =
      (res.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }> | undefined)?.[0]
        ?.systemMessage?.systemMessage ?? "";
    expect(msg, `expected trigger containing ${expectedFragment} for: ${input}`).toContain(
      expectedFragment,
    );
  }
});

it("falls back to in-place sync and rolls back cleanly when fs.rename hits EPERM on locked managed dirs", async () => {
  // @ts-expect-error Standalone JS installer has no declaration file.
  const { installPlugin } = (await import("../scripts/install-plugin.mjs")) as {
    installPlugin: (targetDir: string, options?: { sourceRoot?: string }) => Promise<string[]>;
  };
  const sourceRoot = path.join(tempDir, "mock-source");
  const installParent = path.join(tempDir, "install-parent");
  const target = path.join(installParent, "locked-install");

  // Seed self-contained plugin/ and dist/ sources so this test runs cleanly before `npm run build`
  const mockSourceFiles: Record<string, string> = {
    "plugin/plugin.json": '{"name":"agy-mg","version":"0.3.0"}',
    "plugin/mcp_config.json": "{}",
    "plugin/hooks.json": "{}",
    "plugin/hooks/pre-invocation.mjs": "export {};",
    "dist/mcp-server.mjs": "NEW_MCP_SERVER",
    "dist/cli.mjs": "NEW_CLI",
    "dist/ui/app.html": "<!doctype html><html></html>",
  };
  for (const [rel, body] of Object.entries(mockSourceFiles)) {
    const dest = path.join(sourceRoot, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, body, "utf8");
  }

  // Seed an existing installation with an older dist/ and a stale dist/old-chunk.mjs
  await fs.mkdir(path.join(target, "dist", "ui"), { recursive: true });
  await fs.mkdir(path.join(target, "hooks"), { recursive: true });
  await fs.writeFile(path.join(target, "dist", "mcp-server.mjs"), "OLD_MCP_SERVER");
  await fs.writeFile(path.join(target, "dist", "old-chunk.mjs"), "STALE_FILE");
  await fs.writeFile(path.join(target, "plugin.json"), '{"name":"agy-mg","version":"0.0.1"}');
  await fs.writeFile(path.join(target, "keep.txt"), "user-file");

  const realRename = fs.rename.bind(fs);
  const lockedDistPath = path.join(target, "dist");

  // 1. EPERM on renaming target/dist -> falls back to in-place sync, removes stale dist file, succeeds
  const renameSpy = vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
    if (String(oldPath) === lockedDistPath) {
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${String(oldPath)}'`), {
        code: "EPERM",
      });
    }
    return realRename(oldPath, newPath);
  });

  const copied = await installPlugin(target, { sourceRoot });
  renameSpy.mockRestore();

  expect(copied).toContain("dist/mcp-server.mjs");
  expect(await fs.readFile(path.join(target, "dist", "mcp-server.mjs"), "utf8")).toBe("NEW_MCP_SERVER");
  await expect(fs.stat(path.join(target, "dist", "old-chunk.mjs"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(path.join(target, "keep.txt"), "utf8")).toBe("user-file");
  expect(await fs.readdir(installParent)).toEqual(["locked-install"]);

  // 2. If a later step fails after in-place dist sync, rollback restores previous dist files cleanly
  await fs.writeFile(path.join(target, "dist", "mcp-server.mjs"), "PREVIOUS_LIVE_SERVER");
  await fs.writeFile(path.join(target, "dist", "previous-only.mjs"), "KEEP_ON_ROLLBACK");

  const failAfterDistSpy = vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
    if (String(oldPath) === lockedDistPath) {
      throw Object.assign(new Error("EPERM locked dist"), { code: "EPERM" });
    }
    if (String(oldPath) === path.join(target, "hooks")) {
      throw Object.assign(new Error("EIO simulated failure after dist sync"), { code: "EIO" });
    }
    return realRename(oldPath, newPath);
  });

  await expect(installPlugin(target, { sourceRoot })).rejects.toThrow(/EIO simulated failure/);
  failAfterDistSpy.mockRestore();

  expect(await fs.readFile(path.join(target, "dist", "mcp-server.mjs"), "utf8")).toBe(
    "PREVIOUS_LIVE_SERVER",
  );
  expect(await fs.readFile(path.join(target, "dist", "previous-only.mjs"), "utf8")).toBe(
    "KEEP_ON_ROLLBACK",
  );
  expect(await fs.readdir(installParent)).toEqual(["locked-install"]);
});
