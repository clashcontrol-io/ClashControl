// ── ClashControl Addon: native clash engine ──────────────────────
// The clash check on all processor cores, by the same Rust code the browser
// runs as WASM (engine/src/native.rs); only its work limits are higher, for a
// more exact depth on very detailed shapes (`limit` in refine.rs). Two hosts:
//   - the ClashControl desktop app (Tauri, docs/TAURI.md Phase 2);
//   - ClashControlEngine on this computer, over HTTP: addons/local-engine.js
//     loads this file and calls _ccNativeBridge.attach.
//
// Trust model (as addons/wasm-engine.js): nothing is published before the
// engine gave the same records as the app's own JavaScript on fixed shapes.
// Any error takes it out of use for the session, never breaks detection.
//
// Published: window._ccNativeNarrow = { api, createPool, info }. The core
// (_ccNarrowPoolCreate) uses createPool in place of the Web Worker pool; a
// record is exactly a worker's (_NP_REC floats, see _ccNarrowWorkerMain).
(function() {
  'use strict';
  var API_VERSION = 2, REC = 17;            // engine/src/native.rs
  var CHUNK_FLOATS = 8 * 1024 * 1024;       // triangles per request (32 MB)
  var RESET_FLOATS = 128 * 1024 * 1024;     // start the engine's shape store afresh above this (512 MB)
  var CALL_TIMEOUT_MS = 120000;

  var T = window.__TAURI_INTERNALS__ || (window.__TAURI__ && window.__TAURI__.core) || window.__TAURI__;
  var _inTauri = !!(T && typeof T.invoke === 'function');
  var _call = _inTauri ? function(cmd, body) { return T.invoke(cmd, body); } : null; // (cmd, Uint8Array?) -> Promise
  var _info = null, _failed = false, _onFail = null, _selfCheckMs = 0, _startP = null;

  function _invoke(call, cmd, body) {
    var timer;
    return Promise.race([
      new Promise(function(yes) { yes(call(cmd, body)); }),
      new Promise(function(_, no) { timer = setTimeout(function() { no(new Error(cmd + ' timed out')); }, CALL_TIMEOUT_MS); })
    ]).finally(function() { clearTimeout(timer); });
  }

  // ── The engine's shape store ────────────────────────────────────
  // Shapes stay there between runs. Keyed by the IDENTITY of an element's
  // world-triangle array: the core replaces `el._triCache` on any geometry
  // change and never writes into one. Ids are never reused.
  var _ids, _live, _floats, _drops, _reset, _nextId = 1;
  var _gone = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry(function(id) { _drop(id); }) : null;
  function _forget() { _ids = new WeakMap(); _live = new Map(); _floats = 0; _drops = []; _reset = true; }
  function _drop(id) { if (_live.has(id)) { _floats -= _live.get(id); _live.delete(id); _drops.push(id); } }
  _forget();

  // Requests go one after the other, in the order they were made: the shape
  // store above mirrors the engine's. A request is written at once, so the
  // next window's is ready while the engine works on this one.
  var _gate = Promise.resolve();
  // One request; layout in engine/src/native.rs.
  function _narrow(adds, pairs, seeds) {
    var drops = _drops, floats = 0, n = seeds.length, k = adds.length;
    adds.forEach(function(a) { floats += a.tris.length; });
    var buf = new ArrayBuffer(16 + 104 * k + 20 * n + 4 * drops.length + 4 * floats), off = 0;
    function put(Type, values) { new Type(buf, off, values.length).set(values); off += values.length * Type.BYTES_PER_ELEMENT; }
    put(Uint32Array, [_reset ? 1 : 0, drops.length, k, n]);
    adds.forEach(function(a) { put(Float64Array, a.boxes); });
    put(Float64Array, seeds);
    adds.forEach(function(a) { put(Uint32Array, [a.id, a.tris.length]); });
    put(Uint32Array, pairs);
    put(Uint32Array, drops);
    adds.forEach(function(a) { put(Float32Array, a.tris); });
    _drops = []; _reset = false;
    var call = _call;
    function send() { return _invoke(call, 'narrow', new Uint8Array(buf)); }
    var answer = _gate.then(send, send).then(function(r) {
      if (Array.isArray(r)) r = new Uint8Array(r); // older Tauri builds
      if (ArrayBuffer.isView(r)) r = r.buffer.slice(r.byteOffset, r.byteOffset + r.byteLength);
      if (!(r instanceof ArrayBuffer) || r.byteLength !== n * REC * 8) throw new Error('unexpected answer');
      return new Float64Array(r);
    });
    _gate = answer;
    return answer;
  }

  // els: [{tris, boxes}] by pair (a0, b0, a1, b1, ...) -> Promise of the records
  function _run(els, flags, seeds, stats) {
    if (_floats > RESET_FLOATS) _forget();
    var pairs = new Uint32Array(flags.length * 3), chunks = [[]], size = 0;
    els.forEach(function(e, i) {
      var had = _ids.get(e.tris), id = had && had.id;
      if (!had || had.boxes.some(function(v, q) { return v !== e.boxes[q]; })) {
        if (had) _drop(id);
        id = _nextId++;
        _ids.set(e.tris, { id: id, boxes: e.boxes }); _live.set(id, e.tris.length);
        if (_gone) _gone.register(e.tris, id);
        if (size && size + e.tris.length > CHUNK_FLOATS) { chunks.push([]); size = 0; }
        chunks[chunks.length - 1].push({ id: id, tris: e.tris, boxes: e.boxes });
        size += e.tris.length; _floats += e.tris.length;
        if (stats) stats.copiedFloats += e.tris.length;
      }
      pairs[(i >> 1) * 3 + (i & 1)] = id;
    });
    flags.forEach(function(f, i) { pairs[i * 3 + 2] = f; });
    var last = chunks.pop();
    return Promise.all(chunks.map(function(c) { return _narrow(c, [], []); }).concat([_narrow(last, pairs, seeds)]))
      .then(function(r) { return r.pop(); });
  }

  // ── Self-check against the JavaScript ───────────────────────────
  function _box(x0, x1, y0, y1, z0, z1) {
    var c = [[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]], t = [];
    [0,2,1, 0,3,2, 4,5,6, 4,6,7, 0,1,5, 0,5,4, 2,3,7, 2,7,6, 1,2,6, 1,6,5, 0,4,7, 0,7,3].forEach(function(i) { t.push.apply(t, c[i]); });
    return t;
  }
  function _pipe(x0, x1, cy, cz, r, n) {
    var t = [];
    function p(x, i) { var a = 2 * Math.PI * i / n; return [x, cy + r * Math.cos(a), cz + r * Math.sin(a)]; }
    for (var i = 0; i < n; i++) t.push.apply(t, [].concat(p(x0, i), p(x1, i), p(x1, i + 1), p(x0, i), p(x1, i + 1), p(x0, i + 1)));
    return t;
  }
  function _selfCheck(ref) {
    var ell = _box(0, 2, 0, 0.3, 0, 1).concat(_box(0, 0.3, 0.3, 2, 0, 1));
    var els = [
      _box(-1, 21, 2.5, 2.9, -6.9, -6.1), _box(9.925, 10.075, 0, 3.2, -11.85, -0.15), // a duct through a wall
      _pipe(-1, 21, 6.5, 2.7, 0.3, 24), _pipe(-1, 21, 6.6, 2.8, 0.3, 24),             // two open pipes
      _box(-5, 5, -5, 5, -5, 5), _box(-1, 1, -1, 1, -1, 1),                           // one inside the other
      _box(0, 1, 0, 1, 0, 1), _box(1, 2, 0, 1, 0, 1), _box(2.04, 3, 0, 1, 0, 1),      // touching, 40 mm apart
      ell, _box(1, 1.2, 0.28, 1.5, 0.2, 0.8), _box(50, 51, 50, 51, 50, 51)            // 20 mm into an L; far away
    ].map(function(t) {
      var b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], tris = new Float32Array(t);
      tris.forEach(function(v, i) { b[i % 3] = Math.min(b[i % 3], v); b[3 + i % 3] = Math.max(b[3 + i % 3], v); });
      return { tris: tris, boxes: b.concat(b) };
    });
    var idx = [], list = [], flags = [], seeds = [];
    els.forEach(function(a, i) { els.forEach(function(b, j) {
      if (i !== j) { idx.push(i, j); list.push(a, b); flags.push(5 + (i + j) % 3); seeds.push([Infinity, 0.01, 1e-7][(i + 2 * j) % 3]); }
    }); });
    return Promise.all([_run(list, flags, seeds), ref.records(els, idx, flags, seeds)]).then(function(r) {
      for (var k = 0; k < r[1].length; k++) {
        if (!(r[0][k] === r[1][k] || (r[0][k] !== r[0][k] && r[1][k] !== r[1][k]))) throw new Error('self-check: pair ' + Math.floor(k / REC) + ' value ' + k % REC + ' differs');
      }
    });
  }
  function _reference() {
    return new Promise(function(yes, no) {
      var t0 = Date.now();
      (function poll() {
        var r = window._ccJsMeshIntersectRef;
        if (r && typeof r.records === 'function') yes(r);
        else if (Date.now() - t0 > 15000) no(new Error('nothing to check the engine against'));
        else setTimeout(poll, 100);
      })();
    });
  }

  // ── The pool of one detection run ───────────────────────────────
  function _createPool(ctx) {
    if (_failed) return null;
    var open = [];
    var pool = {
      dead: false, reason: null, failed: false, ready: true, readyP: Promise.resolve(), results: new Map(),
      stats: { workers: _info.threads, jobs: 0, jobsDone: 0, pairs: 0, pairsDone: 0, wasmWorkers: 0, engineWorkers: 0, initMs: 0, copiedFloats: 0, reason: null, native: true }
    };
    function finish(reason, failed) {
      if (pool.dead) return;
      pool.dead = true; pool.reason = pool.stats.reason = reason; pool.failed = failed;
      open.forEach(function(w) { w.done = true; w.resolve(); });
    }
    pool.terminate = function(reason) { finish(reason || 'finished', false); };
    pool.fail = function(reason) {
      if (!pool.dead) console.warn('[Native Engine] dropped, finishing on the main thread:', reason);
      finish(reason, true);
    };
    function boxesOf(el) {
      var f = ctx.getBox(el), w = el.box;
      return [f.min.x, f.min.y, f.min.z, f.max.x, f.max.y, f.max.z, w.min.x, w.min.y, w.min.z, w.max.x, w.max.y, w.max.z];
    }
    // specs: [{cidx:[], eA:[], eB:[], fl:[], sd:[] (per-pair clearance seed, optional)}] -> window {done, promise}
    pool.addWindow = function(specs) {
      var win = { done: false, resolve: null };
      win.promise = new Promise(function(res) { win.resolve = res; });
      if (!specs.length || pool.dead) { win.done = true; win.resolve(); return win; }
      open.push(win);
      pool.stats.jobs++;
      specs.forEach(function(sp) { pool.stats.pairs += sp.cidx.length; });
      var els = [], flags = [], seeds = [], cidx = [], seen = new Map();
      function el(e) { var o = seen.get(e); if (!o) seen.set(e, o = { tris: ctx.getWorldTris(e), boxes: boxesOf(e) }); return o; }
      specs.forEach(function(sp) { sp.cidx.forEach(function(c, i) {
        cidx.push(c); els.push(el(sp.eA[i]), el(sp.eB[i])); flags.push(sp.fl[i]); seeds.push(sp.sd ? sp.sd[i] : ctx.seedSq);
      }); });
      _run(els, flags, seeds, pool.stats).then(function(r) {
        if (pool.dead) return;
        // a record starting with 0 was not computed: the main thread does that pair
        var done = 0;
        for (var i = 0; i < cidx.length; i++) if (r[i * REC]) { done++; pool.results.set(cidx[i], r.subarray(i * REC, (i + 1) * REC)); }
        if (!done) _forget(); // the engine restarted: send the shapes again
        pool.stats.jobsDone++; pool.stats.pairsDone += cidx.length;
        win.done = true; win.resolve();
      }).catch(function(e) {
        _fail(e);
        pool.fail((e && e.message) || String(e));
      });
      return win;
    };
    return pool;
  }

  // ── Publish / withdraw ──────────────────────────────────────────
  var _api = { api: API_VERSION, createPool: _createPool, info: function() { return _info; } };
  function _show(u) {
    try { if (_inTauri && typeof window._ccDispatch === 'function') window._ccDispatch({ t: 'UPD_NATIVE_ENGINE', u: u }); } catch (e) { /* UI only */ }
  }
  function _unpublish() {
    if (window._ccNativeNarrow === _api) delete window._ccNativeNarrow;
    _show({ active: false, failed: _failed });
  }
  function _fail(e) {
    if (_failed) return;
    _failed = true;
    console.warn('[Native Engine] not used, the browser does the check:', (e && e.message) || e);
    _unpublish();
    if (_onFail) _onFail();
  }
  function _start() {
    var mine = _call, t0 = Date.now();
    return _startP || (_startP = _invoke(mine, 'engine_info').then(function(info) {
      if (!info || info.api !== API_VERSION) throw new Error('other version of the engine (' + (info && info.api) + ')');
      _info = info;
      return _reference();
    }).then(_selfCheck).then(function() {
      if (_call !== mine) return false; // switched off meanwhile
      _selfCheckMs = Date.now() - t0;
      window._ccNativeNarrow = _api;
      _show({ active: true, threads: _info.threads, selfCheckMs: _selfCheckMs, failed: false });
      console.log('%c[Native Engine] active: ' + _info.threads + ' threads (self-check ' + _selfCheckMs + 'ms)', 'color:#22c55e;font-weight:bold');
      return true;
    }).catch(function(e) { if (_call === mine) _fail(e); return false; }));
  }

  // call(cmd, body?) -> Promise of an object (engine_info) or ArrayBuffer (narrow).
  // Resolves to true once the self-check matched. onFail: a later error took
  // the engine out of use.
  window._ccNativeBridge = {
    attach: function(call, onFail) {
      if (_inTauri) return Promise.resolve(false);
      _unpublish(); _forget();
      _call = call; _onFail = onFail; _failed = false; _startP = null;
      return _start();
    },
    // Also gives the engine's memory back.
    detach: function() {
      if (_inTauri || !_call) return;
      _forget();
      _narrow([], [], []).catch(function() {});
      _call = _onFail = null;
      _unpublish();
    }
  };
  if (!_inTauri) {
    window.addEventListener('pagehide', window._ccNativeBridge.detach);
    return;
  }

  if (typeof window._ccRegisterAddon === 'function') {
    window._ccRegisterAddon({
      id: 'tauri-bridge',
      name: 'Native clash engine (desktop)',
      description: 'Runs the clash narrow phase natively on all CPU cores inside the ClashControl desktop app. It finds the same clashes as the browser, with a more exact depth on detailed shapes.',
      alwaysOn: true,
      icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/></svg>',
      // connection / engine status of this browser, kept across projects
      stateScope: { nativeEngine: 'ui' },
      initState: { nativeEngine: { active: false, failed: false, threads: 0, selfCheckMs: 0 } },
      reducerCases: {
        UPD_NATIVE_ENGINE: function(s, a) { return Object.assign({}, s, { nativeEngine: Object.assign({}, s.nativeEngine, a.u) }); }
      },
      init: function() { _start(); },
      destroy: function() { _unpublish(); },
      panel: function(html, state) {
        var ne = state.nativeEngine || {};
        if (window._ccNativeNarrow === _api) ne = Object.assign({}, ne, { active: true, threads: ne.threads || (_info && _info.threads) });
        if (ne.active) {
          return html`<div style=${{ fontSize: '0.75rem', color: '#4ade80' }}>Active — ${ne.threads} threads (self-check ${ne.selfCheckMs}ms)</div>`;
        }
        if (ne.failed) {
          return html`<div style=${{ fontSize: '0.69rem', color: '#fca5a5' }}>Native engine unavailable. Using the WASM/JavaScript engine.</div>`;
        }
        return html`<div style=${{ fontSize: '0.62rem', color: 'var(--text-faint)' }}>Verifying native engine…</div>`;
      }
    });
  }
  _start(); // idempotent; also covers a registry that has not mounted yet
})();
