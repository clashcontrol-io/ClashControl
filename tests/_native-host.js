'use strict';
// A stand-in for the native clash engine (desktop app, ClashControlEngine):
// answers engine_info / narrow as engine/src/native.rs does, on top of the WASM
// Engine, i.e. the same Rust code. Also evaluated inside a page by browser tests.
function ccNativeHost(engine) {
  const calls = [];
  const host = async (cmd, body) => {
    if (cmd === 'engine_info') return { api: 2, threads: 4 };
    if (cmd !== 'narrow') throw new Error('command not allowed: ' + cmd);
    const buf = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
    let off = 0;
    const take = (Type, n) => { const v = new Type(buf, off, n); off += n * Type.BYTES_PER_ELEMENT; return v; };
    const [reset, nDrop, nAdd, nPairs] = take(Uint32Array, 4);
    const boxes = take(Float64Array, 12 * nAdd), seeds = take(Float64Array, nPairs);
    const adds = take(Uint32Array, 2 * nAdd), pairs = take(Uint32Array, 3 * nPairs), drops = take(Uint32Array, nDrop);
    if (reset) engine.clear();
    drops.forEach((id) => engine.unregister(id));
    for (let i = 0; i < nAdd; i++) {
      engine.register(adds[2 * i], take(Float32Array, adds[2 * i + 1]));
      engine.set_boxes(adds[2 * i], boxes.subarray(12 * i, 12 * i + 12));
    }
    if (off !== buf.byteLength) throw new Error('request too long');
    const out = new Float64Array(17 * nPairs);
    seeds.forEach((s, i) => out.set(engine.narrow(pairs[3 * i], pairs[3 * i + 1], pairs[3 * i + 2], s) || [], 17 * i));
    calls.push({ reset, drops: nDrop, adds: nAdd, pairs: nPairs });
    return out.buffer;
  };
  host.calls = calls;
  return host;
}
if (typeof module !== 'undefined') module.exports = ccNativeHost;
