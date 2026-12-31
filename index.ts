// pi tmux mirror extension: registers the current session with the local bridge
// (127.0.0.1), exposes /mirror commands, and hands non-tmux pi sessions over to
// a tmux session (`/mirror tmux`) so the mobile mirror can see them.
//
// Loaded plain .ts via jiti — no build step, no deps beyond node builtins.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findTmuxBin, tmuxExec } from "./bridge/tmux.mjs";
import { loadConfig } from "./bridge/config.mjs";
import { runHandover } from "./lib/handover.mjs";

const BRIDGE_PORT = Number(process.env.MIRROR_PORT || 30840);
const MIRROR_DIR = path.join(os.homedir(), ".pi", "mirror");
let EXT_DIR: string | null = null;
try { EXT_DIR = path.dirname(fileURLToPath(import.meta.url)); } catch {}

// Bridge dir resolution: the package root always ships bridge/ next to this
// entry file (repo root == package root, cf. pi-discord-bridge layout), so
// EXT_DIR/bridge is the canonical candidate; <pi cwd>/bridge covers running
// pi from a checkout root. There is no separate installed copy.
function findBridgeDir(cwd: string): string | null {
  const candidates = [
    ...(EXT_DIR ? [path.join(EXT_DIR, "bridge")] : []),
    path.join(cwd, "bridge"),
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(path.join(c, "server.mjs"))) return c; } catch {}
  }
  return null;
}
// Runtime state lives in the USER-STATE dir (~/.pi/mirror/ — the dir that
// already holds the shared secret and mirror.json): a reinstall, an
// install-dir wipe, or an install-LOCATION change (local checkout -> git
// install) can never orphan a long-running bridge's state, because the
// state no longer sits NEXT TO THE INSTALL. (Regression: the old state dir
// was <install>/.runtime; after the user reinstalled the extension as a git
// package the live session wrote its manifest to the NEW install's
// .runtime while the still-running bridge kept reading the OLD one — the
// web UI then served the stale file (a test's two fake skills) until a
// bridge restart that never came, because the state dir followed the
// install, not the user.)
// MIRROR_STATE_DIR: the SAME override the bridge's manifest reader honors
// (bridge/commands.mjs) — the state dir (manifest + log + pid) moves to it
// whole. Set by the extension test, so the test's fake session_start writes
// the manifest into a throwaway dir instead of touching live state (this
// process's import then skips the migration below, which is correct: a
// redirected state dir is the test's own, nothing to migrate into it).
const BRIDGE_STATE_DIR = process.env.MIRROR_STATE_DIR
  ? process.env.MIRROR_STATE_DIR
  : path.join(MIRROR_DIR, "runtime");
const TOKEN_FILE = path.join(MIRROR_DIR, "token");
const BRIDGE_LOG = path.join(BRIDGE_STATE_DIR, "bridge.log");
const BRIDGE_PID_FILE = path.join(BRIDGE_STATE_DIR, "bridge.pid");
const MANIFEST_FILE = path.join(BRIDGE_STATE_DIR, "commands.json");

// Extension config: mirror.json in the USER-STATE dir, next to the shared
// secret (~/.pi/mirror/ — a reinstall can never wipe config or secret;
// see bridge/config.mjs for keys, defaults, and the one-time migration of a
// package-root mirror.json). Read once at load: a change takes effect on
// the next pi start. `historyLimit` = the tmux history-limit the extension
// applies to mirrored tmux servers AND the scrollback the web UI can scroll
// back to; `logging` = whether the bridge writes its log
// (~/.pi/mirror/runtime/bridge.log) at all (off => no file, no rotation,
// boot errors visible nowhere — the trade the user opted into; default is on).
const MIRROR_CFG = loadConfig(EXT_DIR ?? process.cwd(), { log: (m: string) => console.warn(m) });

// One-time migration of the manifest from the pre-user-state-dir locations
// into $BRIDGE_STATE_DIR (production: ~/.pi/mirror/runtime/). Old
// locations, newest first: <install>/.runtime/commands.json (wherever THIS
// install sits — the dir holding index.ts) and ~/.pi/mirror/commands.json
// (the old standalone-bridge fallback). Marker = the new file's existence,
// so the copy happens at most once; never throws (a broken migration must
// not fail the load: the endpoint falls back to the disk-derived list).
// Only in production (MIRROR_STATE_DIR unset) — the test seam must not pull
// live state into a throwaway dir.
{
  let did = false;
  if (!process.env.MIRROR_STATE_DIR && !fs.existsSync(MANIFEST_FILE)) {
    for (const old of [
      path.join(EXT_DIR ?? process.cwd(), ".runtime", "commands.json"),
      path.join(MIRROR_DIR, "commands.json"),
    ]) {
      try {
        if (!fs.existsSync(old)) continue;
        fs.mkdirSync(path.dirname(MANIFEST_FILE), { recursive: true });
        fs.copyFileSync(old, MANIFEST_FILE);
        did = true;
        break;
      } catch (e) {
        logBridgeFail(`manifest migration FAILED from ${old} (${String(e)})`);
        break;
      }
    }
  }
  if (did) logBridgeFail(`manifest migrated into ${MANIFEST_FILE} (old location ignored from now on)`);
}

function bridgeBase() {
  return `http://127.0.0.1:${BRIDGE_PORT}`;
}

async function bridgeRequest(method: string, p: string, body?: object): Promise<{ ok: boolean; status: number; json: any }> {
  const res = await fetch(bridgeBase() + p, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let json: any = null;
  try { json = await res.json(); } catch {}
  return { ok: res.ok, status: res.status, json };
}

// -- TMUX ---------------------------------------------------------------

function inTmux() {
  return Boolean(process.env.TMUX && process.env.TMUX_PANE);
}

// tmux resolution: shared with the bridge (bridge/tmux.mjs) — MIRROR_TMUX
// env (set when launched from pi, or by the bridge) > PATH scan > Nix store
// scan. The extension runs tmux itself (registration, /mirror-phone, …), so
// it needs the same resolution the bridge has, not just MIRROR_TMUX.
function tmuxSocketPath(): string | null {
  // $TMUX = "<socket-path>,<server-pid>,<session-id>"
  return process.env.TMUX ? process.env.TMUX.split(",")[0] : null;
}

function paneTarget(): string | null {
  // $TMUX_PANE = global pane id ("%N") — valid tmux target
  return process.env.TMUX_PANE || null;
}

// Liveness: $TMUX/$TMUX_PANE are set by tmux on the CLIENT side and persist in a shell
// after the server died (stale attach env). A stale socket would make `tmux new-session`
// silently auto-start a throwaway server the user can't see — so anything that SPAWNS
// into the env's socket must probe first.
async function tmuxPaneAlive(socket: string | null, pane: string | null): Promise<boolean> {
  if (!pane) return false;
  try { await tmuxExec({ tmuxSocket: socket }, ["display-message", "-p", "-t", pane, ""]); return true; }
  catch { return false; }
}

// Apply the configured tmux history-limit to a server. tmux >= 3.8 takes a
// server-global `history-limit` change on EXISTING panes (verified: a pane
// created at the default 2000 reads the new value after `set -g`), so one
// set-option covers both running and future panes — no pane re-creation. The
// web UI can only show what capture-pane can fetch from that server's history,
// so this is what makes a larger scrollback actually appear on the phone.
// Best-effort: on failure the server just keeps its own limit (usually the
// 2000 default) — mirroring still works, we only log it (a no-op when
// logging is off). Called fire-and-forget from session_start and the two
// spawn paths, which are the only places panes get (re)created here.
async function applyHistoryLimit(socket: string | null): Promise<void> {
  try {
    await tmuxExec({ tmuxSocket: socket }, ["set-option", "-g", "history-limit", String(MIRROR_CFG.historyLimit)]);
  } catch (e) {
    logBridgeFail(`apply history-limit=${MIRROR_CFG.historyLimit} on tmux server FAILED: ${String(e)}`);
  }
}

// -- Bridge lifecycle -------------------------------------------------

function logBridgeFail(msg: string) {
  if (!MIRROR_CFG.logging) return; // logging off: no log file at all (config flag)
  try {
    fs.mkdirSync(path.dirname(BRIDGE_LOG), { recursive: true });
    fs.appendFileSync(BRIDGE_LOG, `\n[mirror] ${new Date().toISOString()} ${msg}\n`);
  } catch {}
}

async function ensureBridge(cwd: string): Promise<boolean> {
  // already up?
  const h = await bridgeRequest("GET", "/healthz").catch(() => null);
  if (h?.ok) return true;
  const bridgeDir = findBridgeDir(cwd);
  if (!bridgeDir) {
    logBridgeFail("bridge start FAILED: no bridge/ found — the extension ships bridge/; keep it installed (or keep a checkout on disk; see README)");
    return false;
  }
  const serverMjs = path.join(bridgeDir, "server.mjs");
  // spawn detached under THIS node (process.execPath — the node running pi);
  // The bridge owns its log (it writes ~/.pi/mirror/runtime/bridge.log itself,
  // with rotation). We pipe the child's stdout/stderr into the same file as a
  // safety net: boot errors that happen BEFORE the bridge's log stream is set
  // up (a syntax error, a missing dependency like ws) go to stdout/stderr and
  // are appended here, so they stay visible in bridge.log. The bridge writes
  // only to its own stream (not stdout), so normal output is not double-logged.
  try {
    fs.mkdirSync(path.dirname(BRIDGE_LOG), { recursive: true });
    const child = spawn(process.execPath || "node", [serverMjs], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        // the bridge runs `tmux` for capture-pane/liveness — give it the same
        // resolved binary (Nix store fallback) we used, not just PATH.
        ...(path.isAbsolute(findTmuxBin()) ? { MIRROR_TMUX: findTmuxBin() } : {}),
        // extension config (mirror.json) -> bridge: scrollback cap for the web
        // UI and the logging on/off flag (log.mjs, which is imported before
        // anything else in server.mjs, reads MIRROR_LOGGING at load time).
        MIRROR_HISTORY_LIMIT: String(MIRROR_CFG.historyLimit),
        MIRROR_LOGGING: MIRROR_CFG.logging ? "1" : "0",
        // the offer size cap (Web VII): the bridge enforces it at offer time
        // (single source of truth); the tool pre-checks the SAME value for
        // the fast, agent-facing error. Same env pattern as historyLimit.
        MIRROR_MAX_OFFER_MB: String(MIRROR_CFG.maxOfferMb),
        // runtime state (log/pid/manifest) lives in the user-state dir's
        // runtime/ (~/.pi/mirror/runtime/) — the bridge writes its log AND
        // reads the command manifest from the SAME place the extension does
        // (see log.mjs / commands.mjs). Exported unconditionally: with it
        // unset, commands.mjs falls back to the SAME dir
        // (~/.pi/mirror/runtime/commands.json), and log.mjs to
        // ~/.pi/mirror/bridge.log (standalone bridge: no extension, no
        // runtime dir expected). Logging-off only means the bridge writes no
        // log file — MIRROR_STATE_DIR is inert there.
        // The token stays in ~/.pi/mirror (MIRROR_TOKEN_FILE).
        MIRROR_STATE_DIR: BRIDGE_STATE_DIR,
        // Startup registry seed (bridge recovery): the socket the user's pi
        // registers against — "default" when running outside tmux. Without
        // this the bridge starts with an empty registry and the phone list
        // stays empty across a bridge restart until each pane re-registers
        // (keep-alive, up to 60 s) — and even then as shared:false.
        MIRROR_TMUX_SOCKET: tmuxSocketPath() || "default",
      },
    });
    const pipeToLog = (d: Buffer) => { try { fs.appendFileSync(BRIDGE_LOG, d); } catch {} };
    child.stdout.on("data", (d) => pipeToLog(d));
    child.stderr.on("data", (d) => pipeToLog(d));
    try { fs.mkdirSync(BRIDGE_STATE_DIR, { recursive: true }); fs.writeFileSync(BRIDGE_PID_FILE, String(child.pid || "")); } catch {}
    child.unref();
  } catch (e) {
    logBridgeFail(`bridge start FAILED: spawn error: ${String(e)}`);
    return false;
  }
  // wait up to 5 s for /healthz
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const h2 = await bridgeRequest("GET", "/healthz").catch(() => null);
    if (h2?.ok) return true;
  }
  logBridgeFail(`bridge start FAILED: no /healthz after 5 s (node: ${process.execPath || "node"}) — last output is above in this log`);
  return false;
}

async function tmuxWindowInfo(socketPath: string | null, target: string) {
  try {
    const out = (await tmuxExec({ tmuxSocket: socketPath }, ["display-message", "-p", "-t", target, "#{session_name}:#{window_index}"])).trim();
    return out.split("\n").pop() || null;
  } catch {
    return null;
  }
}

// -- Registration (session lifecycle) -----------------------------------

let giveUpNotified = false;

function regId(): string | null {
  // unique per pane; pane id is globally unique across tmux servers
  return paneTarget() ? `pi:${paneTarget()}` : null;
}

let deregisterTimer: ReturnType<typeof setTimeout> | null = null;
let deregisterId: string | null = null;

function scheduleDeregister() {
  // short delay so the pane id is still resolvable; the bridge also drops
  // dead sessions on its own when capture-pane fails.
  // The timer captures the id it was scheduled for: if session_start already
  // re-registered a DIFFERENT pane (fork/resume switched panes), the DELETE
  // would clobber the fresh registration — skip it in that case.
  if (deregisterTimer) return;
  const id = regId();
  deregisterId = id;
  deregisterTimer = setTimeout(async () => {
    deregisterTimer = null;
    const current = regId();
    if (!current || current !== deregisterId) return;
    deregisterId = null;
    try { await bridgeRequest("DELETE", `/sessions/${encodeURIComponent(current)}`); } catch {}
  }, 500);
}

async function registerWithBridge(sessionFile: string | undefined, cwd: string, retryLeftMs: number, ctx: any) {
  if (!inTmux()) return;
  // display name: the tmux session name (unique per server, e.g. pi-mirror-23304);
  // fallback: pi session file basename when the session is ephemeral.
  // (rename anytime: /mirror name <text> in pi, or ✎ in the web UI)
  let name = "";
  try {
    const out = await tmuxExec({ tmuxSocket: tmuxSocketPath() }, ["display-message", "-p", "-t", paneTarget()!, "#{session_name}"]);
    name = (out || "").trim();
  } catch {}
  if (!name && sessionFile) name = path.basename(sessionFile);
  // The bridge preserves the existing shared flag on re-POST (server.mjs:
  // `shared = prev ? prev.shared : body.shared === true`), so the keep-alive
  // can always POST shared:false — the explicit flag set by `/mirror start`
  // or a tmux handover survives. (The POST body's shared only matters for a
  // brand-new registration.)
  try {
    const r = await bridgeRequest("POST", "/sessions", {
      id: regId(),
      name: name || regId(),
      tmuxTarget: paneTarget()!,
      tmuxSocket: tmuxSocketPath(),
      cwd,
      sessionFile: sessionFile || "",
      pid: process.pid,
      shared: false,
    });
    // HTTP failure (bridge up, but rejected the registration — e.g. 400/500):
    // same retry/notify path as a network error, otherwise a broken $TMUX format
    // would fail every 60 s keep-alive with no visible trace at all.
    if (!r.ok) throw new Error(`POST /sessions failed with HTTP ${r.status}`);
  } catch (e) {
    // bridge down or HTTP failure — retry for 30s, then give up (notify once)
    if (retryLeftMs > 0) {
      setTimeout(() => registerWithBridge(sessionFile, cwd, retryLeftMs - 1000, ctx), 1000);
    } else if (!giveUpNotified) {
      giveUpNotified = true;
      ctx?.ui?.notify?.(`mirror: registration failed — giving up (${String((e as Error)?.message ?? e)}; /mirror start auto-retries)`, "error");
    }
  }
}

// -- /mirror-* commands ---------------------------------------------------
// Each action is its own flat command (/mirror-status, /mirror-start, ...) —
// the old single /mirror <sub> parser is gone.

function lanHost(): string {
  // Best-effort LAN address from interfaces (first non-internal IPv4);
  // loopback when there is none — the URL is relayed to the phone, which
  // reaches the bridge over the LAN, not 127.0.0.1.
  try {
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces))
      for (const i of list || [])
        if (i.family === "IPv4" && !i.internal) return i.address;
  } catch {}
  return "127.0.0.1";
}

function lanUrl(): string {
  // best-effort LAN address from interfaces (first non-internal IPv4)
  try {
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces)) {
      for (const i of list || []) {
        if (i.family === "IPv4" && !i.internal) return `http://${i.address}:${BRIDGE_PORT}`;
      }
    }
  } catch {}
  return `http://<lan-ip>:${BRIDGE_PORT}`;
}

async function passwordFileState(): Promise<string> {
  try {
    const t = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (t.length >= 4) return `password set (${t.length} chars)`;
    if (t.length === 0) return "password file EMPTY — auth disabled until you set one";
    // auth.mjs:currentSecret treats <4 chars as "no secret" (auth disabled),
    // so a short hand-edited file is NOT "set" — say so distinctly (audit T9).
    // Keep the "4" in sync with that rule if the threshold ever moves.
    return `password too short (${t.length} chars, min 4) — ignored, auth disabled`;
  } catch {
    return "password file missing — bridge will generate one on start";
  }
}

// ---- slash-command manifest (web composer autocomplete) ---------------------
// The bridge's GET /api/commands serves the session's FULL command list —
// extension commands, prompt templates, skill commands. pi runs in TUI mode
// (no RPC), so the manifest is written by THIS extension from pi.getCommands()
// — the very objects pi loaded, not a second hardcoded list. pi stubs action
// methods during extension loading (getCommands throws there), so the write
// happens in the session_start handler: "startup" is the load-time
// projection; a later session_start in the same process (/new, /resume,
// /fork, /reload) rewrites the same projection — idempotent. Written
// atomically (temp + rename) so the bridge never reads a half-written file;
// best-effort: on failure the extension still works, the endpoint falls
// back to the standalone disk-derived list until next session_start.
export function buildManifest(
  entries: { name: string; description?: string; argumentHint?: string }[],
) {
  return {
    commands: entries.map((e) => ({
      name: e.name,
      description: e.description || "",
      argumentHint: e.argumentHint || "",
    })),
  };
}

function writeManifest(entries: { name: string; description?: string; argumentHint?: string }[]) {
  try {
    fs.mkdirSync(path.dirname(MANIFEST_FILE), { recursive: true });
    const tmp = `${MANIFEST_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(buildManifest(entries), null, 2) + "\n");
    fs.renameSync(tmp, MANIFEST_FILE);
  } catch (e) {
    logBridgeFail(`manifest write FAILED (${String(e)})`);
  }
}

// The list API (pi.getCommands) carries NO argument hint — hints are
// projected here: this extension's own commands keep the hints they
// registered with (matched by name against the `reg()` recordings; pi's
// list excludes TUI built-ins by design, so an unmatched extension entry
// is impossible for a same-process pi); skill entries get the optional-arg
// form [request] (the skill's argument is free text); prompt-template
// entries get none (their hint metadata is not carried in this list —
// the standalone fallback path still parses it from disk).
function projectHints(
  list: { name: string; description?: string; source?: string }[],
  registered: { name: string; argumentHint?: string }[],
) {
  const reg = new Map(registered.map((r) => [r.name, r.argumentHint]));
  return list.map((c) => {
    let hint = "";
    if (c.source === "extension") hint = reg.get(c.name) || "";
    else if (c.source === "skill") hint = "[request]";
    return { name: c.name, description: c.description, argumentHint: hint };
  });
}

export default function (pi: ExtensionAPI) {
  // keepalive is per pi process: one pane, one timer. session_shutdown clears
  // it, so a fork/resume that switches panes cannot leak the old interval.
  let keepAliveTimer: any = null;
  // reg(): register a command AND record it for the manifest in one place,
  // so the bridge's /api/commands list can never drift from what pi loads.
  const registered: { name: string; description?: string; argumentHint?: string }[] = [];
  // argumentHint is OUR field (bridge display text), not pi's — registerCommand
  // accepts {description, handler, getArgumentCompletions} and ignores extras,
  // so we keep the hint in `def` and project it into the manifest only.
  const reg = (name: string, def: { description?: string; handler: any; argumentHint?: string }) => {
    registered.push({ name, description: def.description, argumentHint: def.argumentHint });
    pi.registerCommand(name, { description: def.description, handler: def.handler });
  };
  pi.on("session_start", (event: any, ctx: any) => {
    if (!inTmux()) return;
    const sessionFile = ctx.sessionManager?.getSessionFile?.() ?? undefined;
    giveUpNotified = false;
    // A re-registration just happened for THIS pane — a pending deregister
    // (from the shutdown half of a fork/resume) must not delete it.
    if (deregisterTimer && regId() === deregisterId) { clearTimeout(deregisterTimer); deregisterTimer = null; deregisterId = null; }
    // Configured tmux history-limit (mirror.json): this server owns the panes
    // this machine mirrors, so the phone scrollback reaches it. Fire-and-
    // forget — it must not delay or break registration.
    void applyHistoryLimit(tmuxSocketPath());
    // Command manifest (web composer autocomplete): project THIS session's
    // full command list (pi.getCommands — extension commands, prompt
    // templates, skills) into the manifest the bridge serves. Best-effort:
    // on failure the bridge keeps the standalone disk-derived list.
    try { writeManifest(projectHints(pi.getCommands() || [], registered)); }
    catch (e) { logBridgeFail(`manifest write FAILED (${String(e)})`); }
    registerWithBridge(sessionFile, ctx.cwd, 30000, ctx);
    // self-healing: the bridge registry is in-memory (lost on bridge restart).
    // Idempotent re-register every 60s while this pi runs. Recreated on every
    // session_start (not just the first) so the interval's closure always holds
    // the CURRENT session file — /new or /resume swap it in the same process.
    // MIRROR_KEEPALIVE_MS is the test seam that shortens the interval (the
    // extension runs in-process under the fake-pi fixture, so an env override
    // read here IS the injection; same pattern as the bridge's
    // MIRROR_AUTH_LOCK_MS) — tests never wait the real 60 s.
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    const keepAliveMs = Number(process.env.MIRROR_KEEPALIVE_MS) > 0
        ? Number(process.env.MIRROR_KEEPALIVE_MS)
        : 60000;
    keepAliveTimer = setInterval(() => registerWithBridge(sessionFile, ctx.cwd, 0, ctx), keepAliveMs);
    keepAliveTimer.unref?.();
  });

  pi.on("session_shutdown", (event: any, _ctx: any) => {
    if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
    // Only "quit" means this pane goes away. /reload (and new/resume/fork)
    // keep the SAME process and SAME pane — $TMUX_PANE never changes — so the
    // 500 ms deregister DELETE would land AFTER the fresh session_start
    // re-registered the pane (the timer's guard compares regId(), which reads
    // the unchanged env) and wipe the new registration + shared flag: the UI
    // showed "session ended" although pi kept running. On non-quit the new
    // instance's session_start re-registers; nothing to clean up here.
    if (event?.reason !== "quit") return;
    scheduleDeregister();
  });

  // ---- /mirror-status ----------------------------------------------------
  reg("mirror-status", {
    description: "mirror status: tmux pane, bridge health, sharing, url, password",
    handler: async (_args: string, ctx: any) => {
      const ui = ctx.ui;
      const state: string[] = [];
      if (inTmux()) {
        const socket = tmuxSocketPath();
        const info = await tmuxWindowInfo(socket, paneTarget()!);
        state.push(`tmux: ${paneTarget()} ${info ? `(${info})` : ""} socket=${socket}`);
        state.push(`registered: ${regId()}`);
      } else {
        state.push("not in tmux — use /mirror-tmux to hand over");
      }
      let bridgeUp = false;
      let shared: boolean | null = null;
      try {
        const h = await bridgeRequest("GET", "/healthz");
        bridgeUp = h.ok;
        if (bridgeUp && inTmux()) {
          const r = await bridgeRequest("GET", `/sessions/${encodeURIComponent(regId()!)}`);
          shared = r.ok ? !!(r.json?.shared) : null;
        }
      } catch {}
      state.push(bridgeUp ? "bridge: up" : "bridge: DOWN (/mirror-start auto-starts it)");
      if (inTmux()) state.push(`sharing: ${shared === null ? "not registered" : shared ? "ON" : "off"}`);
      state.push(`url: ${lanUrl()}`);
      state.push(`password: ${await passwordFileState()}`);
      ui.notify(state.join("\n"), "info");
    },
  });

  // ---- /mirror-start -----------------------------------------------------
  reg("mirror-start", {
    description: "start mirroring THIS session (bridge auto-starts)",
    handler: async (_args: string, ctx: any) => {
      const ui = ctx.ui;
      if (!inTmux()) { ui.notify("mirror: not running inside tmux — nothing to share", "error"); return; }
      const up = await ensureBridge(ctx.cwd);
      if (!up) { ui.notify(`mirror: bridge could not be started — see ${BRIDGE_LOG}`, "error"); return; }
      // POST = re-registration (self-heals after a bridge restart; the bridge
      // preserves the existing shared flag on re-POST). PATCH = set the flag
      // explicitly — a POST alone cannot change `shared` on an existing
      // registration (session_start registered this pane shared:false).
      const r = await bridgeRequest("POST", "/sessions", {
        id: regId()!,
        tmuxTarget: paneTarget()!,
        tmuxSocket: tmuxSocketPath(),
        cwd: ctx.cwd,
        sessionFile: ctx.sessionManager?.getSessionFile?.() ?? "",
        pid: process.pid,
        shared: true,
      }).catch(() => null);
      if (!r?.ok) { ui.notify(`mirror: bridge not reachable — see ${BRIDGE_LOG}`, "error"); return; }
      const p = await bridgeRequest("PATCH", `/sessions/${encodeURIComponent(regId()!)}`, { shared: true }).catch(() => null);
      if (p?.ok) ui.notify(`mirroring ON for ${regId()}`, "info");
      else ui.notify(`mirror: could not share the session — see ${BRIDGE_LOG}`, "error");
    },
  });

  // ---- /mirror-stop ------------------------------------------------------
  reg("mirror-stop", {
    description: "stop mirroring THIS session",
    handler: async (_args: string, ctx: any) => {
      const ui = ctx.ui;
      if (!inTmux()) { ui.notify("mirror: not running inside tmux — nothing to share", "error"); return; }
      const up = await ensureBridge(ctx.cwd);
      if (!up) { ui.notify(`mirror: bridge could not be started — see ${BRIDGE_LOG}`, "error"); return; }
      // POST = re-registration (see /mirror-start); PATCH = unshare explicitly
      // (a POST alone cannot flip `shared:true` back to false).
      const r = await bridgeRequest("POST", "/sessions", {
        id: regId()!,
        tmuxTarget: paneTarget()!,
        tmuxSocket: tmuxSocketPath(),
        cwd: ctx.cwd,
        sessionFile: ctx.sessionManager?.getSessionFile?.() ?? "",
        pid: process.pid,
        shared: false,
      }).catch(() => null);
      if (!r?.ok) { ui.notify(`mirror: bridge not reachable — see ${BRIDGE_LOG}`, "error"); return; }
      const p = await bridgeRequest("PATCH", `/sessions/${encodeURIComponent(regId()!)}`, { shared: false }).catch(() => null);
      if (p?.ok) ui.notify(`mirroring OFF for ${regId()}`, "info");
      else ui.notify(`mirror: could not unshare the session — see ${BRIDGE_LOG}`, "error");
    },
  });

  // ---- /mirror-tmux ------------------------------------------------------
  reg("mirror-tmux", {
    description: "hand over THIS session into a background tmux session (then exit)",
    handler: async (_args: string, ctx: any) => {
      const ui = ctx.ui;
      if (inTmux()) { ui.notify("already inside tmux — nothing to migrate", "info"); return; }
      const sessionFile = ctx.sessionManager?.getSessionFile?.();
      if (!sessionFile) { ui.notify("no session file (ephemeral) — cannot hand over", "error"); return; }
      const ok = await ui.confirm(
        "Exit this pi and hand over to tmux?",
        "A tmux session resumes this session file in the background. The bridge + phone mirror (and the web URL) keep working — no tmux knowledge needed. Declining keeps this pi running.",
      );
      if (!ok) { ui.notify("handover declined — this pi keeps running", "info"); return; }
      const up = await ensureBridge(ctx.cwd);
      if (!up) ui.notify("bridge did not start — the mirror will be down until you run /mirror-start somewhere; continuing anyway", "error");
      const name = `pi-mirror-${process.pid}`;
      const socket = tmuxSocketPath();
      // The handover state machine lives in lib/handover.mjs (deep module —
      // one entry point, every effect injected, a result out); this is the
      // thin glue: build the effects, map the result to the user-visible
      // messages. The handover test suite is the regression protection.
      const result = await runHandover({
        mode: "tmux",
        sessionFile,
        cols: 200,
        rows: 50,
        paneName: name,
        socket,
        insideTmux: false,
        probeCallerPane: async () => true, // tmux handover runs OUTSIDE tmux (checked above)
        spawn: (cmd, s) => spawnPane(s, name, 200, 50, cmd, `tmux not found (tried ${findTmuxBin()}, PATH and /nix/store; set MIRROR_TMUX to override)`),
        pollRegistration: (id) => bridgeRequest("GET", `/sessions/${encodeURIComponent(id)}`).then((r: any) => r?.ok === true).catch(() => false),
        share: async (id) => { await bridgeRequest("PATCH", `/sessions/${encodeURIComponent(id)}`, { shared: true }).catch(() => {}); },
        probePane: async () => true, // tmux mode: no liveness tracking (this pi exits after)
        captureLastScreen: async () => "",
        readLog: async () => "",
        onEvent: () => {}, // tmux mode never emits (no background share)
        onSpawned: () => { void applyHistoryLimit(socket); }, // this server now owns the mirrored pane
      });
      if (result.status === "spawn-failed" && result.error !== "no pane") {
        ui.notify(`tmux spawn failed: ${result.error}`, "error");
        return; // the spawn never happened — this pi keeps running
      } else if (result.status === "spawn-failed") {
        // pane-less session: the handover is over either way — still exit.
        ui.notify(
          `Handover FAILED — tmux session "${name}" was created but no pane was found (the forked pi likely crashed at startup).\nThe session is safe in tmux; attach to inspect: ${findTmuxBin()} attach -t ${name}`,
          "error",
        );
      } else if (result.status === "ready") {
        ui.notify(
          `Handover complete — tmux session "${name}" runs in the background (survives this terminal).\nOpen ${lanUrl()} in any browser or on your phone to see it.\nThis pi now exits; the session is safe in tmux.\nAttach later with: ${findTmuxBin()} attach -t ${name}`,
          "success",
        );
      } else { // slow
        ui.notify(
          `Handover in progress — tmux session "${name}" runs in the background (survives this terminal).\nThis pi now exits; the session is safe in tmux.\nThe mirror will pick it up once the forked pi registers (may take a while).\nAttach to check on it: ${findTmuxBin()} attach -t ${name}`,
          "info",
        );
      }
      await ctx.waitForIdle();
      ctx.shutdown();
    },
  });

  // spawnPane: the spawn effect shared by both handovers — run the tmux
  // new-session, then resolve the pane id. `notFound` is the mode-specific
  // "tmux not found" diagnostic (the messages must stay user-visible-stable).
  async function spawnPane(socket: string | null, name: string, cols: number, rows: number, cmd: string, notFound: string): Promise<string> {
    const err = await new Promise<string>((resolve) => {
      execFile(
        findTmuxBin(),
        [...(socket ? ["-S", socket] : []), "new-session", "-d", "-s", name, "-x", String(cols), "-y", String(rows), cmd],
        { timeout: 10000 },
        (e, _so, se) => resolve(e ? ((e as any).code === "ENOENT" ? notFound : se?.trim() || e.message) : ""),
      );
    });
    if (err) throw new Error(err);
    const paneId = (await tmuxExec({ tmuxSocket: socket }, ["list-panes", "-t", name, "-F", "#{pane_id}"]).catch(() => "")).trim().split("\n")[0] || "";
    if (!paneId) throw new Error("no pane");
    return paneId;
  }

  // ---- /mirror-phone [WxH] ----------------------------------------------
  // C1: a dedicated phone-sized mirror — pi FORKED from this session in a phone-shaped tmux
  // session, driven from the phone (not your desktop pi). The web client
  // auto-fits the font so the pane cols fill the viewport width (no
  // horizontal scroll).
  reg("mirror-phone", {
    description: "spawn a phone-sized mirror (pi forked from this session's file in a fresh tmux session; works from a normal terminal too). /mirror-phone [WxH] (default 50x100)",
    argumentHint: "[WxH]",
    handler: async (args: string, ctx: any) => {
      const ui = ctx.ui;
      const rest = (args || "").trim();
      const socket = tmuxSocketPath();
      let cols = 50, rows = 100;
      const m = rest.match(/^(\d{1,3})\s*[x×]\s*(\d{1,3})$/i);
      if (m) { cols = Number(m[1]); rows = Number(m[2]); }
      const up = await ensureBridge(ctx.cwd);
      if (!up) { ui.notify(`/mirror-phone: bridge could not be started — see ${BRIDGE_LOG}`, "error"); return; }
      const name = `pi-phone-${process.pid}-${Date.now() % 100000}`;
      // The phone pane opens THIS session's conversation, not a blank pi:
      // `pi --fork <file>` loads the session file of the pi that ran this
      // command and continues it in the phone pane. Fork (not --session)
      // because this pi stays alive — two live pi processes must not append
      // to one session file. Ephemeral/missing file -> fresh pi (fallback).
      // getSessionFile() can point at a path that no longer exists (resumed pi holding an
      // orphaned session path — the backing file was never written / got cleaned up). Forking
      // that makes the pane's pi die instantly with "Cannot fork: source session file is
      // empty or invalid". Verify before forking; otherwise fall back to a fresh pi.
      let sessionFile: string | null = ctx.sessionManager?.getSessionFile?.() ?? null;
      let forkSkipped = false;
      if (sessionFile) {
        try {
          const st = fs.statSync(sessionFile);
          if (st.size === 0) { forkSkipped = true; sessionFile = null; }
        } catch { forkSkipped = true; sessionFile = null; } // path gone
      }
      // Capture the pane's stderr to a file: if the pane's pi dies at startup, the TTY screen
      // is useless ("<no capture>"), but the crash lands here — one-shot diagnosis instead of guessing.
      // tmux already runs the pane command via a shell, so the redirect is applied by that shell.
      const paneLog = path.join(os.tmpdir(), `mirror-phone-${name}.log`);
      const paneIdRef: { id: string } = { id: "" }; // the pane id lands here when spawn resolves
      try { fs.writeFileSync(paneLog, `mirror-phone pane log for ${name}; session=${sessionFile ?? "(fresh)"}\n`); } catch {}
      // The handover state machine lives in lib/handover.mjs (deep module —
      // one entry point, every effect injected, a result out); this is the
      // thin glue: build the effects, map the result to the user-visible
      // messages. The handover test suite is the regression protection.
      const result = await runHandover({
        mode: "phone",
        sessionFile,
        cols,
        rows,
        paneName: name,
        socket,
        paneLog,
        insideTmux: inTmux(),
        probeCallerPane: () => tmuxPaneAlive(socket, paneTarget()),
        spawn: (cmd, s) => spawnPane(s, name, cols, rows, cmd, "tmux not found (set MIRROR_TMUX to the tmux binary)").then((id) => { paneIdRef.id = id; return id; }),
        pollRegistration: (id) => bridgeRequest("GET", `/sessions/${encodeURIComponent(id)}`).then((r: any) => r?.ok === true).catch(() => false),
        share: async (id) => { await bridgeRequest("PATCH", `/sessions/${encodeURIComponent(id)}`, { shared: true }).catch(() => {}); },
        probePane: () => tmuxPaneAlive(socket, paneIdRef.id),
        captureLastScreen: async (paneId) => (await tmuxExec({ tmuxSocket: socket }, ["capture-pane", "-p", "-t", paneId]).catch(() => "")).trim(),
        readLog: async (p) => fs.readFileSync(p, "utf8"),
        onEvent: (event, detail) => {
          if (event === "late-ready") {
            ui.notify(`Phone mirror ready (late registration) — open ${lanUrl()} on your phone.\nAttach: ${findTmuxBin()} attach -t ${name}\nStop: /mirror-phone-stop`, "success");
          } else {
            ui.notify(`/mirror-phone: pane "${detail.paneName}" died while waiting for registration.\nstderr: ${detail.logTail || "<empty>"} (full log: ${paneLog}) — re-run /mirror-phone`, "error");
          }
        },
        onSpawned: () => { void applyHistoryLimit(socket); }, // this server now owns the mirrored pane
      });
      if (result.status === "refused") {
        // Stale-env guard (lives in the module, not here): the pane env points
        // at a tmux server that is gone. Spawning would auto-start a throwaway
        // "ghost" server the user can't see — refuse; re-run is the fix.
        ui.notify(
          `mirror-phone: your $TMUX points at a tmux pane that no longer exists (stale env from an earlier attach — the tmux server is gone).\n` +
          `Re-run this in a LIVE tmux pane, or from a plain terminal (then I'll start a fresh tmux session for the phone).`,
          "error",
        );
        return;
      }
      if (result.status === "spawn-failed") {
        ui.notify(result.error === "no pane"
          ? `/mirror-phone: session "${name}" has no pane (tmux error?)`
          : `/mirror-phone: tmux spawn failed: ${result.error}`,
          "error");
        return;
      }
      if (result.status === "died") {
        ui.notify(`/mirror-phone: the phone pane "${name}" died during startup.\nLast screen:\n${result.evidence.lastScreen || "<no capture>"}\nstderr:\n${result.evidence.logTail || "<empty>"}\nfull log: ${result.evidence.paneLog}\nRe-run /mirror-phone to try again.`, "error");
        return;
      }
      if (result.status === "slow") {
        // pane alive but not registered yet — the background share lives in the
        // module (share exactly once, on discovery; late death re-notified).
        ui.notify(`mirror-phone: "${name}" is starting (slow) — it will appear on ${lanUrl()} when pi registers. You can wait.`, "info");
      }
      if (!sessionFile) {
        // The pane runs a fresh pi either way; the flag says WHY (messaging
        // honesty: it will NOT contain this conversation in both cases).
        ui.notify(forkSkipped
          ? "/mirror-phone: your session file was gone/empty (resumed pi holding an orphaned session path) — started a fresh pi in the phone pane instead of forking. Note: the phone pane will NOT contain this conversation."
          : "/mirror-phone: no session file to fork (ephemeral?) — the phone pane started a fresh pi",
          "info");
      }
      // Only claim "ready" when we actually saw the registration; the slow case already
      // told the user it's starting and will re-notify when the background share lands.
      if (result.status === "ready") {
        try { fs.unlinkSync(paneLog); } catch {} // pane works — nothing to keep from the log
        ui.notify(
          // forkSkipped means the pane runs a FRESH pi even though sessionFile was
          // set — the "forked from" wording would lie.
          `Phone mirror ready — tmux session "${name}" (${cols}x${rows}) runs pi ${forkSkipped ? "(fresh — your session file was gone/empty)" : sessionFile ? `forked from ${sessionFile}` : "(fresh)"} for your phone.\n` +
          `Open ${lanUrl()} on your phone; the font auto-fits the width (no horizontal scroll).\n` +
          `Attach on this machine: ${findTmuxBin()} attach -t ${name}\n` +
          `Stop it: /mirror-phone-stop`,
          "success",
        );
      }
    },
  });

  // ---- /mirror-phone-stop ------------------------------------------------
  reg("mirror-phone-stop", {
    description: "stop (kill) any phone mirror sessions this pi spawned",
    handler: async (_args: string, ctx: any) => {
      const ui = ctx.ui;
      const socket = tmuxSocketPath();
      // Phone mirrors are named `pi-phone-<pid>-<ms>` (see /mirror-phone), so
      // matching on this process's pid selects exactly the mirrors THIS pi
      // spawned — never other pi processes' mirrors, and never pi's own
      // session (which is never named pi-phone-*).
      const names = (await tmuxExec({ tmuxSocket: socket }, ["list-sessions", "-F", "#{session_name}"]).catch(() => ""))
        .trim().split("\n").filter((n) => n.startsWith(`pi-phone-${process.pid}-`));
      if (!names.length) { ui.notify("mirror-phone-stop: no phone session to stop (this pi spawned none)", "info"); return; }
      for (const n of names) await tmuxExec({ tmuxSocket: socket }, ["kill-session", "-t", n]).catch(() => {});
      ui.notify(`mirror-phone-stop: stopped ${names.length} phone session(s)`, "info");
    },
  });

  // ---- /mirror-cleanup --------------------------------------------------
  // Kill every tmux server EXCEPT the one this pane runs in. "Every" = every
  // socket in /tmp/tmux-<UID>/ (default + all named, incl. -L test sockets).
  // The exclusion is $TMUX-derived, not guessed — the pane that runs the
  // command keeps its own server, so it can never kill the server it is in.
  reg("mirror-cleanup", {
    description: "kill all other tmux servers (every socket except this pane's)",
    handler: async (_args: string, ctx: any) => {
      const ui = ctx.ui;
      if (!inTmux()) { ui.notify("mirror-cleanup: not inside tmux — refusing to guess which server to keep", "error"); return; }
      const own = tmuxSocketPath()!;
      const uid = typeof process.getuid === "function" ? process.getuid() : 0;
      const dir = path.join("/tmp", `tmux-${uid}`);
      let entries: string[] = [];
      try { entries = fs.readdirSync(dir); } catch {}
      const foreign: { path: string; out: string }[] = [];
      for (const name of entries) {
        const p = path.join(dir, name);
        if (p === own) continue;
        try {
          // liveness probe doubles as the session count; stale socket files
          // (dead server) fail the probe -> nothing to kill
          const out = await tmuxExec({ tmuxSocket: p }, ["list-sessions", "-F", "#{session_name}"]);
          foreign.push({ path: p, out });
        } catch {
          // ECONNREFUSED/stale socket -> server not running
        }
      }
      if (!foreign.length) { ui.notify("mirror-cleanup: no other live tmux servers", "info"); return; }
      const summary = foreign.map((f) => `${f.path} (${f.out.trim() ? f.out.trim().split("\n").length : 0} session(s))`);
      if (!(await ui.confirm(`mirror-cleanup: kill ${foreign.length} tmux server(s)?\n\n` + summary.join("\n")))) return;
      for (const f of foreign) await tmuxExec({ tmuxSocket: f.path }, ["kill-server"]).catch(() => {});
      ui.notify(`mirror-cleanup: killed ${foreign.length} server(s); kept ${own}`, "success");
    },
  });

  // ---- /mirror-name <display name> --------------------------------------
  reg("mirror-name", {
    description: "rename THIS session: /mirror-name <display name>",
    argumentHint: "<display name>",
    handler: async (args: string, ctx: any) => {
      const ui = ctx.ui;
      if (!inTmux()) { ui.notify("mirror-name: not inside tmux — nothing to rename", "error"); return; }
      const newName = (args || "").trim();
      if (!newName) { ui.notify("usage: /mirror-name <display name>", "error"); return; }
      const r = await bridgeRequest("PATCH", `/sessions/${encodeURIComponent(regId()!)}`, { name: newName });
      if (r.ok) ui.notify(`mirror: session renamed to "${newName}"`, "info");
      else ui.notify("mirror: rename failed (bridge down or session not registered)", "error");
    },
  });

  // ---- /mirror-password --------------------------------------------------
  reg("mirror-password", {
    description: "set the mirror password (built-in editor)",
    handler: async (_args: string, ctx: any) => {
      const ui = ctx.ui;
      let current = "";
      try { current = fs.readFileSync(TOKEN_FILE, "utf8").replace(/\n$/, ""); } catch {}
      const text = await ui.editor("mirror password (empty = keep, blank out to clear; min 4 chars — shorter = auth STAYS disabled):", current);
      if (text !== null && text !== undefined && text !== "") {
        fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
        fs.writeFileSync(TOKEN_FILE, text + "\n", { mode: 0o600 });
        // writeFileSync's mode only applies on creation — enforce 0600 on a
        // pre-existing file (a 0644 token would otherwise survive an edit).
        try { fs.chmodSync(TOKEN_FILE, 0o600); } catch {}
        if (text.trim().length < 4) {
          // auth.mjs:currentSecret treats <4 chars as "no secret" — writing
          // it does NOT set a password, it LEAVES auth disabled. Say so
          // explicitly instead of the misleading "updated" (audit T9).
          ui.notify(`mirror password written but only ${text.trim().length} chars — min is 4, so AUTH STAYS DISABLED until you set a longer one`, "warning");
        } else {
          ui.notify("mirror password updated (live — no bridge restart needed)", "info");
        }
      } else {
        ui.notify("mirror password unchanged", "info");
      }
    },
  });

  // ---- mirror_offer tool (Web VII, ticket 03): the agent hands a file to
  // its mirror. A TOOL the LLM calls (NOT a slash command — the spec adds no
  // pane-side surface), registered at factory load so it is present in every
  // pi session (the gating is availability at call time, not registration).
  // Refusals are distinct and relayable, in the ticket's order — the gate
  // first (what the user must fix to reach the phone at all), then the
  // local file checks (no bridge round-trip for what the tool decides
  // itself), each naming the fix:
  //   (1) bridge not running -> start it (/mirror-start auto-starts it)
  //   (2) pane not shared -> /mirror-start (an unshared pane's offers are
  //       invisible by construction — the phone only sees shared streams)
  //   (3) not a regular file (directory) (4) unreadable
  //   (5) over the offer size cap (the cap named).
  // The tool result is the pane transcript: the agent confirms in the pane
  // exactly what it put where (the download address).
  pi.registerTool({
    name: "mirror_offer",
    label: "Mirror offer",
    description:
      "Offer a local file to the user's phone mirror: it becomes downloadable from the file sheet on their phone for this session. The path may be relative to the session working directory (a leading @ is stripped). Re-offering the same path replaces the offer (the phone serves the latest bytes, never a stale duplicate row). Directories are refused (zip the directory and offer the archive). Files above the offer size cap are refused with the cap named.",
    promptSnippet:
      "Offer a local file to the phone mirror so the user can download it (mirror_offer). Use it when the user asks for a file on their phone/mirror (\u201chand me <file>\u201d, \u201cgive me that patch file\u201d).",
    // Hand-rolled plain JSON schema (no typebox import): the extension must
    // stay loadable from a bare copy of its own files (the migration test
    // proves it) — a typebox output is exactly this shape, pi's docs and
    // examples just build the same literal with its Type.Object/Type.String.
    parameters: {
      type: "object",
      required: ["path"],
      properties: {
        path: {
          type: "string",
          description: "Path of the file to offer (absolute, or relative to the session working directory).",
        },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const fail = (text: string) => ({
        isError: true,
        content: [{ type: "text" as const, text }],
        details: { error: text },
      });
      // A leading @ is stripped (some models prefix tool paths), then the
      // path resolves against the session cwd and is canonicalized (the
      // offer tracks the live path; the bridge re-stats at serve time).
      const raw = String(params.path ?? "").trim().replace(/^@/, "");
      if (!raw) return fail("mirror_offer: no path given — pass the file to offer");
      const abs = path.resolve(ctx.cwd, raw);
      let canon = abs;
      try { canon = fs.realpathSync(abs); }
      catch {
        // Missing leaf: canonicalize the nearest existing ancestor so the
        // error names a canonical path (and a later offer of the same path
        // tracks the same one).
        try { canon = path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)); }
        catch {}
      }
      // (1) gate first: bridge down vs pane not shared — distinguishable,
      // each names the fix. (An unshared pane's offers are invisible by
      // construction — the phone only sees shared streams — so offering
      // adds no value there.)
      const health = await bridgeRequest("GET", "/healthz").catch(() => null);
      if (!health?.ok)
        return fail("mirror_offer: bridge not running — start it first (/mirror-start auto-starts it); the file was NOT offered");
      const reg = regId();
      if (!reg || !inTmux())
        return fail("mirror_offer: pane not shared — this pi is not inside a tmux pane, so the mirror has no pane to offer for (use /mirror-tmux or /mirror-phone to get one)");
      const sess = await bridgeRequest("GET", `/sessions/${encodeURIComponent(reg)}`).catch(() => null);
      if (sess?.status === 204 || !sess?.ok)
        return fail("mirror_offer: pane not shared — this pane is not (any more) registered with the bridge; share it first (/mirror-start), then offer again; the file was NOT offered");
      if (!sess.json?.shared)
        return fail("mirror_offer: pane not shared — this pane is registered with the bridge but not shared, and the phone only sees shared streams, so the offer would be invisible; share it first (/mirror-start), then offer again; the file was NOT offered");
      // (3)(4)(5) local file checks — no bridge round-trip for what the tool
      // decides itself (the gate is already past: the bridge is up and the
      // pane is shared, so only the file itself can stop this).
      let st: fs.Stats;
      try { st = fs.statSync(canon); }
      catch { return fail(`mirror_offer: file not found — ${canon}`); }
      if (!st.isFile())
        return fail(`mirror_offer: ${canon} is not a regular file — directories cannot be offered; zip the directory first and offer the archive`);
      try { fs.accessSync(canon, fs.constants.R_OK); }
      catch { return fail(`mirror_offer: ${canon} is not readable — the bridge could not serve it`); }
      if (st.size > MIRROR_CFG.maxOfferMb * 1024 * 1024)
        return fail(`mirror_offer: ${canon} is ${(st.size / 1024 / 1024).toFixed(1)} MiB, over the ${MIRROR_CFG.maxOfferMb} MiB offer size cap — split or compress it, or raise maxOfferMb in mirror.json`);
      // 3) offer: loopback POST like every other bridge traffic the
      // extension makes (no token — same gate as session registration). The
      // bridge re-checks the cap (single source of truth); its error text is
      // relayed as-is when it decides.
      const r = await bridgeRequest("POST", "/offers", { session: reg, path: canon, name: path.basename(canon) }).catch((e: unknown) => ({ ok: false, status: 0, json: { error: String((e as Error)?.message ?? e) } }));
      if (!r.ok) return fail(`mirror_offer: ${r.json?.error || `bridge refused the offer (HTTP ${r.status})`}`);
      const url = `${bridgeBase().replace("127.0.0.1", lanHost())}/offers/${r.json.id}`;
      return {
        content: [{ type: "text" as const, text: `offered ${path.basename(canon)} (${st.size} bytes) to the phone mirror — download: ${url} — the phone shows it in the file sheet for this session; re-offering the same path replaces it (latest bytes win)` }],
        details: { url, id: r.json.id, path: canon, name: path.basename(canon), size: st.size },
      };
    },
  });

}