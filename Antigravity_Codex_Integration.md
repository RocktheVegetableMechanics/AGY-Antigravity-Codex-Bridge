# Antigravity × OpenAI Codex 原生插件集成指南（`codex-subagent-bridge`）

> **版本**：`1.2.0` ｜ **更新日期**：2026-12-02  
> **运行环境**：Windows 11 / Antigravity App `44.9.1`（Language Server `hub-2.36.0`）/ OpenAI Codex CLI `0.172.0`（ChatGPT 登录）/ Node.js `v24.19.0`  
> **状态**：**已构建、全局安装并完成端到端实测验证**

本插件让 Antigravity 中任意兼容主模型（包括 **Gemini 4 Neon**、**Carbon** 等）作为**编排者（Orchestrator）**，通过标准 MCP 工具将具体编码、调试、测试、架构设计与独立评审任务自主委托给本机运行的 **OpenAI Codex CLI** 外部子代理（**GPT-6.2 Sol**、**GPT-6.2 Astra** 等）。

这是**跨 Harness 多代理协作集成**，而非模型提供方代理：Codex 保持独立的会话上下文、工具执行循环、沙箱策略、推理深度配置与线程生命周期；Antigravity 主模型始终保留需求理解、规划拆解、结果审查与最终验收职责。

---

## 1. 架构设计与技术选型依据

### 1.1 四种实现路径对比

| 方案 | 实测调研结论 | 决策 |
| --- | --- | --- |
| **1. 适配已有三方跨 Harness 桥（如 `adubkov/agent-bridge` 或已有单文件桥）** | `github.com/adubkov/agent-bridge` 不存在（该作者主要维护 Zabbix 项目）；社区同类桥（如 `raysonmeng/agent-bridge`）面向双向 Claude↔Codex 实时消息且耦合额外依赖；早期单文件 Devin-Codex 桥绑定特定宿主变量与提示词、缺少 `config.toml` `model_catalog_json` 自动识别、缺少 Git worktree 隔离与并发写冲突拦截。 | **借鉴成熟经验，但不直接耦合**；重新模块化构建跨 Harness 复用后端。 |
| **2. 官方 Codex SDK (`@openai/codex-sdk`)** | npm 最新版 `0.172.0` 强依赖 `@openai/codex@0.172.0`（会在 `node_modules` 重复拉取 100MB+ 二进制并与本机 `0.169.1` 版本割裂），底层依然封装 `codex exec`，且默认使用管道 stdin/stdout，MCP 重启时子进程随管道关闭中断，不利于 Windows 进程树取消与零依赖插件分发。 | 不采用 |
| **3. 零依赖模块化 MCP 服务器封装官方非交互 `codex exec` / `codex exec resume`** | 直接调用本机已安装的官方 `codex exec --json` 与 `codex exec resume --all --json`，零 npm 依赖（纯 Node.js ≥ 18 标准库）；通过 `detached` + 文件描述符重定向让长任务在 MCP 重连后继续存活；全面掌控环境脱敏、沙箱强制、目录守卫、并发写拦截、独立 Git worktree 与结构化错误分类。 | **采用（最佳可靠性与可维护性）** |
| **4. Codex App Server (`codex app-server`)** | `codex app-server --help` 明确标注 `[experimental]`，且 `codex doctor` 显示本机 daemon socket 当前处于 `stale or unreachable`；官方 Codex 文档亦建议后台任务/自动化场景优先使用 `codex exec` / SDK。 | 不采用 |

### 1.2 分层架构图（支持未来跨 Harness 复用）

```text
Antigravity 主模型（Gemini 4 Neon / Carbon 等）
  ├─ 常驻规则：rules/AGENTS.md（直接调用 codex_*，不增加额外 Gemini 中转层）
  ├─ 按需技能：skills/delegate-to-codex/SKILL.md、skills/cross-model-review/SKILL.md
  └─ 原生插件 MCP（codex-subagent-bridge_codex，纯 stdio JSON-RPC 2.0，零网络监听）
        └─ ${PLUGIN_ROOT}/bridge/server.js --data-dir ${PLUGIN_DATA}
              ├─ bridge/mcp/      (MCP stdio 传输 + 9 个 codex_* 工具定义)
              ├─ bridge/core/     (完全独立于 Antigravity，可供 Devin/OpenCode/ZCode 复用)
              │    ├─ config.js   (参数/环境/PLUGIN_DATA 解析，配置覆写)
              │    ├─ security.js (cwd 白/黑名单、沙箱强制、防递归、并发写拦截、环境脱敏、Git worktree)
              │    ├─ codex-cli.js(npm .cmd shim 解包免 shell、ChatGPT 认证诊断、config.toml 只读解析)
              │    ├─ catalog.js  (合并 model_catalog_json + models_cache + live 探测，拒绝静默替换)
              │    ├─ registry.js (原子落盘 registry.json、client_key 幂等去重、重启 PID 对账)
              │    ├─ runner.js   (detached 文件句柄启动 codex exec/resume、超时/进程树终止、git 摘要)
              │    └─ errors.js   (认证/配额/超时/取消/权限/模型/并发 结构化错误分类)
              └─ 本机 OpenAI Codex CLI 0.169.1（ChatGPT 订阅认证）
```

> **跨 Harness 复用说明**：`bridge/` 目录无任何 Antigravity 专属代码。未来若需在 Devin、OpenCode、ZCode 等 MCP 宿主中复用同一后端，只需在对应宿主的 MCP 配置中运行 `node <path>/bridge/server.js --data-dir <state_dir> --harness <name>`，无需复制核心实现。本次任务未改动上述其他宿主配置。

---

## 2. 安装目录与文件清单

| 组件 | 路径 |
| --- | --- |
| **源码仓库** | `<repo-root>/`（即本仓库根目录） |
| **原生插件源码包** | `<repo-root>/codex-subagent-bridge/` |
| **全局插件安装目录 (`${PLUGIN_ROOT}`)** | `~/.gemini/config/plugins/codex-subagent-bridge/` |
| **持久化运行数据 (`${PLUGIN_DATA}`)** | `~/.gemini/antigravity/plugin_data/codex-subagent-bridge/` |
| **安装/卸载备份与修改记录** | `<repo-root>/_install_backup/`（已被 `.gitignore` 忽略，仅保留在本地） |
| **模型别名配置** | `${PLUGIN_ROOT}/bridge/config/models.json`（用户自定义覆写：`${PLUGIN_DATA}/models.local.json`） |
| **本地策略覆写（可选）** | `${PLUGIN_DATA}/config.local.json`（可调 `max_concurrent`、`allowed_roots`、`default_timeout_ms` 等） |

> **关键兼容说明**：若用户主目录存在包含 `"type": "module"` 的 `~/package.json`，Node.js 可能会误将子目录脚本识别为 ESM。本插件内置了 `bridge/package.json`（显式声明 `"type": "commonjs"`），彻底避免安装到 `~/.gemini/config/plugins/` 后出现模块类型冲突。

---

## 3. 可用 MCP 工具与已验证模型

### 3.1 MCP 工具列表（服务名：`codex-subagent-bridge_codex`）

| 工具名 | 职责 | 关键参数 |
| --- | --- | --- |
| `codex_check` | 检查 Codex CLI、ChatGPT 登录态、endpoint 连通性、数据目录可写性与并发容量 | 无 |
| `codex_list_models` | 列出经本机目录核实的模型 slug、支持的推理深度、Fast 模式 / `service_tiers`、别名表与登录态 | `include_hidden` |
| `codex_spawn` | 异步派发外部 Codex 任务并返回稳定任务 ID（`cx<12hex>`） | `task`, `cwd`, `alias` / `model`+`effort`, `fast` / `service_tier`, `sandbox`, `use_worktree`, `context`, `constraints`, `files`, `deliverables`, `timeout_ms`, `client_key`, `wait` |
| `codex_status` | 查看任务状态、最近进度事件、Token 用量与错误摘要（非阻塞） | `id` |
| `codex_wait` | 有界等待任务完成（默认 120s，上限 300s；超时返回后后台 worker 继续运行） | `id`, `timeout_ms` |
| `codex_result` | 获取结构化结果（最终消息、结构化错误码/类别、git 变更摘要、worktree 路径、日志产物路径） | `id` |
| `codex_resume` | 在同一 Codex 会话/线程（`thread_id`）上追加后续任务，保留上下文并支持动态切换模型/深度/Fast 模式 | `id`, `task`, `alias`/`model`/`effort`, `fast`/`service_tier`, `wait` |
| `codex_cancel` | 终止运行中的 Codex 任务及其整个进程树（Windows `taskkill /T /F`） | `id` |
| `codex_list` | 列出历史及运行中的委托任务 | `status`, `limit` |

### 3.2 已验证模型与可配置别名（2026-11-29 实测核实）

经本机 `cc-switch-model-catalog.json`、`models_cache.json` 与 `http://127.0.0.1:15721/v1/models` 联合核实：

- **`gpt-6.2-sol`**（`GPT-6.2-Sol`）：支持推理深度 `low`, `medium`, `high`, `xhigh`, `max`, `ultra`
- **`gpt-6.2-astra`**（`GPT-6.2-Astra`）：支持推理深度 `low`, `medium`, `high`, `xhigh`, `max`, `ultra`
- 其他已核实可用模型：`gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`

内置别名（位于 `bridge/config/models.json`，未来新增模型只需更新 JSON 或在 `${PLUGIN_DATA}/models.local.json` 中追加，**无需修改源码**）：

| 别名 | 映射模型与深度 | 建议角色（可覆盖） |
| --- | --- | --- |
| `sol-low` / `sol-medium` | `gpt-6.2-sol` (`low` / `medium`) | 快速探索、轻量检查、低成本冒烟任务 |
| `sol-high` | `gpt-6.2-sol` (`high`) | 具体实现、缺陷修复、测试编写、常规评审 |
| `sol-xhigh` | `gpt-6.2-sol` (`xhigh`) | 较复杂的多文件实现与深度调试 |
| `sol-max` | `gpt-6.2-sol` (`max`) | 高难度实现（高配额消耗） |
| `astra-low` / `astra-medium` | `gpt-6.2-astra` (`low` / `medium`) | 低成本独立第二意见、中等架构分析 |
| `astra-high` | `gpt-6.2-astra` (`high`) | 架构设计、复杂推理、疑难根因定位 |
| `astra-xhigh` | `gpt-6.2-astra` (`xhigh`) | 独立批判性评审、关键规划、深度审计 |
| `astra-max` | `gpt-6.2-astra` (`max`) | 最高深度 Astra 审计（极高配额消耗） |
| `sol61-high` / `astra6-high` | `gpt-6.1-sol` / `gpt-6-astra` (`high`) | 上一代回退别名 |

> **严格不静默替换**：若传入未在目录核实的模型名、该模型不支持的推理深度或不支持的 `service_tier` / Fast 模式，桥接层将返回 `MODEL_NOT_VERIFIED` / `EFFORT_NOT_SUPPORTED` / `SERVICE_TIER_NOT_SUPPORTED` 错误，绝不私自降级或替换。

### 3.3 按次委托动态控制 Fast 模式（`fast` / `service_tier`）

无需修改 `~/.codex/config.toml`，可在每次调用 `codex_spawn` 或 `codex_resume` 时独立开关 Fast 模式：

- `fast: true`：显式为该次任务开启 Fast 模式（桥接层根据模型目录解析其 Fast tier ID，当前为 `-c service_tier="priority"`）。
- `fast: false`：显式关闭 Fast 模式、强制回退标准速度（注入 `-c service_tier="default"`），即使本机 `~/.codex/config.toml` 全局设置了 `service_tier = "priority"` 也可按次覆盖。
- 省略 `fast` 与 `service_tier`：`codex_spawn` 继承 `~/.codex/config.toml` 的全局设置；`codex_resume` 继承该任务上一轮的 `service_tier`（也可通过传参在续接轮次中动态切换）。
- `service_tier`：可选高级覆写（如 `"priority"`、`"fast"`、`"default"`、`"flex"`）；若与 `fast` 布尔值冲突将返回 `BAD_SERVICE_TIER`。也支持在 `${PLUGIN_DATA}/models.local.json` 自定义别名中预设 `fast` 或 `service_tier`。

---

## 4. 认证与计费行为（已核实）

- **复用现有 ChatGPT 登录**：实测 `codex login status` 返回 `Logged in using ChatGPT`，`codex doctor` 确认为 `stored auth mode: chatgpt`、`stored API key: false`、`stored ChatGPT tokens: true`。
- **绝不读取或泄露令牌**：插件从不读取、复制或打印 `~/.codex/auth.json`，所有认证健康检查均通过官方 `codex login status` 执行。
- **绝不静默切换至 OpenAI API 计费**：派发子进程前强制剥离 `OPENAI_API_KEY`、`OPENAI_BASE_URL`、`OPENAI_API_BASE`、`OPENAI_ORG_ID`、`OPENAI_PROJECT_ID`、`CODEX_API_KEY`、`AZURE_OPENAI_*` 等变量，同时剥离 `GEMINI_API_KEY`、`GOOGLE_API_KEY`、`ANTHROPIC_API_KEY`、`DEEPSEEK_API_KEY`、`ANTIGRAVITY_CSRF_TOKEN`、`GITHUB_TOKEN` 等无关凭据。
- **保留现有 Codex 配置**：未修改 `~/.codex/config.toml`（当前用户配置 `openai_base_url = "http://127.0.0.1:15721/v1"` 经本机 cc-switch 路由，实测 HTTP 200 可达）。若未来停止 cc-switch 或切换路由，`codex_check` 会如实报告探测结果。
- **配额提示**：Antigravity 与 Codex 分别计入各自账户配额；建议常规探索使用 `sol-low` / `sol-medium`，仅在需要时提升至 `high` / `xhigh` / `max`，并使用 `codex_resume` 复用会话上下文。

---

## 5. 任务生命周期与错误分类

### 5.1 异步生命周期

```text
codex_spawn(task, cwd, alias/model+effort, sandbox, use_worktree, client_key)
  └─ 立即返回 task.id（或设 wait:true 有界阻塞）
       ├─ Antigravity 主模型继续本地独立工作 / 并行派发其他任务
       ├─ codex_status(id)         # 非阻塞进度事件 + Token 用量
       ├─ codex_wait(id, <=300s)   # 可重复轮询；后台进程不受 MCP 超时影响
       ├─ codex_result(id)         # 最终消息 + git 变更摘要 + 日志产物路径
       ├─ codex_resume(id, task)   # 同一 thread_id 续接对话
       └─ codex_cancel(id)         # 终止进程树
```

- **幂等防重**：携带 `client_key` 在 24 小时内重复调用 `codex_spawn` 会直接返回已有任务（`deduplicated: true`），避免重试或重连导致重复扣费执行。
- **日志分离与重启恢复**：每次运行的 `prompt*.txt`、`events*.jsonl`、`stderr*.log`、`last_message*.txt` 独立落盘至 `${PLUGIN_DATA}/tasks/<id>/`，MCP 返回精简结构化摘要；MCP 服务重启时自动根据 PID 存活与落盘产物对账状态。

### 5.2 结构化错误分类

| `error_category` | 代表 `error_code` | 说明 |
| --- | --- | --- |
| `authentication` | `AUTH_REQUIRED` | 401 / 未登录 / Token 失效，需执行 `codex login` |
| `quota` | `QUOTA_EXCEEDED` | 429 / 限流 / 配额耗尽 |
| `timeout` | `TIMEOUT` | 超过 `timeout_ms`，已终止进程树 |
| `cancellation` | `CANCELLED` | 由编排者调用 `codex_cancel` 终止 |
| `permission` | `CWD_DENIED`、`SANDBOX_DENIED`、`PERMISSION_DENIED`、`RECURSION_DENIED`、`CONCURRENT_WRITE_CONFLICT` | 目录受保护、禁止 `danger-full-access`、阻断递归委托或并发写冲突 |
| `model` | `MODEL_NOT_VERIFIED`、`EFFORT_NOT_SUPPORTED`、`SERVICE_TIER_NOT_SUPPORTED`、`UNKNOWN_ALIAS`、`MODEL_UNAVAILABLE` | 模型未核实、不支持所选推理深度或不支持 Fast / `service_tier` |
| `concurrency` | `CONCURRENCY_LIMIT` | 达到 `max_concurrent` 上限（默认 3） |
| `runtime` | `SPAWN_FAILED`、`WORKTREE_FAILED`、`INTERRUPTED`、`PROCESS_FAILED` | 进程启动失败、worktree 异常或未知退出 |

---

## 6. 权限与安全模型（桥接层代码强制执行）

1. **最小权限默认只读 / 编辑默认 `workspace-write`**：省略 `sandbox` 时默认为 `read-only`；当用户授权代码修改时默认传入 `workspace-write`。
2. **`danger-full-access` 显式双开关门控**：MCP Schema 支持 `read-only`、`workspace-write` 与 `danger-full-access`，但桥接层默认关闭 `allow_danger_full_access: false`（直接拦截并返回 `SANDBOX_DENIED`），且永不传递 `--dangerously-bypass-approvals-and-sandbox`。仅当用户在本机 `${PLUGIN_DATA}/config.local.json` 中显式开启 `{"allow_danger_full_access": true}` **且**在任务中明确要求使用 `danger-full-access` 时才会放行；放行后仍受目录守卫与并发写冲突拦截约束。
3. **工作目录校验**：要求绝对路径并经 `realpathSync` 规范化，默认拒绝 `~/.ssh`、`~/.aws`、`~/.azure`、`~/.gnupg`、`~/.kube`、`~/.codex`、`~/.gemini/antigravity`、`${PLUGIN_DATA}`、`${PLUGIN_ROOT}`；支持在 `${PLUGIN_DATA}/config.local.json` 配置 `allowed_roots` 白名单。
4. **防命令注入**：直接解析 npm `.cmd` shim 为 `node <script.js>` 并以 `shell: false` + 参数数组启动，提示词经文件描述符传入，不经任何 shell 解析。
5. **并发写安全与保护未提交改动**：
   - 桥接层永不自动执行 `git commit / push / reset / clean`。
   - 若同一目录已有活跃 `workspace-write` 任务，再次发起未隔离写任务会被直接拦截（`CONCURRENT_WRITE_CONFLICT`）。
   - 传入 `use_worktree: true` 时，在 `${PLUGIN_DATA}/worktrees/<task_id>` 创建 `HEAD` 的独立 detached Git worktree，用户主工作区及未提交改动完全不受影响。
6. **防递归委托**：子进程注入 `CODEX_SUBAGENT_BRIDGE_TASK_ID` / `DEPTH`，若 Codex 内部递归调用桥接层则立即触发 `RECURSION_DENIED`。
7. **无网络监听服务**：纯本地 stdio MCP，不监听任何 TCP/HTTP 端口。
8. **不可信产出验收**：Codex 返回的修改与结论均视为待验证工作产物，Antigravity 主模型必须亲自检查 `git diff` 并运行测试后再验收集成。

---

## 7. 示例提示词（在任意 Antigravity 对话中直接使用）

1. **健康检查与模型查询**：
   > 检查 Codex 子代理桥接插件的健康状态，并列出当前可用的 GPT-6.2 Sol 和 Astra 模型及推理深度。
2. **只读跨模型架构/代码评审（调用 `/cross-model-review` 或自然语言）**：
   > 让 GPT-6.2 Astra（xhigh）以只读模式独立评审 `src/auth/` 的并发与安全设计，同时你自己也检查一遍，把双方结论核实后汇总给我。
3. **隔离工作区实现与测试（调用 `/delegate-to-codex` 或自然语言）**：
   > 让 GPT-6.2 Sol（high）在独立 Git worktree 中实现导出 CSV 功能并补充单元测试，期间你帮我起草文档更新；完成后请检查它的 diff 并重跑测试再合并。
4. **多任务并行委托**：
   > 并行派发两个 Codex 任务：用 Sol（high）在独立 worktree 中修复前端表单校验，用 Astra（high）只读分析后端接口的幂等性风险。
5. **续接已有会话**：
   > 继续刚才那个 Codex 任务（保留上下文），让它把边界条件的单元测试补齐。

---

## 8. 故障排查

| 现象 | 排查与解决方法 |
| --- | --- |
| Antigravity 对话中看不到 `codex_*` 工具 | 在 **Customizations > Installed** 中确认 `Codex Subagent Bridge` 已启用；若刚安装，新开一个对话即可自动加载。也可运行 `scripts\diagnose.ps1` 检查发现状态。 |
| `codex_check` 报告 `authenticated: false` | 在终端运行 `codex login` 完成 ChatGPT 登录后重试。 |
| `codex_check` 中 `base_url_probe` 不可达 | 本机 `~/.codex/config.toml` 配置了 `openai_base_url = "http://127.0.0.1:15721/v1"`（cc-switch）。请启动 cc-switch，或按需自行调整 `~/.codex/config.toml`。 |
| 报错 `MODEL_NOT_VERIFIED` 或 `EFFORT_NOT_SUPPORTED` | 先调用 `codex_list_models` 查看实测目录；若未来 OpenAI 发布新模型，更新 `${PLUGIN_DATA}\models.local.json` 即可。 |
| 报错 `CONCURRENT_WRITE_CONFLICT` | 说明目标目录已有正在运行的写任务；请添加 `use_worktree: true` 启用独立 Git worktree，或等待上一写任务完成。 |
| 需要调整并发上限、超时或目录白名单 | 创建或编辑 `${PLUGIN_DATA}/config.local.json`（如 `{"max_concurrent": 4, "allowed_roots": ["D:\\Projects"]}`），重启 MCP 服务器生效，无需改源码。 |

---

## 9. 更新、修复与卸载流程

所有脚本均位于 `codex-subagent-bridge/scripts/`，幂等执行且操作前自动备份至 `_install_backup/`，**绝不修改** `~/.gemini/config/config.json` 或 `~/.codex/*`：

```powershell
# 1. 严格校验插件清单、MCP 配置、技能与规则
node .\codex-subagent-bridge\scripts\validate-plugin.mjs --strict .\codex-subagent-bridge

# 2. 安装 / 更新 / 修复（幂等；若未来安装 agy CLI 会自动优先调用 agy plugin validate & install）
pwsh -NoProfile -File .\codex-subagent-bridge\scripts\install.ps1
pwsh -NoProfile -File .\codex-subagent-bridge\scripts\install.ps1 -Repair

# 3. 零配额健康与发现诊断
pwsh -NoProfile -File .\codex-subagent-bridge\scripts\diagnose.ps1

# 4. 卸载（默认保留任务日志与注册表；加 -PurgeData 一并清理运行数据）
pwsh -NoProfile -File .\codex-subagent-bridge\scripts\uninstall.ps1
pwsh -NoProfile -File .\codex-subagent-bridge\scripts\uninstall.ps1 -PurgeData
```

也可在 Antigravity 应用内的 **Customizations > Installed** 页面直接启用、禁用或管理该插件（实时生效，无需手动改配置）。

---

## 10. 已知限制

1. **本机未安装独立 `agy` CLI**：本机仅安装了 Antigravity Desktop App（`44.9.1` / `hub-2.36.0`），`PATH` 上无 `agy` 命令。插件严格按官方 JSON Schema 与 `build-plugins` 规范构建，通过内置 `scripts/validate-plugin.mjs --strict`（0 error / 0 warning）完成同等校验，并安装至 Antigravity 官方全局插件根目录 `~/.gemini/config/plugins/codex-subagent-bridge`（已由 Antigravity Language Server 实测发现并启动 MCP）。如后续安装 `agy` CLI，`install.ps1` 将自动调用 `agy plugin validate --strict` 与 `agy plugin install`。
2. **会话续接（`codex exec resume`）的沙箱继承**：Codex CLI 的 `exec resume` 子命令沿用原会话创建时的 `cwd` 与 `sandbox`，不能在 resume 阶段动态放宽沙箱（桥接层已明确提示 `sandbox_note`，如需变更沙箱请新发起任务）。
3. **Windows Responses WebSocket 告警**：本机 `cc-switch`（`127.0.0.1:15721`）对 WebSocket 握手返回 HTTP 426，Codex CLI 会自动回退至 HTTPS 完成请求（仅在 `stderr.log` 中留有一行 WebSocket 连接日志，不影响执行结果）。
