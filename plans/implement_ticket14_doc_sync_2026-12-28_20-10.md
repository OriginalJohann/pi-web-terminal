# Ticket 14: Doc sync — gate, install, config, spec-driven pointers

Feature 01 (`01-pi-web-terminal-fully-automated`). Status: implementing.
Blocked by 13 (done: commit 3fbb1a6) — clear.

## What to build (verified state before starting)
Docs were largely synced by tickets 05/12/13 (install model, config at the
new home, gate recorded). This ticket fixes what remains stale:
1. **Gate wiring is real:** the single gate is wired to CI — new
   `.github/workflows/checks.yml` (modeled on pi-discord-bridge's
   checks.yml) that runs exactly `npm ci && npm run check`
   (+ `npm pack --dry-run`, the files-boundary proof). The shared
   pre-commit hook (flosDevBox/tools/pre-commit, symlinked into
   .git/hooks) stays as staged-file hygiene. Recorded in STRUCTURE.md.
2. **State-dir accuracy** (docs pointing at old locations):
   - README state table: `~/.pi/mirror/` now holds `token` AND
     `mirror.json` (config); `bridge.log`/`bridge.pid`/`commands.json`
     live in `<install dir>/.runtime/` when extension-spawned (standalone
     bridge: log falls back to `~/.pi/mirror/bridge.log`).
   - HANDBOOK: kill-switch points at `.runtime/bridge.pid`; config bullet's
     log location corrected; non-Nix step 4 "incl. node_modules/" fixed
     (files boundary ships index.ts, lib/, bridge/, mirror.json only;
     ws installed by npm at the root for git installs).
   - index.ts line 788 comment: manifest is `<install dir>/.runtime/commands.json`
     (BRIDGE_STATE_DIR), not `~/.pi/mirror/commands.json`.
3. **Test-file headers** (doc lines of the tree): bridge.test.mjs's stale
   auth description (throwaway token, not the user's real password);
   "rollout copies" phrasing in web-ui/fake-pi headers → the
   `files`-boundary wording.
4. **Spec-driven pointer:** HANDBOOK's "specs live in the home repo's
   .scratch lane" → "this repo's gitignored .scratch lane".

Not changed (verified correct): README/HANDBOOK install sections already
say `pi install` local path + git ref (verified in ticket 12); no
manual-copy instructions remain; no doc points at the deleted manual
procedure (mentions are the negation: "no manual checks required").

## Steps
- [x] 1. `.github/workflows/checks.yml` (new): Node 26, tmux +
      playwright/chromium installed, `npm ci` → `npm run check` →
      `npm pack --dry-run`; triggers: PR + push master/home-repo branch
- [x] 2. STRUCTURE.md: tree row for `.github/` + gate wiring in Conventions
- [x] 3. README.md: state table split (user-state dir vs .runtime/),
      updated: date
- [x] 4. HANDBOOK.html: CI line, spec-driven pointer, state-dir fixes
- [x] 5. index.ts stale comment; test headers (bridge.test.mjs,
      web-ui.test.mjs, fake-pi.mts)
- [x] 6. `npm run check` green once at the end
- [x] 7. commit (f53bee1); `code-review` (standards + spec, no fixes required); close out

## Notes
- CI matrix: single ubuntu job — the suite is tmux-based (no tmux on
  Windows; one machine = one gate, no split).
- Playwright in CI is resolved at runtime per the test's own contract
  (`npm i --no-save playwright` → package node_modules → browser mode),
  NOT added to package.json (spec: never a package dep).
- `.scratch` ticket file is git-ignored — its status update stays local.
