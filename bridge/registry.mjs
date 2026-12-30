// Session registry for the bridge: the in-memory set of registered tmux panes,
// the per-session capture loop, and the fan-out of screen frames / session
// events to connected clients.
//
// Kept out of server.mjs so the HTTP router stays thin (~250 lines). The
// registry owns:
//   - the registry Map (id -> session)
//   - the per-session capture loop (startCapture/stopCapture) and its diff
//     state (prevLines/lastSize/ticking/closed)
//   - fan-out to connected clients (broadcast, broadcastSessions)
//   - REST mutators (registerSession) and the liveness sweep
//
// It has no HTTP knowledge: it emits frames to the WS clients and mutates the
// registry; server.mjs translates requests into these calls and sends responses.
import path from "node:path";
import { WebSocket } from "ws";
import { normalizeScreen, diffScreen } from "./screen.mjs";
import { tmuxExec } from "./tmux.mjs";
import { listOffers, dropSession } from "./offers.mjs";

const CAPTURE_INTERVAL_MS = 150;

// Scrollback on connect: how many lines ABOVE the visible screen a freshly
// connected client receives (the pane's history, written into its xterm
// scrollback before the full-screen frame). 200 ≈ the last minute of a busy
// pi run on a 24-row pane; -S -N with larger N is untested for perf on huge
// histories (deliberate limit).
// Scrollback on connect: the last N history lines the web UI can scroll back
// to. Controlled by the extension config ("historyLimit" in mirror.json —
// the extension passes MIRROR_HISTORY_LIMIT at bridge spawn); default 20000.
// The bridge sends min(N, what the pane actually remembers) — the pane's real
// memory is its tmux history-limit, which the extension sets on the tmux
// server from the same config value.
export const SCROLLBACK_LINES = Math.max(1, Number(process.env.MIRROR_HISTORY_LIMIT) || 20000);

// id -> { id, tmuxTarget, cwd, sessionFile, pid, shared, createdAt,
//         clients: Set<WebSocket>,  // connected WS clients for this session
//         timer: null | interval,   // capture interval (running while clients exist)
//         prevLines: string[],      // last captured screen (per session, not per client)
//         lastSize: { cols, rows } | null,
//         ticking: boolean,         // in-flight tick guard (one capture per session in flight)
//         closed: boolean }         // capture stopped (all clients gone or pane dead)
export const registry = new Map();

// Last shared state per PANE TARGET (not per registration id). The registry
// is keyed by id ("pi:<pane>") and a session_shutdown DELETE removes the whole
// entry — but the shared state is a property of the MIRROR (the pane), not of
// the registration: a pi session_shutdown (quit) is indistinguishable to the
// bridge from a /mirror stop, yet the pane keeps running and its next
// session_start re-POSTs shared:false, which used to be final — the shared
// flag silently died with the registration and the session vanished from the
// phone after every /reload, /new, /resume or /fork. Remembering the state
// per target lets a fresh registration inherit it: session_shutdown (which
// neither shares nor unshares) leaves the record untouched, while an explicit
// /mirror stop (PATCH shared=false) records false, so a stopped mirror stays
// stopped even if the pane's pi cycles again. The key is the pane id because
// it is unique per live tmux server and tmux never reuses it (ids only
// increase), so a "new" pane can never inherit a dead pane's state.
const lastSharedByTarget = new Map();

// Record the shared state of a pane target. Called from registerSession (a
// fresh id inherits the recorded state, then records its own effective
// state) and from the PATCH handler (an explicit /mirror start|stop or web
// UI toggle is the only place the flag changes on a LIVE registration —
// without recording it there, a /mirror stop would not survive a later
// session_shutdown→re-register: the map would still say "shared").
export function rememberSharedState(tmuxTarget, shared) {
  lastSharedByTarget.set(tmuxTarget, shared);
}

// Send a frame to every connected client of one session (fan-out). The
// capture loop is per session (one 150 ms capture regardless of how many
// phones are connected), so frames are broadcast to all of them.
export function broadcast(s, frame) {
  for (const ws of s.clients) {
    if (ws.readyState === WebSocket.OPEN) ws.send(frame);
  }
}

// Public shape of a session — what the REST API and the {type:"sessions"}
// WS frames expose. The internal capture state (clients, timer, prevLines,
// lastSize, ticking, closed) must never be serialized: JSON.stringify would
// choke on the circular interval object.
export function sessionPublic(s) {
  return {
    id: s.id,
    name: s.name,
    tmuxTarget: s.tmuxTarget,
    tmuxSocket: s.tmuxSocket,
    cwd: s.cwd,
    sessionFile: s.sessionFile,
    pid: s.pid,
    shared: s.shared,
    createdAt: s.createdAt,
  };
}

// The full shared-session list (same shape as GET /sessions). Broadcast to
// every client of every session whenever the registry changes — the web UI
// renders it instead of re-polling (the 10 s poll stays as a fallback).
export function sharedSessions() {
  return [...registry.values()].filter((s) => s.shared).map(sessionPublic);
}
export function broadcastSessions() {
  const frame = JSON.stringify({ type: "sessions", sessions: sharedSessions() });
  for (const s of registry.values()) broadcast(s, frame);
}

// The full offer list (same shape as GET /offers). Broadcast to every client
// of EVERY session whenever an offer changes — the session-list pattern, not
// per offering session: the phone on session X must learn that session Y
// offered a file (the client filters to its open stream; ticket 04 builds
// that handling, until then the frame is inert ANSI to a client whose
// whitelist predates ticket 02).
export function broadcastFiles() {
  const frame = JSON.stringify({ type: "files", offers: listOffers() });
  for (const s of registry.values()) broadcast(s, frame);
}

// Start the per-session capture loop (no-op if already running). The loop
// keeps the session's prevLines/lastSize state, so a client that joins
// mid-stream receives a full-screen frame on connect (sendFullFrame) and
// then continues with the normal diff frames.
export function startCapture(s) {
  if (s.timer || s.closed) return;
  async function tick() {
    if (s.closed || s.ticking) return;
    s.ticking = true;
    // Wait for the connect handshake (history -> full frame) to finish
    // before broadcasting: on a FRESH capture the first diff-against-empty
    // IS the whole screen, and if it landed before the connecting client's
    // scrollback frame the history would scroll AFTER the screen. The chain
    // is always settled by then (its step is bounded: one capture + one
    // send), so this never stalls the loop.
    await (s.bootQueue || Promise.resolve());
    try {
      const raw = await tmuxExec(s, ["capture-pane", "-p", "-e", "-t", s.tmuxTarget]);
      const lines = normalizeScreen(raw);
      const prevCount = s.prevLines.length;
      const frame = diffScreen(s.prevLines, lines);
      s.prevLines = lines;
      // The pane size is only needed to send a {type:"size"} frame. A resize
      // always changes the capture (line count or wrapping) except when the
      // pane content is sparser than the old width — so skip the size query
      // (a second tmux spawn per tick) when nothing changed, but re-query if
      // the line count changed and the diff is empty (a resize of a mostly
      // empty pane) or the size is unknown yet.
      if (!s.lastSize || frame || lines.length !== prevCount) {
        const sizeM = await tmuxExec(s, ["display-message", "-p", "-t", s.tmuxTarget, "#{window_width}x#{window_height}"])
          .then((o) => o.trim().split("\n").pop()).catch(() => null);
        const m = sizeM && sizeM.match(/^(\d+)x(\d+)$/);
        const cols = m ? Number(m[1]) : 80;
        const rows = m ? Number(m[2]) : lines.length;
        if (!s.lastSize || s.lastSize.cols !== cols || s.lastSize.rows !== rows) {
          broadcast(s, JSON.stringify({ type: "size", cols, rows }));
          s.lastSize = { cols, rows };
        }
      }
      if (frame) broadcast(s, frame);
    } catch {
      // capture failed: confirm the PANE is actually gone before tearing down
      // the stream — a transient failure (5 s exec timeout under load, brief
      // tmux-server hiccup) would otherwise show "tmux session ended" on the
      // phone while the pane is still alive. has-session -t <pane> exits
      // non-zero for a dead pane or dead session ("can't find pane"), so
      // alive === false means the mirror target is gone.
      const alive = await tmuxExec(s, ["has-session", "-t", s.tmuxTarget]).catch(() => false);
      if (alive) {
        // Throttled: while the failure persists this runs every 150 ms tick —
        // unthrottled it would rotate the 1 MB log ~6 lines/second and the
        // whole history window. First failure is logged immediately, then
        // at most one reminder per 30 s (a state that self-heals shows up
        // as "warning, then quiet").
        const now = Date.now();
        if (now - (s.lastCaptureFailLog ?? 0) >= 30000) {
          s.lastCaptureFailLog = now;
          console.warn(`[bridge] capture failed for ${s.id} — pane still alive, retrying (repeats every 30 s while it lasts)`);
        }
        return;
      }
      // The mirror target is gone: tell every connected client, stop the
      // capture. (The liveness sweep would drop the registration anyway.)
      broadcast(s, JSON.stringify({ type: "closed", reason: "tmux session ended" }));
      stopCapture(s, true); // pane dead: no future capture until re-registration
      // Close the clients slightly later so the {type:"closed"} frame is
      // delivered first.
      setTimeout(() => { for (const ws of s.clients) if (ws.readyState === WebSocket.OPEN) ws.close(1000, "tmux session ended"); }, 100);
    } finally {
      s.ticking = false;
    }
  }
  s.timer = setInterval(tick, CAPTURE_INTERVAL_MS);
  // initial probe (first frame arrives as soon as possible, as before)
  tick();
}

// Connect-time handshake for a fresh client (A1): append the SCROLLBACK step
// to s.bootQueue (a chain of Promises). tick (see startCapture) awaits
// s.bootQueue before its first broadcast, so the per-client order on the
// wire is EXACTLY:
//   1. scrollback: this client's history above the screen (sendHistoryFrame)
//   2. the screen: tick's first frame. On a FRESH capture prevLines is
//      empty, so that first frame is the whole screen (the diff-against-
//      empty the phase-1 full-frame behavior). On an ALREADY-RUNNING capture
//      (reconnect after all clients left — stopCapture reset prevLines to
//      []), it is the whole screen too; a client joining a session that
//      still has other clients sees the history frame, then a DIFF frame
//      (the screen state it missed) — same render result, one frame later.
// Without the gate, tick's first frame could land before the history frame
// and the history would scroll AFTER the screen (wrong render order).
export function deliverInitial(s, ws) {
  const step = (async () => {
    await sendHistoryFrame(s, ws);
    // Mid-stream join (other clients keep the capture running): the full
    // screen now, or on a FRESH capture prevLines is still empty (tick is
    // blocked on this very queue), so this is a no-op and tick's first
    // frame — the whole screen — follows.
    sendFullFrame(s);
  })();
  s.bootQueue = (s.bootQueue || Promise.resolve()).then(step).catch(() => {});
  return s.bootQueue;
}

// Stop the capture loop. `permanent = false` (default) is the REVERSIBLE
// stop: the last client left — the next connection resumes capture fresh
// (prevLines/lastSize reset, so the reconnector gets a new full-screen
// frame, not the pre-disconnect screen). `permanent = true` is the pane-
// dead stop: no future start is allowed (startCapture checks s.closed).
// (Phase-1 bug fixed here: the flag was latched by EVERY stop, so after all
// clients disconnected a reconnection would receive a STALE full frame and
// then nothing — the reversible stop now resets it.)
export function stopCapture(s, permanent = false) {
  if (permanent) s.closed = true;
  if (s.timer) clearInterval(s.timer);
  s.timer = null;
  if (!permanent) { s.prevLines = []; s.lastSize = null; }
}

// A client joining mid-stream has an empty terminal (the client resets on
// connect), so it needs the whole screen — send one full frame (the diff
// against an empty prev, which emits every line) before the normal diff
// frames continue. A truly empty pane produces no frame, which is correct
// (an empty terminal renders nothing anyway).
export function sendFullFrame(s) {
  const frame = diffScreen([], s.prevLines);
  if (frame) broadcast(s, frame);
}

// Scrollback on connect (A1): one extra `capture-pane -p -e -S -200` before
// the full-screen frame. Verified on tmux 3.8: -S -N returns exactly N
// history lines + the visible rows (a 24-row pane with 300 history lines,
// -S -25 → 49 lines, first line = 254). We strip the LAST `rows` lines —
// the visible part, which the full frame redraws (keeping them would
// double-render) — and send the remainder to the NEW client only, as one
// plain text frame (no row positioning: xterm scrolls it into scrollback).
// Must run BEFORE the first screen frame for this client (see the connect
// path in server.mjs), or the history would scroll after the screen.
export async function sendHistoryFrame(s, ws) {
  if (ws.readyState !== WebSocket.OPEN) return;
  let raw;
  try {
    raw = await tmuxExec(s, ["capture-pane", "-p", "-e", "-S", `-${SCROLLBACK_LINES}`, "-t", s.tmuxTarget]);
  } catch { return; } // pane dead: the normal capture failure path reports `closed`
  // Rows to strip = the pane's REAL height (the visible part the screen
  // frame redraws). s.lastSize is only set once a capture is running
  // (mid-stream join — free); on a FRESH connect it is always null, so
  // query the height once per connect (one tmux call, not per tick). The
  // old "lastSize or 24" made lastSize's null-on-connect the hot path: on
  // every pane taller than 24 rows (the /mirror-phone default is 100)
  // the bottom visible rows were kept in the history frame and duplicated
  // into the client's scrollback by the screen frame that follows.
  // 24 remains the fallback only if that query itself fails (same silent
  // degradation as before; a dead pane is reported by the capture path).
  let rows = s.lastSize ? s.lastSize.rows : null;
  if (!rows) {
    try {
      const out = await tmuxExec(s, ["display-message", "-p", "-t", s.tmuxTarget, "#{window_height}"]);
      const m = (out || "").trim().split("\n").pop().match(/^(\d+)$/);
      if (m) rows = Number(m[1]);
    } catch { /* pane hiccup/dead: fall through to 24 */ }
  }
  if (!rows) rows = 24;
  const lines = normalizeScreen(raw);
  const history = lines.slice(0, lines.length - rows); // empty when no history
  if (history.length) ws.send(history.join("\r\n"));
}

// Register (or update) a session. Returns the session object, or null if the
// body failed validation (the caller responds 400).
// A POST is a (re-)registration. `shared` and `name` are only set on
// FIRST registration; on re-registration (keep-alive / bridge-restart
// recovery) the existing values are preserved — explicit share/unshare and
// renames are PATCH-only (the extension re-POSTs every 60s with name = tmux
// session name; without this it would clobber a display name set via
// PATCH, e.g. /mirror-name or the web UI ✎).
// First registration is opt-in: shared only if explicitly true (the
// extension always sends the flag; omitting it used to default to shared,
// which auto-published any local registration).
export function registerSession(id, body) {
  // tmuxSocket is passed to `tmux -S` as a socket path; a relative value
  // would be resolved against the bridge CWD, letting a local process
  // point the bridge at an unintended tmux server. Absolute or absent only.
  if (body.tmuxSocket != null && (typeof body.tmuxSocket !== "string" || !path.isAbsolute(body.tmuxSocket)))
    return null;
  const prev = registry.get(id);
  if (!prev) {
    // First registration (also every seeded pane at bridge boot): this is
    // the moment a session (re-)appears, so log what it appears AS —
    // "why is X missing/unshared?" starts with the line that registered it.
    // A fresh id inherits the pane's last shared state (see lastSharedByTarget
    // above): body.shared only decides when the pane has never been shared
    // here (a brand-new pane), which is the keep-alive's shared:false default.
    const inherited = lastSharedByTarget.has(body.tmuxTarget);
    const shared = body.shared === true || (inherited && lastSharedByTarget.get(body.tmuxTarget));
    if (shared && body.shared !== true)
      console.log(`[bridge] ${id}: inherited shared=true from last state of pane ${body.tmuxTarget} (re-registration after registry loss)`);
    console.log(`[bridge] register ${id}: shared=${shared} target=${body.tmuxTarget} socket=${body.tmuxSocket || "default"} name="${body.name || ""}" cwd=${body.cwd || ""}`);
    rememberSharedState(body.tmuxTarget, shared);
    registry.set(id, {
      id,
      name: body.name || "",
      tmuxTarget: body.tmuxTarget,
      tmuxSocket: body.tmuxSocket || null,
      cwd: body.cwd || "",
      sessionFile: body.sessionFile || "",
      pid: body.pid || null,
      shared,
      createdAt: Date.now(),
      clients: new Set(),
      timer: null,
      prevLines: [],
      lastSize: null,
      ticking: false,
      closed: false,
      bootQueue: Promise.resolve(), // connect handshake chain (history -> full frame)
    });
  } else {
    // re-registration (keep-alive / bridge-restart recovery): update the
    // tmux connection fields; preserve name, shared, createdAt and the
    // capture state. Note: body.shared is NOT applied here — the keep-alive
    // always POSTs shared:false and the bridge keeps the existing flag, so a
    // shared flag change on this path would be a log of a non-event. Shared
    // changes land in the PATCH handler.
    const targetFrom = prev.tmuxTarget;
    prev.tmuxTarget = body.tmuxTarget;
    prev.tmuxSocket = body.tmuxSocket || null;
    prev.cwd = body.cwd || "";
    prev.sessionFile = body.sessionFile || "";
    prev.pid = body.pid || null;
    // The 60 s keep-alive re-POSTs with no changes — log only a target
    // change (rare: pane handover), otherwise every session would add a
    // line a minute for nothing.
    if (targetFrom !== body.tmuxTarget)
      console.log(`[bridge] re-register ${id}: target ${targetFrom}→${body.tmuxTarget}`);
  }
  return registry.get(id);
}

// Seed the registry from a live tmux server (bridge startup). Without this,
// a bridge restart leaves the phone's session list empty until every pane's
// pi keep-alive re-POSTs — up to 60 s later — and even then the session is
// NOT restored: the first registration after the registry is lost takes
// `shared` from the body, and the keep-alive always sends shared:false, so a
// previously shared session would silently become unshared (pane alive,
// invisible in the app, /mirror start never re-run). The seed restores the
// invariant this system itself creates: every tmux session named pi-phone-*
// was spawned by /mirror-phone, i.e. it is a shared phone mirror. Each pane
// is re-registered with shared:true plus the id/tmuxTarget/socket/name/cwd/
// pid that tmux itself reports; sessionFile is unknown here (informational
// only — the pane's own keep-alive merges the real value on its next tick,
// and re-registration preserves shared/name).
// Best-effort scan, not a hard dependency: no tmux server on the socket (or
// a failed query) seeds nothing — the keep-alive path works as before.
// Returns the number of seeded panes.
export async function seedFromTmux(tmuxSocket = null, prefix = "pi-phone-") {
  const pseudo = { tmuxSocket }; // tmuxExec only reads s.tmuxSocket
  let names;
  try {
    names = (await tmuxExec(pseudo, ["list-sessions", "-F", "#{session_name}"]))
      .trim().split("\n").filter(Boolean);
  } catch {
    // no tmux server on this socket — nothing to seed. Distinguish the
    // cause in the log: "empty list" (the bug this seed fixes) has a very
    // different first step than "the socket has no server" (the pane's
    // $TMUX pointed at the wrong socket / the server died).
    console.log(`[bridge] seed: no tmux server on socket ${tmuxSocket || "default"} — nothing to seed`);
    return 0;
  }
  const mirrors = names.filter((n) => n.startsWith(prefix));
  if (mirrors.length === 0)
    // server is alive but holds no pi-phone-* session — e.g. the extension
    // ran with the wrong MIRROR_TMUX_SOCKET (a socket that has a tmux
    // server but no mirrors). Must be visible, not silent.
    console.log(`[bridge] seed: tmux server on ${tmuxSocket || "default"} has no ${prefix}* session(s) — nothing to seed`);
  let seeded = 0;
  for (const name of mirrors) {
    let panes;
    try {
      panes = (await tmuxExec(pseudo, ["list-panes", "-t", name, "-F", "#{pane_id} #{pane_current_path} #{pane_pid}"]))
        .trim().split("\n").filter(Boolean);
    } catch {
      // session raced away (killed mid-seed) — skip, but say so: a mirror
      // that vanished between the list and the pane query should not look
      // like "seeded fine, list empty later".
      console.log(`[bridge] seed: session ${name} gone before pane query — skipped`);
      continue;
    }
    for (const line of panes) {
      // "<pane_id> <cwd...> <pid>": the pane id and pid are single tokens, the
      // cwd is everything between (it may contain spaces).
      const m = line.match(/^(\S+) (.*) (\d+)$/);
      if (!m) continue; // unexpected format — skip rather than register garbage
      registerSession(`pi:${m[1]}`, {
        name,
        tmuxTarget: m[1],
        tmuxSocket,
        cwd: m[2],
        pid: Number(m[3]),
        shared: true, // phone mirrors are shared by construction (see above)
      });
      seeded++;
    }
  }
  return seeded;
}

// Liveness sweep: drop registrations whose tmux pane no longer exists
// (covers hard-killed panes where pi's session_shutdown never fired). The
// interval is returned so the caller can unref it (it must not keep the
// process alive); server.mjs starts it on boot.
export function startLivenessSweep(reg, tmux) {
  return setInterval(async () => {
    for (const s of reg.values()) {
      try {
        await tmux(s, ["has-session", "-t", s.tmuxTarget]);
      } catch {
        // pane is gone (hard-killed, or the tmux server died): drop the
        // registration, stop the capture loop, and close the connected
        // clients (their capture loop may have already reported the death,
        // but the sweep is the backstop)
        reg.delete(s.id);
        dropSession(s.id); // the offers die with the registration (Web VII)
        stopCapture(s, true); // pane dead: no future capture
        for (const ws of s.clients) if (ws.readyState === WebSocket.OPEN) ws.close(1000, "tmux session ended");
        broadcastSessions();
        broadcastFiles(); // the dropped session's offers are gone
        console.log(`[bridge] dropped dead session ${s.id}`);
      }
    }
  }, 30000);
}
