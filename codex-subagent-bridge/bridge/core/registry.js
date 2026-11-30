'use strict';

const fs = require('fs');
const path = require('path');
const { loadJsonFile } = require('./config');
const { BridgeError, classifyFailureText } = require('./errors');

function pidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

function tailLines(filePath, maxLines) {
  try {
    const txt = fs.readFileSync(filePath, 'utf8');
    const lines = txt.split(/\r?\n/).filter((l) => l.trim().length > 0);
    return lines.slice(-maxLines);
  } catch (_) {
    return [];
  }
}

/**
 * Persistent task and session metadata registry stored in ${PLUGIN_DATA}.
 * Survives MCP server restarts and reconciles detached Codex worker processes.
 */
class TaskRegistry {
  constructor(cfg) {
    this.cfg = cfg;
    this.state = { version: 2, tasks: {}, client_keys: {} };
    this.load();
  }

  load() {
    const loaded = loadJsonFile(this.cfg.registryFile, null);
    if (loaded && typeof loaded === 'object' && loaded.tasks && typeof loaded.tasks === 'object') {
      this.state = {
        version: loaded.version || 2,
        tasks: loaded.tasks,
        client_keys: loaded.client_keys || {}
      };
    }
    fs.mkdirSync(this.cfg.tasksDir, { recursive: true });
  }

  save() {
    fs.mkdirSync(this.cfg.dataDir, { recursive: true });
    const tmp = `${this.cfg.registryFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.cfg.registryFile);
  }

  taskDir(taskId) {
    return path.join(this.cfg.tasksDir, taskId);
  }

  taskPaths(taskId, runIndex = 1) {
    const dir = this.taskDir(taskId);
    const suffix = runIndex > 1 ? `_${runIndex}` : '';
    return {
      dir,
      prompt: path.join(dir, `prompt${suffix}.txt`),
      events: path.join(dir, `events${suffix}.jsonl`),
      stderr: path.join(dir, `stderr${suffix}.log`),
      lastmsg: path.join(dir, `last_message${suffix}.txt`),
      exit: path.join(dir, `exit${suffix}.json`)
    };
  }

  get(taskId) {
    if (typeof taskId !== 'string' || !this.state.tasks[taskId]) {
      throw new BridgeError('NOT_FOUND', `unknown task id: ${taskId}`);
    }
    return this.reconcile(this.state.tasks[taskId]);
  }

  put(task) {
    this.state.tasks[task.id] = task;
    if (task.client_key) {
      this.state.client_keys[task.client_key] = task.id;
    }
    this.save();
  }

  lookupClientKey(clientKey, nowMs = Date.now()) {
    if (!clientKey) return null;
    const prevId = this.state.client_keys[clientKey];
    if (!prevId || !this.state.tasks[prevId]) return null;
    const prev = this.state.tasks[prevId];
    const age = nowMs - Date.parse(prev.created_at || '');
    if (Number.isFinite(age) && age < (this.cfg.client_key_ttl_ms || 24 * 3600 * 1000)) {
      return this.reconcile(prev);
    }
    return null;
  }

  allTasks() {
    return Object.values(this.state.tasks).map((t) => this.reconcile(t));
  }

  activeTasks() {
    return this.allTasks().filter((t) => t.status === 'running' || t.status === 'queued' || t.status === 'cancelling');
  }

  reconcile(task) {
    if (!task) return task;
    if (task.status !== 'running' && task.status !== 'queued' && task.status !== 'cancelling') {
      return task;
    }
    const runIndex = task.runs.length;
    const cur = task.runs[runIndex - 1];
    if (!cur || cur.ended_at || pidAlive(cur.pid)) {
      return task;
    }

    const paths = this.taskPaths(task.id, runIndex);
    const exitInfo = loadJsonFile(cur.exit_file || paths.exit, null);
    cur.ended_at = (exitInfo && exitInfo.at) || new Date().toISOString();
    cur.exit_code = exitInfo ? exitInfo.exit_code : null;
    cur.signal = exitInfo ? exitInfo.signal : 'LOST';
    task.ended_at = cur.ended_at;
    task.exit_code = cur.exit_code;

    if (task.status === 'cancelling') {
      task.status = 'cancelled';
      task.error_code = 'CANCELLED';
      task.error_category = 'cancellation';
      this.save();
      return task;
    }

    const evTail = tailLines(cur.events_file || paths.events, 12).join('\n');
    const stderrTail = tailLines(cur.stderr_file || paths.stderr, 20).join('\n');
    const lmFile = cur.lastmsg || paths.lastmsg;
    const hasCompletedEvent = /"type"\s*:\s*"turn\.completed"/.test(evTail);
    const hasFailedEvent = /"type"\s*:\s*"(turn\.failed|error)"/.test(evTail);
    const hasLastMsg = fs.existsSync(lmFile) && fs.statSync(lmFile).size > 0;

    if (cur.exit_code === 0 || (hasCompletedEvent && !hasFailedEvent && hasLastMsg)) {
      task.status = 'completed';
      task.error = null;
      task.error_code = null;
      task.error_category = null;
    } else if (hasFailedEvent || (cur.exit_code != null && cur.exit_code !== 0)) {
      const classified = classifyFailureText(`${evTail}\n${stderrTail}`, 'PROCESS_FAILED');
      task.status = 'failed';
      task.error_code = classified.code;
      task.error_category = classified.category;
      task.error = `codex exec failed during detached run (${classified.code})`;
    } else {
      task.status = 'interrupted';
      task.error_code = 'INTERRUPTED';
      task.error_category = 'runtime';
      task.error = 'worker process exited while MCP server was disconnected; exit status was not recorded';
    }
    this.save();
    return task;
  }
}

module.exports = {
  TaskRegistry,
  pidAlive,
  tailLines
};
