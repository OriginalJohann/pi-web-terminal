# STRUCTURE

Workspace: `pi-web-terminal` — a `pi` extension + local bridge + mobile web UI that mirrors tmux-backed pi sessions 1:1 over the LAN.

```
pi-web-terminal/
├── AGENTS.md                     # agent workflow rules (read before any task)
├── INSTRUCTIONS.md               # product requirements (user-authored)
├── STRUCTURE.md                  # this file
├── README.md                     # project overview + setup (Nix & non-Nix)
├── plans/                        # one file per task, timestamped snake_case (AGENTS rule)
├── resources/
│   └── architecture.md           # architecture & protocol notes
├── shells/
│   └── tmux_mirror_shell.nix     # nix-shell: tmux + nodejs_latest (test env)
├── test/
│   └── bridge.test.mjs           # integration test (run via `cd pi-tmux-mirror/bridge && npm test`); dev-only — kept OUTSIDE pi-tmux-mirror/ so rollout copies (cp -r package, /mirror-install) never ship it
├── .pi/remote-pi/config.json     # pi remote config (tracked, machine-local artifact)
└── pi-tmux-mirror/               # THE extension package (pi package layout, cf. pi-blackhole)
    ├── package.json              # name: pi-tmux-mirror, "pi": {"extensions": ["./index.ts"]}
    ├── index.ts                  # pi extension: registration, /mirror-*, auto-starts bridge (pipes child stdout/stderr into bridge.log as a boot-error safety net)
    └── bridge/                   # Node HTTP+WS bridge, small module split (dep: ws only)
        ├── package.json          # node >=26; "test" script runs ../../test/bridge.test.mjs
        ├── nerdfont.woff2 / nerdfont-bold.woff2   # bundled Nerd Font (pi TUI glyphs, no system fonts)
        ├── server.mjs            # HTTP router + /stream WS wiring + lifecycle (listen/TLS, shutdown, startup validation). Imports the split modules below; the entry point.
        ├── auth.mjs              # shared secret (token file) + /auth rate limiting (initAuth/currentSecret/checkAuth)
        ├── registry.mjs          # session registry Map + per-session capture loop + fan-out (broadcast/broadcastSessions) + liveness sweep (startLivenessSweep)
        ├── log.mjs               # bridge.log ownership: console.* redirect to append stream + 1 MB rotation to bridge.log.1 (MIRROR_LOG_FILE override); imported first so redirection is active at load
        ├── screen.mjs            # pure screen helpers (normalize/diff)
        ├── commands.mjs          # pure slash-command list builder (manifest + prompt templates + static built-ins)
        ├── tmux.mjs              # shared tmux binary resolution (MIRROR_TMUX > PATH > /nix/store) + tmuxExec (capture/send-keys/has-session/kill-pane); used by registry.mjs, server.mjs and the extension (index.ts)
        ├── web/
        │   ├── index.html        # mobile UI (composer = only writing input; read-only xterm; slash-command autocomplete); PWA: theme tokens on :root, status dot, manifest/icon links
        │   ├── manifest.json     # PWA manifest (installable home-screen app; standalone, #0b0e14, icon.svg)
        │   ├── icon.svg          # PWA icon + favicon (dark tile, terminal-green π, mirror arrow)
        │   ├── commands.js       # pure client autocomplete helpers (matchCommands/buildCompletion), shared with tests
        │   ├── frames.js         # pure client WS frame-kind discriminator (classifyFrame), shared with tests
        │   └── xterm.js / xterm.css   # vendored xterm 5.3.0 (no CDN — LAN-only product)
```

Install: `cp -r pi-tmux-mirror ~/.pi/agent/extensions/` (pi discovers the dir via `package.json` → `pi.extensions`; no flags, no build).

## Conventions
- Node ≥ 26, ESM (`.mjs`). No build step: pi (jiti) loads `index.ts` directly.
- Bridge port `30840` (override: `MIRROR_PORT`), plain HTTP by default inside the FritzBox/WireGuard setup; optional TLS via `MIRROR_TLS_CERT`/`MIRROR_TLS_KEY`.
- State: `~/.pi/mirror/` (token, bridge.log, bridge.pid, `commands.json` = slash-command manifest written by the extension at load; `/mirror-install` copy in `bridge/`).
- Rate limiting: one shared in-memory counter per IP — 5 failed auth OR token checks within a 60 s sliding window → 30 s lockout (`/auth` answers 429, token-gated endpoints reject; a locked IP is rejected even with the right token). One success or a 60 s quiet gap resets the count. In-memory only — a bridge restart clears it. Token checks use `auth.mjs:checkToken` (timing-safe compare). Test seam: `MIRROR_AUTH_LOCK_MS` shortens the lock window; `authResetForTest()` clears the in-process table.
- Commands are flat (`/mirror-status`, …) — pi registers one command per string, no subcommands.
- All automated tmux tests use an isolated socket, never the user's real tmux server.
- Docs in English.
