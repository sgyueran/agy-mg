import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildMagpieModelProfiles,
  detectMagpie,
  parseMagpieGroupsOutput,
  parseMagpieModelsOutput,
  parseMagpieProvidersOutput,
} from "../src/config/magpie.js";
import {
  MODEL_PRESETS,
  createProfileFromPreset,
  getPreset,
} from "../src/config/presets.js";
import {
  createEmptyConfig,
  deleteModel,
  extractEnvVarName,
  getConfigPath,
  getModel,
  getNativeRoleBinding,
  inferSupportedThinkingLevels,
  isMaskedPlaceholder,
  loadConfig,
  maskConfig,
  maskModelProfile,
  maskSecret,
  parseRoleBindingTarget,
  parseRoleSelector,
  resolveRoleChain,
  redactSecretText,
  resolveApiKey,
  resolveDataDir,
  resolveHeaders,
  saveConfig,
  updateSettings,
  upsertModel,
} from "../src/config/store.js";
import type { ModelProfile } from "../src/types.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

describe("config/store", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-mg-config-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("loads an empty v1 config when config.json does not exist", async () => {
    const cfg = await loadConfig(tmpDir);
    expect(cfg).toEqual({ version: 1, models: {} });
    expect(getConfigPath(tmpDir)).toBe(path.join(tmpDir, "config.json"));
    expect(resolveDataDir(tmpDir)).toBe(path.resolve(tmpDir));
  });

  it("throws a helpful error on malformed config.json", async () => {
    await fs.writeFile(getConfigPath(tmpDir), "{ not-json", "utf8");
    await expect(loadConfig(tmpDir)).rejects.toThrow(/Failed to parse/);
  });

  it("persists atomically and never writes expanded env secrets to disk", async () => {
    const profile: ModelProfile = {
      name: "worker",
      protocol: "openai",
      engine: "agent",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "${TEST_AGY_MG_KEY}",
      modelId: "gpt-4.1",
      headers: {
        "X-Custom-Auth": "Bearer ${TEST_AGY_MG_KEY}",
      },
    };

    await upsertModel(tmpDir, profile);

    const rawOnDisk = await fs.readFile(getConfigPath(tmpDir), "utf8");
    expect(rawOnDisk).toContain("${TEST_AGY_MG_KEY}");
    expect(rawOnDisk).not.toContain("sk-live-secret-9999");

    const loaded = await loadConfig(tmpDir);
    expect(loaded.defaultModel).toBe("worker");
    const worker = getModel(loaded, "worker");
    expect(worker?.apiKey).toBe("${TEST_AGY_MG_KEY}");

    const fakeEnv = { TEST_AGY_MG_KEY: "sk-live-secret-9999" };
    expect(resolveApiKey(worker!, fakeEnv)).toBe("sk-live-secret-9999");
    expect(resolveHeaders(worker!.headers, fakeEnv)).toEqual({
      "X-Custom-Auth": "Bearer sk-live-secret-9999",
    });

    // Ensure resolving did not mutate persisted config
    const rawAfterResolve = await fs.readFile(getConfigPath(tmpDir), "utf8");
    expect(rawAfterResolve).toContain("${TEST_AGY_MG_KEY}");
    expect(rawAfterResolve).not.toContain("sk-live-secret-9999");
  });

  it("masks secrets cleanly and preserves existing secret on partial update", async () => {
    await upsertModel(tmpDir, {
      name: "claude",
      protocol: "anthropic",
      engine: "agent",
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant-api03-verysecretvalue1234",
      modelId: "claude-sonnet-4-5",
    });

    const cfg1 = await loadConfig(tmpDir);
    const masked = maskModelProfile(cfg1.models.claude);
    expect(masked.hasApiKey).toBe(true);
    expect(masked.apiKeyResolved).toBe(true);
    expect(masked.apiKeyMasked).toBe("sk-a...1234");
    expect(JSON.stringify(masked)).not.toContain("verysecretvalue");
    expect(isMaskedPlaceholder(masked.apiKeyMasked)).toBe(true);

    // Partial update echoing masked placeholder preserves original key
    await upsertModel(
      tmpDir,
      {
        name: "claude",
        protocol: "anthropic",
        engine: "agent",
        baseUrl: "https://api.anthropic.com",
        apiKey: masked.apiKeyMasked,
        modelId: "claude-opus-4-5",
      },
      { preserveSecretIfEmpty: true },
    );

    const cfg2 = await loadConfig(tmpDir);
    expect(cfg2.models.claude.modelId).toBe("claude-opus-4-5");
    expect(cfg2.models.claude.apiKey).toBe("sk-ant-api03-verysecretvalue1234");

    // Partial update with empty apiKey also preserves original key
    await upsertModel(
      tmpDir,
      {
        name: "claude",
        protocol: "anthropic",
        engine: "agent",
        baseUrl: "https://api.anthropic.com",
        apiKey: "",
        modelId: "claude-sonnet-4-5",
      },
      { preserveSecretIfEmpty: true },
    );

    const cfg3 = await loadConfig(tmpDir);
    expect(cfg3.models.claude.apiKey).toBe("sk-ant-api03-verysecretvalue1234");

    const maskedAll = maskConfig(cfg3);
    expect(maskedAll.models.claude.apiKeyMasked).toBe("sk-a...1234");
  });

  it("masks sensitive headers and cliBridge.env while preserving env-var references and echoed placeholders", async () => {
    await upsertModel(tmpDir, {
      name: "secure-cli",
      protocol: "openai",
      engine: "cli",
      baseUrl: "https://relay.example.com/v1",
      apiKey: "ya29.a0ARrdaM_base64+token/xyz=",
      modelId: "gpt-4.1",
      headers: {
        Authorization: "Bearer sk-hdr-secret-999999",
        "X-API-Key": "${RELAY_API_KEY}",
        "X-Proxy-Token": "Bearer ${PROXY_TOKEN}",
        Cookie: "session=supersecretcookievalue",
        "X-Safe": "ok",
      },
      cliBridge: {
        command: "node",
        args: ["-e", "console.log('ok')"],
        promptMode: "arg",
        env: {
          OPENAI_API_KEY: "sk-cli-secret-888888",
          ANTHROPIC_AUTH_TOKEN: "${ANTHROPIC_TOKEN}",
          DB_PASSWORD: "my-secret-password-99",
          NODE_ENV: "production",
        },
      },
    });

    const cfg1 = await loadConfig(tmpDir);
    const masked = maskModelProfile(cfg1.models["secure-cli"]);

    // Verify ya29./base64 key masking and placeholder recognition
    expect(masked.apiKeyMasked).toBe("ya29...xyz=");
    expect(isMaskedPlaceholder(masked.apiKeyMasked)).toBe(true);
    expect(isMaskedPlaceholder("ya29.a...+/x=")).toBe(true);
    expect(isMaskedPlaceholder("Bearer sk-h...9999")).toBe(true);

    // Sensitive literal headers are masked; env refs & safe headers preserved
    expect(masked.headers).toEqual({
      Authorization: "Bearer sk-h...9999",
      "X-API-Key": "${RELAY_API_KEY}",
      "X-Proxy-Token": "Bearer ${PROXY_TOKEN}",
      Cookie: "sess...alue",
      "X-Safe": "ok",
    });

    // Sensitive literal cliBridge.env values are masked; env refs & safe vars preserved
    expect(masked.cliBridge?.env).toEqual({
      OPENAI_API_KEY: "sk-c...8888",
      ANTHROPIC_AUTH_TOKEN: "${ANTHROPIC_TOKEN}",
      DB_PASSWORD: "my-s...d-99",
      NODE_ENV: "production",
    });

    const serialized = JSON.stringify(masked);
    expect(serialized).not.toContain("sk-hdr-secret-999999");
    expect(serialized).not.toContain("supersecretcookievalue");
    expect(serialized).not.toContain("sk-cli-secret-888888");
    expect(serialized).not.toContain("my-secret-password-99");
    expect(serialized).not.toContain("a0ARrdaM");

    // Partial update echoing masked headers/env/apiKey preserves all original secrets
    await upsertModel(
      tmpDir,
      {
        name: "secure-cli",
        protocol: "openai",
        engine: "cli",
        baseUrl: "https://relay.example.com/v1",
        apiKey: masked.apiKeyMasked,
        modelId: "gpt-4.1-mini",
        headers: {
          Authorization: masked.headers!.Authorization,
          "X-API-Key": "${RELAY_API_KEY}",
          "X-Proxy-Token": "Bearer ${PROXY_TOKEN}",
          Cookie: masked.headers!.Cookie,
          "X-Safe": "updated",
        },
        cliBridge: {
          command: "node",
          args: ["-e", "console.log('ok')"],
          promptMode: "arg",
          env: {
            OPENAI_API_KEY: masked.cliBridge!.env!.OPENAI_API_KEY,
            ANTHROPIC_AUTH_TOKEN: "${ANTHROPIC_TOKEN}",
            DB_PASSWORD: "",
            NODE_ENV: "staging",
          },
        },
      },
      { preserveSecretIfEmpty: true },
    );

    const cfg2 = await loadConfig(tmpDir);
    expect(cfg2.models["secure-cli"].modelId).toBe("gpt-4.1-mini");
    expect(cfg2.models["secure-cli"].apiKey).toBe(
      "ya29.a0ARrdaM_base64+token/xyz=",
    );
    expect(cfg2.models["secure-cli"].headers).toEqual({
      Authorization: "Bearer sk-hdr-secret-999999",
      "X-API-Key": "${RELAY_API_KEY}",
      "X-Proxy-Token": "Bearer ${PROXY_TOKEN}",
      Cookie: "session=supersecretcookievalue",
      "X-Safe": "updated",
    });
    expect(cfg2.models["secure-cli"].cliBridge?.env).toEqual({
      OPENAI_API_KEY: "sk-cli-secret-888888",
      ANTHROPIC_AUTH_TOKEN: "${ANTHROPIC_TOKEN}",
      DB_PASSWORD: "my-secret-password-99",
      NODE_ENV: "staging",
    });
  });

  it("supports env var masking, secret redaction, CRUD, and alias validation", async () => {
    expect(extractEnvVarName("${OPENAI_API_KEY}")).toBe("OPENAI_API_KEY");
    expect(extractEnvVarName("sk-plain")).toBeUndefined();
    expect(maskSecret("${OPENAI_API_KEY}")).toBe("${OPENAI_API_KEY}");
    expect(maskSecret("short")).toBe("****");
    expect(maskSecret("")).toBe("");

    const redacted = redactSecretText(
      "HTTP 401 Authorization: Bearer sk-secret-token-xyz x-api-key: my-key-123",
      ["my-key-123"],
    );
    expect(redacted).not.toContain("sk-secret-token-xyz");
    expect(redacted).not.toContain("my-key-123");
    expect(redacted).toContain("[REDACTED]");

    await expect(
      upsertModel(tmpDir, {
        name: "bad alias with spaces!",
        protocol: "openai",
        engine: "agent",
        baseUrl: "https://api.openai.com/v1",
        modelId: "gpt-4.1",
      }),
    ).rejects.toThrow(/Invalid model alias/);

    const empty = createEmptyConfig();
    await saveConfig(empty, tmpDir);

    await upsertModel(tmpDir, {
      name: "alpha",
      protocol: "openai",
      engine: "agent",
      baseUrl: "https://api.openai.com/v1",
      modelId: "gpt-4.1",
    });
    await upsertModel(tmpDir, {
      name: "beta",
      protocol: "gemini",
      engine: "agent",
      baseUrl: "https://generativelanguage.googleapis.com",
      modelId: "gemini-2.5-pro",
    });

    const delMissing = await deleteModel(tmpDir, "nonexistent");
    expect(delMissing.deleted).toBe(false);

    const delAlpha = await deleteModel(tmpDir, "alpha");
    expect(delAlpha.deleted).toBe(true);
    expect(delAlpha.config.defaultModel).toBe("beta");
    expect(getModel(delAlpha.config)).toMatchObject({ name: "beta" });
  });
});

describe("config/presets", () => {
  it("provides all 8 required protocol/engine presets", () => {
    const ids = MODEL_PRESETS.map((p) => p.id);
    for (const required of [
      "openai",
      "responses",
      "anthropic",
      "gemini",
      "system_one",
      "magpie-local",
      "cli-claude",
      "cli-codex",
    ]) {
      expect(ids).toContain(required);
      expect(getPreset(required)).toBeDefined();
    }

    const customWorker = createProfileFromPreset("responses", "my-codex", {
      modelId: "gpt-5.2-codex",
    });
    expect(customWorker.name).toBe("my-codex");
    expect(customWorker.protocol).toBe("responses");
    expect(customWorker.modelId).toBe("gpt-5.2-codex");

    expect(() => createProfileFromPreset("unknown-preset", "x")).toThrow(
      /Unknown preset/,
    );
  });
});

describe("config/magpie", () => {
  it("parses magpie models and providers output accurately", () => {
    const modelsSample = [
      "  Routing groups",
      "  group/fast                                          极速组  high",
      "  group/worker                                        代理执行组  low/high",
      "  Zed",
      "  zed/gpt-6-luna                                      GPT-6 Luna  low/medium/high/xhigh",
      "  Custom Provider",
      "  provider-a/deepseek/deepseek-v4.1-flash-fast        DeepSeek V4.1 Flash Fast  low/high/max",
      "  Zed: 1 more model in its list, not exposed (not picked): gpt-5.6-luna",
      "    magpie provider models zed +<model> exposes one",
      "  http://127.0.0.1:3425/v1",
    ].join("\n");

    const parsed = parseMagpieModelsOutput(modelsSample);
    expect(parsed.gatewayUrl).toBe("http://127.0.0.1:3425/v1");
    expect(parsed.models).toHaveLength(4);
    expect(parsed.models[0]).toEqual({
      id: "group/fast",
      provider: "group",
      displayName: "极速组",
      efforts: ["high"],
      isGroup: true,
    });
    expect(parsed.models[1]).toMatchObject({
      id: "group/worker",
      isGroup: true,
      efforts: ["low", "high"],
    });
    expect(parsed.models[3]).toMatchObject({
      id: "provider-a/deepseek/deepseek-v4.1-flash-fast",
      provider: "provider-a",
      displayName: "DeepSeek V4.1 Flash Fast",
      efforts: ["low", "high", "max"],
      isGroup: false,
    });

    const providersSample = [
      "  Zed                          zed               ● signed in as user1   1 of 2 models",
      "  Relay custom                 relay  api.example.com  ○ switched off    2 of 32 models",
    ].join("\n");

    const providers = parseMagpieProvidersOutput(providersSample);
    expect(providers).toHaveLength(2);
    expect(providers[0]).toMatchObject({ id: "zed", name: "Zed", enabled: true });
    expect(providers[1]).toMatchObject({
      id: "relay",
      endpoint: "api.example.com",
      enabled: false,
    });

    const groupsSample = [
      "  代理执行组  group/worker    order              provider-a/deepseek/deepseek-v4.1-flash-fast → provider-b/gemini-2.5-pro",
      "  子代理与常规编码路由组",
      "  主管总调度  group/lead      order · 7 rules    group/worker → group/smart → group/fast",
      "  自动按难度与角色分流到 fast / worker / smart",
      "  removed: auto-claude-haiku-5-5",
    ].join("\n");
    const groupMeta = parseMagpieGroupsOutput(groupsSample);
    expect(groupMeta["group/worker"]).toMatchObject({
      id: "group/worker",
      displayName: "代理执行组",
      routing: "order",
      note: "子代理与常规编码路由组",
    });
    expect(groupMeta["group/lead"]).toMatchObject({
      id: "group/lead",
      displayName: "主管总调度",
      routing: "order · 7 rules",
      note: "自动按难度与角色分流到 fast / worker / smart",
    });

    const profiles = buildMagpieModelProfiles(
      {
        installed: true,
        running: true,
        gatewayUrl: "http://127.0.0.1:3425/v1",
        models: parsed.models,
        providers,
      },
      { existingAliases: ["fast"] },
    );
    expect(profiles.map((p) => p.name)).toEqual([
      "magpie-fast",
      "worker",
      "magpie-gpt-6-luna",
      "magpie-deepseek-v4.1-flash-fast",
    ]);
    expect(profiles[1]).toMatchObject({
      name: "worker",
      protocol: "openai",
      engine: "agent",
      baseUrl: "http://127.0.0.1:3425/v1",
      modelId: "group/worker",
    });
  });

  it("handles missing magpie binary gracefully without throwing", async () => {
    const status = await detectMagpie({
      binaryPath: path.join(os.tmpdir(), "definitely-missing-magpie-binary-xyz"),
      timeoutMs: 1000,
    });
    expect(status.installed).toBe(false);
    expect(status.running).toBe(false);
    expect(status.models).toEqual([]);
  });
});

describe("plugin/hooks/pre-invocation.mjs", () => {
  const hookScript = path.join(rootDir, "plugin", "hooks", "pre-invocation.mjs");

  async function runHook(
    stdinJson: string,
    envExtra?: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const child = execFileAsync(process.execPath, [hookScript], {
      timeout: 5000,
      windowsHide: true,
      env: envExtra ? { ...process.env, ...envExtra } : process.env,
    });
    child.child.stdin?.end(stdinJson);
    const { stdout } = await child;
    return JSON.parse(stdout.trim()) as Record<string, unknown>;
  }

  it("injects a camelCase systemMessage for `agy mg worker`, natural role phrases, and configured aliases", async () => {
    const legacy = await runHook(
      JSON.stringify({
        conversationId: "conv-1",
        lastUserInput: "neon你帮我谋划下A，交给 agy mg worker 来工作",
        hookEventName: "PreInvocation",
      }),
    );
    expect(Array.isArray(legacy.injectSteps)).toBe(true);
    const legacySteps = legacy.injectSteps as Array<{
      systemMessage?: { systemMessage?: string };
    }>;
    expect(legacySteps[0]?.systemMessage?.systemMessage).toContain("worker");
    expect(legacySteps[0]?.systemMessage?.systemMessage).toContain("mcp_agy-mg_mg_dispatch");

    // Legacy `/agy-mg` slash command is removed and should NOT trigger
    const removedSlash = await runHook(
      JSON.stringify({
        conversationId: "conv-2",
        lastUserInput: "/agy-mg 帮我重构这个鉴权模块并补单测",
        hookEventName: "PreInvocation",
      }),
    );
    expect(removedSlash).toEqual({});

    // Natural Chinese role delegation -> advisor (聪明组 maps to advisor)
    const roleSmart = await runHook(
      JSON.stringify({
        conversationId: "conv-3",
        lastUserInput: "帮我先看下架构，然后让聪明组来审查一下这次重构",
        hookEventName: "PreInvocation",
      }),
    );
    const smartText = (
      roleSmart.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }>
    )?.[0]?.systemMessage?.systemMessage;
    expect(smartText).toContain("advisor");

    // Dynamic custom alias from config.json
    const fakeDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-mg-hook-"));
    try {
      await fs.writeFile(
        path.join(fakeDataDir, "config.json"),
        JSON.stringify({
          version: 1,
          models: {
            "codex-mini": {
              name: "codex-mini",
              protocol: "responses",
              engine: "agent",
              baseUrl: "https://api.openai.com/v1",
              apiKey: "sk-never-leak-me",
              modelId: "gpt-5-codex",
            },
          },
        }),
        "utf8",
      );
      const aliasHit = await runHook(
        JSON.stringify({
          conversationId: "conv-4",
          lastUserInput: "谋划完之后交给 codex-mini 改一下单测",
          hookEventName: "PreInvocation",
        }),
        { PLUGIN_DATA: fakeDataDir },
      );
      const aliasText = (
        aliasHit.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }>
      )?.[0]?.systemMessage?.systemMessage;
      expect(aliasText).toContain("codex-mini");
      expect(aliasText).not.toContain("sk-never-leak-me");
    } finally {
      await fs.rm(fakeDataDir, { recursive: true, force: true });
    }
  });

  it("returns empty object {} for unrelated prompts without false positives", async () => {
    const res1 = await runHook(
      JSON.stringify({
        conversationId: "conv-5",
        lastUserInput: "hello, summarize this file",
        hookEventName: "PreInvocation",
      }),
    );
    expect(res1).toEqual({});

    // Mentioning "worker" casually without delegation verb should NOT trigger
    const res2 = await runHook(
      JSON.stringify({
        conversationId: "conv-6",
        lastUserInput: "service worker 缓存策略怎么写比较好？",
        hookEventName: "PreInvocation",
      }),
    );
    expect(res2).toEqual({});

    // Deduplication: invocationNum > 1 must return {} even when lastUserInput matches
    const resDedup = await runHook(
      JSON.stringify({
        conversationId: "conv-7",
        invocationNum: 2,
        lastUserInput: "/mg-swarm 重构 auth 模块",
        hookEventName: "PreInvocation",
      }),
    );
    expect(resDedup).toEqual({});
  });

  it("triggers on /mg-swarm always, and on native /swarm only when enhanceNativeSwarm is enabled", async () => {
    const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-mg-swarm-hook-"));
    try {
      // 1. /mg-swarm always triggers on invocationNum=1
      const mgSwarmRes = await runHook(
        JSON.stringify({
          conversationId: "conv-mg-1",
          invocationNum: 1,
          lastUserInput: "/mg-swarm 开发登录模块",
          hookEventName: "PreInvocation",
        }),
        { PLUGIN_DATA: tmpDataDir },
      );
      const mgSwarmText = (
        mgSwarmRes.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }>
      )?.[0]?.systemMessage?.systemMessage;
      expect(mgSwarmText).toContain("/mg-swarm");
      expect(mgSwarmText).toContain("无需在聊天框弹窗选成员模型");

      // 2. Native /swarm does NOT trigger when enhanceNativeSwarm is false (default)
      const nativeOff = await runHook(
        JSON.stringify({
          conversationId: "conv-sw-1",
          invocationNum: 1,
          lastUserInput: "/swarm 重构前端页面",
          hookEventName: "PreInvocation",
        }),
        { PLUGIN_DATA: tmpDataDir },
      );
      expect(nativeOff).toEqual({});

      // 3. Persist enhanceNativeSwarm: true via updateSettings -> native /swarm now triggers
      const updated = await updateSettings(tmpDataDir, { enhanceNativeSwarm: true });
      expect(updated.enhanceNativeSwarm).toBe(true);

      const nativeOn = await runHook(
        JSON.stringify({
          conversationId: "conv-sw-2",
          invocationNum: 1,
          lastUserInput: "/swarm 重构前端页面",
          hookEventName: "PreInvocation",
        }),
        { PLUGIN_DATA: tmpDataDir },
      );
      const nativeOnText = (
        nativeOn.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }>
      )?.[0]?.systemMessage?.systemMessage;
      expect(nativeOnText).toContain("/swarm");
      expect(nativeOnText).toContain("无需在聊天框弹窗选成员模型");

      // 4. /mg-helper AND typo alias /mg-hleper both trigger Grill-Me role-slot setup
      await upsertModel(tmpDataDir, createProfileFromPreset("openai", "worker"));
      await updateSettings(tmpDataDir, { roleBindings: { slow: "worker" } });
      for (const cmd of ["/mg-helper", "/mg-hleper 帮我配槽位"]) {
        const helperRes = await runHook(
          JSON.stringify({
            conversationId: `conv-helper-${cmd}`,
            invocationNum: 1,
            lastUserInput: cmd,
            hookEventName: "PreInvocation",
          }),
          { PLUGIN_DATA: tmpDataDir },
        );
        const helperText = (
          helperRes.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }>
        )?.[0]?.systemMessage?.systemMessage;
        expect(helperText).toContain("/mg-helper");
        expect(helperText).toContain("bind_roles");
        expect(helperText).toContain("slow->worker");
      }

      // 5. OMP `@slow:high` token triggers role delegation
      const ompTokenRes = await runHook(
        JSON.stringify({
          conversationId: "conv-omp-role",
          invocationNum: 1,
          lastUserInput: "用 @slow:high 排查这个竞态问题",
          hookEventName: "PreInvocation",
        }),
        { PLUGIN_DATA: tmpDataDir },
      );
      const ompTokenText = (
        ompTokenRes.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }>
      )?.[0]?.systemMessage?.systemMessage;
      expect(ompTokenText).toContain("@slow");
    } finally {
      await fs.rm(tmpDataDir, { recursive: true, force: true });
    }
  });
});

describe("OMP model-roles resolution & fallback chains", () => {
  it("parses @role, pi/<role>, *, and :thinking suffixes", () => {
    expect(parseRoleSelector("@slow:high")).toEqual({
      raw: "@slow:high",
      base: "slow",
      role: "slow",
      explicitRolePrefix: true,
      reasoningEffort: "high",
    });
    expect(parseRoleSelector("pi/smol:low")).toEqual({
      raw: "pi/smol:low",
      base: "smol",
      role: "smol",
      explicitRolePrefix: true,
      reasoningEffort: "low",
    });
    expect(parseRoleSelector("*")).toMatchObject({
      base: "default",
      role: "default",
    });
  });

  it("follows OMP fallback chains: memory->tiny->smol->default, advisor configuredOnly->slow, and thinking overrides", () => {
    const config = createEmptyConfig();
    config.defaultModel = "main";
    config.models = {
      main: createProfileFromPreset("openai", "main", {
        modelId: "gpt-4.1",
      }),
      flash: createProfileFromPreset("openai", "flash", {
        modelId: "deepseek-v4.1-flash-fast",
      }),
      opus: createProfileFromPreset("anthropic", "opus", {
        modelId: "claude-opus-4-5",
      }),
    };
    config.roleBindings = {
      smol: "flash",
    };

    // memory -> tiny (unset) -> smol (bound to flash) -> default (main)
    const memoryChain = resolveRoleChain(config, "memory");
    expect(memoryChain.map((c) => c.profile.name)).toEqual(["flash", "main"]);

    // advisor (unset) -> slow (unset, configuredOnly=true so skips default) -> semantic heavy (opus) -> default (main)
    const advisorChain = resolveRoleChain(config, "@advisor:high");
    expect(advisorChain.map((c) => c.profile.name)).toEqual(["opus", "main"]);
    expect(advisorChain[0]?.profile.reasoningEffort).toBe("high");

    // Once slow IS explicitly configured, advisor resolves to slow first
    config.roleBindings.slow = "main";
    const advisorWithSlow = resolveRoleChain(config, "advisor");
    expect(advisorWithSlow[0]?.profile.name).toBe("main");

    // Unknown non-role alias still returns undefined
    expect(getModel(config, "totally-unknown-alias")).toBeUndefined();
  });

  it("supports native Antigravity Gemini bindings, per-slot thinking levels, and renaming model aliases", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-mg-rename-"));
    try {
      await upsertModel(
        tmpDir,
        createProfileFromPreset("openai", "old-worker", {
          apiKey: "sk-secret-keep-123456",
          modelId: "gpt-5-codex",
        }),
        { setAsDefault: true },
      );

      // Bind native Antigravity built-in models (Neon / Opus / Carbon) with thinking AND external model with high thinking
      const updated = await updateSettings(tmpDir, {
        roleBindings: {
          slow: "native:gemini-4-neon:xhigh",
          plan: "native:claude-opus-5-5:high",
          smol: "native:gemini-4-carbon:medium",
          task: "old-worker:high",
        },
      });
      expect(updated.roleBindings).toEqual({
        slow: "native:gemini-4-neon:xhigh",
        plan: "native:claude-opus-5-5:high",
        smol: "native:gemini-4-carbon:medium",
        task: "old-worker:high",
      });

      const nativeSlow = getNativeRoleBinding(updated, "slow");
      expect(nativeSlow?.native.id).toBe("native:gemini-4-neon");
      expect(nativeSlow?.thinkingLevel).toBe("xhigh");
      expect(nativeSlow?.swarmModelId).toBe("gemini-4-neon-xhigh");

      const nativePlan = getNativeRoleBinding(updated, "plan");
      expect(nativePlan?.swarmModelId).toBe("claude-opus-5-5-high");

      const taskChain = resolveRoleChain(updated, "task");
      expect(taskChain[0]?.profile.name).toBe("old-worker");
      expect(taskChain[0]?.profile.reasoningEffort).toBe("high");

      // Rename old-worker -> new-worker: preserves API key, migrates defaultModel & roleBindings (keeping :high)
      const renamed = await upsertModel(
        tmpDir,
        createProfileFromPreset("openai", "new-worker", {
          apiKey: "",
          modelId: "gpt-5-codex",
        }),
        { preserveSecretIfEmpty: true, renameFrom: "old-worker" },
      );
      expect(renamed.config.models["old-worker"]).toBeUndefined();
      expect(renamed.config.models["new-worker"]?.apiKey).toBe("sk-secret-keep-123456");
      expect(renamed.config.defaultModel).toBe("new-worker");
      expect(renamed.config.roleBindings).toEqual({
        slow: "native:gemini-4-neon:xhigh",
        plan: "native:claude-opus-5-5:high",
        smol: "native:gemini-4-carbon:medium",
        task: "new-worker:high",
      });

      expect(parseRoleBindingTarget("native:gemini-4-neon:xhigh")).toEqual({
        raw: "native:gemini-4-neon:xhigh",
        base: "native:gemini-4-neon",
        isNative: true,
        thinkingLevel: "xhigh",
      });

      // Deleting renamed model cleans up task binding (with :high suffix) while preserving native bindings
      const deleted = await deleteModel(tmpDir, "new-worker");
      expect(deleted.deleted).toBe(true);
      expect(deleted.config.roleBindings).toEqual({
        slow: "native:gemini-4-neon:xhigh",
        plan: "native:claude-opus-5-5:high",
        smol: "native:gemini-4-carbon:medium",
      });

      // Verify model thinking bounds auto-detection and strict enforcement
      expect(inferSupportedThinkingLevels("gemini-4-neon", "gemini")).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
      ]);
      expect(inferSupportedThinkingLevels("gemini-4-carbon", "gemini")).toEqual([
        "low",
        "medium",
        "high",
      ]);
      expect(inferSupportedThinkingLevels("gpt-4o", "openai")).toEqual([]);
      expect(
        inferSupportedThinkingLevels("provider-a/deepseek/deepseek-v4.1-flash-fast", "openai"),
      ).toEqual(["none", "low", "medium", "high"]);
      expect(inferSupportedThinkingLevels("claude-opus-4-6", "anthropic")).toEqual([
        "low",
        "medium",
        "high",
        "max",
      ]);

      // Out-of-bounds thinking levels on native models are rejected
      await expect(
        updateSettings(tmpDir, { roleBindings: { slow: "native:gemini-4-neon:minimal" } }),
      ).rejects.toThrow(/only supports thinking levels/i);
      await expect(
        updateSettings(tmpDir, { roleBindings: { smol: "native:gemini-4-carbon:xhigh" } }),
      ).rejects.toThrow(/only supports thinking levels/i);

      // Non-thinking external model rejects thinking suffix
      await upsertModel(
        tmpDir,
        createProfileFromPreset("openai", "plain-4o", { modelId: "gpt-4o" }),
      );
      await expect(
        updateSettings(tmpDir, { roleBindings: { default: "plain-4o:high" } }),
      ).rejects.toThrow(/does not support thinking effort/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
