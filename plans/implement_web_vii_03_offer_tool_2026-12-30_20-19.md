# Web VII, ticket 03 — the offer tool: the agent hands a file to its mirror

Source: `.scratch/07-file-offers/issues/03-offer-tool.md`
(seams: the spec's pinned seams — #2 the fake-pi fixture driving the REAL
factory against the REAL bridge seam in `test/extension.test.mjs`, #1 the
cap env flow at the same bridge seam — no new seams)

## Design

- One new TOOL, registered at factory load via `pi.registerTool` (NOT a
  command — the ticket pins "no new slash commands", and the spec's agent
  stories are tool stories). Name `mirror_offer` (snake_case, the pi
  built-in/LLM-tool convention; the spec's `mirror-offer` was an example
  form, not a name). `label: "Mirror offer"`.
- `description` (the LLM-facing tool description) AND `promptSnippet`
  (the one-line system-prompt entry — the ticket asserts "prompt snippet
  present in the session's tool surface"): both say when to use it — when
  the user asks for a file on the phone/mirror, offer it.
- Parameters: typebox `Type.Object({ path: Type.String() })`. typebox is
  pi's own parameter-schema builder (every pi docs/example tool imports it;
  it is a direct dep of the peer dep pi-coding-agent, hoisted next to it in
  the pi install) — no new dep in this package.
- `execute` (the order is the ticket's: gate first, then the local file
  checks, then the POST — so with the bridge DOWN even a directory says
  "bridge not running"; the locally decidable cases still never reach the
  POST, the gate is a single healthz probe):
  (the local-file errors are each still the tool's OWN text, the bridge's
  413 is only the single source of truth when the tool pre-checks the SAME
  value)
  1. Strip a leading `@` (some models prefix tool paths), trim; empty →
     "no path given" (local).
  2. Local path checks: resolve against the session cwd, canonicalize
     (`fs.realpathSync`; parent-canonical fallback so a missing leaf still
     gets a canonical path in the error) — then, each with its OWN
     relayable error, no bridge:
     - missing → "file not found"
     - not a regular file (directory) → "not a regular file" (+ the zip
       hint the spec wants the agent to relay)
     - unreadable → "not readable"
     - size > cap → "file exceeds the N MiB offer size cap" (cap named,
       the user-config `maxOfferMb` value, same default-100 rule)
  3. Bridge gating (the two refusals are textually distinguishable):
     - `GET /healthz` down → "bridge not running — start it first
       (/mirror-start); the file was NOT offered"
     - pane not registered (`GET /sessions/<regId>` 404) → "pane not
       shared" error: name the pane-not-shared fact, name `/mirror-start`,
       and say an unshared pane's offers are invisible by construction (the
       phone only sees shared streams) — the spec's "pane not shared"
       refusal, relayed so the user knows the fix
  4. Success: `POST /offers { session, path (canonical), name }` — loopback
     like every other bridge traffic the extension makes (no token: the
     offer POST is loopback-gated like session registration; the tool runs
     on the same machine as the pane, so this adds no trust boundary).
     Bridge HTTP failure (not 2xx) → relay the bridge's own error text
     (413 names the cap; the bridge remains the single source of truth).
- Result: success → text carrying the DOWNLOAD ADDRESS
  `http://<LAN-or-127.0.0.1>:<port>/offers/<id>` + one confirmation line
  ("the phone shows it in the file sheet for this session");
  `details: { url, id, path, name, size }`. Failure → `isError: true` +
  the relayable text. (Tool results are the pane's transcript: the agent
  confirms in the pane what it put where — no ui.notify needed.)
- Config: `maxOfferMb` joins the user config in `config.mjs` (same reader:
  int >= 1, default 100, absent/malformed → 100, per-key fallback — same
  rule as `historyLimit`); the packaged reference `mirror.json` gains the
  explicit default; `ensureBridge` passes it to the bridge child as
  `MIRROR_MAX_OFFER_MB` env exactly like `MIRROR_HISTORY_LIMIT`.
- Fixture: the fake-pi `pi` object gains a `registerTool` recorder (it
  already records `on` and `registerCommand` — same pattern, one
  contract); tests read the registered tools (name/description/
  promptSnippet/parameters) and drive `execute` with a recorded
  `makeContext` (its `cwd` is the session cwd; `ExtensionToolContext
  extends ExtensionContext`, so the recorded context IS the tool context).
- The tool is registered in EVERY pi session (at factory load, like the
  commands) — the gating is availability, not registration (spec).

## Tests (TDD, red → green per slice)

1. **Config key (seam #1-adjacent, `testConfig` in bridge.test.mjs)**:
   default shape gains `maxOfferMb: 100`; a valid value is honored;
   malformed values fall back per key (absent/malformed → 100). (Also
   updates the existing full-shape asserts to the new key.)
2. **Registration (seam #2)**: the REAL factory registers `mirror_offer` —
   name, non-empty description, non-empty promptSnippet (when-to-use),
   `parameters` a string schema for `path` — asserted through the
   fake-pi fixture.
3. **Local refusals, no bridge round-trip (seam #2)**: with the REAL
   bridge up and a registered+shared pane, directory / missing path /
   over-cap inputs each return their distinct error — and (the
   round-trip proof) with the bridge DOWN, the SAME directory/missing
   refusal comes back WITHOUT "bridge not running" (the local decision
   wins over the gate).
4. **Gating (seam #2)**: bridge down → "bridge not running" (distinguishable
   text, distinct from not-shared); bridge up, pane registered not shared
   → "pane not shared" refusal; both errors distinguishable from each
   other AND from the local errors.
5. **Success (seam #2 → #1)**: a file offered through the tool lands on the
   REAL bridge (offer-list row for the session; file GET serves the
   bytes) and the tool result carries the download URL (`/offers/<id>`
   fetchable with the token, byte-identical) + a confirmation line.
6. **Cap env flow (seam #1, child process, cf. the install-location
   regression pattern)**: a child with `maxOfferMb: 1` in the throwaway
   user config imports the REAL factory, `/mirror-start` spawns the REAL
   bridge child, an over-cap file POSTs 413 with the 1 MiB cap named on
   that bridge — the config value reached the child as env.

## Status

- [x] Design settled (this file)
- [x] slice 1: config key test (red) → config.mjs + mirror.json +
      config.d.mts (green)
- [x] slice 2: fixture registerTool recorder + registration assert (red)
      → factory registers the tool (green)
- [x] slice 3: local refusals (red) → execute local checks (green)
- [x] slice 4: gating refusals (red) → healthz + registration gate
      (green) — impl deviation caught: the ticket's order is GATE FIRST,
      then the file checks; the first impl had the file checks first and
      the test's gate-child case pinned it back (a directory with a dead
      bridge must say "bridge not running")
- [x] slice 5: success path (red) → POST /offers + result (green)
- [x] slice 6: cap env flow in child (red) → MIRROR_MAX_OFFER_MB in
      ensureBridge (green) — the env line was added with the slice-1
      config work (one seam, two tests); the child test asserts the
      behavior end-to-end
- [x] impl note: typebox — the design's first draft imported typebox;
      the migration child test proved the extension must stay loadable
      from a bare copy of its own files (typebox is NOT resolvable from
      the real install dir), so the parameter schema is a hand-rolled
      plain JSON schema (pi registers MCP tools with exactly this shape —
      normalizeMcpInputSchema passes plain JSON schema through)
- [x] full suite green (`npm run check`), then docs: STRUCTURE.md
      (index.ts line + tool; config keys; fake-pi line; extension.test
      line), GLOSSARY (mirror_offer entry), ticket status
