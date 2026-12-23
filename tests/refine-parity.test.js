'use strict';
// Engine.narrow (engine/src/refine.rs, in the committed WASM) answers one
// pair completely: surface hit, clearance, crossing-or-contact, containment,
// depth. Every number must be bit-identical to index.html's own functions —
// on shapes chosen to reach every branch (holes, T-junctions, L and I
// profiles, nesting in closed and open shapes, flush faces, far coordinates).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const body = html.slice(html.indexOf('var _ttIvalA = new Float64Array(8)'), html.indexOf('function _flushGeoCache(models)'));
const js = new Function('window', '_DETECT_CHUNK_SIZE', '_getWorldTris', '_getBVH', '_bvhLRU', '_ccFrameBox', body +
  '; return {_buildBVHForTris,_meshesIntersect,_meshMinDist,_ccMinDistSeedSq,_ccTouchVerdict,_ccContainment,_estimatePenetrationDepthM,_NP_REC};')(
  { _ccSafetyMigrations: null }, 80, (e) => e.tris,
  (e) => (e.bvh === undefined ? (e.bvh = js._buildBVHForTris(e.tris)) : e.bvh), new Map(), (e) => e.box);

let seed = 77;
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const between = (a, b) => a + (b - a) * rnd();

// Extruded profile (counter-clockwise points), caps as a fan from corner `fan`.
function extrude(p, z0, z1, { open = false, split = false, flip = false, fan = 0 } = {}) {
  const t = [], n = p.length, P = (i, z) => [p[i % n][0], p[i % n][1], z];
  const tri = (a, b, c) => (flip ? t.push(...a, ...c, ...b) : t.push(...a, ...b, ...c));
  for (let i = 0; i < n; i++) {
    const a = P(i, z0), b = P(i + 1, z0), c = P(i + 1, z1), d = P(i, z1);
    if (split && i === 0) { // extra corner halfway one edge: a T-junction
      const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, z0];
      tri(a, m, d); tri(m, c, d); tri(m, b, c);
    } else { tri(a, b, c); tri(a, c, d); }
  }
  for (let i = 1; i < n - 1; i++) {
    tri(P(fan, z0), P(fan + i + 1, z0), P(fan + i, z0));
    if (!open) tri(P(fan, z1), P(fan + i, z1), P(fan + i + 1, z1));
  }
  return t;
}
const rect = (x0, x1, y0, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const ell = [[0, 0], [2, 0], [2, 0.3], [0.3, 0.3], [0.3, 2], [0, 2]];
const ring = (r, k) => Array.from({ length: k }, (_, i) => [r * Math.cos(2 * Math.PI * i / k), r * Math.sin(2 * Math.PI * i / k)]);
function beam(h, b, tf, tw, z0, z1) { // I profile from three closed boxes sharing edges
  return [...extrude(rect(-b / 2, b / 2, -h / 2, -h / 2 + tf), z0, z1), ...extrude(rect(-tw / 2, tw / 2, -h / 2 + tf, h / 2 - tf), z0, z1), ...extrude(rect(-b / 2, b / 2, h / 2 - tf, h / 2), z0, z1)];
}
function place(t, a, d) { // turn about z then x, then move
  const [c, s, e, f] = [Math.cos(a[0]), Math.sin(a[0]), Math.cos(a[1]), Math.sin(a[1])], o = new Float32Array(t.length);
  for (let i = 0; i < t.length; i += 3) {
    const x = c * t[i] - s * t[i + 1], y = s * t[i] + c * t[i + 1], z = t[i + 2];
    o[i] = x + d[0]; o[i + 1] = e * y - f * z + d[1]; o[i + 2] = f * y + e * z + d[2];
  }
  return o;
}
function shapes(far) {
  const kinds = [
    () => extrude(rect(0, 1, 0, 1), 0, 1), () => extrude(rect(0, 1, 0, 1), 0, 1, { flip: true }),
    () => extrude(rect(0.25, 0.75, 0.25, 0.75), 0.25, 0.75), () => extrude(rect(-1, 2, -1, 2), -1, 2, { open: true }),
    () => extrude(rect(-1, 2, -1, 2), -1, 2), () => extrude(rect(0, 1, 0, 1), 0, 1, { split: true }),
    () => extrude(ell, 0, 1), () => extrude(ell, 0, 0.5, { flip: true }), () => extrude(ring(0.4, 24), -1, 3),
    () => extrude(ring(0.05, 12), -2, 2), () => beam(0.4, 0.3, 0.02, 0.01, -1, 3),
    () => Array.from({ length: 9 * (1 + Math.floor(rnd() * 9)) }, () => between(-1, 1)),
    () => [...extrude(rect(0, 1, 0, 1), 0, 1), 0, 0, 0, 0, 0, 0, 1, 1, 1]
  ];
  const out = [new Float32Array(0)];
  for (const f of kinds) {
    out.push(place(f(), [0, 0], [far, 0, 0]), place(f(), [0, 0], [far + 1, 0, 0]), place(f(), [0, 0], [far + 0.98, 0, 0]));
    for (let k = 0; k < 3; k++) out.push(place(f(), [between(0, 6), between(0, 6)], [far + between(-1, 1), between(-1, 1), between(-1, 1)]));
  }
  return out;
}
function boxOf(t) {
  const m = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < t.length; i++) { m[i % 3] = Math.min(m[i % 3], t[i]); m[3 + (i % 3)] = Math.max(m[3 + (i % 3)], t[i]); }
  return m;
}

let mod = null;
async function engine() {
  if (!mod) {
    const dir = path.join(__dirname, '..', 'addons', 'wasm-engine-pkg');
    mod = await import(pathToFileURL(path.join(dir, 'clashcontrol_engine.js')).href);
    await mod.default({ module_or_path: fs.readFileSync(path.join(dir, 'clashcontrol_engine_bg.wasm')) });
  }
  return new mod.Engine();
}

for (const far of [0, 137.25, -5400]) {
  test(`Engine.narrow === the JavaScript, all shape pairs at x = ${far}`, async () => {
    const eng = await engine(), seen = { hit: 0, contact: 0, nested: 0, open: 0, pushed: 0, gap: 0, beyond: 0 };
    const els = shapes(far).map((tris, id) => {
      const b = boxOf(tris);
      eng.register(id, tris); assert.ok(eng.set_boxes(id, new Float64Array([...b, ...b])));
      return { id, tris, box: { min: { x: b[0], y: b[1], z: b[2] }, max: { x: b[3], y: b[4], z: b[5] } } };
    });
    for (const a of els) for (const b of els) {
      if (a === b) continue;
      const flags = 4 + [3, 1, 2, 3][(a.id + 2 * b.id) % 4], tol = [0.05, 0, 0.5][(a.id * b.id) % 3];
      const r = eng.narrow(a.id, b.id, flags, js._ccMinDistSeedSq(tol));
      const w = new Array(js._NP_REC).fill(0), what = `pair ${a.id},${b.id} flags ${flags}`;
      const touch = () => { const c = js._ccTouchVerdict(a, b) === 'crossing'; w[12] |= c ? 3 : 1; seen[c ? 'hit' : 'contact']++; return c; };
      let hit = false, c = null, depth = false;
      if (flags & 1) { hit = js._meshesIntersect(a, b); w[0] |= hit ? 3 : 1; if (hit) w.splice(1, 4, ...hit); }
      if ((flags & 2) && !hit) {
        const p = [0, 0, 0, 0, 0, 0]; w[0] |= 4; w[5] = js._meshMinDist(a, b, tol, p);
        if (w[5] === Infinity) seen.beyond++; else { seen.gap++; w.splice(6, 6, ...p); }
      }
      if (hit) depth = touch();
      else if ((flags & 1) || !(w[5] <= 0)) {
        c = js._ccContainment(a, b); w[12] |= 4;
        if (c) { w[12] |= 8 | (c.open ? 32 : 0) | (c.inner === 'B' ? 64 : 0); w.splice(14, 3, ...c.pt); depth = !!(flags & 1) && !c.open; seen[c.open ? 'open' : 'nested']++; }
      }
      if ((flags & 2) && !hit && (!c || c.open) && w[5] === 0 && touch() && (flags & 1)) depth = true;
      if (depth) { const o = {}, d = js._estimatePenetrationDepthM(a, b, o); w[12] |= 16; w[13] = d === null ? NaN : d; if (o.dir) seen.pushed++; }
      for (let i = 0; i < w.length; i++) assert.ok(Object.is(r[i] + 0, w[i] + 0), `${what} [${i}]: ${r[i]} != ${w[i]}`);
    }
    for (const k in seen) assert.ok(seen[k] > 5, 'every branch must be reached: ' + JSON.stringify(seen));
  });
}

test('Engine.narrow leaves what it cannot judge to the JavaScript', async () => {
  const eng = await engine(), t = place(extrude(rect(0, 1, 0, 1), 0, 1), [0, 0], [0, 0, 0]);
  eng.register(1, t); eng.register(2, t);
  assert.strictEqual(eng.narrow(1, 9, 7, 0.01), undefined);
  assert.strictEqual(eng.narrow(1, 2, 7, 0.01)[0], 0, 'no boxes');
  const bad = t.slice(); bad[4] = NaN;
  eng.register(3, bad);
  const b = new Float64Array(12); eng.set_boxes(1, b); eng.set_boxes(3, b);
  assert.strictEqual(eng.narrow(1, 3, 7, 0.01)[0], 0, 'non-finite');
  assert.strictEqual(eng.set_boxes(9, b), false);
});
