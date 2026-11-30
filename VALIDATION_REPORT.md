# `codex-subagent-bridge` 验证报告（Validation Report）

- **日期**：2026-11-29
- **环境**：Windows / Antigravity App `44.9.1`（`hub-2.36.0`）/ OpenAI Codex CLI `0.169.1`（ChatGPT 登录）/ Node.js `v24.19.0` / Git `2.55.0.windows.3`
- **安装路径**：`~/.gemini/config/plugins/codex-subagent-bridge`
- **持久化数据路径**：`~/.gemini/antigravity/plugin_data/codex-subagent-bridge`

> 本报告严格区分 **直接后端/Mock 自动化测试**、**真实 Codex CLI 实测（经已安装插件 MCP）** 与 **Antigravity 真实端到端集成验证**，绝不将未验证项标注为通过。

---

## 1. 验收项总览（14 项对照）

| # | 验证项 | 验证层级 | 结果 | 关键证据 |
| --- | --- | --- | --- | --- |
| 1 | 插件清单与结构严格校验 | 静态严格校验 | **PASS** | `validate-plugin.mjs --strict` 在源码与已安装目录均输出 `0 error(s), 0 warning(s), 0 note(s)`；符合 `https://antigravity.google/schemas/v1/plugin.json`。（注：本机未装独立 `agy` CLI，故用严格等价校验器 + Antigravity LS 实际加载共同验证） |
| 2 | MCP 初始化与工具发现 | Antigravity LS 实测 + 自动化测试 | **PASS** | Antigravity Language Server `GetMcpServerStates` 显示 `codex-subagent-bridge_codex` 状态为 `MCP_SERVER_STATUS_READY`，全部 9 个 `codex_*` 工具注册且 `toolErrors` 全为空；`${PLUGIN_ROOT}` 与 `${PLUGIN_DATA}` 自动展开。 |
| 3 | 复用现有 Codex ChatGPT 认证 | Antigravity 实测 + 后端实测 | **PASS** | `codex_check` 返回 `auth.mode: "chatgpt"`、`authenticated: true`、`openai_api_key_stripped_for_workers: true`；Mock 测试验证 `OPENAI_API_KEY`、`GEMINI_API_KEY`、`ANTIGRAVITY_CSRF_TOKEN`、`GITHUB_TOKEN` 均被剥离。 |
| 4 | 从 Antigravity 实际调用 Codex | **Antigravity 端到端实测** | **PASS** | Antigravity 主模型（Gemini 4 Neon）直接通过 `call_mcp_tool` 调用 `codex-subagent-bridge_codex` 的 `codex_check`、`codex_list_models`、`codex_spawn`（`cx7c5c11830a60`），真实 `gpt-6.2-sol` 读取 `plugin.json` 返回 `AGY_DIRECT_E2E_OK name=codex-subagent-bridge version=1.0.0`（thread `01a2265c-560c-7cf0-bc89-f40a6c309d31`）。 |
| 5 | 显式模型与推理深度选择（不静默替换） | 真实 Codex 实测 + Mock 测试 | **PASS** | 实测显式指定 `gpt-6.2-astra` + `low` 与 `gpt-6.2-sol` + `low` 均按参数执行；Mock 测试验证未核实模型返回 `MODEL_NOT_VERIFIED`、不支持深度返回 `EFFORT_NOT_SUPPORTED`、未知别名返回 `UNKNOWN_ALIAS`。 |
| 6 | 只读仓库分析 | Antigravity 实测 + 真实 Codex 实测 | **PASS** | `cx7c5c11830a60`（Antigravity 直接调用 `sol-low`）与 `cx922901fa5c4c`（`gpt-6.2-astra` / `low`）在 `sandbox: "read-only"` 下分析 `AGY-Antigravity-Codex-Bridge` 并准确返回元数据。 |
| 7 | 一次性可丢弃工作区受控实现 | 真实 Codex 实测 | **PASS** | `cx5c9b99075c41`（`gpt-6.2-sol` / `low`、`sandbox: "workspace-write"`、`use_worktree: true`）在临时 Git 仓库的隔离 worktree 中向 `math.js` 新增 `multiply(a, b)` 并运行 `node -e` 输出 `5 20`，主仓库与未提交文件 `USER_UNCOMMITTED.txt` 保持零改动。 |
| 8 | 独立任务并发执行 | 真实 Codex 实测 + Mock 测试 | **PASS** | 真实 Codex 并发执行 `cx922901fa5c4c`（Astra/工作区 A）与 `cx5c9b99075c41`（Sol/工作区 B）双双成功；Mock 测试验证超出 `max_concurrent` 触发 `CONCURRENCY_LIMIT`。 |
| 9 | 会话续接 (`codex_resume`) | 真实 Codex 实测 + Mock 测试 | **PASS** | 对真实线程 `01a2265a-35f9-7ea0-96aa-706e1def121c` 调用 `codex_resume`，`runs` 增至 2 并准确回显 `RESUME_CONFIRMED_9241`；Mock 测试验证续接时支持切换 `model`/`effort`。 |
| 10 | 取消与失败处理 | 真实 Codex 实测 + Mock 测试 | **PASS** | 真实任务 `cx998a9fcf8ad5` 经 `codex_cancel` 终止为 `cancelled`；Mock 测试验证超时 `TIMEOUT` 及 401 `AUTH_REQUIRED`、429 `QUOTA_EXCEEDED`、403 `PERMISSION_DENIED`、`MODEL_UNAVAILABLE` 结构化分类。 |
| 11 | 工作区与权限隔离 | Mock 测试 + 真实 Codex 实测 | **PASS** | 验证相对路径 `BAD_CWD`、受保护目录（`~/.codex`、`dataDir`）`CWD_DENIED`、`danger-full-access` `SANDBOX_DENIED`、嵌套委托 `RECURSION_DENIED`、同目录并发写 `CONCURRENT_WRITE_CONFLICT`、敏感环境变量剥离及 Git worktree 隔离。 |
| 12 | 至少两个不同工作区可用 | Antigravity LS 实测 + 真实 Codex 实测 | **PASS** | Antigravity `GetAllPlugins` 在项目仓库工作区与系统临时目录（`C:\Windows\Temp`）两个不同工作区均发现全局插件；真实 Codex 同时在主仓库与临时 disposable Git 仓库两个工作区运行成功。 |
| 13 | 新 Antigravity 会话中可用 | **Antigravity 端到端实测** | **PASS** | 通过 `ConversationService/CreateConversation` 创建全新会话（`31618170-a77e-4ea7-8e2e-5808fd4fa8e2`，验后已清理），其 Transcript 证明新会话自动加载了 `codex-subagent-bridge_codex` 的工具 Schema 与 `instructions.md` 并直接发起了 `codex_check` / `codex_list_models` MCP 调用。 |
| 14 | 重启持久化 | **Antigravity 冷重启实测** + 自动化重启测试 | **PASS** | 用户重启 Antigravity 应用后，插件组件（MCP 服务 `codex-subagent-bridge_codex`、全部 9 个工具、2 项技能 `delegate-to-codex` / `cross-model-review`、常驻规则 `rules/AGENTS.md`）均自动完整恢复加载；`codex_check` 返回 `ok: true`，`codex_list` 完整读出重启前派发的任务 `cx7c5c11830a60`（thread `01a2265c-560c-7cf0-bc89-f40a6c309d31`）。同时 Mock 测试 #12 验证了 MCP 进程重启后脱离运行 worker 的存活与注册表对账。 |

---

## 2. 自动化测试明细

### 2.1 零配额自动化测试（`tests/test-core-and-mcp.mjs`）

执行命令：`node .\codex-subagent-bridge\tests\test-core-and-mcp.mjs`  
结果：**12/12 PASSED**

1. Plugin strict manifest & structure validation (`0 error / 0 warning / 0 note`)
2. MCP `initialize`, `ping`, and `tools/list` discover all 9 tools
3. `codex_check` & `codex_list_models` verify ChatGPT auth and custom `config.toml` `model_catalog_json`
4. Strict model/effort validation rejects `MODEL_NOT_VERIFIED`, `EFFORT_NOT_SUPPORTED`, `UNKNOWN_ALIAS`
5. Security guards enforce `BAD_CWD`, `CWD_DENIED`, `SANDBOX_DENIED`
6. Async `codex_spawn`, `client_key` idempotency deduplication, `codex_wait`, `codex_result`, and sensitive env stripping (`leaked_env_keys: []`)
7. `codex_resume` preserves `thread_id` and updates `model`/`effort`
8. Isolated detached Git worktree (`use_worktree: true`) writes inside worktree while keeping primary repo & uncommitted files untouched
9. Concurrency limit (`CONCURRENCY_LIMIT`), overlapping write conflict guard (`CONCURRENT_WRITE_CONFLICT`), and `codex_cancel`
10. `TIMEOUT` and structured failure classification (`AUTH_REQUIRED`, `QUOTA_EXCEEDED`, `PERMISSION_DENIED`, `MODEL_UNAVAILABLE`)
11. Recursion guard (`RECURSION_DENIED`) blocks nested delegation inside a delegated Codex worker
12. MCP server restart persistence and detached worker survival across fresh server instance

### 2.2 真实 Codex CLI 低配额实测（`tests/test-live-smoke.mjs`）

执行命令：`node .\codex-subagent-bridge\tests\test-live-smoke.mjs`（直接加载已安装的 `~/.gemini/config/plugins/codex-subagent-bridge/bridge/server.js`）  
结果：**ALL PASSED**

- `codex_check`: `codex-cli 0.169.1`, `auth_mode: chatgpt`, `http://127.0.0.1:15721/v1/models` HTTP `200`
- `codex_list_models`: 合并 `cc-switch-model-catalog.json`、`models_cache.json`、`live`，核实 10 个可见模型（含 `gpt-6.2-sol`、`gpt-6.2-astra`）
- 并发任务 A（`cx922901fa5c4c`）：`gpt-6.2-astra` / `low`、`read-only`、工作区 `AGY-Antigravity-Codex-Bridge` → `PLUGIN_NAME=codex-subagent-bridge VERSION=1.0.0`（thread `01a2265a-35f9-7ea0-96aa-706e1def121c`）
- 并发任务 B（`cx5c9b99075c41`）：`gpt-6.2-sol` / `low`、`workspace-write`、`use_worktree: true`、临时 Git 仓库 → 新增 `multiply(a, b)` 并执行校验输出 `5 20`，主仓库及未提交文件零改动（thread `01a2265a-3672-7702-9e98-fb40f366f0be`）
- 会话续接（`codex_resume`）：在 `cx922901fa5c4c` 原线程上续接 → `RESUME_CONFIRMED_9241`（`runs: 2`）
- 实时取消（`codex_cancel`）：`cx998a9fcf8ad5` → `cancelling` → `cancelled`

### 2.3 Antigravity 原生插件端到端实测

- `scripts/install.ps1`：幂等安装与二次更新均通过，备份与修改记录保存于 `_install_backup/`；`~/.gemini/config/config.json` 与 `~/.codex/*` 均未改动。
- 实测捕获并修复了一个真实 Windows 环境隐患：当用户主目录 `~/package.json` 含 `"type": "module"` 时，通过为插件添加 `bridge/package.json` (`"type": "commonjs"`) 彻底解决。
- Antigravity 主模型在当前会话通过 `call_mcp_tool` 直接调用 `codex-subagent-bridge_codex`：
  - `codex_check` → `ok: true`, `harness: "antigravity"`, `mode: "chatgpt"`
  - `codex_list_models` → 全部 12 个别名 `verified: true`
  - `codex_spawn` (`cx7c5c11830a60`, `sol-low`, `read-only`) → `AGY_DIRECT_E2E_OK name=codex-subagent-bridge version=1.0.0`，日志落盘至 `~/.gemini/antigravity/plugin_data/codex-subagent-bridge/tasks/cx7c5c11830a60/`
  - `codex_list` → 成功从持久化注册表读出 `cx7c5c11830a60`
