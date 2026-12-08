---
type: plan
updated: 2026-11-26
---

# Implement ponytail-audit fixes (round 2) — 2026-11-23_10-58

Source: `/ponytail-audit` report of 2026-11-23 (same conversation). Fix ALL recommended
findings **except #11** (personal nix shells — user handled via `.gitignore`).

Repo: `/Data/ai/pi-web-terminal`. Load: single user, 1 machine, 1–3 sessions, 1–2 phone/browser clients.

## Status
- [x] T1 `/mirror-phone-stop` self-kill guard — pending
- [x] T2 WS auto-reconnect on the phone — pending
- [x] T3 `sendComposer` text-loss reorder — pending
- [x] T4 Test token independence (`MIRROR_TOKEN_FILE`) — pending
- [x] T5 Vendor xterm.js/css locally — pending
- [x] T6 Bridge "serving from" visibility — pending
- [x] T7 README refresh — pending
- [x] T8 Extension `/nix/store` tmux fallback — pending
- [x] T9 Registration HTTP-failure noise — pending
- [x] T10 architecture.md refresh — pending
- [x] T11 STRUCTURE.md tree sync — pending
- [x] T12 Double `share()` cleanup — pending
- [x] V1 Verify: tests + live-bridge sync + commit/push — pending

Order: T1, T9, T8, T12 (extension) → T2, T3, T5 (web) → T4 (server + test) →
T6 (server) → T7/T10/T11 (docs) → V1. T3 is one line, can ride along with T2.

---

## T1 — `/mirror-phone-stop` must not kill its own session (must fix)
`pi-tmux-mirror/index.ts`, `/mirror-phone-stop` handler (~L458).
- Get the current session name (same one-liner as L195:
  `display-message -p -t <pane> "#{session_name}"`, only when `inTmux()`), then filter it
  out of the `pi-phone-*` kill list.
- If the result is empty → notify "no phone session to stop (this pi's own session
  excluded)".
- Why: attaching to a phone mirror and running the stop command there kills pi's own pane.

## T9 — `registerWithBridge`: HTTP failure must be visible, not silent
`pi-tmux-mirror/index.ts`, `registerWithBridge` (~L199).
- `try { r = POST; if (r.ok) return; }` currently falls out silently on non-2xx.
- Restructure so `!r.ok` joins the catch path (retry while `retryLeftMs > 0`, else one
  notify via the existing `giveUpNotified` guard) — e.g. `if (!r.ok) throw r;`-style
  conversion or an explicit branch. Keep network-error behavior unchanged.

## T8 — Extension `findTmuxBin`: add the `/nix/store` fallback
`pi-tmux-mirror/index.ts`, `findTmuxBin` (~L90).
- Copy the bridge's `/nix/store/*-tmux-*/bin/tmux` scan (server.mjs `findTmuxBin` is the
  reference) after the PATH scan, before `return "tmux"`.
- Why: NixOS host, tmux only in the store, pi outside a nix-shell → `/mirror-phone` etc.
  ENOENT today while the bridge would have found tmux fine. The two copies of this
  resolver diverging is exactly how that bug happened.

## T12 — Drop the double `share()` in handover + phone spawn
`pi-tmux-mirror/index.ts`, `/mirror-tmux` (~L360) and `/mirror-phone` (~L440).
- Both poll loops call `share()` on success AND unconditionally `await share()` after the
  loop. Make it exactly one call: `share()` only when registration was found (loop break
  path); the not-found path already ends with the "did not register yet" notify.
- No behavior change (PATCH is idempotent), removes the dead second call.

## T3 — `sendComposer`: never clear the field when the socket is closed
`pi-tmux-mirror/bridge/web/index.html`, `sendComposer()`.
- Move the `!text || !ws || ws.readyState !== OPEN` check to BEFORE
  `composer.value = ""` and the height reset. One-line reorder; fixes silent loss of
  typed text on a closed socket.

## T2 — Phone page: auto-reconnect the WS after a drop
`pi-tmux-mirror/bridge/web/index.html`, `openStream` / `ws.onclose`.
- Track intent: an explicit user action (close button, session switch, `showLogin()`)
  marks the stream closed-on-purpose; a plain `onclose` is a drop.
- On a drop while `currentSession` is set: retry `openStream(currentSession)` with
  backoff (e.g. 2 s doubling to ≤ 30 s, give up after 5 attempts → status "reconnect
  failed"). Reset the retry counter on a successful open.
- Must not fight `refreshSessions`/manual switching (both call `openStream`, which
  already closes the old socket — keep that path as the "intentional" one).
- `term` content: leave as-is across a reconnect (the bridge re-sends a full frame on
  the first tick after resize/initial diff anyway).

## T5 — Vendor xterm locally (no CDN dependency)
`pi-tmux-mirror/bridge/web/` + `index.html`.
- Download xterm@5.3.0 `lib/xterm.js` + `css/xterm.css` (same version the CDN tag pins)
  into `web/` (next to the WOFF2s, which are already vendored the same way).
- Replace the two `<script src="https://cdn.jsdelivr.net/...">` / `<link>` tags with
  local `./xterm.js` / `./xterm.css`.
- No fallback stack needed (single source of truth now); keep the 5.3.0 version exact so
  `disableStdin`/selection behavior is unchanged.
- Update README "Development" + `resources/architecture.md` Web UI bullet (CDN → local).
- Live-bridge sync step (V1) must copy these two files into the installed copy.

## T4 — Test independence: `MIRROR_TOKEN_FILE` env override
`pi-tmux-mirror/bridge/server.mjs` + `test/bridge.test.mjs`.
- `server.mjs`: `const TOKEN_FILE = process.env.MIRROR_TOKEN_FILE || path.join(os.homedir(), ".pi", "mirror", "token");`
- `bridge.test.mjs`: create a temp token file (random, ≥ 4 chars), spawn the bridge with
  `MIRROR_TOKEN_FILE` pointing at it, and use that token for the WS parts — delete the
  read of the user's real `~/.pi/mirror/token` and the `SKIP WS parts` early-return.
  The WS input tests (echo, Esc byte, arrow CSI, literal key-object, 200-char paste,
  phone size frame, close-kills-pane) now ALWAYS run.
- Cleanup temp file in the `finally` block.
- Keep the rest of the test flow untouched.

## T6 — Bridge: make "which code is running" answerable
`pi-tmux-mirror/bridge/server.mjs`.
- At startup (after `server.listen`): log `[bridge] serving web UI from <WEB_DIR>
  (script: <script dir>)`.
- `GET /healthz` → `{ ok: true, dir: <script dir> }` (additive; the extension and the
  test only check `.ok`, so nothing breaks).
- No extension change needed; the log line + `bridge.log` already point the user at the
  right place. `/mirror-status` stays as-is (it already shows bridge up/down).

## T7 — README: flat commands, composer input, real paths
`README.md`.
- Commands table: `/mirror status|start|stop|name|password|install|tmux` → flat
  `/mirror-status`, `/mirror-start`, `/mirror-stop`, `/mirror-name <text>`,
  `/mirror-password`, `/mirror-install [path]`, `/mirror-tmux`, plus the missing
  `/mirror-phone [WxH]` and `/mirror-phone-stop` rows.
- Tree line `extensions/mirror.ts` → `pi-tmux-mirror/index.ts` (extension entry).
- Input section: "printable text → send-keys -l; Esc/Ctrl+C → named keys; toolbar keys
  → raw bytes" → composer is the input field (Enter sends + final Enter submits,
  Shift+Enter newline), terminal is read-only (copy/select only), toolbar = Esc/Enter/↑/↓.
- Quick-start step "type `/mirror start`" → `/mirror-start`.
- Keep "Known limits" as-is.

## T10 — architecture.md: match the code
`resources/architecture.md`.
- "Extension (`extensions/mirror.ts`)" section header + body → `pi-tmux-mirror/index.ts`;
  Commands list → flat `/mirror-*` names (incl. `/mirror-phone`, `/mirror-phone-stop`
  which the doc never lists).
- Anything else contradicting the flat-command split (grep for `/mirror ` with a space
  + subcommand) → flat form.
- Web UI bullets already updated for composer in the last commits; verify nothing stale
  remains (e.g. "toolbar keys … keyboard input goes raw" phrasing).

## T11 — STRUCTURE.md tree sync
`STRUCTURE.md`.
- Rebuild the tree from `git ls-files` (post-#11 gitignore, the personal nix shells
  should no longer be tracked — if they still are tracked, list them; verify against
  `git ls-files`).
- Keep the Conventions block; it's accurate.

## V1 — Verify
- `cd pi-tmux-mirror/bridge && node test/bridge.test.mjs` (tmux in the dev shell; the
  WS parts now always run). Must print `all assertions passed`.
- `node --check` the inline script of `web/index.html` (extract with awk, as before).
- Sync the live installed copy (`/home/fne/.pi/agent/extensions/pi-tmux-mirror/bridge/`):
  `server.mjs`, `web/` (incl. new `xterm.js`/`xterm.css`), woff2 — then `curl /healthz`
  shows the new `dir` field and the served page has no CDN `src=`.
- Update this plan's checkboxes as each task lands; keep `plans/` clean at the end
  (AGENTS: scratchpad cleanup happens after a confirmed commit).
- Commit + push only after user confirmation (AGENTS rule).

## Out of scope (per user)
- #11 personal nix shells: user added a `.gitignore` rule instead — not our fix.
  (T11 must still reflect whatever `git ls-files` shows after that rule.)

## Decisions made while planning
- T4: env override name `MIRROR_TOKEN_FILE` (matches the `MIRROR_PORT`/`MIRROR_TMUX`
  convention). Test no longer reads the user's token file at all.
- T2: backoff 2 s → 30 s, 5 attempts max, then give up (status "reconnect failed").
  Rationale: visible failure beats a silent retry storm; the user still has ⟳.
- T5: exact 5.3.0 files vendored (no upgrade — behavior parity with the tested CDN pin).
- T6: `dir` = the script's directory (where `server.mjs` lives), not `WEB_DIR` — it
  identifies the *copy*, which is the question ("which copy is running?").

## Done (2026-11-23)
- All T1–T12 implemented. `npm test`: all assertions passed (WS parts ran on throwaway token). Inline JS `node --check` clean.
- Extension copy synced to ~/.pi/agent/extensions/pi-tmux-mirror/ (index.ts, server.mjs, web/ incl. vendored xterm).
- Bonus fix found during T6/V1: POST /sessions/:id/close had NO auth (LAN could kill any registered pane) — verified the file gained a token/loopback auth check + id decode (parallel edit landed; confirmed present at line ~249).
- NOTE: the running bridge process (:30840) still executes the pre-edit server.mjs until restarted — the `dir` field in /healthz appears only after that restart. Web UI + fonts are read per-request, so those are live already.
- Commit/push: done (user confirmed; see git log).
