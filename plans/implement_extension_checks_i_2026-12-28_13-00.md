# Implement ticket 07 — Extension checks I (survival + teardown, automated)

Ticket: `.scratch/01-pi-web-terminal-fully-automated/issues/07-extension-checks-i.md`
Spec: `.scratch/01-pi-web-terminal-fully-automated/spec.md` (1st spec: fully automated
verification + pi-install packaging).

Automate three of the five manual extension checks, driven through the fake-pi
fixture (ticket 06) against the real bridge seam:

^- [x] T1 — keep-alive interval injectable (`MIRROR_KEEPALIVE_MS` env seam,
      default 60000 ms, same pattern as `MIRROR_AUTH_LOCK_MS`) — read at
      `session_start` so the test shortens it without waiting 60 s
^- [x] T2 — new test file `test/extension-checks.test.mjs`: real tmux
      (isolated `-L` socket), real bridge (random port, throwaway home/token),
      real extension in-process via the fixture; wired into `npm test`
^- [x] T3 — bridge-restart survival: shared:true + renamed display name intact
      after the bridge restarts and the keep-alive re-POSTs land
      (re-POST never clobbers shared/name)
^- [x] T4 — display-name survival: `/mirror-name` rename still present after
      the next keep-alive re-POST
^- [x] T5 — quit deregistration: `session_shutdown(reason:"quit")` removes the
      registration (DELETE after 500 ms); a non-quit reason (`"reload"`) does
      NOT (no DELETE, registration stays)
^- [x] T6 — `npm run check` green
^- [x] T7 — STRUCTURE.md updated (test file row, test script, keep-alive seam)

## Notes / decisions

- Pane session IS named `pi-phone-*` (a phone mirror by name): the restarted
  bridge's startup seed is the production path that restores a shared flag
  after registry loss (without it a fresh registry takes `shared` from the
  body — always false — so the survival would not hold even in production).
  The first bridge boots with seeding disabled (MIRROR_TMUX_SOCKET unset) so
  the registration under test comes from the extension; the restarted bridge
  is seeded. Deterministic keep-alive proof: the seed registers
  sessionFile:""; only the keep-alive re-POST merges the real one in.
- The real (non-pi) pane keeps the bridge liveness sweep honest: every
  `has-session` probe succeeds, no false "session ended".
- Keep-alive interval 150 ms in the test; deregister delay stays 500 ms
  (hardcoded in the entry) — no overlap with the 30 s sweep.
- Non-quit verification is no-DELETE: the extension clears the keep-alive
  timer on EVERY session_shutdown before the reason check (the follow-up
  session_start — the /new case — is ticket 08's territory), so the 1500 ms
  window proves the deregister was not scheduled, not liveness.
- Rename goes through `/mirror-name` (the extension's rename path, loopback
  PATCH); shared flag is flipped on via `/mirror-start` (the extension's
  share path) — both are real registered commands from the real factory.

Verification: `cd pi-tmux-mirror && npm run check` (typecheck + lint + full suite).
