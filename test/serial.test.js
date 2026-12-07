'use strict';
// Serial backend against a pseudo terminal: the pty master plays the device, the slave is opened as the port.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SerialManager, normalize, shortName, listPorts } = require('../src/main/serial');

const wait = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await wait(20); } return false; };

function device() {
  const term = require('node-pty').open({ cols: 80, rows: 24 });
  // node-pty reads the slave end itself, which would steal bytes from the port under test: keep the pty alive
  // with a descriptor nobody reads from and drop node-pty's reader.
  const keep = fs.openSync(term.ptsName, 'r+');
  term.slave.destroy();
  let rx = '';
  term.master.on('data', (d) => { rx += d.toString('latin1'); });
  term.master.on('error', () => {});
  return { path: term.ptsName, send: (s) => term.master.write(s), get rx() { return rx; }, unplug: () => { term.master.destroy(); try { fs.closeSync(keep); } catch (_) {} } };
}

test('normalize validates and fills defaults', () => {
  assert.deepStrictEqual(normalize({ path: ' /dev/ttyUSB0 ' }), { path: '/dev/ttyUSB0', baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none', dtr: true, rts: true });
  assert.strictEqual(normalize({ path: 'COM3', baudRate: '9600', dataBits: 7, parity: 'even', stopBits: 2, flow: 'rtscts', dtr: false }).dtr, false);
  assert.strictEqual(normalize({ path: 'COM3', parity: 'bogus', dataBits: 9 }).parity, 'none');
  assert.throws(() => normalize({ path: '' }));
  assert.throws(() => normalize({ path: 'COM3', baudRate: 'fast' }));
});

test('shortName strips device prefixes', () => {
  assert.strictEqual(shortName('/dev/ttyUSB0'), 'ttyUSB0');
  assert.strictEqual(shortName('/dev/cu.usbserial-A50285BI'), 'usbserial-A50285BI');
  assert.strictEqual(shortName('\\\\.\\COM12'), 'COM12');
  assert.strictEqual(shortName('COM3'), 'COM3');
});

test('listPorts returns an array without phantom ports', async () => {
  const ports = await listPorts();
  assert.ok(Array.isArray(ports));
  for (const p of ports) { assert.ok(p.path && p.name && p.label); }
  if (process.platform === 'linux') assert.ok(!ports.some(p => /serial8250/.test(fs.realpathSync(`/sys/class/tty/${p.name}/device`))));
});

test('open, exchange data, change settings, log, close', { skip: process.platform === 'win32' }, async (t) => {
  const dev = device();
  t.after(() => dev.unplug());
  const mgr = new SerialManager();
  const got = []; const closed = [];
  mgr.on('data', (id, d) => got.push(d.toString('latin1')));
  mgr.on('close', (id, info) => closed.push({ id, ...info }));
  const s = await mgr.open({ path: dev.path, baudRate: 115200 });
  assert.match(s.id, /^S\d+$/);
  await assert.rejects(mgr.open({ path: dev.path }), /already open/);

  dev.send('boot ok\r\n');
  assert.ok(await until(() => got.join('').includes('boot ok')), 'device → port');
  mgr.write(s.id, 'help\r');
  assert.ok(await until(() => dev.rx.includes('help')), 'port → device');
  mgr.write(s.id, new Uint8Array([0x41, 0x42]));
  assert.ok(await until(() => dev.rx.includes('AB')), 'binary write');

  let st = await mgr.update(s.id, { baudRate: 9600 });
  assert.strictEqual(st.cfg.baudRate, 9600);
  st = await mgr.update(s.id, { dataBits: 7, parity: 'even' });   // needs a reopen, the session id stays
  assert.strictEqual(st.cfg.parity, 'even');
  assert.strictEqual(closed.length, 0, 'reopen is not reported as a close');
  got.length = 0; dev.send('again\r\n');
  assert.ok(await until(() => got.join('').includes('again')), 'data after reopen');

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'terhui-serial-')), 'cap.log');
  assert.strictEqual(mgr.setLog(s.id, file).logFile, file);
  dev.send('logged line\r\n');
  assert.ok(await until(() => got.join('').includes('logged line')));
  assert.strictEqual(mgr.setLog(s.id, null).logFile, null);
  assert.ok(await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('logged line')), 'capture file');

  mgr.close(s.id);
  assert.deepStrictEqual(closed.map(c => c.lost), [false]);
  assert.strictEqual(mgr.sessions.size, 0);
  const again = await mgr.open({ path: dev.path });   // the port is free again
  mgr.close(again.id);
});

test('a port that disappears from the port list is reported as lost', { skip: process.platform === 'win32' }, async (t) => {
  const dev = device();
  t.after(() => dev.unplug());
  const mgr = new SerialManager();
  const closed = []; let listed = null;
  mgr.on('close', (id, info) => closed.push(info));
  mgr.on('ports', (p) => { listed = p; });
  await mgr.open({ path: dev.path });
  mgr.ports = [{ path: dev.path, name: 'fake', label: 'fake' }];   // as if it had been listed; a pty never is
  await mgr.refresh();
  assert.deepStrictEqual(closed, [{ reason: 'device disconnected', lost: true }]);
  assert.strictEqual(mgr.sessions.size, 0);
  assert.ok(Array.isArray(listed) && !listed.some(p => p.path === dev.path));
});

test('open errors are readable', { skip: process.platform === 'win32' }, async () => {
  const mgr = new SerialManager();
  await assert.rejects(mgr.open({ path: '/dev/ttyNOPE99' }), /not found/);
  assert.strictEqual(mgr.sessions.size, 0);
});
