'use strict';
// addons/local-engine.js: which ClashControlEngine is used for the clash check,
// and how it is reached. The requests themselves: tests/tauri-bridge.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'addons', 'local-engine.js'), 'utf8');

async function connect(status) {
  const state = {}, attached = [], posts = []; let addon, detached = 0;
  const window = {
    _ccRegisterAddon: (a) => { addon = a; },
    _ccNativeBridge: { attach: async (call, onFail) => { attached.push({ call, onFail }); return true; }, detach: () => { detached++; } }
  };
  const answers = { ...status };
  const fetch = async (url, init) => {
    if (url.endsWith('/status')) return { ok: true, json: async () => ({ ...answers }) };
    if (url.includes('/native/')) { posts.push({ url, init }); return { ok: answers.up !== false, status: 500, arrayBuffer: async () => new ArrayBuffer(8) }; }
    return { ok: false, status: 404 };
  };
  const dispatch = (a) => Object.assign(state, a.u);
  new Function('window', 'fetch', 'localStorage', 'navigator', 'console', SOURCE)(window, fetch, { getItem: () => null, setItem() {} }, { platform: 'Win32' }, { log() {}, warn() {} });
  const check = () => window._checkLocalEngine(dispatch).then((r) => new Promise((ok) => setTimeout(ok, 5, r)));
  await check();
  return { state, attached, posts, answers, check, addon, detached: () => detached };
}

test('an engine with the current protocol is used, one session per tab', async () => {
  const e = await connect({ version: '1.0.0', native: 2, threads: 7 });
  assert.equal(e.state.available, true);
  assert.equal(e.state.outdated, false);
  assert.equal(e.attached.length, 1);
  const { call } = e.attached[0];
  assert.deepEqual(await call('engine_info'), { api: 2, threads: 7 });
  assert.equal((await call('narrow', new Uint8Array(4))).byteLength, 8);
  await call('narrow', new Uint8Array(5000));
  assert.ok(e.posts.every((p) => p.init.method === 'POST' && p.init.body instanceof Blob && p.url === e.posts[0].url));
  assert.match(e.posts[0].url, /^http:\/\/localhost:19800\/native\/\d+$/);
  assert.deepEqual(e.posts.map((p) => p.init.keepalive), [true, false], 'browsers refuse large keepalive bodies');
  await e.check();
  assert.equal(e.attached.length, 1, 'a second status check does not attach again');
  e.answers.up = false;
  await assert.rejects(call('narrow', new Uint8Array(4)), /HTTP 500/);
  e.attached[0].onFail();
  assert.equal(e.state.available, false, 'shown as not connected once the browser took over');
  e.addon.destroy();
  assert.ok(e.detached() > 0);
});

test('an older or newer engine is shown as outdated and not used; after its update it is', async () => {
  for (const native of [undefined, 1, 3]) {
    const e = await connect({ version: '0.3.2', native });
    assert.equal(e.state.outdated, true);
    assert.equal(e.attached.length, 0);
    Object.assign(e.answers, { version: '1.0.0', native: 2 });
    await e.check();
    assert.equal(e.state.outdated, false);
    assert.equal(e.attached.length, 1);
  }
});

test('the clash rules exist once, in index.html: the engine only judges the pairs it is given', () => {
  assert.doesNotMatch(SOURCE, /rules\.|maxGap|excludeSelf|excludeTypes/);
});
