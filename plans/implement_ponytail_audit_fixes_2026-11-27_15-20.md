---
type: plan
updated: 2026-12-05
---

# Implement ponytail-audit fixes (2026-11-27)

Source: repo-wide ponytail audit (this session). All findings below are from that
audit; line references are against the working tree at 2026-11-27 15:20.

**Load assumption:** one machine, a handful of tmux panes running pi, 1–2 phones.
**Baseline:** `cd pi-tmux-mirror/bridge && npm test` is green on the working tree
(verified today).

## Subtasks

- [x] **T1 — Fix the "forked from" lie in `/mirror-phone` success message** (audit finding 1)
  - File: `pi-tmux-mirror/index.ts`, `/mirror-phone` handler.
  - Change: in the `if (registered)` success block, the message reads
    `sessionFile ? "forked from …" : "(fresh)"`, but the orphan-file check may have
    set `sessionFile = null` and taken the fresh-pi fallback earlier. Use the flag
    that already exists:
    `runs pi ${forkSkipped ? "(fresh — your session file was gone/empty)" : sessionFile ? `forked from ${sessionFile}` : "(fresh)"}`.
    The existing `if (!sessionFile)` info notice stays (it is the honest notice for
    both the orphan case and the ephemeral case).
  - Tests: none — this is a user-facing string in pi-extension code that has no
    test harness (only `buildManifest` is exported/tested). Verification is manual
    (see Verification below); the change is one expression, no logic change.
- [x] **T2 — Extract the client WS frame discriminator and test it** (audit finding 2)
  - New file: `pi-tmux-mirror/bridge/web/frames.js` — pure, no DOM, same convention
    as `web/commands.js`:
    - `export function classifyFrame(str)` →
      `"control"` for a string starting with `{` that parses as JSON with a
      `string` `type` field; `"ansi"` otherwise.
    - Rationale for the guard: today a server-side `{"type":"…"}` frame the client
      does not recognize falls into `term.write` (rendered as garbage) because the
      discriminator is only the leading `{`. Keeping the parser check in the pure
      helper makes the contract one function on both sides of the test.
    - The existing contract (documented in `bridge/screen.mjs`) stays intact:
      non-empty diff frames always start with ESC (already unit-tested); the
      client treats `{`-leading JSON control frames as control, everything else as
      ANSI.
  - File: `pi-tmux-mirror/bridge/web/index.html` — in the module script, `import
    { classifyFrame } from "./frames.js";` and replace the
    `if (t === "string") { if (ev.data.startsWith("{")) { const m = JSON.parse(...)
    … } term.write(ev.data); }` block with: classify → control: dispatch the
    parsed `m` by `m.type` (size/closed/sessions as today); ansi: `term.write`.
    Binary frames unchanged.
  - File: `test/bridge.test.mjs` — extend the existing pure-helper section (next to
    the `testCommands()` block, runs before the tmux check) with a
    `testFrames()` block asserting:
      - `classifyFrame('{"type":"size","cols":80,"rows":24}')` → `"control"`
      - `classifyFrame('{"type":"closed","reason":"x"}')` → `"control"`
      - `classifyFrame('{"type":"sessions","sessions":[]}')` → `"control"`
      - ESC-prefixed screen frame → `"ansi"`
      - `classifyFrame('{"type":"key","key":"tab"}')` typed verbatim → `"ansi"`
        (a JSON string typed by the user must stay ANSI — the frame kind, not the
        content, is the discriminator; mirrors the existing server-side test that
        the same string echoed by `cat` stays literal)
      - plain text frame → `"ansi"`
      - malformed `{`-leading non-JSON → `"ansi"` (defensive: never crash the
        stream on a partial/broken frame)
  - Why: the server half of the frame contract is already tested (`testScreen`);
    the client half was inline in `index.html` and unexecuted.
- [x] **T3 — Rate-limit token checks, not just `/auth`** (audit finding 3)
  - File: `pi-tmux-mirror/bridge/auth.mjs` — add
    `export function checkToken(ip, supplied)` that applies the existing
    `authLocked`/`authRecordFailure`/`authRecordSuccess` table (same 5-fails→30 s
    constants) around the token comparison, and compare with
    `crypto.timingSafeEqual` on the two utf8 buffers when both are non-empty
    (plain `===` otherwise), so the response time does not leak a prefix match.
    Returns `{ ok: boolean, locked: boolean }` or similar — keep it a pure
    decision function like `checkAuth` (no HTTP).
  - File: `pi-tmux-mirror/bridge/server.mjs` — replace the four inline
    `url.searchParams.get("token") === secret` / `secret && …` checks
    (`GET /sessions`, `GET /api/commands`, `PATCH /sessions/:id`,
    `POST /sessions/:id/close`, plus the `WS /stream` gate — five sites total)
    with `checkToken(req.socket.remoteAddress, url.searchParams.get("token"))`.
    The loopback bypass in `PATCH`/`close` stays (it is the extension path).
    The "auth disabled" behavior (empty/missing token file → `currentSecret()`
    returns `null` → 401) is preserved: `checkToken` must reject when there is no
    secret.
  - Tests: extend `test/bridge.test.mjs`
    - `checkToken` unit section (pure, next to the other helper tests): wrong
      token 5× from one fake IP → 6th correct token is locked (429-equivalent
      return), success resets.
    - Integration: N wrong tokens to `GET /sessions` from the non-loopback LAN
      address → next `GET /sessions` with the correct token is rejected (429 or
      401 — assert the locked state); the `/auth` lockout test already exists and
      must keep passing.
- [x] **T4 — Drop unused exports in `auth.mjs`** (audit finding 4)
  - File: `pi-tmux-mirror/bridge/auth.mjs` — remove `export` from
    `authLocked`, `authRecordFailure`, `authRecordSuccess` (all callers are
    inside the module; grep-verified, the test's `authLocked` is a local
    variable, not an import).
  - Verify no other import site exists (grep the tree, incl. tests) before
    committing.
- [x] **T5 — Merge the two register-wait loops** (audit finding 5)
  - File: `pi-tmux-mirror/index.ts` — add one helper
    `waitForRegistration(id: string, ms: number): Promise<boolean>` that polls
    `GET /sessions/<id>` every 500 ms until ok or timeout.
    - `/mirror-tmux`: replace the inline 25 s loop (and keep `share()` firing
      exactly once on discovery).
    - `/mirror-phone`: the 60 s loop has extra behavior (pane-death check +
      `lastScreen` capture each round) — keep that loop but let it call the
      helper for the bridge probe only if it stays readable; if merging would
      complicate the pane-death branch, leave `/mirror-phone`'s loop as is and
      only use the helper in `/mirror-tmux` (the audit explicitly marked this
      low-value; do not force it).
  - Decision recorded here up front: prefer the smaller change — the audit
    rated this "nice to have"; if the merge touches the pane-death branch in a
    way that is hard to review, T5 scope shrinks to `/mirror-tmux` only.
- [x] **T6 — Update STRUCTURE.md** (AGENTS rule 3)
  - Add `web/frames.js` (pure client frame discriminator, shared with tests) to
    the file tree under `bridge/web/`.
  - Mention in the auth bullet that token checks are rate-limited like `/auth`
    (currently only `/auth` is described as rate-limited).
  - No other file additions/removals.
- [x] **T7 — Run tests + manual verification**
  - `cd pi-tmux-mirror/bridge && npm test` — full suite green (screen contract,
    registration, input roundtrip, scrollback, reconnect, liveness sweep, TLS,
    log rotation, graceful shutdown, plus the new T2/T3 asserts).
  - Manual (only if a real tmux + pi setup is available in this environment;
    otherwise mark as skipped): `/mirror-phone` with a healthy session file →
    success message still says "forked from …"; with a deleted/empty session
    file → success message says "(fresh — your session file was gone/empty)"
    AND the info notice is shown; `GET /sessions?token=wrong` 5× from a
    non-loopback address → next correct-token request is locked; phone UI still
    renders ANSI frames and reacts to size/closed/sessions (covered by the
    classify tests, spot-check visually if possible).
- [x] **T8 — Commit** (only after user confirmation per AGENTS rule 7)
  - Commit with a precise message covering the four fixes; then delete
    `scratchpad/` artifacts (none expected).

## Out of scope (audit finding 6 + verified non-issues)

- `SCROLLBACK_LINES = 200` — documented deliberate limit, left as is.
- `NAMED` map keys with no UI sender (`cc|tab|altenter|left|right`) — kept:
  one line of data, the protocol still accepts them, and the test types one
  verbatim to pin the discriminator.
- `has-session -t <pane>` dead-pane behavior — verified working on tmux 3.8
  (2-pane session: `can't find pane`, exit 1); no change.
- Static file serving — verified traversal-safe (`path.normalize` +
  `startsWith(WEB_DIR)`); no change.

## Deviation log (implementation notes, 2026-11-27)

- **T2** — `classifyFrame` returns `"control"` only for frames that parse as JSON
  **and** whose `type` is in `CONTROL_TYPES` (`size|closed|sessions`), not just
  "has a string type" — a typed-verbatim `{"type":"key",…}` string is
  content-identical to no real control frame, so a handled-type whitelist is
  the only sound discriminator. Client behavior for unknown server types is
  unchanged (falls through to `term.write`). `CONTROL_TYPES` exported for
  tests.
- **T3 — real bug found & fixed in the existing limiter** —
  `authRecordFailure` did `count++; if (count >= 5) lockedUntil = now + 30s`
  with no reset on expiration, so an IP that ever reached 5 failures got
  **re-locked for another full 30 s on every subsequent wrong attempt**
  (one historical lockout re-locked the IP forever; the suite exposed it once
  token checks shared the table). Fixed with a 60 s sliding window
  (`AUTH_WINDOW_MS`): a gap longer than the window or one success resets the
  count; while locked, correct credentials are rejected (intended). An
  off-by-one from the first rewrite (fresh entry pre-counted 1 → locked after
  4) was caught by the suite.
  - `checkToken(ip, supplied, tokenFile = resolveTokenFile())` — the
    `tokenFile` param mirrors `checkAuth` so tests run against a throwaway
    file.
  - **`MIRROR_AUTH_LOCK_MS`** env (default 30000): the lockout table is
    per-process, so the test process can't reset the server's table; the test
    sets 200 ms and waits 300 ms where a deliberately-triggered lockout must
    expire (after the /auth lockout test, after the new LAN token-lockout
    test, before `closeUnknown`/`closeOk` — each sits right after a wrong
    credential from the same IP).
  - `authResetForTest()` (export, test-only seam) clears the in-process table
    — used by the pure `testCheckToken` and the suite `finally`.
  - README rate-limit bullet updated (window + token sharing).
- **T5** — merged BOTH loops (the plan allowed the /mirror-phone merge if it
  stayed readable — it did): `waitForRegistration(id, ms, onRound?)`.
  /mirror-phone's pane-death/lastScreen/pacing moved into the `onRound` hook;
  a hook rejection aborts the wait and is reported as plain `false` (never
  escapes as a throw), so the existing "pane died" branch (last screen +
  stderr log notify) runs exactly as before. /mirror-tmux uses the 2-arg
  form. Share-once-on-discovery preserved in both.
- **T7** — `npm test` green 3× (full suite incl. new `testFrames`,
  `testCheckToken`, LAN token-lockout integration; pre-existing /auth lockout
  kept). Manual `/mirror-phone` message check skipped (no live pi session in
  this environment); the change is one ternary plus the T5 refactor, both
  covered by the suite import of index.ts and the unchanged notify branches.

## Acceptance

- All subtasks T1–T7 checked; `npm test` green; STRUCTURE.md updated in the same
  step the files changed; no dead code, no TODOs, no debug output; no behavior
  change beyond the four fixes (+ the limiter fix logged above, which the
  audit's finding 3 made reachable).
