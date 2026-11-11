'use strict';
// Privilege escalation for the file manager. A second sftp-server is started through sudo or su on a pty
// (an SSH exec channel for remote panes, node-pty for the local one) and SFTP is spoken over that stream,
// so every file operation of the pane (list, edit, copy, chmod, delete…) runs as the target user.

const { SFTP } = require('ssh2/lib/protocol/SFTP.js');

const READY = '__TERHUI_SFTP_READY__';
const NO_SFTP = '__TERHUI_NO_SFTP__';
const PW_MARK = '__TERHUI_PW__:';
const HANDSHAKE_TIMEOUT = 30000;

const SFTP_CANDIDATES = [
  '/usr/lib/openssh/sftp-server', '/usr/libexec/openssh/sftp-server', '/usr/lib/ssh/sftp-server', '/usr/libexec/sftp-server',
  '/usr/lib/sftp-server', '/usr/libexec/ssh/sftp-server', '/usr/local/libexec/sftp-server', '/usr/local/lib/openssh/sftp-server',
  '/opt/homebrew/libexec/sftp-server', '/usr/lib64/misc/sftp-server', '/usr/lib/misc/sftp-server',
];

function shq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

/** POSIX sh script run as the target user: put the pty in raw mode (binary-clean SFTP), find sftp-server, announce, exec it. */
// The script is passed inside '…' to sudo/su, so it contains no single quotes (and thus the command no backslashes).
const SAFE_PATH = /^\/[A-Za-z0-9._\/+-]+$/;
function serverScript(sftpServer) {
  if (sftpServer && !SAFE_PATH.test(sftpServer)) throw err('Invalid sftp-server path: ' + sftpServer);
  const list = (sftpServer ? [sftpServer] : []).concat(SFTP_CANDIDATES).join(' ');
  return [
    'stty raw -echo -iexten 2>/dev/null',
    's=""',
    `for p in ${list}; do if [ -x "$p" ]; then s="$p"; break; fi; done`,
    'if [ -z "$s" ] && [ -r /etc/ssh/sshd_config ]; then while read -r k n v r; do if [ "$k" = Subsystem ] && [ "$n" = sftp ] && [ -x "$v" ]; then s="$v"; break; fi; done < /etc/ssh/sshd_config; fi',
    'if [ -z "$s" ]; then s=$(command -v sftp-server 2>/dev/null); fi',
    `if [ -n "$s" ]; then echo ${READY}; exec "$s"; fi`,
    `echo ${NO_SFTP}`,
    'exit 127',
  ].join('; ');
}

const validUser = (u) => /^[A-Za-z0-9._][A-Za-z0-9._-]*\$?$/.test(u);

/** The command line typed into the login shell (any POSIX-ish shell, fish included: no backslashes, only '…' quoting). */
function buildCommand({ method, user, sftpServer }) {
  const script = serverScript(sftpServer);
  if (method === 'su') return `env LC_ALL=C su ${shq(user)} -c ${shq(script)}`;
  return `env LC_ALL=C sudo -p ${shq(PW_MARK)} -u ${shq(user)} -- /bin/sh -c ${shq(script)}`;
}

function err(message, code) { const e = new Error(message); if (code) e.code = code; return e; }

/** Strip markers and terminal noise from what sudo/su printed, for an error message. */
function cleanOutput(s) {
  return s.split(PW_MARK).join('').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '')
    .split('\n').map(l => l.trim()).filter(Boolean).slice(-4).join(' · ').slice(0, 400);
}

const AUTH_FAIL = /authentication failure|incorrect password|sorry, try again|wrong password|incorrect/i;
const NOT_ALLOWED = /not in the sudoers|is not allowed to|may not run sudo|not allowed to execute|a password is required|unknown user|does not exist|no passwd entry/i;

/**
 * SFTP client over a raw byte channel ({ write(buf), end() }); the caller feeds incoming bytes with sftp.feed().
 * ssh2's SFTP class only needs channelData/channelClose from its transport, so a tiny shim is enough.
 */
function sftpOverChannel(channel) {
  const chanInfo = {
    type: 'session',
    incoming: { id: 0, window: Number.MAX_SAFE_INTEGER, packetSize: 32768, state: 'open' },
    outgoing: { id: 0, window: Number.MAX_SAFE_INTEGER, packetSize: 32768, state: 'open' },
  };
  const transport = {
    _protocol: {
      _remoteIdentRaw: 'SSH-2.0-OpenSSH_terhui',   // enables OpenSSH packet sizes and extensions
      channelData: (_id, data) => channel.write(Buffer.from(data)),
      channelClose: () => { chanInfo.outgoing.state = 'closed'; channel.end(); },
    },
  };
  const sftp = new SFTP(transport, chanInfo, {});
  sftp.feed = (buf) => { if (sftp.readable) sftp.push(buf); };
  sftp.closed = () => {
    if (chanInfo.incoming.state === 'closed') return;
    chanInfo.incoming.state = 'closed'; chanInfo.outgoing.state = 'closed';
    if (sftp.readable) sftp.push(null);
    sftp.emit('close');
  };
  return sftp;
}

/**
 * Talk to sudo/su on a freshly spawned channel until sftp-server announces itself, answering password prompts.
 * channel: { write(buf), end(), kill?(), onData(cb), onClose(cb) }
 * askPassword({ attempt, error }) → Promise<string|null>  (null = cancel)
 */
function handshake(channel, { askPassword, password }) {
  return new Promise((resolve, reject) => {
    let text = '';          // latin1 view of the output since the last answer
    let all = '';           // all output (for error messages)
    let done = false, sentPassword = false, attempts = 0, asking = false, lastPassword = null;
    let sftp = null, promptTimer = null;
    const finish = (e) => {
      if (done) return; done = true; clearTimeout(timer); clearTimeout(promptTimer);
      try { channel.end(); } catch (_) {}
      reject(e);
    };
    const timer = setTimeout(() => finish(err('Timed out waiting for sudo/su' + (all ? ': ' + cleanOutput(all) : ''), 'ETIMEDOUT')), HANDSHAKE_TIMEOUT);

    const answer = async (error) => {
      if (asking) return; asking = true;
      attempts++;
      let pw = null;
      if (attempts === 1 && password != null) pw = password;
      else { try { pw = await askPassword({ attempt: attempts, error }); } catch (_) { pw = null; } }
      asking = false;
      if (done) return;
      if (pw == null) return finish(err('Cancelled', 'CANCELLED'));
      sentPassword = true; lastPassword = pw; text = '';
      channel.write(Buffer.from(pw + '\n', 'utf8'));
    };

    channel.onData((buf) => {
      if (sftp) return sftp.feed(buf);
      if (done) return;
      const s = buf.toString('latin1');
      text += s; all += s;
      const i = text.indexOf(READY);
      if (i >= 0) {
        // Bytes after "READY\n" belong to SFTP; sftp-server is silent until INIT, so normally there are none.
        let rest = Buffer.from(text.slice(i + READY.length), 'latin1');
        if (rest[0] === 0x0d) rest = rest.subarray(1);
        if (rest[0] === 0x0a) rest = rest.subarray(1);
        sftp = sftpOverChannel(channel);
        done = true; clearTimeout(timer); clearTimeout(promptTimer);
        if (rest.length) sftp.feed(rest);
        return resolve({ sftp, password: lastPassword });
      }
      if (text.includes(NO_SFTP)) return finish(err('sftp-server was not found on this system (install openssh-sftp-server or openssh-server)', 'NO_SFTP'));
      if (NOT_ALLOWED.test(text)) return finish(err(cleanOutput(all), 'EPERM'));
      // Our sudo prompt marker is answered at once; any other line ending in ':' (su, PAM) only after 250 ms of silence,
      // so a chunk cut in the middle of a message is not mistaken for a prompt.
      clearTimeout(promptTimer);
      const lastLine = text.slice(text.lastIndexOf('\n') + 1);
      const prompt = () => {
        if (attempts >= 3) return finish(err('Wrong password', 'BAD_PASSWORD'));
        answer(!sentPassword ? null : (attempts === 1 && password != null) ? 'The saved password was not accepted' : 'Wrong password, try again');
      };
      if (lastLine.includes(PW_MARK)) prompt();
      else if (/:\s*$/.test(lastLine)) promptTimer = setTimeout(prompt, 250);
    });
    channel.onClose(() => {
      if (sftp) return sftp.closed();
      if (done) return;
      const out = cleanOutput(all);
      if (sentPassword && AUTH_FAIL.test(all)) return finish(err('Wrong password' + (out ? ' (' + out + ')' : ''), 'BAD_PASSWORD'));
      finish(err(out || 'sudo/su exited before sftp-server started', 'EPERM'));
    });
  });
}

/** Channel plumbing: output that arrives before the handshake subscribes (sudo prompts at once) is buffered, not lost. */
function makeChannel({ write, end }) {
  let dataCb = null, closeCb = null, closed = false;
  const early = [];
  return {
    write, end,
    push(d) { if (dataCb) dataCb(d); else early.push(d); },
    close() { if (closed) return; closed = true; if (closeCb && !early.length) closeCb(); },
    onData(cb) { dataCb = cb; while (early.length) cb(early.shift()); if (closed && closeCb) closeCb(); },
    onClose(cb) { closeCb = cb; if (closed && !early.length && dataCb) cb(); },
  };
}

/** Spawn the elevation command on an SSH session (exec channel with a pty). */
function spawnRemote(session, command) {
  return new Promise((resolve, reject) => {
    if (!session.client || session.closed) return reject(err('Not connected'));
    session.client.exec(command, { pty: { term: 'dumb', cols: 200, rows: 24 } }, (e, stream) => {
      if (e) return reject(e);
      const ch = makeChannel({
        write: (b) => { if (stream.writable) stream.write(b); },
        end: () => { try { stream.close(); } catch (_) {} },
      });
      stream.on('data', (d) => ch.push(d));
      stream.stderr.on('data', (d) => ch.push(d));
      stream.on('close', () => ch.close());
      stream.on('error', () => {});
      resolve(ch);
    });
  });
}

/** Spawn the elevation command locally on a pty (Linux / macOS). */
function spawnLocal(command) {
  if (process.platform === 'win32') return Promise.reject(err('Elevating the local pane is not available on Windows'));
  const pty = require('node-pty');
  const p = pty.spawn('/bin/sh', ['-c', command], { name: 'dumb', cols: 200, rows: 24, cwd: require('os').homedir(), env: { ...process.env, LC_ALL: 'C' }, encoding: null });
  let exited = false;
  const ch = makeChannel({
    write: (b) => { if (!exited) p.write(b); },
    end: () => { try { p.kill(); } catch (_) {} },
  });
  p.onData((d) => ch.push(Buffer.isBuffer(d) ? d : Buffer.from(d, 'latin1')));
  p.onExit(() => { exited = true; ch.close(); });
  return Promise.resolve(ch);
}

/**
 * Open an elevated SFTP channel.
 * opts: { method:'sudo'|'su', user, spawn(command)→Promise<channel>, askPassword(info)→Promise<string|null>, password?, sftpServer? }
 * Resolves { sftp, method, user, password } — password is the one that worked (for caching), null when none was asked.
 */
async function openElevated(opts) {
  const method = opts.method === 'su' ? 'su' : 'sudo';
  const user = String(opts.user || 'root').trim();
  if (!validUser(user)) throw err('Invalid user name: ' + user);
  const command = buildCommand({ method, user, sftpServer: opts.sftpServer });
  let password = opts.password != null ? opts.password : null;
  let error = null;
  // su exits after a wrong password (sudo asks again on the same channel), so su is respawned up to three times.
  for (let round = 0; round < 3; round++) {
    const channel = await opts.spawn(command);
    const ask = (info) => opts.askPassword({ method, user, attempt: info.attempt + round, error: info.error || error });
    try {
      const r = await handshake(channel, { askPassword: ask, password });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(err('SFTP handshake timed out')), HANDSHAKE_TIMEOUT);
        r.sftp.once('ready', () => { clearTimeout(t); resolve(); });
        r.sftp.once('error', (e) => { clearTimeout(t); reject(e); });
        r.sftp.once('close', () => { clearTimeout(t); reject(err('sftp-server closed the connection')); });
        r.sftp._init();
      });
      return { sftp: r.sftp, method, user, password: r.password };
    } catch (e) {
      if (e.code !== 'BAD_PASSWORD' || method !== 'su' || round === 2) throw e;
      password = null; error = 'Wrong password, try again';
    }
  }
  throw err('Wrong password', 'BAD_PASSWORD');
}

/** A session-like object for SftpFS: sftp() returns the elevated channel. */
class ElevatedSession {
  constructor({ id, base, method, user, sftp }) {
    this.id = id; this.base = base; this.method = method; this.user = user; this._sftp = sftp; this.closed = false;
    sftp.on('close', () => { this.closed = true; });
  }
  sftp() { return this.closed ? Promise.reject(err('Elevated session closed')) : Promise.resolve(this._sftp); }
  close() { if (!this.closed) { this.closed = true; try { this._sftp.end(); } catch (_) {} } }
}

module.exports = { openElevated, spawnRemote, spawnLocal, ElevatedSession, buildCommand, serverScript, sftpOverChannel, validUser, PW_MARK, READY };
