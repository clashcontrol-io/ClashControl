// Colours and transparency as the model states them (docs/INTERNALS.md §21.68):
// ccNormalizeIfcStyles covers the style routes web-ifc does not read, and
// _ccPartLook must not overrule a stated colour or transparency.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
function fn(name) {
  const at = html.indexOf('\n  function ' + name + '(');
  assert.ok(at > 0, name + ' not found');
  return html.slice(at, html.indexOf('\n  }\n', at) + 4);
}

function ifc(schema) {
  const v4 = schema === 'IFC4', L = [];
  let id = 0;
  const A = (s) => { id++; L.push('#' + id + '=' + s + ';'); return '#' + id; };
  const g = () => "'" + String(id + 1e6).padEnd(22, 'a') + "'", t = v4 ? ',$' : '';
  const o = A('IFCCARTESIANPOINT((0.,0.,0.))'), ax = A(`IFCAXIS2PLACEMENT3D(${o},$,$)`);
  const pe = A("IFCPERSON($,'x',$,$,$,$,$,$)"), og = A("IFCORGANIZATION($,'x',$,$,$)"), po = A(`IFCPERSONANDORGANIZATION(${pe},${og},$)`);
  const app = A(`IFCAPPLICATION(${og},'1','x','x')`), oh = A(`IFCOWNERHISTORY(${po},${app},$,.ADDED.,$,$,$,0)`);
  const metre = A('IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.)'), ua = A(`IFCUNITASSIGNMENT((${metre}))`);
  const ctx = A(`IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-5,${ax},$)`), pl = A(`IFCLOCALPLACEMENT($,${ax})`);
  A(`IFCPROJECT(${g()},${oh},'p',$,$,$,$,(${ctx}),${ua})`);

  const rgb = (c) => A(`IFCCOLOURRGB($,${c.map((v) => v.toFixed(2)).join()})`);
  const surface = (part) => A(`IFCSURFACESTYLE('s',.BOTH.,(${part}))`);
  const style = (c, tr = 0) => { const k = rgb(c); return surface(A(`IFCSURFACESTYLERENDERING(${k},${tr.toFixed(2)},$,$,$,$,$,$,.NOTDEFINED.)`)); };
  const styled = (item, list) => { const s = v4 ? list.join() : A(`IFCPRESENTATIONSTYLEASSIGNMENT((${list}))`); return A(`IFCSTYLEDITEM(${item || '$'},(${s}),$)`); };
  const box = () => {
    const c = A('IFCCARTESIANPOINT((0.,0.))'), p = A(`IFCAXIS2PLACEMENT2D(${c},$)`), r = A(`IFCRECTANGLEPROFILEDEF(.AREA.,$,${p},1.,1.)`), z = A('IFCDIRECTION((0.,0.,1.))');
    return A(`IFCEXTRUDEDAREASOLID(${r},${ax},${z},1.)`);
  };
  const wall = (name, item, type = 'SweptSolid') => {
    const rep = A(`IFCSHAPEREPRESENTATION(${ctx},'Body','${type}',(${item}))`), pd = A(`IFCPRODUCTDEFINITIONSHAPE($,$,(${rep}))`);
    return A(`IFCWALL(${g()},${oh},'${name}',$,$,${pl},${pd},$${t})`);
  };
  const mat = (c, tr) => {
    const m = A(v4 ? "IFCMATERIAL('m',$,$)" : "IFCMATERIAL('m')"), si = styled(null, [style(c, tr)]);
    const sr = A(`IFCSTYLEDREPRESENTATION(${ctx},'Style','Material',(${si}))`);
    A(`IFCMATERIALDEFINITIONREPRESENTATION($,$,(${sr}),${m})`);
    return m;
  };
  const assoc = (e, m) => A(`IFCRELASSOCIATESMATERIAL(${g()},${oh},$,$,(${e}),${m})`);
  const typed = (e) => { const T = A(`IFCWALLTYPE(${g()},${oh},'T',$,$,$,$,$,$,.STANDARD.)`); A(`IFCRELDEFINESBYTYPE(${g()},${oh},$,$,(${e}),${T})`); return T; };

  let b = box(), e;
  styled(b, [style([1, 0, 0], 0.5)]);
  wall('direct', b);
  e = wall('type material', box());
  assoc(typed(e), mat([0.2, 0.4, 0.6], 0.7));
  e = wall('own beats type', box());
  assoc(e, mat([0.9, 0.1, 0.1]));
  assoc(typed(e), mat([0.1, 0.1, 0.9]));
  b = box();
  const black = rgb([0, 0, 0]);
  styled(b, [A(`IFCCURVESTYLE('c',$,$,${black}${t})`), style([0.9, 0.3, 0.6])]);
  wall('curve + surface', b);
  b = box();
  wall('layer style', b);
  const ls = style([0.6, 0.3, 0.3]);
  A(`IFCPRESENTATIONLAYERWITHSTYLE('L',$,(${b}),$,.T.,.F.,.F.,(${ls}))`);
  if (v4) {
    b = box();
    const cyan = rgb([0, 1, 1]);
    styled(b, [surface(A(`IFCSURFACESTYLESHADING(${cyan},0.6)`))]);
    wall('shading transparency', b);
    const pts = A('IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(1.,0.,0.),(0.,1.,0.),(0.,0.,1.)))');
    b = A(`IFCTRIANGULATEDFACESET(${pts},$,.T.,((1,3,2),(1,2,4),(2,3,4),(1,4,3)),$)`);
    const list = A('IFCCOLOURRGBLIST(((1.,0.2,0.2),(0.2,0.2,1.)))');
    A(`IFCINDEXEDCOLOURMAP(${b},0.4,${list},(2,1,2,2))`);
    wall('colour map', b, 'Tessellation');
  }
  return ['ISO-10303-21;', 'HEADER;', "FILE_DESCRIPTION((''),'2;1');", "FILE_NAME('t','2020-01-01T00:00:00',(''),(''),'','','');",
    `FILE_SCHEMA(('${schema}'));`, 'ENDSEC;', 'DATA;', ...L, 'ENDSEC;', 'END-ISO-10303-21;', ''].join('\n');
}

const EXPECT = {
  direct: '1,0,0,0.5',
  'type material': '0.2,0.4,0.6,0.3',
  'own beats type': '0.9,0.1,0.1,1',
  'curve + surface': '0.9,0.3,0.6,1',
  'layer style': '0.6,0.3,0.3,1',
  'shading transparency': '0,1,1,0.4',
  'colour map': '0.2,0.2,1,0.4',
};

for (const schema of ['IFC2X3', 'IFC4']) {
  test(`${schema}: every surface-style route reaches the geometry colour`, async () => {
    const dir = path.dirname(require.resolve('web-ifc'));
    const W = require(path.join(dir, 'web-ifc-api-node.js'));
    const api = new W.IfcAPI();
    api.SetWasmPath(dir + path.sep, true);
    await api.Init();
    const m = api.OpenModel(new TextEncoder().encode(ifc(schema)), { USE_FAST_BOOLS: true });
    new Function(fn('ccNormalizeIfcStyles') + '; return ccNormalizeIfcStyles;')()(api, m);
    const got = {};
    api.StreamAllMeshes(m, (e) => {
      const c = e.geometries.get(0).color;
      got[api.GetLine(m, e.expressID).Name.value] = [c.x, c.y, c.z, c.w].map((v) => +v.toFixed(2)).join();
    });
    const want = Object.fromEntries(Object.entries(EXPECT).filter(([k]) => schema === 'IFC4' || !/shading|colour map/.test(k)));
    assert.deepEqual(got, want);
  });
}

test('the loaders normalise styles before reading any geometry', () => {
  const opens = html.split('api.OpenModel(new Uint8Array(').length - 1;
  assert.equal(opens, 3);
  for (const part of html.split('api.OpenModel(new Uint8Array(').slice(1)) {
    const at = part.indexOf('ccNormalizeIfcStyles(api, modelID);');
    assert.ok(at > 0 && at < 500 && !/Get|Stream|extract/.test(part.slice(0, at)), 'called right after the model opens');
  }
  assert.match(html, /'var ccNormalizeIfcStyles=' \+ ccNormalizeIfcStyles\.toString\(\)/);
});

test('render styles keep what the model states', () => {
  const at = html.indexOf('  var _CC_GLASS_RE');
  const end = html.indexOf('\n  }\n', html.indexOf('function _ccPartLook')) + 4;
  const look = new Function(html.slice(at, end) + '; return _ccPartLook;')();
  const m = (r, g, b, a = 1) => ({ color: { r, g, b }, opacity: a, transparent: a < 0.99 });
  for (const type of ['IfcWall', 'IfcSlab', 'IfcRailing', 'IfcCurtainWall', 'IfcPlate', 'IfcWindow', 'IfcDoor', 'IfcBuildingElementProxy'])
    assert.equal(look(m(0.2, 0.5, 0.9, 0.4), type, 'Concrete').opacity, 0.4, type + ': stated transparency');
  assert.equal(look(m(0.4, 0.2, 0.1), 'IfcWindow', 'Glass').opacity, 1, 'a coloured opaque window part stays opaque');
  assert.equal(look(m(1, 1, 1), 'IfcWindow', '', true).opacity, 1, 'a white frame next to a stated pane stays opaque');
  assert.deepEqual(look(m(1, 1, 1), 'IfcWindow', ''), { opacity: 0.25, guessed: true }, 'a window without any style still reads as glass');
  assert.equal(look(m(1, 1, 1), 'IfcWall', 'Glass').opacity, 1, 'names never make a wall see-through');
  assert.equal(look(m(0.6, 0.8, 1, 0.25), 'IfcMember', 'Glass').opacity, 1, 'a mullion with the curtain wall glass material stays solid');
});
