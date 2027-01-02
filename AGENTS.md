# AGENTS.md

Shared agent rules live in the Home Repo — read and follow
`/Data/ai/flosDevBox/AGENTS.md` ("Shared agent rules") before starting a task.
Paths resolve against THIS repo root.

## Project Specifics (pi-web-terminal)

- **One documented check command:** `npm run check`
  (`npm run typecheck && npm run lint -- --deny-warnings && npm test`) —
  wired to CI (`.github/workflows/checks.yml`, + `npm pack --dry-run` — the
  files-boundary proof).
- **Dev-box variant:** on the dev box the headless-Chromium path OOMs, so
  run `MIRROR_WEBUI_NO_BROWSER=1 npm run check` (same suite, web UI test in
  HTTP mode). CI always runs full browser mode. Playwright is NEVER a
  package dependency.
- **All automated tmux tests use an isolated socket**, never the user's
  real tmux server.
- **State follows the user, never the install:** config (`mirror.json`),
  the shared secret and bridge state live in the user-state dir
  `~/.pi/mirror/`; the packaged `mirror.json` is the reference shape only,
  never the authoritative file.
