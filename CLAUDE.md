# CLAUDE.md — Project Guide for AI Assistants

## Session start — read this first

**Before doing any work, read `MEMORY.md`.** It contains the live project state,
recent session history, active work in progress, and architecture decisions that
are not in this file. It is **hand-maintained, not auto-synced** — there used to
be a `.github/workflows/daily-sync.yml` that condensed it automatically every 24
hours, but that workflow (and `scripts/update-memory.py`) was removed on
2026-09-28 in favor of keeping it short and updated by whoever is working in it.
Update it yourself at the end of each session (Active Work and Project State
sections, and a short note under Recently completed — not a full write-up).

After reading, update the `Active Work` section in `MEMORY.md` with what you
are about to do. When you finish, mark completed items with ~~strikethrough~~ + date.

> **Design work? Read `DESIGN.md` first.** It is the source of truth for colors,
> typography, spacing, and component styling. Never hand-pick hex values or
> raw sizes — always pull from the CSS custom-property tokens defined there.
> Key tokens: `--color-success/warning/danger/info`, `--accent`, `--border`,
> `--text-*`, `--space-*`, `--radius-*`.

## What is this?
ClashControl is a free, source-available IFC clash detection web app licensed under SSPL v1. It lets users load IFC building models, detect geometric clashes between elements, create/manage issues, and export to BCF format.

## Architecture — Single File App + Lazy Addons
The **core application** lives in `index.html` (~34k lines — check with `wc -l` before quoting an exact count, it grows). There is no build step, no bundler, no node_modules. Just open the file in a browser.

Optional, non-critical features are split into lazy-loaded files under `addons/` (see the Addons section below). These are loaded at runtime via `<script>` injection (deduplicated by `cc-runtime.js`'s script loader) and the core app works without them. Most addons still load eagerly after mount; `smart-bridge`, `openaec-bridge`, `pointcloud` and `splat` are genuinely on-demand (real code fetched on first activation via `window._ccEnsureAddon(id)`; `smart-bridge`/`openaec-bridge` show a lightweight placeholder in the Integrations panel first).

### Tech stack
- **Preact/React 18** via CDN (UMD) — UI framework
- **htm** — hand-written tagged template literal parser (inlined in the file, replaces JSX)
- **Three.js r180** via CDN (ESM import map) — 3D rendering
- **JSZip** via CDN — BCF zip export/import
- **pdf.js** via CDN — PDF preview/overlay in the Issues panel
- **web-ifc** WASM — IFC parsing, lazy-loaded via ESM on first model load
- CDN classic scripts are pinned with SRI integrity hashes (verify with `node scripts/generate-sri.js --check`; regenerate with `node scripts/generate-sri.js` when bumping versions)
- **No other runtime dependencies** (`package.json` only pulls `@neondatabase/serverless` for the Vercel functions)

### Code structure inside index.html
The file follows this layout top to bottom:
1. **CDN script tags** — React, Three.js, JSZip
2. **htm parser** — custom tagged template engine (~80 lines)
3. **CSS** — all styles in a single `<style>` block, using CSS custom properties for theming
4. **Boot screen** — loading spinner shown before JS executes
5. **Main `<script>`** — everything else:
   - `startApp()` wraps the entire application
   - Constants, state shape (`INIT`), reducer
   - IFC loader (uses web-ifc WASM library, lazy-loaded via ESM)
   - Three.js scene setup, orbit controls, render loop
   - Fly-to system, ghost/highlight system, section planes, section box
   - Clash detection engine (AABB broad-phase + BVH tri-tri narrow-phase, Möller–Trumbore)
   - BCF import/export
   - All UI components as functions returning `html\`...\`` tagged templates
   - App component, mount

### Key patterns
- **Tagged templates**: `html\`<div>...</div>\`` instead of JSX. Uses `${expr}` for interpolation.
- **IIFE in templates**: Complex render logic uses `${condition && function(){ ... }()}` pattern.
- **Render on demand**: Global `invalidate(frames)` + `_needsRender` counter. The render loop skips GPU work when nothing changes. Call `invalidate()` after any visual change.
- **Conditional mounting**: UI components use `${condition && html\`...\``}` for lazy rendering — Preact only mounts when condition is true.
- **Material swapping**: Render styles (standard/shaded/rendered/wireframe) swap mesh materials. Original saved as `mesh._origMaterial`.
- **Ghost material**: Shared `MeshBasicMaterial({color:0x334155, opacity:0.08})` replaces mesh materials for transparency effect.
- **State management**: Single `useReducer` with action types like `{t:'LOAD_MODEL', ...}`. Dispatch available globally as `window._ccDispatch`.
- **CSS custom properties**: `:root` = light theme (the default), `[data-theme=dark]` overrides for dark mode.

## Important conventions

### Versioning
- Version lives in `version.json` (major.minor.patch)
- `scripts/bump-version.sh` runs in CI (`.github/workflows/version-bump.yml`, `CI_VERSION_BUMP=1`) on pushes to `main` that touch `index.html` or `addons/*.js` — there is no locally-installed pre-commit hook (`.git/hooks/pre-commit` is unset); the script also supports a pre-commit-mode code path (staged-diff based) for anyone who wires it up locally, but that's not how it runs by default here
- It auto-increments patch, updates `version.json`, injects version into `index.html`, updates `README.md` version badge, `sw.js`'s cache name, and appends commit message to `CHANGELOG.md`
- Current version: check `version.json`

### Globals discipline
There are ~400 `window._cc*` names referenced (~320 assigned) in `index.html` — do not add to the sprawl casually. (Check with a quick grep before quoting an exact count; it grows.)
- `window._cc*` is for **internal plumbing only** (core ↔ addon contracts). Always guard calls with `typeof window._ccFoo === 'function'`.
- Anything meant for users, automation, or external tools goes on the **`window.ClashControl.*` namespace** (defined near `_ccViewport` in index.html) as a thin guarded alias — follow the existing pattern there.
- Before adding a new global, check whether an existing one already covers it.

### Git / PR workflow
- **Don't open a pull request for every change.** Pile up commits on the working branch and only open a PR when starting a new piece of work, or if a single change is really big/risky enough to warrant its own review checkpoint. Repeatedly opening-and-merging a PR per small increment is noisy and not the desired cadence.

### When making changes
- **Always edit `index.html`** — that's where all the code is
- **Call `invalidate()`** after any change that affects the 3D view (camera, materials, visibility, highlights, ghost, grid, etc.)
- **Don't add new files** unless absolutely necessary — this is a single-file app by design
- **Don't add npm/build tooling** — the app runs directly in the browser
- **Keep the CHANGELOG.md updated** — the bump script handles this automatically on commit
- **Test before calling anything done:**
  - `node --test tests/*.test.js` — unit/wiring tests
  - `npm run lint:inline` — ESLint over the extracted inline `<script>` (0 errors expected; warnings are pre-existing and non-blocking)
  - `npm run typecheck` — `// @ts-check` (TypeScript, non-strict + strictNullChecks, no emit) over the standalone UMD modules (`cc-runtime.js`, `*-core.js`, `project-codec.js`, `safety-migrations.js`, …). New standalone modules: add `// @ts-check` and append the file to the script's list
  - `CC_CHROMIUM_EXECUTABLE=<path> CC_BROWSER_OFFLINE_DEPS=1 node tests/browser/smoke.mjs` (plus the other `tests/browser/*.mjs`) for real-browser checks — `CC_BROWSER_OFFLINE_DEPS=1` serves React/Three/JSZip/pdf.js/web-ifc from local `node_modules` when the sandbox can't reach the CDNs
  - Also just open `index.html` directly in a browser for quick manual checks

### Things NOT to touch without good reason
- The htm parser at the top of the script — it's hand-written and tested
- The IFC loader (web-ifc integration) — complex but working, handles property/material extraction
- The clash detection engine (AABB broad-phase + BVH tri-tri narrow-phase) — geometrically sensitive code. The Rust/WASM narrow-phase accelerator (`addons/wasm-engine-pkg/`) is guaranteed **bit-identical** to the JS reference (hit/no-hit, every point, depth, min-distance) — enforced by `tests/wasm-parity.test.js` and, for the refinement (contact, nesting, depth; `engine/src/refine.rs`), `tests/refine-parity.test.js`, plus a runtime self-check the addon runs before trusting the WASM path (see `addons/wasm-engine.js`). Any future drift between them is a regression, not an accepted approximation.
- The render-on-demand system (`_needsRender` / `invalidate`) — breaking this causes either no rendering or constant GPU waste

### Known quirks
- Three.js r180 is loaded as ESM via an import map (bumped from UMD r128 in v5.19.12) — use r180 docs; post-r155 color management / lighting defaults are explicitly tuned in the renderer setup, don't "fix" them back
- The view cube uses quaternion inversion (`cubeGroup.quaternion.copy(camera.quaternion).invert()`) — don't switch to camera-position approach, it causes mirroring
- Fly-to auto-detects whether to preserve camera angle or re-orient based on travel distance vs current camera distance
- The CI version-bump job only triggers when `index.html` or an `addons/*.js` file changed on that push to `main` (see Versioning above — there is no local pre-commit hook)

## File overview
```
index.html                  — The core application (UI, state, 3D viewer, clash engine)
cc-runtime.js               — No-build runtime module: service registry, deduplicating addon script loader, load-session coordinator (UMD; also consumed by node:test)
version.json                — Current version numbers
CHANGELOG.md                — Version history (auto-updated on commit)
README.md                   — Project readme with version badge
DESIGN.md                   — UI/UX design principles
docs/                       — Internal project docs not part of the product surface (excluded from the Vercel deployment by .vercelignore): AS_BUILT_DEVIATION.md, REDUCER_DECOMPOSITION_PLAN.md, IMPROVEMENT_PLAN.md, V7_RELEASE_PLAN.md, PERFORMANCE_NOTES.md, TAURI.md, INTERNALS.md, BRIDGE_GOVERNANCE.md, CONNECTOR_PROTOCOL.md, MCP_BUILD_GUIDE.md, marketing/
docs/AS_BUILT_DEVIATION.md  — Scope/roadmap: point-cloud-vs-BIM surface deviation (status, build plan, Wkb/Bbl Borger framing)
docs/REDUCER_DECOMPOSITION_PLAN.md — Status + narrow-slices plan for separating the reducer's state transitions from its inline side effects (persistence, analytics, cache invalidation, event wiring, loader lifecycle)
LICENSE                     — License file
OPEN_SOURCE_COMPONENTS.md   — Third-party library credits
manifest.json               — PWA manifest for installable app
sw.js                       — Service worker for offline caching (excludes /api/*)
icons/                      — PWA icons (192/512 px, normal + maskable)
scripts/bump-version.sh     — Pre-commit version bump script
scripts/generate-sri.js     — Generate SRI hashes for CDN scripts
vercel.json                 — Vercel config: function durations, redirects, a headers block (X-Content-Type-Options, Referrer-Policy, X-Frame-Options, frame-ancestors CSP, Permissions-Policy — COOP/COEP are deliberately NOT set; the app is not cross-origin isolated, so SharedArrayBuffer/multithreaded WASM are unavailable in production)
package.json                — Neon Postgres driver for serverless functions
addons/accessibility.js     — Deterministic building-code geometry checks (door width, thresholds, ramp slope, corridor/turning); thresholds from the active country pack or the user (no built-in numbers)
addons/align.js             — Point-cloud ↔ IFC manual 3-point rigid alignment (as-built verification)
addons/checks.js            — Model check engine: rule sets, classes, quantity takeoff, Excel in/out, comparing runs (docs/INTERNALS.md §21.74); its panel is in index.html
addons/data-quality.js      — Data quality / BIM-basics checks, the generic engine for national data standards declared by country packs, IDS 1.0 engine
addons/local-engine.js      — ClashControlEngine on this computer (port 19800): install, connect, update; the clash work itself goes through tauri-bridge.js
addons/openaec-bridge.js    — Bridge to OpenAEC Foundation sibling apps (Phase 1: open-pointcloud-studio over localhost HTTP)
addons/geoplace.js          — Real-world basemap placement (IfcSite lat/lon + IFC4 map conversion), tiles via /api/tile
addons/pointcloud.js        — Load LAS/PLY/PCD/XYZ/PTS/PTX point clouds as reference layers
addons/pwa.js               — Service worker registration, install prompt, update check
addons/revit-bridge.js      — Revit Connector WebSocket live link + clash push-back
addons/shared-project.js    — File System Access folder-sync collaboration: per-user append-only change files, conflicts shown to every user (INTERNALS §21.55)
addons/smart-bridge.js      — LLM bridge (MCP / ChatGPT / REST) — executes tool calls from AI assistants
addons/splat.js             — Gaussian Splat as-built captures as a first-class scene layer (.splat/.ply/.ksplat/.spz)
addons/tiles.js              — Streams photorealistic 3D Tiles (Google/Cesium/any tileset) as real-world context around a georeferenced model
addons/tauri-bridge.js      — Connection to the native Rust clash engine (desktop app, or ClashControlEngine via local-engine.js, which loads it): verifies it against the JS reference, then publishes `window._ccNativeNarrow` so the narrow-phase pool layer runs multi-core natively
addons/training-data.js     — Training data storage, JSONL export, sharing
addons/visibility.js        — Visibility (sight-line) clash detection — ray-cast against BVH for viewer/target/obstructer rules + regulation presets
addons/wasm-engine.js       — Rust WASM clash accelerator (mesh_intersect / mesh_min_distance), JS fallback
locales/                    — Community-contributed UI translation packs (JSON only, no code). loader.js fetches manifest.json + registers packs via _cc_t(); see locales/README.md
regulations/                — Country packs (JSON only, no code, each requires source citations): building-code thresholds, national data standards, CRS / 3D-tiles presets, name words, classification tables. loader.js registers every pack as data; see regulations/README.md
api/health.js               — Health check: AI + DB status
api/nl.js                   — NL proxy (Groq), only for clients older than §21.71
api/training.js             — Training data ingestion (replaces Google Forms)
api/project.js              — Shared project (project key, no login): append-only change log (`shared_changes`), cursor pull, lazy migration of old rows (INTERNALS §21.56)
api/title.js                — AI clash title generation (batch, Gemma 4)
api/triage.js               — AI clash triage (cluster context → severity / explanation / resolution)
api/tile.js                 — Map-tile proxy for the geoplace basemap (MapTiler when keyed, else OSM)
api/_lib.js                 — Shared serverless helpers (CORS allow-list, rate limiter)
eslint.config.mjs           — ESLint 9 flat config used by `npm run lint:inline`
scripts/lint-inline.js      — Extracts the main inline <script> from index.html (preserving line numbers) for ESLint
clash-assignment-core.js    — Non-addon core module: assignment rules (discipline-pair × storey → assignee/priority)
clash-classification-core.js — Non-addon core module: clash classification (spatial-hash clustering), deterministic severity + extent (graze/through/partial), review buckets (`reviewBucket`, `findTwice`) shared by both engines
clash-discipline-core.js    — Non-addon core module: discipline / MEP sub-discipline / role classification with provenance (stated before inferred), the trade-aware clash matrix, and the registries for pack data (locale `disciplineHints`, country `classifications`) — IFC-standard knowledge only, nothing language- or country-specific in code
clash-exceptions-core.js    — Non-addon core module: intersection exceptions (straight MEP penetrations, flush fittings) and the "structural penetration requires an opening / provision" check — post-classification annotations (`c.exception`, `c.missingProvision`) under `rules.exceptions`, all off by default
clash-history-core.js       — Non-addon core module: per-run history entries (totals + breakdowns by discipline pair / severity / assignee / review bucket, computed once at merge time), the Trends view's series and the history CSV / JSON export
model-diff-core.js          — Non-addon core module: model version comparison on a same-name reload — GlobalId match, world-space geometry signature (equal on a fresh load and a cache restore), moved / reshaped / property changes, the changed-element filter sets and the diff CSV
clash-identity-core.js      — Non-addon core module: stable clash identity across re-runs
clash-reconciliation-core.js — Non-addon core module: merges new detection results with prior status/assignment
clash-triage-core.js        — Non-addon core module: clash review smart filtering — storey normalisation across models, facets with live counts, suggested views, search, saved views (review buckets + severity/extent live in clash-classification-core.js)
storage-core.js             — Non-addon core module: local storage registry, budget and GC (`ClashControl.storage.*`)
shared-log-core.js          — Non-addon core module: the shared change log (`window._ccSharedLogCore`, also required by `api/project.js`) — change records, heads / conflicts by the change graph (never by time), delete-vs-edit conflicts (`covers`), resolutions, snapshots + safe cleanup, `.ccproject` and old cloud-row migration; the folder I/O is `addons/shared-project.js`
shared-session-core.js      — Non-addon core module: the sharing engine BOTH modes use (`window._ccSharedSessionCore`) — local actions → change records (clashes, issues incl. confirm-created ones, notes, viewpoints, model-check sets and decisions), records → app state + `_sharedConflict` markers, outbox, active-session registry (`noteAll` / `observeAll` / `resolve`); transports: `addons/shared-project.js` (folder) and the cloud block in `index.html` (`/api/project`)
country-pack-core.js        — Non-addon core module: country-pack contract — section validation (shared with scripts/validate-regulation.js), safeRegex, URL allow-list, the country resolver (`resolveCountry`), CRS registry + generic UTM builder
project-codec.js            — Non-addon core module: project state encode/decode for persistence
safety-migrations.js        — Non-addon core module: feature-flag gate + migration/self-check plumbing (`window._ccSafetyMigrations`)
renderer-contract.js        — Non-addon core module: pinned r180 renderer contract, checked by `tests/browser/smoke.mjs`
section-clipping.js         — Non-addon core module: section plane/box clipping helpers
viewer-camera-core.js       — Non-addon core module: pure orbit/zoom/pan math (`window._ccViewerCamera`), incl. the bounded zoom step `dollyStep` (always escapes on zoom-out, never zooms through a surface)
viewer-pick-core.js         — Non-addon core module: hit matrices (Mesh/InstancedMesh/BatchedMesh), first-visible-hit filter (clip planes, ghost, hidden) and the measure snap (vertex > midpoint > edge > face from feature edges)
viewer-pick-index.js        — Non-addon core module: scene pick index (`window._ccViewerPickIndex`, THREE passed in) — per-model BVH over world boxes of meshes / InstancedMesh / BatchedMesh instances behind `S.scenePick`; every scene pick (hover, click, snap, orbit pivot, walk) goes through it with results identical to the full-scene raycast
viewer-gizmo-core.js        — Non-addon core module: viewer gizmos (`window._ccViewerGizmo`) — screen-constant handle sizing (`pxScale`, persp + ortho), DESIGN.md token colours with idle/hover/active states (repainted on theme change), handle builders (tab / corner arc / arrow) and the section outline (model box ∩ plane) for the section plane, section box and floor-plan cut arrow
occlusion-core.js           — Non-addon core module: conservative CPU occlusion buffer + per-device verdict helpers (`occlusionCulling` flag: culls only after the device passes an offscreen culled-vs-unculled pixel check; never runs during detection)
analytics-consent.js        — Non-addon core module: consent-gated analytics, loaded by every SEO landing page too
bridge-headless.js           — Runs the app without a window for an AI: invisible Chrome/Edge + one-time file hand-over (`--headless`)
mcp-server.js                — MCP server (stdio) implementing Model Context Protocol for Claude Desktop/Code — distributed via GitHub Releases, not served from clashcontrol.io
smart-bridge-server.js      — Standalone Smart Bridge binary source — REST/WS bridge that `addons/smart-bridge.js` connects to; distributed via GitHub Releases
bridge-audit.js, bridge-governance.js, bridge-security.js, bridge-update.js, bridge-version.json — Smart Bridge binary build/update/governance/access-control tooling (`bridge-security.js`: exact Origin allow-list, loopback Host, PNA, pairing tokens — the same policy the Engine and Revit Connector enforce; browser side: `_ccRuntime.createBridgePairing` in `cc-runtime.js`)
engine/                     — Rust source for the WASM clash accelerator (`addons/wasm-engine-pkg/`) and the native-speed local engine's shared algorithm; the off-by-default `native` cargo feature (rayon `NativeEngine`, `engine/src/native.rs`) is what the desktop app links. Add new code at the END of `engine/src/lib.rs` (panic line numbers end up in the committed wasm). Rebuild only with `scripts/build-wasm-engine.sh`: rustc is pinned in `engine/rust-toolchain.toml`, deps in the committed `engine/Cargo.lock`, wasm-pack in the script, so the pkg is byte-reproducible from any checkout path; `--check` (CI job `wasm-reproducible.yml`) fails if the committed pkg differs from its source
desktop/                    — Tauri desktop app (shell + native clash-engine commands; see `docs/TAURI.md`, `desktop/README.md`)
```

## Addons — how they plug in

> **Vocabulary:** in user-facing UI these are always called **Integrations**
> (tab title, header button, palette entry). "Addon" is the internal/code
> term only (`addons/` dir, `_ccRegisterAddon`, docs). Don't mix them in UI copy.

Each addon is a plain IIFE loaded at runtime by the core via `addons/<name>.js` (see `_loadAddonScripts` / `_ccEnsureAddon` near the top of `index.html`'s main script; script fetching is deduplicated by `cc-runtime.js`). They share state with the core by:

- Reading globals the core exposes (e.g. `window._ccDispatch`, `window._ccBakeMesh`, `window._ccUid`)
- Registering callbacks the core calls into (e.g. `window._ccRunDataQualityChecks`)

### Rules for addons
- **The core app must still work if an addon fails to load.** Guard any core code that calls an addon with a `typeof window._ccFoo === 'function'` check.
- **Addons never mount their own React components.** The panel UI (e.g. Data Quality, Training Pill) lives in `index.html`; addons only expose data/utility functions.
- **No cross-addon imports.** If two addons need to share code, it either lives in the core or each addon has its own copy.
- **Put new heavy features here first.** If a feature is optional, rarely used, or loads large data, make it an addon instead of bloating `index.html`.

### What each addon does
- `accessibility.js` — Deterministic building-code geometry checks (door clear width, threshold height, ramp slope, corridor/turning clearance). No built-in numbers: thresholds come from the active country pack (`engines.accessibility`), else from values the user enters (`_ccSet/GetAccessibilityCustomThresholds`, never overriding a pack), else per call; a check without a threshold does not run. Space-role words from the pack's `naming.spaceRoles`. Exposed via `window._ccRunAccessibilityChecks`.
- `checks.js` — Model check (`window._ccChecks`): rules a coordinator writes in the app and runs on every version, decisions that survive new GlobalIds, classes, takeoffs. National templates are the `templates` section of a country pack. State: project slice `checks`; every function is an AI command (`_COMMANDS`).
- `data-quality.js` — All check engines used by the Data Quality panel: general + BIM basics (IFC-neutral), the generic national-standards engine (`_ccDataQualityStandards` / `_ccRunStandard` / `_ccStandardApplicability`; ILS v2 / NL-SfB and RVB are data in `regulations/nl.json`), IDS 1.0. Exposed via `window._ccRunDataQualityChecks` et al.
- `local-engine.js` — The installable ClashControlEngine (own repo: a Python shell around the `engine/` crate as a C library, port 19800): download, URL-scheme start, pairing, self-update, status. It judges element pairs only; the rules exist once, in `index.html`. An engine whose `/status` `native` number differs from `NATIVE_API` is shown as outdated and not used (the browser does the check). **Never remove this product without asking.** docs/INTERNALS.md §21.72.
- `geoplace.js` — Places the loaded model on a real-world raster basemap. Reads `IfcSite` RefLatitude/Longitude (and the IFC4 `IfcMapConversion`/`IfcProjectedCRS` georef the core extracts into `spatialHierarchy.mapConversion`), or accepts a manual lat/lon, then stitches map tiles (via the same-origin `/api/tile` proxy) onto a ground plane. The model never moves — the basemap is positioned in IFC space. "Place from CRS" reprojects IfcMapConversion E/N with lazy-loaded proj4 (placement-grade); the CRS registry is the core's WGS84 / Web Mercator + generic UTM zones plus every country pack's `geo.crs`, and the selector defaults to the detected CRS, else the active pack's `geo.defaultCrs`.
- `pointcloud.js` — Loads LAS/PLY/PCD/XYZ point clouds as reference layers (e.g. survey scans), recentred near origin for precision. Display-only; not fed to the clash engine.
- `pwa.js` — Service-worker registration, update polling, and the "install as app" prompt. Everything else in the app works without it.
- `revit-bridge.js` — WebSocket live link to the ClashControl Connector Revit plugin. Ingests geometry + properties, converts to Three.js meshes, supports `REPLACE_MODEL` on re-sync and linked models. Also handles one-way push of clashes back to Revit.
- `shared-project.js` — File System Access API collaboration. Users pick a shared folder (OneDrive/Dropbox/NAS); each user writes only new small files of their own (`<name>.ccshared/changes/<userId>/…`) with decision change records, read back incrementally (an idle check reads no file contents). Concurrent edits of one field are conflicts shown to every user until someone resolves them (`shared-log-core.js`, docs/INTERNALS.md §21.55). An old `.ccproject` is migrated once into a snapshot. No backend.
- `smart-bridge.js` — LLM bridge connecting ClashControl to AI assistants over WebSocket: Claude Desktop/Code via the bundled MCP server, ChatGPT via a REST bridge + OpenAPI Actions, or any function-calling LLM via REST. Receives tool calls from the bridge server (localhost:19802) and executes them through `window._ccDispatch` and friends.
- `splat.js` — Loads 3D Gaussian Splat as-built captures (.splat/.ply/.ksplat/.spz) as a first-class scene layer alongside IFC and point clouds, via Spark.js on its own r180 ESM canvas synced to the core camera.
- `tiles.js` — Streams photorealistic 3D Tiles (Google Photorealistic, Cesium ion, or any tileset URL) as real-world context around a georeferenced model via NASA-AMMOS 3DTilesRendererJS. The model never moves; the tileset is placed in ENU/ECEF space around the anchor. Keyless national layers (e.g. PDOK) are the active country pack's `geo.tiles3d` presets.
- `tauri-bridge.js` — The native clash engine for both hosts: the desktop app (Tauri commands `engine_info` / `narrow`, `desktop/src-tauri/src/engine_cmds.rs`) and ClashControlEngine (`window._ccNativeBridge.attach`, called by local-engine.js). It self-checks whole records against `window._ccJsMeshIntersectRef.records` and only then publishes `window._ccNativeNarrow`; `_ccNarrowPoolCreate` in `index.html` uses it in place of the Web Worker pool. Shapes stay in the engine between runs. Any error takes it out of use (fallback: main-thread WASM/JS). Request layout: `engine/src/native.rs`; test double: `tests/_native-host.js`.
- `training-data.js` — Pure data layer for clash + NL training data: ring-buffer storage (cap 5000 clash / 2000 NL), JSONL export, share helpers.
- `wasm-engine.js` — Loads the Rust WASM module for hardware-accelerated clash detection, exposing `window._ccWasmIntersect` / `window._ccWasmMinDist` as drop-in replacements for the JS BVH+Möller engine, plus `window._ccWasmEngine`: a cached-BVH variant (each element's triangles copied + BVH built once, keyed by the identity of its triangle array; only published after its own JS-reference self-check, unpublishes itself on any error). Falls back per pair to the stateless WASM path, then to the built-in JS engine. The browser detection loop can also run the narrow phase in a Web Worker pool (safety flag `detectWorkerPool`, on by default, off via `?ccSafety=-detectWorkerPool`; workers only pre-compute per-pair results that `_processCandidate` consumes in order, so output is identical; any worker failure falls back to the main thread; knobs/last-run stats on `window._ccNarrowPool`). `tests/browser/office-clash-parity.mjs` asserts identical results across JS / stateless WASM / cached Engine / worker-pool paths.

### i18n & country packs (locales/, regulations/)

Two community-contribution directories, same lazy-addon loading contract but a stricter rule: **contributed files must be pure JSON, never `.js`** — the only executable code is the maintainer-authored `loader.js` in each directory, which `fetch()`s + `JSON.parse()`s the manifest and pack files (never `eval`/`Function` on their content). This is a deliberate security boundary: a malicious or careless community pack can only ever be bad *data*, never a code-execution vector in every user's browser.

- **The core is IFC-neutral.** Nothing country- or language-specific belongs in `index.html`, the addons or the core modules: building-code numbers, national data standards (rules + labels), national CRS definitions, map/3D-tiles services, words in model/element names and classification-system names are **country-pack data** (`regulations/<region>.json`; schema in `regulations/README.md`, validation in `country-pack-core.js`). Core code keeps IFC-standard knowledge and English generic defaults only. Patterns in packs are strings compiled through `_ccCountryPackCore.safeRegex` (length cap, no nested quantifiers / backreferences / lookbehind); pack URLs are https on an allow-list mirrored in the CSP. Exception kept on purpose: the NL command regex parser stays English.
- **Core registry** (`index.html`, near the Addon Registry): `window._cc_t(key, englishFallback, vars?)` for translated strings — falls back to `englishFallback` for any missing key or no active pack, so a partial/incorrect pack never breaks the app. `window._ccRegisterLocalePack`/`_ccSetLocale`/`_ccGetLocale` for language. Country packs: `_ccRegisterCountryPack` (data only), `_ccGetCountryPacks()`, `_ccGetCountryPack(region?)` (active one), `_ccResolveCountry(models)` → `{region, reason, detail}`, `_ccAutoRegion`, `_ccSetRegulationRegion(region|'none'|null, {persist})`, `_ccGetRegulationRegion()`, `_ccGetRegulationMode()`, `_ccGetRegulationPreset(region, engine)` (a pack's `engines.<engine>` values). Components that render region-dependent UI call `useCcRegion()` to re-render on `cc-regulation-changed`. Consumers: accessibility thresholds + space roles, the DQ standards engine (+ `idsSpecs` in the IDS panel), geoplace CRS registry/default, tiles3d presets, visibility term groups + national presets, revit-bridge discipline hints, smart-bridge classification keys.
- **Language follows the user**, stored per-browser (`localStorage` key `cc_locale`, set via `_ccSetLocale`/read via `_ccGetLocale`) and changed in Settings. `locales/loader.js` loads the saved pack at startup; with **no saved choice** it auto-detects from `navigator.languages` (exact tag or primary subtag; English ranked above every pack language wins) and activates it **without persisting** (`_ccSetLocale(lang, {persist:false})`), so a detected language never counts as the user's choice. A saved `''` means the user explicitly picked English and is never overridden (`tests/locale-autodetect.test.js`). **Country packs follow the model**, not the user — a Tokyo-based user reviewing a Berlin model needs German thresholds, not Japanese ones. `_ccResolveCountry` precedence: Settings pick (saved in `cc_regulation_region`; `'none'` = always IFC-neutral) > `IfcPostalAddress.Country` (IfcSite/IfcBuilding address, extracted by `extractSpatialHierarchy`, so the worker and the fallback agree) > `IfcProjectedCRS` EPSG/alias in a pack's `geo.crs` > IfcSite lat/lon in a pack's `geo.bounds`. A resolved pack is activated on model changes **without** being saved (like the locale auto-detect); with none, only IFC-neutral checks run. Name-language data (`naming.visibilityTerms`, `revitDisciplineHints`, `classificationKeys`, `codeKeys`) applies from every registered pack, since model names follow the authoring language.
- **Discipline data is pack data too:** a locale pack may carry a `disciplineHints` section (name tokens for disciplines, MEP trades, provision/zone roles) and a country pack a `classifications` section (classification-code tables such as NL-SfB, each with its own `source`). Both loaders register them from EVERY pack flagged in the manifest (`"disciplineHints": true` / `"classifications": [...]`), independent of the active language/region, then call `window._ccReclassifyModels`. `regulations/loader.js` fetches and registers every manifest pack at startup (data only; activation is the resolver's/Settings' job). A pack with no accessibility thresholds has `"thresholds": false` in the manifest.
- Country packs require `source` citations and default `verified: false` — thresholds are safety-relevant numbers (door widths, ramp slopes, turning clearances) and a wrong value is worse than a missing one. `nl.json` carries the rule data of the former built-in Dutch engines (unverified, sources say so; `tests/country-pack-nl-parity.test.js` proves output-identical); `be`/`ch`/`gb` carry only a national CRS. Keep `verified` honest: `true` only after someone checked the citation.
- Contribution path: a normal PR (see `locales/README.md` / `regulations/README.md`), or the issue-upload flow for non-developers — attach a `.json` pack to the `contribute-locale-pack.yml`/`contribute-regulation-pack.yml` issue template; once a maintainer applies the `contribution:review-passed` label, `.github/workflows/contribute-pack.yml` runs `scripts/apply-contributed-pack.js` (same validators as CI) and opens a draft PR automatically. Both `lang`/`region` schemas and BCP-47/region-code formats are generic — no code changes are needed to add a new language or region, only a new JSON file + manifest entry.

## Backend (Vercel Serverless + Neon Postgres)

The app is deployed at `www.clashcontrol.io` on Vercel. The backend consists of serverless functions in the `api/` directory.

### Environment Variables (set in Vercel dashboard)
- `GROQ_API_KEY` — Groq API key. **The backend for `/api/nl`** (fast, generous free tier; OpenAI-compatible function calling). Default model `llama-3.3-70b-versatile`, overridable via `GROQ_MODEL`. When unset, `/api/nl` returns 503 and the client uses its built-in offline regex commands. **Gemma was dropped from `/api/nl`** (unreliable free-tier quota).
- `GEMINI_API_KEY` — Google AI Studio API key for Gemma 4 — used by `/api/title` and `/api/triage` (the NL endpoint no longer uses Gemma; legacy `GOOGLE_AI_KEY` also accepted)
- `POSTGRES_URL` — Vercel Postgres / Neon connection string (auto-injected when you link a Vercel Postgres database; legacy `DATABASE_URL` also accepted)
- `MAPTILER_KEY` — (optional) MapTiler key for satellite basemap tiles via `/api/tile`. When unset, the proxy serves OpenStreetMap tiles.

### API Endpoints
- `GET /api/health` — Returns `{ ai: bool, db: bool, model: string }`
- `POST /api/nl` — NL command proxy (only old clients still call it). Body: `{ command, context, replyContext }`. Returns `{ intent, ...params }`
- `POST /api/training` — Training data. Requires `X-CC-Consent: true` header. Types: `nl_command`, `clash_feedback`, `detection_run`
- `POST /api/project` — Create shared project. Returns `{ id, name }`
- `GET /api/project?id=KEY&v=2&after=CURSOR[&limit=n]` — Change records after the cursor: `{ v, project, changes, names, cursor, more }` (without `v`: read-only legacy `issues` view for old clients)
- `PUT /api/project?id=KEY` — Append change records. Body: `{ v:2, user, name, changes:[record] }` → `{ v, accepted, known, invalid }` (idempotent by record id; the old `{ issues }` shape is refused with `error:'client_outdated'`, nothing written)
- `POST /api/title` — Generate AI titles. Body: `{ clashes: [...] }` (max 20)
- `POST /api/triage` — AI clash triage for a cluster. Body: cluster context packet. Returns `{ title, severity, explanation, resolution_options[] }`
- `GET /api/tile?z=&x=&y=` — Map-tile proxy for the geoplace basemap (MapTiler satellite when `MAPTILER_KEY` is set, else OpenStreetMap)

### AI: the user's own, over MCP (docs/INTERNALS.md §21.71)
ClashControl has no built-in assistant. The user connects their own AI (Claude, ChatGPT, a local model) through the Smart Bridge; the "Connect AI" button and the AI panel (`AiConnect`, `NLCommandPanel`) start that.
- **Every function is a command.** An AI gets two entries, `list_commands` and `run_command`. The registry is `_COMMANDS` in `addons/smart-bridge.js` plus the command palette (`_ccBuildCommands`). Never add a separate MCP tool; a new palette command or button is reachable at once.
- A command with arguments = `handlers.<name>` + an entry in `_COMMANDS` + a tier in `bridge-governance.js` (`tests/ai-tools.test.js`). It must dispatch actions the reducer knows.
- `mcp-server.js --mcp --headless` runs the app without a window (`bridge-headless.js`).
- The fixed offline commands (regex parser, `processNLCommand`) still work from the palette. `/api/nl` stays only for old clients.

### Shared Issues
- No login required. Uses shareable project keys (e.g., `MEP-abc123`) — anyone with the key or share link has full read **and edit** access; there's no read-only sharing or per-person permissions (the UI now says this explicitly, see the Quick Share panel copy)
- Same model as the shared folder (docs/INTERNALS.md §21.55 / §21.56): the project is an append-only log of small change records (`{id, user, ts, target:{kind,key}, field, value, base, resolves?, prev?, resolution?, covers?}`, ~200–400 bytes; team decisions + identity only — clash identity key, issue/note/viewpoint ids). The server stores and numbers them (`seq`, the pull cursor) and never decides who wins; clients compute heads/conflicts with `shared-log-core.js` through `shared-session-core.js`
- IFC metadata (types, names, storeys, materials) is derived locally from each user's loaded model
- Conflicts: two edits of the same field made on the same version (neither author had seen the other's) are a CONFLICT shown to every user — never an automatic winner, never a rejected edit, however far apart in time; the field keeps the last agreed value until someone resolves it (pick a value or enter a new one). A delete made while someone else edited the item is a conflict too (keep / delete). Everything stays in the log. Old per-issue rows (`shared_issues`) are migrated into records on a project's first v2 access; the change-log table and columns are created by the API itself on first use (`ensureChangeLogSchema`, the same statements as `api/schema.sql`). DELETE is separately gated by a creator-held `editKey`, stored server-side as a SHA-256 hash (never plaintext, `api/project.js` `hashEditKey`/`editKeyMatches`) — PUT deliberately stays open to anyone with just the project key, that IS the collaboration model. Projects can optionally be created with an expiry (`expiresInDays`, `api/schema.sql` `expires_at`); default is no expiry.
