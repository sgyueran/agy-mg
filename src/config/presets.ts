import type { ModelPreset, ModelProfile } from "../types.js";

export const MODEL_PRESETS: ModelPreset[] = [
  {
    id: "openai",
    label: "OpenAI Chat Completions",
    description:
      "兼容 OpenAI /v1/chat/completions 协议（支持 OpenAI、DeepSeek、OpenRouter、vLLM、Ollama 及各类中转站）。",
    profile: {
      name: "worker",
      protocol: "openai",
      engine: "agent",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "${OPENAI_API_KEY}",
      modelId: "gpt-4.1",
      temperature: 0.2,
      maxTokens: 32_768,
      maxSteps: 20,
      timeoutMs: 120_000,
      toolPolicy: "workspace-write",
      description: "OpenAI Chat Completions 编码模型",
      tags: ["openai", "worker"],
    },
  },
  {
    id: "responses",
    label: "OpenAI Responses API",
    description:
      "OpenAI /v1/responses 协议，支持原生函数调用与推理强度（reasoning effort）控制。",
    profile: {
      name: "codex-worker",
      protocol: "responses",
      engine: "agent",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "${OPENAI_API_KEY}",
      modelId: "gpt-5-codex",
      reasoningEffort: "medium",
      maxTokens: 32_768,
      maxSteps: 25,
      timeoutMs: 180_000,
      toolPolicy: "workspace-write",
      description: "OpenAI Responses API 编码模型",
      tags: ["openai", "responses", "reasoning"],
    },
  },
  {
    id: "anthropic",
    label: "Anthropic Messages API",
    description:
      "Anthropic /v1/messages 协议，支持 Claude 工具调用与扩展思考（Extended Thinking）。",
    profile: {
      name: "claude-worker",
      protocol: "anthropic",
      engine: "agent",
      baseUrl: "https://api.anthropic.com",
      apiKey: "${ANTHROPIC_API_KEY}",
      modelId: "claude-sonnet-4-5",
      temperature: 0.2,
      maxTokens: 32_768,
      maxSteps: 20,
      timeoutMs: 120_000,
      toolPolicy: "workspace-write",
      description: "Anthropic Claude 编码模型",
      tags: ["anthropic", "claude"],
    },
  },
  {
    id: "gemini",
    label: "Google Gemini REST API",
    description:
      "Google Gemini /v1beta/models/{model}:generateContent 协议，支持函数调用。",
    profile: {
      name: "gemini-worker",
      protocol: "gemini",
      engine: "agent",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "${GEMINI_API_KEY}",
      modelId: "gemini-2.5-pro",
      temperature: 0.2,
      maxTokens: 32_768,
      maxSteps: 20,
      timeoutMs: 120_000,
      toolPolicy: "workspace-write",
      description: "Google Gemini 编码模型",
      tags: ["gemini", "google"],
    },
  },
  {
    id: "system_one",
    label: "System One 决策 / 护栏",
    description:
      "超快 System One 类型化决策接口，同时支持 TypeSafe Jev (/v1/systemone) 与 OpenAI/Gemini (/v1/decisions) 的 noul、choice、score、box。",
    profile: {
      name: "guard",
      protocol: "system_one",
      engine: "direct",
      baseUrl: "http://127.0.0.1:8080",
      apiKey: "${SYSTEM_ONE_API_KEY}",
      modelId: "system-one-fast",
      systemOneDialect: "auto",
      timeoutMs: 15_000,
      description: "System One 安全护栏与结构化分类器",
      tags: ["system-one", "guardrail", "decisions"],
    },
  },
  {
    id: "magpie-local",
    label: "Magpie 本机网关",
    description:
      "通过本机 Magpie 网关 (http://127.0.0.1:3425/v1) 路由执行，可使用 Magpie 路由组或 provider/model ID。",
    profile: {
      name: "worker",
      protocol: "openai",
      engine: "agent",
      baseUrl: "http://127.0.0.1:3425/v1",
      apiKey: "magpie-local",
      modelId: "group/worker",
      temperature: 0.2,
      maxTokens: 32_768,
      maxSteps: 20,
      timeoutMs: 180_000,
      toolPolicy: "workspace-write",
      description: "经由本机 Magpie 网关调度的模型",
      tags: ["magpie", "local", "worker"],
    },
  },
  {
    id: "cli-claude",
    label: "Claude Code CLI 桥接",
    description:
      "直接将任务委托给目标工作区中的本机 `claude` CLI 进程执行。",
    profile: {
      name: "claude-cli",
      protocol: "anthropic",
      engine: "cli",
      baseUrl: "",
      modelId: "claude-sonnet-4-5",
      timeoutMs: 300_000,
      toolPolicy: "workspace-write",
      cliBridge: {
        command: "claude",
        args: ["-p", "{{prompt}}", "--output-format", "text"],
        promptMode: "arg",
        preset: "claude",
        timeoutMs: 300_000,
      },
      description: "外部 Claude Code CLI 模型桥接",
      tags: ["cli", "claude"],
    },
  },
  {
    id: "cli-codex",
    label: "Codex CLI 桥接",
    description:
      "直接将任务委托给目标工作区中的本机 `codex` CLI 进程执行。",
    profile: {
      name: "codex-cli",
      protocol: "responses",
      engine: "cli",
      baseUrl: "",
      modelId: "gpt-5-codex",
      timeoutMs: 300_000,
      toolPolicy: "workspace-write",
      cliBridge: {
        command: "codex",
        args: ["exec", "{{prompt}}"],
        promptMode: "arg",
        preset: "codex",
        timeoutMs: 300_000,
      },
      description: "外部 Codex CLI 模型桥接",
      tags: ["cli", "codex"],
    },
  },
];

export function getPreset(id: string): ModelPreset | undefined {
  return MODEL_PRESETS.find((preset) => preset.id === id);
}

export function createProfileFromPreset(
  presetId: string,
  name: string,
  overrides: Partial<ModelProfile> = {},
): ModelProfile {
  const preset = getPreset(presetId);
  if (!preset) {
    const valid = MODEL_PRESETS.map((p) => p.id).join(", ");
    throw new Error(`Unknown preset "${presetId}". Available presets: ${valid}`);
  }
  return {
    ...preset.profile,
    ...overrides,
    name,
    cliBridge:
      overrides.cliBridge ??
      (preset.profile.cliBridge
        ? {
            ...preset.profile.cliBridge,
            args: preset.profile.cliBridge.args
              ? [...preset.profile.cliBridge.args]
              : undefined,
            env: preset.profile.cliBridge.env
              ? { ...preset.profile.cliBridge.env }
              : undefined,
          }
        : undefined),
    tags: overrides.tags ?? (preset.profile.tags ? [...preset.profile.tags] : undefined),
  };
}
