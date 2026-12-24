# docs/INTERNALS.md — Architecture & Code Reference

This document replaces the inline comments that were stripped from `index.html`. Each section corresponds to a `// ── Section Name ──` header in the code. Use Ctrl+F in `index.html` to find the matching header.

---

## 1. Boot & Initialization

**Code section:** `// See docs/INTERNALS.md` (top of `<script>`)

The app boots in `window.onload → startApp()`. Before anything runs, CDN dependencies are verified (React, Three.js, htm, JSZip). If any are missing, boot fails with an error message.

Key globals created at startup:
- `html` — htm tagged template bound to `React.createElement`
- `CC_VERSION` — auto-updated by the pre-commit hook (`scripts/bump-version.sh`)
- `_gcEvent()` — GoatCounter analytics (no-op if not configured)
- `uid()` / `guid()` — random ID generators

## 2. Constants & Chat Text

**Code section:** `// ── Constants ──` and `// ── Chat text renderer ──`

- `DISC` — discipline definitions (structural, MEP, architectural, civil, other) with colors
- `STAT` — clash/issue status labels and badge colors
- `renderChatText()` — sanitizes Gemma markdown output (strips `###`, converts `**bold**` to `<strong>`, normalizes bullets). Gemma is told to avoid markdown but sometimes emits it anyway, so this is defensive.

## 3. Pending Offer System

**Code section:** `// ── Pending offer system ──`

When the assistant can't fulfill a command (no models loaded, no clashes detected), it parks a one-click action in `window._ccPendingOffer`. The next "yes" in chat executes it instantly without hitting the API. This runs before fast-path and before `/api/nl`.

## 4. State Management (Reducer)

**Code section:** `// ── Reducer ──`

Single `useReducer` with action types (`A.LOAD_MODEL`, `A.MERGE_CLASHES`, `A.WALK_MODE`, etc.). The `INIT` object defines the full state shape. Dispatch is exposed globally as `window._ccDispatch` for addons.

The reducer also handles addon-injected cases via `reducerCases` from `_ccRegisterAddon`. Action types like `UPD_LOCAL_ENGINE`, `UPD_SMART_BRIDGE`, `UPD_REVIT_DIRECT` are registered by their respective addons.

State is persisted per-project via IndexedDB (clashes, issues, rules) and localStorage (project list, addon states, preferences).

## 5. Addon Registry

**Code section:** `// ── Addon Registry ──`

Addons register via `window._ccRegisterAddon({id, name, initState, reducerCases, init, destroy, onEnable, panel, ...})`. The core merges `initState` into `INIT` and `reducerCases` into the reducer at registration time.

Addon active states are persisted in `localStorage('cc_addons_active')`. Addons are lazy-loaded as `<script>` tags from `addons/` — the core works without any of them.

## 6. IndexedDB Persistence

**Code section:** `// ── IndexedDB persistence for IFC files ──`

IFC file blobs and parsed geometry caches are stored in IndexedDB for instant project-switch without re-parsing. Three stores:
- `ifc-files` — raw IFC file blobs (for re-parse/export)
- `geo-cache` — parsed geometry (vertices, indices, materials) per model
- `project-data` — clashes, issues, rules, viewpoints per project

The geometry cache stores **exact** geometry (`xp:1`): each mesh's Float32 positions and the normal array the live view uses (Int8, normalised), byte for byte, so a model restored from the cache (park → restore, project reopen/switch) is identical to a fresh load — same world positions, same clash results (`tests/browser/cache-restore-exact.mjs`). Caches written before `xp:1` held 16-bit positions quantised per mesh bbox (up to range/131070 off: ~0.8 mm on a 100 m run, enough to change clash points/verdicts after a reopen); they are re-parsed once from the stored IFC (`_ccGeoCacheLacksSpaces`). Exactness costs ~2× the position bytes in IndexedDB. **Props-complete caches (`pp:1`):** on the worker path psets/quantities arrive after the model commits (lazy props). The load path serialises the geometry at commit but writes the record only once the lazy props have merged into the same props objects (`job.afterProps`), stamped `hasPsets` from the data and `pp:1` when the props phase succeeded; main-thread parses (cold-parse restores, the worker fallback) are complete by construction (`_geoSerialize(result, true)`). A restore uses the cache when `hasPsets || pp`. Before this, the record was written without psets and `_mergeLazyProps` patched it with a main-thread read-modify-write of the whole record — which found nothing when the props won the race against the idle-time write, so the cache stayed `hasPsets:false` and every reopen silently re-parsed the IFC; a model without psets could never restore from cache at all. `_mergeLazyProps` now skips the patch while a write is pending (`_ccGeoWritePending`).

**Shared geometry stored once (`gs:1`):** both IFC loaders keep one `BufferGeometry` per IFC geometry id and reuse it for every placement, so many meshes share a geometry object. `_geoSerialize` writes each distinct geometry OBJECT once (`geoData[]`: `pos`, `n8`/`nrm`, `idx`, `idx16`, `bbox` — the same `xp:1` bytes) and every mesh record references it by index (`md.g`; `eid`, `gid`, `bbox`, `mtx`, `col`, `tr` stay per mesh). Identity, never content: two geometries with equal bytes stay two, because that is what a fresh load holds. `_geoDeserialize` builds one geometry per stored geometry (normal shrink + `_ccGeoBounds` once) and shares it across its meshes, so a restored model has the fresh load's sharing, instancing and BatchedMesh contents (leanMemory adds a shared geometry to a batch once). Three more fields make a `gs:1` restore equal to the fresh load rather than close to it: `pqs` (the mesh's position / quaternion / scale — re-applying the baked `mtx` decomposes and recomposes it again, which moves rotated elements' world positions by an ulp), the instancing key `g:<index>:<material>` (the loaders key by their shared geometry + shared material; worker-path meshes carry no `gid`, and the old content-hash key grouped equal-byte geometries of different ids into InstancedMeshes a fresh load never builds), and `userData._ifcMaterial` from `props.material` (render styles read it; set for every cache). Caches without `gs` (one buffer set per mesh) still restore as before, no re-parse. The v8 validator (`geoCacheV8`) checks `md.g` against `geoData` and accepts `xp:1` buffers and stub elements' empty boxes (it used to reject every exact cache). Gate: `tests/browser/cache-restore-exact.mjs` (no re-parse, digest, sharing/instancing/batching, pixels, clashes, smaller record), `tests/geo-cache-shared-geometry.test.js`; cost: `tests/browser/geo-cache-cost.mjs` — generated federation (medium building + three shared-shape models, 36.9k meshes, 53 % of them reuse a geometry; headless, median of 5 interleaved runs vs the previous code): geometry bytes in the cache 48.2 → 37.2 MB (the building's unique meshes dominate the bytes), `_geoDeserialize` during a restore 1.75 → 0.94 s (no per-mesh copies, no content hashing of gid-less meshes, no extra decompose), heap after restore 210 → 177 MB, serialise at commit 245 → 221 ms (noise-level), restore wall 27.0 → 20.3 s. The restore wall time is mostly native/GPU-process waiting (frames, shader setup), not geometry rebuild, and swings ±50 % with other load on the machine — compare `_geoDeserialize` and heap, not wall time.

**Heap after a restore (measured 2026-10-24):** a restore holds no more than a fresh load of the same files. Generated 6-file federation of `geo-cache-cost.mjs` (36.9k elements), main-isolate heap after a CDP memory-reducing GC, median of 3 interleaved runs: fresh load 129.8 MB, park → restore all 122.2 MB, project reopen 129.6 MB (before the change below: 129.7 / 122.2 / 130.4). Heap snapshots (dominator retained sizes, class diff) of fresh vs restore show no geo-cache record, IDB result, temp array or duplicate props object kept alive; the restore is smaller in every class (Uint16 index where ≤ 65535 vertices, fewer GPU-side objects). The larger "restore" numbers seen before were measurement artifacts: (1) `geo-cache-cost.mjs` read its fresh-load heap while its own `getAll()` of every cache record and a Set of every live geometry were in scope (+~75 MB, and its "parked" heap kept the parked models through that Set); (2) after a page RELOAD the previous document's whole heap stays in the same isolate until a memory-reducing GC — `gc()` from page JS (even from a fresh task) does not free it, CDP `HeapProfiler.collectGarbage` frees it at once; the new document's heap at boot was 134 MB instead of 5–9 MB in a new page, and a reload-then-`gc()` reading showed ~350 MB vs ~183 MB, only when the machine was busy (a heap sampling profile of the new page showed no extra allocation). Changed: `_geoDeserialize` builds the Int8 normals as a plain `BufferAttribute` over a view of the stored buffer like both loaders (§21.50) — `Int8BufferAttribute` copied every normal array once more and left a different attribute class than a fresh load. Gate: `tests/browser/restore-heap.mjs` (CI; restore and reopen-in-a-new-page within 3 % + 2 MB of the fresh load, no re-parse; an injected retention of the cache records fails it), `tests/geo-cache-shared-geometry.test.js` (attribute class, arrays view the stored buffers). Measure heap with CDP GC + `Runtime.getHeapUsage` and nothing of the harness in scope; never across a reload.

**Saving off the main thread:** a freshly serialised payload (`_geoSerialize` output — its geometry buffers are new copies) is written by a small worker (`idbSaveGeoCacheFresh`): after the main thread has opened the database, it posts the record head, then geometry chunks (`gs:1` `geoData`, each buffer transferred exactly once, zero-copy), mesh chunks (no buffers for `gs:1`) and element chunks, each in its own idle callback, then 'end' → the worker assembles and puts. Structured clone keeps every value exactly. Any worker failure falls back to the main-thread `idbSaveGeoCache` (quota eviction + retry). A payload read back from the cache (pset refresh) is re-saved on the main thread because its buffers back the live scene.

**Metadata without reading data (DB v4):** each store has a `cc_meta` index whose key holds the record's size stamp and age (`ifcFiles`: `[bytes, savedAt, projectId, name]`, `geoCache`: `[bytes, savedAt]`, `projects`: `[bytes]`), and `ifcFiles` a `projectId` index. `_ccReadIdbInventory` (storage report, budget check, eviction planning) walks those indexes with `openKeyCursor`, so it never deserialises a stored IFC buffer or geometry cache; only records missing from the index (unstamped legacy) are read one by one. `idbGetProjectFiles` reads one project's files through the `projectId` index, orphan cleanup reads keys only, and `_openIDB` keeps one shared connection. The geometry-cache size stamp is estimated from an even sample of its long arrays (`_ccEstimateBytesFast`). Covered by `tests/browser/storage-metadata.mjs` (fails on the pre-index code).

**"Can this model be restored?" without reading it (DB v5, 2026-10-25):** parking asks first (`_ccModelIsRestorable`), so nothing that cannot come back is ever parked. It used to read the whole geometry-cache record (and, without one, the whole stored IFC) just to answer — a time / memory spike at park time. Now it costs keys and one tiny row: the cache record's key (`getKey`); with the v8 cache (`geoCacheV8`, which is validated on read) also its verdict in the new `geoOk` store — `validateGeoCachePayload` run once when the record is saved and written in the same transaction (main-thread save and the save worker alike; every delete / clear / orphan cleanup removes it too). A stored record never changes and every write stores its own verdict, so the answer equals validating the record now; a verdict is trusted only while its record's key exists. A v8 record saved before the verdict store existed is read and validated as before (once per park). Without a usable cache the stored IFC is found by the `projectId` index's keys (every stored file record carries its buffer). With the unversioned cache (the default) restorable was always "a record exists" — now answered from the key alone. Upgrade v4 → v5 only adds the empty store (no index over existing data, nothing read). `tests/browser/cache-restore-exact.mjs` (0 geometry reads per park, verdicts stored, the pre-verdict record path; also with `CC_GEO_V8=1`), `tests/park-model-wiring.test.js`.

## 7. IFC Loader

**Code section:** `// ── IFC Loader (web-ifc, lazy) ──`

web-ifc WASM is lazy-loaded via ESM (`import()`) on first model load to avoid blocking initial page render. A 10-second timeout detects WASM init hangs (common on slow connections) and offers retry.

**Property extraction pipeline:**
1. `extractProperties()` reads element metadata (GlobalId, Name, IFC type, storey, material)
2. `_extractAxis()` reads placement direction for parallel-axis clash rejection
3. Quantities and property sets are extracted lazily in Phase 2 (after geometry streaming completes) to avoid blocking the 3D view

**Element filtering:** `IfcOpeningElement` is filtered entirely (void cutters). `IfcVirtualElement`, `IfcAnnotation`, `IfcGrid` have meshes cleared but are kept as stubs for storey navigation and classification. `IfcSpace` keeps its geometry (streamed in a separate pass, own layer, hidden by default; see `tests/browser/spaces.mjs`).

**Storey of an element:** `extractStoreys` (worker and fallback share it) gives each element the storey it is contained in (`IfcRelContainedInSpatialStructure`). Elements that are not contained in a storey themselves take the storey above them, walking up `IfcRelAggregates` (the slabs of an `IfcRoof`, the flights / landings of an `IfcStair`, curtain-wall plates, assembly members — exporters such as Revit contain only the parent) and containment in a non-storey spatial element (furniture in an `IfcSpace`, rooms aggregated into their storey). Direct containment wins; an element contained in the site or building keeps no storey; the walk stops at depth 64 (malformed cycles). Before 2026-10-25 only rooms got this, so aggregate parts landed in "No storey". Geo caches without `st:1` re-parse once when the IFC is stored. Test: `tests/spatial-hierarchy-rvb.test.js`.

**Rooms written in their storey's frame:** some exporters write an `IfcSpace` footprint in its parent's (storey) coordinates and also give the space its own placement next to that footprint, so following the placement rules applies the room's offset twice and the room lands away from its walls. `ccSpacePlacementFix` (shared by the worker and the main-thread fallback) detects this per room from the file itself: in the space's own frame the geometry lies within one room diagonal of the space's own placement point, and that point is more than two diagonals from the parent origin (a correctly authored room sits near its own origin, so it never matches). It then removes the space's own placement step once, keeping its vertical offset. Geo caches stamped before this (`sp` ≠ 2) are re-parsed once. Covered by the storey-frame fixture in `tests/browser/spaces.mjs` (`generateSyntheticIfc({spaceFrame:'parent', offsetX})`).

**IFC type constants:** The `IFC` object maps constant names to numeric IDs (from the IFC schema). `IFC_TYPE_NAMES` is built from `IFC` to provide human-readable names — defined once, no numeric ID duplication.

**Spatial hierarchy & georeferencing:** `extractSpatialHierarchy()` reads `IfcProject` / `IfcSite` / `IfcBuilding` into `model.spatialHierarchy`. Site georef comes from `IfcSite` RefLatitude/Longitude (compound plane-angle → decimal). IFC4 projected georeferencing (`IfcMapConversion` + `IfcProjectedCRS`: EPSG, Eastings/Northings/Height, grid rotation) is read into `spatialHierarchy.mapConversion`. This is used for **display** and the **pre-run placement-sanity check** (`window._ccPlacementWarnings` — warns when federated models declare different CRS or don't overlap) — **not** by the clash engine, which always works in local coordinates. The `geoplace` addon consumes both for the basemap.

**Sharded single-file load (flag `shardedLoad`, default on):** one large file can be parsed by several web-ifc workers at once (`loadIFCWorkerSharded`). Gate `_ccIfcShardCount`: file ≥ `_ccIfcShard.minBytes` (32 MB), ≥ 4 cores, `min(_ccIfcShard.maxShards (2), _ccIfcLoadPlan().k, budget ÷ per-worker cost)` ≥ 2, the only IFC parse of the batch, no storey scope. Every shard opens the whole file (shard 0 gets the transferred buffer, the others read the `File` themselves) and streams a block-cyclic slice (`_ccIfcShardBlock`: ≥ 32 elements, ~16 blocks per shard) of the order `StreamAllMeshes` would produce, with `StreamMeshes`; shard 0 also streams the rooms and does all non-geometry work and the lazy props, the others only geometry (terminated as soon as their result is in).
- *The order:* web-ifc 0.0.77 streams one contiguous block per IFC type, types in a fixed internal order (not numeric, not `GetIfcEntityList`'s), inside a type the `GetLineIDsWithType` order, and never yields elements without a representation (neither call does). `_ccIfcStreamOrder` reads the type order from the RUNNING web-ifc by streaming a tiny probe model (one box per `IsIfcElement` type of the file's schema, opened with a 64 KB tape so the WASM heap does not grow) — no hard-coded table that could go stale with an upgrade. The probe also yields the streamed type set (it skips openings and rooms); a type present in the file that the probe did not yield and that is not a known skip makes the order unknown → one worker. `tests/ifc-shard-order.test.js` locks it: `StreamMeshes(order)` ≡ `StreamAllMeshes` (ids, geometry ids, colours, transforms), 2–4-shard merges, order independent of file order / type subset / schema.
- *The merge* (`_ccMergeIfcShards`): elements by global position into one message of the single-worker shape (string tables concatenated with offsets, first-occurrence geometry per id, dedup counters `unique = |∪|`, `reused = Σ(unique+reused) − unique`), not-drawn report replayed in single-worker order (stream notes by position, then never-streamed ids ascending; `createNotDrawnReport(null, 0, typeNameOf)`), then the SAME decoder as one worker (`_ccDecodeIfcWorkerResult`). Props that arrive before every shard is done are held until the result resolved. Any shard error/timeout, an unknown order or a merge error rejects without props; the caller reloads in one worker (fresh bytes, fresh preview), then the main-thread fallback as before. One `_ccActiveLoads` entry for all shards, so Cancel terminates every shard.
- *Gates:* `tests/browser/shard-load.mjs` (2/3 shards deep-digest identical to one worker on synthetic files incl. interleaved types, shared shapes, styles, rooms, no-representation elements, assemblies, openings, IFC2X3 semantics, boundaries; fingerprint == fallback; failing shard; cancel; timing report) and the differential harness's sharded case. Memory: every shard holds its own copy of the model (WASM heap per shard = the single worker's).

## 8. Lazy-Props Merge & Web Worker

**Code section:** `// ── Lazy-props merge helper ──` and `// ── IFC Web Worker ──`

Phase 2 property extraction runs after geometry is displayed. Results are merged back into elements via `_propsVersion` counter bumps so React components re-render with fresh data. The geo cache is also patched (only `elData.props`, not meshes — those are quantized and immutable).

The web worker (`_ifcWorkerCode`) runs IFC parsing off the main thread. It handles geometry streaming via transferable ArrayBuffers. `IfcOpeningElement` is the only type skipped in the worker — other no-render types need the worker's re-add pass.

## 9. Clash Detection Engine

**Code section:** `// ── Clash Detection ──` through `// ── Profiling summary ──`

Multi-level detection pipeline:
1. **L0 — Sweep and Prune:** O(n log n + k) broad phase using axis-aligned bounding box overlap on the longest axis. Generates candidate pairs.
2. **L1 — BVH dual-tree traversal:** Bounding Volume Hierarchy narrows to triangle-level. Each mesh gets a BVH built on first use and cached.
3. **L2 — Moller triangle-triangle intersection:** Exact triangle intersection test for hard clashes. For soft/clearance clashes, a spatial hash computes vertex-to-surface distances.

**Inside an open shape (`open-inside`, 2026-10-25, user decision "option B"):** containment (an element nested in another with no surface contact) is a hard clash only when the outer mesh is closed (mod-2, `_ccMeshTopo`); a shape that is not closed — a gap, a missing face — has no defined inside (E5). The same parity test there is only an indication: `_ccContainment` returns `{pt, open:true, inner:'A'|'B'}` (a closed container wins), and `_ccResolvePair` reports kind `open-inside` only when nothing definite applies to the pair (a crossing, a contact, a clearance within the window stay what they are). It is a JS post-step after the kernel, and the worker pool carries it in the record's flag bits (32 = open, 64 = inner is B), so JS / WASM / Engine / pool / native give the identical list (`tests/browser/open-inside.mjs`, in CI). The clash: `type:'open-inside'`, `distance:0`, `insideOpen` = the nested side, severity minor, title "‹inner› inside open ‹outer› — check", no opening / provision status, its own review bucket `openshape` ("N inside an open shape — check", hidden from the review list like every non-review bucket, one click away; Σ buckets == raw unchanged), extent facet value `open-inside`. Never a hard clash; the local Python engine does not produce it. The generalized-winding-number alternative stays rejected (it read a box inside an open box as contained). `tests/engine-oracle.test.js` (only the open-box / slit-box fixtures are flagged, and an `open-inside` counts as "no clash" for clash correctness), `tests/review-buckets.test.js`.

**Coordination matrix (v2, 2026-10-25): one cell = one rule.** `rules.matrixRules['a:b'] = {mode:'off'|'on'|'hard'|'clearance', gapMm, severity:null|'minor'|'major'|'critical', note}` sits beside the legacy boolean `rules.disciplineMatrix` (still read; old projects / the pressure harness resolve exactly as before). Keys are matrix keys (`structural`, `mep`, `mep.ventilation` …, sorted `a:b`). Resolution in `clash-discipline-core.js`: `cellRule(a, b, rules)` = exact (trade) cell > top-level cell > default, and at each level the rule before the boolean; `disciplinePairEnabled` = that mode `!== 'off'` (allocation-free fast path), `pairGapMm` = gapMm of a `clearance` cell / 0 for `hard` / null (run max gap), `pairSeverity`. `on` = tested with the run's settings (what a default-on cell does). **Gap precedence per pair** (`_pairGapMFor(eA, eB, mA, mB)`): per-IFC-type-pair tolerance (`toleranceByTypePair`) > the cell > `maxGap`. It is a per-pair input only — the pool gets the pair's seed from it (`_npBuildWindow`), so kernel / BVH / refinement / worker payload are unchanged and every path stays identical (`tests/browser/matrix-rules.mjs`, CI). The broad-phase `runGapM` widens to `maxCellGapMm` (same mm/1000 as the per-pair value). A `hard` cell computes no clearance, so it also reports no contacts (like a hard-only run); a clearance cell reports that pair's contacts as a 100 mm run would. `matrixRules` is in the smart re-run signature (absent / `{}` = same run). Severity: when a cell sets one, the run's matrix rules ride on the result (`_ccSevRules`, both engines) and `classifyClashes(clashes, ctx)` (`ctx.ruleSeverity`, `_ccMatrixSeverityCtx`) makes it the hard / soft clash's `aiSeverity` (still `_sevSource:'rule'`, re-derived every run; contacts / duplicates / open-inside keep theirs). Local engine: `_ccLocalEngineCanHandle` fails closed when a cell gap exceeds `maxGap` (or the core is missing); narrower / hard cells are tightened client-side by `c.trades` (type-pair tolerance first). UI: `DisciplineMatrixEditor` (Run detection → advanced) — cells show their state as text (dot = on, mm = clearance, H = hard; underlined = severity), a click opens the cell editor (mode select incl. "Default (…)" = remove the rule, mm, severity, note); template export / import (`matrixTemplate` / `readMatrixTemplate`, `clash-matrix.json`). The Standards panel's discipline-pair rules (localStorage `cc_standard_pair_rules`, which never reached the engine) are gone: migrated once per browser (`cc_standard_pair_rules_migrated`) into the first project opened with models and no `matrixRules` (`matrixRulesFromStandardPairRules`: clearance > 0 → clearance cell, 0 → hard, `mechanical` → `mep`, `electrical` → `mep.electrical`); the clash tolerance editor and the AI triage grounding read / write the cell. Not shared through the change log (rules are per project file). Tests: `tests/matrix-rules.test.js`.

**Intersection exceptions and "A requires B" (`clash-exceptions-core.js`, 2026-10-25):** what Solibri calls intersection exceptions and Revizto "A requires B". `rules.exceptions = { penetration:{on, minProtrusionMm:20, angleDeg:5}, fitting:{on, flushMm:20}, requireProvision:{on, withinMm:50} }`, every rule OFF by default (`normalize()` fills the values; only `on:true` switches a rule on). Run modal → Detection rules (advanced) → Filtering → "Exceptions and required provisions" (`_ccExceptionRows`, a `CcDisclosure`). Post-classification only: `_normalizeDetectionResult` calls `_ccApplyClashExceptions` on the run's final list after every engine path (JS / WASM / Engine / pool / native / local engine), so the kernel, BVH, worker payload and candidates are untouched and every path gives the identical annotated list; with every rule off the function returns at once and the result is exactly the engine's. `exceptions` is left out of the run signature (`_ccRunSignature`): it never changes a per-pair result, so toggling a rule never forces a full re-run. Changed clashes are replaced by spread copies in the result array (smart re-run snapshots may share the objects); a rule switched off drops its stale annotation.
- **Geometry:** the element's world triangles (`_getWorldTris`, engine frame — both sides share it). Principal axes of the vertex covariance (cyclic Jacobi, deterministic sign) give a member's long axis and a host's normal (least-variance axis) from the geometry itself, so baked / world-aligned placements cannot hide an oblique pipe. Host must be planar (thickness ≤ ½ its middle extent), a member linear (length ≥ 1.5 × its larger cross-section). Without vertices nothing is excepted.
- **penetration** (`c.exception = 'penetration'`, bucket `penetration`): hard clash, one side a linear MEP member (IfcDuctSegment / PipeSegment / CableCarrierSegment / CableSegment / FlowSegment, or role `mep-main`), the other a wall / slab / covering / roof; long axis within `angleDeg` of the host normal; protrusion beyond EACH host face ≥ `minProtrusionMm` (exact projections of the vertices on the normal). An opening / provision that is too small (`partial`) is never excepted — it is a finding.
- **fitting** (`c.exception = 'fitting'`, bucket `fitting`): hard clash of an air terminal / light fixture / lamp / outlet / switching device / sprinkler / sensor / alarm / flow terminal with a planar wall / slab / covering / roof: one fitting face within `flushMm` of a host face, the body going into the host, its centre inside the host in-plane.
- **requireProvision** (`c.missingProvision = {host, withinMm}`): every hard `through` / `through-thin` clash (or, depth unknown, a passer reaching both host faces) of a STRUCTURAL wall / slab (role `structural`) by an MEP run needs an IfcOpeningElement of the host (`props.openings`) or a provision-for-void volume (`_ccBuildProvisionIndex`) within `withinMm` of the two elements' box overlap (separating-axis test with a margin; `c.opening` / `c.provision` provided / inside / partial count as present). Decision: the finding ANNOTATES the existing clash — never a second clash — so Σ buckets == raw holds by construction; it stays in review even when the penetration exception is on (it is the point of the rule), shows a "no opening / provision" pill (danger tokens), and carries the triage tag `missing-provision` with the suggested view "Missing openings / provisions". `presenceFindings()` returns the same list as `{type:'missing-provision', clashId, host, passer, …}` records.
- **Buckets** (`reviewBucket`): … provided > provision > [missing provision → review] > penetration > fitting > zone > twice > embedded …, each only while its rule is on (an annotation alone moves nothing). `REVIEW_BUCKETS` order matches. Tests: `tests/clash-exceptions-core.test.js`, `tests/review-buckets.test.js`; browser `tests/browser/penetration-rules.mjs` (CI) on the generator's opt-in `penetrations` cases P23–P27 (duct through a structural wall without / with / beside its opening, pipe 30° through a slab, light flush in a ceiling): off = identical to no key, on = only the two fields added, identical on JS / WASM / Engine / pool.

**Parallel axis rejection:** Before BVH traversal, elements with known IFC axis directions (beams, pipes) are checked for parallelism. Parallel elements at different positions are skipped — zero false negatives, significant speedup.

**Async chunked processing:** Detection runs in chunks of ~80 candidate pairs, yielding to the event loop between chunks so the UI stays responsive. Generation counter cancels stale runs.

**Delta merge:** `mergeClashes()` preserves user edits (status, priority, title) across re-runs by matching clashes on GlobalId pairs. New clashes are appended, missing ones are auto-resolved.

## 10. AI Auto-Classifier

**Code section:** `// ── AI Auto-Classifier ──`

Rule-based classifier runs synchronously after detection (before `MERGE_CLASHES` dispatch). Labels each clash with `aiSeverity`, `aiCategory`, `aiReason`. False-positive types (IfcOpeningElement, IfcSpace) override everything.

The Clashes panel then de-dupes results into **cluster cards** keyed by element pair (`_ccClusterKeyFor` — sorted GlobalId/eid pair, model-prefixed when GUID missing), so the same pipe-through-beam emitted at many sample points collapses into one expandable group. An optional `/api/triage` call enriches a cluster with `{title, severity, explanation, resolution_options}` (`window._ccBuildClusterContext` builds the packet). Grouped-by-cluster is the default view.

## 11. BCF Import/Export

**Code section:** `// ── BCF Import ──` and `// ── BCF Export ──`

Supports BCF 2.1 and 3.0. Export creates a ZIP with one folder per topic (clash/issue). Each topic gets `markup.bcf` (XML) and optionally a `viewpoint.bcfv` with camera state. Import parses the ZIP and creates issues from topics.

Optional sheet plan attachment: if a 2D sheet is active during export, the canvas is captured as a PNG snapshot and included in the BCF viewpoint.

## 12. Walk Mode (First-Person)

**Code section:** `// ── First-Person Walk Mode ──`

WASD movement + pointer lock mouse look. Camera is positioned at eye height (1.7m) above the selected storey elevation.

**Unit scale:** `_walkUnitScale` (scene units per metre) is 1: geometry and storey elevations (`_ccStoreyElevM`, §21.52) are metres. Speed, eye height, near/far planes, and collision padding are all scaled by this factor.

**Nav cube sync:** `_walkApplyLook()` updates `S.orbit.sph.theta/phi` so the navigation cube reflects the walk view direction. Formula: `theta = yaw + PI`, `phi = PI/2 + pitch` (derived from orbit-camera-position vs walk-forward-direction geometry).

**Collision:** Simple raycast against model meshes. Blocked movement slides along walls via surface normal projection.

## 13. Orbit Controls

**Code section:** `// ── Orbit Controls (inline) ──`

Spherical coordinates (`sph.r`, `sph.phi`, `sph.theta`) with `apply()` to update camera position. Mouse drag rotates, middle-button pans, scroll zooms. Touch support: single-finger rotate, two-finger pinch-zoom + pan.

**Walk mode guard:** Orbit's wheel handler returns early when `_walkActive` is true — prevents `orbit.apply()` from snapping the camera back to orbit position during walk mode.

Pre-allocated vectors (`_tmpVec`, `_tmpDir`, `_tmpRight`) avoid per-frame allocations in the hot path.

**Pure math in `viewer-camera-core.js`** (`window._ccViewerCamera`, `// @ts-check`, node-tested in `tests/orbit-math.test.js` / `tests/viewer-camera-core.test.js`): drag rotation, pan scale, the reversible zoom-to-cursor dolly and `dollyStep`, the bounded wheel/pinch step. Zoom OUT moves by `max(dist, 0.01·sceneDiag, 0.25 m)·(factor−1)` (dist = camera→anchor), so a camera parked on a surface (or behind the fallback anchor plane) always escapes instead of creeping ~2 cm per notch; zoom IN toward a picked surface stops `max(10·near, 0.05 m)` in front of it and never crosses it; far from surfaces the step is the exact multiplicative one (in/out reversible). `|camera−target|` stays in [0.5, 5000] like `apply()`. `_pickSurfacePoint` filters with `window._ccActivePlanes` (clipping is per-material, so `renderer.clippingPlanes` is always empty).

## 14. Three.js Viewer

**Code section:** `// ── Three.js Viewer Component ──`

Three.js r180, loaded as ESM via an import map (bumped from UMD r128 in v5.19.12). WebGL2 renderer with antialiasing.

**Render-on-demand:** `_needsRender` counter, decremented each frame. `invalidate(frames)` sets the counter. When `_needsRender <= 0`, the render pass is skipped — saves GPU when nothing changes.

**Frustum culling:** Runs every N frames. Camera fingerprinting (`_camFingerprint()`) short-circuits the cull pass when the camera hasn't moved — big win during idle frames.

**Material swapping:** Render styles (standard/shaded/rendered/wireframe) swap mesh materials. Original saved as `mesh._origMaterial`. Ghost material is a shared `MeshBasicMaterial({color:0x334155, opacity:0.08})`.

**GPU instancing:** A post-streaming pass (`_buildInstancedMeshes`) collapses repeated `(geometry, material)` pairs into `THREE.InstancedMesh` to cut draw calls; raycast/hover/ghost/culling map `instanceId → expressId`. An optional spatially-clustered chunk-merge pass (`_ccChunkMerge`) exists but currently defaults off. Geometry normals are stored as Int8 to cut VRAM (~630 MB at large federation scale).

**View cube:** Separate mini Three.js scene. Rotation derived from `orbit.sph.theta/phi` (not `camera.quaternion`) to avoid gimbal lock. Hit-zone detection identifies face/edge/corner clicks for navigation.

## 15. Fly-To Animation

**Code section:** `// ── Animated fly-to system ──`

Cubic ease-in-out interpolation between current and target camera positions. Duration auto-scales with travel distance (400ms minimum, 1200ms cap). Auto-detects whether to preserve camera angle or re-orient based on travel distance vs current camera distance.

## 16. 2D Sheets

**Code section:** `// ── Annotated Sheets ──` (in the App section)

`generate2DOutlines()` cuts model geometry at a storey elevation, producing line segments. Coordinate mapping: `(-seg[0], seg[1])` — mirror X, use Z directly (matches architectural convention).

**Storey elevation conversion:** storey elevations arrive in metres (`_ccCollectStoreys`, each model converted with its own unit — §21.52); `sheet.elevation` and `floorPlan.elevation` are metres. `_ccStoreyToGeoFactor()` returns 1 (kept for old addon code).

**Canvas:** HiDPI via `devicePixelRatio`. Zoom-to-cursor adjusts pan to keep the mouse world-position stationary during zoom.

## 17. NL Command System

**Code section:** `// ── Natural Language Command Panel ──`

Three-tier processing:
1. **Pending offer check** — instant "yes/no" confirmation, no API call
2. **Fast-path regex** — `_isFastPathCommand()` detects trivially simple commands ("help", "top view", "dark mode") and handles locally via `processNLCommand()`
3. **Server AI** — `callServerNL()` sends to `/api/nl` (Gemma with function calling). On 429 (quota), falls back across Gemma variants. On total failure, falls back to regex.

**Pre-block heuristic:** Before hitting the server, checks if the command needs state we don't have (no models → offer to load, no clashes → offer to detect). Uses two tiers: BIM-specific terms always block, ambiguous terms only block for short inputs (<=8 words) to avoid catching casual conversation.

`processNLCommand()` is the regex engine (~200 patterns covering views, filters, detection, export, settings, etc.). `processNLCommandWithLLM()` wraps the full pipeline with training data capture and rephrase detection.

## 18. Clash Panel & UI Components

**Code section:** `// ── Left Panel ──`

All UI uses Preact components returning `html\`...\`` tagged templates. Conditional mounting (`${condition && html\`...\``}`) — Preact only mounts when condition is true.

Clash panel has sort/filter/group controls, inline editing (status, priority, assignee), batch operations, and a detection setup card for conversational clash configuration.

## 19. Keyboard Shortcuts

**Code section:** `// ── Global Keyboard Shortcuts ──`

Revit-style two-key chord system. First key starts a chord (stored in `_chord`), second key completes it. Timeout after 800ms. Examples: `SC` = cycle section, `ZF` = zoom to fit, `VV` = restore viewpoint.

## 20. App & Mount

**Code section:** `// ── App ──` and `// ── Mount ──`

`App` is the root component. Manages project switching, changelog recording, shared project sync, memory monitoring, PWA state, and addon initialization.

Mount uses `ReactDOM.createRoot` (React 18) with `ErrorBoundary` fallback. Addon scripts are loaded after mount via `_loadAddonScripts()`.

**Memory cleanup:** Periodic (every 2 minutes) — flushes BVH caches when not detecting, purges stale geometry cache entries for unloaded models.

---

## Performance Notes

- **Render-on-demand** saves GPU when idle (most of the time in a BIM review tool)
- **Frustum culling** with camera fingerprinting skips the scene traversal when camera hasn't moved
- **Pre-allocated vectors** in orbit controls avoid GC pressure in the 60fps hot path
- **Async chunked detection** keeps UI responsive during clash runs
- **Quantized geometry cache** (16-bit positions, 8-bit normals) reduces IndexedDB storage by ~60%
- **GPU instancing** (`_buildInstancedMeshes`) collapses repeated geometry into one draw call; **Int8 normals** cut VRAM (~630 MB at large federation scale)
- **Adaptive BVH cache + pair-result cache** persist across detection runs (cleared per-model on `DEL_MODEL`/`REPLACE_MODEL`)
- **Lazy WASM loading** avoids blocking initial page render with a 5MB download
- **Delta merge** preserves user work across re-detection without re-classifying resolved clashes

---

## 21. Extracted Code Rationale

Long-form rationale blocks that used to live inline in `index.html`. Each subsection corresponds to a `// See docs/INTERNALS.md § 21.x` reference in the code.

### 21.1 Three.js bump-prep harness

**Code reference:** `// ── Three.js bump-prep harness ──` (near the top of `startApp()`)

`THREE_VERSION` + `THREE_EXAMPLES_BASE` constants centralize the CDN version so the next bump touches one place instead of six string literals. The examples-base also drives the on-demand loader scripts (GLTFLoader, TransformControls, PLYLoader, PCDLoader, EffectComposer chain, etc.).

When bumping the Three.js version (last done: r128 → r180, v5.19.12):
1. Update `THREE_VERSION` and `THREE_EXAMPLES_PATH` constants.
2. Update the ESM import-map URLs in `<head>` (and the sw.js PRECACHE list).
3. Regenerate SRI hashes via `scripts/generate-sri.js`.

Everything else in the codebase keeps working.

### 21.2 Graduated autonomy envelope

**Code reference:** in `INIT.prefs.aiEnvelope` default initialization.

Per-project setting (currently global) that defines what the built-in AI is permitted to do without escalation. Based on Day, *AEC Magazine* — "Agentic BIM's missing infrastructure" (Apr 2026).

- `nudge` — current default. Clash-resolve / fix queries return a "connect your own LLM" message; the built-in assistant never proposes a fix.
- `suggest` — connected own-LLM (Smart Bridge) may reason and reply with options, but never dispatches state changes. Architect remains decision-maker.
- `auto` — reserved. Agent may dispatch reversible state changes (mark resolved, set severity) without confirmation. Off by default, no UI to enable yet — the literal exists so we don't need to migrate later.

Per-project scoping arrives when a project record exists for solo (non-shared) use.

### 21.3 Cache-restore chunk-merge + instancing parity

**Code reference:** end of `_geoDeserialize()` after element reconstruction.

The restore path runs the same draw-call optimisations as the live load path (survey-marker strip, instancing, chunk-merge). Before this, restore-from-cache (project switch / reload) bypassed chunk-merge entirely — a reloaded session showed "0 merged chunks" and 146k draw objects even with the flag ON.

`el.meshes[]` stays per-element (chunk-merge mutates only the render list), so clash detection and highlight are unaffected. `_instKey` is set per mesh via the `gid` (cache v:7+) or fingerprint fallback (older caches) so instancing runs cleanly on restored meshes.

### 21.4 Spatial chunk-merge — REMOVED

Removed in the post-bump simplification pass. The trial baked same-material elements per grid cell into one merged BufferGeometry; won draw-call count but collapsed visual distinctions, broke Style switching, and required parallel maintenance of picking, hide, and color-by-class code paths. Flag was default-OFF for months. Memory wins are kept independently (`_ccGetSharedPhongMat`, `_ccQuantizeNormalAttr`, survey-marker strip). See git history for the implementation.

### 21.5 Pset / Quantities canonicalization

**Code reference:** `_ccCanonPsets` / `_ccCanonQuantities` setup.

Many IFC elements share byte-identical property sets — every wall of a type carries the same `Pset_WallCommon`, every column the same `Pset_ColumnCommon`. In a 50k-element model with ~50 unique signatures, naive storage allocates ~50k pset objects where ~50 would do.

Canonicalize twice: once on each inner pset (high-frequency hits), once on the outer container (full combination). Frozen objects are returned as-is — that's the marker for "already canonical, don't re-hash". Caches live on `window` so they survive across model loads in the same session; re-loading a model finds the same canonical refs.

### 21.6 Survey base-point / nulpunt marker stripping

**Code reference:** `_ccIsSurveyMarker()` / `_ccStripSurveyMarkers()`.

Some IFC files ship surveyor "project zero" / base-point reference markers as `IfcBuildingElementProxy` elements whose geometry is extruded 3-D text of the company / project name (e.g. "PIETERS", "KLI_Nulpunt"). They sit at the project origin, often mirrored or at odd scale, and:
- render as giant floating letters in the viewer
- generate junk clashes against each other (the source of the `-197000 mm` / `-1.1e10` sentinel-distance pairs).

They carry no coordination value, so they're dropped from both the render list and the clash set at load time — same treatment the loader gives openings / spaces / grids (just matched by name, since the IFC type is a generic proxy).

### 21.7 (removed) Tiered AI

The built-in server assistant is gone; the user connects their own AI, see §21.71.

### 21.8 BVH LRU cache (bounded cross-run reuse)

**Code reference:** `_BVH_CACHE_MAX` and the BVH cache `Map`.

Keeps the last `_BVH_CACHE_MAX` element BVHs alive between detection runs so re-runs on the same model don't rebuild. A `Map` preserves insertion order, so `delete+set` gives O(1) move-to-end (LRU touch) and `keys().next()` gives O(1) eviction of the oldest entry.

Cap is adaptive to available heap when the runtime exposes it (Chromium). Average BVH is ~50 KB; we allow ~5% of the heap budget, clamped to [300, 2500] so small devices stay safe and big workstations don't thrash. With `leanMemory` the cache is also capped by BYTES from the heap headroom at each run start (§21.46) — the count alone bounds nothing on heavy elements.

### 21.9 Int8 normal quantization

**Code reference:** `_ccQuantizeNormalAttr()`.

Shrinks the resident normal attribute from Float32 (12 B/vert) to normalized Int8 (3 B/vert). Normals are a render-only attribute — the GPU normalizes them in the vertex shader, and nothing on the CPU side (clash `_getWorldVerts` / `_getWorldTris`, raycast picking, measurement snap) reads them. Precision-safe for everything but lighting, where 1/127 angular resolution is imperceptible.

Positions stay Float32 (quantizing them needs a dequant-aware CPU read path). Idempotent + shared-geometry safe (guarded on `geo.userData`).

### 21.10 GPU instancing — _buildInstancedMeshes

**Code reference:** `_buildInstancedMeshes()`.

Collapses repeated placements into `THREE.InstancedMesh`. `elements[]` and `meshes[]` are mutated in-place. Individual proxy meshes remain in `element.meshes` for clash detection (geometry + baked matrixWorld). Returns `{meshes, groups, instanced}`.

### 21.11 Render styles — materials per style

**Code reference:** the style switcher useEffect.

- `standard` ("Hidden Line") — flat white/gray surfaces, intended for technical-drawing aesthetic (architectural edge lines are TODO — not currently drawn). polygonOffset would push surfaces back so edges stay in front.
- `shaded` — IFC colors + Lambert. Same as Revit "Consistent Colors". Clean, well-lit, no shadows. Matches professional massing renders.
- `rendered` — PBR + IBL + directional sun + static shadow map.
- `wireframe` — `MeshBasicMaterial` wireframe.

FrontSide everywhere — DoubleSide doubles shadow contributions and z-fights.

### 21.12 Render-style lighting (Revit-inspired)

**Code reference:** the style switcher's tone-mapping / light-intensity branch.

- `standard` → flat white surfaces, thin black edges (technical drawing)
- `shaded` → original colors, ambient-only, no shadows (architectural massing)
- `rendered` → PBR-like, sun + shadows + contact plane (presentation)
- `wireframe` → edges only, transparent fills (CAD wireframe)

Rendered exposure dropped 1.0 → 0.4 after the r180 bump — post-r155 tone-mapping reads brighter than r128 at the same exposure even without any light-intensity change.

### 21.13 Section-box drag — closest-point axis math

**Code reference:** section-box face-arrow drag handler.

Robust axis drag uses the closest point between the mouse ray and the face-normal line through the handle. The earlier ray ∩ plane approach became ill-conditioned when the camera looked nearly along the face normal (side arrows viewed edge-on) — the plane was near-parallel to the view ray, the intersection shot off, and the box scaled wildly.

Closest-point degrades gracefully: it just stops moving when the drag is geometrically ill-posed (you can't drag along an axis that points straight at the camera).

### 21.14 Clash markers — single Points object

**Code reference:** `_ccSevColorRGB()` and the markers `Points` builder.

Replaces the previous "2 Meshes per clash" approach (20k Mesh objects for 10k clashes → 100-400 MB of JS heap) with a single `THREE.Points` object. One `BufferGeometry`, one draw call, ~1 MB heap. Hotspots are computed per Week-1 cluster: clusters with >1 member render as one sized centroid; singletons render as a leaf. Click → cluster key → first member id, which the existing handler then activates.

### 21.15 WASM batch hard-clash warmup

**Code reference:** `_chunkBatchCache` and the per-chunk batch-intersect loop.

For each chunk we group surviving candidates by `elA` and call `_ccWasmBatchIntersect` once per group, instead of N JS↔WASM calls. The cache is per-chunk: built fresh, consulted inside `_processCandidate`, freed at chunk end. Map values:
- `[cx,cy,cz,depth]` → hit
- `null` → batched, confirmed miss
- absent → not batched (small group / no WASM): fall through

`_BATCH_MIN_GROUP = 4` — groups smaller than this stay per-pair.

### 21.16 Type-pair impossibility memo

**Code reference:** `_TP_MEMO_*` constants and check in `_processCandidate`.

Per-set-of-loaded-models record of which (typeA, typeB) IFC type pairs have produced zero clashes for K consecutive runs. Skipped at `_processCandidate` entry to avoid testing pairs that historically never clash (e.g. `IfcWall × IfcSpace`).

Gated by an unchanged-model fingerprint: any geometric edit or load change invalidates the memo, falling back to full testing. TTL 30 days.

### 21.17 PWA install banner

**Code reference:** `_InstallAppBanner()`.

Surfaces the browser's deferred install prompt in a small dismissible banner inside the Models tab. Most users never find the "Install" entry buried in the More menu; this gets it in front of them once per session with one-click acceptance.

The Splat reference-layers panel (just above) shows what's loaded via `_ccLoadSplat` (drag-drop `.spz` / `.ply` / `.ksplat` or `_ccTestSplat()`) with one-click unload. The splat addon owns its renderer; this panel is purely an inventory view that reacts to the addon's `cc-splats-changed` event.

### 21.18 Type pset propagation via IfcRelDefinesByType

**Code reference:** `buildPropertyMap`; test: `tests/ifc-type-props-and-rooms.test.js`.

What a type states goes for each of its elements. Two routes: sets related to the type with `IfcRelDefinesByProperties`, and `IfcTypeObject.HasPropertySets`, the normal one, which was not read until 2026-12-23 (a fire rating on a Revit door type looked missing). The element's own value wins, per property, not per set. The same function reads enumerated, list and bounded (set point) properties, and records what a property measures (`props.pk`).

### 21.19 Smart re-run memo (narrow-phase)

**Code reference:** `_ccRunMemo`, `_ccRunSignature`, `_hashElement`, the "Smart re-run" block in `_detectClashesCore`.

Re-runs are change-aware **by default** (`rules.fullRerun` = false; the UI toggle is "Full re-run"). The memo holds the last *completed* browser run: a signature (every rule except `fullRerun`/`hideProvidedOpenings`, the resolved engine, model ids/names/disciplines/element counts, detection-feedback protected pairs), a per-element content hash (identity, box, every mesh's world matrix + vertex/index counts, identity props, LoadBearing, opening boxes) and an immutable shallow snapshot of every raw hit per pair (`mA:eidA|mB:eidB`).

A run whose signature matches only recomputes pairs that involve a changed element; every other pair carries over — a previous hit is re-emitted as a fresh clone of its snapshot (new id/createdAt, so merge/classify/reconcile may mutate it), a previous miss stays a miss. Candidates are still visited in the same order, so the merged result equals a full run's exactly (proved in `tests/browser/office-clash-parity.mjs`). The memo is committed only by a run that finished (a failed chunk marks the run incomplete first), is dropped — never evicted — if it would exceed `_CC_RUNMEMO_MAX` snapshots, and is cleared on model delete/replace, project switch and local-engine runs. The old LRU `_pairResultCache` (raw objects by reference, evictable, mutated later by merge/classify — it could silently lose or double-annotate carried clashes) no longer exists.

Rule-derived severity (`_sevSource:'rule'`) is re-derived on every re-run by the reconciler; only AI/human verdicts are carried.

**Cost proportional to the change (2026-10-23, `tests/browser/rerun-cost.mjs`).** Change detection hashes every element each run, but the expensive parts are cached: the strided vertex sample per position attribute (`_ccVertexSampleHash`, valid while the attribute's `version` — bumped by `needsUpdate` — backing array and count are unchanged) and the props part per props object (`_ccPropsHash`, reused only while every hashed value is still `===`). An in-place geometry edit that does not bump the attribute version is not seen (three.js would not render it either). The pool and the chunk loop are sized by `_nWork` (pairs touching a changed element), not by the candidate count: an all-carried run, or one with at most `_DETECT_SMALL_WORK` (32) pairs to test, is one synchronous pass with no workers; carried pairs never pre-build JS BVHs. When a run recomputed nothing and emitted exactly the previous pairs (`emitKeys`), `classifyClashes` applies the previous run's per-row classification (`_ccRunMemo.classified`) instead of recomputing it. Profile fields: `pairs_recomputed`, `change_detect_ms`. Per-pair derived data (opening/provision status, roles, titles) lives in the snapshot, so it is computed only for recomputed pairs; merge and clustering stay global.

**First-run narrow phase (2026-10-23, `tests/browser/first-run-cost.mjs`).** The JS hit refinement (touch verdict, containment, depth) walks a JS BVH; it is no longer built a second time: `Engine.bvh_flat(id)` (end of `engine/src/lib.rs`) exports the Engine's tree pre-order and `_ccBvhFromFlat` rebuilds exactly the object tree `_buildBVHForTris` returns — used by the workers (after their self-check compares the export with the JS tree) and by the main thread for meshes the Engine already holds (`_ccWasmEngine.bvhFlat`, verified in the addon's engine self-check); only for all-finite meshes, any malformed export falls back to the JS build. `_buildBVHNode` sorts with `_bvhStableSort` (stable merge sort, same permutation as the comparator sort). `_estimatePenetrationDepthM` caches each mesh's extents on the box axes and its own face axes on the topology (`_ccOwnExtents`). Pool scheduling: 10-pair jobs; a free worker takes, within the oldest prefetch window, the job whose elements it already holds most (`pickJob`); two jobs posted ahead per worker; on a first run with >= `earlyMinElements` elements the pool is created before hashing/broad phase and adopted or terminated after it. `_ccNarrowPool.last.uniqueMB` vs `copiedMB` shows the per-worker duplication. Measured and rejected: engaging the pool on few-but-heavy pairs (slower than the main thread), the main thread taking queued jobs itself (delayed worker start-up), a worker JIT warm-up (no clear gain). Not changed: the min-distance traversal (a triangle-AABB prefilter cannot be proven never to skip a Möller near-coplanar hit).

**Clearance narrow phase (2026-10-23, `tests/clearance-exact.test.js`, `tests/browser/clearance-cost.mjs`).** Only work that provably cannot change a result is left out; same triangle pairs, order, strict update and tie winners as before on every path (JS, stateless WASM, Engine, worker pool, native). (1) Edge-edge skip: in the min-distance leaf loop (`_bvhMinDistTraverse` / `mesh_dist::traverse_min_dist`) `_ccEELowerSq` / `ee_lower_sq` bound every edge-edge sub-test of a triangle pair from the two triangle boxes (gaps shrunk by 1e-12 relative + 1e-12·max|coord|, sum by 1e-12; non-finite or < 1e-200 gives 0) — `_segSegDistSq` clamps its parameters to [0,1], so its points sit on the edges up to a few ulp; when the bound is >= the running best the 9 sub-tests are not evaluated (`_triTriDistSq(…, skipEE)`): a vertex test below best is then still the full minimum's first achiever. The Möller test and the 6 vertex tests always run. (2) The leaf loop stops once best reaches 0. (3) `_ccPairDismissed`: when the two elements' triangle root boxes (BVH comparisons, cached per triangle array) are disjoint and at least the pair's seed apart by the root test's own arithmetic, `_processCandidate` answers "no hit" / Infinity without the kernel and the pool does not get the pair (profile `pairs_dismissed`, `soft_dismissed`); the broad phase keeps per-axis gaps within the run's largest tolerance, so this mostly hits diagonal neighbours and pairs with a smaller type-pair tolerance. (4) Worker jobs carry per-pair seeds (`job.seeds`), so a worker runs exactly the main thread's search for that pair instead of one to the run's largest tolerance (the native pool keeps one seed per batch). Measured and left out because they cannot be proven exact: skipping a vertex-to-triangle test by box distance (Ericson's interior branch has no a-priori bound for slivers/degenerate triangles under rounding — 97 % of those tests would be skippable on the synthetic near-miss field), any node-level bound tighter than the box distance, best-first or seed-tightening reorderings (Möller can report near-coplanar separated triangles as hits, so a different visiting order or pruning can change which pairs are seen and the tie winner), and caching per-triangle planes/edges (identical but no measurable gain).

### 21.19b Provision for void (clashes through openings)

**Code reference:** `extractOpeningRecords` (loader/worker), `_ccOpeningStatusForPair`, `classifyOpening` in `clash-classification-core.js`.

web-ifc never streams `IfcOpeningElement`, but `GetFlatMesh(opening)` returns its geometry. For every `IfcRelVoidsElement` the loader stores each opening as a flat 15-number oriented box (`props.openings` on the host: centre, 3 unit axes, 3 half extents; scene space, 0.1 mm) — this survives the geo cache (whole `props` is serialised); geo caches written before this version carry no openings until the model is re-imported. After the engine reports a clash the *other* element's triangles are clipped to the host's AABB and tested against the host's openings (20 mm tolerance): whole region inside one opening = `opening:'provided'`; hard clash overlapping an opening but poking out = `'partial'` ("Opening too small"). Classification only — hard/soft detection is untouched. `rules.hideProvidedOpenings` (default on) hides provided clashes from the list behind an "N pass through provided openings — show" notice; they stay in state, reports and exports.

### 21.20 Walk-mode vertical ground-snap

**Code reference:** vertical-snap block in `_walkStep`.

Casts a ray downward from a bit above eye height, finds the closest floor/stair surface within step-up reach, and snaps camera Y so we stand on it at eye-height. Keeps stairs walkable while leaving walls free to pass through.

### 21.21 Walk-mode pointer lock timing

**Code reference:** end of `_walkEnter`.

Pointer lock CAN'T be requested in `_walkEnter` — it runs from a React `useEffect` that fires after the click event has completed, so the browser sees no active user gesture and silently rejects the lock. The canvas `mousedown` handler takes the first click and locks instantly.

### 21.22 Run Detection modal + pre-run placement sanity

**Code reference:** RunDetectionModal + `_ccPlacementWarnings`.

Single entry point for clash setup. Wraps the existing `ClashRulesPanel` (Quick Run + Advanced) and `StandardsPanel` (default clearance, IFC type-pair rules, discipline-pair rules) so all detection setup lives behind one button.

Pre-run placement sanity: geolocation never enters the clash math — but if two federated models disagree on base point or CRS they won't overlap, and the run quietly finds nothing. `_ccPlacementWarnings` flags that before a detection run is wasted.

### 21.23 Memory-diagnostic breakdown

**Code reference:** `_ccMemDiag()`.

Gathers a diagnostic breakdown of where the JS heap is going so a `[Memory]` report is actionable instead of just "5.9 GB total". Every probe is defensive — renderer / web-ifc / caches may be absent. Returns markdown lines.

Big suspects for heap >> file size: web-ifc WASM linear memory (grows to peak parse size, never shrinks — even after `CloseModel`), per-element retained CPU geometry + three-mesh-bvh boundsTrees (~2× the raw geometry), and material/geometry clones from render styles.

### 21.24 Section gizmos — viewer-gizmo-core.js (screen-constant, token colours)

**Code reference:** `viewer-gizmo-core.js` (`S.gz` = `create()`), `_sectionVisFit()`, the section-box effect (`S._sboxLayout`), `S.gz.update()` in the tick.

All section handles are built in PIXEL units (`buildArrow` / `buildTab` / `buildArc`) and registered with `S.gz.track()`; the tick calls `S.gz.update(camera, viewportHeight)`, which sets each tracked handle's scale to `pxScale()` = world length of 1 px at its depth (perspective: view-space depth · tan(fov/2); ortho: frustum height / zoom) and billboards the box tabs. Objects that leave the scene drop out of the registry, so there is nothing to unregister. Colours come only from DESIGN.md tokens through a cached `getComputedStyle` reader (`STYLES`: idle neutral, `--accent` on hover / drag only); a `MutationObserver` on `data-theme` repaints every tracked part. `tests/viewer-gizmo-core.test.js`, `tests/browser/section-gizmo.mjs`.

**Section plane:** ONE gizmo (arrow along the plane normal + rotate ring at its base); the former second gizmo (`TransformControls`, anchored at mid-height with a 1e6-long helper line) is gone. `_sectionVisFit(S, vis, n, p)` builds or refits the visual: the outline is the model box (building grid, `_ccPlanFrame`) cut by the plane (`planeOutline`: box-edge ∩ plane → in-plane extents along `planeBasis` u/v, +4 % per side growing with the cut-to-far-corner gap, capped at 1.2×), and the gizmo sits at its centre ON the plane. Axis, picked and rotated planes share this rule, so the sheet never hangs beside the model.

**Section box:** 1 px edges, six flat 12 px face tabs (drag = closest-point face drag, §21.13) and a 28 px quarter arc on the top corner nearest the camera (drag = rotate about up). Built once per enable; `S._sboxLayout(sb)` re-positions them on every change, so hover / active states survive a drag.

### 21.25 Rendered lighting — original intensities (no ×π)

**Code reference:** the HemisphereLight / DirectionalLight constructors in render-style setup.

Light intensities use their original (pre-bump) calibrated values. The ×π multiplier shipped initially overshot — that conversion is only correct for projects that had `physicallyCorrectLights=true` before r155. ClashControl was on the legacy default, so values translate ~directly. Hot-fixed back to original after user reported "rendered is too bright".

### 21.26 Section-pick — click a face / Alt-click shortcut

**Code reference:** picker's section-pick branch.

Click any surface to use it as a section plane. Triggered either by the toolbar "Make Section" mode (`_ccSectionPickPending` flag) or as a one-step shortcut by holding Alt while clicking a face. Borrowed from Onshape / Trimble Connect / Shapr3D. Alt-shortcut is blocked while a measure tool is active — Alt is already used there for throwaway dims and the endpoint-to-area shortcut.

`sectionCustom` is stored as `[x,y,z]` arrays, not `{x,y,z}` objects — the right-click context menu and drag handlers expect arrays. An earlier object shape made the plane build with `Vector3(undefined,...)` → (0,0,0) → degenerate plane → no clipping.

### 21.27 Measure-mode Alt-click — extend length into area polygon

**Code reference:** measure-pick branch's Alt+endpoint shortcut.

When the measure tool is active and the user hovers a previously placed length endpoint, the "Alt+click → trace area" hint appears. Alt-clicking continues tracing an area polygon from that edge.

Gated on measure mode active + no in-progress measurement so it doesn't conflict with throwaway-dim alt-clicks. Must come before the section-pick Alt handler so endpoints take priority.

The chained area mode sets the `_ccChainedArea` flag so the area commit skips `_registerMeasurementGeo` — the committed length line sits between old dots and new dots in the array, which breaks slice arithmetic for drag-edit. Acceptable tradeoff.

### 21.28 Active-clash 3D pin removed

**Code reference:** `window._ccShowActiveClashMarker` / `_ccRemoveActiveClashMarker`.

The legacy active-clash 3D pin (two intersecting forest-green rings) overlapped the new Points hotspot at the same location whenever the user selected a clash, creating "two markers" for one element. The EdgesGeometry outline on the selected elements + the Points dot now carry the same information, so the 3D pin geometry is suppressed. The function is kept to preserve the orbit-target side effect every call-site relies on.

### 21.29 Snap engine — vertex > midpoint > edge > face

**Code reference:** `viewer-pick-core.js` (`snap`, `hitMatrix`, `firstVisibleHit`); `_ccComputeSnap` in index.html is a thin wrapper (projection, clip planes, occlusion ray).

Candidates come from the FEATURE edges of the hit element's triangles near the hit point (boundary, non-manifold or crease > 20°; a diagonal shared by two coplanar triangles is not an edge): their endpoints (vertex), midpoints and the closest point on the edge (edge, perspective-correct). Within 12 px of the cursor: vertex first, then midpoint (within 6 px), then edge, else the raw face point. Work is capped (triangle AABB vs a sphere of ~3× the snap radius around the hit, at most 20k triangles in a window around the hit face). The element's world matrix includes the InstancedMesh instance matrix or the BatchedMesh batch-instance matrix (and only the batch instance's geometry range is read) — without it batched elements always read "Surface". Points cut away by `window._ccActivePlanes` are never candidates; the winning candidate is checked with one ray against the hit object so a back corner of the same element cannot win (up to 3 checks; each corner is considered once). Hover, measure-drag and the click pick all take the first VISIBLE hit (`firstVisibleHit`: visible object and ancestors, not ghosted, not clipped) — the same filter the orbit's `_pickSurfacePoint` uses; all of them query the scene pick index (§21.47). Glyph colours are `currentColor` = `--accent` / `--accent-contrast`. Tests: `tests/viewer-pick-core.test.js`, `tests/browser/measure-snap.mjs`.

### 21.30 Chunk-merge per-element hide — REMOVED

Removed with chunk-merge. The hide source union (`window._ccHiddenReg`) is kept since it's still consulted by the per-element hide path.

### 21.31 Chunk-merge color-by-class — REMOVED

Removed with chunk-merge.

### 21.32 Race-safe model dedup in the reducer

**Code reference:** the `ADD_MODEL` case in the reducer.

The reducer is the single serialization point, so a concurrent same-name (or same-id) load that slipped past the check-then-act guard in the loader is collapsed here into a replace rather than a second copy. This is what caused "4 files → 8 models" — two in-flight loads of the same file both saw no existing match in `window._ccLatestState` and both dispatched `ADD_MODEL`.

### 21.33 Imperative section-plane drag

**Code reference:** `_secPlaneLiveMove()`.

Moves the section plane imperatively during a drag — the live clip plane (shared by reference with every model material), the outline and the gizmo together via `_sectionVisFit` — then `invalidate()`; state is committed once on `mouseup`. Dispatching on every `mousemove` round-trips through a full rebuild + per-material clip reassignment and lags behind the cursor. Rotation pivots on the gizmo (a point on the plane at the outline centre) with `pos` reset to 0.5, so rotating never shifts the plane.

### 21.34 Section-plane handle group — constant on-screen size

Superseded by §21.24 (`S.gz.update`): the arrow group is a tracked pixel-unit handle; the outline stays world-sized (it is the real cut).

### 21.35 Section rotation ring — always around the plane normal

**Code reference:** `buildArrow` in `viewer-gizmo-core.js` (ring at the arrow's base, local XY plane).

The ring always circles the plane normal, like the arrow points along it, whatever the plane's orientation (owner's call 2026-10-28). It used to be re-oriented every frame to lie flat (axis = world up) on a vertical plane to mirror the drag motion; that read as a ring belonging to a different face. Dragging the ring still spins the plane about world up (horizontal mouse motion).

### 21.36 Per-material clipping (instead of global)

**Code reference:** `S.renderer.clippingPlanes` reset + per-material assignment.

Setting clip planes on each model mesh material instead of globally means gizmos / helpers / visualization objects (no expressId) are NEVER clipped and always render — section-box handles stay visible. The render loop and render-style effect both call this through the dep array so newly-swapped style materials pick up the planes automatically.

**One owner:** `_ccApplyActiveClipping(S, s)` is the only caller of `_ccApplySectionMaterialPlanes`. The section-plane effect stores `S._sectionPlanes`, the section-box effect `S._sboxPlanes`; each then calls the owner, which applies their union (a plane added while the box is on clips together with it) and publishes it as `window._ccActivePlanes` for click/hover/snap filtering. Turning the box on replaces a plane (reducer); turning it off keeps a plane added since, and clipping goes straight back to that plane. Covered by `tests/browser/section-gizmo.mjs` and `tests/section-clipping-wiring.test.js`.

### 21.37 Floor-plan cut-plane arrow — clippingPlanes:[] required

**Code reference:** floor-plan drag handle build.

The floor-plan arrow is the shared `buildArrow` (no ring), tracked by `S.gz` like the section gizmo, on a model-sized sheet (`outline` style). `clippingPlanes:[]` on its materials is critical — the floor-plan clipping plane removes everything above the cut and the arrow extends UP from it. Drag speed uses `S.gz.pxScale` so 1 px of mouse ≈ 1 px of motion.

### 21.38 cc-render-frame timing — before render(), not after

**Code reference:** the `cc-render-frame` dispatch in the main render loop.

Fires before `renderer.render()` so sibling addons (splat overlay etc.) get their per-frame update call first. Spark's `SplatMesh.frameUpdate(camera, renderer)` sorts splats by camera distance and uploads GPU state; if it runs AFTER the render, the next frame uses stale data and the splat appears invisible until the camera moves again.

### 21.39 Hidden Line style — opaque Lambert + glass

**Code reference:** Hidden Line branch in the render-style switcher.

A single shared `MeshLambertMaterial` for opaque elements + a per-mesh translucent material for glass. Curtain walls and windows read as see-through line drawings instead of solid gray boxes. Glass detection mirrors the Shaded branch; the monochrome shared mat is used for everything else, so perf cost is bounded to the small glass subset.

### 21.40 Rendered style — IFC colour respected

**Code reference:** the rendered-style material constructor.

Photorealistic respects the IFC-exported colour from the source software (Revit / ArchiCAD / etc.) — `origColor` came from `placed.color`, which is the resolved `IfcSurfaceStyle` colour. Material name and IFC type only inform PBR characteristics (roughness, metalness, glass transparency); the colour itself is whatever the architect set in their authoring tool.

### 21.41 Conflicts panel — progressive reveal

**Code reference:** `VirtualList`'s reveal state machine.

Renders the first `INITIAL_REVEAL` items immediately so the panel paints fast; expands to the full list after a paint frame. Critical at 10k+ clashes — the upstream `groupAndSort` / sort / group-bucket pass is O(N) on every render, and pushing it past first paint makes tab switching feel instant instead of stalling for hundreds of ms.

### 21.42 Conflicts panel — IssueRow memoization

**Code reference:** `IssueRow = React.memo(IssueRow);`.

Memo by shallow prop equality so visible rows don't re-render on every `VirtualList` scroll / parent state change. The row is heavy (storey label, dot colour, status pill, expandable detail block) and rendering 15 of them on every scroll tick is what made the panel feel laggy at 10k+ clashes. `item` identity stays stable in the reducer when nothing about that clash changes.

### 21.43 _ccDebugInstancing — collision detection

**Code reference:** `window._ccDebugInstancing()`.

Walks every mesh on every loaded element and reports whether `_instKey` is set, distinct-key count, largest group sizes, and a few sample keys. Also samples up to 4 meshes per InstancedMesh group and compares their local bbox extents — if two share a key but have measurably different bboxes (>5cm in any axis), that IS a real collision, flagged as `suspectCollisions` with a console warning telling the user how to opt out (`localStorage.cc_restoreInstancing = 'off'`).

### 21.44 Memory-warning modal — privacy by design

**Code reference:** `MemoryWarningModal`.

Model names are NEVER included in diagnostic reports — privacy by design. Model names often expose client/project identifiers ("669001A_..._BWK_..."). The opt-in checkbox has been removed; the `includeNames = false` constant survives so the report-generator branch remains unchanged.

### 21.45 Clash review — an action costs what it changes

**Code reference:** `VirtualList` (`CC_WINDOWED_GROUPED_MIN`, `_ccStabilizeGroups`, `_ccPatchElementGroups`), `ConflictGroupHeader`, `_ccTriageIncremental`, `_ccListItemPasses` (`_ccPassCache`), `_ccReviewModel` (`_ccGroupSummaryCached`, `_ccReviewItemCache`), `_ccCloneListCached`, `storage-core.js estimateRecordBytes(v, sizeCache)`; test `tests/browser/action-cost.mjs`.

Rule: a small state change must not recompute or re-render everything.
- **Bounded DOM.** A grouped list above 50 items always renders windowed (only visible headers/rows + overscan are mounted), independent of the clash count. Headers are a memoised component with a stable toggle; rows get `autoHighlight`/`autoFlyTo` booleans, not the prefs object.
- **Identity is the cache key.** Clashes are immutable state (an edit makes a new object), so per-clash work is cached in WeakMaps keyed by the clash object: element keys, the filter verdict (+ filters/visibility/rules/facet row), the search text, the save clone and its byte size. Group objects keep their identity while their members are unchanged, so header summaries, review items and overview cards are reused.
- **Incremental paths.** One status/assignee edit: the triage model refiles only the replaced clashes (falls back to a full rebuild when a copy-detection input — type, element ids, boxes, overlap volume — changed or > 256 clashes changed); root-cause groups swap the new objects in when grouping and in-group order are unaffected (element keys/types, severity, depth).
- **UI-only state never persists.** Filters/search, hover, selection, scroll and expanded groups are not autosave inputs; autosave is debounced 2 s and run at idle, and clones/sizes only what changed.
- **Closed means not built.** "Run details" and the filter dropdown lists are computed only while open.
- Anyone mutating a clash object in place after it is in state breaks these caches — make a new object instead.
- Render counts for tests: `?ccRenderCount=1` exposes `window.__ccRenderCount` ({rows, headers, cards}).

### 21.46 Federation memory — one copy of everything (leanMemory)

**Code reference:** `_ccShareBatchArrays`, `_ccBatchPathological`, `_ccArrayBytes`/`_ccComputeResidencyLedger`, `_bvhLRUAccount`/`_ccCacheBudgetForRun`, `_ccIfcMemBatch`/`_ccIfcLoadMem`, `_ccLoadPreview` `streamEnded`, `_recordSnap`, `clash-reconciliation-core.js`; safety flag `leanMemory` (default on, `?ccSafety=-leanMemory`); test `tests/browser/memory-federation.mjs`.

Rule: remove true duplicates and data that is provably no longer needed — never lower precision, simplify geometry or drop anything a feature reads.
- **Batched geometry has ONE CPU copy.** `BatchedMesh.addGeometry` copies a source geometry's vertex attributes verbatim (`TypedArray#set` when the array types match) into the batch's arrays; the off-scene source geometry (`element.meshes[]` — engine, picking, snapping, export, geo cache) then reads `position`/`normal` through a `subarray` view of the batch's array. The index stays separate (the batch's holds vertexStart-offset values). A geometry used by several plain meshes is added to its batch once (one range, one instance per mesh); window membership is measured as before. Anything not a verbatim copy (interleaved, other array type/itemSize/normalized) keeps its own array. Never transfer or detach a geometry array's `.buffer` — it may be the batch's. Memory reports charge a shared buffer once (`_ccArrayBytes`).
- **Detection caches are capped by bytes** as well as by count: each cached element carries its estimated bytes (world tris + verts + JS BVH nodes + topology, `el._ccCacheBytes`), the LRU map's `delete`/`clear` keep the total, and the cap is set at every run start from the heap headroom (35 % of `0.9 × jsHeapSizeLimit − used`, else deviceMemory; ≥ 64 MB; override `ClashControl.storage.bvhCache.setMaxBytes`). An evicted element re-extracts the same triangles / tree, so results never depend on the cap.
- **No per-run context outlives the run.** `window._ccNiceTypeLabel` used to be a closure created inside `_detectClashesCore`, which kept that run's whole closure context (raw result rows, candidates, per-run maps) alive until the next run; it is defined outside now. Don't store closures created inside `_detectClashesCore` anywhere long-lived.
- **Clash rows are fast-mode objects.** V8 keeps an object built by `Object.assign(target, {…two or more new keys})` / `Object.assign({}, row, {…})` of a ~50-field clash in dictionary mode (~3 KB); object spread with the same operands gives the same keys, order and values as a fast-mode object (~0.4 KB). The raw hit, the run-memo snapshot, the carried re-emit and the reconciled rows (`mergeDetectionResults`) use spread. Keep it that way for anything copied per clash.
- **Load-only data:** the progressive preview drops its geometry-table references when the parse result arrives (`streamEnded`; its chunks are already drawn).
- **Memory-aware IFC scheduling.** Before a second parse starts next to running ones, the batch projects the main-heap peak (used now + factor × bytes in flight incl. this file; factor 6, refined by the batch's measured peak ÷ bytes started). Over 70 % of the limit the batch goes serial for good: one file at a time, never sharded, the next parse only after the previous worker is gone (props merged). Commits stay in file order, so models/ids/element order are unchanged. Knob: `_ccIfcLoadMem.limitBytes` (tests), last decisions on `_ccIfcLoadMem.last`.
- Not done (reasons in the commit history): sharing the index (offset values), slimmer `Object3D` proxies (non-configurable `modelViewMatrix`/`normalMatrix`, exactness of lazily re-derived position/quaternion/scale), per-mesh render-style materials.

### 21.47 Scene pick index — picks cost what is under the cursor

**Code reference:** `viewer-pick-index.js` (`window._ccViewerPickIndex.create(THREE)`), `S.scenePick` next to `S.mg` in index.html, `visiblePredicate` in `viewer-pick-core.js`; tests `tests/viewer-pick-index.test.js`, `tests/browser/pick-index.mjs`.

Every ray against the models goes through `S.scenePick`: hover (raw nearest + first visible in one query), click (+ rooms-layer pass), measure snap and its occlusion ray (`firstVisibleOn`, one object), orbit cursor pivot (`_pickSurfacePoint`), section pick, right-click, measure drag-edit, occluder reveal, walk mode (collision / knee / gravity / teleport + footprint / hover / fly), the pegman floor pick and `addons/align.js`. Each call site keeps its own filter as a predicate (`{accept(hit), skip(object)}`), so the hit it uses is exactly what `raycaster.intersectObjects(S.mg.children, true)` + that filter returned before.
- **Index:** one BVH per model group (top-level child of `S.mg`) over padded WORLD boxes — one leaf per Mesh, per InstancedMesh instance, per BatchedMesh instance (median split, leaves of ≤ 8; not an octree: long thin members straddle cells). Objects with a non-standard raycast (Line, Points, Sprite, custom/no-op override, morph targets) are "always test" entries raycast every query, subtree included.
- **Query:** `first` is best-first by box entry distance and stops once the next box is entered strictly beyond the nearest accepted hit; `all` (click, occluders, short walk rays) collects every hit of the boxes the ray enters. The exact test is still three's own `Mesh.raycast` per candidate; InstancedMesh / BatchedMesh instances are raycast one at a time by a line-for-line copy of r180's loop bodies (incl. the InstancedMesh whole-sphere pre-check and BatchedMesh per-instance visible/active flags). Hits sort by (distance, model order, depth-first object order, instance id, push order) = three's stable sort, so ties come out identical. Boxes are padded 1e-6 relative, so no hit lies outside its box or before its entry distance (float32 storage stays conservative).
- **Sync (checked per query, cost ~ models + instanced/batched objects):** `S.mg.children` identity/order (load / unload / replace / park / restore — only the changed model rebuilds), `childadded`/`childremoved` on every container inside a model (ghost split-outs), matrixWorld of `S.mg`, containers and non-baked meshes, `instanceMatrix.version`/`count` (occluder hide, ghost hide/restore → refit), BatchedMesh matrix-texture version / instance + geometry counts. Visibility, ghosting, isolate, clipping, layers (rooms on layer 3) and batch per-instance visibility are read at query time. Code that moves baked geometry in place without any of these calls `S.scenePick.invalidate()`. A mesh that later gets (or loses) children of its own — no listener on it, listeners are on containers only to keep memory per mesh at zero — is caught by `installMeshChildHook` (installed once on `THREE.Object3D`: `add` / `remove` on a Mesh also dispatch `childadded` / `childremoved` with `subtree: true` on its nearest non-mesh ancestor; one property check per call). Fixed 2026-10-25; it never happened in the app's own code, but nothing prevented it (an addon, a future overlay). `tests/viewer-pick-index.test.js` (nested children, fails without the hook).
- **Re-entrant:** a predicate may query again (walk footprint check); each query takes its own heap.
- **Tests:** node fuzz (thousands of random rays over random meshes / instances / batches with exact duplicates for ties, axis-aligned rays, near/far, layers, hidden / ghosted / clipped, every sync path) vs the full raycast; browser grid × 12 states vs `S.scenePick.bruteForce = true` (test-only switch), snaps via real mousemove, and hover cost on a generated federation (~17k elements: median 3–4 ms → ~0.02 ms per hover query).

### 21.48 Triangle-level narrow phase — what was built, kept and rejected (2026-10-23)

**Code reference:** `engine/Cargo.toml` (opt-level), `engine/src/bvh.rs` `BvhNode::build`, `_buildBVHNode` / `_bvhStableSort`, `_ccRefineTraverse` + `_ccTriBox6`, `_ccMeshTopo`, `_jsIntersectBVH`; tests `engine/src/lib.rs` `bvh_build_equivalence_tests`, `tests/kernel-degenerate-bound.test.js`.

Rule: only changes that are faster with the same answer on every path (JS, stateless WASM, Engine, pool, native) were kept.
- **Kept — WASM built for speed.** Most of the Engine's narrow-phase time is registering meshes (BVH builds). `opt-level = "z"` → `3`: build ~2x faster, no f64 result changes (no fast-math / FMA contraction at any level), +11 KB wasm.
- **Kept — same tree, cheaper build (Rust + JS).** Per-triangle boxes (same running min / max, same bits incl. +-0), already-sorted ranges skipped (identity of a stable sort), Rust sorts (key, index) pairs, inline leaf indices, one allocation per child pair. NaN keys sort last in both engines (`nan_last` in `engine/src/bvh.rs`, `_ccNanLastCmp` in `index.html`; also the broad-phase sweep sort): a total preorder, so the stable sorts give one permutation and Rust's sort no longer panics — the old `a - b` / `unwrap_or(Equal)` comparator was no consistent order with NaN, panicked the WASM sort and left the instance unusable (2026-10-25; `tests/wasm-parity.test.js` NaN case, Rust `nan_*` tests). The pre-change build is kept as a test-only reference.
- **Kept — refinement.** `_ccRefineTraverse` skips triangle pairs whose boxes are more than tau (+0.1 %) apart: both `_ccTriDeep` certificates (transversal overlap, coplanar patch inside the prism over A) lie within tau of both triangles, so it returned false with no side effects for them (91 % of its calls on the dense fixture). `_ccMeshTopo` reuses stamped hash tables (same sizes, hash, probe order → same ids / slots / odd-edge order) and scans for odd edges only when there are any; `verts` is a Float32Array of the same values.
- **Kept — JS kernel.** The early-exit probe pass before the collect pass is gone (it was the collect pass's own prefix; Rust never had it).
- **Rejected — exact (orient3d) predicates in `_triTriTest`.** Fuzzed 120k near-degenerate pairs (vertex / edge / triangle near the other plane, vertex near an edge, at 0 / 50 / 500 m, plus slivers) against the oracle's exact `triTri`: the kernel disagrees often, but every disagreement is < 1 µm (< 15 µm on slivers) — a hit 1 µm apart in truth, a missed crossing 1 µm deep — and it is symmetric in argument order in every case. The pair decision works at tau = 0.1 mm and the oracle scores reported distances below 0.1 mm as 0, so no verdict or distance can move; exact predicates would only cost time. `tests/kernel-degenerate-bound.test.js` pins the bound and the symmetry.
- **Rejected — SAH BVH.** Built twice (3-axis 16-bin, then 1-axis 8-bin with child boxes / key bounds from the bins), JS == Rust node for node on every synthetic element. On the dense fixture it cut triangle tests ~30x (hit) / ~35x (min distance) and made the Engine's intersect ~4x and seeded min distance ~7x faster — but the build cost 2–3.5x the median build, and the build dominates first runs: the medium first run (hard + 50 mm) got slower on every path (pool-1 1995 → 2301 ms, main-js 1604 → 2420 ms). Worth revisiting only with a much cheaper SAH build or for clearance-heavy runs where the tree is reused.
- **Not built — nearest-first min-distance traversal.** ~37 % fewer triangle pairs on the near-miss field in a prototype, but the visiting order picks the winner among equal distances (reported closest points) and changes which pairs are pruned at rounding level, so it is not answer-identical (same reason as the clearance notes in §21.19).
- **Not built — WASM SIMD** (nothing above landed that it would accelerate enough to justify a second kernel variant).

### 21.49 Non-physical elements — one rule on every path

**Code reference:** `_ccIfcNonPhysical` / `_ccIfcNonPhysicalNoteIds` / `_ccIfcStubIds` (next to `_ccIfcStreamOrder`, serialized into the IFC worker), `loadIFC` + `_ifcWorkerMain` + `_ccDecodeIfcWorkerResult` (stubs = packed elements with `geoCount` 0), `_NON_PHYSICAL_TYPES` / `_ccIsNonPhysicalEl` (next to `_ccIsSpaceEl`), both broad-phase sweeps, `addons/local-engine.js`; tests `tests/non-physical-elements.test.js`, the differential harness's non-physical case.

IfcVirtualElement / IfcAnnotation / IfcGrid are not building parts. Before, the main-thread fallback skipped their geometry and kept stub elements, while the worker (the default path) decoded, packed, drew and clashed them, and kept no stubs at all (neither for them nor for rooms without geometry).
- **Loaders (identical by construction):** both call the same helpers. With any such element in the file, the stream runs over `_ccIfcStreamOrder`'s order minus them (`StreamMeshes`), so web-ifc never tessellates them — the expensive part; skipping in the callback only saved the copy-out. If the order probe cannot place every type, `StreamAllMeshes` runs and the callback drops them (same model). Files without them keep the plain `StreamAllMeshes` path, no probe. After the room pass: every in-scope one is noted `nonRenderable` (no `GetLine` per element — that cost more than it saved), then stub elements are appended — rooms without geometry, then the non-physical elements (props, storey, material, no meshes, empty box), in that order on both paths; a storey-scoped load keeps only the stubs on its storeys. Sharded loads: shard 0 does notes and stubs at global positions after the rooms; shards stream the order without them.
- **Never clash:** `_ccIsNonPhysicalEl` in both sweeps (JS + WASM input) and the snapshot context — so also when a source hands them geometry (GLB join strips it anyway; Revit drops grids by category; old caches). Rooms keep their own `includeSpaces` switch.
- **Visibility decision — kept hidden:** web-ifc 0.0.77 yields NO mesh for curve-based grids (`IfcGridAxis` polylines, FootPrint curve sets) or 2D annotations (polylines, text, fill areas) — measured on synthetic files — so "show grids as reference" needs a curve/line path neither loader has; the solids it does yield (3D annotation volumes, virtual boundaries) are not reference geometry worth drawing as building parts. Grids are read as data from their `IfcGridAxis` curves instead (§21.51).
- **Geo cache `np:1`:** worker-written caches drew these elements and lacked the stubs; `_ccGeoCacheLacksSpaces` re-parses them once when the source IFC is stored. `_ccRestoredGeoMatchesCache` accepts a stub's empty (±Infinity) box.
- **Found on the way:** the worker packed `props.typeId` in an `Int32Array`; IFC type codes reach 2^32, so IfcWall, IfcSpace, IfcVirtualElement … arrived negative. Now `Float64Array` (worker + shard merge); the differential harness compares every element's identity props, element order, stubs and the not-drawn report.
- **Cost (synthetic, generator `nonPhysical`):** 4 storeys × 20 walls + 12k non-physical boxes (5.5 MB): stream phase in node 166 → 31 ms (median of 5); browser worker `stats.loadTime` ~2.7–3.0 s → ~1.1–1.2 s (median of 3, two interleaved rounds, busy 4-core box). Mixed file with 2k of 7.8k elements non-physical: within noise.

### 21.50 First load — main-thread cost on the load path

**Code reference:** `_ccQuantizeNormalsI8` / `_ccPosBounds` (next to `_ccQuantizeNormalAttr` / `_ccGeoBounds`, serialized into the IFC worker), `_ccDecodeIfcWorkerResult` (`slice`, `_CC_DECODE_SLICE_MS`), `loadIFCWorker` (`_resultIn`, `_propsSeen`), `_ccLoadPreview` (`h.pending` / `h.flush`, `_frameMs`), `_frameCostPing` / `S._lastFrameMs` in the render loop, `_checkModelOverlap`; tests `tests/geo-bounds.test.js`, `tests/browser/progressive-load.mjs`, `tests/browser/ifc-worker-fallback-differential.mjs`, `tests/browser/memory-federation.mjs`.

Rule: the loaded scene and everything downstream stay identical (model digest, every mesh's matrices / geometry / bounds / material / instancing key, batching, the rendered frame, the clash list); only where and when the main thread does the work changes.
- **Normals and bounds in the worker.** The worker quantizes each unique geometry's normals to Int8 and computes its bounds (`_ccPosBounds`: [min, max, centre, radius] as float64) with the main thread's own functions, injected by `_getIFCWorkerUrl`; the entry travels as `{pos, nrm (Int8Array), idx, bb}`. The decode builds the same normalized Int8 attribute and `_ccGeoBounds(geo, bb)` sets the same box / sphere values (`tests/geo-bounds.test.js` checks `pre` against three). `window._ccQuantizeNormals === false` is passed to the worker (`qn`), which then sends Float32 normals as before. Int8 normals are a plain `BufferAttribute(int8, 3, true)` on both loaders — `Int8BufferAttribute` copies its array once more (same array type, itemSize and normalized flag).
- **Sliced decode.** The single-worker result is decoded in ~50 ms slices (`_ccYieldTask` between them) over the same loop in the same order, then instancing / batching as before. The load stays in `_ccActiveLoads`, so Cancel settles it as before; lazy props that arrive meanwhile are held by the caller until the commit (the gate already handled props before the in-order commit), and a worker error after the result only ends the props phase. The sharded path still decodes in one pass.
- **Preview: drawn lazily, paced on the real frame cost.** A preview batch only queues on its handle; right before a preview frame (`_inv`) every queued batch is merged into one chunk. Batches still queued when the file's result is decoded are dropped (`streamEnded`) — the model commits next, so they would have been built only to be torn down. The pacing measured `render()` only, but on a slow GPU or a software rasteriser most of a frame's cost lands after `render()` returns (compositor / GPU waits in the same task), so the "≤ 25 % of the time drawing" rule never held: `S._lastFrameMs` is now render start → the next task (a message posted from inside the frame task, only while loading) and the gap cap is 10 s (was 2 s). On a normal GPU the measured cost stays a few ms and nothing changes (gap 250 ms).
- **Overlap check:** `_checkModelOverlap` classified the new model's discipline on every commit; it is only needed when a near-total overlap is found, so it is computed then (same decision).
- **Rejected / not done:** skipping `applyMatrix4`'s decompose — the baked `matrix` is `compose(decompose(placement))`, not the placement itself, so setting it directly changes matrix bits; `expandByObject` → own box math (≈ 60 ms on 36k meshes, not worth a second implementation of three's box transform); avoiding the BatchedMesh copy (`addGeometry` copies every vertex once; the sources then view the batch — §21.46); deferring the console element profile (it reads props before the lazy merge, so its output would change).
- **Measured** (synthetic: `generateBuilding({scale:'large', seed:4242})` architecture + structure + MEP and `generateShardIfc({storeys:10, perStorey:1500, smallShare:true})`, 36,396 elements, one drop; headless Chromium with a software rasteriser on a shared 4-core box, so wall times are noisy — median of interleaved runs):
  | | before | after |
  |---|---|---|
  | load → all committed + props merged | 19.0 s | 10.9 s |
  | summed long tasks during load | 17.2 s | 7.2 s |
  | longest long task | 1.66 s | 1.30 s |
  | first input handled after the first model appears | 968 ms | 186 ms |
  | worst input delay during load | 1149 ms | 20 ms |

  Most of the "before" time was preview frames: each cost 1–3 s of main thread after `render()` returned while the pacing saw ~5 ms. With rendering stubbed out (JS cost only): load 6.6 → 6.7 s (worker-bound), summed long tasks 2.19 → 1.90 s, longest 830 → 543 ms (the sliced decode). Two-model federation (`generateShardIfc` × 2, 20 storeys × 1000, shared shapes, 38,512 elements): load 12.3 → 9.9 s, summed long tasks 10.9 → 7.6 s. Every run identical: deep model digest, every mesh's position / quaternion / scale / matrix / matrixWorld / flags / userData keys / geometry bounds, element boxes, instance matrices and the rendered frame (runtime culling flags `visible` / `_frustumCulled` / `_occlCulled` excluded — they follow the camera); `tests/browser/memory-federation.mjs` against the previous code (`MEM_FED_REF_ROOT`) also gives the identical clash list (40,775 clashes).
- **memory-federation's "after load" heap** is now read once two post-GC samples agree: after a fast load the geo-cache write (§21.46 / `idbSaveGeoCacheFresh`) can still be streaming 3 s later, and the old fixed wait then measured it (~710 MB vs the settled 427 MB, same on both code versions).

### 21.51 IFC grids — read as data, never clashed

**Code reference:** `extractGridAxes` / `ifcGeomReader` (serialized into the IFC worker; the fallback calls the same functions), `_ccGridLinesFromAxes`, `_ccSemanticModelFields` (`gridLines`), `_ccGridRef`, `_ccClashGrid` / `_ccClashLocation`, `_ccGridLinesAll` / `window._ccRefreshGridOverlay` / `window._ccGridBayForPoint` (viewer setup), the models effect (`S._gridsDrawn`), View menu "Show grids" (`prefs.showGridLines`); tests `tests/grid-axes-extract.test.js`, `tests/browser/grid-lines.mjs`.

- **One reader, both loaders.** `extractGridAxes(api, modelID)` walks every `IfcGrid` (U / V / W axes), evaluates each `IfcGridAxis` curve with the shared placement / curve reader (polyline, line, trimmed curve with point or parameter trims) and returns world points in file units with the axis tag, family and grid name. The worker sends them as `gridAxes`; the fallback resolves the same records, so both paths produce identical `gridLines` (browser test). The grid element itself stays a non-physical stub (§21.49).
- **`model.gridLines`** is the shared shape the Revit link already used: `{name, fam, grid, elev, pts:[x,z,…]}` in scene metres (x = X / unitScale, z = −Y / unitScale). Converted once per load result in `_ccSemanticModelFields`, whichever model-creation path asks first.
- **Overlay:** one line + one tag sprite per axis at the grid's elevation, rebuilt only when a visible model's `gridLines` array changes (identity compare in the models effect — the Revit bridge's own refresh call is gone). "Show grids" (View menu, shown only when a model has grids, persisted) toggles the group's visibility; nothing is rebuilt.
- **Clash location:** `_ccGridRef(lines, x, z)` picks the nearest axis of each family with a signed offset; `_ccClashGrid(c)` memoises its label per clash object until the set of grid lines changes, so a list render, a search keystroke or a report costs one lookup per clash once. `_ccClashLocation(c, storey)` → "Grid C-4 · Level 6" in the clash row, the clash report (column "Location", review cards) and the clash search; `get_clashes.gridBay` (Smart Bridge / MCP) uses the same lookup.
- **Geo cache (`gr:1`):** the cache record carries `gridAxes`, so park → restore and project reopen bring the grid lines back without a parse. A cache written before (no `gr`) is re-parsed once only when its stored IFC contains `IFCGRIDAXIS(` (`_ccIfcHasBytes`, one byte scan); other older caches restore as they are.
- **Not in BCF:** the topic description round-trips through import, so a location appended on export would be appended again on every re-export; the viewpoint already places the clash.

## 22. Companion-app port & protocol registry

One place for every localhost contract. The service worker deliberately
never intercepts localhost/127.0.0.1 (sw.js) — probes to absent apps must
fail silently.

| Port | App | Protocol | Client (this repo) | Server repo | Version contract |
|---|---|---|---|---|---|
| 19780 | Revit Connector | WebSocket + HTTP health GET / | `addons/revit-bridge.js` | ClashControlConnector | `EXPECTED_PROTOCOL_VERSION '1.0'`; semver handshake in status/pong, major mismatch hard-fails |
| 19800 | Local clash engine | HTTP: GET /status, POST /pair, GET+POST /update, POST /native/<session> | `addons/local-engine.js`, `addons/tauri-bridge.js` | ClashControlEngine | `/status` `native` must equal `NATIVE_API`; version change forces reconnect |
| 19802 | Smart Bridge ↔ browser | WebSocket (tool relay) | `addons/smart-bridge.js` | this repo: `smart-bridge-server.js` (released as `bridge-v*`) | `bridge-version.json`; addon checks GitHub releases for updates |
| 19803 | Smart Bridge chat/REST | HTTP: /chat, /llm/autodetect, /llm/config | `addons/smart-bridge.js`, Ask AI nudge | this repo: `smart-bridge-server.js` | /llm/autodetect 404 ⇒ pre-0.3.0 Connector, addon falls back to manual presets |
| 49100–49115 | OpenAEC siblings (open-pointcloud-studio) | HTTP: /health probe, parallel port scan | `addons/openaec-bridge.js` | open-pointcloud-studio | `s.openaecBridge` state only; no UI consumer yet |
| 11434 / 1234 / 8080 / 1337 | User's local LLMs (Ollama / LM Studio / llama.cpp / Jan) | OpenAI-compatible /v1/* | via Smart Bridge `/llm/autodetect` (browser can't reach them: mixed content) | third-party | `llmEndpointUrl()` appends paths, never replaces base path prefixes |

Rule: a new companion app claims the next free 198xx port, gets a row here,
and its probe failures must be silent (guard + catch, no unhandled rejections).

## 23. Content-Security-Policy: why there is no `script-src`

Decision (2026-10): `vercel.json` ships only the CSP directives that cannot
break the app: `frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'`.
The one `<form>` (index.html, a Preact `onSubmit` handler) has no cross-origin
action, there are no `<object>`/`<embed>`/`<base>` elements, so these are safe.

A `script-src` is deliberately NOT set, because a robust one needs a build step:

- The core is one ~34k-line inline `<script>` that changes on nearly every commit.
  A `sha256-` allow-list entry would go stale on each edit (CI bump-version also
  rewrites index.html), and the project forbids build tooling. `'unsafe-inline'` would
  make `script-src` nearly worthless against XSS, so it is not worth the churn.
- Several other inline scripts and `type=importmap`/`type=module` blocks exist, and
  addons are injected at runtime from same-origin URLs.
- The print/report popups (`window.open` + `document.write`) inherit the opener
  CSP and use inline `onclick="window.print()"`; strict `script-src` would break them.
- web-ifc / WASM engines need `'wasm-unsafe-eval'`, and runtime-loaded CDN modules
  (Spark.js, 3DTilesRenderer) come from several origins.

Mitigations in place instead: SRI on all classic CDN scripts (`scripts/generate-sri.js
--check`), `esc()` on every interpolated string in generated HTML reports
(`tests/report-escaping-wiring.test.js`), exact-match CORS allow-list on `/api/*`.
Revisit if a build/hash-injection step ever exists (e.g. CI computing inline-script
hashes into vercel.json at deploy time).

### 21.52 Storey elevations — metres, per model

**Code reference:** the "Storey units" block in `index.html` (`_ccStoreyUnitScale`, `_ccStoreyElevM`, `_ccCollectStoreys`, `_ccStoreyElevByName`, `_ccDetectUnitScale`, `_ccFormatElev`, `_ccElevInUnit`); tests `tests/storey-units.test.js`, `tests/browser/storey-units.mjs` (generator `units:'mm'`, `placeStoreys`).

`model.storeyData[i].elevation` stays the raw IFC value in that file's own length unit. It is converted to metres in ONE place, with that model's unit: the `unitScaleOverride` pref (one unit for every model) > the declared LENGTHUNIT (`stats.unitScale`) > the storey-spacing heuristic on that model's OWN storeys (fewer than two: its element-box height). Before, one unit (the first model's) was applied to the whole federation and storeys were merged by name on raw values, so a mm model next to a m model averaged 3000 and 3 to 1501.5 and the plan cut, labels and sheets were wrong.
- `_ccCollectStoreys(models)` returns levels in metres, merged across models by name within `STOREY_MERGE_TOL_M` (1 m; same name further apart stays two levels). A level whose storeys share one unit averages the raw values and converts once, so a single model or a same-unit federation gets bit-for-bit the metres it had (raw × 1/unit).
- Everything downstream is metres: `floorPlan.elevation` (cut = elevation + cutHeight, no factor; ctrl-wheel and the cut-arrow drag in metres; it already was metres when it came from `s.floors` or the smart-bridge `set_section_at`, which the old factor shrank for mm models), `sheet.elevation` (`_ccMakeSheet` takes metres; `_storeyElevation` is the display value; legacy sheets without `_geoFactor` are still migrated), sheet clash pins (were multiplied by the factor a second time), walk entry / walk storey picker (used raw mm as metres), the clash-filter level list, the NL context levels, the sidebar level list, the plan floor picker, the DXF export of an active floor plan, smart-bridge `list_storeys` / `create_2d_sheet` / `walk_mode` / `get_levels.elevationM` (was multiplied instead of divided) — the addon reaches the core through `window._ccCollectStoreys` / `window._ccStoreyElevM` (the bare names were never visible to it).
- The triage storey normaliser gets each model's resolved unit; the element quantity panel formats a quantity in its OWN model's unit.
- Display: `_ccDetectUnitScale` is presentation only — override > the unit most models declare (tie: the first) > the most common per-model heuristic; `_ccFormatElev(metres, unit)` snaps the converted value to 1e-6 so a label reads as it did from the raw value (3 m → "3000 mm"). Title blocks (canvas / SVG / DXF / print) format `sheet.elevation` with `sheet._unitScale`.

### 21.53 Persistence costs what changed

**Code reference:** `idbSaveProjectData` / `idbGetProjectData` / `idbDeleteProjectData` / `_ccProjPageMemo`, `_ccReadIdbInventory` (page keys), `storage-core.js` `planProjectPages` / `assembleProjectRecord` / `foldProjectRows` / `PROJECT_PAGE_SIZE`, `_saveCurrentProjectData` (`_ccModelMeta` / `_ccModelMetaSig`), `idbGetProjectFile`, `_ccFileSidecar`, `_ccRestoreModelGeometry(id, cached, getEntry)`, `_ccLsRemoved` (`cc-ls-removed`), `addons/training-data.js` (`_clashMem`), `addons/shared-project.js` (`_sharedLastSynced`); tests `tests/project-pages.test.js`, `tests/park-restore-io.test.js`, `tests/training-store-memory.test.js`, `tests/project-autopersist.test.js`, `tests/shared-project-safety.test.js`, `tests/browser/project-pages.mjs`, `tests/browser/action-cost.mjs`.

Rule: a save, sync or restore reads and writes what the action changed, not everything the project holds.
- **Project record = header + pages.** The `projects` store holds a header keyed by the project id (rules, filters, model meta, sheets, … and `_ccPages: {v, size, clashes, issues}`) and pages of 128 clashes / issues keyed `[projectId, 'c'|'i', n]` (`{id, items, bytes}`). Array keys sort after every string key, so they never collide with a project id, and `[pid] … [pid, []]` is the range of one project's pages. A save diffs the identity-stable clones (`_ccCloneListCached`) per page position against what the previous save wrote and puts only the changed pages + the header; an insertion/reorder rewrites the pages it shifts, a shorter list deletes the tail. Header, puts and deletes are ONE transaction, so header and pages always match.
- **The memo is optimistic.** `_ccProjPageMemo` is set when the transaction is created (transactions on one store commit in creation order, so the next save diffs against what this one writes, even while it is in flight) and cleared on any failure — the next save then rewrites every page after deleting the project's page range. No memo (first save after a load, project switch) = full write.
- **Old single-record projects** (no `_ccPages`) are read as they are and become pages on their first save (full write, the clashes leave the header). `assembleProjectRecord` returns the same fields the single record had (`id`, header fields, `clashes`, `issues`, `bytes` = header + pages).
- **Flush:** the transaction calls `tx.commit()` after queuing its requests. Without it a pagehide/visibility flush of an edit made right before a reload was lost (also before pages: `tests/browser/project-pages.mjs`).
- **Accounting:** the storage inventory keys its index lookup so array keys can't collide, and folds header + page rows into one row per project (`foldProjectRows`), so report, budget and eviction see one project with its full size. Project delete removes the header and the page range.
- **Autosave inputs:** models are persisted only as `modelMeta`, so the autosave effect and the `storageAutosaveGate` memo key on `_ccModelMetaSig(s.models)` (cached per models array), not on `s.models` identity: a storey hide or other non-persisted model change saves nothing; a visibility toggle/rename writes the header only. A failed write (`'failed'`) does not record the gate memo.
- **Park/restore reads one file, only when needed.** `idbGetProjectFile(pid, id)` is a single get by id (park guard, reload-in-full, restore) — never `getAll` of the project's IFC buffers. Restore reads the cache first and calls `getEntry()` only where the cache-vs-cold-parse policy needs the IFC (no usable cache, flags that need the source scanned, cold-parse fallback) or when the record may carry a Revit sidecar: `_ccFileSidecar[id]` is noted wherever this session reads/writes a file record; unknown ids read it.
- **Training store in memory.** `addons/training-data.js` keeps the parsed clash training store (write-through; localStorage content unchanged, the new record is normalised through JSON so memory equals a fresh parse). Dropped on a `storage` event, on `cc-ls-removed` (core: Clear training data, the localStorage quota pruner) and after a failed write.
- **Shared folder sync** skips a tick (no read, no write, no dispatch) when the slices it writes have the identities of its last write and the file's `lastModified`/`size` (metadata only) are what that write left; Sync Now forces. `MERGE_COMMENTS` returns the same state when nothing is new, or every tick would look like a change. (Superseded by the change-log redesign, §21.55.)
- Large synthetic federation (3 models, 21,982 elements, 13,716 clashes): per status edit 1 put of ~17.5 MB / 260–340 ms long task → 1 page + header, 2.6–5 ms of puts, no long task; visibility toggle / rename ~280–400 ms → 0.2–0.3 ms; storey hide ~280 ms → no write; restore of one parked model read 23.4 MB of IFC (every file) → 0; an idle shared-sync tick ~280–340 ms of stringify + a file read + 3–4 dispatches → nothing; the training count parsed the store on every edit (10–20 ms) → 0. The first save after a load or detection still writes everything once.

### 21.54 Scene and review actions cost what they touch

**Code reference:** "Per-model mesh lookup" block next to `_ccBatchApplyVisibility` in `index.html` (`_ccMeshIndexBuild` / `_ccMeshesByEid` / `_ccBatchesUnder` / `_ccBatchSlots`, `_ccBatchApplySlot`, `_ccEidTypeMap`), `_findMeshByRef`, `_flyToElements`, the ghost block (`ghostOthers` / `_ghostDelta` / `unghostAll`), `_ccTempHideCore`, the Viewer's `meshKey` / `visKey`, the split render-style effects, `_ccPlanFrame`, `_showClashMarkers` (`_ccMarkerClashesSame`), `_ccTriageModel` (`_ccTriageModelsSig`, `_ccTriageRowCache`), `_ccReviewModel`, `_ccSearchNarrows`, IssuePanel / VirtualList memos (`_ccStableModels`); counters `window._ccListPerfCounters.{triageFull,triageInc,reviewBuild,clashMarkers}`; tests `tests/scene-action-cost.test.js`, `tests/browser/scene-action-cost.mjs`.

Rule (the §21.45 rule applied to the 3D scene): an action costs what it changes. Selecting, isolating or hiding one element, renaming or hiding a model, a theme toggle or a keystroke must not walk every mesh, every batched instance or every clash. Every shortcut gives exactly the result of the old full pass — the browser test compares state and pixels against the full path in the same page.
- **Mesh lookup.** One index per model group (top-level child of `S.mg`): `String(expressId)` → the scene meshes in depth-first order, built when the [s.models] effect adds the group and dropped with it. It follows the group by itself: a ghost split-out appended to the group (`userData._splitOut`) is added / removed in place; any other `childadded` / `childremoved` inside the model marks it dirty and the next lookup rebuilds it (one walk of that model). `_findMeshByRef`, `_flyToElements` (same meshes, same `expandByObject` box), temp hide / restore and the ghost delta read it; the off-scene proxy fallback for batched elements is unchanged. A mesh that later gets mesh children of its own marks it dirty through the same hook as the pick index (§21.47, `subtree` events always rebuild — the split-out fast path never reads them); fuzzed in `tests/scene-action-cost.test.js`.
- **Batch visibility per slot.** `_ccBatchApplySlot` is the one rule (class / storey / temp, plus `userData._ccGhostSplit`: a slot split out as a real mesh while ghosted stays hidden underneath it — a full apply used to re-show it under a temp hide). `_ccBatchApplyVisibility(root, eids)` with eids writes only those expressIds' slots (per-batch slot map built once from `batchExprIds`); temp hide / unhide / undo pass the expressIds they changed. Storey and class hides still apply per model / scene (they change many slots).
- **Ghost delta.** The first `ghostOthers` walks the scene once. While ghosted (same scene: no model added, removed or swapped, no index rebuilt), the next one only restores the meshes that became kept and ghosts the ones that stopped being kept; when the kept slots of any batch / instanced mesh change, every split-out is recreated in traversal order, as a full re-ghost would (same draw order: equal-depth split-outs sort by object id). Hover is reset as before. `unghostAll` rejoins split slots one by one instead of a full pass per batch.
- **Render style** is two effects. Lights / ground / grid: style, theme (the theme effect re-shows the grid), `visKey` (meshes + visibility: model box, ground), light settings, plan mode. Material swap: style, plan mode, the theme only for 'standard' and plan (the only styles coloured by it), the ambient factor only for 'rendered', and `meshKey` (a version bumped when a model is added / removed or its meshes / elements array is replaced or resized). A rename, colour, storey hide, visibility toggle or a theme toggle in Shaded swaps no material and walks no mesh. Glass detection reads the type of the element in the mesh's OWN model (`_ccEidTypeMap`, built only for the styles that ask; expressIds repeat across models, the old single map let the last model win). A ghosted mesh keeps its ghost look through a style change, but unghost now restores the current style's material (before, the next unrelated model change did that).
- **Sections.** The section-plane effect keys on `visKey` (the plan frame and the cut lines read the visible models) and does nothing when no plane is on now or before; the section-box effect keys on `meshKey`. A plane that stays on is refitted in place (`_sectionVisFit` with the existing visual), and the cut lines keep their material: disposing a material drops its GL program, and the identical replacement was recompiled on every toggle (the grid material on a theme toggle likewise). `_ccPlanFrame` keeps up to 8 frames on `state3d` (it used to live in a render-local variable, so even the one cached frame died with the next render): toggling a model off and on with a section active reuses the frame instead of re-reading every wall vertex. The key carries each elements array's identity and the reference-layer box.
- **Triage / review.** `_ccTriageModel` keys on the model fields it reads (`_ccTriageModelsSig`: id, visible, name, storeyData identity, storey unit) — a colour, discipline, storey hide or lazy-props update keeps the model. When only the models changed, the buckets (clash + rules), the storey normaliser (ids, storeys, units) and every facet row whose inputs are unchanged (`_ccTriageRowCache`: bucket map, normaliser, the two model names; a rename patches only `modelPair` via `modelPairValue`) are reused, so a visibility toggle refiles nothing. `_ccReviewModel` keys on the triage model's identity instead of `s.models`. IssuePanel: `visibleModelIds` keys on the visible-id string, the list's models array (`_ccStableModels`) changes only with id / name / elements / props version (rows ignore the name), the VirtualList regroups on the models only for a 'model' grouping.
- **One edit, live state:** the incremental triage path updates bucket map / visible / index / row map in place when it serves the state being rendered (`_ccLatestState.clashes`); any other caller gets copies, so the live model is never rewritten for a stale state.
- **Search narrowing.** When the new search only narrows the previous one (`_ccSearchNarrows`: every other filter identical, every old token implied by a new one under `_ccFilterTextMatches`' rules — substring of the token / its #-less form, the plural rule, never an all-digit token that can match the item number alone; 'floor' → 'level' normalisation happens before the test), the list and the review set filter the previous result. Sound by construction, fuzzed in the node test.
- **Search keystroke, profiled (2026-10-25).** On the 13.7k-clash building the narrowing path did help, but each keystroke still (1) re-tested every remaining clash against every token — "wall" again on each letter of "duct"; (2) when it did not narrow (the first letter), looked up the bucket of all 13.7k clashes to find the ~4.3k review ones; (3) rebuilt the model-pair label (sort + join of two names) for every clash before the search-text cache was even consulted; (4) counted every clash for the mobile nav badge on every App render; and (5) grouped twice (list + review, see "Grouped once"). Now: a clash that passed the previous search is tested only against the tokens the new query adds (`_ccSearchStep`: narrows + `extraQ`, inside `_ccListItemPassesRest`; only when its search text is the one it matched — same facet row and names, or no search before), fuzzed against the full query in `tests/scene-action-cost.test.js`; the review set's non-narrowing filter starts from a cached in-order list of the review bucket (`_ccReviewBucketList`); pair labels are memoised per name map (`_ccModelPairLabel`); nav counts per array (`_ccNavCount`). Clear + typing "wall duct" (10 actions), app-code self time: 204–221 ms → 147–156 ms (alternating runs against the previous commit); the first keystroke 39–54 → 18–23 ms. What is left (~15 ms a keystroke) follows the result: facet counts over the new set, the groups / rows that changed, React rendering them.
- **Markers.** Clash markers, issue markers and comment pins have their own effects; `_showClashMarkers` keeps the built markers when every clash agrees with the previous array on what the markers read (id, point, cluster key, effective severity).
- **Fixed on the way:** `ADD_MODEL` gives every model a boolean `visible` (restore paths built it without, and modelMeta saved `undefined`); the cull pass also runs on the last frame of a render burst (a camera that stopped between two 8-frame samples kept the previous pose's frustum / LOD culling until it moved again). The test's last-frame check once failed with a 500 ms wait (then raised to 1 s): pinned 2026-10-25 — under SwiftShader one frame of a whole-building view takes hundreds of ms, so the fixed wait sampled the scene before the burst's last (culling) frame (reproduced on the large generated building: 10 of 30 moves at 500 ms, all pass once the test waits for the burst to end — two animation frames with no new `renderer.info.render.frame`); the check now runs in every phase of the 8-frame counter. Found on the way and fixed: `updateCulling` measured the size cutoff from the perspective camera's position even when plan / ortho views had swapped `S.camera`, so in an orthographic view elements many pixels wide were culled as too small (43 of 84 in view in the browser check); it now uses `S.camera` (world position from a refreshed `matrixWorld` — `render()` refreshes it only after culling), an orthographic camera's screen share is size / view height × zoom (scaled to the perspective cutoff), and the cull key includes the camera, zoom and fov / ortho extent.
- **Measured** (generated 3-model building, 21,982 elements in 3 BatchedMeshes + 1,600 plain meshes, 13,716 clashes; headless SwiftShader settle medians, before → after, two runs after): J key 70 → 39–50 ms (S.mg walks 5 → 0), select element + ghost 24 → 1.2 ms, unghost 28 → 0.4 ms, temp hide + unhide 75 → 3 ms, storey hide 165 → 22–33 ms, rename 196 → 107–131 ms, visibility toggle 167 → 99–126 ms, theme toggle 70 → 45 ms (no program recompile), visibility toggle with a section plane 421 → 156–216 ms, status edit with markers on 130 → 47 ms, search keystroke typed forward 60 → 49–55 ms. A fixed action sequence gives identical pixels, materials, batch slots, split-outs and review set on both builds, except temp hide while isolated (the kept element's split slot now stays hidden).

#### Rename and hide / show a model (branch `rename-hide`)

**Code reference:** `clash-triage-core.js` (`modelPairKey` / `modelPairLabel` / `migrateModelPairValues`, `orderedValues(…, labelOf)`), `_ccTriageModel` (`_rowAt`), `_ccModelNameMap` / `_ccModelNameFn` / `_ccModelPairLabel`, `_ccMigrateTriageModelPairs` + `_ccAppReducer`, `_ccListItemVisible` / `_ccListItemPassesRest`, `_ccElementGroupsDelta` / `_ccElementGroupsAdopt` (+ `_ccElemInGroupCmp` / `_ccElemGroupCmp`, shared with `groupAndSort`), `_ccBuildConflictRows(…, segCache)` / `_ccComputeRowOffsets(…, segCache)` / `_ccRowHeightChanged`, `ClashBcfScopeMenu` memo; counters `triageVis`, `triageRows`, `groupDelta`, `rowSegOffsets`; tests `tests/rename-hide-cost.test.js`, `tests/browser/scene-action-cost.mjs` (§4b).

- **Model pair by id.** The facet value is `'mp:' + sorted model ids` (one id for a pair inside one model); the label ("Arch ↔ MEP", names sorted, one name for two equally named models — exactly the old value) is resolved from the current names where it is drawn (chips, pills, search text, cards); ties in count sort by the label. The triage model no longer reads names (`_ccTriageModelsSig`: id, visible, storeys, unit), so a rename keeps the triage model, the review set, the list's items, groups and rows — nothing is re-filed, regrouped or re-summed. What shows names re-renders (filter bar, cards: `_ccModelNameFn` is a new function only when a name changed); the search text caches the pair label per clash, and the pass / review caches key on the name map only while a search is active. `ClashBcfScopeMenu` is memoised on the shown set + clash count (it reads the state at the click).
- **Saved views.** New views store the id keys, so they keep matching after a rename. Name-valued values written before (facets and saved views in a project) are migrated by the App reducer wrapper after every action (a no-op unless one is present): each old label becomes every id pair whose current label it is (the clashes it selected before), once the models are there. A label no current pair produces stays as it was and matches nothing — as before — until a pair of that name exists. Differences, documented: two models renamed to the same name are two facet chips with the same label (the old value merged them); a project saved now and opened in an older build has a model-pair filter that matches nothing there.
- **Hide / show.** The triage model reuses the buckets AND every facet row (rows now exist for every clash, hidden models included — a row depends on the clash, its bucket and the storey normaliser only; `_rowAt` is aligned with `s.clashes`) and only re-selects the visible clashes (one pass, no lookups). The list pass is split: visibility (two property reads) outside the remembered part, so the list keeps "every filter but visibility" (`itemsRest`) across a toggle and the review set keeps `preAll`; the list's `rawItems` and tab counts key on the bucket map, not the triage model.
- **Incremental grouping.** `_ccElementGroupsDelta` updates the root-cause groups when items only come and go: degrees change only on the element keys of those items, so only kept items on such keys can change root; only groups losing / gaining an item are rebuilt (re-sorted), the others keep their object and place, the changed ones are merged into the order. Result = `groupAndSort(items, ['element'])` + `_ccStabilizeGroups` (same groups, order, members and reused objects), proved over randomized hide / show / narrow / edit sequences; any tie (two items or groups comparing equal, where the full sort would depend on input order) falls back to the full regroup. More than a third of the items changing also takes the full path (cheaper there: 4.3k items / 1.6k groups, steady state — 5 % changed 5.9 → 2.3 ms, 20 % 6.4 → 3.8 ms, 53 % 6.7 ms vs 5.0 ms full). Rows are built per group segment (reused while the group object, collapsed state, page limit and header kind are unchanged; an unchanged build returns the previous array) and offsets are summed per segment (a measured height re-sums only its segment) — equal to the row-by-row reference (whole-pixel heights).
- **Measured** (generated 3-model building, 13,716 clashes, 4,298 review clashes in 1,659 groups; CPU-profile self time of app code per action, then settle, two interleaved runs each, before → after): rename 55 / 42 → 4.4 / 5.2 ms app JS, settle 69 / 48 → 7.3 / 7.8 ms (no triage / review / list rebuild, no offsets); visibility toggle of the model in most clashes 69 / 68 → 41 / 47 ms, settle 107 / 97 → 63 / 80 ms; of the model in fewest clashes 72 / 58 → 40 / 41 ms, settle 106 / 83 → 73 / 79 ms. In this building every model is in more than a third of the review clashes (83 % and 53 %), so its hide / show regroups through the full path; the saving there is the reused rows, passes and memos.
- **Grouped once, summaries on demand (2026-10-25).** The list and the review set each grouped the same clashes — twice the full regroup on every big hide / show. The review model now returns its groups, and the list, when its items are exactly the review clashes in the same order (`_ccSameSeq`; the default view: review bucket, root-cause grouping, no sort), takes them (`groupShared`) instead of grouping; any other view groups as before. A review item's `summary` / `title` are getters (`_ccGroupSummaryCached` on first read: a card on screen, an export), so a review build no longer summarises all ~1,660 groups. The shadow frustum unions one cached box per model (`_ccShadowModelBox`, per elements array) instead of every element's box on each visibility change. Measured on the same building (CPU-profile self time of app code — index.html + core modules, no React / three.js / GC — per hide / show of the model in 95 % of the clashes, 6 toggles, three alternating runs with the previous commit): 36 / 35 / 44 → 23 / 25 / 26 ms. What is left is proportional to the change: that toggle adds or removes ~95 % of the review clashes, so their groups (one regroup), rows and facet counts are rebuilt; `tests/browser/scene-action-cost.mjs` asserts one grouping per toggle and the random hide / show / rename sequence still equals the from-scratch reference.

### 21.55 Shared folder — change log, conflicts shown to everyone

**Code reference:** `shared-log-core.js` (`window._ccSharedLogCore`: `makeChange` / `makeResolution` / `fieldState` / `targetState` / `buildSnapshot` / `planCleanup` / `migrateProject`), `addons/shared-project.js` (`_link`, `_tick`, `_flush`, `_note`, `_resolve`, `_project`, `_seed`, `_migrate`), the dispatch-wrapper hook `window._ccSharedLogNote` in `App`, `_ccSharedConflictBadge` / `SharedConflictResolver` / `_ccSharedConflictStats` (index.html), the `shared-conflict` tag + suggested view in `clash-triage-core.js`; tests `tests/shared-log-core.test.js`, `tests/shared-project-safety.test.js`, `tests/browser/shared-folder.mjs`.

Rule: a write costs what changed, no two people ever write the same file, and a concurrent edit is a conflict every user sees until a user resolves it — never an automatic winner.

- **Folder layout.** The picked folder holds `<name>.ccshared/` (an existing one is used; a picked folder named `*.ccshared` is used as is): `project-<id>.json` (written once; the smallest name is the local cache key), `changes/<userId>/<writer>-<seq>.json` and `snapshot-<ts>-<userId>.json`. Every file is created once under a name only its author can produce (userId = per-browser random id in `cc_shared_uid`; writer = per page-load id, so two tabs never collide) and never rewritten — `createWritable` copies the whole file and sync clients re-upload whole files, so there are no appends either. A cloud client therefore never sees two writers on one file: no "conflicted copy", no lost update.
- **Records = decisions, not clash data.** `{id, user, ts, target:{kind, key}, field, value, base, resolves?, prev?, resolution?}`. Targets: `clash` keyed by the clash identity (`_identityKey` / `computeClashIdentityKey`, the same on every machine that runs detection on the same models), `issue` by id (`created` = the issue's own fields without `_*`, comments, pictures, training signals; `deleted`; `comment:<id>`), `note` (3D comments: `created`, `text`, `resolved`, `deleted`, `reply:<id>`). Clash fields are `DECISION_FIELDS` (status, priority, assignee, title, description, category, dueDate — the api/project.js set). Geometry and results stay local.
- **Conflict rule (shared-log-core, never time-based).** Per (target, field) the heads are the changes nothing builds on via `base` or `resolves` (a reference to a change not read yet counts). One head, or several with the same value → that value. Several different values → conflict, whether made seconds or months apart; the field shows the last agreed value = the newest common ancestor (when the maximal common ancestors disagree — two concurrent resolutions — it goes further down; with none, the earliest root's `prev`). An edit made after reading another builds on it (`base` = the head) and is an ordinary update, however soon after. An ordinary edit of a conflicted field builds on the agreed version and so JOINS the conflict; only a resolution (`resolves` = every current head, `resolution:true`) clears it. Two different concurrent resolutions are a new conflict by the same rule. Nothing is dropped from the log.
- **Writing.** `_note` (from the dispatch wrapper, local actions only — everything the addon dispatches carries `_fromSync`) turns UPD_CLASH / BATCH_UPD_CLASH / CLASH_BATCH_RESTORE (undo) / UPD_ISSUE / BATCH_UPD_ISSUE / ADD_ISSUE / DEL_ISSUE / ADD/UPD/DEL_COMMENT into records, skips no-ops and amends a still-unwritten record of the same field (typing an assignee is one record). Pending records are in `cc_shared_outbox:<writer>` at once; after 3 s of quiet, on Sync Now, a resolution, `visibilitychange`→hidden or `pagehide` they become ONE new file. A failed write keeps them pending; an outbox left by a closed tab (key untouched for a minute) is adopted by the next check.
- **Reading costs what is new.** A check lists names only (`.ccshared`, `changes/`, each user folder) and reads only snapshots / change files not applied yet (newest snapshot first; a snapshot marks the files it covers as applied). Applied names and the records live in the IndexedDB cache `cc_shared` (`log`, `seen`, keyed `[projectKey, …]`, only new rows put), so a reload reads only files new since. A file that does not parse (half-downloaded) is retried only when its size/date changes. An idle check: no file opened or read, nothing written, nothing dispatched (`tests/browser/shared-folder.mjs` counts `getFile` / `Blob.text` / `createWritable`).
- **Log → app state (`_project`).** For the targets that changed (and for every target when the local clashes / issues / notes array changed — a detection run, a project load) it puts the shared values on the local objects and `_sharedConflict` = `[{kind, key, field, agreed:{value,…}, heads:[{id, user, mine, ts, value}]}]`, dispatching only what differs: one `CLASH_BATCH_RESTORE` (no issue creation, no undo entry), `UPD_ISSUE` / `ADD_ISSUE` / `DEL_ISSUE`, `UPD/ADD/DEL_COMMENT`, all `_fromSync`. A local `auto_resolved` status is not overwritten (the geometry says it is gone). Teammates' records also go into the History (`MERGE_CHANGELOG`). The marker is a field of the clash object, so memoised rows, the triage index (`_ccTriageIncremental`) and autosave pick it up like any edit.
- **What each user sees.** Row badge "Conflict" (warning tokens, tooltip with fields + names); the suggested view "Conflicts" (`tag: shared-conflict`, offered whenever there is one, also when every item is conflicted); "N conflicts to resolve" in the review overview header (also shows the buckets holding them); in the row detail `SharedConflictResolver`: per field the agreed value, every competing value with who / when and "Use this", plus "Use new value" (status select or text). Notes get the same badge + resolver in Share ▸ Comments. `sharedProject.conflicts` counts them for the Integrations panel.
- **First link.** Once per browser and project, this user's own non-default decisions not in the folder yet (clash status ≠ open/auto_resolved, priority ≠ normal, assignee; issues; notes) are published (`_seed`); a value that differs from a shared one becomes a conflict, never silently lost or silently overwritten.
- **Snapshots + cleanup.** A compaction snapshot holds every change record its writer has (so a change made later on ANY old version is still placed right — pruning would lose that), the open conflicts, and the change files / older snapshots it covers (`compacts: true`; written by a random half of the clients per check, two at once are harmless). Merge = union by id, so snapshot + files in any order and any number of times give the same log.
  - **When (cost).** A snapshot costs the whole log, so it is written when the change files no known snapshot covers reach 200 AND ⅛ of every change file this client has seen, or 2000 regardless (`CFG.snapshotAt` / `snapshotShare` / `snapshotMax`). The ⅛ rule makes the snapshots' total size a fixed multiple of the change data (each one covers at least ⅛ of everything before it, a geometric series ≤ 9×) instead of growing with the log on every 200 files; the 2000 cap bounds what a newcomer reads file by file (each file a separate read — a download on a cloud client with files on demand). Small projects behave as before (200).
  - **Reading (cost).** The head (`_cc, v, by, ts, compacts, files, snapshots`) comes first in the file (`parseSnapshotHead`, from the first 64 KB; still one JSON object, so older versions read it whole). A client that has applied everything a compaction covers — after reading itself up to 50 covered change files it is missing — marks it applied without reading the body (`stats.snapshotsSkipped`, no dispatch). Before, every online client read every new snapshot in full. Safe because of the invariant below: every change of a compaction is in what it covers or in another present file / snapshot the client processes anyway; a migration snapshot (its changes are its own) and older snapshots have no `compacts` head and are always read. Proved by the randomized lagging-sync simulation in `tests/shared-log-core.test.js` (skips taken whenever possible, lagging views, deletions; every client and a newcomer end with the full log) and in the browser (`tests/browser/shared-folder.mjs`: one head read, no body, no dispatch).
  - **Cleanup (guarantee).** Invariant: a change file or snapshot is removed only by the author of a present snapshot that holds every change of it, and a snapshot only when a newer present snapshot of the same author covers it — so every change is always in some present file or snapshot. Removal waits until (1) the snapshot is ≥ 7 days old (`graceMs`; was 6 h — keeping covered files longer costs a name per listing, nothing is read) and (2) a teammate's file reached the author ≥ 1 h after the snapshot was written (`onlineMs`, `teammateSeenAt` from per-name first-seen times kept with the applied names; names applied before this was kept count as "unknown" → no removal on their evidence): the author's sync client was connected after the snapshot was written and had time to upload it before any delete is queued. A reader that never read a removed file gets its changes from the snapshot. **What is not guaranteed:** the folder cannot see the sync service; if the service delivers a delete but never delivers the snapshot (an upload that fails for good while later deletes succeed), a reader that had not read the removed file misses its changes. A solo user (no teammate files) never removes anything. There is no test against a real cloud-sync client — only the simulation of lagging views.
- **Migration.** An old `.ccproject` next to the shared folder is read once into `snapshot-<savedAt>-legacy-<hash>.json` (non-default clash decisions, issues + comments, notes + replies); ids and name come from the file content, so two people migrating at once write the same thing; the old file is never written.
- Fixed on the way: linking called `.then` on `dirHandle.values()` (an async iterator), so linking a folder never completed in Chrome.
- The three gaps left open here (viewpoints, confirm-created issues, edit concurrent with a delete) are closed in the shared core for both sharing modes — see §21.56. Records → app state and app actions → records now live in `shared-session-core.js`; the addon keeps only the folder I/O.

### 21.56 Cloud share (project key) on the same change log; viewpoints, confirm issues, delete vs edit

**Code reference:** `api/project.js` (`validateChange`, `appendChanges`, `ensureLog`, `pullChanges`, `legacyView`), `api/schema.sql` (`shared_changes`, `shared_projects.change_seq` / `log_migrated`), `shared-session-core.js` (`createSession`: `note` / `observe` / `resolve` / `seed` / `ingest` / `sync` / `takeBatch` / `done` / `release`; registry `register` / `noteAll` / `observeAll` / `resolve`), `shared-log-core.js` (`covers`, `deleteInfo`, `valueSeen`, `viewpointRecord`, `migrateLegacyRows`), the cloud block in `index.html` (`_cloudEnsure`, `_cloudPush`, `_cloudPull`, `_cloudCache*`, `window._ccCloudShare`, `useCcCloudShare`), the dispatch-wrapper call `_ccSharedSessionCore.noteAll` and the App effect `observeAll` on `s.issues`, `SharedConflictResolver` (delete branch); tests `tests/project-changelog.test.js` (real handler on `tests/_sql-memory.js`), `tests/shared-session-core.test.js`, `tests/shared-log-core.test.js`, `tests/project-db.test.js`, `tests/dispatch-stale-closure.test.js`, `tests/browser/cloud-share.mjs`, `tests/browser/shared-folder.mjs`.

Rule (both sharing modes): two edits of the same field of the same item made on the same version — neither author had seen the other's — are a conflict shown to every user until a user resolves it; never an automatic winner, never a rejected edit, however far apart in time. A change made after seeing another is an ordinary update. While conflicted the field shows the last agreed value. Everything stays in the log.

- **One engine, two transports.** `shared-session-core.js` turns local actions into records (the old addon `_note` / `_record`, plus viewpoints and the confirm scan), applies records to the app state (`_project`: dispatches only what differs, all `_fromSync`), puts `_sharedConflict` markers (now with `src: 'folder' | 'cloud'`) and keeps the outbox (`localStorage` `<prefix>:<writer>`, adopted from closed tabs). A record handed to a transport is marked in flight (`takeBatch`) and never amended afterwards (the old addon could amend a record while its file was being written); `done` removes it, `release` keeps it pending after a failed write. Active sessions register themselves; the dispatch wrapper calls `noteAll` for every local action, the conflict UI calls `window._ccSharedResolve` → `resolve` routed by the marker's `src`. **One sharing mode at a time** (`claimLink` / `releaseLink` / `linkHolder` in the session core): each mode keeps its own log, so with both linked one log's values and markers would overwrite the other's on the same item and a teammate on only one mode would never see the other's decisions. A transport claims the link before it starts — the folder at the top of `_link` (before it touches the folder; released on Unlink or when the first link fails), the cloud in `_cloudEnsure` (before its first pull; released on Leave / Delete / a removed key) — and a claim held by the other mode is refused: Link folder / Create / Join are disabled with the reason in the Share modal, Settings and the Integrations panel, and a call that races past the UI is refused before anything is written or requested (`_ccSharedJoin` / `_ccSharedCreate` reject with `code: 'other_mode'`, the folder link returns false with a toast). A browser that had both linked under an older version keeps the project key (it claims on the first render, before the folder addon restores): the folder is not reconnected (toast; its handle stays saved), and a key saved while the folder holds the link stays saved but does not sync (the panels say so) until the folder is unlinked. `tests/shared-session-core.test.js`, `tests/browser/cloud-share.mjs`.
- **Server = append-only log (`shared_changes`).** One row per record (`id` unique per project, `seq`, author id + display name, client `ts` for display only, target, field, `value` jsonb, `base`, `resolves`, `meta` {prev, resolution, covers}). `PUT {v:2, user, name, changes}` validates each record (the core's `normaliseChange` + caps: kinds clash/issue/note/viewpoint, key ≤ 300, field charset, value ≤ 16 KB, prev ≤ 4 KB, ≤ 64 resolves, ≤ 2000 covers, ≤ 500 records per request, 256 KB body as before) and appends in ONE statement: the `UPDATE shared_projects SET change_seq = change_seq + n` CTE takes the project row lock, so seqs are assigned in commit order and a pull "after N" can never skip a record that commits later; existing ids are skipped (a retried PUT is harmless). Refused records come back in `invalid` (ids) and `rejected` (`[{id, reason}]`, reason `malformed` / `kind` / `key-too-long` / `field` / `user` / `ts` / `base` / `value-too-large` / `prev-too-large` / `resolves` / `covers`); they are not stored and never a conflict. The sender's session `reject`s them: out of the outbox (a retry gives the same answer), kept in the sender's log (their own view keeps the edit), listed in `_ccCloudShare.status().rejected` (cached in the `~meta` row, so the notice survives a reload) with a toast, a console warning with the reasons, and a "not shared" notice in the Share panel naming each change and why, until Dismiss. Issue `created` records carry long text in full (the old silent drop of strings over 4000 characters is gone; only `data:` pictures stay local), so an issue too large for the cap is refused and reported, never shared without its text. `GET ?v=2&after=N[&limit]` returns the records after the cursor (default 1000, max 2000 per page, `more` for paging) plus author names; the server never computes a winner — clients compute heads/conflicts with `shared-log-core.js`. CORS, rate limit (30/min/IP), editKey-gated `DELETE ?scope=project` (now also deletes the project's records) unchanged; PUT stays open to anyone with the key.
- **Old rows, old clients.** A project's `shared_issues` rows are read once into records on its first v2 access (`ensureLog` → `migrateLegacyRows`: non-default clash status / priority / assignee by clash identity from the row's GlobalIds + point, every issue as `created`; clash or issue is decided exactly by the row's `source` — every row old clients wrote (2026-04-06 … 2026-10-24) carried it, every clash had `auto` / `local_engine` / `visibility_check` / `visibility_coverage` (checked over every revision of index.html and the addons since sharing shipped) and every issue another value or none (Smart Bridge issues have none but DO carry a GlobalId pair, which is why the pair is not used; the old heuristic `iss_` / any source / no pair filed every detected clash — `source:'auto'` — as an issue and lost its decision). A clash row without both GlobalIds has no identity another machine can match and is counted (`skipped`, server warning), never keyed on a per-load element id. The records carry the GlobalId form of the identity; a clash whose elements have Revit UniqueIds is keyed `u:…` today, so the session also indexes each clash under that GlobalId form (`computeGlobalIdKey` in clash-identity-core.js, the session's `aliasKey`): fields known under the clash's own key win, the alias fills the rest, markers of both show (`tests/shared-session-core.test.js`); ids derive from project + row + field, so concurrent migrations insert the same records), then `log_migrated = true`; the old rows stay. Old clients (no `v`): GET gets a read-only `issues` view of the agreed values (clashes keyed by their GlobalId pair, which the old client matches on); PUT is refused as a whole — nothing written, every id returned in `conflicts` with `error: 'client_outdated'` — so the old client shows its existing "Your edit was not applied" message; reloading updates it. Old `DELETE ?issue=` still removes an old row (creator only); v2 clients share deletes as records. A deployment whose database predates the change log sets it up itself: the first request that finds a table or column missing runs the change-log statements of `api/schema.sql` once (`ensureChangeLogSchema`, all "if not exists", identical to the file — `tests/project-changelog.test.js`) and answers again; only when the database role may not create tables does it answer 503 "run api/schema.sql".
- **Cloud client.** Pushes 1.5 s after an edit (at once for a resolution / first-link seed), ≤ 200 records per PUT, then pulls. Polls every 30 s; Sync now = push + pull. An idle pull returns no records and dispatches nothing. The log and cursor are cached in IndexedDB `cc_cloud_shared` (records `[pid, id]`, `[pid, '~meta']` = cursor + names; own records cached when their push succeeds), so a reload pulls only what is new. On first link the user's own non-default decisions are published once (`cc_cloud_seeded`), like the folder. Leave / Delete project clear this project's markers. The old whole-issue push, the `updated_at` compare-and-swap, `_sharedHydrate` and the "not applied" toasts (`toast.syncConflict*`) are gone.
- **Share link.** The Share panel's link (`?p=KEY`) is read on load (the URL-parameter block at the end of index.html): it joins that project through `_ccSharedJoin` (so a linked shared folder refuses it with the one-mode message), asks before switching from another saved key, does nothing when already in it, and removes `p` from the address bar. Before 2026-10-25 the link was copied but never read. `tests/browser/cloud-share.mjs`.
- **Viewpoints** are shared again (both modes): `viewpoint` targets with `created` = camera, section / clip state, name, `createdAt`, link (never `snapshot` / `bcfGuid`), `name` edits, `deleted`. A viewpoint linked to a clash is linked by clash identity (`linkedClash`) and mapped back to the reader's own clash id. `.ccproject` migration includes them. A received viewpoint has no picture.
- **Confirm-created issues.** `UPD_CLASH` / `BATCH_UPD_CLASH` to confirmed create the issue inside the reducer; `note` remembers the issues array the action was dispatched on and the App effect on `s.issues` (`observeAll`) publishes every issue that appeared (`created` + comments). The teammate gets the clash status through `CLASH_BATCH_RESTORE` (which creates no issue) and the issue through `ADD_ISSUE`, so exactly one issue exists.
- **Delete vs edit.** A delete (`deleted: true`) lists in `covers` the head of every other field of the item its author had applied. A change to the item not covered (not in `covers`, not below them) was made without seeing the delete, or the delete without seeing it: a delete-vs-edit conflict (`fieldState(deleted).deleteConflict`, heads = the delete heads + the uncovered heads of the other fields). While open the item stays for everyone (`value:false`), every field showing what the deleter saw (`valueSeen`); a new comment the deleter had not seen is not shown yet. The resolver offers "Keep, with the changes" (`deleted:false` → the edits apply) and "Delete" (a new delete covering everything); deleting again through the normal UI settles it as deleted. An issue's viewpoints follow the issue: the reducer drops them with it (`DEL_ISSUE`) and only the issue's delete is recorded, so `project` treats a viewpoint whose issue is deleted in the log as gone (a later full sync no longer re-adds it as an orphan) and projecting an issue also projects its viewpoints (issue → viewpoint index rebuilt only when the log grew), so Keep brings them back on every page. A later edit by someone who had not seen the second delete conflicts again. Deletes written before `covers` existed keep their old meaning (no conflict). Proved order-independent (random histories, any arrival order, snapshots) in `tests/shared-log-core.test.js`.
- **What users see** (both modes): the badge / Conflicts view / overview count / resolver of §21.55; a delete conflict says "Deleted by one person while another changed it" with Keep / Delete; viewpoint rows carry the badge + resolver; the Share panel shows "N conflicts to resolve" for the project key (`data-cc-cloud-conflict-count`). Nobody ever sees "your edit was not applied" from a current client.

### 21.57 Detection memory watchdog

Chrome's "Out of Memory" page is the tab process dying; every finding of the run dies with it. The detection caches have their own budgets (`leanMemory` byte cap on the element caches, the WASM engine's 64 MB, the per-worker triangle budget, `_CC_RUNMEMO_MAX`), but nothing watched the run as a whole: the clash list grows, worker heaps are invisible to `performance.memory`, and memory held before the run counts too. The only relief (`_ccDetectPressureRelief`, halving the element cache at 85 %) sat behind the default-off `storageDetectCaches` flag.

`_ccDetectMemGuard` (always on) runs between chunks, at most every `everyMs` (500 ms), comparing `performance.memory.usedJSHeapSize` with `jsHeapSizeLimit`, cheapest step first:
- **≥ `relieveAt` (70 %)** — drop every detection cache once (`_ccDropDetectCaches`: element world triangles / BVH / topology + the WASM engine's registrations). Pure caches: evicted elements re-extract the same data, results identical.
- **≥ `poolOffAt` (75 %)** — stop the narrow-phase worker pool (`_npStop('memory-pressure')`); the remaining pairs run on the main thread, results identical (the pool only pre-computes).
- **≥ `stopAt` (88 %) on two checks `confirmMs` (1.5 s) apart** (a GC may free a lot in between; the first such check drops the caches again) — stop the run: outcome `'memory'`, nothing committed. A partial run must never be committed: `MERGE_CLASHES` auto-resolves what a run did not find, so it would close the clashes in the part it never reached. Caches are dropped, `STOP_DETECT` dispatched, `cc-detection-complete` fires `{ok:false, outcome:'memory', reason, checked, total}`, and the user gets a toast saying how far it got, that the clash list is unchanged, and what to do (unload models, fewer storeys, hard clashes only).
- **More than `maxClashes` (500 000) clashes** stops the run the same way (`reason:'clashes'`) — the signal where `performance.memory` does not exist (Firefox, Safari).

Knobs and the last run's actions / heap peak on `window._ccDetectMemory` (`last: {stopped, actions, peak, checked, total}`). Test: `tests/browser/detect-memory-guard.mjs` (CI) forces each stage on the synthetic federation — relieve + pool-off give the identical clash list, a stop leaves the list (ids + statuses) unchanged and clears `detecting`, a normal run afterwards gives the reference result.


### 21.58 Clash identity → issue lifecycle; denied memory as project state

**Code reference:** `clash-reconciliation-core.js` (`applyIssueLifecycle`, `makeDeniedMatcher`, `updateDeniedMemory`; auto-resolve of confirmed+linked clashes, `_preAutoStatus`), index.html (`_ccIssueLifecycle` + the `MERGE_CLASHES` case, `CLASH_BATCH_RESTORE` `issuePrev`, `_ccFollowDeniedMemory` in `_ccAppReducer`, `_ccDenyFields`, `DENIED_SET`, `ClashDenialNote`, the App effect on `lastIssueLifecycle`), `project-codec.js` (`deniedPairs`, `importLegacyDenied`), `shared-session-core.js` (`CLASH_EXTRA_FIELDS`); tests `tests/clash-lifecycle.test.js`, `tests/shared-session-core.test.js`, `tests/browser/clash-lifecycle.mjs`, `tests/browser/cloud-share.mjs`.

- **Linked issues follow their clash.** After a merge, an issue linked to a clash the run auto-resolved (`linkedIssueId`, `_delta:'auto_resolved'`) is set to `resolved` with a comment "Resolved by re-check on <date>" and a marker `autoResolved: {ts, prevStatus, clashKey}` — only while it is open / in progress; an issue a person resolved, closed or flagged is never touched. When a later run finds the clash again (persisting, or new under the same identity key once the auto-resolved record has left the list — then the new clash is re-linked) and the issue is still `resolved` with the marker, it goes back to `prevStatus` with a "Reopened" comment. A person's status edit (`UPD_ISSUE` not from sync) clears the marker, so it is never reopened after that. A confirmed clash with an issue is now auto-resolved like an open one (it used to be dropped from the list) and comes back `confirmed`.
- **One undo step, one toast, shared.** The run pushes one undo entry (`CLASH_BATCH_RESTORE` with `issuePrev`: the issues' status / marker / comments, plus any re-link) only when it changed issues; redo replays the after-values. `state.lastIssueLifecycle` drives the toast ("N issues resolved by this run" / reopened) and is noted to the shared sessions as `UPD_ISSUE` edits (status + the comment), so teammates see it; an undo is shared the same way. `lastDeltaSummary.issuesResolved / issuesReopened` and a History entry per issue (`via: 'recheck'`). `SET_CLASHES` (project load) never touches issues.
- **Deny with a reason.** A deny stamps `deniedBy` (the History user name, else empty), `deniedAt` and `deniedReason` (≤ 200 characters) on the clash. The D key and the Deny button deny without a reason; the row detail of a denied clash shows "Denied by X on <date> — reason" as text with "Add reason" / "Edit reason" (an `S_INPUT`, Enter saves, Escape cancels) and "Reopen". Reopening (any status off `denied`) clears the three fields; the undo entry of a deny captures them, so undo clears them too.
- **Denied memory is project state** (`state.deniedPairs`: identity key → `{pair, point, ts, reason, by}`), read by the reconciliation deps (`makeDeniedMatcher`: same element pair within 150 mm, the old rule). `_ccAppReducer` keeps it in step with every action that changes a clash's status (`UPD_CLASH`, `BATCH_UPD_CLASH` — batch deny is remembered now too —, `CLASH_BATCH_RESTORE`: undo and teammates' records), so the reducer cases never write storage. Saved with the project (codec `deniedPairs`, restored before the clashes; IndexedDB autosave slice), reset on project switch. **Migration:** the old per-browser `cc_denied_clashes` store is only read now: a project whose saved data has no `deniedPairs` (IndexedDB restore or a project file) imports it once (`legacy:<pair>` keys); saved again, it carries its own memory and the store is not applied a second time.
- **Shared.** The status `denied` was already a shared clash field; `deniedReason` is one more clash field (`CLASH_EXTRA_FIELDS`, not in `DECISION_FIELDS`, which the server's legacy view uses). Who / when are not shared fields: a teammate's page takes them from the status record (author name, ts), so two people denying the same clash is never a conflict, while two different reasons are (the normal resolver, field label "Deny reason"). Reopening records `deniedReason: ''`. The projected deny goes through `CLASH_BATCH_RESTORE`, so the teammate's denied memory follows and their next run drops the pair (`tests/browser/cloud-share.mjs`).


### 21.59 Automatic re-check on model change

**Code reference:** index.html (`_ccScheduleAutoRerun`, `_ccAutoRerunGate`, `_ccAutoRerunTick`, `window._ccAutoRerun`; the `_autoRr` batch record in `processFiles`; `_ccRunDetection(rules, {auto})`; `MERGE_CLASHES` → `lastAutoRerun`; the App toast effect; the `REPLACE_MODEL` case), `addons/revit-bridge.js` (after `REPLACE_MODEL` / `ADD_MODEL`); tests `tests/auto-rerun-wiring.test.js`, `tests/browser/auto-rerun.mjs` (CI).

- **Pref `autoRerun`** (persisted, Settings → General → Detection): `'off'`, `'replaced'` (default: a same-name file reload, a sidecar attach or a Revit re-sync) or `'any'` (every model load batch). Strings are read raw from `cc_autoRerun` (`_ccPersistUI` stores strings unquoted).
- **When.** The loader counts what a batch committed (replaced / loaded, storey-scoped) and, after the whole chain, waits for every model's lazy-props gate (`job.afterProps`) before it calls `_ccScheduleAutoRerun('replaced' | 'loaded')`; a cancelled (generation changed) or storey-scoped batch never calls it. The Revit bridge calls it per finalised model; `_ccModelLoading` stays true until `export-end`, so a federation pull gives one run. The call only checks the pref; a debounce timer (`settleMs` 600 ms, restarted by every call, 'replaced' wins) then runs the gate on the settled state.
- **Gate** (`_ccAutoRerunGate(s, reason, env)`, null = run): pref; models present; a previous run exists (`runHistory`); no project switch / restore stub (`_stub`); no storey-scoped model; the memory watchdog did not stop the last run (`_ccDetectMemory.last.stopped`). Wait (re-poll every 250 ms, at most 10 min) while detecting, loading, a parked model restoring, or the pre-run panel / Run modal is open. Skipped when the project changed meanwhile, or when a run that STARTED after the change already committed (`covered`). Project restores and parked-model restores dispatch `ADD_MODEL` directly and never schedule.
- **The run** is `_ccRunDetection(null, {auto})`: saved rules, never asks (MEMORY.md decision 2026-10-22), stays on the current tab. The commit is tagged (`action.auto`), `MERGE_CLASHES` sets `state.lastAutoRerun {reason, ts, delta}` (not saved) and marks the issue-lifecycle record `auto`, so ONE toast says it: "Re-checked after model update: 3 new · 5 no longer found · 1 issues resolved" (or "no changes").
- **Smart after a reload.** A `REPLACE_MODEL` that keeps the model id no longer clears the smart re-run memo (`_ccRunMemo`), only the old model's BVHs: the next run hashes every element (expressId, box, mesh transforms, vertex sample, clash props) and recomputes only the pairs of new / changed elements. A changed element count, name or discipline still changes the run signature (full run). Limit inherited from the hash: an edit that keeps an element's counts, box, transform and the strided vertex sample is not seen (same as for in-place edits, §21.19). `tests/browser/auto-rerun.mjs` reloads the MEP file of the CI federation with one element moved: one automatic run, 1 changed element, a few pairs recomputed, committed state identical to a manual forced full re-run; no run on a first load, on a plain load under 'replaced', or with the pref off.

### 21.60 Trends per discipline pair / severity / assignee; history export

**Code reference:** `clash-history-core.js` (`window._ccClashHistoryCore`, UMD, `// @ts-check`), index.html (`_ccRunHistoryEntry` beside `_ccReviewBucket`; `MERGE_CLASHES`; `ClashTrends` / `_ccTrendSvg` / `_ccExportRunHistory` after `_RunTrendSparkline`; the "Trends" disclosure under "Run details" in the clash panel; `_pairTrendHtml` in `_ccClashReport`); tests `tests/clash-history-core.test.js`, `tests/project-codec.test.js`, `tests/clash-report-totals.test.js`, `tests/browser/run-trends.mjs` (CI), Trends surfaces in `tests/browser/design-conformance.mjs`.

- **Entry.** `MERGE_CLASHES` writes one `runHistory` entry per run (cap 100) through `_ccRunHistoryEntry(clashes, delta, rules)` → `entry()`: the run fields it always had (`ts, total, open, newCount, persisting, autoResolved`) + `issuesResolved` / `issuesReopened` (when non-zero) + `v: 1` and `byPair` (`'a × b'` → `{total, open, new, resolved}`), `bySeverity` (same cells), `byAssignee` (open counts, `''` = unassigned), `byBucket` (totals). One pass over the merged list; severity = `c.aiSeverity || _ccDeterministicSeverity(c)`, bucket = `reviewBucket` with the run's rules and `_ccTriageCtx` of the same array (the triage model reuses its `findTwice`). `new` = `_delta 'new'`, `resolved` = no longer found this run (`_delta 'auto_resolved'`), `open` = open / in progress. The pair key is exactly the clash list's Trades facet value (`pairKey` = `facetValues().trade`, tested), so a pair card filters the list by toggling `triage.facets.trade`. Nothing is computed on an interaction: opening Trends reads the stored entries (O(runs × keys)).
- **Old entries** (no `v`) load unchanged (project file / autosave pass `runHistory` through): their run totals are drawn, their breakdown cells are `null` (gaps, "no breakdown" in the aria-label) and a note says so.
- **View.** Clash panel → Trends (a `<details>` like Run details, mounted only while open): All clashes, small multiples per discipline pair (first 12 by latest total, "Show all"), per severity, open per assignee; the last 20 runs; series total (`--text-muted`), open (`--accent`), new (`--color-info`, dashed), resolved (`--text-primary`, dotted) — no amber, no icons. Each chart is `role=img` + `aria-label` / `<title>` with every run's numbers; the Table view (latest run + previous run) is the plain alternative.
- **Report.** The printable clash report's Trend section adds a per pair table (latest total / open / new / resolved + the total over the last 5 runs, `pairTable`), also when there is only one run.
- **Export.** Trends → "Export history (CSV / JSON)": CSV columns `run, timestamp, dimension, key, total, open, new, resolved` — one `run` row per run, then per pair / severity / assignee (open only) / bucket (total only); text cells starting with `= + - @` get a leading apostrophe. JSON: `{format:'clashcontrol-run-history', version:1, meta, runs:[{run, timestamp, …entry}]}`.

### 21.61 Grouping v2 — grid, room, zone, property value, location radius

**Code reference:** index.html (the "Grouping v2" block before `_groupKeyFor`: `_ccGroupEnv`, `_ccGroupGridOf`, `_ccSpaceIndex` / `_ccGroupSpaceOf`, `_ccGroupZoneOf`, `_ccGroupPropOf` / `_ccPropValueOf`, `_ccClashPropertyNames`; `groupAndSort` opts `nearbyRadius`; `ClashGroupLevels` / `ClashGroupPropertyPicker`; the `grid` / `space` entries of the triage `fctx`), `clash-triage-core.js` (`FACETS`); tests `tests/root-cause-grouping.test.js`, `tests/spatial-clustering.test.js`, `tests/clash-triage-core.test.js`, `tests/browser/grouping-v2.mjs` (CI).

- **Keys.** `grid` = the nearest grid intersection of the clash point ("Grid C-4", `_ccGridRef` over the grid lines of every loaded model, hidden ones too, so visibility never refiles anything; "No grid"). `space` = the IfcSpace whose box contains the clash point (1 mm tolerance; nested rooms: the smallest; "No room"); the index is built once per environment, rooms filed in 4 m plan cells, very large rooms on a short list; two rooms of one name get their storey added. `zone` = the IfcZone(s) of side A, else side B, else of the room around the point, else a side that is itself a zone volume (`_ccCls.role === 'zone'`); "No zone". `property:<Pset.Name>` = the value on side A, else side B, "(none)" when missing or empty; a set name containing dots is resolved by trying every split. `nearby` takes its radius from the pref `nearbyRadiusM` (default 1.5 m, persisted).
- **Memo.** `_ccGroupEnv(models)` is one object while the model ids, element arrays and grid lines are unchanged (one slot, shared by the list and the triage model); it holds WeakMaps per clash for grid / room / zone and one per property key, reset when a model's `_propsVersion` changes (lazy psets). The list's groups memo depends on the stable `rowModels` for these keys, so a visibility or colour change regroups nothing; `nearbyRadius` is a memo dependency only while `nearby` is a level.
- **Order.** Levels combine in order (key parts joined with " │ "); with a v2 key the "No grid / No room / No zone / (none)" parts sort last and the rest compares numerically ("Grid A-2" before "Grid A-10").
- **UI.** In the "All" view the grouping row is "by [—] then [—] then [—]" (up to three selects, a level used once). "Property…" opens a picker select of the `Pset.Name` properties on the clashing elements (most common first, built when it opens; Escape / Cancel closes it without a change). A "Radius (m)" number input follows when a level is Location; it commits on Enter / blur (0 < r ≤ 100). Headers stay the plain group header with the value as its label.
- **Facets.** `grid` (value "C-4", '' without grid lines) and `space` (room label, '') are triage facets, so filters and saved views can use them; the facet rows are cached per environment (`h.genv`), and a facet whose only value is '' is not drawn.

### 21.62 Property rules and colour by property

**Code reference:** `addons/data-quality.js` (the "User-authored property rules" block: `runPropertyRules`, `normalizePropertyRule`, `propertyRuleProblem`, `_rulePasses`, `_num`, `propertyRuleToIDS` / `_regexToXsd` / `_xsdLiteral`; `_findPropValue` gained an optional property-set and quantities argument; `exportIDS({propertyRules, rulesOnly})`), `index.html` (`state.propertyRules` + `SET/ADD/UPD/DEL_PROPERTY_RULE`, `PropertyRuleEditor`, `renderPropertyRules` in `DataQualityPanel`, `_ccPropertyKeys` / `_ccPropValue` / `_ccPropertyColorGroups`, `PropertyColorView`, `ColorLegend`, `COLOR_BY_PROPERTY` + `state.colorByProp`), `project-codec.js` (`propertyRules`); tests `tests/property-rules.test.js`, `tests/ids-engine.test.js` (round trip), `tests/project-codec.test.js`, `tests/browser/property-rules.mjs` (CI), design-conformance surfaces `colour-by-property`, `data-quality-rules`, `data-quality-rule-editor`.

- **Rules are project data.** `{id, appliesTo:[IFC type] ([] = every element), prop:'Pset.Name' (no dot = any set; Qto_* / BaseQuantities = the flattened quantities), op, value, severity: minor|major|critical, stage (free text), enabled}`. Saved with the project file (codec) and the autosave; a project without them restores none. Not shared through the change log: that needs a new target kind accepted by `api/project.js` and the folder transport plus a conflict resolver for rules — left out; rules travel in the project file and as IDS.
- **Semantics.** Names compare without case; the last non-empty value wins (as every pack standard does). `exists` / `notExists`; `eq` / `neq` = the IDS value equality (`_valEq`: exact text, numbers with tolerance, boolean spellings) — `neq` passes an element without the property; `contains` ignores case; `gte` / `lte` compare the leading number (`"120 mm"`, `"2,5 m"` = 2.5; no number = fail); `matches` = a JS pattern through the country-pack `safeRegex` gate (unanchored test). A rule that cannot run (no property, no value, no number, refused pattern) reports `invalid` and counts nothing. The type filter is exact (no subtype expansion).
- **Results** use the engines' check-map shape under engine key `rules` (`rules:<rule id>` in the reconciliation), sev error/warn/info for critical/major/minor; `ex` is capped for display, `refs` holds every failing element — 3D highlight, the issue's GlobalIds and the CSV use all of them.
- **IDS.** Each rule is a specification (identifier = rule id, severity / stage in the description): applicability `entity` (pattern `IFC.*` for all, simpleValue or enumeration), requirement `property` — `required` for exists / eq / contains (`.*[Xx]…`) / ≥ (`minInclusive`) / ≤ (`maxInclusive`) / matches, `prohibited` for notExists / neq. Not expressible, left out with an XML comment: `matches` patterns using `(?…)`, `\b`, `\w`, other escapes, lazy quantifiers, anchors inside the pattern or with alternation. Known differences on other tools: IDS compares set / property names with case and passes "any value" where we take the last one, a rule without a set exports `propertySet` pattern `.*`, an element without an IFC class is outside the `IFC.*` applicability, and `,` decimals are our reading (the IDS engine here uses the same `_num`).
- **Colour by property.** Navigator → Property: a picker of the `Pset.Name` keys on the visible models (built when the view opens, cached per element list + `_propsVersion`), the values with counts, Colour. Categorical values take a palette without amber / orange / yellow / lime hues, numbers (≥ 2 distinct, all numeric) a light-blue → deep-green ramp (each value when ≤ 8, else 8 equal bins), "(none)" the `--text-faint` grey — every element is in a group, none is ghosted. Same material swap as colour by class (`colorByClass:'byProperty'`); the legend lists every value with its count (Σ == visible elements), plain swatches (`data-cc-swatch`), and sits right of the floating left panel on desktop.

### 21.63 Model version comparison v2 — moved / reshaped / property changes

**Code reference:** `model-diff-core.js` (`geometrySignature`, `compareGeometry`, `propertyChanges`, `diffModels`, `filterIds`, `clashOnChanged`, `toCsv`); index.html (the "Model version comparison" block: `_ccElementGeoParts` / `_ccElementGeoSig`, `_ccVersionDiffSession`, `_ccChangedElementsEnv`, `_ccDiffSummaryParts`, `_ccModelDiffReport` / `_ccExportModelDiffCsv`, `showModelDiff`; the IFC reload path in the loader; the `denv` / `changed` entries of the triage model; NavigatorPanel `chgMode`); `clash-triage-core.js` (tag `changed-element`, suggested view `changed-elements`); tests `tests/model-version-diff.test.js`, `tests/browser/model-compare.mjs` (CI), the signature check in `tests/browser/cache-restore-exact.mjs`.

- **When.** A same-name IFC reload (REPLACE_MODEL, same model id) compares the new version with the one it replaces, while both versions' meshes are live. Elements are matched by GlobalId (no GlobalId: not compared). The result is `model._versionDiff` (v:2), stored in the file record's meta (restores and park / restore keep it).
- **Geometry.** Per element a signature of its WORLD-space vertices (local positions through the mesh's world matrix, op for op like `Vector3.applyMatrix4`, rounded to Float32, quantised to 0.1 mm) plus the index arrays, hashed with the same FNV / DJB2 streams as the smart re-run hash. Not `_hashElement` itself: that hashes local arrays + matrices, and a geometry-cache restore keeps byte-identical world positions (cache-restore-exact) but not necessarily the same local frame; the world signature is equal on a fresh load and a restore by construction (checked in cache-restore-exact). Cached per element while every mesh's attributes (+ versions) and matrix are unchanged. When two signatures differ, `compareGeometry` decides: same topology and every vertex within 0.05 mm (+ Float32 spacing) → unchanged (rounding only, e.g. a shape drawn instanced in one version); a rigid motion (every triangle edge and every distance to the first vertex kept within 0.5 mm + Float32 spacing) → **moved**; else **reshaped**.
- **Properties.** The IFC attributes `model-diff-core.js` `ATTRS` lists (name, description, object / predefined type, IFC type, tag, storey, material, phase, workset, design option) and every pset value (`Pset.Name`), as strings; ids (express / type / host ids renumber), quantities and opening boxes (they follow the geometry) are not property changes. Psets are compared only when both versions carry them: the reload commits a first diff without the new version's lazy psets, and `job.afterProps` refines it once they landed (geometry verdicts reused, `UPD_MODEL` once the reload is the live model, `idbUpdateFileMeta`).
- **Kinds.** added / removed / moved / reshaped / properties / moved+properties / reshaped+properties; `summary` = added, removed, moved, reshaped, geometry (moved + reshaped), properties, both, modified (any change), unchanged, psetsCompared. Old diffs (no records / no geometry split) still show "n changed".
- **UI.** Model card: "12 added · 3 removed · 8 moved or reshaped · 20 property changes", Show / Hide changes, Report (printable, words only), Export CSV (one row per changed property with old → new, else one row per element). 3D (read from the live theme each time): added `--color-success`, changed `--text-primary` (a neutral; `--color-info` is the accent green and would read as "added"), unchanged the ghost; removed elements are not in the new version, so they are counted, not drawn; no amber. The card's legend uses the same tokens (`data-cc-diff-legend` swatches, unchanged = `--text-faint` faded), checked in both themes by `tests/browser/model-compare.mjs`. Navigator (Hierarchy / Flat list): "Model changes" All elements / Added and changed / Added, rows say the change after the IFC type. Clash review: tag `changed-element` (either side added or changed in its model's diff) and the suggested view "Clashes on changed elements"; the triage model's rows are keyed on the diff objects (`denv`), so a refined diff re-files them.

### 21.64 State scope — project / view / session / ui

**Code reference:** `_CC_STATE_SCOPE` next to `INIT` in `index.html`; addon `stateScope`; tests `tests/state-scope.test.js`, `tests/browser/state-scope.mjs`.

Every state key belongs to exactly one lifecycle, and lifecycle events only touch their own scope:

| Scope | What | Saved | Project switch | Refresh | Tab / workspace / selection |
|---|---|---|---|---|---|
| `project` | the project's data (models, clashes, issues, rules, viewpoints, smart views …) | autosave (+ project file for the codec's fields) | reset to default, then restored | restored | untouched |
| `view` | how the project is looked at: section plane / box, hidden categories | autosave | reset, then the target's own | restored | untouched |
| `session` | interaction state about the loaded models: active item, selected ids, tools, AI triage, IDS results, geo placement, point clouds | never | reset to default | default | untouched |
| `ui` | chrome + preferences of this browser: workspace, tab, prefs, integration status | per-browser keys | kept | kept | — |

- **Project switch** = `LOAD_PROJECT_STATE` with `_ccScopeDefaults(['project','view','session'])` (fresh copies of INIT's values), then `_restoreProjectFilesGlobal`. The hand-written reset list it replaces kept missing keys (selection ids, active comment, rules maps, AI triage, IDS results …).
- **Undo / redo** replay actions against the project they were made in: the reducer empties both stacks on `SET_PROJECT` — in dispatch order, so the switch's own reset dispatches (queued before it) go too.
- **The view** used to live in per-browser keys (`cc_section`, `cc_hiddenClasses`, `cc_smartViews`): one project's section showed up in another, and the first model of every refresh wiped it (`_resetView` on load). Now it is saved with the project; the first project restored on a page adopts the old keys once (`_ccTakeLegacyView`) and removes them. Loading a model only frames the camera (`S._frameHome`); `_resetView` (home, zf / za, NL, project switch) is the user's explicit "clear everything".
- **Tab / selection** never change the view. Selecting a clash / issue lifts only a plane / box whose kept side its point is not on (App `activeId` effect), so the item is in sight. The tab-switch cleanup ends item-focus ghosting, never a user isolation (`window._ccIsIsolated`).
- **Element-scoped viewer state** (Viewer: selection + multi-select refs + outline, isolation refs) follows its model: on every `meshKey` change, refs whose model is gone or no longer has the element are dropped (project switch, delete, park); an isolation naming such an element ends.
- **Addons** declare the scope of their `initState` keys in `stateScope`; `window._ccStateScope.unclassified()` lists any key without one (asserted by the browser test).
- **Sharing links follow the local project.** The cloud project key is stored per local project (`cc_sharedProject@<local id>` → `{id, name, editKey}`, `_ccShareLink`); the shared-folder handle per local project (IndexedDB `cc_shared`/`handles`, key `shared:<local id>`). They used to be one per browser, so after a local project switch the shared project of A kept syncing — pulling into and recording from project B. Now `_switchProject` first fires `cc-project-leave` (before any dispatch, so neither the reset nor the next restore is recorded into A's log): the cloud session saves its outbox and leaves, the folder link detaches (`_detach`: outbox saved, markers cleared, link released, link generation bumped so an in-flight tick / write stops before touching another link). The next project's own link starts once its restore is done: the cloud through `_sharedStartPolling` (skipped while `switchingProject`), the folder on `cc-project-restored` (`_reconnectSaved`, no prompt; a lapsed permission waits for Link Folder). The old per-browser keys / the old `shared` handle are adopted once by the project open at the time. Deleting a local project removes its link (the shared project itself stays). Covered by `tests/browser/cloud-share.mjs`.

### 21.65 Penetration depth of non-convex elements — push-out past a real face (2026-12-23)

**Code reference:** `_ccSatDepthM` (hull value, unchanged), `_ccIsConvex`, `_ccPushCandidates`, `_ccSeparatedAt`, `_ccPushOutDepthM`, `_estimatePenetrationDepthM` (index.html, all in the worker kernel list); tests `tests/penetration-depth.test.js`, `tests/refine-depth-identity.test.js` (hull part).

- **Fault.** The separating-axis estimate projects whole meshes, so it only sees the convex hull: a duct 20 mm into the leg of an L-shaped wall read 480 mm, a pipe 4 mm into an I-section's web 149 mm. Extent became `through` and structure x MEP severity critical instead of minor.
- **Now.** Candidates are the pushes that bring one solid exactly past a face plane of the other lying in the overlap region, shortest first; the first one that the crossing certificates confirm on the moved mesh is the depth. Every accepted value is a translation that works: still a sound upper bound on the true MTD, never above the hull value. At most 24 checks per pair, else the hull value stays.
- **Unchanged:** convex pairs, pairs with an open mesh (no defined inside), and every hit / contact / clearance verdict.
- **Real model** (Schependomlaan, 13 subcontractor IFCs, hard run between all models): the same 542 rows; 35 row pairs got a smaller depth, none a larger one, all 35 pushes confirmed separating by the exact oracle; about 0.1 ms extra per pair on average, 15 ms at worst. A merged row can show another member than before, because the row shows its deepest pair.
- **Rejected: grid signed distance fields** for the narrow phase. In a prototype a 25 mm grid of one 5 x 3 m wall took 13 MB and 0.5 s to build, missed 12 of 60 pipes piercing a 10 mm plate and all 60 piercing a 2 mm sheet; the exact JS search was faster per pair.

### 21.66 Contact shading in walk mode — GTAO multiplied onto the normal frame (2026-12-23)

**Code reference:** `_ccBuildAO`, `_ccRenderAO`, `_ccActivatePostFX`, the `_withAO` branch of the render loop (index.html); test: contact-shading step in `tests/browser/smoke.mjs`.

- **Fault.** Standing still in walk mode switched to an `EffectComposer` chain (SAO, outline) with no output pass. three applies tone mapping and sRGB only when it draws to the canvas, so every stop / start of walking jumped in brightness; the SAO settings blacked out roofs and corners, and the antialiasing was lost.
- **Now.** Every frame is drawn to the canvas the same way. Standing still, `GTAOPass` computes the occlusion offscreen (`output = Off`) and one full-screen multiply darkens the creases. Radius is 35 cm in scene units (walk unit scale). Transparent meshes below 0.9 opacity cast none. Skipped while clipping planes are active (its normal pass ignores them).
- **Removed:** EffectComposer, RenderPass, SAOPass, OutlinePass and the never-loaded SMAA. The edge overlay already marks the selection.

### 21.67 Broad phase survives empty boxes; dismissal survives eviction (2026-12-23)

**Code reference:** `_frameM` / `sweepMargin` in `_detectClashesCore`, the empty-box skip in both sweeps, `_ccElementRootBox`, `_ccPairDismissed`; test: empty-box step in `tests/browser/smoke.mjs`.

- **Fault 1.** `sweepMargin` adds a Float32 slack scaled by the largest box coordinate. An element without geometry (Revit's `IfcAnnotation`) has an empty box (min +Infinity, max -Infinity), so the margin became Infinity and every pair of the building was a candidate. Now non-finite extents are ignored and empty boxes never enter the sweeps.
- **Fault 2.** `_ccPairDismissed` fetched both elements' world triangles only to read their root box. With more elements than the detection cache holds (2,500) that evicted and re-extracted meshes on nearly every pair (8.5 million evictions in one run). The root box is now kept per element for the run (`_ccElRootBox`; dropped wherever the element's caches are dropped).
- **Schependomlaan, 13 subcontractor IFCs, 4,977 elements:** hard run 189 s -> 1.1 s, default run 36 s -> 1.5 s; candidates 10,846,971 -> 9,277; raw clashes identical (869 and 1,005). Merged rows 542 -> 545 and 664 -> 663: the infinite margin also made all sweep keys equal, so segments were merged in file order instead of in sweep order.

### 21.68 Colours and transparency as the model states them (2026-12-23)

**Code reference:** `ccNormalizeIfcStyles` (called right after every `OpenModel`, serialized into the worker), `_ccPartLook`, `_hasPane` (render-style swap); test: `tests/ifc-surface-styles.test.js`, `tests/ifc-type-props-and-rooms.test.js`.

- **Reader gaps.** web-ifc 0.0.77 ignores: a material on the TYPE (common in Revit files), transparency on `IfcSurfaceStyleShading` (IFC4), a surface style listed after a curve style, presentation-layer styles, indexed colour maps. The normaliser rewrites those few lines in the open model, never in the file, before the first geometry call. A colour map gives an item its most used colour. A style per `IfcFace` is still not read.
- **Viewer overrides.** Shaded / Rendered forced walls, slabs, railings, curtain walls, doors and more opaque, and every part of a window to glass. Now the stated colour and transparency win. Names and types decide only for a part without a style (web-ifc's opaque white), and never when the element has a stated see-through part. `IfcMember` stays solid: Revit gives mullions the curtain wall's glass material.
- **GLB + IFC pairs.** The first geometry's colour was painted over all parts, on a material shared with other elements; material names were not read at all.
- **Rooms without a solid.** Some exports (ArchiCAD, IFC2x3) give a room only a `FootPrint` outline and a bounding box; web-ifc draws neither. The normaliser adds the solid they describe (outline × box height). In the Schependomlaan model that is 94 of 100 rooms.
- **Cache:** `cl:2`; older geometry caches are re-read once.

### 21.69 A new file of a loaded model is a version (2026-12-23)

**Code reference:** `_ccFindModelByName`, `_ccFindModelVersionOf`; tests: `tests/model-new-version.test.js`, last step of `tests/browser/model-compare.mjs`.

Same name (capitals, separators and "(1)" do not count), else at least half of the elements of the larger model shared by GlobalId, or 80% by type + box: the file replaces the loaded model as its next version, with the comparison. It used to need the exact name; anything else asked "Load anyway?" and loaded a second copy. An extract of a larger model stays separate. So does a copy of a building somewhere else: same GlobalIds, but the boxes of the two models do not touch (replacing it would lose the first). Files picked together never replace each other by content, only by name (`_together`). The GLB + IFC path follows the same rule.

### 21.70 Workers read the IFC from disk in blocks (2026-12-23)

**Code reference:** `_reader` in `_ifcWorkerMain`; test: `tests/browser/shard-load.mjs`.

A shard worker opens the `File` with `OpenModelFromCallback` + `FileReaderSync` (64 MB blocks) instead of holding a full copy of it, and the transferred buffer of the main worker is dropped once parsed. With n workers that saves about n times the file size at the peak.

### 21.71 ClashControl as an MCP server (2026-12-23)

**Code reference:** `_COMMANDS` / `_TOOLS` / `window._ccTools` in `addons/smart-bridge.js`, `ClashControl.commands` / `.tools`, `AiConnect`, `_ccEnableAddon`, `bridge-headless.js`; tests: `tests/ai-tools.test.js`, `tests/browser/ai-first.mjs`. How to use: `docs/MCP_BUILD_GUIDE.md`.

- **One registry, two entries.** 66 separate tools became commands behind `list_commands` + `run_command`; the command palette is in the same list. `mouse_in_view` / `press_key` send real events to the canvas, so selecting, measuring, orbiting and walking are the app's own code. `list_controls` / `use_control` reach every visible control. Old names still work on `/call/{name}`.
- **Dialogs would freeze the page:** `_quiet` answers `alert` / `confirm` / `prompt` during a command ("no" unless `confirmed_by_user`) and hands the question to the AI.
- **Dead commands fixed:** sort, render style, theme, grid / axes / markers, fly to clash, create and switch project sent actions the reducer did not know, and reported success. The test compares every dispatched action with the reducer.
- **Headless:** `mcp-server.js --mcp --headless` starts bridge + invisible browser with `?connect=ai`. `open_model {path}`: the bridge offers that one file once at `/file/<random>`, to the paired page only.
- **Ask AI:** the client no longer calls `/api/nl` (the endpoint stays for old clients). Without an AI the panel shows the connect card; the fixed offline commands still work from the palette. With a model behind the bridge (`/llm/health`) the panel is its chat.

### 21.72 One Rust clash core for browser, desktop app and installable engine (2026-12-23)

**Code reference:** `engine/src/refine.rs` (`narrow`), `engine/src/native.rs`, `_wkPair` / `_runJob` in `_ccNarrowWorkerMain`, `_ccJsMeshIntersectRef.records`, `addons/tauri-bridge.js`, `addons/local-engine.js`; tests: `refine-parity`, `narrow-worker`, `tauri-bridge`, `local-engine-units`, `tests/browser/office-clash-parity.mjs`.

- **The installable engine (`ClashControlEngine`, port 19800) stays.** Owner's decision; don't remove it without asking. Its clash code is now this repo's `engine/` crate as a C library in the small Python shell (install, URL scheme, self-update). The Python kernel needed 44–92 s for 14,546 pairs in a 4-core container; the Rust one 0.08–0.17 s.
- **A pair is judged completely in Rust:** hit, clearance, crossing or contact, nesting, depth, as one 17-float record (`_NP_REC`). Before, workers did the last three in JavaScript. In WASM bit-identical to the JavaScript; the workers and the native bridge compare whole records before they use it.
- **Rules exist once, in `index.html`.** The engine used to have its own copy, with a gate for what it could not do. Now it gets pairs and returns records.
- **More exact than the browser:** compiled natively, `limit()` in refine.rs allows more directions, checks and vertices per pair. A higher limit can only make a depth smaller, never change hit or distance. On Schependomlaan 128 of 36,152 records got a smaller depth against the old limits (for example 326 → 77 mm). The browser's `_CC_SAT_MAX_AXES` went from 32 to 128 for the same reason (that covers most of it).
- **Transport.** One POST per 1,280 candidates, bodies as `Blob` (a 32 MB typed array takes Chrome 1 s, a Blob 0.08 s; Playwright's `route()` adds 0.8 s, so measure without it). Requests go in order; the next is written while the engine works. Shapes stay in the engine, by the identity of the triangle array.
- **Hard-only runs use the workers from 800 pairs** (was 20,000): since a worker does the whole pair it pays there too.
- **Measured** (4 cores, so 3 threads; whole run in the app, ms, hard only / with 50 mm clearance):

| Model | Browser, old | Browser, new | Engine |
|---|---|---|---|
| Schependomlaan, 4,977 elements | | 644–766 / 609–652 | 305–314 / 471 |
| generated, 2,316 very detailed elements | 1,080 / 977–1,208 | 472–532 / 525–674 | 436–583 / 489–508 |
| generated, 21,982 elements | 720 / 1,271–1,360 | 524–640 / 908–995 | 475–695 / 757–955 |
| the same, many very detailed | | 3,245–3,486 / 1,990–2,428 (hard only before the new threshold) | 1,263–1,529 / 1,434–1,903 |

- The engine alone does the 395 MB of the last row in 4.7 s on 1 thread, 3.1 s on 2, 2.1 s on 3. Beyond 4 cores nothing was measured. What is left of a run is mostly the browser preparing triangles and making the list.
- **No GPU.** WebGPU shaders have 32-bit floats only, so a GPU could at most discard pairs that the f64 code then checks again, and the shapes would have to be copied once more. No GPU was available to measure it.

### 21.73 Source files: stored as files, big ones read from disk (2026-12-23)

- `ifcFiles` records keep the `File` itself in `buffer` (a Blob on the browser's disk; older records: an ArrayBuffer). Saving no longer reads the whole file into memory, and opening a project no longer reads every source file into memory. Always read a record through `_ccEntryFile` / `_ccEntryBuffer`.
- From 200 MB (`DISK_FILE_MIN`), where the browser has the File System Access API (Chrome / Edge on a computer), the record holds `{handle, mtime}` and no copy. `f._ccHandle` is set where a file enters: `_ccPickFiles` (picker), `_ccDroppedFiles` (drop), the watched folder. A file from anywhere else (AI, script) has no handle and is copied. Setting: General → Import → "Big IFC files" (`prefs.bigFiles`, `'copy'` keeps copies).
- The next visit normally needs neither the file nor permission: the geometry cache rebuilds the model. Without a usable cache the browser wants a click before it asks permission, so the model is listed as parked with Restore (`PARK_MODEL` with `model`). A moved file and a file changed since are reported (`err.ccDisk`, `mtime`).
- Other browsers keep a copy and get one notice per session pointing to Chrome / Edge (`_ccNudgeDiskBrowser`; also when storage is full), plus the text in Settings.
- Reading and building a model still needs memory for its geometry; this removes the copy of the source, not that. Test: `tests/browser/disk-files.mjs`.

### 21.74 Model check: rule sets, classes, takeoff (2026-12-23)

**Code reference:** `addons/checks.js` (engine, `window._ccChecks`), "Model check" block before `DataQualityPanel` in `index.html` (`ModelCheckPanel`, `_ccCk*`), `templates` in `regulations/*.json`; tests: `tests/checks.test.js`, `tests/browser/model-check.mjs`, `cloud-share.mjs`, `ai-first.mjs`.

- **Why.** Offices keep Solibri for one weekly loop: run a saved rule set, walk the results, accept or reject with a remark, report, and next week see only what is new; plus quantities to Excel. That loop is what this does. The property rules (§21.62), IDS and national standards stay in Data Quality; a rule of kind `ids` runs an IDS file inside a set.
- **One vocabulary** for rules, classes and takeoffs: a key (`@type`, `@storey`, `@class:<id>`, …, `#area`, `#volume`, …, or a property `Pset.Name`), an operator (`is isnt has set unset gte lte`; `*` and `?` match, `;` is "one of") and a filter that is read top to bottom (`add` / `and` / `not`). Lengths are metres.
- **Escape routes (`escape`):** the longest walk from any spot in a room to an exit, with the route (`result.path`, drawn by `_highlightRefs(refs, ghost, route)`). One graph over all rooms, one Dijkstra from the exits. A room is its exact outline, cut from its solid 1 m above the floor (`outline`); a route goes straight and bends 5 cm from inner corners, so distances are a little shorter than codes that ask 0.3 m from walls. Rooms are joined by doors, openings without a door (`props.openings`), edges where two rooms touch and nothing stands between them (tested at 0.3, 1 and 1.8 m), and stairs / ramps (`treads`; handrails and newel posts are not treads; stepping off only at the ends, landings and slope ends, and not through a wall). In a tall room a route above the floor needs a slab under it. Doors, openings and stairs only lead where nothing stands in between (`shut`). Spaces marked external are outdoors; a space whose volume is mostly other spaces is a gross area, not a room; a few rooms inside it are cut out. The same room in a second file is judged once. A room with floor that cannot get out is `noexit` with that area. Rooms with an open mesh, a low ceiling or another floor level more than 1 m away count in `skipped`, and the rule shows it.
  Exits: the doors or rooms the user picks, else doors to outside (`outdoors`: a line of sight away from the building; not when `IsExternal` is false) on ground level. Ground is decided per building (rooms of a model above or beside each other): the storey at level 0 and everything below it, without such a storey its lowest rooms, or the storey above those when only that has a door. In doubt there is no exit rather than a balcony; `rec.unsure` (exits on two levels, or the second storey) shows as a remark. `rec.exits` = the exits used, shown in 3D by the Exits button. `width` leaves out narrower doors. No exits = nothing judged, and it says so. The 30 m of the ready-made rule is a working value, not a norm. Limits: furniture and the width of passages inside a room are ignored; a mezzanine nobody can reach is not noticed; when the facade is in a file that is not open, an inner door to an unmodelled room can count as an exit (look at the exits); two flights in one stair solid that run side by side at the same height count as one.
- **Storey heights** (`storeysOf`): the file gives levels from the building's own zero; when every storey's walls, doors and rooms stand the same distance higher, the storeys move with them (site placed above sea level).
- **Two separate ways out (`twoways`):** same net as `escape`. For each room: the metres walked before two ways to different exits exist that share no door, opening or stair; ways closer than 2 m in one room count as one (`APART`). First the shortest way, then an A* for the way that shares least (`twoWays`); dead ends are stripped once per net (`live`). Results: `noexit`, `oneway`, `alone`, with `path` and `path2`. The 15 m in the ready-made set is a working value, not a norm; many homes need only one way.
- **Fire compartments (`compartments`):** with `key`, rooms with the same value are one compartment (`@system` holds IfcZone membership); without it, the rooms that no element rated `min` minutes or more keeps apart. `between` samples what lies between two neighbouring rooms, sideways and up; `minutes` reads `60`, `EI 60`, `REI120`, `1 h`. Results: `nozone`, `toobig` (rooms only, no wall area), `weak`, `openfire`. `rec.groups` = the compartments, `rec.other` = how many; with 0 nothing is judged and the panel says so. Not looked at: ducts and pipes through a wall, transoms, facades.
- **Slides:** a slide is a viewpoint with `note`, `order` and `show` (GlobalIds, colours, routes: put back by `_ccSlideShow`). Pictures are not saved: `_ccSlidesPdf` takes the missing ones again before it opens the print page, as a tab in the background draws nothing. Shared through the log like other viewpoints (`VIEWPOINT_FIELDS`).
- **Rule kinds:** `value` · `agree` (parts of a relation) · `alike` (elements of one type) · `unique` · `gap` (distance at least) · `reach` (something within) · `front` (free space at a door) · `inside` (every element in a room) · `holds` (rooms contain) · `storey` · `program` (room list pasted from Excel) · `escape` · `twoways` · `compartments` · `ids`. `cross` = only between models. `after` = only elements that passed / failed another rule. A rule never reads as "nothing found" when it did not look: `problem` (cannot run), `other: 0` (no elements in the second group), `skipped` (elements without a usable shape) show as a remark and a dash instead of a tick, in the panel, the Excel report and the AI answer.
- **Quantities:** what the file states, in its declared unit; else measured from the triangles, and the table says how many were measured. `_ccComputeTakeoff` and the element menu use the same function. A column says how many elements have no value and are not in its total.
- **Measuring** (`measure`): faces that touch inside an element cancel out (layers); a flat piece must satisfy volume = area × thickness; round and cornered walls come from their plan; doors and windows are width × height. When the shape does not answer for certain (not closed, leaves with a cavity) the value is empty, never a guess. Checked against the quantities ArchiCAD wrote into the Schependomlaan model: walls, slabs and all 100 rooms agree, apart from slivers thinner than they are wide.
- **Property units:** `props.pk` (one object per model, `Pset.Name` → l / a / v, from the IFC measure type) turns lengths, areas and volumes into metres. A bare number without a measure type is read in the unit the limit is written in.
- **Text is text:** "1.10" is not "1.1"; only values the file states as numbers compare as numbers.
- **Decisions** (`checks.decisions[key] = {d, by, at, note, val, sg, pl}`) hold as long as the value is the same (5 %) and the rule asks the same (`sg`, the rule without its name, filter and severity); after that the result is open again, marked changed. The key starts with the rule set, so two sets never share a decision. Undo touches only the results it was about.
- **New GlobalIds do not lose decisions.** A result has a place: rule, category, IFC type, centre and size in centimetres. `compare` gives a result the key it had when the same place is found, from the last run or from the decision itself (`pl`, so also for a colleague who never ran the set). On two real weekly exports in which every GlobalId had changed, all 1,106 results were recognised. Clashes do the same (`clash-reconciliation-core.js`: same two types and models, same point, and every old element that differs is no longer in the loaded models — `options.known`; without that a denied clash with the architect's wall would hide one with the engineer's wall at the same place).
- **Solved** counts only results of rules that ran, and nothing when fewer models are open than last time.
- **Sharing:** kind `check` in the change log. `sets|<id>`, `classes|<id>`, `takeoffs|<id>` (field `item`) and `d|<result key>` (fields `d`, `note`). Results of a run are not shared; everyone runs on their own model. Keys over 160 characters are hashed.
- **Own Excel layout:** `fillTemplate` repeats the line with `<column name>` cells; formulas in that sheet follow (a range over the line covers all lines) and Excel recalculates on opening.
- **Dutch templates** (`BIM basis ILS`, NL-SfB) are data in `regulations/nl.json`, `verified: false`.
- **AI:** `get_model_checks`, `save_model_check`, `run_model_check`, `decide_model_check`, `add_slides`, `takeoff`.
- **Not there:** reading Solibri `.cset` files, automatic column widths per office report.
