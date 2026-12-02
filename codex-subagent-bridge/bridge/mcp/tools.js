'use strict';

/**
 * MCP Tool definitions and dispatch bindings for the Codex Subagent Bridge.
 * Tool names are explicitly prefixed with `codex_` for clarity and global safety.
 */

const TOOL_DEFINITIONS = [
  {
    name: 'codex_check',
    description:
      'Check local OpenAI Codex CLI availability, ChatGPT authentication status, config.toml endpoint health, writable plugin data dir, and concurrency capacity.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'codex_list_models',
    description:
      'List verified Codex model identifiers (e.g. gpt-6.2-sol, gpt-6.2-astra), supported reasoning efforts (low/medium/high/xhigh/max/ultra), Fast mode / service tiers, configurable aliases, and current auth status.',
    inputSchema: {
      type: 'object',
      properties: {
        include_hidden: {
          type: 'boolean',
          description: 'Include hidden catalog models such as codex-auto-review (default: false)'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'codex_spawn',
    description:
      'Dispatch a self-contained task to an external OpenAI Codex subagent (`codex exec`). Runs asynchronously by default and returns a stable task ID. Defaults to `read-only` sandbox; pass `workspace-write` by default for authorized edits (with `use_worktree: true` for isolated parallel Git writes); pass `danger-full-access` ONLY when explicitly requested by the user and enabled via `allow_danger_full_access: true` in local config.',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'Self-contained task instructions for the Codex worker'
        },
        cwd: {
          type: 'string',
          description: 'Absolute working directory path where Codex will operate'
        },
        alias: {
          type: 'string',
          description: 'Configured model alias (e.g. sol-high, sol-xhigh, astra-high, astra-xhigh, sol-low)'
        },
        model: {
          type: 'string',
          description: 'Explicit verified Codex model slug (e.g. gpt-6.2-sol, gpt-6.2-astra)'
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          description: 'Reasoning effort level (must be supported by the selected model)'
        },
        fast: {
          type: 'boolean',
          description: 'Explicitly enable (true) or disable (false, standard speed) Codex Fast mode for this task; omit to inherit ~/.codex/config.toml'
        },
        service_tier: {
          type: 'string',
          description: 'Explicit Codex service_tier override (e.g. "priority" or "fast" for Fast mode, "default" for standard speed, "flex"). Omit to inherit ~/.codex/config.toml'
        },
        context: {
          type: 'string',
          description: 'Relevant background context (avoid dumping entire transcripts)'
        },
        constraints: {
          type: 'string',
          description: 'Hard constraints, non-goals, or safety boundaries'
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relevant file paths for Codex to inspect or edit'
        },
        deliverables: {
          type: 'string',
          description: 'Expected outputs, artifacts, tests, or acceptance criteria'
        },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Least-privilege sandbox mode (default: read-only; use workspace-write by default for authorized edits; use danger-full-access ONLY when explicitly requested by the user and enabled via allow_danger_full_access in config.local.json)'
        },
        use_worktree: {
          type: 'boolean',
          description: 'Create an isolated detached Git worktree at HEAD inside plugin data dir for safe parallel writes without touching uncommitted user changes'
        },
        allow_concurrent_write: {
          type: 'boolean',
          description: 'Override concurrent workspace-write overlap guard only when tasks strictly touch disjoint file sets'
        },
        timeout_ms: {
          type: 'number',
          description: 'Execution timeout in milliseconds (default: 2700000, max: 14400000)'
        },
        client_key: {
          type: 'string',
          description: 'Idempotency key to prevent duplicate execution across retries or reconnects (24h TTL)'
        },
        wait: {
          type: 'boolean',
          description: 'If true, wait up to wait_timeout_ms before returning (bounded; worker continues in background if still running)'
        },
        wait_timeout_ms: {
          type: 'number',
          description: 'Bounded wait duration in ms when wait=true (default: 120000, max: 300000)'
        }
      },
      required: ['task', 'cwd'],
      additionalProperties: false
    }
  },
  {
    name: 'codex_status',
    description: 'Inspect current status, recent progress events, token usage, and errors for a delegated Codex task.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Task ID returned by codex_spawn' }
      },
      required: ['id'],
      additionalProperties: false
    }
  },
  {
    name: 'codex_wait',
    description:
      'Wait up to timeout_ms (bounded, default 120s, max 300s) for a delegated Codex task to complete. Safe to poll repeatedly; worker continues running even if wait returns early.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Task ID returned by codex_spawn' },
        timeout_ms: { type: 'number', description: 'Bounded wait duration in ms (max: 300000)' }
      },
      required: ['id'],
      additionalProperties: false
    }
  },
  {
    name: 'codex_result',
    description:
      'Retrieve concise structured results of a Codex task: final message, structured error info, git change summary, worktree info, and paths to verbose log artifacts.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Task ID returned by codex_spawn' }
      },
      required: ['id'],
      additionalProperties: false
    }
  },
  {
    name: 'codex_resume',
    description:
      'Continue an existing Codex session/thread (`codex exec resume`) with a follow-up instruction, preserving full worker context.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Task ID whose Codex session should be resumed' },
        task: { type: 'string', description: 'Follow-up task instructions' },
        alias: { type: 'string', description: 'Optional new model alias for the resumed turn' },
        model: { type: 'string', description: 'Optional explicit model override for the resumed turn' },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          description: 'Optional reasoning effort override for the resumed turn'
        },
        fast: {
          type: 'boolean',
          description: 'Optional Fast mode override for the resumed turn (true to enable, false for standard speed; omit to inherit task setting)'
        },
        service_tier: {
          type: 'string',
          description: 'Optional Codex service_tier override for the resumed turn (e.g. "priority", "fast", "default", "flex")'
        },
        context: { type: 'string' },
        constraints: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        deliverables: { type: 'string' },
        timeout_ms: { type: 'number' },
        wait: { type: 'boolean' },
        wait_timeout_ms: { type: 'number' }
      },
      required: ['id', 'task'],
      additionalProperties: false
    }
  },
  {
    name: 'codex_cancel',
    description: 'Terminate a running delegated Codex task and its process tree.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Task ID to cancel' }
      },
      required: ['id'],
      additionalProperties: false
    }
  },
  {
    name: 'codex_list',
    description: 'List delegated Codex tasks and sessions with optional status filter (e.g. "running", "completed,failed").',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Optional comma-separated status filter' },
        limit: { type: 'number', description: 'Maximum tasks to return (default: 30, max: 200)' }
      },
      additionalProperties: false
    }
  }
];

function createToolHandlers(runner) {
  return {
    codex_check: () => runner.check(),
    codex_list_models: (args) => runner.listModels(args),
    codex_spawn: (args) => runner.spawn(args),
    codex_status: (args) => runner.status(args),
    codex_wait: (args) => runner.wait(args),
    codex_result: (args) => runner.result(args),
    codex_resume: (args) => runner.resume(args),
    codex_cancel: (args) => runner.cancel(args),
    codex_list: (args) => runner.list(args)
  };
}

module.exports = {
  TOOL_DEFINITIONS,
  createToolHandlers
};
