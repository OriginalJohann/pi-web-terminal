# Web V: autocomplete dropdown anchored to the composer's top edge (seam contract)

Grilling-with-docs session, 2026-12-29. Tightening of feature 03 (dropdown
placement) — which turned out to also fix a real gap: `#cmds` carried the UA
default `ul` margin (16px), and the seam anchor positions the margin edge,
so ~23px of terminal/panel showed between list and field despite the old
"flush" comment. Decisions, all user-confirmed:

- **Anchor**: the list's BOTTOM edge sits exactly on the composer's (the
  `#composer` textarea's) top edge — measured, not the wrapper's; `#cmds` gets
  `margin: 0` so the margin edge IS the visible edge. The list
  opens UPWARD over the terminal (unchanged direction; the only room a phone
  has). The seam is flush: no terminal (and no panel band) between list and
  field.
- **Coverage rule unchanged**: the list never covers the field; it covers
  terminal scrollback only, 180px cap + internal scroll kept.
- **Tracking**: re-anchor on every open/filter (existing), on window
  resize/rotation (existing listener), and on the composer's own resize via a
  new `ResizeObserver` on `#composer` (same pattern as `term-wrap`'s) —
  covers the 38→120px auto-grow even in the no-keystroke case. Keyboard
  show/hide is covered transitively: the viewport resize/rotation listeners
  fire.
- **Test contract** (feature 03 block in `test/web-ui.test.mjs`, browser-mode):
  seam flush asserted EXACTLY (list bottom == composer top, ±1px rounding) at
  the composer's minimum height AND after growth to the 120px cap (caret
  inside the first token, page's own input event), AND after a viewport
  change; the open list stays within its 180px cap; the soft invariant
  "field fully below the list (no cover)" is kept as the implied invariant.
- **Docs**: reword the feature 03 carrier in `STRUCTURE.md` + the placement
  comments in `bridge/web/index.html` to the precise seam contract.
  No ADR: reversible, documented in the suite.

## Status

- [x] `index.html`: anchor `#cmds` bottom to the `#composer` textarea's top
  edge; `ResizeObserver` on `#composer` → `anchorCmds`; reword the
  placement comments (CSS block + `anchorCmds`).
- [x] `test/web-ui.test.mjs` feature 03: exact-seam assertions (min height,
  grown to 120px, after a viewport change) + kept 180px cap assertion.
- [x] `STRUCTURE.md`: reword the feature 03 carrier line.
- [x] Gate: `npm run check`.
