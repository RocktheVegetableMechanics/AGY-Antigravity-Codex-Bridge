'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { loadJsonFile } = require('./config');
const { BridgeError } = require('./errors');

const RE_MODEL_SLUG = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,127}$/;
const KNOWN_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

/**
 * Discovers verified Codex models from local Codex catalog files
 * (including config.toml `model_catalog_json` and `models_cache.json`)
 * and optional localhost live `/models` probing.
 * Resolves configurable aliases from `models.json` + `${PLUGIN_DATA}/models.local.json`
 * without ever silently substituting unverified models or unsupported efforts.
 */
class ModelCatalog {
  constructor(cfg, cli) {
    this.cfg = cfg;
    this.cli = cli;
    this._liveCache = { at: 0, models: null };
  }

  loadAliasConfig() {
    const base = loadJsonFile(this.cfg.defaultModelsFile, { default_alias: null, aliases: {} }) || {};
    const local = loadJsonFile(this.cfg.localModelsFile, null);
    const mergedAliases = Object.assign({}, base.aliases || {}, (local && local.aliases) || {});
    return {
      default_alias: (local && local.default_alias) || base.default_alias || null,
      aliases: mergedAliases,
      sources: [
        this.cfg.defaultModelsFile,
        ...(local ? [this.cfg.localModelsFile] : [])
      ]
    };
  }

  _probeLiveModels(baseUrl) {
    if (!this.cfg.enable_live_catalog_probe) return null;
    if (!baseUrl || !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(baseUrl)) {
      return null;
    }
    const ttl = this.cfg.catalog_ttl_ms || 10 * 60 * 1000;
    const cacheFile = path.join(this.cfg.dataDir, 'live_catalog.json');
    if (this._liveCache.models && Date.now() - this._liveCache.at < ttl) {
      return this._liveCache.models;
    }
    const disk = loadJsonFile(cacheFile, null);
    if (disk && Array.isArray(disk.models) && Date.now() - disk.at < ttl) {
      this._liveCache = disk;
      return disk.models;
    }
    try {
      const target = baseUrl.replace(/\/$/, '') + '/models';
      const out = cp.execFileSync('curl', ['-s', '-m', '6', target], {
        encoding: 'utf8',
        timeout: 9000,
        windowsHide: true
      });
      const parsed = JSON.parse(out);
      const arr = parsed.models || parsed.data || [];
      const models = arr
        .map((m) => ({
          slug: m.slug || m.id,
          display_name: m.display_name || m.name || '',
          visibility: m.visibility || 'list',
          default_reasoning_level: m.default_reasoning_level || null,
          supported_reasoning_levels: m.supported_reasoning_levels || []
        }))
        .filter((m) => Boolean(m.slug));
      if (models.length > 0) {
        this._liveCache = { at: Date.now(), models };
        fs.mkdirSync(this.cfg.dataDir, { recursive: true });
        fs.writeFileSync(cacheFile, JSON.stringify(this._liveCache));
        return models;
      }
    } catch (_) {
      // Fall back to disk cache or static files
    }
    return disk && Array.isArray(disk.models) ? disk.models : null;
  }

  loadCatalog() {
    const slugs = new Map();
    const sources = [];
    const cfgToml = this.cli.readConfigToml();

    const mergeModel = (m, sourceName) => {
      const slug = m && (m.slug || m.id);
      if (!slug || typeof slug !== 'string') return;
      const efforts = (m.supported_reasoning_levels || [])
        .map((r) => (typeof r === 'string' ? r : r && r.effort))
        .filter(Boolean);
      if (!slugs.has(slug)) {
        slugs.set(slug, {
          slug,
          display: m.display_name || m.name || '',
          visibility: m.visibility || 'list',
          default_reasoning: m.default_reasoning_level || null,
          efforts: [],
          sources: []
        });
      }
      const entry = slugs.get(slug);
      if (!entry.display && (m.display_name || m.name)) {
        entry.display = m.display_name || m.name;
      }
      if (!entry.default_reasoning && m.default_reasoning_level) {
        entry.default_reasoning = m.default_reasoning_level;
      }
      for (const e of efforts) {
        if (!entry.efforts.includes(e)) entry.efforts.push(e);
      }
      if (!entry.sources.includes(sourceName)) {
        entry.sources.push(sourceName);
      }
    };

    const candidateFiles = [];
    if (cfgToml.model_catalog_json) {
      const resolvedCatalog = path.isAbsolute(cfgToml.model_catalog_json)
        ? cfgToml.model_catalog_json
        : path.join(this.cfg.codexHome, cfgToml.model_catalog_json);
      candidateFiles.push(resolvedCatalog);
    }
    for (const f of this.cfg.catalog_files || []) {
      if (f && !candidateFiles.includes(f)) candidateFiles.push(f);
    }

    for (const file of candidateFiles) {
      const parsed = loadJsonFile(file, null);
      if (!parsed) continue;
      const arr = parsed.models || parsed.data || (Array.isArray(parsed) ? parsed : []);
      if (!Array.isArray(arr) || arr.length === 0) continue;
      const label = path.basename(file);
      for (const m of arr) mergeModel(m, label);
      sources.push(label);
    }

    const live = this._probeLiveModels(cfgToml.openai_base_url);
    if (live && live.length > 0) {
      for (const m of live) mergeModel(m, 'live');
      sources.push('live');
    }

    return { slugs, sources, cfgToml };
  }

  /**
   * Resolve requested alias/model/effort against verified local Codex catalog.
   * Rejects unknown aliases, unverified models, and unsupported efforts — never substitutes.
   */
  resolveSelection({ alias, model, effort } = {}) {
    const aliasConf = this.loadAliasConfig();
    let resolvedModel = null;
    let resolvedEffort = null;
    let resolvedAlias = null;

    if (alias) {
      const spec = aliasConf.aliases[alias];
      if (!spec) {
        throw new BridgeError('UNKNOWN_ALIAS', `unknown model alias: ${alias}`, {
          known_aliases: Object.keys(aliasConf.aliases)
        });
      }
      resolvedAlias = alias;
      resolvedModel = spec.model;
      resolvedEffort = spec.effort || null;
    }

    if (model) {
      resolvedModel = model;
    }
    if (effort) {
      resolvedEffort = effort;
    }

    if (!resolvedModel && aliasConf.default_alias && aliasConf.aliases[aliasConf.default_alias]) {
      const def = aliasConf.aliases[aliasConf.default_alias];
      resolvedAlias = aliasConf.default_alias;
      resolvedModel = def.model;
      resolvedEffort = resolvedEffort || def.effort || null;
    }

    if (!resolvedModel) {
      throw new BridgeError('NO_MODEL', 'model or alias is required and no default_alias is configured');
    }

    if (!RE_MODEL_SLUG.test(resolvedModel)) {
      throw new BridgeError('BAD_MODEL', `invalid model identifier: ${resolvedModel}`);
    }

    if (resolvedEffort != null && !KNOWN_EFFORTS.has(resolvedEffort)) {
      throw new BridgeError('BAD_EFFORT', `invalid reasoning effort: ${resolvedEffort}`, {
        allowed: [...KNOWN_EFFORTS]
      });
    }

    const { slugs } = this.loadCatalog();
    const info = slugs.get(resolvedModel);
    if (!info) {
      const nativeModels = [...slugs.keys()].filter((s) => !/^ccs-/.test(s));
      throw new BridgeError(
        'MODEL_NOT_VERIFIED',
        `model "${resolvedModel}" is not present in the verified local Codex model catalog; refusing silent substitution`,
        { verified_models: nativeModels }
      );
    }

    if (resolvedEffort && info.efforts.length > 0 && !info.efforts.includes(resolvedEffort)) {
      throw new BridgeError(
        'EFFORT_NOT_SUPPORTED',
        `reasoning effort "${resolvedEffort}" is not supported by model "${resolvedModel}"`,
        { model: resolvedModel, supported_efforts: info.efforts }
      );
    }

    return {
      alias: resolvedAlias,
      model: resolvedModel,
      effort: resolvedEffort || null,
      catalog_entry: info
    };
  }

  describeAvailable(includeHidden = false) {
    const { slugs, sources, cfgToml } = this.loadCatalog();
    const aliasConf = this.loadAliasConfig();
    const auth = this.cli.getAuthStatus();

    const aliases = {};
    for (const [name, spec] of Object.entries(aliasConf.aliases || {})) {
      const info = slugs.get(spec.model);
      const effortSupported = !spec.effort || !info || info.efforts.length === 0 || info.efforts.includes(spec.effort);
      aliases[name] = {
        model: spec.model,
        effort: spec.effort || null,
        role: spec.role || null,
        verified: Boolean(info) && effortSupported,
        supported_efforts: info ? info.efforts : []
      };
    }

    const models = [...slugs.values()]
      .filter((m) => !/^ccs-/.test(m.slug))
      .filter((m) => includeHidden || m.visibility !== 'hide')
      .map((m) => ({
        slug: m.slug,
        display_name: m.display || m.slug,
        default_reasoning: m.default_reasoning,
        supported_efforts: m.efforts,
        sources: m.sources
      }));

    return {
      auth,
      codex_config: {
        default_model: cfgToml.model,
        default_reasoning_effort: cfgToml.model_reasoning_effort,
        openai_base_url: cfgToml.openai_base_url,
        model_catalog_json: cfgToml.model_catalog_json
      },
      catalog_sources: sources,
      alias_config_sources: aliasConf.sources,
      default_alias: aliasConf.default_alias,
      models,
      aliases
    };
  }
}

module.exports = {
  ModelCatalog,
  KNOWN_EFFORTS,
  RE_MODEL_SLUG
};
