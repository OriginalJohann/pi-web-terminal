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

const CAPTURE_INTERVAL_MS = 150;

// id -> { id, tmuxTarget, cwd, sessionFile, pid, shared, createdAt,
//         clients: Set<WebSocket>,  // connected WS clients for this session
//         timer: null | interval,   // capture interval (running while clients exist)
//         prevLines: string[],      // last captured screen (per session, not per client)
//         lastSize: { cols, rows } | null,
//         ticking: boolean,         // in-flight tick guard (one capture per session in flight)
//         closed: boolean }         // capture stopped (all clients gone or pane dead)
export const registry = new Map();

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

// Start the per-session capture loop (no-op if already running). The loop
// keeps the session's prevLines/lastSize state, so a client that joins
// mid-stream receives a full-screen frame on connect (sendFullFrame) and
// then continues with the normal diff frames.
export function startCapture(s) {
  if (s.timer || s.closed) return;
  async function tick() {
    if (s.closed || s.ticking) return;
    s.ticking = true;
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
    } catch (e) {
      // capture failed: confirm the PANE is actually gone before tearing down
      // the stream — a transient failure (5 s exec timeout under load, brief
      // tmux-server hiccup) would otherwise show "tmux session ended" on the
      // phone while the pane is still alive. has-session -t <pane> exits
      // non-zero for a dead pane or dead session ("can't find pane"), so
      // alive === false means the mirror target is gone.
      const alive = await tmuxExec(s, ["has-session", "-t", s.tmuxTarget]).catch(() => false);
      if (alive) { console.warn(`[bridge] capture failed for ${s.id} — pane still alive, retrying`); return; }
      // The mirror target is gone: tell every connected client, stop the
      // capture. (The liveness sweep would drop the registration anyway.)
      broadcast(s, JSON.stringify({ type: "closed", reason: "tmux session ended" }));
      stopCapture(s);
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

export function stopCapture(s) {
  if (s.closed) return;
  s.closed = true;
  if (s.timer) clearInterval(s.timer);
  s.timer = null;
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
    registry.set(id, {
      id,
      name: body.name || "",
      tmuxTarget: body.tmuxTarget,
      tmuxSocket: body.tmuxSocket || null,
      cwd: body.cwd || "",
      sessionFile: body.sessionFile || "",
      pid: body.pid || null,
      shared: body.shared === true,
      createdAt: Date.now(),
      clients: new Set(),
      timer: null,
      prevLines: [],
      lastSize: null,
      ticking: false,
      closed: false,
    });
  } else {
    // re-registration: update the tmux connection fields; preserve name,
    // shared, createdAt and the capture state
    prev.tmuxTarget = body.tmuxTarget;
    prev.tmuxSocket = body.tmuxSocket || null;
    prev.cwd = body.cwd || "";
    prev.sessionFile = body.sessionFile || "";
    prev.pid = body.pid || null;
  }
  return registry.get(id);
}

// Liveness sweep: drop registrations whose tmux pane no longer exists
// (covers hard-killed panes where pi's session_shutdown never fired). The
// interval is returned so the caller can unref it (it must not keep the
// process alive); server.mjs starts it on boot.
export function startLivenessSweep(reg, tmux) {
  return setInterval(async () => {
    for (const s of [...reg.values()]) {
      try {
        await tmux(s, ["has-session", "-t", s.tmuxTarget]);
      } catch {
        // pane is gone (hard-killed, or the tmux server died): drop the
        // registration, stop the capture loop, and close the connected
        // clients (their capture loop may have already reported the death,
        // but the sweep is the backstop)
        reg.delete(s.id);
        stopCapture(s);
        for (const ws of s.clients) if (ws.readyState === WebSocket.OPEN) ws.close(1000, "tmux session ended");
        broadcastSessions();
        console.log(`[bridge] dropped dead session ${s.id}`);
      }
    }
  }, 30000);
}
