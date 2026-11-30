'use strict';

const readline = require('readline');
const { BridgeError } = require('../core/errors');

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/**
 * Zero-dependency MCP stdio JSON-RPC 2.0 server transport.
 * Protocol messages are newline-delimited JSON on stdout; diagnostics go to stderr.
 */
class McpStdioServer {
  constructor({ serverInfo, instructions, tools, handlers, logger = () => {} }) {
    this.serverInfo = serverInfo;
    this.instructions = instructions;
    this.tools = tools;
    this.handlers = handlers;
    this.log = logger;
  }

  _rpcResult(id, result) {
    return { jsonrpc: '2.0', id, result };
  }

  _rpcError(id, code, message, data) {
    const err = { code, message };
    if (data !== undefined) err.data = data;
    return { jsonrpc: '2.0', id, error: err };
  }

  async handleMessage(msg) {
    if (!msg || msg.jsonrpc !== '2.0') return null;
    const { id, method, params } = msg;
    if (id === undefined) return null; // JSON-RPC notification

    try {
      switch (method) {
        case 'initialize': {
          const clientVersion = params && params.protocolVersion;
          const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion)
            ? clientVersion
            : SUPPORTED_PROTOCOL_VERSIONS[0];
          return this._rpcResult(id, {
            protocolVersion: negotiated,
            capabilities: { tools: { listChanged: false } },
            serverInfo: this.serverInfo,
            instructions: this.instructions
          });
        }
        case 'ping':
          return this._rpcResult(id, {});
        case 'tools/list':
          return this._rpcResult(id, { tools: this.tools });
        case 'tools/call': {
          const name = params && params.name;
          const handler = this.handlers[name];
          if (!handler) {
            return this._rpcError(id, -32602, `unknown tool: ${name}`);
          }
          const args = (params && params.arguments) || {};
          try {
            const payload = await handler(args);
            return this._rpcResult(id, {
              content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }]
            });
          } catch (e) {
            if (e instanceof BridgeError) {
              return this._rpcResult(id, {
                isError: true,
                content: [{ type: 'text', text: JSON.stringify(e.toPayload(), null, 2) }]
              });
            }
            return this._rpcResult(id, {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      error: {
                        code: 'INTERNAL_ERROR',
                        category: 'runtime',
                        message: e && e.message ? e.message : String(e)
                      }
                    },
                    null,
                    2
                  )
                }
              ]
            });
          }
        }
        default:
          return this._rpcError(id, -32601, `method not found: ${method}`);
      }
    } catch (e) {
      this.log('handler error', method, e && e.stack ? e.stack : String(e));
      return this._rpcError(id, -32603, (e && e.message) || 'internal error');
    }
  }

  start(input = process.stdin, output = process.stdout) {
    const rl = readline.createInterface({ input, terminal: false });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (_) {
        this.log('ignored malformed json line');
        return;
      }
      this.handleMessage(msg)
        .then((resp) => {
          if (resp) {
            output.write(JSON.stringify(resp) + '\n');
          }
        })
        .catch((e) => this.log('dispatch error', e && e.stack ? e.stack : String(e)));
    });
    rl.on('close', () => {
      process.exit(0);
    });
  }
}

module.exports = {
  McpStdioServer
};
