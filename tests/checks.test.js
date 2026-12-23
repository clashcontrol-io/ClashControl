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
