# STRUCTURE.md

Workspace: `pi-web-terminal` — a `pi` extension + local bridge + mobile web UI that mirrors tmux-backed pi sessions 1:1 over the LAN.

```
pi-web-terminal/
├── AGENTS.md                     # agent workflow rules (read first)
├── STRUCTURE.md                  # this file
├── README.md                     # overview; setup/commands/testing → HANDBOOK.html
├── HANDBOOK.html                 # User Handbook (setup, commands, testing)
├── GLOSSARY.md                   # domain language
├── docs/
│   ├── conventions.md            # check-gate wiring, config/state dirs, gotchas
│   ├── adr/
│   └── research/
│       ├── alternatives-to-tmux-mirroring_2026-12-29.md   # settled: control-mode client
│       └── state-of-the-art-web-terminal-vs-tmux_2026-12-30.md   # settled: keep tmux, control-mode
├── .github/workflows/checks.yml  # CI: the one documented gate
├── plans/                        # one file per task; historical record only
├── run_tests.sh                  # hub convention: full test-suite wrapper
├── .scratch/                     # local issue-tracker lane (git-ignored)
│   └── 01-pi-web-terminal-fully-automated/  # fully-automated verification effort
├── scratchpad/                   # temp files; deleted after confirmed commits
├── test/                         # dev-only; outside the package's files boundary
│   ├── bridge.test.mjs           # bridge integration + pure-helper units
│   ├── handover.test.mjs         # handover state machine, injected effects
│   ├── fake-pi.mts               # fixture: real factory, recorded context
│   ├── extension.test.mjs        # real factory vs real bridge seam
│   ├── web-ui.test.mjs           # web UI in a real browser
│   └── extension-checks.test.mjs # real tmux pane/socket vs real bridge
├── .pi/remote-pi/config.json     # pi remote config (machine-local)
│
│  ── THE extension package (repo root == package root) ──
├── package.json                  # pi package: entry, files, scripts
├── package-lock.json             # pinned deps (npm)
├── mirror.json                   # reference shape only; see Conventions
├── index.ts                      # pi extension entry: registration, /mirror-*, mirror_offer
├── lib/
│   ├── handover.mjs              # handover state machine, injected effects
│   └── handover.d.mts            # declarations for handover.mjs
└── bridge/                       # Node HTTP+WS bridge (dep: ws only)
    ├── nerdfont.woff2 / nerdfont-bold.woff2   # bundled Nerd Font
    ├── server.mjs                # HTTP router + /stream WS + lifecycle
    ├── auth.mjs                  # shared secret + /auth rate limiting
    ├── registry.mjs              # sessions, capture loop, fan-out, liveness
    ├── offers.mjs                # in-memory file-offer registry
    ├── config.mjs                # user-config reader (extension is caller)
    ├── log.mjs                   # bridge.log ownership
    ├── screen.mjs                # pure screen helpers
    ├── commands.mjs              # slash-command list builder (fallback)
    ├── tmux.mjs                  # tmux binary resolution + tmuxExec
    └── web/
        ├── index.html            # mobile UI (PWA, xterm, autocomplete)
        ├── manifest.json         # PWA manifest
        ├── icon.svg              # PWA icon + favicon
        ├── commands.js           # pure client autocomplete helpers
        ├── frames.js             # pure frame-kind discriminator
        ├── offers.js             # pure offer-list logic
        └── xterm.js / xterm.css # vendored xterm 5.3.0
```

## Conventions

- **No build step** — pi (jiti) loads `index.ts` directly; Node ≥ 26, ESM.
