#!/usr/bin/env node
'use strict';
/**
 * ClashControl Smart Bridge Server
 *
 * Modes:
 *   Normal  — WebSocket server (port 19802) + REST API (port 19803).
 *             Auto-configures Claude Desktop on first run.
 *   --mcp   — MCP stdio server (list_commands + run_command). Claude Desktop spawns this.
 *   --headless — Normal, plus the app in an invisible browser (bridge-headless.js).
 *   --install — Writes Claude Desktop config and exits.
 *
 * REST API endpoints (port 19803):
 *   GET  /health | /status     — health check + browser connection state
 *   GET  /tools                — tool manifest (updated live from browser)
 *   GET  /openapi.json         — OpenAPI 3.0 spec for ChatGPT custom actions
 *   GET  /update               — discover a newer manual release
 *   POST /update               — manual-install guidance (no self-replace)
 *   POST /call/{tool}          — execute a single tool
 *   GET  /llm-config           — read stored Ollama/OpenAI config
 *   POST /llm-config           — save Ollama/OpenAI config to disk
 *   GET  /llm/health           — pre-flight LLM liveness probe (3s timeout)
 *   GET  /llm/autodetect       — probe common desktop LLM servers, report live ones
 *   POST /chat                 — agentic loop: LLM reasons over ClashControl tools
 *
 * Errors include a stable `code` field (browser_not_connected, tool_timeout,
 * llm_unreachable, llm_timeout, llm_api_error, llm_invalid_url, etc.) so
 * clients can branch without parsing free-form text.
 *
 * Env vars (all optional):
 *   CLASHCONTROL_PORT         — REST port (default 19803)
 *   CLASHCONTROL_WS_PORT      — WebSocket port (default 19802)
 *   CLASHCONTROL_TOOL_TIMEOUT — per-tool browser call timeout, ms (default 30000)
 *   CLASHCONTROL_LLM_TIMEOUT  — LLM request timeout, ms (default 120000)
 *   CLASHCONTROL_AUTONOMY     — auto | confirm (default) | read_only — see
 *                               bridge-governance.js. 'confirm' requires
 *                               confirm:true on destructive tool calls
 *                               (delete_*, batch_update_clashes, import_bcf).
 *   CLASHCONTROL_AUTONOMY_GATE — on (default) | off — kill switch, disables
 *                               the confirm gate entirely (audit logging
 *                               still happens).
 *
 * Every tool call — via /call/{tool} or the /chat agent loop — is classified
 * (bridge-governance.js) and appended to a hash-chained audit ledger under
 * ~/.clashcontrol/audit/YYYY-MM-DD.jsonl (bridge-audit.js) before it reaches
 * the browser. See docs/BRIDGE_GOVERNANCE.md.
 *
 * Both files are bundled into the same binary by pkg.
 * Requires: ws (npm)
 */

// ── --mcp / --install: delegate to mcp-server.js ─────────────────────────────
// Claude Desktop spawns this with `--mcp` (see ensureMcpConfig below); `--install`
// writes the config and exits. With no such flag we ALWAYS start the WS/REST
// server. (Do NOT key MCP mode off process.stdin.isTTY — running the server from
// an interactive terminal makes stdin a TTY, which used to wrongly drop into MCP
// stdio mode and never bind 19802/19803, so the browser saw ECONNREFUSED.)
if (process.argv.includes('--mcp') || process.argv.includes('--install')) {
  require('./mcp-server.js');
  // mcp-server.js installs stdin listeners and takes over — nothing more to do here.
  // (In pkg the file is included as a bundled module.)
  return;
}

const http = require('http');
const os   = require('os');
const fs   = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { checkAutonomy } = require('./bridge-governance');
const auditLog = require('./bridge-audit');
const bridgeUpdate = require('./bridge-update');
const security = require('./bridge-security');
const headless = require('./bridge-headless');

const VERSION  = require('./bridge-version.json').version;
const WS_PORT  = parseInt(process.env.CLASHCONTROL_WS_PORT || '19802', 10);
const REST_PORT = parseInt(process.env.CLASHCONTROL_PORT   || '19803', 10);
const TOOL_TIMEOUT_MS = parseInt(process.env.CLASHCONTROL_TOOL_TIMEOUT || '30000', 10);
const LLM_TIMEOUT_MS  = parseInt(process.env.CLASHCONTROL_LLM_TIMEOUT  || '120000', 10);
const MAX_REQUEST_BYTES = 1024 * 1024; // 1 MB cap on REST bodies — DoS guard.
let _updateCache = null;
let _updateCacheAt = 0;

async function getCachedUpdateStatus() {
  const now = Date.now();
  if (_updateCache && now - _updateCacheAt < 30 * 60 * 1000) return _updateCache;
  try {
    _updateCache = await bridgeUpdate.getUpdateStatus(VERSION);
    _updateCacheAt = now;
    return _updateCache;
  } catch (_) {
    // Update discovery must never affect the bridge's primary job.
    _updateCache = {
      update_available: false,
      current_version: VERSION,
      version: null,
      url: bridgeUpdate.RELEASES_PAGE,
      automatic: false,
      check_failed: true
    };
    _updateCacheAt = now;
    return _updateCache;
  }
}

// ── Origin / Host allow-list + pairing token (security) ─────────────────────
// Why this exists: the bridge runs on localhost but anything the user's
// browser loads can hit 127.0.0.1. With CORS '*' (the old behaviour) any
// malicious page could drive ClashControl tools, exfiltrate the LLM API key,
// or run agent loops on the user's tab and bill their LLM. The MCP-server CVE
// wave of Q1 2026 (path-traversal, unauthenticated UI injection, OAuth-token
// concentration; ~30 CVEs across reference SDKs) is exactly this surface.
//
// Logic lives in bridge-security.js (unit-tested). Strategy:
//   - Host header must be loopback: blocks DNS-rebinding.
//   - Origin, when present, must EXACTLY match the ClashControl app origin
//     (dev/self-host origins are opt-in via CLASHCONTROL_ALLOWED_ORIGINS).
//     Rejected with 403 before any work - CORS alone only hides the response,
//     a "simple" cross-site POST would still execute.
//   - Browser traffic (it always carries Origin) must also present a
//     short-lived pairing token from POST /pair: header X-CC-Pairing-Token on
//     HTTP, ?cc_token= on the WebSocket. Only an allowed origin can read it.
//   - No Origin => not a cross-origin browser request (MCP stdio server, curl):
//     governed by the loopback bind + Host check, no token.
//   - Preflights answer Access-Control-Allow-Private-Network for Chromium PNA.
const { isAllowedOrigin, isAllowedHost } = security;
const pairing = security.createPairingStore();

// Shared by both WebSocket listeners (IPv4 + IPv6). The WS channel is only ever
// used by the ClashControl page, so unlike REST an Origin-less handshake is
// refused too.
function verifyBrowserClient(info, cb) {
  const req = info.req || {};
  const origin = info.origin || (req.headers && req.headers.origin) || '';
  if (!isAllowedHost(req.headers && req.headers.host)) {
    console.warn('[SmartBridge] WS handshake rejected - host not allowed:', (req.headers && req.headers.host) || '(empty)');
    return cb(false, 421, 'Host not allowed');
  }
  if (!isAllowedOrigin(origin)) {
    console.warn('[SmartBridge] WS handshake rejected - origin not allowed:', origin || '(empty)');
    return cb(false, 403, 'Origin not allowed');
  }
  if (!pairing.valid(security.tokenFromUrl(req.url))) {
    console.warn('[SmartBridge] WS handshake rejected - pairing required');
    return cb(false, 401, 'Pairing required');
  }
  return cb(true);
}

// Stable error codes — clients (UI, CI, integrations) can branch on `code`
// instead of parsing free-form `error` text.
const ERR = {
  BROWSER_NOT_CONNECTED: 'browser_not_connected',
  TOOL_TIMEOUT:          'tool_timeout',
  INVALID_REQUEST:       'invalid_request',
  LLM_UNREACHABLE:       'llm_unreachable',
  LLM_TIMEOUT:           'llm_timeout',
  LLM_INVALID_URL:       'llm_invalid_url',
  LLM_BAD_RESPONSE:      'llm_bad_response',
  LLM_API_ERROR:         'llm_api_error',
  NOT_FOUND:             'not_found',
  CONFIRMATION_REQUIRED: 'confirmation_required'
};

// ── LLM config persistence ─────────────────────────────────────────────────────
const LLM_CONFIG_DIR  = path.join(os.homedir(), '.clashcontrol');
const LLM_CONFIG_PATH = path.join(LLM_CONFIG_DIR, 'llm-config.json');

const LLM_DEFAULTS = {
  provider: 'ollama',
  model:    'llama3.2',
  baseUrl:  'http://localhost:11434',
  apiKey:   ''
};

// Common OpenAI-compatible LLM servers people run on their own desktop. Used by
// GET /llm/autodetect to one-click connect to whatever is already running. The
// browser can't probe these itself (https app -> http localhost is mixed-content /
// CORS-blocked), so the bridge probes them on the user's behalf.
const LOCAL_LLM_CANDIDATES = [
  { provider: 'ollama',   label: 'Ollama',    baseUrl: 'http://localhost:11434' },
  { provider: 'lmstudio', label: 'LM Studio', baseUrl: 'http://localhost:1234'  },
  { provider: 'llamacpp', label: 'llama.cpp', baseUrl: 'http://localhost:8080'  },
  { provider: 'jan',      label: 'Jan',       baseUrl: 'http://localhost:1337'  }
];

// Build an endpoint URL by APPENDING to the base URL's path. `new URL('/v1/...',
// base)` is wrong here: a root-relative path discards any path prefix in the base
// (Groq's https://api.groq.com/openai, OpenRouter's https://openrouter.ai/api,
// path-routed proxies). Bases that already end in /v1 (LM Studio convention)
// don't get a second /v1.
function llmEndpointUrl(baseUrl, endpointPath) {
  const base = baseUrl.replace(/\/+$/, '');
  const p = base.endsWith('/v1') ? endpointPath.replace(/^\/v1/, '') : endpointPath;
  return new URL(base + p);
}

function loadLlmConfig() {
  try { return Object.assign({}, LLM_DEFAULTS, JSON.parse(fs.readFileSync(LLM_CONFIG_PATH, 'utf8'))); }
  catch (_) { return Object.assign({}, LLM_DEFAULTS); }
}

function saveLlmConfig(cfg) {
  // chmod 600 — the file holds the user's LLM API key. Default umask leaves it
  // world-readable on multi-user systems; that's the OAuth-token concentration
  // failure mode flagged in the Q1 2026 MCP CVE roundup.
  fs.mkdirSync(LLM_CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(LLM_CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(LLM_CONFIG_PATH, 0o600); } catch (_) { /* best-effort on Windows */ }
}

// ── LLM HTTP call (OpenAI-compatible: works with Ollama, OpenAI, LM Studio, etc.) ──
function callLlmApi(cfg, messages, tools) {
  return new Promise((resolve, reject) => {
    const baseUrl = (cfg.baseUrl || 'http://localhost:11434').replace(/\/$/, '');
    const model   = cfg.model   || 'llama3.2';
    const apiKey  = cfg.apiKey  || 'ollama';

    let targetUrl;
    try { targetUrl = llmEndpointUrl(baseUrl, '/v1/chat/completions'); }
    catch (e) {
      const err = new Error('Invalid LLM base URL: ' + baseUrl);
      err.code = ERR.LLM_INVALID_URL;
      return reject(err);
    }

    const payload = { model, messages };
    if (tools && tools.length) { payload.tools = tools; payload.tool_choice = 'auto'; }
    const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');

    const isHttps = targetUrl.protocol === 'https:';
    const lib     = isHttps ? require('https') : require('http');
    const opts    = {
      hostname: targetUrl.hostname,
      port:     targetUrl.port || (isHttps ? 443 : 80),
      path:     targetUrl.pathname + (targetUrl.search || ''),
      method:   'POST',
      headers:  {
        'Content-Type':   'application/json',
        'Content-Length': bodyBuf.length,
        'Authorization':  'Bearer ' + apiKey
      }
    };

    const req = lib.request(opts, (res) => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          if (j.error) {
            const apiErr = new Error(j.error.message || JSON.stringify(j.error));
            apiErr.code = ERR.LLM_API_ERROR;
            reject(apiErr);
          } else resolve(j);
        } catch (e) {
          const parseErr = new Error('LLM returned non-JSON: ' + data.slice(0, 300));
          parseErr.code = ERR.LLM_BAD_RESPONSE;
          reject(parseErr);
        }
      });
    });
    req.setTimeout(LLM_TIMEOUT_MS, () => {
      const toErr = new Error('LLM request timed out after ' + Math.round(LLM_TIMEOUT_MS/1000) + 's');
      toErr.code = ERR.LLM_TIMEOUT;
      req.destroy(toErr);
    });
    req.on('error', (e) => {
      // ECONNREFUSED / ENOTFOUND / etc. typically mean the user hasn't started Ollama
      // (or pointed baseUrl at something that isn't running). Tag distinctly so the
      // UI can show "Start Ollama / check baseUrl" instead of a generic 503.
      if (!e.code || /^E(CONNREFUSED|NOTFOUND|HOSTUNREACH|TIMEDOUT|CONNRESET)$/.test(e.code)) {
        e.code = e.code === ERR.LLM_TIMEOUT ? ERR.LLM_TIMEOUT : ERR.LLM_UNREACHABLE;
      }
      reject(e);
    });
    req.write(bodyBuf);
    req.end();
  });
}

// Lightweight liveness probe — hits the LLM's /v1/models endpoint with a short
// timeout. Used by /llm/health so the UI can surface "Ollama not running" before
// the user submits a /chat request and waits 120s for the agent loop to fail.
function probeLlm(cfg) {
  return new Promise((resolve) => {
    const baseUrl = (cfg.baseUrl || 'http://localhost:11434').replace(/\/$/, '');
    let targetUrl;
    try { targetUrl = llmEndpointUrl(baseUrl, '/v1/models'); }
    catch (_) { return resolve({ ok: false, code: ERR.LLM_INVALID_URL, error: 'Invalid baseUrl' }); }

    const isHttps = targetUrl.protocol === 'https:';
    const lib     = isHttps ? require('https') : require('http');
    const apiKey  = cfg.apiKey || 'ollama';
    const req = lib.request({
      hostname: targetUrl.hostname,
      port:     targetUrl.port || (isHttps ? 443 : 80),
      path:     targetUrl.pathname,
      method:   'GET',
      headers:  { 'Authorization': 'Bearer ' + apiKey }
    }, (res) => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          let models = [];
          try { var j = JSON.parse(data); if (Array.isArray(j.data)) models = j.data.map(m => m.id); } catch (_) {}
          resolve({ ok: true, baseUrl, model: cfg.model, models });
        } else {
          resolve({ ok: false, code: ERR.LLM_API_ERROR, status: res.statusCode, error: data.slice(0, 200) });
        }
      });
    });
    req.setTimeout(3000, () => { req.destroy(); resolve({ ok: false, code: ERR.LLM_TIMEOUT, error: 'Probe timed out' }); });
    req.on('error', (e) => resolve({ ok: false, code: ERR.LLM_UNREACHABLE, error: e.message }));
    req.end();
  });
}

// ── Agentic loop: LLM drives ClashControl tools until it gives a final answer ──
async function runAgentLoop(userMessage, history, cfg) {
  if (!_browser || _browser.readyState !== 1) {
    throw new Error('ClashControl is not connected. Open ClashControl and enable the Smart Bridge addon.');
  }

  const tools = _manifest.map(t => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.inputSchema || { type: 'object', properties: {}, required: [] } }
  }));

  const systemPrompt =
    'You are an AI assistant controlling ClashControl, a BIM/IFC clash detection application. ' +
    'You have tools to read model data, run clash detection, update clashes, control the 3D viewport, manage issues, and more. ' +
    'Run the command get_status first to understand what the user is working with. Find what you need with list_commands and run it with run_command; ' +
    'the commands list_controls and use_control reach anything else on screen. Be concise and actionable in your final answers.';

  const messages = [
    { role: 'system', content: systemPrompt },
    ...(Array.isArray(history) ? history : []),
    { role: 'user', content: userMessage }
  ];

  let toolCallCount = 0;
  const MAX_ITERS = 30;

  for (let i = 0; i < MAX_ITERS; i++) {
    const resp = await callLlmApi(cfg, messages, tools);
    if (!resp.choices || !resp.choices[0]) throw new Error('LLM returned no choices');
    const choice = resp.choices[0];
    const msg    = choice.message;
    messages.push(msg);

    if (!msg.tool_calls || !msg.tool_calls.length) {
      // Final answer
      return {
        response:      msg.content || '',
        model:         resp.model  || cfg.model,
        toolCallCount,
        history:       messages.slice(1)   // drop system prompt from returned history
      };
    }

    // Execute each tool call via the browser WebSocket
    for (const tc of msg.tool_calls) {
      toolCallCount++;
      let result;
      try {
        const args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
        result = await governedCallBrowser(tc.function.name, args, 'agent:chat-loop');
        if (result && result.image) result = 'A picture was taken, but this chat cannot show it to you.';
      } catch (e) {
        result = { error: e.message, ...(e.steering ? { steering: e.steering } : {}) };
      }
      messages.push({
        role:         'tool',
        tool_call_id: tc.id,
        content:      typeof result === 'string' ? result : JSON.stringify(result)
      });
    }
  }

  return {
    response:      'Reached the maximum number of steps without a final answer.',
    model:         cfg.model,
    toolCallCount,
    history:       messages.slice(1)
  };
}

// ── Auto-configure Claude Desktop ─────────────────────────────────────────────
function _cfgPath() {
  if (process.platform === 'win32')
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  if (process.platform === 'darwin')
    return path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  return path.join(os.homedir(), '.config', 'claude-desktop', 'claude_desktop_config.json');
}

// How Claude Desktop should spawn the MCP server.
//   • Packaged (pkg) binary: it embeds this script, so exec the binary with --mcp.
//   • From source (`node smart-bridge-server.js`): process.execPath is just the
//     node binary, so we MUST pass this script's absolute path too — otherwise
//     Claude Desktop runs `node --mcp` (a no-op REPL) and no connector appears.
function _mcpInvocation() {
  if (process.pkg) return { command: process.execPath, args: ['--mcp'] };
  return { command: process.execPath, args: [__filename, '--mcp'] };
}

function ensureMcpConfig() {
  const cfgPath = _cfgPath();
  try {
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (_) {}
    const inv = _mcpInvocation();
    const want = JSON.stringify(inv);
    const have = cfg.mcpServers && cfg.mcpServers.clashcontrol;
    if (have && JSON.stringify({ command: have.command, args: have.args }) === want) return;
    if (!cfg.mcpServers) cfg.mcpServers = {};
    cfg.mcpServers.clashcontrol = inv;
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
    console.log('[SmartBridge] Claude Desktop configured — restart Claude to apply.');
  } catch (e) {
    console.warn('[SmartBridge] Could not write Claude Desktop config:', e.message);
  }
}

function writeMcpConfig() {
  const cfgPath = _cfgPath();
  try {
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (_) {}
    if (!cfg.mcpServers) cfg.mcpServers = {};
    cfg.mcpServers.clashcontrol = _mcpInvocation();
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
    return { success: true, path: cfgPath };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// ── WebSocket server ───────────────────────────────────────────────────────────
let _browser     = null;   // current browser WebSocket
let _manifest    = [];     // tool manifest sent by browser on connect
let _pending     = Object.create(null); // id → { resolve, reject, timer }
let _seq         = 0;
let _lastEvent   = null;        // last unsolicited browser push (e.g. detection_complete)
let _eventSeq    = 0;           // monotonic id so a poller can detect new events
const _sseClients = new Set();  // open GET /events responses (SSE push subscribers)

const wss = new WebSocketServer({
  host: '127.0.0.1',     // loopback only — never expose to the network
  port: WS_PORT,
  // Origin + Host + pairing token. Without this any page the user visits
  // could connect and drive ClashControl tools.
  verifyClient: verifyBrowserClient
});

wss.on('listening', () => {
  console.log('[SmartBridge] v' + VERSION);
  console.log('[SmartBridge] WebSocket  ws://127.0.0.1:'  + WS_PORT);
  console.log('[SmartBridge] REST API   http://127.0.0.1:' + REST_PORT);
  ensureMcpConfig();
});

function _onBrowserConnect(ws) {
  if (_browser) { try { _browser.close(1001, 'New connection'); } catch (_) {} }
  _browser = ws;
  console.log('[SmartBridge] Browser connected');

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }

    if (msg.type === 'tool_manifest') {
      _manifest = msg.tools || [];
      console.log('[SmartBridge] Tool manifest: ' + _manifest.length + ' tools');
      return;
    }

    if (msg.type === 'install_mcp_config') {
      const r = writeMcpConfig();
      try { ws.send(JSON.stringify({ type: 'mcp_config_installed', ...r })); } catch (_) {}
      return;
    }

    // Unsolicited push event from the browser (e.g. detection_complete). Store it
    // as the last event and stream it to any SSE subscribers so a connected
    // orchestrator/LLM gets pinged instead of polling get_status forever.
    if (msg.type === 'event') {
      _lastEvent = Object.assign({}, msg, { _seq: ++_eventSeq, _at: Date.now() });
      const line = 'data: ' + JSON.stringify(_lastEvent) + '\n\n';
      for (const r of _sseClients) { try { r.write(line); } catch (_) {} }
      console.log('[SmartBridge] event: ' + (msg.event || '?') + (msg.total != null ? ' (' + msg.total + ' clashes, ' + (msg.open != null ? msg.open : '?') + ' open)' : ''));
      return;
    }

    // Tool-call response from browser: { id, result }
    if (msg.id != null) {
      const p = _pending[msg.id];
      if (p) {
        clearTimeout(p.timer);
        delete _pending[msg.id];
        p.resolve(msg.result);
      }
      return;
    }
  });

  ws.on('close', () => {
    console.log('[SmartBridge] Browser disconnected');
    if (_browser === ws) _browser = null;
    for (const id of Object.keys(_pending)) {
      const p = _pending[id];
      clearTimeout(p.timer);
      delete _pending[id];
      p.reject(new Error('Browser disconnected'));
    }
  });

  ws.on('error', (e) => console.error('[SmartBridge] WS error:', e.message));
}

wss.on('connection', _onBrowserConnect);

wss.on('error', (e) => console.error('[SmartBridge] WS server error:', e.message));

// Also listen on the IPv6 loopback so CC can connect on either address family.
// On Windows, Node.js 'localhost' may resolve to [::1]; binding only 127.0.0.1
// causes immediate ECONNREFUSED on that interface. Two explicit loopback listeners
// (never 0.0.0.0/::) keeps the server strictly machine-local.
const _wss6 = new WebSocketServer({
  host: '::1',
  port: WS_PORT,
  verifyClient: verifyBrowserClient
});
_wss6.on('connection', _onBrowserConnect);
_wss6.on('listening', () => console.log('[SmartBridge] WebSocket  ws://[::1]:' + WS_PORT));
_wss6.on('error', (e) => { if (e.code !== 'EADDRINUSE') console.warn('[SmartBridge] IPv6 WS listen failed:', e.message); });

// ── Forward a call to the browser and await its response ──────────────────────
function callBrowser(action, params) {
  return new Promise((resolve, reject) => {
    if (!_browser || _browser.readyState !== 1) {
      const err = new Error('ClashControl is not connected. Open ClashControl in your browser and enable the Smart Bridge addon.');
      err.code = ERR.BROWSER_NOT_CONNECTED;
      return reject(err);
    }
    // open_model names a file on this computer; the page gets a one-time address for it
    const cmd = action === 'run_command' ? (params || {}).command : action;
    if (cmd === 'open_model') {
      const args = (action === 'run_command' ? params.args : params) || {};
      try { params = Object.assign({}, args, headless.offerFile(args.path, 'http://127.0.0.1:' + REST_PORT)); action = cmd; }
      catch (e) { return reject(e); }
    }
    const id = ++_seq;
    const timer = setTimeout(() => {
      delete _pending[id];
      const err = new Error('ClashControl did not respond within ' + Math.round(TOOL_TIMEOUT_MS/1000) + ' seconds.');
      err.code = ERR.TOOL_TIMEOUT;
      reject(err);
    }, TOOL_TIMEOUT_MS);
    _pending[id] = { resolve, reject, timer };
    try {
      _browser.send(JSON.stringify({ id, action, params: params || {} }));
    } catch (e) {
      clearTimeout(timer);
      delete _pending[id];
      reject(e);
    }
  });
}

// ── Governed entry point — every external tool call goes through here ────────
// Wraps callBrowser with the autonomy gate (bridge-governance.js) and the
// audit ledger (bridge-audit.js). `actor` is a pseudonymous ref identifying
// the calling surface (REST /call, the local /chat agent loop, etc.) —
// individual users are never identified.
async function governedCallBrowser(action, params, actor) {
  const decision = checkAutonomy(action, params);
  const started = Date.now();

  if (!decision.allowed) {
    auditLog.record({
      action, tier: decision.tier, result: 'rejected', actor,
      durationMs: Date.now() - started, params, error: decision.error.reason,
    });
    const err = new Error(decision.error.reason);
    err.code = 'confirmation_required';
    err.steering = decision.error;
    throw err;
  }

  try {
    const result = await callBrowser(action, params);
    auditLog.record({
      action, tier: decision.tier, result: 'executed', actor,
      durationMs: Date.now() - started, params, resultData: result,
    });
    return result;
  } catch (e) {
    auditLog.record({
      action, tier: decision.tier, result: 'failed', actor,
      durationMs: Date.now() - started, params, error: e && e.message,
    });
    throw e;
  }
}

// ── HTTP / REST server ────────────────────────────────────────────────────────
function buildOpenApi() {
  const paths = {};
  for (const t of _manifest) {
    paths['/call/' + t.name] = {
      post: {
        operationId: t.name,
        summary: t.description || t.name,
        requestBody: { required: false, content: { 'application/json': { schema: t.inputSchema || { type: 'object' } } } },
        responses: { 200: { description: 'Tool result' } }
      }
    };
  }
  return {
    openapi: '3.0.0',
    info: { title: 'ClashControl Smart Bridge', version: VERSION },
    servers: [{ url: 'http://localhost:' + REST_PORT }],
    paths
  };
}

// Bounded body reader — refuse anything over MAX_REQUEST_BYTES so a malicious
// origin (or a runaway client) can't OOM the bridge by streaming forever.
function readBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = [], size = 0, aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_REQUEST_BYTES) {
        aborted = true;
        const err = new Error('Request body exceeds ' + MAX_REQUEST_BYTES + ' bytes');
        err.code = 'BODY_TOO_LARGE';
        req.destroy();
        return reject(err);
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!aborted) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

const httpServer = http.createServer(async (req, res) => {
  // ── Origin + Host + pairing gate ───────────────────────────────────────────
  // See the security note near the top of this file. Order matters: nothing
  // below this block runs for a request that fails it.
  const origin = req.headers.origin;                 // undefined => not a browser cross-origin request
  const host   = req.headers.host   || '';
  const fail = (code, status, error, withCors) => {
    const h = { 'Content-Type': 'application/json' };
    if (withCors && origin) { h['Access-Control-Allow-Origin'] = origin; h['Vary'] = 'Origin'; }
    res.writeHead(status, h);
    res.end(JSON.stringify({ error, code }));
  };
  // DNS-rebinding guard: legit traffic always hits us as 127.0.0.1/localhost.
  // Anything else means a hostile DNS record is pointing at our loopback.
  if (!isAllowedHost(host)) return fail('host_not_allowed', 421, 'Misdirected request', false);
  if (origin !== undefined) {
    if (!isAllowedOrigin(origin)) {
      // No CORS headers -> the browser also hides the response; the 403 gives
      // server-to-server callers a clear signal. Crucially nothing ran.
      console.warn('[SmartBridge] REST request rejected - origin not allowed:', origin || '(empty)');
      return fail('origin_not_allowed', 403, 'Origin not allowed', false);
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, X-CC-Pairing-Token');
    res.setHeader('Access-Control-Max-Age', '600');
    // Chromium Private Network Access: a public https page talking to loopback
    // needs this on the preflight.
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const pathOnly = (req.url || '/').split('?')[0];
  if (origin !== undefined) {
    if (req.method === 'POST' && pathOnly === '/pair') {
      // Only an allow-listed origin gets here, and only it can read the reply.
      const t = pairing.issue();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: t.token, expiresIn: t.expiresIn, protocol: 1 }));
      return;
    }
    // /status and /health stay open to the app so it can detect the bridge
    // before it holds a token. Nothing sensitive: version + connection flag.
    const open = req.method === 'GET' && (pathOnly === '/status' || pathOnly === '/health');
    if (!open && !pairing.valid(security.tokenFromHeaders(req.headers))) {
      return fail('pairing_required', 401, 'Pairing required', true);
    }
  }

  const { pathname } = new URL(req.url || '/', 'http://localhost');
  const json = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj, null, 2));
  };

  try {
  // ─── route table follows; any rejection (e.g. readBody → BODY_TOO_LARGE)
  //     surfaces as a 413/500 via the catch below ───

  const statusBody = () => ({
    ok: true, version: VERSION,
    browserConnected: !!(_browser && _browser.readyState === 1),
    toolCount: _manifest.length
  });

  if (req.method === 'GET' && (pathname === '/health' || pathname === '/status')) {
    return json(200, statusBody());
  }

  if (req.method === 'GET' && pathname === '/update') {
    return json(200, await getCachedUpdateStatus());
  }

  if (req.method === 'POST' && pathname === '/update') {
    return json(409, {
      error: 'Automatic binary replacement is disabled. Download and run the release explicitly.',
      code: 'manual_update_required',
      automatic: false,
      url: bridgeUpdate.RELEASES_PAGE
    });
  }

  if (req.method === 'GET' && pathname.startsWith('/file/') && headless.sendFile(pathname.slice(6), res)) return;

  if (req.method === 'GET' && pathname === '/tools') {
    return json(200, _manifest);
  }

  // Poll fallback: last unsolicited event (detection_complete, …) + its seq, so an
  // orchestrator can detect "a run finished" without holding a connection open.
  if (req.method === 'GET' && pathname === '/last-event') {
    return json(200, { event: _lastEvent, seq: _eventSeq });
  }

  // Push channel (Server-Sent Events): an orchestrator/LLM subscribes here and is
  // pinged the moment a detection run completes — no idle polling of get_status.
  if (req.method === 'GET' && pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });
    res.write('retry: 3000\n\n');
    if (_lastEvent) { try { res.write('data: ' + JSON.stringify(_lastEvent) + '\n\n'); } catch (_) {} }
    _sseClients.add(res);
    const ka = setInterval(() => { try { res.write(': keep-alive\n\n'); } catch (_) {} }, 25000);
    req.on('close', () => { clearInterval(ka); _sseClients.delete(res); });
    return;
  }

  if (req.method === 'GET' && pathname === '/openapi.json') {
    return json(200, buildOpenApi());
  }

  // ── LLM config ────────────────────────────────────────────────────────────────
  if (req.method === 'GET' && pathname === '/llm-config') {
    const cfg = loadLlmConfig();
    return json(200, { provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl, hasKey: !!cfg.apiKey });
  }

  // Pre-flight liveness check — answers in <3s whether the configured LLM is
  // reachable and which models it advertises. Use this before /chat to avoid
  // making the user wait the full LLM_TIMEOUT_MS for an unreachable backend.
  if (req.method === 'GET' && (pathname === '/llm/health' || pathname === '/llm-health')) {
    const cfg = loadLlmConfig();
    const r = await probeLlm(cfg);
    return json(r.ok ? 200 : 503, r);
  }

  // One-click local detect — probe the common desktop LLM servers in parallel and
  // report which are live (plus the models they advertise). No key needed for local
  // backends. The addon uses the first hit to auto-fill + save the LLM config.
  if (req.method === 'GET' && pathname === '/llm/autodetect') {
    const results = await Promise.all(LOCAL_LLM_CANDIDATES.map(async (c) => {
      const r = await probeLlm({ baseUrl: c.baseUrl });
      return r.ok ? { provider: c.provider, label: c.label, baseUrl: c.baseUrl, models: r.models || [] } : null;
    }));
    return json(200, { found: results.filter(Boolean) });
  }

  if (req.method === 'POST' && pathname === '/llm-config') {
    const body = await readBody(req);
    let incoming = {};
    try { incoming = JSON.parse(body || '{}'); } catch (_) {}
    const current = loadLlmConfig();
    // apiKey is only updated when explicitly provided (non-empty, non-masked)
    const newApiKey = (incoming.apiKey && incoming.apiKey !== '***') ? incoming.apiKey : current.apiKey;
    saveLlmConfig({
      provider: incoming.provider || current.provider,
      model:    incoming.model    || current.model,
      baseUrl:  incoming.baseUrl  || current.baseUrl,
      apiKey:   newApiKey
    });
    return json(200, { ok: true });
  }

  // ── Agentic chat: LLM reasons over ClashControl tools ────────────────────────
  if (req.method === 'POST' && pathname === '/chat') {
    const body = await readBody(req);
    let payload = {};
    try { payload = JSON.parse(body || '{}'); } catch (_) {}
    const { message, history, llm } = payload;
    if (!message) return json(400, { error: 'message is required', code: ERR.INVALID_REQUEST });
    const cfg = Object.assign({}, loadLlmConfig(), llm || {});
    try {
      const result = await runAgentLoop(message, history, cfg);
      return json(200, result);
    } catch (e) {
      return json(503, { error: e.message, code: e.code || ERR.LLM_API_ERROR });
    }
  }

  if (req.method === 'POST' && pathname.startsWith('/call/')) {
    const action = decodeURIComponent(pathname.slice(6));
    const body = await readBody(req);
    let params = {};
    try { params = JSON.parse(body || '{}'); } catch (_) {}
    try {
      const result = await governedCallBrowser(action, params, 'agent:rest');
      return json(200, result);
    } catch (e) {
      if (e.code === ERR.CONFIRMATION_REQUIRED) {
        return json(409, { error: e.message, code: e.code, ...e.steering });
      }
      return json(503, { error: e.message, code: e.code || ERR.BROWSER_NOT_CONNECTED });
    }
  }

  json(404, { error: 'Not found', path: pathname, code: ERR.NOT_FOUND });
  } catch (e) {
    if (e && e.code === 'BODY_TOO_LARGE') {
      try { json(413, { error: e.message, code: 'body_too_large' }); } catch (_) {}
      return;
    }
    console.error('[SmartBridge] Handler error:', e && e.message);
    try { json(500, { error: 'Internal error' }); } catch (_) {}
  }
});

// Catch body-too-large errors raised by readBody so they surface as 413 not
// uncaught rejection. This wraps the existing routes which `await readBody(req)`.
httpServer.on('clientError', (e, sock) => {
  try { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (_) {}
});
httpServer.listen(REST_PORT, '127.0.0.1', () => { if (process.argv.includes('--headless')) headless.start(); });
httpServer.on('error', (e) => console.error('[SmartBridge] HTTP error:', e.message));

// IPv6 loopback mirror — delegates to the same request handler as httpServer.
const _httpServer6 = http.createServer((req, res) => httpServer.emit('request', req, res));
_httpServer6.listen(REST_PORT, '::1');
_httpServer6.on('clientError', (e, sock) => { try { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (_) {} });
_httpServer6.on('error', (e) => { if (e.code !== 'EADDRINUSE') console.warn('[SmartBridge] IPv6 REST listen failed:', e.message); });

// ── Graceful shutdown ─────────────────────────────────────────────────────────
function shutdown() { wss.close(); httpServer.close(); process.exit(0); }
process.on('SIGTERM', shutdown);
process.on('SIGINT',  shutdown);
process.on('uncaughtException', (e) => { console.error('[SmartBridge] Fatal:', e); process.exit(1); });
