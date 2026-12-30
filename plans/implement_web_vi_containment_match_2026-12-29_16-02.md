# Web VI — containment match rule for the composer autocomplete

Spec: `.scratch/06-autocomplete-containment-match/spec.md` (ticket
`01-containment-match-rule`). Feature 06.

Seams (pre-agreed in the spec, grilling-with-docs 2026-12-29):
- **Unit seam** — the pure `matchCommands` in `bridge/web/commands.js`,
  pinned in `test/bridge.test.mjs` (the unit-home of the pure helpers).
- **Browser seam** — the existing slash-dropdown block in
  `test/web-ui.test.mjs`: rows driven through the page's own
  `/api/commands` endpoint and the SAME imported `matchCommands` (the
  test stops re-implementing the rule in `expectedMatchRows`), with the
  seed data reshaped so containment and prefix yield DIFFERENT rows.

- [x] Unit: flip prefix-pinns to containment; add mid-name, unmatched,
      non-contiguous-subsequence, over-cap cases (red)
- [x] Green: `matchCommands` filter `startsWith` → `includes` (+ comments)
- [x] Browser seed reshaped (distinctive `/we` case gains a mid-name row;
      `expectedMatchRows` → imported `matchCommands`)
- [x] Comments reworded in `bridge/web/commands.js` and `bridge/web/index.html`
      (the served page imports the helper unchanged)
- [x] `npm run check` green (the one documented gate, exit 0)
- [x] Commit to `home-repo-pi-web-terminal` (ead7264) + push
- [x] `pi update --extensions` — installed clone reconciled 849979f -> ead7264
      (installed `commands.js` verified to carry the containment rule)
- [x] Code review (standards + spec axes): no fixes required

Glossary "Match rule" entry (containment, avoid fuzzy/prefix) is already
recorded in the working tree from the grilling session.
