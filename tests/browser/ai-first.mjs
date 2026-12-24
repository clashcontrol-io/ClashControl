// ClashControl as an MCP server without a window (docs/INTERNALS.md §21.71).
//
// Part 1, over the real chain: MCP client (stdio) -> mcp-server.js --headless ->
// smart-bridge-server.js -> invisible browser -> app. Opens two IFC files by
// path, runs the check, selects, measures, walks, looks, presses a button,
// exports a BCF file; deleting and opening other files is refused.
// Part 2, in a window: the "Connect your own AI" card and button, the chat once
// an AI is connected, the offline commands, ClashControl.tools without a bridge.
//
// Run: CC_BROWSER_OFFLINE_DEPS=1 CC_CHROMIUM_EXECUTABLE=<path> node tests/browser/ai-first.mjs
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, readdir, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { offlineDepsEnabled } from './_offline-deps.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml' };
const offline = offlineDepsEnabled();
let failures = 0;
function check(cond, msg, detail) { if (cond) console.log('AI-FIRST OK — ' + msg); else { failures++; console.error('AI-FIRST FAIL: ' + msg + ' :: ' + JSON.stringify(detail)); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The headless browser cannot be intercepted, so offline the server itself
// points the CDN addresses at the local node_modules mirror.
const CDN = [
  ['https://cdnjs.cloudflare.com/ajax/libs/react/18.2.0/umd/', 'react/umd/'], ['https://cdnjs.cloudflare.com/ajax/libs/react-dom/18.2.0/umd/', 'react-dom/umd/'],
  ['https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/', 'jszip/dist/'], ['https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/', 'pdfjs-dist/build/'],
  ['https://cdn.jsdelivr.net/npm/three@0.180.0/', 'three/'], ['https://cdn.jsdelivr.net/npm/web-ifc@0.0.77/', 'web-ifc/']
];
const server = createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname, rel = p === '/' ? 'index.html' : normalize(p).replace(/^\/+/, '');
  try {
    let body = await readFile(rel.startsWith('__cdn/') ? join(root, 'node_modules', rel.slice(6)) : join(root, rel));
    if (offline && /^(index\.html|cc-runtime\.js)$/.test(rel)) {
      body = body.toString('utf8');
      for (const [from, to] of CDN) body = body.replaceAll(from, origin + '/__cdn/' + to);
    }
    res.writeHead(200, { 'content-type': MIME[extname(rel)] || 'application/octet-stream', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, 'localhost', r));
const origin = 'http://localhost:' + server.address().port;
const home = await mkdtemp(join(tmpdir(), 'cc-ai-')), out = join(home, 'out');
await mkdir(out);

// ── Part 1 ──
const mcp = spawn(process.execPath, [join(root, 'mcp-server.js'), '--mcp', '--headless'], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env, HOME: home, USERPROFILE: home, CLASHCONTROL_APP_URL: origin + '/', CLASHCONTROL_EXPORT_DIR: out, CLASHCONTROL_BROWSER: process.env.CC_CHROMIUM_EXECUTABLE || chromium.executablePath(), NO_PROXY: '*', no_proxy: '*' }
});
let buf = '', seq = 0; const waiting = new Map();
mcp.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m.result || m.error); waiting.delete(m.id); } });
const rpc = (method, params) => new Promise((r) => { const id = ++seq; waiting.set(id, r); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
async function run(command, args, more) {
  const r = await rpc('tools/call', { name: 'run_command', arguments: { command, args, ...more } }), c = r.content[0];
  if (c.type === 'image') return c;
  try { return JSON.parse(c.text); } catch { return c.text; }
}
try {
  await rpc('initialize', {});
  let st = null;
  for (let i = 0; i < 90 && !(st && st.models); i++) { st = await run('get_status'); if (!st.models) await sleep(1000); }
  check(st && st.models, 'the app runs without a window and answers', st);
  const tools = (await rpc('tools/list', {})).tools.map((t) => t.name);
  check(tools.join() === 'list_commands,run_command', 'an AI connects to two entries', tools);

  const found = JSON.parse((await rpc('tools/call', { name: 'list_commands', arguments: { query: 'measure' } })).content[0].text);
  check(found.commands.some((c) => c.command === 'measure' && c.args), 'list_commands finds measuring, with its arguments', found.commands.map((c) => c.command));
  const all = JSON.parse((await rpc('tools/call', { name: 'list_commands', arguments: {} })).content[0].text).commands;
  check(all.length > 100, 'one list with every command (' + all.length + ')');

  for (const f of ['office-architecture.ifc', 'office-mep.ifc']) {
    const o = await run('open_model', { path: join(root, 'tests/fixtures', f) });
    check(o.elements > 0, 'opened ' + f + ' from disk', o);
  }
  check(/Only \.ifc/.test(JSON.stringify(await run('open_model', { path: '/etc/passwd' }))), 'other files are refused');

  await run('run_detection', { hard: true });
  for (let i = 0; i < 60; i++) { st = await run('get_status'); if (st.clashCount) break; await sleep(500); }
  check(st.clashCount > 0, 'the clash check ran (' + st.clashCount + ' clashes)', st);

  check((await run('set_render_style', { style: 'xray' })) && (await run('get_app_state', { path: 'prefs.renderStyle' })) === 'xray', 'set_render_style changes the style');
  await run('set_render_style', { style: 'shaded' });
  await run('sort_clashes', { sortBy: 'severity' });
  check(/severity_desc/.test(JSON.stringify(await run('get_app_state', { path: 'clashSortBy' }))), 'sort_clashes sorts');
  await run('fly_to_clash', { clashIndex: 0 });
  check(!!(await run('get_app_state', { path: 'activeId' })), 'fly_to_clash opens the clash');
  await sleep(1500);

  const pic = await run('look');
  check(pic.type === 'image' && pic.data.length > 5000, 'look returns a picture', { type: pic.type });

  await run('press_key', { code: 'Escape' }); await run('zoom_to_bounds'); await sleep(1200);
  const sel = await run('mouse_in_view', { x: 0.5, y: 0.5 });
  check(sel.selected, 'a click in the view selects an element', sel);
  await run('measure', { mode: 'length' }); await sleep(300);
  await run('mouse_in_view', { x: 0.45, y: 0.5 });
  const ms = await run('mouse_in_view', { x: 0.55, y: 0.5 });
  check(ms.lastMeasurement && ms.lastMeasurement.type === 'length', 'two clicks measure a distance', ms);
  await run('measure', { mode: 'stop' });

  await run('walk_mode', { enabled: true }); await sleep(800);
  const a = await run('press_key', { code: 'KeyW', ms: 100 }), b = await run('press_key', { code: 'KeyW', ms: 1000 });
  const moved = Math.hypot(...a.camera.position.map((v, i) => v - b.camera.position[i]));
  check(b.walking && moved > 0.2, 'holding W walks (' + moved.toFixed(2) + ' m)', b);
  await run('walk_mode', { enabled: false });

  // model check: written, run and decided on by the AI
  const saved = await run('save_model_check', { kind: 'sets', item: { id: 'ai', name: 'AI set', rules: [{ id: 'w', name: 'Walls have a wind load', kind: 'value', key: 'WindLoad', op: 'set', on: [{ mode: 'add', type: 'IfcWall' }] }] } });
  const mc = await run('run_model_check', { set: 'ai', limit: 3 });
  check(saved.saved === 'ai' && mc.matching > 0 && mc.results.length && /WindLoad/.test(mc.results[0].text), 'an AI writes a rule and runs it (' + mc.matching + ' results)', [saved, mc]);
  await run('decide_model_check', { keys: [mc.results[0].key], decision: 'accept', note: 'by agreement' });
  check((await run('run_model_check', { set: 'ai' })).counts.ok === 1, 'and its decision is still there in the next run');
  check(/number/.test(JSON.stringify(await run('save_model_check', { kind: 'sets', item: { name: 'x', rules: [{ kind: 'value', key: 'a', op: 'gte', val: 'b' }] } }))), 'a rule that cannot run is refused with the reason');
  const to = await run('takeoff', { filter: 'IfcWall', columns: ['@storey', '#count', '#volume'] });
  check(to.elements > 0 && to.totals[to.totals.length - 1] > 0, 'takeoff gives quantities (' + to.elements + ' walls)', to);

  await run('navigate_tab', { tab: 'models' }); await sleep(400);
  const ctl = await run('list_controls', {});
  check(ctl.total > 10 && ctl.controls.every((c) => c.id && c.label), 'list_controls lists what is on screen (' + ctl.total + ')');
  const walk = (await run('list_controls', { query: 'walk' })).controls.find((c) => c.label === 'Walk');
  const used = walk && await run('use_control', { id: walk.id });
  check(used && used.done && (await run('get_app_state', { path: 'walkPlacing' })) === true, 'use_control presses a button', used || ctl.controls.map((c) => c.label));
  await run('walk_mode', { enabled: false });

  const del = await run('delete_model', { name: 'mep' });
  check(/confirm/.test(JSON.stringify(del)) && (await run('get_status')).modelCount === 2, 'deleting asks first', del);
  await run('delete_model', { name: 'mep' }, { confirmed_by_user: true });
  check((await run('get_status')).modelCount === 1, 'and works after the user agreed');

  // leaving walk mode left hundreds of frames to draw, and an export waited for each of them
  const t0 = Date.now(), exp = await run('export_bcf', {}), took = Date.now() - t0;
  check(took < 4000, 'the export is ready when the command answers (' + took + ' ms)');
  let files = [];
  for (let i = 0; i < 60 && !files.some((f) => /\.bcf$/.test(f)); i++) { await sleep(300); files = await readdir(out); }
  check(files.some((f) => /\.bcf(zip)?$/.test(f)), 'the export lands in the folder', [exp, files, await run('get_status')]);
} catch (e) { check(false, 'headless run', String(e.stack)); }
mcp.stdin.end(); mcp.kill();

// ── Part 2 ──
const browser = await chromium.launch(process.env.CC_CHROMIUM_EXECUTABLE ? { executablePath: process.env.CC_CHROMIUM_EXECUTABLE } : {});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await page.addInitScript(() => { try { localStorage.setItem('cc_tour_done', '1'); } catch {} });
  await page.goto(origin + '/?nosw=1');
  await page.waitForSelector('[data-cc-ai-landing]', { timeout: 40000 });
  check(true, 'the start screen offers it');
  await page.setInputFiles('input[type=file]', join(root, 'tests/fixtures/smoke-clash.ifc'));
  await page.waitForSelector('[data-cc-ai-button]', { timeout: 40000 });
  check((await page.textContent('[data-cc-ai-button]')).trim() === 'Connect AI', 'the toolbar has a Connect AI button');
  await page.evaluate(() => document.querySelector('[data-cc-ai-button]').click());
  await page.waitForSelector('[data-cc-ai-connect-btn]');
  check(await page.locator('.cc-ai-panel textarea').count() === 0, 'no dead chat box without an AI');
  if (process.env.CC_SHOT) await page.screenshot({ path: process.env.CC_SHOT + '-connect.png' });

  const viaApi = await page.evaluate(async () => {
    const t = window.ClashControl.tools;
    return [(await t.list()).length, await t.call('run_command', { command: 'set_theme', args: { theme: 'dark' } }), await new Promise((r) => setTimeout(r, 300)) || window._ccLatestState.prefs.theme];
  });
  check(viaApi[0] === 2 && viaApi[2] === 'dark', 'ClashControl.tools works without a bridge', viaApi);
  if (process.env.CC_SHOT) { await sleep(400); await page.screenshot({ path: process.env.CC_SHOT + '-dark.png' }); }

  await page.evaluate(() => window.dispatchEvent(new CustomEvent('cc-nl-submit', { detail: 'light mode' })));
  await page.waitForFunction(() => window._ccLatestState.prefs.theme === 'light', null, { timeout: 5000 });
  check(true, 'fixed commands still work without an AI');

  // an AI behind the bridge (stubbed): the chat opens and answers
  await page.evaluate(() => {
    window._ccActivateAddon('smart-bridge');
    window._ccSmartBridgeFetch = (path, init) => Promise.resolve(new Response(JSON.stringify(path === '/chat' ? { response: 'Echo: ' + JSON.parse(init.body).message } : { ok: true })));
    window._ccDispatch({ t: 'UPD_SMART_BRIDGE', u: { connected: true, llmConfig: { model: 'test-model' } } });
  });
  await page.waitForSelector('.cc-ai-panel textarea');
  await page.fill('.cc-ai-panel textarea', 'hello');
  await page.press('.cc-ai-panel textarea', 'Enter');
  await page.waitForFunction(() => /Echo: hello/.test(document.querySelector('.cc-ai-panel').textContent), null, { timeout: 5000 });
  check((await page.textContent('[data-cc-ai-button]')).trim() === 'Ask AI', 'connected: the chat answers, the button says Ask AI');
  if (process.env.CC_SHOT) await page.screenshot({ path: process.env.CC_SHOT + '-chat.png' });
} catch (e) { check(false, 'window part', String(e.stack)); }
await browser.close(); server.close();
await rm(home, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
console.log(failures ? failures + ' failure(s)' : 'AI-FIRST: all passed');
process.exit(failures ? 1 : 0);
