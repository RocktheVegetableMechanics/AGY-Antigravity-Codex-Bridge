#!/usr/bin/env node
/**
 * Strict Antigravity plugin validator conforming to:
 * - https://antigravity.google/schemas/v1/plugin.json
 * - https://antigravity.google/docs/build-plugins
 *
 * Usage:
 *   node scripts/validate-plugin.mjs [--strict] [--json] <plugin-dir>
 */
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_MANIFEST_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'description',
  'version',
  'disabled',
  'logo',
  'suggestedPrompts',
  'skills',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions'
]);

const KEBAB_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const LOGO_EXTS = new Set(['.svg', '.png', '.jpg', '.jpeg', '.webp']);
const FORBIDDEN_DISPLAY_PREFIXES = ['antigravity', 'gemini', 'claude', 'cursor'];
const FORBIDDEN_DISPLAY_SUFFIXES = ['plugin', 'mcp'];
const SHADOWED_FILES = ['.mcp.json', 'mcp.json', 'AGENTS.md', 'GEMINI.md', 'hooks/hooks.json'];

function parseArgs(argv) {
  let strict = false;
  let jsonOut = false;
  let targetDir = null;
  for (const a of argv) {
    if (a === '--strict') strict = true;
    else if (a === '--json') jsonOut = true;
    else if (!a.startsWith('-')) targetDir = a;
  }
  return { strict, jsonOut, targetDir: path.resolve(targetDir || '.') };
}

function parseFrontmatter(mdText) {
  const m = mdText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const fm = {};
  const lines = m[1].split(/\r?\n/);
  let currentKey = null;
  let folded = [];
  const flush = () => {
    if (currentKey && folded.length) {
      fm[currentKey] = folded.join(' ').trim();
      folded = [];
    }
  };
  for (const line of lines) {
    if (/^\s+/.test(line) && currentKey) {
      folded.push(line.trim());
      continue;
    }
    flush();
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const [, k, v] = kv;
    if (v === '>' || v === '>-' || v === '|' || v === '|-') {
      currentKey = k;
      folded = [];
    } else {
      currentKey = null;
      fm[k] = v.replace(/^["']|["']$/g, '').trim();
    }
  }
  flush();
  return fm;
}

function validatePlugin(pluginDir) {
  const findings = [];
  const add = (severity, file, message) => findings.push({ severity, file, message });

  if (!fs.existsSync(pluginDir) || !fs.statSync(pluginDir).isDirectory()) {
    add('error', '.', `Plugin directory does not exist: ${pluginDir}`);
    return { valid: false, manifest: null, findings, summary: {} };
  }

  const agyManifest = path.join(pluginDir, '.antigravity-plugin', 'plugin.json');
  const rootManifest = path.join(pluginDir, 'plugin.json');
  const manifestPath = fs.existsSync(agyManifest) ? agyManifest : rootManifest;
  const manifestRel = path.relative(pluginDir, manifestPath).replace(/\\/g, '/');

  if (!fs.existsSync(manifestPath)) {
    add('error', 'plugin.json', 'Missing required plugin.json manifest');
    return { valid: false, manifest: null, findings, summary: {} };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    add('error', manifestRel, `Invalid JSON in ${manifestRel}: ${e.message}`);
    return { valid: false, manifest: manifestRel, findings, summary: {} };
  }

  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) {
      add('warning', manifestRel, `Unknown top-level field "${key}" (silently ignored by Antigravity loader)`);
    }
  }

  if (typeof manifest.name !== 'string' || !KEBAB_RE.test(manifest.name)) {
    add('error', manifestRel, `Manifest "name" must be lowercase kebab-case matching ${KEBAB_RE}`);
  }
  if (typeof manifest.displayName !== 'string' || !manifest.displayName.trim()) {
    add('warning', manifestRel, 'Missing recommended "displayName" field');
  } else {
    const low = manifest.displayName.trim().toLowerCase();
    for (const pfx of FORBIDDEN_DISPLAY_PREFIXES) {
      if (low.startsWith(pfx + ' ') || low === pfx) {
        add('warning', manifestRel, `displayName should not start with "${pfx}"`);
      }
    }
    for (const sfx of FORBIDDEN_DISPLAY_SUFFIXES) {
      if (low.endsWith(' ' + sfx)) {
        add('warning', manifestRel, `displayName should omit trailing "${sfx}"`);
      }
    }
  }
  if (typeof manifest.version !== 'string' || !SEMVER_RE.test(manifest.version)) {
    add('warning', manifestRel, 'Missing or non-semver "version" field');
  }
  if (typeof manifest.description !== 'string' || manifest.description.trim().length < 10) {
    add('warning', manifestRel, 'Missing or overly short "description" field');
  }
  if (manifest.logo) {
    if (/^https?:\/\//i.test(manifest.logo) || path.isAbsolute(manifest.logo)) {
      add('error', manifestRel, 'logo must be a relative path inside the plugin directory');
    } else {
      const logoAbs = path.join(pluginDir, manifest.logo);
      const ext = path.extname(manifest.logo).toLowerCase();
      if (!LOGO_EXTS.has(ext)) {
        add('error', manifestRel, `Unsupported logo extension "${ext}"`);
      } else if (!fs.existsSync(logoAbs)) {
        add('error', manifest.logo, `Logo file does not exist: ${manifest.logo}`);
      }
    }
  } else {
    add('note', manifestRel, 'No logo specified; Antigravity will display a generic icon');
  }

  if (manifest.suggestedPrompts !== undefined) {
    if (!Array.isArray(manifest.suggestedPrompts)) {
      add('error', manifestRel, 'suggestedPrompts must be an array of strings');
    } else {
      if (manifest.suggestedPrompts.length > 3) {
        add('warning', manifestRel, 'suggestedPrompts has more than 3 items (extras are ignored)');
      }
      for (const sp of manifest.suggestedPrompts) {
        if (typeof sp !== 'string' || !sp.trim()) {
          add('warning', manifestRel, 'suggestedPrompts contains an empty or non-string entry');
        }
      }
    }
  }

  // Validate mcp_config.json
  const mcpPath = path.join(pluginDir, 'mcp_config.json');
  const discoveredMcp = [];
  if (fs.existsSync(mcpPath)) {
    try {
      const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
      if (!mcp.mcpServers || typeof mcp.mcpServers !== 'object') {
        add('error', 'mcp_config.json', 'mcp_config.json must contain an "mcpServers" object');
      } else {
        if (mcp.variables) {
          add('error', 'mcp_config.json', '"variables" must be declared inside mcpServers.<server>.variables, not at root');
        }
        for (const [srvName, srv] of Object.entries(mcp.mcpServers)) {
          discoveredMcp.push(srvName);
          if (!srv.command && !srv.url && !srv.serverUrl) {
            add('error', 'mcp_config.json', `MCP server "${srvName}" must define "command" or "url"`);
          }
          if (srv.env && (Object.prototype.hasOwnProperty.call(srv.env, 'PLUGIN_ROOT') || Object.prototype.hasOwnProperty.call(srv.env, 'PLUGIN_DATA'))) {
            add('warning', 'mcp_config.json', `MCP server "${srvName}" should not duplicate PLUGIN_ROOT or PLUGIN_DATA in "env"`);
          }
          if (Array.isArray(srv.args)) {
            for (const a of srv.args) {
              if (typeof a === 'string' && a.startsWith('${PLUGIN_ROOT}/')) {
                const relScript = a.slice('${PLUGIN_ROOT}/'.length);
                if (!fs.existsSync(path.join(pluginDir, relScript))) {
                  add('error', 'mcp_config.json', `Referenced ${a} does not exist inside plugin`);
                }
              }
            }
          }
        }
      }
    } catch (e) {
      add('error', 'mcp_config.json', `Invalid JSON in mcp_config.json: ${e.message}`);
    }
  }

  // Validate skills/
  const skillsDir = path.join(pluginDir, 'skills');
  const discoveredSkills = [];
  if (fs.existsSync(skillsDir) && fs.statSync(skillsDir).isDirectory()) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(skillsDir, entry.name, 'SKILL.md');
      const rel = `skills/${entry.name}/SKILL.md`;
      if (!fs.existsSync(skillFile)) {
        add('error', rel, `Skill directory "${entry.name}" is missing SKILL.md`);
        continue;
      }
      const fm = parseFrontmatter(fs.readFileSync(skillFile, 'utf8'));
      if (!fm) {
        add('error', rel, 'SKILL.md is missing YAML frontmatter');
        continue;
      }
      if (fm.name !== entry.name) {
        add('error', rel, `SKILL.md frontmatter name "${fm.name}" does not match folder name "${entry.name}"`);
      }
      if (!KEBAB_RE.test(fm.name || '')) {
        add('error', rel, `Skill name "${fm.name}" must be lowercase kebab-case`);
      }
      if (!fm.description || fm.description.length > 1024) {
        add('error', rel, 'SKILL.md description must be 1-1024 characters');
      }
      discoveredSkills.push(fm.name);
    }
  }

  // Validate rules/
  const rulesDir = path.join(pluginDir, 'rules');
  const discoveredRules = [];
  if (fs.existsSync(rulesDir) && fs.statSync(rulesDir).isDirectory()) {
    for (const entry of fs.readdirSync(rulesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const rel = `rules/${entry.name}`;
      const content = fs.readFileSync(path.join(rulesDir, entry.name), 'utf8');
      if (entry.name === 'AGENTS.md' || entry.name === 'GEMINI.md') {
        if (/^---\r?\n/.test(content)) {
          add('warning', rel, `${entry.name} is an always-on rule and should not include YAML frontmatter`);
        }
      } else {
        const fm = parseFrontmatter(content);
        if (!fm || !fm.trigger) {
          add('warning', rel, `Named rule ${rel} should include frontmatter with "trigger"`);
        } else if (fm.trigger === 'glob' && (!fm.globs || fm.globs.startsWith('['))) {
          add('error', rel, 'Rule "globs" must be a comma-separated string, not a YAML array');
        }
      }
      discoveredRules.push(rel);
    }
  }

  // Check shadowed / ignored files
  for (const sf of SHADOWED_FILES) {
    if (fs.existsSync(path.join(pluginDir, sf))) {
      add('warning', sf, `File "${sf}" is ignored by Antigravity native plugin loader`);
    }
  }

  const errors = findings.filter((f) => f.severity === 'error');
  const warnings = findings.filter((f) => f.severity === 'warning');
  return {
    valid: errors.length === 0,
    strictValid: errors.length === 0 && warnings.length === 0,
    manifest: manifestRel,
    plugin: {
      name: manifest.name,
      displayName: manifest.displayName || null,
      version: manifest.version || null,
      mcpServers: discoveredMcp,
      skills: discoveredSkills,
      rules: discoveredRules
    },
    counts: {
      errors: errors.length,
      warnings: warnings.length,
      notes: findings.filter((f) => f.severity === 'note').length
    },
    findings
  };
}

const { strict, jsonOut, targetDir } = parseArgs(process.argv.slice(2));
const report = validatePlugin(targetDir);

if (jsonOut) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} else {
  console.log(`Plugin validation: ${targetDir}`);
  console.log(`  name:    ${report.plugin?.name || '(unknown)'}`);
  console.log(`  version: ${report.plugin?.version || '(none)'}`);
  console.log(`  mcp:     ${(report.plugin?.mcpServers || []).join(', ') || '(none)'}`);
  console.log(`  skills:  ${(report.plugin?.skills || []).join(', ') || '(none)'}`);
  console.log(`  rules:   ${(report.plugin?.rules || []).join(', ') || '(none)'}`);
  console.log(`  result:  ${report.counts.errors} error(s), ${report.counts.warnings} warning(s), ${report.counts.notes} note(s)`);
  for (const f of report.findings) {
    console.log(`  [${f.severity.toUpperCase()}] ${f.file}: ${f.message}`);
  }
}

const passed = strict ? report.strictValid : report.valid;
process.exit(passed ? 0 : 1);
