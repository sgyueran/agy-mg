import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AgyMgConfig,
  MaskedAgyMgConfig,
  MaskedModelProfile,
  ModelProfile,
  ProtocolType,
  ReasoningEffort,
} from "../types.js";

const ENV_VAR_EXACT_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const ENV_VAR_INLINE_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const AUTH_SCHEME_ENV_RE =
  /^(Bearer|Basic|Token)\s+\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/i;
const AUTH_SCHEME_LITERAL_RE = /^(Bearer|Basic|Token)\s+(.+)$/i;
const VALID_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
export const SENSITIVE_HEADER_KEY_RE = /auth|key|token|secret|cookie/i;
export const SENSITIVE_ENV_KEY_RE = /key|token|secret|auth|password|cookie/i;

export function resolveDataDir(dataDir?: string): string {
  if (dataDir && dataDir.trim().length > 0) {
    return path.resolve(dataDir.trim());
  }
  const envDir = process.env.AGY_MG_DATA_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  return path.join(os.homedir(), ".gemini", "config", "agy-mg");
}

export function getConfigPath(dataDir?: string): string {
  return path.join(resolveDataDir(dataDir), "config.json");
}

export function createEmptyConfig(): AgyMgConfig {
  return {
    version: 1,
    models: {},
  };
}

export function validateModelAlias(name: string): void {
  if (!name || !VALID_ALIAS_RE.test(name)) {
    throw new Error(
      `Invalid model alias "${name}". Use 1-64 characters starting with alphanumeric and containing only A-Z, a-z, 0-9, ., _, :, /, -.`,
    );
  }
}

export function extractEnvVarName(value?: string): string | undefined {
  if (!value) return undefined;
  const match = ENV_VAR_EXACT_RE.exec(value.trim());
  return match ? match[1] : undefined;
}

export function expandEnvString(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return value.replace(ENV_VAR_INLINE_RE, (_full, varName: string) => {
    const resolved = env[varName];
    return resolved !== undefined ? resolved : "";
  });
}

/**
 * Resolves a model profile's API key at runtime ONLY.
 * Never write the returned secret back to config.json.
 */
export function resolveApiKey(
  profile: Pick<ModelProfile, "apiKey">,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw = profile.apiKey?.trim();
  if (!raw) return undefined;
  const expanded = expandEnvString(raw, env).trim();
  return expanded.length > 0 ? expanded : undefined;
}

/**
 * Resolves `${ENV_VAR}` placeholders in custom headers at runtime ONLY.
 */
export function resolveHeaders(
  headers?: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  if (!headers) return {};
  const result: Record<string, string> = {};
  for (const [key, val] of Object.entries(headers)) {
    if (typeof val === "string") {
      result[key] = expandEnvString(val, env);
    }
  }
  return result;
}

/**
 * Masks a raw API key for safe display in UI, CLI, or MCP tool responses.
 * Preserves `${ENV_VAR}` references (which are not secrets) and redacts literal keys.
 */
export function maskSecret(secret?: string): string {
  const raw = secret?.trim();
  if (!raw) return "";
  if (ENV_VAR_EXACT_RE.test(raw)) {
    return raw;
  }
  if (raw.length <= 8) {
    return "****";
  }
  return `${raw.slice(0, 4)}...${raw.slice(-4)}`;
}

/**
 * Masks a sensitive header or env value while preserving pure `${ENV_VAR}`
 * references (including scheme-prefixed forms like `Bearer ${ENV_VAR}`).
 */
export function maskSensitiveValue(value?: string): string {
  const raw = value?.trim();
  if (!raw) return "";
  if (ENV_VAR_EXACT_RE.test(raw) || AUTH_SCHEME_ENV_RE.test(raw)) {
    return raw;
  }
  const schemeMatch = AUTH_SCHEME_LITERAL_RE.exec(raw);
  if (schemeMatch) {
    return `${schemeMatch[1]} ${maskSecret(schemeMatch[2])}`;
  }
  return maskSecret(raw);
}

/**
 * Detects whether a user-supplied apiKey or sensitive header/env value is
 * actually a masked placeholder echoed back by a UI form during a partial edit.
 */
export function isMaskedPlaceholder(value?: string): boolean {
  if (!value) return false;
  let trimmed = value.trim();
  const schemeMatch = AUTH_SCHEME_LITERAL_RE.exec(trimmed);
  if (schemeMatch) {
    trimmed = schemeMatch[2].trim();
  }
  if (trimmed === "****" || trimmed === "***" || trimmed === "••••••••") {
    return true;
  }
  return /^[A-Za-z0-9._~+/=-]{3,6}\.\.\.[A-Za-z0-9._~+/=-]{3,6}$/.test(trimmed);
}

/**
 * Redacts known secret values and common auth header patterns from error text.
 */
export function redactSecretText(
  text: string,
  secrets: Array<string | undefined> = [],
): string {
  let out = text;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]");
  out = out.replace(
    /((?:x-api-key|x-goog-api-key|api[_-]?key|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    "$1[REDACTED]",
  );
  return out;
}

function maskRecordSecrets(
  record: Record<string, string> | undefined,
  keyPattern: RegExp,
): Record<string, string> | undefined {
  if (!record) return undefined;
  const masked: Record<string, string> = {};
  for (const [key, val] of Object.entries(record)) {
    if (typeof val !== "string") continue;
    masked[key] = keyPattern.test(key) ? maskSensitiveValue(val) : val;
  }
  return masked;
}

export function maskModelProfile(
  profile: ModelProfile,
  env: NodeJS.ProcessEnv = process.env,
): MaskedModelProfile {
  const { apiKey, headers, cliBridge, ...rest } = profile;
  const envVar = extractEnvVarName(apiKey);
  const resolved = resolveApiKey(profile, env);
  return {
    ...rest,
    supportedThinkingLevels:
      profile.supportedThinkingLevels !== undefined
        ? profile.supportedThinkingLevels
        : inferSupportedThinkingLevels(profile.modelId, profile.protocol),
    ...(headers !== undefined
      ? { headers: maskRecordSecrets(headers, SENSITIVE_HEADER_KEY_RE) }
      : {}),
    ...(cliBridge !== undefined
      ? {
          cliBridge: {
            ...cliBridge,
            ...(cliBridge.env !== undefined
              ? { env: maskRecordSecrets(cliBridge.env, SENSITIVE_ENV_KEY_RE) }
              : {}),
          },
        }
      : {}),
    apiKeyMasked: maskSecret(apiKey),
    hasApiKey: Boolean(apiKey && apiKey.trim().length > 0),
    apiKeyEnvVar: envVar,
    apiKeyResolved: Boolean(resolved && resolved.length > 0),
  };
}

export function maskConfig(
  config: AgyMgConfig,
  env: NodeJS.ProcessEnv = process.env,
): MaskedAgyMgConfig {
  const maskedModels: Record<string, MaskedModelProfile> = {};
  for (const [alias, profile] of Object.entries(config.models)) {
    maskedModels[alias] = maskModelProfile(profile, env);
  }
  return {
    version: 1,
    defaultModel: config.defaultModel,
    enhanceNativeSwarm: Boolean(config.enhanceNativeSwarm),
    roleBindings: config.roleBindings ? { ...config.roleBindings } : {},
    models: maskedModels,
  };
}

function normalizeConfig(raw: unknown): AgyMgConfig {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid agy-mg config.json: expected a JSON object.");
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== undefined && record.version !== 1) {
    throw new Error(`Unsupported agy-mg config version: ${String(record.version)}`);
  }
  const modelsInput =
    record.models && typeof record.models === "object" && !Array.isArray(record.models)
      ? (record.models as Record<string, ModelProfile>)
      : {};
  const models: Record<string, ModelProfile> = {};
  for (const [alias, value] of Object.entries(modelsInput)) {
    if (value && typeof value === "object") {
      models[alias] = {
        ...value,
        name: value.name || alias,
      };
    }
  }
  const defaultModel =
    typeof record.defaultModel === "string" && record.defaultModel in models
      ? record.defaultModel
      : undefined;

  const roleBindings: Record<string, string> = {};
  if (
    record.roleBindings &&
    typeof record.roleBindings === "object" &&
    !Array.isArray(record.roleBindings)
  ) {
    for (const [role, target] of Object.entries(
      record.roleBindings as Record<string, unknown>,
    )) {
      const roleKey = role.trim();
      if (roleKey && typeof target === "string") {
        const parsedTarget = resolveRoleBindingTarget(target, models);
        if (
          parsedTarget.base &&
          (parsedTarget.isNative
            ? isNativeAntigravityModel(parsedTarget.base)
            : parsedTarget.base in models)
        ) {
          roleBindings[roleKey] = formatRoleBindingTarget(
            parsedTarget.base,
            parsedTarget.thinkingLevel,
          );
        }
      }
    }
  }

  return {
    version: 1,
    defaultModel,
    enhanceNativeSwarm: Boolean(record.enhanceNativeSwarm),
    ...(Object.keys(roleBindings).length > 0 ? { roleBindings } : {}),
    models,
  };
}

export async function updateSettings(
  dataDir: string | undefined,
  patch: {
    enhanceNativeSwarm?: boolean;
    roleBindings?: Record<string, string | null>;
  },
): Promise<AgyMgConfig> {
  const configPath = getConfigPath(dataDir);
  return withConfigLock(configPath, async () => {
    const config = await loadConfig(dataDir);
    const nextBindings: Record<string, string> = { ...(config.roleBindings ?? {}) };
    if (patch.roleBindings) {
      for (const [role, alias] of Object.entries(patch.roleBindings)) {
        const roleKey = role.trim();
        if (!roleKey) continue;
        if (alias === null || alias.trim() === "") {
          delete nextBindings[roleKey];
        } else {
          const parsedTarget = resolveRoleBindingTarget(alias, config.models);
          if (!parsedTarget.base) {
            delete nextBindings[roleKey];
            continue;
          }
          if (parsedTarget.isNative) {
            if (!isNativeAntigravityModel(parsedTarget.base)) {
              throw new Error(
                `Cannot bind role "${roleKey}" to unknown Antigravity native model "${parsedTarget.base}".`,
              );
            }
            if (parsedTarget.thinkingLevel) {
              const spec = NATIVE_ANTIGRAVITY_MODELS.find((m) => m.id === parsedTarget.base);
              const allowed = spec?.supportedThinking ?? ["low", "medium", "high", "xhigh"];
              if (!allowed.includes(parsedTarget.thinkingLevel)) {
                throw new Error(
                  `Native model "${spec?.label ?? parsedTarget.base}" only supports thinking levels: ${allowed.join(", ")}.`,
                );
              }
            }
          } else if (!(parsedTarget.base in config.models)) {
            throw new Error(
              `Cannot bind role "${roleKey}" to unknown model alias "${parsedTarget.base}".`,
            );
          } else if (parsedTarget.thinkingLevel) {
            const model = config.models[parsedTarget.base]!;
            const allowed = getEffectiveSupportedThinkingLevels(model);
            if (allowed.length === 0) {
              throw new Error(
                `Model "${parsedTarget.base}" (${model.modelId}) does not support thinking effort adjustment.`,
              );
            }
            if (!allowed.includes(parsedTarget.thinkingLevel)) {
              throw new Error(
                `Model "${parsedTarget.base}" (${model.modelId}) only supports thinking levels: ${allowed.join(", ")}.`,
              );
            }
          }
          nextBindings[roleKey] = formatRoleBindingTarget(
            parsedTarget.base,
            parsedTarget.thinkingLevel,
          );
        }
      }
    }
    const next: AgyMgConfig = {
      ...config,
      ...(patch.enhanceNativeSwarm !== undefined
        ? { enhanceNativeSwarm: Boolean(patch.enhanceNativeSwarm) }
        : {}),
      roleBindings: nextBindings,
    };
    await saveConfigUnlocked(next, dataDir);
    return next;
  });
}

const configWriteQueues = new Map<string, Promise<unknown>>();

function withConfigLock<T>(configPath: string, fn: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? configPath.toLowerCase() : configPath;
  const prev = configWriteQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => {
      if (configWriteQueues.get(key) === tail) {
        configWriteQueues.delete(key);
      }
    },
    () => {
      if (configWriteQueues.get(key) === tail) {
        configWriteQueues.delete(key);
      }
    },
  );
  configWriteQueues.set(key, tail);
  return next;
}

const RENAME_RETRY_BACKOFF_MS = [25, 60, 120] as const;

export async function loadConfig(dataDir?: string): Promise<AgyMgConfig> {
  const configPath = getConfigPath(dataDir);
  try {
    const content = await fs.readFile(configPath, "utf8");
    const parsed = JSON.parse(content) as unknown;
    return normalizeConfig(parsed);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return createEmptyConfig();
    }
    if (err instanceof SyntaxError) {
      throw new Error(`Failed to parse ${configPath}: ${err.message}`);
    }
    throw err;
  }
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const suffix = `${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = `${filePath}.${suffix}`;
  await fs.writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });

  for (let attempt = 0; attempt <= RENAME_RETRY_BACKOFF_MS.length; attempt++) {
    try {
      await fs.rename(tmpPath, filePath);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EPERM" || code === "EEXIST" || code === "EACCES") {
        if (attempt < RENAME_RETRY_BACKOFF_MS.length) {
          await new Promise((resolve) =>
            setTimeout(resolve, RENAME_RETRY_BACKOFF_MS[attempt]),
          );
          continue;
        }
        // Windows fallback when destination stays locked or rename cannot overwrite
        await fs.copyFile(tmpPath, filePath);
        await fs.unlink(tmpPath).catch(() => undefined);
        return;
      }
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }
}

async function saveConfigUnlocked(
  config: AgyMgConfig,
  dataDir?: string,
): Promise<string> {
  const normalized = normalizeConfig(config);
  const configPath = getConfigPath(dataDir);
  const serialized = `${JSON.stringify(normalized, null, 2)}\n`;
  await atomicWriteFile(configPath, serialized);
  return configPath;
}

export async function saveConfig(
  config: AgyMgConfig,
  dataDir?: string,
): Promise<string> {
  const configPath = getConfigPath(dataDir);
  return withConfigLock(configPath, () => saveConfigUnlocked(config, dataDir));
}

export const MODEL_ROLE_IDS = [
  "default",
  "slow",
  "plan",
  "smol",
  "tiny",
  "task",
  "advisor",
  "commit",
  "vision",
  "designer",
  "web",
  "memory",
] as const;

export type ModelRoleId = (typeof MODEL_ROLE_IDS)[number];

const MODEL_ROLE_SET = new Set<string>(MODEL_ROLE_IDS);

const THINKING_EFFORT_SET = new Set<string>([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export interface NativeAntigravityModelSpec {
  id: string;
  label: string;
  /** Exact base model slug used in Antigravity Swarm (e.g. "gemini-4-neon") */
  swarmModelBase?: string;
  /** Default thinking suffix when none is specified */
  defaultThinking?: ReasoningEffort;
  /** Supported thinking levels for Antigravity native execution */
  supportedThinking?: ReasoningEffort[];
  subagentModel: "inherit" | "pro" | "flash" | "flash_lite";
  description: string;
}

export const NATIVE_ANTIGRAVITY_MODELS: NativeAntigravityModelSpec[] = [
  {
    id: "native:inherit",
    label: "当前主模型",
    supportedThinking: ["low", "medium", "high", "xhigh"],
    subagentModel: "inherit",
    description: "沿用当前 Antigravity 主对话模型（low / medium / high / extra high）",
  },
  {
    id: "native:gemini-4-neon",
    label: "Gemini 4 Neon",
    swarmModelBase: "gemini-4-neon",
    defaultThinking: "high",
    supportedThinking: ["low", "medium", "high", "xhigh"],
    subagentModel: "pro",
    description: "Antigravity 自带 Gemini 4 Neon（支持 low / medium / high / extra high）",
  },
  {
    id: "native:gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    swarmModelBase: "gemini-4-hydrogen",
    defaultThinking: "high",
    supportedThinking: ["low", "medium", "high", "xhigh"],
    subagentModel: "pro",
    description: "Antigravity 自带 Gemini 4 Hydrogen（支持 low / medium / high / extra high）",
  },
  {
    id: "native:gemini-4-carbon",
    label: "Gemini 4 Carbon",
    swarmModelBase: "gemini-4-carbon",
    defaultThinking: "medium",
    supportedThinking: ["low", "medium", "high"],
    subagentModel: "flash",
    description: "Antigravity 自带 Gemini 4 Carbon（支持 low / medium / high）",
  },
  {
    id: "native:gemini-4-argon",
    label: "Gemini 4 Argon",
    swarmModelBase: "gemini-4-argon",
    defaultThinking: "medium",
    supportedThinking: ["low", "medium", "high"],
    subagentModel: "flash",
    description: "Antigravity 自带 Gemini 4 Argon（支持 low / medium / high）",
  },
  {
    id: "native:gemini-3.8-flash",
    label: "Gemini 3.8 Flash",
    swarmModelBase: "gemini-3.8-flash",
    defaultThinking: "medium",
    supportedThinking: ["low", "medium", "high"],
    subagentModel: "flash_lite",
    description: "Antigravity 自带 Gemini 3.8 Flash（高速轻量，支持 low / medium / high）",
  },
  {
    id: "native:claude-opus-5-5",
    label: "Claude Opus 5.5",
    swarmModelBase: "claude-opus-5-5",
    defaultThinking: "high",
    supportedThinking: ["low", "medium", "high"],
    subagentModel: "pro",
    description: "Antigravity 自带 Claude Opus 5.5（支持 low / medium / high）",
  },
  {
    id: "native:claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    swarmModelBase: "claude-sonnet-5-5",
    defaultThinking: "medium",
    supportedThinking: ["low", "medium", "high"],
    subagentModel: "pro",
    description: "Antigravity 自带 Claude Sonnet 5.5（支持 low / medium / high）",
  },
  {
    id: "native:gpt-oss-120b",
    label: "GPT-OSS 120B",
    swarmModelBase: "gpt-oss-120b",
    defaultThinking: "medium",
    supportedThinking: ["medium"],
    subagentModel: "flash",
    description: "Antigravity 自带 GPT-OSS 120B（仅支持 medium）",
  },
];

const ORDERED_THINKING_LEVELS: ReasoningEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function sanitizeThinkingLevels(levels: unknown): ReasoningEffort[] | undefined {
  if (!Array.isArray(levels)) return undefined;
  const set = new Set<ReasoningEffort>();
  for (const item of levels) {
    if (typeof item === "string") {
      const norm = item.trim().toLowerCase();
      if (norm === "extra high" || norm === "extra_high" || norm === "extra-high") {
        set.add("xhigh");
      } else if (THINKING_EFFORT_SET.has(norm)) {
        set.add(norm as ReasoningEffort);
      }
    }
  }
  return ORDERED_THINKING_LEVELS.filter((lvl) => set.has(lvl));
}

/**
 * Infers supported thinking/reasoning effort bounds for an external model at add/fetch/import time.
 * Respects explicit provider metadata (e.g. OpenRouter `supported_parameters`, Gemini `thinking`)
 * when available, and falls back to accurate model-family lower/upper bounds.
 */
export function inferSupportedThinkingLevels(
  modelId: string,
  protocol?: ProtocolType | string,
  rawMeta?: Record<string, unknown>,
): ReasoningEffort[] {
  if (protocol === "system_one") return [];

  // 1. Check explicit remote catalog metadata when available
  if (rawMeta) {
    const explicit =
      sanitizeThinkingLevels(rawMeta.supported_thinking_levels) ??
      sanitizeThinkingLevels(rawMeta.reasoning_efforts) ??
      sanitizeThinkingLevels(rawMeta.supportedReasoningEfforts);
    if (explicit && explicit.length > 0) return explicit;

    if (rawMeta.thinking === false) return [];

    if (Array.isArray(rawMeta.supported_parameters)) {
      const params = rawMeta.supported_parameters.map((p) => String(p).toLowerCase());
      const hasReasoningParam = params.some((p) =>
        p === "reasoning" || p === "include_reasoning" || p === "reasoning_effort",
      );
      if (params.length > 0 && !hasReasoningParam && rawMeta.thinking !== true) {
        // Provider explicitly lists supported parameters and none of them is reasoning
        return [];
      }
    }
  }

  const id = (modelId ?? "").trim().toLowerCase();
  if (!id) return ["low", "medium", "high"];

  // 2. Magpie routing groups
  if (id.startsWith("group/")) {
    if (/^group\/(fast|compact|router)$/.test(id)) {
      return ["none", "low", "medium"];
    }
    return ["low", "medium", "high", "xhigh"];
  }

  // 3. Google Gemini families
  if (id.includes("gemini")) {
    if (/gemini-4-(neon|hydrogen)/.test(id)) return ["low", "medium", "high", "xhigh"];
    if (/gemini-4-(carbon|argon)|gemini-3\.8-flash|gemini-3|gemini-2\.5-pro/.test(id)) {
      return ["low", "medium", "high"];
    }
    if (/gemini-2\.5-flash/.test(id)) return ["none", "minimal", "low", "medium", "high"];
    if (/gemini-(2\.0|1\.5|1\.0)/.test(id)) return [];
    return ["low", "medium", "high"];
  }

  // 4. Anthropic Claude families
  if (id.includes("claude")) {
    if (/claude-(opus|sonnet)-5/.test(id)) return ["low", "medium", "high"];
    if (/claude-(opus|sonnet)-4[.-]6/.test(id)) return ["low", "medium", "high", "max"];
    if (/claude-(opus|sonnet|haiku)-4|claude-3[.-]7/.test(id)) {
      return ["low", "medium", "high"];
    }
    if (/claude-3[.-]5|claude-3-(haiku|opus|sonnet)/.test(id)) return [];
    return ["low", "medium", "high"];
  }

  // 5. OpenAI GPT-5/6, Codex, o1/o3/o4 families
  if (/gpt-5\.[2-9]|gpt-5-codex|gpt-6|\bcodex\b/.test(id)) {
    return ["none", "minimal", "low", "medium", "high", "xhigh"];
  }
  if (/gpt-5(\b|-mini|-nano)/.test(id)) {
    return ["minimal", "low", "medium", "high"];
  }
  if (/(?:^|\/)(o1|o3|o4)(?:$|[-.])/.test(id)) {
    return ["low", "medium", "high"];
  }
  if (/gpt-4\.1|gpt-4o|gpt-4-turbo|gpt-3\.5/.test(id)) {
    return [];
  }
  if (id.includes("gpt-oss")) {
    return ["low", "medium", "high"];
  }

  // 6. DeepSeek / Qwen / GLM / Kimi / MiniMax / Grok
  if (/deepseek-v4|deepseek-v3\.2|qwen3|glm-4\.[56]|glm-5|kimi-k2\.5|minimax-m2/.test(id)) {
    return ["none", "low", "medium", "high"];
  }
  if (/deepseek-r1|deepseek-reasoner|\bqwq\b|thinking|reasoner/.test(id)) {
    return ["low", "medium", "high"];
  }
  if (/deepseek-(chat|v3\b|v2|coder)/.test(id)) {
    return [];
  }
  if (/grok-3-mini|grok-4/.test(id)) {
    return ["low", "high"];
  }

  // 7. Generic fallback for unknown external models
  return ["low", "medium", "high"];
}

export function getEffectiveSupportedThinkingLevels(
  profile: Pick<ModelProfile, "modelId" | "protocol" | "supportedThinkingLevels">,
): ReasoningEffort[] {
  if (profile.supportedThinkingLevels !== undefined) {
    return sanitizeThinkingLevels(profile.supportedThinkingLevels) ?? [];
  }
  return inferSupportedThinkingLevels(profile.modelId, profile.protocol);
}

const LEGACY_NATIVE_ALIAS_MAP: Record<string, string> = {
  "native:gemini-pro": "native:gemini-4-neon",
  "native:gemini-flash": "native:gemini-4-carbon",
  "native:gemini-flash-lite": "native:gemini-3.8-flash",
};

const NATIVE_MODEL_ID_SET = new Set<string>(NATIVE_ANTIGRAVITY_MODELS.map((m) => m.id));

export function normalizeNativeAntigravityModelId(id: string): string {
  return LEGACY_NATIVE_ALIAS_MAP[id] ?? id;
}

export function isNativeAntigravityModel(id: string): boolean {
  return NATIVE_MODEL_ID_SET.has(normalizeNativeAntigravityModelId(id));
}

export function resolveNativeSwarmModelId(
  spec: NativeAntigravityModelSpec,
  thinkingLevel?: ReasoningEffort,
): string | undefined {
  if (!spec.swarmModelBase) return undefined;
  const supported = spec.supportedThinking ?? [];
  const chosen =
    thinkingLevel && supported.includes(thinkingLevel)
      ? thinkingLevel
      : spec.defaultThinking ?? supported[0];
  return chosen ? `${spec.swarmModelBase}-${chosen}` : spec.swarmModelBase;
}

export interface ParsedRoleBindingTarget {
  raw: string;
  base: string;
  isNative: boolean;
  thinkingLevel?: ReasoningEffort;
}

/**
 * Parses a persisted roleBindings value such as:
 * - `"worker"` -> `{ base: "worker", isNative: false }`
 * - `"worker:high"` -> `{ base: "worker", isNative: false, thinkingLevel: "high" }`
 * - `"native:gemini-pro:xhigh"` -> `{ base: "native:gemini-pro", isNative: true, thinkingLevel: "xhigh" }`
 */
export function parseRoleBindingTarget(raw: string): ParsedRoleBindingTarget {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { raw: trimmed, base: "", isNative: false };
  }
  let base = trimmed;
  let thinkingLevel: ReasoningEffort | undefined;
  const lastColon = base.lastIndexOf(":");
  if (lastColon > 0) {
    const suffix = base.slice(lastColon + 1).toLowerCase();
    if (THINKING_EFFORT_SET.has(suffix)) {
      thinkingLevel = suffix as ReasoningEffort;
      base = base.slice(0, lastColon);
    }
  }
  const normalizedBase = base.startsWith("native:")
    ? normalizeNativeAntigravityModelId(base)
    : base;
  return {
    raw: trimmed,
    base: normalizedBase,
    isNative: normalizedBase.startsWith("native:"),
    thinkingLevel,
  };
}

function resolveRoleBindingTarget(
  raw: string,
  models: Record<string, ModelProfile>,
): ParsedRoleBindingTarget {
  const trimmed = raw.trim();
  if (trimmed && !trimmed.startsWith("native:") && trimmed in models) {
    return {
      raw: trimmed,
      base: trimmed,
      isNative: false,
    };
  }
  return parseRoleBindingTarget(raw);
}

export function formatRoleBindingTarget(
  base: string,
  thinkingLevel?: ReasoningEffort | string,
): string {
  const cleanBase = base.trim();
  const cleanLevel = (thinkingLevel ?? "").trim().toLowerCase();
  if (cleanLevel && THINKING_EFFORT_SET.has(cleanLevel)) {
    return `${cleanBase}:${cleanLevel}`;
  }
  return cleanBase;
}

export function getNativeRoleBinding(
  config: AgyMgConfig,
  selector?: string,
): {
  role: string;
  native: NativeAntigravityModelSpec;
  thinkingLevel?: ReasoningEffort;
  swarmModelId?: string;
} | undefined {
  const parsed = parseRoleSelector(selector);
  const directNative = parsed.base.startsWith("native:")
    ? normalizeNativeAntigravityModelId(parsed.base)
    : undefined;
  if (directNative) {
    const spec = NATIVE_ANTIGRAVITY_MODELS.find((m) => m.id === directNative);
    if (spec) {
      return {
        role: parsed.raw || directNative,
        native: spec,
        thinkingLevel: parsed.reasoningEffort,
        swarmModelId: resolveNativeSwarmModelId(spec, parsed.reasoningEffort),
      };
    }
  }
  const roleKey = parsed.role ?? parsed.base;
  const rawBinding = config.roleBindings?.[roleKey];
  if (!rawBinding) return undefined;
  const target = parseRoleBindingTarget(rawBinding);
  if (!target.isNative) return undefined;
  const spec = NATIVE_ANTIGRAVITY_MODELS.find((m) => m.id === target.base);
  if (!spec) return undefined;
  const effectiveThinking = parsed.reasoningEffort ?? target.thinkingLevel;
  return {
    role: roleKey,
    native: spec,
    thinkingLevel: effectiveThinking,
    swarmModelId: resolveNativeSwarmModelId(spec, effectiveThinking),
  };
}

/**
 * Mirrors OMP (`can1357/oh-my-pi/packages/coding-agent/src/config/model-resolver.ts`)
 * configured role fallback semantics:
 * - `advisor` uses an explicitly configured `slow` role (`configuredOnly: true`) and never
 *   silently inherits `default` ahead of a distinct heavy model.
 * - `memory` -> `tiny` -> `smol` -> `default`
 * - `tiny` -> `smol` -> `default`
 * - `commit` -> `smol` -> `tiny` -> `default`
 * - `plan` -> `slow` -> `default`
 */
const OMP_ROLE_CONFIGURED_FALLBACK: Partial<
  Record<ModelRoleId, { role: ModelRoleId; configuredOnly: boolean }>
> = {
  advisor: { role: "slow", configuredOnly: true },
  memory: { role: "tiny", configuredOnly: false },
  tiny: { role: "smol", configuredOnly: false },
  commit: { role: "smol", configuredOnly: false },
  plan: { role: "slow", configuredOnly: false },
};

const FAST_MODEL_HINT_RE = /\b(flash|mini|haiku|nano|lite|fast|smol|tiny)\b|flash|mini|haiku/i;
const SLOW_MODEL_HINT_RE = /\b(opus|pro|sonnet|o3|o1|codex|smart|reason|r1|thinking)\b|opus|sonnet|codex|smart/i;
const VISION_MODEL_HINT_RE = /\b(vision|vl|gemini|gpt-4o|gpt-4\.1|claude-3|claude-4|sonnet|opus)\b/i;

export interface ParsedRoleSelector {
  raw: string;
  base: string;
  role?: ModelRoleId;
  explicitRolePrefix: boolean;
  reasoningEffort?: ReasoningEffort;
}

/**
 * Parses OMP-compatible selectors:
 * - `@slow`, `@advisor:high`, `pi/smol`, `pi/plan:xhigh`, `*`, `default`
 * - Literal configured aliases (optionally with `:level` thinking suffix)
 */
export function parseRoleSelector(raw?: string): ParsedRoleSelector {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed === "*") {
    return {
      raw: trimmed,
      base: "default",
      role: "default",
      explicitRolePrefix: trimmed === "*",
    };
  }

  let body = trimmed;
  let reasoningEffort: ReasoningEffort | undefined;
  const lastColon = body.lastIndexOf(":");
  if (lastColon > 0) {
    const suffix = body.slice(lastColon + 1).toLowerCase();
    if (THINKING_EFFORT_SET.has(suffix)) {
      reasoningEffort = suffix as ReasoningEffort;
      body = body.slice(0, lastColon);
    }
  }

  let explicitRolePrefix = false;
  let candidate = body;
  if (candidate.startsWith("@")) {
    explicitRolePrefix = true;
    candidate = candidate.slice(1);
  } else if (candidate.toLowerCase().startsWith("pi/")) {
    explicitRolePrefix = true;
    candidate = candidate.slice(3);
  }

  const lower = candidate.toLowerCase();
  const role = MODEL_ROLE_SET.has(lower) ? (lower as ModelRoleId) : undefined;
  return {
    raw: trimmed,
    base: candidate,
    role,
    explicitRolePrefix,
    reasoningEffort,
  };
}

export interface ResolvedRoleCandidate {
  profile: ModelProfile;
  resolvedVia: string;
  reasoningEffort?: ReasoningEffort;
}

function applyReasoningOverride(
  profile: ModelProfile,
  reasoningEffort?: ReasoningEffort,
): ModelProfile {
  if (!reasoningEffort || profile.reasoningEffort === reasoningEffort) {
    return profile;
  }
  return { ...profile, reasoningEffort };
}

function findSemanticCandidates(
  config: AgyMgConfig,
  role: ModelRoleId,
): ModelProfile[] {
  const all = Object.values(config.models).filter((m) => m.protocol !== "system_one");
  if (all.length === 0) return [];

  const textOf = (m: ModelProfile) =>
    `${m.name} ${m.modelId} ${m.description ?? ""} ${(m.tags ?? []).join(" ")}`;

  if (role === "smol" || role === "tiny" || role === "commit" || role === "memory") {
    return all.filter((m) => FAST_MODEL_HINT_RE.test(textOf(m)));
  }
  if (role === "slow" || role === "plan" || role === "advisor") {
    return all.filter((m) => SLOW_MODEL_HINT_RE.test(textOf(m)));
  }
  if (role === "vision") {
    return all.filter((m) => VISION_MODEL_HINT_RE.test(textOf(m)));
  }
  return [];
}

function getExplicitRoleBinding(
  config: AgyMgConfig,
  role: ModelRoleId,
): { profile: ModelProfile; via: string; thinkingLevel?: ReasoningEffort } | undefined {
  const boundRaw = config.roleBindings?.[role];
  if (boundRaw) {
    const parsedTarget = resolveRoleBindingTarget(boundRaw, config.models);
    if (!parsedTarget.isNative && config.models[parsedTarget.base]) {
      return {
        profile: config.models[parsedTarget.base],
        via: `roleBindings.${role}->${boundRaw}`,
        thinkingLevel: parsedTarget.thinkingLevel,
      };
    }
  }
  if (role === "default" && config.defaultModel && config.models[config.defaultModel]) {
    return {
      profile: config.models[config.defaultModel],
      via: `defaultModel->${config.defaultModel}`,
    };
  }
  if (config.models[role]) {
    return { profile: config.models[role], via: `alias:${role}` };
  }
  return undefined;
}

/**
 * Resolves an OMP-compatible model selector or role into an ordered, deduplicated
 * candidate fallback chain (`[primary, ...fallbacks]`).
 */
export function resolveRoleChain(
  config: AgyMgConfig,
  selector?: string,
): ResolvedRoleCandidate[] {
  const rawTrimmed = (selector ?? "").trim();
  const parsed = parseRoleSelector(selector);
  const results: ResolvedRoleCandidate[] = [];
  const seenAliases = new Set<string>();

  const pushCandidate = (
    profile: ModelProfile | undefined,
    via: string,
    bindingThinking?: ReasoningEffort,
    explicitEffortOverride?: ReasoningEffort,
  ): void => {
    if (!profile || seenAliases.has(profile.name)) return;
    seenAliases.add(profile.name);
    const effectiveEffort =
      explicitEffortOverride !== undefined
        ? explicitEffortOverride
        : parsed.reasoningEffort ?? bindingThinking;
    results.push({
      profile: applyReasoningOverride(profile, effectiveEffort),
      resolvedVia: via,
      reasoningEffort: effectiveEffort,
    });
  };

  // 0. Exact literal alias match BEFORE stripping `:effort` suffix (e.g. alias "ollama:low")
  if (rawTrimmed && !rawTrimmed.startsWith("@") && !rawTrimmed.toLowerCase().startsWith("pi/") && config.models[rawTrimmed]) {
    const exactProfile = config.models[rawTrimmed]!;
    seenAliases.add(exactProfile.name);
    results.push({
      profile: exactProfile,
      resolvedVia: `alias:${rawTrimmed}`,
    });
    if (!MODEL_ROLE_SET.has(rawTrimmed.toLowerCase())) {
      return results;
    }
  }

  // 1. Direct literal alias match (unless prefixed explicitly with `@`/`pi/` and not a direct key)
  if (!parsed.explicitRolePrefix && config.models[parsed.base]) {
    pushCandidate(config.models[parsed.base], `alias:${parsed.base}`);
    // If the literal name isn't one of the OMP roles, return only this exact alias.
    if (!parsed.role) {
      return results;
    }
  }

  // 2. Non-role unknown alias -> check custom roleBindings entry, otherwise empty (not found)
  if (!parsed.role) {
    const customBoundRaw = config.roleBindings?.[parsed.base];
    if (customBoundRaw) {
      const parsedTarget = resolveRoleBindingTarget(customBoundRaw, config.models);
      if (!parsedTarget.isNative && config.models[parsedTarget.base]) {
        pushCandidate(
          config.models[parsedTarget.base],
          `roleBindings.${parsed.base}->${customBoundRaw}`,
          parsedTarget.thinkingLevel,
        );
      }
    }
    return results;
  }

  // 3. OMP role expansion with cycle protection
  const visitedRoles = new Set<ModelRoleId>();
  const walkRole = (role: ModelRoleId, configuredOnlyCheck = false): void => {
    if (visitedRoles.has(role)) return;
    visitedRoles.add(role);

    const direct = getExplicitRoleBinding(config, role);
    if (direct) {
      pushCandidate(direct.profile, direct.via, direct.thinkingLevel);
    } else if (configuredOnlyCheck) {
      // OMP `configuredOnly: true` (e.g. advisor -> slow): do not inherit `default`
      // through an unconfigured intermediate role.
      return;
    }

    const configuredFallback = OMP_ROLE_CONFIGURED_FALLBACK[role];
    if (configuredFallback) {
      walkRole(configuredFallback.role, configuredFallback.configuredOnly);
    }

    // OMP semantic priority chain before falling back to `default`
    for (const sem of findSemanticCandidates(config, role)) {
      pushCandidate(sem, `semantic:${role}->${sem.name}`);
    }

    // Finally fall back to `default` (and first configured non-system_one model)
    if (role !== "default") {
      walkRole("default", false);
    }
  };

  walkRole(parsed.role, false);

  if (results.length === 0) {
    const firstFallback =
      Object.values(config.models).find((m) => m.protocol !== "system_one") ??
      Object.values(config.models)[0];
    if (firstFallback) {
      pushCandidate(firstFallback, `firstConfigured->${firstFallback.name}`);
    }
  }

  return results;
}

export function getModel(
  config: AgyMgConfig,
  name?: string,
): ModelProfile | undefined {
  const chain = resolveRoleChain(config, name);
  return chain[0]?.profile;
}

export interface UpsertModelOptions {
  /** If true and incoming apiKey is empty/masked, preserve existing saved apiKey */
  preserveSecretIfEmpty?: boolean;
  /** Set this model alias as config.defaultModel */
  setAsDefault?: boolean;
  /** Optional prior alias when renaming an existing configured model */
  renameFrom?: string;
}

function preserveMaskedRecordValues(
  incoming: Record<string, string> | undefined,
  existing: Record<string, string> | undefined,
  keyPattern: RegExp,
  preserveIfEmpty: boolean,
  caseInsensitiveKeys: boolean,
): Record<string, string> | undefined {
  if (!incoming) return incoming;
  if (!existing) return { ...incoming };

  const existingByLower = new Map<string, string>();
  if (caseInsensitiveKeys) {
    for (const [k, v] of Object.entries(existing)) {
      existingByLower.set(k.toLowerCase(), v);
    }
  }

  const merged: Record<string, string> = {};
  for (const [key, val] of Object.entries(incoming)) {
    const prior = caseInsensitiveKeys
      ? existing[key] ?? existingByLower.get(key.toLowerCase())
      : existing[key];
    if (
      keyPattern.test(key) &&
      prior &&
      (isMaskedPlaceholder(val) || (preserveIfEmpty && val.trim().length === 0))
    ) {
      merged[key] = prior;
    } else {
      merged[key] = val;
    }
  }
  return merged;
}

export async function upsertModel(
  dataDir: string | undefined,
  profile: ModelProfile,
  options: UpsertModelOptions = {},
): Promise<{ config: AgyMgConfig; profile: ModelProfile }> {
  validateModelAlias(profile.name);
  const configPath = getConfigPath(dataDir);
  return withConfigLock(configPath, async () => {
    const config = await loadConfig(dataDir);
    const nextName = profile.name.trim();
    const renameFrom = options.renameFrom?.trim();
    const isRename = Boolean(renameFrom && renameFrom !== nextName);

    if (isRename && nextName in config.models) {
      throw new Error(`Model alias "${nextName}" already exists. Choose a different alias.`);
    }

    const existing = isRename && renameFrom ? config.models[renameFrom] : config.models[nextName];
    const nextModelId = (profile.modelId ?? "").trim();
    const sameModelAndProtocol =
      Boolean(existing) &&
      existing!.modelId === nextModelId &&
      existing!.protocol === profile.protocol;

    const nextProfile: ModelProfile = {
      ...profile,
      name: nextName,
      baseUrl: (profile.baseUrl ?? "").trim(),
      modelId: nextModelId,
      supportedThinkingLevels:
        profile.supportedThinkingLevels !== undefined
          ? sanitizeThinkingLevels(profile.supportedThinkingLevels) ?? []
          : sameModelAndProtocol && existing?.supportedThinkingLevels !== undefined
            ? sanitizeThinkingLevels(existing.supportedThinkingLevels) ?? []
            : inferSupportedThinkingLevels(nextModelId, profile.protocol),
    };

    const shouldPreserveSecret = options.preserveSecretIfEmpty ?? false;
    if (
      existing?.apiKey &&
      (isMaskedPlaceholder(nextProfile.apiKey) ||
        (shouldPreserveSecret &&
          (!nextProfile.apiKey || nextProfile.apiKey.trim().length === 0)))
    ) {
      nextProfile.apiKey = existing.apiKey;
    }

    if (nextProfile.headers && existing?.headers) {
      nextProfile.headers = preserveMaskedRecordValues(
        nextProfile.headers,
        existing.headers,
        SENSITIVE_HEADER_KEY_RE,
        shouldPreserveSecret,
        true,
      );
    }

    if (nextProfile.cliBridge?.env && existing?.cliBridge?.env) {
      nextProfile.cliBridge = {
        ...nextProfile.cliBridge,
        env: preserveMaskedRecordValues(
          nextProfile.cliBridge.env,
          existing.cliBridge.env,
          SENSITIVE_ENV_KEY_RE,
          shouldPreserveSecret,
          false,
        ),
      };
    }

    config.models[nextProfile.name] = nextProfile;
    if (isRename && renameFrom && renameFrom in config.models) {
      if (config.roleBindings) {
        for (const [role, target] of Object.entries(config.roleBindings)) {
          const parsedTarget = resolveRoleBindingTarget(target, config.models);
          if (!parsedTarget.isNative && parsedTarget.base === renameFrom) {
            config.roleBindings[role] = formatRoleBindingTarget(
              nextProfile.name,
              parsedTarget.thinkingLevel,
            );
          }
        }
      }
      delete config.models[renameFrom];
      if (config.defaultModel === renameFrom) {
        config.defaultModel = nextProfile.name;
      }
    }
    if (options.setAsDefault || (!config.defaultModel && Object.keys(config.models).length === 1)) {
      config.defaultModel = nextProfile.name;
    }

    await saveConfigUnlocked(config, dataDir);
    return { config, profile: nextProfile };
  });
}

export async function deleteModel(
  dataDir: string | undefined,
  name: string,
): Promise<{ config: AgyMgConfig; deleted: boolean }> {
  const configPath = getConfigPath(dataDir);
  return withConfigLock(configPath, async () => {
    const config = await loadConfig(dataDir);
    if (!(name in config.models)) {
      return { config, deleted: false };
    }
    if (config.roleBindings) {
      for (const [role, target] of Object.entries(config.roleBindings)) {
        const parsedTarget = resolveRoleBindingTarget(target, config.models);
        if (!parsedTarget.isNative && parsedTarget.base === name) {
          delete config.roleBindings[role];
        }
      }
    }
    delete config.models[name];
    if (config.defaultModel === name) {
      const remaining = Object.keys(config.models);
      config.defaultModel = remaining.length > 0 ? remaining[0] : undefined;
    }
    await saveConfigUnlocked(config, dataDir);
    return { config, deleted: true };
  });
}
