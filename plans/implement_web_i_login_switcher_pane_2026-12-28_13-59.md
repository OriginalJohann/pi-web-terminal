# Implement ticket 09 — Web I: login → switcher → live pane, in a real browser

**Ticket:** `.scratch/01-pi-web-terminal-fully-automated/issues/09-web-login-switcher-pane.md`
**Status:** in progress

The phone-side page verified against the test bridge. Per user decision
(2026-12-28): the browser test is opportunistic — a REAL headless Chromium
when playwright is available, HTTP-level against the same bridge otherwise.
Playwright is NOT a package dependency of the extension (its nix dev shell
`pi_shell.nix` lists only the browser's shared libraries, not the npm
package — it ships via pi's global install / the pi-playwright extension).

## Subtasks

- [x] Test file `test/web-ui.test.mjs` (same run path as the suite): boot
      the test bridge + one real tmux `cat` pane (phone-shaped 50x100,
      registered shared), then:
      - **Browser mode** (playwright resolvable): fresh context → login
        screen; wrong password rejected (error shown, login stays,
        nothing stored); correct password → token in localStorage, app
        shown; sheet (session switcher) lists the shared session from the
        bridge's REST listing via the page's own fetch; live pane — marker
        typed into the tmux pane lands in the RENDERED terminal (screen
        frame through the page's own WS); size frame applied — 100
        rendered rows + 50-col capture cap; page reports "connected";
        stored-token re-login on a second page skips /auth; rotated
        (rejected) token → login screen + token cleared from localStorage
      - **HTTP mode** (playwright unavailable): the page's own endpoints
        with the /auth token (the value the page would store): login
        wrong/correct password, served page carries the login form +
        sheet list + mirror-token + /stream contract, GET /sessions lists
        the shared session (switcher source), WS stream for the session —
        live screen frame carries the marker, size frame is 50x100,
        rejected token 401s the page's init() call
      - Playwright resolution (never installed): MIRROR_WEBUI_PLAYWRIGHT
        env → package node_modules (createRequire) → pi's global install
        ~/.pi/agent/npm/node_modules/playwright (the pi-playwright
        extension's location; its browser is already in
        ~/.cache/ms-playwright, matched by the installed revision)
- [x] Wire into `npm test` (chained after extension-checks)
- [x] Gate: `npm run check` green (typecheck && lint && full suite) — exit 0, web-ui ran in browser mode
- [x] STRUCTURE.md: tree entry for the new test file + check string

## Decisions so far

- New file, same run path (one documented check command) — the established
  precedent of tickets 06/07/08 (each got its own file, all chained in
  `npm test`). "Same test bridge instance" = the bridge THIS file boots,
  driven by the browser as a second client of the loopback seam.
- Live-pane proof = real tmux `cat` pane: bytes typed via `tmux send-keys`
  are echoed and must appear (browser: in the xterm DOM; HTTP: in a
  screen frame) — no wire mocks, no harness WS on the page's path in
  browser mode.
- Both modes verified independently before wiring: browser EXIT=0, forced
  HTTP EXIT=0 (scratch copy with loadPlaywright stubbed to null).
- Exit codes: 0 pass, 1 fail, 2 environment (no tmux) — same contract as
  bridge.test.mjs.
- User constraint: no playwright devDependency in the extension package
  (reverted after first attempt; `pi_shell.nix` lists no playwright npm
  package — only browser runtime libs).
