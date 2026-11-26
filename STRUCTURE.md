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
├── .pi/remote-pi/config.json     # pi remote config (tracked, machine-local artifact)
└── pi-tmux-mirror/               # THE extension package (pi package layout, cf. pi-blackhole)
    ├── package.json              # name: pi-tmux-mirror, "pi": {"extensions": ["./index.ts"]}
    ├── index.ts                  # pi extension: registration, /mirror-*, auto-starts bridge
    └── bridge/                   # single-file Node HTTP+WS bridge (dep: ws only)
        ├── package.json          # node >=26, "test" script
        ├── nerdfont.woff2 / nerdfont-bold.woff2   # bundled Nerd Font (pi TUI glyphs, no system fonts)
        ├── server.mjs            # capture-pane polling, line-diff, /stream WS, REST registry, GET /api/commands
        ├── screen.mjs            # pure screen helpers (normalize/diff)
        ├── commands.mjs          # pure slash-command list builder (manifest + prompt templates + static built-ins)
        ├── web/
        │   ├── index.html        # mobile UI (composer = only writing input; read-only xterm; slash-command autocomplete)
        │   ├── commands.js       # pure client autocomplete helpers (matchCommands/buildCompletion), shared with tests
        │   ├── xterm.js / xterm.css   # vendored xterm 5.3.0 (no CDN — LAN-only product)
        └── test/bridge.test.mjs  # integration test (npm test; isolated tmux socket, throwaway token)
```

Install: `cp -r pi-tmux-mirror ~/.pi/agent/extensions/` (pi discovers the dir via `package.json` → `pi.extensions`; no flags, no build).

## Conventions
- Node ≥ 26, ESM (`.mjs`). No build step: pi (jiti) loads `index.ts` directly.
- Bridge port `30840` (override: `MIRROR_PORT`), plain HTTP inside the FritzBox/WireGuard setup (no TLS).
- State: `~/.pi/mirror/` (token, bridge.log, bridge.pid, `commands.json` = slash-command manifest written by the extension at load; `/mirror-install` copy in `bridge/`).
- Commands are flat (`/mirror-status`, …) — pi registers one command per string, no subcommands.
- All automated tmux tests use an isolated socket, never the user's real tmux server.
- Docs in English.
