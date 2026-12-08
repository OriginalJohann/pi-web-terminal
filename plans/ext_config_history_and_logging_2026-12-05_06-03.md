---
type: plan
updated: 2026-12-05
---

# Plan: extension config file (historyLimit + logging)

Date: 2026-12-05. Task: config file in the extension's install dir controls
scrollback/history limit (default 20000) and a logging on/off flag (default on).

## Subtasks
1. [x] Verify tmux 3.8: server-global `history-limit` propagates to existing panes (verified on isolated socket).
2. [x] New shared module `pi-tmux-mirror/bridge/config.mjs`:
   - `loadConfig(extDir)`: read `<extRoot>/mirror.json` (extRoot = dirname(extDir),
     works from repo + installed + ~/.pi/mirror/bridge layouts); defaults
     `{ historyLimit: 20000, logging: true }`; tolerate missing/malformed (defaults).
   - `resolveExtDir(callerDir)`: own dir → parent → parent/.. (3 layouts).
3. [x] `log.mjs`: logging off (`MIRROR_LOGGING=0` env, set by the extension) →
   console.* go to real stdout (nothing logged, no file, no rotation).
4. [x] `registry.mjs`: replace hardcoded `SCROLLBACK_LINES = 200` with
   `MIRROR_HISTORY_LIMIT` env (default 20000, clamp ≥ 1).
5. [x] `index.ts`: resolve ext root → load config →
   - pass `MIRROR_HISTORY_LIMIT` + `MIRROR_LOGGING` to the bridge child env (spawn).
   - `applyHistoryLimit(cfg)`: `tmux set-option -g history-limit N` best-effort on
     the env's socket if in tmux, else no-arg `tmux set-option -g history-limit N`
     (auto-start/reuse a server; warn+notify on failure, non-fatal).
   - `logBridgeFail`: no-op when logging is off.
6. [x] Ship a default `pi-tmux-mirror/mirror.json` (the example/defaults file).
7. [x] `test/bridge.test.mjs`:
   - env `MIRROR_HISTORY_LIMIT=1` + `MIRROR_LOGGING=0`: bridge boots, logs to
     stdout (captured), no log file created.
   - `MIRROR_LOGGING=1` (default): existing MIRROR_LOG_FILE test keeps passing.
   - direct unit assert: sendHistoryFrame honors MIRROR_HISTORY_LIMIT.
8. [x] Run `npm test` from `pi-tmux-mirror/bridge` (green).
9. [x] Update `STRUCTURE.md` (+ README/config note) in the same step.
10. [x] LIVE INSTALL (done for user review):
   - Backed up the stale installed extension → /tmp/pi-tmux-mirror-installed-backup-1796457968.
   - Installed latest into ~/.pi/agent/extensions/pi-tmux-mirror/ (index.ts, mirror.json, package.json, bridge/ — was pre module-split).
   - Killed 3 orphaned test bridges (112061/167992/172708, test ports).
   - Restarted the live bridge (86474 → 244095) with the new config env (MIRROR_HISTORY_LIMIT=20000, MIRROR_LOGGING=1, MIRROR_TMUX); re-registered the phone session pi:%0 (pi-phone-6738-35266, shared). Verified: 1 bridge, /healthz ok, capture-pane works, env present, installed==workspace.
   - CAVEAT: the running pi (session 6738) still holds the old index.ts in memory. The live bridge + scroll window + config are all current, but to have pi itself run the new index.ts end-to-end (config plumbing, applyHistoryLimit, config-driven logging) the user should restart pi; then /mirror-phone runs the latest code top-to-bottom.
11. [x] STATE/CONFIG REFACTOR (user asked "move everything out of ~/.pi/mirror into the extension dir"): DONE.
   - New layout: runtime state (bridge.log, bridge.pid, commands.json) moved from ~/.pi/mirror to a `.runtime/` dir next to the extension install (EXT_DIR/.runtime). Token STAYS in ~/.pi/mirror (it's a secret — never next to code, must survive reinstall).
   - index.ts: added BRIDGE_STATE_DIR (=EXT_DIR/.runtime, fallback ~/.pi/mirror/runtime); BRIDGE_LOG/BRIDGE_PID_FILE/MANIFEST_FILE point there; logBridgeFail/ensureBridge/writeManifest mkdir the new dirname; spawn passes MIRROR_STATE_DIR env (only when logging on, so logging-off keeps the no-file guarantee); removed INSTALLED_BRIDGE_DIR + its findBridgeDir candidate; /mirror-install is now a no-op (nothing to install — bridge ships in the ext dir).
   - bridge/log.mjs: LOG_FILE = MIRROR_LOG_FILE || MIRROR_STATE_DIR/bridge.log || ~/.pi/mirror/bridge.log (fallback preserved for logging-off/standalone/tests).
   - bridge/commands.mjs: manifest read = MIRROR_STATE_DIR/commands.json || ~/.pi/mirror/commands.json.
   - Updated stale comments (index.ts, config.mjs).
   - VERIFIED: tsc parse clean; test/bridge.test.mjs passes (uses MIRROR_LOG_FILE/TOKEN_FILE/HOME — all still honored, MIRROR_STATE_DIR unset→old fallbacks); installed ext matches workspace (fixed a `cp -r` nesting bug that had created bridge/bridge); live bridge (273883) restarted with MIRROR_STATE_DIR=<ext>/.runtime; .runtime/ has log+pid+commands.json; ~/.pi/mirror now contains ONLY token; /api/commands returns all 36 incl. 10 mirror-*; single bridge; phone live.
   - CAVEAT (same as #10): restart pi so the in-memory index.ts picks up the new state paths; until then an old-code /mirror-* run would write to ~/.pi/mirror.

## Decisions
- Config file: `mirror.json` in the extension ROOT install dir
  (e.g. `~/.pi/agent/extensions/pi-tmux-mirror/mirror.json`). Keys:
  `historyLimit` (int ≥ 1, default 20000), `logging` (bool, default true).
- Extension applies `history-limit` to the tmux SERVER (`set-option -g`),
  since the web UI can only show what the bridge can capture from that
  server's pane history; mirror sessions on OTHER servers use that server's
  own limit (documented).
- Logging off = no `bridge.log` writing at all (bridge console → real stdout,
  extension pipe closed, `[mirror]` failure markers suppressed).
- Env names `MIRROR_HISTORY_LIMIT` / `MIRROR_LOGGING` (same `MIRROR_*` family),
  set by the extension at spawn; bridge standalone falls back to env/defaults.
- Config changes take effect on next pi start (no hot reload, no
  /mirror-config command — YAGNI).
