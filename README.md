---
type: note
updated: 2026-12-05
tags: [tmux, web, typescript, agent]
---

# pi-web-terminal — mirror your pi sessions to your phone

Part of the **flosDevBox** hub repo: [github.com/OriginalJohann/flosDevBox](https://github.com/OriginalJohann/flosDevBox)

Run [pi](https://pi.dev) (the terminal coding agent) inside a tmux pane and watch / steer it
from your phone over the LAN. One shared password, no cloud, no daemon. Plain HTTP
by default — intended to be reached through your WireGuard/FritzBox tunnel — with
optional TLS via two env vars (see below).

It is a **mirror, not a second keyboard**: the pane keeps the desktop client's size, the
phone renders exactly what tmux renders, and keystrokes from the phone land in the pane.

```
pi (in a tmux pane)  ←── capture-pane polling ──  bridge (node, HTTP+WS)  ←── WS ──  phone (xterm.js)
      │
      └── pi-tmux-mirror/index.ts  (/mirror-* commands) — registers the session, auto-starts the bridge
```

## Components

| Path | What it is |
| --- | --- |
| `pi-tmux-mirror/` | The extension **package** (pi package layout, same convention as e.g. pi-blackhole): `package.json` with `"pi": {"extensions": ["./index.ts"]}`. Drop the directory into `~/.pi/agent/extensions/` — pi discovers it by directory scan, no flags needed. |
| `pi-tmux-mirror/index.ts` | The extension itself (package entry): auto-registers tmux panes running pi, exposes the `/mirror-*` commands, auto-starts the bridge, hands non-tmux pi sessions into tmux (`/mirror-tmux`). Plain `.ts` — pi loads it directly, no build step. |
| `pi-tmux-mirror/bridge/server.mjs` | The bridge entry point (Node, ESM, dep: `ws` only): the HTTP router + `/stream` WebSocket wiring + lifecycle. The session registry + capture loop live in `registry.mjs`, auth/rate-limiting in `auth.mjs`, the `bridge.log` ownership in `log.mjs`, and tmux execution in `tmux.mjs`. It polls `tmux capture-pane` @150 ms (per session), diffs the screen line-by-line, sends changed lines over a WebSocket; input via `tmux send-keys`. Serves the web UI and a small loopback REST API. |
| `pi-tmux-mirror/bridge/web/index.html` | The phone UI: login screen, session switcher, read-only xterm.js (vendored locally — no CDN), the composer as the **only** writing input, small Esc/Enter/↑/↓ toolbar. No build step. |
| `pi-tmux-mirror/bridge/node_modules/` | The only dependency: `ws`. |
| `shells/tmux_mirror_shell.nix` | Nix shell with `tmux` + `nodejs_latest` for developing/testing the bridge. |

State lives in `~/.pi/mirror/`:

| File | Meaning |
| --- | --- |
| `token` | **The** shared login password (0600). The bridge reads it live — overwriting the file changes the password, no restart. Missing → bridge generates one; empty → auth disabled (warning logged). |
| `bridge.log` | Bridge log. The bridge writes it itself and rotates at 1 MB (`bridge.log` → `bridge.log.1`), so it can't grow unbounded. The extension also appends the child's stdout/stderr, so boot errors that happen before the bridge's log stream is set up (e.g. missing package) are visible here. Also carries `[mirror]` failure markers. If the bridge can't start, the error is here. |
| `bridge.pid` | Pid of the bridge started by the extension. |

## How it works (short)

- The bridge never attaches a tmux client (this tmux build has no control mode). It polls
  `capture-pane -p -e` every 150 ms and diffs against the last frame — changed lines only.
  Full TUI fidelity (colors, blocks, layouts), ≤150 ms latency, zero side effects on the pane
  (the resize lock is inherent: nothing is ever resized).
- Input: typed text comes from the phone's **composer** (raw text frames → `send-keys -l`);
  Esc/Enter/↑/↓ toolbar buttons → named keys (`Escape`, `Enter`, `Up`, `Down`). The terminal
  itself is read-only (xterm `disableStdin`) — tapping it never opens a writing input.
- The extension is the owner of the bridge: it auto-starts the bridge on pi session start
  (and `/mirror-start` re-triggers it) — spawned detached under the node that runs pi
  (`process.execPath` — so no PATH guessing), waits up to 5 s for `/healthz`, and on failure
  points you at `bridge.log`. It never kills it. `/healthz` also reports the directory the
  serving copy lives in ("which code is running?").
- The session registry is in memory. The extension re-registers on every pi start; a 30 s
  liveness sweep in the bridge drops dead panes (covers hard-kills).
- Security model: one shared password; loopback-only REST (that's how the extension talks to
  the bridge); no per-user accounts; registry lost on bridge restart. Failed logins are
  rate-limited: 5 wrong passwords from one IP → 30 s lockout (429, no detail leaked);
  one success resets the counter.

## Commands (inside pi — flat names, no subcommands)

| Command | What it does |
| --- | --- |
| `/mirror-status` | Pane id, socket, bridge up/down, sharing state, phone URL, password state. Works with and without tmux. |
| `/mirror-start` | **Auto-starts the bridge** (if needed) and shares this pane: shows up in the phone's session list. |
| `/mirror-stop` | Unshares this pane (bridge keeps running). |
| `/mirror-name <text>` | Rename the session in the phone's session list. |
| `/mirror-password` | Opens the password file in pi's built-in editor; submit = new password, live. Empty submit = unchanged. |
| `/mirror-install [path]` | Copies the bridge (server.mjs, web/, node_modules/) to `~/.pi/mirror/bridge/` so the extension works from **any** cwd, even without this checkout on disk. `path` = workspace or bridge dir (auto-detected when omitted). One-time. |
| `/mirror-tmux` | For pi **outside** tmux: confirms, hands over to a tmux session that resumes this session file (`pi --session <file>`), then exits this pi (decline keeps this pi running). Ephemeral sessions are refused. |
| `/mirror-phone [WxH]` | Spawn a phone-sized tmux session (`pi-phone-*`) running `pi --fork <this session's file>` — the conversation the command was run in, continued in the phone pane (fork, not resume: this pi stays alive, two live pis must not share one session file; no file → fresh pi). Shared to the phone list. `WxH` = cols x rows (default 50x100). |
| `/mirror-phone-stop` | Stop (kill) the phone mirror sessions this pi spawned (matched by this pi's pid — never other pi processes' mirrors, never pi's own session). |

## Setup — Nix systems

1. **Get a shell with tmux** (and node, if pi isn't already installed):
   ```bash
   nix-shell shells/tmux_mirror_shell.nix
   ```
   Or install tmux permanently (e.g. into your NixOS configuration / a nix profile) if you
   don't want the shell every time.

2. **Make sure pi works** in that environment (your normal pi install — it brings its own
   node; the bridge is started under that same node, so the shell does **not** need node on
   PATH for the bridge).

3. **Use the extension** — either ad hoc (pi also resolves package dirs):
   ```bash
   pi --extension ./pi-tmux-mirror
   ```
   or globally for all your pi sessions — pi discovers package dirs under `~/.pi/agent/extensions/` automatically:
   ```bash
   cp -r pi-tmux-mirror ~/.pi/agent/extensions/
   ```

   **Where the extension finds `bridge/`** (first match wins):
   1. `<pi cwd>/bridge/` — so running pi in this workspace just works, no install needed;
   2. `bridge/` inside the package, next to `index.ts` (so the installed `~/.pi/agent/extensions/pi-tmux-mirror/bridge/` is found automatically);
   3. `~/.pi/mirror/bridge/` — the installed copy, made by one-time `/mirror-install <path-to-this-workspace>` (run inside pi). Use this if you want to run pi from other directories or not keep this checkout on disk. The copy includes `node_modules/` (the `ws` package), so nothing else is needed after install.

4. **Run pi inside tmux** (fresh or existing server — any socket; the extension reads `$TMUX`
   / `$TMUX_PANE` and works with `-L <socket>` setups too):
   ```bash
   tmux new -s work        # or: tmux attach
   # inside a pane, cwd = this workspace:
   cd /path/to/pi-web-terminal
   pi
   ```

5. **Share it**: in pi type `/mirror-start`. The output is your phone URL, e.g.
   `http://192.168.178.20:30840`.

6. **On the phone**: open that URL, log in with the password from `~/.pi/mirror/token`,
   tap the session, type. `/mirror-stop` when you're done.

The bridge keeps running after pi exits (it's a detached process). Stop it manually if you
want: `kill $(cat ~/.pi/mirror/bridge.pid)`.

Override the port with `MIRROR_PORT=<port>` in the environment of the pi that starts it.

## Optional TLS & login rate limit

- **TLS**: set `MIRROR_TLS_CERT` and `MIRROR_TLS_KEY` (paths to an existing cert and key
  file, e.g. from your reverse-proxy or a self-signed pair) in the bridge's environment →
  it serves `https://` / `wss://` instead of plain HTTP. Default (unset): plain HTTP,
  unchanged. Files missing/unreadable → the bridge fails fast with a clear error in
  `bridge.log` and exits (so a half-configured TLS setup is loud, not silent).
- **Login rate limit**: 5 failed logins OR token checks from one IP within 60 s lock that
  IP for 30 s (`/auth` returns 429, token-gated endpoints like `GET /sessions` and
  `WS /stream` reject — token guessing is throttled like password guessing). While
  locked, even the correct password/token is rejected. One success or 60 s of quiet
  resets the counter. In-memory only — restarting the bridge clears lockouts.

## Setup — non-Nix systems

Same five ingredients: **tmux**, **Node.js** (for pi), **this repo**, the extension, a phone
on the same LAN (or through your WireGuard/FritzBox tunnel).

1. **Install tmux** — any recent version (the tested path is 3.8; the design only needs
   `capture-pane`, `send-keys`, `has-session`, `display-message`, sockets):
   - Debian/Ubuntu: `sudo apt install tmux`
   - Fedora: `sudo dnf install tmux`
   - openSUSE: `sudo zypper install tmux`
   - Arch: `sudo pacman -S tmux`
   - macOS: `brew install tmux`

2. **Install Node.js ≥ 18** — whatever your pi install uses is fine (the bridge runs under
   the node that runs pi). If you're installing pi fresh on this machine, that's it.

3. **Install the bridge's one dependency** (already done in this working copy; needed for a
   fresh clone):
   ```bash
   cd bridge
   npm install        # installs: ws
   cd ..
   ```

4. **Install the extension** (same as Nix, step 3): `cp -r pi-tmux-mirror ~/.pi/agent/extensions/`. The bridge lives inside the package (`pi-tmux-mirror/bridge/`, incl. `node_modules/`), so this one copy is complete — no further install step needed. (`/mirror-install <path-to-this-workspace>` remains as an alternative that copies the bridge to `~/.pi/mirror/bridge/`.)

5. **tmux → pi → `/mirror-start`** — identical to Nix steps 4–5 above. `~/.pi/mirror/`
   (password, log, pid) is created on first use.

If the phone can't reach the bridge: firewall on the LAN interface must allow
TCP/30840 (or your chosen `MIRROR_PORT`); on Linux `ss -ltnp | grep 30840` shows it bound to
all interfaces.

## Development & testing

- **Never test against your real tmux server.** Use an isolated socket:
  `tmux -L mirror-test new -s demo 'bash'`, drive the bridge with `node bridge/server.mjs`
  in a foreground shell, or let `/mirror-start` do it.
- The bridge is a plain `node bridge/server.mjs` — logs to `~/.pi/mirror/bridge.log`
  (or the terminal when spawned by the extension), state in `~/.pi/mirror/`. Optional
  config: `mirror.json` in the extension root (`pi-tmux-mirror/mirror.json` in the repo,
  `~/.pi/agent/extensions/pi-tmux-mirror/mirror.json` installed) — `{"historyLimit": 20000,
  "logging": true}`; absent file/keys fall back to those defaults.
- `scratchpad/` holds throwaway test scripts (not part of the product).
- `cd pi-tmux-mirror/bridge && npm test` — integration suite (real tmux, isolated socket, random port; covers registration, input roundtrip, close-kills-pane, dead-session sweep). The test lives in the workspace-root `test/` dir, **outside** the extension package and the deployed `bridge/` copy — it's a dev artifact, never shipped to `~/.pi/agent/extensions/` or `~/.pi/mirror/bridge/`.
- Design doc: `resources/architecture.md`. Plan/history: `plans/`.

## Known limits (deliberate)

- 150 ms polling → ≤150 ms latency each way; fine for mirror use.
- Pane scrollback is mirrored **on connect**: a fresh client first receives the pane's
  history above the visible screen (up to `historyLimit` lines, `mirror.json`), then the
  live screen. The phone's xterm keeps that as its own scrollback thereafter; anything
  older than `historyLimit` lines is not sent.
- One shared password; TLS is optional (tunnel-encrypted LAN is the default assumption).
- One machine: the bridge, tmux, and pi are all local.
