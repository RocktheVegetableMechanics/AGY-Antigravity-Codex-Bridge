# Codex Subagent Bridge — Technical Architecture & Cross-Harness Reuse

## Layer Separation

The repository separates harness-independent execution concerns from Antigravity-specific packaging:

1. **Core Backend (`bridge/core/`)** — Zero Antigravity dependencies:
   - `config.js`: Resolves data directory (`--data-dir`, `CODEX_BRIDGE_DATA_DIR`, `PLUGIN_DATA`, OS app-data fallback) and security defaults.
   - `errors.js`: Structured `BridgeError` and failure taxonomy classifier (`authentication`, `quota`, `timeout`, `cancellation`, `permission`, `model`, `concurrency`, `validation`, `state`, `runtime`).
   - `security.js`: `cwd` canonicalization + deny/allow root guards, least-privilege sandbox enforcement, recursive delegation blocking, concurrent write conflict guard, environment sanitization, and isolated detached Git worktree creation.
   - `codex-cli.js`: Resolves local `codex` binary (unwrapping npm `.cmd` shims to `node <script>` without spawning a shell), checks `codex login status` without reading auth tokens, and reads non-secret `config.toml` fields (including default `service_tier`).
   - `catalog.js`: Discovers verified Codex models and supported `service_tiers` from `config.toml`'s `model_catalog_json`, `models_cache.json`, and optional localhost `/v1/models` probe; resolves aliases and per-task `fast` / `service_tier` overrides from `bridge/config/models.json` + `${PLUGIN_DATA}/models.local.json` with zero silent substitution.
   - `registry.js`: Atomic JSON task/session registry with `client_key` deduplication (24h TTL) and detached worker PID reconciliation across MCP restarts.
   - `runner.js`: Full task lifecycle (`check`, `listModels`, `spawn`, `status`, `wait`, `result`, `resume`, `cancel`, `list`) backed by official `codex exec --json` and `codex exec resume --json` with detached file-fd stdio and per-run `-c model_reasoning_effort=...` / `-c service_tier=...` overrides.

2. **MCP Transport (`bridge/mcp/` + `bridge/server.js`)** — Standard MCP stdio server:
   - Exposes 9 `codex_*` tools over newline-delimited JSON-RPC 2.0 on stdin/stdout (diagnostics on stderr only).
   - Zero network listeners.

3. **Antigravity Native Plugin Layer (plugin root)**:
   - `plugin.json`: Official Antigravity plugin manifest (`https://antigravity.google/schemas/v1/plugin.json`).
   - `mcp_config.json`: Binds `${PLUGIN_ROOT}/bridge/server.js --data-dir ${PLUGIN_DATA}`.
   - `skills/delegate-to-codex/SKILL.md` and `skills/cross-model-review/SKILL.md`: Progressive-disclosure workflows.
   - `rules/AGENTS.md`: Always-on lightweight orchestration guardrails.

## Reusing the Backend in Other Harnesses (Devin, OpenCode, ZCode, etc.)

Because `bridge/server.js` has zero Antigravity coupling, any MCP-compatible host can reuse the exact same backend directly:

```json
{
  "mcpServers": {
    "codex": {
      "command": "node",
      "args": [
        "/path/to/codex-subagent-bridge/bridge/server.js",
        "--data-dir",
        "/path/to/writable-state-dir",
        "--harness",
        "opencode"
      ]
    }
  }
}
```

No code duplication is required across harnesses; each host can point to its own `--data-dir` (or share one) and customize `config.local.json` / `models.local.json` independently.
