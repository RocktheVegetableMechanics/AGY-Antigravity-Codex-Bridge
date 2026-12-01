'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const { BridgeError, classifyFailureText } = require('./errors');
const {
  canonicalizeCwd,
  enforceCwdPolicy,
  enforceSandboxPolicy,
  enforceRecursionGuard,
  enforceConcurrentWriteSafety,
  buildSanitizedChildEnv,
  createIsolatedWorktree
} = require('./security');
const { tailLines } = require('./registry');

function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      cp.execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      });
    } catch (_) {
      // process may already have exited
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (_) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (__) {
        // ignore
      }
    }
  }
}

function gitQuiet(args, cwd) {
  return cp.execFileSync('git', ['-C', cwd].concat(args), {
    encoding: 'utf8',
    timeout: 15000,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true
  });
}

function takeGitSnapshot(cwd) {
  try {
    const status = gitQuiet(['status', '--porcelain', '-uall'], cwd);
    const head = gitQuiet(['rev-parse', 'HEAD'], cwd).trim();
    return { head, status };
  } catch (_) {
    return null;
  }
}

function collectGitChanges(cwd, before) {
  try {
    const now = gitQuiet(['status', '--porcelain', '-uall'], cwd);
    const diffStat = gitQuiet(['diff', '--stat', before && before.head ? before.head : 'HEAD'], cwd);
    const nowLines = now.split(/\r?\n/).filter(Boolean);
    const untracked = nowLines.filter((l) => l.startsWith('??'));
    const beforeStatus = (before && before.status) || '';
    const newUntracked = before
      ? untracked.filter((l) => !beforeStatus.includes(l.slice(3).trim()))
      : untracked;
    return {
      status_lines: nowLines.slice(0, 300),
      new_untracked: newUntracked.slice(0, 300),
      diff_stat: diffStat.slice(0, 12000)
    };
  } catch (_) {
    return null;
  }
}

/**
 * Harness-independent Codex task lifecycle runner.
 * Orchestrates official `codex exec --json` and `codex exec resume --json`
 * as detached external subagent sessions with persistent logs and artifacts.
 */
class CodexRunner {
  constructor(cfg, cli, catalog, registry, logger = () => {}) {
    this.cfg = cfg;
    this.cli = cli;
    this.catalog = catalog;
    this.registry = registry;
    this.log = logger;
    this._runTimers = new Map();
  }

  composePrompt(args) {
    const parts = [
      'You are an external OpenAI Codex subagent delegated by an orchestrator agent. Work autonomously within the assigned working directory and treat the following as the complete, self-contained task specification.'
    ];
    parts.push(`\n## Task\n${args.task}`);
    if (args.context) parts.push(`\n## Context\n${args.context}`);
    if (args.constraints) parts.push(`\n## Constraints\n${args.constraints}`);
    if (Array.isArray(args.files) && args.files.length > 0) {
      parts.push('\n## Relevant Files\n' + args.files.map((f) => `- ${f}`).join('\n'));
    }
    if (args.deliverables) parts.push(`\n## Expected Deliverables\n${args.deliverables}`);
    parts.push(
      '\n## Final Report\nProvide a concise summary covering: (1) what you did or found, (2) exact file paths created/modified (if any), (3) commands or checks executed and their results, and (4) any caveats or items the orchestrator should verify.'
    );
    const prompt = parts.join('\n');
    if (prompt.length > this.cfg.prompt_max_chars) {
      throw new BridgeError(
        'PROMPT_TOO_LARGE',
        `composed prompt length (${prompt.length}) exceeds limit (${this.cfg.prompt_max_chars})`
      );
    }
    return prompt;
  }

  buildExecArgs(task, run) {
    if (run.resume_thread) {
      // `codex exec resume` preserves the original session's cwd and sandbox;
      // pass model, reasoning effort, service tier (if overridden), output file, JSONL events, and thread UUID.
      const args = [
        'exec',
        'resume',
        '--all',
        '--json',
        '--skip-git-repo-check',
        '-m',
        run.model,
        '-o',
        run.lastmsg
      ];
      if (run.effort) {
        args.push('-c', `model_reasoning_effort="${run.effort}"`);
      }
      if (run.service_tier) {
        args.push('-c', `service_tier="${run.service_tier}"`);
      }
      args.push(run.resume_thread, '-');
      return args;
    }

    const args = [
      'exec',
      '--json',
      '--color',
      'never',
      '--skip-git-repo-check',
      '-C',
      task.execution_cwd,
      '-s',
      run.sandbox,
      '-m',
      run.model,
      '-o',
      run.lastmsg
    ];
    if (run.effort) {
      args.push('-c', `model_reasoning_effort="${run.effort}"`);
    }
    if (run.service_tier) {
      args.push('-c', `service_tier="${run.service_tier}"`);
    }
    args.push('-');
    return args;
  }

  _startDetachedRun(task, promptText, run, runIndex) {
    const dir = this.registry.taskDir(task.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(run.prompt_file, promptText, 'utf8');

    const inFd = fs.openSync(run.prompt_file, 'r');
    const evFd = fs.openSync(run.events_file, 'a');
    const erFd = fs.openSync(run.stderr_file, 'a');
    const resolved = this.cli.resolve();
    const argv = this.cli.buildArgs(this.buildExecArgs(task, run));

    let child;
    try {
      child = cp.spawn(resolved.cmd, argv, {
        cwd: task.execution_cwd,
        env: buildSanitizedChildEnv(task.id, this.cfg),
        stdio: [inFd, evFd, erFd],
        detached: true,
        shell: false,
        windowsHide: true
      });
    } catch (e) {
      fs.closeSync(inFd);
      fs.closeSync(evFd);
      fs.closeSync(erFd);
      throw new BridgeError('SPAWN_FAILED', `failed to spawn codex CLI (${resolved.cmd}): ${e.message}`);
    }

    fs.closeSync(inFd);
    fs.closeSync(evFd);
    fs.closeSync(erFd);

    run.pid = child.pid;
    child.unref();

    const timer = setTimeout(() => {
      this._runTimers.delete(run);
      if (task.status !== 'running' && task.status !== 'queued') return;
      killProcessTree(run.pid);
      task.status = 'timeout';
      task.error_code = 'TIMEOUT';
      task.error_category = 'timeout';
      task.error = `task timed out after ${run.timeout_ms} ms`;
      task.ended_at = new Date().toISOString();
      run.ended_at = task.ended_at;
      this.registry.save();
    }, run.timeout_ms);
    this._runTimers.set(run, timer);
    if (timer.unref) timer.unref();

    child.on('error', (e) => {
      clearTimeout(this._runTimers.get(run));
      this._runTimers.delete(run);
      run.ended_at = new Date().toISOString();
      run.error = `spawn error: ${e.message}`;
      task.status = 'failed';
      task.error_code = 'SPAWN_FAILED';
      task.error_category = 'runtime';
      task.error = run.error;
      task.ended_at = run.ended_at;
      this.registry.save();
    });

    child.on('exit', (code, signal) => {
      clearTimeout(this._runTimers.get(run));
      this._runTimers.delete(run);
      run.ended_at = new Date().toISOString();
      run.exit_code = code;
      run.signal = signal || null;
      try {
        fs.writeFileSync(
          run.exit_file,
          JSON.stringify({ exit_code: code, signal: signal || null, at: run.ended_at, run_index: runIndex }),
          'utf8'
        );
      } catch (_) {
        // non-fatal
      }

      if (task.status === 'timeout') {
        this.registry.save();
        return;
      }
      if (task.status === 'cancelling') {
        task.status = 'cancelled';
        task.error_code = 'CANCELLED';
        task.error_category = 'cancellation';
        task.error = 'task cancelled by orchestrator';
      } else if (code === 0) {
        task.status = 'completed';
        task.error = null;
        task.error_code = null;
        task.error_category = null;
      } else {
        const ev = this.scanEvents(task);
        const stderrTail = tailLines(run.stderr_file, 25).join('\n');
        const combinedErr = `${ev.errors.join('\n')}\n${stderrTail}`;
        const classified = classifyFailureText(combinedErr, 'PROCESS_FAILED');
        task.status = 'failed';
        task.error_code = classified.code;
        task.error_category = classified.category;
        task.error = `codex exec exited with code ${code} (${classified.code})`;
      }
      task.exit_code = code;
      task.ended_at = run.ended_at;
      this.scanEvents(task);
      this.registry.save();
    });
  }

  scanEvents(task) {
    const out = {
      thread_id: task.thread_id || null,
      progress: [],
      usage: null,
      errors: []
    };

    for (const run of task.runs) {
      let lines;
      try {
        lines = fs.readFileSync(run.events_file, 'utf8').split(/\r?\n/);
      } catch (_) {
        continue;
      }
      for (const line of lines) {
        if (!line.trim()) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch (_) {
          continue;
        }
        const ty = ev.type || '';
        if (ty === 'thread.started' && (ev.thread_id || (ev.thread && ev.thread.id))) {
          out.thread_id = ev.thread_id || ev.thread.id;
        }
        if ((ty === 'turn.completed' || ty === 'turn.complete') && ev.usage) {
          out.usage = ev.usage;
        }
        if (ty === 'error' || ty === 'turn.failed') {
          const msg = ev.message || (ev.error && ev.error.message) || ev.error || JSON.stringify(ev).slice(0, 300);
          out.errors.push(String(msg));
        }
        if (/item\.(started|updated|completed)/.test(ty) || ty === 'turn.started' || ty === 'turn.completed' || ty === 'error') {
          const item = ev.item || ev;
          const desc = item.type ? `${ty}:${item.type}` : ty;
          const snippet = String(item.text || item.message || item.command || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 140);
          out.progress.push(snippet ? `${desc} ${snippet}` : desc);
          if (out.progress.length > 10) out.progress.shift();
        }
      }
    }

    if (out.thread_id && out.thread_id !== task.thread_id) {
      task.thread_id = out.thread_id;
      this.registry.save();
    }
    return out;
  }

  summarizeTask(task) {
    const cur = task.runs[task.runs.length - 1] || {};
    return {
      id: task.id,
      status: task.status,
      model: task.model,
      effort: task.effort,
      service_tier: task.service_tier || null,
      fast: task.fast ?? null,
      alias: task.alias || null,
      sandbox: task.sandbox,
      cwd: task.cwd_real,
      execution_cwd: task.execution_cwd,
      worktree: task.worktree || null,
      created_at: task.created_at,
      started_at: task.started_at,
      ended_at: task.ended_at || null,
      runs: task.runs.length,
      pid: cur.pid || null,
      thread_id: task.thread_id || null,
      exit_code: task.exit_code ?? null,
      error_code: task.error_code || null,
      error_category: task.error_category || null,
      error: task.error || null
    };
  }

  buildResultPayload(task) {
    const runIndex = task.runs.length;
    const cur = task.runs[runIndex - 1] || {};
    const paths = this.registry.taskPaths(task.id, runIndex);
    const lmFile = cur.lastmsg || paths.lastmsg;
    const errFile = cur.stderr_file || paths.stderr;
    let lastMessage = null;
    try {
      const txt = fs.readFileSync(lmFile, 'utf8');
      if (txt.trim()) lastMessage = txt;
    } catch (_) {
      lastMessage = null;
    }
    if (!lastMessage) {
      // Fallback: extract final agent_message from events.jsonl if -o file was empty/unavailable
      try {
        const lines = fs.readFileSync(cur.events_file || paths.events, 'utf8').split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
          if (!lines[i].trim()) continue;
          const ev = JSON.parse(lines[i]);
          if (ev.type === 'item.completed' && ev.item && ev.item.type === 'agent_message' && ev.item.text) {
            lastMessage = ev.item.text;
            break;
          }
        }
      } catch (_) {
        // keep null
      }
    }
    const stderrTail = tailLines(errFile, 40).join('\n').slice(-8000);
    return {
      status: task.status,
      exit_code: task.exit_code ?? null,
      error_code: task.error_code || null,
      error_category: task.error_category || null,
      error: task.error || null,
      last_message: lastMessage,
      stderr_tail: stderrTail || null,
      thread_id: task.thread_id || null,
      worktree: task.worktree || null,
      git_changes: collectGitChanges(task.execution_cwd, task.git_before),
      artifacts: {
        last_message_file: lmFile,
        events_file: cur.events_file || paths.events,
        stderr_file: errFile,
        prompt_file: cur.prompt_file || paths.prompt
      }
    };
  }

  /* ---------------- public lifecycle methods ---------------- */

  check() {
    const cfgToml = this.cli.readConfigToml();
    const resolved = this.cli.resolve();
    const auth = this.cli.getAuthStatus();
    let version = null;
    let versionError = null;
    try {
      version = this.cli.getVersion();
    } catch (e) {
      versionError = e.message.slice(0, 200);
    }

    let dataDirWritable = false;
    try {
      fs.mkdirSync(this.cfg.tasksDir, { recursive: true });
      fs.accessSync(this.cfg.dataDir, fs.constants.W_OK);
      dataDirWritable = true;
    } catch (_) {
      dataDirWritable = false;
    }

    const active = this.registry.activeTasks();
    const catalogSummary = this.catalog.loadCatalog();
    const baseProbe = this.cli.probeLocalBaseUrl(cfgToml.openai_base_url);

    return {
      ok: Boolean(version) && auth.authenticated && dataDirWritable,
      server: {
        name: this.cfg.server_name,
        version: this.cfg.server_version,
        harness: this.cfg.harness,
        node: process.version
      },
      paths: {
        plugin_root: this.cfg.pluginRoot,
        data_dir: this.cfg.dataDir,
        data_dir_writable: dataDirWritable,
        codex_home: this.cfg.codexHome
      },
      codex: {
        bin_configured: this.cfg.codex_bin,
        resolved,
        version: version || `ERROR: ${versionError}`,
        config_toml: cfgToml,
        base_url_probe: baseProbe
      },
      auth,
      catalog: {
        sources: catalogSummary.sources,
        verified_codex_model_count: [...catalogSummary.slugs.keys()].filter((s) => !/^ccs-/.test(s)).length
      },
      policy: {
        default_sandbox: this.cfg.default_sandbox,
        allow_danger_full_access: this.cfg.allow_danger_full_access === true,
        max_concurrent: this.cfg.max_concurrent,
        default_timeout_ms: this.cfg.default_timeout_ms,
        allowed_roots: this.cfg.allowed_roots,
        deny_roots_count: (this.cfg.deny_roots || []).length
      },
      tasks: {
        total: Object.keys(this.registry.state.tasks).length,
        active: active.length,
        max_concurrent: this.cfg.max_concurrent
      }
    };
  }

  listModels(args = {}) {
    return this.catalog.describeAvailable(Boolean(args.include_hidden));
  }

  async spawn(args = {}) {
    enforceRecursionGuard();

    if (typeof args.task !== 'string' || !args.task.trim()) {
      throw new BridgeError('BAD_TASK', 'task is required and must be a non-empty string');
    }

    if (args.client_key) {
      const existing = this.registry.lookupClientKey(args.client_key);
      if (existing) {
        return {
          deduplicated: true,
          task: this.summarizeTask(existing)
        };
      }
    }

    const prompt = this.composePrompt(args);
    const cwdReal = canonicalizeCwd(args.cwd);
    enforceCwdPolicy(cwdReal, this.cfg);

    const sandbox = enforceSandboxPolicy(args.sandbox, this.cfg);
    const selection = this.catalog.resolveSelection({
      alias: args.alias,
      model: args.model,
      effort: args.effort,
      fast: args.fast,
      service_tier: args.service_tier
    });

    let timeoutMs = args.timeout_ms == null ? this.cfg.default_timeout_ms : Number(args.timeout_ms);
    if (!Number.isFinite(timeoutMs)) {
      throw new BridgeError('BAD_TIMEOUT', 'timeout_ms must be a finite number');
    }
    timeoutMs = Math.max(this.cfg.min_timeout_ms, Math.min(this.cfg.max_timeout_ms, timeoutMs));

    const active = this.registry.activeTasks();
    if (active.length >= this.cfg.max_concurrent) {
      throw new BridgeError(
        'CONCURRENCY_LIMIT',
        `concurrency limit reached (${active.length}/${this.cfg.max_concurrent} active tasks)`,
        { active_task_ids: active.map((t) => t.id), max_concurrent: this.cfg.max_concurrent }
      );
    }

    const useWorktree = args.use_worktree === true;
    enforceConcurrentWriteSafety(cwdReal, sandbox, useWorktree, active, args.allow_concurrent_write === true);

    const id = 'cx' + crypto.randomBytes(6).toString('hex');
    let worktreeInfo = null;
    let executionCwd = cwdReal;
    if (useWorktree) {
      worktreeInfo = createIsolatedWorktree(id, cwdReal, this.cfg);
      executionCwd = worktreeInfo.execution_cwd;
    }

    const paths = this.registry.taskPaths(id, 1);
    fs.mkdirSync(paths.dir, { recursive: true });
    const nowIso = new Date().toISOString();

    const run = {
      prompt_file: paths.prompt,
      events_file: paths.events,
      stderr_file: paths.stderr,
      lastmsg: paths.lastmsg,
      exit_file: paths.exit,
      sandbox,
      model: selection.model,
      effort: selection.effort,
      service_tier: selection.service_tier,
      fast: selection.fast,
      timeout_ms: timeoutMs,
      started_at: nowIso,
      ended_at: null,
      pid: null
    };

    const task = {
      id,
      status: 'running',
      created_at: nowIso,
      started_at: nowIso,
      ended_at: null,
      model: selection.model,
      effort: selection.effort,
      service_tier: selection.service_tier,
      fast: selection.fast,
      alias: selection.alias,
      sandbox,
      cwd: args.cwd,
      cwd_real: cwdReal,
      execution_cwd: executionCwd,
      worktree: worktreeInfo,
      client_key: args.client_key || null,
      prompt_chars: prompt.length,
      thread_id: null,
      git_before: takeGitSnapshot(executionCwd),
      exit_code: null,
      error_code: null,
      error_category: null,
      error: null,
      runs: [run]
    };

    this.registry.put(task);

    try {
      this._startDetachedRun(task, prompt, run, 1);
    } catch (e) {
      task.status = 'failed';
      task.error_code = e.code || 'SPAWN_FAILED';
      task.error_category = e.category || 'runtime';
      task.error = e.message;
      task.ended_at = new Date().toISOString();
      this.registry.save();
      throw e;
    }
    this.registry.save();

    if (args.wait === true) {
      const waited = await this.wait({
        id,
        timeout_ms: Math.min(args.wait_timeout_ms || this.cfg.wait_default_ms, this.cfg.wait_max_ms)
      });
      waited.spawned = true;
      return waited;
    }

    return {
      task: this.summarizeTask(task),
      next_steps: 'Use codex_status or codex_wait to track progress, codex_result to retrieve output, and codex_resume to continue the same Codex session.'
    };
  }

  status(args = {}) {
    const task = this.registry.get(args.id);
    const ev = this.scanEvents(task);
    return {
      task: this.summarizeTask(task),
      progress: ev.progress,
      usage: ev.usage,
      errors: ev.errors.slice(-5)
    };
  }

  async wait(args = {}) {
    const task = this.registry.get(args.id);
    let timeoutMs = args.timeout_ms == null ? this.cfg.wait_default_ms : Number(args.timeout_ms);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) timeoutMs = this.cfg.wait_default_ms;
    timeoutMs = Math.min(timeoutMs, this.cfg.wait_max_ms);

    const deadline = Date.now() + timeoutMs;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    while (Date.now() < deadline) {
      this.registry.reconcile(task);
      if (task.status !== 'running' && task.status !== 'queued' && task.status !== 'cancelling') {
        break;
      }
      await sleep(Math.min(500, Math.max(50, deadline - Date.now())));
    }

    const ev = this.scanEvents(task);
    const out = {
      task: this.summarizeTask(task),
      progress: ev.progress,
      usage: ev.usage,
      errors: ev.errors.slice(-5)
    };

    if (task.status !== 'running' && task.status !== 'queued' && task.status !== 'cancelling') {
      out.result = this.buildResultPayload(task);
    } else {
      out.note = 'Task is still running in the background; call codex_wait or codex_status again without re-spawning.';
    }
    return out;
  }

  result(args = {}) {
    const task = this.registry.get(args.id);
    const ev = this.scanEvents(task);
    return {
      task: this.summarizeTask(task),
      usage: ev.usage,
      progress_tail: ev.progress,
      result: this.buildResultPayload(task)
    };
  }

  async resume(args = {}) {
    enforceRecursionGuard();
    const task = this.registry.get(args.id);
    this.scanEvents(task);

    if (!task.thread_id) {
      throw new BridgeError('NO_SESSION', 'task does not have a recorded Codex session/thread ID and cannot be resumed');
    }
    if (typeof args.task !== 'string' || !args.task.trim()) {
      throw new BridgeError('BAD_TASK', 'follow-up task instruction is required');
    }
    if (task.status === 'running' || task.status === 'queued' || task.status === 'cancelling') {
      throw new BridgeError('STILL_RUNNING', 'task is still running; wait for completion or cancel before resuming');
    }

    const prompt = this.composePrompt({
      task: args.task,
      context: args.context,
      constraints: args.constraints,
      files: args.files,
      deliverables: args.deliverables
    });

    const hasExplicitTier = args.fast !== undefined || args.service_tier !== undefined;
    const selection = this.catalog.resolveSelection({
      alias: args.alias,
      model: args.model || (!args.alias ? task.model : undefined),
      effort: args.effort || (!args.alias ? task.effort : undefined),
      fast: args.fast,
      service_tier: args.service_tier,
      fallback_service_tier: !hasExplicitTier ? (task.service_tier || undefined) : undefined
    });

    const sandboxNote =
      args.sandbox && args.sandbox !== task.sandbox
        ? `Codex resume preserves the original session sandbox (${task.sandbox}); requested sandbox (${args.sandbox}) was not applied.`
        : null;

    let timeoutMs = args.timeout_ms == null ? this.cfg.default_timeout_ms : Number(args.timeout_ms);
    if (!Number.isFinite(timeoutMs)) {
      throw new BridgeError('BAD_TIMEOUT', 'timeout_ms must be a finite number');
    }
    timeoutMs = Math.max(this.cfg.min_timeout_ms, Math.min(this.cfg.max_timeout_ms, timeoutMs));

    const active = this.registry.activeTasks();
    if (active.length >= this.cfg.max_concurrent) {
      throw new BridgeError(
        'CONCURRENCY_LIMIT',
        `concurrency limit reached (${active.length}/${this.cfg.max_concurrent} active tasks)`,
        { active_task_ids: active.map((t) => t.id) }
      );
    }

    const runIndex = task.runs.length + 1;
    const paths = this.registry.taskPaths(task.id, runIndex);
    const nowIso = new Date().toISOString();

    const run = {
      prompt_file: paths.prompt,
      events_file: paths.events,
      stderr_file: paths.stderr,
      lastmsg: paths.lastmsg,
      exit_file: paths.exit,
      sandbox: task.sandbox,
      model: selection.model,
      effort: selection.effort,
      service_tier: selection.service_tier,
      fast: selection.fast,
      timeout_ms: timeoutMs,
      resume_thread: task.thread_id,
      started_at: nowIso,
      ended_at: null,
      pid: null
    };

    task.runs.push(run);
    task.status = 'running';
    task.error = null;
    task.error_code = null;
    task.error_category = null;
    task.exit_code = null;
    task.ended_at = null;
    task.model = selection.model;
    task.effort = selection.effort;
    task.service_tier = selection.service_tier;
    task.fast = selection.fast;
    task.alias = selection.alias;
    this.registry.save();

    try {
      this._startDetachedRun(task, prompt, run, runIndex);
    } catch (e) {
      task.status = 'failed';
      task.error_code = e.code || 'SPAWN_FAILED';
      task.error_category = e.category || 'runtime';
      task.error = e.message;
      task.ended_at = new Date().toISOString();
      this.registry.save();
      throw e;
    }
    this.registry.save();

    if (args.wait === true) {
      const waited = await this.wait({
        id: task.id,
        timeout_ms: Math.min(args.wait_timeout_ms || this.cfg.wait_default_ms, this.cfg.wait_max_ms)
      });
      waited.resumed_thread = task.thread_id;
      if (sandboxNote) waited.sandbox_note = sandboxNote;
      return waited;
    }

    const out = {
      task: this.summarizeTask(task),
      resumed_thread: task.thread_id
    };
    if (sandboxNote) out.sandbox_note = sandboxNote;
    return out;
  }

  cancel(args = {}) {
    const task = this.registry.get(args.id);
    if (task.status !== 'running' && task.status !== 'queued') {
      return {
        task: this.summarizeTask(task),
        note: `task is already in terminal state (${task.status})`
      };
    }

    const cur = task.runs[task.runs.length - 1];
    task.status = 'cancelling';
    task.error_code = 'CANCELLED';
    task.error_category = 'cancellation';
    task.error = 'cancellation requested by orchestrator';
    this.registry.save();

    killProcessTree(cur && cur.pid);

    const finalizeTimer = setTimeout(() => {
      if (task.status === 'cancelling') {
        task.status = 'cancelled';
        task.ended_at = new Date().toISOString();
        if (cur && !cur.ended_at) cur.ended_at = task.ended_at;
        this.registry.save();
      }
    }, 1500);
    if (finalizeTimer.unref) finalizeTimer.unref();

    return {
      task: this.summarizeTask(task)
    };
  }

  list(args = {}) {
    const limit = Math.max(1, Math.min(Number(args.limit) || 30, 200));
    const statusFilter = args.status
      ? new Set(String(args.status).split(',').map((s) => s.trim()).filter(Boolean))
      : null;

    const tasks = this.registry
      .allTasks()
      .filter((t) => !statusFilter || statusFilter.has(t.status))
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
      .slice(0, limit)
      .map((t) => this.summarizeTask(t));

    return {
      tasks,
      total: Object.keys(this.registry.state.tasks).length
    };
  }
}

module.exports = {
  CodexRunner,
  killProcessTree
};
