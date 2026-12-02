'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { BridgeError } = require('./errors');

const ALLOWED_STANDARD_SANDBOXES = new Set(['read-only', 'workspace-write']);
const WRITABLE_SANDBOXES = new Set(['workspace-write', 'danger-full-access']);
const ALL_KNOWN_SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isUnder(childPath, parentPath) {
  const child = normalizeForCompare(childPath);
  const parent = normalizeForCompare(parentPath);
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function canonicalizeCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw new BridgeError('BAD_CWD', 'cwd is required and must be an absolute directory path');
  }
  const trimmed = cwd.trim();
  if (!path.isAbsolute(trimmed)) {
    throw new BridgeError('BAD_CWD', `cwd must be an absolute path: ${trimmed}`);
  }
  let real;
  try {
    real = fs.realpathSync(trimmed);
  } catch (_) {
    throw new BridgeError('BAD_CWD', `cwd does not exist: ${trimmed}`);
  }
  let st;
  try {
    st = fs.statSync(real);
  } catch (_) {
    throw new BridgeError('BAD_CWD', `cannot inspect cwd: ${trimmed}`);
  }
  if (!st.isDirectory()) {
    throw new BridgeError('BAD_CWD', `cwd is not a directory: ${trimmed}`);
  }
  return real;
}

function enforceCwdPolicy(realCwd, cfg) {
  for (const denied of cfg.deny_roots || []) {
    if (!denied) continue;
    let deniedReal;
    try {
      deniedReal = fs.realpathSync(denied);
    } catch (_) {
      deniedReal = path.resolve(denied);
    }
    if (isUnder(realCwd, deniedReal)) {
      throw new BridgeError('CWD_DENIED', `cwd is inside a protected directory: ${deniedReal}`, {
        cwd: realCwd,
        denied_root: deniedReal
      });
    }
  }

  if (Array.isArray(cfg.allowed_roots) && cfg.allowed_roots.length > 0) {
    const permitted = cfg.allowed_roots.some((root) => {
      let rootReal;
      try {
        rootReal = fs.realpathSync(root);
      } catch (_) {
        rootReal = path.resolve(root);
      }
      return isUnder(realCwd, rootReal);
    });
    if (!permitted) {
      throw new BridgeError('CWD_DENIED', 'cwd is outside configured allowed_roots', {
        cwd: realCwd,
        allowed_roots: cfg.allowed_roots
      });
    }
  }
}

function enforceSandboxPolicy(requestedSandbox, cfg) {
  const sandbox = requestedSandbox || cfg.default_sandbox || 'read-only';
  const allowedNow = cfg.allow_danger_full_access === true ? [...ALL_KNOWN_SANDBOXES] : [...ALLOWED_STANDARD_SANDBOXES];
  if (!ALL_KNOWN_SANDBOXES.has(sandbox)) {
    throw new BridgeError('BAD_SANDBOX', `invalid sandbox mode: ${sandbox}`, {
      allowed: allowedNow
    });
  }
  if (sandbox === 'danger-full-access') {
    if (cfg.allow_danger_full_access !== true) {
      throw new BridgeError(
        'SANDBOX_DENIED',
        'danger-full-access is disabled by bridge least-privilege policy (set allow_danger_full_access: true in ${PLUGIN_DATA}/config.local.json to opt in); use read-only or workspace-write',
        { allowed: [...ALLOWED_STANDARD_SANDBOXES] }
      );
    }
  }
  return sandbox;
}

function enforceRecursionGuard(env = process.env) {
  if (env.CODEX_SUBAGENT_BRIDGE_TASK_ID || env.DCB_TASK_ID) {
    throw new BridgeError(
      'RECURSION_DENIED',
      'recursive delegation blocked: bridge was invoked from inside an active delegated Codex worker',
      {
        parent_task_id: env.CODEX_SUBAGENT_BRIDGE_TASK_ID || env.DCB_TASK_ID
      }
    );
  }
}

function enforceConcurrentWriteSafety(realCwd, sandbox, useWorktree, activeTasks, allowConcurrentWrite = false) {
  if (!WRITABLE_SANDBOXES.has(sandbox) || useWorktree === true || allowConcurrentWrite === true) {
    return;
  }
  const overlapping = activeTasks.filter((t) => {
    if (!WRITABLE_SANDBOXES.has(t.sandbox)) return false;
    const targetDir = t.execution_cwd || t.cwd_real;
    if (!targetDir) return false;
    return isUnder(realCwd, targetDir) || isUnder(targetDir, realCwd);
  });
  if (overlapping.length > 0) {
    throw new BridgeError(
      'CONCURRENT_WRITE_CONFLICT',
      'another writable Codex task (workspace-write or danger-full-access) is already active on an overlapping directory; set use_worktree:true for Git isolation or wait for the active task to finish',
      {
        requested_cwd: realCwd,
        conflicting_task_ids: overlapping.map((t) => t.id)
      }
    );
  }
}

function buildSanitizedChildEnv(taskId, cfg, baseEnv = process.env) {
  const denySet = new Set((cfg.env_deny || []).map((k) => String(k).toUpperCase()));
  const env = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (denySet.has(upper)) continue;
    // Also strip any dynamic *_API_KEY or *_SECRET_KEY variables unrelated to Codex runtime
    if (/(_API_KEY|_SECRET_KEY|_ACCESS_TOKEN)$/.test(upper) && !upper.startsWith('CODEX_')) continue;
    env[k] = v;
  }
  const depth = Number(baseEnv.CODEX_SUBAGENT_BRIDGE_DEPTH || '0') + 1;
  env.CODEX_SUBAGENT_BRIDGE_TASK_ID = taskId;
  env.CODEX_SUBAGENT_BRIDGE_DEPTH = String(depth);
  env.CODEX_HOME = cfg.codexHome;
  return env;
}

function gitRun(args, cwd) {
  return cp.execFileSync('git', ['-C', cwd].concat(args), {
    encoding: 'utf8',
    timeout: 20000,
    stdio: ['pipe', 'pipe', 'pipe']
  });
}

function getGitRepoRoot(cwd) {
  try {
    return fs.realpathSync(gitRun(['rev-parse', '--show-toplevel'], cwd).trim());
  } catch (_) {
    return null;
  }
}

/**
 * Create an isolated detached Git worktree at HEAD inside plugin data dir,
 * leaving the user's primary working tree and uncommitted changes untouched.
 */
function createIsolatedWorktree(taskId, realCwd, cfg) {
  const repoRoot = getGitRepoRoot(realCwd);
  if (!repoRoot) {
    throw new BridgeError('WORKTREE_FAILED', `use_worktree:true requires a Git repository: ${realCwd}`);
  }
  let head;
  try {
    head = gitRun(['rev-parse', 'HEAD'], repoRoot).trim();
  } catch (e) {
    throw new BridgeError('WORKTREE_FAILED', `cannot resolve HEAD for worktree in ${repoRoot}: ${e.message}`);
  }
  fs.mkdirSync(cfg.worktreesDir, { recursive: true });
  const wtPath = path.join(cfg.worktreesDir, taskId);
  try {
    gitRun(['worktree', 'add', '--detach', wtPath, head], repoRoot);
  } catch (e) {
    throw new BridgeError('WORKTREE_FAILED', `git worktree add failed: ${(e.stderr || e.message || '').toString().trim()}`);
  }
  const relSubdir = path.relative(repoRoot, realCwd);
  const execCwd = relSubdir ? path.join(wtPath, relSubdir) : wtPath;
  return {
    repo_root: repoRoot,
    worktree_root: wtPath,
    execution_cwd: fs.existsSync(execCwd) ? execCwd : wtPath,
    base_commit: head
  };
}

module.exports = {
  ALLOWED_STANDARD_SANDBOXES,
  isUnder,
  canonicalizeCwd,
  enforceCwdPolicy,
  enforceSandboxPolicy,
  enforceRecursionGuard,
  enforceConcurrentWriteSafety,
  buildSanitizedChildEnv,
  getGitRepoRoot,
  createIsolatedWorktree
};
