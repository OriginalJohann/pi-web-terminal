---
type: note
updated: 2026-01-03
tags: [tmux, web, typescript, agent]
---

# pi-web-terminal

Part of the **flosDevBox** hub repo: [github.com/OriginalJohann/flosDevBox](https://github.com/OriginalJohann/flosDevBox)

Run [pi](https://pi.dev) (the terminal coding agent) inside a tmux pane and
watch / steer it from your phone over the LAN — a mirror, not a second
keyboard: the phone renders exactly what tmux renders, keystrokes land in
the pane. One shared password, no cloud, no daemon. Plain HTTP by default
(intent: reach it through your WireGuard/FritzBox tunnel), optional TLS via
two env vars.

## Features

- **1:1 pane mirror** – `capture-pane` polling @150 ms, full TUI fidelity
  (colors, blocks, layouts), ≤150 ms latency, zero side effects on the pane
- **Input** – composer (text → `send-keys -l`) + Esc/Enter/↑/↓ toolbar;
  slash-command & skill autocomplete from the live session manifest
- **Session management** – auto-registration of tmux panes running pi,
  `/mirror-*` commands, handover of non-tmux pi sessions into tmux
  (`/mirror-phone`, `/mirror-tmux`)
- **File offers** – the `mirror_offer` tool: local files downloadable from
  the phone (LAN), size-cap enforced
- **Security** – one shared password, loopback-only REST, failed-login
  rate limit; state follows the user (`~/.pi/mirror/`), never the install

## Architecture

```
pi (in a tmux pane)  ◄── capture-pane polling / send-keys ──  bridge/ (Node, HTTP+WS)
        ▲                                                          │  /stream WS, web UI
        │                                                          ▼
index.ts  (pi extension: registration, /mirror-*, auto-starts the    phone (xterm.js,
bridge, handovers over lib/handover.mjs, mirror_offer tool)          read-only terminal + composer)
```

| Component | Role |
|---|---|
| `index.ts` | The pi extension (package entry): pane registration, `/mirror-*`, command-manifest writer, `mirror_offer` tool, bridge auto-start. |
| `bridge/server.mjs` | The bridge: HTTP router + `/stream` WebSocket, session registry + capture loop, auth/rate-limit, log rotation; serves the web UI + loopback REST. |
| `bridge/web/` | The phone UI: login, session sheet, read-only xterm.js (vendored, no CDN), composer + key toolbar. |
| `lib/handover.mjs` | The handover state machine behind one deep interface (all effects injected). |
| `mirror.json` | Reference shape of the config; the authoritative config lives in `~/.pi/mirror/`. |

Setup, commands, TLS/rate-limit config and test instructions moved to the
User Handbook: [`HANDBOOK.html`](HANDBOOK.html) in the repo root.

## Project layout

See [`STRUCTURE.md`](STRUCTURE.md) for the full annotated file tree.
