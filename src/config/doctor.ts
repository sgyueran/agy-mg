import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { testModelConnection } from "../protocols/index.js";
import type {
  AgyMgConfig,
  DoctorCheckItem,
  DoctorReport,
  ModelProfile,
} from "../types.js";
import {
  SENSITIVE_HEADER_KEY_RE,
  isNativeAntigravityModel,
  loadConfig,
  parseRoleBindingTarget,
  redactSecretText,
  resolveApiKey,
  resolveDataDir,
  resolveHeaders,
} from "./store.js";

const ENV_VAR_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const REQUIRED_PLUGIN_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "hooks/pre-invocation.mjs",
  "dist/mcp-server.mjs",
  "dist/cli.mjs",
  "dist/ui/app.html",
] as const;

export interface RunDoctorOptions {
  dataDir?: string;
  pluginDir?: string;
  probeNetwork?: boolean;
  env?: NodeJS.ProcessEnv;
}

function getHomeDir(env?: NodeJS.ProcessEnv): string {
  if (env) {
    const custom = env.HOME?.trim() || env.USERPROFILE?.trim();
    if (custom) return path.resolve(custom);
  }
  return os.homedir();
}

function resolveDoctorDataDir(options: RunDoctorOptions, homeDir: string): string {
  if (options.dataDir && options.dataDir.trim().length > 0) {
    return path.resolve(options.dataDir.trim());
  }
  if (options.env) {
    const envDir = options.env.AGY_MG_DATA_DIR?.trim();
    if (envDir) return path.resolve(envDir);
    return path.join(homeDir, ".gemini", "config", "agy-mg");
  }
  return resolveDataDir();
}

function resolveDoctorPluginDir(options: RunDoctorOptions, homeDir: string): string {
  if (options.pluginDir && options.pluginDir.trim().length > 0) {
    return path.resolve(options.pluginDir.trim());
  }
  return path.join(homeDir, ".gemini", "config", "plugins", "agy-mg");
}

async function detectExpectedPackageVersion(): Promise<string | undefined> {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(selfDir, "..", "..", "plugin", "plugin.json"),
    path.resolve(selfDir, "..", "..", "package.json"),
    path.resolve(selfDir, "..", "plugin.json"),
    path.resolve(selfDir, "..", "package.json"),
  ];
  for (const candidate of candidates) {
    try {
      const raw = await fs.readFile(candidate, "utf8");
      const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
      if (
        typeof parsed.version === "string" &&
        parsed.version.trim() &&
        (parsed.name === "agy-mg" || candidate.endsWith("plugin.json"))
      ) {
        return parsed.version.trim();
      }
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

function collectEnvRefs(text: string): string[] {
  const vars: string[] = [];
  for (const match of text.matchAll(ENV_VAR_REF_RE)) {
    const name = match[1];
    if (name && !vars.includes(name)) {
      vars.push(name);
    }
  }
  return vars;
}

function collectConfigSecrets(
  config: AgyMgConfig | undefined,
  env: NodeJS.ProcessEnv,
): string[] {
  const secrets: string[] = [];
  if (!config) return secrets;
  for (const profile of Object.values(config.models)) {
    const resolvedKey = resolveApiKey(profile, env);
    if (resolvedKey) secrets.push(resolvedKey);
    if (profile.apiKey && !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(profile.apiKey.trim())) {
      secrets.push(profile.apiKey.trim());
    }
    const resolvedHeaders = resolveHeaders(profile.headers, env);
    for (const [k, v] of Object.entries(resolvedHeaders)) {
      if (SENSITIVE_HEADER_KEY_RE.test(k) && v.trim()) {
        secrets.push(v.trim());
      }
    }
  }
  return secrets;
}

async function readJsonFileSafe(
  filePath: string,
): Promise<{ exists: boolean; data?: unknown; error?: string }> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return { exists: true, data: JSON.parse(raw) as unknown };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { exists: false };
    }
    return {
      exists: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function extractModelFingerprint(rawData: unknown): {
  aliases: string[];
  signature: string;
} {
  if (!rawData || typeof rawData !== "object") {
    return { aliases: [], signature: "" };
  }
  const models = (rawData as { models?: unknown }).models;
  if (!models || typeof models !== "object" || Array.isArray(models)) {
    return { aliases: [], signature: "{}" };
  }
  const rec = models as Record<string, Record<string, unknown>>;
  const aliases = Object.keys(rec).sort();
  const normalized = aliases.map((alias) => {
    const m = rec[alias] ?? {};
    return [alias, m.protocol ?? "", m.engine ?? "", m.baseUrl ?? "", m.modelId ?? ""];
  });
  return {
    aliases,
    signature: JSON.stringify(normalized),
  };
}

async function checkNodeVersion(): Promise<DoctorCheckItem> {
  const version = process.versions.node;
  const major = Number.parseInt(version.split(".")[0] ?? "0", 10);
  if (Number.isFinite(major) && major >= 20) {
    return {
      id: "node-version",
      label: "Node.js 运行环境",
      status: "pass",
      detail: `Node.js v${version} (>= 20 required).`,
    };
  }
  return {
    id: "node-version",
    label: "Node.js 运行环境",
    status: "fail",
    detail: `Node.js v${version} is older than required >= 20.`,
    fixHint: "Install or switch to Node.js 20 LTS or newer.",
  };
}

async function checkPluginInstall(pluginDir: string): Promise<DoctorCheckItem> {
  const missing: string[] = [];
  for (const rel of REQUIRED_PLUGIN_FILES) {
    const full = path.join(pluginDir, rel);
    try {
      const st = await fs.stat(full);
      if (!st.isFile() || st.size === 0) {
        missing.push(rel);
      }
    } catch {
      missing.push(rel);
    }
  }

  if (missing.length > 0) {
    return {
      id: "plugin-install",
      label: "插件安装完整性",
      status: "fail",
      detail: `Missing or empty plugin files in ${pluginDir}: ${missing.join(", ")}.`,
      fixHint: "Run `npm run build && npm run install:plugin` (or `agy-mg install-plugin`).",
    };
  }

  const manifestRead = await readJsonFileSafe(path.join(pluginDir, "plugin.json"));
  if (manifestRead.error || !manifestRead.data || typeof manifestRead.data !== "object") {
    return {
      id: "plugin-install",
      label: "插件安装完整性",
      status: "fail",
      detail: `Invalid plugin.json in ${pluginDir}: ${manifestRead.error ?? "not a JSON object"}.`,
      fixHint: "Reinstall the plugin via `npm run build && npm run install:plugin`.",
    };
  }

  const manifest = manifestRead.data as { name?: unknown; version?: unknown };
  if (manifest.name !== "agy-mg") {
    return {
      id: "plugin-install",
      label: "插件安装完整性",
      status: "fail",
      detail: `plugin.json in ${pluginDir} has unexpected name "${String(manifest.name)}".`,
      fixHint: "Verify `--target` plugin directory and reinstall `agy-mg`.",
    };
  }

  const installedVersion =
    typeof manifest.version === "string" ? manifest.version.trim() : undefined;
  const expectedVersion = await detectExpectedPackageVersion();
  if (installedVersion && expectedVersion && installedVersion !== expectedVersion) {
    return {
      id: "plugin-install",
      label: "插件安装完整性",
      status: "warn",
      detail: `Installed plugin version v${installedVersion} in ${pluginDir} differs from current package v${expectedVersion}.`,
      fixHint: "Run `npm run build && npm run install:plugin` to synchronize installed files.",
    };
  }

  return {
    id: "plugin-install",
    label: "插件安装完整性",
    status: "pass",
    detail: `All ${REQUIRED_PLUGIN_FILES.length} required plugin files verified in ${pluginDir}${
      installedVersion ? ` (v${installedVersion})` : ""
    }.`,
  };
}

async function checkDataDirAndDualConfig(
  dataDir: string,
  homeDir: string,
  activeRawRead: { exists: boolean; data?: unknown; error?: string },
): Promise<DoctorCheckItem> {
  const activeConfigPath = path.join(dataDir, "config.json");
  if (activeRawRead.error) {
    return {
      id: "data-dir",
      label: "配置目录与双配置检查",
      status: "fail",
      detail: `Active config at ${activeConfigPath} could not be parsed: ${redactSecretText(activeRawRead.error)}.`,
      fixHint: `Inspect and repair valid JSON syntax in ${activeConfigPath}.`,
    };
  }

  const pluginDataConfig = path.join(
    homeDir,
    ".gemini",
    "antigravity",
    "plugin_data",
    "agy-mg",
    "config.json",
  );
  const cliDefaultConfig = path.join(homeDir, ".gemini", "config", "agy-mg", "config.json");

  const [pluginDataRead, cliDefaultRead] = await Promise.all([
    readJsonFileSafe(pluginDataConfig),
    readJsonFileSafe(cliDefaultConfig),
  ]);

  if (pluginDataRead.exists && cliDefaultRead.exists) {
    const fpA = extractModelFingerprint(pluginDataRead.data);
    const fpB = extractModelFingerprint(cliDefaultRead.data);
    if (pluginDataRead.error || cliDefaultRead.error || fpA.signature !== fpB.signature) {
      return {
        id: "data-dir",
        label: "配置目录与双配置检查",
        status: "warn",
        detail: `Active dataDir is ${dataDir}, but BOTH ${pluginDataConfig} (${fpA.aliases.length} models: ${fpA.aliases.join(", ") || "none"}) and ${cliDefaultConfig} (${fpB.aliases.length} models: ${fpB.aliases.join(", ") || "none"}) exist with different models.`,
        fixHint:
          "Set AGY_MG_DATA_DIR to a single shared directory or synchronize both config.json files so CLI and Antigravity MCP stay consistent.",
      };
    }
  }

  return {
    id: "data-dir",
    label: "配置目录与双配置检查",
    status: "pass",
    detail: activeRawRead.exists
      ? `Active config loaded from ${activeConfigPath}.`
      : `Active dataDir is ${dataDir} (no config.json created yet).`,
  };
}

function checkModelsAndEnv(
  config: AgyMgConfig | undefined,
  env: NodeJS.ProcessEnv,
): DoctorCheckItem {
  if (!config) {
    return {
      id: "models-env",
      label: "模型配置与环境变量",
      status: "fail",
      detail: "Unable to inspect models because config.json failed to load.",
      fixHint: "Fix config.json first and re-run doctor.",
    };
  }

  const entries = Object.values(config.models);
  if (entries.length === 0) {
    return {
      id: "models-env",
      label: "模型配置与环境变量",
      status: "warn",
      detail: "0 models configured.",
      fixHint: "Add a model in the agy-mg UI panel, run `agy-mg models add`, or import from Magpie.",
    };
  }

  const missingRefs: string[] = [];
  const missingVarNames = new Set<string>();

  for (const profile of entries) {
    if (profile.apiKey) {
      for (const varName of collectEnvRefs(profile.apiKey)) {
        if (!env[varName]?.trim()) {
          missingRefs.push(`${profile.name}:apiKey(\${${varName}})`);
          missingVarNames.add(varName);
        }
      }
    }
    if (profile.headers) {
      for (const [headerName, headerVal] of Object.entries(profile.headers)) {
        if (typeof headerVal !== "string") continue;
        for (const varName of collectEnvRefs(headerVal)) {
          if (!env[varName]?.trim()) {
            missingRefs.push(`${profile.name}:header[${headerName}](\${${varName}})`);
            missingVarNames.add(varName);
          }
        }
      }
    }
    if (profile.cliBridge?.env) {
      for (const [envKey, envVal] of Object.entries(profile.cliBridge.env)) {
        if (typeof envVal !== "string") continue;
        for (const varName of collectEnvRefs(envVal)) {
          if (!env[varName]?.trim()) {
            missingRefs.push(`${profile.name}:cliEnv[${envKey}](\${${varName}})`);
            missingVarNames.add(varName);
          }
        }
      }
    }
  }

  if (missingRefs.length > 0) {
    return {
      id: "models-env",
      label: "模型配置与环境变量",
      status: "warn",
      detail: `${entries.length} model(s) configured, but ${missingRefs.length} unresolved env placeholder(s): ${missingRefs.join(", ")}.`,
      fixHint: `Export missing environment variable(s): ${Array.from(missingVarNames).join(", ")}.`,
    };
  }

  return {
    id: "models-env",
    label: "模型配置与环境变量",
    status: "pass",
    detail: `${entries.length} model(s) configured; all referenced \${ENV_VAR} placeholders resolved.`,
  };
}

function checkRoleBindings(
  config: AgyMgConfig | undefined,
  activeRawData: unknown,
): DoctorCheckItem {
  if (!config) {
    return {
      id: "role-bindings",
      label: "OMP 职能槽位绑定",
      status: "fail",
      detail: "Unable to validate roleBindings because config.json failed to load.",
    };
  }

  const rawBindings =
    activeRawData &&
    typeof activeRawData === "object" &&
    (activeRawData as { roleBindings?: unknown }).roleBindings &&
    typeof (activeRawData as { roleBindings?: unknown }).roleBindings === "object" &&
    !Array.isArray((activeRawData as { roleBindings?: unknown }).roleBindings)
      ? ((activeRawData as { roleBindings: Record<string, unknown> }).roleBindings)
      : (config.roleBindings ?? {});

  const entries = Object.entries(rawBindings);
  if (entries.length === 0) {
    return {
      id: "role-bindings",
      label: "OMP 职能槽位绑定",
      status: "pass",
      detail: "No explicit roleBindings configured (defaults/semantic routing will be used).",
    };
  }

  const invalid: string[] = [];
  for (const [role, rawTarget] of entries) {
    if (typeof rawTarget !== "string" || !rawTarget.trim()) {
      invalid.push(`${role}=<empty>`);
      continue;
    }
    const trimmed = rawTarget.trim();
    // Exact alias match first (supports colon aliases like "ollama:low")
    if (!trimmed.startsWith("native:") && trimmed in config.models) {
      continue;
    }
    const parsed = parseRoleBindingTarget(trimmed);
    if (!parsed.base) {
      invalid.push(`${role}->${trimmed}`);
      continue;
    }
    if (parsed.isNative) {
      if (!isNativeAntigravityModel(parsed.base)) {
        invalid.push(`${role}->${trimmed} (unknown native model)`);
      }
    } else if (!(parsed.base in config.models)) {
      invalid.push(`${role}->${trimmed} (missing model alias "${parsed.base}")`);
    }
  }

  if (invalid.length > 0) {
    return {
      id: "role-bindings",
      label: "OMP 职能槽位绑定",
      status: "warn",
      detail: `${invalid.length} invalid role binding(s) out of ${entries.length}: ${invalid.join("; ")}.`,
      fixHint: "Rebind or clear stale roleBindings in the agy-mg UI panel or config.json.",
    };
  }

  return {
    id: "role-bindings",
    label: "OMP 职能槽位绑定",
    status: "pass",
    detail: `All ${entries.length} role binding(s) resolve to valid configured aliases or native models.`,
  };
}

async function checkNetworkProbes(
  config: AgyMgConfig | undefined,
  env: NodeJS.ProcessEnv,
  secrets: string[],
): Promise<DoctorCheckItem> {
  if (!config) {
    return {
      id: "network-probe",
      label: "模型在线连通性探测",
      status: "fail",
      detail: "Skipped network probe because config.json failed to load.",
    };
  }

  const profiles = Object.values(config.models);
  if (profiles.length === 0) {
    return {
      id: "network-probe",
      label: "模型在线连通性探测",
      status: "warn",
      detail: "No configured models to probe.",
    };
  }

  const concurrency = Math.min(4, profiles.length);
  const results: Array<{
    profile: ModelProfile;
    ok: boolean;
    latencyMs: number;
    error?: string;
  }> = new Array(profiles.length);

  let nextIdx = 0;
  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= profiles.length) return;
      const profile = profiles[idx]!;
      const apiKey = resolveApiKey(profile, env);
      const probeRes = await testModelConnection(profile, apiKey);
      results[idx] = {
        profile,
        ok: probeRes.ok,
        latencyMs: probeRes.latencyMs,
        error: probeRes.error ?? (probeRes.ok ? undefined : probeRes.message),
      };
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const passed = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);

  if (failed.length > 0) {
    const failedSummary = failed
      .map((r) => `${r.profile.name}: ${redactSecretText(r.error ?? "failed", secrets)}`)
      .join("; ");
    return {
      id: "network-probe",
      label: "模型在线连通性探测",
      status: "fail",
      detail: `${passed.length}/${results.length} models reachable. Failures: ${failedSummary}`,
      fixHint: "Verify API keys, base URLs, CLI executables, and upstream service availability.",
    };
  }

  const maxLatency = Math.max(...results.map((r) => r.latencyMs));
  return {
    id: "network-probe",
    label: "模型在线连通性探测",
    status: "pass",
    detail: `All ${passed.length}/${results.length} configured model(s) reachable (max ${maxLatency}ms).`,
  };
}

/**
 * Runs environment, installation, config, env-var, role-binding, and optional network checks.
 * Always redacts API keys and sensitive header values from every reported string.
 */
export async function runDoctor(
  options: RunDoctorOptions = {},
): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const homeDir = getHomeDir(env);
  const dataDir = resolveDoctorDataDir(options, homeDir);
  const pluginDir = resolveDoctorPluginDir(options, homeDir);
  const activeConfigPath = path.join(dataDir, "config.json");

  const activeRawRead = await readJsonFileSafe(activeConfigPath);
  let loadedConfig: AgyMgConfig | undefined;
  if (!activeRawRead.error) {
    try {
      loadedConfig = await loadConfig(dataDir);
    } catch {
      loadedConfig = undefined;
    }
  }
  const secrets = collectConfigSecrets(loadedConfig, env);

  const checks: DoctorCheckItem[] = [
    await checkNodeVersion(),
    await checkPluginInstall(pluginDir),
    await checkDataDirAndDualConfig(dataDir, homeDir, activeRawRead),
    checkModelsAndEnv(loadedConfig, env),
    checkRoleBindings(loadedConfig, activeRawRead.data),
  ];

  if (options.probeNetwork) {
    checks.push(await checkNetworkProbes(loadedConfig, env, secrets));
  }

  const redactedChecks: DoctorCheckItem[] = checks.map((c) => ({
    ...c,
    detail: redactSecretText(c.detail, secrets),
    ...(c.fixHint ? { fixHint: redactSecretText(c.fixHint, secrets) } : {}),
  }));

  return {
    ok: redactedChecks.every((c) => c.status !== "fail"),
    checkedAt: new Date().toISOString(),
    nodeVersion: `v${process.versions.node}`,
    dataDir,
    pluginDir,
    checks: redactedChecks,
  };
}
