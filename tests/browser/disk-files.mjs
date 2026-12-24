// Big IFC files are read from the user's disk, without a copy in the browser
// (docs/INTERNALS.md §21.73). The files live in the browser's own private file
// system, whose handles behave like picked ones; the size is faked to 300 MB.
//
// Run: CC_BROWSER_OFFLINE_DEPS=1 CC_CHROMIUM_EXECUTABLE=<path> node tests/browser/disk-files.mjs
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { offlineDepsEnabled, routeOfflineDeps } from './_offline-deps.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const { generateBuilding } = createRequire(import.meta.url)('../fixtures/generate-building-ifc.js');
const files = generateBuilding({ scale: 'ci' }).files;
const [ifc, ifc2] = [files.structure, files.mep].map(String);
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };
let failures = 0;
function check(cond, msg, detail) { if (cond) console.log('DISK OK — ' + msg); else { failures++; console.error('DISK FAIL: ' + msg + ' :: ' + JSON.stringify(detail)); } }

const server = createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  try {
    const body = await readFile(join(root, p === '/' ? 'index.html' : normalize(p)));
    res.writeHead(200, { 'content-type': MIME[extname(p)] || (p === '/' ? 'text/html' : 'application/octet-stream') }); res.end(body);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ headless: true, executablePath: process.env.CC_CHROMIUM_EXECUTABLE || undefined, args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });

async function open(noApi) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, serviceWorkers: 'block' });
  if (offlineDepsEnabled()) await routeOfflineDeps(ctx, root);
  await ctx.addInitScript((off) => {
    window.__toasts = [];
    new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => { if (n.classList && n.classList.contains('cc-toast')) window.__toasts.push(n.textContent); }))).observe(document, { childList: true, subtree: true });
    if (off) { delete window.showOpenFilePicker; return; }
    // the test decides whether the browser still has permission
    FileSystemHandle.prototype.queryPermission = async () => (localStorage.__perm === 'ask' ? 'prompt' : 'granted');
    FileSystemHandle.prototype.requestPermission = async () => { if (!window.__clicked) throw new DOMException('no click', 'SecurityError'); localStorage.__perm = ''; return 'granted'; };
    addEventListener('click', (e) => { if (e.isTrusted) window.__clicked = true; }, true); // evaluate() counts as user activation, so track real clicks
    const get = FileSystemFileHandle.prototype.getFile;
    FileSystemFileHandle.prototype.getFile = async function () {
      const f = await get.call(this);
      if (this.name.startsWith('big')) Object.defineProperty(f, 'size', { value: 300 * 1048576 });
      return f;
    };
    window.showOpenFilePicker = async () => { const d = await navigator.storage.getDirectory(); return Promise.all(window.__pick.map((n) => d.getFileHandle(n))); };
  }, noApi);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => check(false, 'page error', String(e)));
  return page;
}
const boot = async (page) => {
  await page.goto('http://127.0.0.1:' + server.address().port + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window._ccLatestState && window._ccOpenIFC && window._ccLoadFiles, null, { timeout: 30000 });
};
const loaded = (page, n) => page.waitForFunction((n) => window._ccLatestState.models.length === n && window._ccLatestState.models.every((m) => m.elements.length) && !window._ccModelLoading, n, { timeout: 15000 });
const record = (page, name) => page.evaluate(async (name) => {
  const db = await new Promise((r) => { const q = indexedDB.open('ClashControlFiles'); q.onsuccess = () => r(q.result); });
  for (let i = 0; i < 100; i++) {
    const all = await new Promise((r) => { const q = db.transaction('ifcFiles').objectStore('ifcFiles').getAll(); q.onsuccess = () => r(q.result); });
    const f = all.find((x) => x.name === name);
    if (f) { const h = f.handle; return { id: f.id, copy: f.buffer ? f.buffer.constructor.name : null, handle: h ? h.kind : null, bytes: f.bytes }; }
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}, name);
const clearCache = (page) => page.evaluate(async () => {
  await new Promise((r) => setTimeout(r, 1500)); // let the cache write land first
  const db = await new Promise((r) => { const q = indexedDB.open('ClashControlFiles'); q.onsuccess = () => r(q.result); });
  await new Promise((r) => { const t = db.transaction('geoCache', 'readwrite'); t.objectStore('geoCache').clear(); t.oncomplete = r; });
});
const write = (page, name, text) => page.evaluate(async ([name, text]) => {
  const w = await (await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true })).createWritable();
  await w.write(text); await w.close();
}, [name, text]);

async function withApi() {
  const page = await open(false);
  await boot(page);
  await write(page, 'big.ifc', ifc); await write(page, 'small.ifc', ifc2);
  await page.evaluate(() => { window.__pick = ['big.ifc', 'small.ifc']; window._ccOpenIFC(); });
  await loaded(page, 2);
  const big = await record(page, 'big.ifc'), small = await record(page, 'small.ifc');
  check(big && big.handle === 'file' && !big.copy && big.bytes < 5000, 'a big file is stored as its place on disk, no copy', big);
  check(small && small.copy && !small.handle, 'a small file is copied as before', small);
  const n = await page.evaluate(() => window._ccLatestState.models.find((m) => m.name === 'big').elements.length);

  // next visit, no permission yet: the geometry cache is enough
  await page.evaluate(() => new Promise((r) => setTimeout(r, 1500)));
  await page.evaluate(() => { localStorage.__perm = 'ask'; });
  await boot(page); await loaded(page, 2);
  check(true, 'the next visit opens the project without asking for the file');

  // no cache and no permission: one click brings it back
  await clearCache(page); await boot(page);
  await page.waitForFunction(() => (window._ccLatestState.parkedModels || []).length === 1 && window._ccLatestState.models.length === 1 && !window._ccModelLoading, null, { timeout: 15000 })
    .catch(async (e) => { throw new Error(e.message + JSON.stringify(await page.evaluate(() => ({ m: window._ccLatestState.models.map((x) => x.name), p: window._ccLatestState.parkedModels, l: window._ccModelLoading, t: window.__toasts, perm: localStorage.__perm })))); });
  check((await page.evaluate(() => window.__toasts)).some((t) => /Restore/.test(t)), 'without permission the model is listed with Restore and the user is told');
  await page.evaluate(() => window._ccOpenModelsPanel());
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await loaded(page, 2);
  const back = await page.evaluate(() => { const m = window._ccLatestState.models.find((m) => m.name === 'big'); return { id: m.id, n: m.elements.length, disc: m.discipline, color: m.color }; });
  check(back.id === big.id && back.n === n && back.disc && back.color, 'one click on Restore reads it again: same model, same elements', back);

  // changed on disk, then gone
  await clearCache(page); await write(page, 'big.ifc', ifc + '\n'); await boot(page); await loaded(page, 2);
  check((await page.evaluate(() => window.__toasts)).some((t) => /has changed on your computer/.test(t)), 'a file that changed on disk is announced');
  await clearCache(page); await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('big.ifc')); await boot(page);
  await page.waitForFunction(() => window.__toasts.some((t) => /no longer in its old place/.test(t)), null, { timeout: 15000 }).then(() => check(true, 'a moved file gives a clear message'), async () => check(false, 'a moved file gives a clear message', await page.evaluate(() => window.__toasts)));
}
async function withoutApi() {
  const page = await open(true);
  await boot(page);
  await page.evaluate((t) => { const f = new File([t], 'big.ifc'); Object.defineProperty(f, 'size', { value: 300 * 1048576 }); window._ccLoadFiles([f]); }, ifc);
  await loaded(page, 1);
  const r = await record(page, 'big.ifc');
  check(r && r.copy && !r.handle, 'a browser without disk access keeps a copy', r);
  check((await page.evaluate(() => window.__toasts)).some((t) => /Chrome or Edge/.test(t)), 'and is pointed to Chrome or Edge');
  await page.evaluate(() => window._ccDispatch({ t: 'SETTINGS', v: true }));
  const row = page.getByText('Open ClashControl in Chrome or Edge on a computer');
  await row.waitFor({ timeout: 5000 }).then(() => check(true, 'Settings says so too'), () => check(false, 'Settings says so too'));
  if (process.env.CC_SHOT) { await row.scrollIntoViewIfNeeded(); await page.screenshot({ path: process.env.CC_SHOT + '-disk.png' }); }
}
const res = await Promise.allSettled([withApi(), withoutApi()]);
res.forEach((r) => { if (r.status === 'rejected') check(false, 'run', String(r.reason)); });
await browser.close(); server.close();
if (failures) { console.error(failures + ' failure(s)'); process.exit(1); }
console.log('DISK PASS');
process.exit(0);
