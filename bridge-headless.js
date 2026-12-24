'use strict';
// ClashControl without a window: `smart-bridge-server.js --headless` starts the
// installed Chrome or Edge invisibly with the app in it, so an AI can load
// models, run checks and export with nobody at the screen. Same app, same
// engine, same results. docs/INTERNALS.md §21.71
//
//   CLASHCONTROL_BROWSER     - browser to use (default: installed Edge / Chrome)
//   CLASHCONTROL_APP_URL     - the app (default https://www.clashcontrol.io/)
//   CLASHCONTROL_EXPORT_DIR  - where exports land (default: the current folder)

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

function findBrowser() {
  const { CLASHCONTROL_BROWSER, PROGRAMFILES, LOCALAPPDATA } = process.env;
  const win = [process.env['PROGRAMFILES(X86)'], PROGRAMFILES, LOCALAPPDATA].filter(Boolean);
  const list = CLASHCONTROL_BROWSER ? [CLASHCONTROL_BROWSER]
    : process.platform === 'win32' ? win.flatMap((d) => [path.join(d, 'Microsoft/Edge/Application/msedge.exe'), path.join(d, 'Google/Chrome/Application/chrome.exe')])
    : process.platform === 'darwin' ? ['Google Chrome', 'Microsoft Edge', 'Chromium'].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`)
    : ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge'].map((n) => '/usr/bin/' + n);
  const hit = list.find((f) => fs.existsSync(f));
  if (!hit) throw new Error('No Chrome or Edge found. Set CLASHCONTROL_BROWSER to its full path.');
  return hit;
}

function start() {
  const url = new URL(process.env.CLASHCONTROL_APP_URL || 'https://www.clashcontrol.io/');
  url.searchParams.set('connect', 'ai');
  // the app this bridge was told to open may talk to it
  process.env.CLASHCONTROL_ALLOWED_ORIGINS = [process.env.CLASHCONTROL_ALLOWED_ORIGINS, url.origin].filter(Boolean).join(',');
  // its own profile, kept between runs: projects and settings survive
  const profile = path.join(os.homedir(), '.clashcontrol', 'headless');
  const exportDir = path.resolve(process.env.CLASHCONTROL_EXPORT_DIR || '.');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(exportDir, { recursive: true });
  const args = ['--headless=new', '--remote-debugging-pipe', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--window-size=1600,1000',
    '--enable-unsafe-swiftshader', '--disable-features=LocalNetworkAccessChecks', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'];
  if (process.getuid && process.getuid() === 0) args.push('--no-sandbox'); // Chrome refuses its sandbox as root (containers)
  const child = spawn(findBrowser(), args.concat(url.href), { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  // exports go straight to the folder: a question or warning about a download would never be seen
  child.stdio.slice(3).forEach((p) => p.on('error', () => {}));
  child.stdio[4].resume();
  child.stdio[3].write(JSON.stringify({ id: 1, method: 'Browser.setDownloadBehavior', params: { behavior: 'allow', downloadPath: exportDir } }) + '\0');
  child.on('error', (e) => console.error('[SmartBridge] Headless browser:', e.message));
  child.on('exit', (code, signal) => console.error('[SmartBridge] The invisible browser stopped (' + (code == null ? signal : code) + '): ' + child.spawnfile + '. Set CLASHCONTROL_BROWSER to an installed Chrome or Edge.'));
  process.on('exit', () => child.kill());
  console.log('[SmartBridge] Headless: ' + url.origin + ', exports go to ' + exportDir);
  return child;
}

// ── Files the AI asks to open ────────────────────────────────────────────────
// open_model {path}: the page cannot read the disk, so the bridge offers this
// one file at a one-time address only the paired page can fetch.
const offered = new Map();
function offerFile(file, base) {
  const full = path.resolve(String(file));
  if (!/\.(ifc|ifczip|bcf|bcfzip)$/i.test(full)) throw new Error('Only .ifc, .ifczip and .bcf files can be opened.');
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new Error('No file at ' + full);
  const id = crypto.randomBytes(16).toString('hex');
  offered.set(id, full);
  return { name: path.basename(full), url: base + '/file/' + id };
}
function sendFile(id, res) {
  const full = offered.get(id);
  if (!offered.delete(id)) return false;
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(full).size });
  fs.createReadStream(full).on('error', () => res.destroy()).pipe(res);
  return true;
}

module.exports = { start, offerFile, sendFile, findBrowser };
