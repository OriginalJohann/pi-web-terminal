// Handover module tests: drive the state machine THROUGH its interface —
// spawn, liveness probe, registration poll, last-screen capture, share,
// notify, and time are all injected. No real tmux, no real bridge, no real
// waits. The module is the package's deepest seam (spec: "everything below
// it is implementation, faked per test"); the extension entry's glue and
// the fake-pi fixture live above it.

import assert from "node:assert";
import { runHandover, paneCommand } from "../pi-tmux-mirror/lib/handover.mjs";

// ---- fakes -----------------------------------------------------------------

function makeTime() {
  let t = 0;
  const timers = [];
  return {
    now: () => t,
    wait: async (ms) => { t += ms; },
    schedule: (ms, fn) => { timers.push({ at: t + ms, fn }); },
    async pump(maxRuns = Infinity) {
      // Fast-forward to each due timer and run it (a timer may schedule
      // more — the loop follows the chain). maxRuns caps how many timer
      // invocations are played (for "stays armed" tests that never settle).
      let remaining = maxRuns;
      for (let guard = 0; guard < 10000; guard++) {
        if (remaining <= 0) return;
        const pending = timers.filter((x) => !x.ran);
        if (!pending.length) return;
        t = pending.reduce((m, x) => Math.min(m, x.at), Infinity);
        for (const x of pending.filter((x) => !x.ran && x.at <= t)) {
          if (remaining <= 0) break;
          x.ran = true;
          remaining--;
          await x.fn();
        }
      }
      throw new Error("timer pump did not settle");
    },
    pending: () => timers.filter((x) => !x.ran),
  };
}

async function makeFakes({ regAfter = Infinity, aliveRounds = [], paneLog = "", spawnError = null, callerAlive = true } = {}) {
  const time = makeTime();
  const calls = { poll: 0, share: 0, probe: 0, capture: 0 };
  let pollCount = 0;
  // impl: the behaviors. The cfg side delegates to impl.* by REFERENCE, so
  // tests can swap a behavior mid-flight (the module captured the cfg
  // functions at runHandover time; the indirection is how tests reach the
  // same thing the module reaches).
  const impl = {
    spawn: async (cmd, socket) => {
      fakes.spawnCmds.push({ cmd, socket });
      if (spawnError) throw spawnError;
      return "%7";
    },
    poll: async () => { calls.poll++; pollCount++; return pollCount > regAfter; },
    share: async () => { calls.share++; },
    probe: async () => { calls.probe++; return aliveRounds[calls.probe - 1] !== false; },
    capture: async () => { calls.capture++; return "screen line " + calls.capture; },
    readLog: async () => paneLog,
    probeCallerPane: async () => callerAlive,
  };
  const fakes = {
    time,
    impl,
    spawnCmds: [],
    spawn: (cmd, socket) => impl.spawn(cmd, socket),
    pollRegistration: (id) => impl.poll(id),
    share: (id) => impl.share(id),
    probePane: () => impl.probe(),
    captureLastScreen: (paneId) => impl.capture(paneId),
    readLog: (p) => impl.readLog(p),
    probeCallerPane: () => impl.probeCallerPane(),
    events: [],
    onEvent: (e, d) => { fakes.events.push({ e, d }); },
    calls,
    pending: time.pending,
  };
  return fakes;
}

function baseCfg(fakes, over = {}) {
  return {
    mode: "phone",
    sessionFile: "/tmp/sess.jsonl",
    cols: 50,
    rows: 100,
    paneName: "pi-phone-123-456",
    socket: "/tmp/sock",
    insideTmux: false,
    paneLog: "/tmp/pane.log",
    budget: { waitMs: 2000, paceMs: 500, bgMs: 1000 },
    ...fakesPick(fakes),
    ...over,
  };
}

function fakesPick(f) {
  return {
    spawn: f.spawn,
    pollRegistration: f.pollRegistration,
    share: f.share,
    probePane: f.probePane,
    captureLastScreen: f.captureLastScreen,
    readLog: f.readLog,
    probeCallerPane: f.probeCallerPane,
    onEvent: f.onEvent,
    now: f.time.now,
    wait: f.time.wait,
    schedule: f.time.schedule,
  };
}

// ---- paneCommand ------------------------------------------------------------

function testPaneCommand() {
  assert.equal(
    paneCommand({ mode: "phone", sessionFile: "/tmp/s.jsonl", paneLog: "/tmp/p.log" }),
    'pi --fork "/tmp/s.jsonl" 2>>"/tmp/p.log"',
  );
  assert.equal(paneCommand({ mode: "phone", sessionFile: null, paneLog: "/tmp/p.log" }), 'pi 2>>"/tmp/p.log"');
  assert.equal(paneCommand({ mode: "tmux", sessionFile: "/tmp/s.jsonl" }), 'pi --session "/tmp/s.jsonl"');
}

// ---- ready -----------------------------------------------------------------

async function testReady() {
  const f = await makeFakes({ regAfter: 2 });
  const r = await runHandover(baseCfg(f));
  assert.equal(r.status, "ready");
  assert.equal(r.paneId, "%7");
  assert.equal(r.sessionFile, "/tmp/sess.jsonl");
  assert.equal(r.forkSkipped, false);
  assert.equal(f.calls.share, 1, "shared exactly once, on discovery");
  assert.equal(f.events.length, 0);
  // fork command + socket went to the spawn effect
  assert.equal(f.spawnCmds.length, 1);
  assert.equal(f.spawnCmds[0].cmd, 'pi --fork "/tmp/sess.jsonl" 2>>"/tmp/pane.log"');
  assert.equal(f.spawnCmds[0].socket, "/tmp/sock");
}

async function testReadySharesAfterRegistrationNotBefore() {
  const f = await makeFakes({ regAfter: 3 });
  const shareAt = { poll: null };
  const origPoll = f.pollRegistration;
  f.pollRegistration = async (id) => {
    const ok = await origPoll(id);
    if (ok) shareAt.poll = f.calls.share; // share count at the moment registration lands
    return ok;
  };
  const r = await runHandover(baseCfg(f));
  assert.equal(r.status, "ready");
  assert.equal(shareAt.poll, 0, "no share before registration was observed");
}

// ---- fork skipped ----------------------------------------------------------

async function testForkSkipped() {
  const f = await makeFakes({ regAfter: 0 });
  const r = await runHandover(baseCfg(f, { sessionFile: null }));
  assert.equal(r.status, "ready");
  assert.equal(r.forkSkipped, true, "result flags: the pane does NOT contain this conversation");
  assert.equal(f.spawnCmds[0].cmd, 'pi 2>>"/tmp/pane.log"', "fresh pi, no --fork");
}

// ---- stale tmux env --------------------------------------------------------

async function testStaleTmuxEnvRefused() {
  const f = await makeFakes({ callerAlive: false });
  const r = await runHandover(baseCfg(f, { insideTmux: true }));
  assert.equal(r.status, "refused");
  assert.equal(r.reason, "stale-tmux-env");
  assert.equal(r.paneId, null);
  assert.equal(f.spawnCmds.length, 0, "nothing spawned — never auto-start a ghost server");
  assert.equal(f.calls.share, 0);
  assert.equal(f.events.length, 0);
}

async function testStaleGuardPassesWhenPaneAlive() {
  const f = await makeFakes({ callerAlive: true, regAfter: 0 });
  const r = await runHandover(baseCfg(f, { insideTmux: true }));
  assert.equal(r.status, "ready", "live caller pane: the guard passes");
  assert.equal(f.spawnCmds.length, 1);
}

async function testNotInTmuxNoGuard() {
  const f = await makeFakes({ callerAlive: false, regAfter: 0 });
  const r = await runHandover(baseCfg(f, { insideTmux: false }));
  assert.equal(r.status, "ready", "outside tmux there is no env to be stale");
}

// ---- spawn failed ----------------------------------------------------------

async function testSpawnFailed() {
  const f = await makeFakes({ spawnError: new Error('tmux: session already exists: "pi-phone-123-456"') });
  const r = await runHandover(baseCfg(f));
  assert.equal(r.status, "spawn-failed");
  assert.equal(r.paneId, null);
  assert.match(r.error, /session already exists/);
  assert.equal(f.calls.share, 0);
  assert.equal(f.spawnCmds.length, 1);
}

// ---- died ------------------------------------------------------------------

async function testDied() {
  // Rounds: registration never lands; the pane dies on probe #3 (during the
  // wait), the final probe (after the wait) also reports dead.
  const f = await makeFakes({ regAfter: Infinity, aliveRounds: [true, true, false, false], paneLog: "boom: Cannot fork: source session file is empty or invalid\n" + "x".repeat(700) });
  const r = await runHandover(baseCfg(f));
  assert.equal(r.status, "died");
  assert.equal(r.paneId, "%7");
  assert.ok(r.evidence.lastScreen.length > 0, "last screen carried as evidence");
  assert.equal(r.evidence.logTail.length, 600, "stderr tail is the last 600 chars");
  assert.ok(r.evidence.logTail.startsWith("x"), "tail is the END of the log");
  assert.equal(r.evidence.paneLog, "/tmp/pane.log");
  assert.equal(f.calls.share, 0, "a dead pane is never shared");
  assert.equal(f.events.length, 0, "died before budget: no async events");
}

// ---- slow ------------------------------------------------------------------

async function testSlowThenLateReady() {
  const f = await makeFakes({ regAfter: Infinity });
  const r = await runHandover(baseCfg(f));
  assert.equal(r.status, "slow");
  assert.equal(r.paneId, "%7");
  assert.equal(f.calls.share, 0, "nothing shared while unregistered");
  assert.equal(f.pending().length, 1, "one background check armed");

  // Late discovery: the background check sees the registration.
  f.impl.poll = async () => true;
  await f.time.pump();
  assert.equal(f.calls.share, 1, "shared exactly once, on (late) discovery");
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].e, "late-ready");
  assert.equal(f.events[0].d.paneId, "%7");

  // The check is settled: pumping again changes nothing.
  await f.time.pump();
  assert.equal(f.calls.share, 1);
  assert.equal(f.events.length, 1);
}

async function testSlowThenLateDied() {
  const f = await makeFakes({ regAfter: Infinity, aliveRounds: Array(100).fill(true), paneLog: "crash" + "y".repeat(500) });
  const r = await runHandover(baseCfg(f));
  assert.equal(r.status, "slow");
  // The pane dies AFTER the foreground wait (probe count already advanced in
  // the wait loop); the background probes now report dead.
  f.impl.probe = async () => false;
  await f.time.pump();
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].e, "late-died");
  assert.equal(f.events[0].d.logTail.length, 400);
  assert.equal(f.calls.share, 0, "a dead pane is never shared");
}

async function testSlowStaysSlowUntilSettled() {
  const f = await makeFakes({ regAfter: Infinity, aliveRounds: Array(100).fill(true) });
  const r = await runHandover(baseCfg(f));
  assert.equal(r.status, "slow");
  // Nothing settles: the check re-arms itself and reports nothing.
  await f.time.pump(3);
  assert.equal(f.calls.share, 0);
  assert.equal(f.events.length, 0);
  assert.ok(f.pending().length >= 1, "still armed — it keeps checking");
}

// ---- tmux mode -------------------------------------------------------------

async function testTmuxHandoverReady() {
  const f = await makeFakes({ regAfter: 1 });
  const r = await runHandover(baseCfg(f, {
    mode: "tmux",
    sessionFile: "/tmp/s.jsonl",
    cols: 200,
    rows: 50,
    paneName: "pi-mirror-123",
    paneLog: null,
  }));
  assert.equal(r.status, "ready");
  assert.equal(f.spawnCmds[0].cmd, 'pi --session "/tmp/s.jsonl"', "resume, not fork");
  assert.equal(f.calls.share, 1);
  assert.equal(f.calls.probe, 0, "tmux mode: no liveness probes, no evidence");
  assert.equal(f.calls.capture, 0);
}

async function testTmuxHandoverSlowNoBackground() {
  const f = await makeFakes({ regAfter: Infinity });
  const r = await runHandover(baseCfg(f, {
    mode: "tmux",
    sessionFile: "/tmp/s.jsonl",
    paneName: "pi-mirror-123",
    paneLog: null,
  }));
  assert.equal(r.status, "slow");
  assert.equal(f.pending().length, 0, "tmux mode: no background share (the caller exits)");
  assert.equal(f.calls.probe, 0, "no liveness probes in tmux mode");
}

// ---- run --------------------------------------------------------------------

async function main() {
  const tests = [
    ["paneCommand: fork/fresh/resume", testPaneCommand],
    ["ready: registration → shared exactly once", testReady],
    ["ready: no share before registration lands", testReadySharesAfterRegistrationNotBefore],
    ["fork skipped: fresh pi, result flags it", testForkSkipped],
    ["stale tmux env: refused, nothing spawned", testStaleTmuxEnvRefused],
    ["stale guard: live caller pane passes", testStaleGuardPassesWhenPaneAlive],
    ["stale guard: outside tmux there is no env", testNotInTmuxNoGuard],
    ["spawn failed: distinct failure result", testSpawnFailed],
    ["died: evidence = last screen + stderr tail", testDied],
    ["slow: background wait → share on late discovery", testSlowThenLateReady],
    ["slow: late death reported with log tail", testSlowThenLateDied],
    ["slow: stays armed until it settles", testSlowStaysSlowUntilSettled],
    ["tmux: same loop, resume, no probes, ready", testTmuxHandoverReady],
    ["tmux: slow returns without a background check", testTmuxHandoverSlowNoBackground],
  ];
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`[handover] ok — ${name}`);
    } catch (e) {
      failed++;
      console.error(`[handover] FAIL — ${name}`);
      console.error(String(e && e.stack ? e.stack : e).split("\n").slice(0, 4).join("\n"));
    }
  }
  process.exit(failed ? 1 : 0);
}

main();
