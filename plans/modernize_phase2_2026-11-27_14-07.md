---
type: plan
updated: 2026-12-05
---

# Modernize phase 2 — phone workflow, slash commands, UI polish

Date: 2026-11-27 14:07

Goal: implement every phase-1 modernization proposal EXCEPT B1 (command
palette), keeping all basic functionality: capture-pane polling, line-diff,
read-only xterm, composer-only input, single shared password, no build step,
no CDN, no new dependencies.

## Scope & principles

- Additive only. No changes to existing frame kinds, REST endpoints, or the
  auth model. New WS frames/endpoints are additive.
- Same workflow as phase 1: `cd pi-tmux-mirror/bridge && npm test` after every
  task that touches bridge code; test suite must pass before "done".
- Update STRUCTURE.md (and README where behavior changes) in the same step a
  module/behavior is added.
- B1 (⌘K-style command palette) is explicitly out — user veto.

## Task A1 — Scrollback on connect

**Why:** known limit — the phone never saw what happened before connect.

- [ ] A1.1 `registry.mjs`: at connect, before `sendFullFrame(s)`, run an extra
      capture `tmux capture-pane -p -e -S -<H> -t <pane>` (H = 200, a named
      const in registry.mjs). Verified on tmux 3.8: `-S -N` returns exactly
      N history lines + the visible rows (a 24-row pane with 300 history
      lines, `-S -25` → 49 lines, first line = 254).
- [ ] A1.2 Strip the capture's LAST `rows` lines (the visible part — the
      full frame redraws them; keeping them would double-render) and send
      the remainder to the NEW client only (not `broadcast` — other clients
      already render). One plain text frame, ANSI lines joined with `\r\n`
      (no row positioning — xterm scrolls them into scrollback).
- [ ] A1.3 Then `sendFullFrame(s)` as today. Capture failure (pane dead) =
      same path as today (`closed`); a capture that returns fewer than H+rows
      lines is fine (send whatever history exists).
- [ ] A1.4 `web/index.html`: nothing to change client-side (xterm
      scrollback 10000 already holds it).
- [ ] A1.5 Test: pane scrolls 300 lines before a client connects; client
      asserts the first captured history lines are reachable by writing
      nothing + inspecting... (xterm scrollback isn't observable over the
      wire) → assert instead: the connect sequence for the new client
      contains the history frame (the test's WS sees raw frames; assert the
      frame count/shape: history frame is plain text without `\x1b[H` row
      positioning and precedes the full frame).
- [ ] A1.6 README "Known limits": scrollback bullet → "last 200 lines are
      sent on connect; older history is not mirrored".

## Task A2 — Session visibility toggle + actions from the phone

**Why:** `/mirror-name`/✕ exist; "hide this pane from the phone" needs the
phone-side action, and the header rename/close targets "the selected
session" blindly.

- [x] A2.1 No REST change: `PATCH /sessions/:id` already accepts token auth
      AND sets `shared` (verified in server.mjs — the web rename uses this).
- [x] A2.2 `web/index.html`: replace the blind `#rename`/`#close` header
      buttons with a single "⋯" (session actions) button that opens the
      C1 bottom sheet (this task and C1 are implemented together; A2.2 lands
      as part of the sheet's per-session rows): per-row actions
      ✎ rename · ✱ hide · ✕ close.
      - ✱ hide = `PATCH {shared:false}` (the session drops out of the list
        via `broadcastSessions()` — client sees it disappear).
      - ✎ rename = current `prompt()` flow.
      - ✕ close = current confirm + POST `/close`.
- [x] A2.3 Header keeps `⟳` (refresh) — it becomes the "open the sheet"
      affordance (single header button; C1 owns the final header shape).
- [x] A2.4 Test: `PATCH {shared:false}` from a token-authed client → the
      session disappears from a second connected client's pushed
      `{type:"sessions"}` frame. (Already covered verbatim by the phase-1
      test "unshare pushed to connected clients" — no new assertion needed;)
      verified by re-running the suite.)

## Task A3 — Composer history chips

**Why:** re-sending `/compact`, `/model ...` etc. is a re-type today.

- [ ] A3.1 `web/index.html`: localStorage key `mirror-history` = array of
      last 8 non-empty sent drafts (dedupe consecutive, newest first).
      Written in `sendComposer()` AFTER the bytes are sent (never before —
      same failure mode as the existing premature-clear bug the guard
      prevents).
- [ ] A3.2 Render as a horizontal chip row between toolbar and
      composer-wrap (only when non-empty; hidden otherwise). Chip tap →
      fill composer (does NOT submit — the send invariant: chips are
      frictionless *re-entry*, Enter/Send still submits).
- [ ] A3.3 Chips re-render when the list changes (send). No WS/network
      involved — pure client state.
- [ ] A3.4 No test (client-only, no server behavior; consistent with the
      existing "no JS unit harness for index.html" — `node --check` on the
      module script, manual smoke in the verification pass).

## Task A4 — Unread indicator (document title badge)

**Why:** on a PWA home-screen icon, "the pane changed while I was elsewhere"
is the main push-free notification possible.

- [ ] A4.1 `web/index.html`: track `unread = false`; on `ws.onmessage`
      (any frame) while `document.hidden || !document.hasFocus()`, set
      `unread = true` and `document.title = "● pi mirror"` (base title
      without dot stored in a const). On `visibilitychange`→visible /
      `focus` / user tap in the term area: clear flag + restore title.
- [ ] A4.2 `manifest.json`: add `"id": "/"` (stable identity, recommended
      for PWAs; currently inferred from start_url) — no other manifest
      change.
- [ ] A4.3 No test (client-only).

## Task A5 — Busy / waiting indicator

**Why:** "is pi thinking, or is it waiting for me?" is the question the
user asks most on the phone.

- [ ] A5.1 `web/index.html`: `lastChange = Date.now()` on every screen
      frame (ANSI diffs AND size frames count as "alive"); the existing
      10 s `setInterval` (already present for session refresh) also runs a
      1 s state check:
      - **busy**: `Date.now() - lastChange < 3000` (screen changed within
        3 s) → header dot shows a blue pulse (CSS animation on
        `--accent-blue`).
      - **idle/warning**: no change for 60 s → amber dot (same color as
        the "reconnecting" one-off).
      - **fresh**: a change arrived → back to green (open) state.
      - WS not open → existing `down`/`reconnecting` states win (they are
        about the connection, this is about the pane).
- [ ] A5.2 The indicator is the EXISTING `#dot`'s state machine extended
      (no new element): states gain `.busy` (blue pulse) and `.idle`
      (amber). The status text next to it is unchanged.
- [ ] A5.3 Constants (3 s / 60 s) as named consts at the top of the
      module script with a comment.
- [ ] A5.4 No test (client-only; the heuristic deliberately has no
      server-side parsing of pi's UI — that's the fragile part we avoid).

## Task B2 — Caret-aware completion for hint-bearing commands

**Why:** `/mirror-name` completes to `/mirror-name ` — the user then types
the name; today the cursor sits at the end of the whole field, which is
right, but multi-token drafts make it wrong (cursor is lost when the
field is replaced).

- [ ] B2.1 `web/commands.js`: `buildCompletion(cmd)` →
      `{ text, caret }` (text as today: `/name` + " " when
      `argumentHint` is non-empty). Caret rule: text.length if the
      composer was EMPTY before completion, else the composer's
      first-token end (the caret lands right after `/name`, before any
      existing draft — the draft is an ARGUMENT, the command just got
      filled). Keep the exported signature compatible: return the object
      (callers updated in the same edit).
- [ ] B2.2 `web/index.html`: `completeCmd()` sets `composer.value` and
      `composer.setSelectionRange(caret, caret)`.
- [ ] B2.3 `test/bridge.test.mjs`: update the `buildCompletion` contract
      tests for the `{text, caret}` shape (the pure-helper contract
      tests — extend, don't replace).

## Task B3 — `/mirror-share` (share without starting)

**Why:** pair to `/mirror-stop`; unsharing from the phone (A2) leaves pi
without a clean "share again" from inside.

- [ ] B3.1 `index.ts`: `reg("mirror-share", ...)` modeled on
      `/mirror-stop` (read its handler, lines ~388–407):
      - not in tmux → error notify.
      - `ensureBridge(ctx.cwd)` → if not up: share ANYWAY via POST
        `shared:true`? No — the bridge must be running for the phone to
        see it. So: bridge down → same error as /mirror-stop ("bridge could
        not be started").
      - `POST /sessions` full re-registration body EXACTLY as
        /mirror-start builds it, with `shared: true`, then
        `PATCH {shared:true}` (mirrors /mirror-stop's POST+PATCH dance,
        inverted — a POST alone re-registers but does NOT flip a
        previously-false shared back to true without the PATCH; verified
        from the /mirror-stop comment).
      - Success notify: `mirroring ON for <regId>` + the phone URL
        (same URL text /mirror-start shows — reuse its exact format).
- [ ] B3.2 Manifest: the extension writes `~/.pi/mirror/commands.json`
      from the `reg()` registry at load — /mirror-share appears in the
      composer autocomplete automatically (no manifest code change; the
      bridge TTL cache picks it up on reload — the extension rewrites the
      file every pi start).
- [ ] B3.3 Test: the test's `reg`-driven list (if the extension manifest
      is faked in tests) is unaffected; add an assertion to the
      /mirror-start test path ONLY if one exists for the manifest shape
      (check `bridge.test.mjs`; if the test fakes `commands.json`, add
      "mirror-share" to the expected set).
- [ ] B3.4 README command table: add the `/mirror-share` row (and A2's
      "hide" is a phone action, no command table change).

## Task C1 — Bottom-sheet session picker (replaces the `<select>`)

**Why:** the native `<select>` is the last "old" element in the UI and it
can't show per-session state or actions.

- [x] C1.1 `web/index.html`: a fixed-position bottom sheet
      (`#sheet`, hidden by default, `inset` + backdrop): header "sessions",
      one row per shared session: name (+ dim cwd basename), a status dot
      (per-session: green if it's the current stream), and actions
      ✎ ✱ ✕ (A2.2). Tap row = open that session (same as `select` change).
- [x] C1.2 `renderSessions()` rewrites to build sheet rows (keep the
      function name and the "auto-switch to a listed session when the
      current one vanished" logic verbatim — it is load-bearing).
      `<select id="sessions">` and its change-listener are removed;
      everything reading `sel.value` (rename/close) moves to the sheet's
      `currentSession` — verified today those are the only readers
      (grep `sessions` in index.html before deleting).
- [x] C1.3 Open/close: the header `⟳` button opens it (it stays in the
      header — one button, dual meaning: tap = list, and it doubles as
      manual refresh since opening re-renders from the last pushed state
      + a `fetch` on open). Close: tap backdrop / ✕ (composer Esc rule
      unchanged — the composer's Esc keeps pane semantics).
- [x] C1.4 Header final shape: `π title · [⟳] · [dot] status` — rename/close
      icons gone from the header (moved into the sheet).
- [x] C1.5 No test for the DOM rewrite itself (client-only); the
      server-side part (A2.4) is tested. (`node --check` on the extracted
      inline module: parses clean; dead `#close` CSS rule removed.)

## Task C2 — Login screen polish

**Why:** the login card is a bare box next to a polished PWA.

- [ ] C2.1 `web/index.html`: login card gets the π tile (inline SVG copy
      of `icon.svg`, ~48 px, centered), a 1 px `--border` card, `--bg-panel`
      background, `border-radius: 12px`, padding. Title = "pi mirror" in
      the tile's green (`--accent`).
- [ ] C2.2 Below the button, one line of `--text-dim` 12 px:
      `password = cat ~/.pi/mirror/token` (the README already points users
      there; the login screen now says it too, so first-time phone users
      don't need the README open).
- [ ] C2.3 No functional change: same `#login`/`#password`/`#login-err`
      ids, same `doLogin` flow, same rate-limit UX (429 → "wrong password"
      text stays — the server doesn't distinguish, per the rate-limit
      design; no change).
- [ ] C2.4 No test.

## Task C3 — Toolbar refinement

**Why:** visual consistency; the toolbar buttons are the last un-tokenized
area.

- [ ] C3.1 `web/index.html` CSS: toolbar buttons → pill shape
      (`border-radius: 10px`, equal `height: 38px`), icon glyphs
      (Esc = "esc", ⏎ = "⏎", ↑/↓ as today), `gap: 8px`, no `max-width`
      cap (4 buttons fit every phone width at 13 px).
- [ ] C3.2 Status text + dot: unchanged positions (dot already before
      `#status` in the header; C3 only touches the toolbar strip).
- [ ] C3.3 No test (CSS only).

## Ordering & verification

Order: C1+A2 (one UI edit pass — the sheet owns the header actions) →
A1 (server) → B3 (extension) → B2 (client+test) → A3 → A4 → A5 → C2 → C3.
A1 is independent of the UI pass; do it second so the big UI edit is
already tested before server work.

Per-task verification:
- `cd pi-tmux-mirror/bridge && npm test` after A1, A2 (server part), B2,
  B3; full run before "done".
- Manual smoke (real phone/browser):
  1. Scroll 300 lines in the pane, connect → 200 lines of scrollback.
  2. Sheet: switch sessions, rename, hide (disappears), close.
  3. `/mirror-stop` → `/mirror-share` → visible again on the phone.
  4. Type `/mirror-name` → completes with caret after the name; retype a
     2nd token — caret stays sensible.
  5. Send 5 drafts → chips; tab away, run pi 5 s, come back →
     ●-title + busy dot sequence.
  6. Login screen: new browser profile → polished card, token hint.
- `curl -s http://127.0.0.1:30840/` → UI loads; no `console.error` in the
  page (open devtools on a desktop browser as the "phone" check).

## Out of scope (deliberately)

- B1 — command palette (user veto).
- Push notifications (Web Push needs a push service + cert — the tunnel
  already has TLS; revisit with real demand).
- Scrollback >200 lines on demand (pull-more / infinite scroll — the
  capture window is fixed for now; `-S -N` with N>200 is untested for
  perf on huge histories).
- Per-session busy parsing of pi's own UI text (fragile; the
  change-detection heuristic is the whole trick).
- Light theme, multi-user tokens, framework, build step (phase-1 out of
  scope, unchanged).
