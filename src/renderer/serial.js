'use strict';
// Serial ports: the sidebar group (ports that are plugged in + ports with remembered settings), the settings
// dialog and the toolbar a serial pane carries (connection, baud rate, control lines, counters, view toggles).
window.Serial = (() => {
  const { h } = UI;
  let app = null;
  let ports = [];        // what is plugged in right now: [{ path, name, label, vendorId, productId, serialNumber }]
  let first = true;      // the first list is not "something was just plugged in"
  const BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 74880, 115200, 230400, 460800, 921600, 1000000, 1500000, 2000000];
  const DEF = { name: '', color: '', baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none', dtr: true, rts: true, eol: 'cr', bs: 'del', localEcho: false, addCr: false };
  const LINE = ['baudRate', 'dataBits', 'parity', 'stopBits', 'flow'];   // what the port itself is opened with
  const collapsedKey = 'terhui.serialCollapsed';

  const saved = () => (app.settings.serialPorts && typeof app.settings.serialPorts === 'object' ? app.settings.serialPorts : {});
  const shortName = (p) => String(p || '').replace(/^\\\\\.\\/, '').replace(/^\/dev\/(cu\.|tty\.)?/, '');
  const frame = (c) => `${c.dataBits}${{ none: 'N', even: 'E', odd: 'O', mark: 'M', space: 'S' }[c.parity] || 'N'}${c.stopBits}`;
  const describe = (c) => `${shortName(c.path)} · ${c.baudRate} ${frame(c)}`;
  const live = (path) => ports.find(p => p.path === path) || null;
  const paneFor = (path) => app.panes().find(x => x.serial && x.serial.path === path) || null;
  const fmtCount = (n) => (n < 10000 ? String(n) : n < 1024 * 1024 ? (n / 1024).toFixed(1) + 'K' : (n / 1024 / 1024).toFixed(1) + 'M');

  /** Settings a port is opened with: defaults, overridden by what was remembered for this path. */
  function config(path) {
    const s = saved()[path] || {}; const lp = live(path);
    return { ...DEF, ...s, path, label: lp ? lp.label : (s.label || '') };
  }
  function remember(path, patch) {
    const cur = saved()[path] || {}; const lp = live(path);
    const next = { ...cur }; for (const k of Object.keys(DEF)) if (patch && patch[k] !== undefined) next[k] = patch[k];
    if (lp) next.label = lp.label;
    app.settings.serialPorts = { ...saved(), [path]: next };
    window.api.settings.set({ serialPorts: app.settings.serialPorts });
  }
  function forget(path) {
    const next = { ...saved() }; delete next[path];
    app.settings.serialPorts = next; window.api.settings.set({ serialPorts: next }); Hosts.render();
  }

  /** Open a port in a new tab (or split); a port that already has a pane is brought to the front instead. */
  async function open(path, o = {}) {
    const existing = paneFor(path);
    if (existing) { app.activateTab(existing.group.id); existing.group.focus(existing); if (existing.status === 'closed') existing.reconnect(); return existing; }
    remember(path, o.patch || {});
    return app.openTerminal({ serial: config(path), from: o.from, dir: o.dir });
  }
  /** "COM3", "/dev/ttyUSB0 9600", "COM7@115200" typed into quick connect. */
  function parseQuick(v) {
    const m = String(v).trim().match(/^(COM\d+|\/dev\/[\w.\-/]+)(?:[\s@:,]+(\d+))?$/i);
    return m ? { path: /^com/i.test(m[1]) ? m[1].toUpperCase() : m[1], baudRate: m[2] ? +m[2] : undefined } : null;
  }
  async function openByPath() {
    const v = await UI.prompt(t('serial.byPath.text'), { title: t('serial.byPath'), placeholder: app.platform === 'win32' ? 'COM3' : '/dev/ttyUSB0', mono: true });
    if (!v || !v.trim()) return;
    const q = parseQuick(v);
    if (!q) { UI.toast(t('serial.byPath.bad'), 'warn'); return; }
    edit(q.path, { patch: q.baudRate ? { baudRate: q.baudRate } : null });
  }

  // ---------- sidebar ----------
  function renderGroup(list, q) {
    const paths = [...new Set([...ports.map(p => p.path), ...Object.keys(saved())])];
    const cmp = new Intl.Collator(undefined, { numeric: true }).compare;
    const rows = paths.map(path => ({ path, cfg: config(path), lp: live(path) }))
      .filter(r => !q || [r.cfg.name, r.cfg.label, r.path].join(' ').toLowerCase().includes(q))
      .sort((a, b) => (!!b.lp - !!a.lp) || cmp(shortName(a.path), shortName(b.path)));
    if (q && !rows.length) return;
    const collapsed = localStorage.getItem(collapsedKey) === '1';
    const add = h('button', { class: 'icon-btn grp-btn', title: t('serial.byPath'), onClick: (e) => { e.stopPropagation(); openByPath(); } }, Icon('plus', 12));
    const gh = h('div', { class: 'host-group', onClick: () => { localStorage.setItem(collapsedKey, collapsed ? '0' : '1'); Hosts.render(); } }, Icon(collapsed && !q ? 'chevronRight' : 'chevronDown', 12), t('serial.title'), add);
    gh.addEventListener('contextmenu', (e) => { e.preventDefault(); UI.ctxmenu(e.clientX, e.clientY, [{ label: t('serial.byPath'), onClick: openByPath }, { label: t('serial.rescan'), onClick: () => window.api.serial.list().then(onPorts).catch(UI.errToast) }]); });
    list.append(gh);
    if (collapsed && !q) return;
    if (!rows.length) { list.append(h('div', { class: 'host serial none' }, t('serial.none'))); return; }
    for (const r of rows) {
      const { path, cfg, lp } = r; const key = 'serial:' + path;
      const pane = paneFor(path); const isOpen = !!pane && pane.status === 'connected';
      const tip = [path, cfg.label, lp && lp.vendorId ? `USB ${lp.vendorId}:${lp.productId}` : '', lp && lp.serialNumber ? 'S/N ' + lp.serialNumber : '', `${cfg.baudRate} ${frame(cfg)}`, lp || isOpen ? '' : t('serial.offline')].filter(Boolean).join('\n');
      const row = h('div', { class: 'host serial' + (lp || isOpen ? '' : ' offline') + (Hosts.selectedId === key ? ' selected' : ''), title: tip },
        cfg.color ? h('span', { class: 'h-color', style: { background: cfg.color } }) : null,
        h('span', { class: 'h-name' }, cfg.name || cfg.label || shortName(path)),
        h('span', { class: 'h-sub' }, `${shortName(path)} · ${cfg.baudRate}`),
        isOpen ? h('span', { class: 'h-live', title: 'open' }, '●') : null);
      row.addEventListener('click', () => Hosts.selectRow(key, row));
      row.addEventListener('dblclick', () => open(path));
      row.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); Hosts.selectRow(key, row); UI.ctxmenu(e.clientX, e.clientY, [
        { label: t('serial.open'), onClick: () => open(path) },
        { label: t('pane.splitRight'), onClick: () => open(path, { from: app.activeTab() || undefined, dir: 'h' }), disabled: !!pane },
        '-',
        { label: t('serial.settings'), onClick: () => edit(path) },
        { label: t('serial.copyPath'), onClick: () => { window.api.clipboard.write(path); UI.toast(t('copied'), 'ok', 1500); } },
        saved()[path] ? '-' : null,
        saved()[path] ? { label: t('serial.forget'), onClick: () => forget(path) } : null]); });
      list.append(row);
    }
  }

  // ---------- settings dialog ----------
  /** Edit what a port is opened with. Applies to its open pane at once; `patch` pre-fills values that are not saved yet. */
  function edit(path, o = {}) {
    const pane = paneFor(path);
    const c = { ...(pane ? { ...config(path), ...pane.serial } : config(path)), ...(o.patch || {}) };
    const f = {};
    const sel = (k, opts) => { f[k] = h('select', null, ...opts.map(([v, l]) => h('option', { value: v }, l))); f[k].value = String(c[k]); return f[k]; };
    const chk = (k, label) => { f[k] = h('input', { type: 'checkbox' }); f[k].checked = !!c[k]; return h('label', { class: 'row', style: { gap: '6px' } }, f[k], label); };
    f.name = h('input', { type: 'text', value: c.name || '', placeholder: c.label || shortName(path), spellcheck: 'false', autofocus: true });
    f.baudRate = h('input', { type: 'text', inputmode: 'numeric', value: c.baudRate, list: 'baud-list', spellcheck: 'false', style: { width: '120px', flex: '0 0 auto' } });
    f.color = Hosts.colorPicker(c.color || '');
    const lp = live(path);
    const form = h('div', { class: 'form serial-form' },
      h('label', null, t('serial.port')), h('div', { class: 'row' }, h('span', { class: 'fp' }, path), h('span', { class: 'hint', style: { gridColumn: 'auto' } }, [c.label, lp && lp.vendorId ? `${lp.vendorId}:${lp.productId}` : '', lp || (pane && pane.status === 'connected') ? '' : t('serial.offline')].filter(Boolean).join(' · '))),
      h('label', null, t('host.name')), f.name,
      h('label', null, t('serial.baud')), h('div', { class: 'row' }, f.baudRate, h('datalist', { id: 'baud-list' }, ...BAUDS.map(b => h('option', { value: b }))),
        ...[9600, 115200].map(b => h('button', { type: 'button', class: 'mini', onClick: () => { f.baudRate.value = b; } }, String(b)))),
      h('label', null, t('serial.frame')), h('div', { class: 'row' },
        sel('dataBits', [['8', '8 ' + t('serial.bits')], ['7', '7 ' + t('serial.bits')], ['6', '6 ' + t('serial.bits')], ['5', '5 ' + t('serial.bits')]]),
        sel('parity', [['none', t('serial.parity.none')], ['even', t('serial.parity.even')], ['odd', t('serial.parity.odd')], ['mark', 'mark'], ['space', 'space']]),
        sel('stopBits', [['1', '1 ' + t('serial.stop')], ['1.5', '1.5 ' + t('serial.stop')], ['2', '2 ' + t('serial.stop')]])),
      h('label', null, t('serial.flow')), sel('flow', [['none', t('serial.flow.none')], ['rtscts', 'RTS/CTS'], ['xonxoff', 'XON/XOFF']]),
      h('label', null, t('serial.onOpen')), h('div', { class: 'row' }, chk('dtr', 'DTR'), chk('rts', 'RTS')),
      h('div', { class: 'hint' }, t('serial.onOpen.hint')),
      h('label', null, t('serial.eol')), h('div', { class: 'row' }, sel('eol', [['cr', 'CR  (\\r)'], ['lf', 'LF  (\\n)'], ['crlf', 'CR+LF  (\\r\\n)']]), h('label', null, t('serial.bs')), sel('bs', [['del', 'DEL  (0x7F)'], ['bs', 'BS  (0x08)']])),
      h('label', null, t('serial.display')), h('div', { class: 'row' }, chk('localEcho', t('serial.echo')), chk('addCr', t('serial.addCr'))),
      h('label', null, t('host.color')), f.color);
    const read = () => {
      const baud = Math.round(Number(String(f.baudRate.value).replace(/[\s_,]/g, '')));
      if (!(baud >= 50 && baud <= 20000000)) { UI.toast(t('serial.baud.bad'), 'warn'); f.baudRate.focus(); return null; }
      return { name: f.name.value.trim(), color: f.color.value, baudRate: baud, dataBits: +f.dataBits.value, parity: f.parity.value, stopBits: +f.stopBits.value, flow: f.flow.value,
        dtr: f.dtr.checked, rts: f.rts.checked, eol: f.eol.value, bs: f.bs.value, localEcho: f.localEcho.checked, addCr: f.addCr.checked };
    };
    const save = async () => {
      const v = read(); if (!v) return false;
      remember(path, v);
      const p = paneFor(path); if (p) await p.applySerial(v);
      Hosts.render(); return true;
    };
    const connected = pane && pane.status === 'connected';
    UI.modal({ title: t('serial.edit') + ': ' + shortName(path), body: form, width: '560px', buttons: [
      { label: t('cancel'), value: null },
      connected ? null : { label: t('serial.open'), onClick: async () => { if (!await save()) return UI.KEEP_OPEN; open(path); return true; } },
      { label: t(connected ? 'apply' : 'save'), primary: true, onClick: async () => (await save()) ? true : UI.KEEP_OPEN },
    ].filter(Boolean) });
  }

  // ---------- pane toolbar ----------
  function bar(pane) {
    const mk = (cls, content, title, onClick) => h('button', { type: 'button', class: 'sb-chip ' + cls, title, onClick: (e) => { e.stopPropagation(); onClick(e); } }, content);
    const guard = (p) => Promise.resolve(p).catch(UI.errToast);
    const connName = h('span');
    const conn = mk('conn', [h('span', { class: 'sb-dot' }), connName], '', () => { if (pane.status === 'connected') pane.disconnect(); else if (pane.status !== 'connecting') pane.reconnect(); });
    const baudTxt = h('span');
    const baud = mk('baud', [baudTxt, Icon('chevronDown', 10)], t('serial.baud'), () => {
      const r = baud.getBoundingClientRect(); const cur = pane.serial.baudRate;
      const items = BAUDS.filter(b => b >= 9600 || b === cur).map(b => ({ label: (b === cur ? '● ' : '   ') + b, onClick: () => guard(setBaud(b)) }));
      items.push('-', { label: t('serial.baud.custom'), onClick: async () => { const v = await UI.prompt(t('serial.baud'), { value: String(cur), mono: true }); const n = Math.round(Number(v)); if (v == null) return; if (!(n >= 50 && n <= 20000000)) return UI.toast(t('serial.baud.bad'), 'warn'); guard(setBaud(n)); } });
      UI.ctxmenu(r.left, r.top - 4 - Math.min(items.length, 16) * 22, items);
    });
    const setBaud = async (b) => { remember(pane.serial.path, { baudRate: b }); await pane.applySerial({ baudRate: b }); Hosts.render(); };
    const fr = mk('frame', '', t('serial.settings'), () => edit(pane.serial.path));
    const line = (k) => mk('line', k.toUpperCase(), t('serial.line.' + k), () => guard(pane.setLines({ [k]: !pane.lines[k] })));
    const dtr = line('dtr'), rts = line('rts');
    const led = (k) => h('span', { class: 'sb-led', title: t('serial.line.' + k) }, k.toUpperCase());
    const leds = { cts: led('cts'), dsr: led('dsr'), dcd: led('dcd') };
    const ledBox = h('span', { class: 'sb-leds' }, leds.cts, leds.dsr, leds.dcd);
    const brk = mk('brk', 'BRK', t('serial.break'), () => guard(pane.sendBreak()));
    const rx = h('b', { class: 'rx' }), tx = h('b', { class: 'tx' });
    const io = h('span', { class: 'sb-io', title: t('serial.io'), onClick: () => { pane.io.rx = pane.io.tx = 0; paint(); } }, 'RX ', rx, ' TX ', tx);
    const hex = mk('view hex', 'HEX', t('serial.hex'), () => pane.setView({ hex: !pane.view.hex }));
    const ts = mk('view ts', 'TIME', t('serial.ts'), () => pane.setView({ ts: !pane.view.ts }));
    const echo = mk('view echo', 'ECHO', t('serial.echo'), () => { const v = !pane.serial.localEcho; remember(pane.serial.path, { localEcho: v }); pane.applySerial({ localEcho: v }); });
    const log = mk('log', [h('span', { class: 'sb-dot' }), 'LOG'], '', () => guard(pane.toggleLog()));
    const clear = h('button', { type: 'button', class: 'icon-btn clear', title: t('serial.clear'), onClick: () => pane.clearScreen() }, Icon('trash', 12));
    const gear = h('button', { type: 'button', class: 'icon-btn', title: t('serial.settings'), onClick: () => edit(pane.serial.path) }, Icon('settings', 12));
    const el = h('div', { class: 'serial-bar' }, conn, baud, fr, h('span', { class: 'sb-sep' }), dtr, rts, ledBox, brk, h('span', { class: 'spacer' }), io, h('span', { class: 'sb-sep io-sep' }), hex, ts, echo, log, clear, gear);
    // the toolbar must never take the keyboard away from the terminal
    el.addEventListener('mousedown', (e) => { e.preventDefault(); pane.cb.onFocus && pane.cb.onFocus(pane); pane.term.focus(); });

    let queued = false, flash = null;
    const paint = () => { queued = false; rx.textContent = fmtCount(pane.io.rx); tx.textContent = fmtCount(pane.io.tx); };
    function update() {
      const c = pane.serial; const up = pane.status === 'connected';
      const state = up ? 'open' : pane.status === 'connecting' ? 'wait' : pane.waiting ? 'wait' : 'closed';
      conn.className = 'sb-chip conn ' + state; connName.textContent = shortName(c.path);
      conn.title = up ? t('serial.disconnect.hint') : pane.waiting ? t('serial.waiting') : t('serial.connect.hint');
      baudTxt.textContent = String(c.baudRate); fr.textContent = frame(c) + (c.flow === 'rtscts' ? ' RTS/CTS' : c.flow === 'xonxoff' ? ' XON/XOFF' : '');
      dtr.classList.toggle('on', up && !!pane.lines.dtr); rts.classList.toggle('on', up && !!pane.lines.rts);
      dtr.disabled = rts.disabled = brk.disabled = log.disabled = !up;
      const sig = up ? pane.lines.signals : null;
      ledBox.hidden = !sig; for (const k of Object.keys(leds)) leds[k].classList.toggle('on', !!(sig && sig[k]));
      hex.classList.toggle('on', pane.view.hex); ts.classList.toggle('on', pane.view.ts); ts.disabled = pane.view.hex; echo.classList.toggle('on', !!c.localEcho);
      log.classList.toggle('on', !!pane.logFile); log.title = pane.logFile ? t('serial.log.on', { f: pane.logFile }) : t('serial.log');
      paint();
    }
    /** Called for every chunk sent or received: repaint the counters at most once per frame. */
    function tick(received) {
      if (received) { io.classList.add('act'); clearTimeout(flash); flash = setTimeout(() => io.classList.remove('act'), 120); }
      if (!queued) { queued = true; requestAnimationFrame(paint); }
    }
    update();
    return { el, update, tick };
  }

  // ---------- hot-plug ----------
  /** A device came back: reopen its pane. The device node can need a moment (udev permissions), so retry a few times. */
  function reopen(pane, tries) {
    setTimeout(async () => {
      if (pane.status !== 'closed' || !pane.waiting || !pane.group) return;
      await pane.connect({ quiet: tries > 1 });
      if (pane.status !== 'connected' && tries > 1) reopen(pane, tries - 1);
    }, 350);
  }
  function onPorts(next) {
    const prev = ports; ports = Array.isArray(next) ? next : [];
    const added = ports.filter(p => !prev.some(x => x.path === p.path));
    for (const p of added) {
      const pane = paneFor(p.path);
      if (pane) { if (pane.status === 'closed' && pane.waiting) reopen(pane, 6); continue; }
      if (!first && !app.detached) UI.toast(t('serial.plugged', { n: `${p.label} (${p.name})` }), 'ok', 7000, [{ label: t('serial.open'), onClick: () => open(p.path) }]);
    }
    first = false;
    if (window.Hosts && Hosts.render) Hosts.render();
  }

  function init(a) {
    app = a;
    window.api.on('serial:data', ({ sessionId, data }) => { const tb = app.tabBySession(sessionId); if (tb) tb.onData(data); });
    window.api.on('serial:closed', ({ sessionId, reason, lost }) => { const tb = app.tabBySession(sessionId); if (tb) tb.onClosed(reason, lost); });
    window.api.on('serial:state', (st) => { const tb = app.tabBySession(st.sessionId); if (tb) tb.serialState(st); });
    window.api.on('serial:ports', onPorts);
    window.api.serial.list().then(onPorts).catch((e) => console.warn('serial list failed', e));
  }

  return { init, open, edit, bar, renderGroup, config, describe, frame, shortName, parseQuick, openByPath, get ports() { return ports; } };
})();
