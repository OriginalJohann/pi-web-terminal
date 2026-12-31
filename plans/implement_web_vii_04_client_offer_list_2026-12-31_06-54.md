# Web VII, ticket 04 — client offer-list logic (pure helpers)

Source: `.scratch/07-file-offers/issues/04-client-offer-list.md`
(seam: the spec's pinned seam #3 — client pure helpers: the shared helper
modules imported by both the page and node; prior art: `frames.js` /
`commands.js` tested in `test/bridge.test.mjs`'s `testFrames` /
`testCommands` — no new seams)

## Design

- New module `bridge/web/offers.js` — same convention as `frames.js` and
  `commands.js`: pure functions, no DOM, node-runnable (imported by
  `test/bridge.test.mjs`), importable by the page (`index.html`) when
  ticket 05 builds the button/sheet.
- Input: the FULL offer list in the public row shape (ticket 01 / the
  `GET /offers` seed / the `{"type":"files"}` frame payload):
  `{ id, name, size, offeredAt, session }` — the client never sees paths.
- Pure functions, no fetch / no DOM / no clock:
  - `offersFor(list, session)` — filter the full list to one session
    (the open stream's), list order preserved; absent/malformed list → `[]`.
  - `applyOffer(list, offer)` — the replace: upsert by `id`. Same id →
    one row with the fresh size/offered-at, never two (re-offer replaces,
    latest bytes win — the domain object is "this file, current"); new id
    → appended.
  - `dropOffer(list, id)` — the "gone" transition: a download 404 drops
    the row (file deleted/renamed on the machine).
  - `offerLight(list, session)` — the light state: lit ⇔ `offersFor`
    is non-empty. The grey+inert vs accent+clickable rendering is ticket
    05's UI concern; this is the derived state it renders.
- The "gone" acceptance (drop one of many → light stays lit; drop the last
  → light out) falls out of `dropOffer` + `offerLight` on the same data —
  no separate light state, nothing consumed.
- `index.html` untouched this ticket (no sheet yet — ticket 05); the
  frame-kind whitelist keeps ticket 02's state (`files` in
  `CONTROL_TYPES`, classification unchanged).
- No new deps, no endpoints, no bridge change.

## Tests (TDD, red → green per slice)

1. `offersFor`: exactly that session's offers; empty for a session with
   none; unaffected by other sessions' offers; null/absent list → `[]`.
2. `applyOffer`: re-offering the same id yields ONE row with the updated
   size/offered-at (never two); a different id appends without touching
   the existing row.
3. `dropOffer` + `offerLight`: dropping a row from a non-empty list keeps
   the rest AND reports the light lit; dropping the last row reports the
   light out; the light is a pure function of (list, session).
4. Full suite green (the one documented check command: `npm run check`).
