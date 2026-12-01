'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { loadJsonFile } = require('./config');
const { BridgeError } = require('./errors');

const RE_MODEL_SLUG = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,127}$/;
const RE_SERVICE_TIER = /^[a-z][a-z0-9_-]{0,31}$/;
const KNOWN_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const KNOWN_SERVICE_TIERS = new Set(['default', 'fast', 'priority', 'flex']);

function isFastTierValue(tier) {
  return tier === 'priority' || tier === 'fast';
}

function normalizeServiceTierInput(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new BridgeError('BAD_SERVICE_TIER', 'service_tier must be a non-empty string', {
      allowed: [...KNOWN_SERVICE_TIERS]
    });
  }
  const normalized = raw.trim().toLowerCase();
  if (!RE_SERVICE_TIER.test(normalized)) {
    throw new BridgeError('BAD_SERVICE_TIER', `invalid service_tier: ${raw}`, {
      allowed: [...KNOWN_SERVICE_TIERS]
    });
  }
  return normalized;
}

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
        .map((m) => {
          const item = {
            slug: m.slug || m.id,
            display_name: m.display_name || m.name || '',
            visibility: m.visibility || 'list',
            default_reasoning_level: m.default_reasoning_level || null,
            supported_reasoning_levels: m.supported_reasoning_levels || [],
            default_service_tier: m.default_service_tier || m.defaultServiceTier || null
          };
          if (Array.isArray(m.service_tiers)) item.service_tiers = m.service_tiers;
          else if (Array.isArray(m.serviceTiers)) item.service_tiers = m.serviceTiers;
          if (Array.isArray(m.additional_speed_tiers)) item.additional_speed_tiers = m.additional_speed_tiers;
          else if (Array.isArray(m.additionalSpeedTiers)) item.additional_speed_tiers = m.additionalSpeedTiers;
          return item;
        })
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
          default_service_tier: m.default_service_tier || m.defaultServiceTier || null,
          service_tiers: [],
          additional_speed_tiers: [],
          has_service_tier_metadata: false,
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
      if (!entry.default_service_tier && (m.default_service_tier || m.defaultServiceTier)) {
        entry.default_service_tier = m.default_service_tier || m.defaultServiceTier;
      }
      for (const e of efforts) {
        if (!entry.efforts.includes(e)) entry.efforts.push(e);
      }
      const rawServiceTiers = Array.isArray(m.service_tiers)
        ? m.service_tiers
        : Array.isArray(m.serviceTiers)
          ? m.serviceTiers
          : null;
      if (rawServiceTiers) {
        entry.has_service_tier_metadata = true;
        for (const t of rawServiceTiers) {
          if (!t || typeof t.id !== 'string' || !t.id.trim()) continue;
          const id = t.id.trim().toLowerCase();
          if (!entry.service_tiers.some((existing) => existing.id === id)) {
            entry.service_tiers.push({
              id,
              name: typeof t.name === 'string' ? t.name : id,
              description: typeof t.description === 'string' ? t.description : ''
            });
          }
        }
      }
      const rawSpeedTiers = Array.isArray(m.additional_speed_tiers)
        ? m.additional_speed_tiers
        : Array.isArray(m.additionalSpeedTiers)
          ? m.additionalSpeedTiers
          : null;
      if (rawSpeedTiers) {
        entry.has_service_tier_metadata = true;
        for (const s of rawSpeedTiers) {
          if (typeof s !== 'string' || !s.trim()) continue;
          const val = s.trim().toLowerCase();
          if (!entry.additional_speed_tiers.includes(val)) {
            entry.additional_speed_tiers.push(val);
          }
        }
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

  _resolveFastTierId(info) {
    if (!info) return 'priority';
    const byCatalog = (info.service_tiers || []).find(
      (t) => t.id === 'priority' || t.id === 'fast' || String(t.name || '').toLowerCase() === 'fast'
    );
    if (byCatalog) return byCatalog.id;
    if ((info.additional_speed_tiers || []).includes('fast')) return 'fast';
    if (info.has_service_tier_metadata) return null;
    return 'priority';
  }

  _supportedServiceTierIds(info) {
    const ids = ['default'];
    if (info && info.has_service_tier_metadata) {
      for (const t of info.service_tiers || []) {
        if (!ids.includes(t.id)) ids.push(t.id);
      }
      for (const s of info.additional_speed_tiers || []) {
        if (!ids.includes(s)) ids.push(s);
      }
      if (this._resolveFastTierId(info) && !ids.includes('fast')) {
        ids.push('fast');
      }
      return ids;
    }
    return [...KNOWN_SERVICE_TIERS];
  }

  _isServiceTierSupported(info, tier) {
    if (tier === 'default') return true;
    if (info && info.has_service_tier_metadata) {
      if ((info.service_tiers || []).some((t) => t.id === tier)) return true;
      if ((info.additional_speed_tiers || []).includes(tier)) return true;
      if (tier === 'fast' && Boolean(this._resolveFastTierId(info))) return true;
      return false;
    }
    return KNOWN_SERVICE_TIERS.has(tier);
  }

  /**
   * Resolve requested alias/model/effort/service_tier/fast against verified local Codex catalog.
   * Rejects unknown aliases, unverified models, unsupported efforts, and unsupported service tiers
   * without silent substitution.
   */
  resolveSelection({ alias, model, effort, fast, service_tier, fallback_service_tier } = {}) {
    if (fast !== undefined && fast !== null && typeof fast !== 'boolean') {
      throw new BridgeError('BAD_SERVICE_TIER', 'fast must be a boolean (true or false)');
    }
    const explicitTier = normalizeServiceTierInput(service_tier);
    const fallbackTier = normalizeServiceTierInput(fallback_service_tier);
    const hasExplicitFast = typeof fast === 'boolean';

    if (hasExplicitFast && explicitTier) {
      if (fast === true && !isFastTierValue(explicitTier)) {
        throw new BridgeError(
          'BAD_SERVICE_TIER',
          `conflicting options: fast=true cannot be combined with service_tier="${explicitTier}"`
        );
      }
      if (fast === false && explicitTier !== 'default') {
        throw new BridgeError(
          'BAD_SERVICE_TIER',
          `conflicting options: fast=false cannot be combined with service_tier="${explicitTier}"`
        );
      }
    }

    const aliasConf = this.loadAliasConfig();
    let resolvedModel = null;
    let resolvedEffort = null;
    let resolvedAlias = null;
    let aliasTier = null;
    let aliasFast = null;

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
      if (spec.service_tier != null) aliasTier = normalizeServiceTierInput(spec.service_tier);
      if (typeof spec.fast === 'boolean') aliasFast = spec.fast;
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
      if (aliasTier === null && def.service_tier != null) aliasTier = normalizeServiceTierInput(def.service_tier);
      if (aliasFast === null && typeof def.fast === 'boolean') aliasFast = def.fast;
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

    let resolvedServiceTier = null;
    let resolvedFast = null;

    if (explicitTier) {
      if (!this._isServiceTierSupported(info, explicitTier)) {
        const code = info.has_service_tier_metadata ? 'SERVICE_TIER_NOT_SUPPORTED' : 'BAD_SERVICE_TIER';
        throw new BridgeError(
          code,
          `service_tier "${explicitTier}" is not supported by model "${resolvedModel}"`,
          { model: resolvedModel, service_tier: explicitTier, supported_service_tiers: this._supportedServiceTierIds(info) }
        );
      }
      resolvedServiceTier = explicitTier;
      resolvedFast = isFastTierValue(resolvedServiceTier);
    } else if (hasExplicitFast) {
      if (fast === true) {
        const fastId = this._resolveFastTierId(info);
        if (!fastId) {
          throw new BridgeError(
            'SERVICE_TIER_NOT_SUPPORTED',
            `fast mode is not supported by model "${resolvedModel}"`,
            { model: resolvedModel, supported_service_tiers: this._supportedServiceTierIds(info) }
          );
        }
        resolvedServiceTier = fastId;
        resolvedFast = true;
      } else {
        resolvedServiceTier = 'default';
        resolvedFast = false;
      }
    } else if (aliasTier) {
      if (!this._isServiceTierSupported(info, aliasTier)) {
        const code = info.has_service_tier_metadata ? 'SERVICE_TIER_NOT_SUPPORTED' : 'BAD_SERVICE_TIER';
        throw new BridgeError(
          code,
          `service_tier "${aliasTier}" from alias "${resolvedAlias}" is not supported by model "${resolvedModel}"`,
          { model: resolvedModel, service_tier: aliasTier, supported_service_tiers: this._supportedServiceTierIds(info) }
        );
      }
      resolvedServiceTier = aliasTier;
      resolvedFast = isFastTierValue(resolvedServiceTier);
    } else if (aliasFast !== null) {
      if (aliasFast === true) {
        const fastId = this._resolveFastTierId(info);
        if (!fastId) {
          throw new BridgeError(
            'SERVICE_TIER_NOT_SUPPORTED',
            `fast mode from alias "${resolvedAlias}" is not supported by model "${resolvedModel}"`,
            { model: resolvedModel, supported_service_tiers: this._supportedServiceTierIds(info) }
          );
        }
        resolvedServiceTier = fastId;
        resolvedFast = true;
      } else {
        resolvedServiceTier = 'default';
        resolvedFast = false;
      }
    } else if (fallbackTier) {
      if (!this._isServiceTierSupported(info, fallbackTier)) {
        const code = info.has_service_tier_metadata ? 'SERVICE_TIER_NOT_SUPPORTED' : 'BAD_SERVICE_TIER';
        throw new BridgeError(
          code,
          `inherited service_tier "${fallbackTier}" is not supported by model "${resolvedModel}"; pass fast:false or service_tier:"default" to switch to standard speed`,
          { model: resolvedModel, service_tier: fallbackTier, supported_service_tiers: this._supportedServiceTierIds(info) }
        );
      }
      resolvedServiceTier = fallbackTier;
      resolvedFast = isFastTierValue(resolvedServiceTier);
    }

    return {
      alias: resolvedAlias,
      model: resolvedModel,
      effort: resolvedEffort || null,
      service_tier: resolvedServiceTier,
      fast: resolvedFast,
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
      const specTier = spec.service_tier ? String(spec.service_tier).trim().toLowerCase() : null;
      const tierSupported = !specTier || !info || this._isServiceTierSupported(info, specTier);
      const supportsFast = info ? Boolean(this._resolveFastTierId(info)) : false;
      aliases[name] = {
        model: spec.model,
        effort: spec.effort || null,
        service_tier: specTier || (spec.fast === true ? (info ? this._resolveFastTierId(info) : 'priority') : spec.fast === false ? 'default' : null),
        role: spec.role || null,
        verified: Boolean(info) && effortSupported && tierSupported,
        supported_efforts: info ? info.efforts : [],
        supports_fast: supportsFast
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
        default_service_tier: m.default_service_tier || null,
        service_tiers: m.service_tiers || [],
        supports_fast: Boolean(this._resolveFastTierId(m)),
        sources: m.sources
      }));

    return {
      auth,
      codex_config: {
        default_model: cfgToml.model,
        default_reasoning_effort: cfgToml.model_reasoning_effort,
        default_service_tier: cfgToml.service_tier,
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
  KNOWN_SERVICE_TIERS,
  RE_MODEL_SLUG,
  RE_SERVICE_TIER
};
