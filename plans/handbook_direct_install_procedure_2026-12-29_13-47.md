# Plan: HANDBOOK — document the real (direct) install procedure

- [x] Adjust "Setup — Nix systems" step 3: git source (pinned to the working
      branch) as the primary install; local path as the dev/reference form;
      corrected "where the extension finds bridge/" (copy exists for git
      installs; no-copy claim applies to the local path only)
- [x] Add the update flow to the same step: push to the branch →
      `pi update --extensions` (pi reconciles the clone to the ref, runs
      `npm install --omit=dev`)
- [x] Adjust "Setup — non-Nix systems" step 4: same two source kinds, same
      dependency note (git install auto-installs `ws`; local path uses the
      working copy)
- [x] Gate (`npm run check`) green
- [x] Commit + push (9e7dccc on `home-repo-pi-web-terminal`), then
      `pi update --extensions` (installed copy reconciled d32d82f -> 9e7dccc)
