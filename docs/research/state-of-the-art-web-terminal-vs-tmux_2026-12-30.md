---
type: research-note
title: Is there a state-of-the-art replacement for tmux in pi-web-terminal's web terminal?
updated: 2026-12-30
tags: [tmux, pty, web, terminal, xterm, bridge, websocket, runbaypty, zellij]
---

# State-of-the-art web terminal vs tmux

Companion to `alternatives-to-tmux-mirroring_2026-12-29.md` (same directory).
That note settled the *within-tmux* question (replace `capture-pane` polling with
control-mode / `pipe-pane` streaming). This note answers the broader question:
is there a more state-of-the-art way to implement the web terminal in
pi-web-terminal **instead of using tmux at all**?

**TL;DR:** no — keep tmux (it is the fan-out, and the fan-out is the product
constraint); adopt the control-mode client it already recommends (§5
decision), and watch `runbaypty` until v1.

## Summary

The 2026 state of the art for web terminals is: **the application itself owns the
PTY and streams raw bytes over WebSocket to xterm.js**, where the *browser* runs
the emulator; the standard client wiring is `@xterm/addon-attach` [1][2][3]. The
emerging differentiator in the PTY-infrastructure layer is **sequence-numbered,
resumable output streams with an explicit write-lock handoff** — a design
lineage descended from Eternal Terminal's reconnect layer [4][5] — embodied by
exactly one off-the-shelf product today: `runbaypty`, a Go PTY daemon
(**pre-alpha**) [5]. That product is the only thing surveyed that matches
pi-web-terminal's exact topology (desktop terminal + phone browser, one PTY,
read-only phone by default, explicit takeover, scrollback on connect, no
multiplexer grid) [5].

But the direct-PTY shape *requires* the desktop terminal to route through the
bridge (the kernel gives no second reader on a PTY [6] — the fan-out must live
in the PTY owner, section 1 of the companion note). That inverts this
project's deliberate architecture: today the desktop terminal is the
source-of-truth and the bridge is a disposable mirror client; in the direct
shape the bridge becomes a **required** desktop path (single point of failure,
added keystroke latency for the human at the keyboard, and a native C++
`node-pty` dependency under the repo's "one dependency (`ws`), no build
step" package design [7]).

**Recommendation:** keep tmux as the PTY owner. (1) Adopt the control-mode
client from the companion note (tmux-native push streaming, backpressure —
verified working on this machine's tmux 3.8) rather than polling. (2) Do not
adopt `runbaypty` while pre-alpha; re-evaluate at v1. If adopted, it replaces
both tmux and the bridge's tmux layer (desktop attaches with its CLI, phone
uses its loopback WebSocket with a read-only token), not just the capture
loop. (3) Zellij's built-in web client is the closest off-the-shelf *complete*
product (terminal+browser share, read-only tokens, HTTPS, session
resurrection) but is strictly dominated for this product: it is a second
host dependency, it drops the custom phone UI (composer, command
autocomplete, PWA), and pi's documented modified-key configuration is
tmux-specific [8]. No kernel trick (reptyr, fd reassignment, socat PTY)
enables fan-out — established in the companion note, unchanged.

## 1. What the state of the art actually is in 2026

Three layers, in increasing order of novelty:

### 1.1 Commodity: direct PTY + raw WebSocket + browser-side xterm.js

This is the universal shape. xterm.js is positioned explicitly as the browser
half of exactly this pairing: "Most use cases will hook up input and output
to a pseudoterminal API such as node-pty" [1]. `node-pty` (Microsoft, actively
maintained, CI on main) is the Node-side owner: "`forkpty(3)` bindings for
node.js … useful for: writing a terminal emulator (eg. via xterm.js)" [2].
The client-side wiring is an xterm.js addon: "`@xterm/addon-attach`: attaches
to a server running a process via a websocket" [3]. The server side of that
addon is the canonical protocol: raw bytes, no envelope — no per-message
type-byte, no JSON wrapper — which is why it is the de-facto wire format for
the whole category (Docker web terminals, ttyd-style products, VS Code's
terminal over its own transport).

Evidence that this direction is the industry default, and that older
multiplexer-wrapping stacks are being *removed*, not added: gmux's
ADR-0004 (2026-03-13, accepted) "Integrated PTY + WebSocket transport (replace
abduco + ttyd)" — the prior design was "abduco: allocates PTY, daemonizes,
handles Unix socket attach/detach" + "ttyd: bridges abduco's PTY to browser";
the decision is "gmuxr holds the PTY directly and serves a WebSocket
endpoint", with a raw-bytes WS protocol explicitly chosen because it is
"simpler than ttyd's protocol … directly compatible with xterm.js", and a
scrollback ring buffer replays "before switching to live — solving the
'blank screen on reattach' problem that neither abduco nor ttyd could solve"
[9]. VS Code, Theia, Portainer, JupyterLab and the whole xterm.js dependent
list use the same ownership model [1][2].

What the commodity shape does *not* give you (the gap that matters here):
it presumes the browser (or the server) is the terminal's **only** or
**primary** client. It has no notion of a second, already-attached,
native-terminal client that is the source of truth — which is precisely the
role the desktop terminal plays in pi-web-terminal.

### 1.2 Emerging: sequence-numbered resumable streams ("zero-gap replay")

The reconnection problem — client drops, misses bytes, must catch up without
re-rendering the world — has a 2020s design, inherited from Eternal
Terminal, whose defining property is "a remote shell that automatically
reconnects without interrupting the session" [4]: give every output byte a
sequence number; a client reattaches with the last seq it saw and receives
exactly the delta. `runbaypty` makes this its core claim: "Zero-gap replay,
provable — every output byte has a sequence number; `ATTACH {since_seq}`
resumes exactly where you left off. Continuity is arithmetic the client can
audit" [5]. tmux's model is the opposite: on reattach it **redraws the screen
grid** (hence `capture-pane`-style backfill in this project) [5][6].

### 1.3 Emerging: PTY daemons as infrastructure layer, with agent-era semantics

`runbaypty` ("The persistent, programmable PTY daemon") self-describes the
layer it sits in: "Every tool that needs a long-lived terminal process
rebuilds the same stack: spawn a PTY, buffer scrollback, multiplex clients,
survive disconnects. tmux solved it for humans at a keyboard; nothing solved
it for programs" — "Think containerd, not Docker Desktop" [5]. Its
differentiators, all mapped to pi-web-terminal's features:

| pi-web-terminal today | runbaypty feature (README, pre-alpha) [5] |
| --- | --- |
| mirror.json `historyLimit`, scrollback on connect | durable `(timestamp, bytes)` log + ring, `tail` stitches "exact to the byte"; `export` to asciinema |
| handover.mjs (phone takes over typing) | "single write lock with explicit takeover (human ⇄ agent handoff)" |
| composer text → `send-keys -l` | raw bytes to the PTY, no key-name mapping needed |
| 150 ms polling | seq-numbered push stream; "~41 µs keystroke round trip (Apple M1 Max)" benchmark |
| 30 s liveness sweep | "silence/activity/bell events (know when a command probably finished without polling)"; OSC 133 `command-finished {exit_code}` |
| bridge restart loses registry | sessions survive daemon crashes; even survive **daemon upgrade** ("`serve --takeover` hands PTY fds + state to the new binary over `SCM_RIGHTS`") |
| one shared password | "0600 Unix socket (file perms are the auth) + loopback WebSocket with scoped tokens (control / read-only)" |
| tmux resize lock (nothing ever resized) | "resize … last writer wins" (deliberate behaviour change) |

Explicitly **not** in the daemon (design constraint, worth keeping in mind):
"no database, no session recipes, no auto-restart, no panes/layouts, no
screen-grid emulation".

Status is **pre-alpha**: "Status: **pre-alpha**. The v1 protocol and feature
surface are implemented and heavily tested; the wire protocol is
additive-only from here" [5]. macOS and Linux; Windows ConPTY "planned".
Go binary (not in the package's TS/Node dependency surface).

### 1.4 The browser half is settled: emulator in the client, not the server

Worth recording because it closes one question the capture-pane design kept
open: in the commodity shape the server never emulates. The browser's
xterm.js parses the raw stream into screen state — that is xterm.js's
documented role ("fully-featured terminals … in the browser"; "Terminal apps
just work") [1]. The server-side-emulation option also exists officially —
"`@xterm/headless` … a stripped down version of xterm.js that runs headless
in Node.js. An example use case for this is to keep track of a terminal's
state where the process is running and using the `serialize` addon so all
state can be restored upon reconnection" [10] — and the companion note
already ships xterm.js to the phone [1][11]. Server emulation is the
*fallback* (e.g. to compute diff frames or backfill), not the primary path.

## 2. The constraint that makes tmux load-bearing (restated)

A PTY has one data channel; the kernel provides no fan-out. The only way to
give N views of one PTY is for the PTY owner to read once and replicate in
userspace (companion note, section 1, with kernel sources [6]). pi-web-
terminal has two clients with asymmetric roles:

- desktop terminal: interactive, source of truth, owns the pane's rendered
  size (the deliberate "resize lock"), never may be blocked by the phone;
- phone: read-only by default, attaches and detaches freely, must get
  scrollback on connect, must not keep anything alive.

Any replacement for tmux must preserve that shape, because the desktop is
*not* a thing the bridge can intercept: intercepting the desktop terminal's
PTY is the reptyr problem (ptrace, breaks epoll-based readers and child
processes — both true of a node process running pi; companion note, section
6 [12]). So the direct-PTY designs split:

- **C1 — bridge owns the PTY; desktop routes through the bridge** (desktop
  terminal becomes a client of the bridge, e.g. `bridge attach` or the same
  xterm.js page). Correct shape, but the bridge moves from "disposable
  mirror" to "required path for the human's keyboard".
- **C2 — bridge owns the PTY; desktop keeps its own terminal.** Impossible:
  without a multiplexer there is no second client on the PTY. (This is why
  every off-the-shelf web terminal in the ecosystem is a PTY *owner*, not a
  tapper — companion note, section 2.)

So "replace tmux" really means "re-architect who owns pi's PTY and where the
desktop attaches".

## 3. Options evaluated

### A. Status quo: tmux + `capture-pane -p -e` @150 ms diff

The implemented design. Latency ≤150 ms each way by construction; full TUI
fidelity (tmux renders, both clients see the same grid); zero side effects on
the pane; survives every phone-side failure mode. Costs: polling jitter,
scrollback capped by tmux's per-pane history (a pane-creation-time limit —
companion note, section 4), a 150 ms input hop via `send-keys -l` for
composer text, and the Nix tmux build's missing control mode forced the
polling design in the first place.

### B. tmux control mode / `pipe-pane` (keep tmux; better channel)

Covered in the companion note and **verified working** on this machine
(tmux 3.8, Nix): a `tmux -CC attach` control client receives
`%output`/`%extended-output` with pause/backpressure, and the control
client's stdin must be a tty (the bridge must run it inside a pty). This is
the recommended move regardless of the outcome of this note; it keeps every
property of (A) except the 150 ms poll. It does not answer the
state-of-the-art question — it is the answer to the previous one.

### C. Direct PTY: bridge owns pi's PTY (node-pty + raw WS + client xterm.js)

The commodity state-of-the-art shape (section 1.1), applied: the bridge
`node-pty`-spawns `pi`, fans output out to all WS clients, accepts input
from whichever client holds the write role (phone composer today;
desktop-terminal client in C1), keeps a byte ring (or the seq-numbered log of
C4) for reattach.

Gains over A/B: sub-frame push latency in both directions; no `send-keys`
key-name layer at all (raw bytes — the current composer/toolbar Esc/Enter/
↑/↓ mapping disappears, as does the text-vs-named-key split); no tmux
history-limit cap on scrollback (the ring is the bridge's); no tmux binary
in the product path; `@xterm/addon-attach` is the documented client, i.e.
the phone page converges on the ecosystem-standard wiring [1][2][3].

Costs (this is why it is not the recommendation today):

1. **Desktop path inversion (C1):** the human at the keyboard now types
   through the bridge. Bridge down = desktop can't type. Today the bridge
   dying degrades the phone only. (C2 is impossible, section 2.)
2. **Native C++ dependency:** `node-pty` is a compiled `forkpty` binding,
   built against Node — VS Code pins it to its own Node; the repo currently
   ships exactly one runtime dependency (`ws`) and no build step [7].
   Under the pi-install packaging contract that is a new class of
   breakage (ABI/Node mismatch, rebuild on upgrade).
3. **Resize semantics:** "last writer wins" (runbaypty) or explicit
   client-wins is a behaviour decision; today's resize lock is *inherent*
   (nothing is ever resized — the pane keeps the desktop client's size).
4. **pi keyboard config is tmux-targeted:** pi's documented modified-Enter
   setup (`extended-keys on`, `extended-keys-format csi-u`) is for tmux
   hosts [8]. Under a direct PTY the hop is gone, but the contract becomes
   the phone page's xterm.js input layer plus whatever terminal features the
   bridge reports — re-verification work, not free.
5. **Reimplementation:** every feature in `handover.mjs`, the liveness
   sweep, the registry, the manifest, and the byte-exact web UI test
   suite's pane oracles (the `cat | tee` stdin capture) must be re-derived
   against the new seam. The suite is large and deliberately strict; this is
   a rewrite, not a swap.

Verdict: this is the direction the ecosystem is in, and it is the
**architecture to converge on if the desktop-through-bridge cost becomes
acceptable** — but today it strictly loses on architecture (required-path
dependency), packaging (native dep, build), and effort (suite rewrite),
while gaining latency (irrelevant at 150 ms polling for mirror use — the
documented known limit) and input fidelity (the composer+toolbar already
delivers the phone's actual needs).

### D. `runbaypty` (Go PTY daemon, pre-alpha)

Same topology as C (C1: the daemon owns the PTY; the desktop attaches with
the daemon's CLI — `run <name>`/`attach <name>`, detach `ctrl-\` — and the
phone uses the "loopback WebSocket with scoped tokens (control / read-only)"
plus an xterm.js page; the repo ships a one-file `examples/browser-terminal`
and a full `examples/terminal-playground` control panel) [5]. It is the
only surveyed product that natively provides everything this project
implements by hand (section 1.3 table): seq-numbered zero-gap reattach,
durable scrollback with asciinema export, the human⇄agent write lock
(**exactly** the phone-takeover problem this repo's `handover.mjs` solves
as bespoke logic), silence/OSC-133 events (replacing the 30 s liveness
sweep and making "is pi waiting on me?" a native event), and even
surviving its own upgrade via fd handover [5].

Why not now: **pre-alpha** (protocol explicitly "additive-only from here",
i.e. it may move); second runtime language (Go binary) beside the TS/Node
package, and outside the `pi install` package boundary; the desktop attach
path (`attach` CLI in the terminal) replaces `tmux attach` for humans —
adoptable, but it is a product dependency with one maintainer ("© 2026
khanakia"); and the phone page would be the repo's own xterm.js client over
their WS (fine), but the repo's differentiating phone UX (composer, slash/
skill autocomplete, PWA, command manifest) is repo-side either way —
runbaypty replaces only the PTY/transport layer, which is exactly the
layer under review, so the UI investment is preserved [5].

Decision: **watch, not adopt.** Re-evaluate at v1: if the seq protocol
freezes and the daemon proves stable under the repo's test-suite style
(chaos proxy, soak — its own CI claims it), it is a strict improvement over
both tmux+control-mode and the C direct-PTY design, because it is the only
option that keeps the desktop off the critical path *of the bridge* while
still giving the phone a first-class resumable stream.

### E. Zellij + built-in web client

Zellij is "a terminal workspace … [t]erminal Multiplexers" in Rust, and
"includes a built-in web-client, making a terminal optional" [13]. Since
v0.43.0 the web server (default `127.0.0.1:8082`) serves zellij sessions
with URL-scheme sessions (`/name` start/attach/**resurrect** of exited ones),
one-time login tokens, **read-only tokens** (`zellij web
--create-read-only-token` — "they are not able to affect the session in any
way — only to observe it"), and HTTPS as a hard requirement beyond
localhost [14]. Wire protocol: two WebSockets per client — a Terminal one
(ANSI byte stream) and a Control one (JSON metadata/resizes) [15].

Fit: this is the closest off-the-shelf *complete* product to the whole
repo — a multiplexer whose native client is the desktop terminal and whose
second client is a phone browser, with the read-only/takeover semantics the
mirror wants.

Why it still loses for this product:

1. It replaces the multiplexer **and** the phone UI. The phone page becomes
   zellij's welcome-screen/xterm client; the repo's composer-as-only-input,
   slash-command and skill autocomplete (the extension manifest, the
   command-list REST endpoint, the byte-exact submit tests) and the PWA
   wrapper are exactly the differentiators of this project, and they do not
   exist in zellij's web client.
2. Second host dependency (Rust binary), same packaging objection as D, and
   one-maintainer project.
3. pi's documented keyboard configuration is tmux-specific (section 3.C.4,
   [8]); under Zellij the modified-Enter contract must be re-verified
   against zellij's key handling (the web client docs even mandate a
   "unlock-first" keybinding preset in the browser to avoid collisions —
   the phone-side input problem is not solved by the web client, only
   renamed [14]).
4. The companion note's conclusion stands: zellij serves *zellij* sessions;
   adopting it means migrating pi sessions off tmux, "a bigger migration
   than adding a client".

Verdict: right product shape, wrong product fit. The custom phone UI is the
reason pi-web-terminal exists; Zellij would delete it.

### F. Off-the-shelf PTY-to-web wrappers (ttyd, gotty, wetty, …)

Covered in the companion note and unchanged: all are PTY **owners**
(`ttyd <command>`, `gotty <command>`), so they cannot mirror an existing
pane, and their documented recipe for existing terminals is to wrap a
*second* multiplexer (`ttyd tmux attach …`) — the inverse of this
topology [6 (companion note, §2)]. `ttyd` remains read-only-by-default
(`-W/--writable`), multi-client, libuv/WebGL2-backed [16]. No action.

### G. pi first-party (RPC mode / SDK)

Also companion-note §5: `pi --mode rpc` (JSONL) and the SDK stream the
agent's *session events*, not the terminal — the right surface if the phone
workflow were "watch/steer the agent", and strictly better than any TTY
mirror for that use. It is an orthogonal addition (a second view of the
same pi process is not possible — it is a different pi process), not a
replacement for the terminal mirror. No action beyond tracking.

### H. Kernel-level reparenting (reptyr, fd tricks, socat PTY)

No change since the companion note: reptyr reassigns ownership via ptrace,
breaks epoll-based stdin pollers and processes with children (both true of
pi), requires privilege, and adds no reader — it moves the PTY, it does not
copy the stream [12]. No action.

## 4. Recommendation (consolidated)

1. **Now:** implement the companion note's primary recommendation — the
   tmux **control-mode** client (verified working here; remember the control
   client's stdin must be a tty, so run it in a pty). Keeps the whole
   architecture; removes the 150 ms poll and the screen-diff.
2. **Do not** adopt any web-terminal wrapper (ttyd/gotty/Zellij) as the
   mirror of an existing pane — the PTY-ownership mismatch is structural,
   not a version issue.
3. **Watch `runbaypty` at v1.** It is the only surveyed product that
   matches this project's exact topology and natively provides the
   seq-numbered reattach, durable scrollback, events, and the human⇄agent
   write lock that `handover.mjs` implements by hand. Its adoption would
   replace the *transport layer only* (tmux + registry + capture loop);
   the phone UI, auth, and command manifest stay repo-side.
4. **Convergence target if the desktop-through-bridge cost is ever
   accepted:** the commodity direct-PTY shape (section 3.C), with or
   without the runbaypty daemon. The browser half is already standard
   (xterm.js + AttachAddon); the open cost is the native `node-pty`
   dependency under the "one dependency, no build step" package contract
   and the rewrite of the byte-exact test suite.
5. **Keep** the pi first-party RPC/SDK option in mind as a *complementary*
   phone view ("what is pi doing"), not as a replacement for the terminal.

## 5. Decision (2026-12-30): keep tmux; one adjustment

Question posed: "So you would keep tmux? Would you adjust anything?" Answer,
recorded here so the next reader does not re-litigate it:

**Yes, keep tmux.** It is load-bearing: the fan-out (one PTY, desktop
terminal + phone as clients) cannot be done anywhere else, and the
desktop-as-source-of-truth topology is why every state-of-the-art alternative
loses. The 2026 landscape is a better *transport*, not a better *topology*;
adopting any of it inverts the architecture (desktop through the bridge)
or deletes the phone UI.

**Adjustment: replace the 150 ms `capture-pane` poll with a tmux control-mode
client.** Concrete shape:

1. Per session, spawn `tmux -CC attach -t <session>` with client flags
   `read-only,ignore-size`, plus `no-output`/`pause-after=N` for
   backpressure.
2. **The control client's stdin must be a tty** — over a plain pipe it exits
   immediately (the tmux client does `tcgetattr`/`cfmakeraw` on stdin;
   verified failure mode in the companion note). The bridge therefore runs
   the control client inside a pty (`node-pty`, or `script` as a zero-dep
   stopgap) and moves bytes between that pty and the WebSocket. This tty
   requirement is the only reason the current design polls; it is fixable.
3. Parse `%begin`/`%end` blocks and `%output`/`%extended-output` frames;
   decode the octal escapes (`\015\012` → CR/LF) and write raw bytes
   straight into the phone's xterm.js. The line-diff goes away — tmux pushes
   exactly what changed, sub-frame latency.
4. Resync on `%layout-change` / `%pane-mode-changed` notifications; keep
   `capture-pane -p -e -J -S -` **only** as the on-attach backfill
   (history) — it is a screen snapshot and is exactly right for that.
5. `pipe-pane -O` stays documented as the fallback if control mode proves
   fragile.

**Side effects of the adjustment:**

- README line 59 — *"The bridge never attaches a tmux client (this tmux build
  has no control mode)"* — is **false as of 2026-12-29**: control mode was
  verified working on this machine's Nix tmux 3.8 (live `%output` frames
  observed on a throwaway socket). The real constraint was the
  tty-on-stdin requirement, not a missing feature. The line and the "≤150 ms
  latency each way" known-limit get rewritten: the live path becomes push;
  only the backfill stays snapshot-based.
- No package-contract change: with the `script`/pty-wrapper option there is
  no new runtime dep (keeps "dep: `ws` only"). `historyLimit` still follows
  tmux's per-pane `history-limit` (fixed at pane creation) — unchanged.
- Watch item (no action): **runbaypty at v1** — the only surveyed product
  that matches this project's topology (seq-numbered zero-gap reattach,
  read-only tokens, human⇄agent write lock). If its protocol freezes, it
  replaces the transport layer only; phone UI, auth and command manifest
  stay repo-side.

Unchanged conclusions: Zellij/ttyd/gotty stay rejected (PTY-ownership
mismatch, §3.E/§3.F); the pi first-party RPC/SDK surface stays a
*complementary* phone view, not a replacement (§3.G); kernel-level
reparenting stays out (§3.H).

## Sources

1. xterm.js README (xtermjs/xterm.js, master): browser-side terminal
   positioning; "Most use cases will hook up input and output to a
   pseudoterminal API such as node-pty"; `@xterm/addon-attach` listed as
   "Attaches to a server running a process via a websocket"; `@xterm/
   headless` Node-side state tracking with the serialize addon for
   reconnection. https://raw.githubusercontent.com/xtermjs/xterm.js/master/README.md
2. node-pty README (microsoft/node-pty, main): "`forkpty(3)` bindings for
   node.js … useful for: writing a terminal emulator (eg. via xterm.js)";
   Linux/macOS/Windows (ConPTY); security note for internet-exposed servers.
   https://raw.githubusercontent.com/microsoft/node-pty/main/README.md
3. @xterm/addon-attach README (xtermjs/xterm.js, master):
   "attaching to a web socket", xterm.js v4+.
   https://raw.githubusercontent.com/xtermjs/xterm.js/master/addons/addon-attach/README.md
4. Eternal Terminal (MisterTea/EternalTerminal): "a remote shell that
   automatically reconnects without interrupting the session"; seq-numbered
   retransmission on recovery (protocol docs).
   https://github.com/MisterTea/EternalTerminal ; https://eternalterminal.dev/howitworks/
5. runbaypty README (thesatellite-ai/runbaypty, main, 2026): "The persistent,
   programmable PTY daemon"; "Status: **pre-alpha** … the wire protocol is
   additive-only from here"; zero-gap replay (`ATTACH {since_seq}`);
   `serve --takeover` fd handover; "single write lock with explicit takeover
   (human ⇄ agent handoff)"; silence/activity/bell events; OSC 133
   `command-finished {exit_code}`; durable `(timestamp, bytes)` logs,
   asciinema `export`; 0600 Unix socket + loopback WebSocket "with scoped
   tokens (control / read-only)"; `run`/`attach`/`tail` commands; benchmarks
   (~65 MB/s firehose, ~41 µs keystroke round trip); "no panes/layouts, no
   screen-grid emulation"; "Think containerd, not Docker Desktop";
   `examples/browser-terminal`, `examples/terminal-playground`.
   https://github.com/thesatellite-ai/runbaypty
6. Companion note: `docs/research/alternatives-to-tmux-mirroring_2026-12-29.md`
   (kernel single-reader proof, control mode / `pipe-pane` analysis and local
   verification, PTY-owner analysis of ttyd/gotty/Zellij/abduco/dtach,
   reptyr/socat, pi RPC/SDK) — its sources are cited there.
7. This repo, `README.md` / `STRUCTURE.md`: architecture (capture-pane @150 ms
   poll, composer input, `handover.mjs`), package contract (dep: `ws` only,
   no build step, `pi install`), known limits (150 ms, historyLimit, resize
   lock). Local: `../README.md`, `../STRUCTURE.md`.
8. Pi docs, `tmux.md`: pi's modified-Enter contract under tmux hosts
   (`extended-keys on`, `extended-keys-format csi-u` for tmux 3.5+;
   modifyOtherKeys for 3.2–3.4; "Use tmux … or use Pi outside tmux rather
   than relying on modified Enter shortcuts").
   https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/docs/tmux.md
9. gmux ADR-0004 (gmuxapp/gmux, 2026-03-13, accepted): "Integrated PTY +
   WebSocket transport (replace abduco + ttyd)"; abduco "effectively
   unmaintained … two patches"; raw-bytes WS protocol "directly compatible
   with xterm.js"; scrollback ring replays "before switching to live".
   https://github.com/gmuxapp/gmux/blob/219b0469c89ee23fdb7a50a861dd18716664531b/docs/adr/0004-integrated-pty-transport.md
10. @xterm/headless (xtermjs/xterm.js, master): headless Node terminal for
    state tracking + serialize-on-reconnect; @xterm/addon-serialize:
    "serializes a terminal framebuffer into string or html" (experimental).
    https://raw.githubusercontent.com/xtermjs/xterm.js/master/addons/addon-serialize/README.md
11. This repo, `bridge/web/`: vendored xterm.js 5.3.0, read-only terminal,
    composer as only writing input, Esc/Enter/↑/↓ toolbar.
    Local: `../bridge/web/index.html`.
12. reptyr (nelhage/reptyr, master): ptrace-based fd redirection, yama
    `ptrace_scope`, man-page BUGS (epoll-pollers, children).
    https://raw.githubusercontent.com/nelhage/reptyr/master/README.md ; https://raw.githubusercontent.com/nelhage/reptyr/master/reptyr.1
13. Zellij README (zellij-org/zellij, main): "Similar programs are sometimes
    called 'Terminal Multiplexers'"; "includes a built-in web-client, making
    a terminal optional"; true multiplayer, Wasm plugin system.
    https://raw.githubusercontent.com/zellij-org/zellij/main/README.md
14. Zellij docs, "Use Zellij in your browser" (v0.43.0+):
    `127.0.0.1:8082`, URL-scheme session start/attach/resurrect, one-time
    login tokens, `zellij web --create-read-only-token`, HTTPS
    hard-requirement beyond localhost, "unlock-first" keybinding preset
    recommendation. https://zellij.dev/tutorials/web-client/
15. Zellij source (zellij-org/zellij, main): `zellij-client/src/web_client/
    websocket_handlers.rs` — per-client Terminal WS (byte stream) + Control
    WS (JSON metadata/resize); `poor.dev/blog/building-zellij-web-terminal/`
    (creator account: two WebSockets, token handshake over HTTP).
    https://github.com/zellij-org/zellij/blob/main/zellij-client/src/web_client/websocket_handlers.rs
16. ttyd README (tsl0922/ttyd, main): libuv + WebGL2; `-W/--writable`
    ("readonly by default"), `-m/--max-clients`, `-o/--once`.
    https://raw.githubusercontent.com/tsl0922/ttyd/main/README.md

*Cross-checked against the 2026-12-29 note's source list for items already
settled there (kernel fan-out, tmux control mode, reptyr, pi RPC/SDK); no
claim in those areas was re-derived here.*
