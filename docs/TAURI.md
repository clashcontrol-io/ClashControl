# Desktop (Tauri) Plan — one codebase, browser + installable

**Goal:** an installable desktop version that breaks through the browser's
large-federation ceilings, while `www.clashcontrol.io` keeps working exactly
as it does today — same `index.html`, no fork, no bundler in dev.

## Why Tauri fits this codebase

Tauri renders a system WebView (WebView2 / WKWebView / WebKitGTK) around our
existing single-file app and adds a Rust backend in the same process. That
matches two facts about ClashControl:

1. The app is already a static `index.html` — Tauri can serve it as-is.
2. The performance-critical native code **already exists in Rust**
   (`engine/` — BVH + tri-tri + spatial hash, currently compiled to WASM).
   In Tauri it runs natively: full multithreading, SIMD, no WASM 4 GB
   memory ceiling, no copy-in/copy-out of triangle buffers.

## What the desktop version actually lifts (and what it doesn't)

| Ceiling | Browser today | Tauri desktop |
|---|---|---|
| Tab OOM kill (~3–4 GB heap) | Hard wall; tab dies | Process uses machine RAM; geometry can live on the Rust side |
| File read | Whole `ArrayBuffer` in JS | Streamed chunked reads from Rust (`std::fs`), source buffer never fully in JS |
| Geometry cache | IndexedDB (quota, eviction) | Plain files in app data dir — no quota, instant project switch |
| Clash narrow phase | WASM (1 thread, 4 GB) | Native Rust, rayon-parallel across cores |
| localhost LLM / bridges | Mixed-content blocked → separate Connector download | WebView talks to localhost directly; bridge can be **built in** |
| Rendering draw calls | Three.js/WebGL limits | **Unchanged** — same WebView GPU path; LOD/instancing still matter |
| web-ifc parsing memory | WASM 4 GB heap | Unchanged short-term (web-ifc stays in the WebView); mitigated by streamed loads + aggressive disposal; native parser is a later option |

Realistic outcome: 300–500 MB federations that currently kill the tab become
workable; multi-GB parity with Navisworks is **not** promised by the shell
alone — it additionally needs the Phase 3 parsing/streaming work.

## Coexistence rules (non-negotiable)

- **One `index.html`.** No desktop fork. Desktop capabilities arrive through
  a new `addons/tauri-bridge.js`, loaded like every other addon and inert in
  the browser. Detection: `typeof window.__TAURI__ !== 'undefined'`.
- **The existing addon law applies:** the web app must work when the addon
  is absent; the desktop app must degrade to web behaviour when a native
  call fails. Same `typeof window._ccFoo === 'function'` guards.
- Public surface goes on `window.ClashControl.*` per CLAUDE.md.
- `sw.js` / PWA registration is skipped inside Tauri (assets are local;
  `pwa.js` already no-ops gracefully when SW registration fails).
- CDN dependencies are vendored into the desktop bundle at **build time**
  (small script rewrites the CDN URLs to local copies — pinned versions +
  SRI hashes make this mechanical). Dev workflow stays CDN-based.

## Phases

### Phase 0 — Shell (1–2 days)
- `desktop/` directory: `cargo tauri init`, `tauri.conf.json` with
  `frontendDist` pointing at the repo root (or a build step that copies
  `index.html` + `addons/` + `icons/` + vendored CDN files into `desktop/dist`).
- CSP: extend the meta CSP for `tauri:` / `ipc:` schemes (Tauri injects its
  own; verify no conflict with ours).
- GitHub Action `release-desktop.yml` modeled on `release-smart-bridge.yml`:
  matrix build (Windows NSIS, macOS dmg, Linux AppImage/deb) on
  `desktop-version.json` bump. Unsigned at first; signing is a later
  certificate/notarization chore, not a blocker for testing.
- **Exit criterion:** installer opens, loads an IFC, runs detection — identical
  to the website.

### Phase 1 — Native quick wins (~1 week)
`addons/tauri-bridge.js` + Rust commands:
- **Native file open/save** (file dialogs, `.ifc`/`.ccproject`/`.bcf` file
  associations, drag-drop of huge files without the browser's File cloning).
- **Streamed model reads**: Rust reads the IFC in chunks; JS receives the
  bytes it needs and releases them (kills the "2× file size in heap during
  load" spike).
- **Disk geometry cache**: replace the IndexedDB geo-cache path with app-data
  files behind the same `idbSaveGeoCache`-shaped interface (guarded swap).
- **Built-in Smart Bridge**: register the existing bridge endpoints
  (`/llm/autodetect`, MCP server) as Tauri commands / a local listener —
  desktop users get Ollama/Claude/MCP with **zero extra installs**, retiring
  the separate Connector download on desktop.

### Phase 2 — Native clash engine (status: implemented, unit/integration-tested; NOT yet exercised in a packaged installer on all 3 OSes)
What exists (all verified in CI-style runs, see "Verified" below):
- `engine/` has an off-by-default `native` cargo feature (`engine/src/native.rs`,
  rayon, `cores - 1` threads): one request brings new shapes and pairs, the
  answer is one finished record per pair (hit, clearance, contact, nesting,
  depth). The SAME code the WASM build uses; layout at the top of the file.
- `desktop/src-tauri/src/engine_cmds.rs`: Tauri commands `narrow` and
  `engine_info`. Raw bytes, not JSON float arrays; `async` (off the UI
  thread). Only these are allowed: `build.rs` declares them and
  `capabilities/default.json` grants exactly those `allow-*` permissions (a
  unit test keeps build.rs, the handler list and the capability file in
  sync). `csp` stays `null` as before.
- `addons/tauri-bridge.js`: self-check against the JavaScript, then publishes
  `window._ccNativeNarrow`, which `_ccNarrowPoolCreate` uses in place of the
  Web Worker pool. Shared with ClashControlEngine; see INTERNALS §21.72.
- `addons/local-engine.js`: in the desktop app it shows no download prompts.

Verified: `cargo test --features native` in `engine/`, `cargo test` in
`desktop/src-tauri` (Linux), `tests/tauri-bridge.test.js`, and the `native`
mode of `tests/browser/office-clash-parity.mjs` (real bridge, test host).

Not done / honest limits:
- Measured through ClashControlEngine (same code, same bridge), see INTERNALS
  §21.72; not yet end to end inside the packaged desktop app.
- Triangles are duplicated in Rust memory (f32 copy per registered element,
  reset above 512 MB; garbage-collected elements are dropped with the next request).
  Geometry still originates in the WebView (web-ifc); Rust-side geometry
  ownership belongs to Phase 3.
- Windows/macOS were not built or run; only Linux (WebKitGTK) was.
- CI (`release-desktop.yml`) does not yet run the desktop cargo tests.

### Phase 3 — Big-model loading (research → ~2 weeks, the real ceiling-breaker)
- Storey-/discipline-scoped loading: parse the full IFC on the Rust side once
  (native web-ifc build or IfcOpenShell via FFI — decision point), persist a
  tiled geometry cache, stream only visible scopes into the WebView.
- This is where multi-GB federations become honest. Decouple from Phases 0–2;
  ship value before this lands.

### Ongoing
- Auto-update via the Tauri updater (feeds from GitHub releases).
- `desktop-version.json` versioned independently of the web `version.json`
  (web ships continuously; desktop ships in releases).

## Risks
- **WebView variance:** WebGL2 perf differs (WebKitGTK on Linux is the weak
  spot). Mitigation: desktop is an enhancement layer; anything broken falls
  back to the web code path. Test matrix = the 3 OS WebViews.
- **Two release artifacts** to keep green. Mitigation: the browser smoke test
  (`tests/browser/smoke.mjs`) runs against the same `index.html` both ship;
  add a desktop smoke job later using `tauri-driver`.
- **Scope creep toward a fork.** The addon boundary is the defense — if a
  change requires `if (isTauri)` inside core `index.html` beyond the addon
  loader, it's designed wrong.

## Decision needed before Phase 0
- Product name/positioning (e.g. "ClashControl Desktop") and whether the
  website nudges large-model users toward it (the new memory guardrail toast
  is the natural hook).
