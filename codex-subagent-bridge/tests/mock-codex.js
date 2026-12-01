#!/usr/bin/env node
'use strict';

/**
 * Controllable mock Codex CLI for zero-quota automated tests.
 * Supports: --version, login status, exec --json ..., exec resume --all --json ...
 */

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.169.1-mock\n');
  process.exit(0);
}

if (args[0] === 'login' && args[1] === 'status') {
  if (process.env.MOCK_CODEX_LOGGED_OUT === '1') {
    process.stderr.write('Not logged in\n');
    process.exit(1);
  }
  process.stdout.write('Logged in using ChatGPT\n');
  process.exit(0);
}

function getFlagValue(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : null;
}

function getAllFlagValues(flag) {
  const vals = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1] !== undefined) {
      vals.push(args[i + 1]);
      i++;
    }
  }
  return vals;
}

if (args[0] === 'exec') {
  const isResume = args[1] === 'resume';
  const model = getFlagValue('-m') || 'unknown';
  const cwd = getFlagValue('-C') || process.cwd();
  const sandbox = getFlagValue('-s') || (isResume ? 'inherited' : 'unknown');
  const outFile = getFlagValue('-o');
  const cfgVals = getAllFlagValues('-c');
  let effort = null;
  let serviceTier = null;
  for (const cfgVal of cfgVals) {
    const effortMatch = cfgVal.match(/model_reasoning_effort="?([^"]+)"?/);
    if (effortMatch) effort = effortMatch[1];
    const tierMatch = cfgVal.match(/service_tier="?([^"]+)"?/);
    if (tierMatch) serviceTier = tierMatch[1];
  }
  const resumeThread = isResume ? args[args.length - 2] : null;

  let prompt = '';
  try {
    prompt = fs.readFileSync(0, 'utf8');
  } catch (_) {
    prompt = '';
  }

  const threadId = resumeThread || `mock-thread-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  const emit = (obj) => {
    process.stdout.write(JSON.stringify(obj) + '\n');
  };

  emit({ type: 'thread.started', thread_id: threadId });
  emit({ type: 'turn.started' });

  const sleepMatch = prompt.match(/MOCK_SLEEP_MS=(\d+)/);
  const delayMs = sleepMatch ? Number(sleepMatch[1]) : 40;

  setTimeout(() => {
    if (prompt.includes('MOCK_FAIL_AUTH')) {
      emit({ type: 'error', message: 'HTTP 401 Unauthorized: login required' });
      process.stderr.write('Error 401 Unauthorized: please run `codex login`\n');
      process.exit(1);
    }
    if (prompt.includes('MOCK_FAIL_QUOTA')) {
      emit({ type: 'turn.failed', error: { message: 'HTTP 429 rate_limit exceeded: quota exhausted' } });
      process.stderr.write('429 rate_limit exceeded\n');
      process.exit(1);
    }
    if (prompt.includes('MOCK_FAIL_PERMISSION')) {
      emit({ type: 'error', message: 'EACCES permission denied on read-only file system' });
      process.stderr.write('permission denied\n');
      process.exit(1);
    }
    if (prompt.includes('MOCK_FAIL_MODEL')) {
      emit({ type: 'error', message: 'invalid_model: model not found on account' });
      process.stderr.write('model not found\n');
      process.exit(1);
    }

    const writeMatch = prompt.match(/MOCK_WRITE_FILE=([^\s]+)/);
    let wrotePath = null;
    if (writeMatch) {
      if (sandbox === 'read-only') {
        emit({ type: 'error', message: 'sandbox denied write in read-only mode' });
        process.stderr.write('permission denied: read-only sandbox\n');
        process.exit(1);
      }
      wrotePath = path.join(cwd, writeMatch[1]);
      fs.mkdirSync(path.dirname(wrotePath), { recursive: true });
      fs.writeFileSync(wrotePath, `written by mock codex model=${model} effort=${effort} thread=${threadId}\n`, 'utf8');
    }

    const leakedKeys = [
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'GEMINI_API_KEY',
      'ANTIGRAVITY_CSRF_TOKEN',
      'GITHUB_TOKEN'
    ].filter((k) => Boolean(process.env[k]));

    const summary = {
      ok: true,
      mode: isResume ? 'resume' : 'exec',
      thread_id: threadId,
      model,
      effort,
      service_tier: serviceTier,
      sandbox,
      cwd,
      wrote_file: wrotePath,
      task_id_env: process.env.CODEX_SUBAGENT_BRIDGE_TASK_ID || null,
      depth_env: process.env.CODEX_SUBAGENT_BRIDGE_DEPTH || null,
      leaked_env_keys: leakedKeys
    };

    const finalText = JSON.stringify(summary);
    emit({ type: 'item.completed', item: { type: 'agent_message', text: finalText } });
    emit({
      type: 'turn.completed',
      usage: { input_tokens: 120, cached_input_tokens: 40, output_tokens: 55 }
    });
    if (outFile) {
      fs.writeFileSync(outFile, finalText, 'utf8');
    }
    process.exit(0);
  }, delayMs);
} else {
  process.stderr.write(`Unknown mock command: ${args.join(' ')}\n`);
  process.exit(2);
}
