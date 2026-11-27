# Architecture — pi tmux mirror

Date: 2026-11-21 (M1)

## Top level

```
pi (tmux pane)  ←──tmux capture-pane polling──  bridge (node, HTTP+WS)  ←──WS + token──  browser (xterm.js)
```

Three parts, one machine, LAN only (reached through WireGuard/FritzBox tunnel; plain HTTP is intentional, no TLS).

## Mirror mechanism (M1 reality, deviates from original plan)

Original plan: bridge runs `tmux attach` inside its own PTY (node-pty).
**Deviation, verified against the real environment:**
- The test/production tmux build (3.8, nix) has **no control mode** (`attach-session` has no `-C`; usage: `[-dErx] [-c working-directory] [-f flags] [-t target-session]`) and attach requires a real TTY.
- No native PTY available: agent/user shell has **no compiler toolchain** (no gcc/make/python3), so `node-pty` cannot build here and has no prebuilt binary for Node 26.

Therefore the bridge **polls `tmux capture-pane -p -e -t <target>` every 150 ms** and diffs the screen against the previous frame, sending only changed lines as ANSI frames over the WebSocket:

- Output frame for changed line *i*: `\x1b[{i+1};1H{line}\x1b[K`.
- Screen size is authoritative: `display-message -p -t <target> '#{window_width}x#{window_height}'`, sent as `{"type":"size","cols","rows"}` when it changes.
- Full fidelity for TUI apps (colors, cursor blocks, custom layouts) because tmux renders the pane exactly; the diff only optimizes bytes, never content.

**Input**: WS frame kind is the protocol (no content sniffing, so typed text can never be mistaken for a control key):
- text frame = raw bytes from the web composer (typed/pasted by the user) → `send-keys -l <bytes>` (tmux 3.8 passes control bytes 0x1b/0x03 literally, so CSI sequences like `\x1b[A` arrive intact and in order).
- binary frame = toolbar key object `{"type":"key","key":"..."}` → named key `send-keys <KEY>` (`esc|cc|enter|tab|altenter|up|down|left|right` → `Escape|C-c|Enter|Tab|M-Enter|Up|Down|Left|Right`).
- All sends on one connection are queued so frame order never inverts (two `send-keys` calls for one frame could otherwise race).

**Resize lock is inherent**: the bridge never attaches a client and never resizes anything. The pane keeps the desktop client's size; the web client renders at pane size (`term.resize(cols, rows)`). No SIGWINCH is possible. An "unlocked" web-driven resize would be `tmux resize-window -t <target> -x W -y H` — deliberately not built (would SIGWINCH the desktop pane; upgrade only on demand).

Latency: full-screen repaint every 150 ms worst case; typical TUI change → next tick ≤150 ms. Acceptable for monitoring/steering pi sessions (user-accepted by design: mirror, not second keyboard).

## Auth

- `~/.pi/mirror/token` **is** the shared password (0600). The bridge reads it on every auth check, so changing the password = overwriting the file (no restart). File missing → random generated at start; file empty → auth disabled until set.
- `POST /auth {password}` → `{token}` (token == the password; kept in browser localStorage).
- `GET /sessions?token=`, `WS /stream?token=` — constant-ish compare against the secret.
- Loopback-only REST (`POST/PATCH/DELETE /sessions…`) is how the pi extension talks to the bridge — no token needed locally.
- Token in localStorage only, never in the URL path (WS query is fine; page URLs never carry it).

## Registry (in-memory, bridge-side)

```
Map<id, { id, tmuxTarget, tmuxSocket, cwd, sessionFile, pid, shared, createdAt }>
```

- `tmuxTarget`: `session` or `session:window.pane` (tmux target syntax).
- `tmuxSocket`: full socket **path** (from `$TMUX` in the pane, e.g. `/tmp/tmux-1000/default`) → bridge uses `tmux -S <path>`. `null` = default socket. Must be an absolute path on POST (a relative path would be resolved against the bridge CWD, letting a local process point the bridge at an unintended tmux server).
- First registration is opt-in: `shared` only if explicitly `true` (omitting it used to default to shared, auto-publishing any local registration). Re-POST preserves the existing flag.
- Lost on bridge restart; the pi extension re-registers on `session_start` (covers bridge-restart, pi-restart, resume, fork).
- `shared` gates visibility in `GET /sessions` and the web switcher. The extension registers `shared:false` (explicit opt-in via `/mirror start`).
- **Liveness sweep** (30 s): `has-session` every registered target; dead entries are dropped. This is what cleans up hard-killed panes (where pi's `session_shutdown` never fires) without a WS client probing.

## Web UI (`bridge/web/index.html`)

- xterm.js 5.3.0 vendored in `bridge/web/` (`xterm.js` + `xterm.css` — no network, no bundler).
- Login screen → token in localStorage → session switcher (`GET /sessions`, refresh 10 s) → WS stream.
- **Composer input field** (fixed above the toolbar) is the ONLY writing input: xterm runs with `disableStdin`, so tapping the terminal never opens a keyboard — but selection/copy from the terminal still works. Enter sends, Shift/Cmd/Ctrl+Enter inserts a newline in the field; field auto-grows (≤120 px).
- Multi-line send contract (line-by-line): each line sent as raw bytes, `altenter` key objects BETWEEN lines (pi inserts a newline in its input without submitting); no trailing newline. After the last line one `enter` key object is sent — Send/Enter in the field = frictionless submit (text lands in pi's input AND is submitted).
- Toolbar buttons send binary key objects `{"type":"key","key":"..."}`. Toolbar buttons (Esc, Enter, ↑, ↓): `esc|enter|up|down`; cc/altenter/tab/left/right are protocol-only now (no buttons).
- Scrollback 10000 in xterm.

## Extension (`pi-tmux-mirror/index.ts`)

Single plain-TS file (package entry), loaded by pi's jiti (no build step). Verified against pi v0.79.10 `dist/core/extensions/types.d.ts`.

- `session_start` (all reasons): if `$TMUX` set → `POST /sessions` (127.0.0.1) with id `pi:%<pane>` (from `$TMUX_PANE`), pane target `%N`, `tmuxSocket` parsed from `$TMUX`, `cwd` (`ctx.cwd`), `sessionFile` (`ctx.sessionManager.getSessionFile()`), `shared:false`. Bridge down → retry ~30 s, then give up + one `ctx.ui.notify`.
- `session_shutdown`: `DELETE /sessions/<id>`.
- Non-tmux pi: no registration (handover flow instead).

### Commands (flat names — pi registers one command per string; no subcommands)

- `/mirror-status` — works in tmux and non-tmux. Prints pane id, socket, bridge up/down, sharing state (via `GET /sessions/:id`), LAN URL. Token file state shown when missing.
- `/mirror-start` / `/mirror-stop` — **ensure bridge** (see below) + `POST /sessions` upsert `shared:true|false` (upsert also re-registers after bridge restarts). Require tmux.
- `/mirror-name <text>` — `PATCH /sessions/:id {name}` (renames the session in the phone's list).
- `/mirror-password` — `ctx.ui.editor()` overlay (pi built-in editor; **deviation from plan**: not the system editor). Prefills current secret, submit writes `~/.pi/mirror/token` (0600), empty/unchanged submit → no write + "unchanged" notify. Bridge picks it up live (reads file per request).
- `/mirror-install [path]` — copies `bridge/` (server.mjs, web/, node_modules/) to `~/.pi/mirror/bridge/` (one-time; any path works).
- `/mirror-tmux` — non-tmux → confirm → hand over to `tmux [-S <pane socket>] new-session -d -s pi-<pid> -x 200 -y 50 "pi --session <file>"`; the handover waits (≤25 s) for the pane's own `session_start` registration (id `pi-%<pane>`, shared) before this pi exits (`ctx.waitForIdle()` → `ctx.shutdown()`). Ephemeral session (no file) → refuse. Confirm declined → this pi keeps running, nothing spawned. `MIRROR_TMUX` / `/nix/store` tmux resolution applies (same as every other tmux call).
- `/mirror-phone [WxH]` — `tmux [-S <pane socket>] new-session -d -s pi-phone-<pid>-<ms> -x W -y H "pi --fork <session file>"` (the conversation of the pi that ran the command; **fork, not resume** — this pi stays alive, and two live pi processes must not append to one session file; no file → fresh `pi`), then waits (≤60 s) for the pane's own registration and shares it (default 50x100).
- `/mirror-phone-stop` — kills only the `pi-phone-<pid>-*` sessions this pi spawned (matched by this process's pid — never other pi processes' mirrors, and never pi's own session).
- All `tmux` runs from the extension go through `findTmuxBin()` which resolves `MIRROR_TMUX` → PATH → `/nix/store/*-tmux-*/bin/tmux` (same scan the bridge uses).

## Protocol (WS `/stream`)

Server → client:
- `{"type":"size","cols":N,"rows":N}` — on connect and on change.
- ANSI diff frame (text frame, UTF-8).
- `{"type":"closed","reason":"..."}` then close 1000 — tmux session/pane gone.

Client → server:
- text frame: raw UTF-8 from the composer (typed characters, incl. `\x1b`/`\x03` and CSI sequences).
- binary frame: `{"type":"key","key":"esc|cc|enter|tab|altenter|up|down|left|right"}` (toolbar).

## Files

```
pi-tmux-mirror/
├── package.json               manifest: {"pi":{"extensions":["./index.ts"]}}
├── index.ts                   pi extension (M3/M4)
└── bridge/
    ├── server.mjs             single-file HTTP+WS server (deps: ws only)
    ├── web/index.html         mobile UI (xterm.js/css vendored in web/ — no CDN)
    └── (integration test: test/bridge.test.mjs in the workspace root — dev-only, not part of the package)
```

## Bridge lifecycle (owned by the extension)

The extension starts the bridge on pi session start (and `/mirror-start` re-triggers) if `/healthz` doesn't answer — the user never runs the bridge manually:

- Spawn: `process.execPath` (the node running pi — no PATH guessing) + `<pi cwd>/bridge/server.mjs`, `detached` + `unref` (survives pane death), all output appended to `~/.pi/mirror/bridge.log`, pid in `~/.pi/mirror/bridge.pid`.
- Wait up to 5 s for `/healthz`. Failure (e.g. `Cannot find package 'ws'`, server.mjs missing) → node's own error text is **already in `bridge.log`** (fd routing), plus a `[mirror]` marker line; the command notifies the user with the log path.
- Bridge dir resolution (first match): `<pi cwd>/bridge/` → `bridge/` next to the extension file → `~/.pi/mirror/bridge/` (installed copy via `/mirror-install [path]`, includes node_modules). So the extension is usable from any cwd after a one-time install.
- The bridge is never killed by the extension (keeps running after the last pi exits; LAN listener behind the shared password is by design).
- Token file, log, pid all under `~/.pi/mirror/`.

## REST surface

- `POST /auth {password}` → `{token}` (token == password; browser localStorage).
- `GET /sessions?token=` — **shared-only** listing (web switcher).
- `GET /healthz` — no auth (extension health check; returns `{ok, dir}` — `dir` = the directory of the serving copy, so "which code is running?" is answerable without a restart).
- `POST /sessions/:id/close` — token-authenticated or loopback; kills only the registered pane (phone ✕ button).
- `GET /sessions/:id` — loopback, per-registration lookup (extension status; 404 if unknown).
- `POST /sessions` / `PATCH /sessions/:id` / `DELETE /sessions/:id` — loopback only (extension).
- `POST /sessions/:id/close` — token or loopback; kills the registered **pane** (`kill-pane`), not the session (a session can host unshared panes).
- `WS /stream?token=&session=` — screen stream + input.

## Skipped (deliberate)

TLS, multi-user, persistent registry, daemon/supervisor, bundler, framework (Express), QR rendering (URL printed as text), `node-pty`/attach-based streaming (no control mode + no toolchain), web-driven pane resize, multi-socket auto-discovery.

## Risks / known limits

- Plain HTTP inside the tunnel assumption (accepted, Q4): a bare untrusted LAN would leak the password.
- 150 ms polling → up to 150 ms input/output latency; fine for mirror use.
- `capture-pane -e` captures visible pane content; **scrollback of the pane is not mirrored** (the desktop pane keeps its own scrollback).
- Two web clients on the same session both type (by design, tmux multi-client).
