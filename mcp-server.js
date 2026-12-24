#!/usr/bin/env node
'use strict';
/**
 * ClashControl MCP Server — standalone, zero npm dependencies (Node 18+ required).
 *
 * ── One-time setup (auto-configures Claude Desktop and exits) ─────────────────
 *   node mcp-server.js --install
 *
 * ── Manual config location ────────────────────────────────────────────────────
 *   macOS:   ~/Library/Application Support/Claude/claude_desktop_config.json
 *   Windows: %APPDATA%\Claude\claude_desktop_config.json
 *   Linux:   ~/.config/claude-desktop/claude_desktop_config.json
 *
 *   Add inside the root { }:
 *   "mcpServers": {
 *     "clashcontrol": {
 *       "command": "node",
 *       "args": ["/absolute/path/to/ClashControl/mcp-server.js"]
 *     }
 *   }
 *
 * ── Without a window ──────────────────────────────────────────────────────────
 *   Add "--mcp", "--headless" to "args": the bridge and an invisible browser
 *   with ClashControl start with this server and stop with it.
 *
 * ── Runtime requirement ───────────────────────────────────────────────────────
 * The SmartBridge binary must be running. Open ClashControl in your browser
 * and enable the Smart Bridge addon. The binary serves the REST API on port 19803.
 */

const PORT = process.env.CLASHCONTROL_PORT || '19803';
// Track the bridge release version when co-located with the repo; the
// hardcoded fallback covers standalone downloads of this single file.
let SERVER_VERSION = '1.0.0';
try { SERVER_VERSION = require('./bridge-version.json').version || SERVER_VERSION; } catch (_) {}
// Try 127.0.0.1 first; fall back to [::1] if the bridge binds to IPv6 loopback.
// _BASE is updated on first successful connection and reused for all subsequent calls.
let _BASE     = `http://127.0.0.1:${PORT}`;
const _BASE6  = `http://[::1]:${PORT}`;
const BASE    = _BASE; // kept for readability — internal code uses _bridgeFetch
async function _bridgeFetch(path, opts) {
  try {
    const r = await fetch(_BASE + path, opts);
    return r;
  } catch (e) {
    if (_BASE === _BASE6) throw e; // already on IPv6, no more candidates
    const msg = (e && e.message) || '';
    if (!msg.includes('ECONNREFUSED') && !msg.includes('fetch failed')) throw e;
    // 127.0.0.1 is not listening — try [::1] and lock to it on success
    const r = await fetch(_BASE6 + path, opts);
    _BASE = _BASE6;
    return r;
  }
}

// ── One-time install mode ─────────────────────────────────────────────────────
// Detects two scenarios:
//  1. Explicit flag: node mcp-server.js --install
//  2. Run directly in a terminal (stdin is a TTY — Claude Desktop always pipes stdin)
// --mcp forces server mode even on a TTY (smart-bridge-server.js --mcp
// delegates here; without the guard, running that in a terminal would
// install-and-exit instead of serving).
if (!process.argv.includes('--mcp') && (process.argv.includes('--install') || process.stdin.isTTY)) {
  (function install() {
    const os   = require('os');
    const fs   = require('fs');
    const path = require('path');

    let cfgPath;
    if (process.platform === 'win32') {
      cfgPath = path.join(
        process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
        'Claude', 'claude_desktop_config.json'
      );
    } else if (process.platform === 'darwin') {
      cfgPath = path.join(
        os.homedir(), 'Library', 'Application Support', 'Claude',
        'claude_desktop_config.json'
      );
    } else {
      cfgPath = path.join(
        os.homedir(), '.config', 'claude-desktop',
        'claude_desktop_config.json'
      );
    }

    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (_) { /* new file */ }

    if (!cfg.mcpServers) cfg.mcpServers = {};
    cfg.mcpServers.clashcontrol = {
      command: process.execPath,  // absolute path to the node binary
      args: [__filename]          // absolute path to this script
    };

    try {
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
      console.log('\u2713 ClashControl MCP server configured!');
      console.log('  Config written to: ' + cfgPath);
      console.log('  Restart Claude Desktop to apply.');
    } catch (err) {
      console.error('\u2717 Could not write config: ' + err.message);
      console.error('  Add manually to ' + cfgPath + ':');
      console.error('  "mcpServers": { "clashcontrol": { "command": "node", "args": ["' + __filename.replace(/\\/g, '\\\\') + '"] } }');
    }
    process.exit(0);
  })();
}

// ── Tool definitions ──────────────────────────────────────────────────────────

// Same two entries as _TOOLS in addons/smart-bridge.js (kept equal by tests/ai-tools.test.js);
// all other functions are commands behind list_commands / run_command.
const TOOLS = [
  {
    "name": "list_commands",
    "description": "Finds commands. Start with the command get_status. Everything ClashControl can do is a command: read clashes, elements and issues, run checks, measure, walk, move the view, cut sections, color, export, change projects. With a query you also get the arguments.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "query": {
          "type": "string",
          "description": "Words to look for, e.g. 'measure' or 'clash status'"
        }
      },
      "required": []
    }
  },
  {
    "name": "run_command",
    "description": "Runs a command from list_commands. If the answer has needsUser, ask the user before you repeat the call.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "command": {
          "type": "string",
          "description": "command"
        },
        "args": {
          "type": "object",
          "description": "Arguments of the command"
        },
        "answer": {
          "type": "string",
          "description": "Text for a question the app asks"
        },
        "confirmed_by_user": {
          "type": "boolean",
          "description": "Only true after the user agreed"
        }
      },
      "required": [
        "command"
      ]
    }
  }
];

// ── HTTP bridge helper ────────────────────────────────────────────────────────

async function callBridge(toolName, params) {
  try {
    const res = await _bridgeFetch(`/call/${toolName}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(params || {}),
      signal: AbortSignal.timeout(60000),
    });

    if (!res.ok) {
      const body = await res.text();
      return {
        content: [{ type: 'text', text: `SmartBridge error [${res.status}]: ${body}` }],
        isError: true,
      };
    }

    const data = await res.json();
    if (data && data.image) return { content: [{ type: 'image', data: data.image, mimeType: data.mimeType }] };
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('ECONNREFUSED') || msg.includes('ECONNRESET') || msg.includes('fetch failed')) {
      return {
        content: [{
          type: 'text',
          text: 'ClashControl SmartBridge is not running. Open ClashControl in your browser and enable the Smart Bridge addon.',
        }],
        isError: true,
      };
    }
    if (msg.includes('AbortError') || msg.includes('timeout') || msg.includes('The operation was aborted')) {
      return {
        content: [{ type: 'text', text: 'Request timed out. The operation may be processing a large IFC model.' }],
        isError: true,
      };
    }
    return { content: [{ type: 'text', text: `Bridge error: ${msg}` }], isError: true };
  }
}

// ── Live tool catalog ─────────────────────────────────────────────────────────
// Single source of truth for the tool surface is the browser: the Smart Bridge
// addon pushes its _TOOL_MANIFEST to the bridge, which serves it at GET /tools.
// We fetch that live catalog so new handlers don't have to be declared twice
// (here AND in the addon). The hardcoded TOOLS below stays as the fallback for
// when no browser is connected yet — an MCP client (Claude Desktop) asks for the
// catalog at spawn time, before ClashControl is necessarily open.
let _liveTools = null; // cached once the bridge is reachable

async function fetchLiveTools() {
  try {
    const res = await _bridgeFetch(`/tools`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (Array.isArray(data) && data.length && data.every((t) => t && typeof t.name === 'string')) {
      return data;
    }
    return null;
  } catch {
    return null; // bridge down / not yet connected — caller falls back to TOOLS
  }
}

// Returns the live catalog when the bridge is reachable, else the hardcoded
// TOOLS fallback. Cached for the process lifetime once a live list is obtained.
async function getTools() {
  if (_liveTools) return _liveTools;
  const live = await fetchLiveTools();
  if (live) _liveTools = live;
  return live || TOOLS;
}

// ── MCP stdio transport ───────────────────────────────────────────────────────
// Protocol: the MCP stdio transport is NEWLINE-DELIMITED JSON — each JSON-RPC
// message is a single line terminated by "\n", with no embedded newlines. (This
// is NOT the LSP "Content-Length" framing — using that makes Claude Desktop fail
// the initialize handshake with "Could not attach to MCP server".)
// stdout is SACRED — only JSON-RPC messages go there. All logging uses stderr.

let _inputBuf = '';

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

process.stdin.on('data', (chunk) => {
  _inputBuf += chunk.toString('utf8');
  let idx;
  while ((idx = _inputBuf.indexOf('\n')) !== -1) {
    const line = _inputBuf.slice(0, idx).trim();
    _inputBuf = _inputBuf.slice(idx + 1);
    if (!line) continue; // tolerate blank lines / \r\n

    let msg;
    try { msg = JSON.parse(line); }
    catch (e) { console.error('[mcp] JSON parse error:', e.message); continue; }

    handle(msg).catch((e) => console.error('[mcp] handle error:', e));
  }
});

async function handle(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'clashcontrol-mcp', version: SERVER_VERSION },
        instructions:
          'Connects to ClashControl, a local IFC clash detection application. ' +
          'Use these tools when users ask about BIM clashes, IFC model analysis, element conflicts, ' +
          'spatial coordination, clash resolution, measuring, walking through the model, or 2D floor plan generation. ' +
          'Everything the app can do is a command: find it with list_commands, run it with run_command. ' +
          'The commands list_controls and use_control reach anything else on screen. ' +
          'The SmartBridge must be running (ClashControl open in browser, Smart Bridge addon enabled).',
      },
    });
    return;
  }

  if (method === 'notifications/initialized') return; // no response needed

  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    const tools = await getTools();
    send({ jsonrpc: '2.0', id, result: { tools } });
    return;
  }

  if (method === 'tools/call') {
    const toolName = params && params.name;
    const toolArgs = (params && params.arguments) || {};

    if (!toolName) {
      send({
        jsonrpc: '2.0', id,
        error: { code: -32602, message: 'Missing tool name' },
      });
      return;
    }

    // Not checked against the list: the app also runs a command by its own name.
    const result = await callBridge(toolName, toolArgs);
    send({ jsonrpc: '2.0', id, result });
    return;
  }

  // Unknown method — return error only if it had an id (requests, not notifications)
  if (id !== undefined && id !== null) {
    send({
      jsonrpc: '2.0', id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

// --headless: bring our own bridge + app, unless a bridge already runs.
if (process.argv.includes('--headless')) {
  _bridgeFetch('/status').catch(() => {
    const own = process.pkg ? [] : [require('path').join(__dirname, 'smart-bridge-server.js')];
    const child = require('child_process').spawn(process.execPath, own.concat('--headless'), { stdio: ['ignore', 'ignore', 'inherit'] });
    process.on('exit', () => child.kill());
    ['SIGTERM', 'SIGINT'].forEach((sig) => process.on(sig, () => process.exit(0)));
  });
}

process.stdin.on('end', () => process.exit(0));
process.on('uncaughtException', (err) => { console.error('[mcp] Fatal:', err); process.exit(1); });
process.on('unhandledRejection', (err) => { console.error('[mcp] Unhandled:', err); process.exit(1); });

console.error('[mcp] ClashControl MCP server ready (list_commands + run_command). Waiting for Claude Desktop…');
