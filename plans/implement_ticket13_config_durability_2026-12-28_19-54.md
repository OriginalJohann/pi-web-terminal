# Ticket 13: Config durability — config next to the secret, reinstall-proof

Feature 01 (`01-pi-web-terminal-fully-automated`). Status: implementing.
Blocked by 12 (done: commit 2d8c4c3) — clear.

## What to build
User config moves from the extension install dir to the user-state dir that
already holds the shared secret (`~/.pi/mirror/`, next to `token`), and is
read from there (absent/malformed still → defaults). The prefilled config
file with explicit defaults ships in the package as the reference shape
only. A reinstall can never wipe user config or the secret (both live
outside the install dir). An existing old-location config file is migrated
once on first load (then ignored), so upgrading users keep their values.

## Design
- **Authoritative file:** `~/.pi/mirror/mirror.json` (user-state dir).
  `config.mjs:resolveConfigFile()`; test seam `MIRROR_CONFIG_FILE`
  (file-path override, cf. `MIRROR_TOKEN_FILE`).
- **One-shot materialize on first load where it is absent**
  (`config.mjs:loadConfig`): (1) MIGRATE — package-root `mirror.json`
  exists → its bytes are copied (marker = the NEW file's existence; the
  old location is ignored from then on, the packaged reference stays as
  the reference shape), or (2) SEED — no old file → built-in defaults
  written (visible file to edit). Broken write → log + defaults, never
  throws (unchanged failure behaviour).
- **Unchanged:** keys, defaults, per-key validation, bridge env hand-off
  (`MIRROR_HISTORY_LIMIT`/`MIRROR_LOGGING`), read-at-load timing.

## Steps
- [x] 1. `bridge/config.mjs`: user-state dir + migrate-once/seed +
      `resolveConfigFile()`; `bridge/config.d.mts` declarations
- [x] 2. `index.ts`: comment block updated (config = user-state dir,
      one-time migration); no code change (loadConfig signature unchanged)
- [x] 3. tests: `test/bridge.test.mjs` `testConfig` rewritten (seed,
      migrate, old-location-ignored, reinstall-wipe survival, 0600,
      unchanged validation cases, broken-materialization case); the three
      `index.ts` importers get a throwaway `MIRROR_CONFIG_FILE` so the
      one-shot materialize never touches the real `~/.pi/mirror`
- [x] 4. docs: STRUCTURE.md (tree + Conventions config paragraph),
      HANDBOOK.html (config bullet), GLOSSARY.md (user-state dir entry)
- [x] 5. `npm run check` green (full suite once at the end — typecheck, lint --deny-warnings, all 5 test files)
- [ ] 6. commit to current branch (git-safeguard: approval needed — staged, awaiting confirmation)
- [x] 7. `code-review` skill: two-axis review, no hard findings, no code fixes needed
- [ ] 8. close out: ticket 13 → done, plan marked

## Notes
- `mirror.json` stays in package `files` — now reference shape only
  (already prefilled explicit defaults).
- The repo-root `mirror.json` is the old location AND the reference shape:
  its bytes are migrated if present (may be the untouched reference — same
  result as seeding).
- Migration is silent-copy, not move: the old file remains on disk as the
  shipped reference; the new file's existence is what makes it "once".
- `npm run check` = typecheck && lint && test (unchanged), repo root.
