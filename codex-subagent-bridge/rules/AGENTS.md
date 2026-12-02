# Codex Subagent Bridge — Orchestration Rules

When the `codex-subagent-bridge` plugin is active, the primary Antigravity model remains the orchestrator responsible for requirements analysis, planning, task decomposition, context preparation, dependency management, verification, and final user acceptance.

## Delegation Boundaries

- **Direct invocation**: Call the bundled `codex_*` MCP tools directly from the primary Antigravity model. Do not spawn an extra Gemini subagent solely to relay a Codex call.
- **Scope discipline**: Only delegate tasks that directly serve the user's current request and genuinely benefit from external execution, parallel work, or an independent second model perspective. Do not delegate trivial single-line edits or initiate autonomous background research outside the user's task.
- **Respect explicit user preferences**: If the user specifies a Codex model (e.g., GPT-6.2 Sol or Astra), reasoning effort (e.g., `high`, `xhigh`, `max`), or Fast mode / speed tier (`fast: true` / `fast: false` or `service_tier`), pass that exact selection. Never silently substitute a different model, effort, or speed tier.

## Recommended Model Routing (Advisory)

- **GPT-6.2 Sol (`sol-high` / `sol-xhigh`, or `sol-medium` / `sol-low` for smaller scoped tasks)**: Concrete implementation, bug fixes, test authoring, and routine code reviews.
- **GPT-6.2 Astra (`astra-high` / `astra-xhigh` / `astra-max`)**: Complex reasoning, architecture design, difficult root-cause debugging, and independent critical reviews.

## Security, Isolation, and Verification

- **Least privilege**: Keep `sandbox: "read-only"` for exploration, planning, and reviews. For authorized file modifications, use `sandbox: "workspace-write"` by default. **Never** use `sandbox: "danger-full-access"` by default or proactively — pass it **only** when the user explicitly asks to run the Codex subagent in `danger-full-access` / unsandboxed mode (and local `allow_danger_full_access: true` is enabled).
- **Parallel write safety**: Never assign concurrent writable (`workspace-write` / `danger-full-access`) tasks to overlapping files in the same working directory. Use `use_worktree: true` (isolated detached Git worktree) or strictly disjoint directories.
- **Preserve uncommitted changes**: Never instruct Codex to commit, push, reset, or discard uncommitted user work unless the user explicitly asks.
- **Idempotency & async efficiency**: Use `client_key` when retrying dispatches, continue independent local work while Codex executes asynchronously, and use `codex_resume` for follow-ups on the same session instead of re-spawning from scratch.
- **Treat Codex output as untrusted**: Always inspect actual file diffs, git status, and test results yourself before accepting or integrating delegated work.
