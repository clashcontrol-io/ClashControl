'use strict';
// Model check engine (addons/checks.js, docs/INTERNALS.md §21.74). Shapes are
// boxes, so every expected number below can be worked out by hand.
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../addons/checks.js');

// Closed box (12 triangles), optionally turned around the vertical axis.
function boxTris([x0, y0, z0, x1, y1, z1], deg = 0) {
  const p = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  const q = p.map(([x, y, z]) => [x * c + z * s, y, -x * s + z * c]);
  const f = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [3, 6, 2], [3, 7, 6], [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5]];
  return new Float32Array(f.flatMap((t) => t.flatMap((i) => q[i])));
}
let id = 0;
function el(ifcType, box, props = {}, deg = 0) {
  const t = box ? boxTris(box, deg) : null, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  if (t) t.forEach((v, i) => { lo[i % 3] = Math.min(lo[i % 3], v); hi[i % 3] = Math.max(hi[i % 3], v); });
  id++;
  return { expressId: id, _t: t, box: t ? { min: { x: lo[0], y: lo[1], z: lo[2] }, max: { x: hi[0], y: hi[1], z: hi[2] } } : null,
    props: { ifcType, globalId: 'G' + id, name: ifcType + id, storey: 'Ground', quantities: {}, psets: {}, ...props } };
}
const model = (elements, over = {}) => ({ id: 'm1', name: 'Model A', elements, stats: { unitScale: 1000, units: { l: .001, a: 1, v: 1, q: { NetArea: 'a', NetVolume: 'v', Length: 'l', Oppervlakte: 'a' } } }, ...over });
// distance between boxes = distance between their triangles for these shapes
const geo = {
  tris: (e) => e._t, origin: () => [0, 0, 0],
  dist: (a, b, max) => { const g = ['x', 'y', 'z'].map((k) => Math.max(0, a.box.min[k] - b.box.max[k], b.box.min[k] - a.box.max[k])), d = Math.hypot(...g); return d <= max ? d : Infinity; }
};
const env = (over = {}) => ({ geo, classes: [], storeys: () => [{ name: 'Ground', y: 0 }, { name: 'First', y: 3 }], ...over });
const run = (els, rule, e) => C.run(Array.isArray(els) ? [model(els)] : [els], { id: 's', rules: [{ id: 'r', name: 'r', on: [], ...rule }] }, e || env());
const type = (t, more = []) => [{ mode: 'add', type: t }, ...more];

test('numbers: units, decimal comma, thousands', () => {
  const cases = [['120 mm', .12], ['2,5 m', 2.5], ['1.200,50', 1200.5], ['1,200.50', 1200.5], ['0.9', .9], ['60', 60], ['12 m²', 12], ['EI60', null], ['', null], ['1.200.000', 1200000]];
  for (const [t, n] of cases) assert.equal(C.num(t), n, t);
});

test('a filter reads top to bottom: add, keep only, take out', () => {
  const w1 = el('IfcWall', null, { psets: { P: { FireRating: '60' } } }), w2 = el('IfcWall', null, {}), s = el('IfcSlab', null, {}), d = el('IfcDoor', null, { psets: { P: { FireRating: '30' } } });
  const ctx = C.context([model([w1, w2, s, d])], env());
  const ids = (f) => C.select(ctx, f).map((i) => i.el);
  assert.deepEqual(ids(type('IfcWall')), [w1, w2]);
  assert.deepEqual(ids([{ mode: 'add', type: 'IfcWall' }, { mode: 'add', type: 'IfcDoor' }, { mode: 'and', key: 'P.FireRating', op: 'set' }]), [w1, d]);
  assert.deepEqual(ids([{ mode: 'not', type: 'IfcW*' }]), [s, d]);
  assert.deepEqual(ids(type('IfcWall;IfcSlab', [{ mode: 'not', key: 'fireratinG', op: 'gte', val: '60' }])), [w2, s]);
  assert.deepEqual(ids([]), [w1, w2, s, d]);
});

test('wildcards cannot run away and match whole texts', () => {
  const e = el('IfcWall', null, { name: 'a'.repeat(5000) });
  const ctx = C.context([model([e])], env()), t0 = Date.now();
  assert.equal(C.select(ctx, [{ key: '@name', op: 'is', val: '*a*a*a*a*a*a*a*b' }]).length, 0);
  assert.ok(Date.now() - t0 < 500);
  assert.equal(C.select(ctx, [{ key: '@type', op: 'is', val: 'ifcw?ll' }]).length, 1);
  assert.equal(C.select(ctx, [{ key: '@type', op: 'is', val: 'IfcWal' }]).length, 0);
});

test('quantities use the units the file declares; the shape fills what is missing', () => {
  const w = el('IfcWall', [0, 0, 0, 4, 3, .2], { quantities: { NetArea: 11, NetVolume: 2.2, Length: 4000 } });
  const bare = el('IfcWall', [0, 0, 0, 4, 3, .2], {}, 30), own = el('IfcSlab', null, { quantities: { Oppervlakte: 7 } });
  const ctx = C.context([model([w, bare, own])], env()), v = (i, k, why) => C.value(ctx, ctx.items[i], k, why);
  assert.equal(v(0, '#area'), 11); assert.equal(v(0, '#volume'), 2.2); assert.equal(v(0, '#length'), 4);
  assert.equal(v(0, 'BaseQuantities.Length'), 4);
  const why = {};
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-3, a + ' ≈ ' + b);
  near(v(1, '#area', why), 12); near(v(1, '#volume'), 2.4); near(v(1, '#length'), 4); near(v(1, '#height'), 3); near(v(1, '#width'), .2);
  assert.equal(why.measured, true);
  assert.equal(v(2, '#area'), 7, 'a quantity with a local name counts by its IFC kind');
});

test('classes: first row wins, then the first filled property, else unclassified', () => {
  const defs = [{ id: 'nl', from: ['A.Code', '@code'], cut: '99.99', names: { 21.22: 'Cavity wall' }, rows: [{ type: 'IfcFurniture*', cls: '' }, { key: '@name', op: 'has', val: 'lift', cls: 'Lift' }] }];
  const els = [el('IfcWall', null, { psets: { A: { Code: 'NL-SfB 21.22 wand' } } }), el('IfcWall', null, { classification: [{ code: '22.11.10' }] }), el('IfcSlab', null, { name: 'Lift pit' }), el('IfcFurniture', null), el('IfcSlab', null, { psets: { A: { Code: 'x9' } } })];
  const ctx = C.context([model(els)], env({ classes: defs }));
  assert.deepEqual(ctx.items.map((i) => C.value(ctx, i, '@class:nl')), ['21.22 Cavity wall', '22.11', 'Lift', '', null]);
  const loop = C.context([model([els[0]])], env({ classes: [{ id: 'a', rows: [{ key: '@class:a', op: 'set', cls: 'x' }] }] }));
  assert.equal(C.value(loop, loop.items[0], '@class:a'), null, 'a class that refers to itself ends');
});

test('value: missing on all is critical, wrong value by how far it is off', async () => {
  let r = await run([el('IfcDoor', null), el('IfcDoor', null)], { kind: 'value', key: 'P.FireRating', op: 'set' });
  assert.deepEqual(r.results.map((x) => [x.c, x.sev]), [['missing', 'critical'], ['missing', 'critical']]);
  r = await run([el('IfcDoor', null, { overallWidth: .88 }), el('IfcDoor', null, { overallWidth: .4 }), el('IfcDoor', null, { overallWidth: .9 }), el('IfcDoor', null, { overallWidth: .86 })], { kind: 'value', key: '#width', op: 'gte', val: '900 mm' });
  assert.deepEqual(r.results.map((x) => [x.val, x.sev]).sort(), [[.4, 'critical'], [.86, 'minor'], [.88, 'minor']]);
  assert.equal(r.rules.r.checked, 4);
});

test('agree, alike and unique', async () => {
  const w = (a, b, t) => el('IfcWall', null, { objectType: t, psets: { P: { A: a, B: b } } });
  let r = await run([w('1', '1'), w('1', '2'), w('1', null)], { kind: 'agree', key: 'P.A', key2: 'P.B' });
  assert.equal(r.results.length, 1);
  r = await run([w('60', 0, 'W1'), w('60', 0, 'W1'), w('30', 0, 'W1'), w('30', 0, 'W2')], { kind: 'alike', by: '@typeName', key: 'P.A' });
  assert.deepEqual(r.results.map((x) => [x.val, x.lim, x.text]), [['30', '60', 'W1']]);
  r = await run([w('a', 0), w('A', 0), w('b', 0), w('a', 0)], { kind: 'unique', key: 'P.A' });
  assert.deepEqual(r.results.map((x) => x.refs.length), [2]);
});

test('gap: every pair once, also for turned shapes; related elements left out', async () => {
  const duct = el('IfcDuctSegment', [0, 2, 0, 4, 2.3, .3]), near = el('IfcPipeSegment', [0, 2, .35, 4, 2.1, .45]), far = el('IfcPipeSegment', [0, 2, 1, 4, 2.1, 1.1]);
  let r = await run([duct, near, far], { kind: 'gap', on: type('Ifc*Segment'), to: type('Ifc*Segment'), min: .1 });
  assert.equal(r.results.length, 1); assert.ok(Math.abs(r.results[0].val - .05) < 1e-6); assert.equal(r.results[0].refs.length, 2);
  const m = model([duct, near], { relatedPairs: { [duct.expressId + ':' + near.expressId]: true } });
  r = await run(m, { kind: 'gap', on: [], to: type('Ifc*'), min: .1 });
  assert.equal(r.results.length, 0);
});

test('gap above: free height above a cable tray, measured straight up', async () => {
  const tray = el('IfcCableCarrierSegment', [0, 2.5, 0, 4, 2.6, .3]), low = el('IfcBeam', [1, 2.9, -1, 1.2, 3.2, 1]), beside = el('IfcBeam', [6, 2.7, -1, 6.2, 3.2, 1]);
  const r = await run([tray, low, beside], { kind: 'gap', on: type('IfcCable*'), to: type('IfcBeam'), dir: 'above', min: .4 });
  assert.equal(r.results.length, 1);
  assert.ok(Math.abs(r.results[0].val - .3) < 1e-6, String(r.results[0].val));
});

test('reach: a column must stand on something', async () => {
  const slab = el('IfcSlab', [0, -.3, 0, 10, 0, 10]), on = el('IfcColumn', [1, 0, 1, 1.3, 3, 1.3]), floats = el('IfcColumn', [3, .2, 3, 3.3, 3, 3.3]), alone = el('IfcColumn', [30, 0, 30, 30.3, 3, 30.3]);
  const r = await run([slab, on, floats, alone], { kind: 'reach', on: type('IfcColumn'), to: type('IfcSlab'), dir: 'below', max: 0 });
  assert.deepEqual(r.results.map((x) => [x.name, x.val == null ? null : +x.val.toFixed(3), x.sev]), [[alone.props.name, null, 'critical'], [floats.props.name, .2, 'major']]);
});

test('front: a cupboard before a door in a turned wall; the wall itself does not count', async () => {
  const deg = 35, wall = el('IfcWall', [0, 0, 0, 5, 3, .2], {}, deg), door = el('IfcDoor', [2, 0, .05, 2.9, 2.1, .15], {}, deg);
  const cup = el('IfcFurniture', [2.2, 0, .55, 2.8, 1, .9], {}, deg), aside = el('IfcFurniture', [3.2, 0, .3, 4, 1, .9], {}, deg);
  const m = model([wall, door, cup, aside], { relatedPairs: { [wall.expressId + ':' + door.expressId]: true } });
  const rule = { kind: 'front', on: type('IfcDoor'), to: [{ mode: 'not', type: 'IfcDoor' }], depth: 1 };
  let r = await run(m, rule);
  assert.equal(r.results.length, 1);
  assert.equal(r.results[0].other.type, 'IfcFurniture'); assert.ok(Math.abs(r.results[0].val - .4) < 1e-4, String(r.results[0].val));
  r = await run(m, { ...rule, sides: 'one' });
  assert.equal(r.results.length, 0, 'the other side is free');
});

test('inside: structure against architecture, and rooms that overlap', async () => {
  const arch = el('IfcWall', [0, 0, 0, 4, 3, .3]), fits = el('IfcWall', [0, 0, .05, 4, 3, .25]), half = el('IfcColumn', [1, 0, -.2, 1.4, 3, .2]);
  let r = await run([arch, fits, half], { kind: 'inside', on: [{ type: 'IfcColumn' }, { mode: 'add', key: '@name', op: 'is', val: fits.props.name }], to: [{ key: '@name', op: 'is', val: arch.props.name }], min: 80 });
  assert.equal(r.results.length, 1); assert.ok(Math.abs(r.results[0].val - 50) <= 3, String(r.results[0].val));
  const a = el('IfcSpace', [0, 0, 0, 4, 2.6, 4]), b = el('IfcSpace', [3, 0, 0, 8, 2.6, 4]), c = el('IfcSpace', [8, 0, 0, 9, 2.6, 4]);
  r = await run([a, b, c], { kind: 'inside', on: type('IfcSpace'), to: type('IfcSpace'), max: 1 });
  const got = r.results.map((x) => x.val).sort((x, y) => x - y);
  assert.equal(got.length, 2, 'the room that only touches is fine');
  [20, 25].forEach((want, i) => assert.ok(Math.abs(got[i] - want) <= 1.5, 'one m of the 5 m and of the 4 m room: ' + got));
});

test('rooms: doors count for both rooms, a room without a door is found', async () => {
  const a = el('IfcSpace', [0, 0, 0, 4, 2.6, 4]), b = el('IfcSpace', [4.1, 0, 0, 8, 2.6, 4]), c = el('IfcSpace', [0, 0, 4.1, 8, 2.6, 8], { longName: 'Storage' });
  const door = el('IfcDoor', [4, 0, 1, 4.1, 2.1, 1.9]), wc = el('IfcSanitaryTerminal', [1, 0, 6, 1.4, .4, 6.5]);
  let r = await run([a, b, c, door, wc], { kind: 'holds', to: type('IfcDoor'), min: 1 });
  assert.deepEqual(r.results.map((x) => x.name), [c.props.name + ' Storage']);
  r = await run([a, b, c, door, wc], { kind: 'holds', to: type('IfcSanitaryTerminal'), max: 0 });
  assert.equal(r.results.length, 1);
  const ctx = C.context([model([a, b, c, door, wc])], env());
  assert.equal(C.value(ctx, ctx.items[4], '@room'), c.props.name + ' Storage');
});

test('storey: standing on another floor than stated; no storey', async () => {
  const ok = el('IfcWall', [0, 0, 0, 1, 3, .1]), up = el('IfcWall', [0, 3, 0, 1, 6, .1]), none = el('IfcWall', [0, 0, 0, 1, 3, .1], { storey: '' }), top = el('IfcWall', [0, 7, 0, 1, 8, .1], { storey: 'First' });
  const r = await run([ok, up, none, top], { kind: 'storey' });
  assert.deepEqual(r.results.map((x) => [x.name, x.c]).sort(), [[none.props.name, 'nostorey'], [up.props.name, 'above']].sort());
});

test('room list: too few, wrong size, not listed', async () => {
  const s = (n, area) => el('IfcSpace', null, { longName: n, quantities: { NetArea: area } });
  const r = await run([s('Bedroom 1', 12), s('Bedroom 2', 8), s('Hall', 6), s('Sauna', 9)], { kind: 'program', rows: [{ name: 'Bedroom*', n: 3, area: 12 }, { name: 'Hall', n: 1, area: '6' }] });
  assert.deepEqual(r.results.map((x) => [x.c, x.val]).sort(), [['notlisted', null], ['small', 8], ['toofew', 2]]);
});

test('a rule after another looks only at what passed or failed there', async () => {
  const w = (a, b) => el('IfcWall', null, { psets: { P: { A: a, B: b } } });
  const set = { id: 's', rules: [{ id: 'a', kind: 'value', key: 'P.A', op: 'set', on: [] }, { id: 'b', kind: 'value', key: 'P.B', op: 'set', on: [], after: { rule: 'a', which: 'ok' } }, { id: 'c', kind: 'value', key: 'P.B', op: 'set', on: [], after: { rule: 'a', which: 'bad' } }] };
  const r = await C.run([model([w('1'), w(null), w(null, '2')])], set, env());
  assert.deepEqual([r.rules.a.checked, r.rules.b.checked, r.rules.c.checked, r.rules.b.found, r.rules.c.found], [3, 1, 2, 1, 1]);
});

test('decisions hold in the next version, until the value changes', async () => {
  const mk = (w) => { const e = el('IfcDoor', null, { overallWidth: w }); e.props.globalId = 'DOOR'; return e; }, rule = { kind: 'value', key: '#width', op: 'gte', val: '1' };
  const v1 = await run(model([mk(.8)]), rule), v2 = await run(model([mk(.801)], { id: 'other', name: 'v2' }), rule), v3 = await run(model([mk(.6)]), rule), v4 = await run(model([mk(1.2)]), rule);
  const dec = { [v1.results[0].k]: { d: 'ok', val: v1.results[0].val } };
  assert.equal(C.status(v1.results[0], {}), 'open');
  assert.equal(C.status(v2.results[0], dec), 'ok');
  assert.equal(C.status(v3.results[0], dec), 'changed');
  const last = C.compare(null, v1), next = C.compare({ seen: last.seen, ran: ['r'] }, v4);
  assert.deepEqual(last.fresh, {}); assert.deepEqual(next.solved, [v1.results[0].k]);
  const again = C.compare({ seen: {}, ran: ['r'] }, v1);
  assert.deepEqual(Object.keys(again.fresh), [v1.results[0].k]);
  const off = { set: 's', results: [], rules: {}, at: 9 };
  assert.deepEqual(C.compare({ seen: last.seen }, off).solved, [], 'a rule that did not run solves nothing');
});

test('a rule that cannot run says so and counts nothing', async () => {
  for (const [rule, why] of [[{ kind: 'nope' }, 'kind'], [{ kind: 'value' }, 'key'], [{ kind: 'value', key: 'a', op: 'gte', val: 'x' }, 'number'], [{ kind: 'gap', min: 1 }, 'to'], [{ kind: 'program' }, 'rows']]) {
    const r = await run([el('IfcWall', null)], rule);
    assert.equal(r.rules.r.problem, why); assert.equal(r.results.length, 0);
  }
});

test('takeoff: groups, sums, average, lists, totals', () => {
  const w = (t, st, a) => el('IfcWall', null, { objectType: t, storey: st, quantities: { NetArea: a } });
  const m = model([w('W10', '1', 5), w('W2', '1', 2), w('W2', '2', 4), w('W2', '2', 6)]);
  const t = C.takeoff([m], { on: type('IfcWall'), cols: [{ key: '@typeName', how: 'group' }, { key: '#count', how: 'count' }, { key: '#area', how: 'sum' }, { key: '#area', how: 'avg' }, { key: '@storey', how: 'list' }] }, env());
  assert.deepEqual(t.rows.map((r) => r.vals), [['W2', 3, 12, 4, '1, 2'], ['W10', 1, 5, 5, '1']]);
  assert.deepEqual(t.totals, [null, 4, 17, 4.25, null]);
  assert.equal(t.rows[0].refs.length, 3);
  assert.equal(C.takeoff([m], { on: type('IfcWall'), each: true, cols: [{ key: '@name' }] }, env()).rows.length, 4);
});

test('Excel: a workbook other programs can read, with formulas and odd names', async () => {
  let JSZip; try { JSZip = require('jszip'); } catch { return; }
  const blob = await C.xlsx(JSZip, [{ name: 'A/B:C', head: 1, rows: [['Type', { v: 'm²', b: true }], ['W & <1>', 2.5], ['x\u0001', { v: 2.5, f: 'SUM(B2:B2)' }]] }, { name: 'a b c', rows: [[1]] }]);
  const zip = await JSZip.loadAsync(Buffer.from(await blob.arrayBuffer())), s = await zip.file('xl/worksheets/sheet1.xml').async('string');
  assert.match(s, /W &amp; &lt;1&gt;/); assert.match(s, /<f>SUM\(B2:B2\)<\/f><v>2.5<\/v>/); assert.doesNotMatch(s, /\u0001/);
  assert.match(await zip.file('xl/workbook.xml').async('string'), /name="A B C".*name="a b c 2"/);
  assert.equal(C.colName(26), 'AA');
});

test('pasted from Excel', () => {
  assert.deepEqual(C.pasted('Hall\t1\t6,5\r\n\r\nStore;x\t2\t3'), [['Hall', '1', '6,5'], ['Store;x', '2', '3']]);
});

test('new GlobalIds in the next version: results keep their key and their decision', async () => {
  const make = (tag) => [0, 1, 2].map((i) => el('IfcDoor', [i * 3, 0, 0, i * 3 + 1, 2, .1], { globalId: tag + i }));
  const rule = { kind: 'value', key: 'FireRating', op: 'set', on: type('IfcDoor') };
  const a = await run(make('old'), rule), first = C.compare(null, a), dec = { [a.results[1].k]: { d: 'ok', val: null } };
  const later = make('new').concat(el('IfcDoor', [20, 0, 0, 21, 2, .1], { globalId: 'new9' }));
  const b = await run(later, rule), cmp = C.compare({ at: 1, seen: first.seen, place: first.place, ran: ['r'] }, b);
  assert.equal(Object.keys(cmp.fresh).length, 1);
  assert.equal(cmp.solved.length, 0);
  assert.deepEqual(b.results.map((r) => C.status(r, dec)).sort(), ['ok', 'open', 'open', 'open']);
  // a colleague who never ran it: the shared decision says where it belongs
  const c = await run(later, rule), pl = a.results[1].at;
  C.compare(null, c, { [a.results[1].k]: { d: 'ok', val: null, pl } });
  assert.equal(c.results.filter((r) => C.status(r, dec) === 'ok').length, 1);
  // a model that is not open now has solved nothing
  const none = await run([el('IfcWall', null)], rule); none.models = [];
  assert.equal(C.compare({ at: 1, models: 1, seen: first.seen, place: first.place, ran: ['r'] }, none).solved.length, 0);
});

test('between models only', async () => {
  const wall = el('IfcWall', [0, 0, 0, 1, 3, 1]), same = el('IfcColumn', [1.1, 0, 0, 1.3, 3, .2]), far = el('IfcColumn', [1.2, 0, .5, 1.4, 3, .7]);
  const rule = { kind: 'gap', on: type('IfcWall'), to: type('IfcColumn'), min: .5, cross: true };
  assert.equal((await run([wall, same], rule)).rules.r.problem, 'models');
  const r = await C.run([model([wall, same]), model([far], { id: 'm2' })], { id: 's', rules: [{ id: 'r', name: 'r', ...rule }] }, env());
  assert.equal(r.results.length, 1); assert.equal(r.results[0].refs[1].modelId, 'm2');
});

test('codes: the classification reference, else the property a country pack names', () => {
  const a = el('IfcWall', null, { classification: [{ code: '21.22' }] }), b = el('IfcWall', null, { psets: { X: { 'NL/SfB': '22.11' } } }), ctx = C.context([model([a, b])], env({ codeKeys: ['nlsfb'] }));
  assert.deepEqual(ctx.items.map((i) => C.value(ctx, i, '@code')), ['21.22', '22.11']);
});

test('every ready-made rule can run, here and in the country packs', () => {
  const packs = require('node:fs').readdirSync(__dirname + '/../regulations').filter((f) => /^[a-z]{2}\.json$/.test(f)).map((f) => require('../regulations/' + f).templates).filter(Boolean);
  assert.ok(packs.length);
  for (const t of [C.starters(), ...packs]) {
    for (const s of t.sets) for (const r of s.rules) assert.equal(C.problem(r), null, s.id + '/' + r.id);
    for (const c of t.classes) for (const r of c.rows) assert.ok(typeof r.cls === 'string' && (r.type || r.key), c.id);
    for (const k of t.takeoffs) for (const c of k.cols) assert.ok(c.key && c.how, k.id);
  }
});

test('properties in the units of the file: what the file marks as a length is metres', async () => {
  const door = (v, pk) => el('IfcDoor', null, { psets: { P: { ClearWidth: v } }, pk });
  const L = { 'P.ClearWidth': 'l' }, m = model([door(800, L), door(950, L), door(800, {}), door('800', {}), door('0.95 m', {})]);
  const ctx = C.context([m], env());
  assert.deepEqual(ctx.items.map((i) => C.value(ctx, i, 'P.ClearWidth')).map((x) => (typeof x === 'number' ? +x.toFixed(6) : x)), [.8, .95, 800, '800', '0.95 m']);
  assert.equal(C.keyKind(ctx, 'p.clearwidth'), 'l'); assert.equal(C.keyKind(ctx, 'clearwidth'), 'l');
  const a = await run(m, { kind: 'value', key: 'P.ClearWidth', op: 'gte', val: '900 mm' });
  assert.deepEqual(a.results.map((r) => (typeof r.val === 'number' ? +r.val.toFixed(6) : r.val)), [.8, 800, '800'], 'a bare number is read in the unit of the limit, never passed by accident');
});

test('text that looks like a number stays text; lists of numbers work', () => {
  assert.equal(C.same('1.10', '1.1'), false); assert.equal(C.same('01', '1'), false); assert.equal(C.same('0,9', '0.9'), true);
  assert.equal(C.same(60, '30;60'), true); assert.equal(C.same('60', '30; 60'), true); assert.equal(C.same(90, '30;60'), false);
  assert.equal(C.same(.9, '900 mm', true), true); assert.equal(C.same('EI60', 'ei*;x'), true);
});

// an outline (x, z), closed, extruded from y0 to y1
function prism(pts, y0, y1) {
  const area = pts.reduce((s, p, i) => { const q = pts[(i + 1) % pts.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0);
  if (area > 0) pts = pts.slice().reverse(); // seen from above, so the faces look outward
  const { ShapeUtils, Vector2 } = require('three'), out = [], v = pts.map((p) => new Vector2(p[0], p[1]));
  ShapeUtils.triangulateShape(v, []).forEach(([a, b, c]) => {
    const up = (pts[b][0] - pts[a][0]) * (pts[c][1] - pts[a][1]) - (pts[c][0] - pts[a][0]) * (pts[b][1] - pts[a][1]) < 0 ? [a, b, c] : [a, c, b];
    up.forEach((i) => out.push(pts[i][0], y1, pts[i][1])); up.slice().reverse().forEach((i) => out.push(pts[i][0], y0, pts[i][1]));
  });
  pts.forEach((p, i) => { const q = pts[(i + 1) % pts.length]; out.push(p[0], y0, p[1], q[0], y0, q[1], q[0], y1, q[1], p[0], y0, p[1], q[0], y1, q[1], p[0], y1, p[1]); });
  return out;
}
function shaped(type, tris) {
  const e = el(type, [0, 0, 0, 1, 1, 1]), lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  tris.forEach((v, i) => { lo[i % 3] = Math.min(lo[i % 3], v); hi[i % 3] = Math.max(hi[i % 3], v); });
  return Object.assign(e, { _t: new Float32Array(tris), box: { min: { x: lo[0], y: lo[1], z: lo[2] }, max: { x: hi[0], y: hi[1], z: hi[2] } } });
}
test('measured quantities: layers, corners, curves, upright tiles, doors; no answer rather than a wrong one', () => {
  const b = (q, deg) => Array.from(boxTris(q, deg)), arc = [], R = 4, n = 48;
  for (let i = 0; i <= n; i++) arc.push([R * Math.cos(i / n * Math.PI / 2), R * Math.sin(i / n * Math.PI / 2)]);
  for (let i = n; i >= 0; i--) arc.push([(R - .2) * Math.cos(i / n * Math.PI / 2), (R - .2) * Math.sin(i / n * Math.PI / 2)]);
  const L = [[0, 0], [4, 0], [4, .2], [.2, .2], [.2, 4], [0, 4]];
  const of = (type, tris) => { const e = shaped(type, tris), ctx = C.context([model([e])], env()); return (k) => C.value(ctx, ctx.items[0], k); };
  const near = (a, b, tol, what) => assert.ok(a != null && Math.abs(a - b) <= tol * b, what + ': ' + a + ' should be ' + b);
  let v = of('IfcCovering', b([0, 0, 0, 4, 3, .02])); near(v('#area'), 12, 1e-3, 'wall tiles');
  v = of('IfcCovering', b([0, 0, 0, 4, .02, 3])); near(v('#area'), 12, 1e-3, 'floor tiles');
  v = of('IfcSlab', b([0, 0, 0, 5, .2, 3], 20).concat(b([0, .2, 0, 5, .25, 3], 20))); near(v('#area'), 15, 1e-3, 'two layers'); near(v('#length'), 5, 1e-3, 'slab length'); near(v('#volume'), 3.75, 1e-3, 'volume'); near(v('#width'), .25, 1e-3, 'thickness');
  v = of('IfcWall', b([0, 0, 0, 4, 3, .1]).concat(b([0, 0, .1, 4, 3, .3]))); near(v('#area'), 12, 1e-3, 'two leaves'); near(v('#length'), 4, 1e-3, 'length');
  v = of('IfcWall', b([0, 0, 0, 4, 3, .1]).concat(b([0, 0, .15, 4, 3, .3]))); assert.equal(v('#area'), null, 'leaves with a cavity: not certain');
  v = of('IfcWall', prism(L, 0, 3)); near(v('#length'), 7.8, 1e-3, 'corner'); near(v('#area'), 23.4, 1e-3, 'corner'); near(v('#width'), .2, 1e-3, 'corner');
  v = of('IfcWall', prism(arc, 0, 3)); near(v('#length'), 3.9 * Math.PI / 2, 2e-3, 'round'); near(v('#area'), 3.9 * Math.PI / 2 * 3, 2e-3, 'round'); near(v('#width'), .2, 5e-3, 'round');
  v = of('IfcDoor', b([0, 0, 0, .1, 2.1, .1]).concat(b([.8, 0, 0, .9, 2.1, .1]), b([.1, .02, .04, .8, 2, .06]))); near(v('#area'), .9 * 2.1, 1e-3, 'door');
  v = of('IfcColumn', b([0, 0, 0, .3, 3, .3])); assert.equal(v('#area'), null); near(v('#length'), 3, 1e-3, 'column');
  v = of('IfcSpace', prism(L, 0, 2.6)); near(v('#area'), 1.56, 1e-3, 'room');
  const open = b([0, 0, 0, 4, 3, .2]).slice(18); assert.equal(of('IfcWall', open)('#volume'), null, 'not closed');
});

test('free height: stacked layers, and something that runs into the element', async () => {
  const tray = el('IfcCableCarrierSegment', [0, 2, 0, 4, 2.1, .3]), up = (tris) => shaped('IfcSlab', tris), b = (q) => Array.from(boxTris(q));
  const rule = { kind: 'gap', on: type('IfcCableCarrierSegment'), to: type('IfcSlab'), dir: 'above', min: .3 };
  const layers = await run([tray, up(b([-1, 2.3, -1, 5, 2.4, 1]).concat(b([-1, 2.4, -1, 5, 2.6, 1])))], rule);
  assert.equal(layers.results.length, 1); assert.ok(Math.abs(layers.results[0].val - .2) < 1e-6); assert.equal(layers.rules.r.skipped, 0);
  const into = await run([tray, up(b([1, 2.05, -1, 2, 2.6, 1]))], rule);
  assert.equal(into.results[0].val, 0);
});

test('a rule says what it did not look at', async () => {
  const wall = el('IfcWall', [0, 0, 0, 1, 3, .1]), ghost = el('IfcWall', null);
  const r = await run([wall, ghost], { kind: 'gap', on: type('IfcWall'), to: type('IfcColumn'), min: .5 });
  assert.deepEqual([r.rules.r.checked, r.rules.r.other, r.rules.r.skipped, r.results.length], [2, 0, 1, 0]);
});

test('a decision is about the question that was asked', async () => {
  const e = el('IfcDoor', null, { overallWidth: .8 }), ask = (over, set = 's') => C.run([model([e])], { id: set, rules: [{ id: 'r1', name: 'r', on: [], kind: 'value', key: '#width', op: 'gte', val: '900 mm', ...over }] }, env());
  const a = (await ask({})).results[0], dec = { [a.k]: { d: 'ok', val: a.val, sg: a.sg } };
  assert.equal(C.status(a, dec), 'ok'); assert.equal(C.status((await ask({ name: 'other name', sev: 'minor' })).results[0], dec), 'ok');
  assert.equal(C.status((await ask({ val: '1000 mm' })).results[0], dec), 'changed');
  assert.equal(C.status((await ask({}, 'other set')).results[0], dec), 'open');
});

test('IfcDoorStandardCase is a door; a takeoff says how many have no value', () => {
  const a = el('IfcDoorStandardCase', null, { overallWidth: .9 }), b = el('IfcDoor', null);
  const t = C.takeoff([model([a, b])], { on: type('IfcDoor'), cols: [{ key: '@type' }, { key: '#count', how: 'count' }, { key: '#width', how: 'sum' }] }, env());
  assert.equal(t.rows.length, 1); assert.deepEqual(t.rows[0].vals, ['IfcDoor', 2, .9]); assert.deepEqual(t.missing, [0, 0, 1]);
});

// Two storeys. Ground: hall (0-10 × 0-4) with a door to outside at x = 0; a room
// behind it. First floor: a room above the hall with a balcony door. A straight
// stair from z = 1 up along x.
function house() {
  const wall = (b) => el('IfcWall', b, { storey: b[1] ? 'First' : 'Ground' });
  const hall = el('IfcSpace', [0, 0, 0, 10, 2.6, 4], { longName: 'Hall' }), room = el('IfcSpace', [0, 0, 4.1, 10, 2.6, 8], { longName: 'Room' });
  const up = el('IfcSpace', [0, 3, 0, 10, 5.6, 4], { longName: 'Upstairs', storey: 'First' });
  const out = el('IfcDoor', [-.1, 0, 1.5, 0, 2.1, 2.5]), inner = el('IfcDoor', [9, 0, 4, 9.9, 2.1, 4.1]), balcony = el('IfcDoor', [10, 3, 1.5, 10.1, 5.1, 2.4], { storey: 'First' });
  const walls = [[-.1, 0, 0, 0, 2.6, 1.5], [-.1, 0, 2.5, 0, 2.6, 8], [0, 0, 4, 9, 2.6, 4.1], [9.9, 0, 4, 10, 2.6, 4.1], [-.1, 3, 0, 0, 5.6, 4], [10, 3, 0, 10.1, 5.6, 1.5], [10, 3, 2.4, 10.1, 5.6, 4]].map(wall);
  const treads = Array.from({ length: 15 }, (_, i) => boxTris([2 + i * .3, i * .2, 1, 2.3 + i * .3, .2 + i * .2, 2])); // ends at x 6.5, 3 m up
  const stair = shaped('IfcStair', treads.flatMap((t) => Array.from(t)));
  return { hall, room, up, out, inner, balcony, stair, walls, all: [hall, room, up, out, inner, balcony, stair, ...walls] };
}
const escape = (h, rule = {}) => run(h.all || h, { kind: 'escape', max: .01, ...rule });
const walk = (r, name) => r.results.find((x) => x.name.endsWith(name));

test('escape: the walk bends through doors, and the farthest corner counts', async () => {
  const h = house(), r = await escape(h);
  assert.equal(r.rules.r.other, 1); // not the balcony door
  // hall: from a far corner straight to the door
  assert.ok(Math.abs(walk(r, 'Hall').val - Math.hypot(10, 2)) < .3, walk(r, 'Hall').val);
  // room: corner (0, 8) → inner door (9.45, 4.05) → outside door (-.05, 2)
  const want = Math.hypot(9.45, 3.95) + Math.hypot(9.5, 2.05), got = walk(r, 'Room');
  assert.ok(Math.abs(got.val - want) < .4, got.val + ' / ' + want);
  assert.ok(got.path.some((p) => Math.abs(p[0] - 9.45) < .1 && Math.abs(p[2] - 4.05) < .1), 'the route passes the inner door');
  const len = got.path.reduce((s, p, i, l) => i ? s + Math.hypot(...p.map((v, k) => v - l[i - 1][k])) : 0, 0);
  assert.ok(Math.abs(len - got.val) < .3, 'the drawn route is as long as the value: ' + len);
  assert.deepEqual((await escape(h, { max: want + 1 })).results.map((x) => x.name.split(' ')[1]), ['Upstairs'].filter(() => walk(r, 'Upstairs').val > want + 1));
});

test('escape: down the stair, not off the balcony; no stair = no way out', async () => {
  const h = house(), r = await escape(h), up = walk(r, 'Upstairs');
  assert.equal(up.c, 'toofar');
  // corner (0, 4) → top tread (6.35, 1.5) → bottom tread (2.15, 1.5), 2.8 m lower → door
  const want = Math.hypot(6.35, 2.5) + Math.hypot(4.2, 2.8) + Math.hypot(2.2, .5);
  assert.ok(Math.abs(up.val - want) < .8, up.val + ' / ' + want);
  assert.ok(up.path.some((p) => p[1] > 1 && p[1] < 2), 'the route goes over the stair');
  const no = await escape({ all: h.all.filter((e) => e !== h.stair) });
  assert.equal(walk(no, 'Upstairs').c, 'noexit');
});

test('escape: chosen exits, narrow doors, openings and open edges, nothing to go to', async () => {
  let h = house();
  // the hall itself is safe: the room only has to reach its door
  let r = await escape(h, { to: [{ mode: 'add', type: 'IfcSpace', key: '@longName', op: 'is', val: 'Hall' }] });
  assert.ok(Math.abs(walk(r, 'Room').val - Math.hypot(9.45, 3.95)) < .3);
  const c = C.context([model(h.all)], env()), inner = c.items.find((i) => i.el === h.inner);
  assert.ok(Math.abs(C.value(c, inner, '#width') - .9) < 1e-3, 'the width of a door is not its thickness');
  assert.equal(walk(await escape(h, { width: .95 }), 'Room').c, 'noexit'); // the inner door gives .9
  // no door but an opening, 15 numbers: centre, three axes, half sizes
  h = house(); h.all = h.all.filter((e) => e !== h.inner);
  assert.equal(walk(await escape(h), 'Room').c, 'noexit');
  h.walls[2]._t = new Float32Array([[0, 0, 4, 4.5, 2.6, 4.1], [5.5, 0, 4, 9, 2.6, 4.1], [4.5, 2.1, 4, 5.5, 2.6, 4.1]].flatMap((b) => Array.from(boxTris(b))));
  h.walls[2].props.openings = [5, 1.05, 4.05, 1, 0, 0, 0, 1, 0, 0, 0, 1, .5, 1.05, .1];
  assert.ok(Math.abs(walk(await escape(h), 'Room').val - (Math.hypot(5, 3.95) + Math.hypot(5, 2.05))) < .6);
  // two rooms side by side without a wall
  const a = el('IfcSpace', [0, 0, 0, 5, 2.6, 4], { longName: 'A' }), b = el('IfcSpace', [5, 0, 0, 10, 2.6, 4], { longName: 'B' }), d = el('IfcDoor', [-.1, 0, 1.5, 0, 2.1, 2.5]);
  assert.ok(Math.abs(walk(await escape([a, b, d]), 'B').val - Math.hypot(10, 2)) < .4);
  // no exits at all: says so, judges nothing
  r = await escape([a, b]);
  assert.equal(r.rules.r.other, 0); assert.equal(r.results.length, 0);
});

test('a building above sea level: storeys and ground level move with it', async () => {
  const lift = (h) => { h.all.forEach((e) => { e._t = e._t.map((v, i) => i % 3 === 1 ? v + 12 : v); e.box.min.y += 12; e.box.max.y += 12; }); return h; };
  const r = await run(lift(house()).all, { kind: 'storey' });
  assert.equal(r.results.length, 0);
  assert.equal(walk(await escape(lift(house())), 'Upstairs').c, 'toofar');
  // one storey that hangs 3 m too high is still found
  assert.equal((await run([el('IfcWall', [0, 3.2, 0, 4, 6, .2]), el('IfcColumn', [0, 3.2, 2, .3, 6, 2.3])], { kind: 'storey' })).results.length, 2);
});

// Cases an independent check of the first version got wrong. Every distance
// can be worked out by hand.
const W = (b, props) => el('IfcWall', b, props), D = (b, props) => el('IfcDoor', b, props), R = (n, b, props) => el('IfcSpace', b, { longName: n, ...props });
const parts = (t, ...b) => shaped(t, b.flatMap((x) => Array.from(boxTris(x))));
const walkIs = (r, name, want, tol, msg) => { const x = walk(r, name); assert.ok(x && Math.abs(x.val - want) < tol, (msg || name) + ': ' + JSON.stringify(x && [x.c, x.val]) + ' / ' + want); };
const front = () => D([-.1, 0, .5, 0, 2.1, 1.5]);

test('escape never goes through a wall, glass, a railing or the air', async () => {
  // a store behind the wall next to the stair, without a door
  let h = house(); h.stair._t = h.stair._t.map((v, i) => i % 3 === 2 ? v + 1.9 : v); h.stair.box.min.z += 1.9; h.stair.box.max.z += 1.9;
  let r = await escape(h.all.concat(R('Store', [0, 3, 4.1, 10, 5.6, 8], { storey: 'First' }), W([0, 3, 4, 10, 5.6, 4.1], { storey: 'First' })));
  assert.equal(walk(r, 'Store').c, 'noexit'); walkIs(r, 'Room', 20.1, .1);
  // two rooms with something low, thin or beside the line between them
  for (const between of [[W([4.95, 0, 0, 5.05, .95, 4])], [el('IfcCurtainWall', [5.03, 0, 0, 5.05, 2.6, 4])], [el('IfcRailing', [4.98, 0, 0, 5.02, 1, 4])], [W([4.9, 0, 0, 5, 2.6, 4])]]) {
    r = await escape([R('A', [0, 0, 0, 5, 2.6, 4]), R('B', [5, 0, 0, 10, 2.6, 4]), front(), ...between]);
    assert.equal(walk(r, 'B').c, 'noexit', between[0].props.ifcType);
  }
  // U-shaped room of 40 m around a wall of 10 cm, straight and turned
  for (const deg of [0, 30]) {
    const u = [[0, 0, 0, 40, 2.6, 4.95], [0, 0, 5.05, 40, 2.6, 10], [38, 0, 4.95, 40, 2.6, 5.05]], t = u.flatMap((b) => Array.from(boxTris(b, deg)));
    const room = shaped('IfcSpace', t); room.props.longName = 'U';
    walkIs(await escape([room, el('IfcDoor', [-.1, 0, 7, 0, 2.1, 8], {}, deg)]), 'U', 76.6, .3, 'turned ' + deg);
  }
  // an atrium: along the gallery, not over the void
  const at = [R('Atrium', [0, 0, 0, 30, 5.6, 10]), R('East', [30.1, 3, 0, 34, 5.6, 10]), parts('IfcStair', ...Array.from({ length: 15 }, (_, i) => [1 + i * .3, i * .2, 0, 1.3 + i * .3, .2 + i * .2, 1])), front(), D([30, 3, 8.5, 30.1, 5.1, 9.5])];
  assert.equal(walk(await escape(at), 'East').c, 'noexit');
  r = await escape(at.concat(el('IfcSlab', [0, 2.8, 0, 30, 3, 1.2]), el('IfcSlab', [28.8, 2.8, 1.2, 30, 3, 10])));
  assert.ok(walk(r, 'East').val > 42, 'over the gallery: ' + walk(r, 'East').val);
});

test('escape: which doors are exits', async () => {
  // front door not recognised: rather no exit than the balcony
  let h = house(); h.all = h.all.filter((e) => e !== h.out);
  assert.equal((await escape(h)).rules.r.other, 0);
  // levels above sea level, where the FIRST floor happens to be near 0
  const polder = env({ storeys: () => [{ name: 'Ground', y: -2.9 }, { name: 'First', y: .1 }] });
  h = house(); h.all.forEach((e) => { e._t = e._t.map((v, i) => i % 3 === 1 ? v - 2.9 : v); e.box.min.y -= 2.9; e.box.max.y -= 2.9; });
  walkIs(await run(h.all, { kind: 'escape', max: .01 }, polder), 'Upstairs', 14.1, .2);
  // a second building lower down the hill has its own ground
  h = house(); const low = house().all; low.forEach((e) => { e._t = e._t.map((v, i) => v + [40, -4, 0][i % 3]); e.box.min.x += 40; e.box.max.x += 40; e.box.min.y -= 4; e.box.max.y -= 4; if (e.props.longName) e.props.longName += '2'; });
  const r = await escape(h.all.concat(low));
  walkIs(r, 'Upstairs', 14.1, .2); walkIs(r, 'Upstairs2', 14.1, .2); assert.equal(r.rules.r.other, 2); assert.equal(r.rules.r.exits.length, 2);
  // stated as inside: not an exit
  h = house(); h.out.props.psets = { Pset_DoorCommon: { IsExternal: 'false' } };
  assert.equal((await escape(h)).rules.r.other, 0);
  // a stair outside from the balcony door
  h = house(); h.all = h.all.filter((e) => e !== h.stair).concat(parts('IfcStair', [10.1, 2.8, 1, 11.5, 3, 2.8], ...Array.from({ length: 15 }, (_, i) => [11.5 + i * .3, 2.8 - i * .2, 1.4, 11.8 + i * .3, 3 - i * .2, 2.5])));
  walkIs(await escape(h), 'Upstairs', 16.8, .4);
});

test('escape: gross areas, separate parts, ramps, thick walls, long corridors', async () => {
  let h = house(), gross = R('Gross', [-.1, 0, -.1, 10.1, 2.6, 8.1]);
  walkIs(await escape([gross, ...h.all]), 'Room', 20.1, .1); walkIs(await escape([...h.all, gross]), 'Room', 20.1, .1);
  const two = parts('IfcSpace', [0, 0, 0, 4, 2.6, 4], [10, 0, 0, 14, 2.6, 4]); two.props.longName = 'Two';
  let x = walk(await escape([two, front()]), 'Two'); assert.equal(x.c, 'noexit'); assert.ok(Math.abs(x.val - 16) < 1);
  const ramp = parts('IfcRamp', [4, -.2, 1, 16, 0, 2.2]); ramp._t = ramp._t.map((v, i, a) => i % 3 === 1 ? v + (a[i - 1] - 4) / 12 : v); ramp.box.max.y = 1;
  walkIs(await escape([R('G', [0, 0, 0, 4, 2.6, 3]), R('H', [16, 1, 0, 20, 3.6, 3]), ramp, front()]), 'H', 20.4, .3);
  walkIs(await escape([R('A', [0, 0, 0, 5, 2.6, 4]), R('B', [5.5, 0, 0, 10, 2.6, 4]), front(), W([5, 0, 0, 5.5, 2.6, 2]), W([5, 0, 3, 5.5, 2.6, 4]), D([5, 0, 2, 5.04, 2.1, 3])]), 'B', 10.7, .2);
  const long = [R('Corridor', [0, 0, 0, 100, 2.6, 2]), front()];
  for (let i = 0; i < 40; i++) long.push(R('R' + i, [i * 2.5, 0, 2.1, i * 2.5 + 2.4, 2.6, 7]), D([i * 2.5 + 1, 0, 2, i * 2.5 + 1.9, 2.1, 2.1]), W([i * 2.5 + 1.9, 0, 2, i * 2.5 + 3.5, 2.6, 2.1]));
  const t = Date.now(), r = await escape(long);
  walkIs(r, 'Corridor', 100, .2); walkIs(r, 'R39', 104, 1); assert.ok(Date.now() - t < 3000, 'took ' + (Date.now() - t) + ' ms');
});

test('rooms: a shallow cupboard and a thick wall have their door; a bare frame is as wide as its opening', async () => {
  const room = R('Room', [0, 0, 0, 5, 2.6, 4]), cup = R('Cupboard', [5.1, 0, 1, 5.44, 2.6, 2]), behind = R('Behind', [5.5, 0, 0, 9, 2.6, 4]), far = R('Far', [9.5, 0, 0, 12, 2.6, 4]);
  const els = [room, cup, behind, far, D([5, 0, 1.1, 5.1, 2.1, 1.9]), D([9, 0, 1, 9.05, 2.1, 1.9])];
  assert.equal((await run(els, { kind: 'holds', on: type('IfcSpace'), to: type('IfcDoor'), min: 1 })).results.length, 0);
  const frame = parts('IfcDoor', [0, 0, 0, .05, 2.6, .12], [1.75, 0, 0, 1.8, 2.6, .12], [.05, 2.55, 0, 1.75, 2.6, .12]), c = C.context([model([frame])], env());
  assert.ok(Math.abs(C.value(c, c.items[0], '#width') - 1.8) < 1e-3);
});

test('escape: what stands behind a door or between two stairs counts too', async () => {
  // stairs on both sides of a party wall; the second house has no door to outside
  const flight = (z) => parts('IfcStair', ...Array.from({ length: 15 }, (_, i) => [2 + i * .3, i * .2, z, 2.3 + i * .3, .2 + i * .2, z + 1]));
  let r = await escape([R('G1', [0, 0, 0, 10, 2.6, 4]), R('G2', [0, 0, 4.1, 10, 2.6, 8]), W([0, 0, 4, 10, 5.6, 4.1]), flight(3), flight(4.1), front()]);
  assert.equal(walk(r, 'G1').c, 'toofar'); assert.equal(walk(r, 'G2').c, 'noexit');
  // a door to a cupboard nobody modelled, with a room behind its back wall
  r = await escape([R('A', [0, 0, 0, 5, 2.6, 4]), R('B', [5.6, 0, 0, 10, 2.6, 4]), front(), D([5, 0, 1, 5.1, 2.1, 1.9]), W([5, 0, 0, 5.1, 2.6, 1]), W([5, 0, 1.9, 5.1, 2.6, 4]), W([5.5, 0, 0, 5.6, 2.6, 4])]);
  assert.equal(walk(r, 'B').c, 'noexit');
  // an opening in a wall, open and filled with glass; the same opening in a slab is no passage
  const op = (type) => { const w = parts(type, [5, 0, 0, 5.1, 2.6, 1], [5, 0, 3, 5.1, 2.6, 4]); w.props.openings = [5.05, 1.2, 2, 1, 0, 0, 0, 1, 0, 0, 0, 1, .05, 1.2, 1]; return w; };
  const ab = [R('A', [0, 0, 0, 5, 2.6, 4]), R('B', [5.1, 0, 0, 10, 2.6, 4]), front()];
  walkIs(await escape(ab.concat(op('IfcWall'))), 'B', 10.4, .3);
  assert.equal(walk(await escape(ab.concat(op('IfcWall'), el('IfcPlate', [5.04, 0, 1, 5.06, 2.4, 3]))), 'B').c, 'noexit');
  assert.equal(walk(await escape(ab.concat(op('IfcSlab'))), 'B').c, 'noexit');
  // rooms drawn to the middle of a wall 0.7 m thick
  assert.equal(walk(await escape([R('A', [0, 0, 0, 5, 2.6, 4]), R('B', [5, 0, 0, 10, 2.6, 4]), front(), W([4.65, 0, 0, 5.35, 2.6, 4])]), 'B').c, 'noexit');
});

test('escape: rooms drawn in odd ways are judged right, or it says they are not', async () => {
  const room = (...b) => { const s = parts('IfcSpace', ...b); s.props.longName = 'S'; return s; }, far = async (s, want, tol = .2) => walkIs(await escape([s, front()]), 'S', want, tol);
  await far(room([0, 0, 0, 10, 2.6, 4], [6, 0, 4, 10, 2.6, 12]), Math.hypot(6, 3) + Math.hypot(4, 8), .4); // L of two blocks
  await far(room([0, 0, 0, 5, 2.6, 4], [0, 0, 0, 5, 2.6, 4]), Math.hypot(5, 3), .1); // the same block twice
  const turned = room([0, 0, 0, 5, 2.6, 4]); for (let i = 0; i < turned._t.length; i += 9) for (let k = 0; k < 3; k++) { const v = turned._t[i + 3 + k]; turned._t[i + 3 + k] = turned._t[i + 6 + k]; turned._t[i + 6 + k] = v; }
  await far(turned, Math.hypot(5, 3), .1); // inside out
  await far(room([0, 0, 0, 10, 2.6, 4], [10, 1.3, 0, 40, 3.9, 4]), Math.hypot(40, 3), .3); // most of the floor 1.3 m higher
  await far(room([0, 0, 0, 20, 2.6, 4], [16, -1.3, 1, 18, 0, 3]), Math.hypot(20, 3), .3); // a lift pit
  // a mesh with a hole in it is not judged, and that is said
  const gap = room([0, 0, 0, 5, 2.6, 4]); gap._t = gap._t.slice(0, 9 * 10);
  let r = await escape([gap, R('T', [0, 0, 4.1, 5, 2.6, 8]), front(), D([-.1, 0, 5, 0, 2.1, 6])]);
  assert.equal(r.rules.r.skipped, 1); assert.equal(walk(r, 'S'), undefined);
  // two toilets inside the volume of a hall, and the same rooms again in a second file
  const wc = (z) => [R('WC' + z, [20, 0, z, 22, 2.6, z + 2]), D([19.9, 0, z + .5, 20, 2.1, z + 1.4]), W([19.9, 0, z, 20, 2.6, z + .5]), W([19.9, 0, z + 1.4, 20, 2.6, z + 2])];
  r = await escape([R('Hall', [0, 0, 0, 30, 2.6, 20]), front(), ...wc(2), ...wc(10)]);
  walkIs(r, 'Hall', Math.hypot(30, 19), .3); assert.ok(walk(r, 'WC2').val < 24);
  const h = house(), again = [R('Hall', [.05, 0, .05, 9.95, 2.6, 3.95]), R('Room', [.05, 0, 4.15, 9.95, 2.6, 7.95])];
  r = await escape(h.all.concat(again)); assert.equal(r.results.filter((x) => x.c === 'noexit').length, 0); walkIs(r, 'Room', 20.1, .2);
});

test('escape: a cellar and levels from sea level: the street door, and a remark to look at it', async () => {
  const h = house(), cellar = R('Cellar', [0, -3, 0, 10, -.4, 4], { storey: 'Cellar' });
  const r = await run(h.all.concat(cellar), { kind: 'escape', max: .01 }, env({ storeys: () => [{ name: 'Cellar', y: 4.4 }, { name: 'Ground', y: 7.4 }, { name: 'First', y: 10.4 }] }));
  assert.equal(r.rules.r.other, 1); assert.equal(r.rules.r.unsure, true); walkIs(r, 'Upstairs', 14.1, .2);
  assert.equal(walk(r, 'Cellar').c, 'noexit');
});

test('two ways out: how far one walks before there is a choice', async () => {
  // a corridor 30 x 2 with a room halfway; exits at the ends
  const wall = (...b) => b.map((x) => W(x)), end0 = D([-.1, 0, .5, 0, 2.1, 1.5]), end1 = D([30, 0, .5, 30.1, 2.1, 1.5]);
  const room = [R('Room', [13, 0, 2.1, 17, 2.6, 8]), D([14.5, 0, 2, 15.5, 2.1, 2.1]), ...wall([0, 0, 2, 14.5, 2.6, 2.1], [15.5, 0, 2, 30, 2.6, 2.1])], hall = R('Hall', [0, 0, 0, 30, 2.6, 2]);
  const two = (l, rule) => run(l, { kind: 'twoways', max: .01, ...rule });
  let r = await two([hall, ...room, end0, end1]);
  // to the door 5.9 deep and 1.5..2 aside, and a metre into the corridor
  let x = walk(r, 'Room'); assert.equal(x.c, 'alone'); assert.ok(x.val > 7 && x.val < 9, String(x.val));
  assert.ok(x.path.length && x.path2.length); assert.ok(Math.abs(x.path[x.path.length - 1][0] - x.path2[x.path2.length - 1][0]) > 25, 'to the two ends');
  assert.equal((await two([hall, ...room, end0, end1], { max: 10 })).results.length, 0);
  // one exit: no second way at all
  r = await two([hall, ...room, end0]); assert.equal(walk(r, 'Room').c, 'oneway'); assert.equal(walk(r, 'Hall').c, 'oneway');
  // two doors side by side are one way
  x = walk(await two([hall, ...room, D([-.1, 0, .1, 0, 2.1, .95]), D([-.1, 0, 1.05, 0, 2.1, 1.9])]), 'Room'); assert.ok(x.val > 20, JSON.stringify(x.val));
  // both exits at one end: the dead end counts up to where the ways part
  x = walk(await two([hall, ...room, end0, D([2, 0, -.1, 3, 2.1, 0])]), 'Room'); assert.ok(x.val > 15, JSON.stringify(x.val));
  // a second door in the room itself, to the outside, far from the first
  r = await two([hall, ...room, end0, end1, D([14, 0, 8, 15, 2.1, 8.1])]); assert.ok(walk(r, 'Room').val < 4, JSON.stringify(walk(r, 'Room').val));
  // upstairs with one stair, though the ground floor has two exits
  const h = house(); r = await two(h.all.concat(D([10, 0, 1.5, 10.1, 2.1, 2.5])));
  x = walk(r, 'Upstairs'); assert.equal(x.c, 'alone'); assert.ok(x.val > 8, String(x.val));
});

test('two ways out: the shortest way does not hide a good pair', async () => {
  // S at the left, exits top right and bottom right; the shortest way crosses over
  const l = [R('S', [0, 0, 0, 4, 2.6, 10]), R('Top', [4.1, 0, 6, 20, 2.6, 10]), R('Low', [4.1, 0, 0, 20, 2.6, 4]), D([4, 0, 7, 4.1, 2.1, 8]), D([4, 0, 1, 4.1, 2.1, 2]), W([4, 0, 0, 4.1, 2.6, 1]), W([4, 0, 2, 4.1, 2.6, 7]), W([4, 0, 8, 4.1, 2.6, 10]),
    D([20, 0, 7, 20.1, 2.1, 8]), D([20, 0, 1, 20.1, 2.1, 2])];
  assert.equal((await run(l, { kind: 'twoways', max: 6 })).results.length, 0);
});

test('a fire rating as people write it', () => {
  for (const [t, n] of [['EI 60', 60], ['REI120', 120], ['EI2 30-S200', 30], ['60', 60], ['1.5 h', 90], ['2HR', 120], ['WBDBO 60 min', 60], ['0', 0], ['none', null], ['', null], [null, null], ['EI', null]]) assert.equal(C.minutes(t), n, String(t));
});

test('fire compartments: size and what is around them', async () => {
  const fire = (n) => ({ psets: { P: { FireRating: n } } }), zone = (z) => ({ psets: { P: { Zone: z } } });
  const make = (wall, door, za = 'A', zb = 'B') => [R('One', [0, 0, 0, 10, 2.6, 10], zone(za)), R('Two', [10.2, 0, 0, 20, 2.6, 10], zone(zb)), R('Three', [10.2, 0, 10.1, 20, 2.6, 15], zone(zb)),
    parts('IfcWall', [10, 0, 0, 10.2, 2.6, 4], [10, 0, 5, 10.2, 2.6, 10], [10, 2.1, 4, 10.2, 2.6, 5]), D([10.05, 0, 4, 10.1, 2.1, 5], door && fire(door)), W([10.2, 0, 10, 20, 2.6, 10.1])].map((e, i) => (i === 3 && wall ? Object.assign(e, { props: { ...e.props, ...fire(wall) } }) : e));
  const go = (l, rule) => run(l, { kind: 'compartments', key: 'P.Zone', min: 60, ...rule });
  assert.equal((await go(make('EI 60', 'EI 60'))).results.length, 0);
  // the door is weaker than the wall it is in; the wall has nothing stated
  let r = await go(make('EI 60', 'EI 30')); assert.deepEqual(r.results.map((x) => [x.c, x.type, x.val]), [['weak', 'IfcDoor', 30]]);
  r = await go(make('', 'EI 60')); assert.deepEqual(r.results.map((x) => [x.c, x.type, x.val]), [['weak', 'IfcWall', null]]);
  // no wall at all between two compartments
  const open = make('EI 60', 'EI 60').filter((e) => !(e.box.min.x >= 9.9 && e.box.max.x <= 10.3)); r = await go(open); assert.deepEqual(r.results.map((x) => x.c), ['openfire']);
  // size, and a room without a compartment
  r = await go(make('60', '60'), { max: 120 }); assert.deepEqual(r.results.map((x) => [x.c, x.text, Math.round(x.val)]), [['toobig', 'B', 146]]);
  r = await go(make('60', '60', '')); assert.deepEqual(r.results.map((x) => [x.c, x.name.split(' ').pop()]), [['nozone', 'One']]);
  // without names: what the rated walls enclose
  r = await go(make('60', '60'), { key: '', max: 120 }); assert.deepEqual(r.rules.r.groups.map((g) => [g.name, Math.round(g.area), g.refs.length]), [['1', 146, 2], ['2', 100, 1]]); assert.deepEqual(r.results.map((x) => x.c), ['toobig']);
  r = await go(make('60', ''), { key: '' }); assert.deepEqual(r.rules.r.groups.map((g) => g.refs.length), [3], 'a door without rating joins them');
  r = await go(make('', ''), { key: '' }); assert.equal(r.rules.r.other, 0, 'no ratings: nothing judged'); assert.equal(r.results.length, 0);
  // floors
  const up = (n) => [R('Low', [0, 0, 0, 5, 2.6, 5], zone('A')), R('High', [0, 3, 0, 5, 5.6, 5], zone('B')), el('IfcSlab', [0, 2.7, 0, 5, 3, 5], n && fire(n))];
  assert.equal((await go(up('60'))).results.length, 0); r = await go(up('30')); assert.deepEqual(r.results.map((x) => [x.c, x.type]), [['weak', 'IfcSlab']]);
});

test('a slide shares its text and what it highlights, never its picture', () => {
  const { viewpointRecord } = require('../shared-log-core.js'), vp = { id: 'v', name: 'a', note: 'b', order: 3, snapshot: 'data:x', camera: { px: 1 }, show: { gids: ['g'] } };
  assert.deepEqual(viewpointRecord(vp), { name: 'a', note: 'b', order: 3, camera: { px: 1 }, show: { gids: ['g'] } });
  const big = viewpointRecord({ ...vp, show: { gids: Array(1000).fill('0123456789012345678901') } });
  assert.equal(big.show, undefined); assert.equal(big.note, 'b'); // the slide itself still fits in the log
});
