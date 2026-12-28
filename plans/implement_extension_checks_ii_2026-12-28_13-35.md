# Implement ticket 08 — Extension checks II (/new single-entry + start/stop toggle, docs synced)

**Ticket:** `.scratch/01-pi-web-terminal-fully-automated/issues/08-extension-checks-ii.md`
**Status:** done

Automate the remaining two of the five manual extension checks, driven through
the fake-pi fixture against the real bridge seam (same harness as ticket 07):

1. **`/new` single-entry** — session_shutdown(reason "new") + session_start in
   the same process/pane: the phone list keeps exactly ONE entry, correctly
   shared (the pane's share survives a pi session cycle — only /mirror-stop
   unshares), and the phone stream never gets a `{"type":"closed"}` frame
   ("session ended") while pi kept running — the pending-deregister window
   (500 ms) passes without wiping the fresh registration.
2. **start/stop toggle** — `/mirror-start` flips shared on, `/mirror-stop` off,
   via the explicit share path (POST = re-registration, PATCH = the flag); a
   re-registration (keep-alive POST shared:false) alone can never flip the
   flag either direction.

Then the docs sync: the "manual extension checks" procedure is gone from the
docs (it lived in `resources/architecture.md`, deleted by the spec-driven
rework) and the suite is recorded as the check — "no manual checks required
before shipping extension changes" — in the structure doc and the handbook's
Development & testing section.

## Subtasks

- [x] Test: `/new` single-entry — one list entry, correctly shared, no
      "session ended", deregister guard window passes (extension-checks suite)
- [x] Test: `/mirror-start` → shared on; `/mirror-stop` → shared off; re-POST
      alone never flips the flag
- [x] Docs: suite recorded as the check (STRUCTURE.md Conventions +
      HANDBOOK.html Development & testing); no manual-check procedure remains
- [x] Gate: `npm run check` green (typecheck && lint && full test suite)

## Decisions so far

- The two checks extend `test/extension-checks.test.mjs` (same harness, same
  run path — one documented check command; no package.json change).
- Order: the `/new` check runs BEFORE the quit teardown (the phone WS client
  needs the registration to exist); the toggle check runs last, re-sharing at
  the end so the file ends in the shared state it started the checks in.
- WS close reason arrives as a Buffer in the `ws` lib — normalize before
  comparing (same pattern as bridge.test.mjs).
