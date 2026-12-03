# Changelog

All notable changes to `agy-mg` are documented in this file.

## [0.3.0] - 2026-12-03

### Added
- **Environment Diagnostics (`agy-mg doctor`)**: Self-check across Node version, config permissions, plugin manifest/MCP config, Magpie gateway, and CLI bridges, also exposed via `app_run_doctor` and a one-click Doctor card in the UI panel.
- **Usage, Cache & Cost Telemetry (`agy-mg usage`)**: Aggregates token usage, prompt cache hit ratios, estimated USD spend (`ModelProfile.pricing`), and per-model/per-role breakdowns via CLI (`--days N`), `app_get_usage_stats`, and the console UI.
- **Run Guardrails & Live Cancellation**: Added `maxCostUsd`, `maxTotalTokens`, `maxDurationMs` budgets, 3x/5x stuck-loop detection, `ActiveRunRegistry` with `app_list_active_runs` / `app_cancel_run`, MCP `notifications/progress` streaming during `parallel`, and mid-turn abort recovery with synthetic `tool_result` pairing.
- **Batch File Reading (`read_files`)**: Lets worker agents read multiple files/line ranges in a single tool turn.
- **Adaptive Parallel Summaries & UI Polish**: Scale-aware parallel text summaries, non-blocking toast notifications (`#toast-root`), `syncDraftFromDom()` draft preservation across live polling, `loadRunDetail` race guard, MCP tool annotations (`readOnlyHint`/`idempotentHint`/`openWorldHint`), and improved keyboard/ARIA accessibility.

### Changed
- **Hardened Worker Sandbox & CLI Bridge**: Scrubbed sensitive env vars from `run_command`, enforced fail-closed symlink boundaries and `writablePaths` locking (including CLI bridge policy gating), switched Windows CLI bridges to safe `stdin` delivery with `.cmd` shim unwrapping, and restricted multimodal image reads to workspace/allowlisted paths with magic-byte validation (dropping `.svg`).
- **Smarter Context Compaction & Session Storage**: Switched to sticky 75% → 45% context-window watermark compaction (including oversized `write_file`/`edit_file` payloads), added `sessions/index.json` (`150` cap matching `runs/`), Windows rename-retry durability, and removed hollow image stubs from resumed sessions.
- **Protocol Resilience & Auto-Negotiation**: Added OpenAI HTTP 400 capability auto-negotiation quirks cache, default Gemini SSE streaming with `functionCall.id` and `$ref` schema inlining, paginated Anthropic/Gemini model catalog fetches, HTTP retry for `408`/`500`/`529` with jitter and fixed `Retry-After`, 4 MiB SSE line cap, Anthropic default prompt caching with `cacheCreationInputTokens` accounting, and `response.failed` -> `STREAM_ERROR` mapping.
- **Safer Plugin Install & Config Concurrency**: Added staged install with rollback and Windows locked-directory (`EPERM`) in-place sync fallback, `uninstall-plugin` manifest verification, serialized `config.json` writes with atomic rename, 30s TTL Magpie cache, and `efforts` passthrough.

### Fixed
- Fixed CLI parser missing-value/enum validation and added `target`, `writable-path`, and `image` to `VALUE_FLAGS`.
- Fixed `pre-invocation.mjs` hook false positives inside fenced/inline code blocks and tightened Chinese/English intent matching, `*` selector support, and removal of the stray 13th `lead` role.
- Fixed colon-containing model alias parsing in config/selector resolution and Gemini `rawMeta` fallback handling.

## [0.2.0] - 2026-11-29

### Added
- **OMP 12-Role Orchestration (`model-roles`)**: Full `roleBindings` routing across `default`, `slow`, `plan`, `smol`, `tiny`, `task`, `advisor`, `commit`, `vision`, `designer`, `web`, and `memory`, including code-level fallback chains (`resolveRoleChain`) and native Antigravity built-in model bindings (`native:*`) with bounded thinking levels (`low`, `medium`, `high`, `xhigh`).
- **`/mg-helper` Interactive Setup Skill**: Grill-Me style role-slot wizard (`models(action: "bind_roles")`).
- **Dual-Mode SSE Streaming with Per-Chunk Idle Timeout Reset**: Enabled across `openai`, `responses`, `anthropic`, and `gemini` (`:streamGenerateContent?alt=sse`), including mid-stream `STREAM_ERROR` detection and automatic `stream_options` fallback.
- **Multi-Turn Reasoning & Signature Round-Tripping**: Preserves `reasoning_content` (OpenAI-compatible gateways), Anthropic `thinking` / `redacted_thinking` signatures, and Gemini 2.5/3.x `thoughtSignature`.
- **Anthropic Prompt Caching**: Automatic `cache_control: { type: "ephemeral" }` breakpoints on `system`, tools, and latest user/tool turn.
- **Multimodal Vision Support**: Image attachments (`images` on `dispatch`, `parallel`, `ask`, and CLI `--image`) across all 4 protocols with local file loading and 10 MiB safety cap.
- **Mid-Loop Seamless OMP Fallback**: Retries transient failures (429/502/503/504/TIMEOUT/STREAM_ERROR) inside `agent-loop` without losing prior step work.
- **Worker Engine Upgrades**: Added `glob_files` and `delete_file` tools, enforced `writablePaths` write isolation, concurrent execution for read-only tool turns, long-session context compaction, and automatic disk log rotation (`runs/` and `sessions/`).
- **One-Command npm Plugin Installer**: `npx agy-mg install-plugin` and `agy-mg uninstall-plugin`.
- **UI Telemetry**: Panel & summaries now show cache hit percentages, reasoning tokens, and mid-loop fallback trails, plus batch connectivity testing (`一键测试`) and alias renaming (`renameFrom`).

### Changed
- Raised default `maxTokens` from `8192` to `32768` across presets, Magpie imports, and UI drafts to prevent reasoning truncation errors.
- Preserved `existingSession.systemPrompt` during `sessionId` follow-ups to keep prefix caches warm.
- Slimmed `plugin/rules/AGENTS.md` to ~3.4 KB and removed custom agents (`agents 0`) to preserve Antigravity standard quota billing.
