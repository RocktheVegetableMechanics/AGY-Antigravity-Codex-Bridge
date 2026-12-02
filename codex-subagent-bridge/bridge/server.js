#!/usr/bin/env node
'use strict';

/**
 * codex-subagent-bridge — Harness-independent MCP stdio server wrapping the
 * official OpenAI Codex CLI (`codex exec` / `codex exec resume`) as external
 * coding subagents. Zero external npm dependencies (Node.js >= 18).
 */

const { createConfig } = require('./core/config');
const { CodexCli } = require('./core/codex-cli');
const { ModelCatalog } = require('./core/catalog');
const { TaskRegistry } = require('./core/registry');
const { CodexRunner } = require('./core/runner');
const { TOOL_DEFINITIONS, createToolHandlers } = require('./mcp/tools');
const { McpStdioServer } = require('./mcp/stdio-server');

function createBridge(overrides = {}) {
  const cfg = createConfig(overrides);
  const logger = (...args) => {
    process.stderr.write(`[codex-bridge ${new Date().toISOString()}] ${args.join(' ')}\n`);
  };
  const cli = new CodexCli(cfg);
  const catalog = new ModelCatalog(cfg, cli);
  const registry = new TaskRegistry(cfg);
  const runner = new CodexRunner(cfg, cli, catalog, registry, logger);
  const handlers = createToolHandlers(runner);
  const server = new McpStdioServer({
    serverInfo: {
      name: cfg.server_name,
      version: cfg.server_version
    },
    instructions:
      'Delegate concrete engineering, debugging, architecture, or independent review tasks to external OpenAI Codex subagents (GPT-6.2 Sol / Astra) running inside the local Codex CLI harness. Default sandbox is read-only; use workspace-write by default for authorized edits (and use_worktree:true for parallel write isolation); use danger-full-access only when explicitly requested by the user and enabled locally.',
    tools: TOOL_DEFINITIONS,
    handlers,
    logger
  });
  return { cfg, cli, catalog, registry, runner, server, logger };
}

if (require.main === module) {
  const { cfg, server, logger } = createBridge();
  logger(
    `started ${cfg.server_name}@${cfg.server_version}`,
    `harness=${cfg.harness}`,
    `dataDir=${cfg.dataDir}`
  );
  server.start();
}

module.exports = {
  createBridge
};
