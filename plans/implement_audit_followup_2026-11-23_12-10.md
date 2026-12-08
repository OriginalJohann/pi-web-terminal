---
type: plan
updated: 2026-11-26
---

# Plan: audit follow-up — harden WS payload cap, pin frame-discriminator, docs + mode

Source: whole-repo audit 2026-11-23 (the one just before this). Findings 1–6 as numbered
in the report. One step per finding; re-read each file after editing (parallel-session
edits are live).

## Step 1 — WS maxPayload (finding 1, server.mjs)
`new WebSocketServer({ server, path: "/stream" })` → add `maxPayload: 1 << 16`.
Rationale in the audit: ws 8.23.0 default is 100 MiB/message; with an empty token file
(auth disabled) any LAN device can hold the bridge at ~200–300 MB per frame. A typed
line is bytes; 64 KB is the cap. One option, no other change.

## Step 2 — frame-discriminator contract test (finding 2, bridge.test.mjs)
The client (index.html) treats a string WS frame as control JSON iff it starts with `{`;
everything else is an ANSI diff frame. That is sound **iff** every diff frame the server
sends starts with ESC (0x1b) — `diffScreen` prefixes `\x1b[{i};1H` to every changed
line and sends nothing when no line changed. Pin that invariant on the server side, in
node, where the pure helpers live: extract `normalizeScreen` + `diffScreen` into
`bridge/lib/screen.mjs` (server.mjs already imports from `ws`; one more import is
consistent), unit-test them in `bridge.test.mjs` (or a sibling test file run by the
same `npm test`): changed line → frame starts with `\x1b`; unchanged → empty string;
`normalizeScreen` strips trailing spaces per line and trailing newlines. If a future
server change ever emits a frame not starting with ESC or `{`, the test fails —
which is exactly the client's contract boundary.

## Step 3 — architecture.md CDN line (finding 3)
`resources/architecture.md:58` "xterm.js 5.3.0 from jsDelivr CDN (no bundler)" →
"vendored in `bridge/web/` (xterm.js + xterm.css, no network, no bundler)".

## Step 4 — stale plan status (finding 4)
`plans/implement_audit_fixes_2026-11-22_18-50.md:3` `pending (draft)` → `done`.
One word; the file is a record, not live.

## Step 5 — stacked findTmuxBin comments (finding 5, index.ts)
Two comment blocks above `findTmuxBin`; the first says "NO /nix/store scan here",
the code then does the scan. Delete the first block, keep the second (the one that
explains why the scan is there).

## Step 6 — /mirror-password token mode (finding 6, index.ts)
`fs.writeFileSync(TOKEN_FILE, text + "\n", { mode: 0o600 })` — mode is ignored on an
existing file. After the write, `fs.chmodSync(TOKEN_FILE, 0o600)`. One line, wrapped
in the same try the write is in (or its own catch — the write already succeeds, the
chmod is best-effort hardening; a chmod failure is logged, not fatal).

## Sync + verify
- `node --check server.mjs` (after step 1+2 refactor) — .mjs syntax.
- `node --test` or the existing `node test/bridge.test.mjs` (the new screen.mjs
  unit asserts run in the same process; no tmux needed for the pure parts, but
  the file already requires tmux — keep it one file, the screen asserts run
  before the tmux presence check so they pass on a tmux-less machine too).
- Re-read index.ts after step 5+6 (parallel-session edits are live).
- Sync `index.ts` + `server.mjs` + `bridge.test.mjs` + `web/index.html` to
  `~/.pi/agent/extensions/pi-tmux-mirror/` (the live extension copy).
- Commit + push: **ask the user first** (AGENTS rule).

- [x] 1 maxPayload
- [x] 2 screen.mjs + discriminator test
- [x] 3 architecture.md CDN line
- [x] 4 plan status word
- [x] 5 stacked comments
- [x] 6 token chmod
- [x] sync extension copy
- [x] 7 /mirror-cleanup (user request, 2026-11-23): kill all other tmux servers
- [ ] commit + push (user confirms)

## Step 7b — /mirror-phone "spawned but nothing opens" (user report 2026-11-23) — RESOLVED
Diagnosis (repro-first):
- Mechanism is HEALTHY: reproduced the exact /mirror-phone sequence (spawn `tmux new-session` →
  wait for `GET /sessions/pi:%N` → share via PATCH) from a clean state — pane registered on the
  FIRST poll, appeared in the phone view. `pi --fork <live file>` also boots fine (two live pi
  on one session file is NOT a lockout — pi tolerates it at startup).
- User's 2nd pi (pid 550100) is in a PLAIN terminal tab: `echo $TMUX` empty. That's the SUPPORTED
  path (not a bug): /mirror-phone from non-tmux spawns on the DEFAULT socket (`tmux new-session` no
  -S → auto-starts a fresh server). So the spawn itself is correct.
- The failure was a TRANSIENT race: the pane's pi must boot + load ext + connect LM Studio +
  register within the 25s window, while competing with the desktop pi + any leftover test pane for
  the same local model and the same default socket. If it registers even 1s AFTER the 25s window,
  the session is in the registry as shared:FALSE and the poll already returned — so it's
  INVISIBLE on the phone FOREVER ("session isn't opening") AND the user got a scary "did not
  register" error even though the pane may be alive. The 25s hard-timeout with no liveness check
  was the real weakness.
FIXES shipped (index.ts, synced to ~/.pi/agent/extensions/pi-tmux-mirror/):
 1. /mirror-phone wait: 25s -> 60s; each poll also checks pane liveness (`display-message -t <pane>`)
    and captures the pane's last screen; break early if the pane DIED.
 2. Three distinct outcomes:
    - registered (<=60s) -> share + "Phone mirror ready" (unchanged happy path).
    - pane DIED while waiting -> error with the pane's LAST SCREEN as evidence + "re-run".
    - pane ALIVE but not registered yet -> NO dead-end error: background 1s waiter (this pi stays
      alive) that shares on discovery + success notify; separate error if the pane dies meanwhile.
    The final "Phone mirror ready" success notify is gated on `registered` so the slow case doesn't
    contradict itself.
 3. (earlier, same session) tmuxPaneAlive() guard: /mirror-phone probes $TMUX pane liveness before
    spawning when inTmux(), refusing with a loud "stale env from an old attach" message instead of
    spawning into a ghost socket.
- User action: RESTART the 2nd-tab pi (to load the fixed extension), then re-run /mirror-phone.
  If it's slow now, they'll get "starting (slow) — you can wait" and then "ready (late registration)"
  instead of a dead-end error. If the pane dies, they get the last screen (real evidence).

## Step 7c — 2nd user run: "died during startup, <no capture>" (2026-11-23 ~21:00) — instrumentation shipped
The fixed extension IS loaded (user got the new error shape). Pane's pi dies BEFORE first frame.
Exhaustive repro from my shell — ALL PASS (so it's not reproducible outside the user's live run):
- fresh `pi` pane: alive 15s.
- `pi --fork <my live 1.5MB session>`: alive, renders (11M/158k tokens).
- `pi --fork <user's 2nd-pi live session 19-44-15, 1.5MB/488 turns>`: alive 20s, stderr empty.
- two forks at once (model contention): both alive.
- pane env on a good server: full Nix PATH, pi/node/tmux resolve. (pi's own /proc environ is complete.)
- `pi --fork <file>` with stdout redirected to a file: exits EXIT=0 (TUI w/o TTY) — not the pane case.
- Quoting check: `JSON.stringify(path)` -> tmux shell strips it -> `pi --fork /clean/path`. OK.
- Session-dir forensics: many 1.5MB `parentSession` forks = prior /mirror-phone runs; the phone fork's
  parentSession = 19-44-15 (the live 2nd-pi session). Forking it works in repro.
Unprovable-from-shell variable remaining: the EXACT env/conditions of the user's live run (their
tmux server was auto-started by their pi; I can't cleanly reconstruct that env from here).
FIX shipped (instrumentation): pane now runs `pi ... 2>>/tmp/.../mirror-phone-<name>.log` (tmux's
pane shell applies the redirect); the "died during startup" notification prints the LOG TAIL
INLINE + full path. (It worked — see below.)

## Step 7d — ROOT CAUSE FOUND (2026-11-26 ~06:30 UTC)
The user's 3rd run surfaced the actual crash:
  `Error: Cannot fork: source session file is empty or invalid:
   /home/fne/.pi/agent/sessions/--Data-ai-pi-web-terminal--/2026-11-26T06-27-05-384Z_01a21689-...jsonl`
=> `ctx.sessionManager.getSessionFile()` returned a path that DOES NOT EXIST on disk (confirmed:
file absent, not renamed, not under ~/.pi anywhere). `pi --fork <missing>` -> instant exit.
User context: they RESUMED this project a few days after leaving (Nov 23 -> Nov 26). Their pi
(started 06:27:04) holds session path `...06-27-05..._01a21689` (session created ~06:27:05) but the
backing file was never written / is gone. So forking it is doomed regardless of tmux/env — this is
why every repro from my shell (which forks a REAL existing file) always succeeded.
FIX shipped (the actual bug): /mirror-phone now VERIFIES the session file before forking:
  - `fs.statSync(sessionFile)`; if missing (throw) or size===0 -> `sessionFile=null` (fresh pi
    fallback), `forkSkipped=true`.
  - Fallback notification now says "your session file was gone/empty (resumed pi holding an
    orphaned session path) — started a fresh pi... the phone pane will NOT contain this
    conversation" (vs the old "ephemeral?" blurb).
  - stderr-log capture + inline log tail on death REMAINS (defense in depth).
Syntax-checked + synced to ~/.pi/agent/extensions/pi-tmux-mirror/index.ts.

## Step 7e — parse error on load (2026-11-26 ~07:10) — FIXED
User's pi failed to load the extension: `ParseError: Unexpected token, expected ":"` at index.ts:534:224.
Root cause: a parser quirk triggered by a MULTI-LINE TERNARY inlined as a function-call argument with
TEMPLATE-LITERAL branches (my `ui.notify(\n forkSkipped ? \`...\` : \`...\`,\n \"info\",\n )`).
Repro'd with node v26 type-strip (amaro): the same multi-line ternary-in-call with template branches
FAILS (`Expected ':', got ','`), while single-line, var-assigned, or string-literal versions parse fine.
(Exact minimal trigger is finicky — some multi-line-var versions pass — so the robust move was to
avoid the fragile shape entirely, not to chase the precise token.)
FIX: rewrote the /mirror-phone fallback to `const msg = forkSkipped ? "..." : "..."; ui.notify(msg, "info");`
(plain string literals, assigned to a const, NOT inlined in the call). Whole file now `IMPORT OK` under
node type-strip; synced to installed; installed also `IMPORT OK`.
LESSON: in this extension, prefer `const msg = cond ? a : b; call(msg, ...)` over inlining a multi-line
ternary in a call arg, and prefer string literals over template literals for parser-edge robustness.
NOTE for user: until the orphaned state is resolved, /mirror-phone will start a FRESH pi in the
phone pane (no conversation). To mirror the REAL conversation, the user's pi needs a valid session
file — e.g. start that pi normally, send one message (so the session persists), then /mirror-phone;
or resume the old session that still exists (08-09-44 etc.).
Remaining open question (cosmetic, not blocking): WHY pi 11994's session file is missing — likely pi
lazily writes the session file on first persisted turn, and a command-only /mirror-phone turn (or a
resume-select-then-abort) left the path set but the file unwritten. Not a mirror bug; pi session-
persistence behavior. The guard makes the mirror robust to it either way.
Repro first, then fix:
- Spawn works from a clean shell: `tmux new-session -d -s X -x 50 -y 100 pi` → pane pi starts,
  registers with bridge (visible in registry w/ sessionFile+pid), share() via PATCH makes it
  appear in GET /sessions (shared-only filter). `pi --fork <file>` also works.
- So the mechanism is healthy; the failure is env-specific. Most likely: STALE $TMUX/
  $TMUX_PANE in the user's tab (shell from a dead attach) → inTmux() true against a ghost
  socket → `tmux new-session -S <stale>` auto-starts a throwaway server the user can't
  see/attach to → "spawned … did not register".
- FIX (shipped): async tmuxPaneAlive(socket, pane) = display-message -t <pane>; /mirror-phone
  probes it when inTmux() and refuses with a loud message (stale env → re-run in a live pane
  or from a plain terminal) instead of spawning into a ghost. Sync inTmux() stays as
  fast pre-filter (sync contexts); probing happens in the async command path.
- UNVERIFIED (needs user): the 2-line env check in their second tab
  (`echo $TMUX; tmux -S "${TMUX%%,*}" list-sessions`). If TMUX unset there, their pi is plain
  terminal and the fork-target question is moot — /mirror-phone from plain terminal is the
  supported path and my repro proves it works.

## Step 7 — /mirror-cleanup (index.ts) — user request
"Detect running servers and close them all (except the one currently
connected)." NOT a web/phone button: REST is loopback-only by design, and a
token-auth'd "kill every tmux server" endpoint reachable from the phone is
exactly the blast-radius expansion this security model avoids. It is a pi
command, run from the pane, where "the one connected" = $TMUX (no guessing).

Behavior: scan /tmp/tmux-<UID>/ (default + all named sockets, incl. -L test
sockets); liveness probe = tmuxExec(socket, [list-sessions]) — a stale socket
file rejects -> skipped; own socket (tmuxSocketPath()) excluded before the
probe; list with session counts -> await ui.confirm (ASYNC — the first draft
had `if (!ui.confirm(...))` which tests a Promise, always truthy, i.e. no
confirmation at all; fixed before shipping); kill-server each confirmed
foreign server; summary notify with kept socket. Not-in-tmux -> refuse
(can't derive the keep-set).
