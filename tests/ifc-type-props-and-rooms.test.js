'use strict';
// Read with the real web-ifc: properties the element's type states, what a
// property measures, enumerated values, and rooms given as outline + box
// (docs/INTERNALS.md §21.18, §21.68).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const fn = (name) => { const at = html.indexOf('  function ' + name + '('); return html.slice(at, html.indexOf('\n  }\n', at) + 4); };

const file = (schema) => `ISO-10303-21;
HEADER;
FILE_DESCRIPTION((''),'2;1');
FILE_NAME('t','2020-01-01T00:00:00',(''),(''),'','','');
FILE_SCHEMA(('${schema}'));
ENDSEC;
DATA;
#1=IFCCARTESIANPOINT((0.,0.,0.));
#2=IFCAXIS2PLACEMENT3D(#1,$,$);
#3=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-5,#2,$);
#4=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);
#5=IFCUNITASSIGNMENT((#4));
#6=IFCPROJECT('P',$,'p',$,$,$,$,(#3),#5);
#7=IFCLOCALPLACEMENT($,#2);
#10=IFCDOOR('D1',$,'one',$,$,$,$,$,900.,2100.${schema === 'IFC4' ? ',$,$,$' : ''});
#11=IFCDOOR('D2',$,'two',$,$,$,$,$,900.,2100.${schema === 'IFC4' ? ',$,$,$' : ''});
#20=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('EI30'),$);
#21=IFCPROPERTYSINGLEVALUE('ClearWidth',$,IFCPOSITIVELENGTHMEASURE(850.),$);
#22=IFCPROPERTYENUMERATEDVALUE('Status',$,(IFCLABEL('New')),$);
#23=IFCPROPERTYSET('S1',$,'Pset_DoorCommon',$,(#20,#21,#22));
#24=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('EI60'),$);
#25=IFCPROPERTYSET('S2',$,'Pset_DoorCommon',$,(#24));
#26=IFCRELDEFINESBYPROPERTIES('R1',$,$,$,(#11),#25);
#27=${schema === 'IFC4' ? "IFCDOORTYPE('T',$,'type',$,$,(#23),$,$,$,.DOOR.,.SINGLE_SWING_LEFT.,$,$)" : "IFCDOORSTYLE('T',$,'type',$,$,(#23),$,$,.SINGLE_SWING_LEFT.,.WOOD.,.F.,.F.)"};
#28=IFCRELDEFINESBYTYPE('R2',$,$,$,(#10,#11),#27);
#30=IFCCARTESIANPOINT((0.,0.));
#31=IFCCARTESIANPOINT((4000.,0.));
#32=IFCCARTESIANPOINT((4000.,3000.));
#33=IFCCARTESIANPOINT((0.,3000.));
#34=IFCPOLYLINE((#30,#31,#32,#33,#30));
#35=IFCGEOMETRICCURVESET((#34));
#36=IFCSHAPEREPRESENTATION(#3,'FootPrint','GeometricCurveSet',(#35));
#37=IFCCARTESIANPOINT((0.,0.,100.));
#38=IFCBOUNDINGBOX(#37,4000.,3000.,2600.);
#39=IFCSHAPEREPRESENTATION(#3,'Box','BoundingBox',(#38));
#40=IFCPRODUCTDEFINITIONSHAPE($,$,(#36,#39));
#41=IFCSPACE('R',$,'0.01',$,$,#7,#40,'hall',.ELEMENT.,.INTERNAL.,$);
ENDSEC;
END-ISO-10303-21;
`;

for (const schema of ['IFC2X3', 'IFC4']) test(schema + ': type properties, measures and outline rooms', async () => {
  const dir = path.dirname(require.resolve('web-ifc')), W = require(path.join(dir, 'web-ifc-api-node.js')), api = new W.IfcAPI();
  api.SetWasmPath(dir + path.sep, true); await api.Init();
  const m = api.OpenModel(new TextEncoder().encode(file(schema)));
  assert.equal(new Function(fn('ccNormalizeIfcStyles') + '; return ccNormalizeIfcStyles;')()(api, m).rooms, 1);
  const map = new Function('IFC', 'safeStr', fn('buildPropertyMap') + '; return buildPropertyMap;')(W, (v) => (v == null ? '' : String(v.value != null ? v.value : v)))(api, m);
  assert.deepEqual(map[10].psets.Pset_DoorCommon, { FireRating: 'EI30', ClearWidth: 850, Status: 'New' }, 'from the type');
  assert.deepEqual(map[11].psets.Pset_DoorCommon, { FireRating: 'EI60', ClearWidth: 850, Status: 'New' }, 'the element itself wins');
  assert.deepEqual(map._k, { 'Pset_DoorCommon.ClearWidth': 'l' });
  let box = null;
  api.StreamMeshes(m, [41], (e) => {
    const g = e.geometries.get(0), d = api.GetGeometry(m, g.geometryExpressID), v = api.GetVertexArray(d.GetVertexData(), d.GetVertexDataSize()), t = g.flatTransformation;
    box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let i = 0; i < v.length; i += 6) for (let k = 0; k < 3; k++) { const x = t[k] * v[i] + t[4 + k] * v[i + 1] + t[8 + k] * v[i + 2] + t[12 + k]; box[k] = Math.min(box[k], x); box[k + 3] = Math.max(box[k + 3], x); }
  });
  assert.deepEqual(box.map((x) => +x.toFixed(4) + 0), [0, .1, -3, 4, 2.7, 0]);
});
