'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

/**
 * Harness-independent configuration loader.
 * Supports Antigravity's ${PLUGIN_ROOT} / ${PLUGIN_DATA} as well as standalone
 * CLI flags (--data-dir) and generic environment overrides for reuse across
 * Devin, OpenCode, ZCode, or other MCP hosts.
 */

function loadJsonFile(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function isUnexpandedTemplate(val) {
  return typeof val === 'string' && /\$\{[A-Z0-9_]+\}/.test(val);
}

function parseCliOptions(argv = process.argv.slice(2)) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir' && argv[i + 1]) {
      opts.dataDir = argv[++i];
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--models-file' && argv[i + 1]) {
      opts.modelsFile = argv[++i];
    } else if (arg.startsWith('--models-file=')) {
      opts.modelsFile = arg.slice('--models-file='.length);
    } else if (arg === '--harness' && argv[i + 1]) {
      opts.harness = argv[++i];
    } else if (arg.startsWith('--harness=')) {
      opts.harness = arg.slice('--harness='.length);
    }
  }
  return opts;
}

function realpathBestEffort(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch (_) {
    // Walk up to the nearest existing ancestor so Windows junctions / symlinks
    // on parent directories (e.g. ~/.gemini/antigravity -> real drive) are resolved
    // even before subdirectories are created.
    const parts = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      parts.unshift(path.basename(cur));
      cur = parent;
      try {
        const realAncestor = fs.realpathSync(cur);
        return path.join(realAncestor, ...parts);
      } catch (__) {
        // keep walking up
      }
    }
  }
}

function resolveDataDir(cliDataDir) {
  const candidates = [
    cliDataDir,
    process.env.CODEX_BRIDGE_DATA_DIR,
    process.env.PLUGIN_DATA,
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'codex-subagent-bridge')
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim() && !isUnexpandedTemplate(c)) {
      const raw = path.resolve(c.trim());
      try {
        fs.mkdirSync(raw, { recursive: true });
      } catch (_) {
        // handled by realpathBestEffort
      }
      return { raw, real: realpathBestEffort(raw) };
    }
  }
  const fallback = path.resolve(path.join(os.homedir(), '.codex-subagent-bridge'));
  return { raw: fallback, real: realpathBestEffort(fallback) };
}

function createConfig(overrides = {}) {
  const cli = parseCliOptions(overrides.argv || process.argv.slice(2));
  const home = os.homedir();
  const bridgeRoot = path.resolve(__dirname, '..');
  const pluginRootRaw = process.env.PLUGIN_ROOT && !isUnexpandedTemplate(process.env.PLUGIN_ROOT)
    ? path.resolve(process.env.PLUGIN_ROOT)
    : path.resolve(bridgeRoot, '..');
  const pluginRoot = realpathBestEffort(pluginRootRaw);
  const resolvedData = resolveDataDir(overrides.dataDir || cli.dataDir);
  const dataDir = resolvedData.real;
  const codexHome = realpathBestEffort(overrides.codexHome || process.env.CODEX_HOME || path.join(home, '.codex'));

  const tasksDir = path.join(dataDir, 'tasks');
  const worktreesDir = path.join(dataDir, 'worktrees');
  const registryFile = path.join(dataDir, 'registry.json');
  const localConfigFile = path.join(dataDir, 'config.local.json');
  const localModelsFile = path.join(dataDir, 'models.local.json');
  const defaultModelsFile = path.resolve(overrides.modelsFile || cli.modelsFile || path.join(bridgeRoot, 'config', 'models.json'));

  const defaults = {
    server_name: 'codex-subagent-bridge',
    server_version: '1.1.0',
    harness: overrides.harness || cli.harness || (process.env.ANTIGRAVITY_AGENT || process.env.PLUGIN_ROOT ? 'antigravity' : 'generic'),
    codex_bin: 'codex',
    codex_prefix_args: [],
    max_concurrent: 3,
    default_timeout_ms: 45 * 60 * 1000,
    max_timeout_ms: 4 * 60 * 60 * 1000,
    min_timeout_ms: 5 * 1000,
    wait_default_ms: 120 * 1000,
    wait_max_ms: 300 * 1000,
    prompt_max_chars: 200000,
    default_sandbox: 'read-only',
    allow_danger_full_access: false,
    client_key_ttl_ms: 24 * 3600 * 1000,
    catalog_ttl_ms: 10 * 60 * 1000,
    enable_live_catalog_probe: true,
    allowed_roots: [],
    deny_roots: [
      path.join(home, '.ssh'),
      path.join(home, '.aws'),
      path.join(home, '.azure'),
      path.join(home, '.gnupg'),
      path.join(home, '.kube'),
      codexHome,
      path.join(home, '.gemini', 'antigravity'),
      realpathBestEffort(path.join(home, '.gemini', 'antigravity')),
      dataDir,
      resolvedData.raw,
      pluginRoot,
      pluginRootRaw
    ],
    catalog_files: [
      path.join(codexHome, 'models_cache.json')
    ],
    env_deny: [
      // Prevent silent fallback to OpenAI/Azure API billing
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'OPENAI_API_BASE',
      'OPENAI_ORG_ID',
      'OPENAI_ORGANIZATION',
      'OPENAI_PROJECT_ID',
      'CODEX_API_KEY',
      'AZURE_OPENAI_API_KEY',
      'AZURE_OPENAI_ENDPOINT',
      'AZURE_OPENAI_AD_TOKEN',
      // Prevent leaking unrelated host/provider credentials to delegated workers
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'ANTHROPIC_API_KEY',
      'DEEPSEEK_API_KEY',
      'OPENROUTER_API_KEY',
      'ANTIGRAVITY_CSRF_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'NPM_TOKEN'
    ]
  };

  const localCfg = loadJsonFile(localConfigFile, {}) || {};
  const merged = Object.assign({}, defaults, localCfg, overrides.config || {});

  if (Array.isArray(localCfg.extra_deny_roots)) {
    merged.deny_roots = defaults.deny_roots.concat(localCfg.extra_deny_roots);
  }
  if (Array.isArray(localCfg.extra_catalog_files)) {
    merged.catalog_files = defaults.catalog_files.concat(localCfg.extra_catalog_files);
  }
  if (Array.isArray(localCfg.extra_env_deny)) {
    merged.env_deny = defaults.env_deny.concat(localCfg.extra_env_deny);
  }

  return {
    home,
    bridgeRoot,
    pluginRoot,
    dataDir,
    tasksDir,
    worktreesDir,
    registryFile,
    localConfigFile,
    localModelsFile,
    defaultModelsFile,
    codexHome,
    ...merged
  };
}

module.exports = {
  createConfig,
  loadJsonFile,
  parseCliOptions
};
