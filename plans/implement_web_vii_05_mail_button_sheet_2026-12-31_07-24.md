# Web VII, ticket 05 — mail button + file sheet in the phone UI

Source: `.scratch/07-file-offers/issues/05-mail-button-and-sheet.md`
(seam: the spec's pinned seam #4 — Web UI in a real browser against the same
test bridge, with the page's own HTTP-level fallback for installs without a
browser; prior art: the current `test/web-ui.test.mjs` browser/HTTP modes.
The list logic is ticket 04's pure helpers (`bridge/web/offers.js`) —
ticket 05 only renders and wires.)

## Design

All changes are in `bridge/web/index.html` (the one client file) plus the
test file. No new asset, no new dep, no new endpoint, no bridge change — the
two data sources the spec pins already exist:

- **Mail button** in the top bar next to the session button (`#refresh`):
  `<button id="files-btn" title="offered files">✉</button>` — `✉` (U+2709
  ENVELOPE), the same convention as the existing header glyphs (⟳ ✎ ✱ ✕):
  a mail symbol that is in the bundled Nerd Font's base coverage (JetBrains
  Mono), so no new asset / no new dep.
- **State is derived, never stored.** One variable `offerList` = the FULL
  offer list (the public row shape `{ id, name, size, offeredAt, session }`,
  the exact `GET /offers` payload / `{"type":"files"}` frame payload — the
  client never sees paths). Two data sources, both already wired elsewhere:
  - connect-time **seed**: `GET /offers` (fetched like `/sessions` /
    `/api/commands` after auth; on `init()` and `doLogin()`).
  - **live**: the `files` frame is classified control (ticket 02 whitelisted
    it in `frames.js`) and handled in `ws.onmessage`: `offerList =
    m.offers || []; renderOffers();` — the light-up happens live, while the
    pane streams, with no client fetch.
  The light and the list are the SAME data:
  `offerLight(offerList, currentSession)` (ticket 04) drives the button
  state; `offersFor(offerList, currentSession)` (ticket 04) drives the rows.
- **Button state (derived):**
  - `offerLight` true → class `lit`: accent glyph + tappable.
  - false → class `off`: grey glyph + `pointer-events: none` (pointer-inert,
    unclickable, no sheet reachable) + `cursor: default`. "No files" is
    expressed once, by the symbol.
- **File sheet** — the session sheet's component pattern (bottom sheet,
  `✕` close, backdrop close): `#files-backdrop` + `#files-sheet` with a
  `sheet-head` ("offered files" + `#files-x`) and `#files-list`. The sheet
  can only open non-empty (tapping the lit button implies ≥1 row; there is
  no placeholder row and no empty state).
  - Rows = `offersFor(offerList, currentSession)` (the open stream ONLY —
    other sessions' offers are structurally absent). Each row shows
    **name**, **size** (human-readable, e.g. `12.3 KiB`), **offered-at**
    (the offer's timestamp rendered from the ISO string).
  - **Row tap → download**: fetch `GET /offers/:id` with the page's token
    (`fetch(..., { headers: { Authorization: ... } })` — same token the page
    holds; the bridge accepts the `?token=` query the page uses elsewhere, so
    the page fetches `?token=...`), then save via an object-URL download
    (`URL.createObjectURL(blob)` + a temporary `<a download>` click).
  - **404 (file gone)**: `dropOffer(offerList, id)` then `renderOffers()` —
    the row drops and the light re-evaluates (grey+inert when it was the
    last). No retry affordance. (The bridge re-stats at serve time, so a
    deleted/renamed file 404s; the client treats that 404 as "gone".)
- **Session switch is a re-filter, no fetch:** `openStream()` already sets
  `currentSession`; the offer list is shared, so switching just re-runs
  `renderOffers()` against the new `currentSession` — no network round trip
  (the spec's "no visible fetch"). The `files` frame keeps it fresh either
  way.

No new pure helper is needed: `offersFor` / `applyOffer` / `dropOffer` /
`offerLight` already exist and are unit-tested (ticket 04). The replace path
(`applyOffer`) is used when a `files` frame or the seed arrives: the page
replaces its whole list (the frame carries the FULL list), so it assigns
`offerList = list` directly (the bridge already replaced server-side);
`applyOffer` is used by the test to reason about re-offer, and is what a
single-offer frame would need — but the frame is full-list, so assignment is
the correct client move.

## Tests (TDD, red → green per slice)

Same file, both modes (browser preferred, HTTP-level fallback), against the
same test bridge. A new shared session is NOT needed: the test drives ONE
registered shared pane (`web-test`), and the offer pipeline (POST /offers
loopback) targets that session id. The offer FILE is a temp file the test
writes with known bytes; the download is asserted byte-identical against
that same file.

1. **Grey+inert baseline / lit+tappable** (acceptance 1): fresh page, no
   offers → `#files-btn` present, grey (`.off`), unclickable (asserted in the
   real browser: the click is inert — no `#files-sheet` appears, and the
   element is pointer-inert); after POST /offers → lit (`.lit`) and
   tappable.
2. **Live light-up** (acceptance 2): with the stream open, POST /offers
   (the bridge fans out the `files` frame) → the button lights WITHOUT any
   client fetch (assert the button lit, and that no `GET /offers` request
   fired after the seed — the push is the source).
3. **Sheet rows** (acceptance 3): open the sheet → exactly the open
   stream's offers (name, size, offered-at each shown); a second offer on
   ANOTHER session id (registered via the test's session) is absent from the
   rows.
4. **Row tap downloads byte-identical** (acceptance 4): tap a row → the
   bytes saved are byte-identical to the offered file (asserted against the
   same file the bridge serves — the test reads the file bytes and compares
   to the downloaded blob).
5. **Tap a gone file** (acceptance 5): delete the file after the offer →
   tap the row → the row drops, the light re-evaluates (grey+inert when it
   was the last), no retry UI.
6. **Session switch re-filter, no fetch** (acceptance 6): with offers for
   the open stream, switch session (or assert the re-filter path) → the new
   session's offers appear from the already-received list with NO network
   round trip for the list (asserted as before/after: the offer list is
   in-memory on the page; switching does not issue `GET /offers`).
7. **Full suite green** (the one documented check command: `npm run check`).

HTTP-mode fallback mirrors 1 (served page carries the mail button +
`/offers` fetch), 3 (the list source via the page's own `/offers`), and 5/6
at the HTTP level (the endpoint the page calls). DOM behaviour (button
state, sheet rows, download, 404 drop) is browser-mode only, per the
existing convention.

## Status (2026-12-31)

Implemented: `bridge/web/index.html` only (+146 lines — CSS, `#files-btn`,
`#files-sheet`/`#files-backdrop`, the offer state + render/seed/download
JS, the `files`-frame handler, the session-switch re-render, the
close-session re-evaluation) + `test/web-ui.test.mjs` (+250 lines — the
browser-mode block, subsections (a)–(g) covering acceptance 1–6, and the
HTTP-mode block covering the same page↔bridge contract: served-page
wiring, seed, POST, the full-list `files` frame fan-out to both sessions,
byte-exact GET /offers/:id + filename, 404-on-delete).

Verification (all without a browser, so none touches the dev box's RAM):

- `tsc --noEmit` — pass
- `oxlint --deny-warnings` — pass
- `node test/bridge.test.mjs` (pure helpers + bridge integration) — pass
- web-ui in **HTTP mode** (Playwright forced unavailable — no Chromium
  launch) — pass, incl. the ticket-05 offer block

Browser mode (acceptance 1–6 through the real page): **deferred to CI** —
the `.github` workflow installs Playwright + Chromium on a clean runner and
runs the documented check (`npm run check`). It could not run on the dev
box: the Playwright/Chromium path of this test ramps memory at ~1 GB/s and
OOM-kills the machine (which already carries other heavy processes). The
ramp's origin (my block vs. this box's Playwright/Chromium version vs. box
load) is unisolated; no more browser runs on this machine until that is
known, per the user's call.

Accepted: 2027-01-02 — the user tested file offering end-to-end on the phone
after 84afaa5 and confirmed it works; ticket 05 is done. The real-browser
run stays CI's check.
