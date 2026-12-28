# STRUCTURE

Workspace: `pi-web-terminal` — a `pi` extension + local bridge + mobile web UI that mirrors tmux-backed pi sessions 1:1 over the LAN.

```
pi-web-terminal/
├── AGENTS.md                     # agent workflow rules (read before any task)
├── STRUCTURE.md                  # this file
├── README.md                     # project overview (setup/commands/testing → HANDBOOK.html)
├── HANDBOOK.html                 # User Handbook (setup, commands, testing)
├── GLOSSARY.md                   # domain language (mirror, phone mirror, handover, keep-alive, …)
├── docs/
│   └── adr/
│       └── 0001-typecheck-lint-gate.md   # "no build step" refined: verification gate, not build output
├── plans/                        # one file per task, timestamped snake_case (AGENTS rule) — historical record only
├── .scratch/                     # local issue-tracker lane (git-ignored)
│   └── 01-pi-web-terminal-fully-automated/  # spec.md + issues/ for the fully-automated verification & pi-install packaging effort
├── scratchpad/                   # temporary working files (git-ignored; deleted after confirmed commits)
├── test/
│   ├── bridge.test.mjs           # integration test (run via `npm test`); dev-only — lives in test/, OUTSIDE the package's `files` boundary, so npm pack / pi install never ship it
│   ├── handover.test.mjs         # handover module tests: drive lib/handover.mjs through its interface with injected effects + time (no tmux, no bridge, no real waits) — same run path (npm test)
│   ├── fake-pi.mts               # fake-pi fixture: loads the REAL extension factory and drives it (emit session_start/shutdown, invoke registered commands) with a RECORDED context (ui.notify/confirm/editor/waitForIdle/shutdown); typed against the installed pi's extension types (one contract, two consumers); .mts so the gate's NodeNext tsc treats it as ESM (dev-only, outside the package)
│   ├── extension.test.mjs        # extension demo test: fixture loads the real factory, emits session_start in a tmux env -> registration + /mirror-start observable on the REAL bridge seam (ticket 06 acceptance) — same run path (npm test)
│   ├── web-ui.test.mjs         # web UI in a REAL browser (ticket 09, Web I): the page driven by headless Chromium (Playwright resolved at runtime, NEVER a package dep: MIRROR_WEBUI_PLAYWRIGHT → package node_modules → pi's global ~/.pi/agent/npm/node_modules install) against the same test bridge — login wrong/correct password, token in localStorage, sheet lists the shared session, live pane (marker typed into the tmux pane lands in the rendered terminal), size frame applied (100 rendered rows, 50-col capture cap), stored-token re-login, rejected-token → login screen. Ticket 10 (Web II, same file): single-line composer submit (raw line + final submit CR reaches the pane), multi-line composer (raw line, altenter between lines, submit after last line, NO trailing newline — asserted byte-exact against the pane's own stdin, captured by running the pane as `cat | tee <file>`), toolbar key buttons esc/enter/up/down reach the pane with the right byte effects — asserted through the pane's captured screen (full round trip: browser → bridge → tmux pane → captured back). Ticket 11 (Web III, same file): slash-command autocomplete — a slash token shows the dropdown of matching commands (name + description + argument hint), the rows exactly the live GET /api/commands list filtered by the documented match rule (web/commands.js:matchCommands semantics; unit-tested in bridge.test.mjs) — the list source seeded on disk BEFORE bridge start is the extension manifest in the exact shape index.ts:writeManifest writes + one seeded pi 1.6.0 prompt template + the bridge's built-ins, never a fixture; tap/Tab completion fills the composer (trailing space ONLY for optional-arg hints, required get none) and keeps focus; the completed form submits verbatim (byte-exact pane-side oracle); the dropdown closes on send (composer cleared) and on outside pointerdown (composer text kept), inside-composer typing re-filters and re-opens. The playwright resolver treats a resolvable install whose browser is not executable as unavailable (launch would fail opaquely) — same HTTP-level fallback: the page's own endpoints with the /auth token (login form + stored-token contract in the served page, GET /sessions listing, WS stream live screen frame + 100x50 size frame, ticket 11: the dropdown's list source via the page's /api/commands + the served page's dropdown wiring — #cmds element, ./commands.js import, /api/commands fetch; the DOM behaviour is browser-mode only) — same run path (npm test)
│   └── extension-checks.test.mjs # extension checks (tickets 07+08): fixture + real extension on a REAL tmux pane/socket against the real bridge — the full manual-check procedure, automated: rename survives the keep-alive re-POSTs; shared flag + name survive a bridge restart (seed + re-POST, deterministic keep-alive proof: the seed's sessionFile:"" is merged back in by the re-POST); quit deregisters, non-quit (reload) does not; /new single-entry (one list entry, correctly shared, no {type:"closed"} frame — the deregister guard window passes); start/stop toggle (/mirror-start → shared on, /mirror-stop → off, via the explicit PATCH share path). Keep-alive shortened via the MIRROR_KEEPALIVE_MS env seam (no real 60 s wait) — same run path (npm test)
├── .pi/remote-pi/config.json     # pi remote config (tracked, machine-local artifact)
│
│  ── THE extension package (repo root == package root, pi-discord-bridge layout) ──
├── package.json              # name: pi-tmux-mirror, "pi": {"extensions": ["./index.ts"]}; "files" = [index.ts, lib/, bridge/, mirror.json]; owns scripts (start/test/check) and the runtime dep (ws)
├── package-lock.json         # pinned deps (npm)
├── mirror.json               # prefilled config with EXPLICIT defaults — the REFERENCE SHAPE only; the authoritative config lives in the user-state dir (~/.pi/mirror/) — see Conventions
├── index.ts                  # pi extension (package entry): registration, /mirror-*, auto-starts bridge (see Conventions: boot-error safety net). The /mirror-phone + /mirror-tmux handovers are THIN GLUE over lib/handover.mjs (build effects, map result → messages)
├── lib/                      # deep modules (plain .mjs, hand-written .d.mts for the entry's typecheck — no build step)
│   ├── handover.mjs          # handover state machine BEHIND a deep interface: runHandover + paneCommand; one entry point, every effect injected (spawn, poll, share, probe, capture, readLog, onEvent, time), a result out (ready/slow/died/spawn-failed/refused). The extension is the only caller.
│   └── handover.d.mts        # declarations for handover.mjs (tsc maps `./lib/handover.mjs` → this)
└── bridge/                   # Node HTTP+WS bridge, small module split (dep: ws only)
    ├── nerdfont.woff2 / nerdfont-bold.woff2   # bundled Nerd Font (pi TUI glyphs, no system fonts)
    ├── server.mjs            # HTTP router + /stream WS wiring + lifecycle (listen/TLS, shutdown, startup validation). Imports the split modules below; the entry point.
    ├── auth.mjs              # shared secret (token file, mtime-cached — live changes picked up without restart) + /auth rate limiting (initAuth/currentSecret/checkAuth)
    ├── registry.mjs          # session registry Map + per-session capture loop + fan-out (broadcast/broadcastSessions) + liveness sweep (startLivenessSweep); scrollback cap SCROLLBACK_LINES from MIRROR_HISTORY_LIMIT
    ├── config.mjs            # user-config reader: loadConfig/resolveExtDir/resolveConfigFile — authoritative file in the user-state dir (next to the shared secret); first load where it is absent: migrate an old-location (package-root) mirror.json once, or seed the built-in defaults (defaults on absent/malformed, never throws); the extension is the only caller, passes values to the bridge as env
    ├── log.mjs               # bridge.log ownership: console.* redirect to append stream + ISO-UTC timestamp on every line + 1 MB rotation to bridge.log.1 (MIRROR_LOG_FILE override); imported first so redirection is active at load; MIRROR_LOGGING=0 disables all file logging
    ├── screen.mjs            # pure screen helpers (normalize/diff)
    ├── commands.mjs          # pure slash-command list builder (manifest + prompt templates + static built-ins)
    ├── tmux.mjs              # shared tmux binary resolution (MIRROR_TMUX > PATH > /nix/store) + tmuxExec (capture/send-keys/has-session/kill-pane); used by registry.mjs, server.mjs and the extension (index.ts)
    └── web/
        ├── index.html        # mobile UI (composer = only writing input; read-only xterm; slash-command autocomplete — closes on outside tap); PWA: theme tokens on :root, status dot, manifest/icon links. `scrollback: __SCROLLBACK__` is a sentinel the bridge substitutes at serve time (server.mjs) with SCROLLBACK_LINES — the client scrollback follows historyLimit
        ├── manifest.json     # PWA manifest (installable home-screen app; standalone, #0b0e14, icon.svg)
        ├── icon.svg          # PWA icon + favicon (dark tile, terminal-green π, mirror arrow)
        ├── commands.js       # pure client autocomplete helpers (matchCommands/buildCompletion), shared with tests
        ├── frames.js         # pure client WS frame-kind discriminator (classifyFrame), shared with tests
        └── xterm.js / xterm.css   # vendored xterm 5.3.0 (no CDN — LAN-only product)
```

Install: `pi install <path-to-repo>` (local) or `pi install git:<host>/<owner>/<repo>` (repo root == package root, cf. pi-discord-bridge). pi reads `package.json` → `pi.extensions`, jiti-loads `index.ts`; a git install also runs `npm install --omit=dev` at the clone root (the `ws` dep). No build step.


## Conventions
- Node ≥ 26, ESM (`.mjs`). No build step: pi (jiti) loads `index.ts` directly.
- ONE documented check command: `npm run check` (at the repo root) = `npm run typecheck && npm run lint -- --deny-warnings && npm test` (tsc --noEmit strict NodeNext against the installed pi's extension types → oxlint, warnings are failures → `node test/bridge.test.mjs && node test/handover.test.mjs && node test/extension.test.mjs && node test/extension-checks.test.mjs && node test/web-ui.test.mjs`). Per ADR 0001 the gate produces no build output; the entry still loads via pi's jiti. `test/` is dev-only (outside the package) — the .mts fixture is typechecked by the gate (it is in tsconfig `include`) but is never a build artifact.
- The suite drives the extension: the fake-pi fixture loads the real factory and runs the full extension lifecycle contract (the former manual-check procedure) against the real bridge seam — **no manual checks are required before shipping extension changes**; the suite IS the recorded check.
- Bridge port `30840` (override: `MIRROR_PORT`), plain HTTP by default inside the FritzBox/WireGuard setup; optional TLS via `MIRROR_TLS_CERT`/`MIRROR_TLS_KEY`.
- Config: `mirror.json` in the USER-STATE dir `~/.pi/mirror/` — next to the shared secret (`token`), so a reinstall (or an install-dir wipe) can never wipe config or secret. Read at extension load by `config.mjs:loadConfig`; absent/malformed file or keys → defaults. On the first load where the user-state file is absent it is materialised EXACTLY ONCE: an old-location package-root `mirror.json` (an upgrading user's values) is MIGRATED there (bytes copied; the new file's existence is the migration marker — the old location is ignored from then on, and the packaged reference stays in place as the reference shape), or the built-in defaults SEED it, so a fresh install has a visible file with explicit defaults to edit. The packaged `mirror.json` ships as the reference shape only — never the authoritative file. A broken write never fails the load (defaults apply). Test seam: `MIRROR_CONFIG_FILE` (file-path override, cf. `MIRROR_TOKEN_FILE`). Keys: `historyLimit` (int ≥ 1, default 20000) and `logging` (bool, default true). The extension passes them to the bridge child as `MIRROR_HISTORY_LIMIT` / `MIRROR_LOGGING` env (bridge standalone: env or the same defaults). `historyLimit` is also applied to the tmux server the extension mirrors (`tmux set-option -g history-limit N`, best-effort, non-fatal) — the web UI can only show what that server's pane history retains. The web client's xterm `scrollback` follows the SAME value: the bridge substitutes the `__SCROLLBACK__` sentinel in index.html with `SCROLLBACK_LINES` when serving the page (server.mjs), so one key configures tmux memory, bridge scrollback frame AND client scrollback. Takes effect on next pi start (no hot reload).
- Rate limiting: one shared in-memory counter per IP — 5 failed auth OR token checks within a 60 s sliding window → 30 s lockout (`/auth` answers 429, token-gated endpoints reject; a locked IP is rejected even with the right token). One success or a 60 s quiet gap resets the count. In-memory only — a bridge restart clears it. Token checks use `auth.mjs:checkToken` (timing-safe compare). Test seam: `MIRROR_AUTH_LOCK_MS` shortens the lock window; `authResetForTest()` clears the in-process table.
- Commands are flat (`/mirror-status`, …) — pi registers one command per string, no subcommands.
- All automated tmux tests use an isolated socket, never the user's real tmux server.
- Docs in English.
