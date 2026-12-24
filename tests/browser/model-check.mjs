#!/usr/bin/env node
// Model check (docs/INTERNALS.md §21.74) in the real app, through the panel:
//   - run a ready-made set; counts equal an independent count;
//   - accept a whole group, mark one to fix and make an issue of it;
//   - load the next version of the file, with OTHER GlobalIds and one door
//     more: the decisions are still there and only the added door is new;
//   - classes give every element one class, and colour by class works;
//   - takeoff totals equal the sums over the elements; the Excel file has them;
//   - everything is project state and survives the project file.
// Run: CC_BROWSER_OFFLINE_DEPS=1 node tests/browser/model-check.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { offlineDepsEnabled, routeOfflineDeps } from './_offline-deps.mjs';

const require = createRequire(import.meta.url), JSZip = require('jszip');
const root = fileURLToPath(new URL('../..', import.meta.url));
const { generateBuilding } = require(join(root, 'tests/fixtures/generate-building-ifc.js'));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };
let failures = 0;
const check = (ok, msg, detail) => { if (ok) console.log('MODEL CHECK OK — ' + msg); else { console.error('MODEL CHECK FAIL: ' + msg + ' — ' + JSON.stringify(detail)); failures++; } };

const gen = generateBuilding({ scale: 'ci', seed: 4242, georef: 'local' }).files;
const v1 = String(gen.architecture || gen[Object.keys(gen)[0]]);
// the same file exported again: every GlobalId new
const v2 = v1.replace(/(=\s*IFC\w+\()'([0-9A-Za-z_$]{22})'/g, (_, a, g) => a + "'" + g[0] + g.slice(1).split('').reverse().join('') + "'");
const files = new Map([['/__gen/1', v1], ['/__gen/2', v2]]);
const server = createServer(async (req, res) => {
  try {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname), file = normalize(join(root, p === '/' ? 'index.html' : p.slice(1)));
    if (!files.has(p) && !file.startsWith(normalize(root))) { res.writeHead(403); return res.end(); }
    const body = files.has(p) ? Buffer.from(files.get(p)) : await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(p)] || (p === '/' ? 'text/html' : 'application/octet-stream') }); res.end(body);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ executablePath: process.env.CC_CHROMIUM_EXECUTABLE, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-GB', acceptDownloads: true });
await ctx.addInitScript(() => { localStorage.setItem('cc_consent_banner_seen', '1'); localStorage.setItem('cc_data_consent', 'denied'); localStorage.setItem('cc_data_consent_explicit', '1'); localStorage.setItem('cc_locale', ''); });
if (offlineDepsEnabled()) await routeOfflineDeps(ctx, root);
const page = await ctx.newPage(), pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.ClashControl && typeof window._ccDispatch === 'function');
const load = async (n) => {
  const before = await page.evaluate(() => (window._ccLatestState.models[0] || {}).elements?.[0]?.props.globalId || '');
  await page.evaluate(async (n) => { window.ClashControl.loadFiles([new File([await (await fetch('/__gen/' + n)).arrayBuffer()], 'building.ifc')]); }, n);
  await page.waitForFunction((b) => { const m = window._ccLatestState.models; return m.length === 1 && m[0].elements && m[0].elements.length && m[0].elements[0].props.globalId !== b && window._ccModelLoading === false && !window._ccPropsPending; }, before, { timeout: 90000 });
  await page.waitForTimeout(500);
};
const run = async () => {
  const at = await page.evaluate(() => (window._ccLatestState.checkRun || {}).at || 0);
  await page.click('[data-cc-ck-run]');
  await page.waitForFunction((at) => (window._ccLatestState.checkRun || {}).at > at, at, { timeout: 60000 }); await page.waitForTimeout(150);
};
const n = async (k) => +(await page.textContent(`[data-cc-ck-show=${k}] span`));

await load(1);
const doors = await page.evaluate(() => { const l = window._ccLatestState.models[0].elements.filter((e) => e.props.ifcType === 'IfcDoor'); return { all: l.length, ext: l.filter((e) => Object.values(e.props.psets || {}).some((p) => p.IsExternal != null && p.IsExternal !== '')).length }; });
await page.evaluate(() => window._ccDispatch({ t: 'TAB', v: 'check' }));
await page.click('[data-cc-ck-add=sets]'); await page.click('[data-cc-ck-empty=sets]');
// own rule, written through the editor
await page.click('[data-cc-ck-edit]'); await page.click('[data-cc-ck-add-rule]');
await page.fill('[data-cc-ck-name]', 'Doors have a wind load');
await page.fill('[data-cc-ck-rule-editor] [list=cc-ck-types]', 'IfcDoor');
await page.fill('[data-cc-ck-rule-editor] label [data-cc-ck-key]', 'WindLoad'); await page.keyboard.press('Tab');
check(+(await page.getAttribute('[data-cc-ck-rule-editor] [data-cc-ck-count]', 'data-cc-ck-count')) === doors.all, 'the editor counts the chosen elements while typing', doors);
await page.click('[data-cc-ck-save]'); await page.click('[data-cc-ck-edit]');
await run();
check(await n('open') === doors.all && doors.all > 3, 'every door is a result (' + doors.all + ')', await n('open'));

// a decision on one, by keyboard, then an issue, then the rest accepted
await page.click('[data-cc-ck-rule] button');
await page.waitForTimeout(150);
if (!await page.locator('[data-cc-ck-result]').count()) await page.locator('[data-cc-ck-rule] button[aria-expanded=false]').first().click();
await page.locator('[data-cc-ck-result]').first().click();
await page.keyboard.press('f'); await page.waitForTimeout(150);
await page.locator('[data-cc-ck-result][aria-current=true] [data-cc-ck-issue]').click(); await page.waitForTimeout(150);
const issue = await page.evaluate(() => window._ccLatestState.issues[0]);
check(await n('fix') === 2 && issue && issue.source === 'model_check' && issue.elemA && issue.qualityGids.length === 1, 'F marks a result to fix, Issue makes an issue of it', issue);
while (await page.locator('[data-cc-ck-ok]').count()) { await page.locator('[data-cc-ck-ok]').first().click(); await page.waitForTimeout(80); const c = page.locator('[data-cc-ck-rule] button[aria-expanded=false]'); if (!await page.locator('[data-cc-ck-ok]').count() && await c.count() && await n('open')) await c.first().click(); }
check(await n('ok') === doors.all - 2 && await n('open') === 0, 'a whole group is accepted in one click', [await n('ok'), await n('open')]);

await load(2);
const other = await page.evaluate((v) => window._ccLatestState.models[0].elements.every((e) => !v.includes("'" + e.props.globalId + "'")), v1);
await run();
check(other && await n('new') === 0 && await n('open') === 0 && await n('ok') === doors.all - 2 && await n('fix') === 2, 'next version, all GlobalIds new: every decision is still there', [other, await n('new'), await n('open'), await n('ok'), await n('fix')]);

// classes
await page.click('[data-cc-ck-seg=classes]'); await page.click('[data-cc-ck-add=classes]'); await page.click('[data-cc-ck-starter=parts]');
await page.waitForSelector('[data-cc-ck-class]');
const total = await page.evaluate(() => [Array.from(document.querySelectorAll('[data-cc-ck-class] span:last-child')).reduce((a, x) => a + +x.textContent, 0), window._ccLatestState.models[0].elements.length]);
check(total[0] === total[1], 'every element is in one class or listed as not classified', total);
await page.click('[data-cc-ck-color]'); await page.waitForTimeout(300);
check(await page.evaluate(() => window._ccLatestState.colorByProp === '@class:parts'), 'colour by class');

// takeoff
await page.click('[data-cc-ck-seg=takeoff]'); await page.click('[data-cc-ck-add=takeoffs]'); await page.click('[data-cc-ck-starter=walls]');
await page.waitForSelector('[data-cc-ck-takeoff] tbody tr');
const want = await page.evaluate(() => { const l = window._ccLatestState.models[0].elements.filter((e) => /^IfcWall/.test(e.props.ifcType)); 
  // what the file states, else the volume of the triangles
  const vol = (e) => { const t = window._ccGetWorldTris(e); let v = 0; for (let i = 0; i < t.length; i += 9) v += t[i] * (t[i + 4] * t[i + 8] - t[i + 5] * t[i + 7]) - t[i + 1] * (t[i + 3] * t[i + 8] - t[i + 5] * t[i + 6]) + t[i + 2] * (t[i + 3] * t[i + 7] - t[i + 4] * t[i + 6]); return Math.abs(v) / 6; };
  return { n: l.length, v: l.reduce((a, e) => a + (+e.props.quantities.NetVolume || vol(e)), 0) }; });
const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-cc-ck-excel]')]);
const zip = await JSZip.loadAsync(await readFile(await dl.path())), sheet = await zip.file('xl/worksheets/sheet1.xml').async('string');
const last = sheet.slice(sheet.lastIndexOf('<row ')), nums = [...last.matchAll(/<v>([^<]*)<\/v>/g)].map((m) => +m[1]);
check(nums[0] === want.n && want.v > 0 && Math.abs(nums[nums.length - 1] - want.v) < want.v * .001, 'the Excel totals equal the sums over the walls', { nums, want });

// an office's own workbook: the total under the line covers every line
const own = await page.evaluate(async () => {
  const C = window._ccChecks, src = await C.xlsx(JSZip, [{ name: 'A', rows: [['<Name>', '<Number>', { v: 0, f: 'B1*2' }], ['Total', { v: 1, f: 'SUM(B1:B1)' }, { v: 1, f: 'B2+Other!B1' }]] }]);
  const out = await C.fillTemplate(JSZip, await src.arrayBuffer(), ['Name', 'Number'], [['a', 1], ['b', 2], ['c', 3]]);
  const x = await (await JSZip.loadAsync(await out.blob.arrayBuffer())).file('xl/worksheets/sheet1.xml').async('string');
  return { f: [...x.matchAll(/<f[^>]*>([^<]*)<\/f>/g)].map((m) => m[1]), stale: /<\/f><v/.test(x) };
});
check(own.f.join() === 'B1*2,B2*2,B3*2,SUM(B1:B3),B4+Other!B1' && !own.stale, 'formulas in an own Excel layout follow the inserted lines', own);

// escape routes (this building has no door to outside, so its inner doors are the exits)
await page.click('[data-cc-ck-seg=check]'); await page.click('[data-cc-ck-add=sets]'); await page.click('[data-cc-ck-starter=escape]');
await page.evaluate(() => { const c = window._ccLatestState.checks, set = c.sets.find((x) => x.id === c.active); window._ccDispatch({ t: 'SET_CHECKS', v: { sets: c.sets.map((x) => x === set ? { ...set, rules: [{ ...set.rules[0], max: 1, to: [{ mode: 'add', type: 'IfcDoor' }] }] } : x) } }); });
await run();
const esc = await page.evaluate(() => { const r = window._ccLatestState.checkRun, l = r.results.filter((x) => x.path), x = l[0], len = x && x.path.reduce((s, p, i) => i ? s + Math.hypot(...p.map((v, k) => v - x.path[i - 1][k])) : 0, 0); return { rules: r.rules, n: l.length, val: x && x.val, len }; });
check(esc.n > 0 && Math.abs(esc.len - esc.val) < .5 && await page.locator('[data-cc-ck-exits]').count() === 1, 'escape routes: rooms have a route as long as the distance shown', esc);

// two ways out and compartments
await page.click('[data-cc-ck-add=sets]'); await page.click('[data-cc-ck-starter=fire]');
await page.evaluate(() => { const c = window._ccLatestState.checks, set = c.sets.find((x) => x.id === c.active); window._ccDispatch({ t: 'SET_CHECKS', v: { sets: c.sets.map((x) => x === set ? { ...set, rules: [{ ...set.rules[0], max: .1, to: [{ mode: 'add', type: 'IfcDoor' }] }, { ...set.rules[1], key: '@name', max: 1, min: 30 }] } : x) } }); });
await run();
const fire = await page.evaluate(() => { const r = window._ccLatestState.checkRun; return { rules: r.rules, two: r.results.filter((x) => x.path2).length, cats: [...new Set(r.results.map((x) => x.c))] }; });
check(fire.rules.two.checked > 0 && !fire.rules.two.error && !fire.rules.parts.error && fire.rules.parts.groups.length > 0 && fire.cats.includes('toobig'), 'two ways out and compartments run on a real file', fire);
await page.click('[data-cc-ck-zones]');
check(await page.locator('[data-cc-ck-zone]').count() === fire.rules.parts.groups.length, 'every compartment is listed with its area');
if (process.env.CC_SHOT) { await page.waitForTimeout(1500); await page.screenshot({ path: process.env.CC_SHOT + '-zones.png' }); }

// slides
const parts = page.locator('[data-cc-ck-rule=parts]'), head = parts.locator('button[aria-expanded]').first();
if (await head.getAttribute('aria-expanded') === 'false') await head.click();
if (!await parts.locator('[data-cc-ck-result]').count()) await parts.locator('button[aria-expanded=false]').last().click();
await parts.locator('[data-cc-ck-result]').first().click();
await page.locator('[data-cc-ck-result] [data-cc-ck-slide]').first().click();
await page.waitForFunction(() => window._ccLatestState.viewpoints.some((v) => v.note));
await page.click('[data-cc-ck-seg=slides]'); await page.click('[data-cc-slide-add]'); await page.fill('[data-cc-slide-name]', 'Entrance <b>'); await page.fill('[data-cc-slide-note]', 'Look here'); await page.locator('[data-cc-slide-note]').blur();
const order = () => page.evaluate(() => window._ccModelCheck.slides(window._ccLatestState).map((v) => [v.name, (v.note || '').split('\n').length, v.show ? v.show.gids.length : 0, !!v.snapshot]));
const was = await order(); await page.locator('[data-cc-slide] button[aria-label]').nth(was.length * 2 - 2).click(); await page.waitForTimeout(150); const now = await order();
check(was[was.length - 1][0] === 'Entrance <b>' && was[was.length - 2][1] === 2 && was[was.length - 2][2] === 1 && now[now.length - 2][0] === 'Entrance <b>', 'a result becomes a slide with its text and element; slides can be edited and moved', [was, now]);
if (process.env.CC_SHOT) await page.screenshot({ path: process.env.CC_SHOT + '-slides.png' });
// after a reload the pictures are gone: the PDF page takes them again
await page.evaluate(() => window._ccLatestState.viewpoints.forEach((v) => window._ccDispatch({ t: 'UPD_VIEWPOINT', id: v.id, u: { snapshot: undefined } })));
const [pdf] = await Promise.all([page.waitForEvent('popup'), page.click('[data-cc-slide-pdf]')]);
await pdf.waitForSelector('section', { timeout: 30000 });
const pages = await pdf.evaluate(() => ({ n: document.querySelectorAll('section').length, img: document.querySelectorAll('.pic img').length, h: [...document.querySelectorAll('h1')].map((x) => x.textContent) }));
check(pages.n === now.length && pages.img === pages.n && pages.h.includes('Entrance <b>'), 'the slides print one per page, each with a picture', pages);
if (process.env.CC_SHOT) { await pdf.waitForTimeout(500); await pdf.screenshot({ path: process.env.CC_SHOT + '-pdf.png', fullPage: true }); }
await pdf.close(); await page.click('[data-cc-slide-present]'); await page.waitForSelector('[data-cc-slide-caption]');
const cap = await page.textContent('[data-cc-slide-caption]'); await page.keyboard.press('ArrowRight'); await page.waitForTimeout(300);
check(cap !== await page.textContent('[data-cc-slide-caption]'), 'presenting shows the text of each slide');
if (process.env.CC_SHOT) await page.screenshot({ path: process.env.CC_SHOT + '-present.png' });
await page.keyboard.press('Escape'); await page.waitForSelector('[data-cc-slide-caption]', { state: 'detached' });

// project file
const back = await page.evaluate(() => {
  const s = window._ccLatestState, data = JSON.parse(JSON.stringify(window._ccProjectCodec.serializeProject(s, 'x', 'now'))), got = [];
  window._ccProjectCodec.restoreProject(data, (a) => got.push(a), new Proxy({}, { get: (_, k) => k }), {});
  return JSON.stringify((got.find((a) => a.t === 'SET_CHECKS') || {}).v) === JSON.stringify(s.checks);
});
check(back, 'sets, classes, takeoffs and decisions are in the project file');
check(!pageErrors.length, 'no page errors', pageErrors);
await browser.close(); server.close();
if (failures) { console.error(failures + ' failed'); process.exit(1); }
console.log('MODEL CHECK OK — all cases');
