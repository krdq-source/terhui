'use strict';
// Serial ports (USB-UART adapters, console cables, dev boards): discovery with hot-plug, sessions, control lines,
// break, capture to a file. The renderer treats a serial session like any other terminal transport.

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');

let SP = null;
function lib() { if (!SP) SP = require('serialport').SerialPort; return SP; }

const DEFAULTS = { baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none', dtr: true, rts: true };
const VENDORS = { '0403': 'FTDI', '10c4': 'Silicon Labs CP210x', '1a86': 'QinHeng CH34x', '067b': 'Prolific PL2303', '2341': 'Arduino', '2a03': 'Arduino', '303a': 'Espressif', '2e8a': 'Raspberry Pi', '0483': 'STMicroelectronics', '1366': 'SEGGER J-Link', '0d28': 'DAPLink', '239a': 'Adafruit', '1b4f': 'SparkFun', '16c0': 'Teensy', '04d8': 'Microchip', '03eb': 'Atmel', '0557': 'ATEN', '05ac': 'Apple' };

const shortName = (p) => String(p || '').replace(/^\\\\\.\\/, '').replace(/^\/dev\/(cu\.|tty\.)?/, '');
const hex4 = (v) => (v ? String(v).toLowerCase().replace(/^0x/, '').padStart(4, '0') : '');
const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch (_) { return ''; } };

/** Normalise a config coming from the renderer (never trust it blindly: it ends up in termios). */
function normalize(cfg) {
  const c = { ...DEFAULTS, ...(cfg || {}) };
  const out = { path: String(c.path || '').trim() };
  if (!out.path) throw new Error('No serial port given');
  out.baudRate = Math.round(Number(c.baudRate)); if (!(out.baudRate >= 50 && out.baudRate <= 20000000)) throw new Error('Invalid baud rate: ' + c.baudRate);
  out.dataBits = [5, 6, 7, 8].includes(Number(c.dataBits)) ? Number(c.dataBits) : 8;
  out.parity = ['none', 'even', 'odd', 'mark', 'space'].includes(c.parity) ? c.parity : 'none';
  out.stopBits = [1, 1.5, 2].includes(Number(c.stopBits)) ? Number(c.stopBits) : 1;
  out.flow = ['none', 'rtscts', 'xonxoff'].includes(c.flow) ? c.flow : 'none';
  out.dtr = c.dtr !== false; out.rts = c.rts !== false;
  return out;
}

// ---------- discovery ----------
/** Linux: read sysfs directly (what pyserial does). Unlike `udevadm` it needs no child process, gives the USB
 *  product string, and lets the phantom ttyS0..31 of the legacy 8250 driver be told apart from real UARTs. */
function listLinux() {
  const out = [];
  let names = []; try { names = fs.readdirSync('/sys/class/tty'); } catch (_) { return out; }
  for (const name of names) {
    const dev = `/sys/class/tty/${name}/device`;
    let real; try { real = fs.realpathSync(dev); } catch (_) { continue; }   // ptys and virtual consoles have no device
    if (/\/virtual\//.test(real) || /\/platform\/serial8250\//.test(real)) continue;
    if (!fs.existsSync('/dev/' + name)) continue;
    const info = { path: '/dev/' + name };
    let dir = real;
    for (let i = 0; i < 5 && dir !== '/'; i++, dir = path.dirname(dir)) {
      if (!fs.existsSync(path.join(dir, 'idVendor'))) continue;
      info.vendorId = read(path.join(dir, 'idVendor')); info.productId = read(path.join(dir, 'idProduct'));
      info.manufacturer = read(path.join(dir, 'manufacturer')); info.product = read(path.join(dir, 'product')); info.serialNumber = read(path.join(dir, 'serial'));
      break;
    }
    if (/^rfcomm/.test(name)) info.product = 'Bluetooth serial';
    out.push(info);
  }
  return out;
}

async function listRaw() {
  if (process.platform === 'linux') return listLinux();
  const ports = await lib().list();
  return ports.map((p) => {
    let dev = p.path;
    if (process.platform === 'darwin') dev = dev.replace(/^\/dev\/tty\./, '/dev/cu.');   // tty.* blocks until carrier detect
    const product = process.platform === 'win32' ? String(p.friendlyName || '').replace(/\s*\(COM\d+\)\s*$/i, '') : '';
    return { path: dev, vendorId: p.vendorId, productId: p.productId, manufacturer: p.manufacturer, product, serialNumber: p.serialNumber };
  }).filter(p => !/Bluetooth-Incoming-Port|debug-console|wlan-debug/i.test(p.path));
}

/** [{ path, name, label, vendorId, productId, serialNumber }] sorted in natural order (COM3 before COM10). */
async function listPorts() {
  const raw = await listRaw();
  const out = raw.map((p) => {
    const vid = hex4(p.vendorId), pid = hex4(p.productId);
    const maker = String(p.manufacturer || '').trim();
    let label = String(p.product || '').trim();
    if (label && maker && !label.toLowerCase().includes(maker.toLowerCase()) && !/^\(?standard|^microsoft$/i.test(maker)) label = maker + ' ' + label;
    if (!label) label = (maker && !/^\(?standard|^microsoft$/i.test(maker) ? maker : '') || VENDORS[vid] || (vid ? 'USB serial' : 'Serial port');
    return { path: p.path, name: shortName(p.path), label, vendorId: vid, productId: pid, serialNumber: String(p.serialNumber || '') };
  });
  const cmp = new Intl.Collator(undefined, { numeric: true }).compare;
  return out.sort((a, b) => cmp(a.name, b.name));
}

/** Turn a raw open/IO error into something a person can act on. */
function explain(err, p) {
  const m = String(err && err.message ? err.message : err);
  if (/permission denied|EACCES/i.test(m) && process.platform !== 'win32') {
    let group = 'dialout';
    try { const gid = fs.statSync(p).gid; const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find(l => l.split(':')[2] === String(gid)); if (line) group = line.split(':')[0]; } catch (_) {}
    return `Permission denied for ${p}. Add your user to the "${group}" group (sudo usermod -aG ${group} $USER) and sign in again.`;
  }
  if (/access denied|EBUSY|resource busy|temporarily unavailable|cannot lock/i.test(m)) return `${shortName(p)} is busy: another program has it open.`;
  if (/inappropriate ioctl|ENOTTY/i.test(m)) return `${shortName(p)} has no control lines (DTR / RTS / BREAK are not supported by this device).`;
  if (/no such file|ENOENT|file not found/i.test(m)) return `${shortName(p)} not found. Is the device plugged in?`;
  return m.replace(/^Error: /, '');
}

// ---------- sessions ----------
let seq = 1;
class SerialManager extends EventEmitter {
  constructor() { super(); this.sessions = new Map(); this.ports = []; this._timer = null; this._watcher = null; this._busy = false; }

  // ---- hot-plug: 'ports' is emitted whenever the set of ports changes ----
  async refresh() {
    if (this._busy) return this.ports;
    this._busy = true;
    try {
      const next = await listPorts();
      if (JSON.stringify(next) !== JSON.stringify(this.ports)) {
        const gone = this.ports.filter(p => !next.some(n => n.path === p.path)).map(p => p.path);
        this.ports = next;
        // a port that left the list was unplugged: do not wait for the driver to notice on the next read
        for (const s of [...this.sessions.values()]) if (gone.includes(s.cfg.path)) { const port = s.port; s.port = null; this._drop(s, 'device disconnected', true); if (port && port.isOpen) { try { port.close(() => {}); } catch (_) {} } }
        this.emit('ports', next);
      }
    } catch (err) { this.emit('log', 'serial list failed: ' + err.message); }
    finally { this._busy = false; }
    return this.ports;
  }
  watch() {
    if (this._timer) return;
    const linux = process.platform === 'linux';
    this._timer = setInterval(() => this.refresh(), linux ? 5000 : 2000); this._timer.unref();
    if (linux) {   // devtmpfs reports plug/unplug through inotify: react at once, the timer is only a safety net
      let debounce = null;
      try { this._watcher = fs.watch('/dev', (_ev, name) => { if (name && !/^(tty[A-Z]|rfcomm)/.test(name)) return; clearTimeout(debounce); debounce = setTimeout(() => this.refresh(), 250); }); this._watcher.on('error', () => {}); this._watcher.unref(); } catch (_) {}
    }
    this.refresh();
  }
  unwatch() { clearInterval(this._timer); this._timer = null; if (this._watcher) { try { this._watcher.close(); } catch (_) {} this._watcher = null; } }

  _create(s) {
    const c = s.cfg;
    const port = new (lib())({ path: c.path, baudRate: c.baudRate, dataBits: c.dataBits, parity: c.parity, stopBits: c.stopBits, rtscts: c.flow === 'rtscts', xon: c.flow === 'xonxoff', xoff: c.flow === 'xonxoff', autoOpen: false });
    return new Promise((resolve, reject) => {
      port.open((err) => {
        if (err) return reject(new Error(explain(err, c.path)));
        s.port = port;
        port.on('data', (d) => { if (s.port !== port) return; if (s.log) s.log.write(d); this.emit('data', s.id, d); });
        port.on('error', (e) => { if (s.port === port) this.emit('log', `serial ${c.path}: ${e.message}`); });
        port.on('close', (e) => { if (s.port !== port) return; const lost = !!(e && e.disconnected); this._drop(s, lost ? 'device disconnected' : e ? explain(e, c.path) : 'closed', lost); });
        const lines = () => { clearInterval(s.poll); s.signals = null; this._pollSignals(s); resolve(s); };
        // the OS raises DTR and RTS on open; only touch them when the user wants one of them low (boards reset on edges)
        if (!c.dtr || !c.rts) port.set({ dtr: c.dtr, rts: c.rts }, lines); else lines();
      });
    });
  }
  /** CTS / DSR / DCD cannot be subscribed to portably, so they are sampled. Stops by itself where unsupported (ptys). */
  _pollSignals(s) {
    const port = s.port;
    const sample = () => {
      if (s.port !== port || !port.isOpen) return clearInterval(s.poll);
      port.get((err, st) => {
        if (s.port !== port) return;
        if (err || !st) { clearInterval(s.poll); if (s.signals) { s.signals = null; this.emit('signals', s.id, this.state(s)); } return; }
        const next = { cts: !!st.cts, dsr: !!st.dsr, dcd: !!st.dcd };
        if (!s.signals || next.cts !== s.signals.cts || next.dsr !== s.signals.dsr || next.dcd !== s.signals.dcd) { s.signals = next; this.emit('signals', s.id, this.state(s)); }
      });
    };
    s.poll = setInterval(sample, 400); s.poll.unref();
    sample();
  }
  _drop(s, reason, lost) {
    if (s.closed) return;
    s.closed = true; clearInterval(s.poll); clearTimeout(s.brk);
    if (s.log) { s.log.end(); s.log = null; }
    this.sessions.delete(s.id);
    this.emit('close', s.id, { reason, lost });
  }
  /** What the pane's toolbar shows: effective settings, output lines we drive, input lines we read (null = unsupported). */
  state(s) { return { cfg: { ...s.cfg }, dtr: s.cfg.dtr, rts: s.cfg.rts, signals: s.signals ? { ...s.signals } : null, logFile: s.logFile || null }; }

  async open(cfg) {
    const c = normalize(cfg);
    for (const o of this.sessions.values()) if (o.cfg.path === c.path) throw new Error(`${shortName(c.path)} is already open in another terminal`);
    const s = { id: 'S' + (seq++), cfg: c, port: null, signals: null, poll: null, log: null, logFile: null, closed: false, brk: null };
    this.sessions.set(s.id, s);
    try { await this._create(s); } catch (err) { this.sessions.delete(s.id); throw err; }
    return s;
  }
  get(id) { return this.sessions.get(id) || null; }
  require(id) { const s = this.get(id); if (!s || !s.port) throw new Error('Serial port is not open'); return s; }

  write(id, data) {
    const s = this.sessions.get(id); if (!s || !s.port || !s.port.isOpen) return;
    s.port.write(typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data));
  }
  /** Change settings of an open port. The baud rate is switched in place; framing / flow control need a quick reopen. */
  async update(id, patch) {
    const s = this.require(id);
    const next = normalize({ ...s.cfg, ...patch, path: s.cfg.path });
    const reopen = ['dataBits', 'parity', 'stopBits', 'flow'].some(k => next[k] !== s.cfg[k]);
    if (reopen) {
      const old = s.port; s.port = null; clearInterval(s.poll);   // detach first so its 'close' is not taken for a disconnect
      await new Promise(r => old.close(() => r()));
      const prev = s.cfg; s.cfg = next;
      try { await this._create(s); }
      catch (err) { s.cfg = prev; try { await this._create(s); } catch (_) { this._drop(s, err.message, false); } throw err; }
    } else {
      if (next.baudRate !== s.cfg.baudRate) await new Promise((res, rej) => s.port.update({ baudRate: next.baudRate }, (e) => e ? rej(new Error(explain(e, s.cfg.path))) : res()));
      const lines = next.dtr !== s.cfg.dtr || next.rts !== s.cfg.rts;
      s.cfg = next;
      if (lines) await this._lines(s);
    }
    return this.state(s);
  }
  _lines(s, brk) { return new Promise((res, rej) => s.port.set({ dtr: s.cfg.dtr, rts: s.cfg.rts, brk: !!brk }, (e) => e ? rej(new Error(explain(e, s.cfg.path))) : res())); }
  /** Drive DTR / RTS. */
  async set(id, { dtr, rts }) {
    const s = this.require(id); const prev = { dtr: s.cfg.dtr, rts: s.cfg.rts };
    if (typeof dtr === 'boolean') s.cfg.dtr = dtr;
    if (typeof rts === 'boolean') s.cfg.rts = rts;
    try { await this._lines(s); } catch (err) { Object.assign(s.cfg, prev); throw err; }
    return this.state(s);
  }
  /** Hold the TX line low for `ms` (BREAK): Cisco ROMMON, Magic SysRq over a serial console, bootloader entry. */
  async sendBreak(id, ms = 300) {
    const s = this.require(id);
    await this._lines(s, true);
    clearTimeout(s.brk);
    await new Promise(r => { s.brk = setTimeout(r, Math.max(50, Math.min(5000, ms))); });
    if (!s.closed && s.port && s.port.isOpen) await this._lines(s, false);
    return true;
  }
  /** Capture everything received to a file (raw bytes, appended). file = null stops. */
  setLog(id, file) {
    const s = this.require(id);
    if (s.log) { s.log.end(); s.log = null; s.logFile = null; }
    if (file) { s.log = fs.createWriteStream(file, { flags: 'a' }); s.log.on('error', (e) => { this.emit('log', 'serial log failed: ' + e.message); s.log = null; s.logFile = null; this.emit('signals', s.id, this.state(s)); }); s.logFile = file; }
    return this.state(s);
  }
  close(id) {
    const s = this.sessions.get(id); if (!s) return;
    const port = s.port; s.port = null;
    this._drop(s, 'closed', false);
    if (port && port.isOpen) { try { port.close(() => {}); } catch (_) {} }
  }
  closeAll() { for (const id of [...this.sessions.keys()]) this.close(id); }
}

module.exports = { SerialManager, listPorts, normalize, shortName, explain, DEFAULTS };
