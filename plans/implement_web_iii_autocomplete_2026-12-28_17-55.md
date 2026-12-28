# Plan: ticket 11 — Web III, slash-command autocomplete dropdown in a real browser

**Ticket:** `.scratch/01-pi-web-terminal-fully-automated/issues/11-web-autocomplete.md`
**Feature:** 01-pi-web-terminal-fully-automated (spec: spec.md in the same dir)
**Status:** done
**Seam (pre-agreed in spec):** the browser ↔ bridge seam — a real headless
Chromium (Playwright, resolved at runtime, never a package dep) against the
same real bridge the tickets 09/10 tests use. HTTP-level fallback mode when
Playwright is unavailable: the same page↔bridge endpoints the page's own
scripts call.

## Acceptance (from the ticket)

- [x] Slash token → dropdown of matching commands with description and
      argument hint
- [x] Completion fills the composer; optional-arg hint gets the trailing
      space, required does not
- [x] Dropdown closes on the documented interactions (send, outside tap)
- [x] The list is the bridge's real command list (manifest + templates +
      built-ins), not a fixture

## What was done

`test/web-ui.test.mjs` only (no product code change was needed — the
autocomplete shipped with pre-ticket work; this ticket verifies it at the
browser seam). Browser mode + HTTP fallback mode:

- The command list the page's dropdown is served from is seeded on disk
  BEFORE the bridge starts (the first `/api/commands` response seeds the
  bridge's TTL cache): the extension manifest in the exact shape
  `index.ts:writeManifest` writes (two commands: optional `[target]`
  hint, required `<file>` hint) + one pi 1.6.0 prompt template
  (`description` + `argument-hint` frontmatter).
- Browser: the test client fetches `/api/commands` with the page's token
  (same endpoint the page fetches); asserts the seeded manifest command,
  the seeded template command, and the built-ins are all served. A
  distinctive 2-char prefix query (`/we`) opens the dropdown; the rendered
  rows (`.nm`/`.ds`/`.hint`) are asserted row-for-row against the live list
  filtered with the documented match rule (`expectedMatchRows`, the
  `web/commands.js:matchCommands` semantics — prefix, case-insensitive,
  capped at 8 — unit-tested in `bridge.test.mjs`). No-match query hides it.
- Completion: tap (mobile-primary) and Tab (keyboard) fill the composer —
  known-good literals pin the byte contract: `/webext-opt ` (trailing
  space, optional hint) vs `/webext-req` (no space, required hint); focus
  stays in the composer. The completed optional-arg form is sent and
  asserted byte-exact on the pane's received stdin (`composerSendBytes`
  oracle, same as ticket 10) — the trailing space IS part of the send.
- Close on send: composer clears, dropdown hides. Close on outside tap:
  `pointerdown` on `#term-wrap` (focus-inert target) dismisses WITHOUT
  touching the composer; a following keypress inside the composer
  re-filters and re-opens (`/w` → `/we`, the query stays matching).
- HTTP mode: the same list-source assertions via the page's `/api/commands`
  + the served page's dropdown wiring (`#cmds`, `./commands.js` import,
  `/api/commands` fetch) — the DOM behaviour itself is browser-mode only.
- Test infra: the playwright resolver now treats a resolvable install whose
  browser is not executable as unavailable (launch would fail opaquely) →
  HTTP mode, per the file's documented contract.

## Diagnostics (the red phase)

- The page's helpers could NOT be eval'd in-page: this Playwright build
  compiles evaluate bodies in strict mode, so eval'd function-declaration
  bindings die with the eval call (ReferenceError/SyntaxError). Approach
  dropped; expected values derive from the live endpoint + the documented
  match rule instead (still independent of the product code).
- `waitForSelector("#cmds.hidden")` waits for *visible* by default — a
  hidden element never becomes visible: `state: "attached"`.
- Outside-tap re-open: pressing "e" on `/we` yields `/wee`, which matches
  nothing — the dropdown correctly stayed closed. The re-open query must
  keep matching (`/w` → `/we`).

## Steps

- [x] Baseline: `node test/web-ui.test.mjs` green before changes
- [x] RED: ticket 11 blocks added → run → failed (harness bugs, diagnosed)
- [x] GREEN: browser mode green (product behaved per spec; no product change)
- [x] HTTP fallback mode green (forced via moved HOME: browser not
      executable there)
- [x] Typecheck + lint clean; full suite (`npm run check` components) green
- [x] STRUCTURE.md: ticket 11 noted on the web-ui.test.mjs line + resolver
      behaviour
- [x] code-review skill (two-axis, in-harness); fixes on top (Tab
      completion pinned to the exact value)
- [ ] Commit to the current branch — prepared (message composed),
      blocked by git-safeguard awaiting user approval
