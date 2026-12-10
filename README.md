# terhui

SSH-only terminal emulator with an encrypted credential vault, a built-in SFTP/FTP file manager
and a remote directory index for instant `cd`. Built on Electron, [xterm.js](https://xtermjs.org),
[ssh2](https://github.com/mscdex/ssh2) and [basic-ftp](https://github.com/patrickjuchli/basic-ftp).

```
npm install        # deps; postinstall rebuilds node-pty / cpu-features for Electron
npm start          # run
npm test           # backend tests under Electron's Node (in-process SSH server)
npm run dist:linux # AppImage + deb   (dist:win → Setup installer + portable exe, dist:mac → dmg), local only
```

## Releases and updates

Installed copies check [the releases of this repo](https://github.com/krdq-source/terhui/releases) on start and every
4 hours (Settings → General → Updates). The Windows installer, AppImage and deb download the update in the background
and install it on "Restart and update" or on the next quit; the deb asks for the admin password (pkexec). The portable
exe and the unsigned macOS app only show that a new version exists and link to its release page.

Releases are built by GitHub Actions (`.github/workflows/release.yml`):

1. Bump `version` in package.json and commit.
2. `git tag v<version> && git push origin main v<version>`.

The workflow creates the draft release `v<version>`, builds Linux (AppImage, deb), Windows (installer, portable) and
macOS (dmg, arm64) on their own runners, uploads everything including `latest*.yml` and `*.blockmap` (the updater needs
them), then publishes the release with the commit subjects since the previous tag as notes. Clients never see a
half-uploaded draft; if a build fails the draft stays unpublished and the workflow can be re-run.

By hand, the same steps are `npm run release:linux` / `release:win` / `release:mac` on each OS and then
`npm run release:publish [notes.md]`; the scripts take a token from `GH_TOKEN` or `gh auth token` (Contents read & write).
To try an update without publishing, serve a `dist` folder over HTTP and start a packaged build with
`TERHUI_UPDATE_URL=http://host:port/` (it then reads `latest*.yml` from there).

## Features

**Terminal**
- xterm.js with WebGL renderer (DOM fallback), 24-bit colour, Unicode 11 wide chars / emoji, 10k+ scrollback.
- Tabs, search (Ctrl+Shift+F), clickable URLs, copy/paste (Ctrl+Shift+C / Ctrl+Shift+V, middle/right click).
- Reconnect on `Enter` after a dropped session, `Ctrl+Scroll` / `Ctrl +`/`-` zoom.
- Split panes inside a tab: `Ctrl+Shift+5` right, `Ctrl+Shift+6` down, `Ctrl+Shift+D` auto (macOS: `Cmd+D` right, `Cmd+Shift+D` down),
  `Ctrl/Cmd+Shift+arrows` move focus between panes (`Alt+arrows` too on Windows/Linux), `Ctrl+Shift+Enter` maximise/restore, `Ctrl+Shift+W` closes the pane. Mouse: split/maximise/close buttons in the
  pane header, drag a pane by its header onto the edge of another pane to re-dock it or onto a tab bar to make it a tab,
  drag a tab onto the edge of a pane to dock that whole tab beside it, drag tabs to reorder, drag dividers to resize. Each pane is its own SSH session.
- Tear-off windows: drag a tab out of the window (or "Move to new window" in its menu) to open it in a separate
  terminal-only window, e.g. on another monitor; splits and scrollback come along, the session is not interrupted.
  Tabs and panes move between windows by dragging them (JetBrains style): a chip follows the cursor across the
  screen, the target window shows where it will land, and dropping it on a tab bar inserts it at that position,
  on the edge of a pane docks it beside that pane, outside every window opens a new one. `Esc` cancels.
  The tab menu lists the other windows too ("Move to window …", "Move back to main window").
  Closing a torn-off window closes its sessions.
- Nerd Font icons (powerline arrows, git/folder glyphs in prompts like Starship or oh-my-posh) work out of the box:
  a symbols-only Nerd Font ships with the app and is appended to every font stack. On first start it is also copied
  into the user's font directory once (`%LOCALAPPDATA%\Microsoft\Windows\Fonts`, `~/Library/Fonts`, `~/.local/share/fonts`),
  so the icons are available to other programs too. Emoji use the system emoji font.
- Appearance: 12 built-in colour schemes, import of xterm / Windows Terminal JSON schemes,
  wallpaper (any image) with dim/blur/fit, terminal opacity, padding, font, cursor; the UI is tinted from the scheme.
- Window: OS frame with Window Controls Overlay (tabs live in the title bar, native caption buttons, Win11 snap layouts and
  rounded corners; `hiddenInset` on macOS), caption colours follow the theme, optional Mica/Acrylic backdrop on Windows 11.
  Settings → General → Window frame switches back to a plain native title bar.

**Local terminals**
- Section "Local" in the sidebar: auto-detected shells (Windows: PowerShell 7, Windows PowerShell, cmd, every WSL distro,
  Git Bash; macOS/Linux: login shell, zsh, bash, fish), editable profiles (command, args, start dir, colour). node-pty
  (ConPTY on Windows). Local tabs get the same splits, history palette (bash/zsh/fish/PSReadLine files), directory index and
  file panel; the context menu of a WSL profile can restart the distro (`wsl --terminate`) or shut WSL down, open tabs reconnect.
  Shell integration for local shells is injected through the environment (PROMPT_COMMAND for bash,
  WSLENV for WSL, a private ZDOTDIR for zsh), so nothing is typed into the shell. WSL tabs browse the distro's own file
  system through `\\wsl.localhost\<Distro>\` with paths mapped both ways (`/mnt/c` ↔ `C:\`).

**Serial ports**
- Section "Serial" in the sidebar: every port that is plugged in (USB-UART adapters, dev boards, console cables) with its
  product name, updated live on plug/unplug; double-click opens it. Settings are remembered per port, so ports used
  before stay in the list (dimmed) while unplugged. `+` on the section header opens a port by path, and quick connect
  accepts `COM3`, `/dev/ttyUSB0 9600`.
- A toolbar under the pane: open/close the port without closing the pane (frees it for a flasher), baud rate (switched
  live), frame, DTR/RTS toggles, CTS/DSR/DCD indicators, BREAK, RX/TX counters, hex dump view, per-line timestamps,
  local echo, capture to a file. Port settings (data bits, parity, stop bits, flow control, what Enter and Backspace
  send, DTR/RTS state on open) are in the gear dialog.
- When the device is unplugged the pane keeps its output and reopens the port by itself once the device is back.
  Linux lists ports from sysfs (no phantom `ttyS*`), and a permission error names the group to join.

**Credential vault**
- `vault.json` in the user-data dir, AES-256-GCM, key from master password via scrypt (N=2^15).
- Per host: name, group, colour, host/port, user, password **or** private key (pasted or file) + passphrase **or** ssh-agent,
  start dir, index root, notes. FTP hosts (plain / explicit TLS / implicit TLS) live in the same list.
- Import `~/.ssh/config` (Settings → Security), export/import JSON, change master password, auto-lock timer, quick connect `user@host:port`,
  Recent list in the sidebar (saved hosts, ad-hoc targets with "save as host", local shells).
- Quick unlock (KeePassXC-style): after one password unlock the vault key is stored encrypted by the OS (Keychain / DPAPI)
  and released after Touch ID (macOS) or Windows Hello (Windows); the master password always works as a fallback and is
  required after it is changed. Not offered on Linux. Enabled in Settings → Security.
- "Clear cached data…" in a host's context menu forgets its directory index, app-side history/pins and the remembered
  host key (for hosts reinstalled at the same address); Settings → Security → "Clear all caches" does it for every host.
- Host keys: trust-on-first-use with SHA256 fingerprint prompt, loud warning when a key changes; keyboard-interactive auth supported.

**File manager (Ctrl+Shift+E / F11)**
- Two panes, each can be Local, SFTP (same SSH connection as the tab, no second login) or FTP.
- Copy between any two panes (F5) incl. recursive directories, background transfer queue with progress and cancel,
  mkdir (F7), new file, rename (F6), delete (F8), chmod, hidden files, type-to-filter, sort, drag & drop
  (between panes and from the OS), built-in code editor (CodeMirror: syntax highlighting for ~100 languages by file name, line numbers, bracket matching, colours follow the terminal scheme, Ctrl+S saves), `cd` the terminal to the current folder,
  "follow terminal" mirrors the cwd of whichever pane is active (OSC 7 from shell integration), across panes and tabs.
- Elevated rights (sudo / su): when an operation fails with "permission denied" (listing, mkdir, new file, rename, delete,
  chmod, saving in the editor, a copy), the app offers to elevate the pane and retries the operation. It can also be done
  up front with the shield button in the pane toolbar or "Elevate rights (sudo / su)…" in the context menu. Pick sudo or su
  and the target user (root by default). A second `sftp-server` is started through `sudo -u <user>` or `su <user>`
  on a pty of the same SSH connection (locally on Linux/macOS through a pty as well), so the elevated pane is a full
  SFTP pane: browse, edit, copy both ways, chmod, delete. The password is asked only when sudo/su prompts for it;
  for sudo on an SSH host the login password of the session is tried first. Passwords that worked are kept in memory
  for the session and forgotten when the session closes or the vault is locked. The elevated pane shows a red badge
  with the user; click it to drop back to normal rights. Needs `sftp-server` on the host (OpenSSH, found in the usual
  libexec paths or via the `Subsystem sftp` line of sshd_config); `TERHUI_SFTP_SERVER=/path` overrides it for the local pane.
  Not available for FTP or for the local pane on Windows.

**Directory index (Ctrl+P)**
- Builds a list of all directories (optionally files) on the host with one `find` over the SSH session
  (FTP: recursive walk), gzipped on disk per host. Fuzzy search (multi-term, subsequence, basename boost),
  `Enter` → `cd` in the terminal, `Ctrl+Enter` → open in the file panel. Rebuild any time, cancel, custom root.

**Status bar**: cwd of the active pane, host resources of the active tab refreshed every 5 s (CPU %, memory, root disk,
load average, uptime) via one `/proc` read over SSH (sysctl/vm_stat on macOS hosts), `os`/`statfs` locally, inside the distro for WSL.

**Shell history (Ctrl+Shift+R)**
- Reads `.bash_history`, `.zsh_history` (extended format, multi-line) and fish history of the host over the SSH session,
  merges them with commands run from the palette, ranks by recency and frequency. Search, `Enter` inserts the command on
  the prompt (replacing half-typed input), `Ctrl+Enter` runs it, `Ctrl+B` pins per host, `Ctrl+C` copies.
- Shell integration (on by default, Settings → General): right after login the app types one hidden bootstrap line into
  bash/zsh so history is flushed after every command and the cwd is reported via OSC 7 (used by "follow terminal").

## Shortcuts

| Keys | Action |
| --- | --- |
| Ctrl+P | Jump to indexed directory |
| Ctrl+Shift+R | Shell history |
| Ctrl+Shift+E / F11 | Toggle file manager |
| Ctrl+Shift+F | Search in terminal |
| Ctrl+Shift+T | Focus quick connect |
| Ctrl+Shift+N | Duplicate current session |
| Ctrl+Shift+5 / 6 / D, Cmd+D / Cmd+Shift+D (macOS) | Split pane right / down / auto |
| Ctrl/Cmd+Shift+arrows (Alt+arrows on Win/Linux), Ctrl+Shift+Enter | Move between panes, maximise pane |
| Ctrl+Shift+W, Cmd+W (macOS) | Close pane / tab (Ctrl+W too outside the terminal, or inside if enabled in Settings) |
| Ctrl+Tab / Ctrl+Shift+Tab, Alt+1..9 | Switch tabs |
| Ctrl+Shift+H | Toggle host sidebar |
| Ctrl+Shift+L | Lock vault |
| Ctrl+, | Settings |
| File panes: F2 refresh, F4 edit, F5 copy, F6 rename, F7 mkdir, F8 delete, Tab switch pane, Ctrl+L path | |

## Layout

```
src/main/      Electron main: vault.js, ssh-manager.js, serial.js (serial ports), fs-backends.js (local/sftp/ftp + transfers), elevate.js (sudo/su panes), indexer.js, main.js (IPC)
src/preload/   contextBridge API (sandboxed renderer, no Node access)
src/renderer/  UI: app.js, terminal.js (xterm), hosts.js, files.js, jump.js, themes.js, i18n.js (en/ru), ui.js
test/          node:test suite + in-process SSH server (ssh2 server + node-pty + OpenSSH sftp-server)
```

Bundled font: `assets/fonts/SymbolsNerdFontMono.ttf` from [Nerd Fonts](https://github.com/ryanoasis/nerd-fonts) (MIT, licence next to it).

Data lives in Electron's user-data directory (`~/.config/terhui` on Linux): `vault.json`, `known_hosts.json`,
`settings.json`, `index/*.json.gz`, `themes/*.json`. Set `TERHUI_USER_DATA=/path` to relocate it.
