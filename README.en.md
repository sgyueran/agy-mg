# agy-mg

[中文文档](./README.md)

**Let Antigravity team up with your own DeepSeek, Claude, GPT, Gemini, or local models—without patching the app.**

`agy-mg` is a zero-patch official Antigravity plugin with a built-in visual console. Keep **Antigravity's flagship native model as the architect & reviewer**, and delegate everyday coding, UI styling, tests, docs, and summaries to **any third-party API, local [Magpie](https://usemagpie.ai) gateway, or external coding CLI**—cutting native quota usage by **60%+** in multi-agent workflows while surviving every Antigravity update.

```mermaid
flowchart LR
  U["Your prompt<br/>(/mg-swarm or natural language)"] --> L["Antigravity Native Model<br/>Plans · Coordinates · Reviews"]
  L -->|Coding / Parallel subtasks| W1["Your External Models<br/>DeepSeek / GPT / Local LLMs"]
  L -->|Deep reasoning / UI / Audit| W2["Native or Flagship Models<br/>Claude / Gemini / Strong APIs"]
  W1 --> V["Unified Diff & Test Verification"]
  W2 --> V
```

---

## Why Use `agy-mg`?

- **Save Native Quota**: Offload heavy code generation, boilerplate, docs, and summaries to cheaper or subscription-backed APIs while keeping Antigravity's strongest model on planning and final review.
- **Zero Patching, Standard Billing**: Built 100% on Antigravity's official plugin, MCP App, Skill, Rule, and Hook APIs (`agents: 0`, standard Antigravity billing rate). Never breaks when Antigravity updates.
- **Set Once, Auto-Route Everywhere**: Assign models to roles once (in the sidebar console or via `/mg-helper`), then just describe tasks normally. If a provider rate-limits, times out, or drops mid-run, `agy-mg` **seamlessly falls back to the next model without losing prior steps**.

---

## Quick Start (3 Minutes)

Requires **Node.js >= 20**.

### 1. Install the plugin

**Option A: One-sentence auto-install in Antigravity (Recommended)**

Paste this straight into Antigravity chat:

```text
Please install the agy-mg plugin for me: clone https://github.com/sgyueran/agy-mg.git into a separate folder (e.g. ~/.gemini/antigravity/scratch/agy-mg, outside my current project), run npm install, npm run build, and npm run install:plugin, validate the installed plugin, and tell me how to enable it.
```

**Option B: Manual terminal install**

```bash
git clone https://github.com/sgyueran/agy-mg.git
cd agy-mg
npm install
npm run build
npm run install:plugin
```

> Installs to `~/.gemini/config/plugins/agy-mg` by default (use `--target <dir>` to override).
> *(Once published to npm, you can also install in one command: `npx agy-mg install-plugin`.)*

Enable **`agy-mg`** in Antigravity's Plugins Manager and make sure all 6 tools (`dispatch`, `parallel`, `ask`, `decide`, `models`, `panel`) are checked under **MCP Servers → `agy-mg_mg`**.

### 2. Add your models

Open the **agy-mg** panel in Antigravity's sidebar:
1. Enter any provider's **`Base URL` + `API Key`** (supports `${ENV_VAR}` placeholders so secrets stay out of config files).
2. Click **Fetch Models**, check the ones you want, and add them in one click.
3. Run **Test All** / **Test Tools** to confirm connectivity and function-calling support.

*(If [Magpie](https://usemagpie.ai) is installed locally, routing groups appear automatically for selective import; otherwise the section stays hidden.)*

### 3. Assign roles

Run `/mg-helper` in chat for a quick guided interview to map your native and external models to roles—or click any slot directly in the console panel.

---

## Everyday Usage

| What you want | What to type | What happens |
| :--- | :--- | :--- |
| **Multi-model team delivery** | `/mg-swarm Build a Kanban app with unit tests` | Splits work into isolated file scopes, runs assigned models in parallel, and verifies diffs/tests |
| **Call a specific role** | `Plan first, then let @task implement and @advisor review` | Routes by role (`@slow:high`, `@smol`, etc., with optional thinking level) |
| **Call any custom alias** | `Hand this refactor to deepseek` | Dynamically matches any alias you configured (also supports `agy mg <alias>`) |
| **Upgrade native `/swarm`** | Toggle **Enhance native `/swarm`** in the panel | Native `/swarm` automatically uses your console role bindings with zero popups |

---

## Role Overview (Configure Only What You Need)

Unbound slots automatically fall back along sensible chains (e.g. `tiny -> smol -> default`), so you only need to bind a few models to get started:

| Group | Roles | Purpose | Best fit |
| :--- | :--- | :--- | :--- |
| **Core Coding** | `default`, `task` | Everyday coding & parallel worker tasks | Fast, cost-effective coding models (DeepSeek, GPT, Sonnet) |
| **Planning & Review** | `plan`, `slow`, `advisor` | Architecture, hard debugging, read-only code review | Strongest reasoning models (native flagship, Opus, Pro) |
| **Fast & Light** | `smol`, `tiny`, `commit`, `memory` | Quick edits, commit messages, summaries, memory | Ultra-fast lightweight models (Flash, Mini, Haiku) |
| **Specialists** | `designer`, `vision`, `web` | Frontend UI, image/screenshot analysis, web lookup | UI-strong, multimodal vision, or search-enabled models |

---

<details>
<summary><strong>Technical Details (Protocols, Streaming, Caching, Security & CLI)</strong></summary>

- **5 Protocols**: `openai` (`/chat/completions` + `reasoning_content`), `responses` (`/responses`), `anthropic` (`/v1/messages` + Extended Thinking signature round-trip + `ephemeral` prompt caching), `gemini` (`:streamGenerateContent?alt=sse` + `thoughtSignature`), and `system_one` (`/v1/systemone` & `/v1/decisions` typed decisions & pre-write guardrails).
- **3 Engines**:
  - `agent`: Multi-step coding loop (`read_file`, `read_files`, `write_file`, `edit_file`, `delete_file`, `list_dir`, `search_files`, `glob_files`, `run_command`), SSE streaming with per-chunk idle timeout reset, mid-loop OMP fallback, parallel read-only tool turns, 75%→45% context compaction, cost/token/duration & stuck-loop guardrails, live run cancellation & MCP progress notifications, `writablePaths` isolation, multimodal `images`, and disk log rotation.
  - `direct`: Fast single-turn prompt / vision / decision call.
  - `cli`: External CLI bridge (`claude`, `codex`, `opencode`, custom).
- **Diagnostics & Telemetry**: Built-in `agy-mg doctor` environment self-check and `agy-mg usage [--days N]` token/cache/cost dashboard (also available directly in the sidebar panel).
- **Security**: `${ENV_VAR}` secrets are expanded only in memory; all tool outputs, UI state, logs, and errors redact credentials; `run_command` scrubs sensitive env vars; workspace confinement blocks symlink escapes, path traversal, and destructive commands.

</details>

## License

[MIT License](./LICENSE)
