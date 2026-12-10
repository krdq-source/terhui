// Publish a release that installed copies pick up through the built-in updater.
//   node scripts/release.js prepare                 create the draft release v<version> (CI does this once before the parallel builds)
//   node scripts/release.js build [linux|win|mac]   build here and upload to the draft release v<version>
//   node scripts/release.js publish [notes.md]      make the draft public (optionally setting its notes)
// Every platform is built on its own OS and uploads into the same draft; clients only see it once it is published.
// Token: GH_TOKEN (or GITHUB_TOKEN), else `gh auth token`. It needs Contents: read & write on the releases repo.
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawnSync, execFileSync } = require('child_process');
const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const feed = pkg.build.publish[0];
const tag = 'v' + pkg.version;
const TARGETS = { linux: ['--linux', 'AppImage', 'deb'], win: ['--win', 'nsis', 'portable'], mac: ['--mac', 'dmg'] };

function token() {
  const t = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (t) return t;
  try { return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (_) {}
  console.error('No GitHub token: set GH_TOKEN or log in with `gh auth login`.');
  process.exit(1);
}

function api(method, url, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request('https://api.github.com' + url, { method, headers: { 'User-Agent': 'terhui-release', Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token(), ...(data ? { 'Content-Type': 'application/json' } : {}) } }, (res) => {
      let out = ''; res.setEncoding('utf8');
      res.on('data', (c) => { out += c; });
      res.on('end', () => res.statusCode < 300 ? resolve(out ? JSON.parse(out) : null) : reject(new Error(`${method} ${url}: HTTP ${res.statusCode} ${out}`)));
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function prepare() {
  const list = await api('GET', `/repos/${feed.owner}/${feed.repo}/releases?per_page=30`);
  const rel = list.find(r => r.tag_name === tag);
  if (rel) { console.log(`${tag} exists (${rel.draft ? 'draft' : 'published'}): ${rel.html_url}`); if (!rel.draft) process.exit(1); return; }
  const done = await api('POST', `/repos/${feed.owner}/${feed.repo}/releases`, { tag_name: tag, name: tag, draft: true, ...(process.env.GITHUB_SHA ? { target_commitish: process.env.GITHUB_SHA } : {}) });
  console.log(`created draft ${done.html_url}`);
}

async function publish(notesFile) {
  const list = await api('GET', `/repos/${feed.owner}/${feed.repo}/releases?per_page=30`);
  const rel = list.find(r => r.tag_name === tag);
  if (!rel) throw new Error(`No release ${tag} in ${feed.owner}/${feed.repo}; run "npm run release:<platform>" first.`);
  if (!rel.draft) { console.log(`${tag} is already published: ${rel.html_url}`); return; }
  const names = rel.assets.map(a => a.name);
  console.log(`${tag} assets:\n  ${names.join('\n  ') || '(none)'}`);
  if (!names.some(n => /^latest.*\.yml$/.test(n))) throw new Error('The draft has no latest*.yml; installed copies would not see it.');
  const patch = { draft: false, make_latest: 'true' };
  if (notesFile) patch.body = fs.readFileSync(notesFile, 'utf8');
  const done = await api('PATCH', `/repos/${feed.owner}/${feed.repo}/releases/${rel.id}`, patch);
  console.log(`published ${done.html_url}`);
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'build') {
  const platform = arg || { win32: 'win', darwin: 'mac' }[process.platform] || 'linux';
  if (!TARGETS[platform]) { console.error('platform must be linux, win or mac'); process.exit(1); }
  const bin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder');
  const r = spawnSync(bin, [...TARGETS[platform], '--publish', 'always'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, GH_TOKEN: token() } });
  process.exit(r.status == null ? 1 : r.status);
} else if (cmd === 'prepare') {
  prepare().catch((e) => { console.error(e.message); process.exit(1); });
} else if (cmd === 'publish') {
  publish(arg).catch((e) => { console.error(e.message); process.exit(1); });
} else {
  console.error('usage: node scripts/release.js prepare | build [linux|win|mac] | publish [notes.md]');
  process.exit(1);
}
