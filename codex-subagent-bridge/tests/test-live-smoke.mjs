#!/usr/bin/env node
/**
 * Minimal-quota live validation suite against the REAL installed OpenAI Codex CLI
 * through the installed plugin's MCP stdio server.
 *
 * Covers:
 * - ChatGPT authentication reuse (`codex_check`, `codex_list_models`)
 * - Explicit model + reasoning effort selection (`gpt-6.2-sol` + `low`, `gpt-6.2-astra` + `low`)
 * - Read-only repository analysis (Workspace A: repo root)
 * - Controlled implementation in disposable Git workspace (Workspace B) with isolated worktree
 * - Concurrent execution of 2 independent tasks across 2 different workspaces
 * - Session continuation (`codex_resume`) preserving real Codex thread_id
 * - Live cancellation (`codex_cancel`)
 */
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INSTALLED_PLUGIN = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-subagent-bridge');
const SERVER_PATH = fs.existsSync(path.join(INSTALLED_PLUGIN, 'bridge', 'server.js'))
  ? path.join(INSTALLED_PLUGIN, 'bridge', 'server.js')
  : path.resolve(__dirname, '..', 'bridge', 'server.js');
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-live-'));
const liveDataDir = path.join(tmpBase, 'live-plugin-data');
const disposableRepo = path.join(tmpBase, 'disposable-workspace');
fs.mkdirSync(liveDataDir, { recursive: true });
fs.mkdirSync(disposableRepo, { recursive: true });

function git(cwd, args) {
  return cp.execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

git(disposableRepo, ['init']);
git(disposableRepo, ['config', 'user.email', 'smoke@example.com']);
git(disposableRepo, ['config', 'user.name', 'Smoke Test']);
fs.writeFileSync(path.join(disposableRepo, 'math.js'), 'function add(a, b) { return a + b; }\nmodule.exports = { add };\n', 'utf8');
git(disposableRepo, ['add', 'math.js']);
git(disposableRepo, ['commit', '-m', 'init disposable workspace']);
fs.writeFileSync(path.join(disposableRepo, 'USER_UNCOMMITTED.txt'), 'preserve-uncommitted-991\n', 'utf8');

class LiveMcpClient {
  constructor() {
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
    this.child = cp.spawn(process.execPath, [SERVER_PATH, '--data-dir', liveDataDir], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.child.stdout.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const r = this.pending.get(msg.id);
        if (r) {
          this.pending.delete(msg.id);
          r(msg);
        }
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 240000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async callTool(name, args = {}) {
    const resp = await this.request('tools/call', { name, arguments: args });
    assert.ok(resp.result, `Unexpected RPC response: ${JSON.stringify(resp)}`);
    return {
      isError: Boolean(resp.result.isError),
      payload: JSON.parse(resp.result.content[0].text)
    };
  }

  async close() {
    this.child.stdin.end();
    await new Promise((resolve) => this.child.once('exit', resolve));
  }
}

const results = {};
const client = new LiveMcpClient();

try {
  console.log(`=== Live Codex Validation via ${SERVER_PATH} ===`);

  const init = await client.request('initialize', {
    protocolVersion: '2025-06-18',
    clientInfo: { name: 'live-smoke', version: '1.0' },
    capabilities: {}
  });
  assert.equal(init.result.serverInfo.name, 'codex-subagent-bridge');

  // 1. Check health & ChatGPT auth
  const check = await client.callTool('codex_check');
  assert.equal(check.isError, false);
  assert.equal(check.payload.ok, true);
  assert.equal(check.payload.auth.mode, 'chatgpt');
  results.check = {
    ok: check.payload.ok,
    codex_version: check.payload.codex.version,
    auth_mode: check.payload.auth.mode,
    base_url: check.payload.codex.config_toml.openai_base_url,
    base_url_probe: check.payload.codex.base_url_probe
  };
  console.log('[PASS] codex_check:', JSON.stringify(results.check));

  // 2. List verified models
  const models = await client.callTool('codex_list_models');
  assert.equal(models.isError, false);
  assert.equal(models.payload.aliases['sol-high'].verified, true);
  assert.equal(models.payload.aliases['astra-xhigh'].verified, true);
  assert.equal(models.payload.aliases['astra-max'].verified, true);
  results.models = {
    catalog_sources: models.payload.catalog_sources,
    verified_slugs: models.payload.models.map((m) => m.slug)
  };
  console.log('[PASS] codex_list_models:', JSON.stringify(results.models));

  // 3. Concurrent tasks across 2 different workspaces:
  //    Task A: Read-only analysis on REPO_ROOT using explicit gpt-6.2-astra + low
  //    Task B: Controlled implementation on disposableRepo (use_worktree: true) using explicit gpt-6.2-sol + low
  const [spawnA, spawnB] = await Promise.all([
    client.callTool('codex_spawn', {
      task: 'Read codex-subagent-bridge/plugin.json and reply ONLY with a single line: PLUGIN_NAME=<name> VERSION=<version>. Do not modify any files.',
      cwd: REPO_ROOT,
      model: 'gpt-6.2-astra',
      effort: 'low',
      sandbox: 'read-only',
      client_key: 'live-smoke-ws-a'
    }),
    client.callTool('codex_spawn', {
      task: 'In this workspace, add a function `multiply(a, b)` returning `a * b` to math.js and export it alongside `add`. Then run `node -e "const m=require(\'./math.js\'); console.log(m.add(2,3), m.multiply(4,5));"` to verify. Reply concisely with the output.',
      cwd: disposableRepo,
      model: 'gpt-6.2-sol',
      effort: 'low',
      sandbox: 'workspace-write',
      use_worktree: true,
      client_key: 'live-smoke-ws-b'
    })
  ]);

  assert.equal(spawnA.isError, false, JSON.stringify(spawnA));
  assert.equal(spawnB.isError, false, JSON.stringify(spawnB));
  const idA = spawnA.payload.task.id;
  const idB = spawnB.payload.task.id;
  console.log(`[INFO] Spawned concurrent tasks: A=${idA} (astra/low, read-only, repo) & B=${idB} (sol/low, worktree-write, disposable)`);

  const [waitA, waitB] = await Promise.all([
    client.callTool('codex_wait', { id: idA, timeout_ms: 180000 }),
    client.callTool('codex_wait', { id: idB, timeout_ms: 180000 })
  ]);

  assert.equal(waitA.payload.task.status, 'completed', `Task A failed: ${JSON.stringify(waitA.payload)}`);
  assert.equal(waitB.payload.task.status, 'completed', `Task B failed: ${JSON.stringify(waitB.payload)}`);
  assert.ok(waitA.payload.result.last_message.includes('codex-subagent-bridge'), `Unexpected Task A output: ${waitA.payload.result.last_message}`);

  const wtRoot = waitB.payload.task.worktree.worktree_root;
  const wtMath = fs.readFileSync(path.join(wtRoot, 'math.js'), 'utf8');
  assert.ok(wtMath.includes('multiply'), `Expected multiply in worktree math.js: ${wtMath}`);
  const mainMath = fs.readFileSync(path.join(disposableRepo, 'math.js'), 'utf8');
  assert.equal(mainMath.includes('multiply'), false, 'Primary repo must remain unmodified when use_worktree:true');
  assert.equal(fs.readFileSync(path.join(disposableRepo, 'USER_UNCOMMITTED.txt'), 'utf8'), 'preserve-uncommitted-991\n');

  results.concurrent_ws_a_readonly_astra = {
    id: idA,
    model: waitA.payload.task.model,
    effort: waitA.payload.task.effort,
    thread_id: waitA.payload.task.thread_id,
    usage: waitA.payload.usage,
    last_message: waitA.payload.result.last_message.trim()
  };
  results.concurrent_ws_b_worktree_sol = {
    id: idB,
    model: waitB.payload.task.model,
    effort: waitB.payload.task.effort,
    thread_id: waitB.payload.task.thread_id,
    worktree_root: wtRoot,
    usage: waitB.payload.usage,
    git_diff_stat: waitB.payload.result.git_changes?.diff_stat?.trim() || null,
    last_message: waitB.payload.result.last_message.trim()
  };
  console.log('[PASS] Task A (read-only Astra):', JSON.stringify(results.concurrent_ws_a_readonly_astra));
  console.log('[PASS] Task B (worktree write Sol):', JSON.stringify(results.concurrent_ws_b_worktree_sol));

  // 4. Live session continuation (`codex_resume`) on Task A's real thread_id
  const resumed = await client.callTool('codex_resume', {
    id: idA,
    task: 'In our previous turn you checked plugin.json. Reply with exactly: RESUME_CONFIRMED_9241',
    effort: 'low',
    wait: true,
    wait_timeout_ms: 120000
  });
  assert.equal(resumed.isError, false, JSON.stringify(resumed));
  assert.equal(resumed.payload.task.status, 'completed', JSON.stringify(resumed.payload));
  assert.equal(resumed.payload.resumed_thread, waitA.payload.task.thread_id);
  assert.ok(resumed.payload.result.last_message.includes('RESUME_CONFIRMED_9241'), resumed.payload.result.last_message);
  results.live_resume = {
    id: idA,
    resumed_thread: resumed.payload.resumed_thread,
    runs: resumed.payload.task.runs,
    last_message: resumed.payload.result.last_message.trim()
  };
  console.log('[PASS] codex_resume:', JSON.stringify(results.live_resume));

  // 5. Live cancellation (`codex_cancel`) on a newly spawned read-only task
  const cancelTarget = await client.callTool('codex_spawn', {
    task: 'List every file in this repository and write a very long architectural essay.',
    cwd: REPO_ROOT,
    alias: 'sol-low',
    sandbox: 'read-only'
  });
  assert.equal(cancelTarget.isError, false);
  const cancelId = cancelTarget.payload.task.id;
  await new Promise((r) => setTimeout(r, 350));
  const cancelled = await client.callTool('codex_cancel', { id: cancelId });
  const waitedCancel = await client.callTool('codex_wait', { id: cancelId, timeout_ms: 8000 });
  assert.equal(waitedCancel.payload.task.status, 'cancelled', JSON.stringify(waitedCancel.payload));
  results.live_cancel = {
    id: cancelId,
    initial_cancel_status: cancelled.payload.task.status,
    final_status: waitedCancel.payload.task.status
  };
  console.log('[PASS] codex_cancel:', JSON.stringify(results.live_cancel));

  console.log('\n=== LIVE VALIDATION SUMMARY ===');
  console.log(JSON.stringify(results, null, 2));
} finally {
  await client.close();
  try {
    git(disposableRepo, ['worktree', 'prune']);
  } catch (_) {}
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch (_) {}
}
