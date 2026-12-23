//! Hit refinement: crossing or mere contact, containment, penetration depth.
//! Operation-for-operation port of index.html's `_ccMeshTopo` …
//! `_estimatePenetrationDepthM` and of the worker's `_wkRefine` / `_runJob`
//! (same names in snake case, same f64 arithmetic order, same iteration
//! orders), so every value is bit-identical to the JS reference —
//! tests/refine-parity.test.js. Meshes with a non-finite coordinate or a
//! broken length are left to the JS (`narrow` returns rf = 0 for them).

use crate::bvh::{BvhKind, BvhNode};
use crate::RegisteredMesh;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

const CONTACT_TOL_M: f64 = 1e-4;
const CONTACT_TOL_REL: f64 = 4.8e-7;
// Work limits. The browser's equal the JavaScript's; on a computer's own cores
// (`native`) they are far higher, so depth and nesting are judged more exactly
// on very detailed shapes. A higher limit can only make a depth tighter.
const fn limit(browser: usize, native: usize) -> usize { if cfg!(feature = "native") { native } else { browser } }
const REFINE_MAX_VERTS: usize = limit(4096, usize::MAX);
const SAT_MAX_AXES: usize = limit(128, 1024);
const TJUNCTION_MAX_EDGES: usize = limit(512, 8192);
const CONVEX_MAX_WORK: usize = limit(2_000_000, 200_000_000);
const PUSH_MAX_CHECKS: usize = limit(24, 2048);
const MI_MARGIN: f64 = 0.01;
/// Floats per `narrow` record (JS `_NP_REC`).
pub const REC: usize = 17;

type V3 = [f64; 3];

/// JS `Math.round` (halves go up), with -0 as 0: only used for group keys.
fn js_round(x: f64) -> u64 {
    let f = x.floor();
    ((if x - f >= 0.5 { f + 1.0 } else { f }) + 0.0).to_bits()
}
#[inline(always)]
fn min(a: f64, b: f64) -> f64 { if a < b { a } else { b } }
#[inline(always)]
fn max(a: f64, b: f64) -> f64 { if a > b { a } else { b } }

/// Per-mesh data the refinement caches, built on first use.
#[derive(Default)]
pub struct Cache {
    /// Engine-frame box and world box, `[min xyz, max xyz]` each.
    pub boxes: Option<[f64; 12]>,
    usable: OnceLock<bool>,
    topo: OnceLock<Topo>,
}
pub struct Topo {
    closed: bool,
    orient: i32,
    verts: Vec<f32>,
    axes: OnceLock<Vec<V3>>,
    ext: OnceLock<Vec<[f64; 2]>>,
    convex: OnceLock<bool>,
}

/// A mesh as it is, or moved by a vector (JS builds a moved copy; adding the
/// vector on access gives the same numbers without one).
trait Geo: Copy {
    fn vert(self, i: usize) -> V3;
    fn mn(self, n: &BvhNode) -> V3;
    fn mx(self, n: &BvhNode) -> V3;
    #[inline(always)]
    fn tri(self, t: usize) -> [V3; 3] { [self.vert(t * 3), self.vert(t * 3 + 1), self.vert(t * 3 + 2)] }
}
#[inline(always)]
fn wide(v: &[f32; 3]) -> V3 { [v[0] as f64, v[1] as f64, v[2] as f64] }
#[inline(always)]
fn at(p: &[f32], i: usize) -> V3 { [p[i * 3] as f64, p[i * 3 + 1] as f64, p[i * 3 + 2] as f64] }
#[inline(always)]
fn add(a: V3, d: V3) -> V3 { [a[0] + d[0], a[1] + d[1], a[2] + d[2]] }

#[derive(Clone, Copy)]
struct Still<'a>(&'a [f32]);
impl Geo for Still<'_> {
    #[inline(always)]
    fn vert(self, i: usize) -> V3 { at(self.0, i) }
    #[inline(always)]
    fn mn(self, n: &BvhNode) -> V3 { wide(&n.mn) }
    #[inline(always)]
    fn mx(self, n: &BvhNode) -> V3 { wide(&n.mx) }
}
#[derive(Clone, Copy)]
struct Moved<'a>(&'a [f32], V3);
impl Geo for Moved<'_> {
    #[inline(always)]
    fn vert(self, i: usize) -> V3 { add(at(self.0, i), self.1) }
    #[inline(always)]
    fn mn(self, n: &BvhNode) -> V3 { add(wide(&n.mn), self.1) }
    #[inline(always)]
    fn mx(self, n: &BvhNode) -> V3 { add(wide(&n.mx), self.1) }
}

fn sub(a: V3, b: V3) -> V3 { [a[0] - b[0], a[1] - b[1], a[2] - b[2]] }
fn dot(a: V3, b: V3) -> f64 { a[0] * b[0] + a[1] * b[1] + a[2] * b[2] }
fn cross(u: V3, w: V3) -> V3 {
    [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]
}
fn len(a: V3) -> f64 { (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt() }

// ── Point against mesh ──────────────────────────────────────────────

fn closest_pt_tri_dist_sq(p: V3, t: [V3; 3]) -> f64 {
    let [a, b, c] = t;
    let (ab, ac, ap) = (sub(b, a), sub(c, a), sub(p, a));
    let (d1, d2) = (dot(ab, ap), dot(ac, ap));
    if d1 <= 0.0 && d2 <= 0.0 { return dot(ap, ap); }
    let bp = sub(p, b);
    let (d3, d4) = (dot(ab, bp), dot(ac, bp));
    if d3 >= 0.0 && d4 <= d3 { return dot(bp, bp); }
    let on = |o: V3, d: V3, k: f64| {
        let q = [o[0] + d[0] * k - p[0], o[1] + d[1] * k - p[1], o[2] + d[2] * k - p[2]];
        dot(q, q)
    };
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 { return on(a, ab, d1 / (d1 - d3)); }
    let cp = sub(p, c);
    let (d5, d6) = (dot(ab, cp), dot(ac, cp));
    if d6 >= 0.0 && d5 <= d6 { return dot(cp, cp); }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 { return on(a, ac, d2 / (d2 - d6)); }
    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0 {
        return on(b, sub(c, b), (d4 - d3) / ((d4 - d3) + (d5 - d6)));
    }
    let denom = 1.0 / (va + vb + vc);
    let (v, w) = (vb * denom, vc * denom);
    let q = [
        a[0] + ab[0] * v + ac[0] * w - p[0],
        a[1] + ab[1] * v + ac[1] * w - p[1],
        a[2] + ab[2] * v + ac[2] * w - p[2],
    ];
    dot(q, q)
}

fn closest_within<G: Geo>(n: &BvhNode, g: G, p: V3, best: &mut f64, tau: f64) -> bool {
    let (mn, mx) = (g.mn(n), g.mx(n));
    let gap = |c: usize| max(max(mn[c] - p[c], 0.0), p[c] - mx[c]);
    let d = [gap(0), gap(1), gap(2)];
    if dot(d, d) >= *best { return false; }
    match &n.kind {
        BvhKind::Leaf { indices } => {
            for &i in indices.as_slice() {
                let d2 = closest_pt_tri_dist_sq(p, g.tri(i));
                if d2 < *best {
                    *best = d2;
                    if d2.sqrt() <= tau { return true; }
                }
            }
            false
        }
        BvhKind::Inner { children, .. } => {
            closest_within(&children[0], g, p, best, tau) || closest_within(&children[1], g, p, best, tau)
        }
    }
}
fn farther_than<G: Geo>(root: &BvhNode, g: G, p: V3, tau: f64) -> bool {
    let mut best = f64::INFINITY;
    !closest_within(root, g, p, &mut best, tau)
}

fn ray_tri_hit(o: V3, d: V3, t: [V3; 3]) -> f64 {
    let (e1, e2) = (sub(t[1], t[0]), sub(t[2], t[0]));
    let p = cross(d, e2);
    let det = dot(e1, p);
    if det > -1e-12 && det < 1e-12 { return -1.0; }
    let inv = 1.0 / det;
    let s = sub(o, t[0]);
    let u = dot(s, p) * inv;
    if u < -1e-9 || u > 1.0 + 1e-9 { return -1.0; }
    let q = cross(s, e1);
    let v = dot(d, q) * inv;
    if v < -1e-9 || u + v > 1.0 + 1e-9 { return -1.0; }
    dot(e2, q) * inv
}
fn ray_count<G: Geo>(n: &BvhNode, g: G, o: V3, d: V3, inv: V3) -> u32 {
    let (mn, mx) = (g.mn(n), g.mx(n));
    let (mut lo, mut hi) = (f64::NEG_INFINITY, f64::INFINITY);
    for c in 0..3 {
        let (a, b) = ((mn[c] - o[c]) * inv[c], (mx[c] - o[c]) * inv[c]);
        lo = max(lo, min(a, b));
        hi = min(hi, max(a, b));
    }
    if !(hi >= max(lo, 0.0)) { return 0; }
    match &n.kind {
        BvhKind::Leaf { indices } => {
            indices.as_slice().iter().filter(|&&i| ray_tri_hit(o, d, g.tri(i)) > 1e-7).count() as u32
        }
        BvhKind::Inner { children, .. } => ray_count(&children[0], g, o, d, inv) + ray_count(&children[1], g, o, d, inv),
    }
}
fn point_in_mesh<G: Geo>(root: &BvhNode, g: G, p: V3) -> bool {
    let mut votes = 0;
    for raw in [[1.0, 0.0131, 0.0177], [0.0149, 1.0, 0.0163], [0.0121, 0.0139, 1.0]] {
        let l = len(raw);
        let d = [raw[0] / l, raw[1] / l, raw[2] / l];
        if ray_count(root, g, p, d, [1.0 / d[0], 1.0 / d[1], 1.0 / d[2]]) & 1 == 1 { votes += 1; }
    }
    votes >= 2
}

// ── Topology ────────────────────────────────────────────────────────

fn odd_edges_cancel(verts: &[f32], e: &[(usize, usize)]) -> bool {
    let mut m = 0.0f64;
    for &v in verts { m = max(m, (v as f64).abs()); }
    let eps = 1e-5 + CONTACT_TOL_REL * m;
    let mut done = vec![false; e.len()];
    for i in 0..e.len() {
        if done[i] { continue; }
        let p = at(verts, e[i].0);
        let mut u = sub(at(verts, e[i].1), p);
        let l = len(u);
        if !(l > eps) { return false; }
        for c in &mut u { *c /= l; }
        let mut seg: Vec<(f64, f64)> = Vec::new();
        for j in i..e.len() {
            if done[j] { continue; }
            let along = |v: usize| {
                let w = sub(at(verts, v), p);
                let t = dot(w, u);
                let r = [w[0] - t * u[0], w[1] - t * u[1], w[2] - t * u[2]];
                if dot(r, r) > eps * eps { None } else { Some(t) }
            };
            if let (Some(a), Some(b)) = (along(e[j].0), along(e[j].1)) {
                done[j] = true;
                seg.push(if a < b { (a, b) } else { (b, a) });
            }
        }
        let mut bp: Vec<f64> = seg.iter().flat_map(|s| [s.0, s.1]).collect();
        bp.sort_by(f64::total_cmp);
        let mut ub: Vec<f64> = Vec::new();
        for j in 0..bp.len() {
            if j == 0 || bp[j] - bp[j - 1] > eps { ub.push(bp[j]); } else { *ub.last_mut().unwrap() = bp[j]; }
        }
        let mut cov = vec![0i32; ub.len()];
        for s in &seg {
            cov[ub.iter().position(|&b| !(b < s.0 - eps)).unwrap()] += 1;
            cov[ub.iter().position(|&b| !(b < s.1)).unwrap()] -= 1;
        }
        let mut c = 0;
        for k in &cov[..cov.len() - 1] {
            c += k;
            if c & 1 != 0 { return false; }
        }
    }
    true
}

fn hash(parts: &[i32]) -> usize {
    parts.iter().zip([73856093i32, 19349663, 83492791]).fold(0i32, |h, (p, k)| h ^ p.wrapping_mul(k)) as usize
}

impl Topo {
    fn build(tris: &[f32]) -> Topo {
        let nc = tris.len() / 3;
        let n = nc / 3;
        // Weld by exact position. The table sizes and probe order are the JS
        // ones: the odd edges below are listed in slot order.
        let (mut cap, mut ecap) = (16usize, 16usize);
        while cap < nc * 2 { cap <<= 1; }
        while ecap < n * 6 { ecap <<= 1; }
        const FREE: u32 = u32::MAX;
        let mut slots = vec![FREE; cap];
        let mut verts: Vec<f32> = Vec::new();
        let mut vi = Vec::with_capacity(nc);
        for c in tris.chunks_exact(3) {
            let key = [c[0] + 0.0, c[1] + 0.0, c[2] + 0.0].map(|x| x.to_bits() as i32);
            let mut h = hash(&key) & (cap - 1);
            loop {
                let id = slots[h];
                if id == FREE {
                    slots[h] = (verts.len() / 3) as u32;
                    vi.push(slots[h]);
                    verts.extend_from_slice(c);
                    break;
                }
                // f32 equality: finite, and -0 == 0 as in the key
                if verts[id as usize * 3..id as usize * 3 + 3] == *c {
                    vi.push(id);
                    break;
                }
                h = (h + 1) & (cap - 1);
            }
        }
        #[derive(Clone, Copy)]
        struct Edge { lo: u32, hi: u32, n: u32, dirs: u8 }
        let mut edges = vec![Edge { lo: FREE, hi: 0, n: 0, dirs: 0 }; ecap];
        let (mut any, mut consistent, mut odd_live) = (false, true, 0i64);
        for t in vi.chunks_exact(3) {
            if t[0] == t[1] || t[1] == t[2] || t[0] == t[2] { continue; }
            for k in 0..3 {
                let (p, q) = (t[k], t[(k + 1) % 3]);
                let (lo, hi, bit) = if p < q { (p, q, 1) } else { (q, p, 2) };
                let mut h = hash(&[lo as i32, hi as i32]) & (ecap - 1);
                while edges[h].lo != FREE && !(edges[h].lo == lo && edges[h].hi == hi) { h = (h + 1) & (ecap - 1); }
                let e = &mut edges[h];
                e.lo = lo;
                e.hi = hi;
                e.n += 1;
                any = true;
                odd_live += if e.n & 1 == 1 { 1 } else { -1 };
                if e.dirs & bit != 0 { consistent = false; }
                e.dirs |= bit;
            }
        }
        let closed = any && (odd_live == 0 || (odd_live as usize <= TJUNCTION_MAX_EDGES && {
            let odd: Vec<_> = edges.iter().filter(|e| e.n & 1 == 1).map(|e| (e.lo as usize, e.hi as usize)).collect();
            odd_edges_cancel(&verts, &odd)
        }));
        let mut orient = 0;
        if closed && consistent {
            let r = at(&verts, 0);
            let mut vol = 0.0;
            for t in 0..n {
                let [a, b, c] = Still(tris).tri(t).map(|v| sub(v, r));
                vol += a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
            }
            orient = if vol > 0.0 { 1 } else if vol < 0.0 { -1 } else { 0 };
        }
        Topo { closed, orient, verts, axes: OnceLock::new(), ext: OnceLock::new(), convex: OnceLock::new() }
    }
}

/// Unit normal and length of the raw normal.
fn normal(t: &[V3; 3]) -> (V3, f64) {
    let n = cross(sub(t[1], t[0]), sub(t[2], t[0]));
    let l = len(n);
    ([n[0] / l, n[1] / l, n[2] / l], l)
}

fn proj_extent(v: &[f32], u: V3) -> [f64; 2] {
    let (mut mn, mut mx) = (f64::INFINITY, f64::NEG_INFINITY);
    for c in v.chunks_exact(3) {
        let d = u[0] * c[0] as f64 + u[1] * c[1] as f64 + u[2] * c[2] as f64;
        if d < mn { mn = d; }
        if d > mx { mx = d; }
    }
    [mn, mx]
}

// ── Triangle pair ───────────────────────────────────────────────────

fn line_interval(t: &[V3; 3], d: V3, axis: usize) -> Option<(f64, f64)> {
    let (i0, i1, i2) = if d[0] * d[1] > 0.0 { (2, 0, 1) }
        else if d[0] * d[2] > 0.0 { (1, 0, 2) }
        else if d[1] * d[2] > 0.0 || d[0] != 0.0 { (0, 1, 2) }
        else if d[1] != 0.0 { (1, 0, 2) }
        else if d[2] != 0.0 { (2, 0, 1) }
        else { return None };
    let (p0, p1, p2) = (t[i0][axis], t[i1][axis], t[i2][axis]);
    let (e0, e1, e2) = (d[i0], d[i1], d[i2]);
    let (a, b) = (p0 + (p1 - p0) * (e0 / (e0 - e1)), p0 + (p2 - p0) * (e0 / (e0 - e2)));
    Some(if a < b { (a, b) } else { (b, a) })
}

/// Width of the overlap of two coplanar triangles, and its centroid.
fn coplanar_overlap_width(ta: &[V3; 3], tb: &[V3; 3], n: V3) -> (f64, V3) {
    let mut poly: Vec<V3> = tb.to_vec();
    for e in 0..3 {
        if poly.len() < 3 { break; }
        let p = ta[e];
        let m = cross(n, sub(ta[(e + 1) % 3], p));
        let side = |v: V3| dot(m, sub(v, p));
        let mut next = Vec::with_capacity(poly.len() + 1);
        for i in 0..poly.len() {
            let (u, w) = (poly[i], poly[(i + 1) % poly.len()]);
            let (du, dw) = (side(u), side(w));
            if du >= 0.0 { next.push(u); }
            if (du >= 0.0) != (dw >= 0.0) {
                let s = du / (du - dw);
                next.push([u[0] + (w[0] - u[0]) * s, u[1] + (w[1] - u[1]) * s, u[2] + (w[2] - u[2]) * s]);
            }
        }
        poly = next;
    }
    let k = poly.len();
    if k < 3 { return (0.0, [0.0; 3]); }
    let (mut s, mut c, mut per) = ([0.0; 3], [0.0; 3], 0.0);
    for j in 0..k {
        let (g, h) = (poly[j], poly[(j + 1) % k]);
        per += len(sub(h, g));
        if j >= 1 && j < k - 1 { s = add(s, cross(sub(g, poly[0]), sub(h, poly[0]))); }
        c = add(c, g);
    }
    let area = len(s) / 2.0;
    (if per > 0.0 { 2.0 * area / per } else { 0.0 }, c.map(|x| x / k as f64))
}

struct State<'a> {
    tau: f64,
    cross: bool,
    samples: Vec<(V3, V3)>,
    orient_product: &'a dyn Fn() -> i32,
}

fn tri_deep(ta: &[V3; 3], tb: &[V3; 3], st: &mut State) -> bool {
    let tau = st.tau;
    let (n2, l2) = normal(tb);
    let (n1, l1) = normal(ta);
    if !(l1 > 1e-12) || !(l2 > 1e-12) { return false; }
    let da = ta.map(|v| dot(n2, sub(v, tb[0])));
    let db = tb.map(|v| dot(n1, sub(v, ta[0])));
    let hi = |d: &V3| max(max(d[0], d[1]), d[2]);
    let lo = |d: &V3| min(min(d[0], d[1]), d[2]);
    let (amx, amn, bmx, bmn) = (hi(&da), lo(&da), hi(&db), lo(&db));
    if amn > tau || amx < -tau || bmn > tau || bmx < -tau { return false; }
    if amx <= tau && amn >= -tau && bmx <= tau && bmn >= -tau {
        let cos = dot(n1, n2);
        if cos.abs() < 0.999 { return false; }
        let o = (st.orient_product)();
        if o != 0 && cos * (o as f64) < 0.0 { return false; }
        if o == 0 && st.samples.len() >= 8 { return false; }
        let (w, cen) = coplanar_overlap_width(ta, tb, n1);
        if !(w > tau) { return false; }
        if o != 0 { return true; }
        st.samples.push((cen, n1));
        return false;
    }
    if !(amx > tau && amn < -tau && bmx > tau && bmn < -tau) { return false; }
    let d = cross(n1, n2);
    let a = d.map(f64::abs);
    let axis = if a[0] >= a[1] && a[0] >= a[2] { 0 } else if a[1] >= a[2] { 1 } else { 2 };
    if !(a[axis] > 0.0) { return false; }
    let (Some(ia), Some(ib)) = (line_interval(ta, da, axis), line_interval(tb, db, axis)) else { return false };
    let ov = min(ia.1, ib.1) - max(ia.0, ib.0);
    ov * len(d) / a[axis] > tau
}

fn tri_box(t: &[V3; 3]) -> (V3, V3) {
    let f = |c: usize, p: fn(f64, f64) -> f64| p(p(t[0][c], t[1][c]), t[2][c]);
    ([f(0, min), f(1, min), f(2, min)], [f(0, max), f(1, max), f(2, max)])
}

fn traverse<A: Geo, B: Geo>(na: &BvhNode, ga: A, nb: &BvhNode, gb: B, st: &mut State) {
    if st.cross { return; }
    let tau = st.tau;
    let (amn, amx, bmn, bmx) = (ga.mn(na), ga.mx(na), gb.mn(nb), gb.mx(nb));
    for c in 0..3 {
        if amn[c] > bmx[c] + tau || amx[c] < bmn[c] - tau { return; }
    }
    let count = |n: &BvhNode| match &n.kind { BvhKind::Leaf { .. } => 1, BvhKind::Inner { count, .. } => *count };
    match (&na.kind, &nb.kind) {
        (BvhKind::Leaf { indices: ia }, BvhKind::Leaf { indices: ib }) => {
            let gm = tau * 1.001;
            let mut tb = [([[0.0; 3]; 3], [0.0; 3], [0.0; 3]); 4];
            for (slot, &j) in tb.iter_mut().zip(ib.as_slice()) {
                let t = gb.tri(j);
                let (mn, mx) = tri_box(&t);
                *slot = (t, mn, mx);
            }
            for &i in ia.as_slice() {
                let t = ga.tri(i);
                let (mn, mx) = tri_box(&t);
                for (u, umn, umx) in &tb[..ib.as_slice().len()] {
                    if (0..3).any(|c| mn[c] - umx[c] > gm || umn[c] - mx[c] > gm) { continue; }
                    if tri_deep(&t, u, st) { st.cross = true; return; }
                }
            }
        }
        (BvhKind::Inner { children, .. }, k) if matches!(k, BvhKind::Leaf { .. }) || count(na) >= count(nb) => {
            traverse(&children[0], ga, nb, gb, st);
            traverse(&children[1], ga, nb, gb, st);
        }
        (_, BvhKind::Inner { children, .. }) => {
            traverse(na, ga, &children[0], gb, st);
            traverse(na, ga, &children[1], gb, st);
        }
        _ => unreachable!(),
    }
}

/// Is `p` more than tau inside the box?
fn deep_in_box(p: V3, mn: V3, mx: V3, tau: f64) -> bool {
    (0..3).all(|c| !(p[c] <= mn[c] + tau || p[c] >= mx[c] - tau))
}
fn any_vertex_in_box<G: Geo>(g: G, count: usize, mn: V3, mx: V3, tau: f64) -> bool {
    (0..count).any(|i| deep_in_box(g.vert(i), mn, mx, tau))
}
/// Some of the `nv` welded vertices deep inside the closed mesh `q`.
fn vertex_deep_inside<P: Geo, Q: Geo>(verts: P, nv: usize, closed: bool, root: &BvhNode, q: Q, tau: f64) -> bool {
    if !closed { return false; }
    let step = if nv > REFINE_MAX_VERTS { nv.div_ceil(REFINE_MAX_VERTS) } else { 1 };
    let (mn, mx) = (q.mn(root), q.mx(root));
    (0..nv).step_by(step).any(|i| {
        let p = verts.vert(i);
        deep_in_box(p, mn, mx, tau) && farther_than(root, q, p, tau) && point_in_mesh(root, q, p)
    })
}

fn contact_tol(a: &BvhNode, b: &BvhNode) -> f64 {
    let mut m = 0.0;
    for v in a.mn.iter().chain(&a.mx).chain(&b.mn).chain(&b.mx) { m = max(m, (*v as f64).abs()); }
    CONTACT_TOL_M + CONTACT_TOL_REL * m
}

fn box_in(a: &[f64], b: &[f64], tol: f64) -> bool {
    (0..3).all(|c| a[c] >= b[c] - tol && a[c + 3] <= b[c + 3] + tol)
}

struct Nested { pt: V3, open: bool, inner_b: bool }

impl RegisteredMesh {
    fn topo(&self) -> &Topo { self.cache.topo.get_or_init(|| Topo::build(&self.tris)) }

    fn usable(&self) -> bool {
        self.cache.boxes.is_some()
            && *self.cache.usable.get_or_init(|| self.tris.len() % 9 == 0 && self.tris.iter().all(|v| v.is_finite()))
    }

    /// Up to SAT_MAX_AXES distinct unit face normals, most area first.
    fn face_axes(&self) -> &[V3] {
        self.topo().axes.get_or_init(|| {
            let mut by: HashMap<[u64; 3], usize> = HashMap::new();
            let mut list: Vec<(V3, f64)> = Vec::new();
            for f in 0..self.tris.len() / 9 {
                let (mut n, l) = normal(&Still(&self.tris).tri(f));
                if !(l > 0.0) { continue; }
                let a = n.map(f64::abs);
                let s = if a[0] >= a[1] && a[0] >= a[2] { n[0] } else if a[1] >= a[2] { n[1] } else { n[2] };
                if s < 0.0 { n = n.map(|x| -x); }
                let i = *by.entry(n.map(|x| js_round(x * 1e5))).or_insert(list.len());
                if i == list.len() { list.push((n, l)); } else { list[i].1 += l; }
            }
            list.sort_by(|p, q| q.1.total_cmp(&p.1));
            list.truncate(SAT_MAX_AXES);
            list.into_iter().map(|x| x.0).collect()
        })
    }
    /// Extents on the three box axes, then on the mesh's own face axes.
    fn own_extents(&self) -> &[[f64; 2]] {
        let t = self.topo();
        t.ext.get_or_init(|| {
            [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]].iter().chain(self.face_axes())
                .map(|&u| proj_extent(&t.verts, u)).collect()
        })
    }
    fn is_convex(&self) -> bool {
        let t = self.topo();
        *t.convex.get_or_init(|| {
            let mut m = 0.0;
            for &x in &t.verts { m = max(m, (x as f64).abs()); }
            let eps = 1e-5 + CONTACT_TOL_REL * m;
            let (mut work, mut seen) = (0, HashSet::new());
            for f in 0..self.tris.len() / 9 {
                let tri = Still(&self.tris).tri(f);
                let (n, l) = normal(&tri);
                if !(l > 1e-12) { continue; }
                let d = dot(n, tri[0]);
                if !seen.insert([n[0], n[1], n[2], d].map(|x| js_round(x * 1e4))) { continue; }
                work += t.verts.len();
                if work > CONVEX_MAX_WORK { return false; }
                let (mut pos, mut neg) = (false, false);
                for c in t.verts.chunks_exact(3) {
                    let s = dot(n, [c[0] as f64, c[1] as f64, c[2] as f64]) - d;
                    if s > eps { pos = true; } else if s < -eps { neg = true; }
                    if pos && neg { return false; }
                }
            }
            true
        })
    }
}

/// true = crossing (interiors overlap), false = contact.
fn touch_verdict(a: &RegisteredMesh, b: &RegisteredMesh) -> bool {
    let (Some(ra), Some(rb)) = (&a.bvh, &b.bvh) else { return false };
    let (ga, gb) = (Still(&a.tris), Still(&b.tris));
    let tau = contact_tol(ra, rb);
    let op = || a.topo().orient * b.topo().orient;
    let mut st = State { tau, cross: false, samples: Vec::new(), orient_product: &op };
    traverse(ra, ga, rb, gb, &mut st);
    if st.cross { return true; }
    let deep = |p: &RegisteredMesh, q: &RegisteredMesh, r: &BvhNode| {
        any_vertex_in_box(Still(&p.tris), p.tris.len() / 3, wide(&r.mn), wide(&r.mx), tau)
            && vertex_deep_inside(Still(&p.topo().verts), p.topo().verts.len() / 3, q.topo().closed, r, Still(&q.tris), tau)
    };
    if deep(a, b, rb) || deep(b, a, ra) { return true; }
    if !st.samples.is_empty() && a.topo().closed && b.topo().closed {
        let h = 4.0 * tau;
        for (p, n) in &st.samples {
            for sg in [-1.0, 1.0] {
                let x = [p[0] + sg * h * n[0], p[1] + sg * h * n[1], p[2] + sg * h * n[2]];
                if point_in_mesh(ra, ga, x) && point_in_mesh(rb, gb, x) { return true; }
            }
        }
    }
    false
}

fn containment(a: &RegisteredMesh, b: &RegisteredMesh) -> Option<Nested> {
    let (ba, bb) = (a.cache.boxes.as_ref()?, b.cache.boxes.as_ref()?);
    let mut open_hit: Option<Nested> = None;
    for (inner, outer, inside, inner_b) in [
        (a, b, box_in(&ba[6..], &bb[6..], 1e-3), false),
        (b, a, box_in(&bb[6..], &ba[6..], 1e-3), true),
    ] {
        if !inside { continue; }
        let closed = outer.topo().closed;
        if !closed && open_hit.is_some() { continue; }
        let Some(r) = &outer.bvh else { continue };
        let nc = inner.tris.len() / 3;
        if nc == 0 { continue; }
        let (g, tau) = (Still(&outer.tris), contact_tol(r, r));
        for i in [0, nc >> 1, nc - 1] {
            let p = at(&inner.tris, i);
            if point_in_mesh(r, g, p) && farther_than(r, g, p, tau) {
                let f = inner.cache.boxes.as_ref()?;
                let pt = [(f[0] + f[3]) / 2.0, (f[1] + f[4]) / 2.0, (f[2] + f[5]) / 2.0];
                let hit = Nested { pt, open: !closed, inner_b };
                if closed { return Some(hit); }
                open_hit = Some(hit);
                break;
            }
        }
    }
    open_hit
}

// ── Depth ───────────────────────────────────────────────────────────

fn sat_depth(a: &RegisteredMesh, b: &RegisteredMesh) -> Option<f64> {
    let (ta, tb) = (a.topo(), b.topo());
    if ta.verts.is_empty() || tb.verts.is_empty() { return None; }
    let (ea, eb) = (a.own_extents(), b.own_extents());
    let mut best = f64::INFINITY;
    let mut take = |x: [f64; 2], y: [f64; 2]| {
        let ov = min(x[1] - y[0], y[1] - x[0]);
        if ov < best { best = ov; }
    };
    for c in 0..3 { take(ea[c], eb[c]); }
    for (u, e) in a.face_axes().iter().zip(&ea[3..]) { take(*e, proj_extent(&tb.verts, *u)); }
    for (u, e) in b.face_axes().iter().zip(&eb[3..]) { take(proj_extent(&ta.verts, *u), *e); }
    Some(if best > 0.0 { best } else { 0.0 })
}

/// With `m` moved by `d`, do the two solids no longer overlap?
fn separated_at(f: &RegisteredMesh, rf: &BvhNode, m: &RegisteredMesh, rm: &BvhNode, d: V3, tau: f64) -> bool {
    let (tf, tm) = (f.topo(), m.topo());
    let (gf, gm) = (Still(&f.tris), Moved(&m.tris, d));
    let op = || tf.orient * tm.orient;
    let mut st = State { tau, cross: false, samples: Vec::new(), orient_product: &op };
    traverse(rf, gf, rm, gm, &mut st);
    if st.cross || !st.samples.is_empty() { return false; }
    if any_vertex_in_box(gf, f.tris.len() / 3, gm.mn(rm), gm.mx(rm), tau)
        && vertex_deep_inside(Still(&tf.verts), tf.verts.len() / 3, tm.closed, rm, gm, tau) { return false; }
    !(any_vertex_in_box(gm, m.tris.len() / 3, gf.mn(rf), gf.mx(rf), tau)
        && vertex_deep_inside(Moved(&tm.verts, d), tm.verts.len() / 3, tf.closed, rf, gf, tau))
}

fn push_candidates(x: &RegisteredMesh, y: &RegisteredMesh, ry: &BvhNode, sgn: f64, tau: f64, best: f64, out: &mut Vec<(f64, V3)>) {
    struct Dir { n: V3, area: f64, d: Vec<f64> }
    let mut by: HashMap<[u64; 3], usize> = HashMap::new();
    let mut dirs: Vec<Dir> = Vec::new();
    let (rmn, rmx) = (wide(&ry.mn), wide(&ry.mx));
    let orient = x.topo().orient;
    for f in 0..x.tris.len() / 9 {
        let t = Still(&x.tris).tri(f);
        let (mn, mx) = tri_box(&t);
        if (0..3).any(|c| mn[c] > rmx[c] + tau || mx[c] < rmn[c] - tau) { continue; }
        let (n, l) = normal(&t);
        if !(l > 1e-12) { continue; }
        let ways: &[f64] = match orient { 0 => &[1.0, -1.0], 1 => &[1.0], _ => &[-1.0] };
        for w in ways {
            let a = n.map(|c| c * w);
            let i = *by.entry(a.map(|c| js_round(c * 1e4))).or_insert(dirs.len());
            if i == dirs.len() { dirs.push(Dir { n: a, area: 0.0, d: Vec::new() }); }
            let g = &mut dirs[i];
            g.area += l;
            g.d.push(dot(g.n, t[0]));
        }
    }
    dirs.sort_by(|p, q| q.area.total_cmp(&p.area));
    dirs.truncate(SAT_MAX_AXES);
    for g in &mut dirs {
        let u = g.n;
        let mn = proj_extent(&y.topo().verts, u)[0];
        g.d.sort_by(f64::total_cmp);
        let mut last = f64::NEG_INFINITY;
        for &d in &g.d {
            let p = d - mn;
            if p >= best { break; }
            if p <= tau || d - last < 1e-5 { continue; }
            last = d;
            out.push((p, u.map(|c| c * sgn)));
        }
    }
}

fn penetration_depth(a: &RegisteredMesh, b: &RegisteredMesh) -> Option<f64> {
    let best = sat_depth(a, b)?;
    if !(best > 0.0) || !a.topo().closed || !b.topo().closed || (a.is_convex() && b.is_convex()) { return Some(best); }
    let (Some(ra), Some(rb)) = (&a.bvh, &b.bvh) else { return Some(best) };
    let tau = contact_tol(ra, rb);
    let mut cand = Vec::new();
    push_candidates(a, b, rb, 1.0, tau, best, &mut cand);
    push_candidates(b, a, ra, -1.0, tau, best, &mut cand);
    cand.sort_by(|p, q| p.0.total_cmp(&q.0));
    let move_b = b.tris.len() <= a.tris.len();
    for (p, u) in cand.iter().take(PUSH_MAX_CHECKS) {
        let s = if move_b { *p } else { -p };
        let d = u.map(|c| c * s);
        if if move_b { separated_at(a, ra, b, rb, d, tau) } else { separated_at(b, rb, a, ra, d, tau) } { return Some(*p); }
    }
    Some(best)
}

// ── One pair, start to finish ───────────────────────────────────────

/// `_postProcessIntersectPoints`: mean of the raw points inside both boxes.
fn hit_point(raw: &[f64], a: &[f64], b: &[f64]) -> Option<[f64; 4]> {
    let (depth, pts) = raw.split_last()?;
    let (mut s, mut n) = ([0.0; 3], 0.0);
    for p in pts.chunks_exact(3) {
        if (0..3).all(|c| p[c] >= a[c] - MI_MARGIN && p[c] <= a[c + 3] + MI_MARGIN && p[c] >= b[c] - MI_MARGIN && p[c] <= b[c + 3] + MI_MARGIN) {
            s = add(s, [p[0], p[1], p[2]]);
            n += 1.0;
        }
    }
    if n > 0.0 { Some([s[0] / n, s[1] / n, s[2] / n, *depth]) } else { None }
}

/// Everything the detection loop asks for one pair, in the layout of the JS
/// worker's record (`_ccNarrowWorkerMain`): flags bit 0 = surface test, bit 1
/// = clearance when that is no hit, bit 2 = refinement. All zeros when a mesh
/// cannot be handled here (no boxes, non-finite): the JS computes that pair.
pub(crate) fn narrow(a: &RegisteredMesh, b: &RegisteredMesh, flags: u32, seed_sq: f64) -> [f64; REC] {
    let mut r = [0.0; REC];
    if !a.usable() || !b.usable() { return r; }
    let (ba, bb) = (a.cache.boxes.as_ref().unwrap(), b.cache.boxes.as_ref().unwrap());
    let (want_hard, want_soft) = (flags & 1 != 0, flags & 2 != 0);
    let (mut st, mut hit, mut gap) = (0, false, f64::INFINITY);
    let trees = a.bvh.as_ref().zip(b.bvh.as_ref());
    if want_hard {
        st |= 1;
        if let Some(h) = trees.and_then(|(x, y)| hit_point(&crate::intersect_raw_prebuilt(x, &a.tris, y, &b.tris), ba, bb)) {
            hit = true;
            st |= 2;
            r[1..5].copy_from_slice(&h);
        }
    }
    if want_soft && !hit {
        st |= 4;
        if let Some((x, y)) = trees {
            let d = crate::min_distance_within_prebuilt(x, &a.tris, y, &b.tris, seed_sq);
            gap = d[0];
            if d.len() == 7 { r[6..12].copy_from_slice(&d[1..]); }
        }
        r[5] = gap;
    }
    r[0] = st as f64;
    if flags & 4 == 0 { return r; }
    let (mut rf, mut want_depth, mut nested) = (0, false, None);
    if want_hard && hit {
        rf |= 1;
        if touch_verdict(a, b) { rf |= 2; want_depth = true; }
    } else if want_hard || (want_soft && !(gap <= 0.0)) {
        rf |= 4;
        nested = containment(a, b);
        if let Some(c) = &nested {
            rf |= 8;
            want_depth = want_hard && !c.open;
            r[14..17].copy_from_slice(&c.pt);
            if c.open { rf |= if c.inner_b { 96 } else { 32 }; }
        }
    }
    if want_soft && !hit && gap == 0.0 && nested.as_ref().is_none_or(|c| c.open) {
        rf |= 1;
        if touch_verdict(a, b) { rf |= 2; want_depth |= want_hard; }
    }
    if want_depth {
        rf |= 16;
        r[13] = penetration_depth(a, b).unwrap_or(f64::NAN);
    }
    r[12] = rf as f64;
    r
}
