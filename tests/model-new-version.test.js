// Which loaded model a new file is a version of (_ccFindModelVersionOf).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const from = html.indexOf('  function _ccFindModelByName(');
const src = html.slice(from, html.indexOf('  function _ccToastNewVersion(', from));
const find = new Function(src + '; return _ccFindModelVersionOf;')();

const el = (id, x, type = 'IfcWall') => ({ props: { globalId: id, ifcType: type }, box: { min: { x, y: 0, z: 0 }, max: { x: x + 1, y: 1, z: 1 } } });
const els = (n, pre = 'g', dx = 0) => Array.from({ length: n }, (_, i) => el(pre + i, i + dx));
const fire = { id: 1, name: 'ZBP_BWK_PDR_Brandscheidingen', elements: els(40) };
const arch = { id: 2, name: 'ZBP_BWK_PDR_bouwkundig_thom', elements: els(100, 'a', 1000) };
const models = [arch, fire];

test('capitals, separators and a (1) suffix do not make another model', () => {
  for (const n of ['ZBP_BWK_PDR_brandscheidingen', 'zbp-bwk-pdr brandscheidingen', 'ZBP_BWK_PDR_Brandscheidingen (1)'])
    assert.equal(find(n, els(3, 'new', 5000), models), fire, n);
});
test('an exact name wins over a look-alike', () => {
  const lower = { id: 3, name: 'zbp_bwk_pdr_brandscheidingen', elements: [] };
  assert.equal(find('zbp_bwk_pdr_brandscheidingen', [], [fire, lower]), lower);
});
test('a renamed file with the same elements is a version, by GlobalId or by geometry', () => {
  assert.equal(find('something else', els(40, 'g', 5), models), fire, 'same GlobalIds, shifted a little');
  assert.equal(find('something else', els(40, 'renewed'), models), fire, 'same boxes, renewed GlobalIds');
});
test('an extract or another model stays a model of its own', () => {
  assert.equal(find('only storey 1', arch.elements.slice(0, 30), models), null, 'extract of a loaded model');
  assert.equal(find('installations', els(90, 'm', 1000.5), models), null, 'other elements in the same place');
  assert.equal(find('Building B', els(40, 'g', 9000), models), null, 'a copy of the building next door: replacing would lose the first');
  assert.equal(find('empty', [], models), null);
});
test('files picked together never replace each other by content', () => {
  assert.equal(find('something else', els(40), models, new Set([1])), null);
  assert.equal(find('zbp bwk pdr brandscheidingen', els(40), models, new Set([1])), fire, 'the same name still is');
});
test('no load path asks or warns about duplicates any more', () => {
  assert.doesNotMatch(html, /_checkModelOverlap|Duplicate model load cancelled/);
});
