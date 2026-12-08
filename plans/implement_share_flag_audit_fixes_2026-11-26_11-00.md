---
type: plan
updated: 2026-11-27
---

# Plan: fix audit findings (share flag, PATCH test, phone-stop scope, stale docs)

Date: 2026-11-26 11:00
Source: ponytail-audit report (2026-11-26).

## Scope

Four fixes from the audit report:

1. **Must fix** — `/mirror-start` / `/mirror-stop` cannot change the sharing flag
   (extension POSTs `shared`, bridge intentionally preserves it on re-POST).
2. **Should fix** — no test covers `PATCH /sessions/:id {shared}` on the bridge.
3. **Should fix** — `/mirror-phone-stop` kills phone mirrors spawned by other pi processes.
4. **Should fix** — stale docs: `/mirror-phone` default listed as `48x12`, code uses `50x100`.

Out of scope: audit finding 5 (per-connection polling → shared per-session capture
loop, nice-to-have only; skip unless user asks).

## Subtasks

[x] ### 1. `/mirror-start` / `/mirror-stop` use PATCH for the share flag (index.ts) — done; verified live (6/6 checks pass, incl. keep-alive not clobbering)

- **What:** In `pi-tmux-mirror/index.ts`, change the `/mirror-start` handler
  (currently ~line 384-400) and `/mirror-stop` handler (~line 408-420):
  - Keep the `POST /sessions` (full re-registration, idempotent; preserves existing
    `shared` flag on the bridge — needed so a bridge restart that lost the registry
    gets the session back).
  - After the POST returns ok, send `PATCH /sessions/<id>` with `{ shared: true }`
    (start) or `{ shared: false }` (stop) to set the flag explicitly.
  - Notify success only if the PATCH also returns ok; on PATCH failure notify
    "bridge not reachable — see bridge.log" (bridge down case) or "failed to
    set sharing flag" (registration exists but PATCH failed).
- **Why:** The bridge's POST semantics ("re-POST preserves existing shared flag")
  are intentional — they protect the 60 s keep-alive from clobbering explicit
  share/unshare. The extension's explicit share/unshare commands must use the
  PATCH path (as the original design in `plans/tmux_mirror_2026-11-21_16-28.md`
  line 96 did).
- **Verification:**
  - Live repro (script in scratchpad, throwaway token + random port):
    1. POST `/sessions` with `shared: false` (simulates session_start).
    2. POST `/sessions` with `shared: true` + PATCH `{shared:true}` (simulates
       /mirror-start) → `GET /sessions/<id>` must show `shared: true` and the
       session must appear in `GET /sessions?token=...`.
    3. PATCH `{shared:false}` (simulates /mirror-stop) → session must disappear
       from `GET /sessions?token=...`.
  - `cd pi-tmux-mirror/bridge && npm test` still passes.
- **Acceptance:** `/mirror-start` after pi session start makes the pane visible
  on the phone; `/mirror-stop` hides it again.

[x] ### 2. Add bridge test for `PATCH /sessions/:id {shared}` (bridge/test/bridge.test.mjs) — done; `npm test` passes

- **What:** In the registration section of `test/bridge.test.mjs` (near the
  existing "re-POST preserved shared:true" assert, ~line 236-243), add:
  - `PATCH /sessions/<idA> {shared: true}` → assert 200 and `GET /sessions/<idA>`
    returns `shared: true`.
  - `PATCH /sessions/<idA> {shared: false}` → assert 200 and `GET /sessions/<idA>`
    returns `shared: false`.
  - `PATCH /sessions/unknown-id {shared: true}` → assert 404.
- **Why:** The extension's `/mirror-tmux` and `/mirror-phone` share via
  `PATCH {shared:true}`, and fix 1 depends on it; none of these are currently
  asserted.
- **Verification:** `npm test` passes; the new assertions fail if the PATCH
  handler ignores the `shared` key (temporarily break it to confirm the test
  catches the regression, then restore).
- **Acceptance:** test suite covers PATCH shared flip in both directions + 404.

[x] ### 3. `/mirror-phone-stop` only kills this pi's phone mirrors (index.ts) — done

- **What:** In the `/mirror-phone-stop` handler (~line 560-572), the current filter
  keeps all `pi-phone-*` sessions except this pi's own session. Change the filter
  to match this pi's pid, since the session name is `pi-phone-${process.pid}-${ms}`
  (line ~529):
  ```ts
  const names = (...).filter((n) => n.startsWith(`pi-phone-${process.pid}-`));
  ```
  Drop the `ownSession` exclusion (it is no longer needed for pid-scoped matching,
  and it was only there to protect the pi's own *tmux* session, which is never
  named `pi-phone-*` anyway).
- **Why:** Two pi processes each spawning phone mirrors; stopping in one must not
  kill the other's.
- **Verification:**
  - Read-through only (requires live pi to run for real; the extension is not
    integration-tested — documented limit).
  - `npm test` still passes (extension change does not touch the bridge).
- **Acceptance:** only sessions matching `pi-phone-<this pid>-` are killed.

[x] ### 4. Fix stale `/mirror-phone` default in docs — done (also fixed the stale ≤25 s wait → ≤60 s and the phone-stop description in architecture.md)

- **What:**
  - `README.md` line 65: change `(default 48x12)` → `(default 50x100)`.
  - `resources/architecture.md` line 81: change `(default 48x12)` → `(default 50x100)`.
- **Verification:** `grep -rn "48x12"` returns nothing in the repo.
- **Acceptance:** docs match code (`let cols = 50, rows = 100` in index.ts).

## Order

1. Fix 1 (extension) — the functional must-fix.
2. Fix 2 (bridge test) — complements fix 1, same theme.
3. Fix 3 (extension) — small, independent.
4. Fix 4 (docs).
5. Run full `npm test`; run the live repro for fix 1; update STRUCTURE.md only if a
   file is added/removed/renamed (expected: no change — edits are in-place).

## Notes / decisions

- The bridge is **not** changed for fix 1: preserving `shared` on re-POST stays —
  it is the correct semantics (keep-alive must not clobber explicit flags; the
  extension always re-POSTs with the flag it read, so the bridge never needs to
  trust POST bodies for the flag).
- Fix 1 keeps the POST before the PATCH so a bridge restart that lost the registry
  is self-healed (POST re-registers, PATCH then sets the flag). If the POST fails
  (bridge down), skip the PATCH and report the bridge error.
- No new files, no new dependencies, no new entry points.
