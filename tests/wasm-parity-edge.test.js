'use strict';
// Edge-case differential parity: the committed WASM engine against the JS
// reference (index.html _ccJsMeshIntersectRef) on inputs wasm-parity.test.js
// does not reach. Each pinned case is the smallest input found that tells one
// specific plausible drift apart (a tie rule, an epsilon, a summation order)
// which the other parity tests let through; the seeded families cover the
// neighbourhood. Values are compared with Object.is, so -0 vs +0 counts.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const pkgDir = path.join(REPO, 'addons', 'wasm-engine-pkg');

async function loadWasm() {
  const mod = await import(path.join(pkgDir, 'clashcontrol_engine.js'));
  await mod.default({ module_or_path: fs.readFileSync(path.join(pkgDir, 'clashcontrol_engine_bg.wasm')) });
  return mod;
}

// Same source slice as wasm-parity.test.js loadJsReference().
function loadRef() {
  const full = fs.readFileSync(path.join(REPO, 'index.html'), 'utf8');
  const start = full.indexOf('var _ttIvalA = new Float64Array(8)');
  const marker = full.indexOf('window._ccJsMeshIntersectRef = {');
  const end = full.indexOf('\n  };\n\n  // ── Point-to-surface distance helpers', marker);
  assert.ok(start !== -1 && marker !== -1 && end !== -1, 'could not locate the JS kernel in index.html — extraction is stale');
  const window = {};
  new Function('window', '_DETECT_CHUNK_SIZE', '_getWorldTris', '_getBVH', '_bvhLRU', '_ccFrameBox',
    full.slice(start, end + '\n  };'.length))(window, 80, () => [], () => null, new Map(), (el) => el.box);
  return window._ccJsMeshIntersectRef;
}

function mulberry32(seed) {
  let a = seed | 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertSame(got, want, label) {
  assert.strictEqual(got.length, want.length, `${label}: length`);
  for (let i = 0; i < want.length; i++) {
    if (!Object.is(got[i], want[i])) assert.fail(`${label}[${i}]: WASM ${got[i]} but JS ${want[i]} (compared with Object.is)`);
  }
}

// Every WASM entry point on one pair: free functions, batch and the Engine
// (ids 1/2 are re-registered with new meshes on every call).
function comparePair(ref, mod, eng, name, tA, tB) {
  const a = Float32Array.from(tA), b = Float32Array.from(tB);
  const hit = ref.intersectRaw(a, b);
  const raw = hit ? hit.pts.concat(hit.depth) : [];
  assertSame(mod.mesh_intersect_raw(a, b), raw, name + ' intersect');
  assertSame(mod.batch_intersect_raw(a, b, new Uint32Array([0, b.length])),
    [0, hit ? hit.depth : 0, hit ? hit.pts.length : 0].concat(hit ? hit.pts : []), name + ' batch');
  const dist = ref.minDist(a, b), seed = ref.seedSq(0.05), within = ref.minDist(a, b, seed);
  assertSame(mod.mesh_min_distance(a, b), dist, name + ' min-distance');
  assertSame(mod.mesh_min_distance_within(a, b, seed), within, name + ' min-distance within');
  eng.register(1, a); eng.register(2, b);
  assertSame(eng.intersect(1, 2), raw, name + ' Engine.intersect');
  assertSame(eng.min_distance(1, 2), dist, name + ' Engine.min_distance');
  assertSame(eng.min_distance_within(1, 2, seed), within, name + ' Engine.min_distance_within');
  assertSame(eng.bvh_flat(1), ref.bvhFlat(a), name + ' Engine.bvh_flat');
  return raw.length > 0;
}

const PINNED = [
  ['area cutoff of triangle B (nl2 < 1e-24)', [0, 0, 1, 0, 0, 0, 0, 1, 0], [0, 0, 0, 0, 0, 0.000002, -0.000003, 0, 0]],
  ['area cutoff of triangle A (nl1 < 1e-24)', [0, 0, -0.000004, 0, 0, 0, 0, 0.000003, 0.000002], [0, 0, 0, 0, 1, 0, 1, 0, 0]],
  ['projection axis tie |Dx| = |Dy|', [0, -1, 1, 0, -1, 0, -3, 2, -3], [1, 0, 0, -2, 0, -1, 1, 2, -1]],
  ['equal interval lengths: A wins', [0, 0, 1, -1, -1, 1, 0, 1, 0], [-1, 0, 1, 0, 0, 1, 0, -1, 0]],
  ['short-interval cutoff (len < 1e-12)', [0, 0, 0, 9.37696676e-9, 0, 0, 0, 0, 1], [0, 0, 0, 0, -1, 0, 8.62878213e-9, 0, 0]],
  ['BVH split key is (v0 + v1) + v2 in f64', [1, -1, 1, 0, 0, 1, 0, -1, 0],
    [-1, 0, 0, 3e-9, 0, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3e-9, 0, 0, 0, 0, 1, 1, -1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
  ['vertex region tie d4 = d3', [1, 0, -1, -1.11022302e-16, 2, -2, 0, 0, 0], [1, 1000001, 0, -1.11022302e-16, 2, -2, -1, 0, 0]],
  ['degenerate segment cutoff (1e-15)', [0, 0, 0, 0, 1, 0, 1, 0, 0], [0, 0, 0.000004, 0, 0, 1, 0.000003, -0.000001, 0]],
  ['degenerate segment of A keeps s = 0', [1.74859369, 0, 0, 0.724410355, 0.00818938948, -0.0548955202, 0.724410355, 0.00818938855, -0.0548955277],
    [-1, -1, 0, 0.535915494, 1, 0, -0.202934772, -1, -0.539534509]],
  ['rounding margin of the edge-edge skip bound', [0, 1, 1, 0, 0, -2, 0, -1, 1, 0, 0, 0, 0, 0, 0, -1, 2, 0],
    [-1, 2, -1.11022302e-16, -1, 0, -1, 0, 1, -2, 0, 0, 0, 0, 0, -1, 0, 0, 0]],
];

test('pinned minimal inputs: one per drift the other parity tests cannot see', async () => {
  const mod = await loadWasm(), ref = loadRef(), eng = new mod.Engine();
  for (const [name, a, b] of PINNED) comparePair(ref, mod, eng, name, a, b);
  eng.free();
});

const FAMILIES = {
  // small integer coordinates with signed zeros: shared vertices and edges,
  // equal |normal components|, equal interval lengths
  lattice(r, int) {
    const mesh = () => Array.from({ length: 9 * int(1, 10) }, () => { const v = int(-2, 2); return v === 0 && r() < 0.5 ? -0 : v; });
    return [mesh(), mesh()];
  },
  // micrometre triangles, around the 1e-24 area and 1e-15 segment cutoffs
  micro(r, int) {
    const mesh = () => Array.from({ length: 9 * int(1, 8) }, () => int(-4, 4) * 1e-6);
    return [mesh(), mesh()];
  },
  // crossing slivers 10 nm to 1 um wide: the short-interval branch
  sliver(r, int) {
    const w = [1e-8, 5e-8, 1e-6][int(0, 2)];
    const mesh = (swap) => {
      const t = [];
      for (let i = int(1, 4); i > 0; i--) {
        const x = r() * w * 2;
        for (const [px, l] of [[x, -1 - r()], [x + w * r(), -1 - r()], [x + w * r(), 1 + r()]]) t.push(...(swap ? [px, l, 0] : [px, 0, l]));
      }
      return t;
    };
    return [mesh(false), mesh(true)];
  },
  // round coordinates with 1e-16..1e-9 float noise: f64 sums stop being associative
  noise(r, int) {
    const off = [0, 57, 1000][int(0, 2)], eps = [6.938894e-16, -1.1102230246251565e-16, 3e-9, 1e-12];
    const mesh = () => Array.from({ length: 9 * int(5, 16) }, (_, i) =>
      r() < 0.35 ? eps[int(0, 3)] : int(-2, 2) + (i % 3 !== 2 && r() < 0.5 ? off : 0));
    return [mesh(), mesh()];
  },
  // triangle soup at georeferenced offsets, where f32 spacing is 8 mm to 1 m
  georeferenced(r, int) {
    const m = [1e5, 1e6, 1e7][int(0, 2)], off = [r() * m, r() * m, r() * 100];
    const mesh = () => Array.from({ length: 9 * int(1, 12) }, (_, i) => off[i % 3] + (r() - 0.5) * 6);
    return [mesh(), mesh()];
  },
  // zero-area and repeated triangles mixed with ordinary ones
  degenerate(r, int) {
    const mesh = () => {
      const t = [];
      for (let i = int(1, 8); i > 0; i--) {
        const q = Array.from({ length: 9 }, () => (r() - 0.5) * 4);
        const kind = int(0, 3);
        for (let k = 0; k < 3; k++) {
          if (kind === 0) q[3 + k] = q[k];
          if (kind === 1) q[6 + k] = (q[k] + q[3 + k]) / 2;
        }
        for (let c = kind === 2 ? 3 : 1; c > 0; c--) t.push(...q);
      }
      return t;
    };
    return [mesh(), mesh()];
  },
};

for (const [family, make] of Object.entries(FAMILIES)) {
  test(`seeded ${family} meshes: every WASM entry point equals the JS reference bit for bit`, async () => {
    const mod = await loadWasm(), ref = loadRef(), eng = new mod.Engine();
    const r = mulberry32(20261223), int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
    let hits = 0;
    for (let i = 0; i < 400; i++) if (comparePair(ref, mod, eng, family + i, ...make(r, int))) hits++;
    eng.free();
    assert.ok(hits >= 20, `${family}: fixture must produce real hits (${hits}/400)`);
  });
}
