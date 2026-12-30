# Web VII, ticket 02 — `files` frame: the phone learns about offers live

Source: `.scratch/07-file-offers/issues/02-files-frame-push.md`
(seams: the spec's pinned seams — #1 the real bridge over HTTP/WS in
`test/bridge.test.mjs` and #3 the pure client helper in
`test/bridge.test.mjs`'s `testFrames` — no new seams)

## Design

- New control frame kind `files`: `{"type":"files","offers":[...]}` — the
  FULL offer list, same payload shape as the offer-list GET
  (`{ offers: [...] }`).
- Fan-out is GLOBAL, per the session-list pattern (registry.mjs): to every
  connected client of every session, not per offering session — the client
  on session X must learn that session Y offered a file (it filters to its
  open stream itself).
- Emitted on every offer, replace, and drop — i.e. at the same lifecycle
  points where the registration/offer state changes:
  - offer + replace: POST /offers success (server.mjs — both create and
    replace return `ok: true`; no un-offer endpoint exists).
  - drop: DELETE /sessions, the /close endpoint, AND the liveness sweep.
- Pre-existing gap found while wiring this (ticket 01 design said the sweep
  drops offers, the implementation doesn't): the liveness sweep
  (registry.mjs) deleted the registration and closed clients but never
  called `dropSession`, so a pane that hard-died kept its offers in the
  registry (served until bridge restart) — a direct violation of "offers
  die with the registration". Fixed here: the sweep's drop path calls
  `dropSession` and pushes the frame, like the other drop points.
- The client's pure helper (`bridge/web/frames.js`) gains `files` in
  `CONTROL_TYPES`; every existing kind's classification is unchanged.
  `index.html` is untouched this ticket (no `files` handler yet — ticket 04
  builds the sheet; the page already renders unhandled control types as
  content, the protocol's existing inert behavior).
- No new deps, no new endpoints, no pane-side surface.

## Tests (TDD, red → green per slice)

1. **Pure helper (seam #3, `testFrames`)**: `files` frame classifies as
   control; `size` / `closed` / `sessions` / typed-verbatim
   `{"type":"key"}` / ESC / junk all unchanged.
2. **Pre-ticket inertness (seam #3, no client change)**: a local replica of
   the pre-ticket whitelist (size/closed/sessions, the classifier's
   algorithm verbatim) classifies the `files` frame as ANSI — the
   safety property the ticket pins.
3. **Global fan-out on offer (seam #1)**: clients connected to two DIFFERENT
   throwaway sessions both receive `files` when the second offers; the
   frame carries the full list, contents correct.
4. **Replace re-emits (seam #1)**: re-offer (same id) → new frame, same
   id/size, no duplicate row.
5. **Drop re-emits (seam #1)**: DELETE /sessions drops the offer AND re-
   pushes the list without it (cascade frame); the other session's offer
   survives.
6. **Pane-death drop + push (seam #1)**: a session offers, its pane is
   hard-killed; the liveness sweep drops the registration → offers are
   dropped AND a `files` frame arrives with the offer gone (the
   sweep-path fix, through the same 30 s sweep cycle the test already
   waits).
7. **Full suite green** (`npm run check`), then docs: STRUCTURE.md
   (offers.mjs line: + frame push; registry line: + files fan-out),
   GLOSSARY.md if a term changed (check), ticket status done.

## Status

- [x] Design settled (this file)
- [x] slice 1: classifier test (red) → `files` in CONTROL_TYPES (green)
- [x] slice 2: pre-ticket inertness test (pure, green once slice 1 lands)
- [x] slices 3–5: files frame on offer/replace/drop, global fan-out
- [x] slice 6: sweep drop + push (dropSession in the sweep)
- [x] docs + ticket resolve
