---
type: note
updated: 2026-12-07
---

# Architecture — pi tmux mirror

Date: 2026-11-21 (M1) — corrected 2026-12-05 (scrollback, state dirs, module split, no-op `/mirror-install`; see commit log).

## Top level

```mermaid
flowchart LR
  pane["pi (tmux pane)"]
  bridge["bridge (node, HTTP+WS)"]
  browser["browser (xterm.js)"]
  browser -- "WS + token" --> bridge
  bridge -- "tmux capture-pane polling" --> pane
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
- **Startup seed (bridge-restart recovery)**: the registry is in-memory, so the bridge seeds it at boot from the live tmux server (`seedFromTmux`, `MIRROR_TMUX_SOCKET` env): every tmux session named `pi-phone-*` was spawned by `/mirror-phone`, i.e. is a shared phone mirror — each pane is re-registered `shared:true` with `tmuxTarget`/`cwd`/`pid` from tmux itself. Without the seed a restarted bridge would sit empty until the keep-alive re-POST (up to 60 s) — and a first registration after registry loss takes `shared` from the body (keep-alive sends `false`), so a previously shared session would silently become unshared. `sessionFile` is merged from the pane's next keep-alive. The liveness sweep still drops seeded entries whose pane died in the meantime.
- `shared` gates visibility in `GET /sessions` and the web switcher. The extension registers `shared:false` (explicit opt-in via `/mirror start`).
- **Liveness sweep** (30 s): `has-session` every registered target; dead entries are dropped. This is what cleans up hard-killed panes (where pi's `session_shutdown` never fires) without a WS client probing.

## Web UI (`bridge/web/index.html`)

- xterm.js 5.3.0 vendored in `bridge/web/` (`xterm.js` + `xterm.css` — no network, no bundler).
- Login screen → token in localStorage → session switcher (`GET /sessions`, refresh 10 s) → WS stream.
- **Composer input field** (fixed above the toolbar) is the ONLY writing input: xterm runs with `disableStdin`, so tapping the terminal never opens a keyboard — but selection/copy from the terminal still works. Enter sends, Shift/Cmd/Ctrl+Enter inserts a newline in the field; field auto-grows (≤120 px).
- Multi-line send contract (line-by-line): each line sent as raw bytes, `altenter` key objects BETWEEN lines (pi inserts a newline in its input without submitting); no trailing newline. After the last line one `enter` key object is sent — Send/Enter in the field = frictionless submit (text lands in pi's input AND is submitted).
- Toolbar buttons send binary key objects `{"type":"key","key":"..."}`. Toolbar buttons (Esc, Enter, ↑, ↓): `esc|enter|up|down`; cc/altenter/tab/left/right are protocol-only now (no buttons).
- Scrollback: the xterm buffer is sized to the SAME `historyLimit` the bridge uses (one config key, three places: tmux `history-limit`, the bridge's on-connect scrollback frame, the xterm scrollback) — default 20000, `mirror.json` → `MIRROR_HISTORY_LIMIT`.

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
- `/mirror-install` — no-op: the bridge ships inside the extension dir and `findBridgeDir` uses it directly; the command only notifies that no install step exists (runtime state lives in the extension dir's `.runtime/`).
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
├── index.ts                   pi extension (commands, registration keep-alive, bridge spawn)
└── bridge/                    Node bridge (deps: ws only)
    ├── server.mjs             HTTP router + WS lifecycle (auth, rate-limit, CSP, TLS)
    ├── registry.mjs           in-memory session Map, per-session 150 ms capture loop, liveness sweep
    ├── auth.mjs               shared-password file, per-IP rate limit, token check
    ├── tmux.mjs               tmux binary resolution + THE ONE tmux wrapper (bridge AND extension)
    ├── screen.mjs             ANSI normalization + line diff (frame kind contract)
    ├── log.mjs                log file, size-based rotation
    ├── config.mjs             optional mirror.json (historyLimit, logging)
    ├── commands.mjs           slash-command list for the web composer (manifest, templates, built-ins)
    ├── web/                   mobile PWA (xterm.js/css + Nerd Font woff2 vendored — no CDN)
    └── (integration test: test/bridge.test.mjs in the workspace root — dev-only, not part of the package)
```

## Bridge lifecycle (owned by the extension)

The extension starts the bridge from any `/mirror*` command (each first does `ensureBridge`) if `/healthz` doesn't answer — the user never runs the bridge manually. (`session_start` only registers/keep-alive; it does **not** spawn a missing bridge, so a killed bridge stays down until the next `/mirror*` command in any pane.)

- Spawn: `process.execPath` (the node running pi — no PATH guessing) + `<ext>/bridge/server.mjs`, `detached` + `unref` (survives pane death), all output appended to `<ext>/.runtime/bridge.log`, pid in `<ext>/.runtime/bridge.pid`. `MIRROR_STATE_DIR=<ext>/.runtime` is exported unconditionally (logging-off only disables the log file; the dir also carries the command manifest — see `commands.mjs`). `MIRROR_TMUX_SOCKET` = the pane's `$TMUX` socket (or `"default"` outside tmux) → the startup registry seed (see Registry).
- Wait up to 5 s for `/healthz`. Failure (e.g. `Cannot find package 'ws'`, server.mjs missing) → node's own error text is **already in `bridge.log`** (fd routing), plus a `[mirror]` marker line; the command notifies the user with the log path.
- Bridge dir resolution (first match): `<pi cwd>/bridge/` → `bridge/` next to the extension file. No install step: the bridge ships with the extension; runtime state (log, pid, command manifest) lives in the extension dir's `.runtime/`.
- The bridge is never killed by the extension (keeps running after the last pi exits; LAN listener behind the shared password is by design).
- Token file in `~/.pi/mirror/`; log, pid, command manifest in `<ext>/.runtime/`.

## REST surface

- `POST /auth {password}` → `{token}` (token == password; browser localStorage).
- `GET /sessions?token=` — **shared-only** listing (web switcher).
- `GET /healthz` — no auth (extension health check; returns `{ok, dir}` — `dir` = the directory of the serving copy, so "which code is running?" is answerable without a restart).
- `POST /sessions/:id/close` — token-authenticated or loopback; kills only the registered pane (phone ✕ button).
- `GET /sessions/:id` — loopback, per-registration lookup (extension status; 404 if unknown).
- `POST /sessions` / `PATCH /sessions/:id` / `DELETE /sessions/:id` — loopback only (extension).
- `GET /api/commands?token=` — slash-command list for the web composer's autocomplete (extension manifest from `<ext>/.runtime/commands.json` + prompt templates + built-ins; TTL-cached).
- `WS /stream?token=&session=` — screen stream + input.

## Logging (`bridge.log`)

One file, owned by the bridge: `<ext>/.runtime/bridge.log` (override: `MIRROR_LOG_FILE`; no extension dir when standalone: `~/.pi/mirror/bridge.log`). `MIRROR_LOGGING=0` (extension config `"logging": false`) disables the file entirely. Rotation at 1 MB → `bridge.log.1` (single generation).

- Every line: **UTC ISO timestamp** (`2026-12-06T16:39:37.403Z`) + the message. The log is the only timeline of registry events — "why did this session (dis)appear from the list?" is answered from it alone.
- What lands in it (event-level; the 150 ms capture loop never logs):
  - **Boot**: listening/LAN URL, serving dir, token file, one `config:` line (historyLimit, stateDir, effective seed socket — `disabled (MIRROR_TMUX_SOCKET unset)` answers "is seeding even on?").
  - **Seed**: `seed:` line per cause — no tmux server on the socket / server has no `pi-phone-*` session / session gone mid-seed / `seed: done — N … restored` (0 is NOT logged here, the why-line already says it). Each seeded pane also gets its normal first-registration line.
  - **Registrations**: first registration always (id, shared, target, socket, name, cwd) — the exact event a "missing/unshared" session starts with. Re-POST (60 s keep-alive) logs **only a target change** (rare: pane handover); `shared` is deliberately not logged there, because the keep-alive always sends `shared:false` while the bridge preserves the flag — logging the diff would be a log of a non-event.
  - **Shared/name changes**: PATCH handler logs `shared X→Y` and `name "a"→"b"` with the source (`extension` = loopback, `web UI` = token-authenticated).
  - **Teardown**: DELETE (`/mirror stop` / session shutdown), `/close` (pane killed, with source), liveness-sweep drops (`dropped dead session`).
  - **Capture failures** (pane alive, capture failing — e.g. tmux binary GC'd): first warning immediately, then throttled to one line per 30 s per session (unthrottled it would rotate the 1 MB log every ~25 s).
  - **Shutdown**: `shutting down`.
- Auth: no per-request logging (a hostile LAN client could rotate the log by hammering `/auth` — same reason as the rate limiter).

## Manual extension checks (no pi harness — run before shipping index.ts changes)

The extension runs inside pi; the integration suite cannot drive it. Before touching `pi-tmux-mirror/index.ts`, run (and keep passing):

1. Bridge restart → shared/name survive the 60 s keep-alive re-POST.
2. `/mirror-name` → the name is still present after the next keep-alive.
3. `/new` inside the pane → session list keeps ONE entry, correctly shared (deregister guard), not "session ended".
4. `quit` → the entry disappears (deregister fires).
5. `/mirror-start` → shared flips on; `/mirror-stop` → off.

## Skipped (deliberate)

TLS, multi-user, persistent registry, daemon/supervisor, bundler, framework (Express), QR rendering (URL printed as text), `node-pty`/attach-based streaming (no control mode + no toolchain), web-driven pane resize, multi-socket auto-discovery.

## Risks / known limits

- Plain HTTP inside the tunnel assumption (accepted, Q4): a bare untrusted LAN would leak the password.
- 150 ms polling → up to 150 ms input/output latency; fine for mirror use.
- `capture-pane -e` captures visible pane content; on connect, the client ALSO receives the last `historyLimit` history lines as one plain-text frame (the bridge strips the visible rows by the pane's REAL height — queried on connect, so any pane row count is correct). The desktop pane's tmux `history-limit` is set to the same `historyLimit` (`set -g` on registration), so the phone can see that much history; beyond it, nothing exists to mirror.
- Two web clients on the same session both type (by design, tmux multi-client).
