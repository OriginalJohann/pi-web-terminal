---
type: plan
updated: 2026-11-26
---

# Plan: implement all audit fixes

Date: 2026-11-22 18:50 — Status: **done** (all findings implemented; see git log)

Source: whole-repo audit (this conversation). Findings 1–4 are must-fix, 5–9 and
12, 14, 17, 20 are should-fix, 19 is nice-to-have. Findings are numbered as in
the audit report.

Order: input path first (2+3+19 are one change), then close (1), then registry
validation (4), then extension-side (6, 14, 17), then client (8), then tests
(7), then hygiene (9, 20, lean), then docs. One commit-ready step at a time;
run the test suite after every step that touches code covered by tests.

Verified facts the plan relies on (checked 2026-11-22, tmux 3.8):

- `tmux send-keys -l` passes raw `0x1b` and `0x03` bytes through correctly
  (probe: `scratchpad/audit-esc-test.sh`, live run). The bridge's split
  routing (Esc → named key, rest → raw) exists for a premise that is false
  on tmux 3.8 — that is what forced the double `send-keys` call per arrow key.
- `tmux kill-pane -t <target>` kills a pane; tmux auto-closes a session whose
  last pane dies. No separate `kill-session` needed.
- The bridge's `/close` handler currently does `display-message` → session name
  → `kill-session`. That is the data-loss path (finding 1).

Files touched (all under `pi-tmux-mirror/` unless noted):

- `bridge/server.mjs` — findings 1, 2, 3, 4, 9, 20, lean
- `bridge/web/index.html` — finding 2 (toolbar → JSON), 8 (no change needed
  client-side if bridge issues opaque tokens)
- `index.ts` — findings 6, 14, 17
- `.gitignore` (root) — finding 20
- `bridge/package.json` — no change
- `bridge/web/` — no new files
- root `STRUCTURE.md`, `README.md`, `resources/architecture.md` — doc updates
- `scratchpad/` — new test file, old probe scripts deleted

No new dependencies. No new config. No new build step.

---

## Step 1 — fix the input path (findings 2, 3, 19) — `bridge/server.mjs`

One change, three findings. The WS `message` handler and `sendRaw` /
`sendNamed` become:

- **Delete** the `data.startsWith("{")` branch and the `JSON.parse` sniff.
  The raw-text channel is raw bytes, full stop. The only JSON kind is
  `{"type":"key","key":"..."}` for toolbar named keys — and the client
  already sends those (see Step 1b below for the toolbar change).
- **Delete** the `/[\x03\x1b]/` regex split. Every frame that is not a
  `{"type":"key"}` object goes through one `tmux send-keys -l` call with
  the raw bytes. tmux 3.8 delivers `\x1b` and `\x03` correctly (verified).
- **Make input strictly sequential per WS connection.** A dead pane or a
  slow `send-keys` must not let a later frame overtake an earlier one.
  Implement a per-connection promise chain: `inQueue = inQueue.then(() =>
  tmuxExec(...))`. No new module, no event emitter — a `let inQueue =
  Promise.resolve()` and a `send(fn)` helper that appends to it.
- **Named keys** (from `{"type":"key"}`) go through one `tmux send-keys`
  call with the key names (`Escape`, `C-c`, `Enter`, `Tab`). Same queue.
- **Update the file-top comment** in `server.mjs`: the split routing and
  the "send-keys -l swallows 0x1b/0x03" premise are gone. New comment:
  raw bytes → `send-keys -l` (tmux 3.8 passes control bytes); toolbar
  named keys → `send-keys <name>`. Both are queued per connection.

`web/index.html` toolbar change (finding 2):

- The toolbar buttons (`Esc`, `Ctrl+C`, `Enter`, `Alt+Enter`, `Tab`,
  arrows) currently send raw byte strings (`KEY_BYTES`). Change them to
  send `{"type":"key","key":"<name>"}` JSON objects — the server already
  parses that shape (`m.type === "key"`), so the server side needs no new
  branch; it just stops needing the raw-byte sniff for toolbar keys.
  Arrows: `up`/`down`/`left`/`right` → `{"type":"key","key":"up"}` etc.
  Alt+Enter: `{"type":"key","key":"altenter"}` → server maps to
  `send-keys M-Enter` (tmux name) — verify the name exists in tmux 3.8;
  if not, fall back to `send-keys M-Enter` being wrong, use
  `send-keys C-m` for Enter and note that Alt+Enter from the toolbar
  becomes a plain Enter (acceptable; the keyboard path still sends
  `\x1b\r` raw and tmux delivers it as Alt+Enter).
- `term.onData` (keyboard input) keeps sending raw strings — the server
  now treats everything non-JSON as raw bytes, so arrows typed on a
  hardware keyboard (`\x1b[A`) arrive as one `send-keys -l` frame and
  tmux delivers `Esc [ A` in order = correct CSI Up.

Run: the new test suite (Step 7) must pass before this step is done.
If Step 7 is not yet written, the manual probes in `scratchpad/`
(`ws-test.mjs`, `ws-test2.mjs`) are the gate — run them against an
isolated `tmux -L` socket with the bridge on a random port.

Acceptance:
- Typing `{ "a": 1 }` in the phone types the literal text, not a Tab.
- Arrow keys (keyboard and toolbar) land as Up/Down/Left/Right in the
  pane, not as `Esc` + `[A` text.
- Ctrl+C from the keyboard and from the toolbar both interrupt the pane.
- A 50-char paste arrives in order (no scrambled frame).
- No `console.error` from `send-keys` on normal typing.

---

## Step 2 — fix the close endpoint (finding 1) — `bridge/server.mjs`

- Replace the `display-message` → `kill-session` pair with
  `tmux kill-pane -t <s.tmuxTarget>` (the registry already stores the
  pane target). Delete the `display-message` call and the
  `kill-session` call. Keep `registry.delete(closeId)` and the 200.
- If `kill-pane` fails because the pane is already gone, treat it as
  success (the liveness sweep will drop the registration).
- Update the confirm text in `web/index.html`: "The tmux pane is killed
  and pi exits." (already correct — the code now matches it.)
- Update `resources/architecture.md` close-endpoint note if it mentions
  session-kill.

Acceptance: killing one shared pane in a 2-pane session leaves the other
pane alive; the killed pane's registration disappears from `GET /sessions`.

---

## Step 3 — validate `tmuxSocket` on `POST /sessions` (finding 4) —
`bridge/server.mjs`

- In the `POST /sessions` handler, after reading the body: if
  `body.tmuxSocket` is set, it must be an absolute path. If it is not
  absolute, return 400. (The extension always sends an absolute path
  from `$TMUX`; a relative path is a bug or a probe.)
- This does not add auth (loopback == trusted is the documented model);
  it stops a local process from registering a pane on an arbitrary
  socket name that `tmux -S` would resolve relative to the bridge's CWD.
- Update the `POST /sessions` comment in `server.mjs` to say:
  loopback-only, `tmuxSocket` must be absolute.

No client change (the extension already sends absolute paths from `$TMUX`).

---

## Step 4 — per-pane keepalive timer (finding 6) — `index.ts`

- Move `keepAliveTimer` from module scope into the `session_start`
  closure (or a `Map<sessionId, timer>`). The current module-level
  singleton means a rapid shutdown→start (fork/resume) clears the timer
  and the 500 ms deregister can fire *after* the re-register, deleting
  the fresh registration.
- `scheduleDeregister`: capture the `regId()` at schedule time; in the
  timer callback, compare the current `regId()` to the captured one —
  if they differ, a re-register already happened; skip the DELETE.
- `session_shutdown`: clear only the timer for the pane that is shutting
  down (the `regId()` at shutdown time).
- No bridge change. The bridge's re-POST preserves `shared` already
  (verified in the code).

Acceptance: `/resume` and `/fork` in pi do not cause a >5 s blank in the
phone session list. (Manual test: resume a session, watch the phone.)

---

## Step 5 — handover PATCH (finding 14) — `index.ts`

- In `/mirror tmux`, the 25 s poll loop currently breaks on first
  `r.ok` and then does one fire-and-forget PATCH `shared:true`.
- Change: PATCH `shared:true` on **every** `r.ok` tick in the loop (not
  just the last), and after the loop, if the pane never registered, do
  one final PATCH before printing the URL. Delete the separate
  fire-and-forget PATCH after the loop (it is now redundant).
- The `.catch(() => {})` on the PATCH stays (bridge may be down; the
  keepalive will re-share on the next tick if `preserveShared` reads
  `shared:true` from the bridge — verify that path reads the *current*
  bridge state, not a stale closure).

Acceptance: `/mirror tmux` with a slow bridge (kill the bridge, let the
poll time out, restart the bridge) still ends with `shared:true` in the
bridge registry and the URL printed.

---

## Step 6 — delete the `/nix/store` scan from `index.ts` (finding 17)

- The extension passes `MIRROR_TMUX` to the bridge (verified in
  `ensureBridge`), so the bridge's `findTmuxBin` (which re-resolves on
  a vanished path) is the only place that needs the store scan.
- Delete the `/nix/store` readdir block from `index.ts` `findTmuxBin`.
  Keep: `MIRROR_TMUX` env, PATH scan, `"tmux"` last resort.
- Update the `findTmuxBin` comment in `index.ts`: the store scan is
  the bridge's job; the extension resolves via env/PATH and passes
  `MIRROR_TMUX` to the bridge.

Acceptance: in a Nix shell with tmux only in the store, `/mirror tmux`
still works (the PATH scan finds it in the shell; the store scan was
only a fallback for manual bridge starts, which the bridge now handles
itself).

---

## Step 7 — test suite (finding 7) — `scratchpad/` + `bridge/package.json`

One new file: `scratchpad/audit-test.mjs` (or move to a proper `test/`
dir if the repo gains one — for now `scratchpad/` per AGENTS.md).

- Start an isolated tmux server: `tmux -L <unique-name> new -d -s t
  'cat'` (or a small shell). The repo already documents this pattern.
- Start the bridge on a random port (pick a free port via
  `net.createServer` probe, or just use 42101–42109 and skip if
  busy).
- Drive the WS with the `ws` package (already a bridge dep).
- Assert, in order:
  1. size frame arrives within 1 s.
  2. input roundtrip: type a unique string, see it in a later frame.
  3. Esc byte: send `\x1b`, assert the pane's `cat` shows `^[` (i.e.
     the byte arrived).
  4. Ctrl+C byte: send `\x03` to a `cat` pane, assert the pane dies
     (the next capture tick reports `closed`).
  5. Arrow key: send `{"type":"key","key":"up"}`, assert the pane's
     `cat` shows `^[[A` (named `Up` → CSI bytes in order).
  6. JSON sniff: send the literal text `{"type":"key","key":"tab"}`,
     assert the pane shows the literal `{`, not a Tab.
  7. Paste order: send a 100-char string in one frame, assert it
     arrives in order in the next frame.
  8. Close kills the pane: register two panes in one session, kill one
     via `/close`, assert the other pane is still alive and the killed
     pane's registration is gone.
  9. Dead session dropped: kill the tmux server, wait 35 s, assert
     `GET /sessions` is empty.
- Kill the tmux server and the bridge on exit (finally block).
- `bridge/package.json`: add `"scripts": { "test": "node ../scratchpad/audit-test.mjs" }`
  (the script lives in `scratchpad/` per AGENTS.md; the `npm test`
  entry is a convenience, not a new build step).
- Delete the old probe scripts (`ws-test.mjs`, `ws-test2.mjs`,
  `ws-death.mjs`, `audit-esc-test.sh`) once the new suite covers them.

This is the gate for Steps 1 and 2: the suite must pass before those
steps are marked done.

---

## Step 8 — `readBody` cleanup (finding 9) — `bridge/server.mjs`

- In the `data` event handler, after `reject`, call
  `req.removeAllListeners("data"); req.destroy();`. One line.
- Keep the 1 MB cap (it is the only size limit on request bodies).

---

## Step 9 — `node_modules` out of git (finding 20)

- `echo "node_modules/" >> .gitignore` (root).
- `git rm -r --cached pi-tmux-mirror/bridge/node_modules` (keep on disk).
- `package-lock.json` stays committed (reproducible installs).
- README already says `npm install` for fresh clones — no README change.

---

## Step 10 — lean deletions — `bridge/server.mjs`

- `findNerdFonts`: delete the `ttf` scan, keep `woff2` only. The font
  is shipped as `woff2`; the `ttf` branch is dead unless the user swaps
  the font, and if they do, they swap the `@font-face` too.
- `serveFont`: delete the `otf` content-type branch (same reason).
- Net: ~5 lines deleted.

---

## Step 11 — docs — `STRUCTURE.md`, `README.md`,
`resources/architecture.md`

- `resources/architecture.md`: update the input-routing paragraph
  (split routing is gone; raw bytes → `send-keys -l`, toolbar → named
  keys, both queued per connection). Update the close-endpoint note
  (pane, not session). Update the `tmuxSocket` note (must be absolute).
- `README.md`: update the "Input:" bullet (same change). Update the
  known-limits section if the Alt+Enter toolbar behavior changed
  (Step 1 fallback).
- `STRUCTURE.md`: no file add/remove, but the "Conventions" section
  mentions the bridge's polling — no change needed. Update the file
  listing if `scratchpad/audit-test.mjs` is considered a product file
  (it is not — it is a test script, same status as the old probes).

---

## Step 12 — commit

- Ask the user for confirmation (AGENTS.md §7).
- Commit message: "Fix input routing, close endpoint, registry validation;
  add test suite; drop node_modules from git" (or split into two commits
  if the user prefers: one for the code fixes, one for the test suite +
  hygiene).
- After a confirmed commit: delete `scratchpad/*` (all probe scripts and
  the new test script — per AGENTS.md §7, the scratchpad is cleared after
  a successful commit).

---

## Explicitly out of scope (from the audit, not implementing)

- Finding 8 (opaque login tokens): the architecture doc accepts plain
  HTTP inside the tunnel; the token-in-query is a consequence of that
  acceptance. Implementing opaque tokens adds a `Set of activeTokens`
  and a logout endpoint — that is new surface, not a fix. If the user
  wants it, it is a separate plan.
- Finding 12 (bind `127.0.0.1` by default): the current deployment
  relies on the host's LAN IP reaching the bridge; changing the bind
  default breaks the phone without a tunnel-forwarding rule. That is a
  deployment change, not a code fix.
- Finding 15 (per-session xterm instances): UX nicety, not a bug.
- Finding 16 (log rotation): the bridge log is small per line; the
  failure marker is once per start attempt. Not worth a rotation
  implementation.
- Finding 11 (`serveFont` reads the font per request): the browser
  caches it (`immutable`); the first request per browser reads ~2 MB.
  Not a hot path.
- Finding 13 (handover poll loop blocks the pi event loop): verified
  not a finding (`fetch` is async; the event loop is not blocked).

## Risks / open questions

- Step 1 Alt+Enter from the toolbar: tmux 3.8 named key for Alt+Enter
  is `M-Enter` (verify; if not, the fallback is plain Enter and the
  README known-limits section gets a line).
- Step 4 per-pane timer: if pi's `session_shutdown` fires without a
  `regId()` (pane already gone), the timer is not cleared — the
  `unref` on the timer means the process exits cleanly, but the timer
  holds a reference to the old `ctx`. The `Map` keyed by `regId()`
  handles this: on shutdown, delete the entry for the current `regId()`;
  if `regId()` is null, clear all entries (the process is shutting down
  anyway).
- Step 7 test port: if 42101–42109 are all busy, the test fails with a
  clear message (not a silent skip). The suite is meant to run on a
  dev machine, not in CI, for now.
