# agy-mg

[中文文档](./README.md)

**Zero-patch Antigravity official plugin: Multi-protocol worker model dispatcher + interactive `/mg-swarm` hybrid orchestrator.**

`agy-mg` connects any third-party model (`baseUrl + apiKey`, local [Magpie](https://usemagpie.ai) gateway, or external coding CLIs) into Antigravity **without patching binaries or repackaging the app**. Antigravity's native flagship model acts as the **lead planner & reviewer**, while external models run as **coding workers**—and with `/mg-swarm`, you can mix native official models and external workers in the same team via an interactive chat model picker.

## Highlights

- **Zero-Patch & Version-Safe**: Uses Antigravity's official plugin, MCP App, Skill, Rule, and Hook APIs (`agents: 0`, standard Antigravity billing rate). Survives every Antigravity update.
- **OMP 12-Role Auto-Routing (`/mg-swarm` & `/mg-helper`)**: Configure all 12 OMP `model-roles` (`default`, `slow`, `plan`, `smol`, `tiny`, `task`, `advisor`, `commit`, `vision`, `designer`, `web`, `memory`) in the console or via `/mg-helper` interview, with automatic mid-loop fallback and optional native `/swarm` enhancement.
- **5 Wire Protocols (SSE Streaming + Vision + Prompt Caching)**:
  - `openai` (`/chat/completions` — OpenAI, DeepSeek, OpenRouter, vLLM, Ollama, relays, local Magpie; echoes `reasoning_content`)
  - `responses` (`/responses` — OpenAI Responses API with SSE streaming & reasoning effort)
  - `anthropic` (`/v1/messages` — Claude API with Extended Thinking signature round-trip & `ephemeral` prompt caching)
  - `gemini` (`/v1beta/models/{model}:streamGenerateContent?alt=sse` — Google Gemini REST API with `thoughtSignature` preservation)
  - `system_one` (`/v1/systemone` & `/v1/decisions` — fast typed decisions `noul`, `choice`, `score`, `box` + optional pre-write worker guardrails)
- **3 Execution Engines**: Built-in autonomous coding agent loop (`agent` with `read_file`, `write_file`, `edit_file`, `delete_file`, `list_dir`, `search_files`, `glob_files`, `run_command`, `writablePaths` isolation, context compaction, and parallel read-only turns), fast single-turn (`direct`), and external CLI bridges (`cli`: `claude`, `codex`, `opencode`, custom).
- **Antigravity MCP App Control Panel**:
  - Enter any `baseUrl + apiKey` and click **Fetch Models** (`GET /v1/models` or `/v1beta/models`) to search, pick, or batch-import models.
  - One-click **Connectivity Test**, batch **Test All**, and **Tool-Calling Compatibility Probe** (`echo_ping`).
  - Optional selective checkbox import from local Magpie routing groups (auto-hidden when Magpie is not installed).
  - Step-by-step run traces, cache hit rate telemetry, fallback trails, changed files, and `git diff --stat`.

## Quick Start

Requires **Node.js >= 20**.

### Option 1: Install via npm (recommended, zero build)

```bash
npx agy-mg install-plugin
```

### Option 2: Build from source

```bash
git clone https://github.com/sgyueran/agy-mg.git
cd agy-mg
npm install
npm run build
npm run install:plugin
```

Installs into `~/.gemini/config/plugins/agy-mg` by default (override with `--target <dir>`). Make sure all 6 tools (`dispatch`, `parallel`, `ask`, `decide`, `models`, `panel`) are enabled under **MCP Servers → `agy-mg_mg`** in Antigravity.

## Everyday Usage

- **Hybrid multi-model team**: `/mg-swarm Build a JWT login module with unit tests`
- **Role-based delegation**: `@slow:high Refactor the auth middleware and add tests` or `/mg-helper` to configure all 12 OMP role slots
- **Natural alias delegation**: `"Plan this refactor, then hand implementation to worker"` / `"agy mg worker"`

## Security

- Prefer `${ENV_VAR}` placeholders for `apiKey` (expanded only in memory at runtime, never persisted expanded).
- All tool outputs, UI state payloads, CLI outputs, and HTTP errors automatically mask/redact secrets.
- Workspace confinement (`read-only`, `workspace-write`, `full`) guards against path traversal and destructive commands.

## License

[MIT License](./LICENSE)
