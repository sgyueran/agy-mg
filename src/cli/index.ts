import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error The published standalone installer is JavaScript without declarations.
import { installPlugin as installPluginBundle } from "../../scripts/install-plugin.mjs";
import { runDoctor } from "../config/doctor.js";
import { buildMagpieModelProfiles, detectMagpie } from "../config/magpie.js";
import { MODEL_PRESETS, createProfileFromPreset } from "../config/presets.js";
import {
  deleteModel,
  expandEnvString,
  getModel,
  loadConfig,
  maskConfig,
  maskModelProfile,
  redactSecretText,
  resolveApiKey,
  resolveDataDir,
  upsertModel,
} from "../config/store.js";
import {
  fetchRemoteModels,
  testModelConnection,
  testModelToolCalling,
} from "../protocols/index.js";
import type {
  CliPresetType,
  DoctorReport,
  EngineType,
  ModelProfile,
  ProtocolType,
  SystemOneDialect,
  SystemOneQuestion,
  ToolPolicy,
} from "../types.js";
import {
  askModel,
  dispatchWorker,
  runSystemOneDecision,
} from "../worker/dispatcher.js";
import { getRun, listRuns } from "../worker/session-store.js";
import { aggregateUsageStats, type UsageBucket } from "../worker/usage-stats.js";

const CLI_VERSION = "0.3.0";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
};

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

const VALUE_FLAGS = new Set([
  "data-dir",
  "data_dir",
  "preset",
  "protocol",
  "engine",
  "base-url",
  "api-key",
  "model-id",
  "endpoint-path",
  "policy",
  "max-steps",
  "temperature",
  "max-tokens",
  "timeout-ms",
  "reasoning-effort",
  "dialect",
  "cli-command",
  "cli-args",
  "cli-preset",
  "prompt-mode",
  "system-prompt",
  "system",
  "description",
  "cwd",
  "plan",
  "session",
  "guardrail",
  "guardrail-threshold",
  "file",
  "state",
  "question",
  "image-url",
  "target",
  "writable-path",
  "image",
  "since",
  "max-cost-usd",
  "max-tokens-budget",
  "max-duration-ms",
  "only",
  "prefix",
  "limit",
  "label",
]);

const ENUM_FLAGS: Record<string, readonly string[]> = {
  policy: ["read-only", "workspace-write", "full"] satisfies ToolPolicy[],
  protocol: ["openai", "responses", "anthropic", "gemini", "system_one"] satisfies ProtocolType[],
  engine: ["agent", "direct", "cli"] satisfies EngineType[],
  dialect: ["auto", "systemone", "decisions"] satisfies SystemOneDialect[],
  "cli-preset": ["claude", "codex", "opencode", "custom"] satisfies CliPresetType[],
  "prompt-mode": ["arg", "stdin"],
};

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();

  const pushFlag = (name: string, val: string) => {
    const arr = flags.get(name) ?? [];
    arr.push(val);
    flags.set(name, arr);
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === "-h" || token === "--help") {
      booleans.add("help");
      continue;
    }
    if (token === "-v" || token === "--version") {
      booleans.add("version");
      continue;
    }
    if (token.startsWith("--")) {
      const raw = token.slice(2);
      const eqIdx = raw.indexOf("=");
      if (eqIdx >= 0) {
        const key = raw.slice(0, eqIdx);
        const val = raw.slice(eqIdx + 1);
        pushFlag(key, val);
      } else if (VALUE_FLAGS.has(raw)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new Error(`Flag "--${raw}" requires a value`);
        }
        pushFlag(raw, next);
        i++;
      } else {
        booleans.add(raw);
      }
      continue;
    }
    positionals.push(token);
  }

  return { positionals, flags, booleans };
}

function getFlag(parsed: ParsedArgs, name: string): string | undefined {
  const arr = parsed.flags.get(name);
  return arr && arr.length > 0 ? arr[arr.length - 1] : undefined;
}

function getFlags(parsed: ParsedArgs, name: string): string[] {
  return parsed.flags.get(name) ?? [];
}

function getNumberFlag(parsed: ParsedArgs, name: string): number | undefined {
  const raw = getFlag(parsed, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Flag "--${name}" expects a valid number, got "${raw}".`);
  }
  return n;
}

function formatHelp(): string {
  return `agy-mg v${CLI_VERSION} — Antigravity 多协议模型调度器

用法:
  agy-mg <command> [subcommand] [options]

全局选项:
  --data-dir <dir>   覆盖配置与运行日志存储目录（默认: $AGY_MG_DATA_DIR 或 ~/.gemini/config/agy-mg）
  --json             输出机器可读的 JSON 格式
  -h, --help         显示帮助信息
  -v, --version      输出 CLI 版本号

命令:
  models list
      列出已配置的外部模型别名（API Key 始终脱敏）。

  models presets
      查看内置协议与执行引擎预设模板。

  models add <name> [options]
      新增或更新一个外部模型别名。
      选项: --preset <id> --protocol <openai|responses|anthropic|gemini|system_one>
            --engine <agent|direct|cli> --base-url <url> --model-id <id>
            --api-key <key-or-${"${ENV_VAR}"}> --endpoint-path <path>
            --policy <read-only|workspace-write|full> --max-steps <n>
            --temperature <n> --max-tokens <n> --timeout-ms <n>
            --reasoning-effort <level> --dialect <auto|systemone|decisions>
            --cli-command <cmd> --cli-args "<args>" --cli-preset <preset>
            --prompt-mode <arg|stdin> --system-prompt "<text>"
            --description "<text>" --default

  models rm <name>
      删除已配置的模型别名。

  models test <name>
      对已配置的模型别名发起在线连通性探测。

  models test-tools <name>
      检测已配置的模型别名是否支持工具调用（Function Calling）。

  models fetch --protocol <openai|responses|anthropic|gemini> --base-url <url> [--api-key <key>]
      从远端 API 拉取可用模型目录列表。

  magpie status
      探测本机 Magpie CLI / 网关并列出暴露的路由组与模型。

  magpie import [--only <id1,id2>] [--prefix <prefix>]
      将探测到的本机 Magpie 网关模型导入 agy-mg 配置。

  run <model> "<task>" [options]
      向指定模型别名派发编码/智能体任务。
      选项: --cwd <dir> --plan "<plan>" --policy <read-only|workspace-write|full>
            --session <id> --max-steps <n> --guardrail <model>
            --guardrail-threshold <n> --file <path> --timeout-ms <n> --label <name>
            --writable-path <path> --image <path>
            --max-cost-usd <n> --max-tokens-budget <n> --max-duration-ms <n>

  ask <model> "<prompt>" [--system "<prompt>"] [--temperature <n>] [--max-tokens <n>] [--image <path>]
      向已配置模型发送单轮直连提问（不启用工具循环）。

  decide <model> --state "<text>" --question '<json>' [--question '<json>' ...] [--dialect <auto|systemone|decisions>]
      执行快速 System One 结构化决策（noul、choice、score、box）。

  runs [runId] [--limit <n>]
      列出近期模型运行记录，或查看指定 runId 的完整轨迹详情。

  usage [--since <days>] [--limit <n>]
      汇总近期运行的 Token 用量、缓存命中率、p50/p95 延迟与预估费用（USD）。

  doctor [--target <dir>] [--probe]
      自检运行环境、插件安装完整性、模型环境变量与角色绑定（--probe 可附加连通性探测）。

  install-plugin [--target <dir>]
      将预构建的 agy-mg 插件安装到 Antigravity 插件目录（默认: ~/.gemini/config/plugins/agy-mg）。

  uninstall-plugin [--target <dir>]
      从 Antigravity 插件目录移除已安装的 agy-mg 插件文件（保留 plugin_data 配置）。
`;
}

function writeOut(io: CliIo, asJson: boolean, data: unknown, text: string): void {
  if (asJson) {
    io.stdout(`${JSON.stringify(data, null, 2)}\n`);
  } else {
    io.stdout(`${text}\n`);
  }
}

async function handleModels(
  parsed: ParsedArgs,
  dataDir: string,
  asJson: boolean,
  io: CliIo,
): Promise<number> {
  const sub = parsed.positionals[1];
  if (!sub || sub === "help") {
    io.stdout(formatHelp());
    return 0;
  }

  switch (sub) {
    case "list":
    case "ls": {
      const config = await loadConfig(dataDir);
      const masked = maskConfig(config);
      const entries = Object.values(masked.models);
      const text =
        entries.length === 0
          ? "No models configured."
          : entries
              .map((m) => {
                const def = masked.defaultModel === m.name ? " *" : "";
                const target = m.engine === "cli" ? m.cliBridge?.command ?? "cli" : m.baseUrl;
                return `${m.name}${def}\t${m.protocol}/${m.engine}\t${m.modelId}\t${target}\tkey=${m.apiKeyMasked || "none"}`;
              })
              .join("\n");
      writeOut(io, asJson, { dataDir, ...masked }, text);
      return 0;
    }

    case "presets": {
      const text = MODEL_PRESETS.map(
        (p) =>
          `${p.id}\t${p.profile.protocol}/${p.profile.engine}\t${p.profile.modelId}\t${p.label}`,
      ).join("\n");
      writeOut(io, asJson, { presets: MODEL_PRESETS }, text);
      return 0;
    }

    case "add":
    case "update": {
      const name = parsed.positionals[2]?.trim();
      if (!name) {
        throw new Error(`Usage: agy-mg models ${sub} <name> [options]`);
      }

      const config = await loadConfig(dataDir);
      const existing = config.models[name];
      const presetId = getFlag(parsed, "preset");

      let base: ModelProfile;
      if (presetId) {
        base = createProfileFromPreset(presetId, name);
      } else if (existing) {
        base = { ...existing };
      } else {
        const protocol = (getFlag(parsed, "protocol") as ProtocolType | undefined) ?? "openai";
        const engine =
          (getFlag(parsed, "engine") as EngineType | undefined) ??
          (protocol === "system_one" ? "direct" : "agent");
        base = {
          name,
          protocol,
          engine,
          baseUrl: getFlag(parsed, "base-url") ?? "",
          modelId: getFlag(parsed, "model-id") ?? "",
        };
      }

      const protocol = (getFlag(parsed, "protocol") as ProtocolType | undefined) ?? base.protocol;
      const engine = (getFlag(parsed, "engine") as EngineType | undefined) ?? base.engine;
      const cliCommand = getFlag(parsed, "cli-command");
      const cliArgsRaw = getFlag(parsed, "cli-args");
      const cliPreset = getFlag(parsed, "cli-preset") as CliPresetType | undefined;
      const promptMode = getFlag(parsed, "prompt-mode") as "arg" | "stdin" | undefined;

      const resolvedCliPreset = cliPreset ?? base.cliBridge?.preset;
      const defaultPromptMode: "arg" | "stdin" =
        resolvedCliPreset === "claude" || resolvedCliPreset === "codex" ? "stdin" : "arg";
      const cliBridge =
        engine === "cli" || cliCommand || cliArgsRaw || cliPreset
          ? {
              command: cliCommand ?? base.cliBridge?.command ?? cliPreset ?? "claude",
              args: cliArgsRaw
                ? cliArgsRaw.split(/\s+/).filter(Boolean)
                : base.cliBridge?.args,
              env: base.cliBridge?.env,
              promptMode: promptMode ?? base.cliBridge?.promptMode ?? defaultPromptMode,
              preset: resolvedCliPreset,
              timeoutMs:
                getNumberFlag(parsed, "timeout-ms") ?? base.cliBridge?.timeoutMs,
            }
          : base.cliBridge;

      const profile: ModelProfile = {
        ...base,
        name,
        protocol,
        engine,
        baseUrl: getFlag(parsed, "base-url") ?? base.baseUrl,
        apiKey: getFlag(parsed, "api-key") ?? base.apiKey,
        modelId: getFlag(parsed, "model-id") ?? base.modelId,
        endpointPath: getFlag(parsed, "endpoint-path") ?? base.endpointPath,
        toolPolicy: (getFlag(parsed, "policy") as ToolPolicy | undefined) ?? base.toolPolicy,
        maxSteps: getNumberFlag(parsed, "max-steps") ?? base.maxSteps,
        temperature: getNumberFlag(parsed, "temperature") ?? base.temperature,
        maxTokens: getNumberFlag(parsed, "max-tokens") ?? base.maxTokens,
        timeoutMs: getNumberFlag(parsed, "timeout-ms") ?? base.timeoutMs,
        reasoningEffort: getFlag(parsed, "reasoning-effort") ?? base.reasoningEffort,
        systemOneDialect:
          (getFlag(parsed, "dialect") as SystemOneDialect | undefined) ??
          base.systemOneDialect,
        systemPrompt:
          getFlag(parsed, "system-prompt") ??
          getFlag(parsed, "system") ??
          base.systemPrompt,
        description: getFlag(parsed, "description") ?? base.description,
        cliBridge,
      };

      if (profile.engine !== "cli" && !profile.baseUrl.trim()) {
        throw new Error(
          `Model "${name}" requires --base-url (or --preset) for protocol "${profile.protocol}".`,
        );
      }
      if (profile.engine !== "cli" && !profile.modelId.trim()) {
        throw new Error(`Model "${name}" requires --model-id (or --preset).`);
      }

      const saved = await upsertModel(dataDir, profile, {
        preserveSecretIfEmpty: true,
        setAsDefault: parsed.booleans.has("default"),
      });
      const maskedProfile = maskModelProfile(saved.profile);
      writeOut(
        io,
        asJson,
        { ok: true, profile: maskedProfile, config: maskConfig(saved.config) },
        `Saved model "${maskedProfile.name}" (${maskedProfile.protocol}/${maskedProfile.engine}, modelId=${maskedProfile.modelId}, apiKey=${maskedProfile.apiKeyMasked || "none"}).`,
      );
      return 0;
    }

    case "rm":
    case "remove":
    case "delete": {
      const name = parsed.positionals[2]?.trim();
      if (!name) {
        throw new Error("Usage: agy-mg models rm <name>");
      }
      const res = await deleteModel(dataDir, name);
      if (!res.deleted) {
        if (asJson) {
          io.stdout(`${JSON.stringify({ ok: false, deleted: false, name }, null, 2)}\n`);
        } else {
          io.stderr(`Model "${name}" not found.\n`);
        }
        return 1;
      }
      writeOut(
        io,
        asJson,
        { ok: true, deleted: true, name, config: maskConfig(res.config) },
        `Removed model "${name}".`,
      );
      return 0;
    }

    case "test": {
      const name = parsed.positionals[2]?.trim();
      if (!name) {
        throw new Error("Usage: agy-mg models test <name>");
      }
      const config = await loadConfig(dataDir);
      const profile = getModel(config, name);
      if (!profile) {
        throw new Error(`Model "${name}" not found.`);
      }
      const apiKey = resolveApiKey(profile);
      const result = await testModelConnection(profile, apiKey);
      writeOut(
        io,
        asJson,
        result,
        `${result.ok ? "OK" : "FAILED"} ${result.model} (${result.protocol}/${result.modelId}) ${result.latencyMs}ms — ${result.message}${
          result.replyPreview ? ` | ${result.replyPreview}` : ""
        }`,
      );
      return result.ok ? 0 : 1;
    }

    case "test-tools": {
      const name = parsed.positionals[2]?.trim();
      if (!name) {
        throw new Error("Usage: agy-mg models test-tools <name>");
      }
      const config = await loadConfig(dataDir);
      const profile = getModel(config, name);
      if (!profile) {
        throw new Error(`Model "${name}" not found.`);
      }
      const apiKey = resolveApiKey(profile);
      const result = await testModelToolCalling(profile, apiKey);
      writeOut(
        io,
        asJson,
        result,
        `${result.supported ? "TOOL-CALL OK" : "UNSUPPORTED/FAILED"} ${result.model} (${result.protocol}/${result.modelId}) ${result.latencyMs}ms — ${result.message}`,
      );
      return result.ok && result.supported ? 0 : 1;
    }

    case "fetch": {
      const protocol = (getFlag(parsed, "protocol") as ProtocolType | undefined) ?? "openai";
      const baseUrl = getFlag(parsed, "base-url")?.trim();
      if (!baseUrl) {
        throw new Error(
          "Usage: agy-mg models fetch --base-url <url> [--protocol openai|responses|anthropic|gemini] [--api-key <key>]",
        );
      }
      const rawKey = getFlag(parsed, "api-key");
      const apiKey = rawKey ? expandEnvString(rawKey).trim() : undefined;
      const result = await fetchRemoteModels({ protocol, baseUrl, apiKey });
      writeOut(
        io,
        asJson,
        result,
        result.ok
          ? `${result.message}\n${result.models
              .map((m) => `  ${m.id}${m.displayName ? `\t(${m.displayName})` : ""}`)
              .join("\n")}`
          : result.message,
      );
      return result.ok ? 0 : 1;
    }

    default:
      throw new Error(
        `Unknown models subcommand "${sub}". Expected: list, add, rm, test, test-tools, fetch, presets.`,
      );
  }
}

async function handleMagpie(
  parsed: ParsedArgs,
  dataDir: string,
  asJson: boolean,
  io: CliIo,
): Promise<number> {
  const sub = parsed.positionals[1];
  if (!sub || sub === "status") {
    const status = await detectMagpie();
    const text = !status.installed
      ? "Magpie: not installed."
      : [
          `Magpie ${status.version ?? ""} (${status.running ? "running" : "stopped"})`,
          `Gateway: ${status.gatewayUrl}`,
          `Models (${status.models.length}): ${
            status.models.map((m) => m.id).join(", ") || "none"
          }`,
          status.error ? `Error: ${status.error}` : "",
        ]
          .filter(Boolean)
          .join("\n");
    writeOut(io, asJson, status, text);
    return 0;
  }

  if (sub === "import") {
    const status = await detectMagpie();
    if (!status.installed || status.models.length === 0) {
      const msg = !status.installed
        ? "Magpie CLI is not installed."
        : "Magpie returned no models to import.";
      if (asJson) {
        io.stdout(`${JSON.stringify({ ok: false, error: msg, magpie: status }, null, 2)}\n`);
      } else {
        io.stderr(`${msg}\n`);
      }
      return 1;
    }

    const config = await loadConfig(dataDir);
    const onlyRaw = getFlag(parsed, "only");
    const onlyModelIds = onlyRaw
      ? onlyRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const prefix = getFlag(parsed, "prefix");

    const profiles = buildMagpieModelProfiles(status, {
      onlyModelIds,
      existingAliases: Object.keys(config.models),
      prefix,
    });

    const imported = [];
    let latestConfig = config;
    for (const p of profiles) {
      const saved = await upsertModel(dataDir, p);
      latestConfig = saved.config;
      imported.push(maskModelProfile(saved.profile));
    }

    writeOut(
      io,
      asJson,
      { ok: true, imported, config: maskConfig(latestConfig) },
      imported.length > 0
        ? `Imported ${imported.length} Magpie model(s): ${imported.map((m) => m.name).join(", ")}`
        : "No Magpie models matched for import.",
    );
    return 0;
  }

  throw new Error(`Unknown magpie subcommand "${sub}". Expected: status, import.`);
}

async function handleRun(
  parsed: ParsedArgs,
  dataDir: string,
  asJson: boolean,
  io: CliIo,
): Promise<number> {
  const model = parsed.positionals[1]?.trim();
  const task = parsed.positionals.slice(2).join(" ").trim();
  if (!model || !task) {
    throw new Error('Usage: agy-mg run <model> "<task>" [--cwd <dir>] [--plan "<plan>"]');
  }

  const config = await loadConfig(dataDir);
  const cwd = path.resolve(getFlag(parsed, "cwd") ?? process.cwd());
  const files = getFlags(parsed, "file");
  const writablePaths = getFlags(parsed, "writable-path");
  const images = getFlags(parsed, "image");

  const maxCostUsd = getNumberFlag(parsed, "max-cost-usd");
  const maxTotalTokens = getNumberFlag(parsed, "max-tokens-budget");
  const maxDurationMs = getNumberFlag(parsed, "max-duration-ms");
  if (maxCostUsd !== undefined && maxCostUsd <= 0) {
    throw new Error('Flag "--max-cost-usd" must be a positive number.');
  }
  if (maxTotalTokens !== undefined && maxTotalTokens <= 0) {
    throw new Error('Flag "--max-tokens-budget" must be a positive number.');
  }
  if (maxDurationMs !== undefined && maxDurationMs <= 0) {
    throw new Error('Flag "--max-duration-ms" must be a positive number.');
  }

  const result = await dispatchWorker(config, dataDir, {
    model,
    task,
    plan: getFlag(parsed, "plan"),
    cwd,
    sessionId: getFlag(parsed, "session"),
    policy: getFlag(parsed, "policy") as ToolPolicy | undefined,
    maxSteps: getNumberFlag(parsed, "max-steps"),
    files: files.length > 0 ? files : undefined,
    writablePaths: writablePaths.length > 0 ? writablePaths : undefined,
    images: images.length > 0 ? images : undefined,
    guardrailModel: getFlag(parsed, "guardrail"),
    guardrailThreshold: getNumberFlag(parsed, "guardrail-threshold"),
    timeoutMs: getNumberFlag(parsed, "timeout-ms"),
    maxCostUsd,
    maxTotalTokens,
    maxDurationMs,
    label: getFlag(parsed, "label"),
  });

  const cached = result.usage.cachedInputTokens ?? 0;
  const cachePart =
    cached > 0 && result.usage.inputTokens > 0
      ? ` cache=${Math.min(100, (cached / result.usage.inputTokens) * 100).toFixed(1)}%`
      : "";
  const costPart =
    typeof result.usage.estimatedCostUsd === "number" && result.usage.estimatedCostUsd > 0
      ? ` cost=$${result.usage.estimatedCostUsd.toFixed(4)}`
      : "";
  const textLines = [
    `[${result.status}] ${result.model} (${result.protocol}/${result.engine}) | runId=${result.runId} | sessionId=${result.sessionId}`,
    `steps=${result.totalSteps} duration=${result.durationMs}ms tokens=${result.usage.totalTokens}${cachePart}${costPart}`,
    ...(result.fallbacks?.length ? [`fallbacks=${result.fallbacks.join(" ; ")}`] : []),
    "",
    result.summary,
  ];
  if (result.filesChanged.length > 0) {
    textLines.push("", `Files changed: ${result.filesChanged.join(", ")}`);
  }
  if (result.gitDiffStat) {
    textLines.push("", result.gitDiffStat);
  }

  writeOut(io, asJson, result, textLines.join("\n"));
  return result.status === "completed" ? 0 : 1;
}

async function handleAsk(
  parsed: ParsedArgs,
  dataDir: string,
  asJson: boolean,
  io: CliIo,
): Promise<number> {
  const model = parsed.positionals[1]?.trim();
  const prompt = parsed.positionals.slice(2).join(" ").trim();
  if (!model || !prompt) {
    throw new Error('Usage: agy-mg ask <model> "<prompt>"');
  }

  const config = await loadConfig(dataDir);
  const images = getFlags(parsed, "image");
  const cwd = getFlag(parsed, "cwd");
  const result = await askModel(config, {
    model,
    prompt,
    systemPrompt: getFlag(parsed, "system-prompt") ?? getFlag(parsed, "system"),
    temperature: getNumberFlag(parsed, "temperature"),
    maxTokens: getNumberFlag(parsed, "max-tokens"),
    reasoningEffort: getFlag(parsed, "reasoning-effort"),
    images: images.length > 0 ? images : undefined,
    cwd: cwd ? path.resolve(cwd) : process.cwd(),
    timeoutMs: getNumberFlag(parsed, "timeout-ms"),
  });

  writeOut(io, asJson, result, result.text);
  return 0;
}

async function handleDecide(
  parsed: ParsedArgs,
  dataDir: string,
  asJson: boolean,
  io: CliIo,
): Promise<number> {
  const model = parsed.positionals[1]?.trim();
  const state = getFlag(parsed, "state")?.trim();
  const rawQuestions = getFlags(parsed, "question");

  if (!model || !state || rawQuestions.length === 0) {
    throw new Error(
      'Usage: agy-mg decide <model> --state "<text>" --question \'<json>\' [--dialect auto|systemone|decisions]',
    );
  }

  const questions: SystemOneQuestion[] = [];
  for (const raw of rawQuestions) {
    let parsedQ: unknown;
    try {
      parsedQ = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `Invalid JSON for --question: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (Array.isArray(parsedQ)) {
      questions.push(...(parsedQ as SystemOneQuestion[]));
    } else if (parsedQ && typeof parsedQ === "object") {
      questions.push(parsedQ as SystemOneQuestion);
    } else {
      throw new Error("--question must parse to a JSON object or array of question objects.");
    }
  }

  const config = await loadConfig(dataDir);
  const result = await runSystemOneDecision(
    config,
    {
      model,
      state,
      questions,
      dialect: getFlag(parsed, "dialect") as SystemOneDialect | undefined,
      imageUrl: getFlag(parsed, "image-url"),
      timeoutMs: getNumberFlag(parsed, "timeout-ms"),
    },
    dataDir,
  );

  const lines = [
    `[decide] ${result.modelAlias} (${result.dialectUsed}) | runId=${result.runId}`,
    ...result.answers.map((a) => {
      if (a.type === "noul") {
        return `- ${a.id}: ${String(a.value)} (p=${a.probability?.toFixed(3) ?? "n/a"})`;
      }
      if (a.type === "choice") {
        return `- ${a.id}: ${a.choice ?? "n/a"}`;
      }
      if (a.type === "score") {
        return `- ${a.id}: ${a.level ?? a.score ?? "n/a"}`;
      }
      return `- ${a.id}: ${JSON.stringify(a.box ?? a.boxes ?? null)}`;
    }),
  ];

  writeOut(io, asJson, result, lines.join("\n"));
  return 0;
}

async function handleRuns(
  parsed: ParsedArgs,
  dataDir: string,
  asJson: boolean,
  io: CliIo,
): Promise<number> {
  const runId = parsed.positionals[1]?.trim();
  if (runId) {
    const run = await getRun(dataDir, runId);
    if (!run) {
      if (asJson) {
        io.stdout(`${JSON.stringify({ error: `Run "${runId}" not found.` }, null, 2)}\n`);
      } else {
        io.stderr(`Run "${runId}" not found.\n`);
      }
      return 1;
    }
    const text = [
      `Run ${run.runId} (${run.status})`,
      `model=${run.model} (${run.protocol}/${run.engine}) sessionId=${run.sessionId}`,
      `cwd=${run.cwd} steps=${run.totalSteps} duration=${run.durationMs}ms tokens=${run.usage.totalTokens}`,
      `filesChanged=${run.filesChanged.join(", ") || "none"}`,
      "",
      run.summary,
    ].join("\n");
    writeOut(io, asJson, run, text);
    return 0;
  }

  const limit = getNumberFlag(parsed, "limit") ?? 25;
  const runs = await listRuns(dataDir, limit);
  const text =
    runs.length === 0
      ? "No worker runs recorded."
      : runs
          .map(
            (r) =>
              `${r.runId}\t${r.status}\t${r.model}\t${r.durationMs}ms\t${r.filesChanged.length} files\t${r.task.slice(0, 60)}`,
          )
          .join("\n");
  writeOut(io, asJson, { dataDir, runs }, text);
  return 0;
}

function formatDoctorText(report: DoctorReport): string {
  const statusIcon: Record<DoctorReport["checks"][number]["status"], string> = {
    pass: "[PASS]",
    warn: "[WARN]",
    fail: "[FAIL]",
  };
  const lines = [
    `agy-mg doctor — ${report.ok ? "OK" : "ISSUES FOUND"} (node ${report.nodeVersion})`,
    `dataDir:   ${report.dataDir}`,
    `pluginDir: ${report.pluginDir}`,
    "",
  ];
  for (const check of report.checks) {
    lines.push(`${statusIcon[check.status]} ${check.label}: ${check.detail}`);
    if (check.fixHint) {
      lines.push(`       Fix: ${check.fixHint}`);
    }
  }
  return lines.join("\n");
}

function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatCostCompact(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.0000";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

function formatUsageRow(b: UsageBucket): string {
  const lat = `${formatDurationCompact(b.p50DurationMs)}/${formatDurationCompact(b.p95DurationMs)}`;
  return [
    b.key,
    `${b.runs} (${b.completed}ok/${b.failed}err)`,
    `${b.totalTokens} (in=${b.inputTokens}, out=${b.outputTokens})`,
    `${b.cacheHitRate.toFixed(1)}%`,
    lat,
    formatCostCompact(b.estimatedCostUsd),
  ].join("\t");
}

async function handleDoctor(
  parsed: ParsedArgs,
  dataDir: string,
  asJson: boolean,
  io: CliIo,
): Promise<number> {
  const pluginDir = getPluginTarget(parsed);
  const probeNetwork = parsed.booleans.has("probe");
  const report = await runDoctor({ dataDir, pluginDir, probeNetwork });
  writeOut(io, asJson, report, formatDoctorText(report));
  return report.ok ? 0 : 1;
}

async function handleUsage(
  parsed: ParsedArgs,
  dataDir: string,
  asJson: boolean,
  io: CliIo,
): Promise<number> {
  const sinceDays = getNumberFlag(parsed, "since");
  if (sinceDays !== undefined && sinceDays <= 0) {
    throw new Error('Flag "--since" must be a positive number of days.');
  }
  const limit = getNumberFlag(parsed, "limit");
  if (limit !== undefined && limit <= 0) {
    throw new Error('Flag "--limit" must be a positive integer.');
  }

  const report = await aggregateUsageStats(dataDir, { sinceDays, limit });
  const scope = sinceDays !== undefined ? `last ${sinceDays}d` : "all recent runs";
  const t = report.totals;
  const lines = [
    `agy-mg usage (${scope}) — ${report.totalRuns} run(s)`,
    `Totals: runs=${t.runs} (ok=${t.completed}, failed=${t.failed}, fallbacks=${t.fallbacks}) | tokens=${t.totalTokens} (in=${t.inputTokens}, out=${t.outputTokens}, cached=${t.cachedInputTokens}, cacheWrite=${t.cacheCreationInputTokens}) | cacheHit=${t.cacheHitRate.toFixed(1)}% | p50/p95=${formatDurationCompact(t.p50DurationMs)}/${formatDurationCompact(t.p95DurationMs)} | estCost=${formatCostCompact(t.estimatedCostUsd)}`,
  ];
  if (report.byModel.length > 0) {
    lines.push(
      "",
      "MODEL\tRUNS\tTOKENS\tCACHE_HIT\tP50/P95\tEST_COST",
      ...report.byModel.map(formatUsageRow),
    );
  } else {
    lines.push("", "No runs recorded in selected window.");
  }
  writeOut(io, asJson, report, lines.join("\n"));
  return 0;
}

function getPluginTarget(parsed: ParsedArgs): string {
  const target = getFlag(parsed, "target");
  if (target === "") throw new Error('Flag "--target" requires a value');
  return path.resolve(target ?? path.join(os.homedir(), ".gemini", "config", "plugins", "agy-mg"));
}

async function handleInstallPlugin(
  parsed: ParsedArgs,
  asJson: boolean,
  io: CliIo,
): Promise<number> {
  const targetDir = getPluginTarget(parsed);
  const copiedFiles: string[] = await installPluginBundle(targetDir);
  const text = [
    `[agy-mg] Installed plugin v${CLI_VERSION} to: ${targetDir}`,
    `Copied ${copiedFiles.length} files:`,
    ...copiedFiles.map((f) => `  - ${f}`),
    "",
    "Next: enable or reconnect `agy-mg` in Antigravity Plugins Manager.",
  ].join("\n");
  writeOut(io, asJson, { ok: true, version: CLI_VERSION, targetDir, files: copiedFiles }, text);
  return 0;
}

async function handleUninstallPlugin(
  parsed: ParsedArgs,
  asJson: boolean,
  io: CliIo,
): Promise<number> {
  const targetDir = getPluginTarget(parsed);
  const target = await fsp.lstat(targetDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  });
  const exists = target !== undefined;
  if (target) {
    const refusal = `Refusing to uninstall "${targetDir}": not an agy-mg plugin directory`;
    if (!target.isDirectory()) throw new Error(refusal);

    const manifestPath = path.join(targetDir, "plugin.json");
    let manifest: { name?: unknown } | null;
    try {
      manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    } catch (err) {
      if (err instanceof SyntaxError) throw new Error(`${refusal} (invalid plugin.json).`);
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`${refusal} (missing plugin.json).`);
      }
      throw err;
    }
    if (manifest?.name !== "agy-mg") throw new Error(`${refusal} (incorrect plugin.json name).`);
    await fsp.rm(targetDir, { recursive: true, force: true });
  }
  const text = exists
    ? `[agy-mg] Removed plugin directory: ${targetDir} (your plugin_data config was preserved).`
    : `[agy-mg] Plugin directory not found: ${targetDir}`;
  writeOut(io, asJson, { ok: true, removed: exists, targetDir }, text);
  return 0;
}

export async function runCli(
  argv: string[],
  io: CliIo = DEFAULT_IO,
): Promise<number> {
  try {
    const parsed = parseArgs(argv);
    const asJson = parsed.booleans.has("json");

    if (parsed.booleans.has("version")) {
      writeOut(io, asJson, { name: "agy-mg", version: CLI_VERSION }, CLI_VERSION);
      return 0;
    }

    const command = parsed.positionals[0];
    if (!command || command === "help" || parsed.booleans.has("help")) {
      io.stdout(formatHelp());
      return 0;
    }

    for (const [name, allowed] of Object.entries(ENUM_FLAGS)) {
      for (const value of getFlags(parsed, name)) {
        if (!allowed.includes(value)) {
          throw new Error(`Flag "--${name}" must be one of ${allowed.join("|")}, got "${value}".`);
        }
      }
    }

    if (
      (command === "install-plugin" ||
        command === "uninstall-plugin" ||
        command === "doctor" ||
        command === "usage") &&
      parsed.positionals.length > 1
    ) {
      const usageHint =
        command === "doctor"
          ? "agy-mg doctor [--target <dir>] [--probe]"
          : command === "usage"
            ? "agy-mg usage [--since <days>] [--limit <n>]"
            : `agy-mg ${command} [--target <dir>]`;
      throw new Error(`Unexpected positional argument "${parsed.positionals[1]}". Usage: ${usageHint}`);
    }

    const dataDir = resolveDataDir(
      getFlag(parsed, "data-dir") ?? getFlag(parsed, "data_dir"),
    );

    switch (command) {
      case "models":
        return await handleModels(parsed, dataDir, asJson, io);
      case "magpie":
        return await handleMagpie(parsed, dataDir, asJson, io);
      case "run":
        return await handleRun(parsed, dataDir, asJson, io);
      case "ask":
        return await handleAsk(parsed, dataDir, asJson, io);
      case "decide":
        return await handleDecide(parsed, dataDir, asJson, io);
      case "runs":
        return await handleRuns(parsed, dataDir, asJson, io);
      case "doctor":
        return await handleDoctor(parsed, dataDir, asJson, io);
      case "usage":
        return await handleUsage(parsed, dataDir, asJson, io);
      case "install-plugin":
        return await handleInstallPlugin(parsed, asJson, io);
      case "uninstall-plugin":
        return await handleUninstallPlugin(parsed, asJson, io);
      default:
        io.stderr(
          `Unknown command "${command}". Run "agy-mg --help" for usage.\n`,
        );
        return 1;
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${redactSecretText(msg)}\n`);
    return 1;
  }
}

function isMainEntrypoint(): boolean {
  if (process.env.VITEST === "true" || !process.argv[1]) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const entryPath = path.resolve(process.argv[1]);
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  }
}

if (isMainEntrypoint()) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
