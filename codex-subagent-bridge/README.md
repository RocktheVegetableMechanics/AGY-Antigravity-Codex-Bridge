# Codex Subagent Bridge

Native Antigravity plugin that lets any Antigravity orchestrator model (including Gemini 4 Neon and Carbon) autonomously delegate engineering, debugging, architecture, and review tasks to OpenAI Codex models (**GPT-6.2 Sol** and **GPT-6.2 Astra**) running inside the local **OpenAI Codex CLI** harness.

## Key Capabilities

- **True Cross-Harness Delegation**: Codex runs as an independent coding agent (`codex exec` / `codex exec resume`) with its own context, tools, reasoning effort, and session lifecycle.
- **Zero-Dependency Local MCP Server**: Pure Node.js (>= 18) stdio server bundled inside `${PLUGIN_ROOT}/bridge/`, storing persistent task state and verbose logs in `${PLUGIN_DATA}`.
- **Existing ChatGPT Authentication Reuse**: Uses your installed Codex CLI login (`codex login status`), never extracts or logs tokens, and strips API-billing environment variables (`OPENAI_API_KEY`, etc.) from delegated workers so it never silently falls back to OpenAI API billing.
- **Strict Model, Reasoning & Fast Mode Controls**: Verified model catalog discovery with configurable aliases (`sol-low`..`sol-max`, `astra-low`..`astra-max`), per-delegation Fast mode toggle (`fast: true` / `fast: false` or explicit `service_tier`), and zero silent substitution.
- **Least-Privilege Security & Parallel Isolation**: Defaults to `read-only` (and `workspace-write` for standard authorized edits), keeps `danger-full-access` disabled by default unless explicitly opted in via `${PLUGIN_DATA}/config.local.json`, enforces directory/recursion/concurrency guards, blocks overlapping unisolated writes, and supports detached Git worktrees (`use_worktree: true`).

## Included Components

- **MCP Server (`codex`)**: `codex_check`, `codex_list_models`, `codex_spawn`, `codex_status`, `codex_wait`, `codex_result`, `codex_resume`, `codex_cancel`, `codex_list`.
- **Skills**:
  - `/delegate-to-codex`: End-to-end asynchronous task delegation, model routing, worktree isolation, and result verification workflow.
  - `/cross-model-review`: Independent cross-model design, security, and diff review pairing Antigravity with GPT-6.2 Astra/Sol.
- **Rules (`rules/AGENTS.md`)**: Lightweight orchestration boundaries, least-privilege defaults, and untrusted-output verification rules.

## Prerequisites

1. Node.js 18 or later on `PATH`.
2. OpenAI Codex CLI (`codex`) installed and authenticated via ChatGPT (`codex login`).
