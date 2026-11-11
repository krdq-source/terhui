'use strict';
// Update checks: version ordering, which builds can install themselves, and the notify-only path against a fake GitHub API.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Updater, FEED, newer, installMode, plainNotes } = require('../src/main/updater');

test('updater: version ordering', () => {
  assert.equal(newer('0.1.2', '0.1.1'), true);
  assert.equal(newer('v0.2.0', '0.1.9'), true);
  assert.equal(newer('0.10.0', '0.9.9'), true);
  assert.equal(newer('0.1.1', '0.1.1'), false);
  assert.equal(newer('0.1.0', '0.1.1'), false);
  assert.equal(newer('1.0.0', '1.0.0-beta.2'), true);
  assert.equal(newer('1.0.0-beta.2', '1.0.0'), false);
  assert.equal(newer('1.0.0-beta.10', '1.0.0-beta.9'), true);
  assert.equal(newer('garbage', '0.1.0'), false);
});

test('updater: feed matches build.publish', () => {
  const pub = require('../package.json').build.publish[0];
  assert.deepEqual({ provider: pub.provider, owner: pub.owner, repo: pub.repo }, FEED);
});

test('updater: install mode per build type', () => {
  const res = fs.mkdtempSync(path.join(os.tmpdir(), 'terhui-upd-'));
  try {
    assert.equal(installMode({ isPackaged: false }), null);
    assert.equal(installMode({ isPackaged: true, platform: 'win32', env: {} }), 'auto');
    assert.equal(installMode({ isPackaged: true, platform: 'win32', env: { PORTABLE_EXECUTABLE_FILE: 'C:\\t.exe' } }), 'manual');
    assert.equal(installMode({ isPackaged: true, platform: 'darwin', env: {} }), 'manual');
    assert.equal(installMode({ isPackaged: true, platform: 'linux', env: { APPIMAGE: '/x.AppImage' }, resourcesPath: res }), 'auto');
    assert.equal(installMode({ isPackaged: true, platform: 'linux', env: {}, resourcesPath: res }), 'manual');
    fs.writeFileSync(path.join(res, 'package-type'), 'deb\n');
    assert.equal(installMode({ isPackaged: true, platform: 'linux', env: {}, resourcesPath: res }), 'auto');
  } finally { fs.rmSync(res, { recursive: true, force: true }); }
});

test('updater: release notes become plain text', () => {
  assert.equal(plainNotes('<h2>Fixes</h2><ul><li>a &amp; b</li><li>c</li></ul>'), 'Fixes\n• a & b\n• c');
  assert.equal(plainNotes([{ version: '1', note: 'one' }, { version: '2', note: 'two' }]), 'one\n\ntwo');
  assert.equal(plainNotes(null), '');
});

test('updater: notify-only builds read the latest GitHub release', async (t) => {
  let latest = { tag_name: 'v0.1.1', body: 'same', html_url: 'https://example.invalid/r/0.1.1' };
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    if (req.url !== `/repos/${FEED.owner}/${FEED.repo}/releases/latest`) { res.writeHead(404); return res.end('{}'); }
    if (!latest) { res.writeHead(500); return res.end('boom'); }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(latest));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const app = { isPackaged: true, getVersion: () => '0.1.1' };
  const env = { PORTABLE_EXECUTABLE_FILE: 'x', TERHUI_UPDATE_API: `http://127.0.0.1:${srv.address().port}` };
  const u = new Updater({ app, env });
  u.mode = 'manual';
  const seen = [];
  u.on('state', (s) => seen.push(s.state));

  assert.equal((await u.check()).state, 'none');
  latest = { tag_name: 'v0.1.2', body: '- fixed **things**', html_url: 'https://example.invalid/r/0.1.2' };
  const st = await u.check();
  assert.equal(st.state, 'available'); assert.equal(st.version, '0.1.2'); assert.equal(st.url, latest.html_url); assert.match(st.notes, /fixed/);
  assert.deepEqual(seen.filter(s => s !== 'idle'), ['checking', 'none', 'none', 'checking', 'available', 'available']);
  assert.equal(u.install(), false, 'nothing downloaded, nothing to install');

  latest = null;
  const bad = await u.check();
  assert.equal(bad.state, 'error'); assert.match(bad.error, /HTTP 500/);
  assert.equal(hits, 3);

  // switched off by the setting: the timer tick does nothing
  const off = new Updater({ app, env, enabled: () => false }); off.mode = 'manual';
  off.tick(); await new Promise(r => setTimeout(r, 50));
  assert.equal(hits, 3);
  // not packaged and no test feed: never checks
  assert.equal(new Updater({ app: { isPackaged: false, getVersion: () => '0.1.1' }, env: {} }).state.state, 'off');
});
