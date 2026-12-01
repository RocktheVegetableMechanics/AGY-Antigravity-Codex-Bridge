'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');

/**
 * Official Codex CLI resolver, config.toml inspector (read-only),
 * and authentication diagnostics (via `codex login status`, never reading auth tokens).
 */

function readNpmCmdShim(cmdPath) {
  try {
    const txt = fs.readFileSync(cmdPath, 'utf8');
    const match =
      txt.match(/"%_prog%"\s+"([^"]+\.js)"/i) ||
      txt.match(/node(?:\.exe)?"?\s+"([^"]+\.js)"/i);
    if (!match) return null;
    const script = path.normalize(match[1].replace(/%dp0%/gi, path.dirname(cmdPath) + path.sep));
    if (fs.existsSync(script)) {
      return { node: process.execPath, script };
    }
  } catch (_) {
    // fall through
  }
  return null;
}

class CodexCli {
  constructor(cfg) {
    this.cfg = cfg;
    this._resolved = null;
  }

  resolve() {
    if (this._resolved) return this._resolved;
    const bin = this.cfg.codex_bin || 'codex';
    const result = { cmd: bin, pre: [], how: 'as-configured' };
    const candidates = [];

    if (path.isAbsolute(bin)) {
      candidates.push(bin);
    } else {
      const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
      const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
      for (const dir of pathDirs) {
        for (const ext of exts) {
          candidates.push(path.join(dir, bin + ext));
        }
      }
    }

    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(candidate)) {
        const shim = readNpmCmdShim(candidate);
        if (shim) {
          result.cmd = shim.node;
          result.pre = [shim.script];
          result.how = `npm-shim:${candidate}`;
          this._resolved = result;
          return result;
        }
        result.cmd = process.env.COMSPEC || 'cmd.exe';
        result.pre = ['/d', '/s', '/c', candidate];
        result.how = `cmd-wrapper:${candidate}`;
        this._resolved = result;
        return result;
      }
      result.cmd = candidate;
      result.how = candidate === bin ? 'bare' : `path:${candidate}`;
      this._resolved = result;
      return result;
    }

    this._resolved = result;
    return result;
  }

  buildArgs(subArgs) {
    const resolved = this.resolve();
    return resolved.pre.concat(this.cfg.codex_prefix_args || [], subArgs);
  }

  runSyncCombined(subArgs, timeoutMs = 15000, extraEnv = null) {
    const resolved = this.resolve();
    const env = extraEnv || this._diagnosticEnv();
    const r = cp.spawnSync(resolved.cmd, this.buildArgs(subArgs), {
      encoding: 'utf8',
      timeout: timeoutMs,
      env,
      windowsHide: true
    });
    if (r.error) throw r.error;
    const combined = [r.stdout, r.stderr].filter(Boolean).join('\n').trim();
    return {
      status: r.status,
      stdout: (r.stdout || '').trim(),
      stderr: (r.stderr || '').trim(),
      combined
    };
  }

  _diagnosticEnv() {
    const deny = new Set((this.cfg.env_deny || []).map((k) => k.toUpperCase()));
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (deny.has(k.toUpperCase())) continue;
      env[k] = v;
    }
    env.CODEX_HOME = this.cfg.codexHome;
    return env;
  }

  getVersion() {
    const r = this.runSyncCombined(['--version'], 15000);
    return r.stdout || r.combined;
  }

  /**
   * Uses official `codex login status` without ever reading or exposing auth.json tokens.
   */
  getAuthStatus() {
    try {
      const r = this.runSyncCombined(['login', 'status'], 15000);
      const raw = r.combined;
      const lower = raw.toLowerCase();
      let mode = 'unknown';
      let authenticated = false;
      if (/logged in using chatgpt/i.test(raw)) {
        mode = 'chatgpt';
        authenticated = true;
      } else if (/logged in using.*api\s*key/i.test(raw)) {
        mode = 'api_key';
        authenticated = true;
      } else if (/logged in/i.test(raw)) {
        mode = 'logged_in';
        authenticated = true;
      } else if (/not logged in|logged out/i.test(lower) || r.status !== 0) {
        mode = 'unauthenticated';
        authenticated = false;
      }
      return {
        authenticated,
        mode,
        status_text: raw,
        exit_code: r.status,
        openai_api_key_stripped_for_workers: true
      };
    } catch (e) {
      return {
        authenticated: false,
        mode: 'error',
        status_text: `unavailable: ${e.message.slice(0, 160)}`,
        exit_code: null,
        openai_api_key_stripped_for_workers: true
      };
    }
  }

  /**
   * Read non-secret fields from ~/.codex/config.toml (never reads auth.json).
   */
  readConfigToml() {
    const file = path.join(this.cfg.codexHome, 'config.toml');
    const out = {
      path: file,
      exists: false,
      openai_base_url: null,
      model_catalog_json: null,
      model: null,
      model_reasoning_effort: null,
      service_tier: null,
      sandbox_mode: null,
      approval_policy: null
    };
    try {
      const txt = fs.readFileSync(file, 'utf8');
      out.exists = true;
      const matchStr = (key) => {
        const m = txt.match(new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm'));
        return m ? m[1] : null;
      };
      out.openai_base_url = matchStr('openai_base_url');
      out.model_catalog_json = matchStr('model_catalog_json');
      out.model = matchStr('model');
      out.model_reasoning_effort = matchStr('model_reasoning_effort');
      out.service_tier = matchStr('service_tier');
      out.sandbox_mode = matchStr('sandbox_mode');
      out.approval_policy = matchStr('approval_policy');
    } catch (_) {
      // missing or unreadable
    }
    return out;
  }

  probeLocalBaseUrl(baseUrl) {
    if (!baseUrl || !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(baseUrl)) {
      return null;
    }
    try {
      const target = baseUrl.replace(/\/$/, '') + '/models';
      const nullOut = process.platform === 'win32' ? 'NUL' : os.devNull;
      const code = cp.execFileSync('curl', ['-s', '-m', '4', '-o', nullOut, '-w', '%{http_code}', target], {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true
      }).trim();
      return { reachable: code === '200', http_status: code, endpoint: target };
    } catch (e) {
      return { reachable: false, error: e.message.slice(0, 120) };
    }
  }
}

module.exports = {
  CodexCli,
  readNpmCmdShim
};
