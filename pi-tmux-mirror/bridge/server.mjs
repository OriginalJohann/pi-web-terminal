// pi-web-terminal bridge: single-file HTTP + WS server (zero native deps).
//
// Output: polls `tmux capture-pane -p -e -t <target>` every 150ms and diffs the
// screen against the previous frame, sending only changed lines over the WS.
// This mirrors the pane 1:1 (full ANSI, colors, TUI, widgets) at the pane's real
// size without attaching a second client: no PTY needed, no SIGWINCH, the
// desktop pane is never resized or disturbed.
// Input: WS frame kind is the protocol (no content sniffing) —
//   text frame   = raw bytes from the web composer (typed text, no keyboard-to-pane)
//   binary frame = a toolbar key object {"type":"key","key":"..."}
// Raw bytes go through `tmux send-keys -l` — tmux 3.8 passes control
// bytes (0x1b Esc, 0x03 C-c) through literally, so arrow-key CSI sequences
// arrive intact and in order. Key objects go through named keys
// (`send-keys <KEY>`). All sends on one connection are queued so frame
// order never inverts.
//
// Endpoints:
//   POST   /auth               {password} -> {token}        (any IP, shared password)
//   POST   /sessions           upsert session               (127.0.0.1 only, no auth)
//   PATCH  /sessions/:id       {shared}                    (127.0.0.1 only)
//   DELETE /sessions/:id                                           (127.0.0.1 only)
//   GET    /sessions           token auth, shared-only list
//   GET    /api/commands       token auth; slash-command list for the composer autocomplete
//   WS     /stream?token=&session=  token auth; screen frames out, input in
//
// Auth: single shared secret in ~/.pi/mirror/token (created 0600 on first start).
// Plain HTTP is intentional: LAN is reached through WireGuard/FritzBox tunnel.

import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { normalizeScreen, diffScreen } from "./screen.mjs";
import { buildCommandList } from "./commands.mjs";

// Port must be in networking.firewall.allowedTCPPorts on the NixOS host.
const PORT = Number(process.env.MIRROR_PORT || 30840);
// MIRROR_HOME override lets tests point the command builder at a throwaway
// home dir; the default is the real $HOME (state + prompt-template dirs live
// under it: .pi/mirror/commands.json, .pi/agent/prompts/).
const HOME = process.env.MIRROR_HOME || os.homedir();
// Command list TTL: the only mutators are template edits and the extension
// rewriting its manifest at pi load — both rare, so a 60 s rebuild is cheap
// and self-heals ordering (the bridge may start before the first pi session
// wrote the manifest). No per-keystroke work: the client fetches once.
const COMMANDS_TTL_MS = 60_000;
let commandCache = { at: 0, list: null };
function getCommands() {
  if (Date.now() - commandCache.at < COMMANDS_TTL_MS && commandCache.list) return commandCache.list;
  commandCache.list = buildCommandList({ home: HOME, cwd: process.cwd() });
  commandCache.at = Date.now();
  return commandCache.list;
}
// MIRROR_TOKEN_FILE override lets tests run against a throwaway token; the
// default is the real shared-password file (~/.pi/mirror/token).
const TOKEN_FILE = process.env.MIRROR_TOKEN_FILE || path.join(os.homedir(), ".pi", "mirror", "token");
const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "web");
const CAPTURE_INTERVAL_MS = 150;

// ---------------------------------------------------------------- token file
// The shared password IS the file content (~/.pi/mirror/token). Read on every
// check so the user can change the password live: just overwrite the file,
// no bridge restart needed. Created with a random value only if the file is
// missing entirely; an existing empty file means "password not set yet".
function initSecretFile() {
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
  try {
    fs.accessSync(TOKEN_FILE);
    const t = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (t.length >= 4) return;
    console.warn(`[bridge] WARNING: password file ${TOKEN_FILE} is empty — auth is disabled until you set a password there.`);
  } catch (e) {
    if (e.code === "ENOENT") {
      const t = crypto.randomBytes(24).toString("hex");
      fs.writeFileSync(TOKEN_FILE, t + "\n", { mode: 0o600 });
      console.log(`[bridge] created new auth token in ${TOKEN_FILE}`);
    }
  }
}
function currentSecret() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (t.length >= 4) return t;
  } catch {}
  return null;
}
initSecretFile();

// ---------------------------------------------------------------- nerd font
// The web terminal needs a font with Nerd Font icon codepoints (pi's TUI icons).
// Bundled WOFF2 (system-agnostic: NixOS, Linux, macOS, anywhere). No network,
// no system font scanning.
let nerdFontCache = { reg: null, bold: null };
function findNerdFonts() {
  if (nerdFontCache.reg || nerdFontCache.bold) return nerdFontCache;
  const dir = path.dirname(fileURLToPath(import.meta.url));
  // bundled WOFF2 only — the @font-face in index.html asks for /font.woff2
  nerdFontCache.reg = path.join(dir, "nerdfont.woff2");
  nerdFontCache.bold = path.join(dir, "nerdfont-bold.woff2");
  return nerdFontCache;
}
function serveFont(res, kind) {
  findNerdFonts();
  const f = kind === "bold" ? nerdFontCache.bold : nerdFontCache.reg;
  if (!f || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  const data = fs.readFileSync(f);
  res.writeHead(200, { "content-type": "font/woff2", "content-length": data.length, "cache-control": "public, max-age=31536000, immutable" });
  res.end(data);
}

// ---------------------------------------------------------------- tmux binary
// NixOS: tmux usually only exists in the Nix store (no system PATH entry). The
// extension passes MIRROR_TMUX (already resolved); the store scan is the fallback
// for manually started bridges. Re-resolved if the cached path vanishes (NixOS updates).
let tmuxBinCache = null;
function findTmuxBin() {
  if (tmuxBinCache) {
    try { if (fs.existsSync(tmuxBinCache)) return tmuxBinCache; } catch {}
    tmuxBinCache = null; // vanished — re-resolve
  }
  const envBin = process.env.MIRROR_TMUX;
  if (envBin && path.isAbsolute(envBin)) return (tmuxBinCache = envBin);
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const p = path.join(dir, "tmux");
    try { if (fs.existsSync(p)) return (tmuxBinCache = p); } catch {}
  }
  try {
    const dirs = fs.readdirSync("/nix/store").filter((n) => n.includes("-tmux-"));
    for (const n of dirs.sort()) {
      const p = path.join("/nix/store", n, "bin", "tmux");
      if (fs.existsSync(p)) return (tmuxBinCache = p);
    }
  } catch {}
  return "tmux"; // last resort: let ENOENT surface
}

// ------------------------------------------------------------ registry
// id -> { id, tmuxTarget, cwd, sessionFile, pid, shared, createdAt }
const registry = new Map();

// --------------------------------------------------------------- helpers
function sendJson(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1e6) {
        reject(new Error("body too large"));
        req.removeAllListeners("data");
        req.destroy();
      }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function isLoopback(req) {
  const a = req.socket.remoteAddress;
  return a === "127.0.0.1" || a === "::1";
}

// A registered session carries tmuxSocket (full path, used with `tmux -S`) or
// null for the default socket, plus tmuxTarget ("session" or "session:win.pane").
function tmuxBase(s) {
  return s.tmuxSocket ? ["-S", s.tmuxSocket] : [];
}

function tmuxExec(s, args, { timeout = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(findTmuxBin(), [...tmuxBase(s), ...args], { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error(stderr?.trim() || err.message), { code: err.code }));
      else resolve(stdout);
    });
  });
}

// --------------------------------------------------------------- HTTP
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;

    if (req.method === "POST" && p === "/auth") {
      const body = JSON.parse(await readBody(req) || "{}");
      const secret = currentSecret();
      if (secret && body.password === secret) sendJson(res, 200, { token: secret });
      else sendJson(res, 401, { error: "wrong password" });
      return;
    }

    if (p === "/sessions" && req.method === "POST" && isLoopback(req)) {
      const body = JSON.parse(await readBody(req) || "{}");
      if (!body.id || !body.tmuxTarget) return sendJson(res, 400, { error: "id and tmuxTarget required" });
      // tmuxSocket is passed to `tmux -S` as a socket path; a relative value
      // would be resolved against the bridge CWD, letting a local process
      // point the bridge at an unintended tmux server. Absolute or absent only.
      if (body.tmuxSocket != null && (typeof body.tmuxSocket !== "string" || !path.isAbsolute(body.tmuxSocket)))
        return sendJson(res, 400, { error: "tmuxSocket must be an absolute path" });
      // A POST is a (re-)registration. `shared` is only set on FIRST
      // registration; on re-registration (keep-alive / bridge-restart
      // recovery) the existing flag is preserved — explicit share/unshare is
      // PATCH-only (the extension re-POSTs every 60s; without this it would
      // clobber a handover's shared:true).
      // First registration is opt-in: shared only if explicitly true (the
      // extension always sends the flag; omitting it used to default to
      // shared, which auto-published any local registration).
      const prev = registry.get(body.id);
      const shared = prev ? prev.shared : body.shared === true;
      registry.set(body.id, {
        id: body.id,
        name: body.name || "",
        tmuxTarget: body.tmuxTarget,
        tmuxSocket: body.tmuxSocket || null,
        cwd: body.cwd || "",
        sessionFile: body.sessionFile || "",
        pid: body.pid || null,
        shared,
        createdAt: prev ? prev.createdAt : Date.now(),
      });
      sendJson(res, 200, { ok: true });
      return;
    }

    const sessMatch = p.match(/^\/sessions\/([^/]+)$/);
    if (sessMatch) {
      // ids contain raw `%N` pane ids (e.g. pi:%0) that may arrive unencoded; a
      // lone `%0` is a malformed percent-escape and decodeURIComponent would throw
      // URIError. Decode when well-formed, otherwise keep the raw segment.
      let id = sessMatch[1];
      try { id = decodeURIComponent(id); } catch { /* keep raw */ }
      if (req.method === "PATCH") {
        // loopback, or token-authenticated (web UI renames from the phone)
        const secret = currentSecret();
        const authed = isLoopback(req) || (secret && url.searchParams.get("token") === secret);
        if (!authed) return sendJson(res, 401, { error: "bad token" });
        const s = registry.get(id);
        if (!s) return sendJson(res, 404, { error: "no such session" });
        const body = JSON.parse(await readBody(req) || "{}");
        if ("shared" in body) s.shared = !!body.shared;
        if (typeof body.name === "string") s.name = body.name;
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "DELETE" && isLoopback(req)) {
        registry.delete(id);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "GET" && isLoopback(req)) {
        const s = registry.get(id);
        if (!s) return sendJson(res, 404, { error: "no such session" });
        sendJson(res, 200, s);
        return;
      }
    }

    const closeMatch = p.match(/^\/sessions\/([^/]+)\/close$/);
    if (closeMatch && req.method === "POST") {
      // token-authenticated (any client with the shared password) or loopback
      const secret = currentSecret();
      const authed = isLoopback(req) || (secret && url.searchParams.get("token") === secret);
      if (!authed) return sendJson(res, 401, { error: "bad token" });
      let closeId = closeMatch[1];
      try { closeId = decodeURIComponent(closeId); } catch { /* keep raw */ }
      const s = registry.get(closeId);
      if (!s) return sendJson(res, 404, { error: "no such session" });
      // kill only the registered pane — a tmux session can host panes that
      // are NOT shared (other shells, other tools); kill-session would take
      // those down with it. tmux closes the session automatically if this
      // was the last pane. A pane that already died is not an error: the
      // liveness sweep would have dropped it anyway.
      try { await tmuxExec(s, ["kill-pane", "-t", s.tmuxTarget]); } catch {}
      registry.delete(closeId);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && p === "/sessions") {
      const secret = currentSecret();
      if (!secret || url.searchParams.get("token") !== secret) return sendJson(res, 401, { error: "bad token" });
      sendJson(res, 200, { sessions: [...registry.values()].filter((s) => s.shared) });
      return;
    }

    // slash-command list for the web composer's autocomplete. Token-gated
    // like GET /sessions (the web UI already holds the token; the list
    // contains descriptions that mirror shared session content).
    if (req.method === "GET" && p === "/api/commands") {
      const secret = currentSecret();
      if (!secret || url.searchParams.get("token") !== secret) return sendJson(res, 401, { error: "bad token" });
      sendJson(res, 200, getCommands());
      return;
    }

    // health check: no auth — used by the pi extension (/mirror status).
    // dir = which copy of the bridge is serving (workspace vs extension dir
    // vs install dir) — answers "is this old code?" without a restart.
    if (req.method === "GET" && p === "/healthz") {
      sendJson(res, 200, { ok: true, dir: path.dirname(fileURLToPath(import.meta.url)) });
      return;
    }

    // nerd font for the web terminal (pi's TUI icon glyphs)
    if (req.method === "GET" && p === "/font.woff2") return serveFont(res, "reg");
    if (req.method === "GET" && p === "/font-bold.woff2") return serveFont(res, "bold");

    // static web UI
    if (req.method === "GET") {
      const f = p === "/" ? "/index.html" : p;
      const fp = path.join(WEB_DIR, path.normalize(f).replace(/^(\.\.[/\\])+/, ""));
      if (fp.startsWith(WEB_DIR) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
        const ext = path.extname(fp);
        const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
        // html revalidates every load: the page ships new UI (dropdown, …)
        // and a cached copy would silently miss the new /api/* endpoints of
        // a restarted bridge. .js/.css change with the page, revalidated too.
        res.writeHead(200, { "content-type": types[ext] || "application/octet-stream", "cache-control": "no-cache" });
        res.end(fs.readFileSync(fp));
        return;
      }
    }

    sendJson(res, 404, { error: "not found" });
  } catch (e) {
    sendJson(res, 500, { error: String(e.message) });
  }
});

// --------------------------------------------------------------- WS /stream
// maxPayload caps a single WS text frame at 64 KB. The default (100 MiB) lets
// any client with the token hold the bridge at ~200–300 MB per frame
// (buffer + toString copy); with an empty token file that's the whole LAN.
// A typed line is bytes — 64 KB is orders of magnitude above real input.
const wss = new WebSocketServer({ server, path: "/stream", maxPayload: 1 << 16 });

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, "http://x");
  const secret = currentSecret();
  if (!secret || url.searchParams.get("token") !== secret) return ws.close(4001, "bad token");
  const s = registry.get(url.searchParams.get("session") || "");
  if (!s) return ws.close(4002, "unknown session");

  let closed = false;
  let prevLines = [];
  let timer = null;
  let lastSize = null;

  async function tick() {
    if (closed) return;
    try {
      const raw = await tmuxExec(s, ["capture-pane", "-p", "-e", "-t", s.tmuxTarget]);
      const lines = normalizeScreen(raw);
      const sizeM = await tmuxExec(s, ["display-message", "-p", "-t", s.tmuxTarget, "#{window_width}x#{window_height}"])
        .then((o) => o.trim().split("\n").pop()).catch(() => null);
      const m = sizeM && sizeM.match(/^(\d+)x(\d+)$/);
      const cols = m ? Number(m[1]) : 80;
      const rows = m ? Number(m[2]) : lines.length;
      const frame = diffScreen(prevLines, lines);
      prevLines = lines;
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!lastSize || lastSize.cols !== cols || lastSize.rows !== rows) {
        ws.send(JSON.stringify({ type: "size", cols, rows }));
        lastSize = { cols, rows };
      }
      if (frame) ws.send(frame);
    } catch (e) {
      // capture failed: tmux server/session is gone -> notify, stop, close socket
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "closed", reason: "tmux session ended" }));
      }
      stop();
      setTimeout(() => { if (ws.readyState === WebSocket.OPEN) ws.close(1000, "tmux session ended"); }, 100);
    }
  }

  function stop() {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
  }

  // input from browser, two frame kinds (the WS protocol kind is the
  // discriminator, so no content sniffing):
  //   text frame   -> raw bytes typed by xterm (keyboard, paste)
  //   binary frame -> a toolbar key object {"type":"key","key":"..."}
  // Typed text can never be a binary frame, so `{"type":"key"}` typed by the
  // user types verbatim instead of firing a key.
  // Raw bytes go through `send-keys -l`, which tmux 3.8 delivers literally
  // (0x1b/0x03 included) — a CSI sequence like \x1b[A lands coherent and in
  // order. The queue serializes sends per connection so frame order never
  // inverts (two execFile calls for one frame could otherwise race).
  let sendQueue = Promise.resolve();
  function enqueue(args) {
    sendQueue = sendQueue.then(() => tmuxExec(s, args)).catch((e) =>
      console.error(`[bridge] send-keys failed: ${e.message}`),
    );
  }
  const NAMED = {
    esc: "Escape", cc: "C-c", enter: "Enter", tab: "Tab",
    altenter: "M-Enter", up: "Up", down: "Down", left: "Left", right: "Right",
  };
  ws.on("message", (msg, isBinary) => {
    if (closed) return;
    if (isBinary) {
      // toolbar key objects (JSON); the toolbar is the only binary sender,
      // anything malformed is dropped (not typed)
      try {
        const m = JSON.parse(msg.toString());
        if (m && m.type === "key" && typeof m.key === "string" && NAMED[m.key])
          enqueue(["send-keys", "-t", s.tmuxTarget, NAMED[m.key]]);
      } catch {}
      return;
    }
    // text frame: raw bytes, including 0x1b/0x03 and CSI sequences
    enqueue(["send-keys", "-l", "-t", s.tmuxTarget, msg.toString()]);
  });

  ws.on("close", stop);
  ws.on("error", stop);

  // initial probe then steady interval
  tick().then(() => {
    if (!closed) timer = setInterval(tick, CAPTURE_INTERVAL_MS);
  });
});


// liveness sweep: drop registrations whose tmux pane no longer exists
// (covers hard-killed panes where pi's session_shutdown never fired)
setInterval(async () => {
  for (const s of [...registry.values()]) {
    try {
      await tmuxExec(s, ["has-session", "-t", s.tmuxTarget]);
    } catch {
      registry.delete(s.id);
      console.log(`[bridge] dropped dead session ${s.id}`);
    }
  }
}, 30000).unref();

server.listen(PORT, "0.0.0.0", () => {
  const nets = os.networkInterfaces();
  const ips = Object.values(nets).flat().filter((i) => i.family === "IPv4" && !i.internal).map((i) => i.address);
  console.log(`[bridge] pi-web-terminal bridge listening on 0.0.0.0:${PORT}`);
  ips.forEach((ip) => console.log(`[bridge] LAN URL: http://${ip}:${PORT}`));
  console.log(`[bridge] serving from ${WEB_DIR} (script dir: ${path.dirname(fileURLToPath(import.meta.url))})`);
  console.log(`[bridge] auth token file: ${TOKEN_FILE}`);
});
