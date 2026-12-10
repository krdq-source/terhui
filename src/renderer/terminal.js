'use strict';
// Terminal tab: xterm.js instance bound to one SSH session.
window.TerminalTab = (() => {
  // Terminal background becomes translucent when a wallpaper is set (or opacity < 1) so the image shows through.
  const needsTransparency = (s) => !!s.bgImage || (s.termOpacity != null && s.termOpacity < 1);
  const themeFor = (s) => {
    const base = Themes.get(s.theme);
    if (!needsTransparency(s)) return { ...base };
    const alpha = s.bgImage ? Math.max(0, Math.min(1, s.termOpacity == null ? 0.85 : s.termOpacity)) : Math.max(0, Math.min(1, s.termOpacity));
    return { ...base, background: Themes.withAlpha(base.background, alpha) };
  };

  let seq = 1;

  // The WebGL renderer keeps glyphs in a texture atlas that terminals with the same font share. When one terminal
  // clears it (font reload) or the GPU drops the texture while the window is minimised/occluded, the others keep
  // drawing with stale glyph coordinates: garbage instead of text until something forces a full redraw (a
  // selection did). So every terminal rebuilds its glyphs whenever a tab is shown or the window comes back.
  const all = new Set();
  let redrawQueued = false;
  function redrawAll() {
    if (redrawQueued) return;
    redrawQueued = true;
    requestAnimationFrame(() => { redrawQueued = false; for (const tb of all) tb.redraw(); });
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) redrawAll(); });
  window.addEventListener('focus', redrawAll);

  // Whatever font the user picked, the bundled symbols font and an emoji font are appended so Nerd Font
  // icons and emoji render even when the chosen font has no glyph for them.
  const FALLBACK = ['"Symbols Nerd Font Mono"', '"Noto Color Emoji"', '"Apple Color Emoji"', '"Segoe UI Emoji"', 'monospace'];
  function fontStack(family) {
    const want = String(family || '').trim();
    const have = want.toLowerCase();
    const extra = FALLBACK.filter(f => !have.includes(f.replace(/"/g, '').toLowerCase()));
    return want ? (want.replace(/,\s*$/, '') + ', ' + extra.join(', ')) : extra.join(', ');
  }
  window.fontStack = fontStack;

  // The icon font is loaded from the app's own files. A terminal built before it arrives would keep drawing the
  // fallback glyphs from its cached glyph atlas (visible until something forces a redraw, e.g. a selection), so
  // the load is started right away and every terminal redraws itself once it is in.
  const fontsReady = (async () => {
    try {
      const px = '16px "Symbols Nerd Font Mono"';
      await Promise.all([document.fonts.load(px), document.fonts.load('bold ' + px)]);
      await document.fonts.ready;
    } catch (_) { /* fall back to whatever the system provides */ }
  })();
  window.fontsReady = fontsReady;

  class TerminalTab {
    /**
     * @param {object} o { hostId, entry (public view or adhoc entry), settings, container, callbacks:{onTitle,onStatus,onCwd,onClosed} }
     */
    constructor(o) {
      this.id = 'tab' + (seq++);
      this.hostId = o.hostId || null;
      this.profile = o.profile || null;   // local shell profile → pty transport instead of ssh
      this.local = !!o.profile;
      this.serial = o.serial ? { ...o.serial } : null;   // serial port settings → serial transport (see serial.js)
      this.entry = o.entry;                 // { name, host, port, username, ... }
      this.settings = o.settings;
      this.cb = o.callbacks || {};
      this.sessionId = null;
      this.status = 'idle';
      this.cwd = null; this.remoteHome = null;
      this.title = o.entry.name || `${o.entry.username || ''}@${o.entry.host}`;
      this.wrap = UI.h('div', { class: 'term-wrap' });
      this.wrap.style.setProperty('--term-pad', (o.settings.termPadding == null ? 10 : o.settings.termPadding) + 'px');
      if (o.container) o.container.append(this.wrap);
      this.group = null;
      this._buildTerm();
      if (this.serial) {
        this.io = { rx: 0, tx: 0 }; this.view = { hex: false, ts: false };
        this.lines = { dtr: this.serial.dtr !== false, rts: this.serial.rts !== false, signals: null };
        this.logFile = null; this.waiting = false;   // waiting = the device was unplugged, reopen when it is back
        this._hex = { row: [], off: 0 }; this._bol = true;
        this.bar = Serial.bar(this);   // TabGroup puts it under the terminal
      }
      all.add(this);
      fontsReady.then(() => this.refreshFont());
    }

    _buildTerm() {
      // Ctrl/Cmd+click opens a link straight away; a plain click is left for selecting text
      const openLink = (ev, uri) => {
        if (!(ev && (ev.ctrlKey || ev.metaKey))) return;
        if (ev.preventDefault) ev.preventDefault();
        if (/^https?:\/\//i.test(uri)) window.api.shell.openExternal(uri);
      };
      const s = this.settings;
      const term = new Terminal({
        allowProposedApi: true,
        fontFamily: fontStack(s.fontFamily), fontSize: s.fontSize, lineHeight: s.lineHeight || 1.1,
        theme: themeFor(s),
        scrollback: s.scrollback || 10000,
        cursorStyle: s.cursorStyle || 'block', cursorBlink: !!s.cursorBlink,
        allowTransparency: needsTransparency(s), macOptionIsMeta: true, drawBoldTextInBrightColors: true, minimumContrastRatio: 1,
        rightClickSelectsWord: false, convertEol: !!(this.serial && this.serial.addCr), scrollOnUserInput: true,
        windowOptions: { getWinSizePixels: true, getCellSizePixels: true, getWinSizeChars: true },
        // OSC 8 hyperlinks (Claude Code, ls --hyperlink, gcc…): without this xterm falls back to a window.confirm() prompt
        linkHandler: { activate: (ev, uri) => openLink(ev, uri), allowNonHttpProtocols: false },
        // "*" so every printable Unicode scalar goes straight through; wide/emoji handled by unicode11
      });
      this.term = term;
      this._paintBg();
      this.fit = new FitAddon.FitAddon(); term.loadAddon(this.fit);
      this.search = new SearchAddon.SearchAddon(); term.loadAddon(this.search);
      this.serializer = new SerializeAddon.SerializeAddon(); term.loadAddon(this.serializer);
      this.unicode = new Unicode11Addon.Unicode11Addon(); term.loadAddon(this.unicode); term.unicode.activeVersion = '11';
      term.loadAddon(new WebLinksAddon.WebLinksAddon((ev, uri) => openLink(ev, uri)));
      term.open(this.wrap);
      this._loadRenderer();
      // OSC 7 (cwd) and title tracking → file panel "follow terminal"
      term.parser.registerOscHandler(7, (data) => {
        try {
          const u = new URL(data); if (u.protocol !== 'file:') return true;
          let p = decodeURIComponent(u.pathname);
          if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1).replace(/\//g, '\\');   // Windows shells report /C:/Users/x
          this._setCwd(p);
        } catch (_) {}
        return true;
      });
      term.onTitleChange((title) => {
        // Common default prompts set the title to "user@host: /path" or "user@host:~/path"
        const m = title.match(/^[^\s:@]+@[^\s:]+:\s*(.+)$/);
        if (m) { let p = m[1].trim(); if (p === '~' || p.startsWith('~/')) { if (this.remoteHome) p = this.remoteHome + p.slice(1); else return; } if (p.startsWith('/')) this._setCwd(p); }
        this._claudeTitle(title);
        this.cb.onTitle && this.cb.onTitle(this, this.label);
      });
      term.onData((d) => { if (this.sessionId && this.status === 'connected') this._send( d); else if (this.status === 'closed' && d === '\r') this.reconnect(); });
      term.onBinary((d) => { if (this.sessionId) this._send( d); });
      term.onResize(({ cols, rows }) => { if (this.sessionId) this._resize(cols, rows); this.cb.onResize && this.cb.onResize(this, cols, rows); });
      term.onSelectionChange(() => { if (this.settings.copyOnSelect && term.hasSelection()) window.api.clipboard.write(term.getSelection()); });
      term.attachCustomKeyEventHandler((e) => this._keyHandler(e));
      this.wrap.addEventListener('contextmenu', (e) => { e.preventDefault(); if (this.settings.rightClickPaste) this.paste(); });
      this.wrap.addEventListener('mouseup', (e) => { if (e.button === 1) { e.preventDefault(); this.paste(); } });
      this.wrap.addEventListener('wheel', (e) => { if (e.ctrlKey) { e.preventDefault(); this.cb.onZoom && this.cb.onZoom(e.deltaY < 0 ? 1 : -1); } }, { passive: false });
      this.wrap.addEventListener('mousedown', () => this.cb.onFocus && this.cb.onFocus(this));
      this.wrap.addEventListener('focusin', () => this.cb.onFocus && this.cb.onFocus(this));
      this._ro = new ResizeObserver(() => this.fitNow());
      this._ro.observe(this.wrap);
    }

    _loadRenderer() {
      if (this.settings.renderer !== 'webgl') return;
      try {
        const gl = new WebglAddon.WebglAddon();
        gl.onContextLoss(() => { try { gl.dispose(); } catch (_) {} this.webgl = null; redrawAll(); });
        this.term.loadAddon(gl); this.webgl = gl;
      } catch (err) { console.warn('webgl renderer unavailable, using DOM renderer', err); this.webgl = null; }
    }

    // Claude Code titles the terminal "<status glyph> <chat name>" (OSC 0): ✳ idle, a spinner glyph while it works,
    // "Claude Code" before the chat has a name, and an empty title when it exits. The tab then shows the chat name.
    _claudeTitle(title) {
      const m = /^(\S)\s+(.+)$/u.exec(title || '');
      const known = m && (this.claude || m[1] === '\u2733' || m[2] === 'Claude Code') && !/[\p{L}\p{N}]/u.test(m[1]);
      const next = known ? { name: m[2].trim(), busy: m[1] !== '\u2733' } : title === 'Claude Code' ? { name: title, busy: false } : null;
      if (JSON.stringify(next) === JSON.stringify(this.claude)) return;
      this.claude = next;
    }
    get label() { return this.claude ? this.claude.name : this.title; }

    _keyHandler(e) {
      if (e.type !== 'keydown') return true;
      // Shift+Enter = newline in Claude Code's prompt (it reads ESC CR as Alt+Enter); xterm.js has no kitty keyboard protocol
      if (this.claude && e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) { if (this.sessionId) this._send('\x1b\r'); e.preventDefault(); return false; }
      const ctrlShift = (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey;
      if (ctrlShift && (e.code === 'KeyC')) { if (this.term.hasSelection()) { this.copy(); e.preventDefault(); return false; } return true; }
      if (ctrlShift && (e.code === 'KeyV')) { this.paste(); e.preventDefault(); return false; }
      if (ctrlShift && e.code === 'Insert') { this.paste(); return false; }
      if (e.ctrlKey && e.code === 'Insert') { this.copy(); return false; }
      if (e.shiftKey && e.code === 'Insert') { this.paste(); return false; }
      // let the app handle global shortcuts
      if ((e.ctrlKey || e.metaKey) && (ctrlShift || ['KeyP', 'Tab', 'PageUp', 'PageDown', 'Equal', 'Minus', 'Digit0', 'Digit5', 'Digit6'].includes(e.code))) return false;
      if (e.altKey && /^Digit[1-9]$/.test(e.code)) return false;
      if (e.code === 'KeyW' && !e.shiftKey && !e.altKey && (e.metaKey || (e.ctrlKey && this.settings.ctrlWClosesTab))) return false;   // close pane shortcut
      if (e.altKey && e.shiftKey && (e.code === 'Equal' || e.code === 'Minus')) return false;
      if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && /^Arrow/.test(e.code) && !navigator.platform.startsWith('Mac')) return false;
      if (e.metaKey && e.code === 'KeyD' && !e.altKey) return false;   // Cmd+D / Cmd+Shift+D split (macOS)
      return true;
    }

    copy() { if (this.term.hasSelection()) { window.api.clipboard.write(this.term.getSelection()); this.term.clearSelection(); } }
    async paste() {
      const text = await window.api.clipboard.read();
      if (text) this.term.paste(text);
    }

    /** Re-render with the current font (after a web font finished loading the glyph atlas is stale). */
    refreshFont() {
      try {
        const f = this.term.options.fontFamily;
        this.term.options.fontFamily = f + ' ';   // a real change makes xterm re-measure the character size
        this.term.options.fontFamily = f;
      } catch (_) {}
      this.fitNow();
      redrawAll();   // the atlas is shared, so the other terminals have to rebuild their glyphs too
    }
    /** Throw away the cached glyphs and repaint every row. */
    redraw() {
      try { if (this.webgl) this.webgl.clearTextureAtlas(); else if (this.term.clearTextureAtlas) this.term.clearTextureAtlas(); } catch (_) {}
      try { this.term.refresh(0, this.term.rows - 1); } catch (_) {}
    }
    fitNow() {
      if (this.wrap.hidden || !this.wrap.isConnected || this.wrap.offsetWidth === 0) return;
      try { this.fit.fit(); } catch (_) {}
    }

    show() { this.wrap.hidden = false; redrawAll(); requestAnimationFrame(() => { this.fitNow(); this.term.focus(); }); }
    hide() { this.wrap.hidden = true; }
    focus() { this.term.focus(); }

    applySettings(s) {
      this.settings = s;
      const t = this.term;
      t.options.fontFamily = fontStack(s.fontFamily); t.options.fontSize = s.fontSize; t.options.lineHeight = s.lineHeight || 1.1;
      if (t.options.allowTransparency !== needsTransparency(s)) t.options.allowTransparency = needsTransparency(s);
      t.options.theme = themeFor(s); this._paintBg(); t.options.scrollback = s.scrollback; t.options.cursorStyle = s.cursorStyle; t.options.cursorBlink = !!s.cursorBlink;
      this.wrap.style.setProperty('--term-pad', (s.termPadding == null ? 10 : s.termPadding) + 'px');
      if ((s.renderer === 'webgl') !== !!this.webgl) { if (this.webgl) { this.webgl.dispose(); this.webgl = null; } else this._loadRenderer(); }
      this.fitNow();
    }

    // xterm 6 paints the theme background only inside the padding (on .xterm-scrollable-element) and leaves its
    // .xterm-viewport black, so the padding showed as a black frame. The background now lives on .xterm itself.
    _paintBg() { this.wrap.style.setProperty('--term-bg', this.term.options.theme.background || '#000'); }

    _setStatus(st, detail) { this.status = st; this.cb.onStatus && this.cb.onStatus(this, st, detail); }
    _setCwd(p) { if (p !== this.cwd) { this.cwd = p; this.cb.onCwd && this.cb.onCwd(this, p); } }

    async connect(o) {
      if (this.serial) return this._connectSerial(o);
      this.fitNow();
      this._setStatus('connecting');
      if (!this.local) this.term.writeln(`\x1b[90m${t('ssh.connecting', { h: `${this.entry.username ? this.entry.username + '@' : ''}${this.entry.host}:${this.entry.port || 22}` })}\x1b[0m`);
      try {
        if (this.local) {
          const r = await window.api.pty.spawn({ profile: this.profile, cols: this.term.cols, rows: this.term.rows });
          this.sessionId = r.sessionId; this.remoteHome = r.home;
          this._setStatus('connected');
          // local shells get their integration through the environment (see local-shell.js), nothing is typed
          this.term.focus();
          return;
        }
        const r = await window.api.ssh.connect({ hostId: this.hostId, entry: this.hostId ? undefined : this.entry, cols: this.term.cols, rows: this.term.rows });
        this.sessionId = r.sessionId;
        this.entry = { ...this.entry, username: r.username };
        this._setStatus('connected');
        this._startIntegration();
        this.term.focus();
        window.api.ssh.exec(this.sessionId, 'printf %s "$HOME"').then(x => { if (x && x.stdout) this.remoteHome = x.stdout.trim(); }).catch(() => {});
      } catch (err) {
        const msg = (err.message || String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
        this.term.writeln(`\x1b[31m${t('ssh.error', { m: msg })}\x1b[0m`);
        this.term.writeln(`\x1b[90m${t('ssh.reconnect')}\x1b[0m`);
        this._setStatus('closed', msg);
      }
    }

    // ---- shell integration ----
    // One bootstrap line is typed into the remote shell right after the prompt appears. It makes bash/zsh
    // append history after every command (live history palette) and print the cwd via OSC 7 after every
    // prompt (file panel "follow terminal"). Its echo is cut out of the output stream so nothing shows.
    _startIntegration() {
      if (this.settings.shellIntegration === false || !this.sessionId) return;
      const tag = 'terhui-si';
      const dir = String(this.entry.startDir || '').trim();
      const cd = dir ? ` cd '${dir.replace(/'/g, "'\\''")}';` : '';
      const osc7 = 'printf "\\033]7;file://%s%s\\007" "$HOSTNAME" "$PWD"';
      const line = ` [ -n "$BASH" ] && { PROMPT_COMMAND='history -a;${osc7}'"\${PROMPT_COMMAND:+;$PROMPT_COMMAND}"; case "$(HISTTIMEFORMAT= history 1)" in *${tag}*) history -d $HISTCMD;; esac; }; [ -n "$ZSH_VERSION" ] && { setopt INC_APPEND_HISTORY; precmd(){ ${osc7.replace('$HOSTNAME', '$HOST')}; }; };${cd} #${tag}`;
      this.si = { phase: 'wait', line, tagBytes: new TextEncoder().encode(tag), buf: [], bufLen: 0, timer: setTimeout(() => this._siSend(), 8000), quiet: null };
    }
    _siSend() {
      const si = this.si; if (!si || si.phase !== 'wait') return;
      clearTimeout(si.timer); si.phase = 'filter';
      this._send( si.line + '\r');
      si.timer = setTimeout(() => this._siFlush(), 4000);
    }
    _siFlush() { const si = this.si; if (!si) return; clearTimeout(si.timer); this.si = null; for (const c of si.buf) this.term.write(c); }
    static _concat(chunks, len) { const out = new Uint8Array(len); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; } return out; }
    static _indexOf(hay, needle, from = 0) {
      outer: for (let i = from; i <= hay.length - needle.length; i++) { for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer; return i; }
      return -1;
    }

    onData(data) {
      if (this.serial) return this._serialIn(data);
      const si = this.si;
      if (!si) return this.term.write(data);
      if (si.phase === 'wait') {
        this.term.write(data);
        // The prompt is most likely on screen when output ends with a prompt-like symbol and a space.
        const tail = new TextDecoder().decode(data.subarray(Math.max(0, data.length - 96))).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
        // send only once a prompt-like tail has been quiet for 400 ms: slow logins (Check Point Gaia, MOTD scripts)
        // otherwise get the bootstrap typed ahead of the prompt and its echo cannot be hidden
        clearTimeout(si.quiet);
        if (/[$#%>❯»→›]\s$/.test(tail)) si.quiet = setTimeout(() => this._siSend(), 400);
        return;
      }
      si.buf.push(data); si.bufLen += data.length;
      const all = TerminalTab._concat(si.buf, si.bufLen);
      const idx = TerminalTab._indexOf(all, si.tagBytes);
      const nl = idx < 0 ? -1 : all.indexOf(0x0a, idx);
      if (nl < 0) { si.buf = [all]; if (si.bufLen > 65536) this._siFlush(); return; }
      let start = all.lastIndexOf(0x0a, idx); start = start < 0 ? 0 : start + 1;   // beginning of the prompt line that echoed us
      clearTimeout(si.timer); this.si = null;
      if (start > 0) this.term.write(all.subarray(0, start));
      if (nl + 1 < all.length) this.term.write(all.subarray(nl + 1));
    }

    /** Shell-side path → path for the local file backend (identity except WSL). */
    toFsPath(p) { return (this.local && this.profile.wsl && p) ? WslPath.toWindows(this.profile.wsl, p) : p; }
    /** Local file backend path → shell-side path (null if the WSL distro cannot see it). */
    toShellPath(p) { return (this.local && this.profile.wsl) ? WslPath.toLinux(this.profile.wsl, p) : p; }
    /** Where the file browser should start for this pane. */
    fsHome() { if (this.local && this.profile.wsl) return this.toFsPath(this.cwd) || WslPath.rootOf(this.profile.wsl); return this.cwd || this.remoteHome || null; }
    _send(data) { if (this.serial) return this._serialOut(data); if (this.local) window.api.pty.write(this.sessionId, data); else window.api.ssh.write(this.sessionId, data); }
    _resize(cols, rows) { if (this.serial) return; if (this.local) window.api.pty.resize(this.sessionId, cols, rows); else window.api.ssh.resize(this.sessionId, cols, rows); }

    onClosed(reason, lost) {
      if (this.serial) return this._serialClosed(reason, lost);
      this.sessionId = null;
      this.term.writeln(`\r\n\x1b[33m${t(this.local ? 'local.exited' : 'ssh.closed')}\x1b[0m \x1b[90m(${reason || ''})\x1b[0m`);
      this.term.writeln(`\x1b[90m${t('ssh.reconnect')}\x1b[0m`);
      this._setStatus('closed', reason);
      this.cb.onClosed && this.cb.onClosed(this);
    }

    async reconnect() { if (this.status === 'connected' || this.status === 'connecting') return; if (!this.serial) this.term.reset(); await this.connect(); }   // a serial pane keeps its log across reconnects

    // ---- serial transport ----
    /** A dim marker line between the device's own output ("── ttyUSB0 opened ──"). */
    _note(text, sgr = '90') {
      this._hex.row = []; this._bol = true;
      const nl = this.term.buffer.active.cursorX > 0 ? '\r\n' : '';
      this.term.write(`${nl}\x1b[${sgr}m── ${text} ──\x1b[0m\r\n`);
    }
    async _connectSerial({ quiet } = {}) {
      this.fitNow();
      this._setStatus('connecting'); this.bar.update();
      try {
        const r = await window.api.serial.open(this.serial);
        this.sessionId = r.sessionId; this.waiting = false;
        this.serialState(r);
        this._note(t('serial.opened', { p: Serial.describe(this.serial) }), '32');
        this._setStatus('connected');
        if (!quiet) this.term.focus();
      } catch (err) {
        const msg = (err.message || String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
        if (!quiet) { this._note(msg, '31'); this.term.writeln(`\x1b[90m${t('ssh.reconnect')}\x1b[0m`); }
        this._setStatus('closed', msg);
      }
      this.bar.update();
    }
    /** State pushed by main: effective settings, DTR/RTS, CTS/DSR/DCD, capture file. */
    serialState(st) {
      if (!st) return;
      if (st.cfg) for (const k of ['baudRate', 'dataBits', 'parity', 'stopBits', 'flow', 'dtr', 'rts']) this.serial[k] = st.cfg[k];
      this.lines = { dtr: !!st.dtr, rts: !!st.rts, signals: st.signals || null };
      this.logFile = st.logFile || null;
      this.bar.update();
    }
    _serialClosed(reason, lost) {
      this.sessionId = null; this.logFile = null; this.waiting = !!lost;
      this._note(lost ? t('serial.lost', { p: this.entry.host }) : t('serial.closedNote', { p: this.entry.host }), lost ? '33' : '90');
      this._setStatus('closed', reason);
      this.cb.onClosed && this.cb.onClosed(this);
      this.bar.update();
    }
    /** Close the port but keep the pane (frees the port for a flasher); Enter or the toolbar opens it again. */
    disconnect() { this.waiting = false; if (this.sessionId) window.api.serial.close(this.sessionId); }
    _serialOut(d) {
      const c = this.serial; let out = d;
      if (c.bs === 'bs') out = out.replace(/\x7f/g, '\b');
      if (c.eol === 'lf') out = out.replace(/\r/g, '\n'); else if (c.eol === 'crlf') out = out.replace(/\r/g, '\r\n');
      if (c.localEcho && !this.view.hex) this.term.write(d.replace(/\r/g, '\r\n').replace(/\x7f/g, '\b \b'));
      this.io.tx += out.length;
      window.api.serial.write(this.sessionId, out);
      this.bar.tick(false);
    }
    _serialIn(data) {
      this.io.rx += data.length; this.bar.tick(true);
      if (this.view.hex) return this._hexIn(data);
      if (this.view.ts) return this._tsIn(data);
      this.term.write(data);
    }
    /** Hex dump view: offset, bytes, ASCII. The unfinished last row is redrawn in place as bytes arrive. */
    _hexIn(data) {
      const hx = this._hex; const per = this.term.cols >= 78 ? 16 : this.term.cols >= 45 ? 8 : 4;
      const line = () => {
        let hex = '';
        for (let i = 0; i < per; i++) { hex += (i < hx.row.length ? hx.row[i].toString(16).padStart(2, '0') : '  ') + ' '; if (i === 7 && per > 8) hex += ' '; }
        const asc = hx.row.map(c => (c >= 32 && c < 127 ? String.fromCharCode(c) : '.')).join('');
        return `\x1b[90m${hx.off.toString(16).padStart(8, '0')}\x1b[0m  ${hex} \x1b[90m|\x1b[0m${asc}\x1b[90m|\x1b[0m`;
      };
      let out = '';
      for (const byte of data) {
        hx.row.push(byte);
        if (hx.row.length >= per) { out += '\r\x1b[2K' + line() + '\r\n'; hx.off += hx.row.length; hx.row = []; }
      }
      if (hx.row.length) out += '\r\x1b[2K' + line();
      this.term.write(out);
    }
    /** Text view with the time of arrival in front of every line. */
    _tsIn(data) {
      let i = 0;
      while (i < data.length) {
        if (this._bol) { const d = new Date(); const p = (n, w = 2) => String(n).padStart(w, '0'); this.term.write(`\x1b[90m${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}\x1b[0m `); this._bol = false; }
        const j = data.indexOf(10, i);
        if (j < 0) { this.term.write(data.subarray(i)); break; }
        this.term.write(data.subarray(i, j + 1)); this._bol = true; i = j + 1;
      }
    }
    setView(patch) {
      const was = this.view.hex;
      Object.assign(this.view, patch);
      if (was !== this.view.hex) { if (this._hex.row.length || this.term.buffer.active.cursorX > 0) this.term.write('\r\n'); this._hex.row = []; this._bol = true; }
      this.bar.update();
    }
    clearScreen() { this.term.reset(); this._hex = { row: [], off: 0 }; this._bol = true; this.term.focus(); }
    /** Change settings (from the dialog or the toolbar). Port parameters are applied to the open port at once. */
    async applySerial(patch) {
      const before = Serial.describe(this.serial); const name = this.serial.name;
      const linePatch = {}; for (const k of ['baudRate', 'dataBits', 'parity', 'stopBits', 'flow']) if (patch[k] !== undefined && patch[k] !== this.serial[k]) linePatch[k] = patch[k];
      Object.assign(this.serial, patch);
      this.term.options.convertEol = !!this.serial.addCr;
      if (this.sessionId && this.status === 'connected' && Object.keys(linePatch).length) {
        try { this.serialState(await window.api.serial.update(this.sessionId, linePatch)); if (Serial.describe(this.serial) !== before) this._note(Serial.describe(this.serial)); }
        catch (err) { UI.errToast(err); try { this.serialState(await window.api.serial.state(this.sessionId)); } catch (_) {} }
      }
      if (this.serial.name !== name) { this.title = this.serial.name || this.entry.host; this.entry = { ...this.entry, name: this.title }; if (this.group) this.group.layout(); }
      this.bar.update();
      this.cb.onStatus && this.cb.onStatus(this, this.status);
    }
    async setLines(patch) { if (this.sessionId) this.serialState(await window.api.serial.set(this.sessionId, patch)); }
    async sendBreak() { if (!this.sessionId) return; await window.api.serial.sendBreak(this.sessionId, 300); this._note('BREAK'); }
    async toggleLog() { if (this.sessionId) this.serialState(await window.api.serial.log(this.sessionId, !this.logFile)); }

    /** Send a `cd` to the interactive shell. */
    cd(path) {
      if (!this.sessionId) return;
      const q = "'" + String(path).replace(/'/g, "'\\''") + "'";
      this._send( `\x15cd ${q}\n`); // ^U clears any half-typed command first
      this._setCwd(path);
      this.term.focus();
    }

    /** Put text on the shell's command line (replacing any half-typed input); run=true also presses Enter. */
    insert(text, run) {
      if (!this.sessionId) return;
      this._send( '\x15');
      this.term.paste(text.replace(/\r?\n$/, ''));
      if (run) this._send( '\r');
      this.term.focus();
    }

    /** Everything needed to re-create this pane in another window (the session itself stays in main). */
    toPayload() { return { sessionId: this.sessionId, hostId: this.hostId, entry: this.entry, profile: this.profile, serial: this.serial, io: this.io, view: this.view, waiting: this.waiting, title: this.title, claude: this.claude, cwd: this.cwd, remoteHome: this.remoteHome, status: this.status, buffer: this.serialize() }; }
    serialize() { try { return this.serializer.serialize({ scrollback: 5000 }); } catch (_) { return ''; } }
    /** Take over a live session that was created by another window. */
    adopt(p) {
      this.sessionId = p.sessionId || null; this.cwd = p.cwd || null; this.remoteHome = p.remoteHome || null;
      if (p.buffer) this.term.write(p.buffer);
      this._setStatus(p.status === 'connected' && p.sessionId ? 'connected' : 'closed');
      if (this.status === 'connected') requestAnimationFrame(() => { this.fitNow(); this._resize(this.term.cols, this.term.rows); });
      if (this.serial) {
        if (p.io) this.io = { ...p.io }; if (p.view) this.view = { ...p.view }; this.waiting = !!p.waiting;
        this.bar.update();
        if (this.sessionId) window.api.serial.state(this.sessionId).then(st => this.serialState(st)).catch(() => {});
      }
    }
    /** Drop the terminal widget but keep the session alive (it moves to another window). */
    release() { all.delete(this); this._ro.disconnect(); try { this.term.dispose(); } catch (_) {} this.wrap.remove(); if (this.bar) this.bar.el.remove(); this.sessionId = null; }

    async close() {
      if (this.sessionId) { try { await (this.serial ? window.api.serial.close(this.sessionId) : this.local ? window.api.pty.close(this.sessionId) : window.api.ssh.close(this.sessionId)); } catch (_) {} }
      all.delete(this); this._ro.disconnect();
      try { this.term.dispose(); } catch (_) {}
      this.wrap.remove(); if (this.bar) this.bar.el.remove();
    }
  }
  TerminalTab.redrawAll = redrawAll;
  return TerminalTab;
})();
