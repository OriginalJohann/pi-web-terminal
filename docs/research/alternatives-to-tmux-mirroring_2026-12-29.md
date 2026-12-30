---
type: research-note
title: Alternatives to capture-pane polling for mirroring a tmux terminal to a browser
updated: 2026-12-29
tags: [tmux, pty, web, terminal, xterm, bridge]
---

# Alternatives to `capture-pane` polling for mirroring a tmux terminal to a browser

## Summary

A PTY has exactly one data channel and no kernel fan-out, so any browser mirror must be fed by *the process that owns the PTY master* — for a pi session that is the tmux server, which means the mirroring mechanism has to live inside or next to tmux, not in the kernel [1][12]. Tmux already offers two built-in streaming mechanisms that beat screen-grab polling: `pipe-pane`, which tees live pane output to an external command's stdin (one pipe per pane, no history — that is `capture-pane`'s job), and the control-mode client protocol (`tmux -CC`), which pushes `%output`/`%extended-output` notifications with pause/backpressure semantics [5][6]. Off-the-shelf PTY-to-web tools (ttyd, gotty) and multiplexer web clients (Zellij) are all *PTY owners* and therefore cannot mirror an existing tmux pane — their documented workaround is to run the multiplexer *inside* them, the inverse of pi-web-terminal's topology [8][9][13]. For pi-specific needs, the first-party answer is not terminal mirroring at all: RPC mode (`pi --mode rpc`) and the SDK expose the agent session over JSONL/in-process APIs that can stream exactly what a phone needs, while `--continue`/`--resume`/`--fork` cover attach-style reconnection [23][24][17]. Kernel-level fd reassignment (reptyr/libreptyr) and dtach/abduco-style daemons change *which* process owns the terminal but none of them adds fan-out, so they are orthogonal to the mirroring problem; socat's `PTY` address is only useful for *creating* a PTY, not for tapping one [20][21][22]. Recommendation: replace the `capture-pane` loop with a control-mode (`tmux -CC`) client that converts `%output` frames into WebSocket frames for xterm.js, keeping `pipe-pane` as a simpler fallback and keeping capture-pane only for initial backfill.

## 1. POSIX TTY single-reader constraint

A POSIX/UNIX98 PTY is "a pair of virtual character devices that provide a bidirectional
communication channel": master and slave. "Anything that is written to the slave end of the
pseudoterminal can be read by the process that is connected to the master end", and data flow
"between master and slave is handled asynchronously" [1]. The kernel implements this as one
linked `tty_struct` pair with a single line-discipline input queue per tty — reads from that
queue consume data (the `read_wait` wake-up model in `drivers/tty/pty.c`), and each tty has
exactly one line discipline, N_TTY by default [2][3].

Consequences for mirroring:

- There is no second, independent reader on the same stream. A second `open()`/`dup()` of the
  same slave, or a second process reading the same master fd, competes for the same bytes —
  each reader sees a partition of the stream, not a copy. The kernel provides no
  subscribe/fan-out API on a tty.
- The only way to get N views of one PTY is for the *PTY master's owner* to read once and
  replicate in userspace. That is precisely what a multiplexer does: tmux owns the pane's PTY
  and drives any number of attached clients from one read [5].
- Line-discipline state (canonical mode, echo, termios) lives on the slave side and is
  single-valued per tty [3], so there is also no "second reader with different termios".

Therefore "mirror the pane to a browser" cannot be solved at the kernel level; it must be
solved by the PTY owner (tmux) pushing copies of pane output to extra clients. Everything in
sections 2–4 is an instance of that.

## 2. PTY-wrapping web terminals

### xterm.js

xterm.js is the browser half only: "a frontend component that enables applications to bring
fully-featured terminals to their users in the browser". It is explicit that "Xterm.js is not
a terminal application" and that "Most use cases will hook up input and output to a
pseudoterminal API such as node-pty" [7]. It is transport-agnostic: nothing in the project
ships a WebSocket or WebTransport server — the transport is your problem. WebTransport
(QUIC/HTTP3-based, multiple streams, datagrams) is the current low-latency alternative to
WebSocket and is what newer web-terminal stacks reach for [11]; xterm.js works over either,
but you build the pipe.

### node-pty

node-pty is the Node-side PTY: "`forkpty(3)` bindings for node.js. This allows you to fork
processes with pseudoterminal file descriptors" [10]. Its stated uses are "writing a
terminal emulator (eg. via xterm.js)" and making programs *think* they have a terminal [10]
— i.e. it is the owner of a *new* PTY, exactly the role this bridge already plays; like all
PTY wrappers it cannot attach to a PTY tmux already owns.

### ttyd

"ttyd is a simple command-line tool for sharing terminal over the web" [8]. It forks the
given command under a PTY it owns, serves xterm.js over WebSocket, and supports many clients
(`-m/--max-clients`, default unlimited; `-o/--once` for exactly one) [8]. Clients are
**read-only by default** ("`-W, --writable  Allow clients to write to the TTY (readonly by
default)`") [8]. Key property: **ttyd owns the PTY** — it runs `ttyd <command>` and cannot
mirror a terminal that another process (tmux) already owns. Its documented use for existing
terminals is therefore `ttyd tmux attach -t ...`, i.e. ttyd wrapping a *second* multiplexer
attach.

### gotty (GoTTY)

"GoTTY is a simple command line tool that turns your CLI tools into web applications"
(canonical repo yudai/gotty; recently pushed mirror sorenisanerd/gotty) [9]. Same topology as ttyd: it
runs `gotty [options] <command>` in a PTY it owns. The README is explicit about the
single-process model: "GoTTY starts a new process with the given command when a new client
connects … users cannot share a single terminal with others by default. However, you can use
terminal multiplexers for sharing a single process with multiple clients" — and its
recommended recipe is `gotty tmux`-style, attaching the desktop terminal to the same tmux
server [9]. Read-only by default (`--permit-write`, default false) [9].

### WebTransport

Not a terminal product: the WebTransport API is "a modern update to WebSockets, transmitting
data between client and server using HTTP/3 Transport … multiple streams, unidirectional
streams, and out-of-order delivery" [11]. For this project it only matters as a possible
transport for the pane stream (datagrams for unacked output, streams for ordered
key-stroke/ACK traffic); it does not change the single-reader fact from section 1.

### Conclusion for section 2

Every off-the-shelf PTY-to-web tool is a PTY *owner*. None can be pointed at a tmux pane's
PTY. The viable topologies are (a) keep tmux as owner and give the browser a tmux-level
channel (sections 3/4), or (b) re-parent the pi process so a web tool owns its PTY —
abandoning the desktop-terminal-is-source-of-truth design (section 6 discusses re-parenting).

## 3. Multiplexer attach options

### tmux `-CC` / control mode

`tmux -C` starts "in control mode … Given twice (`-CC`) disables echo" [5]. Control mode is
a text protocol between a client process and the tmux server: the client sends
newline-terminated commands on stdin and receives `%begin`/…/`%end` (or `%error`) output
blocks on stdout [5]. Two properties make it the strongest built-in mirror candidate:

- `%output pane-id value` — "A window pane produced output. `value` escapes non-printable
  characters and backslash as octal `\xxx`" — plus `%extended-output` with an `age` field
  when the `pause-after` client flag is set [5]. This is tmux itself, push-driven, streaming
  live pane output to the client process: no polling, no screen diffing.
- Backpressure: "Add support for pausing a pane when the output buffered for a control mode
  client gets too far behind … a limit of how much data will be sent to the client"
  (3.1→3.2), and the `no-output`/`pause-after=N`/`read-only` client flags on
  `attach-session -f`/`refresh-client -f` [5][6]. 3.7 fixed "control mode clients hanging
  on exit if pty data was still queued" and "bound buffered command replies so a control
  mode client that stops reading cannot consume unlimited memory" [6].

Control mode is designed exactly for programmatic clients (the iTerm2 iControl integration
is the canonical user); the desktop terminal keeps its normal interactive client, and the
phone bridge is just another client process running `tmux -CC attach ...`. Caveats: it is a
line-oriented text protocol (the `%output` escaping makes it parse-safe but you must decode
octal escapes back to bytes before feeding xterm.js), and a client that falls too far behind
is paused ("too far behind" is a documented client-exit reason [5]).

**Verified on this machine** (tmux 3.8, Nix build; test run 2026-12-29 against a
throwaway socket): control mode is compiled in and works — a `tmux -CC attach -t <session>`
client sent its `%begin`/`%end` reply block plus a `%session-changed` notification on
attach, and live pane output arrived as `%output %0 CONTROL_STREAM_MARKER\015\012` (CR/LF
rendered as backslash-octal escapes, exactly as documented) [5]. Two constraints found
empirically:

- **The control client's stdin must be a tty.** Over a plain pipe, `tmux -CC attach` exits
  immediately (rc 1, zero output). The tmux client sets control clients up with
  `tcgetattr(STDIN_FILENO)` and then puts stdin in raw mode (`cfmakeraw`, `VMIN=1`);
  that call fails for a pipe and the client bails out [12]. The bridge therefore has to
  run the control client *inside a pty* (node-pty, or `script` as a stopgap) and move
  bytes between that pty and the WebSocket.
- The client must be attached to the session it wants output from; pane content existing
  before the attach is not re-sent as `%output` — initial screen state still comes from
  `capture-pane -p -e` (the backfill role).

### Zellij (and its web client)

Zellij is "a terminal workspace with batteries included … similar programs are sometimes
called 'Terminal Multiplexers'" and, crucially for this comparison, "includes a built-in
web-client, making a terminal optional" [13]. Since v0.43.0 "Zellij includes a web-server …
by default … will listen on `http://127.0.0.1:8082`", with URL-scheme sessions
(`/session-name` start/attach/resurrect), one-time login tokens, read-only tokens, and
"true multiplayer" [14]. However, the web server serves *zellij sessions* — it does not
attach to tmux sessions, so adopting it means moving the pi sessions from tmux into Zellij
(a bigger migration than adding a client, and pi's own tmux key-reporting setup targets tmux
[18]).

### abduco

abduco "provides session management i.e. it allows programs to be run independently from
their controlling terminal … detached - run in the background - and then later
reattached" [15]. It is a single-attach daemon (one session name → one running program in a
PTY it owns), not a multiplexer: no client fan-out, no window/pane model, no streaming API —
attach means a local terminal takes over the PTY. It does not offer a network/streaming
attach mode, so it cannot feed a browser.

### dtach

dtach "is a tiny program that emulates the detach feature of screen, allowing you to run a
program in an environment that is protected from the controlling terminal and attach to it
later … dtach does not keep track of the contents of the screen" [16]. Same category as
abduco: local, single-client attach/detach of a PTY dtach itself owns; no multiplexing, no
web path.

### screen

GNU screen has long had multi-attach (several local terminal clients to one screen session)
and the `pipe`/`select-screen`+`screen -r` plumbing, but like tmux it delivers output to
*local terminal clients*; its remote story is "attach via ssh", not a streaming protocol.
It is strictly dominated by tmux here (tmux additionally has control mode, the `pipe-pane`
live-output tap, hooks, and server ACLs [6][5]), so it is not worth migrating to.

## 4. tmux stream capture improvements

Chronology from tmux `CHANGES` (primary source; local tmux here is 3.8, Nix build):

- 1.0→1.1 (2009): "New `pipe-pane` (alias `pipep`) to redirect a pane output to an external
  command" — the raw-stream tap is a 15+ year old feature [6].
- 1.7→1.8 (2013): "Control mode, which is a way for a client to send tmux commands.
  Currently more useful to users of iterm2" — control mode predates every modern
  web-terminal tool in this comparison [6].
- 2.3→2.4 (2017): hooks (`set-hook`/`show-hooks` remain; after-hooks and named hooks
  reworked) — the first event surface for scripts and clients [6].
- 2.5→2.6 (2017): "Add a `pane_pipe` format to show if `pipe-pane` is active" and "Wait for
  any remaining data to flush when a pane is closed while `pipe-pane` is in use" [6].
- 2.6→2.7 (2017): "Add `pipe-pane -I` to [connect] stdin of the child process" — i.e. the
  pipe command's own stdout can be fed *to* the pane (bidirectional tap) [6].
- 3.1c→3.2 (2022): control-mode format subscriptions ("rather than having to poll"); pane
  pause when a control client lags (`pause-after` via `refresh-client -f` / attach flags,
  resume via `refresh-client -A`); `no-output` client flag; "Change the existing client
  flags for control mode to apply for any client" — client flags became a generic feature,
  e.g. `read-only`/`ignore-size` for ordinary attaches too [6].
- 3.1c→3.2: `client-detached` notification in control mode [6].
- 3.7c→3.8 (2025): "new hooks to cover areas including client create and destroy, pane
  activity, pane mode and prompt changes, pane movement and resizing, session group
  changes and window creation, close, swap and zoom" — i.e. the **`pane-activity` hook
  ("Run when there is new output in a pane") is new in 3.8** and is the event that makes
  activity-driven backfill cheap [6][5]; `set-hook -B` monitor hooks and `wait-for -E`;
  OSC 133 → `pane-command-started` / `pane-command-finished` / `pane-shell-prompt` events;
  control-mode hardening: "Fix control mode clients hanging on exit if pty data was still
  queued … Queue notifications so they are not sent inside %begin/%end … do not let a
  stuck client prevent the server from exiting … Bound buffered command replies so a
  control mode client that stops reading cannot consume unlimited memory" [6].
- 3.7c→3.8: "Add `capture-pane -I` to include the time each line entered history" [6].
- 3.8b→3.9 (current master): Kitty image protocol, "Performance improvements: tmux sends
  less data to the terminal during fast output, when scrolling and when moving panes. It
  skips unchanged cells and redraws only the affected parts of the screen" — the same
  partial-redraw discipline applies to any client receiving the stream [6].

Mechanics that matter for the bridge (from `tmux.1` [5]):

- `capture-pane -p -e -J` prints a *screen-state* snapshot (grid + escape sequences),
  optionally with history (`-S -`/`-E -`); it is a poll and inherently loses intermediate
  frames, so it is right for backfill, wrong for live mirroring. (`-J` joins wrapped
  lines, `-N` preserves trailing spaces, `-b` names the target buffer — there is no
  `-b`/`-B` on `pipe-pane` at all.)
- `pipe-pane [-I] [-O] [-o] [-t target-pane] shell-command` (alias `pipep`) is the
  raw-stream tap: "Pipe output sent by the program in target-pane to a shell command or
  vice versa." With `-O` (the default when neither flag is given) *pane output is piped
  to the command's stdin*; with `-I` the command's stdout "is written to the pane as if
  it were typed"; `-o` only opens a pipe if none exists (toggle semantics). "A pane may
  only be connected to one command at a time, any existing pipe is closed before
  `shell-command` is executed" — a second `pipe-pane` *replaces* the first. The command
  string accepts the status-line format sequences (`#I` pane index, `#P` pane id,
  `[ti]` target pane), so one binding can address the current pane [5]. There is **no
  history flag** on `pipe-pane` — it streams only what is newly written, and history
  comes from `capture-pane`.
- `set-hook`/event hooks (`pane-activity`, `pane-shell-prompt`, …) can *wake* a bridge on
  activity — useful to trigger backfills — but they carry no payload bytes, so they
  complement, not replace, a stream.
- Control mode (section 3) is the only built-in path that gives both a stream *and*
  backpressure (`pause-after`, `no-output`), plus notifications (`%pane-mode-changed`,
  `%layout-change`, `%subscription-changed`, …) for resync [5].

## 5. Pi first-party alternatives

- **RPC mode** — "runs Pi as a long-lived subprocess controlled through JSON records on
  stdin and stdout … for language-independent integrations … and custom user
  interfaces" [23]. `pi --mode rpc --no-session`; strict JSONL framing; four record families
  (commands, `response`, session events, extension UI); `RpcClient` is the exported
  TypeScript wrapper. This is the first-party *programmatic* mirror: the phone page would
  render pi's session events (run/message/tool activity, extension UI) instead of raw TTY
  bytes. It cannot drive an existing interactive tmux-hosted pi TUI — it is a separate pi
  process — but for "watch what my phone is doing / approve things remotely" it is the
  sanctioned channel.
- **SDK** — "`@earendil-works/pi-coding-agent` embeds Pi in a Node.js or Bun process …
  direct TypeScript access to the agent, sessions, tools, models, and resources" [24]. The
  same idea in-process; a phone-facing HTTP/WS service built on the SDK would stream session
  events with no terminal involved.
- **Sessions (attach-style reconnection)** — sessions are file-backed and bind to a
  directory; `--continue`/`--resume`/`--fork` and the `/resume` picker provide resume-from
  disk rather than live attach [17]. There is **no first-party remote-attach/terminal-share
  mode** for the TUI: the docs treat tmux as an external host and only document the
  extended-keys (CSI-u / Kitty protocol) key-reporting config so keys survive the tmux
  hop [18]. `termux.md` targets running pi *on* Android Termux, not mirroring to it [19].
- **Implication**: if the phone's real need is "see/steer the pi session" rather than
  "see the terminal", pi's first-party surface (RPC/SDK events) is strictly better than any
  TTY mirror — no PTY involved at all. TTY mirroring remains the right tool only when the
  phone must operate the *interactive TUI itself* (vim, bash, anything pi spawns).

## 6. Kernel-level PTY sharing tricks

- **reptyr** — "a utility for taking an existing running program and attaching it to a new
  terminal": it "works by attaching to the target program using `ptrace(2)`, redirecting
  relevant file descriptors, and changing the program's controlling terminal" [20]. The
  README documents the ptrace dependency ("highly dependent on details of the syscall
  API, available syscalls, and terminal ioctl()s") and the Ubuntu-default
  `yama/ptrace_scope` lockdown [20]; the man page adds the `-T` "TTY-stealing" mode, which
  finds the *terminal emulator* holding the pane's pty and steals the master end — a
  pure reassignment, incompatible with a second live owner — and lists two BUGs that hit
  exactly this workload: "Attaching to rtorrent (and probably some other apps) doesn't
  work right (rtorrent stops accepting input) (The problem is that rtorrent is using
  epoll to poll stdin, and we don't update the internal reference that the epoll fd has to
  the old tty)" and "Attaching to a process with children doesn't work right" [20]. pi is a
  node process that polls its tty via libuv (epoll) *and* spawns children, so reptyr would
  both break it and leave exactly one reader of the new PTY — it *moves* the terminal, it
  does not *copy* the stream.
- **"libreptyr"** — no public library by this name could be located during this research
  pass (no `nelhage/libreptyr` repo, no `libreptyr/` path in the reptyr repo, no README at
  any checked location). reptyr does ship a C API in-repo: `reptyr.h` (`REPTYR_VERSION
  "0.10.0"`; `int attach_child(pid_t pid, const char *pty, int force_stdio);` and
  `int steal_pty(pid_t pid, int *pty);`) [20] — same ptrace semantics and privilege
  requirements as the CLI, plus C-ABI fragility (it pokes at process memory). No
  fan-out; not a fit either way.
- **socat PTY** — socat's `PTY` address *creates* a PTY on the fly (`socat -d PTY,raw,echo=0
  -`), useful for giving a command a terminal over a pipe, not for tapping an existing
  master. There is no `attach` address in socat for an existing ptmx slave pair [22].
- **fd reassignment in general** — `TIOCSPTLCK`/`ioctl`-level tricks can move a PTY pair
  between processes, but every such trick reassigns *ownership*; the kernel's consume-on-read
  queue (section 1) means two readers still partition the bytes. Only the PTY master's owner
  can fan out, so "kernel sharing" is not a path for this problem.
- **dtach/abduco** (section 3) are the user-space daemons in this space: same limitation —
  they own one PTY and serve one local attach at a time [15][16].

## Recommendation

1. **Primary: control-mode client bridge.** Replace the `capture-pane` poll with a small
   client process that runs `tmux -CC attach -t <session>` (or `attach-session -f
   read-only,ignore-size`), parses `%begin`/`%end` blocks and `%output`/`%extended-output`
   frames, decodes the octal escaping, and pushes raw bytes to xterm.js over WebSocket (or
   WebTransport). This is tmux-native push streaming with built-in backpressure (`pause-
   after`/`no-output` flags), no polling, no screen diffing, and it keeps tmux as PTY owner
   so the desktop terminal is untouched [5][6]. Use `%layout-change`/`%pane-mode-changed`
   notifications to resync, and keep `capture-pane -p -e -J -S -` as the on-attach backfill
   for history.
2. **Fallback: `pipe-pane`.** If the control-mode client proves too fragile, `pipe-pane -O`
   to a small script that feeds the web socket is simpler (one extra process, no protocol),
   at the cost of no backpressure and pane output limited to what the pipe command reads [5][6].
3. **Do not adopt** ttyd/gotty/Zellij as the mirror of *existing* tmux panes — all are PTY
   owners; Zellij is the most complete web story but requires moving pi sessions off tmux
   [8][9][13]. Reconsider Zellij only if the desktop terminal's role is dropped.
4. **Consider the pi-first surface in parallel.** If the phone workflow is "watch/steer the
   pi session" rather than "operate a TTY", expose pi's RPC/SDK events over the same web
   socket and render them; keep the TTY mirror as the escape hatch for the full interactive
   TUI [23][24][17].
5. **Ignore** reptyr/libreptyr/socat-PTY for this problem: they reassign or create PTYs,
   none add readers, and all require privilege or break the tmux-owned topology [20][21][22].

## Sources

1. `pty(7)` man page (man-pages 6.20), PTY master/slave channel semantics. https://man7.org/linux/man-pages/man7/pty.7.html
2. Linux kernel `drivers/tty/pty.c` (torvalds/linux master), pty read wake-ups / `read_wait`. https://raw.githubusercontent.com/torvalds/linux/master/drivers/tty/pty.c
3. Linux kernel docs, "TTY line discipline" (N_TTY default, one ldisc per tty). https://www.kernel.org/doc/html/latest/driver-api/tty/tty_ldisc.html
4. tmux 3.8 installed locally on this desktop (version verified; behaviour claims taken from the project's master man page/CHANGES, [5][6]).
5. tmux `tmux.1` man page (master branch): `-C`/`-CC` control mode; `attach-session -f` client flags (`no-output`, `pause-after`, `read-only`, `ignore-size`); `refresh-client -f/-B/-A/-C`; `capture-pane` (`-p -e -J -S -E -N -I -M -T`); `pipe-pane` (`-I`, `-O`, `-o`; "A pane may only be connected to one command at a time"; no history flag); `set-hook`/hooks (`pane-activity`, `pane-shell-prompt`, OSC 133, client create/destroy); CONTROL MODE section (`%begin`/`%end`, `%output`, `%extended-output`, `%pause`, `%client-detached`, "too far behind" exit reason). Verified against tmux 3.8 (Nix) behaviour on 2026-12-29. https://raw.githubusercontent.com/tmux/tmux/master/tmux.1
6. tmux `CHANGES` (master branch): `pipe-pane` in 1.0→1.1; control mode in 1.7→1.8; hooks in 2.3→2.4; `pane_pipe` format and pipe flush in 2.5→2.6; `pipe-pane -I` in 2.6→2.7; control-mode format subscriptions, pane pause (`pause-after`), `no-output` flag and generic client flags in 3.1c→3.2; `client-detached` notification in 3.1c→3.2; new hooks incl. `pane-activity` ("Run when there is new output in a pane"), monitor hooks (`set-hook -B`), OSC 133 events and control-mode hardening (bounded buffered replies, notifications queued outside `%begin`/`%end`, stuck clients no longer block server exit) in 3.7c→3.8; `capture-pane -I` in 3.7c→3.8; 3.8b→3.9 image protocol and partial-redraw performance work. https://raw.githubusercontent.com/tmux/tmux/master/CHANGES
7. xterm.js README (xtermjs/xterm.js, master): frontend-only positioning; "hook up input and output to a pseudoterminal API such as node-pty". https://raw.githubusercontent.com/xtermjs/xterm.js/master/README.md
8. ttyd README (tsl0922/ttyd, main): "share your terminal over the web"; `-W/--writable` ("readonly by default"), `-m/--max-clients`, `-o/--once`, `-a/--url-arg`. https://raw.githubusercontent.com/tsl0922/ttyd/main/README.md
9. GoTTY README (yudai/gotty, canonical, 19.5k stars, not archived): "By default, GoTTY doesn't allow clients to send any keystrokes or commands except terminal window resizing"; "GoTTY starts a new process with the given command when a new client connects to the server. This means users cannot share a single terminal with others by default. However, you can use terminal multiplexers for sharing a single process with multiple clients." (A recently pushed mirror, sorenisanerd/gotty, carries the identical "Sharing with Multiple Clients" section.) https://raw.githubusercontent.com/yudai/gotty/master/README.md ; https://raw.githubusercontent.com/sorenisanerd/gotty/main/README.md
10. node-pty README (microsoft/node-pty): PTY wrapper for Node. https://raw.githubusercontent.com/microsoft/node-pty/main/README.md
11. MDN, "WebTransport API": HTTP/3 transport, multiple streams, datagrams. https://developer.mozilla.org/en-US/docs/Web/API/WebTransport_API
12. Linux kernel TTY driver API index (`tty_struct`/`tty_driver`/`tty_ldisc`/`tty_buffer` pages). https://www.kernel.org/doc/html/latest/driver-api/tty/index.html
13. Zellij README (zellij-org/zellij, main): "built-in web-client, making a terminal optional". https://raw.githubusercontent.com/zellij-org/zellij/main/README.md
14. Zellij docs, "Web Client — Share Sessions in the Browser" (v0.43.0+, `127.0.0.1:8082`, URL-scheme sessions, one-time tokens, read-only tokens, HTTPS required off-localhost). https://zellij.dev/tutorials/web-client/
15. abduco README (martanne/abduco, master): session {at,de}tach; dvtm pairing; dtach comparison. https://raw.githubusercontent.com/martanne/abduco/master/README.md
16. dtach project page: "emulates the detach feature of screen … does not keep track of the contents of the screen". https://dtach.sourceforge.net/
17. Pi docs, `sessions.md`: file-backed sessions, `--continue`/`--resume`/`--fork`, `/resume` picker. https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/docs/sessions.md (local copy: `/nix/store/fxh6pbs5b1d60pi7yd3r8znprqrc0ibp-pi-coding-agent-1.10.0/lib/node_modules/pi-monorepo/docs/sessions.md`)
18. Pi docs, `tmux.md`: CSI-u extended-keys configuration for tmux 3.5+. https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/docs/tmux.md
19. Pi docs, `termux.md`: Android Termux as a *host* for pi (not a mirror). https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/docs/termux.md
20. reptyr (nelhage/reptyr, master): README (ptrace dependency, `yama/ptrace_scope`/root requirements, ports); man page `reptyr.1` (usage, `-T` tty-stealing mode, yama note, BUGS incl. the epoll-polling-app and process-with-children bugs); in-repo C API `reptyr.h` (`REPTYR_VERSION 0.10.0`; `attach_child`; `steal_pty`). https://raw.githubusercontent.com/nelhage/reptyr/master/README.md ; https://raw.githubusercontent.com/nelhage/reptyr/master/reptyr.1 ; https://raw.githubusercontent.com/nelhage/reptyr/master/reptyr.h
21. No public library named "libreptyr" could be located (no such repo under `nelhage/`, no `libreptyr/` path in the reptyr repo tree); the C API ships in-repo as [20]'s `reptyr.h`.
22. socat(1) `PTY` address semantics: the `PTY` address *creates* a PTY (`socat -d PTY,raw,echo=0 -`); socat has no attach address for an existing master/slave pair. Standard man page.
23. Pi docs, `rpc.md`: `pi --mode rpc --no-session`, strict JSONL framing, four record families, `RpcClient`. https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/docs/rpc.md
24. Pi docs, `sdk.md`: in-process `@earendil-works/pi-coding-agent` API. https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/docs/sdk.md

*Unreachable / noted-missing during this research pass:* `man7.org .../pty.4.html` (page has moved to `pty(7)` — cited instead); `davemeyer/reptyr` and `libreptyr` GitHub READMEs (repo paths 404; original reptyr lives at `nelhage/reptyr`); the original `androidweardev/gotty` path (canonical project is `yudai/gotty`); "libreptyr" (no such public library exists; reptyr's in-repo C API `reptyr.h` is cited instead); dtach GitHub README (project page is SourceForge; cited [16]).
