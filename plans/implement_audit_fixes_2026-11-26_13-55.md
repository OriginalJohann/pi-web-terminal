---
type: plan
updated: 2026-11-27
---

# Implement ponytail-audit fixes (2026-11-26, 2nd audit)

**STATUS: ALL DONE (2026-11-26 ~14:30). `npm test` green (full suite, exit 0); F2 live smoke green.**

Source: ponytail-audit session (2026-11-26, ~13:50). 6 findings:
- Must-fix: 1 (display name clobbered by keep-alive re-POST — verified live)
- Should-fix: 3 (sweep test gap, duplicated `findTmuxBin`, untested `/close` auth)
- Nice-to-have: 2 (per-tick size query, `readBody` string concat)

Scope: only `pi-tmux-mirror/bridge/server.mjs`, `pi-tmux-mirror/bridge/test/bridge.test.mjs`,
`pi-tmux-mirror/index.ts`, and one new file `pi-tmux-mirror/bridge/tmux.mjs`.
No API shape changes, no new dependencies.

## Deviations from the original plan

- **D1**: The planned "no token → 401" assertion is impossible from the test
  process: the test runs from 127.0.0.1 and the `/close` endpoint is
  intentionally loopback-trusted (the extension's path), so a token-less request
  from the test would be (correctly) authenticated. Instead the token branch is
  exercised through a non-loopback local address (the machine's LAN IP), which is
  the phone's actual situation: wrong token → 401, correct token → 200 + pane
  killed. If a machine has no non-internal IPv4 (bare sandbox) the block is
  skipped and the C-c test path runs instead to keep the stream-closed coverage.
- **B1**: placed right after the close test (before the C-c block), where pane A
  is alive; the C-c block is now conditional on the non-loopback close not having
  killed pane A already.

## Subtasks

### A. Display name preserved on re-POST (must-fix #1)

**A1. Server: preserve `name` on re-POST — `bridge/server.mjs`**
- In the `POST /sessions` handler (~line 224), change:
  ```js
  name: body.name || "",
  ```
  to:
  ```js
  name: prev ? prev.name : body.name || "",
  ```
- Update the adjacent comment (the one explaining `shared` preservation) to also
  state that `name` is preserved on re-POST (renames go through PATCH only).
- Rationale: extension keep-alive re-POSTs every 60 s with `name` = tmux session
  name, which clobbers names set via PATCH (web UI ✎ / `/mirror-name`) within 60 s.
  Verified live: PATCH "My Nice Display Name" → re-POST → reverted.

**A2. Test: name survives re-POST — `bridge/test/bridge.test.mjs`**
- In the "registration" section (after the existing "re-POST preserved shared:true"
  assert, ~line 265), add:
  1. `PATCH /sessions/<idA> { name: "Display Name" }` → assert 200.
  2. `reg(idA, { shared: false })` (re-POST, as the keep-alive does).
  3. `GET /sessions/<idA>` → assert `name === "Display Name"` (and `shared === false`).
- Then reset the name for later assertions if needed (later asserts in the file only
  check `shared`/status, so no reset required).

**A3. Run `npm test`** — must stay green.

### B. Liveness sweep test: live sessions survive (should-fix #2)

**B1. Test: live session not dropped by sweep — `bridge/test/bridge.test.mjs`**
- Location: right after the "close kills the PANE, not the session" block and
  before the C-c test. At that point pane A (`cat`) is still alive, so a live
  session exists while we wait out the sweep.
  1. Create a fresh session: `tmux(bin, "new-session", "-d", "-s", "sweep", "-x", "80", "-y", "24", "cat")`.
  2. Get its pane id, register it via `reg(paneId)` (shared flag irrelevant to the sweep).
  3. Wait ~33 s (one sweep cycle is 30 s) then assert `GET /sessions/<id>` is still 200
     (session still registered = live session was not dropped).
  4. `tmuxAlive(bin, "kill-session", "-t", "sweep")` — the registration for the
     dead pane is dropped by the same sweep the final block already waits for.
- Note: this adds ~33 s to the suite (suite already waits up to 35 s for the dead
  sweep at the end).
- Rationale: the sweep drops a registration when `has-session -t <paneId>` fails.
  Verified correct on tmux 3.8 locally, but the test only asserts the drop path —
  a tmux upgrade changing target resolution would silently drop all live sessions
  with a green suite.

**B2. Run `npm test`** — must stay green (suite now ~60 s).

### C. Shared tmux binary resolver (should-fix #3)

**C1. Extract `bridge/tmux.mjs`**
- New file `pi-tmux-mirror/bridge/tmux.mjs` exporting `findTmuxBin()`.
- Content: the existing resolution from `server.mjs` (MIRROR_TMUX env → PATH scan →
  `/nix/store` scan → "tmux" fallback), with the cache. Note: the extension's
  copy has one extra behavior difference — see C2.

**C2. Point `server.mjs` at the shared module**
- Delete the local `findTmuxBin()` + `tmuxBinCache` from `server.mjs`;
  `import { findTmuxBin } from "./tmux.mjs"`.

**C3. Point `index.ts` at the shared module**
- The extension (loaded by pi via jiti, plain `.ts`) needs to import the same code.
  `index.ts` already imports `node:*` builtins and a relative path
  (`../node_modules/@earendil-works/pi-coding-agent`), so a relative import of
  `./bridge/tmux.mjs` is consistent.
- **Key difference to preserve:** the extension's `findTmuxBin()` returns the
  binary for the process's own PATH; the bridge's copy re-resolves when the cached
  path vanishes (NixOS updates). Unify: the shared resolver keeps the
  "re-resolve when vanished" behavior (strictly more robust; the extension's
  `tmuxExec` calls it on every tmux command, so a stale path would otherwise
  break on NixOS updates).
- **Key second difference:** the extension uses the resolved path in
  `ensureBridge()` to set `MIRROR_TMUX` only when it is absolute — keep that logic
  in `index.ts`, it just calls the shared `findTmuxBin()`.
- Delete the local copy from `index.ts`; `import { findTmuxBin } from "./bridge/tmux.mjs"`.
  Verified: `index.ts` and `bridge/` are siblings in the package layout, so the
  relative import resolves in the repo, the pi package install
  (`~/.pi/agent/extensions/pi-tmux-mirror/` — whole dir copied), and jiti loads
  `.mjs` imports natively.
- Note: the "keep in sync with the copy in …" comments in both files are removed.

**C4. Run `npm test`** — must stay green (test boots the bridge, which uses the
shared resolver).

**C5. Manual smoke** — start the bridge from the workspace (`node server.mjs` on a
test port), hit `/healthz`; then delete the temp artifacts. (Optional; the test
suite covers the resolver via the bridge boot.)

### D. `/close` auth test (should-fix #4)

**D1. Test: `/close` rejected without/with-wrong token — `bridge/test/bridge.test.mjs`**
- In the close section (after the successful close of idB, ~line 330), add:
  1. `POST /sessions/<idA>/close` with **no** token → assert 401.
  2. `POST /sessions/<idA>/close?token=definitely-wrong` → assert 401.
  3. Assert idA is **still** registered (GET → 200) — the failed auth must not
     have killed the pane. (The subsequent C-c test uses idA, so this keeps the
     test flow intact.)
- Note: use idA (still alive at that point), not idB (already closed).

**D2. Run `npm test`** — must stay green.

### E. Optional nice-to-haves (do only if time permits / user wants)

**E1. Skip the per-tick window-size query when nothing changed** (`bridge/server.mjs`)
- In `tick()`, only run the `display-message` size query when `lines` changed
  (`frame !== ""`) or `lastSize` is null. The pane size is only needed to send a
  `{type:"size"}` frame, and a size change almost always coincides with line
  changes (a resize changes the captured screen).
- Verify the phone-size test (50x100) still gets a size frame on first connect.

**E2. `readBody` with chunks instead of `+=`** (`bridge/server.mjs`)
- Replace string concatenation with `chunks.push(c)` + `Buffer.concat(chunks).toString("utf8")`.
- Purely a style/robustness cleanup; no behavior change.

### F. Final verification

**F1. Run `npm test`** — full suite green (exit 0).
**F2. Live smoke for A (name preservation)** — start the bridge with a throwaway
token; POST a session, PATCH name, re-POST; assert the name survives. Kill the
bridge. (Covers the exact scenario that was broken.)
**F3. Update this plan** to DONE; note any deviations.

## Order

A1 → A2 → A3 → B1 → B2 → C1 → C2 → C3 → C4 → D1 → D2 → [E1, E2] → F1 → F2 → F3

## Out of scope

- The two nice-to-have findings' "skip" paths are optional; if the user wants
  only the must/should fixes, skip E entirely.
- Vendored `xterm.js`, `node_modules/`, Nix shell files, `plans/`.
- No API changes: the `name` preservation is server-side only (extension keeps
  sending its name in the POST body; it is simply ignored on re-POST).
