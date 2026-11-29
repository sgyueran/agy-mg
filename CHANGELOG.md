# Changelog

All notable changes to `agy-mg` are documented in this file.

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
