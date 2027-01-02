# Conventions — bridge & extension

On-demand reference for the operational conventions of this extension.
The load-bearing rules live in `AGENTS.md` and `STRUCTURE.md`; this file
holds the detail an agent reads when it touches the relevant subsystem.
Keep this file updated when a convention changes.

## Node & module style

Node ≥ 26, ESM (`.mjs`). No build step: pi (jiti) loads `index.ts`
directly. `lib/` modules are plain `.mjs` with hand-written `.d.mts`
declarations for the entry's typecheck. `test/` is dev-only (outside the
package) — the `.mts` fixture is typechecked by the gate (it is in
tsconfig `include`) but is never a build artifact.

## The check gate — wiring & dev-box variant

Per ADR 0001 the gate produces no build output; the entry still loads via
pi's jiti. WIRING: CI (`.github/workflows/checks.yml`) runs exactly
`npm run check` (+ `npm pack --dry-run`, the files-boundary proof); the
shared pre-commit hook (flosDevBox `tools/pre-commit`, symlinked into
`.git/hooks/pre-commit`) is staged-file hygiene — the suite is the CI
job, not the hook.

DEV-BOX VARIANT: on a dev box the headless-Chromium path of
`web-ui.test.mjs` OOMs the box (a Playwright is resolvable there — the
pi-playwright extension's global install — and the driver's native memory
balloons on the browser path), so the check is run with the
deterministic opt-out: `MIRROR_WEBUI_NO_BROWSER=1 npm run check` — this
forces the SAME `web-ui.test.mjs` into its HTTP-level mode (the page's
own endpoints, no browser), which is the full check minus the real-browser
DOM assertions; CI never sets the var, so CI always runs browser mode
(the full browser run is CI's check).

Playwright is NEVER a package dependency: the resolver probes
`MIRROR_WEBUI_PLAYWRIGHT` → package `node_modules` → pi's global install,
and a resolvable copy whose browser is not installed is "unavailable" →
HTTP mode; a stray package-local `node_modules/playwright` is an orphan
(not in the lockfile) that mis-triggers browser mode and is removed, not
installed.

## Test isolation

All automated tmux tests use an isolated socket, never the user's real
tmux server.

## Bridge port & transport

Bridge port `30840` (override: `MIRROR_PORT`), plain HTTP by default
inside the FritzBox/WireGuard setup; optional TLS via
`MIRROR_TLS_CERT`/`MIRROR_TLS_KEY`.

## User config — `mirror.json` in the user-state dir

Config: `mirror.json` in the USER-STATE dir `~/.pi/mirror/` — next to
the shared secret (`token`), so a reinstall (or an install-dir wipe) can
never wipe config or secret. Read at extension load by
`config.mjs:loadConfig`; absent/malformed file or keys → defaults. On
the first load where the user-state file is absent it is materialised
EXACTLY ONCE: an old-location package-root `mirror.json` (an upgrading
user's values) is MIGRATED there (bytes copied; the new file's existence
is the migration marker — the old location is ignored from then on, and
the packaged reference stays in place as the reference shape), or the
built-in defaults SEED it, so a fresh install has a visible file with
explicit defaults to edit. The packaged `mirror.json` ships as the
reference shape only — never the authoritative file. A broken write
never fails the load (defaults apply). Test seam: `MIRROR_CONFIG_FILE`
(file-path override, cf. `MIRROR_TOKEN_FILE`). Keys: `historyLimit`
(int ≥ 1, default 20000), `logging` (bool, default true) and
`maxOfferMb` (int ≥ 1, default 100 — the offer size cap, same
absent/malformed → default rule). The extension passes them to the
bridge child as `MIRROR_HISTORY_LIMIT` / `MIRROR_LOGGING` /
`MIRROR_MAX_OFFER_MB` env (bridge standalone: env or the same defaults).
`historyLimit` is also applied to the tmux server the extension mirrors
(`tmux set-option -g history-limit N`, best-effort, non-fatal) — the web
UI can only show what that server's pane history retains. The web
client's xterm `scrollback` follows the SAME value: the bridge
substitutes the `__SCROLLBACK__` sentinel in index.html with
`SCROLLBACK_LINES` when serving the page (server.mjs), so one key
configures tmux memory, bridge scrollback frame AND client scrollback.
Takes effect on next pi start (no hot reload).

## Bridge state dir — `~/.pi/mirror/runtime/`

The manifest (`commands.json`), the bridge log and the pid file live
together in the BRIDGE STATE DIR = the user-state dir's `runtime/` subdir
(`~/.pi/mirror/runtime/`) — next to the shared secret and `mirror.json`,
so a reinstall, an install-dir wipe, or an install-LOCATION change
(local checkout → git install) can never orphan a long-running bridge's
state: the state follows the user, not the install. (Regression: the old
state dir was `<install>/.runtime/` — after a git reinstall the live
session wrote its manifest to the new install's `.runtime` while the
still-running bridge kept reading the old one, and the web UI served the
stale file until a bridge restart that never came.) First load where the
new manifest is absent migrates the last one, newest first:
`<install>/.runtime/commands.json` (wherever this install sits), then
`~/.pi/mirror/commands.json` (the old standalone-bridge fallback); the
new file's existence is the one-shot marker; never throws.
`MIRROR_STATE_DIR` (dir-path override) moves the whole state dir — the
SAME seam the extension (writer) and the bridge's manifest reader
(`commands.mjs`) honor, so a bridge the extension spawned always reads
what the extension wrote; tests set it to a throwaway dir (the test's
fake session_start never touches live state). The bridge log path keeps
its `MIRROR_LOG_FILE` file override; the standalone-bridge reader
fallback is the user-state `runtime/` dir (no env).

## Auth rate limiting

One shared in-memory counter per IP — 5 failed auth OR token checks
within a 60 s sliding window → 30 s lockout (`/auth` answers 429,
token-gated endpoints reject; a locked IP is rejected even with the right
token). One success or a 60 s quiet gap resets the count. In-memory only
— a bridge restart clears it. Token checks use `auth.mjs:checkToken`
(timing-safe compare). Test seam: `MIRROR_AUTH_LOCK_MS` shortens the
lock window; `authResetForTest()` clears the in-process table.

## Command surface

Commands are flat (`/mirror-status`, …) — pi registers one command per
string, no subcommands.
