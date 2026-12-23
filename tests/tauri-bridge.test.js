'use strict';
// addons/tauri-bridge.js (the native clash engine, desktop app or
// ClashControlEngine) against tests/_native-host.js: the real request format on
// top of the committed WASM Engine, the same Rust code. Proves: inert in a plain
// browser; nothing is published before every self-check value matched; records
// equal the JavaScript reference; shapes stay in the engine and leave with their
// element; any error or unknown shape falls back to the main thread.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const nodeThreads = require('node:worker_threads');
const { pathToFileURL } = require('node:url');
const nativeHost = require('./_native-host.js');

const REPO = path.join(__dirname, '..'), PKG = path.join(REPO, 'addons', 'wasm-engine-pkg');
const ADDON = fs.readFileSync(path.join(REPO, 'addons', 'tauri-bridge.js'), 'utf8');
const quiet = { log() {}, warn() {} };

// The page's Worker on top of worker_threads, enough for the reference worker.
let workerCode = '';
class PageWorker {
  constructor() {
    this.w = new nodeThreads.Worker("const {parentPort}=require('worker_threads');const self=globalThis;self.postMessage=(m)=>parentPort.postMessage(m);parentPort.on('message',(d)=>self.onmessage({data:d}));" + workerCode, { eval: true });
    this.w.on('message', (data) => this.onmessage({ data }));
    this.w.on('error', (e) => this.onerror(e));
  }
  postMessage(m) { this.w.postMessage(m); }
  terminate() { this.w.terminate(); }
}
const html = fs.readFileSync(path.join(REPO, 'index.html'), 'utf8');
const win0 = { _ccSafetyMigrations: null };
new Function('window', '_DETECT_CHUNK_SIZE', '_getWorldTris', '_getBVH', '_bvhLRU', '_ccFrameBox', 'Worker', 'Blob', 'URL',
  html.slice(html.indexOf('var _ttIvalA = new Float64Array(8)'), html.indexOf('function _flushGeoCache(models)')))(
  win0, 80, () => [], () => null, new Map(), (e) => e.box, PageWorker, class { constructor(p) { workerCode = p[0]; } }, { createObjectURL: () => '', revokeObjectURL() {} });
const ref = win0._ccJsMeshIntersectRef;

async function engine() {
  const mod = await import(pathToFileURL(path.join(PKG, 'clashcontrol_engine.js')).href);
  await mod.default({ module_or_path: fs.readFileSync(path.join(PKG, 'clashcontrol_engine_bg.wasm')) });
  return new mod.Engine();
}
async function boot(invoke, reference = ref) {
  const events = [], win = { __TAURI_INTERNALS__: invoke && { invoke }, _ccDispatch: (a) => events.push(a.u), _ccJsMeshIntersectRef: reference, addEventListener() {} };
  new Function('window', 'console', ADDON)(win, quiet);
  if (invoke) for (let i = 0; i < 400 && !events.some((u) => u.active || u.failed); i++) await new Promise((r) => setTimeout(r, 25));
  return { win, events };
}
function box(x0, x1, y0, y1, z0, z1) {
  const v = [[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]];
  const tris = new Float32Array([0,2,1, 0,3,2, 4,5,6, 4,6,7, 0,1,5, 0,5,4, 2,3,7, 2,7,6, 1,2,6, 1,6,5, 0,4,7, 0,7,3].flatMap((i) => v[i]));
  return { tris, box: { min: { x: x0, y: y0, z: z0 }, max: { x: x1, y: y1, z: z1 } } };
}
const ctx = { getWorldTris: (e) => e.tris, getBox: (e) => e.box, seedSq: ref.seedSq(0.05) };
const flat = (e) => { const b = e.box, f = [b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z]; return { tris: e.tris, boxes: f.concat(f) }; };

test('plain browser: nothing published or registered until a host is attached', async () => {
  const { win, events } = await boot(null);
  assert.strictEqual(win._ccNativeNarrow, undefined);
  assert.strictEqual(events.length, 0);
  const host = nativeHost(await engine());
  assert.strictEqual(await win._ccNativeBridge.attach(host), true);
  assert.ok(win._ccNativeNarrow);
  win._ccNativeBridge.detach();
  assert.strictEqual(win._ccNativeNarrow, undefined);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepStrictEqual(host.calls.pop(), { reset: 1, drops: 0, adds: 0, pairs: 0 }, 'the engine forgets the shapes');
});

test('records equal the JavaScript reference; a shape is sent once, and dropped when it changed', async () => {
  const host = nativeHost(await engine()), { win } = await boot(host);
  assert.ok(win._ccNativeNarrow, 'self-check passed');
  const els = [box(0, 4, 0, 0.3, 0, 3), box(1, 1.2, -1, 1, 1, 1.2), box(0, 4, 0.33, 0.6, 0, 3), box(0.1, 0.2, 0.1, 0.2, 1, 2)];
  const cidx = [7, 8, 9], eA = [els[0], els[0], els[0]], eB = [els[1], els[2], els[3]], fl = [7, 7, 7], sd = [ref.seedSq(0.05), ref.seedSq(0.05), ref.seedSq(0.01)];
  const want = await ref.records(els.map(flat), [0, 1, 0, 2, 0, 3], fl, sd);
  const pool = win._ccNativeNarrow.createPool(ctx);
  const add = () => pool.addWindow([{ cidx, eA, eB, fl, sd }]).promise;
  await add();
  cidx.forEach((c, i) => assert.deepStrictEqual(Array.from(pool.results.get(c)), Array.from(want.subarray(17 * i, 17 * i + 17)), 'pair ' + i));
  assert.strictEqual(host.calls.at(-1).adds, 4);
  await add();
  assert.strictEqual(host.calls.at(-1).adds, 0, 'nothing sent twice');
  els[1].box = box(1, 1.2, -1, 1, 1, 1.3).box; // same triangles, other box
  await add();
  assert.deepStrictEqual([host.calls.at(-1).adds, host.calls.at(-1).drops], [1, 1]);
  assert.strictEqual(pool.stats.pairsDone, 9);
});

test('nothing is published for another version, a value that is slightly off, or without a reference', async () => {
  const eng = await engine();
  for (const wrong of [0, 1, 4, 5, 6, 12, 13, 14]) {
    const host = nativeHost(eng);
    const { win } = await boot(async (cmd, b) => {
      const r = await host(cmd, b);
      if (cmd === 'narrow') { const f = new Float64Array(r), i = f.findIndex((v, k) => k % 17 === wrong && v && Number.isFinite(v)); f[i] *= 1 + 1e-15 * 2; }
      return r;
    });
    assert.strictEqual(win._ccNativeNarrow, undefined, 'record field ' + wrong);
  }
  const { win, events } = await boot(async () => ({ api: 1, threads: 4 }));
  assert.ok(!win._ccNativeNarrow && events.at(-1).failed);
  const now = Date.now; let skew = 0; Date.now = () => now() + skew;
  setTimeout(() => { skew = 20000; }, 60);
  try { assert.strictEqual((await boot(nativeHost(eng), null)).win._ccNativeNarrow, undefined); } finally { Date.now = now; }
});

test('an error or an answer of the wrong length ends the pool and the engine is no longer used; the core never hangs', async () => {
  const eng = await engine();
  for (const bad of [() => { throw new Error('gone'); }, () => new ArrayBuffer(8)]) {
    const host = nativeHost(eng); let broken = false;
    const { win } = await boot(async (cmd, b) => (broken ? bad() : host(cmd, b)));
    const pool = win._ccNativeNarrow.createPool(ctx), spec = [{ cidx: [0], eA: [box(0, 1, 0, 1, 0, 1)], eB: [box(0.5, 2, 0.5, 2, 0.5, 2)], fl: [5] }];
    broken = true;
    await Promise.all([pool.addWindow(spec).promise, pool.addWindow(spec).promise]);
    assert.ok(pool.dead && pool.failed && pool.results.size === 0);
    assert.strictEqual(win._ccNativeNarrow, undefined);
    await pool.addWindow(spec).promise; // a later window still resolves
  }
});

test('an engine that lost the shapes gives no records, and gets the shapes again', async () => {
  const eng = await engine(), { win } = await boot(nativeHost(eng));
  const pool = win._ccNativeNarrow.createPool(ctx), a = box(0, 1, 0, 1, 0, 1), b = box(0.5, 2, 0.5, 2, 0.5, 2);
  const add = (c) => pool.addWindow([{ cidx: [c], eA: [a], eB: [b], fl: [5] }]).promise;
  await add(0);
  eng.clear();
  await add(1);
  assert.ok(pool.results.has(0) && !pool.results.has(1) && !pool.dead, 'unknown is not "no clash"');
  await add(2);
  assert.deepStrictEqual(pool.results.get(2), pool.results.get(0));
});
