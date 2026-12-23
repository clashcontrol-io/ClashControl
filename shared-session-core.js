// @ts-check
// Shared session (docs/INTERNALS.md §21.55, §21.56): the part of team sharing
// that does not depend on WHERE the change records live. One implementation
// for both sharing modes — the shared folder (addons/shared-project.js) and
// the cloud project key (index.html, api/project.js) — so both turn local
// actions into the same records, apply teammates' records to the app state
// the same way and show the same conflicts.
//
// A transport (folder / cloud) owns the I/O: it hands records it read to
// `ingest` + `sync`, and writes what `takeBatch` gives it (`done` when it
// is stored, `release` when the write failed). Pure logic plus the
// injected env (dispatch, state, storage): no DOM, no network — node tests
// drive it with a fake dispatch.
//
// Targets: `clash` (by clash identity), `issue` / `note` / `viewpoint` (by
// id), `check` (model check, §21.74: `d|<result key>` = a decision,
// `sets|<id>` / `classes|<id>` / `takeoffs|<id>` = one rule set, class table, takeoff). Records carry decisions only — never geometry, pictures or results.
(function(/** @type {any} */ root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root._ccSharedSessionCore = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  /** @returns {any} */
  function L() {
    var g = /** @type {any} */ (typeof globalThis !== 'undefined' ? globalThis : {});
    if (g._ccSharedLogCore) return g._ccSharedLogCore;
    // eslint-disable-next-line no-undef
    if (typeof require === 'function') return require('./shared-log-core.js');
    return null;
  }

  var NOTE_FIELDS = ['text', 'resolved'];
  // A clash's shared fields: the decision fields plus the deny reason
  // (docs/INTERNALS.md §21.58). Who denied and when come from the status
  // record itself (author, ts), so two people denying is never a conflict;
  // two different reasons are.
  var CLASH_EXTRA_FIELDS = ['deniedReason'];
  var VIEWPOINT_FIELDS = ['name'];
  var CHECK_LISTS = ['sets', 'classes', 'takeoffs'];
  var hasOwn = function(o, k) { return Object.prototype.hasOwnProperty.call(o, k); };
  /** @param {any} v */
  function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }

  /**
   * @param {{
   *   src:string, userId:string, writer:string, projectKey:string,
   *   dispatch:(a:any)=>void, getState:()=>any,
   *   identityKey?:(c:any)=>(string|null),
   *   aliasKey?:(c:any)=>(string|null),
   *   i18n?:(k:string, en:string, vars?:any)=>string,
   *   storage?:any, outboxPrefix?:string,
   *   onRecorded?:(why:string)=>void, onConflicts?:(n:number)=>void,
   *   now?:()=>number
   * }} env
   */
  function createSession(env) {
    var C = L();
    if (!C) throw new Error('shared-log-core.js not loaded');
    var log = C.createLog();
    var outbox = [];                 // own records not stored yet (log record objects)
    var inflight = Object.create(null);
    var written = Object.create(null);
    // Own records the store refused (malformed / over a size cap). They stay
    // in the local log — this user's view keeps their edit — but teammates
    // never get them, so the user is told: id → {id, kind, key, field, reason, ts}.
    var rejected = Object.create(null);
    var n = 0, recorded = false, hold = false;
    var last = { clashes: null, issues: null, comments: null, viewpoints: null, checks: null };
    /** @type {{clashes:any, map:Map<string, any[]>, alias:Map<string, any[]>}} */
    var clashIndex = { clashes: null, map: new Map(), alias: new Map() };
    var pendingScan = [];            // issue lists before a confirm (their new issues get published)
    var stats = { dispatches: 0, records: 0, projected: 0 };
    var now = env.now || function() { return Date.now(); };
    var obKey = (env.outboxPrefix || 'cc_shared_outbox') + ':' + env.writer;

    function i18n(k, en, vars) {
      if (env.i18n) return env.i18n(k, en, vars);
      return vars ? String(en).replace(/\{(\w+)\}/g, function(m, x) { return hasOwn(vars, x) ? String(vars[x]) : m; }) : en;
    }
    function d(a) { stats.dispatches++; env.dispatch(a); }
    function state() { return env.getState ? env.getState() : null; }
    function clashKey(c) {
      if (!c) return null;
      if (c._identityKey) return c._identityKey;
      return env.identityKey ? env.identityKey(c) : null;
    }
    // A second key a clash is known under in the log: the GlobalId form of
    // its identity, which old shared records (api/project.js migration) and
    // older app versions used before UniqueIds were preferred. Fields known
    // under the current key win; the alias only fills the rest.
    function aliasOf(c) {
      if (!c || !env.aliasKey) return null;
      var a = env.aliasKey(c);
      return a && a !== clashKey(c) ? a : null;
    }
    function newId() { return env.writer + '.' + (++n); }

    // ── Outbox (localStorage: survives a closed tab) ──────────────────
    function saveOutbox() {
      var ls = env.storage;
      if (!ls || hold) return; // hold: a batch writes once, at its end
      try {
        if (outbox.length) ls.setItem(obKey, JSON.stringify({ pk: env.projectKey, ts: now(), recs: outbox }));
        else ls.removeItem(obKey);
      } catch (e) { /* quota / private mode: the write still happens this session */ }
    }
    // Outboxes left by an earlier session (a closed tab) of this project. One
    // touched less than a minute ago may belong to a tab that is still open
    // (it writes them itself), so it is looked at again on a later check.
    function adoptOutboxes() {
      var ls = env.storage, got = false;
      if (!ls) return false;
      try {
        var prefix = (env.outboxPrefix || 'cc_shared_outbox') + ':';
        for (var k = ls.length - 1; k >= 0; k--) {
          var lk = ls.key(k);
          if (!lk || lk === obKey || lk.indexOf(prefix) !== 0) continue;
          var ob = JSON.parse(ls.getItem(lk) || 'null');
          if (!ob || ob.pk !== env.projectKey || !Array.isArray(ob.recs) || now() - (ob.ts || 0) < 60000) continue;
          C.addChanges(log, ob.recs);
          ob.recs.forEach(function(r) { var rec = log.changes[r && r.id]; if (rec && outbox.indexOf(rec) === -1 && !written[rec.id]) { outbox.push(rec); got = true; } });
          ls.removeItem(lk);
        }
      } catch (e) { /* unreadable outbox: ignored */ }
      if (got) saveOutbox();
      return got;
    }

    // ── Local edits → records ────────────────────────────────────────
    // One field edit. Skips no-ops; while the record is still in the outbox
    // (and not being written), a further edit of the same field amends it
    // instead of adding a record per keystroke.
    function record(kind, key, field, value, prevLocal) {
      if (!key) return null;
      if (value === undefined) value = null;
      var st = C.fieldState(log, C.groupKey(kind, key, field));
      if (!st && C.same(value, prevLocal)) return null;
      if (st && !st.conflicted && C.same(st.value, value)) return null;
      var lastRec = outbox.length ? outbox[outbox.length - 1] : null;
      if (lastRec && !lastRec.resolution && !inflight[lastRec.id] && field !== 'deleted' && lastRec.target.kind === kind && lastRec.target.key === key &&
          lastRec.field === field && st && !st.conflicted && st.heads.length === 1 && st.heads[0] === lastRec) {
        lastRec.value = value;
        saveOutbox();
        recorded = true;
        return lastRec;
      }
      var r = C.makeChange(log, { id: newId(), user: env.userId, ts: now(), kind: kind, key: key, field: field, value: value, prev: prevLocal === undefined ? null : prevLocal });
      C.addChanges(log, [r]);
      var rec = log.changes[r.id];
      outbox.push(rec);
      stats.records++;
      saveOutbox();
      recorded = true;
      return rec;
    }
    function diffList(kind, key, prefix, before, after) {
      var b = {}, a = {};
      (before || []).forEach(function(x) { if (x && x.id) b[x.id] = x; });
      (after || []).forEach(function(x) { if (x && x.id) a[x.id] = x; });
      Object.keys(a).forEach(function(id) { if (!b[id] || !C.same(b[id], a[id])) record(kind, key, prefix + id, clone(a[id]), b[id] ? clone(b[id]) : null); });
      Object.keys(b).forEach(function(id) { if (!a[id]) record(kind, key, prefix + id, null, clone(b[id])); });
    }
    function noteRecord(nt) { var o = Object.assign({}, nt); delete o.replies; return C.issueRecord(o); }
    // A viewpoint linked to a clash is linked by the clash identity (clash
    // ids are per machine); one linked to an issue keeps the issue id.
    function vpRecord(vp, st) {
      var out = C.viewpointRecord(vp);
      if (vp.linkedId && st) {
        var c = (st.clashes || []).find(function(x) { return x.id === vp.linkedId; });
        if (c) { delete out.linkedId; var k = clashKey(c); if (k) out.linkedClash = k; }
      }
      return out;
    }
    // Model check: `item` is a whole set / table / takeoff; a decision is
    // {d, val, pl} in `d` and its remark in `note`.
    function plain(x) { if (!x) return null; var o = clone(x); delete o._sharedConflict; return o; }
    function verdict(x) { return x && x.d ? { d: x.d, val: x.val == null ? null : x.val, pl: x.pl || '' } : null; }
    // Calls put(key, field, value, before) for what differs between two `checks`.
    function checksDiff(a, b, put) {
      CHECK_LISTS.forEach(function(l) {
        if ((a || {})[l] === (b || {})[l]) return;
        var old = {}, seen = {};
        ((a || {})[l] || []).forEach(function(x) { old[x.id] = x; });
        ((b || {})[l] || []).forEach(function(x) { seen[x.id] = true; if (old[x.id] !== x) put(l + '|' + x.id, 'item', plain(x), plain(old[x.id])); });
        Object.keys(old).forEach(function(id) { if (!seen[id]) put(l + '|' + id, 'item', null, plain(old[id])); });
      });
      var da = (a || {}).decisions || {}, db = (b || {}).decisions || {};
      if (da !== db) Object.keys(Object.assign({}, da, db)).forEach(function(k) {
        if (da[k] === db[k]) return;
        put('d|' + k, 'd', verdict(db[k]), verdict(da[k]));
        put('d|' + k, 'note', (db[k] || {}).note || '', (da[k] || {}).note || '');
      });
    }
    function issueCreated(it) {
      if (!it || !it.id || C.fieldState(log, C.groupKey('issue', it.id, 'created'))) return;
      record('issue', it.id, 'created', C.issueRecord(it), null);
      if (it.comments) diffList('issue', it.id, 'comment:', [], it.comments);
    }

    // Every local (non-sync) action, with the state it was dispatched on and,
    // for batch actions, the id set it applies to.
    function note(a, prev, batchIds) {
      if (!a || !prev) return false;
      var F = C.DECISION_FIELDS, CF = F.concat(CLASH_EXTRA_FIELDS), conflictedTargets = [];
      recorded = false;
      function clashEdit(c, u) {
        var key = clashKey(c);
        CF.forEach(function(f) { if (u && hasOwn(u, f)) { record('clash', key, f, u[f], c[f]); if ((c._sharedConflict || []).length) conflictedTargets.push(C.targetKey('clash', key)); } });
        // reopening a denied clash clears its reason (the reducer does the same)
        if (u && hasOwn(u, 'status') && u.status !== 'denied' && c.status === 'denied' && !hasOwn(u, 'deniedReason') && c.deniedReason) record('clash', key, 'deniedReason', '', c.deniedReason);
      }
      function issueEdit(it, u) {
        F.forEach(function(f) { if (u && hasOwn(u, f)) record('issue', it.id, f, u[f], it[f]); });
        if (u && u.comments) diffList('issue', it.id, 'comment:', it.comments, u.comments);
        if ((it._sharedConflict || []).length) conflictedTargets.push(C.targetKey('issue', it.id));
      }
      var t = a.t;
      if (t === 'UPD_CLASH' && a.u) {
        var c = (prev.clashes || []).find(function(x) { return x.id === a.id; });
        if (c) clashEdit(c, a.u);
        // Confirm creates an issue in the reducer: publish it once it is there
        if (c && a.u.status === 'confirmed' && c.status !== 'confirmed') pendingScan.push(prev.issues || []);
      } else if (t === 'BATCH_UPD_CLASH' && a.u && batchIds) {
        (prev.clashes || []).forEach(function(x) { if (batchIds[x.id]) clashEdit(x, a.u); });
        if (a.u.status === 'confirmed') pendingScan.push(prev.issues || []);
      } else if (t === 'CLASH_BATCH_RESTORE' && a.prev) {
        (prev.clashes || []).forEach(function(x) { if (a.prev[x.id]) clashEdit(x, a.prev[x.id]); });
        // undo / redo of a run's linked-issue changes (status, re-check comment)
        if (a.issuePrev) (prev.issues || []).forEach(function(x) { if (a.issuePrev[x.id]) issueEdit(x, a.issuePrev[x.id]); });
      } else if (t === 'UPD_ISSUE' && a.u) {
        var it = (prev.issues || []).find(function(x) { return x.id === a.id; });
        if (it) issueEdit(it, a.u);
      } else if (t === 'BATCH_UPD_ISSUE' && a.u && batchIds) {
        (prev.issues || []).forEach(function(x) { if (batchIds[x.id]) issueEdit(x, a.u); });
      } else if (t === 'ADD_ISSUE' && a.v && a.v.id) {
        if ((prev.issues || []).some(function(x) { return x.id === a.v.id; })) return false;
        issueCreated(a.v);
      } else if (t === 'DEL_ISSUE' && a.id) {
        if ((prev.issues || []).some(function(x) { return x.id === a.id; })) record('issue', a.id, 'deleted', true, null);
      } else if (t === 'ADD_COMMENT' && a.v && a.v.id) {
        record('note', a.v.id, 'created', noteRecord(a.v), null);
        if (a.v.replies) diffList('note', a.v.id, 'reply:', [], a.v.replies);
      } else if (t === 'UPD_COMMENT' && a.u) {
        var nt = (prev.comments || []).find(function(x) { return x.id === a.id; });
        if (nt) {
          NOTE_FIELDS.forEach(function(f) { if (hasOwn(a.u, f)) record('note', nt.id, f, a.u[f], nt[f]); });
          if (a.u.replies) diffList('note', nt.id, 'reply:', nt.replies, a.u.replies);
          if ((nt._sharedConflict || []).length) conflictedTargets.push(C.targetKey('note', nt.id));
        }
      } else if (t === 'DEL_COMMENT' && a.id) {
        if ((prev.comments || []).some(function(x) { return x.id === a.id; })) record('note', a.id, 'deleted', true, null);
      } else if (t === 'ADD_VIEWPOINT' && a.v && a.v.id && a.v.camera) {
        if (!(prev.viewpoints || []).some(function(x) { return x.id === a.v.id; })) record('viewpoint', a.v.id, 'created', vpRecord(a.v, prev), null);
      } else if (t === 'UPD_VIEWPOINT' && a.u) {
        var vp = (prev.viewpoints || []).find(function(x) { return x.id === a.id; });
        if (vp) {
          VIEWPOINT_FIELDS.forEach(function(f) { if (hasOwn(a.u, f)) record('viewpoint', vp.id, f, a.u[f], vp[f]); });
          if ((vp._sharedConflict || []).length) conflictedTargets.push(C.targetKey('viewpoint', vp.id));
        }
      } else if (t === 'DEL_VIEWPOINT' && a.id) {
        if ((prev.viewpoints || []).some(function(x) { return x.id === a.id; })) record('viewpoint', a.id, 'deleted', true, null);
      } else if ((t === 'SET_CHECKS' && !a.replace && a.v) || t === 'DECIDE_CHECKS') {
        var ck = prev.checks || {}, after = Object.assign({}, ck, a.v);
        if (t === 'DECIDE_CHECKS') {
          after = Object.assign({}, ck, { decisions: Object.assign({}, ck.decisions) });
          (a.v || []).forEach(function(x) { if (a.dec) after.decisions[x.k] = Object.assign({ val: x.val, pl: x.pl }, a.dec); else delete after.decisions[x.k]; });
        }
        hold = true;
        try {
          checksDiff(ck, after, function(key, f, v, was) {
            record('check', key, f, v, was);
            var own = key.slice(0, 2) === 'd|' ? (ck.decisions || {})[key.slice(2)] : (ck[key.slice(0, key.indexOf('|'))] || []).find(function(x) { return x.id === key.slice(key.indexOf('|') + 1); });
            if (own && (own._sharedConflict || []).length) conflictedTargets.push(C.targetKey('check', key));
          });
        } finally { hold = false; }
        saveOutbox();
      }
      var did = recorded;
      if (did && env.onRecorded) env.onRecorded('edit');
      // an edit of a conflicted field joins the conflict: show the agreed
      // value again once the reducer has applied the edit
      if (conflictedTargets.length) setTimeout(function() { project(new Set(conflictedTargets), state()); }, 0);
      return did;
    }

    // The state after an action, seen by the app (App effect on s.issues):
    // the issues a confirm created in the reducer are published.
    function observe(s) {
      if (!pendingScan.length || !s) return false;
      var known = Object.create(null);
      pendingScan.forEach(function(list) { list.forEach(function(i) { if (i && i.id) known[i.id] = true; }); });
      var before = pendingScan;
      pendingScan = [];
      if (before.length && s.issues === before[before.length - 1]) { pendingScan = before; return false; } // not applied yet
      recorded = false;
      (s.issues || []).forEach(function(it) { if (it && it.id && !known[it.id]) issueCreated(it); });
      if (recorded && env.onRecorded) env.onRecorded('edit');
      return recorded;
    }

    // A user's resolution of one conflicted field: one of the competing
    // values or a new one (for a delete conflict: keep = false, delete = true).
    function resolve(o) {
      if (!o || !o.kind || !o.key || !o.field) return false;
      var r = C.makeResolution(log, { id: newId(), user: env.userId, ts: now(), kind: o.kind, key: o.key, field: o.field, value: o.value });
      C.addChanges(log, [r]);
      outbox.push(log.changes[r.id]);
      stats.records++;
      saveOutbox();
      project(new Set([C.targetKey(o.kind, o.key)]), state());
      if (env.onConflicts) env.onConflicts(C.conflictCount(log));
      if (env.onRecorded) env.onRecorded('resolve');
      return true;
    }

    // Publishes, once per browser and shared project (`mark` in storage),
    // this user's own decisions not shared yet (non-default clash values,
    // issues, notes, viewpoints). A value that differs from a shared one is
    // published as a concurrent change — a conflict everyone sees.
    function seed(markKey) {
      var st = state(), ls = env.storage;
      if (!st) return false;
      var mark = env.projectKey + ':' + env.userId;
      try { if (ls && markKey && ls.getItem(markKey) === mark) return false; } catch (e) { /* no storage */ }
      var DEF = { status: ['open', 'auto_resolved'], priority: ['normal'], assignee: [''] };
      var before = outbox.length;
      function seedOne(kind, key, f, v, def) {
        var fs = C.fieldState(log, C.groupKey(kind, key, f));
        if (fs && (C.same(fs.value, v) || fs.conflicted)) return;
        var r = { id: newId(), user: env.userId, ts: now(), target: { kind: kind, key: key }, field: f, value: v, base: null, prev: def };
        C.addChanges(log, [r]);
        outbox.push(log.changes[r.id]);
      }
      (st.clashes || []).forEach(function(c) {
        var key = clashKey(c);
        if (!key) return;
        ['status', 'priority', 'assignee'].forEach(function(f) {
          var v = c[f];
          if (v == null || DEF[f].indexOf(v) !== -1) return;
          seedOne('clash', key, f, v, DEF[f][0]);
        });
        if (c.status === 'denied' && c.deniedReason) seedOne('clash', key, 'deniedReason', c.deniedReason, '');
      });
      (st.issues || []).forEach(function(it) {
        if (!it || !it.id || C.fieldState(log, C.groupKey('issue', it.id, 'created'))) return;
        seedOne('issue', it.id, 'created', C.issueRecord(it), null);
        (it.comments || []).forEach(function(cm) { if (cm && cm.id) seedOne('issue', it.id, 'comment:' + cm.id, clone(cm), null); });
      });
      (st.comments || []).forEach(function(nt) {
        if (!nt || !nt.id || C.fieldState(log, C.groupKey('note', nt.id, 'created'))) return;
        seedOne('note', nt.id, 'created', noteRecord(nt), null);
        (nt.replies || []).forEach(function(rp) { if (rp && rp.id) seedOne('note', nt.id, 'reply:' + rp.id, clone(rp), null); });
      });
      (st.viewpoints || []).forEach(function(vp) {
        if (!vp || !vp.id || !vp.camera || C.fieldState(log, C.groupKey('viewpoint', vp.id, 'created'))) return;
        seedOne('viewpoint', vp.id, 'created', vpRecord(vp, st), null);
      });
      checksDiff(null, st.checks, function(key, f, v) { if (v) seedOne('check', key, f, v, null); });
      try { if (ls && markKey) ls.setItem(markKey, mark); } catch (e) { /* no storage */ }
      if (outbox.length === before) return false;
      stats.records += outbox.length - before;
      saveOutbox();
      project(new Set(C.targets(log).map(function(t) { return C.targetKey(t[0], t[1]); })), st);
      if (env.onConflicts) env.onConflicts(C.conflictCount(log));
      if (env.onRecorded) env.onRecorded('seed');
      return true;
    }

    // ── The log → app state ──────────────────────────────────────────
    function who(r) { var nm = log.names[r.user]; return nm || i18n('sharedConflict.someone', 'a teammate'); }
    function markers(ts) {
      if (!ts.conflicts.length) return undefined;
      return ts.conflicts.map(function(st) {
        /** @type {any} */
        var m = { src: env.src, kind: st.kind, key: st.key, field: st.field,
          agreed: st.known ? { value: st.value === undefined ? null : st.value, user: st.agreed ? who(st.agreed) : null, ts: st.agreed ? st.agreed.ts : null } : null,
          heads: st.heads.map(function(h) { return { id: h.id, field: h.field, user: who(h), mine: h.user === env.userId, ts: h.ts, value: h.value }; }) };
        if (st.deleteConflict) m.deleteConflict = true;
        return m;
      });
    }
    function markerSig(m) { return m && m.length ? JSON.stringify(m.map(function(x) { return [x.src, x.field, x.agreed && x.agreed.value, x.heads.map(function(h) { return h.id + '@' + h.user; })]; })) : ''; }
    /** @returns {Map<string, any[]>} */
    function clashesByKey(st) {
      if (clashIndex.clashes === st.clashes) return clashIndex.map;
      var map = new Map(), alias = new Map();
      (st.clashes || []).forEach(function(c) {
        var k = clashKey(c);
        if (!k) return;
        var arr = map.get(k); if (arr) arr.push(c); else map.set(k, [c]);
        var a = aliasOf(c);
        if (a) { var al = alias.get(a); if (al) al.push(c); else alias.set(a, [c]); }
      });
      clashIndex = { clashes: st.clashes, map: map, alias: alias };
      return map;
    }
    // Local clashes a clash target applies to: by current key or by alias.
    function clashesFor(st, key) {
      var main = clashesByKey(st).get(key) || [], al = clashIndex.alias.get(key);
      return al ? main.concat(al) : main;
    }
    function mergeList(local, ts, prefix) {
      var byId = new Map(), changed = false;
      (local || []).forEach(function(x) { if (x && x.id) byId.set(x.id, x); });
      Object.keys(ts.fields).forEach(function(f) {
        if (f.indexOf(prefix) !== 0) return;
        var fs = ts.fields[f], id = f.slice(prefix.length);
        if (!fs.known) return;
        if (fs.value == null) { if (byId.has(id)) { byId.delete(id); changed = true; } return; }
        var cur = byId.get(id);
        if (!cur || !C.same(cur, fs.value)) { byId.set(id, fs.value); changed = true; }
      });
      if (!changed) return null;
      return Array.from(byId.values()).sort(function(a, b) { return (a.ts || 0) - (b.ts || 0); });
    }
    function isDeleted(ts) { var del = ts.fields.deleted; return !!(del && del.known && del.value === true); }
    // A viewpoint captured for an issue goes with it: the reducer drops them
    // together and only the issue's delete is recorded. So a viewpoint whose
    // issue is deleted in the log is not shown, and projecting an issue
    // projects its viewpoints too (Keep after a delete brings them back).
    function issueGone(crV) {
      var link = crV && crV.known && crV.value ? crV.value.linkedId : null;
      return !!link && isDeleted(C.targetState(log, 'issue', link));
    }
    // issue key → viewpoint target keys, rebuilt only when the log grew
    var vpByIssue = { size: -1, map: new Map() };
    function viewpointsOfIssues() {
      if (vpByIssue.size === log.size) return vpByIssue.map;
      var map = new Map(), pre = C.targetKey('viewpoint', '');
      Object.keys(log.targets).forEach(function(tk) {
        if (tk.indexOf(pre) !== 0) return;
        var fs = C.fieldState(log, C.groupKey('viewpoint', tk.slice(pre.length), 'created'));
        var link = fs && fs.known && fs.value ? fs.value.linkedId : null;
        if (!link) return;
        var arr = map.get(link); if (arr) arr.push(tk); else map.set(link, [tk]);
      });
      vpByIssue = { size: log.size, map: map };
      return map;
    }
    function withIssueViewpoints(tks) {
      var pre = C.targetKey('issue', ''), out = null, map = null;
      tks.forEach(function(tk) {
        if (tk.indexOf(pre) !== 0) return;
        map = map || viewpointsOfIssues();
        var vs = map.get(tk.slice(pre.length));
        if (vs) { out = out || new Set(tks); vs.forEach(function(v) { out.add(v); }); }
      });
      return out || tks;
    }
    // Puts the shared value of every field of the given targets (and their
    // conflict markers) on the local clashes / issues / notes / viewpoints.
    // Dispatches only what differs (all `_fromSync`). Returns the number of
    // dispatches.
    function project(tks, st) {
      if (!st || !tks || !tks.size) return 0;
      tks = withIssueViewpoints(tks);
      var F = C.DECISION_FIELDS, CF = F.concat(CLASH_EXTRA_FIELDS), restore = {}, nRestore = 0, cnt = 0;
      var issues = new Map(); (st.issues || []).forEach(function(i) { issues.set(i.id, i); });
      var notes = new Map(); (st.comments || []).forEach(function(c) { notes.set(c.id, c); });
      var vps = new Map(); (st.viewpoints || []).forEach(function(v) { vps.set(v.id, v); });
      function dd(a) { d(a); cnt++; }
      /** @type {any} */
      var checks = null;
      function checkTarget(key, ts, mk, sig) {
        var i = key.indexOf('|'), l = key.slice(0, i), id = key.slice(i + 1), ck = checks || st.checks || {};
        /** @param {any} patch */
        function put(patch) { checks = Object.assign({}, ck, patch); }
        if (l === 'd') {
          var cur = (ck.decisions || {})[id], fd = ts.fields.d, fn = ts.fields.note;
          var v = fd && fd.known ? fd.value : verdict(cur), nt = fn && fn.known ? fn.value || '' : (cur || {}).note || '';
          if (C.same(v, verdict(cur)) && (!v || nt === ((cur || {}).note || '')) && markerSig((cur || {})._sharedConflict) === sig) return;
          var h = fd && fd.heads[fd.heads.length - 1], next = Object.assign({}, ck.decisions);
          if (!v && !mk) delete next[id];
          else {
            next[id] = Object.assign({}, v, { note: nt, by: h && h.user !== env.userId ? who(h) : (cur || {}).by || '', at: h ? h.ts : (cur || {}).at });
            if (mk) next[id]._sharedConflict = mk;
          }
          put({ decisions: next });
        } else if (CHECK_LISTS.indexOf(l) >= 0) {
          var f = ts.fields.item, list = ck[l] || [], at = list.findIndex(function(x) { return x.id === id; }), was = at >= 0 ? list[at] : null;
          if (!f || !f.known && !mk) return;
          var item = f.known ? f.value : plain(was);
          if (C.same(item, plain(was)) && markerSig((was || {})._sharedConflict) === sig) return;
          var out = list.slice();
          if (item) { item = Object.assign({}, item, { id: id }); if (mk) item._sharedConflict = mk; if (at >= 0) out[at] = item; else out.push(item); }
          else if (at >= 0) out.splice(at, 1);
          put({ [l]: out });
        }
      }
      tks.forEach(function(tk) {
        var i = tk.indexOf('\u0001'), kind = tk.slice(0, i), key = tk.slice(i + 1);
        var ts = C.targetState(log, kind, key), mk = markers(ts), sig = markerSig(mk);
        if (kind === 'clash') {
          clashesFor(st, key).forEach(function(c) {
            var patch = {}, any = false;
            // current key first, the GlobalId alias for what it does not know
            var mk0 = clashKey(c), al = aliasOf(c);
            var tsMain = mk0 === key ? ts : C.targetState(log, 'clash', mk0);
            var tsAl = al ? (al === key ? ts : C.targetState(log, 'clash', al)) : null;
            CF.forEach(function(f) {
              var fs = tsMain.fields[f];
              if ((!fs || !fs.known) && tsAl) fs = tsAl.fields[f];
              if (!fs || !fs.known) return;
              if (f === 'status' && c.status === 'auto_resolved') return; // the geometry says it is gone
              if (!C.same(c[f], fs.value)) { patch[f] = fs.value; any = true; }
              // a teammate's deny: who and when are the status record's own
              if (f === 'status' && fs.value === 'denied' && !fs.conflicted && fs.heads && fs.heads.length) {
                var h = fs.heads[fs.heads.length - 1];
                if (h.user !== env.userId && c.deniedAt !== h.ts) { patch.deniedBy = who(h); patch.deniedAt = h.ts; any = true; }
              }
            });
            var cmk = tsAl ? (markers(tsMain) || []).concat(markers(tsAl) || []) : markers(tsMain);
            if (cmk && !cmk.length) cmk = undefined;
            if (markerSig(c._sharedConflict) !== markerSig(cmk)) { patch._sharedConflict = cmk; any = true; }
            if (any) { restore[c.id] = patch; nRestore++; }
          });
        } else if (kind === 'issue') {
          var cr = ts.fields.created, loc = issues.get(key);
          if (isDeleted(ts)) { if (loc) dd({ t: 'DEL_ISSUE', id: key, _fromSync: true }); return; }
          var patchI = {}, anyI = false;
          F.forEach(function(f) { var fs = ts.fields[f]; if (fs && fs.known && (!loc || !C.same(loc[f], fs.value))) { patchI[f] = fs.value; anyI = true; } });
          var cms = mergeList(loc ? loc.comments : [], ts, 'comment:');
          if (cms) { patchI.comments = cms; anyI = true; }
          if (!loc) {
            if (!cr || !cr.known || !cr.value) return;
            dd({ t: 'ADD_ISSUE', v: Object.assign({}, cr.value, patchI, { id: key, _sharedConflict: mk }), _fromSync: true });
            return;
          }
          if (markerSig(loc._sharedConflict) !== sig) { patchI._sharedConflict = mk; anyI = true; }
          if (anyI) dd({ t: 'UPD_ISSUE', id: key, u: patchI, _fromSync: true });
        } else if (kind === 'note') {
          var crN = ts.fields.created, ln = notes.get(key);
          if (isDeleted(ts)) { if (ln) dd({ t: 'DEL_COMMENT', id: key, _fromSync: true }); return; }
          var patchN = {}, anyN = false;
          NOTE_FIELDS.forEach(function(f) { var fs = ts.fields[f]; if (fs && fs.known && (!ln || !C.same(ln[f], fs.value))) { patchN[f] = fs.value; anyN = true; } });
          var reps = mergeList(ln ? ln.replies : [], ts, 'reply:');
          if (reps) { patchN.replies = reps; anyN = true; }
          if (!ln) {
            if (!crN || !crN.known || !crN.value) return;
            dd({ t: 'ADD_COMMENT', v: Object.assign({ replies: [] }, crN.value, patchN, { id: key, _sharedConflict: mk }), _fromSync: true });
            return;
          }
          if (markerSig(ln._sharedConflict) !== sig) { patchN._sharedConflict = mk; anyN = true; }
          if (anyN) dd({ t: 'UPD_COMMENT', id: key, u: patchN, _fromSync: true });
        } else if (kind === 'check') {
          checkTarget(key, ts, mk, sig);
        } else if (kind === 'viewpoint') {
          var crV = ts.fields.created, lv = vps.get(key);
          if (isDeleted(ts) || issueGone(crV)) { if (lv) dd({ t: 'DEL_VIEWPOINT', id: key, _fromSync: true }); return; }
          var patchV = {}, anyV = false;
          VIEWPOINT_FIELDS.forEach(function(f) { var fs = ts.fields[f]; if (fs && fs.known && (!lv || !C.same(lv[f], fs.value))) { patchV[f] = fs.value; anyV = true; } });
          if (!lv) {
            if (!crV || !crV.known || !crV.value) return;
            var v = Object.assign({}, crV.value);
            if (v.linkedClash) { var lc = clashesFor(st, v.linkedClash)[0]; v.linkedId = lc ? lc.id : null; delete v.linkedClash; }
            dd({ t: 'ADD_VIEWPOINT', v: Object.assign(v, patchV, { id: key, _sharedConflict: mk }), _fromSync: true });
            return;
          }
          if (markerSig(lv._sharedConflict) !== sig) { patchV._sharedConflict = mk; anyV = true; }
          if (anyV) dd({ t: 'UPD_VIEWPOINT', id: key, u: patchV, _fromSync: true });
        }
      });
      if (checks) dd({ t: 'SET_CHECKS', v: checks, _fromSync: true });
      if (nRestore) dd({ t: 'CLASH_BATCH_RESTORE', prev: restore, keepIssueIds: null, _fromSync: true });
      stats.projected += cnt;
      return cnt;
    }
    // Teammates' changes in the History of each clash / issue.
    function history(recs, st) {
      if (!st) return;
      var out = [];
      recs.forEach(function(r) {
        if (r.user === env.userId || r.target.kind === 'viewpoint' || r.target.kind === 'check') return;
        var targetId = r.target.kind === 'clash' ? (clashesFor(st, r.target.key)[0] || {}).id : r.target.key;
        if (!targetId) return;
        out.push({ id: r.id, ts: r.ts, user: who(r), type: r.target.kind === 'clash' ? 'clash_update' : (r.field === 'created' ? 'issue_created' : r.field === 'deleted' ? (r.value === true ? 'issue_deleted' : 'issue_update') : 'issue_update'),
          targetId: targetId, field: r.field, value: (r.value && typeof r.value === 'object') ? (r.value.title || r.value.text || r.value.name || '') : r.value });
      });
      if (out.length) d({ t: 'MERGE_CHANGELOG', v: out });
    }
    function allOf(kind) {
      var out = [];
      C.targets(log).forEach(function(t) { if (t[0] === kind) out.push(C.targetKey(t[0], t[1])); });
      return out;
    }

    // ── Transport side ───────────────────────────────────────────────
    // Records the transport read (a file, a pull). Malformed ones are dropped
    // by the core. Returns the newly added records and the targets touched.
    function ingest(recs, names) {
      var add = C.addChanges(log, recs || []);
      if (names) C.addNames(log, names);
      (recs || []).forEach(function(r) { if (r && typeof r.id === 'string') written[r.id] = true; });
      return { added: add.added.map(function(id) { return log.changes[id]; }), touched: add.touched };
    }
    // After reading: apply what changed (and everything of a kind whose local
    // array was replaced — a detection run, a project load). Nothing new →
    // no dispatch.
    function sync(o) {
      o = o || {};
      var st = state(), touched = new Set(o.touched || []);
      if (o.full) C.targets(log).forEach(function(t) { touched.add(C.targetKey(t[0], t[1])); });
      if (st) {
        if (st.clashes !== last.clashes) { allOf('clash').forEach(function(t) { touched.add(t); }); last.clashes = st.clashes; }
        if (st.issues !== last.issues) { allOf('issue').forEach(function(t) { touched.add(t); }); last.issues = st.issues; }
        if (st.comments !== last.comments) { allOf('note').forEach(function(t) { touched.add(t); }); last.comments = st.comments; }
        if (st.viewpoints !== last.viewpoints) { allOf('viewpoint').forEach(function(t) { touched.add(t); }); last.viewpoints = st.viewpoints; }
        if (st.checks !== last.checks) { allOf('check').forEach(function(t) { touched.add(t); }); last.checks = st.checks; }
      }
      var projected = touched.size ? project(touched, st) : 0;
      if (o.remote && o.remote.length) history(o.remote, st);
      if ((projected || (o.remote && o.remote.length)) && env.onConflicts) env.onConflicts(C.conflictCount(log));
      return projected;
    }
    // Pending own records to store, marked as being written (no amending).
    function takeBatch(max) {
      var out = [];
      for (var i = 0; i < outbox.length && (!max || out.length < max); i++) {
        if (inflight[outbox[i].id]) continue;
        inflight[outbox[i].id] = true;
        out.push(outbox[i]);
      }
      return out;
    }
    function done(batch) {
      var ids = Object.create(null);
      (batch || []).forEach(function(r) { ids[r.id] = true; written[r.id] = true; delete inflight[r.id]; });
      outbox = outbox.filter(function(r) { return !ids[r.id]; });
      saveOutbox();
    }
    function release(batch) { (batch || []).forEach(function(r) { delete inflight[r.id]; }); }
    // The store refused these (`[{id, reason}]`): taken out of the outbox
    // like a stored record (retrying gives the same answer), kept in the
    // local log, and listed until the user dismisses them. Returns how many
    // were not known as refused yet.
    function reject(list) {
      var fresh = 0;
      (list || []).forEach(function(x) {
        if (!x || typeof x.id !== 'string') return;
        var r = log.changes[x.id];
        delete inflight[x.id];
        written[x.id] = true;
        if (rejected[x.id]) return;
        rejected[x.id] = { id: x.id, kind: r ? r.target.kind : null, key: r ? r.target.key : null, field: r ? r.field : null,
          reason: typeof x.reason === 'string' ? x.reason.slice(0, 40) : 'malformed', ts: r ? r.ts : null };
        fresh++;
      });
      if (fresh) { outbox = outbox.filter(function(r) { return !rejected[r.id]; }); saveOutbox(); }
      return fresh;
    }
    function rejectedList() { return Object.keys(rejected).map(function(id) { return Object.assign({}, rejected[id]); }); }
    function dismissRejected() { rejected = Object.create(null); }
    function clearMarkers() {
      var st = state();
      if (!st) return;
      var restore = {}, any = false;
      function mine(m) { return m && m.some(function(x) { return x.src === env.src || !x.src; }); }
      (st.clashes || []).forEach(function(c) { if (mine(c._sharedConflict)) { restore[c.id] = { _sharedConflict: undefined }; any = true; } });
      if (any) d({ t: 'CLASH_BATCH_RESTORE', prev: restore, keepIssueIds: null, _fromSync: true });
      var ck = st.checks || {}, u = {};
      CHECK_LISTS.forEach(function(l) { if ((ck[l] || []).some(function(x) { return mine(x._sharedConflict); })) u[l] = ck[l].map(plain); });
      Object.keys(ck.decisions || {}).forEach(function(k) { if (mine(ck.decisions[k]._sharedConflict)) { u.decisions = u.decisions || Object.assign({}, ck.decisions); u.decisions[k] = plain(ck.decisions[k]); } });
      if (Object.keys(u).length) d({ t: 'SET_CHECKS', v: u, _fromSync: true });
      (st.issues || []).forEach(function(i) { if (mine(i._sharedConflict)) d({ t: 'UPD_ISSUE', id: i.id, u: { _sharedConflict: undefined }, _fromSync: true }); });
      (st.comments || []).forEach(function(c) { if (mine(c._sharedConflict)) d({ t: 'UPD_COMMENT', id: c.id, u: { _sharedConflict: undefined }, _fromSync: true }); });
      (st.viewpoints || []).forEach(function(v) { if (mine(v._sharedConflict)) d({ t: 'UPD_VIEWPOINT', id: v.id, u: { _sharedConflict: undefined }, _fromSync: true }); });
    }

    return {
      src: env.src, userId: env.userId, writer: env.writer, projectKey: env.projectKey,
      log: log, stats: stats,
      note: note, observe: observe, resolve: resolve, seed: seed,
      ingest: ingest, sync: sync, project: project,
      takeBatch: takeBatch, done: done, release: release,
      reject: reject, rejected: rejectedList, dismissRejected: dismissRejected,
      pending: function() { return outbox.length; },
      outbox: function() { return outbox.slice(); },
      saveOutbox: saveOutbox, adoptOutboxes: adoptOutboxes,
      markWritten: function(ids) { (ids || []).forEach(function(id) { written[id] = true; }); },
      conflictCount: function() { return C.conflictCount(log); },
      clearMarkers: clearMarkers
    };
  }

  // ── Active sessions (the folder and / or the cloud project) ─────────
  // The core's dispatch wrapper and the conflict UI talk to these, never to
  // a transport directly.
  var sessions = [];
  /** @param {any} s */
  function register(s) { if (s && sessions.indexOf(s) === -1) sessions.push(s); return s; }
  /** @param {any} s */
  function unregister(s) { var i = sessions.indexOf(s); if (i !== -1) sessions.splice(i, 1); }
  /** @param {any} a @param {any} prev @param {any} batchIds */
  function noteAll(a, prev, batchIds) { sessions.slice().forEach(function(s) { try { s.note(a, prev, batchIds); } catch (e) { if (typeof console !== 'undefined') console.warn('[shared] note failed:', e); } }); }
  /** @param {any} st */
  function observeAll(st) { sessions.slice().forEach(function(s) { try { s.observe(st); } catch (e) { /* next observe retries */ } }); }
  // Routed to the session whose log the marker came from (`src`).
  /** @param {{src?:string, kind:string, key:string, field:string, value:any}} o */
  function resolveAny(o) {
    var hit = false;
    sessions.forEach(function(s) { if (!hit && (!o.src || o.src === s.src)) hit = s.resolve(o); });
    return hit;
  }

  // ── One sharing mode at a time ────────────────────────────────────
  // The folder and the project key each keep their own log; with both
  // linked, one log's values and conflict markers would overwrite the
  // other's on the same item, and a teammate on only one of them never
  // sees the other's decisions. So a transport claims the link before it
  // starts (the folder before it touches the folder, the cloud before its
  // first pull) and a claim held by the other mode is refused — the UI
  // says which mode is linked and how to leave it.
  /** @type {{src:string, label:string}|null} */
  var holder = null;
  /** @param {string} src @param {string} [label] @returns {{src:string, label:string}|null} the other mode's claim, or null when the link is ours */
  function claimLink(src, label) {
    if (holder && holder.src !== src) return { src: holder.src, label: holder.label };
    holder = { src: src, label: label || '' };
    return null;
  }
  /** @param {string} src */
  function releaseLink(src) { if (holder && holder.src === src) holder = null; }
  function linkHolder() { return holder ? { src: holder.src, label: holder.label } : null; }

  return Object.freeze({
    contractVersion: 1,
    NOTE_FIELDS: NOTE_FIELDS,
    CLASH_EXTRA_FIELDS: CLASH_EXTRA_FIELDS,
    VIEWPOINT_FIELDS: VIEWPOINT_FIELDS,
    createSession: createSession,
    register: register,
    unregister: unregister,
    sessions: function() { return sessions.slice(); },
    noteAll: noteAll,
    observeAll: observeAll,
    resolve: resolveAny,
    claimLink: claimLink,
    releaseLink: releaseLink,
    linkHolder: linkHolder
  });
}));
