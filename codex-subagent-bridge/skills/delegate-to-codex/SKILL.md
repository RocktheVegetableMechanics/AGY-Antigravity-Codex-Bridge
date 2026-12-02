---
name: delegate-to-codex
description: >-
  Delegate concrete implementation, debugging, testing, architecture analysis,
  or independent research tasks to OpenAI Codex (GPT-6.2 Sol and Astra) as
  asynchronous external subagents via the codex_* MCP tools. Use when a task
  benefits from cross-harness execution, parallel coding, or an independent
  GPT-6.2 perspective, or when the user explicitly asks to invoke Codex, Sol,
  or Astra.
---

# Delegate to Codex Subagents

Use the bundled `codex` MCP server to dispatch work to the local OpenAI Codex CLI (`codex exec` / `codex exec resume`) running as an independent coding agent with its own context window, tools, and ChatGPT-authenticated session lifecycle.

## 1. Preflight (Only When Needed)

- Call `codex_check` if you suspect Codex CLI, ChatGPT authentication, or the local endpoint is unhealthy.
- Call `codex_list_models` when verifying exact model slugs, supported reasoning efforts (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`), Fast mode / service tier support, or available aliases.

## 2. Choose Model & Reasoning Effort

Choose dynamically based on task complexity (always honoring explicit user requests):

| Alias | Model + Effort | Best Fit |
| --- | --- | --- |
| `sol-low` / `sol-medium` | `gpt-6.2-sol` (`low` / `medium`) | Scoped repo exploration, quick checks, routine small edits |
| `sol-high` | `gpt-6.2-sol` (`high`) | Concrete implementation, debugging, tests, routine code reviews |
| `sol-xhigh` | `gpt-6.2-sol` (`xhigh`) | Harder multi-file implementation or deep bug fixing |
| `sol-max` | `gpt-6.2-sol` (`max`) | Maximum-depth Sol reasoning (high quota cost) |
| `astra-high` | `gpt-6.2-astra` (`high`) | Architecture design, complex reasoning, difficult debugging |
| `astra-xhigh` | `gpt-6.2-astra` (`xhigh`) | Independent critical reviews, high-stakes planning, subtle root-cause analysis |
| `astra-max` | `gpt-6.2-astra` (`max`) | Maximum-depth Astra audit (very high quota cost) |

You may pass `alias` alone, `alias` + `effort` override, or explicit `model` + `effort`. Unknown models, unsupported efforts, or unsupported service tiers are rejected by the bridge without silent substitution.

### Dynamic Fast Mode (Per-Delegation Speed Tier)

You can dynamically enable or disable Codex Fast mode on any `codex_spawn` or `codex_resume` call without modifying `~/.codex/config.toml`:

- `fast: true` — Explicitly enable Fast mode for this task/turn (maps to the model's Fast `service_tier`, e.g. `priority`; faster turnaround, higher quota usage).
- `fast: false` — Explicitly disable Fast mode and force standard speed (`service_tier: "default"`), even if `~/.codex/config.toml` sets a global Fast/priority tier.
- Omit both `fast` and `service_tier` — Inherit `~/.codex/config.toml` on `codex_spawn` (or inherit the existing task's tier on `codex_resume`).
- `service_tier` — Optional explicit tier override (`"priority"`, `"fast"`, `"default"`, `"flex"`). Passing conflicting `fast` and `service_tier` values is rejected.

## 3. Prepare a Self-Contained Task Spec

Codex starts with a fresh session and reads the workspace itself. Do **not** paste the entire conversation or full source files. Provide:

- `task`: Clear goal, scope, and concrete acceptance criteria.
- `cwd`: Absolute path to the target workspace.
- `context`: Only the architectural background or prior decisions Codex cannot infer from disk.
- `constraints`: Explicit non-goals, style/API constraints, and "do not commit/push".
- `files`: Key file paths to inspect or modify.
- `deliverables`: Required outputs, tests to run, and report format.
- `client_key`: Deterministic idempotency key (e.g. `<feature>-<step>-v1`) to avoid duplicate runs on retries.

## 4. Enforce Least-Privilege Sandbox & Parallel Isolation

- **Read-only by default**: Omit `sandbox` or pass `sandbox: "read-only"` for analysis, planning, and reviews.
- **Authorized edits (default write mode)**: Pass `sandbox: "workspace-write"` by default whenever file edits are authorized by the user's request.
- **Explicit opt-in full access (`danger-full-access`)**: **Never** use `sandbox: "danger-full-access"` by default or on your own initiative. Pass it **only** when the user explicitly requests running Codex in `danger-full-access` / unsandboxed mode (requires local opt-in `{"allow_danger_full_access": true}` in `${PLUGIN_DATA}/config.local.json`; otherwise blocked with `SANDBOX_DENIED`).
- **Parallel writes**: When running multiple writable (`workspace-write` / `danger-full-access`) tasks concurrently against the same Git repo — or when protecting uncommitted user changes — pass `use_worktree: true`. The bridge creates an isolated detached Git worktree under `${PLUGIN_DATA}/worktrees/<task_id>` at `HEAD`, leaving the user's working tree untouched.

## 5. Asynchronous Lifecycle Pattern

Prefer non-blocking orchestration so you can continue independent work while Codex executes:

1. `codex_spawn(...)` → returns stable `task.id` immediately (or pass `wait: true` for short bounded tasks).
2. Continue independent planning, reading, or parallel `codex_spawn` calls.
3. `codex_status({ id })` to inspect progress events and token usage without blocking.
4. `codex_wait({ id, timeout_ms })` (bounded up to 300s; safe to call repeatedly — the detached worker keeps running).
5. `codex_result({ id })` to collect `last_message`, `git_changes`, `worktree` path, structured error metadata, and verbose log artifact paths.
6. `codex_resume({ id, task: "..." })` for follow-up revisions or extra tests on the same Codex session (reuses context and saves quota).
7. `codex_cancel({ id })` to terminate a stuck or no-longer-needed worker cleanly.

## 6. Verification and Integration (Mandatory)

Treat every Codex result as an **untrusted work product**:

- Inspect actual modified files and `git diff` (in `cwd` or the isolated `worktree.worktree_root`).
- Re-run critical tests or build checks yourself before claiming success.
- If `use_worktree: true` was used, review and selectively apply/merge verified changes into the user's workspace without clobbering uncommitted edits, then inform the user of the worktree path or clean it up.
- If a task fails, inspect `error_code` and `error_category` (`authentication`, `quota`, `timeout`, `cancellation`, `permission`, `model`, `runtime`) and report the exact blocker rather than retrying blindly.
