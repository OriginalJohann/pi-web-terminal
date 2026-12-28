---
type: note
updated: 2026-12-28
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
      └── index.ts  (/mirror-* commands, package entry) — registers the session, auto-starts the bridge
```

## Components

| Path | What it is |
| --- | --- |
| This repo (root) | The extension **package** — repo root == package root (pi-discord-bridge layout). `package.json` with `"pi": {"extensions": ["./index.ts"]}` and a `files` boundary shipping exactly the documented tree. Install with `pi install <path>` (local) or `pi install git:<host>/<owner>/<repo>` — pi reads the manifest and jiti-loads the entry. No build step. |
| `index.ts` | The extension itself (package entry): auto-registers tmux panes running pi, exposes the `/mirror-*` commands, auto-starts the bridge, hands non-tmux pi sessions into tmux (`/mirror-tmux`). Plain `.ts` — pi loads it directly, no build step. |
| `bridge/server.mjs` | The bridge entry point (Node, ESM, dep: `ws` only): the HTTP router + `/stream` WebSocket wiring + lifecycle. The session registry + capture loop live in `registry.mjs`, auth/rate-limiting in `auth.mjs`, the `bridge.log` ownership in `log.mjs`, and tmux execution in `tmux.mjs`. It polls `tmux capture-pane` @150 ms (per session), diffs the screen line-by-line, sends changed lines over a WebSocket; input via `tmux send-keys`. Serves the web UI and a small loopback REST API. |
| `bridge/web/index.html` | The phone UI: login screen, session switcher, read-only xterm.js (vendored locally — no CDN), the composer as the **only** writing input, small Esc/Enter/↑/↓ toolbar. No build step. |
| `node_modules/` | The only runtime dependency: `ws` (declared in the package root `package.json`; `npm ci`/`npm install` at the package root). A git install runs `npm install --omit=dev` at the clone root automatically. |

State lives in the USER-STATE dir `~/.pi/mirror/` (survives a reinstall —
next to each other: the secret AND the user config, outside the install dir)
and, for the extension-spawned bridge, the install dir's `.runtime/`:

`~/.pi/mirror/`:

| File | Meaning |
| --- | --- |
| `token` | **The** shared login password (0600). The bridge reads it live — overwriting the file changes the password, no restart. Missing → bridge generates one; empty → auth disabled (warning logged). |
| `mirror.json` | **The** user config (keys in the Handbook). Created on first load — migrated from a package-root `mirror.json` if you had one there, otherwise seeded with the explicit defaults; edit it here. |

`<install dir>/.runtime/` (the dir holding `index.ts`):

| File | Meaning |
| --- | --- |
| `bridge.log` | Bridge log. The bridge writes it itself and rotates at 1 MB (`bridge.log` → `bridge.log.1`), so it can't grow unbounded. The extension also appends the child's stdout/stderr, so boot errors that happen before the bridge's log stream is set up (e.g. missing package) are visible here. Also carries `[mirror]` failure markers. If the bridge can't start, the error is here. |
| `bridge.pid` | Pid of the bridge started by the extension. |
| `commands.json` | The registered-commands manifest the bridge serves at `GET /api/commands` (the phone's slash-autocomplete list source). |

(A standalone bridge — `node bridge/server.mjs` without the extension —
writes its log to `~/.pi/mirror/bridge.log` instead.)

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

Commands, setup (Nix + non-Nix), TLS/rate-limit config and the test
instructions moved to the User Handbook: `HANDBOOK.html` in the repo root.

## Known limits (deliberate)

- 150 ms polling → ≤150 ms latency each way; fine for mirror use.
- Pane scrollback is mirrored **on connect**: a fresh client first receives the pane's
  history above the visible screen (up to `historyLimit` lines, `mirror.json`), then the
  live screen. The phone's xterm keeps that as its own scrollback thereafter; anything
  older than `historyLimit` lines is not sent.
- One shared password; TLS is optional (tunnel-encrypted LAN is the default assumption).
- One machine: the bridge, tmux, and pi are all local.
