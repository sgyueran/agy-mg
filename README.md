# agy-mg

[English Documentation](./README.en.md)

**让 Antigravity 带上你自己的 DeepSeek、Claude、GPT、Gemini 或本地模型一起干活。**

不用破解客户端、不用打补丁，装完就能在 Antigravity 侧边栏打开可视化面板接入任意第三方 API：让 **Antigravity 官方强模型当“总架构师”** 负责规划和把关，把大量写代码、改样式、补测试、整理文档的活交给 **更便宜或你自带额度的外部模型** 并行完成——实测同规模多代理开发可节省 **60%+ 官方配额**，且 Antigravity 怎么更新都不会失效。

```mermaid
flowchart LR
  U["你提需求<br/>(/mg-swarm 或自然语言)"] --> L["Antigravity 官方模型<br/>拆需求 · 定方案 · 做验收"]
  L -->|日常编码 / 并行子任务| W1["你的外部模型<br/>DeepSeek / GPT / 本地模型"]
  L -->|深度推理 / 界面设计 / 审查| W2["官方模型或强推理模型<br/>Claude / Gemini / 外部强模型"]
  W1 --> V["自动汇总 Diff & 跑测试验收"]
  W2 --> V
```

---

## 它能帮你解决什么问题？

- **官方配额总是不够用**：复杂任务开一次多代理动辄烧掉大量官方额度；用 `agy-mg` 可以把“搬砖写代码、写文档、做总结”分流给 DeepSeek、中转站、Ollama 或本机 [Magpie](https://usemagpie.ai)，把宝贵的官方强模型留给架构和验收。
- **不想折腾补丁/魔改客户端**：完全走 Antigravity 官方插件、MCP App、Skill 与 Hook 机制，**零补丁、不改二进制、不触发自定义代理高倍计费（`agents: 0`）**，官方更新后无需重装补丁。
- **不想每次都手动切模型**：在控制台或 `/mg-helper` 里一次分配好“谁负责规划、谁负责写代码、谁负责审查”，之后直接提需求就会按角色自动派单；某个模型限流、超时或挂掉时，还会**保留当前上下文无缝切到备用模型继续跑**，不会白跑。

---

## 3 分钟快速上手

环境要求：**Node.js >= 20**。

### 第 1 步：安装插件

**方式 A：一句话让 Antigravity 自己装（推荐，不用敲命令）**

直接复制下面这句话发给 Antigravity：

```text
请帮我安装 agy-mg 插件：把 https://github.com/sgyueran/agy-mg.git 克隆到一个独立目录（如 ~/.gemini/antigravity/scratch/agy-mg，不要污染我当前项目），依次执行 npm install、npm run build、npm run install:plugin，安装完成后校验插件目录并告诉我如何启用。
```

**方式 B：手动命令行安装**

```bash
git clone https://github.com/sgyueran/agy-mg.git
cd agy-mg
npm install
npm run build
npm run install:plugin
```

> 默认安装到 `~/.gemini/config/plugins/agy-mg`（支持 `--target <目录>` 自定义路径）。
> *(发布到 npm 后也可直接一行安装：`npx agy-mg install-plugin`。)*

安装完成后，在 Antigravity 插件管理里开启 **`agy-mg`**（若已在运行，重连一下即可；确保 **MCP Servers → `agy-mg_mg`** 下 6 个工具均已勾选）。

### 第 2 步：添加你的模型

在 Antigravity 侧边栏打开 **agy-mg 模型** 控制台：
1. 填入任意服务商的 **`Base URL` + `API Key`**（支持 `${OPENAI_API_KEY}` 这类环境变量写法，不存明文）；
2. 点击 **「获取模型」**，直接勾选想用的模型一键添加；
3. 点 **「一键测试」** / **「测工具」**，确认网络通畅且支持工具调用。

*(如果本机装了 [Magpie](https://usemagpie.ai)，控制台会自动识别你的路由组，勾选即可导入；没装则自动隐藏，零依赖。)*

### 第 3 步：给不同工作分配好模型

在聊天框输入：

```text
/mg-helper
```

助手会像聊天一样分几组问你偏好，帮你在 30 秒内把官方模型和外部模型分配到不同角色里（也可以随时在侧边栏控制台直接点选修改，支持为每个角色单独设思考强度）。

---

## 日常怎么用？（4 句大白话示例）

配置好以后，平时在 Antigravity 聊天框里直接这样说话就行：

| 你想做什么 | 直接怎么输入 | 背后会自动发生什么 |
| :--- | :--- | :--- |
| **多模型组队做大需求** | `/mg-swarm 帮我开发一个任务看板应用并补齐单元测试` | 自动拆分模块和文件边界，按角色把任务并发派给对应模型，写完统一检查 Diff 并跑测试 |
| **让某类角色干活** | `先规划方案，然后让 @task 实现、@advisor 审查` | 按角色分流（支持 `@slow:high`、`@smol` 等简写，也可附加思考强度） |
| **点名某个你配的模型** | `交给 deepseek 把这个模块的重构做了` | 自动识别你在控制台里起的任意模型别名（也兼容 `agy mg <别名>`） |
| **给原生 `/swarm` 提速省额度** | 在控制台顶部打开 **「增强原生 `/swarm`」** | 以后直接用原生 `/swarm` 也会自动按你的角色槽位混合分流，不再打断弹窗 |

---

## 角色分工一览（不用背，按需配几个就行）

`agy-mg` 内置了 12 个常见开发角色槽位——**不用全部填满**，没填的会自动按回退链兜底（比如没配 `tiny` 会自动找 `smol` → `default`）：

| 分组 | 角色 | 一句话说明 | 推荐放什么模型 |
| :--- | :--- | :--- | :--- |
| **主力干活** | `default` / `task` | 日常主力写代码、并行子任务搬砖 | 性价比高的主力编码模型（如 DeepSeek、GPT、Sonnet） |
| **大脑把关** | `plan` / `slow` / `advisor` | 架构规划、疑难排错、只读代码审查 | 最强的推理模型（如官方原生强模型、Opus、Pro） |
| **轻量提速** | `smol` / `tiny` / `commit` / `memory` | 写注释、格式化、生成提交信息、总结记忆 | 极速便宜的小模型（如 Flash、Mini、Haiku） |
| **专项能力** | `designer` / `vision` / `web` | 前端 UI、看图/截图分析、联网检索 | 擅长前端、多模态识图或带联网能力的模型 |

> 绑定了 Antigravity 原生模型（`native:*`）的角色会直接走官方原生会话和内置代理，**不会绕路外部请求**。

---

## 为什么放心用？

- **零补丁，不封号风险**：严格使用 Antigravity 官方插件协议与内置代理，不篡改客户端文件。
- **密钥安全**：推荐在 `API Key` 填 `${ENV_VAR}` 环境变量占位符，仅在内存展开、绝不落盘明文；所有报错、日志和界面回传均自动脱敏。
- **写操作可控**：支持 `read-only`（只读）、`workspace-write`（锁定工作区 + 拦截危险命令 + 可选 `writablePaths` 写白名单）、`full` 三档权限，还可接入 System One 做写前安全护栏。

---

<details>
<summary><strong>进阶技术细节（协议支持、流式与缓存、命令行用法）— 点击展开</strong></summary>

### 支持的 5 种协议与 3 种引擎
- **协议**：
  - `openai` — OpenAI Chat Completions（OpenAI、DeepSeek、OpenRouter、vLLM、Ollama、各类中转站、Magpie；自动在兼容网关保留 `reasoning_content`）
  - `responses` — OpenAI Responses API（原生工具调用与 `reasoningEffort`）
  - `anthropic` — Anthropic Messages API（支持 Extended Thinking `signature` 保留与 `ephemeral` Prompt Caching 断点）
  - `gemini` — Google Gemini REST API（支持 `:streamGenerateContent?alt=sse` 与 `thoughtSignature` 保留）
  - `system_one` — System One 快速结构化决策（`/v1/systemone` & `/v1/decisions`，支持 `noul`/`choice`/`score`/`box` 与写前安全护栏）
- **引擎**：
  - `agent`：内置编码代理循环（`read_file`、`read_files`、`write_file`、`edit_file`、`delete_file`、`list_dir`、`search_files`、`glob_files`、`run_command`），支持 SSE 流式按块重置空闲超时、同轮只读工具并发、单步无缝 OMP 回退、75%→45% 水位自动折叠、成本/Token/耗时与死循环护栏、运行中取消与进度推送、`sessionId` 续跑、自动日志轮转、多模态图片输入（`images`）与 `writablePaths` 写隔离。
  - `direct`：单轮直连问答/识图/决策（无工具循环）。
  - `cli`：桥接本机外部编码 CLI（`claude`、`codex`、`opencode` 或自定义命令）。

### 独立 CLI 常用命令

```bash
agy-mg --help
agy-mg install-plugin [--target <dir>]
agy-mg doctor
agy-mg usage [--days 7]
agy-mg models list
agy-mg models fetch --protocol openai --base-url https://api.deepseek.com/v1 --api-key '${DEEPSEEK_API_KEY}'
agy-mg models test worker
agy-mg models test-tools worker
agy-mg run worker "为 parser 补充单元测试" --cwd . --policy workspace-write --writable-path tests/
agy-mg ask vision "分析这张界面截图的布局问题" --image ./screenshot.png
agy-mg runs
```

### 本地开发与测试

```bash
npm run typecheck
npm test
npm run build
```

</details>

## 许可证

[MIT License](./LICENSE)
