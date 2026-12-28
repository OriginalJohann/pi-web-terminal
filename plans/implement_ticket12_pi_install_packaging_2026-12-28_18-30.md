# Ticket 12: `pi install` packaging — installable package, no-op command gone

Feature 01 (`01-pi-web-terminal-fully-automated`). Status: implementing.

## What to build
The package installs the way the reference project (pi-discord-bridge) does:
`pi install` from a local path **and** the git reference form works on this
machine and on a clean target. The manifest is no longer private; the `files`
boundary ships exactly the documented tree; the no-op install command is
removed (registration + manifest entry + doc lines). Verification is a real
local `pi install` of the package, the gate still passing, and the extension
loading from the install location (pi jiti — no build output).

## Layout decision (user-confirmed 2026-12-28)
Repo root BECOMES the package root (pi-discord-bridge model). Rationale,
verified against installed pi 1.11.0 (`core/package-manager.js`):
- `pi install <local path>` resolves the dir and reads its `package.json`
  `pi.extensions` — works for a subdirectory, but `files`/manifest must live
  at the discovered root.
- `pi install git:<host>/<owner>/<repo>`: `git clone` → `npm install --omit=dev`
  **at the clone root** (only if a root `package.json` exists) → discover
  resources **only at the clone root** (root manifest or conventional
  `extensions/` dir). The current layout (package in `pi-tmux-mirror/`, no root
  manifest) discovers **nothing** on a git install. Moving the package to the
  repo root is the only layout where both forms work. Spec: "if `pi install`
  requires a different repo layout, that is a new decision and the work stops
  to ask" — user chose the restructure.

## Steps
- [x] 1. `git mv pi-tmux-mirror/{package.json,package-lock.json,tsconfig.json,
        .eslintignore,index.ts,mirror.json} lib/ bridge/` to repo root
- [x] 2. move on-disk (untracked) `node_modules/`, `.runtime/` to root
- [x] 3. `package.json`: drop `"private": true`; add `"files"` = exactly the
      documented tree (index.ts, lib/, bridge/, mirror.json); keep
      `pi.extensions`, scripts, deps, peer/dev deps
- [x] 4. remove `/mirror-install`: registration in index.ts, its manifest
      projection (flows from registration), doc lines (HANDBOOK, README,
      STRUCTURE, test-header comments)
- [x] 5. fix path refs: index.ts `findBridgeDir` repo candidate, bridge/
      config.mjs layout comments, test/ imports (`../pi-tmux-mirror/X` →
      `../X`), tsconfig include, .eslintignore, .gitignore
- [x] 6. docs: README/HANDBOOK/STRUCTURE — install model = `pi install` (local
      path + git ref), `files` boundary, no-op gone; update tree
- [x] 7. verify: `pi install <local path>` (throwaway HOME) + `pi list`;
      `npm run check` green; installed copy boots bridge (ws resolves)
- [x] 8. commit to current branch (`2d8c4c3`)
- [x] 9. `code-review` skill; commit fixes on top (two-axis review: 0 hard findings, no code fixes needed)

## Notes
- `files` also scopes `npm pack` — "rollout ships exactly the documented tree."
- test/ stays at repo root, OUTSIDE the package `files` boundary (dev-only).
- Config `mirror.json` stays in the package root (shipped as reference shape);
  user config durability is ticket 13, not this one.
- `npm run check` = typecheck && lint && test (unchanged), run from repo root.
