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
      if (w === 'width' && /^ifc(door|window)$/i.test(typeOf(p))) names = ['width'];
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
    near.all = items;
    return near;
    function near(/** @type {number[]} */ q) {
      var out = new Set();
      function add(/** @type {any} */ it) { var b = it.b; if (b[0] <= q[3] && b[3] >= q[0] && b[1] <= q[4] && b[4] >= q[1] && b[2] <= q[5] && b[5] >= q[2]) out.add(it); }
      var x0 = Math.floor(q[0] / C), x1 = Math.floor(q[3] / C), z0 = Math.floor(q[2] / C), z1 = Math.floor(q[5] / C);
      if ((x1 - x0 + 1) * (z1 - z0 + 1) > cells.size) cells.forEach(function(l) { l.forEach(add); });
      else for (var x = x0; x <= x1; x++) for (var z = z0; z <= z1; z++) (cells.get(x + ',' + z) || []).forEach(add);
      big.forEach(add);
      return Array.from(out);
    }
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
    if (/^ifc(door|window)$/i.test(type)) {
      // of a bare frame most surface looks sideways, into the opening
      if (thick > len) { var turn = len; len = thick; out.thick = turn; out.n = [-nz, 0, nx]; }
      area = len * H; out.length = out.width = len; // as seen from the front, not its thickness
    }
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
  // Rooms an element is in: at its middle, and for a door or window the first
  // room on both sides of the wall it sits in (a cupboard may be 30 cm deep, a
  // wall half a metre thick).
  function roomsAt(ctx, it) {
    if (it.rooms) return it.rooms;
    if (!ctx.rooms) ctx.rooms = index(ctx.items.filter(isRoom));
    if (!it.b || isRoom(it)) return (it.rooms = []);
    var near = ctx.rooms(pad(it.b, 1)), out = /** @type {any[]} */ ([]), b = it.b, m = [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
    function look(/** @type {number} */ dx, /** @type {number} */ dz) { var hit = false; near.forEach(function(/** @type {any} */ r) { if (contains(ctx, r, [m[0] + dx, m[1], m[2] + dz])) { hit = true; if (out.indexOf(r) < 0) out.push(r); } }); return hit; }
    look(0, 0);
    var g = near.length && /^ifc(door|window)$/i.test(typeOf(it.el.props)) ? measure(ctx, it) : null;
    if (g) [1, -1].forEach(function(side) {
      var l = Math.sqrt(g.n[0] * g.n[0] + g.n[2] * g.n[2]) || 1;
      for (var d = g.thick / 2 + .1; d <= g.thick / 2 + .85; d += .15) if (look(side * g.n[0] / l * d, side * g.n[2] / l * d)) return;
    });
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

  // Storeys of a model at their real height, low to high: [{name, y, e: level in
  // the file}]. A file states storey levels from the building's own zero; when the
  // site is placed at, say, 12 m above sea level the whole building stands higher.
  function storeysOf(ctx, m) {
    if (!ctx.storeys) ctx.storeys = new Map();
    if (ctx.storeys.has(m)) return ctx.storeys.get(m);
    var st = (ctx.env.storeys ? ctx.env.storeys(m) : []), off = /** @type {any} */ ({}), mid = function(/** @type {number[]} */ l) { l.sort(function(a, b) { return a - b; }); return l[l.length >> 1]; };
    ctx.items.forEach(function(/** @type {any} */ it) {
      if (it.m !== m || !it.b || !/^ifc(wall|column|door|space)$/i.test(typeOf(it.el.props))) return;
      var s = st.find(function(/** @type {any} */ x) { return x.name === str(it.el.props.storey); });
      if (s) (off[s.name] || (off[s.name] = [])).push(it.b[1] + ctx.origin[1] - s.y);
    });
    var l = Object.keys(off).map(function(k) { return mid(off[k]); }), by = l.length ? mid(l) : 0;
    // one storey that is a little off is a fault to find, not a higher building
    if (Math.abs(by) < 1 || (l.length < 2 && Math.abs(by) < 6) || l.filter(function(x) { return Math.abs(x - by) < .75; }).length * 2 <= l.length) by = 0;
    var out = st.map(function(/** @type {any} */ s) { return { name: s.name, y: s.y + by - ctx.origin[1], e: s.y }; }).sort(function(/** @type {any} */ a, /** @type {any} */ b) { return a.y - b.y; });
    ctx.storeys.set(m, out);
    return out;
  }

  // ── Escape routes ────────────────────────────────────────────────
  // People walk inside the exact outlines of the rooms (IfcSpace), from room to
  // room through doors, openings without a door and places where two rooms touch
  // with nothing standing between them, and over stairs and ramps. One graph of
  // points (door sides, treads, inner corners of rooms), one Dijkstra from the
  // exits. Furniture is ignored. In doubt a way is NOT there, so a result is
  // rather a false alarm than a route that does not exist.
  var STANDS = /^ifc(wall|curtainwall|column|plate|window|door|member|railing|buildingelementproxy)$/i;

  // The outline of a shape at height y: [[x0, z0, x1, z1]], straight parts in one
  // piece, all turning the same way (so blocks that overlap or touch are one
  // room). .open = it has a gap; .odd = the faces do not turn one way.
  function outline(ctx, it, y) {
    var t = trisOf(ctx, it), at = new Map(), segs = /** @type {any[]} */ ([]), i, k;
    y += 1.37e-4;
    function key(/** @type {number} */ x, /** @type {number} */ z) { return Math.round(x * 1e3) + ',' + Math.round(z * 1e3); }
    for (i = 0; i < t.length; i += 9) {
      var p = /** @type {number[]} */ ([]);
      for (k = 0; k < 9; k += 3) { var n = (k + 3) % 9, ya = t[i + k + 1], yb = t[i + n + 1]; if ((ya > y) !== (yb > y)) { var f = (y - ya) / (yb - ya); p.push(t[i + k] + f * (t[i + n] - t[i + k]), t[i + k + 2] + f * (t[i + n + 2] - t[i + k + 2])); } }
      if (p.length !== 4 || key(p[0], p[1]) === key(p[2], p[3])) continue;
      var fx = (t[i + 4] - t[i + 1]) * (t[i + 8] - t[i + 2]) - (t[i + 5] - t[i + 2]) * (t[i + 7] - t[i + 1]), fz = (t[i + 3] - t[i]) * (t[i + 7] - t[i + 1]) - (t[i + 4] - t[i + 1]) * (t[i + 6] - t[i]);
      segs.push((p[3] - p[1]) * fx - (p[2] - p[0]) * fz > 0 ? p : [p[2], p[3], p[0], p[1]]);
    }
    segs.forEach(function(s) { [key(s[0], s[1]), key(s[2], s[3])].forEach(function(q) { if (!at.has(q)) at.set(q, []); at.get(q).push(s); }); });
    at.forEach(function(l, q) {
      if (l.length !== 2 || l[0] === l[1]) return;
      var a = l[0], b = l[1], ea = key(a[0], a[1]) === q ? 2 : 0, eb = key(b[0], b[1]) === q ? 2 : 0;
      var ux = a[ea] - a[2 - ea], uz = a[ea + 1] - a[3 - ea], vx = b[eb] - b[2 - eb], vz = b[eb + 1] - b[3 - eb];
      if (ux * vx + uz * vz >= 0 || Math.abs(ux * vz - uz * vx) > 2e-3 * Math.sqrt((ux * ux + uz * uz) * (vx * vx + vz * vz))) return;
      a[2 - ea] = b[eb]; a[3 - ea] = b[eb + 1]; b.dead = true;
      var far = at.get(key(b[eb], b[eb + 1])); far[far.indexOf(b)] = a;
    });
    var out = /** @type {any} */ (segs.filter(function(s) { return !s.dead; })), ends = new Map(), loose = /** @type {number[][]} */ ([]);
    out.forEach(function(/** @type {number[]} */ s) { [0, 2].forEach(function(e) { var q = key(s[e], s[e + 1]), v = ends.get(q); if (!v) ends.set(q, v = [0, 0, s[e], s[e + 1]]); v[0]++; v[1] += e ? 1 : -1; }); });
    ends.forEach(function(v) { if (v[1]) { if (v[0] % 2) loose.push([v[2], v[3]]); else out.odd = true; } });
    out.open = loose.some(function(p, k) { return !loose.some(function(q, m) { return m !== k && Math.hypot(p[0] - q[0], p[1] - q[1]) < .005; }) && !out.some(function(/** @type {number[]} */ s) { var d = toSeg(p[0], p[1], s); return d < .003 && Math.hypot(p[0] - s[0], p[1] - s[1]) > .002 && Math.hypot(p[0] - s[2], p[1] - s[3]) > .002; }); });
    return out;
  }
  function toSeg(/** @type {number} */ x, /** @type {number} */ z, /** @type {number[]} */ s) { var dx = s[2] - s[0], dz = s[3] - s[1], u = Math.max(0, Math.min(1, ((x - s[0]) * dx + (z - s[1]) * dz) / (dx * dx + dz * dz))); return Math.hypot(s[0] + u * dx - x, s[1] + u * dz - z); }
  function inside(/** @type {any} */ segs, /** @type {number} */ x, /** @type {number} */ z) {
    var turns = 0; z += 3.1e-6;
    for (var i = 0; i < segs.length; i++) { var s = segs[i]; if ((s[1] > z) !== (s[3] > z) && s[0] + (z - s[1]) / (s[3] - s[1]) * (s[2] - s[0]) > x) turns += segs.odd || s[3] > s[1] ? 1 : -1; }
    return segs.odd ? turns % 2 === 1 : turns !== 0;
  }
  // Does a straight line cross the outline? Not where both sides are inside: two
  // blocks of one room that touch.
  function cuts(/** @type {any[]} */ segs, /** @type {number} */ ax, /** @type {number} */ az, /** @type {number} */ bx, /** @type {number} */ bz) {
    var dx = bx - ax, dz = bz - az;
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i], ex = s[2] - s[0], ez = s[3] - s[1];
      if ((dx * (s[1] - az) - dz * (s[0] - ax) > 0) !== (dx * (s[3] - az) - dz * (s[2] - ax) > 0) && (ex * (az - s[1]) - ez * (ax - s[0]) > 0) !== (ex * (bz - s[1]) - ez * (bx - s[0]) > 0)) {
        var l = Math.sqrt(dx * dx + dz * dz), t = ((s[0] - ax) * ez - (s[1] - az) * ex) / (dx * ez - dz * ex), x = ax + t * dx, z = az + t * dz, m = .002 / l;
        if (!inside(segs, x + m * dx, z + m * dz) || !inside(segs, x - m * dx, z - m * dz)) return true;
      }
    }
    return false;
  }
  function areaIn(/** @type {any[]} */ segs) { var a = 0; segs.forEach(function(s) { a += s[0] * s[3] - s[2] * s[1]; }); return Math.abs(a) / 2; }
  // Points 5 cm from the corners of an outline that a route can bend around (and,
  // with every, from all other corners as well).
  function corners(/** @type {any[]} */ segs, /** @type {boolean} */ every) {
    var at = new Map(), out = /** @type {number[][]} */ ([]), smooth = /** @type {number[][]} */ ([]);
    segs.forEach(function(s) { [[s[0], s[1], s[2], s[3]], [s[2], s[3], s[0], s[1]]].forEach(function(e) { var k = Math.round(e[0] * 1e3) + ',' + Math.round(e[1] * 1e3), l = Math.sqrt((e[2] - e[0]) * (e[2] - e[0]) + (e[3] - e[1]) * (e[3] - e[1])); if (!at.has(k)) at.set(k, [e[0], e[1], []]); at.get(k)[2].push([(e[2] - e[0]) / l, (e[3] - e[1]) / l]); }); });
    // where blocks of one room touch or cross, look around the point
    if (segs.length < 800) for (var i = 0; i < segs.length; i++) for (var j = 0; j < i; j++) {
      var s = segs[i], o = segs[j], ex = s[2] - s[0], ez = s[3] - s[1], fx = o[2] - o[0], fz = o[3] - o[1], c = ex * fz - ez * fx;
      if (Math.abs(c) < 1e-9) continue;
      var u = ((o[0] - s[0]) * fz - (o[1] - s[1]) * fx) / c, w = ((o[0] - s[0]) * ez - (o[1] - s[1]) * ex) / c;
      if (u < -1e-4 || u > 1 + 1e-4 || w < -1e-4 || w > 1 + 1e-4 || ((u < 1e-3 || u > .999) && (w < 1e-3 || w > .999))) continue;
      var px = s[0] + u * ex, pz = s[1] + u * ez;
      at.set(Math.round(px * 1e3) + ',' + Math.round(pz * 1e3), [px, pz, []]);
    }
    at.forEach(function(v) {
      var d = v[2], x, z, l;
      if (d.length !== 2) {
        var ox = 0, oz = 0, m = 0;
        for (var k = 0; k < 24; k++) { x = Math.cos(k * Math.PI / 12 + .05); z = Math.sin(k * Math.PI / 12 + .05); if (!inside(segs, v[0] + x * .005, v[1] + z * .005)) { ox += x; oz += z; m++; } }
        l = Math.hypot(ox, oz);
        if (!m || l < .5) return; // in the middle of the room, or two corners that meet
        if (m < 12 || every) { x = v[0] - ox / l * .05; z = v[1] - oz / l * .05; if (inside(segs, x, z)) out.push([x, z]); }
        return;
      }
      x = d[0][0] + d[1][0]; z = d[0][1] + d[1][1]; l = Math.sqrt(x * x + z * z);
      if (l < .02) return; // (almost) straight
      x /= l; z /= l;
      if (inside(segs, v[0] + x * 1e-3, v[1] + z * 1e-3)) { if (every && inside(segs, v[0] + x * .05, v[1] + z * .05)) out.push([v[0] + x * .05, v[1] + z * .05]); return; }
      var p = [v[0] - x * .05, v[1] - z * .05];
      if (l < .75) { if (smooth.some(function(o) { return (o[0] - p[0]) * (o[0] - p[0]) + (o[1] - p[1]) * (o[1] - p[1]) < .05; })) return; smooth.push(p); } // round: one point per 22 cm
      if (inside(segs, p[0], p[1])) out.push(p);
    });
    return out;
  }
  // First thing a straight line from p in direction d meets, up to max × d.
  function meets(ctx, near, p, d, max) {
    var q = max === Infinity ? 1e5 : max, e = [p[0] + d[0] * q, p[1] + d[1] * q, p[2] + d[2] * q];
    return (max === Infinity ? near.all : near([Math.min(p[0], e[0]), Math.min(p[1], e[1]), Math.min(p[2], e[2]), Math.max(p[0], e[0]), Math.max(p[1], e[1]), Math.max(p[2], e[2])])).some(function(/** @type {any} */ o) {
      var lo = 0, hi = max, k, b = o.b;
      for (k = 0; k < 3; k++) { if (Math.abs(d[k]) < 1e-12) { if (p[k] < b[k] || p[k] > b[k + 3]) return false; continue; } var m = (b[k] - p[k]) / d[k], n = (b[k + 3] - p[k]) / d[k]; lo = Math.max(lo, Math.min(m, n)); hi = Math.min(hi, Math.max(m, n)); }
      if (lo > hi) return false;
      var t = trisOf(ctx, o);
      for (var i = 0; i < t.length; i += 9) {
        var e1x = t[i + 3] - t[i], e1y = t[i + 4] - t[i + 1], e1z = t[i + 5] - t[i + 2], e2x = t[i + 6] - t[i], e2y = t[i + 7] - t[i + 1], e2z = t[i + 8] - t[i + 2];
        var hx = d[1] * e2z - d[2] * e2y, hy = d[2] * e2x - d[0] * e2z, hz = d[0] * e2y - d[1] * e2x, a = e1x * hx + e1y * hy + e1z * hz;
        if (Math.abs(a) < 1e-12) continue;
        var sx = p[0] - t[i], sy = p[1] - t[i + 1], sz = p[2] - t[i + 2], u = (sx * hx + sy * hy + sz * hz) / a, qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x, v = (d[0] * qx + d[1] * qy + d[2] * qz) / a, w = (e2x * qx + e2y * qy + e2z * qz) / a;
        if (u >= -1e-6 && v >= -1e-6 && u + v <= 1 + 1e-6 && w > 1e-6 && w <= max) return true;
      }
      return false;
    });
  }
  // Does anything stand between two points on the floor (feet, waist or head)?
  function shut(/** @type {any} */ ctx, /** @type {any} */ near, /** @type {number[]} */ a, /** @type {number[]} */ b) { return [.3, 1, 1.8].some(function(h) { return meets(ctx, near, [a[0], a[1] + h, a[2]], [b[0] - a[0], b[1] - a[1], b[2] - a[2]], 1); }); }
  // Can one look away from a point without meeting the building?
  function outdoors(ctx, near, p) {
    for (var k = 0; k < 16; k++) if (!meets(ctx, near, p, [Math.cos(k * Math.PI / 8 + .1), 0, Math.sin(k * Math.PI / 8 + .1)], Infinity)) return true;
    return false;
  }
  // The line one walks over a stair or ramp, low to high, and where one can step
  // off (both ends, landings, the ends of a slope): [x, y, z, off]. Tops too
  // narrow to stand on (handrail, newel post, stringer) do not count.
  function treads(ctx, it) {
    var t = trisOf(ctx, it), sets = /** @type {any[]} */ ([]), out = /** @type {number[][]} */ ([]);
    for (var i = 0; i < t.length; i += 9) {
      var ux = t[i + 3] - t[i], uy = t[i + 4] - t[i + 1], uz = t[i + 5] - t[i + 2], vx = t[i + 6] - t[i], vy = t[i + 7] - t[i + 1], vz = t[i + 8] - t[i + 2];
      var nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, l = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (!l || ny < .7 * l) continue;
      nx /= l; ny /= l; nz /= l;
      var o = sets.find(function(q) { return Math.abs(q.n[0] - nx) + Math.abs(q.n[1] - nz) < .02 && Math.abs(nx * (t[i] - q.p[0][0]) + ny * (t[i + 1] - q.p[0][1]) + nz * (t[i + 2] - q.p[0][2])) < .01; });
      if (!o) sets.push(o = { a: 0, x: 0, y: 0, z: 0, n: [nx, nz], flat: ny > .9995, p: [] });
      o.a += l / 2; o.x += l / 2 * (t[i] + t[i + 3] + t[i + 6]) / 3; o.y += l / 2 * (t[i + 1] + t[i + 4] + t[i + 7]) / 3; o.z += l / 2 * (t[i + 2] + t[i + 5] + t[i + 8]) / 3;
      for (var m = 0; m < 9; m += 3) o.p.push([t[i + m], t[i + m + 1], t[i + m + 2]]);
    }
    sets.forEach(function(o) {
      var c = [o.x / o.a, o.y / o.a, o.z / o.a], long = 0, d = o.n;
      if (o.flat) {
        o.p.forEach(function(/** @type {number[]} */ p) { long = Math.max(long, 2 * Math.hypot(p[0] - c[0], p[2] - c[2])); });
        if (long >= .4 && o.a / long >= .12) out.push([c[0], c[1], c[2], o.a > .8 ? 1 : 0]);
        return;
      }
      var L = Math.hypot(d[0], d[1]), lo = [Infinity, 0], hi = [-Infinity, 0], s0 = Infinity, s1 = -Infinity;
      o.p.forEach(function(/** @type {number[]} */ p) { var u = (p[0] * d[0] + p[2] * d[1]) / L, s = (p[0] * -d[1] + p[2] * d[0]) / L; if (u < lo[0]) lo = [u, p[1]]; if (u > hi[0]) hi = [u, p[1]]; s0 = Math.min(s0, s); s1 = Math.max(s1, s); });
      // a sloping plane as large as its outline, wide enough to walk on
      if (s1 - s0 < .5 || hi[0] - lo[0] < .3 || o.a * Math.sqrt(1 - Math.min(1, L * L)) < .6 * (s1 - s0) * (hi[0] - lo[0])) return;
      [lo, hi].forEach(function(e) { out.push([(e[0] * d[0] - (s0 + s1) / 2 * d[1]) / L, e[1], (e[0] * d[1] + (s0 + s1) / 2 * d[0]) / L, 1]); });
    });
    out.sort(function(a, b) { return a[1] - b[1]; });
    // several pieces at one height are one tread
    out = out.reduce(function(/** @type {any[]} */ l, p) { var q = l[l.length - 1]; if (q && p[1] - q[1] < .05 && Math.hypot(p[0] - q[0], p[2] - q[2]) < .5) q[3] = q[3] || p[3]; else l.push(p); return l; }, []);
    if (out.length) out[0][3] = out[out.length - 1][3] = 1;
    return out;
  }

  // Every room as its outline on the floor (areas[0].segs).
  /** @param {any} ctx @param {Set<any>} safe rooms that count even when they are outdoors */
  function* plans(ctx, safe) {
    // rooms; a balcony or terrace drawn as a room is outdoors, a gross area that holds other rooms is not a room
    var i, j, rooms = /** @type {any[]} */ ([]), spaces = ctx.items.filter(function(/** @type {any} */ it) { return isRoom(it) && it.b; }), near = index(spaces), open = new Set(), sum = new Set();
    for (i = 0; i < spaces.length; i++) {
      var sp = spaces[i], sb = sp.b;
      if (!safe.has(sp) && (/^external$/i.test(sp.el.props.predefinedType || '') || String(value(ctx, sp, 'IsExternal')) === 'true')) { open.add(sp); continue; }
      // the same room in a second file
      sp.twin = near(sb).find(function(/** @type {any} */ o) { return o !== sp && o.areas && o.b.every(function(/** @type {number} */ v, /** @type {number} */ k) { return Math.abs(v - sb[k]) < .12; }); });
      if (sp.twin) continue;
      // floor levels from the faces that look down; the largest is where one walks
      var t = trisOf(ctx, sp), lev = /** @type {number[][]} */ ([]), base = 0, vol = 0; // vol < 0: drawn inside out
      for (j = 0; j < t.length; j += 9) vol += (t[j] - sb[0]) * ((t[j + 4] - sb[1]) * (t[j + 8] - sb[2]) - (t[j + 5] - sb[2]) * (t[j + 7] - sb[1])) - (t[j + 1] - sb[1]) * ((t[j + 3] - sb[0]) * (t[j + 8] - sb[2]) - (t[j + 5] - sb[2]) * (t[j + 6] - sb[0])) + (t[j + 2] - sb[2]) * ((t[j + 3] - sb[0]) * (t[j + 7] - sb[1]) - (t[j + 4] - sb[1]) * (t[j + 6] - sb[0]));
      for (j = 0; j < t.length; j += 9) {
        var fy = (t[j + 5] - t[j + 2]) * (t[j + 6] - t[j]) - (t[j + 3] - t[j]) * (t[j + 8] - t[j + 2]), fx = (t[j + 4] - t[j + 1]) * (t[j + 8] - t[j + 2]) - (t[j + 5] - t[j + 2]) * (t[j + 7] - t[j + 1]), fz = (t[j + 3] - t[j]) * (t[j + 7] - t[j + 1]) - (t[j + 4] - t[j + 1]) * (t[j + 6] - t[j]);
        if (vol < 0) fy = -fy;
        if (fy >= -.7 * Math.hypot(fx, fy, fz)) continue;
        var ly = (t[j + 1] + t[j + 4] + t[j + 7]) / 3, at = lev.find(function(q) { return Math.abs(q[0] - ly) < .05; });
        base -= fy / 2; if (at) at[1] -= fy / 2; else lev.push([ly, -fy / 2]);
      }
      sp.levels = lev.map(function(q) { return q[0]; });
      sp.fl = lev.length ? lev.reduce(function(p, q) { return q[1] > p[1] ? q : p; })[0] : sb[1];
      var g = outline(ctx, sp, sp.fl + Math.min(1, (sb[4] - sp.fl) / 2));
      if (!g.length || g.open) continue;
      // rooms inside its volume: mostly rooms = a gross area; else they are cut out
      var own = areaIn(g), held = near(sb).filter(function(/** @type {any} */ o) { var b = o.b, c = [(b[0] + b[3]) / 2, b[1] + 1, (b[2] + b[5]) / 2]; return o !== sp && (b[3] - b[0]) * (b[5] - b[2]) < .9 * (sb[3] - sb[0]) * (sb[5] - sb[2]) && contains(ctx, o, c) && contains(ctx, sp, c); }).map(function(/** @type {any} */ o) { return outline(ctx, o, o.b[1] + Math.min(1, (o.b[4] - o.b[1]) / 2)); });
      if (held.reduce(function(/** @type {number} */ a, /** @type {any} */ h) { return a + areaIn(h); }, 0) > .6 * own) { sum.add(sp); continue; }
      // floor under a low ceiling or on another level is not looked at
      if (base && (own < .95 * base - .5 || lev.some(function(q) { return q[1] > .5 && Math.abs(q[0] - sp.fl) > 1; }))) sp.partly = true;
      held.forEach(function(/** @type {any} */ h) { if (!h.odd && !g.odd) h.forEach(function(/** @type {number[]} */ q) { g.push([q[2], q[3], q[0], q[1]]); }); });
      sp.areas = [{ r: sp, y: sp.fl, segs: g, n: [], floors: null }];
      rooms.push(sp);
      if ((i & 63) === 63) yield;
    }
    return { rooms: rooms, near: index(rooms), open: open, sum: sum };
  }
  // Rooms as walking areas, joined to each other and to the exits. exits = the
  // doors or rooms the user calls safe; null = doors to outside on ground level.
  // width: a door that gives less is not a way.
  /** @param {any} ctx @param {any[]|null} exits @param {number} width */
  function* escape(ctx, exits, width) {
    var i, j, kind = function(/** @type {RegExp} */ re) { return ctx.items.filter(function(/** @type {any} */ it) { return it.b && re.test(typeOf(it.el.props)); }); };
    var solid = index(kind(STANDS)), slabs = index(kind(/^ifc(slab|covering|stair|stairflight|ramp|rampflight)$/i)), safe = new Set(exits || []), found = /** @type {any[]} */ ([]), all = /** @type {any[]} */ ([]), heap = /** @type {any[]} */ ([]);
    function node(/** @type {number[]} */ p, /** @type {any} */ area) { var n = { p: p, area: area, d: Infinity, next: null, link: /** @type {any[]} */ ([]), done: false }; all.push(n); if (area) area.n.push(n); return n; }
    function join(/** @type {any} */ a, /** @type {any} */ b) { var d = Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1], a.p[2] - b.p[2]); a.link.push([b, d]); b.link.push([a, d]); }
    var plan = yield* plans(ctx, safe), rooms = plan.rooms, roomNear = plan.near;
    function roomAt(/** @type {number[]} */ p) { return roomNear([p[0], p[1], p[2], p[0], p[1], p[2]]).filter(function(/** @type {any} */ r) { return contains(ctx, r, p); }).sort(function(/** @type {any} */ a, /** @type {any} */ b) { return (a.b[3] - a.b[0]) * (a.b[5] - a.b[2]) - (b.b[3] - b.b[0]) * (b.b[5] - b.b[2]); })[0]; }
    // the walking area of a room at height y: its floor, or a floor higher up in a tall room
    function areaOf(/** @type {any} */ r, /** @type {number} */ y) {
      if (y < r.b[1] + .75 || r.levels.some(function(/** @type {number} */ l) { return Math.abs(y - l) < .75; })) return r.areas[0];
      var a = r.areas.find(function(/** @type {any} */ x, /** @type {number} */ k) { return k && Math.abs(x.y - y) < .4; });
      if (!a) {
        var fl = slabs([r.b[0], y - .35, r.b[2], r.b[3], y + .15, r.b[5]]).filter(function(/** @type {any} */ o) { return o.b[4] >= y - .35 && o.b[4] <= y + .15; }).map(function(/** @type {any} */ o) { return outline(ctx, o, o.b[4] - Math.min(.02, (o.b[4] - o.b[1]) / 2)); });
        a = { r: r, y: y, segs: outline(ctx, r, Math.min(y + 1, r.b[4] - .05)), n: [], floors: fl };
        r.areas.push(a);
      }
      return a;
    }
    function stand(/** @type {any} */ a, /** @type {number} */ x, /** @type {number} */ z) { return inside(a.segs, x, z) && (!a.floors || a.floors.some(function(/** @type {any} */ f) { return inside(f, x, z); })); }
    function see(/** @type {any} */ a, /** @type {number[]} */ p, /** @type {number[]} */ q) {
      if (cuts(a.segs, p[0], p[2], q[0], q[2])) return false;
      if (a.floors) for (var m = Math.ceil(Math.hypot(q[0] - p[0], q[2] - p[2]) / .2), c = 1; c < m; c++) if (!stand(a, p[0] + (q[0] - p[0]) * c / m, p[2] + (q[2] - p[2]) * c / m)) return false;
      return true;
    }
    // straight on from p until one stands in the area, or null
    function enter(/** @type {any} */ a, /** @type {number[]} */ p, /** @type {number} */ dx, /** @type {number} */ dz, /** @type {number} */ max) {
      for (var s = 0; s <= max; s += .05) if (stand(a, p[0] + dx * s, p[2] + dz * s) && stand(a, p[0] + dx * (s + .05), p[2] + dz * (s + .05))) return [p[0] + dx * (s + .05), p[1], p[2] + dz * (s + .05)];
      return null;
    }
    // to one side of a door or opening: the room there and the spot where one enters it
    function side(/** @type {number[]} */ c, /** @type {number} */ low, /** @type {number} */ dx, /** @type {number} */ dz, /** @type {number} */ from, /** @type {any} */ self) {
      for (var s = from + .1; s <= from + .85; s += .15) {
        var p = [c[0] + dx * s, c[1], c[2] + dz * s], r = roomAt(p);
        if (!r) continue;
        var a = areaOf(r, low), e = enter(a, [c[0], low, c[2]], dx, dz, s + .1);
        return e && !shut(ctx, self ? function(/** @type {any} */ q) { return solid(q).filter(function(/** @type {any} */ o) { return o !== self && !(/^ifcdoor$/i.test(typeOf(o.el.props)) && o.b[0] < self.b[3] + .05 && o.b[3] > self.b[0] - .05 && o.b[2] < self.b[5] + .05 && o.b[5] > self.b[2] - .05); }); } : solid, [c[0], low, c[2]], e) ? { r: r, a: a, p: e } : null;
      }
      return null;
    }
    // openings in walls: 15 numbers each (centre, three axes, half sizes)
    var gaps = /** @type {any[]} */ ([]), org = ctx.origin;
    ctx.items.forEach(function(/** @type {any} */ it) {
      var op = it.b && /^ifc(wall|curtainwall)$/i.test(typeOf(it.el.props)) && it.el.props.openings;
      if (op) for (var j = 0; j + 15 <= op.length; j += 15) {
        var c = [op[j] - org[0], op[j + 1] - org[1], op[j + 2] - org[2]], half = [0, 0, 0], k, thin = /** @type {any} */ (null), wide = 0;
        for (k = 0; k < 3; k++) for (var q = 0; q < 3; q++) half[q] += Math.abs(op[j + 3 + k * 3 + q]) * op[j + 12 + k];
        for (k = 0; k < 3; k++) { if (Math.abs(op[j + 4 + k * 3]) > .7) continue; if (!thin || op[j + 12 + k] < thin[2]) { if (thin) wide = thin[2]; thin = [op[j + 3 + k * 3], op[j + 5 + k * 3], op[j + 12 + k]]; } else wide = op[j + 12 + k]; }
        if (thin) gaps.push({ c: c, n: thin, thick: Math.min(thin[2], .5), wide: wide * 2, tall: half[1], low: c[1] - half[1], b: [c[0] - half[0], c[1] - half[1], c[2] - half[2], c[0] + half[0], c[1] + half[1], c[2] + half[2]] });
      }
    });
    var gapNear = index(gaps);
    // doors
    var doors = kind(/^ifcdoor$/i), fills = index(doors.concat(kind(/^ifcwindow$/i))), outer = /** @type {any[]} */ ([]), ways = /** @type {any[]} */ ([]);
    for (i = 0; i < doors.length; i++) {
      var it = doors[i], gm = measure(ctx, it), wide = value(ctx, it, '#width'), mid = [(it.b[0] + it.b[3]) / 2, (it.b[1] + it.b[4]) / 2, (it.b[2] + it.b[5]) / 2];
      if (!gm || it.b[4] - it.b[1] < 1.5 || (width && wide != null && wide < width - 1e-6)) continue;
      var nl = Math.hypot(gm.n[0], gm.n[2]) || 1, ux = gm.n[0] / nl, uz = gm.n[2] / nl, two = [side(mid, it.b[1], ux, uz, gm.thick / 2, it), side(mid, it.b[1], -ux, -uz, gm.thick / 2, it)];
      if (!two[0] || !two[1] || two[0].r === two[1].r) { // a leaf drawn open: look through the opening it belongs to
        gapNear(it.b).some(function(/** @type {any} */ o) {
          if (Math.hypot(o.c[0] - mid[0], o.c[2] - mid[2]) > .8) return false;
          var p = [o.c[0], mid[1], o.c[2]], x = side(p, it.b[1], o.n[0], o.n[1], o.thick, it), y = side(p, it.b[1], -o.n[0], -o.n[1], o.thick, it);
          if (!x || !y || x.r === y.r) return false;
          two = [x, y]; mid = p; return true;
        });
      }
      if (two[0] && two[1] && two[0].r === two[1].r) two[1] = null;
      var dn = node([mid[0], it.b[1], mid[2]], null); dn.it = it; ways.push(dn);
      dn.front = [1, -1].map(function(k) { return [mid[0] + k * ux * (gm.thick / 2 + .2), it.b[1], mid[2] + k * uz * (gm.thick / 2 + .2)]; });
      two.forEach(function(e) { if (e) join(dn, node(e.p, e.a)); });
      if (safe.has(it)) found.push(dn);
      else if (!exits && !(two[0] && two[1]) && String(value(ctx, it, 'IsExternal')) !== 'false') {
        var e = two[0] ? -1 : 1, free = [.4, 1].map(function(s) { return [mid[0] + e * ux * (gm.thick / 2 + s), it.b[1] + 1.2, mid[2] + e * uz * (gm.thick / 2 + s)]; });
        if (free.some(function(p) { return outdoors(ctx, solid, p); })) { dn.r = (two[0] || two[1] || {}).r; outer.push(dn); }
      }
      if ((i & 7) === 7) yield;
    }
    // openings without a door
    for (i = 0; i < gaps.length; i++) {
      var gp = gaps[i], c = gp.c;
      if (gp.tall < .95 || gp.wide < Math.max(.5, width || 0) || fills([c[0] - .1, c[1] - .1, c[2] - .1, c[0] + .1, c[1] + .1, c[2] + .1]).length) continue;
      var s1 = side(c, gp.low, gp.n[0], gp.n[1], gp.thick, null), s2 = side(c, gp.low, -gp.n[0], -gp.n[1], gp.thick, null);
      if (!s1 || !s2 || s1.r === s2.r || gp.low > Math.max(s1.a.y, s2.a.y) + .25) continue;
      var on = node([c[0], Math.max(gp.low, s1.a.y), c[2]], null); join(on, node(s1.p, s1.a)); join(on, node(s2.p, s2.a));
      if ((i & 63) === 63) yield;
    }
    // rooms that touch with nothing standing between them
    for (i = 0; i < rooms.length; i++) {
      var A = rooms[i], ga = A.areas[0].segs;
      A.order = i;
      roomNear(pad(A.b, .05)).forEach(function(/** @type {any} */ B) {
        if (B === A || B.order === undefined || B.order >= i || Math.abs(B.fl - A.fl) > .3) return;
        var gb = B.areas[0].segs, y = Math.max(A.fl, B.fl);
        ga.forEach(function(e) {
          var L = Math.hypot(e[2] - e[0], e[3] - e[1]), vx = (e[2] - e[0]) / L, vz = (e[3] - e[1]) / L;
          if (L < .6) return;
          gb.forEach(function(/** @type {any} */ h) {
            if (Math.abs((h[0] - e[0]) * vz - (h[1] - e[1]) * vx) > .03 || Math.abs((h[2] - e[0]) * vz - (h[3] - e[1]) * vx) > .03) return;
            var g0 = (h[0] - e[0]) * vx + (h[1] - e[1]) * vz, g1 = (h[2] - e[0]) * vx + (h[3] - e[1]) * vz, lo = Math.max(0, Math.min(g0, g1)) + .3, hi = Math.min(L, Math.max(g0, g1)) - .3, run = 0;
            for (var s = lo; s <= hi + 1e-6; s += .3) {
              var x = e[0] + vx * s, z = e[1] + vz * s, si = inside(ga, x - vz * .05, z + vx * .05) ? 1 : -1, a = [x - vz * .05 * si, y, z + vx * .05 * si], b = [x + vz * .05 * si, y, z - vx * .05 * si];
              if (!inside(ga, a[0], a[2]) || !inside(gb, b[0], b[2]) || inside(ga, b[0], b[2]) || inside(gb, a[0], a[2]) || shut(ctx, solid, [x - vz * .3 * si, y, z + vx * .3 * si], [x + vz * .3 * si, y, z - vx * .3 * si]) || solid([x, y + 1, z, x, y + 1, z]).some(function(/** @type {any} */ o) { return contains(ctx, o, [x, y + 1, z]); })) { run = 0; continue; }
              if (run++ % 3 && s + .3 <= hi + 1e-6) continue; // one place per metre is enough
              join(node(a, A.areas[0]), node(b, B.areas[0]));
            }
          });
        });
      });
      if ((i & 15) === 15) yield;
    }
    // stairs and ramps
    var steps = kind(/^ifc(stair|stairflight|ramp|rampflight)$/i).concat(ctx.items.filter(function(/** @type {any} */ it) { return it.b && /^ifcslab$/i.test(typeOf(it.el.props)) && /landing/i.test((it.el.props || {}).predefinedType || ''); }));
    var legs = steps.map(function(/** @type {any} */ it) { return treads(ctx, it).map(function(p) { return Object.assign(node(p.slice(0, 3), null), { off: p[3], it: it }); }); });
    // the nearest place around a tread, with nothing in between
    function offTo(/** @type {any} */ a, /** @type {number[]} */ p) {
      var clear = function(/** @type {number[]} */ q) { return stand(a, q[0] + .03, q[2] + .02) && stand(a, q[0] - .03, q[2] - .02) && stand(a, q[0] + .02, q[2] - .03) && stand(a, q[0] - .02, q[2] + .03); }; // not on the line itself
      if (clear(p)) return p;
      for (var s = .1; s <= 1.2; s += .1) for (var k = 0; k < 16; k++) { var e = [p[0] + Math.cos(k * Math.PI / 8) * s, p[1], p[2] + Math.sin(k * Math.PI / 8) * s]; if (clear(e) && !shut(ctx, solid, p, e)) return e; }
      return null;
    }
    for (i = 0; i < legs.length; i++) {
      for (j = 1; j < legs[i].length; j++) join(legs[i][j - 1], legs[i][j]);
      for (j = 0; j < i; j++) {
        var gb = pad(steps[i].b, .3), ob = steps[j].b, best = null, nd = Infinity;
        if (gb[0] > ob[3] || gb[3] < ob[0] || gb[1] > ob[4] || gb[4] < ob[1] || gb[2] > ob[5] || gb[5] < ob[2]) continue;
        legs[i].forEach(function(/** @type {any} */ p) { legs[j].forEach(function(/** @type {any} */ o) { var h = Math.abs(p.p[1] - o.p[1]), d = Math.hypot(p.p[0] - o.p[0], p.p[2] - o.p[2]) + 3 * h; if (h <= .35 && d < nd && (p.off || o.off) && !shut(ctx, solid, p.p, o.p)) { nd = d; best = [p, o]; } }); });
        if (best) join(best[0], best[1]);
      }
      legs[i].forEach(function(/** @type {any} */ n) {
        if (!n.off) return;
        var p = n.p, got = false;
        roomNear([p[0] - 1.2, p[1] - .4, p[2] - 1.2, p[0] + 1.2, p[1] + .4, p[2] + 1.2]).forEach(function(/** @type {any} */ r) {
          if (p[1] < r.fl - .4 && !r.levels.some(function(/** @type {number} */ l) { return Math.abs(l - p[1]) < .4; }) || p[1] > r.b[4] - .5) return;
          // half a metre up a tall room is still its floor; a tread halfway is not a floor
          if (p[1] > r.fl + .4 && p[1] < r.fl + 1.2 && !r.levels.some(function(/** @type {number} */ l) { return Math.abs(l - p[1]) < .4; })) return;
          var a = areaOf(r, p[1]), e = offTo(a, p); if (e) { got = true; join(n, node(e, a)); }
        });
        // from the stair straight through a door (also a stair outside), and off it on ground level
        ways.forEach(function(d) { if (Math.abs(d.p[1] - p[1]) <= .35 && Math.hypot(d.p[0] - p[0], d.p[2] - p[2]) <= 2.5 && d.front.some(function(/** @type {any} */ f) { return !shut(ctx, solid, f, p); })) join(n, d); });
        if (!got && !exits && outdoors(ctx, solid, [p[0], p[1] + 1.2, p[2]])) outer.push(n);
      });
      yield;
    }
    // Which places outside are on the ground: that differs per building. Rooms
    // of a model that lie above or beside each other are one building. Its ground
    // is the storey at level 0 (and every lower door to outside, of a basement);
    // without such a storey the lowest rooms, or the ones above those when only
    // they have a door. Never a balcony: rather no exit. `unsure`: the user
    // should look at the exits.
    var unsure = false;
    if (!exits) {
      var up = rooms.map(function(_, i) { return i; }), top = function(/** @type {number} */ i) { while (up[i] !== i) i = up[i] = up[up[i]]; return i; }, sites = /** @type {any} */ ({});
      rooms.forEach(function(r, i) { roomNear([r.b[0] - .8, -Infinity, r.b[2] - .8, r.b[3] + .8, Infinity, r.b[5] + .8]).forEach(function(/** @type {any} */ o) { if (o.m === r.m) up[top(o.order)] = top(i); }); });
      rooms.forEach(function(r, i) {
        var h = top(i), o = sites[h] || (sites[h] = { ys: [], zero: null, out: [] }), z = storeysOf(ctx, r.m).find(function(/** @type {any} */ s) { return Math.abs(s.e) < .05; });
        o.ys.push(r.fl);
        if (z && Math.abs(r.fl - z.y) < .75) o.zero = z.y;
      });
      outer.forEach(function(n) {
        var r = n.r || roomNear(pad([n.p[0], -Infinity, n.p[2], n.p[0], Infinity, n.p[2]], 20)).map(function(/** @type {any} */ o) { return [o, Math.max(0, o.b[0] - n.p[0], n.p[0] - o.b[3]) + Math.max(0, o.b[2] - n.p[2], n.p[2] - o.b[5])]; }).sort(function(/** @type {any} */ a, /** @type {any} */ b) { return a[1] - b[1]; }).map(function(/** @type {any} */ o) { return o[0]; })[0];
        if (r) sites[top(r.order)].out.push(n);
      });
      Object.keys(sites).forEach(function(h) {
        var o = sites[h], ys = o.ys.sort(function(/** @type {number} */ a, /** @type {number} */ b) { return a - b; }), y = o.zero, lows = Infinity;
        o.out.forEach(function(/** @type {any} */ n) { lows = Math.min(lows, n.p[1]); });
        if (y == null) {
          y = ys[0];
          var next = ys.find(function(/** @type {number} */ v) { return v > y + 1.5; });
          if (lows > y + 1.2 && next != null && lows <= next + 1.2) { y = next; unsure = true; }
        }
        o.out.forEach(function(/** @type {any} */ n) { if (n.p[1] <= y + 1.2) { found.push(n); if (n.p[1] > lows + 1.5) unsure = true; } });
      });
    }
    rooms.forEach(function(r) { if (safe.has(r)) r.areas.forEach(function(/** @type {any} */ a) { a.n.forEach(function(/** @type {any} */ n) { found.push(n); }); a.safe = true; }); });
    yield;
    // the points a route bends around
    for (i = 0; i < rooms.length; i++) {
      rooms[i].areas.forEach(function(/** @type {any} */ a) { 
        var put = function(/** @type {number[]} */ p) { if (stand(a, p[0], p[1])) node([p[0], a.y, p[1]], a); };
        corners(a.segs, false).forEach(put);
        (a.floors || []).forEach(function(/** @type {any} */ g) { g.forEach(function(/** @type {number[]} */ e) { [.035, -.035].forEach(function(u) { put([e[0] + u, e[1] + u]); put([e[0] + u, e[1] - u]); }); }); });
      });
      if ((i & 63) === 63) yield;
    }
    // shortest way from everywhere to an exit
    function push(/** @type {any} */ n, /** @type {number} */ d) { var i = heap.length; while (i) { var p = (i - 1) >> 1; if (heap[p][1] <= d) break; heap[i] = heap[p]; i = p; } heap[i] = [n, d]; }
    function pop() { var t = heap[0], l = heap.pop(), i = 0, m = heap.length; if (m) { for (;;) { var j = 2 * i + 1; if (j >= m) break; if (j + 1 < m && heap[j + 1][1] < heap[j][1]) j++; if (heap[j][1] >= l[1]) break; heap[i] = heap[j]; i = j; } heap[i] = l; } return t[0]; }
    function reach(/** @type {any} */ o, /** @type {any} */ from, /** @type {number} */ d) { o.d = d; o.next = from; push(o, d); }
    found.forEach(function(n) { reach(n, null, 0); });
    for (i = 0; heap.length; i++) {
      var cur = pop(); if (cur.done) continue; cur.done = true;
      cur.link.forEach(function(/** @type {any} */ l) { if (!l[0].done && cur.d + l[1] < l[0].d) reach(l[0], cur, cur.d + l[1]); });
      if (cur.area) cur.area.n.forEach(function(/** @type {any} */ o) { if (o.done) return; var d = cur.d + Math.hypot(o.p[0] - cur.p[0], o.p[2] - cur.p[2]); if (d < o.d && see(cur.area, cur.p, o.p)) reach(o, cur, d); });
      if ((i & 63) === 63) yield;
    }
    return { rooms: new Set(rooms), all: all, open: plan.open, sum: plan.sum, see: see, stand: stand, unsure: unsure, exits: Array.from(new Set(found.map(function(n) { return n.it || n.area.r; }))).filter(function(/** @type {any} */ a, i, l) { // a frame and its leaf are one exit
      return isRoom(a) || !l.slice(0, i).some(function(/** @type {any} */ b) { return !isRoom(b) && Math.abs(a.b[0] + a.b[3] - b.b[0] - b.b[3]) + Math.abs(a.b[1] + a.b[4] - b.b[1] - b.b[4]) + Math.abs(a.b[2] + a.b[5] - b.b[2] - b.b[5]) < 1; });
    }) };
  }
  // From the worst spot of a room to the exit: {d, path: [[x, y, z]]}; d = null
  // when `part` m² of its floor has no way at all.
  /** @param {any} ctx @param {any} net @param {any} rm */
  function wayOut(ctx, net, rm) {
    var worst = /** @type {any} */ (null), lost = 0, size = 0, ends = /** @type {any[]} */ ([]); // size: of one sample
    rm.areas.forEach(function(/** @type {any} */ a) {
      if (a.safe) { worst = worst || { d: 0, p: null, n: null }; return; }
      var l = a.n.filter(function(/** @type {any} */ n) { return n.d < Infinity; }).sort(function(/** @type {any} */ p, /** @type {any} */ q) { return p.d - q.d; }), b = rm.b, s = Math.min(1.5, Math.max(.2, Math.sqrt((b[3] - b[0]) * (b[5] - b[2]) / 400)));
      function at(/** @type {number} */ x, /** @type {number} */ z) {
        if (!net.stand(a, x, z)) return null;
        var best = { d: Infinity, p: [x, a.y, z], n: /** @type {any} */ (null), a: a };
        for (var i = 0; i < l.length && l[i].d < best.d; i++) { var d = l[i].d + Math.hypot(l[i].p[0] - x, l[i].p[2] - z); if (d < best.d && net.see(a, best.p, l[i].p)) { best.d = d; best.n = l[i]; } }
        return best;
      }
      var far = /** @type {any} */ (null), take = function(/** @type {any} */ q) { if (q && q.n && (!far || q.d > far.d)) far = q; };
      for (var x = b[0] + s / 2; x < b[3]; x += s) for (var z = b[2] + s / 2; z < b[5]; z += s) { var q = at(x, z); if (!q) continue; size = Math.max(size, s * s); if (!q.n) lost += s * s; take(q); }
      corners(a.segs, true).forEach(function(p) { var q = at(p[0], p[1]); take(q); if (q && q.n) ends.push(q); });
      if (far) for (var h = s / 2; h > .04; h /= 2) { var c = far.p; for (var u = -1; u <= 1; u++) for (var v = -1; v <= 1; v++) if (u || v) take(at(c[0] + u * h, c[2] + v * h)); }
      if (far && (!worst || far.d > worst.d)) worst = far;
    });
    if (!worst || lost > Math.max(.5, 1.5 * size)) return { d: null, part: worst ? lost : 0, path: null };
    var path = worst.p ? [worst.p] : [];
    for (var n = worst.n; n; n = n.next) path.push(n.p);
    return { d: worst.d, path: path, from: worst, spots: function() { return ends.sort(function(/** @type {any} */ p, /** @type {any} */ q) { return q.d - p.d; }).slice(0, 8); } };
  }

  // ── Two separate ways out ────────────────────────────────────────
  // How far one walks from a spot before there are two ways: they use other
  // doors, openings and stairs, and in the same room they are 2 m apart. The
  // shortest way is one; the other is the way that shares least with it.
  var APART = 2;
  // What a way goes through at a point: a door, stair, opening or the exit.
  function gate(/** @type {any} */ n) { return n.it || (n.area ? (n.d === 0 && !n.next ? n.area.r : null) : n); }
  // the parts of a way that lie in a room: Map(area → [[x, z, x, z]])
  function along(/** @type {any[]} */ way) {
    var m = new Map();
    for (var i = 1; i < way.length; i++) {
      var a = way[i - 1], b = way[i];
      if (a.area && a.area === b.area) { if (!m.has(a.area)) m.set(a.area, []); m.get(a.area).push([a.p[0], a.p[2], b.p[0], b.p[2]]); }
    }
    return m;
  }
  function close(/** @type {number[][]|undefined} */ l, /** @type {number} */ x, /** @type {number} */ z) { return !!l && l.some(function(e) { return toSeg(x, z, e) < APART; }); }
  // Dead ends cannot be a second way: rooms and doors that hang on one door,
  // stripped until only loops and exits are left.
  function live(/** @type {any} */ net) {
    if (net.live) return net.live;
    var deg = new Map(), at = new Map(), v = function(/** @type {any} */ n) { return n.area || n; }, dead = new Set(), out = new Set(), todo = /** @type {any[]} */ ([]);
    net.all.forEach(function(/** @type {any} */ n) {
      var k = v(n); if (n.d === 0 && !n.next) out.add(k);
      if (!at.has(k)) { at.set(k, []); deg.set(k, 0); } at.get(k).push(n); deg.set(k, deg.get(k) + n.link.length);
    });
    var look = function(/** @type {any} */ k) { if (!dead.has(k) && !out.has(k) && deg.get(k) < 2) { dead.add(k); todo.push(k); } };
    at.forEach(function(_, k) { look(k); });
    while (todo.length) at.get(todo.pop()).forEach(function(/** @type {any} */ n) { n.link.forEach(function(/** @type {any} */ l) { var k = v(l[0]); deg.set(k, deg.get(k) - 1); look(k); }); });
    net.live = new Set(net.all.filter(function(/** @type {any} */ n) { return n.d < Infinity && !dead.has(v(n)) && (!n.area || !n.link.length || n.link.some(function(/** @type {any} */ l) { return !dead.has(v(l[0])); })); }));
    net.live.forEach(function(/** @type {any} */ n) { if (n.area) (n.area.live || (n.area.live = [])).push(n); });
    net.one = new Set(Array.from(out).map(function(k) { return k.segs ? k.r : k.it || k; })).size < 2;
    return net.live;
  }
  // the way out from a spot that shares least with `way`
  function other(/** @type {any} */ net, /** @type {any} */ start, /** @type {any[]} */ way) {
    var pts = along(way), gates = new Map(), best = new Map(), heap = /** @type {any[]} */ ([]);
    way.forEach(function(n, i) { var g = i ? gate(n) : null; if (g && !gates.has(g)) gates.set(g, 1e4 * i); });
    function put(/** @type {any} */ v) { var i = heap.length; while (i) { var p = (i - 1) >> 1; if (heap[p].f <= v.f) break; heap[i] = heap[p]; i = p; } heap[i] = v; }
    function pop() { var t = heap[0], l = heap.pop(), i = 0, m = heap.length; if (m) { for (;;) { var j = 2 * i + 1; if (j >= m) break; if (j + 1 < m && heap[j + 1].f < heap[j].f) j++; if (heap[j].f >= l.f) break; heap[i] = heap[j]; i = j; } heap[i] = l; } return t; }
    function to(/** @type {any} */ cur, /** @type {any} */ n, /** @type {number} */ len, /** @type {any} */ area) {
      if (!net.live.has(n)) return;
      var g = cur.g + len, l = area && pts.get(area), q = cur.n.p, was = best.get(n);
      if (was && was.g <= g) return;
      if (l) for (var k = 0, c = Math.min(40, Math.max(1, Math.ceil(len / .5))); k < c; k++) if (close(l, q[0] + (n.p[0] - q[0]) * (k + .5) / c, q[2] + (n.p[2] - q[2]) * (k + .5) / c)) g += 20 * len / c;
      var at = gate(n); if (at && at !== gate(cur.n)) g += gates.get(at) || 0;
      if (was && was.g <= g) return;
      if (area && !net.see(area, q, n.p)) return;
      var v = { n: n, g: g, f: g + n.d, by: cur }; best.set(n, v); put(v);
    }
    var cur = /** @type {any} */ ({ n: start, g: 0, by: null });
    for (;;) {
      if (cur.by && cur.n.d === 0 && !cur.n.next) { var out = []; for (; cur; cur = cur.by) out.unshift(cur.n); return out; }
      cur.n.link.forEach(function(/** @type {any} */ l) { to(cur, l[0], l[1], null); });
      if (cur.n.area) (cur.n.area.live || []).forEach(function(/** @type {any} */ o) { if (o !== cur.n) to(cur, o, Math.hypot(o.p[0] - cur.n.p[0], o.p[2] - cur.n.p[2]), cur.n.area); });
      do { if (!heap.length) return null; cur = pop(); } while (best.get(cur.n) !== cur);
    }
  }
  // metres of `a` until it has left `b` for good; Infinity = one exit
  function shares(/** @type {any[]} */ a, /** @type {any[]} */ b) {
    var pts = along(b), gates = new Set(b.slice(1).map(gate).filter(Boolean)), w = 0, last = 0;
    if (gates.has(gate(a[a.length - 1]))) return Infinity;
    for (var i = 1; i < a.length; i++) {
      var p = a[i - 1].p, q = a[i].p, l = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]), o = a[i].area && a[i].area === a[i - 1].area && pts.get(a[i].area);
      if (o) for (var c = Math.ceil(l / .2), k = c; k > 0; k--) if (close(o, p[0] + (q[0] - p[0]) * k / c, p[2] + (q[2] - p[2]) * k / c)) { last = w + l * k / c; break; }
      w += l;
      if (gates.has(gate(a[i]))) last = w;
    }
    return last;
  }
  // {d: metres with only one way (Infinity: there is no second), a, b: the two ways}
  /** @param {any} net @param {any} from @param {number} max */
  function twoWays(net, from, max) {
    var ok = live(net), start = /** @type {any} */ ({ p: from.p, area: from.a, link: [], d: from.d, next: from.n }), pre = /** @type {number[][]} */ ([]), w = 0, memo = net.memo || (net.memo = new Map()), n = start;
    // through a dead end there is one way: go on from where that ends
    if (n.next && !ok.has(n.next)) while (n.next && !(ok.has(n) || (n.area && n !== start && n.area !== from.a && ok.has(n.next)))) { pre.push(n.p); w += n.d - n.next.d; n = n.next; }
    var best = memo.get(n);
    if (!best || (!best.full && w + best.d > max)) {
      var one = []; for (var x = n; x; x = x.next) one.push(x);
      best = { d: Infinity, a: one, b: null };
      // the shortest way can stand in the way of a good pair: then look again from the other one
      for (var k = 0, a = one; k < 3 && w + best.d > max; k++) {
        var b = n.next && !net.one ? other(net, n, a) : null; if (!b) break;
        var d = shares(a, b); if (d < best.d || !best.b) best = { d: d, a: a, b: b };
        a = b;
      }
      best.full = w + best.d > max;
      if (n !== start) memo.set(n, best);
    }
    var pts = function(/** @type {any[]|null} */ l) { return l && pre.concat(l.map(function(q) { return q.p; })); };
    return { d: w + best.d, a: pts(best.a), b: pts(best.b) };
  }

  // ── Fire compartments ────────────────────────────────────────────
  // A fire rating as people write it, in minutes: EI 60, REI120, EI2 30-S200, 1.5 h.
  /** @param {any} v @returns {number|null} */
  function minutes(v) {
    var s = String(v == null ? '' : v).replace(',', '.'), h = /(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hours?)\b/i.exec(s);
    if (h) return +h[1] * 60;
    var l = (s.match(/\d+(?:\.\d+)?/g) || []).map(Number).filter(function(n) { return n >= 10; });
    return l.length ? l[0] : /\d/.test(s) && !/[a-z]/i.test(s.replace(/min\w*/i, '')) ? num(s.replace(/[^\d.]/g, '')) : null;
  }
  // What stands between every two rooms next to or above each other:
  // [{a, b, it: element (null = open), min: minutes|null}], one per element and pair.
  /** @param {any} ctx @param {any} plan @param {string} key property with the rating */
  function* between(ctx, plan, key) {
    var stands = index(ctx.items.filter(function(/** @type {any} */ it) { return it.b && /^ifc(wall|curtainwall|door|window|plate|member|column|slab|roof|covering|buildingelementproxy)$/i.test(typeOf(it.el.props)); })), out = new Map(), rate = new Map(), ids = new Map();
    function id(/** @type {any} */ o) { if (!ids.has(o)) ids.set(o, ids.size); return ids.get(o); }
    function rating(/** @type {any} */ o) { if (!rate.has(o)) rate.set(o, minutes(value(ctx, o, key))); return rate.get(o); }
    function inRoom(/** @type {number[]} */ p, /** @type {any} */ not) { return plan.near([p[0], p[1], p[2], p[0], p[1], p[2]]).filter(function(/** @type {any} */ r) { return r !== not && contains(ctx, r, p); }).sort(function(/** @type {any} */ a, /** @type {any} */ b) { return (a.b[3] - a.b[0]) * (a.b[5] - a.b[2]) - (b.b[3] - b.b[0]) * (b.b[5] - b.b[2]); })[0]; }
    // from p in room a in direction d: the first other room and what is in between
    function probe(/** @type {any} */ a, /** @type {number[]} */ p, /** @type {number[]} */ d, /** @type {number} */ max) {
      for (var s = .1; s <= max; s += .1) {
        var q = [p[0] + d[0] * s, p[1] + d[1] * s, p[2] + d[2] * s], b = inRoom(q, a);
        if (!b) continue;
        s += .1;
        var box = [0, 1, 2].map(function(k) { return Math.min(p[k], p[k] + d[k] * s); }).concat([0, 1, 2].map(function(k) { return Math.max(p[k], p[k] + d[k] * s); }));
        var hit = stands(box).filter(function(/** @type {any} */ o) { return meets(ctx, function() { return [o]; }, p, d, s); }), leaf = hit.filter(function(/** @type {any} */ o) { return /door|window/i.test(typeOf(o.el.props)); });
        // a door drawn open still closes its opening; a wall that is not cut does not make up for the door in it
        if (!hit.length && !d[1]) leaf = stands(pad(box, .5)).filter(function(/** @type {any} */ o) { return /^ifcdoor$/i.test(typeOf(o.el.props)) && o.b[1] < p[1] && o.b[4] > p[1]; });
        // straight down a door top is not the floor
        if (d[1]) { if (leaf.length < hit.length) hit = hit.filter(function(/** @type {any} */ o) { return leaf.indexOf(o) < 0; }); } else if (leaf.length) hit = leaf;
        var top = hit.sort(function(/** @type {any} */ x, /** @type {any} */ y) { return (rating(y) || 0) - (rating(x) || 0) || (/wall|slab|roof/i.test(typeOf(y.el.props)) ? 1 : 0) - (/wall|slab|roof/i.test(typeOf(x.el.props)) ? 1 : 0); })[0] || null;
        var two = id(a) < id(b) ? [a, b] : [b, a], k = id(two[0]) + ',' + id(two[1]) + ',' + (top ? id(top) : '');
        if (!out.has(k)) out.set(k, { a: two[0], b: two[1], it: top, min: top && rating(top) });
        return;
      }
    }
    for (var i = 0; i < plan.rooms.length; i++) {
      var A = plan.rooms[i], y = A.fl + Math.min(1, (A.b[4] - A.fl) / 2), segs = A.areas[0].segs;
      segs.forEach(function(/** @type {number[]} */ e) {
        var L = Math.hypot(e[2] - e[0], e[3] - e[1]), n = Math.max(1, Math.round(L / .5)), vx = (e[2] - e[0]) / L, vz = (e[3] - e[1]) / L;
        if (L < .1) return;
        for (var k = 0; k < n; k++) {
          var x = e[0] + vx * L * (k + .5) / n, z = e[1] + vz * L * (k + .5) / n, si = inside(segs, x - vz * .05, z + vx * .05) ? 1 : inside(segs, x + vz * .05, z - vx * .05) ? -1 : 0;
          if (si) probe(A, [x - vz * .05 * si, y, z + vx * .05 * si], [vz * si, 0, -vx * si], 1.2);
        }
      });
      var g = Math.max(.6, Math.sqrt((A.b[3] - A.b[0]) * (A.b[5] - A.b[2]) / 100));
      for (var x = A.b[0] + g / 2; x < A.b[3]; x += g) for (var z = A.b[2] + g / 2; z < A.b[5]; z += g) if (inside(segs, x, z)) probe(A, [x, A.fl + .1, z], [0, -1, 0], 1.6);
      if ((i & 7) === 7) yield;
    }
    return Array.from(out.values());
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

  // Every room that can be judged, with its longest way out.
  /** @param {any} ctx @param {any} r @param {any[]} on @param {any} add @param {(it:any, way:any, net:any)=>void} judge */
  function* fromRooms(ctx, r, on, add, judge) {
    var key = JSON.stringify([r.to && r.to.length ? r.to : 0, +r.width || 0]), nets = ctx.nets || (ctx.nets = {}), net = nets[key] || (nets[key] = yield* escape(ctx, r.to && r.to.length ? select(ctx, r.to) : null, +r.width || 0));
    ctx.exits = net.exits; ctx.unsure = net.unsure;
    if (!net.exits.length) return;
    for (var i = 0; i < on.length; i++) {
      var it = on[i]; if (!isRoom(it) || net.open.has(it) || (it.twin && on.indexOf(it.twin) >= 0)) continue;
      if (it.twin) it = it.twin;
      if (it.partly) ctx.skip.add(it);
      if (!net.rooms.has(it)) { ctx.skip.add(it); continue; }
      var w = wayOut(ctx, net, it);
      if (w.d == null) add('noexit', it, { val: w.part || undefined, lim: +r.max, kind: 'a', sev: 'critical' });
      else judge(it, w, net);
      yield;
    }
  }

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
    // the longest walk from a room to an exit (on = rooms)
    escape: function*(ctx, r, on, add) {
      var max = +r.max;
      yield* fromRooms(ctx, r, on, add, function(it, w) { if (w.d > max + 1e-6) add('toofar', it, { val: w.d, lim: max, path: w.path, sev: byShare((w.d - max) / max) }); });
    },
    // how far one walks from a room before there are two separate ways out
    twoways: function*(ctx, r, on, add) {
      var max = +r.max;
      yield* fromRooms(ctx, r, on, add, function(it, w, net) {
        if (!w.path.length) return;
        // the far corners count too: near one of two doors both can be on one side
        var most = twoWays(net, w.from, max);
        if (most.d <= max) w.spots().some(function(/** @type {any} */ p) { var t = twoWays(net, p, max); if (t.d > most.d) most = t; return most.d === Infinity; });
        if (most.d === Infinity) add('oneway', it, { lim: max, path: most.a, sev: 'critical' });
        else if (most.d > max + 1e-6) add('alone', it, { val: most.d, lim: max, path: most.a, path2: most.b, sev: byShare((most.d - max) / max) });
      });
    },
    // fire compartments: not too large, and fire-rated all around (on = rooms).
    // key = the property that names the compartment; empty = what the rated
    // walls, doors and floors themselves enclose.
    compartments: function*(ctx, r, on, add) {
      var plan = yield* plans(ctx, new Set()), min = +r.min || 0, max = +r.max || 0, rated = r.key2 || 'FireRating', want = new Set(on), name = new Map();
      on.forEach(function(it) { if (isRoom(it) && !plan.open.has(it) && !plan.sum.has(it) && !it.twin && plan.rooms.indexOf(it) < 0) ctx.skip.add(it); });
      plan.rooms = plan.rooms.filter(function(/** @type {any} */ it) { return want.has(it); });
      var walls = min ? yield* between(ctx, plan, rated) : [], groups = new Map();
      if (r.key) plan.rooms.forEach(function(/** @type {any} */ it) { var v = str(value(ctx, it, r.key)); if (v != null) name.set(it, v); });
      else if (walls.some(function(/** @type {any} */ w) { return w.min >= min; })) {
        var up = new Map(plan.rooms.map(function(/** @type {any} */ it) { return [it, it]; })), top = function(/** @type {any} */ x) { while (up.get(x) !== x) x = up.get(x); return x; };
        walls.forEach(function(/** @type {any} */ w) { if (!(w.min >= min)) up.set(top(w.a), top(w.b)); });
        plan.rooms.forEach(function(/** @type {any} */ it) { name.set(it, top(it)); });
      }
      name.forEach(function(v, it) { var g = groups.get(v); if (!g) groups.set(v, g = { rooms: [], area: 0 }); g.rooms.push(it); g.area += value(ctx, it, '#area') || areaIn(it.areas[0].segs); });
      var list = Array.from(groups.entries()).sort(function(a, b) { return b[1].area - a[1].area; });
      ctx.groups = list.map(function(g, i) { return { name: r.key ? g[0] : String(i + 1), area: g[1].area, rooms: g[1].rooms }; });
      if (!list.length) return; // nothing names or encloses a compartment, so nothing was judged
      if (r.key) plan.rooms.forEach(function(/** @type {any} */ it) { if (!name.has(it)) add('nozone', it, {}); });
      if (max) ctx.groups.forEach(function(/** @type {any} */ g) { if (g.area > max + 1e-6) add('toobig', g.rooms, { val: g.area, lim: max, kind: 'a', text: g.name, id: r.key ? g.name : undefined, sev: byShare((g.area - max) / max) }); });
      if (r.key) {
        var weak = new Map();
        walls.forEach(function(/** @type {any} */ w) {
          var x = name.get(w.a), y = name.get(w.b);
          if (x == null || y == null || x === y || w.min >= min) return;
          if (!w.it) add('openfire', w.a, { other: w.b, text: x + ' / ' + y, sev: 'critical' });
          else if (!weak.has(w.it)) weak.set(w.it, [w.min, x + ' / ' + y]);
        });
        weak.forEach(function(w, it) { add('weak', it, { val: w[0], lim: min, unit: 'min', text: w[1], sev: w[0] == null ? 'major' : 'critical' }); });
      }
    },
    // the element stands within the heights of the storey it is on
    storey: function*(ctx, r, on, add) {
      var tol = r.tol == null ? .5 : +r.tol;
      for (var i = 0; i < on.length; i++) {
        var it = on[i], name = str((it.el.props || {}).storey);
        if (!name) { add('nostorey', it, {}); continue; }
        if (!it.b) { ctx.skip.add(it); continue; }
        var st = storeysOf(ctx, it.m), k = st.findIndex(function(/** @type {any} */ s) { return s.name === name; });
        if (k < 0) continue;
        var y = st[k].y, next = Infinity;
        for (var n = k + 1; n < st.length; n++) if (st[n].y > st[k].y + .5) { next = st[n].y; break; }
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
    if (/^(escape|twoways)$/.test(r.kind) && !(+r.max > 0)) return 'number';
    if (r.kind === 'compartments' && !(+r.min > 0) && !(r.key && +r.max > 0)) return 'number';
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
    var moved = function(/** @type {number[][]|undefined} */ l) { return l ? l.map(function(p) { return [p[0] + ctx.origin[0], p[1] + ctx.origin[1], p[2] + ctx.origin[2]]; }) : undefined; }, ref = function(/** @type {any} */ it) { return { expressId: it.el.expressId, modelId: it.m.id }; };
    var out = { at: Date.now(), set: set.id, results: /** @type {any[]} */ ([]), rules: /** @type {any} */ ({}), cancelled: false }, t = now();
    for (var i = 0; i < rules.length; i++) {
      var r = rules[i], bad = new Set(), seen = /** @type {any} */ ({}), rec = out.rules[r.id] = /** @type {any} */ ({ checked: 0, found: 0, problem: problem(r), error: null, skipped: 0, other: null });
      if (opt.onProgress) opt.onProgress(i, rules.length, r.name);
      if (r.cross && ctx.models.length < 2) rec.problem = 'models';
      if (rec.problem) continue;
      var on = select(ctx, r.on && r.on.length ? r.on : /^(holds|program|escape|twoways|compartments)$/.test(r.kind) ? [{ type: 'IfcSpace' }] : r.on), gate = r.after && r.after.rule && outcome[r.after.rule];
      if (r.after && r.after.rule) on = on.filter(function(/** @type {any} */ it) { return gate && gate.on.has(it) && gate.bad.has(it) === (r.after.which === 'bad'); });
      rec.checked = on.length;
      if (r.to && r.to.length) rec.other = select(ctx, r.to).length;
      ctx.skip.clear();
      ctx.groups = null;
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
          val: x.val === undefined ? null : x.val, lim: x.lim === undefined ? null : x.lim, kind: x.kind || (/^(gap|reach|front|escape|twoways)$/.test(r.kind) || cat === 'above' || cat === 'below' ? 'l' : r.key ? keyKind(ctx, r.key) : null), unit: x.unit || '', text: x.text || '', path: moved(x.path), path2: moved(x.path2),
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
      if (/^(escape|twoways)$/.test(r.kind) && !rec.error) { rec.other = ctx.exits.length; rec.unsure = ctx.unsure; rec.exits = ctx.exits.map(ref); } // 0 = no exit found, so nothing was judged
      if (r.kind === 'compartments' && !rec.error) { rec.groups = (ctx.groups || []).map(function(/** @type {any} */ g) { return { name: g.name, area: g.area, refs: g.rooms.map(ref) }; }); rec.other = rec.groups.length; }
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
        { id: 'escape', name: _i18n('check.set.escape', 'Escape routes'), rules: [
          { id: 'walk', name: _i18n('check.rule.walk', 'Outside within a 30 m walk'), kind: 'escape', on: add('IfcSpace'), max: 30 }] },
        { id: 'fire', name: _i18n('check.set.fire', 'Fire safety'), rules: [
          { id: 'two', name: _i18n('check.rule.two', 'Two separate ways out, after at most 15 m'), kind: 'twoways', on: add('IfcSpace'), max: 15 },
          { id: 'parts', name: _i18n('check.rule.parts', 'Fire compartments: at most 1,000 m², 60 minutes around them'), kind: 'compartments', on: add('IfcSpace'), max: 1000, min: 60 }] },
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
    context: context, select: select, value: value, keyKind: keyKind, same: same, escape: escape, wayOut: wayOut, twoWays: twoWays, minutes: minutes, treads: treads, num: num, inFilter: inFilter, classOf: classOf, measure: measure,
    run: run, problem: problem, kinds: Object.keys(KINDS), severities: SEV, status: status, compare: compare,
    takeoff: takeoff, xlsx: xlsx, fillTemplate: fillTemplate, pasted: pasted, colName: colName
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  root._ccChecks = api;
  if (typeof root._ccRegisterAddon === 'function') root._ccRegisterAddon({ id: 'checks', alwaysOn: true, name: 'Model check', description: 'Rule sets, classes and quantity takeoff.' });
}(typeof window !== 'undefined' ? window : globalThis));
