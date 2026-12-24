//! Multi-core narrow phase for a computer instead of a browser tab — `native`
//! cargo feature: the desktop app and ClashControlEngine.
//!
//! NO second algorithm: `narrow` runs the same `refine::narrow` per pair as
//! the WASM build, spread over all cores but one, answers in input order.
//! One request carries everything (little-endian, every block aligned):
//!   u32 x 4            drop everything first (0/1), nDrop, nAdd, nPairs
//!   f64 x 12 x nAdd    each new element's engine-frame box + world box
//!   f64 x nPairs       clearance search radius squared
//!   u32 x 2 x nAdd     id, number of floats
//!   u32 x 3 x nPairs   id A, id B, flags
//!   u32 x nDrop        ids to forget
//!   f32 ...            the new elements' triangles, one after the other
//! Answer: f64 x 17 x nPairs, the records of `refine::narrow`. A record that
//! starts with 0 was not computed (unknown id, unusable mesh): never a "miss".

use crate::{refine, Engine, RegisteredMesh};
use rayon::prelude::*;

/// Bumped when the layout above changes; the JS bridge refuses a mismatch.
pub const API_VERSION: u32 = 2;

pub struct NativeEngine {
    inner: Engine,
    pool: rayon::ThreadPool,
}

/// Splits `n` numbers of `N` bytes off the front of `b`.
fn take<'a, const N: usize>(b: &mut &'a [u8], n: usize) -> Result<&'a [[u8; N]], String> {
    let (head, rest) = n.checked_mul(N).and_then(|k| b.split_at_checked(k)).ok_or("request too short")?;
    *b = rest;
    Ok(head.as_chunks().0)
}
fn u32s(b: &[u8; 4]) -> u32 { u32::from_le_bytes(*b) }

impl NativeEngine {
    /// `threads == 0`: all cores but one, which is left for the screen.
    pub fn new(threads: usize) -> Result<NativeEngine, String> {
        let cores = std::thread::available_parallelism().map_or(2, |n| n.get());
        let n = if threads > 0 { threads } else { cores.saturating_sub(1).max(1) };
        let pool = rayon::ThreadPoolBuilder::new().num_threads(n).build().map_err(|e| e.to_string())?;
        Ok(NativeEngine { inner: Engine::new(), pool })
    }

    pub fn threads(&self) -> usize { self.pool.current_num_threads() }

    pub fn narrow(&mut self, body: &[u8]) -> Result<Vec<u8>, String> {
        let b = &mut &body[..];
        let head: Vec<usize> = take(b, 4)?.iter().map(|x| u32s(x) as usize).collect();
        let (n_add, n_pairs) = (head[2], head[3]);
        let boxes = take::<96>(b, n_add)?;
        let seeds = take::<8>(b, n_pairs)?;
        let adds = take::<8>(b, n_add)?;
        let pairs = take::<12>(b, n_pairs)?;
        let drops = take::<4>(b, head[1])?;
        let mut new = Vec::with_capacity(n_add);
        for (a, bx) in adds.iter().zip(boxes) {
            let id_len = a.as_chunks::<4>().0;
            new.push((u32s(&id_len[0]), bx, take::<4>(b, u32s(&id_len[1]) as usize)?));
        }
        if !b.is_empty() { return Err("request too long".into()); }

        if head[0] != 0 { self.inner.clear(); }
        for id in drops { self.inner.unregister(u32s(id)); }
        let meshes = &mut self.inner.meshes;
        self.pool.install(|| {
            let built: Vec<_> = new.into_par_iter().map(|(id, bx, tris)| {
                let mut m = RegisteredMesh::build(tris.iter().map(|f| f32::from_le_bytes(*f)).collect());
                let mut v = [0.0; 12];
                for (o, c) in v.iter_mut().zip(bx.as_chunks().0) { *o = f64::from_le_bytes(*c); }
                m.cache.boxes = Some(v);
                (id, m)
            }).collect();
            meshes.extend(built);
            let mut out = vec![0u8; n_pairs * refine::REC * 8];
            out.par_chunks_mut(refine::REC * 8).zip(pairs).zip(seeds).for_each(|((rec, p), seed)| {
                let p = p.as_chunks().0;
                if let (Some(x), Some(y)) = (meshes.get(&u32s(&p[0])), meshes.get(&u32s(&p[1]))) {
                    let r = refine::narrow(x, y, u32s(&p[2]), f64::from_le_bytes(*seed));
                    for (o, v) in rec.chunks_exact_mut(8).zip(r) { o.copy_from_slice(&v.to_le_bytes()); }
                }
            });
            Ok(out)
        })
    }
}

/// A request as the JS bridge writes it (tests of every host use this).
pub fn request(reset: bool, drops: &[u32], adds: &[(u32, [f64; 12], &[f32])], pairs: &[(u32, u32, u32, f64)]) -> Vec<u8> {
    let mut b = Vec::new();
    let int = |b: &mut Vec<u8>, v: u32| b.extend(v.to_le_bytes());
    for v in [reset as usize, drops.len(), adds.len(), pairs.len()] { int(&mut b, v as u32); }
    b.extend(adds.iter().flat_map(|a| a.1).chain(pairs.iter().map(|p| p.3)).flat_map(f64::to_le_bytes));
    for a in adds { int(&mut b, a.0); int(&mut b, a.2.len() as u32); }
    for p in pairs { int(&mut b, p.0); int(&mut b, p.1); int(&mut b, p.2); }
    for d in drops { int(&mut b, *d); }
    b.extend(adds.iter().flat_map(|a| a.2).flat_map(|f| f.to_le_bytes()));
    b
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Rotated, overlapping boxes: hits, touches, nesting and gaps.
    fn mesh(i: u32) -> Vec<f32> {
        let (a, s, d) = (i as f32 * 0.7, 0.3 + (i % 4) as f32 * 0.4, (i % 5) as f32 * 0.35);
        let v: Vec<[f32; 3]> = (0..8).map(|k| {
            let c = [(k & 1) as f32 - 0.5, (k >> 1 & 1) as f32 - 0.5, (k >> 2) as f32 - 0.5].map(|x| x * s);
            [a.cos() * c[0] - a.sin() * c[1] + d, a.sin() * c[0] + a.cos() * c[1], c[2] + d * 0.5]
        }).collect();
        [0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5]
            .iter().flat_map(|&k: &usize| v[k]).collect()
    }
    fn boxes(t: &[f32]) -> [f64; 12] {
        let mut b = [f64::INFINITY, f64::NEG_INFINITY].map(|x| [x; 3]);
        for (i, &x) in t.iter().enumerate() { b[0][i % 3] = b[0][i % 3].min(x as f64); b[1][i % 3] = b[1][i % 3].max(x as f64); }
        std::array::from_fn(|i| b[i / 3 % 2][i % 3])
    }

    #[test]
    fn every_core_count_gives_the_single_pair_answers_in_order() {
        let meshes: Vec<_> = (0..30).map(|i| (i, mesh(i))).collect();
        let adds: Vec<_> = meshes.iter().map(|(i, t)| (*i, boxes(t), &t[..])).collect();
        let mut one = Engine::new();
        for (i, bx, t) in &adds { one.register(*i, t); one.set_boxes(*i, bx); }
        let pairs: Vec<_> = (0..900u32).map(|k| (k * 7 % 31, k / 30, 4 + 1 + k % 3, 0.01)).collect();
        let want: Vec<u8> = pairs.iter()
            .flat_map(|p| one.narrow(p.0, p.1, p.2, p.3).unwrap_or(vec![0.0; refine::REC])).flat_map(f64::to_le_bytes).collect();
        for threads in [1, 4] {
            let mut e = NativeEngine::new(threads).unwrap();
            let (first, rest) = adds.split_at(11);
            assert_eq!(e.narrow(&request(true, &[], first, &[])).unwrap(), b"");
            assert!(e.narrow(&request(false, &[], rest, &pairs)).unwrap() == want);
            let known: Vec<_> = pairs.iter().copied().filter(|p| p.0 == 5).collect();
            assert!(e.narrow(&request(false, &[5], &[], &known)).unwrap().iter().all(|b| *b == 0), "a dropped element is unknown");
            e.narrow(&request(true, &[], &[], &[])).unwrap();
            assert!(e.inner.is_empty());
        }
    }

    #[test]
    fn broken_requests_are_refused() {
        let t = mesh(1);
        let good = request(true, &[3], &[(1, boxes(&t), &t)], &[(1, 1, 7, 1.0)]);
        let mut e = NativeEngine::new(1).unwrap();
        assert!(e.narrow(&good).is_ok());
        for n in 0..good.len() { assert!(e.narrow(&good[..n]).is_err()); }
        assert!(e.narrow(&[&good[..], &[0]].concat()).is_err());
        assert!(e.narrow(&[0xff; 64]).is_err(), "absurd counts");
    }
}
