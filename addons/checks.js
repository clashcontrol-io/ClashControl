// @ts-check
// ── Model check: rule sets, classes, takeoff ─────────────────────────
// The engine behind the Model check panel (ModelCheckPanel in index.html;
// docs/INTERNALS.md §21.74). Nothing here draws or mounts UI.
//
// One vocabulary for everything: a KEY names a value of an element
// ('@type', '@storey', '#area', 'Pset_WallCommon.FireRating',
// '@class:<id>'), a CONDITION tests one value, a FILTER is a list of
// conditions read top to bottom. Rules, classes, takeoffs and 3D colours all
// use the same keys and filters, so a class made once works everywhere.
//
// Loaded on first use (window._ccEnsureAddon('checks')). Pure except for the
// geometry it is given (`env.geo`), so tests run it in node.
(function(/** @type {any} */ root) {
  'use strict';

  // ── Values ───────────────────────────────────────────────────────

  /** @param {any} v */
  function str(v) {
    if (v != null && typeof v === 'object') v = v.value != null ? v.value : null;
    if (v == null) return null;
    var s = String(v).trim();
    return s === '' ? null : s;
  }
  // "2,5 m", "120 mm", "1.200,50": the leading number; a stated length / area
  // / volume unit is turned into metres.
  var UNIT = { mm: 1e-3, cm: 1e-2, dm: 1e-1, m: 1, mm2: 1e-6, cm2: 1e-4, m2: 1, mm3: 1e-9, cm3: 1e-6, m3: 1 };
  /** @param {any} v @returns {number|null} */
  function num(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    var s = str(v);
    if (s == null) return null;
    var m = /^([+\-]?[\d.,]*\d(?:[eE][+\-]?\d+)?)\s*([a-zA-Z]+[23²³]?)?/.exec(s);
    if (!m) return null;
    var t = m[1], c = t.lastIndexOf(','), d = t.lastIndexOf('.');
    if (c >= 0 && d >= 0) t = c > d ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '');
    else if (c >= 0) t = t.indexOf(',') === c ? t.replace(',', '.') : t.replace(/,/g, '');
    else if (d >= 0 && t.indexOf('.') !== d) t = t.replace(/\./g, '');
    var n = parseFloat(t), u = UNIT[String(m[2] || '').replace('²', '2').replace('³', '3')];
    return isNaN(n) ? null : u ? n * u : n;
  }
  /** @param {any} v */
  function hasUnit(v) { return typeof v !== 'number' && /\d\s*[cdm]?m[23²³]?\s*$/i.test(str(v) || ''); }
  // The number to compare `have` with. A file that does not say what its number
  // measures (`si` false) is read in the unit the limit is written in.
  /** @param {any} have @param {any} want @param {boolean} [si] */
  function limit(have, want, si) { return !si && hasUnit(want) && !hasUnit(have) ? num(String(want).replace(/[a-zA-Z²³].*$/, '')) : num(want); }

  // Which of an element's quantities answers "area", "volume", …: the net
  // value first. Names are the IFC standard's; any other name the file marks
  // as that kind of quantity comes last.
  var BEST = {
    area: ['netsidearea', 'netfloorarea', 'netarea', 'grosssidearea', 'grossfloorarea', 'grossarea', 'area', 'outersurfacearea'],
    volume: ['netvolume', 'grossvolume', 'volume'],
    length: ['length'], height: ['height', 'finishceilingheight'], width: ['width', 'thickness', 'depth'],
    weight: ['netweight', 'grossweight', 'weight'], perimeter: ['netperimeter', 'grossperimeter', 'perimeter']
  };
  var KIND = { area: 'a', volume: 'v', length: 'l', height: 'l', width: 'l', perimeter: 'l', weight: 'w' };
  /** Kind of a quantity by its name when the file did not say. @param {string} n */
  function kindByName(n) {
    return /area$/i.test(n) ? 'a' : /volume$/i.test(n) ? 'v' : /weight$/i.test(n) ? 'w' : /count$/i.test(n) ? 'n'
      : /(length|width|height|depth|thickness|perimeter)$/i.test(n) ? 'l' : null;
  }
  // SI per file unit for a quantity kind. A file that declares a length unit
  // but no area / volume unit follows IFC: the units are independent, so the
  // square / cube of the length unit is the best reading.
  /** @param {any} m @param {string|null|undefined} kind */
  function unitOf(m, kind) {
    var st = (m && m.stats) || {}, u = st.units || {}, l = u.l || (st.unitScale ? 1 / st.unitScale : 1);
    if (kind === 'l') return l;
    if (kind === 'a') return u.a || (st.units ? l * l : 1);
    if (kind === 'v') return u.v || (st.units ? l * l * l : 1);
    return 1;
  }
  /** @param {any} m @param {string} name @param {any} raw */
  function quantitySI(m, name, raw) {
    var n = num(raw);
    if (n == null) return null;
    var q = m && m.stats && m.stats.units && m.stats.units.q;
    return n * unitOf(m, (q && q[name]) || kindByName(name));
  }

  // IfcDoorStandardCase and the like are doors.
  /** @param {any} p */
  function typeOf(p) { return String((p && p.ifcType) || '').replace(/(Standard|Elemented)Case$/i, ''); }
  var ATTR = {
    type: typeOf, predef: function(p) { return p.predefinedType || (p.typeObject && p.typeObject.predef); },
    name: function(p) { return p.name; }, longName: function(p) { return p.longName; }, desc: function(p) { return p.description; },
    typeName: function(p) { return (p.typeObject && p.typeObject.name) || p.objectType; }, objectType: function(p) { return p.objectType; },
    storey: function(p) { return p.storey; }, material: function(p) { return p.material; }, guid: function(p) { return p.globalId; },
    system: function(p) { var g = (p.groups || []).filter(function(x) { return !/zone/i.test(x.cls || ''); }); return g.length ? g.map(function(x) { return x.name; }).join(', ') : null; },
    zone: function(p) { var g = (p.groups || []).filter(function(x) { return /zone/i.test(x.cls || ''); }); return g.length ? g.map(function(x) { return x.name; }).join(', ') : null; }
  };
  // The classification reference; without one, a property the country packs
  // name as holding the code (naming.classificationKeys, e.g. 'NL/SfB').
  /** @param {any} ctx @param {any} p */
  function codeOf(ctx, p) {
    if (p.classification && p.classification.length) return str(p.classification[0].code);
    var keys = ctx.env.codeKeys || [], ps = p.psets || {};
    if (keys.length) for (var sn in ps) for (var k in ps[sn]) if (keys.indexOf(lower(k).replace(/[^a-z0-9]/g, '')) >= 0) { var v = str(ps[sn][k]); if (v != null) return v; }
    return null;
  }
  function lower(s) { return String(s).toLowerCase(); }

  // The value of a key on an element. Text, or a number in SI for '#…' and
  // for quantities and properties the file marks as a length, area or volume.
  // `why` (optional) gets .measured = true when the number was measured from
  // the shape because the file states none, and .si = true for metres.
  /** @param {any} ctx @param {any} it @param {string} key @param {any} [why] @returns {any} */
  function value(ctx, it, key, why) {
    var p = it.el.props || {}, c = key.charAt(0);
    if (c === '@') {
      var a = key.slice(1);
      if (a === 'model') return str(it.m.name);
      if (a === 'discipline') return str(ctx.env.discipline ? ctx.env.discipline(it.el, it.m) : it.m.discipline);
      if (a === 'room') { var rm = roomOf(ctx, it); return rm ? roomName(rm) : null; }
      if (a.slice(0, 6) === 'class:') return classOf(ctx, it, a.slice(6));
      if (a === 'code') return codeOf(ctx, p);
      return ATTR[a] ? str(ATTR[a](p)) : null;
    }
    if (c === '#') {
      var w = key.slice(1), q = p.quantities || {}, names = BEST[w], k, i, n;
      if (why) why.si = true;
      if (w === 'count') return 1;
      if (!names) return null;
      if (w === 'width' && p.overallWidth) return p.overallWidth;
      if (w === 'height' && p.overallHeight) return p.overallHeight;
      var byLow = {}; for (k in q) byLow[lower(k)] = k;
      for (i = 0; i < names.length; i++) if (byLow[names[i]] && (n = quantitySI(it.m, byLow[names[i]], q[byLow[names[i]]])) != null && n > 0) return n;
      var kinds = (it.m.stats && it.m.stats.units && it.m.stats.units.q) || {};
      if (w === 'area' || w === 'volume' || w === 'weight') for (k in q) if (kinds[k] === KIND[w] && !/cross|section|footprint|opening|hole|doorsnede|sparing/i.test(k) && (n = quantitySI(it.m, k, q[k])) != null && n > 0) return n;
      var g = w === 'weight' || w === 'perimeter' ? null : measure(ctx, it);
      if (!g || !(g[w] > 0)) return null;
      if (why) why.measured = true;
      return g[w];
    }
    var d = key.indexOf('.'), set = d > 0 && d < key.length - 1 ? lower(key.slice(0, d)) : null, name = lower(set ? key.slice(d + 1) : key), out = null;
    if (p.quantities && (!set || /^(qto_|basequantities$)/.test(set))) for (var qk in p.quantities) if (lower(qk) === name) { var qv = quantitySI(it.m, qk, p.quantities[qk]); if (qv != null) out = qv; }
    if (out != null) { if (why) why.si = true; return out; }
    var ps = p.psets || {};
    for (var sn in ps) if (!set || lower(sn) === set) for (var pk in ps[sn]) if (lower(pk) === name) {
      var raw = ps[sn][pk], v = str(raw), kd = p.pk && p.pk[sn + '.' + pk], pn = kd ? num(raw) : null;
      if (v == null) continue;
      if (why) why.si = pn != null;
      out = pn != null ? pn * unitOf(it.m, kd) : typeof raw === 'number' ? raw : v;
    }
    return out;
  }
  /** What a numeric key measures: 'l' | 'a' | 'v' | 'w' | 'n' | null. @param {any} ctx @param {string} key */
  function keyKind(ctx, key) {
    if (key.charAt(0) === '#') return key === '#count' ? 'n' : KIND[key.slice(1)] || null;
    if (key.charAt(0) === '@') return null;
    if (!/^(qto_|basequantities\.)/i.test(key)) {
      if (ctx.kinds === undefined) {
        ctx.kinds = {};
        ctx.models.forEach(function(/** @type {any} */ m) {
          var e = (m.elements || []).find(function(/** @type {any} */ x) { return x.props && x.props.pk; });
          if (e) for (var k in e.props.pk) { ctx.kinds[lower(k)] = ctx.kinds[lower(k.slice(k.indexOf('.') + 1))] = e.props.pk[k]; }
        });
      }
      return ctx.kinds[lower(key)] || null;
    }
    var name = key.slice(key.indexOf('.') + 1);
    for (var i = 0; i < ctx.models.length; i++) { var u = ctx.models[i].stats && ctx.models[i].stats.units; if (u && u.q && u.q[name]) return u.q[name]; }
    return kindByName(name);
  }

  // ── Conditions, filters, classes ─────────────────────────────────

  // Text with * and ? as wildcards, capitals ignored; several texts separated
  // by ; mean "one of these".
  var patMemo = Object.create(null);
  /** @param {string} pat @returns {(v:string)=>boolean} */
  function matcher(pat) {
    var hit = patMemo[pat];
    if (hit) return hit;
    var tests = String(pat).split(';').map(function(s) { return lower(s.trim()); }).filter(Boolean).map(function(s) {
      if (!/[*?]/.test(s)) return function(/** @type {string} */ v) { return v === s; };
      // Linear wildcard match (no regular expression, so no slow patterns).
      return function(/** @type {string} */ v) {
        var i = 0, j = 0, star = -1, mark = 0;
        while (i < v.length) {
          if (j < s.length && (s[j] === '?' || (s[j] === v[i] && s[j] !== '*'))) { i++; j++; }
          else if (j < s.length && s[j] === '*') { star = j++; mark = i; }
          else if (star >= 0) { j = star + 1; i = ++mark; }
          else return false;
        }
        while (s[j] === '*') j++;
        return j === s.length;
      };
    });
    return (patMemo[pat] = function(v) { v = lower(v); for (var i = 0; i < tests.length; i++) if (tests[i](v)) return true; return false; });
  }
  var TRUE = { 'true': 1, '.t.': 1, 't': 1, '1': 1, 'yes': 1 }, FALSE = { 'false': 1, '.f.': 1, 'f': 1, '0': 1, 'no': 1 };
  // "Same value": a number with a small tolerance, the spellings of true and
  // false, else text without capitals (wildcards in `want`, ; = one of these).
  // Text that looks like a number stays text: room 1.10 is not room 1.1.
  /** @param {any} have @param {any} want @param {boolean} [si] */
  function same(have, want, si) {
    var w = str(want);
    if (have == null || w == null) return false;
    var h = lower(str(have));
    return w.split(';').some(function(one) {
      var l = lower(one.trim());
      if (!l) return false;
      if ((TRUE[l] && TRUE[h]) || (FALSE[l] && FALSE[h])) return true;
      if (typeof have === 'number' && !/[*?]/.test(l)) {
        var b = limit(have, l, si);
        return b != null && Math.abs(have - b) <= 1e-6 * Math.max(1, Math.abs(have), Math.abs(b));
      }
      return matcher(l)(h) || (/^[\d.,]+$/.test(l) && h.replace(/,/g, '.') === l.replace(/,/g, '.'));
    });
  }
  // One condition {type?, key?, op, val}: `type` alone means "is of this type".
  /** @param {any} ctx @param {any} it @param {any} c */
  function test(ctx, it, c) {
    if (c.type && !matcher(c.type)(typeOf(it.el.props)) && !matcher(c.type)(String((it.el.props || {}).ifcType || ''))) return false;
    if (!c.key) return !!c.type;
    var why = {};
    return passes(value(ctx, it, c.key, why), c.op, c.val, /** @type {any} */ (why).si);
  }
  /** @param {any} v @param {string} op @param {any} want @param {boolean} [si] */
  function passes(v, op, want, si) {
    var a, b;
    switch (op) {
      case 'set': return v != null;
      case 'unset': return v == null;
      case 'isnt': return v == null || !same(v, want, si);
      case 'has': return v != null && String(want || '').split(';').some(function(w) { w = lower(w.trim()); return !!w && lower(v).indexOf(w) >= 0; });
      case 'gte': case 'lte':
        a = num(v); b = limit(v, want, si);
        return a != null && b != null && (op === 'gte' ? a >= b - 1e-9 : a <= b + 1e-9);
      default: return same(v, want, si);
    }
  }
  // A filter is read top to bottom: 'add' puts elements in, 'and' keeps only
  // those that also match, 'not' takes elements out. Empty = everything.
  /** @param {any} ctx @param {any} it @param {any[]|undefined} f */
  function inFilter(ctx, it, f) {
    if (!f || !f.length) return !isRoom(it);
    var inn = f[0].mode === 'and' || f[0].mode === 'not';
    for (var i = 0; i < f.length; i++) {
      var c = f[i];
      if (!c.type && !c.key) continue;
      if (c.mode === 'and') inn = inn && test(ctx, it, c);
      else if (c.mode === 'not') inn = inn && !test(ctx, it, c);
      else inn = inn || test(ctx, it, c);
    }
    return inn;
  }
  // A class table: rows are tried first, top to bottom, the first match wins
  // (row.cls '' = left out on purpose). Then `from`: the first of these keys
  // that is filled gives the class itself; `cut` keeps the leading part
  // that looks like it ('99.99' = two digits, dot, two digits). `names` adds a
  // description. No match = null = unclassified.
  /** @param {any} ctx @param {any} it @param {string} id @returns {string|null} */
  function classOf(ctx, it, id) {
    var def = ctx.classes[id];
    if (!def) return null;
    var memo = it.cls || (it.cls = {});
    if (memo[id] !== undefined) return memo[id];
    memo[id] = null; // a table that refers to itself ends here
    var out = null, i, rows = def.rows || [];
    for (i = 0; i < rows.length; i++) if (test(ctx, it, rows[i])) { out = rows[i].cls || ''; break; }
    for (i = 0; out == null && def.from && i < def.from.length; i++) {
      var v = value(ctx, it, def.from[i]);
      if (v == null) continue;
      out = def.cut ? cut(String(v), def.cut) : String(v);
    }
    if (out && def.names && def.names[out]) out += ' ' + def.names[out];
    return (memo[id] = out);
  }
  /** @param {string} v @param {string} shape 9 = digit, A = letter, other = itself */
  function cut(v, shape) {
    for (var s = 0; s + shape.length <= v.length; s++) {
      if (s && /[0-9A-Za-z]/.test(v[s - 1])) continue;
      for (var i = 0; i < shape.length; i++) {
        var ok = shape[i] === '9' ? /\d/.test(v[s + i]) : shape[i] === 'A' ? /[A-Za-z]/.test(v[s + i]) : v[s + i] === shape[i];
        if (!ok) break;
      }
      if (i === shape.length) return v.slice(s, s + i);
    }
    return null;
  }

  // ── Context ──────────────────────────────────────────────────────

  function isRoom(it) { return /^ifcspace$/i.test((it.el.props || {}).ifcType || ''); }
  function roomName(it) { var p = it.el.props; return [p.name, p.longName].filter(Boolean).join(' ') || ('#' + it.el.expressId); }
  // env: {classes:[…], geo:{tris(el) → 9 numbers per triangle in metres,
  // relative to origin(), Y up; origin() → [x,y,z]; dist(a, b, max) → metres or
  // Infinity}, discipline(el, m), storeys(m) → [{name, y}]}
  /** @param {any[]} models @param {any} env */
  function context(models, env) {
    var ctx = { env: env || {}, models: models || [], items: /** @type {any[]} */ ([]), classes: /** @type {any} */ ({}), rooms: /** @type {any} */ (null), kinds: /** @type {any} */ (undefined), skip: new Set() };
    ((env && env.classes) || []).forEach(function(/** @type {any} */ c) { ctx.classes[c.id] = c; });
    var o = env && env.geo && env.geo.origin ? env.geo.origin() : [0, 0, 0];
    ctx.origin = o;
    ctx.models.forEach(function(/** @type {any} */ m) {
      (m.elements || []).forEach(function(/** @type {any} */ el) {
        var b = el.box, has = b && b.min && b.min.x <= b.max.x;
        ctx.items.push({ el: el, m: m, b: has ? [b.min.x - o[0], b.min.y - o[1], b.min.z - o[2], b.max.x - o[0], b.max.y - o[1], b.max.z - o[2]] : null });
      });
    });
    return ctx;
  }
  /** @param {any} ctx @param {any[]|undefined} f @returns {any[]} */
  function select(ctx, f) { return ctx.items.filter(function(/** @type {any} */ it) { return inFilter(ctx, it, f); }); }

  // Boxes by plan cell, for "what is near this".
  /** @param {any[]} items */
  function index(items) {
    var C = 4, cells = new Map(), big = /** @type {any[]} */ ([]);
    items.forEach(function(it) {
      var b = it.b; if (!b) return;
      var x0 = Math.floor(b[0] / C), x1 = Math.floor(b[3] / C), z0 = Math.floor(b[2] / C), z1 = Math.floor(b[5] / C);
      if ((x1 - x0 + 1) * (z1 - z0 + 1) > 400) { big.push(it); return; }
      for (var x = x0; x <= x1; x++) for (var z = z0; z <= z1; z++) { var k = x + ',' + z, l = cells.get(k); if (l) l.push(it); else cells.set(k, [it]); }
    });
    return function near(/** @type {number[]} */ q) {
      var out = new Set();
      function add(/** @type {any} */ it) { var b = it.b; if (b[0] <= q[3] && b[3] >= q[0] && b[1] <= q[4] && b[4] >= q[1] && b[2] <= q[5] && b[5] >= q[2]) out.add(it); }
      var x0 = Math.floor(q[0] / C), x1 = Math.floor(q[3] / C), z0 = Math.floor(q[2] / C), z1 = Math.floor(q[5] / C);
      if ((x1 - x0 + 1) * (z1 - z0 + 1) > cells.size) cells.forEach(function(l) { l.forEach(add); });
      else for (var x = x0; x <= x1; x++) for (var z = z0; z <= z1; z++) (cells.get(x + ',' + z) || []).forEach(add);
      big.forEach(add);
      return Array.from(out);
    };
  }
  /** @param {number[]} b @param {number} d */
  function pad(b, d) { return [b[0] - d, b[1] - d, b[2] - d, b[3] + d, b[4] + d, b[5] + d]; }

  // ── Shapes ───────────────────────────────────────────────────────

  function trisOf(ctx, it) { return ctx.env.geo && it.b ? ctx.env.geo.tris(it.el) || [] : []; }

  // Volume, face area, height, length and thickness from the triangles; null
  // for what the shape does not answer for certain. The facing direction is
  // the one most surface looks at (both sides count as one): a wall's side, a
  // slab's top. Where layers touch, their faces cancel out.
  function measure(ctx, it) {
    if (it.geo !== undefined) return it.geo;
    it.geo = null;
    var t = trisOf(ctx, it), n = t.length, i, k, d;
    if (n < 9 || n > 4e6) return null;
    var vol = 0, open = [0, 0, 0], all = 0, faces = /** @type {any} */ ({}), dirs = /** @type {any} */ ({}), longest = 0, ld = [1, 0, 0], ox = t[0], oy = t[1], oz = t[2];
    for (i = 0; i < n; i += 9) {
      var ax = t[i] - ox, ay = t[i + 1] - oy, az = t[i + 2] - oz, bx = t[i + 3] - ox, by = t[i + 4] - oy, bz = t[i + 5] - oz, cx = t[i + 6] - ox, cy = t[i + 7] - oy, cz = t[i + 8] - oz;
      vol += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
      var ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
      var a = uy * vz - uz * vy, b = uz * vx - ux * vz, c = ux * vy - uy * vx, l = Math.sqrt(a * a + b * b + c * c), side = 1;
      if (!(l > 1e-12)) continue;
      a /= l; b /= l; c /= l; l /= 2;
      open[0] += a * l; open[1] += b * l; open[2] += c * l; all += l;
      if (b < -1e-6 || (Math.abs(b) <= 1e-6 && (a < -1e-6 || (Math.abs(a) <= 1e-6 && c < 0)))) { a = -a; b = -b; c = -c; side = -1; }
      k = Math.round(a * 20) + ',' + Math.round(b * 20) + ',' + Math.round(c * 20);
      var at = k + '@' + Math.floor((a * ax + b * ay + c * az) * 1000 + .33);
      d = faces[at] || (faces[at] = [0, a, b, c, k]);
      d[0] += side * l;
      var e = ux * ux + uy * uy + uz * uz, f = vx * vx + vy * vy + vz * vz;
      if (e > longest) { longest = e; ld = [ux, uy, uz]; }
      if (f > longest) { longest = f; ld = [vx, vy, vz]; }
    }
    if (!all) return null;
    var closed = Math.max(Math.abs(open[0]), Math.abs(open[1]), Math.abs(open[2])) < 1e-3 * all;
    var best = /** @type {any} */ (null), upright = /** @type {any} */ (null), flat = 0, floor = 0, tops = 0, sides = 0;
    for (i in faces) {
      var g = faces[i], s = Math.abs(g[0]);
      if (g[2] > .7) flat += s / 2;
      floor += s * g[2] / 2;
      if (g[2] > .99) tops += s / 2;
      if (g[2] < .1) sides += s;
      d = dirs[g[4]] || (dirs[g[4]] = [0, g[1], g[2], g[3]]);
      d[0] += s;
      if (!best || d[0] > best[0]) best = d;
      if (g[2] < .1 && (!upright || d[0] > upright[0])) upright = d;
    }
    var type = typeOf(it.el.props), wall = /^ifc(wall|curtainwall|door|window)$/i.test(type);
    if (wall && upright) best = upright;
    var nx = best[1], ny = best[2], nz = best[3];
    var plan = /^ifcspace$/i.test(type) || (!wall && ny > .7) || (ny < .1 && /^ifc(slab|footing)$/i.test(type));
    if (plan && ny < .7) { nx = nz = 0; ny = 1; }
    // length: level along an upright shape, along the edges of a flat one,
    // else along its longest edge
    if (ny < .1) ld = [-nz, 0, nx];
    else if (plan && upright) ld = [-upright[3], 0, upright[1]];
    var dd = ld[0] * nx + ld[1] * ny + ld[2] * nz;
    ld = [ld[0] - dd * nx, ld[1] - dd * ny, ld[2] - dd * nz];
    var L = Math.sqrt(ld[0] * ld[0] + ld[1] * ld[1] + ld[2] * ld[2]) || 1; ld = [ld[0] / L, ld[1] / L, ld[2] / L];
    var lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], ax3 = [ld, [ny * ld[2] - nz * ld[1], nz * ld[0] - nx * ld[2], nx * ld[1] - ny * ld[0]], [nx, ny, nz]];
    for (i = 0; i < n; i += 3) for (k = 0; k < 3; k++) { var x = t[i] * ax3[k][0] + t[i + 1] * ax3[k][1] + t[i + 2] * ax3[k][2]; if (x < lo[k]) lo[k] = x; if (x > hi[k]) hi[k] = x; }
    var len = hi[0] - lo[0], across = hi[1] - lo[1], thick = hi[2] - lo[2], H = it.b[4] - it.b[1], area = /** @type {number|null} */ (null), V = closed ? Math.abs(vol) / 6 : null;
    var out = { volume: V, area: area, height: H, length: /** @type {number|null} */ (wall ? len : Math.max(len, across)), width: /** @type {number|null} */ (thick), n: [nx, ny, nz], thick: thick };
    if (/^ifc(door|window)$/i.test(type)) area = len * H;
    else if (V && /^ifcspace$/i.test(type)) area = floor;
    else if (V && ny === best[2] && V >= .95 * thick * best[0] / 2 && V <= 1.02 * thick * best[0] / 2) { if (wall || plan || thick <= Math.min(len, across) / 2) area = best[0] / 2; }
    else if (V && plan) area = ny > .99 ? floor : flat; // level: seen from above; sloping: the slope itself
    else if (/^ifcwall$/i.test(type)) {
      // round or with corners: from its plan (length × thickness) and outline
      out.length = out.width = null;
      var P = sides / 2 / H, q = P * P - 4 * tops;
      // longer than its corner allows: leaves with a cavity, or a wall that turns back
      if (V && Math.abs(tops * H - V) < .02 * V && q >= 0 && (P + Math.sqrt(q)) / 2 <= len + thick) { out.length = (P + Math.sqrt(q)) / 2; out.width = (P - Math.sqrt(q)) / 2; area = out.length * H; }
    }
    out.area = area;
    return (it.geo = out);
  }

  // Heights at which the vertical line through (x, z) is inside a mesh, as
  // [in, out, in, out, …]; solids that touch or overlap count as one. null
  // when the mesh is not closed there, [] when the line misses it.
  /** @param {ArrayLike<number>} t @param {number} x @param {number} z */
  function crossings(t, x, z) {
    var ys = /** @type {number[][]} */ ([]);
    for (var i = 0; i < t.length; i += 9) {
      var ax = t[i], az = t[i + 2], bx = t[i + 3], bz = t[i + 5], cx = t[i + 6], cz = t[i + 8];
      if ((ax > x && bx > x && cx > x) || (ax < x && bx < x && cx < x) || (az > z && bz > z && cz > z) || (az < z && bz < z && cz < z)) continue;
      var d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
      if (Math.abs(d) < 1e-12) continue;
      var u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d, v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
      if (u < 0 || v < 0 || u + v > 1) continue;
      ys.push([u * t[i + 1] + v * t[i + 4] + (1 - u - v) * t[i + 7], d > 0 ? 1 : -1]);
    }
    if (!ys.length) return [];
    ys.sort(function(a, b) { return a[0] - b[0]; });
    // a line through an edge meets both its triangles: the same face twice
    var once = ys.filter(function(y, i) { for (var j = i - 1; j >= 0 && y[0] - ys[j][0] <= 1e-6; j--) if (ys[j][1] === y[1]) return false; return true; });
    return union(once) || union(ys) || parity(once);
  }
  /** @param {number[][]} ys */
  function union(ys) {
    var out = /** @type {number[]} */ ([]), deep = 0, inn = ys[0][1], l = ys;
    if (ys.length > 1 && ys[1][0] - ys[0][0] <= 1e-6 && ys[1][1] !== inn) return null;
    for (var i = 0; i < l.length; i++) {
      if (l[i][1] === inn) { if (!deep++) { if (out.length && l[i][0] - out[out.length - 1] <= 1e-5) out.pop(); else out.push(l[i][0]); } }
      // an end just before the start it touches: take the start first
      else if (!deep && i + 1 < l.length && l[i + 1][1] === inn && l[i + 1][0] - l[i][0] <= 1e-5) { var s = l[i]; l = l.slice(); l[i] = l[i + 1]; l[i + 1] = s; i--; }
      else if (--deep < 0) return null;
      else if (!deep) out.push(l[i][0]);
    }
    return deep ? null : out;
  }
  // Faces that look the wrong way: every second crossing is the way out.
  /** @param {number[][]} ys */
  function parity(ys) {
    var out = /** @type {number[]} */ ([]);
    ys.forEach(function(y) { if (!out.length || y[0] - out[out.length - 1] > 1e-6) out.push(y[0]); });
    return out.length % 2 ? null : out;
  }
  /** @param {any} ctx @param {any} it @param {number[]} p */
  function contains(ctx, it, p) {
    var b = it.b;
    if (!b || p[0] < b[0] || p[0] > b[3] || p[1] < b[1] || p[1] > b[4] || p[2] < b[2] || p[2] > b[5]) return false;
    var c = crossings(trisOf(ctx, it), p[0] + 1.3e-4, p[2] + 0.7e-4);
    if (!c) return true; // not closed: its box is all there is
    for (var i = 0; i < c.length; i += 2) if (p[1] >= c[i] && p[1] <= c[i + 1]) return true;
    return false;
  }
  // Points to look at for "which room": the middle, and for a door or window
  // a step to both sides of the wall it sits in.
  function probes(ctx, it) {
    var b = it.b, m = [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2], g;
    if (!/^ifc(door|window)/i.test((it.el.props || {}).ifcType || '') || !(g = measure(ctx, it))) return [m];
    var l = Math.sqrt(g.n[0] * g.n[0] + g.n[2] * g.n[2]) || 1, d = g.thick / 2 + .35;
    // a low probe as well: room volumes may stop under a high window
    return [m, [m[0] + g.n[0] / l * d, m[1], m[2] + g.n[2] / l * d], [m[0] - g.n[0] / l * d, m[1], m[2] - g.n[2] / l * d]];
  }
  function roomsAt(ctx, it) {
    if (it.rooms) return it.rooms;
    if (!ctx.rooms) ctx.rooms = index(ctx.items.filter(isRoom));
    if (!it.b || isRoom(it)) return (it.rooms = []);
    var near = ctx.rooms(pad(it.b, .6)), out = /** @type {any[]} */ ([]);
    probes(ctx, it).forEach(function(p) { near.forEach(function(/** @type {any} */ r) { if (out.indexOf(r) < 0 && contains(ctx, r, p)) out.push(r); }); });
    return (it.rooms = out);
  }
  function roomOf(ctx, it) { return isRoom(it) ? it : roomsAt(ctx, it)[0] || null; }

  // Free height between `lowTris` and what is above it: the smallest gap on a
  // set of vertical lines (corners and middles of both shapes); 0 where they
  // run into each other. null = not closed on any line.
  /** @param {ArrayLike<number>} low @param {ArrayLike<number>} up */
  function gapUp(low, up) {
    var min = Infinity, read = 0, broken = 0;
    function pts(/** @type {ArrayLike<number>} */ t) {
      var o = /** @type {number[][]} */ ([]), step = 9 * Math.max(1, Math.floor(t.length / 9 / 60));
      for (var i = 0; i < t.length; i += step) {
        var x = (t[i] + t[i + 3] + t[i + 6]) / 3, z = (t[i + 2] + t[i + 5] + t[i + 8]) / 3;
        o.push([x, z]);
        for (var k = 0; k < 9; k += 3) o.push([t[i + k] + (x - t[i + k]) * .02, t[i + k + 2] + (z - t[i + k + 2]) * .02]);
      }
      return o;
    }
    // and an even grid where the two overlap in plan (a beam crossing a duct
    // has no corner there)
    var q = [-Infinity, -Infinity, Infinity, Infinity], grid = /** @type {number[][]} */ ([]);
    [low, up].forEach(function(t) {
      var b = [Infinity, Infinity, -Infinity, -Infinity];
      for (var i = 0; i < t.length; i += 3) { b[0] = Math.min(b[0], t[i]); b[1] = Math.min(b[1], t[i + 2]); b[2] = Math.max(b[2], t[i]); b[3] = Math.max(b[3], t[i + 2]); }
      q = [Math.max(q[0], b[0]), Math.max(q[1], b[1]), Math.min(q[2], b[2]), Math.min(q[3], b[3])];
    });
    for (var gx = 0; gx < 7; gx++) for (var gz = 0; gz < 7; gz++) grid.push([q[0] + (q[2] - q[0]) * (gx + .51) / 7, q[1] + (q[3] - q[1]) * (gz + .52) / 7]);
    pts(low).concat(pts(up), grid).forEach(function(p) {
      var a = crossings(low, p[0], p[1]), b = a && crossings(up, p[0], p[1]);
      if (!a || !b) { broken++; return; }
      read++;
      for (var i = 1; i < a.length; i += 2) for (var j = 0; j < b.length; j += 2) if (b[j + 1] > a[i] + 1e-4) { min = Math.min(min, Math.max(0, b[j] - a[i])); break; }
    });
    return min === Infinity && broken > read ? null : min;
  }
  // Distance from `it` to `o` in a direction; Infinity = not that way, or
  // further than max.
  function distance(ctx, it, o, dir, max) {
    if (dir === 'above' || dir === 'below') {
      if (it.b[3] < o.b[0] || it.b[0] > o.b[3] || it.b[5] < o.b[2] || it.b[2] > o.b[5]) return Infinity;
      var g = dir === 'above' ? gapUp(trisOf(ctx, it), trisOf(ctx, o)) : gapUp(trisOf(ctx, o), trisOf(ctx, it));
      if (g == null) ctx.skip.add(it);
      return g != null && g <= max ? g : Infinity;
    }
    if (dir === 'side' && (it.b[4] <= o.b[1] + .01 || it.b[1] >= o.b[4] - .01)) return Infinity;
    var d = ctx.env.geo.dist(it.el, o.el, max);
    // a pipe wholly inside a wall never crosses its surface: still 0
    if (d > 0) [[it, o], [o, it]].forEach(function(p) { var b = p[0].b, t; if (within(b, p[1].b) && (t = trisOf(ctx, p[0])).length && contains(ctx, p[1], [t[0], t[1], t[2]])) d = 0; });
    return d;
  }
  /** @param {number[]} a @param {number[]} b */
  function within(a, b) { return a[0] >= b[0] && a[1] >= b[1] && a[2] >= b[2] && a[3] <= b[3] && a[4] <= b[4] && a[5] <= b[5]; }
  // Share of `it` (by volume) that lies inside the others, on 300
  // vertical lines spread over its plan. null = a shape is not closed.
  function coverage(ctx, it, others) {
    var t = trisOf(ctx, it), up = /** @type {number[]} */ ([]), acc = /** @type {number[]} */ ([]), sum = 0, i;
    for (i = 0; i < t.length; i += 9) {
      var ar = Math.abs((t[i + 3] - t[i]) * (t[i + 8] - t[i + 2]) - (t[i + 6] - t[i]) * (t[i + 5] - t[i + 2]));
      if (ar > 1e-9) { sum += ar; up.push(i); acc.push(sum); }
    }
    if (!sum) return null;
    var N = 300, unread = 0, total = 0, inside = 0, j = 0, ot = others.map(function(/** @type {any} */ o) { return { b: o.b, t: trisOf(ctx, o) }; });
    for (var s = 0; s < N; s++) {
      while (acc[j] < (s + .5) / N * sum) j++;
      i = up[j];
      var r1 = Math.sqrt((s * .754877666 + .31) % 1), r2 = (s * .569840291 + .17) % 1, u = 1 - r1, v = r1 * (1 - r2), w = r1 * r2;
      var x = u * t[i] + v * t[i + 3] + w * t[i + 6], z = u * t[i + 2] + v * t[i + 5] + w * t[i + 8], a = crossings(t, x, z);
      if (!a) { unread++; continue; }
      var iv = /** @type {number[][]} */ ([]);
      ot.forEach(function(/** @type {any} */ o) {
        if (x < o.b[0] || x > o.b[3] || z < o.b[2] || z > o.b[5]) return;
        var c = crossings(o.t, x, z);
        if (!c) unread++;
        for (var k = 0; c && k < c.length; k += 2) iv.push([c[k], c[k + 1]]);
      });
      iv.sort(function(p, q) { return p[0] - q[0]; });
      for (var k = 0; k < a.length; k += 2) {
        total += a[k + 1] - a[k];
        var at = a[k];
        for (var m = 0; m < iv.length; m++) { var lo = Math.max(at, iv[m][0]), hi = Math.min(a[k + 1], iv[m][1]); if (hi > lo) { inside += hi - lo; at = hi; } }
      }
    }
    return total > 0 && unread < N / 20 ? inside / total : null;
  }
  // The box in front of an element, in its own directions: [origin, side,
  // up, out, half width, height, thickness/2].
  function face(ctx, it) {
    var g = measure(ctx, it), t = trisOf(ctx, it);
    if (!g) return null;
    var l = Math.sqrt(g.n[0] * g.n[0] + g.n[2] * g.n[2]);
    if (l < .3) return null; // lies flat: no front
    var out = [g.n[0] / l, 0, g.n[2] / l], side = [-out[2], 0, out[0]], lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (var i = 0; i < t.length; i += 3) {
      var q = [t[i] * side[0] + t[i + 2] * side[2], t[i + 1], t[i] * out[0] + t[i + 2] * out[2]];
      for (var k = 0; k < 3; k++) { if (q[k] < lo[k]) lo[k] = q[k]; if (q[k] > hi[k]) hi[k] = q[k]; }
    }
    return { side: side, out: out, lo: lo, hi: hi };
  }
  // Nearest point (as depth) at which a mesh enters the box
  // [x0..x1] × [y0..y1] × depth 0..d, in the frame of face(); Infinity = free.
  function intrusion(tris, f, x0, x1, y0, y1, z0, sign, d) {
    var min = Infinity;
    for (var i = 0; i < tris.length; i += 9) {
      var poly = /** @type {number[][]} */ ([]);
      for (var k = 0; k < 9; k += 3) {
        var X = tris[i + k], Y = tris[i + k + 1], Z = tris[i + k + 2];
        poly.push([X * f.side[0] + Z * f.side[2], Y, (X * f.out[0] + Z * f.out[2] - z0) * sign]);
      }
      // clip the triangle against the six sides of the box
      [[0, x0, 1], [0, x1, -1], [1, y0, 1], [1, y1, -1], [2, 0, 1], [2, d, -1]].forEach(function(pl) {
        var out = /** @type {number[][]} */ ([]);
        for (var a = 0; a < poly.length; a++) {
          var p = poly[a], q = poly[(a + 1) % poly.length], dp = (p[pl[0]] - pl[1]) * pl[2], dq = (q[pl[0]] - pl[1]) * pl[2];
          if (dp >= 0) out.push(p);
          if ((dp > 0 && dq < 0) || (dp < 0 && dq > 0)) { var s = dp / (dp - dq); out.push([p[0] + (q[0] - p[0]) * s, p[1] + (q[1] - p[1]) * s, p[2] + (q[2] - p[2]) * s]); }
        }
        poly = out;
      });
      for (var j = 0; j < poly.length; j++) if (poly[j][2] < min) min = poly[j][2];
    }
    return min;
  }
  // Elements the model itself ties together (a door and its wall).
  function related(a, b) {
    if (a.m !== b.m || !a.m.relatedPairs) return false;
    var x = a.el.expressId, y = b.el.expressId, p = a.m.relatedPairs;
    if (p[Math.min(x, y) + ':' + Math.max(x, y)]) return true;
    var g = (a.el.props || {}).globalId, h = (b.el.props || {}).globalId;
    return !!(g && h && (p[g + ':' + h] || p[h + ':' + g]));
  }

  // ── Rules ────────────────────────────────────────────────────────
  // rule: {id, name, kind, on: filter, sev: 'auto'|'critical'|'major'|'minor',
  //        off, after: {rule, which:'ok'|'bad'}, …fields of the kind}
  // `after`: the rule looks only at elements that passed (ok) or failed
  // (bad) an earlier rule of the set.
  //
  // A kind gets add(category, item(s), {val, lim, sev, other, text}) and
  // reports; lengths in the rule are metres.
  var SEV = ['critical', 'major', 'minor'];
  /** @param {number} r share of the limit that is missing */
  function byShare(r) { return r > .5 ? 'critical' : r > .05 ? 'major' : 'minor'; }

  var KINDS = /** @type {any} */ ({
    // a value must be filled / equal / within limits
    value: function*(ctx, r, on, add) {
      var miss = 0, bad = /** @type {any[]} */ ([]);
      for (var i = 0; i < on.length; i++) {
        var why = /** @type {any} */ ({}), v = value(ctx, on[i], r.key, why);
        if (!passes(v, r.op || 'set', r.val, why.si)) { bad.push([on[i], v, limit(v, r.val, why.si)]); if (v == null) miss++; }
        if ((i & 255) === 255) yield;
      }
      bad.forEach(function(x) {
        var none = x[1] == null, n = num(x[1]), l = x[2], dev = (r.op === 'gte' || r.op === 'lte') && n != null && l ? Math.abs(n - l) / Math.abs(l) : null;
        add(none ? 'missing' : 'wrong', x[0], { val: x[1], lim: r.val, sev: none ? (miss === on.length ? 'critical' : 'major') : dev != null ? byShare(dev) : 'major' });
      });
    },
    // two values of the same element must agree
    agree: function*(ctx, r, on, add) {
      for (var i = 0; i < on.length; i++) {
        var a = value(ctx, on[i], r.key), b = value(ctx, on[i], r.key2);
        if (a == null || b == null) { if (r.both) add('missing', on[i], { val: a, lim: b }); }
        else if (!passes(a, r.op || 'is', typeof b === 'number' ? b : String(b).replace(/[*?;]/g, '?'), true)) add('wrong', on[i], { val: a, lim: b });
        if ((i & 255) === 255) yield;
      }
    },
    // everything with the same A must have the same B
    alike: function*(ctx, r, on, add) {
      var groups = new Map();
      for (var i = 0; i < on.length; i++) {
        var g = value(ctx, on[i], r.by);
        if (g == null) continue;
        var v = value(ctx, on[i], r.key), k = typeof v === 'number' ? v.toFixed(4) : v == null ? '' : v, by = groups.get(g);
        if (!by) groups.set(g, by = new Map());
        if (by.has(k)) by.get(k).push(on[i]); else by.set(k, [on[i]]);
        if ((i & 255) === 255) yield;
      }
      groups.forEach(function(by, g) {
        if (by.size < 2) return;
        var most = /** @type {any} */ (null); by.forEach(function(/** @type {any[]} */ l, k) { if (most == null || l.length > by.get(most).length) most = k; });
        by.forEach(function(/** @type {any[]} */ l, k) { if (k !== most) l.forEach(function(it) { add('differs', it, { val: k || null, lim: most, text: g }); }); });
      });
    },
    // no two elements may have the same value
    unique: function*(ctx, r, on, add) {
      var groups = new Map();
      for (var i = 0; i < on.length; i++) {
        var v = value(ctx, on[i], r.key);
        if (v != null) { if (r.perModel) v = on[i].m.name + '\u0000' + v; if (groups.has(v)) groups.get(v).push(on[i]); else groups.set(v, [on[i]]); }
        if ((i & 255) === 255) yield;
      }
      groups.forEach(function(l) { if (l.length > 1) add('double', l, { val: value(ctx, l[0], r.key), sev: 'critical' }); });
    },
    // nothing of B closer than `min`
    gap: function*(ctx, r, on, add) {
      var near = index(select(ctx, r.to)), min = +r.min || 0, dir = r.dir || 'any', done = new Set();
      for (var i = 0; i < on.length; i++) {
        var it = on[i]; if (!it.b) { ctx.skip.add(it); continue; }
        var q = pad(it.b, dir === 'any' || dir === 'side' ? min : 0);
        if (dir === 'above') q[4] = it.b[4] + min; if (dir === 'below') q[1] = it.b[1] - min;
        var l = near(q);
        for (var j = 0; j < l.length; j++) {
          var o = l[j];
          if (o === it || related(it, o) || (r.cross && o.m === it.m)) continue;
          var pk = dir === 'any' || dir === 'side' ? pairKey(it, o) : '';
          if (pk && done.has(pk)) continue;
          if (pk) done.add(pk);
          var d = distance(ctx, it, o, dir, min);
          if (d < min - 1e-6) add('close', it, { other: o, val: d, lim: min, sev: byShare((min - d) / min) });
          yield;
        }
      }
    },
    // something of B must be within `max` (0 = must touch)
    reach: function*(ctx, r, on, add) {
      var near = index(select(ctx, r.to)), max = +r.max || 0, tol = Math.max(max, .002), look = Math.max(tol * 3, 1), dir = r.dir || 'any';
      for (var i = 0; i < on.length; i++) {
        var it = on[i]; if (!it.b) { ctx.skip.add(it); continue; }
        var q = pad(it.b, dir === 'any' || dir === 'side' ? look : 0);
        if (dir === 'above') q[4] = it.b[4] + look; if (dir === 'below') q[1] = it.b[1] - look;
        var l = near(q), best = Infinity, who = null;
        for (var j = 0; j < l.length && best > tol; j++) {
          if (l[j] === it || (r.cross && l[j].m === it.m)) continue;
          var d = distance(ctx, it, l[j], dir, Math.min(best, look));
          if (d < best) { best = d; who = l[j]; }
          yield;
        }
        if (best > tol) add('far', it, { other: who, val: who ? best : null, lim: max, sev: !who || best - max > .5 ? 'critical' : best - max > .1 ? 'major' : 'minor' });
        yield;
      }
    },
    // the space in front must be free
    front: function*(ctx, r, on, add) {
      var near = index(select(ctx, r.to)), depth = +r.depth || 1, up = r.up == null ? .05 : +r.up;
      for (var i = 0; i < on.length; i++) {
        var it = on[i], f = it.b && face(ctx, it);
        if (!f) { ctx.skip.add(it); continue; }
        var w = +r.width || f.hi[0] - f.lo[0], h = +r.height || f.hi[1] - f.lo[1], mid = (f.lo[0] + f.hi[0]) / 2, sides = /** @type {any[]} */ ([]);
        // the element's own size includes its frame, which the wall may cover
        var ix = +r.width ? .01 : Math.min(.07, w / 8), iy = +r.height ? .01 : Math.min(.07, h / 8);
        var x0 = mid - w / 2 + ix, x1 = mid + w / 2 - ix, y0 = f.lo[1] + up, y1 = f.lo[1] + h - iy;
        var cand = near(pad(it.b, depth + w)).filter(function(/** @type {any} */ o) { return o !== it && !related(it, o) && (!r.cross || o.m !== it.m); });
        [1, -1].forEach(function(sign) {
          var z0 = sign > 0 ? f.hi[2] : f.lo[2], min = depth, who = null;
          cand.forEach(function(/** @type {any} */ o) { var d = intrusion(trisOf(ctx, o), f, x0, x1, y0, y1, z0, sign, min); if (d < min - .001) { min = d; who = o; } });
          sides.push({ d: min, who: who });
        });
        var bad = sides.filter(function(s) { return s.who; });
        if (r.sides === 'one' && bad.length < 2) bad = [];
        if (r.sides === 'one' && bad.length) bad = [bad[0].d > bad[1].d ? bad[0] : bad[1]];
        bad.forEach(function(s) { add('blocked', it, { other: s.who, val: s.d, lim: depth, sev: s.d < .2 * depth ? 'critical' : s.d < .5 * depth ? 'major' : 'minor' }); });
        yield;
      }
    },
    // share of the element that lies inside elements of B: at least / at most
    inside: function*(ctx, r, on, add) {
      var near = index(select(ctx, r.to)), lo = r.min == null || r.min === '' ? null : +r.min / 100, hi = r.max == null || r.max === '' ? null : +r.max / 100;
      for (var i = 0; i < on.length; i++) {
        var it = on[i]; if (!it.b) { ctx.skip.add(it); continue; }
        var l = near(it.b).filter(function(/** @type {any} */ o) { return o !== it && (!r.cross || o.m !== it.m); });
        yield;
        var c = l.length ? coverage(ctx, it, l) : 0;
        if (c == null) { ctx.skip.add(it); continue; }
        if (lo != null && c < lo - 1e-6) add('outside', it, { val: Math.round(c * 100), lim: r.min, unit: '%', sev: c < lo * .5 ? 'critical' : 'major', other: l[0] });
        else if (hi != null && c > hi + 1e-6) {
          var top = l[0], tc = -1;
          for (var j = 0; j < l.length && l.length > 1; j++) { var cj = coverage(ctx, it, [l[j]]) || 0; if (cj > tc) { tc = cj; top = l[j]; } }
          add('overlap', it, { val: Math.round(c * 100), lim: r.max, unit: '%', sev: c > .5 ? 'critical' : 'major', other: top });
        }
        yield;
      }
    },
    // how many of B are in each room (on = rooms)
    holds: function*(ctx, r, on, add) {
      var count = new Map(), of = select(ctx, r.to), min = num(r.min), max = num(r.max);
      for (var i = 0; i < of.length; i++) { roomsAt(ctx, of[i]).forEach(function(/** @type {any} */ rm) { count.set(rm, (count.get(rm) || 0) + 1); }); if ((i & 63) === 63) yield; }
      on.forEach(function(it) {
        if (!isRoom(it)) return;
        if (!it.b) { ctx.skip.add(it); return; }
        var n = count.get(it) || 0;
        if (min != null && n < min) add('toofew', it, { val: n, lim: min, sev: n ? 'major' : 'critical' });
        else if (max != null && n > max) add('toomany', it, { val: n, lim: max });
      });
    },
    // the element stands within the heights of the storey it is on
    storey: function*(ctx, r, on, add) {
      var tol = r.tol == null ? .5 : +r.tol, memo = new Map();
      for (var i = 0; i < on.length; i++) {
        var it = on[i], name = str((it.el.props || {}).storey);
        if (!name) { add('nostorey', it, {}); continue; }
        if (!it.b) { ctx.skip.add(it); continue; }
        if (!memo.has(it.m)) memo.set(it.m, (ctx.env.storeys ? ctx.env.storeys(it.m) : []).slice().sort(function(/** @type {any} */ a, /** @type {any} */ b) { return a.y - b.y; }));
        var st = memo.get(it.m), k = st.findIndex(function(/** @type {any} */ s) { return s.name === name; });
        if (k < 0) continue;
        var y = st[k].y - ctx.origin[1], next = Infinity;
        for (var n = k + 1; n < st.length; n++) if (st[n].y > st[k].y + .5) { next = st[n].y - ctx.origin[1]; break; }
        var over = it.b[1] >= next - .01 ? it.b[1] - next : 0, under = it.b[4] <= y - tol ? y - it.b[4] : 0;
        if (over > 0 || under > 0 || it.b[1] >= next - .01) add(under ? 'below' : 'above', it, { val: under || over, lim: name, sev: 'major' });
        if ((i & 255) === 255) yield;
      }
    },
    // rooms against a room list: {key, rows:[{name, n, area}], tol: %}
    program: function*(ctx, r, on, add) {
      var used = new Set(), tol = (r.tol == null || r.tol === '' ? 5 : +r.tol) / 100;
      yield;
      (r.rows || []).forEach(function(/** @type {any} */ row) {
        var is = matcher(row.name), l = on.filter(function(it) { var v = value(ctx, it, r.key || '@longName') || value(ctx, it, '@name'); return v != null && is(v); });
        l.forEach(function(it) { used.add(it); });
        var want = num(row.n), area = num(row.area), size = area || 0;
        if (want != null && l.length < want) add('toofew', l, { val: l.length, lim: want, text: row.name, sev: l.length ? 'major' : 'critical', id: row.name });
        else if (want != null && l.length > want) add('toomany', l, { val: l.length, lim: want, text: row.name, sev: 'minor', id: row.name });
        if (area != null) l.forEach(function(it) {
          var a = value(ctx, it, '#area');
          if (a != null && Math.abs(a - size) > size * tol) add(a < size ? 'small' : 'large', it, { val: a, lim: size, kind: 'a', text: row.name, sev: Math.abs(a - size) > 10 ? 'critical' : Math.abs(a - size) > 1 ? 'major' : 'minor' });
        });
      });
      on.forEach(function(it) { if (!used.has(it)) add('notlisted', it, { sev: 'minor' }); });
    },
    // an IDS file: every requirement an element does not meet
    ids: function*(ctx, r, on, add) {
      yield;
      var keep = r.on && r.on.length ? new Set(on) : null, by = new Map();
      ctx.items.forEach(function(/** @type {any} */ it) { by.set(it.m.id + ':' + it.el.expressId, it); });
      (ctx.env.ids ? ctx.env.ids(r.xml, ctx.models) : []).forEach(function(/** @type {any} */ x) {
        var it = by.get(x.modelId + ':' + x.expressId);
        if (it && (!keep || keep.has(it))) add('ids', it, { text: x.spec + ': ' + x.text, id: x.spec + '/' + x.text + '/' + gid(it) });
      });
    }
  });

  function gid(it) { return (it.el.props || {}).globalId || it.m.name + '#' + it.el.expressId; }
  function pairKey(a, b) { var x = gid(a), y = gid(b); return x < y ? x + '|' + y : y + '|' + x; }

  // Why a rule cannot run, or null.
  function problem(r) {
    if (!KINDS[r.kind]) return 'kind';
    if ((r.kind === 'value' || r.kind === 'agree' || r.kind === 'alike' || r.kind === 'unique') && !r.key) return 'key';
    if (r.kind === 'agree' && !r.key2) return 'key';
    if (r.kind === 'alike' && !r.by) return 'key';
    if (r.kind === 'value' && !/^(set|unset)$/.test(r.op || 'set') && str(r.val) == null) return 'value';
    if (r.kind === 'value' && /^(gte|lte)$/.test(r.op) && num(r.val) == null) return 'number';
    if (/^(gap|reach|front|inside|holds)$/.test(r.kind) && !(r.to && r.to.length)) return 'to';
    if (r.kind === 'gap' && !(+r.min > 0)) return 'number';
    if (r.kind === 'front' && !(+r.depth > 0)) return 'number';
    if ((r.kind === 'inside' || r.kind === 'holds') && num(r.min) == null && num(r.max) == null) return 'number';
    if (r.kind === 'program' && !(r.rows && r.rows.length)) return 'rows';
    if (r.kind === 'ids' && !r.xml) return 'file';
    return null;
  }

  // Runs a set. Results are stable between runs and between versions of a
  // model: the key is made of the rule and the GlobalIds, never of a row
  // number or a model id. Per rule: checked = elements looked at, other =
  // elements of the second group, skipped = shapes that gave no answer.
  /** @param {any[]} models @param {any} set @param {any} env
   *  @param {{onProgress?:(done:number,total:number,name:string)=>void, cancelled?:()=>boolean}} [opt] */
  async function run(models, set, env, opt) {
    opt = opt || {};
    var ctx = context(models, env), rules = (set.rules || []).filter(function(/** @type {any} */ r) { return !r.off; }), outcome = /** @type {any} */ ({});
    var out = { at: Date.now(), set: set.id, results: /** @type {any[]} */ ([]), rules: /** @type {any} */ ({}), cancelled: false }, t = now();
    for (var i = 0; i < rules.length; i++) {
      var r = rules[i], bad = new Set(), seen = /** @type {any} */ ({}), rec = out.rules[r.id] = { checked: 0, found: 0, problem: problem(r), error: /** @type {any} */ (null), skipped: 0, other: /** @type {number|null} */ (null) };
      if (opt.onProgress) opt.onProgress(i, rules.length, r.name);
      if (r.cross && ctx.models.length < 2) rec.problem = 'models';
      if (rec.problem) continue;
      var on = select(ctx, r.on && r.on.length ? r.on : /^(holds|program)$/.test(r.kind) ? [{ type: 'IfcSpace' }] : r.on), gate = r.after && r.after.rule && outcome[r.after.rule];
      if (r.after && r.after.rule) on = on.filter(function(/** @type {any} */ it) { return gate && gate.on.has(it) && gate.bad.has(it) === (r.after.which === 'bad'); });
      rec.checked = on.length;
      if (r.to && r.to.length) rec.other = select(ctx, r.to).length;
      ctx.skip.clear();
      var head = (set.id || '') + '/' + r.id + '|', sg = signature(r);
      var add = function(/** @type {string} */ cat, /** @type {any} */ who, /** @type {any} */ x) {
        var l = Array.isArray(who) ? who : [who];
        l.forEach(function(it) { bad.add(it); });
        var all = x.other ? l.concat([x.other]) : l, first = l[0], p = first ? first.el.props || {} : {};
        var key = head + cat + '|' + (x.id != null ? x.id : all.length === 2 && x.other ? pairKey(l[0], x.other) : l.map(gid).sort().slice(0, 40).join('|'));
        key = short(key, head + cat + '|');
        if (seen[key]) key += '|' + (++seen[key]); else seen[key] = 1;
        var b = first && first.b;
        out.results.push({ k: key, r: r.id, c: cat, sg: r.kind === 'program' ? sg + '/' + x.lim : sg, sev: r.sev && r.sev !== 'auto' ? r.sev : x.sev || 'major',
          refs: all.map(function(it) { return { modelId: it.m.id, expressId: it.el.expressId }; }), g: all.map(gid),
          name: x.text && !first ? x.text : p.longName && isRoom(first) ? roomName(first) : p.name || (first ? '#' + first.el.expressId : ''), type: p.ifcType || '', storey: p.storey || '', model: first ? first.m.name : '',
          other: x.other ? { name: (x.other.el.props || {}).name || '', type: (x.other.el.props || {}).ifcType || '' } : null,
          val: x.val === undefined ? null : x.val, lim: x.lim === undefined ? null : x.lim, kind: x.kind || (/^(gap|reach|front)$/.test(r.kind) || cat === 'above' || cat === 'below' ? 'l' : r.key ? keyKind(ctx, r.key) : null), unit: x.unit || '', text: x.text || '',
          at: all.length > 6 ? '' : short(head + [cat, x.text || ''].concat(all.map(placeOf)).join('|'), head),
          pt: b ? [(b[0] + b[3]) / 2 + ctx.origin[0], (b[1] + b[4]) / 2 + ctx.origin[1], (b[2] + b[5]) / 2 + ctx.origin[2]] : null });
        rec.found++;
      };
      try {
        var gen = KINDS[r.kind](ctx, r, on, add);
        while (!gen.next().done) if (now() - t > 24) {
          await tick(); t = now();
          if (opt.cancelled && opt.cancelled()) { out.cancelled = true; return out; }
        }
      } catch (e) { rec.error = String((e && /** @type {any} */ (e).message) || e); }
      rec.skipped = ctx.skip.size;
      outcome[r.id] = { on: new Set(on), bad: bad };
    }
    out.results.sort(function(a, b) { return SEV.indexOf(a.sev) - SEV.indexOf(b.sev); });
    return out;
  }
  // An element by what and where it is, for exports that give every element a
  // new GlobalId. Centimetres, cut off the millimetre grid models are drawn on.
  /** @param {any} it */
  function placeOf(it) {
    if (!it.b) return gid(it);
    var c = [0, 1, 2].map(function(i) { return Math.floor((it.b[i] + it.b[i + 3]) * 50 + .33) + '/' + Math.floor((it.b[i + 3] - it.b[i]) * 100 + .33); });
    return typeOf(it.el.props) + c.join(',');
  }
  // Long keys (a group of elements) as a hash: keys are shared and stored.
  /** @param {string} s @param {string} head */
  function short(s, head) {
    return s.length <= 160 ? s : head + '#' + hash(s);
  }
  /** @param {string} s */
  function hash(s) {
    var a = 0x811c9dc5, b = 5381;
    for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); a = Math.imul(a ^ c, 16777619); b = Math.imul(b, 33) + c | 0; }
    return (a >>> 0).toString(36) + (b >>> 0).toString(36) + s.length.toString(36);
  }
  // What a rule asks, without its name, filter or severity: a decision is about
  // this question.
  /** @param {any} r */
  function signature(r) {
    return hash(['kind', 'key', 'key2', 'by', 'op', 'val', 'min', 'max', 'depth', 'width', 'height', 'up', 'sides', 'dir', 'tol', 'both', 'cross', 'perModel'].map(function(k) { return r[k] == null || r[k] === '' || r[k] === false ? '' : JSON.stringify(r[k]); }).join('|'));
  }
  function now() { return typeof performance !== 'undefined' ? performance.now() : Date.now(); }
  function tick() { return new Promise(function(r) { setTimeout(r, 0); }); }

  // ── Decisions ────────────────────────────────────────────────────
  // decisions: {key: {d:'ok'|'fix', by, at, note, val, sg: rule signature, pl: place}}. A decision counts as
  // long as the thing decided about is the same: when the value has moved
  // (5 %, or another text) or the rule asks something else, the result is open again, marked 'changed', with
  // the old decision still readable.
  /** @param {any} res @param {any} dec @returns {'open'|'ok'|'fix'|'changed'} */
  function status(res, dec) {
    var d = dec && dec[res.k];
    if (!d || !d.d) return 'open';
    var a = d.val, b = res.val;
    var moved = typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) > Math.max(.002, .05 * Math.max(Math.abs(a), Math.abs(b))) : String(a == null ? '' : a) !== String(b == null ? '' : b);
    return moved || (d.sg && res.sg && d.sg !== res.sg) ? 'changed' : d.d;
  }
  // Compares a run with the one before: what is new, what is gone. `last` =
  // {at, seen:{key: first seen}, info:{key: name}}; a rule that did not run
  // (off, cannot run, other set) says nothing about its old results.
  /** @param {any} last @param {any} out @param {any} [dec] the decisions: a colleague's say where they belong */
  function compare(last, out, dec) {
    var before = (last && last.seen) || {}, seen = /** @type {any} */ ({}), fresh = /** @type {any} */ ({}), solved = /** @type {string[]} */ ([]), first = !last,
      // a model is missing this time: its results are not solved, only not seen
      fewer = !!(last && last.models > (out.models || []).length && out.models);
    // Same place, other GlobalId: the result keeps the key it had, and with it its decision.
    var here = new Set(out.results.map(function(/** @type {any} */ r) { return r.k; })), was = Object.assign({}, last && last.place), place = /** @type {any} */ ({});
    Object.keys(dec || {}).forEach(function(k) { if (dec[k].pl) was[dec[k].pl] = k; });
    out.results.forEach(function(/** @type {any} */ r) {
      var old = r.at && was[r.at];
      if (old && !before[r.k] && !(dec && dec[r.k]) && !here.has(old)) { here.add(old); r.k = old; }
      if (r.at) place[r.at] = r.k;
    });
    out.results.forEach(function(/** @type {any} */ r) { seen[r.k] = before[r.k] || out.at; if (!first && !before[r.k] && ranBefore(last, r.r)) fresh[r.k] = true; });
    for (var k in before) if (!seen[k]) { var rid = k.slice(0, k.indexOf('|')), mine = (out.set || '') + '/', rec = rid.slice(0, mine.length) === mine && out.rules[rid.slice(mine.length)]; if (rec && !rec.problem && !rec.error && !fewer) solved.push(k); else seen[k] = before[k]; }
    return { seen: seen, place: place, fresh: fresh, solved: solved, models: fewer ? last.models : (out.models || []).length };
  }
  function ranBefore(last, id) { return !last.ran || last.ran.indexOf(id) >= 0; }

  // ── Takeoff ──────────────────────────────────────────────────────
  // def: {id, name, on: filter, cols: [{key, label?, how:'group'|'sum'|'avg'|
  // 'min'|'max'|'list'|'count'}], each: true = one line per element}
  // missing: per column the elements without a value, so not in its total.
  /** @param {any[]} models @param {any} def @param {any} env */
  function takeoff(models, def, env) {
    var ctx = context(models, env), items = select(ctx, def.on), cols = def.cols || [], rows = new Map(), measured = 0, missing = cols.map(function() { return 0; });
    cols = cols.map(function(/** @type {any} */ c) { return Object.assign({}, c, { kind: keyKind(ctx, c.key), numeric: !/^(group|list)$/.test(c.how || 'group') }); });
    items.forEach(function(it, i) {
      var why = { measured: false }, vals = cols.map(function(/** @type {any} */ c) { return c.how === 'count' ? 1 : value(ctx, it, c.key, why); });
      if (why.measured) measured++;
      var k = def.each ? String(i) : vals.filter(function(/** @type {any} */ v, /** @type {number} */ j) { return !cols[j].numeric && cols[j].how !== 'list'; }).map(function(v) { return typeof v === 'number' ? v.toFixed(4) : v == null ? '' : v; }).join('\u0001');
      var row = rows.get(k);
      if (!row) rows.set(k, row = { n: 0, refs: [], items: [], vals: cols.map(function() { return null; }), sum: cols.map(function() { return { n: 0, s: 0, lo: Infinity, hi: -Infinity, set: new Set() }; }) });
      row.n++; row.refs.push({ modelId: it.m.id, expressId: it.el.expressId }); row.items.push(vals);
      vals.forEach(function(/** @type {any} */ v, /** @type {number} */ j) {
        var a = row.sum[j];
        if (!cols[j].numeric) { if (v != null) a.set.add(typeof v === 'number' ? round(v) : v); return; }
        var x = num(v);
        if (x == null) { missing[j]++; return; }
        a.n++; a.s += x; a.lo = Math.min(a.lo, x); a.hi = Math.max(a.hi, x);
      });
    });
    function total(/** @type {any} */ a, /** @type {string} */ how) { return !a.n ? null : how === 'avg' ? a.s / a.n : how === 'min' ? a.lo : how === 'max' ? a.hi : a.s; }
    var all = Array.from(rows.values());
    all.forEach(function(row) {
      row.vals = row.sum.map(function(/** @type {any} */ a, /** @type {number} */ j) { return cols[j].numeric ? total(a, cols[j].how) : a.set.size ? (a.set.size === 1 ? Array.from(a.set)[0] : Array.from(a.set).sort(natural).join(', ')) : null; });
    });
    all.sort(function(a, b) { for (var j = 0; j < cols.length; j++) if (!cols[j].numeric) { var c = natural(a.vals[j], b.vals[j]); if (c) return c; } return 0; });
    var totals = cols.map(function(/** @type {any} */ c, /** @type {number} */ j) {
      if (!c.numeric) return null;
      var t = { n: 0, s: 0, lo: Infinity, hi: -Infinity };
      all.forEach(function(r) { var a = r.sum[j]; t.n += a.n; t.s += a.s; t.lo = Math.min(t.lo, a.lo); t.hi = Math.max(t.hi, a.hi); });
      return total(t, c.how);
    });
    return { cols: cols, rows: all, totals: totals, count: items.length, measured: measured, missing: missing };
  }
  /** @param {number} n */
  function round(n) { return Math.round(n * 1e4) / 1e4; }
  /** @param {any} a @param {any} b */
  function natural(a, b) {
    if (a === b) return 0; if (a == null || a === '') return 1; if (b == null || b === '') return -1;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  }

  // ── Excel ────────────────────────────────────────────────────────

  /** @param {any} s */
  function xml(s) { return String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[&<>"]/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] || c; }); }
  /** @param {number} i */
  function colName(i) { var s = ''; for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + (i - 1) % 26) + s; return s; }
  // sheets: [{name, head: rows on top that stay in view, widths, rows: [[cell]]}]
  // cell: text | number | null | {v, f: formula, b: bold}
  /** @param {any} JSZip @param {any[]} sheets */
  function xlsx(JSZip, sheets) {
    var zip = new JSZip(), used = /** @type {any} */ ({}), X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
    var names = sheets.map(function(s) {
      var n = String(s.name || 'Sheet').replace(/[\[\]:*?\/\\']/g, ' ').trim().slice(0, 28) || 'Sheet', b = n, i = 2;
      while (used[lower(n)]) n = b + ' ' + i++;
      used[lower(n)] = 1; return n;
    });
    // no folder entries: Office files carry none
    var put = function(/** @type {string} */ n, /** @type {string} */ v) { zip.file(n, v, { createFolders: false }); };
    put('[Content_Types].xml', X + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' + sheets.map(function(_, i) { return '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'; }).join('') + '</Types>');
    put('_rels/.rels', X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
    put('xl/workbook.xml', X + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' + names.map(function(n, i) { return '<sheet name="' + xml(n) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>'; }).join('') + '</sheets></workbook>');
    put('xl/_rels/workbook.xml.rels', X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + sheets.map(function(_, i) { return '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>'; }).join('') + '<Relationship Id="rId' + (sheets.length + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>');
    put('xl/styles.xml', X + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00#"/></numFmts><fonts count="2"><font><sz val="10"/><name val="Arial"/></font><font><b/><sz val="10"/><name val="Arial"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>');
    sheets.forEach(function(s, i) {
      var head = s.head || 0, wide = s.rows.reduce(function(/** @type {number} */ m, /** @type {any[]} */ r) { return Math.max(m, r.length); }, 0), body = s.rows.map(function(/** @type {any[]} */ row, /** @type {number} */ y) {
        return '<row r="' + (y + 1) + '">' + row.map(function(c, x) {
          var o = c != null && typeof c === 'object' ? c : { v: c }, v = o.v, at = colName(x) + (y + 1);
          if ((v == null || v === '') && !o.f) return '';
          if (typeof v === 'number' || o.f) {
            var whole = typeof v === 'number' && Math.abs(v - Math.round(v)) < 1e-9, st = (whole ? 0 : 2) + (o.b ? 1 : 0);
            return '<c r="' + at + '" s="' + st + '">' + (o.f ? '<f>' + xml(o.f) + '</f>' : '') + (typeof v === 'number' && isFinite(v) ? '<v>' + v + '</v>' : '') + '</c>';
          }
          return '<c r="' + at + '" t="inlineStr" s="' + (o.b ? 1 : 0) + '"><is><t xml:space="preserve">' + xml(String(v).slice(0, 32000)) + '</t></is></c>';
        }).join('') + '</row>';
      }).join('');
      put('xl/worksheets/sheet' + (i + 1) + '.xml', X + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0">' + (head ? '<pane ySplit="' + head + '" topLeftCell="A' + (head + 1) + '" activePane="bottomLeft" state="frozen"/>' : '') + '</sheetView></sheetViews><cols>' + Array.from({ length: Math.max(1, wide) }, function(_, x) { return '<col min="' + (x + 1) + '" max="' + (x + 1) + '" width="' + ((s.widths && s.widths[x]) || 18) + '" customWidth="1"/>'; }).join('') + '</cols><sheetData>' + body + '</sheetData>' + (head && wide && s.rows.length > head ? '<autoFilter ref="A' + head + ':' + colName(wide - 1) + (s.last || s.rows.length) + '"/>' : '') + '</worksheet>');
    });
    return zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', compression: 'DEFLATE' });
  }

  // Fills an office's own workbook: the row with cells like <Name> is
  // repeated for every line, everything else (logo, headings, layout) stays.
  // names → column index; a cell whose key is not a column is left empty.
  /** @param {any} JSZip @param {ArrayBuffer} file @param {string[]} names @param {any[][]} rows @param {any} [DOM] */
  async function fillTemplate(JSZip, file, names, rows, DOM) {
    DOM = DOM || root;
    var zip = await JSZip.loadAsync(file), parse = function(/** @type {string} */ s) { return new DOM.DOMParser().parseFromString(s, 'application/xml'); };
    var sst = zip.file('xl/sharedStrings.xml'), shared = /** @type {string[]} */ ([]), filled = 0, unknown = /** @type {string[]} */ ([]);
    if (sst) shared = Array.from(parse(await sst.async('string')).getElementsByTagName('si')).map(function(si) { return Array.from(si.getElementsByTagName('t')).map(function(t) { return t.textContent; }).join(''); });
    var by = /** @type {any} */ ({}); names.forEach(function(n, i) { by[lower(n.trim())] = i; });
    var paths = Object.keys(zip.files).filter(function(p) { return /^xl\/worksheets\/sheet\d+\.xml$/.test(p); });
    for (var pi = 0; pi < paths.length; pi++) {
      var doc = parse(await zip.file(paths[pi]).async('string')), data = doc.getElementsByTagName('sheetData')[0], keyRow = /** @type {any} */ (null), keys = /** @type {any} */ ({});
      Array.from(data ? data.getElementsByTagName('row') : []).some(function(/** @type {any} */ row) {
        Array.from(row.getElementsByTagName('c')).forEach(function(/** @type {any} */ c) {
          var v = c.getElementsByTagName('v')[0], s = c.getAttribute('t') === 's' && v ? shared[+v.textContent] : c.getAttribute('t') === 'inlineStr' ? c.textContent : '', m = /^\s*<(.+)>\s*$/.exec(s || '');
          if (m) keys[c.getAttribute('r').replace(/\d+/g, '')] = lower(m[1].trim());
        });
        if (Object.keys(keys).length) keyRow = row;
        return !!keyRow;
      });
      if (!keyRow) continue;
      filled++;
      for (var k in keys) if (by[keys[k]] === undefined && unknown.indexOf(keys[k]) < 0) unknown.push(keys[k]);
      var at = +keyRow.getAttribute('r'), shift = rows.length - 1, ns = keyRow.namespaceURI, down = function(/** @type {string} */ ref) { return ref.replace(/(\$?[A-Z]+\$?)(\d+)/g, function(_, c, n) { return c + (+n > at ? +n + shift : n); }); };
      // a formula: what lies below moves, a range over the line now covers all
      // lines, the line itself is line y; other sheets stay as they are
      var formula = function(/** @type {string} */ f, /** @type {number} */ y) {
        return f.replace(/"[^"]*"|(!?)(\$?\b[A-Z]{1,3}\$?)(\d+)(?:(:\$?[A-Z]{1,3}\$?)(\d+))?(?![\w(])/g, function(all, other, a, n, b, m) {
          if (!a || other) return all;
          if (b) return a + (+n > at ? +n + shift : n) + b + (+m >= at ? +m + shift : m);
          return a + (+n > at ? +n + shift : +n === at ? at + y : n);
        });
      };
      // rows below move down, with merged cells and drawings kept in place above
      var list = Array.from(data.getElementsByTagName('row')), after = list.slice(list.indexOf(keyRow) + 1);
      if (shift > 0) {
        after.forEach(function(/** @type {any} */ row) {
          row.setAttribute('r', String(+row.getAttribute('r') + shift));
          Array.from(row.getElementsByTagName('c')).forEach(function(/** @type {any} */ c) { c.setAttribute('r', down(c.getAttribute('r'))); });
        });
        Array.from(doc.getElementsByTagName('mergeCell')).forEach(function(/** @type {any} */ m) { m.setAttribute('ref', down(m.getAttribute('ref'))); });
      }
      list.forEach(function(/** @type {any} */ row) {
        if (row !== keyRow) Array.from(row.getElementsByTagName('f')).forEach(function(/** @type {any} */ f) { f.textContent = formula(f.textContent, 0); recalc(f); });
      });
      var frag = doc.createDocumentFragment();
      rows.forEach(function(vals, y) {
        var row = keyRow.cloneNode(true); row.setAttribute('r', String(at + y));
        Array.from(row.getElementsByTagName('c')).forEach(function(/** @type {any} */ c) {
          var col = c.getAttribute('r').replace(/\d+/g, '');
          c.setAttribute('r', col + (at + y));
          var f = c.getElementsByTagName('f')[0];
          if (f) { f.textContent = formula(f.textContent, y); recalc(f); }
          if (!keys[col]) return;
          while (c.firstChild) c.removeChild(c.firstChild);
          c.removeAttribute('t');
          var v = vals[by[keys[col]]];
          if (v == null) return;
          if (typeof v === 'number') { var e = doc.createElementNS(ns, 'v'); e.textContent = String(v); c.appendChild(e); }
          else { c.setAttribute('t', 'inlineStr'); var is = doc.createElementNS(ns, 'is'), t = doc.createElementNS(ns, 't'); t.textContent = v; is.appendChild(t); c.appendChild(is); }
        });
        frag.appendChild(row);
      });
      data.replaceChild(frag, keyRow);
      var dim = doc.getElementsByTagName('dimension')[0]; if (dim && dim.parentNode) dim.parentNode.removeChild(dim);
      zip.file(paths[pi], new DOM.XMLSerializer().serializeToString(doc));
    }
    var wb = zip.file('xl/workbook.xml');
    if (wb) {
      var wx = await wb.async('string');
      wx = /<calcPr\b/.test(wx) ? wx.replace(/ fullCalcOnLoad="\w*"/, '').replace(/<calcPr\b/, '<calcPr fullCalcOnLoad="1"') : wx.replace(/<\/(sheets|externalReferences|definedNames)>(?![\s\S]*<\/(externalReferences|definedNames)>)/, '$&<calcPr fullCalcOnLoad="1"/>');
      zip.file('xl/workbook.xml', wx);
    }
    zip.remove('xl/calcChain.xml');
    var ct = zip.file('[Content_Types].xml'), rel = zip.file('xl/_rels/workbook.xml.rels');
    if (ct) zip.file('[Content_Types].xml', (await ct.async('string')).replace(/<Override[^>]*calcChain[^>]*\/>/, ''));
    if (rel) zip.file('xl/_rels/workbook.xml.rels', (await rel.async('string')).replace(/<Relationship [^>]*calcChain[^>]*\/>/, ''));
    return { blob: await zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', compression: 'DEFLATE' }), filled: filled, unknown: unknown };
  }

  // the stored outcome of a formula is old now
  /** @param {any} f */
  function recalc(f) { Array.from(f.parentNode.getElementsByTagName('v')).forEach(function(/** @type {any} */ v) { v.parentNode.removeChild(v); }); }

  // Lines pasted from Excel → table of texts.
  /** @param {string} s */
  function pasted(s) { return String(s || '').replace(/\r/g, '').split('\n').filter(function(l) { return l.trim(); }).map(function(l) { return l.split(l.indexOf('\t') >= 0 ? '\t' : ';').map(function(c) { return c.trim(); }); }); }

  // ── To start with ────────────────────────────────────────────────
  // Sets, classes and takeoffs a project can add and then change. IFC words
  // only; distances are working values an office sets itself, not a norm.
  // National templates come from the country packs (`templates`).
  /** @param {string} key @param {string} en */
  function _i18n(key, en) { return root._cc_t ? root._cc_t(key, en) : en; }
  function starters() {
    var BODY = 'IfcWall;IfcSlab;IfcRoof;IfcColumn;IfcBeam;IfcStair*;IfcDoor;IfcWindow;IfcCurtainWall', MEP = 'IfcFlow*;IfcDuct*;IfcPipe*;IfcCable*;IfcAir*;IfcSanitary*;IfcLight*;IfcValve;IfcPump;IfcFan';
    var add = function(/** @type {string} */ t) { return [{ mode: 'add', type: t }]; }, and = function(/** @type {string} */ t, /** @type {any} */ c) { return [{ mode: 'add', type: t }, Object.assign({ mode: 'and' }, c)]; };
    var bearing = { key: 'LoadBearing', op: 'is', val: 'true' }, struct = { key: '@discipline', op: 'is', val: 'structural' }, arch = { key: '@discipline', op: 'is', val: 'architectural' };
    return {
      sets: [
        { id: 'basics', name: _i18n('check.set.basics', 'Model basics'), rules: [
          { id: 'storey', name: _i18n('check.rule.storey', 'Elements stand on their own storey'), kind: 'storey', on: add(BODY), tol: .5 },
          { id: 'guid', name: _i18n('check.rule.guid', 'Every GlobalId is used once'), kind: 'unique', key: '@guid', perModel: true, on: [] },
          { id: 'type', name: _i18n('check.rule.type', 'Elements have a type'), kind: 'value', key: '@typeName', op: 'set', on: add(BODY) },
          { id: 'material', name: _i18n('check.rule.material', 'Elements have a material'), kind: 'value', key: '@material', op: 'set', on: add('IfcWall;IfcSlab;IfcRoof;IfcColumn;IfcBeam') },
          { id: 'proxy', name: _i18n('check.rule.proxy', 'Elements have a real IFC type (no proxy)'), kind: 'value', key: '@type', op: 'isnt', val: 'IfcBuildingElementProxy', on: [], sev: 'minor' },
          { id: 'twice', name: _i18n('check.rule.twice', 'Nothing is modelled twice'), kind: 'inside', on: add('IfcWall;IfcColumn;IfcBeam;IfcSlab'), to: add('IfcWall;IfcColumn;IfcBeam;IfcSlab'), max: 90 }] },
        { id: 'data', name: _i18n('check.set.data', 'Properties'), rules: [
          { id: 'fire', name: _i18n('check.rule.fire', 'Doors state a fire rating'), kind: 'value', key: 'FireRating', op: 'set', on: add('IfcDoor') },
          { id: 'external', name: _i18n('check.rule.external', 'Walls, doors and windows state whether they are external'), kind: 'value', key: 'IsExternal', op: 'set', on: add('IfcWall;IfcDoor;IfcWindow') },
          { id: 'bearing', name: _i18n('check.rule.bearing', 'Walls, slabs, columns and beams state whether they are load-bearing'), kind: 'value', key: 'LoadBearing', op: 'set', on: add('IfcWall;IfcSlab;IfcColumn;IfcBeam') },
          { id: 'alike', name: _i18n('check.rule.alike', 'Elements of one type have the same fire rating'), kind: 'alike', by: '@typeName', key: 'FireRating', on: add('IfcWall;IfcDoor') }] },
        { id: 'rooms', name: _i18n('check.set.rooms', 'Rooms'), rules: [
          { id: 'name', name: _i18n('check.rule.roomName', 'Rooms have a name'), kind: 'value', key: '@longName', op: 'set', on: add('IfcSpace') },
          { id: 'number', name: _i18n('check.rule.roomNumber', 'Every room number is used once'), kind: 'unique', key: '@name', perModel: true, on: add('IfcSpace') },
          { id: 'door', name: _i18n('check.rule.roomDoor', 'Every room has a door'), kind: 'holds', on: add('IfcSpace'), to: add('IfcDoor'), min: 1 },
          { id: 'overlap', name: _i18n('check.rule.roomOverlap', 'Rooms do not overlap'), kind: 'inside', on: add('IfcSpace'), to: add('IfcSpace'), max: 2 },
          { id: 'floor', name: _i18n('check.rule.roomFloor', 'Rooms have a floor below them'), kind: 'reach', on: add('IfcSpace'), to: add('IfcSlab;IfcCovering;IfcFooting'), dir: 'below', max: .3 }] },
        { id: 'use', name: _i18n('check.set.use', 'Free space'), rules: [
          { id: 'door', name: _i18n('check.rule.doorFree', 'Doors: 1 m free on both sides'), kind: 'front', on: add('IfcDoor'), to: [{ mode: 'not', type: 'IfcDoor;IfcSpace;IfcSlab;IfcStair*;IfcRailing;IfcCovering;IfcOpening*' }], depth: 1 },
          { id: 'tray', name: _i18n('check.rule.tray', 'Cable trays: 400 mm free above'), kind: 'gap', on: add('IfcCableCarrier*'), to: [{ mode: 'not', type: 'IfcSpace;IfcCable*;IfcOpening*' }], dir: 'above', min: .4 }] },
        { id: 'structure', name: _i18n('check.set.structure', 'Architecture and structure'), rules: [
          { id: 'fits', name: _i18n('check.rule.structFits', 'Load-bearing structure lies inside the architecture'), kind: 'inside', on: and('IfcWall;IfcColumn;IfcSlab;IfcBeam', struct), to: and('IfcWall;IfcColumn;IfcSlab;IfcBeam;IfcRoof;IfcCovering', arch), min: 80, cross: true },
          { id: 'filled', name: _i18n('check.rule.archFilled', 'Load-bearing architecture has structure in it'), kind: 'inside', on: and('IfcWall;IfcColumn;IfcSlab;IfcBeam', arch).concat([Object.assign({ mode: 'and' }, bearing)]), to: and('IfcWall;IfcColumn;IfcSlab;IfcBeam;IfcFooting', struct), min: 50, cross: true },
          { id: 'stands', name: _i18n('check.rule.stands', 'Columns stand on something'), kind: 'reach', on: add('IfcColumn'), to: add('IfcSlab;IfcFooting;IfcBeam;IfcColumn;IfcWall;IfcPile;IfcPlate'), dir: 'below', max: .02 }] },
        { id: 'services', name: _i18n('check.set.services', 'Services'), rules: [
          { id: 'system', name: _i18n('check.rule.system', 'Services belong to a system'), kind: 'value', key: '@system', op: 'set', on: add(MEP) },
          { id: 'fire', name: _i18n('check.rule.fireWall', 'Services that go through a wall with a fire rating'), kind: 'gap', on: add('IfcFlowSegment;IfcDuctSegment;IfcPipeSegment;IfcCable*Segment'), to: and('IfcWall', { key: 'FireRating', op: 'set' }), min: .001, sev: 'major' }] }
      ],
      classes: [
        { id: 'parts', name: _i18n('check.class.parts', 'Building parts'), rows: [
          { type: 'IfcSpace;IfcOpening*;IfcAnnotation;IfcGrid;IfcVirtual*', cls: '' },
          { type: 'IfcWall;IfcCurtainWall', key: 'IsExternal', op: 'is', val: 'true', cls: _i18n('check.class.external', 'External walls') },
          { type: 'IfcWall;IfcCurtainWall', cls: _i18n('check.class.internal', 'Internal walls') },
          { type: 'IfcSlab;IfcCovering', cls: _i18n('check.class.floors', 'Floors and finishes') }, { type: 'IfcRoof', cls: _i18n('check.class.roofs', 'Roofs') },
          { type: 'IfcColumn;IfcBeam;IfcMember;IfcPlate', cls: _i18n('check.class.frame', 'Frame') }, { type: 'IfcFooting;IfcPile', cls: _i18n('check.class.foundation', 'Foundation') },
          { type: 'IfcDoor;IfcWindow', cls: _i18n('check.class.openings', 'Doors and windows') }, { type: 'IfcStair*;IfcRamp*;IfcRailing', cls: _i18n('check.class.stairs', 'Stairs and railings') },
          { type: MEP, cls: _i18n('check.class.services', 'Services') }, { type: 'IfcFurn*', cls: _i18n('check.class.furniture', 'Furniture') }] }
      ],
      takeoffs: [
        { id: 'walls', name: _i18n('check.takeoff.walls', 'Walls by type'), on: add('IfcWall'), cols: [{ key: '@typeName', how: 'group' }, { key: '@material', how: 'group' }, { key: '#count', how: 'count' }, { key: '#area', how: 'sum' }, { key: '#volume', how: 'sum' }] },
        { id: 'doors', name: _i18n('check.takeoff.doors', 'Doors'), on: add('IfcDoor'), cols: [{ key: '@storey', how: 'group' }, { key: '@typeName', how: 'group' }, { key: '#width', how: 'group' }, { key: '#height', how: 'group' }, { key: 'FireRating', how: 'group' }, { key: '#count', how: 'count' }] },
        { id: 'rooms', name: _i18n('check.takeoff.rooms', 'Rooms'), on: add('IfcSpace'), cols: [{ key: '@storey', how: 'group' }, { key: '@name', how: 'group' }, { key: '@longName', how: 'group' }, { key: '#area', how: 'sum' }, { key: '#volume', how: 'sum' }] },
        { id: 'materials', name: _i18n('check.takeoff.materials', 'Materials'), on: add('IfcWall;IfcSlab;IfcRoof;IfcColumn;IfcBeam;IfcFooting;IfcMember;IfcPlate'), cols: [{ key: '@material', how: 'group' }, { key: '@type', how: 'group' }, { key: '#count', how: 'count' }, { key: '#volume', how: 'sum' }] }
      ]
    };
  }

  var api = {
    starters: starters, passes: passes,
    context: context, select: select, value: value, keyKind: keyKind, same: same, num: num, inFilter: inFilter, classOf: classOf, measure: measure,
    run: run, problem: problem, kinds: Object.keys(KINDS), severities: SEV, status: status, compare: compare,
    takeoff: takeoff, xlsx: xlsx, fillTemplate: fillTemplate, pasted: pasted, colName: colName
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  root._ccChecks = api;
  if (typeof root._ccRegisterAddon === 'function') root._ccRegisterAddon({ id: 'checks', alwaysOn: true, name: 'Model check', description: 'Rule sets, classes and quantity takeoff.' });
}(typeof window !== 'undefined' ? window : globalThis));
