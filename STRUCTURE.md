# STRUCTURE

Workspace: `pi-web-terminal` — a `pi` extension + local bridge + mobile web UI that mirrors tmux-backed pi sessions 1:1 over the LAN.

```
pi-web-terminal/
├── AGENTS.md                     # agent workflow rules (read before any task)
├── INSTRUCTIONS.md               # product requirements (user-authored)
├── STRUCTURE.md                  # this file
├── README.md                     # project overview + setup (Nix & non-Nix)
├── plans/
│   └── tmux_mirror_2026-11-21_16-28.md   # plan (M0–M6 + handoff M7)
├── resources/
│   └── architecture.md           # architecture & protocol notes
├── shells/
│   └── tmux_mirror_shell.nix     # nix-shell: tmux + nodejs_latest (test env)
└── pi-tmux-mirror/               # THE extension package (pi package layout, cf. pi-blackhole)
    ├── package.json              # name: pi-tmux-mirror, "pi": {"extensions": ["./index.ts"]}
    ├── index.ts                  # pi extension: registration, /mirror, auto-starts bridge
    └── bridge/                   # single-file Node HTTP+WS bridge (dep: ws only)
        ├── package.json
        ├── server.mjs            # capture-pane polling, line-diff, /stream WS, REST registry
        ├── web/index.html        # xterm.js (CDN) mobile UI
        └── test/bridge.test.mjs  # integration test (npm test; isolated tmux socket)
```

Install: `cp -r pi-tmux-mirror ~/.pi/agent/extensions/` (pi discovers the dir via `package.json` → `pi.extensions`; no flags, no build).

## Conventions
- Node ≥ 26, ESM (`.mjs`). No build step: pi (jiti) loads `index.ts` directly.
- Bridge port `30840` (override: `MIRROR_PORT`), plain HTTP inside the FritzBox/WireGuard setup (no TLS).
- State: `~/.pi/mirror/` (token, bridge.log, bridge.pid; `/mirror install` copy in `bridge/`).
- All automated tmux tests use an isolated socket, never the user's real tmux server.
- Docs in English.
