# Web IV — skill autocomplete (feature 02)

Spec: `.scratch/02-web-skill-autocomplete/spec.md` — tickets 01 → 02 → 03 in order.
Branch: `home-repo-pi-web-terminal`. Gate: `npm run check`.

## Seams (pre-agreed — from the spec's Testing Decisions)

1. **Unit** — `test/bridge.test.mjs`: match-rule scoping against
   `bridge/web/commands.js:matchCommands` (`/skill:` token → only
   `skill:`-named entries; plain token → none; case-insensitive; cap 8).
2. **Extension** — `test/extension.test.mjs`: REAL factory (via
   `test/fake-pi.mts`) writes the manifest; the manifest file is asserted to
   be exactly the recorded command list with projected hints.
3. **Browser** — `test/web-ui.test.mjs`: DOM behaviour (dropdown rows,
   tap/Tab completion, byte-exact pane oracle, plain `/` shows no skill
   rows) + HTTP-mode list-source assertions.

Unchanged on purpose: `bridge/commands.mjs` (merge wins-order),
`bridge/web/commands.js` (match/completion), manifest file location /
atomic write / best-effort semantics, client logic.

## Key API finding (drives the design)

`pi.getCommands(): SlashCommandInfo[]` exists on the ExtensionAPI, but pi's
loader stubs action methods with `notInitialized` during extension loading —
it throws "Action methods cannot be called during extension loading" until
the runtime binds, i.e. `session_start` is the earliest moment it answers.
The spec's "written at extension load" therefore lands in the
`session_start` handler (reason `startup` = the load-time projection; later
`session_start`s in the same process rewrite the same projection — idempotent,
no staleness regression).

## Ticket 01 — fixture records the command list (expand-only)

- [x] `fake-pi.mts`: `createFakePi({ commands })` → the fake `pi` object
      answers `getCommands()` with the recorded list (documented shape:
      name, description, source, sourceInfo; skills `skill:<name>`).
      `SlashCommandInfo` type imported from the installed pi's declarations
      (one contract, two consumers).
- [x] Extension unchanged; every fixture-driven suite stays green.

## Ticket 02 — manifest projects the command list

- [x] `index.ts`: `session_start` handler writes the manifest from
      `pi.getCommands()` with hint projection:
      extension commands (matched by name against `reg()` recordings) keep
      their registered hint, `source:"skill"` → `[request]`,
      `source:"prompt"` → none. Names exactly as invokable (`skill:<name>`).
      Load-time `writeManifest(registered)` moved into the handler
      (getCommands is not callable at load — pi stubs it there).
- [x] `extension.test.mjs`: manifest file = recorded list with projected
      hints; endpoint skill-serving lands in ticket 03's seeded manifest
      (the test bridge has its own state dir, not the extension's);
      standalone fallback (manifest absent) unchanged — no code change.

## Ticket 03 — dropdown pinned end to end + docs

- [x] `web-ui.test.mjs`: manifest seed gains a `skill:` entry (exact
      manifest shape); browser block: `/skill:` → dropdown row rendered
      (name/description/hint), tap + Tab fill `/skill:<name> ` (trailing
      space, focus kept), filled form submits verbatim (byte-exact pane
      oracle), plain `/` shows no skill rows; HTTP mode: same list-source
      assertions (verified in forced HTTP mode too).
- [x] `bridge.test.mjs`: match-rule scoping unit cases.
- [x] Docs: GLOSSARY.md *Command manifest* term; STRUCTURE.md lines for
      manifest writer, fallback module, test files.

## Commits

One commit per ticket (fixes for review on top), then code-review skill.

Executed: 4 commits on `home-repo-pi-web-terminal`, pushed to origin —
15777eb (plan + fixture, t01), f32bcf8 (t01 test block), 74f9fc3 (t02
manifest), 9b39ba3 (t03 e2e + unit + docs). Ticket 01's assertion block
sits adjacent to ticket 02's in one hunk of extension.test.mjs, so the
fixture got its own commit and the test block landed as a second one.
Code review (both axes, pre-commit): no hard findings; one comment
inaccuracy fixed, included in the pushed commits.
