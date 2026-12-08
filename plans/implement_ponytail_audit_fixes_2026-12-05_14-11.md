---
type: plan
updated: 2026-12-07
---

# Implement ponytail-audit fixes (2026-12-05)

Source: repo-wide ponytail-audit of this session (2026-12-05). All findings below
are from that audit; line references are against the working tree at
2026-12-05 14:11.

**Load assumption:** one machine, a handful of tmux panes running pi, 1–2 phones.

**Baseline:** `cd pi-tmux-mirror/bridge && npm test` is green on the working tree
(verified 2026-12-05).

**Findings this plan covers:** 1, 2 (must fix); 3, 4, 5, 6, 7 (should fix);
8, 9 (nice to have — included, both tiny). No dependency changes.

**Global rules for this plan:**
- English comments; every change gets a short "why" comment where the old
  behavior was non-obvious.
- Bridge-side changes: the existing integration suite
  (`test/bridge.test.mjs`, run via `cd pi-tmux-mirror/bridge && npm test`) must
  stay green after each subtask that touches the bridge.
- Extension-only changes have no automated harness: verify with the manual
  checklist in T9 (or the targeted check named per subtask).
- `STRUCTURE.md` is updated in the same step as the code it documents
  (AGENTS rule).
- Commit only after user confirmation (AGENTS rule); suggested message per
  subtask is given, final squash/split decided at commit time.
- `scratchpad/` for throwaway scripts only (e.g. the pane-height probe in T1).
  It is deleted after a confirmed commit (AGENTS rule).

---

## T1 — Fix scrollback duplicating the screen bottom (finding 1)

File: `pi-tmux-mirror/bridge/registry.mjs` — `sendHistoryFrame` (L204-217).

**Problem recap:** `rows` for the visible-screen slice comes from `s.lastSize`,
which is always `null` on connect (only the capture tick fills it, and it
starts after `deliverInitial` runs), so the fallback `24` is used. A 50x100
`/mirror-phone` pane therefore ships the last 76 visible lines inside the
plain-text history frame; after the screen frame those 76 lines duplicate at
the top of xterm scrollback.

**Change (smallest that works):**
1. In `sendHistoryFrame`, replace
   `const rows = s.lastSize ? s.lastSize.rows : 24;`
   with: use `s.lastSize?.rows` when set (reconnect into a running capture —
   free, no new call); otherwise query once per connect with the same
   format the capture tick already parses,
   `display-message -p -t <target> "#{window_height}"`,
   taking the last line and matching `/^(\d+)$/` (tick matches `WxH`; here
   only the height is needed, so query only `#{window_height}` — keep the
   same "last non-empty line" extraction style as tick).
2. Keep `24` as the fallback ONLY if that query fails (dead/hiccup pane), so
   the pre-fix behavior is preserved exactly for the failure case.
3. Failure must stay silent (`catch` → fallback), same as the existing
   `capture-pane` catch: a dead pane is reported by the normal capture-failure
   path, not here.
4. Update the function's header comment: the strip count is now the pane's
   real height (queried on connect), 24 only as last resort.

**Why this is safe:**
- One extra tmux call per WS connect, not per 150 ms tick — the connect path
  already does one `capture-pane -S -N`, so +1 call is negligible.
- `s.lastSize` set (mid-stream join) keeps the old zero-cost path.
- No protocol change: frame shape, order, and kind discriminator untouched.

**Tests:**
- Existing suite: the `hist` (limit 200) and `histdef` sections connect to
  24-row panes and keep asserting window bounds — they must stay green
  unchanged.
- Add ONE new assertion in the existing `hist` section (cheapest real
  coverage of the bug): after `histObs` is collected, also connect a client
  to the phone-shaped pane? — no: the `phone` pane is killed before `hist`
  runs. Instead extend the `phone` section: create it with 300 history
  lines (send `send-keys -l` of 300 numbered lines through its pane's
  `cat`, same as `hist` does), connect one stream client, and assert:
  - first text frame (plain, no ESC prefix) has ≤ 200 lines AND does NOT
    contain `histline 000` (limit respected), AND
  - its last line is NOT a visible-screen line: i.e. the frame ends at
    line N of the history, not at the bottom of the 100-row screen.
    Concrete, robust assert: the last line of the history frame must NOT
    appear in the first ESC screen frame's last 100 lines (the visible
    screen), except by legitimate history coincidence — simpler and exact:
    assert the history frame's line count + 100 (rows) equals
    `min(SCROLLBACK cap + 100, pane memory)` is NOT needed; the load-bearing
    assertion is: `historyLines.length <= 200` and the screen's first row
    text (`histphone 000`? — marker design below) is absent from the history
    frame.
  Use a distinct marker prefix (`phoneline NNN`, 300 lines). After connect,
  capture the two text frames (same pattern as `histObs`): assert
  `frame2 (screen) includes the screen's bottom marker` AND
  `frame1 (history) does NOT include the screen's bottom marker` — the old
  code fails exactly this (bottom 76 of 100 visible rows are in frame1).
- Kill the phone session after the assert (as the section already does).

**Manual check (phone/LAN):** `/mirror-phone` default (50x100), open on
phone, scroll up: the block directly above the live screen must be history
only — no copy of the screen's bottom 76 rows. (INSTRUCTIONS rule: notify
the user that this check needs a live pi + phone.)

Suggested commit: `Bridge: scrollback slice uses real pane height (fixes duplicated screen bottom on >24-row panes)`

---

## T2 — `logging: false` breaks the command manifest (finding 2)

File: `pi-tmux-mirror/index.ts` — `ensureBridge` spawn env (L197-201).

**Problem recap:** `MIRROR_STATE_DIR` is exported only when `logging` is on.
`commands.mjs` (L107-109) then reads the manifest from
`~/.pi/mirror/commands.json` while the extension writes
`<ext>/.runtime/commands.json` → with `logging: false`, `/api/commands`
returns no extension commands and the phone autocomplete misses all
`mirror-*` entries, silently.

**Change (one line + comment fix):**
1. In `ensureBridge`, export `MIRROR_STATE_DIR: BRIDGE_STATE_DIR`
   unconditionally (move it out of the `MIRROR_CFG.logging ?` spread).
2. Fix the surrounding comment: the state dir (manifest, and log when
   logging is on) is always exported; logging-off simply means the bridge
   writes no log file. The sentence "the state dir is never exported when
   logging is off" becomes false-by-design and must be rewritten, not
   left as a stale comment.

**Why this is safe:**
- `log.mjs` reads `MIRROR_STATE_DIR` only to derive the log path; with
  `MIRROR_LOGGING=0` the whole log stream is off, so the env var changes
  nothing there.
- `commands.mjs` already prefers `MIRROR_STATE_DIR` — the bridge starts
  reading the file the extension actually writes. No other consumer
  (grep-verified: log.mjs, commands.mjs only).

**Tests:**
- Existing suite: unchanged (it sets `MIRROR_HOME`/`MIRROR_STATE_DIR` via
  env it already controls; the logging-off log test asserts no log file —
  still true).
- Add a tiny assertion to the logging-off log block in `test/bridge.test.mjs`
  is NOT needed: the manifest-read path is bridge-side and env-driven,
  already exercised by the `/api/commands` section when the bridge HAS
  `MIRROR_STATE_DIR`. The regression this test would guard is the
  EXTENSION's env construction (no harness). So: manual check instead (below).

**Manual check:** `mirror.json` → `{"logging": false, "historyLimit": 20000}`;
restart pi + bridge; on the phone composer type `/mir` → `mirror-*`
commands appear. Restore `true` after. (Needs live pi; notify user.)

Suggested commit: `Extension: export MIRROR_STATE_DIR unconditionally (manifest now reaches the bridge with logging off)`

---

## T3 — One tmux wrapper for extension and bridge (finding 3)

Files: `pi-tmux-mirror/index.ts`, `pi-tmux-mirror/bridge/tmux.mjs`.

**Problem recap:** `index.ts` has its own `tmuxExec(socketPath, args)`
(5 s timeout, stderr-as-error, ENOENT hint) while `tmux.mjs` exports
`tmuxExec(s, args)` with identical semantics (`tmuxBase` uses only
`s.tmuxSocket`). Two implementations, drift risk.

**Change:**
1. `tmux.mjs:tmuxExec`: accept a session-like object as today; document in
   its header comment that it is the ONE tmux wrapper for both bridge and
   extension (callers pass `{ tmuxSocket }` — `tmuxTarget` is not part of
   the command, it is in `args`).
2. `index.ts`: delete the local `tmuxExec` and import `tmuxExec` from
   `./bridge/tmux.mjs` (already importing `findTmuxBin` from there).
3. Update the ~10 call sites from `tmuxExec(socket, [...])` to
   `tmuxExec({ tmuxSocket: socket }, [...])` (grep for `tmuxExec(` in
   index.ts: applyHistoryLimit, tmuxWindowInfo, registerWithBridge name
   query, /mirror-status info, /mirror-tmux list-panes, /mirror-phone
   list-panes/capture-pane, /mirror-phone-stop list-sessions/kill-session,
   /mirror-cleanup list-sessions/kill-server, tmuxPaneAlive).
4. Keep the ENOENT message quality: the shared wrapper's error for a
   vanished binary is `tmux not found` (ENOENT err) — the extension's old
   message added the "set MIRROR_TMUX" hint. Preserve that hint by
   enriching the message in `tmux.mjs` on ENOENT (the bridge already
   prints a clear hint at startup via `validateStartup`, so a slightly
   longer error string is fine for both callers).

**Why this is safe:** behavior-preserving; identical binary resolution
(both used `findTmuxBin()`), timeout, and stderr semantics. The test
suite does not import the extension's tmuxExec.

**Verification:** grep for `tmuxExec` — exactly one definition
(`tmux.mjs`). `npm test` green. Extension behavior: manual `/mirror-status`
inside tmux (notify user).

Suggested commit: `Extension: use the shared tmux wrapper from bridge/tmux.mjs (drop the local copy)`

---

## T4 — One pane-liveness probe (finding 4)

File: `pi-tmux-mirror/index.ts`.

**Problem recap:** `tmuxPaneAlive(socket, pane)` (L119-123) and the
`/mirror-phone` local `paneAlive` closure (L626) run the same
`display-message -p -t <pane> ""` probe.

**Change:**
1. Delete the `paneAlive` closure.
2. Its three call sites (L633, L641, L656) become
   `tmuxPaneAlive(socket, newPane)`.
3. Keep the "stale $TMUX" comment on `tmuxPaneAlive` (it explains WHY the
   probe exists); move the phrase "pane liveness" from the closure's
   comment into the call-site comment at L629.

**Verification:** `npm test` green (suite unaffected); grep shows one
`display-message -p -t` probe in index.ts. Manual: none beyond T3's.

Suggested commit: `Extension: single pane-liveness probe (drop the /mirror-phone closure)`
(Can be squashed with T3 — same file, same job.)

---

## T5 — Delete the `findNerdFonts` stub (finding 5)

File: `pi-tmux-mirror/bridge/server.mjs` (L75-95).

**Change:**
1. Delete `findNerdFonts()` and the `nerdFontCache` object.
2. In `serveFont`, compute the path directly:
   `path.join(path.dirname(fileURLToPath(import.meta.url)),
   kind === "bold" ? "nerdfont-bold.woff2" : "nerdfont.woff2")`
   (the `WEB_DIR` sibling; keep the existing `fs.existsSync` 404 branch,
   the `readFileSync`, and the immutable cache headers unchanged).
3. Keep the section comment (bundled WOFF2, no system font scanning),
   shortened to one line on `serveFont`.

**Verification:** `npm test` green (suite serves `/` and asserts CSP; font
routes are static — also curl `/font.woff2` once manually, or extend the
CSP assert block with a `GET /font.woff2` 200 check if trivial).

Suggested commit: `Bridge: inline nerd-font paths (delete findNerdFonts stub)`

---

## T6 — Test the extension contract it has already broken once (finding 6)

**Problem recap:** ~790 lines of extension (keep-alive re-POST, deregister
guard, handovers) have zero automated tests; only `buildManifest` is
covered. The shared-flag clobber was a real shipped regression
(`plans/implement_share_flag_audit_fixes_2026-11-26_11-00.md`).

**Scope (honest, smallest useful):** the extension runs inside pi (no
harness can spawn a fake pi cheaply), so full automation is out of scope.
This task:
1. **Pinned manual checklist** — add a `## Manual extension checks` section to
   `resources/architecture.md` (or README "Development & testing") with the
   five scenarios below, so the next change to `index.ts` has a named net:
   a. bridge restart → shared/name survive the 60 s keep-alive re-POST;
   b. `/mirror-name` → still present after the next keep-alive;
   c. `/new` inside the pane → session list keeps ONE entry, correctly
      shared (deregister guard), not "session ended";
   d. `quit` → entry disappears (deregister fires);
   e. `/mirror-start` → shared flips on, `/mirror-stop` → off.
2. **One new automated bridge-side assertion** (the contract the guard
   exists for, testable without pi): in `test/bridge.test.mjs`, extend the
   existing DELETE coverage — a DELETE that targets an id which has ALREADY
   been re-POSTed (i.e. the keep-alive landed first) must remove the
   CURRENT registration (this is exactly what the guard prevents on the
   extension side; the bridge side must behave deterministically: delete
   whatever is registered now). Assert 404/404-after on
   `GET /sessions/<id>` and that the capture loop stopped (connected client
   gets closed). ~10 lines in the existing suite.
3. **Keep** `buildManifest` unit test as-is.

**Verification:** `npm test` green including the new DELETE assertion.

Suggested commit: `Tests: pin extension lifecycle contract (manual checklist + DELETE-after-re-POST assertion)`

---

## T7 — Refresh `resources/architecture.md` (finding 7)

File: `resources/architecture.md`.

**Change (doc only, match the code after T1–T5 land):**
1. Header date + one line: "Superseded sections corrected; see commit log."
2. "Scrollback of the pane is not mirrored" → describe the implemented
   behavior: on connect the client receives the last `historyLimit`
   history lines as a plain-text frame, then the screen; limit from
   `mirror.json` (`historyLimit`, default 20000) which is also applied to
   the tmux server and to the client xterm scrollback (one key, three
   places).
3. "Scrollback 10000 in xterm" → config-driven (same value).
4. `/mirror-install [path]` copies to `~/.pi/mirror/bridge/` → no-op command
   (bridge ships in the extension dir; state in `<ext>/.runtime/`, token in
   `~/.pi/mirror/`).
5. State locations: `<ext>/.runtime/` = bridge.log (rotated 1 MB),
   bridge.pid, commands.json; `~/.pi/mirror/token` only for the secret.
6. Bridge-lifecycle bullet: log/pid paths updated to `.runtime/`; note
   `MIRROR_STATE_DIR` is always exported (post-T2).
7. Files section: add the module split (registry/auth/log/screen/commands/
   tmux/config) — it exists in STRUCTURE.md already; keep the doc in sync,
   do not duplicate STRUCTURE.md verbatim (one line each).
8. "Skipped (deliberate)" — remove the stale `/mirror-install` implication
   if present; add nothing new.

**Verification:** no code change; re-read top-to-bottom against
`pi-tmux-mirror/` after T1–T5 so no corrected claim is already stale.

Suggested commit: `Docs: architecture.md back in sync (scrollback, state dirs, module split)`

---

## T8 — Auth secret cache (finding 8, optional)

File: `pi-tmux-mirror/bridge/auth.mjs` — `currentSecret` (L25-30).

**Change (only if still wanted after T1–T7; 3 lines):**
- Cache `{ mtimeMs, value }` per token file; on call, `fs.statSync` —
  cheap; on mtime change (or first call) re-read. `ENOENT`/short content
  stays "null" as today (empty = auth disabled).
- Do NOT change `initAuth` (still runs once at bridge start).
- Tests: the throwaway-token tests cover behavior (they rewrite the file
  between bridges, not mid-process). Add one in-process assertion to
  `testCheckToken`-style coverage? — `currentSecret` is not exported;
  guard via `checkToken` against a throwaway file: write file, check
  ok, OVERWRITE the file with a new value, check old token now fails and
  new passes (mtime must actually change — write to a fresh inode:
  `fs.writeFileSync` truncates in place on some filesystems, so delete +
  recreate, and `await` a 1 ms sleep if mtimeMs resolution bites).
  Keep it small; skip the test only if it proves flaky on tmpfs.

**Why optional:** at the assumed load this is a micro-optimization; the
per-IP lockout already caps abuse. If it looks flaky in the test
environment, revert T8 and note it in the plan — nothing depends on it.

Suggested commit: `Bridge: cache the token file by mtime (live-change still works)`

---

## T9 — `/mirror-status` short-password wording (finding 9)

File: `pi-tmux-mirror/index.ts` — `passwordFileState` (L331-336).

**Change:**
- Missing file (read throws) → current text unchanged.
- File exists, content (trimmed) length 0 → "password file EMPTY — auth
  disabled until you set one" (already the case).
- File exists, 1–3 chars → NEW distinct text:
  "password set (N chars) — TOO SHORT: bridge ignores <4 chars, auth
  disabled" (matches `auth.mjs`'s `t.length >= 4` rule; quote the rule so
  the two files can't drift silently — or read the constant from
  `auth.mjs`? No: keep the literal, add a one-line comment pointing at
  `auth.mjs:currentSecret` so a threshold change touches both).
- ≥4 chars → unchanged.

**Verification:** manual — write a 2-char token, `/mirror-status`, read the
line; restore. (Or skip manual: the branch is a string pick; code review
+ the existing test suite is enough. Prefer the manual check if the user
is at the machine; it is 30 seconds.)

Suggested commit: `Extension: /mirror-status distinguishes too-short password from missing`

---

## Order of execution

1. **T1** (must fix, bridge) → full `npm test` green.
2. **T2** (must fix, extension) → manual check when a live pi is available.
3. **T3 + T4** together (same file, one review), then `npm test` + grep
   invariants (one `tmuxExec` definition, one liveness probe).
4. **T5** (bridge, tiny) → `npm test` green.
5. **T6** (tests) → `npm test` green.
6. **T7** (docs) after T1–T5 so nothing described is mid-change.
7. **T9** (tiny, extension) then **T8** (optional, last — revertable).
8. Final: full `npm test`, re-grep for the deleted symbols
   (`findNerdFonts`, local `tmuxExec` in index.ts, `paneAlive`),
   update `STRUCTURE.md` sections touched (tmux.mjs line, auth.mjs line),
   then ask the user to confirm the commit(s) and only after that clean
   `scratchpad/` (AGENTS rule).

## Out of scope (decided, not deferred)

- xterm.js vendor upgrade — product code, not audit scope.
- Any protocol change (frame kinds, endpoints) — none of the findings need it.
- Multi-machine / multi-user scaling — explicitly not this product
  (README: one machine, one shared password).
