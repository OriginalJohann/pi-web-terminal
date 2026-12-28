// Handover: move a running pi session into a tmux pane so it can be mirrored.
// The state machine BEHIND a deep interface: one entry point, every effect a
// dependency, a result OUT (no side effects). The extension entry is the only
// caller; it builds the user-visible messages from the result and from the
// async events the module reports. The module itself never calls the UI:
// `onEvent` is its only channel to the glue, for the events that outlive
// the returned promise (the slow path's background share / late death).
//
// Two modes, one loop:
//   phone — fork this session into a phone-shaped pane; full evidence (last
//           screen + stderr tail) when the pane dies; 60 s foreground budget.
//   tmux  — resume this session in a background pane; no fork step, shorter
//           budget (25 s), no evidence.
//
// Time is an injected dependency (`now`, `wait`, `schedule`) so tests run
// without real waits. The module itself never touches tmux, the bridge, or
// the filesystem — everything goes through the injected effects.

const MODE_DEFAULTS = {
  phone: { waitMs: 60000, paceMs: 500, bgMs: 1000 },
  tmux: { waitMs: 25000, paceMs: 500, bgMs: 1000 },
};

/**
 * Build the pane command for a handover (exported: the caller's spawn effect
 * runs it as the pane's first line, and the tests can assert on it).
 * @param {object} p {mode, sessionFile, paneLog}
 * @returns {string}
 */
export function paneCommand({ mode, sessionFile, paneLog }) {
  if (mode === "tmux") {
    return `pi --session ${JSON.stringify(sessionFile)}`;
  }
  // phone: fork this session (null = fresh pi), stderr appended to the log
  // (tmux runs the pane command via a shell, so the redirect is the shell's).
  const fork = sessionFile ? ` --fork ${JSON.stringify(sessionFile)}` : "";
  return `pi${fork} 2>>${JSON.stringify(paneLog)}`;
}

/**
 * Run a handover. See the per-field docs for the contract of each effect.
 *
 * @param {object} cfg
 * @param {"phone"|"tmux"} cfg.mode
 * @param {string|null} cfg.sessionFile  the verified session file, or null
 *   (the pane then runs a FRESH pi; the result flags `forkSkipped`).
 * @param {number} cfg.cols
 * @param {number} cfg.rows
 * @param {string} cfg.paneName  the tmux session name (caller: `pi-phone-…` /
 *   `pi-mirror-…`).
 * @param {string|null} cfg.socket  the env tmux socket the pane is spawned
 *   into (null = the tmux default socket).
 * @param {boolean} cfg.insideTmux  is the CALLER inside tmux (its pane env
 *   present)?
 * @param {() => Promise<boolean>} cfg.probeCallerPane  is the CALLER's pane
 *   still alive on its socket? (Stale-env guard: the pane env pointing at a
 *   dead tmux server must refuse the spawn — never silently auto-start a
 *   ghost server the pane cannot belong to.)
 * @param {string|null} cfg.paneLog  the pane stderr log path (phone mode;
 *   the glue owns the file, the module only reads tails from it).
 * @param {(cmd: string, socket: string|null) => Promise<string>} cfg.spawn
 *   Run `tmux new-session -d -s <paneName> -x <cols> -y <rows> <cmd>` on
 *   <socket>, then resolve the pane id (`list-panes -t <paneName>`).
 *   RESOLVES the paneId; REJECTS (Error) when the spawn fails or no pane
 *   is found (the error message is the diagnostic).
 * @param {(id: string) => Promise<boolean>} cfg.pollRegistration
 * @param {(id: string) => Promise<void>} cfg.share  mark the session shared.
 * @param {() => Promise<boolean>} cfg.probePane  is the pane alive?
 * @param {(paneId: string) => Promise<string>} cfg.captureLastScreen
 * @param {(paneLog: string) => Promise<string>} cfg.readLog
 * @param {(event: "late-ready"|"late-died", detail: object) => void} cfg.onEvent
 *   The async events that outlive the promise (slow path only).
 * @param {() => number} [cfg.now]  injectable clock (ms).
 * @param {(ms: number) => Promise<void>} [cfg.wait]  injectable sleep.
 * @param {(ms: number, fn: () => Promise<void>) => void} [cfg.schedule]
 *   one-shot at +ms (default: unref'd setTimeout; tests inject a manual pump).
 * @param {{waitMs?: number, paceMs?: number, bgMs?: number}} [cfg.budget]
 * @param {(name: string) => void} [cfg.onSpawned]  the pane is up.
 * @returns {Promise<HandoverResult>}  see handover.d.mts.
 */
export async function runHandover(cfg) {
  const isPhone = cfg.mode === "phone";
  const def = MODE_DEFAULTS[cfg.mode];
  const now = cfg.now ?? (() => Date.now());
  const wait = cfg.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const schedule = cfg.schedule ?? ((ms, fn) => { const t = setTimeout(fn, ms); t.unref?.(); });
  const waitMs = cfg.budget?.waitMs ?? def.waitMs;
  const paceMs = cfg.budget?.paceMs ?? def.paceMs;
  const bgMs = cfg.budget?.bgMs ?? def.bgMs;

  const forkSkipped = isPhone && cfg.sessionFile === null;
  const paneLog = cfg.paneLog ?? "";

  // -- stale-env guard (before any spawn) ---------------------------------
  // The pane env points at a tmux server that is gone (the server died or
  // the pane env is from a reused shell). Spawning would auto-start a
  // throwaway "ghost" server the pane cannot belong to — refuse instead;
  // re-running the command outside the stale env is the fix.
  if (cfg.insideTmux && !(await cfg.probeCallerPane())) {
    return {
      status: "refused",
      reason: "stale-tmux-env",
      paneId: null,
      forkSkipped,
    };
  }

  // -- spawn ---------------------------------------------------------------
  let paneId = "";
  try {
    paneId = await cfg.spawn(paneCommand({ mode: cfg.mode, sessionFile: cfg.sessionFile, paneLog }), cfg.socket);
  } catch (e) {
    return { status: "spawn-failed", paneId: null, error: String((e && e.message) || e), forkSkipped };
  }

  cfg.onSpawned?.(cfg.paneName);
  const newId = `pi:${paneId}`;
  const share = () => cfg.share(newId).catch(() => {});

  // -- wait for registration -----------------------------------------------
  // Poll the bridge; between rounds the phone mode probes pane liveness and
  // captures the last screen (evidence if the pane dies). A dead pane ends
  // the wait early — waiting for a dead pane is a lie.
  let registered = false;
  let lastScreen = "";
  const t0 = now();
  while (now() - t0 < waitMs) {
    if (await cfg.pollRegistration(newId)) { registered = true; break; }
    if (isPhone && !(await cfg.probePane())) break;
    if (isPhone) {
      lastScreen = (await cfg.captureLastScreen(paneId).catch(() => "")).trim();
    }
    await wait(paceMs);
  }
  if (registered) await share(); // share exactly once: on discovery

  if (registered) {
    return { status: "ready", paneId, sessionFile: cfg.sessionFile, forkSkipped };
  }

  // -- not registered in budget ------------------------------------------
  if (isPhone) {
    if (!(await cfg.probePane())) {
      // pane is gone — carry the last screen we captured plus the stderr
      // tail (a dead TTY screen is useless; the crash lands in the log).
      let logTail = "";
      try { logTail = (await cfg.readLog(paneLog)).trim().slice(-600); } catch {}
      return {
        status: "died",
        paneId,
        forkSkipped,
        evidence: { lastScreen, logTail, paneLog },
      };
    }
    // slow: pane alive, unregistered — background wait, share on discovery;
    // a late death is still reported (the promise already returned). The
    // check re-schedules itself until it settles (registered or died).
    let settled = false;
    const settle = async (ok) => {
      if (settled) return; settled = true;
      if (ok) {
        await share(); // share exactly once: on (late) discovery
        cfg.onEvent("late-ready", { paneId, paneName: cfg.paneName });
      } else {
        let logTail = "";
        try { logTail = (await cfg.readLog(paneLog)).trim().slice(-400); } catch {}
        cfg.onEvent("late-died", { paneId, paneName: cfg.paneName, logTail });
      }
    };
    const tick = async () => {
      if (settled) return;
      if (await cfg.pollRegistration(newId)) { await settle(true); return; }
      if (!(await cfg.probePane())) { await settle(false); return; }
      schedule(bgMs, tick); // still starting: check again
    };
    schedule(bgMs, tick);
    return { status: "slow", paneId, sessionFile: cfg.sessionFile, forkSkipped };
  }

  // tmux mode: no evidence path — "it will pick it up once it registers".
  return { status: "slow", paneId, sessionFile: cfg.sessionFile, forkSkipped: false };
}
