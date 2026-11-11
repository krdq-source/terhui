'use strict';
// Privilege escalation of file panes: sftp-server started through (fake) sudo / su on a pty, SFTP spoken over it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { startTestServer, findSftpServer } = require('./helpers/ssh-server');
const { SessionManager, KnownHosts } = require('../src/main/ssh-manager');
const { SftpFS, LocalFS, TransferManager } = require('../src/main/fs-backends');
const { openElevated, spawnRemote, spawnLocal, ElevatedSession, buildCommand, validUser } = require('../src/main/elevate');

const sftpBin = findSftpServer();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'terhui-elev-'));
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
const PW = 'r00t pass';

// Fake sudo: honours -p / -u, asks up to three times on the tty (read -s needs one), runs the command as the same user.
fs.writeFileSync(path.join(bin, 'sudo'), `#!/bin/bash
prompt='Password:'
while [ $# -gt 0 ]; do case "$1" in -p) prompt="$2"; shift 2;; -u) shift 2;; --) shift; break;; *) break;; esac; done
[ -f "${tmp}/deny" ] && { echo "test is not in the sudoers file.  This incident will be reported."; exit 1; }
[ -f "${tmp}/nopass" ] && exec "$@"
for i in 1 2 3; do printf '%s' "$prompt"; IFS= read -rs pw; echo; [ "$pw" = "$FAKE_PW" ] && exec "$@"; echo "Sorry, try again."; done
echo "sudo: 3 incorrect password attempts"; exit 1
`, { mode: 0o755 });
// Fake su: one attempt, then exits like the real one.
fs.writeFileSync(path.join(bin, 'su'), `#!/bin/bash
printf 'Password: '; IFS= read -rs pw; echo
[ "$pw" = "$FAKE_PW" ] && exec /bin/sh -c "$3"
sleep 0.2; echo "su: Authentication failure"; exit 1
`, { mode: 0o755 });

const execEnv = { PATH: bin + ':' + process.env.PATH, FAKE_PW: PW };
const asker = (answers) => { const calls = []; const fn = async (info) => { calls.push(info); return answers.length ? answers.shift() : null; }; fn.calls = calls; return fn; };
const SYSTEM_SFTP = ['/usr/lib/openssh/sftp-server', '/usr/libexec/openssh/sftp-server', '/usr/lib/ssh/sftp-server', '/usr/libexec/sftp-server'].some(p => fs.existsSync(p));

test('elevate: command building and user validation', () => {
  assert.equal(validUser('root'), true); assert.equal(validUser('www-data'), true); assert.equal(validUser('MACHINE$'), true);
  assert.equal(validUser('root; rm -rf /'), false); assert.equal(validUser("a'b"), false); assert.equal(validUser('-x'), false);
  const c = buildCommand({ method: 'sudo', user: 'root' });
  assert.match(c, /^env LC_ALL=C sudo -p '__TERHUI_PW__:' -u 'root' -- \/bin\/sh -c '/);
  assert.match(buildCommand({ method: 'su', user: 'admin' }), /^env LC_ALL=C su 'admin' -c '/);
  assert.ok(!/\\/.test(c), 'no backslashes, so fish and other login shells parse it the same way');
});

test('elevate: sudo / su over SSH, password prompts, binary-clean SFTP', { skip: !sftpBin && 'no sftp-server binary' }, async (t) => {
  const srv = await startTestServer({ user: 'test', password: 'secret', execEnv });
  t.after(() => srv.close());
  const mgr = new SessionManager({ knownHosts: new KnownHosts(path.join(tmp, 'kh.json')), prompter: { hostKey: async () => true } });
  const s = await mgr.connect({ host: '127.0.0.1', port: srv.port, username: 'test', password: 'secret' });
  t.after(() => s.close());
  const spawn = (cmd) => spawnRemote(s, cmd);
  const base = { spawn, sftpServer: sftpBin };

  // sudo, right password on the first prompt
  let ask = asker([PW]);
  const r = await openElevated({ ...base, method: 'sudo', user: 'root', askPassword: ask });
  assert.equal(ask.calls.length, 1); assert.equal(ask.calls[0].method, 'sudo'); assert.equal(ask.calls[0].error, null);
  assert.equal(r.password, PW);
  const es = new ElevatedSession({ id: 'elev:1', base: s.id, method: 'sudo', user: 'root', sftp: r.sftp });
  const efs = new SftpFS(es);
  const dir = fs.mkdtempSync(path.join(tmp, 'remote-'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
  assert.deepEqual((await efs.list(dir)).map(x => x.name), ['a.txt']);
  // every byte value, incl. ^C ^D ^Q ^S ^V ^Z CR LF DEL: a pty that is not raw would eat or translate them
  const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const twice = Buffer.concat([all, all]);
  await efs.writeFile(dir + '/bytes.bin', twice);
  assert.ok(fs.readFileSync(path.join(dir, 'bytes.bin')).equals(twice));
  assert.ok((await efs.readFile(dir + '/bytes.bin')).data.equals(twice));
  await efs.mkdir(dir + '/sub/deep'); await efs.rename(dir + '/a.txt', dir + '/sub/b.txt'); await efs.chmod(dir + '/sub/b.txt', 0o600);
  assert.equal(fs.statSync(path.join(dir, 'sub/b.txt')).mode & 0o777, 0o600);
  // a big random file both ways through the transfer manager
  const big = crypto.randomBytes(1024 * 1024 + 123);
  const localSrc = path.join(tmp, 'big.src'); fs.writeFileSync(localSrc, big);
  const xm = new TransferManager();
  const runXfer = (opts) => new Promise((resolve, reject) => { const id = xm.start(opts); xm.on('progress', v => { if (v.id === id && v.status === 'done') resolve(v); if (v.id === id && v.status === 'error') reject(new Error(v.error)); }); });
  await runXfer({ srcFS: new LocalFS(), srcPath: localSrc, dstFS: efs, dstPath: dir + '/big.bin' });
  assert.ok(fs.readFileSync(path.join(dir, 'big.bin')).equals(big));
  await runXfer({ srcFS: efs, srcPath: dir + '/big.bin', dstFS: new LocalFS(), dstPath: path.join(tmp, 'big.back') });
  assert.ok(fs.readFileSync(path.join(tmp, 'big.back')).equals(big));
  await efs.rmdir(dir + '/sub');
  assert.equal(fs.existsSync(path.join(dir, 'sub')), false);
  es.close();
  await assert.rejects(efs.list(dir), /closed/);

  // sudo, wrong password first: asked again on the same channel with an error
  ask = asker(['nope', PW]);
  const r2 = await openElevated({ ...base, method: 'sudo', user: 'root', askPassword: ask });
  assert.equal(ask.calls.length, 2); assert.match(ask.calls[1].error, /Wrong password/);
  r2.sftp.end();

  // a saved password that is wrong: the user is told it was not accepted
  ask = asker([PW]);
  const r3 = await openElevated({ ...base, method: 'sudo', user: 'root', password: 'stale', askPassword: ask });
  assert.equal(ask.calls.length, 1); assert.match(ask.calls[0].error, /saved password was not accepted/);
  assert.equal(r3.password, PW);
  r3.sftp.end();

  // su: a wrong password ends su, the channel is respawned and the user asked again
  ask = asker(['bad', PW]);
  const r4 = await openElevated({ ...base, method: 'su', user: 'root', askPassword: ask });
  assert.equal(ask.calls.length, 2); assert.equal(ask.calls[0].method, 'su'); assert.match(ask.calls[1].error, /Wrong password/);
  assert.equal((await new SftpFS(new ElevatedSession({ id: 'x', base: s.id, method: 'su', user: 'root', sftp: r4.sftp })).list(dir)).length, 2);
  r4.sftp.end();

  // cancel
  await assert.rejects(openElevated({ ...base, method: 'sudo', user: 'root', askPassword: asker([]) }), { code: 'CANCELLED' });
  // NOPASSWD: no prompt at all
  fs.writeFileSync(path.join(tmp, 'nopass'), '');
  ask = asker([]);
  const r5 = await openElevated({ ...base, method: 'sudo', user: 'root', askPassword: ask });
  assert.equal(ask.calls.length, 0); assert.equal(r5.password, null);
  r5.sftp.end();
  fs.rmSync(path.join(tmp, 'nopass'));
  // not in sudoers: the message is passed on
  fs.writeFileSync(path.join(tmp, 'deny'), '');
  await assert.rejects(openElevated({ ...base, method: 'sudo', user: 'root', askPassword: asker([PW]) }), (e) => e.code === 'EPERM' && /sudoers/.test(e.message));
  fs.rmSync(path.join(tmp, 'deny'));
  // no sftp-server on the host
  if (!SYSTEM_SFTP) await assert.rejects(openElevated({ spawn, method: 'sudo', user: 'root', askPassword: asker([PW]) }), { code: 'NO_SFTP' });
  // invalid user name never reaches the shell
  await assert.rejects(openElevated({ ...base, method: 'su', user: 'root; id', askPassword: asker([]) }), /Invalid user/);
});

test('elevate: local pane through node-pty', { skip: (process.platform === 'win32' || !sftpBin) && 'needs a POSIX host and sftp-server' }, async () => {
  const oldPath = process.env.PATH, oldPw = process.env.FAKE_PW;
  process.env.PATH = execEnv.PATH; process.env.FAKE_PW = PW;
  try {
    const ask = asker([PW]);
    const r = await openElevated({ spawn: spawnLocal, sftpServer: sftpBin, method: 'sudo', user: 'root', askPassword: ask });
    assert.equal(ask.calls.length, 1);
    const efs = new SftpFS(new ElevatedSession({ id: 'elev:local', base: 'local', method: 'sudo', user: 'root', sftp: r.sftp }));
    const d = fs.mkdtempSync(path.join(tmp, 'local-'));
    await efs.writeFile(d + '/x.txt', Buffer.from('elevated\n'));
    assert.equal(fs.readFileSync(path.join(d, 'x.txt'), 'utf8'), 'elevated\n');
    r.sftp.end();
  } finally { process.env.PATH = oldPath; if (oldPw === undefined) delete process.env.FAKE_PW; else process.env.FAKE_PW = oldPw; }
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
