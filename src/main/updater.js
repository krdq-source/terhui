'use strict';
// Self-update from GitHub Releases through electron-updater.
// Builds that can replace themselves (NSIS installer, AppImage, deb) download in the background and install on restart
// or quit. The rest (portable exe, unsigned macOS app, unpacked dirs) only learn about the new version and link to it.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { EventEmitter } = require('events');

// keep in sync with build.publish in package.json (test/updater.test.js checks it)
const FEED = { provider: 'github', owner: 'krdq-source', repo: 'terhui-releases' };
const CHECK_EVERY = 4 * 3600 * 1000;
const FIRST_CHECK = 15 * 1000;

// 1.2.3 > 1.2.3-beta.1 > 1.2.2; anything unparsable is never newer
function parseVer(v) {
  const m = String(v || '').trim().replace(/^v/, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  return m ? { nums: [+m[1], +m[2], +m[3]], pre: m[4] ? m[4].split('.') : [] } : null;
}
function newer(a, b) {
  const x = parseVer(a), y = parseVer(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] > y.nums[i];
  if (!x.pre.length || !y.pre.length) return !x.pre.length && !!y.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return false;
    if (q === undefined) return true;
    if (p === q) continue;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return +p > +q;
    if (pn !== qn) return !pn;
    return p > q;
  }
  return false;
}

// 'auto' = electron-updater can install it, 'manual' = only tell the user, null = not a packaged build
function installMode({ isPackaged, platform = process.platform, env = process.env, resourcesPath = process.resourcesPath } = {}) {
  if (!isPackaged) return null;
  if (platform === 'win32') return env.PORTABLE_EXECUTABLE_FILE ? 'manual' : 'auto';
  if (platform === 'darwin') return 'manual';   // Squirrel.Mac refuses unsigned apps
  if (env.APPIMAGE) return 'auto';
  try { if (fs.readFileSync(path.join(resourcesPath, 'package-type'), 'utf8').trim() === 'deb') return 'auto'; } catch (_) {}
  return 'manual';
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('http:') ? http : https).get(url, { headers: { 'User-Agent': 'terhui-updater', Accept: 'application/vnd.github+json' }, timeout: 20000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.resume(); return resolve(getJson(new URL(res.headers.location, url).href)); }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} from ${url}`));
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Timed out talking to ' + new URL(url).host)));
    req.on('error', reject);
  });
}

// GitHub release notes arrive as markdown (from the API) or HTML (from electron-updater); the UI shows plain text
function plainNotes(n) {
  if (Array.isArray(n)) n = n.map(x => x.note || '').join('\n\n');
  return String(n || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|li|h\d)>/gi, '\n').replace(/<li>/gi, '• ').replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\n{3,}/g, '\n\n').trim();
}

// state: idle | checking | none | available | downloading | ready | error | off
class Updater extends EventEmitter {
  constructor({ app, log = () => {}, enabled = () => true, env = process.env }) {
    super();
    this.app = app; this.log = log; this.enabled = enabled; this.env = env;
    this.mode = installMode({ isPackaged: app.isPackaged, env }) || (env.TERHUI_UPDATE_URL ? 'auto' : null);
    this.api = env.TERHUI_UPDATE_API || 'https://api.github.com';
    this.state = { state: this.mode ? 'idle' : 'off', mode: this.mode, current: app.getVersion(), version: null, notes: '', url: null, percent: 0, error: null, checkedAt: null };
    this.timer = null; this.au = null; this.checking = null;
  }

  set(patch) { this.state = { ...this.state, ...patch }; this.emit('state', this.state); }
  releasePage(v) { return `https://github.com/${FEED.owner}/${FEED.repo}/releases${v ? '/tag/v' + v : ''}`; }

  start() {
    if (!this.mode) return;
    setTimeout(() => this.tick(), FIRST_CHECK).unref?.();
    this.timer = setInterval(() => this.tick(), CHECK_EVERY);
    this.timer.unref?.();
  }
  stop() { clearInterval(this.timer); this.timer = null; }
  tick() { if (this.enabled()) this.check().catch(() => {}); }

  updater() {
    if (this.au) return this.au;
    const { autoUpdater } = require('electron-updater');
    autoUpdater.logger = { info: (m) => this.log('update', m), warn: (m) => this.log('update WARN', m), error: (m) => this.log('update ERROR', m), debug: () => {} };
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;
    if (this.env.TERHUI_UPDATE_URL) {   // tests and staging feeds: a plain directory with latest*.yml next to the files
      autoUpdater.forceDevUpdateConfig = !this.app.isPackaged;
      autoUpdater.setFeedURL({ provider: 'generic', url: this.env.TERHUI_UPDATE_URL });
    } else autoUpdater.setFeedURL(FEED);
    autoUpdater.on('update-available', (i) => this.set({ state: 'downloading', version: i.version, notes: plainNotes(i.releaseNotes), url: this.releasePage(i.version), percent: 0, error: null }));
    autoUpdater.on('update-not-available', () => this.set({ state: 'none', error: null }));
    autoUpdater.on('download-progress', (p) => this.set({ state: 'downloading', percent: Math.round(p.percent || 0) }));
    autoUpdater.on('update-downloaded', (i) => this.set({ state: 'ready', version: i.version, notes: plainNotes(i.releaseNotes) || this.state.notes, percent: 100 }));
    autoUpdater.on('error', (e) => this.set({ state: 'error', error: String((e && e.message) || e).split('\n')[0] }));
    this.au = autoUpdater;
    return autoUpdater;
  }

  check() {
    if (!this.mode) return Promise.resolve(this.state);
    if (this.checking) return this.checking;
    if (this.state.state === 'ready' || this.state.state === 'downloading') return Promise.resolve(this.state);
    this.set({ state: 'checking', error: null });
    const run = this.mode === 'auto' ? this.checkAuto() : this.checkManual();
    this.checking = run
      .catch((e) => { this.set({ state: 'error', error: String((e && e.message) || e).split('\n')[0] }); })
      .then(() => { this.checking = null; this.set({ checkedAt: Date.now() }); return this.state; });
    return this.checking;
  }

  async checkAuto() {
    const r = await this.updater().checkForUpdates();
    if (r && r.downloadPromise) await r.downloadPromise;
  }

  async checkManual() {
    const rel = await getJson(`${this.api}/repos/${FEED.owner}/${FEED.repo}/releases/latest`);
    const v = String(rel.tag_name || '').replace(/^v/, '');
    if (!newer(v, this.state.current)) return this.set({ state: 'none' });
    this.set({ state: 'available', version: v, notes: plainNotes(rel.body), url: rel.html_url || this.releasePage(v) });
  }

  // quits the app, runs the installer and starts the new version
  install() {
    if (this.state.state !== 'ready' || !this.au) return false;
    this.log('update: installing', this.state.version);
    setImmediate(() => this.au.quitAndInstall(true, true));
    return true;
  }
}

module.exports = { Updater, FEED, newer, installMode, plainNotes };
