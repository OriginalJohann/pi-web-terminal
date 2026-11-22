// pi tmux mirror extension: registers the current session with the local bridge
// (127.0.0.1), exposes /mirror commands, and hands non-tmux pi sessions over to
// a tmux session (`/mirror tmux`) so the mobile mirror can see them.
//
// Loaded plain .ts via jiti — no build step, no deps beyond node builtins.

import type { ExtensionAPI } from "../node_modules/@earendil-works/pi-coding-agent";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BRIDGE_PORT = Number(process.env.MIRROR_PORT || 30840);
const MIRROR_DIR = path.join(os.homedir(), ".pi", "mirror");
const INSTALLED_BRIDGE_DIR = path.join(MIRROR_DIR, "bridge");
let EXT_DIR: string | null = null;
try { EXT_DIR = path.dirname(fileURLToPath(import.meta.url)); } catch {}

// Bridge dir resolution: 1) pi cwd (dev, workspace), 2) next to this file —
// either ../bridge (repo layout: extensions/mirror.ts + bridge/) or <same dir>/bridge,
// 3) installed copy in ~/.pi/mirror/bridge (created by `/mirror install`).
function findBridgeDir(cwd: string): string | null {
  const candidates = [
    path.join(cwd, "pi-tmux-mirror", "bridge"),   // running pi from the workspace (repo layout)
    ...(EXT_DIR ? [path.join(EXT_DIR, "bridge"), path.join(EXT_DIR, "..", "bridge")] : []),
    INSTALLED_BRIDGE_DIR,
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(path.join(c, "server.mjs"))) return c; } catch {}
  }
  return null;
}
const TOKEN_FILE = path.join(MIRROR_DIR, "token");
const BRIDGE_LOG = path.join(MIRROR_DIR, "bridge.log");
const BRIDGE_PID_FILE = path.join(MIRROR_DIR, "bridge.pid");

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

// tmux resolution: MIRROR_TMUX env > PATH > Nix store (/nix/store/*tmux-*/bin/tmux).
// tmux resolution: MIRROR_TMUX env (set when launched from pi, or by the
// bridge) or the PATH scan below. NO /nix/store scan here — the bridge
// does the store scan + stale-path re-resolve (NixOS updates) and gets the
// result back as MIRROR_TMUX (see ensureBridge); the extension only ever
// runs tmux in the same environment pi started it in.
let tmuxBinCache: string | null = null;
function findTmuxBin(): string {
  if (tmuxBinCache) return tmuxBinCache;
  if (process.env.MIRROR_TMUX) return (tmuxBinCache = process.env.MIRROR_TMUX);
  // PATH: probe with `command -v` via execFile is async — do a synchronous scan instead.
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const p = path.join(dir, "tmux");
    try { if (fs.existsSync(p)) return (tmuxBinCache = p); } catch {}
  }
  return "tmux"; // last resort: let ENOENT surface with a clear hint below
}

function tmuxSocketPath(): string | null {
  // $TMUX = "<socket-path>,<server-pid>,<session-id>"
  return process.env.TMUX ? process.env.TMUX.split(",")[0] : null;
}

function paneTarget(): string | null {
  // $TMUX_PANE = global pane id ("%N") — valid tmux target
  return process.env.TMUX_PANE || null;
}

function tmuxExec(socketPath: string | null, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const bin = findTmuxBin();
    execFile(bin, [...(socketPath ? ["-S", socketPath] : []), ...args], { timeout: 5000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(err && (err as any).code === "ENOENT" ? `tmux not found (tried ${bin} on PATH; set MIRROR_TMUX to the tmux binary, e.g. from a nix-shell)` : stderr?.trim() || err.message));
      else resolve(stdout);
    });
  });
}

// -- Bridge lifecycle -------------------------------------------------

function logBridgeFail(msg: string) {
  try {
    fs.mkdirSync(MIRROR_DIR, { recursive: true });
    fs.appendFileSync(BRIDGE_LOG, `\n[mirror] ${new Date().toISOString()} ${msg}\n`);
  } catch {}
}

async function ensureBridge(cwd: string): Promise<boolean> {
  // already up?
  const h = await bridgeRequest("GET", "/healthz").catch(() => null);
  if (h?.ok) return true;
  const bridgeDir = findBridgeDir(cwd);
  if (!bridgeDir) {
    logBridgeFail("bridge start FAILED: no bridge/ found — run `/mirror install` (or keep a checkout on disk; see README)");
    return false;
  }
  const serverMjs = path.join(bridgeDir, "server.mjs");
  // spawn detached under THIS node (process.execPath — the node running pi);
  // all output goes to ~/.pi/mirror/bridge.log, so "missing packages" (ws)
  // and other boot errors are always visible there.
  try {
    fs.mkdirSync(MIRROR_DIR, { recursive: true });
    const logFd = fs.openSync(BRIDGE_LOG, "a");
    const child = spawn(process.execPath || "node", [serverMjs], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        // the bridge runs `tmux` for capture-pane/liveness — give it the same
        // resolved binary (Nix store fallback) we used, not just PATH.
        ...(path.isAbsolute(findTmuxBin()) ? { MIRROR_TMUX: findTmuxBin() } : {}),
      },
    });
    try { fs.writeFileSync(BRIDGE_PID_FILE, String(child.pid || "")); } catch {}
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
    const out = (await tmuxExec(socketPath, ["display-message", "-p", "-t", target, "#{session_name}:#{window_index}"])).trim();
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

async function registerWithBridge(sessionFile: string | undefined, cwd: string, retryLeftMs: number, ctx: any, preserveShared = false) {
  if (!inTmux()) return;
  // display name: the tmux session name (unique per server, e.g. pi-mirror-23304);
  // fallback: pi session file basename when the session is ephemeral.
  // (rename anytime: /mirror name <text> in pi, or ✎ in the web UI)
  let name = "";
  try {
    const out = await tmuxExec(tmuxSocketPath(), ["display-message", "-p", "-t", paneTarget()!, "#{session_name}"]);
    name = (out || "").trim();
  } catch {}
  if (!name && sessionFile) name = path.basename(sessionFile);
  // keep-alive re-registrations must NOT clobber the explicit shared flag set by
  // `/mirror start` or a tmux handover — the POST is a full replace.
  let shared = false;
  if (preserveShared) {
    const cur = await bridgeRequest("GET", `/sessions/${encodeURIComponent(regId()!)}`).catch(() => null);
    shared = !!(cur?.json?.shared);
  }
  try {
    const r = await bridgeRequest("POST", "/sessions", {
      id: regId(),
      name: name || regId(),
      tmuxTarget: paneTarget()!,
      tmuxSocket: tmuxSocketPath(),
      cwd,
      sessionFile: sessionFile || "",
      pid: process.pid,
      shared,
    });
    if (r.ok) return;
  } catch (e) {
    // bridge down — retry for 30s, then give up (notify once)
    if (retryLeftMs > 0) {
      setTimeout(() => registerWithBridge(sessionFile, cwd, retryLeftMs - 1000, ctx), 1000);
    } else if (!giveUpNotified) {
      giveUpNotified = true;
      ctx?.ui?.notify?.("mirror: bridge not reachable — giving up registration (/mirror start auto-starts it)", "error");
    }
  }
}

// -- /mirror commands ---------------------------------------------------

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
    return "password file EMPTY — auth disabled until you set one";
  } catch {
    return "password file missing — bridge will generate one on start";
  }
}

export default function (pi: ExtensionAPI) {
  // keepalive is per pi process: one pane, one timer. session_shutdown clears
  // it, so a fork/resume that switches panes cannot leak the old interval.
  let keepAliveTimer: any = null;
  pi.on("session_start", (event: any, ctx: any) => {
    if (!inTmux()) return;
    const sessionFile = ctx.sessionManager?.getSessionFile?.() ?? undefined;
    giveUpNotified = false;
    // A re-registration just happened for THIS pane — a pending deregister
    // (from the shutdown half of a fork/resume) must not delete it.
    if (deregisterTimer && regId() === deregisterId) { clearTimeout(deregisterTimer); deregisterTimer = null; deregisterId = null; }
    registerWithBridge(sessionFile, ctx.cwd, 30000, ctx);
    // self-healing: the bridge registry is in-memory (lost on bridge restart).
    // Idempotent re-register every 60s while this pi runs.
    if (!keepAliveTimer) {
      // preserveShared=true: never flip an explicit shared:true back to false
      keepAliveTimer = setInterval(() => registerWithBridge(sessionFile, ctx.cwd, 0, ctx, true), 60000);
      keepAliveTimer.unref?.();
    }
  });

  pi.on("session_shutdown", (_event: any, _ctx: any) => {
    if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
    scheduleDeregister();
  });

  pi.registerCommand("mirror", {
    description: "tmux mirror: status | start | stop | tmux | name | password | install",
    handler: async (args: string, ctx: any) => {
      const sub = (args || "status").trim().split(/\s+/)[0].toLowerCase();
      const ui = ctx.ui;

      if (sub === "name") {
        if (!inTmux()) { ui.notify("/mirror: not inside tmux — nothing to rename", "error"); return; }
        const newName = (args || "").trim().split(/\s+/).slice(1).join(" ").trim();
        if (!newName) { ui.notify("usage: /mirror name <display name>", "error"); return; }
        const r = await bridgeRequest("PATCH", `/sessions/${encodeURIComponent(regId()!)}`, { name: newName });
        if (r.ok) ui.notify(`mirror: session renamed to \"${newName}\"`, "info");
        else ui.notify("mirror: rename failed (bridge down or session not registered)", "error");
        return;
      }

      if (sub === "password") {
        // built-in editor: prefill current password, write back on confirm
        let current = "";
        try { current = fs.readFileSync(TOKEN_FILE, "utf8").replace(/\n$/, ""); } catch {}
        const text = await ui.editor("mirror password (empty = keep, blank out to clear):", current);
        if (text !== null && text !== undefined && text !== "") {
          fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
          fs.writeFileSync(TOKEN_FILE, text + "\n", { mode: 0o600 });
          ui.notify("mirror password updated (live — no bridge restart needed)", "info");
        } else {
          ui.notify("mirror password unchanged", "info");
        }
        return;
      }

      if (sub === "install") {
        // source: explicit path arg (workspace or bridge dir), else auto-discovery
        const arg = (args || "").trim().split(/\s+/).slice(1).join(" ").trim();
        let src: string | null = null;
        if (arg) {
          const a = path.resolve(arg);
          if (fs.existsSync(path.join(a, "bridge", "server.mjs"))) src = path.join(a, "bridge");
          else if (fs.existsSync(path.join(a, "server.mjs"))) src = a;
        } else {
          src = findBridgeDir(ctx.cwd);
        }
        if (!src) { ui.notify("/mirror install: no bridge/ found (usage: /mirror install [workspace-or-bridge-dir])", "error"); return; }
        if (src === INSTALLED_BRIDGE_DIR) { ui.notify("/mirror: already running from the installed copy", "info"); return; }
        fs.cpSync(src, INSTALLED_BRIDGE_DIR, { recursive: true, force: true });
        ui.notify(`mirror: bridge installed to ${INSTALLED_BRIDGE_DIR} (server.mjs, web/, node_modules/)`, "info");
        return;
      }

      if (sub === "start" || sub === "stop") {
        if (!inTmux()) { ui.notify("/mirror: not running inside tmux — nothing to share", "error"); return; }
        const shared = sub === "start";
        const up = await ensureBridge(ctx.cwd);
        if (!up) { ui.notify(`/mirror: bridge could not be started — see ${BRIDGE_LOG}`, "error"); return; }
        const r = await bridgeRequest("POST", "/sessions", {
          id: regId()!,
          tmuxTarget: paneTarget()!,
          tmuxSocket: tmuxSocketPath(),
          cwd: ctx.cwd,
          sessionFile: ctx.sessionManager?.getSessionFile?.() ?? "",
          pid: process.pid,
          shared,
        }).catch(() => null);
        if (r?.ok) ui.notify(`mirroring ${shared ? "ON" : "OFF"} for ${regId()}`, "info");
        else ui.notify(`/mirror: bridge not reachable — see ${BRIDGE_LOG}`, "error");
        return;
      }

      if (sub === "tmux") {
        if (inTmux()) { ui.notify("already inside tmux — nothing to migrate", "info"); return; }
        const sessionFile = ctx.sessionManager?.getSessionFile?.();
        if (!sessionFile) { ui.notify("no session file (ephemeral) — cannot hand over", "error"); return; }
        // Q5: handover is atomic — if the user declines, kill the session we spawned
        const ok = await ui.confirm(
          "Exit this pi and hand over to tmux?",
          "A tmux session resumes this session file in the background. The bridge + phone mirror (and the web URL) keep working — no tmux knowledge needed. Declining keeps this pi running.",
        );
        if (!ok) { ui.notify("handover declined — this pi keeps running", "info"); return; }

        // 1) make sure the bridge is up (GUI users don't know how to run servers)
        const up = await ensureBridge(ctx.cwd);
        if (!up) ui.notify("bridge did not start — the mirror will be down until you run /mirror start somewhere; continuing anyway", "error");
        // 2) spawn the tmux session (detached: survives this terminal closing)
        const name = `pi-mirror-${process.pid}`;
        const socket = tmuxSocketPath();
        const spawnErr = await new Promise<string>((resolve) => {
          execFile(findTmuxBin(), [...(socket ? ["-S", socket] : []), "new-session", "-d", "-s", name, "-x", "200", "-y", "50", `pi --session ${JSON.stringify(sessionFile)}`], { timeout: 10000 }, (err, _so, se) =>
            resolve(err ? (err as any).code === "ENOENT" ? `tmux not found (tried ${findTmuxBin()}, PATH and /nix/store; set MIRROR_TMUX to override)` : se?.trim() || err.message : ""),
          );
        });
        if (spawnErr) {
          ui.notify(`tmux spawn failed: ${spawnErr}`, "error");
          return;
        }
        // 3) find the new pane id, wait for the tmux pi to self-register, then SHARE it
        //    (the phone list is shared-only — without this the user sees an empty phone).
        const newPane = (await tmuxExec(socket, ["list-panes", "-t", name, "-F", "#{pane_id}"]).catch(() => "")).trim().split("\n")[0] || "";
        if (newPane) {
          const newId = `pi:${newPane}`;
          // The tmux-side pi registers itself asynchronously; its registration
          // may land BEFORE this poll loop starts (then shared:false) or
          // AFTER the bridge answers (then the GET misses it). So: PATCH
          // shared:true on every poll tick (idempotent, 404-safe) and once
          // more after the loop — a slow/late bridge still ends shared.
          const share = () => bridgeRequest("PATCH", `/sessions/${encodeURIComponent(newId)}`, { shared: true }).catch(() => {});
          const t0 = Date.now();
          while (Date.now() - t0 < 25000) {
            const r = await bridgeRequest("GET", `/sessions/${encodeURIComponent(newId)}`).catch(() => null);
            if (r?.ok) { await share(); break; }
            await new Promise((r) => setTimeout(r, 500));
          }
          await share();
        }
        // 4) hand over the URL — printed BEFORE shutdown, after it nothing is visible
        ui.notify(
          `Handover complete — tmux session "${name}" runs in the background (survives this terminal).\nOpen ${lanUrl()} in any browser or on your phone to see it.\nThis pi now exits; the session is safe in tmux.\nAttach later with: ${findTmuxBin()} attach -t ${name}`,
          "success",
        );
        await ctx.waitForIdle();
        ctx.shutdown();
        return;
      }

      // default: status
      let state: string[] = [];
      if (inTmux()) {
        const socket = tmuxSocketPath();
        const info = await tmuxWindowInfo(socket, paneTarget()!);
        state.push(`tmux: ${paneTarget()} ${info ? `(${info})` : ""} socket=${socket}`);
        state.push(`registered: ${regId()}`);
      } else {
        state.push("not in tmux — use /mirror tmux to hand over");
      }
      // bridge reachability + shared state of this session
      let bridgeUp = false;
      let shared: boolean | null = null; // null = not registered / unknown
      try {
        const h = await bridgeRequest("GET", "/healthz");
        bridgeUp = h.ok;
        if (bridgeUp && inTmux()) {
          const r = await bridgeRequest("GET", `/sessions/${encodeURIComponent(regId()!)}`);
          shared = r.ok ? !!(r.json?.shared) : null;
        }
      } catch {}
      state.push(bridgeUp ? "bridge: up" : "bridge: DOWN (/mirror start auto-starts it)");
      if (inTmux()) state.push(`sharing: ${shared === null ? "not registered" : shared ? "ON" : "off"}`);
      state.push(`url: ${lanUrl()}`);
      state.push(`password: ${await passwordFileState()}`);
      ui.notify(state.join("\n"), "info");
    },
  });
}
