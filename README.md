# agy-mg

[English Documentation](./README.en.md)

**零补丁 Antigravity 官方架构插件：多协议外部模型调度器 + OMP 职能分流 + `/mg-swarm` 混合编排面板**

`agy-mg` 让你在不修改任何 Antigravity 客户端二进制的前提下，将任意第三方模型（通过 `baseUrl + apiKey`、本机 Magpie 网关或外部编码 CLI）接入 Antigravity 作为**外部执行模型**：由反重力原生强模型担任**大脑（总架构师）**负责规划与验收，把编码、测试、排查、写报告等任务派发给你的外部模型，并在 **`/mg-swarm`** 中与官方模型同台交互选型、混合并发协作。

---

## 为什么选择 `agy-mg`（零补丁插件路线）？

| 维度 | `agy-mg`（官方插件机制） | 客户端补丁/重打包路线 |
| :--- | :--- | :--- |
| **原版 Antigravity 兼容** | ✅ 直接安装，不改 `app.asar` 或语言服务二进制，**跨版本更新不失效** | ❌ 强绑特定版本与 SHA-256，每次官方更新需重打补丁 |
| **安装门槛** | ✅ `npx agy-mg install-plugin` 一键安装到 `~/.gemini/config/plugins/agy-mg` | ❌ 需手动解包重签名、维护独立未签名副本 |
| **协议支持** | ✅ **5 种协议**（OpenAI、Responses、Anthropic、Gemini、System One，全流式 SSE + 多模态 Vision）+ **外部 CLI** | 仅限 OpenAI / Responses |
| **零依赖上手** | ✅ 无需安装 Magpie，填任意 `baseUrl + apiKey` 点 **「获取模型」** 即可勾选添加 | 视实现而定 |
| **模型位置** | 侧边栏 **agy-mg 模型** 控制台 + **OMP 12 职能槽位自动分流**（`/mg-swarm`、`/mg-helper`） | 原生主模型下拉框 |

---

## 核心特性

### 1. `/mg-swarm` 多模型 Swarm 自动分流编排（统一以控制台槽位为准）
- 所有模型配置与职能分配均在侧边栏控制台（或 `/mg-helper` 访谈）中统一维护，不再每次在聊天框弹窗打断：
  1. 输入 `/mg-swarm <任务描述>`，主控拆分成员并写明文件边界；
  2. 直接按控制台已绑定的 OMP 职能槽位（`plan`/`task`/`designer`/`slow`/`advisor`/`smol` 等）自动映射并发执行并统一验收。
- **原生 `/swarm` 增强开关（可选，默认关闭零侵入）**：可在控制台顶部一键开启「增强原生 `/swarm`」，开启后原生 `/swarm` 同样直接按控制台槽位自动分流，零弹窗。

### 2. `/mg-helper` 访谈配置 + OMP 12 职能分流 + 自然语言派单
- **Grill-Me 槽位配置向导**：输入 `/mg-helper`（兼容 `/mg-hleper`），逐组通过 `ask_question` 引导你把已配置模型或反重力内置模型填入 12 个 OMP 职能槽位
- **OMP 角色语法与自然语言点名**：
  - 「先谋划下这个接口，交给**外部模型 / `@task`** 实现」→ `task`
  - 「用 `@smol` 把这段 JSON 转成 TypeScript 类型」→ `smol`
  - 「让 `@slow:high` 只读审查这个跨文件重构的隐患」→ `slow`（`read-only`）
  - 「交给 `deepseek` / `codex-worker` 改一下」→ 动态匹配你配置的任意自定义别名
- **兼容显式触发**：`agy mg <alias>`

### 3. 5 种接口协议 + 3 种执行引擎
- **5 种协议**：
  - `openai` — OpenAI Chat Completions（`/chat/completions`：OpenAI、DeepSeek、OpenRouter、vLLM、Ollama、各类中转站、本机 Magpie）
  - `responses` — OpenAI Responses API（`/responses`，支持原生工具调用与 `reasoningEffort`）
  - `anthropic` — Anthropic Messages API（`/v1/messages`，支持工具调用与扩展思考）
  - `gemini` — Google Gemini REST API（`/v1beta/models/{model}:generateContent`，支持函数声明）
  - `system_one` — System One 快速结构化决策，同时支持 TypeSafe Jev（`/v1/systemone`）与 OpenAI/Gemini（`/v1/decisions`）的 `noul`、`choice`、`score`、`box`
- **3 种执行引擎**：
  - `agent` — 内置多步编码代理循环（`read_file`、`write_file`、`edit_file`、`delete_file`、`list_dir`、`search_files`、`glob_files`、`run_command`），支持工作区隔离与 `writablePaths` 写白名单、同轮只读工具并发、单步无缝 OMP 回退、长对话自动折叠、`sessionId` 断点续跑、`git diff --stat` 汇总与 System One 写前安全护栏（`guardrailModel`）
  - `direct` — 单轮直连调用（无工具循环，适合 `smol`/`tiny` 轻问答、多模态 `vision` 识图或 `system_one`）
  - `cli` — 外部编码 CLI 桥接（`claude`、`codex`、`opencode` 或自定义命令模板）

### 4. 可视化 Antigravity MCP App 控制台（**agy-mg 模型**）
- **分流角色槽位（OMP `model-roles`）**：直接把已配置模型点选分配到 12 个职能槽位，未绑定槽位自动走代码级回退链。
- **通用「获取模型」+ 勾选批量添加**：输入任意 `baseUrl + apiKey`（支持 `${ENV_VAR}`）点 **「获取模型」**，实时拉取 `/v1/models`（或 `/v1beta/models`），支持搜索过滤、单击填入或勾选批量创建别名。
- **「测试」+「测工具」双探测**：不仅检测接口连通与延迟，还可一键发送极简 `echo_ping` 工具探测，提前确认第三方/中转模型是否真正支持 Function Calling。
- **本机 Magpie 可选增强**：若本机安装了 [Magpie](https://usemagpie.ai)，自动展示路由组（含路由策略与备注）供勾选导入；未安装时自动隐藏，零强依赖。
- **运行记录轨迹**：查看每次模型运行的逐步工具调用、参数、输出、变更文件与 Git Diff。

---

## 快速安装

环境要求：**Node.js >= 20**。

### 方式一：通过 npm 一键安装（推荐，零构建）

```bash
npx agy-mg install-plugin
```

或全局安装 CLI 与插件：

```bash
npm install -g agy-mg
agy-mg install-plugin
```

### 方式二：从源码构建安装

```bash
git clone https://github.com/sgyueran/agy-mg.git
cd agy-mg
npm install
npm run build
npm run install:plugin
```

默认安装到 `~/.gemini/config/plugins/agy-mg`（可通过 `--target <dir>` 指定其他路径）。Antigravity 会自动发现插件；如正在运行，可在插件管理页开启或在 **MCP Servers → `agy-mg_mg`** 确认 6 个工具（`dispatch`、`parallel`、`ask`、`decide`、`models`、`panel`）均已勾选启用。

---

## 配置与安全设计

- 模型配置与插件设置保存于 `${PLUGIN_DATA}/config.json`（独立 CLI 默认 `~/.gemini/config/agy-mg/config.json`，可用 `AGY_MG_DATA_DIR` 覆盖）。
- **环境变量密钥**：`apiKey` 强烈建议填写 `"${OPENAI_API_KEY}"` 等占位符；运行时仅在内存展开，**绝不**落盘明文。
- **全链路脱敏**：MCP 返回值、UI 状态（`app_get_state`）、CLI 输出与 HTTP 报错全部自动掩码或脱敏敏感凭证。
- **权限策略**：`read-only`（只读）、`workspace-write`（工作区内读写与安全命令，拦路径穿越与高危命令）、`full`（不限）。

---

## 独立 CLI 常用命令

```bash
node dist/cli.mjs --help
node dist/cli.mjs models presets
node dist/cli.mjs models fetch --protocol openai --base-url https://api.deepseek.com/v1 --api-key '${DEEPSEEK_API_KEY}'
node dist/cli.mjs models list
node dist/cli.mjs models test worker
node dist/cli.mjs models test-tools worker
node dist/cli.mjs magpie status
node dist/cli.mjs run worker "为 parser 补充单元测试" --cwd . --policy workspace-write
node dist/cli.mjs ask worker "解释一下模块边界"
node dist/cli.mjs decide guard --state "rm -rf build/" --question '{"id":"q1","type":"noul","question":"是否安全？"}'
node dist/cli.mjs runs
```

## 开发与测试

```bash
npm run typecheck
npm test
npm run build
```

## 许可证

[MIT License](./LICENSE)
