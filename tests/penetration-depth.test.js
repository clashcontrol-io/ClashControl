'use strict';
// Locks the CW-1a real (approximate) penetration-depth estimator
// (index.html, _rayTriHit through _estimatePenetrationDepthM) against
// analytic solids with hand-computed expected answers. This replaces what
// used to be a per-triangle-pair SAT chord length (unreliable: long for
// shallow grazes between big triangles, short on finely tessellated deep
// overlaps) with vertex-inside-mesh (3-axis ray-parity majority vote) +
// true closest-point-on-surface (Ericson's algorithm), maxed over both
// sides. Extracted the same way tests/ifc-units.test.js pulls a slice out
// of the inline script.
//
// _estimatePenetrationDepthM calls the real _getBVH/_getWorldVerts, which
// are THREE.js-backed — but both check an el._bvhCache/el._wvCache field
// FIRST and return immediately if it's already populated (the normal case
// once a detection run has warmed the cache). Pre-populating those fields
// with hand-built analytic geometry exercises the exact same code path
// production uses, with zero THREE.js mocking.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const start = src.indexOf('// ── Session origin offset (engine frame)');
assert.ok(start !== -1, 'origin section not found');
const fnStart = src.indexOf('function _estimatePenetrationDepthM(elA, elB, out) {', start);
assert.ok(fnStart !== -1, '_estimatePenetrationDepthM not found');
const closeIdx = src.indexOf('  function _flushGeoCache(models) {', fnStart);
assert.ok(closeIdx !== -1, 'hit-refinement block end not found');
const _window = {};
new Function('window', src.slice(start, closeIdx) + `
  window._ccT_rayTriHit = _rayTriHit;
  window._ccT_pointInMeshBVH = _pointInMeshBVH;
  window._ccT_closestPtTriDistSq = _closestPtTriDistSq;
  window._ccT_closestDistToBVH = _closestDistToBVH;
  window._ccT_buildBVHNode = _buildBVHNode;
  window._ccT_estimatePenetrationDepthM = _estimatePenetrationDepthM;
  window._ccT_satDepthM = _ccSatDepthM;
  window._ccT_touchVerdict = _ccTouchVerdict;
`)(_window);

const _rayTriHit = _window._ccT_rayTriHit;
const _pointInMeshBVH = _window._ccT_pointInMeshBVH;
const _closestPtTriDistSq = _window._ccT_closestPtTriDistSq;
const _closestDistToBVH = _window._ccT_closestDistToBVH;
const _buildBVHNode = _window._ccT_buildBVHNode;
const _estimatePenetrationDepthM = _window._ccT_estimatePenetrationDepthM;
const _ccSatDepthM = _window._ccT_satDepthM;
const _ccTouchVerdict = _window._ccT_touchVerdict;
[_rayTriHit, _pointInMeshBVH, _closestPtTriDistSq, _closestDistToBVH, _buildBVHNode, _estimatePenetrationDepthM]
  .forEach((fn) => assert.equal(typeof fn, 'function'));

// ── Analytic solid builders ──────────────────────────────────────
// Axis-aligned box as a 12-triangle soup (2 per face), flat Float32Array,
// 9 floats/triangle — the exact same layout _getWorldTris produces.
function boxTris(x0, y0, z0, x1, y1, z1) {
  var v = {
    a: [x0, y0, z0], b: [x1, y0, z0], c: [x1, y1, z0], d: [x0, y1, z0],
    e: [x0, y0, z1], f: [x1, y0, z1], g: [x1, y1, z1], h: [x0, y1, z1],
  };
  var faces = [
    ['a', 'b', 'c'], ['a', 'c', 'd'], // z0
    ['e', 'g', 'f'], ['e', 'h', 'g'], // z1
    ['a', 'b', 'f'], ['a', 'f', 'e'], // y0
    ['d', 'c', 'g'], ['d', 'g', 'h'], // y1
    ['a', 'd', 'h'], ['a', 'h', 'e'], // x0
    ['b', 'c', 'g'], ['b', 'g', 'f'], // x1
  ];
  var out = [];
  faces.forEach(function (f) { f.forEach(function (k) { out.push(v[k][0], v[k][1], v[k][2]); }); });
  return new Float32Array(out);
}
function boxVerts(x0, y0, z0, x1, y1, z1) {
  var out = [];
  [x0, x1].forEach(function (x) { [y0, y1].forEach(function (y) { [z0, z1].forEach(function (z) { out.push(x, y, z); }); }); });
  return new Float32Array(out);
}
function buildBVH(tris) {
  var n = tris.length / 9;
  var indices = new Int32Array(n);
  for (var i = 0; i < n; i++) indices[i] = i;
  return { tris: tris, root: _buildBVHNode(tris, indices, 0, n) };
}
// A "prepared" element: pre-populated caches short-circuit _getWorldVerts/
// _getBVH before they ever touch THREE.js.
function preparedEl(x0, y0, z0, x1, y1, z1) {
  var tris = boxTris(x0, y0, z0, x1, y1, z1);
  return { _triCache: tris, _wvCache: boxVerts(x0, y0, z0, x1, y1, z1), _bvhCache: buildBVH(tris) };
}

// ── _rayTriHit ────────────────────────────────────────────────────
test('_rayTriHit: ray through triangle centroid hits at the expected t', () => {
  var tri = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]); // right triangle in z=0 plane
  var t = _rayTriHit(0.2, 0.2, -5, 0, 0, 1, tri, 0); // shoot +Z from below centroid-ish point
  assert.ok(t > 4.9 && t < 5.1, 'expected t≈5, got ' + t);
});
test('_rayTriHit: ray outside the triangle footprint misses', () => {
  var tri = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  var t = _rayTriHit(5, 5, -5, 0, 0, 1, tri, 0);
  assert.equal(t, -1);
});
test('_rayTriHit: ray parallel to the triangle plane misses (near-zero determinant)', () => {
  var tri = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]); // z=0 plane
  var t = _rayTriHit(0.2, 0.2, 0, 1, 0, 0, tri, 0); // ray travels within the plane
  assert.equal(t, -1);
});

// ── _pointInMeshBVH ───────────────────────────────────────────────
test('REGRESSION: _pointInMeshBVH: center of a unit cube is inside', () => {
  // This exact input caught a real bug during development: boxTris splits
  // each face into 2 triangles along a diagonal, and a ray cast from the
  // cube's exact center along a pure axis (1,0,0)/(0,1,0)/(0,0,1) exits
  // precisely along the +X/+Y/+Z face's diagonal - landing squarely on the
  // shared edge between that face's two triangles, on all 3 axes
  // simultaneously (the cube and the query point are both fully symmetric).
  // _rayTriHit's inclusive edge tolerance means BOTH triangles sharing that
  // edge counted it as a hit, doubling one true crossing into two - flipping
  // odd parity to even on every axis at once, so even the 3-axis majority
  // vote couldn't save it: _pointInMeshBVH returned false for the single
  // most obviously-inside point a unit cube has. Fixed by casting along
  // fixed small off-axis tilts (_PEN_RAY_DIRS) instead of pure axes -
  // exactly axis-aligned rays are the worst choice for this codebase's
  // geometry anyway, since IFC building elements are overwhelmingly
  // axis-aligned (walls, slabs, beams), which is exactly what maximizes the
  // odds of a dead-on edge graze.
  var bvh = buildBVH(boxTris(0, 0, 0, 1, 1, 1));
  assert.equal(_pointInMeshBVH(0.5, 0.5, 0.5, bvh), true);
});
test('_pointInMeshBVH: point far outside a unit cube is outside', () => {
  var bvh = buildBVH(boxTris(0, 0, 0, 1, 1, 1));
  assert.equal(_pointInMeshBVH(10, 10, 10, bvh), false);
  assert.equal(_pointInMeshBVH(-5, 0.5, 0.5, bvh), false);
});
test('_pointInMeshBVH: points just inside vs just outside each face', () => {
  var bvh = buildBVH(boxTris(0, 0, 0, 1, 1, 1));
  assert.equal(_pointInMeshBVH(0.99, 0.5, 0.5, bvh), true);
  assert.equal(_pointInMeshBVH(1.01, 0.5, 0.5, bvh), false);
  assert.equal(_pointInMeshBVH(0.5, 0.5, 0.01, bvh), true);
  assert.equal(_pointInMeshBVH(0.5, 0.5, -0.01, bvh), false);
});

// ── _closestPtTriDistSq ───────────────────────────────────────────
test('_closestPtTriDistSq: point directly above the face interior', () => {
  var tri = new Float32Array([0, 0, 0, 4, 0, 0, 0, 4, 0]); // right triangle, legs along x/y
  var d2 = _closestPtTriDistSq(1, 1, 3, tri, 0); // above a point inside the triangle
  assert.ok(Math.abs(Math.sqrt(d2) - 3) < 1e-4);
});
test('_closestPtTriDistSq: point beyond a vertex snaps to that vertex', () => {
  var tri = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  var d2 = _closestPtTriDistSq(-3, -4, 0, tri, 0); // way past vertex (0,0,0), in-plane
  assert.ok(Math.abs(Math.sqrt(d2) - 5) < 1e-4); // 3-4-5 triangle to the origin vertex
});
test('_closestPtTriDistSq: point beside an edge snaps to the edge, not a vertex', () => {
  var tri = new Float32Array([0, 0, 0, 10, 0, 0, 5, 10, 0]); // wide triangle, base on x-axis
  var d2 = _closestPtTriDistSq(5, -2, 0, tri, 0); // straight below the base's midpoint
  assert.ok(Math.abs(Math.sqrt(d2) - 2) < 1e-4);
});

// ── _closestDistToBVH ─────────────────────────────────────────────
test('_closestDistToBVH: distance from a point outside a cube face to its surface', () => {
  var bvh = buildBVH(boxTris(0, 0, 0, 1, 1, 1));
  var d = _closestDistToBVH(1.4, 0.5, 0.5, bvh); // 0.4 beyond the +X face, centered on it
  assert.ok(Math.abs(d - 0.4) < 1e-4);
});
test('_closestDistToBVH: zero at the surface itself', () => {
  var bvh = buildBVH(boxTris(0, 0, 0, 1, 1, 1));
  var d = _closestDistToBVH(1, 0.5, 0.5, bvh);
  assert.ok(d < 1e-4);
});

// ── _estimatePenetrationDepthM — separating-axis MTD estimate ──
// Since 2026-10-22 the depth is the smallest projection overlap over the box
// axes and the meshes' face normals: a translation of that length along that
// axis separates the meshes, so it is an upper bound on the true minimum
// translation distance (exact for these box pairs). It replaces the vertex-
// inside estimate, which returned null for pass-through cases (the chord /
// AABB fallbacks then reported e.g. 0.33 m for a duct whose MTD is 0.7 m).
test('two unit cubes offset on all 3 axes: penetration = the smallest overlap dimension (0.3)', () => {
  var A = preparedEl(0, 0, 0, 1, 1, 1);
  var B = preparedEl(0.7, 0.3, 0.3, 1.7, 1.3, 1.3); // overlap box: 0.3 x 0.7 x 0.7
  var depth = _estimatePenetrationDepthM(A, B);
  assert.ok(Math.abs(depth - 0.3) < 1e-6, 'expected 0.3, got ' + depth);
});
test('a post entering 0.2 into a 0.3-thick slab: MTD = pull it back out (0.2), the post is only 0.2 wide too', () => {
  var slab = preparedEl(-2, -2, 0, 2, 2, 0.3);
  var post = preparedEl(-0.1, -0.1, -1, 0.15, 0.1, 0.2); // 0.25 x 0.2 footprint, top 0.2 into the slab
  var depth = _estimatePenetrationDepthM(post, slab);
  assert.ok(Math.abs(depth - 0.2) < 1e-6, 'expected 0.2, got ' + depth);
});
test('a thin post fully THROUGH a slab (no vertex inside either solid): MTD = slide it out sideways (its width)', () => {
  var slab = preparedEl(-2, -2, 0, 2, 2, 0.3);
  var post = preparedEl(-0.1, -0.1, -1, 0.1, 0.1, 1);
  var depth = _estimatePenetrationDepthM(post, slab);
  // along z: min(1-0, 0.3-(-1)) = 1, along x/y: min(0.1+2, 2+0.1) = 2.1 -> 1
  assert.ok(Math.abs(depth - 1) < 1e-6, 'expected 1 (lift it out of the slab), got ' + depth);
});
test('a duct through a wall: MTD along the wall plane, not the chord (0.7)', () => {
  var wall = preparedEl(4.9, -2, 0, 5.1, 4, 3.2);
  var duct = preparedEl(-1, 0.6, 2.5, 9, 1.4, 2.9);
  assert.ok(Math.abs(_estimatePenetrationDepthM(duct, wall) - 0.7) < 1e-6);
});
test('one cube fully inside another: depth = push the inner one out (6)', () => {
  var outer = preparedEl(0, 0, 0, 10, 10, 10);
  var inner = preparedEl(4, 4, 4, 6, 6, 6);
  var depth = _estimatePenetrationDepthM(inner, outer);
  assert.ok(Math.abs(depth - 6) < 1e-6, 'expected 6, got ' + depth);
});

// ── Non-convex elements: push-out past a real face, not past the hull ──
// The projection estimate only sees the convex hull: 20 mm into the leg of an
// L-shaped wall used to read 480 mm, which made the clash 'through' and
// critical instead of a graze.
function prismTris(poly, tri, z0, z1) {
  var out = [], i;
  tri.forEach(function (t) {
    out.push(...poly[t[0]], z0, ...poly[t[2]], z0, ...poly[t[1]], z0, ...poly[t[0]], z1, ...poly[t[1]], z1, ...poly[t[2]], z1);
  });
  for (i = 0; i < poly.length; i++) {
    var a = poly[i], b = poly[(i + 1) % poly.length];
    out.push(...a, z0, ...b, z0, ...b, z1, ...a, z0, ...b, z1, ...a, z1);
  }
  return new Float32Array(out);
}
var rect = (x0, x1, y0, y1, z0, z1) => prismTris([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], [[0, 1, 2], [0, 2, 3]], z0, z1);
var elOf = (tris) => ({ _triCache: tris, _bvhCache: buildBVH(tris) });
var L_POLY = [[0, 0], [5, 0], [5, 0.2], [0.2, 0.2], [0.2, 5], [0, 5]], L_TRI = [[0, 1, 2], [0, 2, 3], [0, 3, 4], [0, 4, 5]];
var U_POLY = [[0, 0], [4, 0], [4, 4], [3.8, 4], [3.8, 0.2], [0.2, 0.2], [0.2, 4], [0, 4]];
var U_TRI = [[0, 1, 4], [1, 2, 3], [1, 3, 4], [0, 4, 5], [0, 5, 6], [0, 6, 7]];
var I_POLY = [[-0.15, -0.15], [0.15, -0.15], [0.15, -0.13], [0.005, -0.13], [0.005, 0.13], [0.15, 0.13], [0.15, 0.15], [-0.15, 0.15], [-0.15, 0.13], [-0.005, 0.13], [-0.005, -0.13], [-0.15, -0.13]];
var I_TRI = [[0, 1, 2], [0, 2, 3], [0, 3, 10], [0, 10, 11], [10, 3, 4], [10, 4, 9], [9, 4, 5], [9, 5, 6], [9, 6, 7], [9, 7, 8]];
var NON_CONVEX = [
  ['duct 20 mm into the leg of an L-shaped wall', prismTris(L_POLY, L_TRI, 0, 3), rect(0.18, 0.48, 0.5, 4.5, 1, 1.3), 0.02],
  ['duct 20 mm into the inner face of a U-shaped core', prismTris(U_POLY, U_TRI, 0, 3), rect(0.18, 0.48, 0.5, 3.9, 1, 1.3), 0.02],
  ['pipe 4 mm into the web of an I-section', prismTris(I_POLY, I_TRI, 0, 6), rect(0.001, 0.101, -0.05, 0.05, 1, 4), 0.004],
];
test('non-convex elements: the depth is the real push-out, in both argument orders', () => {
  NON_CONVEX.forEach(function (c) {
    [[c[1], c[2]], [c[2], c[1]]].forEach(function (p) {
      var depth = _estimatePenetrationDepthM(elOf(p[0]), elOf(p[1]));
      assert.ok(Math.abs(depth - c[3]) < 1e-6, c[0] + ': expected ' + c[3] + ', got ' + depth);
    });
  });
});
test('a duct straight through the leg of an L-shaped wall stays a deep clash', () => {
  // 0.3 x 0.3 x 4 m along x through the leg: down below the wall (z) is shortest
  var depth = _estimatePenetrationDepthM(elOf(prismTris(L_POLY, L_TRI, 0, 3)), elOf(rect(-2, 2, 2, 2.3, 1, 1.3)));
  assert.ok(Math.abs(depth - 1.3) < 1e-6, 'expected 1.3, got ' + depth);
});
test('an open non-convex mesh has no defined inside: the hull value is kept', () => {
  var open = prismTris(L_POLY, L_TRI, 0, 3).slice(9);
  var depth = _estimatePenetrationDepthM(elOf(open), elOf(rect(0.18, 0.48, 0.5, 4.5, 1, 1.3)));
  assert.ok(Math.abs(depth - 0.48) < 1e-6, 'expected 0.48, got ' + depth);
});
test('random non-convex pairs: never above the hull value, and the exact oracle confirms the push separates', () => {
  const O = require('./_oracle-exact.js');
  const s0 = 20261223; let seed = s0;
  const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const shapes = [prismTris(L_POLY, L_TRI, 0, 3), prismTris(U_POLY, U_TRI, 0, 3), prismTris(I_POLY, I_TRI, 0, 3)];
  let tightened = 0;
  for (let i = 0; i < 60; i++) {
    const host = shapes[i % 3], small = i % 3 === 2;
    const a = rnd() * 6.283, c = Math.cos(a), s = Math.sin(a), o = small ? [rnd() * 0.3 - 0.15, rnd() * 0.3 - 0.15, 1] : [rnd() * 4, rnd() * 4, 1];
    const k = small ? 0.05 : 0.3, other = rect(-k, k, -k, k, 0, 0.4).map((v, j, t) => (j % 3 === 0 ? c * v - s * t[j + 1] : j % 3 === 1 ? s * t[j - 1] + c * v : v) + o[j % 3]);
    const A = elOf(host), B = elOf(other);
    if (_ccTouchVerdict(A, B) !== 'crossing') continue;
    const hull = _ccSatDepthM(A, B), out = {};
    const depth = _estimatePenetrationDepthM(A, B, out);
    assert.ok(depth <= hull, `pair ${i}: ${depth} above the hull value ${hull}`);
    if (!(depth < hull)) continue;
    tightened++;
    // 0.2 mm further so a touching result counts as separated
    const d = out.dir, moved = other.map((v, j) => v + d[j % 3] * (depth + 2e-4));
    const category = O.classifyPair(host, moved).category;
    assert.ok(['clearance', 'separate', 'contact'].includes(category), `pair ${i}: ${category} after the push`);
  }
  assert.ok(tightened >= 10, 'only ' + tightened + ' pairs exercised the push-out');
});
