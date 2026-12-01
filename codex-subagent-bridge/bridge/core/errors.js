'use strict';

/**
 * Structured error model and failure classifier for Codex subagent execution.
 * Distinguishes authentication, quota, timeout, cancellation, permission,
 * model availability, concurrency, validation, and runtime failures.
 */

const CODE_TO_CATEGORY = {
  AUTH_REQUIRED: 'authentication',
  QUOTA_EXCEEDED: 'quota',
  TIMEOUT: 'timeout',
  CANCELLED: 'cancellation',
  PERMISSION_DENIED: 'permission',
  CWD_DENIED: 'permission',
  SANDBOX_DENIED: 'permission',
  RECURSION_DENIED: 'permission',
  CONCURRENT_WRITE_CONFLICT: 'permission',
  MODEL_NOT_VERIFIED: 'model',
  EFFORT_NOT_SUPPORTED: 'model',
  SERVICE_TIER_NOT_SUPPORTED: 'model',
  UNKNOWN_ALIAS: 'model',
  MODEL_UNAVAILABLE: 'model',
  CONCURRENCY_LIMIT: 'concurrency',
  BAD_CWD: 'validation',
  BAD_TASK: 'validation',
  BAD_MODEL: 'validation',
  BAD_EFFORT: 'validation',
  BAD_SERVICE_TIER: 'validation',
  BAD_SANDBOX: 'validation',
  BAD_TIMEOUT: 'validation',
  NO_MODEL: 'validation',
  PROMPT_TOO_LARGE: 'validation',
  NOT_FOUND: 'state',
  NO_SESSION: 'state',
  STILL_RUNNING: 'state',
  WORKTREE_FAILED: 'runtime',
  SPAWN_FAILED: 'runtime',
  INTERRUPTED: 'runtime',
  PROCESS_FAILED: 'runtime'
};

class BridgeError extends Error {
  constructor(code, message, details = null, category = null) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.category = category || CODE_TO_CATEGORY[code] || 'runtime';
    this.details = details;
  }

  toPayload() {
    return {
      error: {
        code: this.code,
        category: this.category,
        message: this.message,
        details: this.details || null
      }
    };
  }
}

/**
 * Classify raw Codex CLI failure text (stderr / JSONL errors) into a structured
 * error code and category without leaking sensitive tokens.
 */
function classifyFailureText(text, fallbackCode = 'PROCESS_FAILED') {
  const s = String(text || '');
  if (!s.trim()) {
    return { code: fallbackCode, category: CODE_TO_CATEGORY[fallbackCode] || 'runtime' };
  }
  const lower = s.toLowerCase();

  if (
    /\b401\b/.test(lower) ||
    /unauthorized|not logged in|login required|authentication failed|token expired|invalid_token|refresh_token_reused|please run `codex login`/.test(lower)
  ) {
    return { code: 'AUTH_REQUIRED', category: 'authentication' };
  }

  if (
    /\b429\b/.test(lower) ||
    /rate[_\s-]?limit|usage[_\s-]?limit|quota[_\s-]?(exceeded|exhausted)|insufficient_quota|too many requests|credit balance|limit reached/.test(lower)
  ) {
    return { code: 'QUOTA_EXCEEDED', category: 'quota' };
  }

  if (
    /model[_\s-]?not[_\s-]?found|unsupported model|model .* does not exist|model .* is not available|reasoning effort .* not supported|invalid_model|unsupported service[_\s-]?tier|service[_\s-]?tier .* not supported/.test(lower)
  ) {
    return { code: 'MODEL_UNAVAILABLE', category: 'model' };
  }

  if (
    /\b403\b/.test(lower) ||
    /permission denied|access is denied|sandbox.*denied|read-only file system|eperm|eacces|operation not permitted/.test(lower)
  ) {
    return { code: 'PERMISSION_DENIED', category: 'permission' };
  }

  if (/timed?\s*out|etimedout/.test(lower)) {
    return { code: 'TIMEOUT', category: 'timeout' };
  }

  return { code: fallbackCode, category: CODE_TO_CATEGORY[fallbackCode] || 'runtime' };
}

module.exports = {
  BridgeError,
  CODE_TO_CATEGORY,
  classifyFailureText
};
