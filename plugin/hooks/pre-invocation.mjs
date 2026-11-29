#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * agy-mg PreInvocation Hook
 *
 * 1. Deduplication: skips subsequent internal loop invocations (`invocationNum > 1`)
 *    so the system prompt is injected at most ONCE per user turn.
 * 2. Supports:
 *    - `/mg-helper` (and typo alias `/mg-hleper`): Grill-Me role-slot setup wizard.
 *    - `/mg-swarm` (always enabled): multi-model swarm routed by console OMP roleBindings.
 *    - `/swarm` (opt-in via `enhanceNativeSwarm: true` in config.json): enhances native
 *      `/swarm` with console OMP roleBindings auto-routing (no chat-box popups).
 *    - OMP selectors `@<role>` / `pi/<role>` (with optional `:effort`) and `agy mg [alias]`
 *    - Natural Chinese/English role delegation (with delegation verbs to prevent false positives)
 *    - Dynamic configured custom aliases from config.json (keys only; secrets never read/emitted)
 */

const MG_SWARM_RE = /(?:^|\s)\/mg-swarm(?:\s|$)/i;
const MG_HELPER_RE = /(?:^|\s)\/mg-(?:helper|hleper)(?=\s|$)/i;
const NATIVE_SWARM_RE = /(?:^|\s)\/swarm(?:\s|$)/i;
const AGY_MG_RE = /\bagy\s+mg(?:\s+([a-zA-Z0-9._:/-]+))?/i;
const OMP_ROLE_TOKEN_RE =
  /(?:^|[\s，,。：:（(])(?:@|pi\/)(default|slow|plan|smol|tiny|task|advisor|commit|vision|designer|web|memory)(?::(?:none|minimal|low|medium|high|xhigh|max))?(?=$|[\s，,。：:）)])/i;

const DELEGATE_VERB_RE =
  /(交给|派给|派个|派发给|派发|委派给|委派|路由给|路由到|转给|转交|调度给|调度|调用|让|用|找|由)/;

const ROLE_MATCHERS = [
  { alias: "default", label: "默认主力 (default)", re: /(默认主力|主力模型|默认模型)/i },
  { alias: "slow", label: "深度推理 (slow)", re: /(深度推理|重型模型|深度排错)/i },
  { alias: "plan", label: "规划架构 (plan)", re: /(规划架构|方案模式|架构拆解)/i },
  { alias: "smol", label: "轻量快速 (smol)", re: /(轻量快速|轻量模型|极速组|group\/fast)/i },
  { alias: "tiny", label: "极简任务 (tiny)", re: /(极简任务|极小模型)/i },
  { alias: "task", label: "子代理执行 (task)", re: /(子代理执行|后台子代理|代理执行组|外部模型|子模型|group\/worker)/i },
  { alias: "advisor", label: "顾问监督 (advisor)", re: /(顾问监督|监督模型|安全护栏|聪明组|group\/smart)/i },
  { alias: "commit", label: "提交信息 (commit)", re: /(提交信息|commit\s*message)/i },
  { alias: "vision", label: "视觉多模态 (vision)", re: /(视觉模型|多模态|看图|界面分析)/i },
  { alias: "designer", label: "设计前端 (designer)", re: /(设计前端|ui\/ux|界面设计)/i },
  { alias: "web", label: "网页搜索 (web)", re: /(网页搜索|联网搜索|keenable)/i },
  { alias: "memory", label: "记忆处理 (memory)", re: /(记忆处理|记忆提取|记忆整理|压缩组|group\/compact)/i },
  { alias: "lead", label: "主管总调度 (lead)", re: /(主管总调度|总调度|group\/lead)/i },
];

function loadPluginSnapshot() {
  const candidates = [];
  if (process.env.PLUGIN_DATA) {
    candidates.push(path.join(process.env.PLUGIN_DATA, "config.json"));
  } else if (process.env.AGY_MG_DATA_DIR) {
    candidates.push(path.join(process.env.AGY_MG_DATA_DIR, "config.json"));
  } else {
    candidates.push(
      path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "agy-mg", "config.json"),
    );
    candidates.push(path.join(os.homedir(), ".gemini", "config", "agy-mg", "config.json"));
  }

  const aliases = new Set();
  const roleBindings = {};
  let enhanceNativeSwarm = false;

  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        if (parsed.enhanceNativeSwarm === true) {
          enhanceNativeSwarm = true;
        }
        if (parsed.models && typeof parsed.models === "object") {
          for (const key of Object.keys(parsed.models)) {
            if (key && typeof key === "string") {
              aliases.add(key);
            }
          }
        }
        if (parsed.roleBindings && typeof parsed.roleBindings === "object") {
          for (const [role, target] of Object.entries(parsed.roleBindings)) {
            if (role && typeof target === "string" && !roleBindings[role]) {
              roleBindings[role] = target;
            }
          }
        }
      }
    } catch {
      // Ignore unreadable/malformed config
    }
  }
  return {
    aliases: Array.from(aliases),
    roleBindings,
    enhanceNativeSwarm,
  };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function detectTrigger(input, snapshot) {
  const { aliases: configuredAliases, enhanceNativeSwarm } = snapshot;

  // 0. `/mg-helper` (and typo alias `/mg-hleper`) Grill-Me role-slot setup wizard
  if (MG_HELPER_RE.test(input)) {
    return { kind: "mg_helper" };
  }

  // 1. `/mg-swarm` hybrid interactive swarm
  if (MG_SWARM_RE.test(input)) {
    return { kind: "mg_swarm" };
  }

  // 2. Opt-in native `/swarm` enhancement
  if (enhanceNativeSwarm && NATIVE_SWARM_RE.test(input)) {
    return { kind: "native_swarm_picker" };
  }

  // 3. Explicit `agy mg [alias]`
  const mgMatch = AGY_MG_RE.exec(input);
  if (mgMatch) {
    const candidate = mgMatch[1]?.trim();
    return {
      kind: "explicit",
      target: candidate || undefined,
    };
  }

  // 4.5. OMP-style `@role` / `pi/<role>` role selector token
  const ompRoleMatch = input.match(OMP_ROLE_TOKEN_RE);
  if (ompRoleMatch && ompRoleMatch[1]) {
    const role = ompRoleMatch[1].toLowerCase();
    return {
      kind: "role",
      target: role,
      label: `OMP 职能槽位 (@${role})`,
    };
  }

  // 5. Natural language role delegation (requires delegation verb to avoid false positives)
  if (DELEGATE_VERB_RE.test(input)) {
    for (const role of ROLE_MATCHERS) {
      if (role.re.test(input)) {
        return {
          kind: "role",
          target: role.alias,
          label: role.label,
        };
      }
    }

    // 6. Dynamic match against user's configured custom aliases
    const sortedAliases = [...configuredAliases]
      .filter((a) => a.length >= 2)
      .sort((a, b) => b.length - a.length);
    for (const alias of sortedAliases) {
      const re = new RegExp(
        `(?:交给|派给|派发给|委派给|路由给|转给|调度给|让|用)\\s*[\`"'「]?${escapeRegExp(alias)}[\`"'」]?(?=$|[\\s，。！？,.;:：来去帮做写改查审跑执处实])`,
        "i",
      );
      if (re.test(input)) {
        return {
          kind: "alias",
          target: alias,
        };
      }
    }
  }

  return null;
}

function main() {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  if (!raw || !raw.trim()) {
    process.stdout.write("{}\n");
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  // Inject at most ONCE per user turn (skip repeated internal tool-loop invocations)
  if (typeof payload?.invocationNum === "number" && payload.invocationNum > 1) {
    process.stdout.write("{}\n");
    return;
  }

  const lastUserInput =
    typeof payload?.lastUserInput === "string" ? payload.lastUserInput : "";
  if (!lastUserInput.trim()) {
    process.stdout.write("{}\n");
    return;
  }

  const snapshot = loadPluginSnapshot();
  const hit = detectTrigger(lastUserInput, snapshot);

  if (!hit) {
    process.stdout.write("{}\n");
    return;
  }

  const bindingPairs = Object.entries(snapshot.roleBindings ?? {}).map(
    ([role, target]) => `${role}->${target}`,
  );
  const bindingsHint =
    bindingPairs.length > 0 ? `已绑定职能槽位: ${bindingPairs.join(", ")}。` : "";
  const aliasHint =
    snapshot.aliases.length > 0
      ? `当前已配置外部模型别名: ${snapshot.aliases.join(", ")}。${bindingsHint}`
      : "当前尚未配置外部模型别名（可打开 `mcp_agy-mg_mg_panel` 通过 baseUrl+apiKey 获取模型或从 Magpie 勾选导入）。";

  let message;
  if (hit.kind === "mg_helper") {
    message = `[agy-mg] 识别到 \`/mg-helper\`（兼容 \`/mg-hleper\`）Grill-Me 职能槽位配置助手。请先调用 \`mcp_agy-mg_mg_models({ action: "list" })\` 查看现有已配置模型与绑定情况，然后按 \`mg-helper\` 技能流程采用 Grill-Me 访谈风格通过 \`ask_question\` 追问用户偏好并逐组让用户选择填入 12 个 OMP 职能槽位的模型，确认后调用 \`mcp_agy-mg_mg_models({ action: "bind_roles", roleBindings: ... })\` 一键写入。${aliasHint}`;
  } else if (hit.kind === "mg_swarm" || hit.kind === "native_swarm_picker") {
    const triggerName =
      hit.kind === "mg_swarm"
        ? "`/mg-swarm`"
        : "`/swarm`（已开启 agy-mg 控制台槽位分流增强）";
    message = `[agy-mg] 识别到 ${triggerName}。无需在聊天框弹窗选成员模型（所有模型配置均以控制台 OMP 职能槽位为准）：请直接拆解成员并写明各自职责与文件边界，按控制台已绑定的职能槽位（规划 -> \`plan\`、并行编码 -> \`task\`/\`default\`、前端 UI -> \`designer\`、深度排错 -> \`slow\`、验收审查 -> \`advisor\`、轻量 -> \`smol\`/\`tiny\`）通过 \`mcp_agy-mg_mg_parallel\` / \`dispatch\` 或原生子代理直接并发执行并统一验收（仅当用户明确要求手动选模型时才调用 \`ask_question\`）。${aliasHint}`;
  } else if (hit.target) {
    const labelText = hit.label ? `${hit.label}` : `\`${hit.target}\``;
    message = `[agy-mg] 识别到外部模型派发意图，目标倾向 ${labelText}。请先作为主架构师谋划清晰方案，再按任务性质调用 \`mcp_agy-mg_mg_dispatch\`（单任务）、\`parallel\`（并发子任务）、\`ask\`（极速纯问答）或 \`decide\`（System One 决策）派发给对应角色/别名并验收 Diff（支持 OMP \`@role\` / \`pi/<role>\` / \`:high\` 语法及代码级自动回退）。${aliasHint}`;
  } else {
    message = `[agy-mg] 识别到外部模型调度请求。请先谋划方案，再按 \`model-roles\` 职能自动分流（日常编码 -> \`default\`、深度推理/排错 -> \`slow\`、规划 -> \`plan\`、轻量 -> \`smol\`/\`tiny\`、并行子代理 -> \`task\`、监督审查 -> \`advisor\`、专项 -> \`commit\`/\`vision\`/\`designer\`/\`web\`/\`memory\`）并通过 \`mcp_agy-mg_mg_dispatch\` / \`parallel\` / \`ask\` 派发。${aliasHint}`;
  }

  const response = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message,
        },
      },
    ],
  };

  process.stdout.write(`${JSON.stringify(response)}\n`);
}

main();
