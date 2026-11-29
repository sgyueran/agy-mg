---
name: mg-helper
description: >-
  交互式职能槽位配置向导（`/mg-helper`，兼容 `/mg-hleper`）：采用 Grill-Me 访谈风格追问用户需求与偏好，
  并在聊天框通过 `ask_question` 逐组引导用户从已配置模型中选择每个 OMP `model-roles` 槽位
  （`default`/`slow`/`plan`/`smol`/`tiny`/`task`/`advisor`/`commit`/`vision`/`designer`/`web`/`memory`），
  确认后一键写入 `roleBindings`。
---

# mg-helper — Grill-Me 交互式角色槽位配置助手

当用户调用 `/mg-helper`（或拼写兼容 `/mg-hleper`）时，你的职责是作为**苛刻但清晰的架构顾问（Grill-Me 访谈模式）**，一步步帮用户把已配置的外部模型精准填入 OMP 12 个职能槽位中，**绝不自作主张替用户猜完直接保存**。

## 执行流程（严格按 4 步走）

### 第 1 步：探底现状（先看清牌面再提问）
1. 调用 `mcp_agy-mg_mg_models({ action: "list" })`，获取：
   - 所有已配置模型别名、协议（`openai`/`responses`/`anthropic`/`gemini`/`system_one`）、引擎、真实 `modelId` 与 `description`。
   - 当前已绑定的 `roleBindings` 与 `defaultModel`。
2. **如果已配置模型为 0 个**：
   - 先调用 `mcp_agy-mg_mg_models({ action: "magpie_status" })` 检查本机是否有 Magpie；
   - 提示用户先打开 `mcp_agy-mg_mg_panel` 添加或从 Magpie 勾选导入至少 1～2 个模型，再继续配置槽位。
3. 先用精简表格向用户展示“现有可用模型清单 + 当前槽位状态”，让用户心里有数。

### 第 2 步：Grill-Me 策略追问（先定原则，再选槽位）
使用 `ask_question` 向用户追问关键决策（参考 `grilling` 原则：每个问题给出带 `(Recommended)` 的推荐项，不问废话）：
1. **优先级取舍**（单选）：
   - `(Recommended) 均衡按需分流`（快模型跑 `smol`/`tiny`/`commit`/`memory`，强模型跑 `slow`/`plan`/`advisor`，主力跑 `default`/`task`）
   - `极速省钱优先`（除深度排错外尽量走轻量高速模型）
   - `质量上限优先`（核心编码、规划与审查全部上强推理模型）
2. **本次要配置的槽位分组**（多选 `is_multi_select: true`）：
   - `(Recommended) 1. 核心对话与推理（default / slow / plan / smol / tiny）`
   - `2. 子代理与监督（task / advisor）`
   - `3. 专项能力（commit / vision / designer / web / memory）`

### 第 3 步：逐组弹出 `ask_question` 让用户把模型填入槽位
按用户选中的分组，每轮调用 `ask_question`（每次 3～5 个槽位，清晰不刷屏）：
- 每个问题的选项必须同时列出**反重力内置官方模型**（`native:inherit`、`native:gemini-4-neon`、`native:gemini-4-hydrogen`、`native:gemini-4-carbon`、`native:gemini-4-argon`、`native:gemini-3.8-flash`、`native:claude-opus-5-5`、`native:claude-sonnet-5-5`、`native:gpt-oss-120b`）与用户**真实已配置的外部模型别名**（格式如 `<alias> (<modelId>)`），支持附带思考程度后缀（如 `native:gemini-4-neon:xhigh`、`native:claude-opus-5-5:high`、`native:gemini-4-carbon:medium`、`worker:high`），并将最推荐的一项排在首位标 `(Recommended)`：
  - `default` / `task`：优先推荐稳定主力编码模型（如 `worker`、`sonnet`、`gpt-4.1`、`codex`）
  - `slow` / `plan` / `advisor`：优先推荐强推理重型模型（如 `smart`、`opus`、`pro`、`o3`、`thinking`；若存在 `system_one` 别名且用于 `advisor` 护栏则说明）
  - `smol` / `tiny` / `commit` / `memory`：优先推荐高速便宜模型（如 `flash`、`mini`、`haiku`、`fast`）
  - `vision` / `designer` / `web`：优先匹配多模态 / 前端强项 / 联网网关模型
- 每个槽位都必须额外提供一个 **`暂不绑定（按 OMP 回退链自动兜底）`** 选项（写明未绑定时会回退到哪个槽位，例如 `tiny -> smol -> default`、`advisor -> 已配置 slow`）。
- 如果发现明显错配或能力缺口（例如没有任何视觉模型却想配 `vision`，或把极速小模型塞进 `slow` 深度推理），**像 Grill-Me 一样直接提醒风险并二次确认**。

### 第 4 步：一键写入 `roleBindings` 并展示最终回退链路
1. 收集完用户所有选择后，调用：
   `mcp_agy-mg_mg_models({ action: "bind_roles", roleBindings: { ... } })`
   （需要解绑的槽位传 `null`）。
2. 写入成功后，输出一张清晰的**最终 12 槽位映射与 OMP 实际生效回退表**，并提示用户在 **agy-mg 模型** 面板点一次「刷新」即可看到最新绑定状态。
