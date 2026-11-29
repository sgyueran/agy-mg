# agy-mg 多模型调度规则（OMP `model-roles`）

## 1. 触发与编排入口
- **`/mg-helper`**（兼容 `/mg-hleper`）：Grill-Me 访谈式槽位配置，通过 `ask_question` 逐组为 12 个 OMP 槽位选模型并调用 `models(action: "bind_roles")` 写入。
- **`/mg-swarm <任务>`**：直接按控制台 `roleBindings` 自动分流并并发执行，**不弹窗选模型**（仅用户明确要求手动选模型时才用 `ask_question`）；开启 `enhanceNativeSwarm` 时原生 `/swarm` 同样按槽位自动分流。
- **单任务 / 角色派发**：支持 OMP 选择器 `@<role>`、`pi/<role>`、`*` 与思考后缀 `:low`/`:medium`/`:high`/`:xhigh`（如 `@slow:high`、`pi/smol`），以及自然语言点名角色/别名或 `agy mg <alias>`。

## 2. 12 职能槽位与 OMP 代码级回退链
未显式点名别名时，先查 `mcp_agy-mg_mg_models({ action: "list" })` 查看 `models` 与 `roleBindings`，再直接传入角色名（后端 `resolveRoleChain` 已内置 OMP 解析与 429/5xx/超时/不支持工具自动顺延降级）：

- **核心推理**：`default`（主力编码，`dispatch` `workspace-write`）｜`slow`（深度推理/排错/重构 → 强推理语义 → `default`）｜`plan`（架构规划，`read-only`/`ask` → `slow` → `default`）｜`smol`（轻量快速，`ask`/轻量 `dispatch` → 轻量语义 → `default`）｜`tiny`（标题/标签/极简摘要，`ask` → `smol` → `default`）
- **子代理与监督**：`task`（并行子代理，`parallel`/`dispatch` → `default`）｜`advisor`（辅助审查监督，**强制 `read-only`**；仅继承**已显式配置的 `slow`** → 强推理语义 → `default`；若为 `system_one` 则兼作高危改写 `guardrailModel`）
- **专项能力**：`commit`（Git diff 提交信息，`ask` → `smol` → `default`）｜`vision`（识图/UI 分析 → 多模态语义 → `default`/主模型原生）｜`designer`（前端 UI/UX，`workspace-write` → `default`）｜`web`（联网检索 → `default`）｜`memory`（记忆整理，`ask` → `tiny` → `smol` → `default`）

## 3. 原生槽位与标准费率守则
- **反重力内置槽位走原生（禁发外部 MCP）**：若槽位绑定 `native:*`（`native:inherit`、`native:gemini-4-neon`、`native:gemini-4-hydrogen`、`native:gemini-4-carbon`、`native:gemini-4-argon`、`native:gemini-3.8-flash`、`native:claude-opus-5-5`、`native:claude-sonnet-5-5`、`native:gpt-oss-120b`，可带思考后缀如 `:xhigh` 对应 `gemini-4-neon-xhigh`），请直接由当前默认代理、原生 Swarm 模型或**内置子代理**（`invoke_subagent` 的 `TypeName: "self"` / `"research"`）执行，**严禁调用 `define_subagent` 或创建 `.agents/agents/*` 自定义代理**（避免触发自定义代理高倍配额计费），也不要派给外部 `mg_dispatch`。

## 4. 执行与验收规范
1. **先谋划后派发**：仅读必要上下文，传清 `plan`、`cwd`、`maxSteps`（15～25）；审查/审计/`advisor`/`plan` **必须** `policy: "read-only"`；纯文本用 `ask`，单任务用 `dispatch`，互不重叠的多子任务用 `parallel`，System One 决策用 `decide`。
2. **验收与续跑**：核对 `status`、`filesChanged`、`gitDiffStat`、`commandsRun`；未通过时携 `sessionId` 续跑。
3. **安全底线**：别名不存在时不猜测，打开 `mcp_agy-mg_mg_panel` 或引导 `/mg-helper`；严禁自动全量导入未选模型，严禁输出明文 API Key。
