---
type: plan
updated: 2026-11-27
---

# Implement ponytail-audit fixes (2026-11-26)

**STATUS: ALL DONE (2026-11-26 ~13:30). `npm test` green; live smoke test green.**

Source: ponytail-audit session (2026-11-26). 8 findings: 2 must-fix (bridge
capture loop), 3 should-fix (tests + extension), 2 nice-to-have (dead code,
duplicated resolver). All fix behaviors were verified live against tmux 3.8
and a running bridge before writing this plan.

## Deviations from the original plan

- **A2**: original probe was `has-session -t <pane>` — verified correct. First
  implementation mistakenly used `display-message -p -t <pane>`, which falls
  back to the session and exits 0 for dead panes (verified against tmux 3.8:
  `display-message` on a dead pane → exit 0; `has-session`/`list-panes` on a
  dead pane → exit 1 "can't find pane"). Reverted to `has-session`; the close
  path is the mechanism that actually closes the stream after the close
  endpoint kills a pane (the stream's tick closure keeps running otherwise).
- **B2**: the ws lib delivers the WS close reason as a Buffer, not a string —
  assertions normalize with `.toString()`.

## Scope / assumptions

- One user, one machine, 1–3 mirrored sessions, 1–2 phone/browser clients.
- Only `pi-tmux-mirror/bridge/server.mjs`, `pi-tmux-mirror/bridge/test/bridge.test.mjs`,
  and `pi-tmux-mirror/index.ts` change. No API shape changes.
- Existing `npm test` (run from `pi-tmux-mirror/bridge/`) must stay green after each subtask.
- No new dependencies.

## Subtasks

### A. Bridge capture loop — `pi-tmux-mirror/bridge/server.mjs`

**A1. Skip ticks while one is in flight (must-fix #1)** — done
- Added `let ticking = false;` to per-connection state; `tick()` guards with
  `if (closed || ticking) return; ticking = true;` and resets in `finally`.
- Interval (150 ms) and per-tick work unchanged.

**A2. Confirm the pane is dead before closing the stream (must-fix #2)** — done
- In the `tick()` catch block, probe with `has-session -t <pane>` (verified:
  exits non-zero for dead pane AND dead session):
  ```js
  const alive = await tmuxExec(s, ["has-session", "-t", s.tmuxTarget]).catch(() => false);
  if (alive) { console.warn(`[bridge] capture failed for ${s.id} — pane still alive, retrying`); return; }
  ```
- Existing `closed` frame + `ws.close()` path kept for the confirmed-dead case.

**A3. Run the bridge test suite** — done (green, no spurious warnings).

### B. Bridge tests — `pi-tmux-mirror/bridge/test/bridge.test.mjs`

**B1. Test `/auth` (should-fix #3)** — done
- `POST /auth` with the throwaway token → 200 + `json.token === token`; wrong
  password → 401. Uses the existing throwaway `token`/`tokenFile`.

**B2. Test the WS auth gate (should-fix #4)** — done
- New `streamClose(port, token, id)` helper (resolves with close `{code, reason}`;
  note: ws lib delivers the reason as a Buffer — normalized with `.toString()`).
- Asserts: wrong token → 4001 "bad token"; correct token + unknown session →
  4002 "unknown session".

**B3. Run the bridge test suite** — done (green).

### C. Extension — `pi-tmux-mirror/index.ts`

**C1. `/mirror-tmux`: report the handover state honestly (should-fix #5)** — done
- `let registered = false;` set on discovery (before `share()`).
- No pane found → error notify (forked pi likely crashed at startup, attach
  to inspect).
- Registered → original success message.
- Not registered → "in progress" info message (session safe in tmux, mirror
  picks it up once the forked pi registers, attach to check).
- `waitForIdle()` / `shutdown()` tail unchanged in all cases.

**C2. Keep-alive re-registers with the current session file (should-fix #6)** — done
- The 60 s interval is now recreated on every `session_start` (cleared if
  already set), so the closure always holds the latest `sessionFile`.

**C3. Remove the redundant `preserveShared` GET (nice-to-have #7)** — done
- Removed the parameter, the GET block, and the call-site argument. POST always
  sends `shared: false`; the bridge's re-POST preservation logic handles the flag.
- "shared flag preserved on re-POST" test still passes.

**C4. Note the duplicated resolver (nice-to-have #8)** — done
- One-line "keep in sync with the copy in …" comment added to both copies of
  `findTmuxBin` (index.ts and bridge/server.mjs). No merge (separate deploy units).

### D. Final verification

**D1. Run `npm test`** — done, full suite green (exit 0).
**D2. Quick live smoke test** — done:
  - bridge + tmux session + WS: registration 200, stream stays open (size frame
    delivered; empty screen correctly produces no diff frames),
  - close endpoint kills the pane → stream receives `{type:"closed", reason:"tmux session ended"}`
    and closes with 1000 (the has-session probe correctly takes the close path
    for a dead pane),
  - WS auth gate re-verified live: bad token → close 4001, unknown session → close 4002.
  All throwaway artifacts cleaned up.
**D3. Update this plan** — done (this step).

## Order

A1 → A2 → A3 → B1 → B2 → B3 → C1 → C2 → C3 → C4 → D1 → D2 → D3

## Out of scope (documented, not fixed)

- `findTmuxBin` merge (C4 is comment-only).
- `lanUrl()` best-effort LAN IP selection (works for the single-LAN case).
- Anything in vendored `bridge/web/xterm.js`, `xterm.css`, `node_modules/`,
  or the gitignored machine-local nix shells.
