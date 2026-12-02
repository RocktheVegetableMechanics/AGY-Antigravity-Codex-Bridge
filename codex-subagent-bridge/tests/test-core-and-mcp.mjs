#!/usr/bin/env node
/**
 * Comprehensive zero-quota automated test suite for `codex-subagent-bridge`.
 * Exercises real MCP stdio JSON-RPC 2.0 against `bridge/server.js` using `mock-codex.js`.
 */
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(PLUGIN_ROOT, 'bridge', 'server.js');
const MOCK_CODEX = path.join(__dirname, 'mock-codex.js');

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-bridge-test-'));
const dataDir = path.join(tmpBase, 'plugin-data');
const fakeCodexHome = path.join(tmpBase, 'codex-home');
const wsA = path.join(tmpBase, 'workspace-a');
const wsB = path.join(tmpBase, 'workspace-b');

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(fakeCodexHome, { recursive: true });
fs.mkdirSync(wsA, { recursive: true });
fs.mkdirSync(wsB, { recursive: true });

// Write a fake Codex catalog matching verified GPT-6.2 Sol & Astra models
fs.writeFileSync(
  path.join(fakeCodexHome, 'config.toml'),
  'model = "gpt-6.2-sol"\nservice_tier = "priority"\nmodel_catalog_json = "custom-catalog.json"\n',
  'utf8'
);
fs.writeFileSync(
  path.join(fakeCodexHome, 'custom-catalog.json'),
  JSON.stringify({
    models: [
      {
        slug: 'gpt-6.2-sol',
        display_name: 'GPT-6.2-Sol',
        visibility: 'list',
        default_reasoning_level: 'low',
        supported_reasoning_levels: [
          { effort: 'low' }, { effort: 'medium' }, { effort: 'high' },
          { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' }
        ],
        service_tiers: [
          { id: 'priority', name: 'Fast', description: '2x speed, increased usage' }
        ],
        additional_speed_tiers: ['fast']
      },
      {
        slug: 'gpt-6.2-astra',
        display_name: 'GPT-6.2-Astra',
        visibility: 'list',
        default_reasoning_level: 'low',
        supported_reasoning_levels: [
          { effort: 'low' }, { effort: 'medium' }, { effort: 'high' },
          { effort: 'xhigh' }, { effort: 'max' }
        ],
        service_tiers: [
          { id: 'priority', name: 'Fast', description: '2x speed, increased usage' }
        ],
        additional_speed_tiers: ['fast']
      },
      {
        slug: 'gpt-standard-only',
        display_name: 'GPT-Standard-Only',
        visibility: 'list',
        default_reasoning_level: 'low',
        supported_reasoning_levels: [
          { effort: 'low' }, { effort: 'medium' }
        ],
        service_tiers: []
      }
    ]
  }),
  'utf8'
);

// Configure bridge to use mock-codex.js and concurrency=2
fs.writeFileSync(
  path.join(dataDir, 'config.local.json'),
  JSON.stringify({
    codex_bin: process.execPath,
    codex_prefix_args: [MOCK_CODEX],
    max_concurrent: 2,
    min_timeout_ms: 200,
    enable_live_catalog_probe: false
  }),
  'utf8'
);

// Initialize wsA as a real Git repository with an uncommitted user file
function git(cwd, args) {
  return cp.execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}
git(wsA, ['init']);
git(wsA, ['config', 'user.email', 'test@example.com']);
git(wsA, ['config', 'user.name', 'Test User']);
fs.writeFileSync(path.join(wsA, 'README.md'), '# Workspace A\n', 'utf8');
git(wsA, ['add', 'README.md']);
git(wsA, ['commit', '-m', 'initial commit']);
fs.writeFileSync(path.join(wsA, 'UNCOMMITTED_USER_WORK.txt'), 'do not touch me\n', 'utf8');

class McpClient {
  constructor(extraEnv = {}, customDataDir = dataDir) {
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
    this.child = cp.spawn(process.execPath, [SERVER_PATH, '--data-dir', customDataDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CODEX_HOME: fakeCodexHome,
        PLUGIN_ROOT,
        // Deliberately inject sensitive env vars to assert they are stripped before reaching Codex!
        OPENAI_API_KEY: 'sk-should-be-stripped',
        OPENAI_BASE_URL: 'https://should-be-stripped.example',
        GEMINI_API_KEY: 'gem-should-be-stripped',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-should-be-stripped',
        GITHUB_TOKEN: 'ghp-should-be-stripped',
        ...extraEnv
      }
    });
    this.child.stdout.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const resolver = this.pending.get(msg.id);
        if (resolver) {
          this.pending.delete(msg.id);
          resolver(msg);
        }
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout for ${method}`));
      }, 15000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async callTool(name, args = {}) {
    const resp = await this.request('tools/call', { name, arguments: args });
    assert.ok(resp.result, `Expected result for ${name}, got: ${JSON.stringify(resp)}`);
    const text = resp.result.content[0].text;
    return {
      isError: Boolean(resp.result.isError),
      payload: JSON.parse(text)
    };
  }

  async close() {
    this.child.stdin.end();
    await new Promise((resolve) => this.child.once('exit', resolve));
  }
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

console.log('=== Running codex-subagent-bridge automated MCP & security tests ===');

const client = new McpClient();

try {
  await test('1. Plugin strict manifest & structure validation', async () => {
    const r = cp.spawnSync(process.execPath, [path.join(PLUGIN_ROOT, 'scripts', 'validate-plugin.mjs'), '--strict', '--json', PLUGIN_ROOT], { encoding: 'utf8' });
    assert.equal(r.status, 0, `Validator failed: ${r.stdout} ${r.stderr}`);
    const report = JSON.parse(r.stdout);
    assert.equal(report.strictValid, true);
    assert.deepEqual(report.plugin.mcpServers, ['codex']);
    assert.ok(report.plugin.skills.includes('delegate-to-codex'));
    assert.ok(report.plugin.skills.includes('cross-model-review'));
  });

  await test('2. MCP initialize, ping, and tools/list discover all 9 tools', async () => {
    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: { name: 'test-runner', version: '1.0' },
      capabilities: {}
    });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'codex-subagent-bridge');

    const ping = await client.request('ping');
    assert.deepEqual(ping.result, {});

    const list = await client.request('tools/list');
    const names = list.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'codex_cancel', 'codex_check', 'codex_list', 'codex_list_models',
      'codex_result', 'codex_resume', 'codex_spawn', 'codex_status', 'codex_wait'
    ]);
    const spawnSchema = list.result.tools.find((t) => t.name === 'codex_spawn').inputSchema;
    assert.deepEqual(spawnSchema.properties.sandbox.enum, ['read-only', 'workspace-write', 'danger-full-access']);
  });

  await test('3. codex_check & codex_list_models verify auth and custom catalog', async () => {
    const chk = await client.callTool('codex_check');
    assert.equal(chk.isError, false);
    assert.equal(chk.payload.ok, true);
    assert.equal(chk.payload.auth.mode, 'chatgpt');
    assert.equal(chk.payload.auth.openai_api_key_stripped_for_workers, true);
    assert.equal(chk.payload.codex.config_toml.service_tier, 'priority');

    const lm = await client.callTool('codex_list_models');
    assert.equal(lm.isError, false);
    assert.equal(lm.payload.codex_config.default_service_tier, 'priority');
    assert.equal(lm.payload.aliases['sol-high'].verified, true);
    assert.equal(lm.payload.aliases['sol-high'].supports_fast, true);
    assert.equal(lm.payload.aliases['astra-xhigh'].verified, true);
    assert.equal(lm.payload.aliases['astra-max'].verified, true);
    assert.ok(lm.payload.catalog_sources.includes('custom-catalog.json'));
    const solEntry = lm.payload.models.find((m) => m.slug === 'gpt-6.2-sol');
    const stdEntry = lm.payload.models.find((m) => m.slug === 'gpt-standard-only');
    assert.equal(solEntry.supports_fast, true);
    assert.equal(solEntry.service_tiers[0].id, 'priority');
    assert.equal(stdEntry.supports_fast, false);
  });

  await test('4. Strict model/effort validation rejects unverified models without silent substitution', async () => {
    const r1 = await client.callTool('codex_spawn', { task: 'test', cwd: wsA, model: 'gpt-99-nonexistent' });
    assert.equal(r1.isError, true);
    assert.equal(r1.payload.error.code, 'MODEL_NOT_VERIFIED');
    assert.equal(r1.payload.error.category, 'model');

    const r2 = await client.callTool('codex_spawn', { task: 'test', cwd: wsA, model: 'gpt-6.2-astra', effort: 'ultra' });
    assert.equal(r2.isError, true);
    assert.equal(r2.payload.error.code, 'EFFORT_NOT_SUPPORTED');

    const r3 = await client.callTool('codex_spawn', { task: 'test', cwd: wsA, alias: 'does-not-exist' });
    assert.equal(r3.isError, true);
    assert.equal(r3.payload.error.code, 'UNKNOWN_ALIAS');
  });

  await test('5. Security guards enforce cwd, sandbox, and credential sanitization', async () => {
    const rel = await client.callTool('codex_spawn', { task: 'test', cwd: './relative' });
    assert.equal(rel.isError, true);
    assert.equal(rel.payload.error.code, 'BAD_CWD');

    const deniedCodex = await client.callTool('codex_spawn', { task: 'test', cwd: fakeCodexHome });
    assert.equal(deniedCodex.isError, true);
    assert.equal(deniedCodex.payload.error.code, 'CWD_DENIED');
    assert.equal(deniedCodex.payload.error.category, 'permission');

    const deniedData = await client.callTool('codex_spawn', { task: 'test', cwd: dataDir });
    assert.equal(deniedData.isError, true);
    assert.equal(deniedData.payload.error.code, 'CWD_DENIED');

    const deniedDanger = await client.callTool('codex_spawn', { task: 'test', cwd: wsA, sandbox: 'danger-full-access' });
    assert.equal(deniedDanger.isError, true);
    assert.equal(deniedDanger.payload.error.code, 'SANDBOX_DENIED');
  });

  let savedTaskId = null;
  let savedThreadId = null;

  await test('6. Async spawn, idempotency client_key, wait, result, and env sanitization', async () => {
    const s1 = await client.callTool('codex_spawn', {
      task: 'Analyze workspace A',
      cwd: wsA,
      alias: 'astra-xhigh',
      client_key: 'idemp-key-001'
    });
    assert.equal(s1.isError, false);
    savedTaskId = s1.payload.task.id;
    assert.equal(s1.payload.task.model, 'gpt-6.2-astra');
    assert.equal(s1.payload.task.effort, 'xhigh');
    assert.equal(s1.payload.task.sandbox, 'read-only');

    // Duplicate call with same client_key returns existing task without re-spawning
    const s2 = await client.callTool('codex_spawn', {
      task: 'Analyze workspace A',
      cwd: wsA,
      alias: 'astra-xhigh',
      client_key: 'idemp-key-001'
    });
    assert.equal(s2.payload.deduplicated, true);
    assert.equal(s2.payload.task.id, savedTaskId);

    const w = await client.callTool('codex_wait', { id: savedTaskId, timeout_ms: 10000 });
    assert.equal(w.payload.task.status, 'completed');
    assert.ok(w.payload.task.thread_id);
    savedThreadId = w.payload.task.thread_id;

    const parsedOut = JSON.parse(w.payload.result.last_message);
    assert.equal(parsedOut.model, 'gpt-6.2-astra');
    assert.equal(parsedOut.effort, 'xhigh');
    assert.equal(parsedOut.sandbox, 'read-only');
    assert.deepEqual(parsedOut.leaked_env_keys, []); // All sensitive API keys stripped!
    assert.equal(parsedOut.task_id_env, savedTaskId);
    assert.equal(parsedOut.depth_env, '1');
  });

  await test('7. Session continuation (codex_resume) preserves thread_id and updates model/effort', async () => {
    const res = await client.callTool('codex_resume', {
      id: savedTaskId,
      task: 'Follow up with extra check',
      model: 'gpt-6.2-sol',
      effort: 'high',
      wait: true,
      wait_timeout_ms: 10000
    });
    assert.equal(res.isError, false);
    assert.equal(res.payload.task.status, 'completed');
    assert.equal(res.payload.resumed_thread, savedThreadId);
    assert.equal(res.payload.task.runs, 2);
    const parsedOut = JSON.parse(res.payload.result.last_message);
    assert.equal(parsedOut.mode, 'resume');
    assert.equal(parsedOut.thread_id, savedThreadId);
    assert.equal(parsedOut.model, 'gpt-6.2-sol');
    assert.equal(parsedOut.effort, 'high');
    assert.equal(parsedOut.service_tier, null);
  });

  await test('8. Per-delegation dynamic Fast mode (fast/service_tier) on spawn, resume, and validation', async () => {
    // 8a. Explicitly enable Fast mode (fast: true -> service_tier="priority")
    const fastOn = await client.callTool('codex_spawn', {
      task: 'Fast mode on check',
      cwd: wsA,
      alias: 'sol-low',
      fast: true,
      wait: true,
      wait_timeout_ms: 10000
    });
    assert.equal(fastOn.isError, false);
    assert.equal(fastOn.payload.task.fast, true);
    assert.equal(fastOn.payload.task.service_tier, 'priority');
    const fastOnOut = JSON.parse(fastOn.payload.result.last_message);
    assert.equal(fastOnOut.effort, 'low');
    assert.equal(fastOnOut.service_tier, 'priority');

    // 8b. Resume without fast/service_tier inherits previous task's Fast tier
    const fastInherit = await client.callTool('codex_resume', {
      id: fastOn.payload.task.id,
      task: 'Resume inheriting fast tier',
      wait: true,
      wait_timeout_ms: 10000
    });
    assert.equal(fastInherit.isError, false);
    assert.equal(fastInherit.payload.task.fast, true);
    assert.equal(fastInherit.payload.task.service_tier, 'priority');
    assert.equal(JSON.parse(fastInherit.payload.result.last_message).service_tier, 'priority');

    // 8c. Dynamically disable Fast mode on resume (fast: false -> service_tier="default")
    const fastOffResume = await client.callTool('codex_resume', {
      id: fastOn.payload.task.id,
      task: 'Resume switching back to standard speed',
      fast: false,
      wait: true,
      wait_timeout_ms: 10000
    });
    assert.equal(fastOffResume.isError, false);
    assert.equal(fastOffResume.payload.task.fast, false);
    assert.equal(fastOffResume.payload.task.service_tier, 'default');
    assert.equal(JSON.parse(fastOffResume.payload.result.last_message).service_tier, 'default');

    // 8d. Explicitly disable Fast mode on spawn (overrides config.toml service_tier="priority")
    const fastOffSpawn = await client.callTool('codex_spawn', {
      task: 'Standard speed spawn check',
      cwd: wsA,
      alias: 'astra-low',
      fast: false,
      wait: true,
      wait_timeout_ms: 10000
    });
    assert.equal(fastOffSpawn.isError, false);
    assert.equal(fastOffSpawn.payload.task.fast, false);
    assert.equal(fastOffSpawn.payload.task.service_tier, 'default');
    assert.equal(JSON.parse(fastOffSpawn.payload.result.last_message).service_tier, 'default');

    // 8e. Explicit service_tier="fast" passes through cleanly
    const explicitFast = await client.callTool('codex_spawn', {
      task: 'Explicit service_tier=fast check',
      cwd: wsA,
      model: 'gpt-6.2-sol',
      effort: 'low',
      service_tier: 'fast',
      wait: true,
      wait_timeout_ms: 10000
    });
    assert.equal(explicitFast.isError, false);
    assert.equal(explicitFast.payload.task.fast, true);
    assert.equal(explicitFast.payload.task.service_tier, 'fast');
    assert.equal(JSON.parse(explicitFast.payload.result.last_message).service_tier, 'fast');

    // 8f. Conflict & unsupported model validation (zero silent substitution)
    const conflict1 = await client.callTool('codex_spawn', {
      task: 'Conflict fast=true + default',
      cwd: wsA,
      alias: 'sol-low',
      fast: true,
      service_tier: 'default'
    });
    assert.equal(conflict1.isError, true);
    assert.equal(conflict1.payload.error.code, 'BAD_SERVICE_TIER');
    assert.equal(conflict1.payload.error.category, 'validation');

    const conflict2 = await client.callTool('codex_spawn', {
      task: 'Conflict fast=false + priority',
      cwd: wsA,
      alias: 'sol-low',
      fast: false,
      service_tier: 'priority'
    });
    assert.equal(conflict2.isError, true);
    assert.equal(conflict2.payload.error.code, 'BAD_SERVICE_TIER');

    const unsupported = await client.callTool('codex_spawn', {
      task: 'Unsupported fast model',
      cwd: wsA,
      model: 'gpt-standard-only',
      effort: 'low',
      fast: true
    });
    assert.equal(unsupported.isError, true);
    assert.equal(unsupported.payload.error.code, 'SERVICE_TIER_NOT_SUPPORTED');
    assert.equal(unsupported.payload.error.category, 'model');

    // Standard speed on gpt-standard-only succeeds
    const standardOk = await client.callTool('codex_spawn', {
      task: 'Standard speed on standard-only model',
      cwd: wsA,
      model: 'gpt-standard-only',
      effort: 'low',
      fast: false,
      wait: true,
      wait_timeout_ms: 10000
    });
    assert.equal(standardOk.isError, false);
    assert.equal(standardOk.payload.task.service_tier, 'default');
  });

  await test('9. Isolated Git worktree protects uncommitted user changes and enables safe parallel writes', async () => {
    const w = await client.callTool('codex_spawn', {
      task: 'Create helper file MOCK_WRITE_FILE=src/helper.txt',
      cwd: wsA,
      alias: 'sol-high',
      sandbox: 'workspace-write',
      use_worktree: true,
      wait: true,
      wait_timeout_ms: 10000
    });
    assert.equal(w.isError, false);
    assert.equal(w.payload.task.status, 'completed');
    const wtRoot = w.payload.task.worktree.worktree_root;
    assert.ok(fs.existsSync(path.join(wtRoot, 'src', 'helper.txt')), 'File should be written inside isolated worktree');
    assert.equal(fs.existsSync(path.join(wsA, 'src', 'helper.txt')), false, 'Primary repo must remain untouched');
    assert.equal(fs.readFileSync(path.join(wsA, 'UNCOMMITTED_USER_WORK.txt'), 'utf8'), 'do not touch me\n');
    assert.ok(w.payload.result.git_changes.new_untracked.some((l) => l.includes('src/helper.txt')));
  });

  await test('10. Concurrency limit, concurrent write conflict guard, and cancellation', async () => {
    const t1 = await client.callTool('codex_spawn', {
      task: 'Slow write task MOCK_SLEEP_MS=8000',
      cwd: wsB,
      alias: 'sol-low',
      sandbox: 'workspace-write'
    });
    assert.equal(t1.isError, false);

    // Second workspace-write on same wsB without worktree MUST be blocked!
    const conflict = await client.callTool('codex_spawn', {
      task: 'Conflicting write task',
      cwd: wsB,
      alias: 'sol-low',
      sandbox: 'workspace-write'
    });
    assert.equal(conflict.isError, true);
    assert.equal(conflict.payload.error.code, 'CONCURRENT_WRITE_CONFLICT');
    assert.equal(conflict.payload.error.category, 'permission');

    // Second read-only task on wsA succeeds concurrently (2/2)
    const t2 = await client.callTool('codex_spawn', {
      task: 'Slow read task MOCK_SLEEP_MS=8000',
      cwd: wsA,
      alias: 'astra-low'
    });
    assert.equal(t2.isError, false);

    // Third task exceeds max_concurrent=2
    const t3 = await client.callTool('codex_spawn', {
      task: 'Overflow task',
      cwd: wsA,
      alias: 'sol-low'
    });
    assert.equal(t3.isError, true);
    assert.equal(t3.payload.error.code, 'CONCURRENCY_LIMIT');

    // Cancel both running tasks
    const c1 = await client.callTool('codex_cancel', { id: t1.payload.task.id });
    const c2 = await client.callTool('codex_cancel', { id: t2.payload.task.id });
    assert.ok(['cancelling', 'cancelled'].includes(c1.payload.task.status));
    assert.ok(['cancelling', 'cancelled'].includes(c2.payload.task.status));

    const w1 = await client.callTool('codex_wait', { id: t1.payload.task.id, timeout_ms: 5000 });
    const w2 = await client.callTool('codex_wait', { id: t2.payload.task.id, timeout_ms: 5000 });
    assert.equal(w1.payload.task.status, 'cancelled');
    assert.equal(w2.payload.task.status, 'cancelled');
  });

  await test('11. Timeout & structured failure classification (auth, quota, permission, model)', async () => {
    const to = await client.callTool('codex_spawn', {
      task: 'Will timeout MOCK_SLEEP_MS=5000',
      cwd: wsA,
      alias: 'sol-low',
      timeout_ms: 300,
      wait: true,
      wait_timeout_ms: 4000
    });
    assert.equal(to.payload.task.status, 'timeout');
    assert.equal(to.payload.task.error_code, 'TIMEOUT');
    assert.equal(to.payload.task.error_category, 'timeout');

    for (const [marker, code, category] of [
      ['MOCK_FAIL_AUTH', 'AUTH_REQUIRED', 'authentication'],
      ['MOCK_FAIL_QUOTA', 'QUOTA_EXCEEDED', 'quota'],
      ['MOCK_FAIL_PERMISSION', 'PERMISSION_DENIED', 'permission'],
      ['MOCK_FAIL_MODEL', 'MODEL_UNAVAILABLE', 'model']
    ]) {
      const r = await client.callTool('codex_spawn', {
        task: `Trigger ${marker}`,
        cwd: wsA,
        alias: 'sol-low',
        wait: true,
        wait_timeout_ms: 5000
      });
      assert.equal(r.payload.task.status, 'failed');
      assert.equal(r.payload.task.error_code, code);
      assert.equal(r.payload.task.error_category, category);
    }
  });

  await test('12. Recursion guard blocks nested delegation inside a Codex worker', async () => {
    const nested = new McpClient({ CODEX_SUBAGENT_BRIDGE_TASK_ID: 'cxparent123456' });
    try {
      const r = await nested.callTool('codex_spawn', { task: 'Nested call', cwd: wsA, alias: 'sol-low' });
      assert.equal(r.isError, true);
      assert.equal(r.payload.error.code, 'RECURSION_DENIED');
      assert.equal(r.payload.error.category, 'permission');
    } finally {
      await nested.close();
    }
  });

  await test('13. MCP server restart persistence and detached worker survival', async () => {
    const sp = await client.callTool('codex_spawn', {
      task: 'Survive restart MOCK_SLEEP_MS=600',
      cwd: wsA,
      alias: 'sol-low'
    });
    const survivingId = sp.payload.task.id;
    // Close first MCP server immediately while worker is still running
    await client.close();

    // Start a brand-new MCP server against the same dataDir
    const client2 = new McpClient();
    try {
      const waited = await client2.callTool('codex_wait', { id: survivingId, timeout_ms: 8000 });
      assert.equal(waited.payload.task.status, 'completed');
      const listed = await client2.callTool('codex_list', { limit: 20 });
      assert.ok(listed.payload.tasks.some((t) => t.id === savedTaskId));
      assert.ok(listed.payload.tasks.some((t) => t.id === survivingId));
    } finally {
      await client2.close();
    }
  });

  await test('14. Opt-in danger-full-access preserves read-only default and enforces concurrent write guard', async () => {
    const dangerDataDir = path.join(tmpBase, 'plugin-data-danger');
    fs.mkdirSync(dangerDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dangerDataDir, 'config.local.json'),
      JSON.stringify({
        codex_bin: process.execPath,
        codex_prefix_args: [MOCK_CODEX],
        allow_danger_full_access: true,
        max_concurrent: 2,
        min_timeout_ms: 200,
        enable_live_catalog_probe: false
      }),
      'utf8'
    );

    const dangerClient = new McpClient({}, dangerDataDir);
    try {
      const chk = await dangerClient.callTool('codex_check');
      assert.equal(chk.isError, false);
      assert.equal(chk.payload.policy.default_sandbox, 'read-only');
      assert.equal(chk.payload.policy.allow_danger_full_access, true);

      // Omitted sandbox MUST still default to read-only
      const defaultRun = await dangerClient.callTool('codex_spawn', {
        task: 'Verify omitted sandbox stays read-only',
        cwd: wsA,
        alias: 'sol-low',
        wait: true,
        wait_timeout_ms: 10000
      });
      assert.equal(defaultRun.isError, false);
      assert.equal(defaultRun.payload.task.sandbox, 'read-only');
      assert.equal(JSON.parse(defaultRun.payload.result.last_message).sandbox, 'read-only');

      // Explicit danger-full-access succeeds when opted in
      const dangerRun = await dangerClient.callTool('codex_spawn', {
        task: 'Explicit danger-full-access check',
        cwd: wsA,
        alias: 'sol-low',
        sandbox: 'danger-full-access',
        wait: true,
        wait_timeout_ms: 10000
      });
      assert.equal(dangerRun.isError, false);
      assert.equal(dangerRun.payload.task.sandbox, 'danger-full-access');
      assert.equal(JSON.parse(dangerRun.payload.result.last_message).sandbox, 'danger-full-access');

      // Active danger-full-access task blocks overlapping unisolated workspace-write on same cwd
      const slowDanger = await dangerClient.callTool('codex_spawn', {
        task: 'Slow danger task MOCK_SLEEP_MS=8000',
        cwd: wsB,
        alias: 'sol-low',
        sandbox: 'danger-full-access'
      });
      assert.equal(slowDanger.isError, false);

      const overlap = await dangerClient.callTool('codex_spawn', {
        task: 'Overlapping workspace-write should be blocked',
        cwd: wsB,
        alias: 'sol-low',
        sandbox: 'workspace-write'
      });
      assert.equal(overlap.isError, true);
      assert.equal(overlap.payload.error.code, 'CONCURRENT_WRITE_CONFLICT');
      assert.equal(overlap.payload.error.category, 'permission');

      await dangerClient.callTool('codex_cancel', { id: slowDanger.payload.task.id });
      const cancelled = await dangerClient.callTool('codex_wait', { id: slowDanger.payload.task.id, timeout_ms: 5000 });
      assert.equal(cancelled.payload.task.status, 'cancelled');
    } finally {
      await dangerClient.close();
    }
  });

  console.log(`\nALL ${passed}/${passed} AUTOMATED TESTS PASSED.`);
} finally {
  // Clean up git worktrees before removing temp directory
  try {
    git(wsA, ['worktree', 'prune']);
  } catch (_) {}
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch (_) {}
}
