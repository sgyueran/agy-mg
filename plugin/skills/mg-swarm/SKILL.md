---
name: mg-swarm
description: >-
  多模型 Swarm 自动分流编排（`/mg-swarm`）：先拆分任务成员并写明职责与文件边界，
  直接按用户在控制台配置的 OMP 12 职能槽位（`roleBindings`）自动映射对应模型并并发执行与统一验收，
  无需在聊天框反复弹窗选模型（仅当用户明确要求手动选模型时才弹出选择卡片）。
---

# mg-swarm — 基于控制台职能槽位的多模型 Swarm 编排

`/mg-swarm`（以及开启 `enhanceNativeSwarm` 后的原生 `/swarm`）一切模型分配**统一以控制台的 OMP 12 职能槽位配置为准**，不再每次都在聊天框弹窗打断用户。

## 执行流程（3 步直达）

### 第 1 步：读取控制台槽位配置
1. 调用 `mcp_agy-mg_mg_models({ action: "list" })` 查看已配置外部模型别名与 `roleBindings`。
2. 若当前尚未配置任何外部模型，可提示用户打开 `mcp_agy-mg_mg_panel`（或运行 `/mg-helper`）完成配置，或直接改用官方原生子代理/Swarm 执行。

### 第 2 步：拆分团队成员并按 OMP 职能自动映射模型（不弹窗）
把任务拆分为 **2～6 个互不重叠文件归属的成员**，简明列出成员职责与对应槽位后**直接启动执行**：
- **架构 / 规划成员** → `plan`（只读 `policy: "read-only"`，代码层自动沿 `plan -> slow -> default` 回退）
- **核心 / 并行编码成员** → `task`（或 `default`，`policy: "workspace-write"`）
- **前端 / UI 设计成员** → `designer`
- **疑难排查 / 深度重构成员** → `slow`
- **轻量文档 / 测试数据 / 摘要成员** → `smol` / `tiny`
- **代码审查 / 验收成员 (`verifier`)** → `advisor`（强制 `policy: "read-only"`；若为 `system_one` 亦可作为 `guardrailModel`）

> **零打扰原则**：不要主动弹出 `ask_question` 让用户逐个挑模型——所有模型选择都在控制台中统一维护。仅当用户在消息中明确要求「让我手动给每个成员选模型」时，才调用 `ask_question` 交互选择。

### 第 3 步：并发派发与统一验收
1. **按槽位归属分阵营执行**：
   - 绑定了外部别名的成员：使用 `mcp_agy-mg_mg_parallel` 按阶段并发派发（合理设置 `maxSteps: 15~25`），保证各成员文件归属完全隔离；
   - 绑定了反重力内置模型（`native:*`）的成员：直接由默认代理、原生 Swarm 或**内置子代理**（`invoke_subagent` 的 `TypeName: "self"` / `"research"`）执行，**不要使用 `define_subagent` 创建自定义代理**，确保保持标准配额费率。
2. 全部编码成员完成后，主控检查每个成员的 `filesChanged`、`gitDiffStat`、`summary`，并由 `advisor`（`read-only`）或主控统一运行类型检查与单测验收；若某成员需微调，带其 `sessionId` 续跑即可。

## 注意事项
- **文件归属严格隔离**：并发写任务的每个成员必须拥有互不重叠的文件路径，避免互相覆盖。
- **密钥零泄露**：绝不输出任何 API Key 明文。
