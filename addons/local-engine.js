// ── ClashControl Addon: ClashControlEngine ──────────────────────
// Connects to ClashControlEngine on this computer (port 19800): the same Rust
// clash code the browser runs as WASM, on all CPU cores. It judges element
// pairs (hit, point, depth, distance); the browser picks the pairs, applies the
// rules and makes the list. The connection is addons/tauri-bridge.js over HTTP,
// which checks the engine against the JavaScript before using it.
//
// Engines from before that (Python, up to 0.3.x) report no `native` number:
// they are shown as outdated and not used, the browser does the check.

(function() {
  'use strict';

  // i18n passthrough: translated through the core's locale registry (window._cc_t) when it is
  // present, plain English otherwise, so this addon never depends on the core being newer.
  function _i18n(key, en, vars) {
    if (typeof window._cc_t === 'function') return window._cc_t(key, en, vars);
    return vars ? String(en).replace(/\{(\w+)\}/g, function(m, k) { return Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m; }) : en;
  }

  var _localEngineUrl = 'http://localhost:19800';

  // The engine only serves the ClashControl origin and requires a short-lived
  // pairing token (POST /pair) on everything but /status. cc-runtime.js owns the
  // handshake; an engine that predates pairing is detected and used as before.
  var _pairing = (window._ccRuntime && window._ccRuntime.createBridgePairing)
    ? window._ccRuntime.createBridgePairing() : null;
  function _engineFetch(path, init) {
    return _pairing ? _pairing.fetch(_localEngineUrl, path, init) : fetch(_localEngineUrl + path, init);
  }
  var _engineVersion = null;
  var _lastKnownVersion = null;
  var _updateChecked = false;   // true after the first /update check per connection
  var _updateInterval = null;   // periodic /update check handle

  // ── Download URLs for standalone executables ──────────────────
  // mac/linux ship as tar.gz (preserves executable bit); Windows is a self-contained .exe.
  // Release tag is fetched from GitHub API; falls back to this one if unavailable.
  var _engineReleaseTag = 'v0.2.6'; // fallback; will be updated from GitHub API

  function _buildDownloads() {
    var _releaseBase = 'https://github.com/clashcontrol-io/ClashControlEngine/releases/download/' + _engineReleaseTag + '/';
    return {
      win:   {url: _releaseBase + 'clashcontrol-engine-win.exe',       label: 'Windows (.exe)',    cmd: 'clashcontrol-engine.exe --install'},
      mac:   {url: _releaseBase + 'clashcontrol-engine-mac.tar.gz',    label: 'macOS (.tar.gz)',   cmd: 'tar -xzf clashcontrol-engine-mac.tar.gz\n./clashcontrol-engine --install'},
      linux: {url: _releaseBase + 'clashcontrol-engine-linux.tar.gz',  label: 'Linux (.tar.gz)',   cmd: 'tar -xzf clashcontrol-engine-linux.tar.gz\n./clashcontrol-engine --install'}
    };
  }

  // Initializes with fallback version, then updates if API succeeds.
  // This ensures downloads work immediately without waiting for the API.
  var _downloads = _buildDownloads();

  function _fetchLatestReleaseTag() {
    fetch('https://api.github.com/repos/clashcontrol-io/ClashControlEngine/releases/latest', {cache:'no-store'})
      .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function(j) {
        var newTag = (j && j.tag_name) || _engineReleaseTag;
        console.log('[LocalEngine] GitHub API returned:', newTag);
        if (newTag !== _engineReleaseTag) {
          console.log('%c[LocalEngine] Updating release from ' + _engineReleaseTag + ' to ' + newTag, 'color:#22c55e;font-weight:bold');
          _engineReleaseTag = newTag;
          _downloads = _buildDownloads(); // rebuild with new tag
        }
      })
      .catch(function(e) {
        console.warn('[LocalEngine] Failed to fetch latest release:', e && e.message || e);
      });
  }

  function _detectOS() {
    var ua = navigator.userAgent || '';
    if (/Win/.test(navigator.platform || ua)) return 'win';
    if (/Mac/.test(navigator.platform || ua)) return 'mac';
    return 'linux';
  }

  // ── Single /status probe with configurable timeout ───────────
  function _probeStatus(timeoutMs) {
    var fetchOpts = {method:'GET', cache:'no-store'};
    try { if (AbortSignal.timeout) fetchOpts.signal = AbortSignal.timeout(timeoutMs || 500); } catch(e){}
    return fetch(_localEngineUrl + '/status', fetchOpts)
      .then(function(r){ if (!r.ok) throw new Error('HTTP '+r.status); return r.json(); });
  }

  // Generation counter for canceling in-flight connect polls. Every new
  // _connectLocalEngine call bumps this; tick() aborts if its captured
  // generation no longer matches. destroy() also bumps it to cancel.
  var _connectGen = 0;
  function _cancelPendingConnect() { _connectGen++; }

  // Extract engine metadata from a /status JSON payload and detect
  // version changes, which the UI treats as "force reconnect" because
  // the new engine may have a different port or backend set.
  function _applyStatus(j, d) {
    try { localStorage.setItem('cc_local_engine_seen', '1'); } catch(e){}
    var version = j && j.version || null;
    var cores = j && j.cores || null;
    var versionChanged = !!(_lastKnownVersion && version && version !== _lastKnownVersion);
    if (versionChanged) {
      console.log('[LocalEngine] Version changed ' + _lastKnownVersion + ' \u2192 ' + version + ', forcing reconnect');
    }
    _engineVersion = version;
    _lastKnownVersion = version;
    if (versionChanged) { _updateChecked = false; }
    var outdated = !(j && j.native === NATIVE_API);
    if (versionChanged) _setInUse(false);
    if (!outdated) _setInUse(true, d, j.threads);
    var updateAvailable = !!(j && j.update_available);
    // Engine ≤0.2.5 sends {latest, release_url}; the planned shape is
    // {update_version, update_url}. Accept both so the update banner
    // shows a version + link against every released engine.
    var updateVersion = (j && (j.update_version || j.latest)) || null;
    var updateUrl = (j && (j.update_url || j.release_url)) || null;
    if (d) d({t:'UPD_LOCAL_ENGINE', u:{
      available:true, checking:false, connecting:false, installing:false, failed:false,
      active:true, wasInstalled:true,
      version:version, cores:cores, threads:j && j.threads, outdated:outdated,
      updateAvailable:updateAvailable, updateVersion:updateVersion, updateUrl:updateUrl
    }});
    try { localStorage.setItem('cc_local_engine','1'); } catch(e){}
    // Poll GET /update once per connection (or after a version change).
    // Done after the status dispatch so the UI is already in "connected" state.
    if (!_updateChecked) { _updateChecked = true; _checkForUpdate(d); }
    return {versionChanged: versionChanged, version: version};
  }

  // ── Passive check: a single /status probe ────────────────────
  // Used on addon init and for the "Refresh" button in the connected
  // panel. Does NOT trigger the URL-scheme launcher.
  function _checkLocalEngine(d) {
    if (d) d({t:'UPD_LOCAL_ENGINE', u:{checking:true}});
    return _probeStatus(2000)
      .then(function(j){
        _applyStatus(j, d);
        return true;
      })
      .catch(function(err){
        // Connection-refused / timeout is the normal idle state (no local
        // engine running). Only log on the first failure of a session so
        // the console doesn't fill with the same line every poll.
        if (!window._ccLocalEngineProbeWarned) {
          console.log('[LocalEngine] /status probe failed:', err && err.message || err);
          window._ccLocalEngineProbeWarned = true;
        }
        if (d) d({t:'UPD_LOCAL_ENGINE', u:{available:false, checking:false}});
        return false;
      });
  }

  // ── Update check: GET /update ────────────────────────────────
  // Called once after each successful connection and periodically (every 30 minutes).
  // If the engine reports update_available, automatically triggers the
  // self-update flow (POST /update + poll until restart).
  // Silently ignored if the engine is down or doesn't support the endpoint.
  function _checkForUpdate(d) {
    var fetchOpts = {method:'GET', cache:'no-store'};
    try { if (AbortSignal.timeout) fetchOpts.signal = AbortSignal.timeout(3000); } catch(e){}
    return _engineFetch('/update', fetchOpts)
      .then(function(r){ if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function(j) {
        if (j && j.update_available) {
          // Engine ≤0.2.5 sends {latest, release_url}; accept the planned
          // {update_version, update_url} shape too. This is the only place
          // the update info reaches state — /status never carries it.
          var _uv = j.update_version || j.latest || null;
          var _uu = j.update_url || j.release_url || null;
          if (d) d({t:'UPD_LOCAL_ENGINE', u:{updateAvailable:true, updateVersion:_uv, updateUrl:_uu}});
          console.log('%c[LocalEngine] Update available — auto-updating to', 'color:#fbbf24;font-weight:bold', _uv || 'latest');
          // Auto-trigger the self-update: POST /update, then poll /status
          // until the engine restarts. No user interaction required.
          _applyEngineUpdate(d);
        }
      })
      .catch(function() { /* /update not present or engine unreachable — ignore */ });
  }

  // ── Poll /status until engine restarts (post-update) ─────────
  // Does NOT fire the URL scheme — the engine restarts itself.
  function _pollForRestart(d, timeoutMs) {
    var gen = ++_connectGen;
    var deadline = Date.now() + (timeoutMs || 30000);
    function tick() {
      if (gen !== _connectGen) return;
      if (Date.now() >= deadline) {
        if (d) d({t:'UPD_LOCAL_ENGINE', u:{updating:false, available:false, failed:true}});
        return;
      }
      _probeStatus(2000)
        .then(function(j) {
          if (gen !== _connectGen) return;
          _applyStatus(j, d);
          if (d) d({t:'UPD_LOCAL_ENGINE', u:{updating:false}});
        })
        .catch(function() { setTimeout(tick, 2000); });
    }
    setTimeout(tick, 1500); // wait for engine to start shutting down
  }

  // ── Trigger self-update: POST /update ─────────────────────────
  // Tells the engine to download the latest release, replace its own
  // binary, and restart. We then poll until it comes back online.
  function _applyEngineUpdate(d) {
    if (d) d({t:'UPD_LOCAL_ENGINE', u:{updating:true, updateAvailable:false}});
    var fetchOpts = {method:'POST', cache:'no-store'};
    try { if (AbortSignal.timeout) fetchOpts.signal = AbortSignal.timeout(5000); } catch(e){}
    return _engineFetch('/update', fetchOpts)
      .then(function() {
        console.log('%c[LocalEngine] Self-update triggered, waiting for restart\u2026', 'color:#fbbf24');
        _pollForRestart(d, 60000); // up to 60s for the update + restart
      })
      .catch(function(e) {
        console.warn('[LocalEngine] POST /update failed:', e && e.message || e);
        if (d) d({t:'UPD_LOCAL_ENGINE', u:{updating:false, updateAvailable:true}});
      });
  }

  // Trigger a browser download of the OS-appropriate engine binary.
  // MUST be called from within a user-gesture handler. Uses a programmatic
  // <a download> click — the standard cross-browser pattern that forces
  // a file download rather than opening in a new tab.
  function _triggerEngineDownload() {
    try {
      var os = _detectOS();
      var dl = _downloads[os];
      var a = document.createElement('a');
      a.href = dl.url;
      a.download = '';
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(function(){ try { document.body.removeChild(a); } catch(e){} }, 100);
    } catch(e) {
      console.warn('[LocalEngine] download trigger failed:', e && e.message || e);
    }
  }

  // ── Optimistic connect: URL scheme → poll → fall through ─────
  //
  // 1. Fire clashcontrol://start via an <a>.click() inside the user
  //    gesture. The browser has no API to check handler availability;
  //    we just try. A user-gesture anchor click is the only form most
  //    browsers route to a custom scheme without a security prompt.
  // 2. Poll /status while the daemon boots. For a normal connect that's
  //    6s with 300ms intervals; for an install-and-wait flow (opts.installing)
  //    it's up to 10 minutes with a ramped interval (300ms → 2s) so we
  //    can wait for the user to actually run the installer.
  // 3. If nothing responds within the deadline, reject with
  //    ENGINE_NOT_INSTALLED and let the UI show install instructions.
  //
  // MUST be called from within a user-gesture handler (e.g. onClick) to
  // ensure the URL-scheme launch and optional download-trigger are honored.
  function _connectLocalEngine(d, opts) {
    opts = opts || {};
    var installing = !!opts.installing;
    var timeoutMs = opts.timeoutMs || (installing ? 600000 : 6000); // 10 min vs 6s
    var gen = ++_connectGen;

    // 1. Trigger the custom-scheme handler via a user-gesture click.
    //    Using <a>.click() rather than window.location.href because
    //    anchor-click is the only form browsers consistently honor
    //    for custom schemes without a security prompt.
    try {
      var a = document.createElement('a');
      a.href = 'clashcontrol://start';
      a.rel = 'noopener';
      a.click();
    } catch (e) {
      console.log('[LocalEngine] URL-scheme launch failed:', e && e.message || e);
    }

    // Clear any prior failed state so retries start clean.
    if (d) d({t:'UPD_LOCAL_ENGINE', u:{
      connecting: !installing,
      installing: installing,
      checking: false,
      failed: false
    }});

    var start = Date.now();
    var deadline = start + timeoutMs;
    function tick() {
      if (gen !== _connectGen) return Promise.resolve(null); // superseded/canceled
      if (Date.now() >= deadline) {
        // Connect timed out — we are confident the engine is not installed
        // (or at least not reachable). Flip `failed` so the UI shows the
        // download card instead of just a bare "Not connected" label.
        if (d) d({t:'UPD_LOCAL_ENGINE', u:{connecting:false, installing:false, available:false, failed:true}});
        var err = new Error('ENGINE_NOT_INSTALLED');
        err.code = 'ENGINE_NOT_INSTALLED';
        return Promise.reject(err);
      }
      // Ramp the poll interval over time: fast polling for the first 6s
      // catches quick URL-scheme launches; slower (2s) after that keeps
      // the network quiet while the user runs the installer.
      var elapsed = Date.now() - start;
      var pollInterval = elapsed < 6000 ? 300 : 2000;
      return _probeStatus(500)
        .then(function(j){
          if (gen !== _connectGen) return null; // canceled during probe
          _applyStatus(j, d);
          return j;
        })
        .catch(function() {
          return new Promise(function(r){ setTimeout(r, pollInterval); }).then(tick);
        });
    }
    return tick();
  }

  // ── Use the engine for the clash check ───────────────────────
  var NATIVE_API = 2; // engine/src/native.rs, API_VERSION
  var _attachedP = null;
  function _setInUse(on, d, threads) {
    if (!on) {
      _attachedP = null;
      if (window._ccNativeBridge) window._ccNativeBridge.detach();
      return Promise.resolve(false);
    }
    if (_attachedP) return _attachedP;
    // Each tab numbers its elements from 1, so each has its own session.
    var url = '/native/' + crypto.getRandomValues(new Uint32Array(1))[0];
    function call(cmd, body) {
      if (cmd === 'engine_info') return Promise.resolve({ api: NATIVE_API, threads: threads });
      // A Blob, because Chrome sends one 10x faster than the same bytes in an array
      // (32 MB: 0.08 s, was 1 s). keepalive: the last, small request of a closing tab still goes out
      return _engineFetch(url, {method:'POST', cache:'no-store', body:new Blob([body]), keepalive:body.length < 1000}).then(function(r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer();
      });
    }
    var mine = _attachedP = _loadBridge().then(function() {
      if (_attachedP !== mine) return false; // switched off meanwhile
      return window._ccNativeBridge.attach(call, function() {
        _attachedP = null;
        if (d) d({t:'UPD_LOCAL_ENGINE', u:{available:false}});
      });
    }).catch(function(e) {
      console.warn('[LocalEngine] not used, the browser does the check:', e && e.message || e);
      if (_attachedP === mine) _attachedP = null;
      return false;
    });
    return mine;
  }
  // The desktop app loads this file itself; in a browser only the engine needs it.
  var _bridgeLoader = window._ccRuntime ? window._ccRuntime.createScriptLoader({bridge:'addons/tauri-bridge.js'}) : null;
  function _loadBridge() { return window._ccNativeBridge ? Promise.resolve() : _bridgeLoader.load('bridge'); }

  // Inside the ClashControl desktop app the verified native (Rust, multi-core)
  // engine — published by addons/tauri-bridge.js as window._ccNativeNarrow —
  // replaces this Python server, so we must not push users to install it.
  // Explicitly connecting to an already-running server stays possible.
  function _nativeEngineActive() {
    return !!(!_attachedP && window._ccNativeNarrow && typeof window._ccNativeNarrow.createPool === 'function');
  }

  // Guard per addon convention: the core must define this before the addon loads.
  (typeof window._ccRegisterAddon === 'function' ? window._ccRegisterAddon : function(){})({
    id: 'local-engine',
    name: 'ClashControlEngine',
    description: 'Runs the clash check on all processor cores of this computer. It finds the same clashes as the browser, with a more exact depth on detailed shapes.',
    autoActivate: false,
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9 9h6v6H9z"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/></svg>',

    // connection / engine status of this browser, kept across projects
    stateScope: { localEngine: 'ui' },
    initState: {
      // `failed` and `installing` are session-only: `failed` is set when
      // a connect attempt times out; `installing` is set when we've just
      // triggered a download and are waiting for the user to run the
      // installer. Both are cleared on every new Connect attempt.
      localEngine: { available: false, active: false, checking: false, connecting: false, installing: false, failed: false, wasInstalled: false, version: null, cores: null, outdated: false, updateAvailable: false, updateVersion: null, updateUrl: null, updating: false }
    },

    reducerCases: {
      'UPD_LOCAL_ENGINE': function(s, a) {
        return Object.assign({}, s, {localEngine: Object.assign({}, s.localEngine, a.u)});
      }
    },

    init: function(dispatch) {
      console.log('[LocalEngine] Addon init');
      _fetchLatestReleaseTag(); // fetch latest release tag from GitHub (non-blocking)
      var wasActive = false;
      try { wasActive = localStorage.getItem('cc_local_engine') === '1'; } catch(e){}
      if (wasActive) {
        dispatch({t:'UPD_LOCAL_ENGINE', u:{active:true, wasInstalled:true}});
      }
      // Passive probe only — we can't fire the URL scheme without a
      // user gesture, so the actual connect happens on button click or onEnable.
      // Boot-time probe only when this machine has ever seen the engine:
      // for everyone else the localhost fetch is guaranteed ECONNREFUSED
      // console noise on every page load. First-time connect still probes
      // via the panel button / onEnable.
      var _seen = false;
      try { _seen = localStorage.getItem('cc_local_engine_seen') === '1'; } catch(e){}
      if (wasActive || _seen) _checkLocalEngine(dispatch);
      // Periodic update check every 30 minutes while the addon is active.
      _updateInterval = setInterval(function() {
        var le = (window._ccLatestState || {}).localEngine;
        if (le && le.available && !le.updating) _checkForUpdate(dispatch);
      }, 30 * 60 * 1000);
    },

    // Called from within the Enable button's click handler (user gesture).
    // First-time users (no `wasInstalled` evidence) get the whole flow
    // in one click: download the installer, fire the URL scheme in case
    // the engine is already running, and long-poll /status until the
    // engine comes online. Returning users with a prior install just
    // get the normal 6s URL-scheme connect.
    onEnable: function(dispatch) {
      var state = window._ccLatestState;
      var le = (state && state.localEngine) || {};
      var knownInstalled = !!(le.wasInstalled || le.available);

      if (knownInstalled || _nativeEngineActive()) {
        // (native desktop engine active: never start the installer download)
        _connectLocalEngine(dispatch).catch(function(err) {
          console.log('[LocalEngine] onEnable connect failed:', err && err.message || err);
        });
      } else {
        // First-time: trigger the download synchronously inside the user
        // gesture so the browser allows it, then long-poll /status so we
        // auto-connect the moment the user's installer brings the engine up.
        _triggerEngineDownload();
        _connectLocalEngine(dispatch, {installing: true}).catch(function(err) {
          console.log('[LocalEngine] onEnable install+connect failed:', err && err.message || err);
        });
      }
    },

    destroy: function() {
      // Abort any in-flight connect/install poll so it doesn't keep firing
      // /status requests after the user disables the addon.
      _cancelPendingConnect();
      _setInUse(false);
      clearInterval(_updateInterval); _updateInterval = null;
    },

    panel: function(html, s, d) {
      var le = s.localEngine || {};
      var os = _detectOS();
      var dl = _downloads[os];

      // ── Updating (self-update in progress) ───────────────────
      if (le.updating) {
        return html`<div style=${{padding:'.5rem 0',fontSize:'0.78rem',color:'var(--text-secondary)',lineHeight:1.7}}>
          <div style=${{display:'flex',alignItems:'center',gap:'.4rem',marginBottom:'.3rem'}}>
            <div style=${{width:12,height:12,border:'2px solid #fbbf24',borderTopColor:'transparent',borderRadius:'50%',animation:'cc-spin .6s linear infinite'}}></div>
            <span style=${{color:'#fbbf24',fontWeight:600}}>${_i18n('localEngine.updatingEngine','Updating engine…')}</span>
          </div>
          <div style=${{fontSize:'0.65rem',color:'var(--text-faint)',lineHeight:1.6}}>
            Downloading update and restarting. Reconnecting automatically\u2026
          </div>
        </div>`;
      }

      // ── Connected ─────────────────────────────────────────────
      if (le.available) {
        return html`<div style=${{padding:'.5rem 0',fontSize:'0.78rem',color:'var(--text-secondary)',lineHeight:1.7}}>
          <div style=${{display:'flex',alignItems:'center',gap:'.4rem',marginBottom:'.3rem',flexWrap:'wrap'}}>
            <span style=${{width:7,height:7,borderRadius:'50%',background:'#22c55e',display:'inline-block'}}></span>
            <span style=${{fontWeight:600,color:'var(--text-primary)'}}>${_i18n('localEngine.connected','Connected')}</span>
            ${le.version && html`<span style=${{fontSize:'0.63rem',color:'var(--text-faint)'}}>v${le.version}</span>`}
            ${le.cores && html`<span style=${{fontSize:'0.63rem',color:'var(--text-faint)'}}>\u00b7 ${le.cores} cores</span>`}
          </div>
          ${le.updateAvailable && html`<div style=${{display:'flex',alignItems:'center',gap:'.5rem',padding:'.3rem .45rem',background:'rgba(234,179,8,.1)',border:'1px solid rgba(234,179,8,.25)',borderRadius:6,marginBottom:'.3rem'}}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#fbbf24" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style=${{flexShrink:0}}><path d="M12 2v16M5 9l7-7 7 7"/></svg>
            <span style=${{fontSize:'0.66rem',color:'#fbbf24',flex:1}}>
              Update available${le.updateVersion ? ': v' + le.updateVersion : ''}
            </span>
            <button onClick=${function(){ _applyEngineUpdate(d); }}
              style=${{fontSize:'0.63rem',fontWeight:600,color:'#fbbf24',background:'rgba(234,179,8,.2)',border:'1px solid rgba(234,179,8,.4)',padding:'2px 7px',borderRadius:4,cursor:'pointer',fontFamily:'inherit',flexShrink:0}}>${_i18n('localEngine.updateNow','Update now')}</button>
          </div>`}
          ${le.outdated && html`<div data-cc-engine-outdated style=${{fontSize:'0.66rem',color:'var(--text-secondary)',marginBottom:'.4rem',lineHeight:1.6}}>
            ${_i18n('localEngine.outdated','This version is too old to be used. Until it is updated, the browser does the check, with the same result.')}
          </div>`}
          <div style=${{display:'flex',gap:'.3rem'}}>
            <button onClick=${function(){_checkLocalEngine(d);}} disabled=${le.checking}
              style=${{padding:'.3rem .6rem',borderRadius:6,fontSize:'0.75rem',fontWeight:600,cursor:'pointer',
                border:'1px solid var(--border)',background:'var(--bg-secondary)',color:'var(--text-secondary)',fontFamily:'inherit',
                opacity:le.checking?0.5:1}}>
              ${le.checking?_i18n('localEngine.checking', 'Checking\u2026'):_i18n('localEngine.refresh', 'Refresh')}</button>
            <button onClick=${function(){
              var newActive=!le.active;try{localStorage.setItem('cc_local_engine',newActive?'1':'0');}catch(e){}
              _setInUse(newActive && !le.outdated, d, le.threads);
              d({t:'UPD_LOCAL_ENGINE',u:{active:newActive}});
            }} style=${{padding:'.3rem .6rem',borderRadius:6,fontSize:'0.75rem',fontWeight:600,cursor:'pointer',border:'none',fontFamily:'inherit',
              background:le.active?'var(--bg-secondary)':'#2563eb',color:le.active?'var(--text-secondary)':'#fff'}}>
              ${le.active?_i18n('localEngine.disconnect', 'Disconnect'):_i18n('localEngine.useForDetection', 'Use for Detection')}</button>
          </div>
        </div>`;
      }

      // ── Connecting (URL scheme fired, polling /status) ───────
      if (le.connecting) {
        return html`<div style=${{padding:'.5rem 0',fontSize:'0.78rem',color:'var(--text-secondary)',lineHeight:1.7}}>
          <div style=${{display:'flex',alignItems:'center',gap:'.4rem',marginBottom:'.4rem'}}>
            <div style=${{width:12,height:12,border:'2px solid #eab308',borderTopColor:'transparent',borderRadius:'50%',animation:'cc-spin .6s linear infinite'}}></div>
            <span style=${{color:'#eab308',fontWeight:600}}>${_i18n('localEngine.startingEngine','Starting engine…')}</span>
          </div>
          <div style=${{fontSize:'0.65rem',color:'var(--text-faint)',lineHeight:1.6}}>
            ${_i18n('localEngine.waiting','This takes a few seconds.')}
          </div>
        </div>`;
      }

      // ── Installing (download triggered, waiting for user to run it) ──
      if (le.installing) {
        var fileName = os==='win' ? 'clashcontrol-engine-win.exe'
                     : os==='mac' ? 'clashcontrol-engine-mac.tar.gz'
                     : 'clashcontrol-engine-linux.tar.gz';
        return html`<div style=${{padding:'.5rem 0',fontSize:'0.78rem',color:'var(--text-secondary)',lineHeight:1.7}}>
          <div style=${{display:'flex',alignItems:'center',gap:'.4rem',marginBottom:'.4rem'}}>
            <div style=${{width:12,height:12,border:'2px solid #3b82f6',borderTopColor:'transparent',borderRadius:'50%',animation:'cc-spin .6s linear infinite'}}></div>
            <span style=${{color:'#3b82f6',fontWeight:600}}>${_i18n('localEngine.waitingForInstallation','Waiting for installation…')}</span>
          </div>
          <div style=${{fontSize:'0.66rem',color:'var(--text-secondary)',lineHeight:1.65,marginBottom:'.45rem'}}>
            The ${dl.label} installer is downloading. Open <code style=${{fontSize:'0.64rem'}}>${fileName}</code> from your downloads and run it — ClashControl will connect the moment the engine is online.
          </div>
          ${os!=='win' && html`<pre style=${{fontSize:'0.63rem',background:'var(--tag-bg)',padding:'.35rem .5rem',borderRadius:5,color:'var(--text-primary)',
            fontFamily:'var(--font-mono,monospace)',margin:'0 0 .45rem',whiteSpace:'pre-wrap',lineHeight:1.55,overflowX:'auto'}}>${dl.cmd}</pre>`}
          <div style=${{display:'flex',gap:'.3rem'}}>
            <a href=${dl.url} download
              style=${{padding:'.3rem .55rem',borderRadius:5,fontSize:'0.7rem',fontWeight:600,
                border:'1px solid var(--border)',background:'var(--bg-secondary)',color:'var(--text-secondary)',
                fontFamily:'inherit',textDecoration:'none'}}>${_i18n('localEngine.reDownload','Re-download')}</a>
            <button onClick=${function(){
              _cancelPendingConnect();
              d({t:'UPD_LOCAL_ENGINE', u:{installing:false, connecting:false, failed:false}});
            }} style=${{padding:'.3rem .55rem',borderRadius:5,fontSize:'0.7rem',fontWeight:600,cursor:'pointer',border:'1px solid var(--border)',
              background:'var(--bg-secondary)',color:'var(--text-secondary)',fontFamily:'inherit'}}>${_i18n('localEngine.cancel','Cancel')}</button>
          </div>
        </div>`;
      }

      // ── Desktop app with the native engine active: no install prompts ──
      if (_nativeEngineActive()) {
        return html`<div style=${{padding:'.5rem 0',fontSize:'0.78rem',color:'var(--text-secondary)',lineHeight:1.7}}>
          <div style=${{display:'flex',alignItems:'center',gap:'.4rem',marginBottom:'.45rem'}}>
            <span style=${{width:7,height:7,borderRadius:'50%',background:'#22c55e',display:'inline-block'}}></span>
            <span>${_i18n('localEngine.nativeEngineActiveThe','Native engine active: no separate engine needed')}</span>
          </div>
          <div style=${{fontSize:'0.66rem',color:'var(--text-faint)',lineHeight:1.6,marginBottom:'.45rem'}}>
            ${_i18n('localEngine.nativeBlurb', 'The desktop app already runs the clash check on all processor cores.')}
          </div>
        </div>`;
      }

      // ── Three resting states (not counting transient "connecting") ──
      // 1. Not installed        — le.failed === true: confirmed timeout,
      //                           show Connect button + download card.
      // 2. Installed, not running — le.wasInstalled && !le.failed: show
      //                           Connect button with a "Not running" hint,
      //                           no download card (user just needs to launch).
      // 3. Unknown (initial load) — !le.wasInstalled && !le.failed: show
      //                           Connect button prominently. No download
      //                           card — if they click Connect and it
      //                           times out we flip to state 1.

      var statusLabel, statusDot, statusBlurb;
      if (le.failed) {
        statusLabel = _i18n('localEngine.statusNotInstalled', 'Engine not installed');
        statusDot = '#ef4444';
        statusBlurb = _i18n('localEngine.blurbNotInstalled', 'Click Install & Connect to download the installer. ClashControl will connect automatically once it\u2019s running.');
      } else if (le.wasInstalled) {
        statusLabel = _i18n('localEngine.statusNotRunning', 'Engine not running');
        statusDot = '#f97316';
        statusBlurb = _i18n('localEngine.blurbNotRunning', 'Click Connect to launch the installed engine.');
      } else {
        statusLabel = _i18n('localEngine.statusNotConnected', 'Not connected');
        statusDot = '#64748b';
        statusBlurb = _i18n('localEngine.blurbNotConnected', 'Click Install & Connect to download, install, and start the engine in one step.');
      }

      return html`<div style=${{padding:'.5rem 0',fontSize:'0.78rem',color:'var(--text-secondary)',lineHeight:1.7}}>
        <div style=${{display:'flex',alignItems:'center',gap:'.4rem',marginBottom:'.45rem'}}>
          <span style=${{width:7,height:7,borderRadius:'50%',background:statusDot,display:'inline-block'}}></span>
          <span>${statusLabel}</span>
        </div>

        <button onClick=${function(){
          // If we have no evidence the engine is installed (first-time,
          // or a prior attempt confirmed failure), run the install flow:
          // download the binary + long-poll. Otherwise just connect.
          if (!le.wasInstalled || le.failed) {
            _triggerEngineDownload();
            _connectLocalEngine(d, {installing:true}).catch(function(err){
              console.log('[LocalEngine] Connect (install) failed:', err && err.message || err);
            });
          } else {
            _connectLocalEngine(d).catch(function(err){
              console.log('[LocalEngine] Connect failed:', err && err.message || err);
            });
          }
        }} style=${{display:'flex',alignItems:'center',justifyContent:'center',gap:'.4rem',width:'100%',
            padding:'.5rem .7rem',borderRadius:6,fontSize:'0.8rem',fontWeight:600,cursor:'pointer',border:'none',
            background:'var(--accent)',color:'#fff',fontFamily:'inherit',marginBottom:'.5rem'}}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M5 12h14M13 6l6 6-6 6"/>
          </svg> ${(!le.wasInstalled || le.failed) ? _i18n('localEngine.installConnect', 'Install & Connect') : _i18n('localEngine.connectToEngine', 'Connect to Engine')}
        </button>
        <div style=${{fontSize:'0.64rem',color:'var(--text-faint)',lineHeight:1.6,marginBottom:'.55rem'}}>
          ${statusBlurb}
        </div>

        ${le.failed ? html`<div style=${{borderTop:'1px solid var(--border-subtle)',paddingTop:'.5rem'}}>
          <div style=${{display:'flex',alignItems:'center',gap:'.35rem',marginBottom:'.3rem'}}>
            <div style=${{fontSize:'0.68rem',fontWeight:600,color:'var(--text-secondary)',textTransform:'uppercase',letterSpacing:'.04em'}}>${_i18n('localEngine.install','Install')}</div>
            <span style=${{fontSize:'0.58rem',fontWeight:600,padding:'1px 5px',borderRadius:4,background:'var(--tag-bg)',color:'var(--text-faint)'}}>engine ${_engineReleaseTag}</span>
          </div>
          <a href=${dl.url} download
            style=${{display:'flex',alignItems:'center',justifyContent:'center',gap:'.3rem',
              padding:'.35rem .55rem',borderRadius:5,fontSize:'0.72rem',fontWeight:600,
              border:'1px solid var(--border)',background:'var(--bg-secondary)',color:'var(--text-secondary)',
              fontFamily:'inherit',textDecoration:'none',marginBottom:'.3rem'}}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
            </svg>
            Download for ${dl.label}
          </a>
          <pre style=${{fontSize:'0.64rem',background:'var(--tag-bg)',padding:'.35rem .55rem',borderRadius:5,color:'var(--text-primary)',
            fontFamily:'var(--font-mono,monospace)',margin:'0 0 .4rem',whiteSpace:'pre-wrap',lineHeight:1.55,overflowX:'auto'}}>${dl.cmd}</pre>

          <div style=${{display:'flex',gap:'.3rem',alignItems:'center',flexWrap:'wrap',fontSize:'0.62rem',color:'var(--text-faint)'}}>
            Also:
            ${os!=='win'&&html`<a href=${_downloads.win.url} download style=${{color:'var(--text-faint)',textDecoration:'underline'}}>Windows</a>`}
            ${os!=='mac'&&html`<a href=${_downloads.mac.url} download style=${{color:'var(--text-faint)',textDecoration:'underline'}}>macOS</a>`}
            ${os!=='linux'&&html`<a href=${_downloads.linux.url} download style=${{color:'var(--text-faint)',textDecoration:'underline'}}>Linux</a>`}
            <span style=${{margin:'0 .2rem'}}>\u00b7</span>
            <a href="https://github.com/clashcontrol-io/ClashControlEngine" target="_blank" rel="noopener"
              style=${{color:'var(--accent)',textDecoration:'none'}}>GitHub repo</a>
          </div>
        </div>` : html`<div style=${{fontSize:'0.62rem',color:'var(--text-faint)',lineHeight:1.6}}>
          Not installed? <a href="https://github.com/clashcontrol-io/ClashControlEngine#install" target="_blank" rel="noopener" style=${{color:'var(--accent)'}}>${_i18n('localEngine.installInstructions','Install instructions')}</a>
        </div>`}
      </div>`;
    }
  });

  window._checkLocalEngine = _checkLocalEngine;
  window._connectLocalEngine = _connectLocalEngine;
})();
