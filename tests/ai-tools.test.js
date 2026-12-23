'use strict';
// ClashControl as an MCP server (docs/INTERNALS.md §21.71): one registry of
// commands, two entries for an AI, no command that silently does nothing.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const addon = read('addons/smart-bridge.js'), html = read('index.html'), mcp = read('mcp-server.js');
const gov = require('../bridge-governance');
const headless = require('../bridge-headless');

const list = (name) => new Function('return ' + addon.match(new RegExp('var ' + name + ' = (\\[[\\s\\S]*?\\n  \\]);'))[1])();
const COMMANDS = list('_COMMANDS'), TOOLS = list('_TOOLS');
const handlers = new Set([...addon.matchAll(/^  handlers\.(\w+) = /gm)].map((m) => m[1]));

test('every action the addon dispatches exists in the reducer', () => {
  const known = new Set([...html.matchAll(/case A\.(\w+):/g)].map((m) => m[1]));
  const A = Object.fromEntries([...html.matchAll(/\b([A-Z][A-Z0-9_]+):\s*'([A-Z][A-Z0-9_]+)'/g)].map((m) => [m[2], m[1]]));
  const sent = new Set([...addon.matchAll(/ispatch\(\{\s*t:\s*'([A-Z0-9_]+)'/g)].map((m) => m[1]));
  const dead = [...sent].filter((t) => t !== 'UPD_SMART_BRIDGE' && !known.has(t) && !known.has(A[t]) && !html.includes("case '" + t + "'"));
  assert.ok(sent.size > 15, 'the scan finds the dispatches');
  assert.deepStrictEqual(dead, [], 'actions the app does not know: ' + dead.join(', '));
});

test('every command has code behind it, and all code is listed', () => {
  const names = COMMANDS.concat(TOOLS).map((c) => c.name);
  assert.deepStrictEqual(names.filter((n) => !handlers.has(n)), []);
  assert.deepStrictEqual([...handlers].filter((n) => !names.includes(n)), []);
});

test('mcp-server.js offers the same two entries as the app', () => {
  const own = new Function('return ' + mcp.match(/const TOOLS = (\[[\s\S]*?\n\]);/)[1])();
  assert.deepStrictEqual(own.map((t) => [t.name, t.description, Object.keys(t.inputSchema.properties)]), TOOLS.map((t) => [t.name, t.description, Object.keys(t.params)]));
  assert.deepStrictEqual(own.map((t) => t.name), ['list_commands', 'run_command']);
});

test('every command is classified; run_command is as risky as what it runs', () => {
  assert.deepStrictEqual(COMMANDS.map((c) => c.name).filter((n) => !gov.READ_ONLY.has(n) && !gov.REVERSIBLE.has(n) && !gov.DESTRUCTIVE.has(n)), []);
  assert.strictEqual(gov.classifyTool('run_command', { command: 'get_clashes' }), 'read_only');
  assert.strictEqual(gov.checkAutonomy('run_command', { command: 'delete_model' }).allowed, false);
  assert.strictEqual(gov.checkAutonomy('run_command', { command: 'delete_model', confirmed_by_user: true }).allowed, true);
  assert.strictEqual(gov.checkAutonomy('run_command', { command: 'walk_mode' }).allowed, true);
  // the app checks the same list again
  const inApp = new RegExp(addon.match(/_DESTRUCTIVE = \/(.*)\/;/)[1]);
  for (const c of COMMANDS) assert.strictEqual(inApp.test(c.name), gov.DESTRUCTIVE.has(c.name), c.name);
});

test('open_model offers one model file, once, and nothing else', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-offer-')), ifc = path.join(dir, 'a.ifc');
  fs.writeFileSync(ifc, 'x'); fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  assert.throws(() => headless.offerFile(path.join(dir, 'a.txt'), ''), /Only/);
  assert.throws(() => headless.offerFile(path.join(dir, 'b.ifc'), ''), /No file/);
  const o = headless.offerFile(ifc, 'http://127.0.0.1:1');
  assert.match(o.url, /\/file\/[0-9a-f]{32}$/);
  assert.strictEqual(headless.sendFile('0'.repeat(32), {}), false);
  fs.rmSync(dir, { recursive: true });
});
