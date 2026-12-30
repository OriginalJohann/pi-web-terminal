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
//   POST   /offers             upsert file offer            (127.0.0.1 only, no auth)
//   GET    /offers             token auth, offer list (the connect-time seed)
//   GET    /offers/:id         token auth, the offered bytes (attachment)
//   GET    /api/commands       token auth; slash-command list for the composer autocomplete
//   WS     /stream?token=&session=  token auth; screen frames out, input in
//
// Auth: single shared secret in ~/.pi/mirror/token (created 0600 on first start).
// Plain HTTP is the default: LAN is reached through WireGuard/FritzBox tunnel.
// Optional TLS: set MIRROR_TLS_CERT + MIRROR_TLS_KEY to existing files to serve
// over https (the web UI switches to wss: automatically). /auth is rate-limited
// (5 failures -> 30 s lockout per IP) to stop brute-forcing the shared password.
// A CSP is sent on all web-UI responses (no external resources).
//
// This file is the thin HTTP/WS router. The session registry + capture loop
// live in registry.mjs, auth (secret file + rate limiting) in auth.mjs, and
// tmux execution in tmux.mjs — so the router stays readable and the state is
// importable/testable in isolation (no build step, no new deps).

import { originalError } from "./log.mjs"; // must be imported first: redirects console.* to bridge.log at load time
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { buildCommandList } from "./commands.mjs";
import { findTmuxBin, tmuxExec } from "./tmux.mjs";
import { initAuth, checkAuth, checkToken, resolveTokenFile } from "./auth.mjs";
import { registry, broadcast, sessionPublic, sharedSessions, broadcastSessions, broadcastFiles, startCapture, stopCapture, deliverInitial, registerSession, rememberSharedState, seedFromTmux, startLivenessSweep, SCROLLBACK_LINES } from "./registry.mjs";
import { offerFile, getOffer, listOffers, dropSession } from "./offers.mjs";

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
const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "web");
// Startup registry seed (see seedFromTmux in registry.mjs): a full socket
// path, or "default" for the tmux default socket. Unset = no seed (standalone
// `node server.mjs` and the test harness's default-socket bridge — the latter
// would otherwise seed pane ids that collide with the test server's own ids,
// which restart per fresh server). The extension passes the socket derived
// from $TMUX, i.e. "default" when $TMUX is unset.
const seedEnv = process.env.MIRROR_TMUX_SOCKET;
const SEED_TMUX_SOCKET = seedEnv === undefined ? null : seedEnv === "default" ? null : seedEnv;
// The shared-password file path (for logging); the auth logic itself lives in
// auth.mjs (initAuth/checkAuth/checkToken).
const TOKEN_FILE = resolveTokenFile();
initAuth();

// ---------------------------------------------------------------- nerd font
// The web terminal needs a font with Nerd Font icon codepoints (pi's TUI
// icons). Bundled WOFF2 next to this file (system-agnostic: NixOS, Linux,
// macOS, anywhere) — the @font-face in index.html asks for /font.woff2.
function serveFont(res, kind) {
  const f = path.join(path.dirname(fileURLToPath(import.meta.url)), kind === "bold" ? "nerdfont-bold.woff2" : "nerdfont.woff2");
  if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  const data = fs.readFileSync(f);
  res.writeHead(200, { "content-type": "font/woff2", "content-length": data.length, "cache-control": "public, max-age=31536000, immutable" });
  res.end(data);
}

// --------------------------------------------------------------- helpers
function sendJson(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 1e6) {
        reject(new Error("body too large"));
        req.removeAllListeners("data");
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function isLoopback(req) {
  const a = req.socket.remoteAddress;
  return a === "127.0.0.1" || a === "::1";
}

// --------------------------------------------------------------- HTTP
// The request handler is a named function so it can be served by either a
// plain-HTTP server (the default) or a TLS server (optional, see below).
async function requestHandler(req, res) {
  try {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;

    if (req.method === "POST" && p === "/auth") {
      const body = JSON.parse(await readBody(req) || "{}");
      const r = checkAuth(req.socket.remoteAddress, body.password);
      sendJson(res, r.code, r.body);
      return;
    }

    if (p === "/sessions" && req.method === "POST" && isLoopback(req)) {
      const body = JSON.parse(await readBody(req) || "{}");
      if (!body.id || !body.tmuxTarget) return sendJson(res, 400, { error: "id and tmuxTarget required" });
      const s = registerSession(body.id, body);
      if (!s) return sendJson(res, 400, { error: "tmuxSocket must be an absolute path" });
      broadcastSessions(); // registration change → push to connected clients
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
        // loopback (extension: /mirror share/unshare, keep-alive repairs), or
        // token-authenticated (web UI renames/shares from the phone). The
        // source lands in the log — shared changes are otherwise the
        // primary "why did my session disappear from the list?" event.
        const fromWeb = !isLoopback(req);
        const authed = !fromWeb || checkToken(req.socket.remoteAddress, url.searchParams.get("token")).ok;
        if (!authed) return sendJson(res, 401, { error: "bad token" });
        const s = registry.get(id);
        if (!s) return sendJson(res, 404, { error: "no such session" });
        const body = JSON.parse(await readBody(req) || "{}");
        if ("shared" in body && !!body.shared !== s.shared) {
          console.log(`[bridge] PATCH ${id}: shared ${s.shared}→${!!body.shared} (${fromWeb ? "web UI" : "extension"})`);
          s.shared = !!body.shared;
          // An explicit share/unshare is a state change for the PANE, not just
          // this registration: record it so a later session_shutdown→re-
          // register of the same pane inherits it (a /mirror stop must not be
          // undone by the pane's pi cycling, and a /mirror start must survive
          // it too). See rememberSharedState in registry.mjs.
          rememberSharedState(s.tmuxTarget, s.shared);
        }
        if (typeof body.name === "string" && body.name !== s.name) {
          console.log(`[bridge] PATCH ${id}: name "${s.name}"→"${body.name}" (${fromWeb ? "web UI" : "extension"})`);
          s.name = body.name;
        }
        broadcastSessions(); // shared flag / name changed → push to clients
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "DELETE" && isLoopback(req)) {
        const s = registry.get(id);
        if (s) {
          // drop the registration and tear down its capture loop; connected
          // clients are closed (they are watching a session that no longer
          // exists)
          console.log(`[bridge] DELETE ${id} (extension: /mirror stop or session_shutdown) — dropping registration`);
          registry.delete(id);
          dropSession(id); // offer dies with the registration (Web VII)
          stopCapture(s, true); // registration gone: no future capture
          for (const ws of s.clients) if (ws.readyState === WebSocket.OPEN) ws.close(1000, "session deleted");
          broadcastSessions(); // left the shared list
          broadcastFiles(); // the dropped session's offers are gone
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "GET" && isLoopback(req)) {
        const s = registry.get(id);
        if (!s) return sendJson(res, 404, { error: "no such session" });
        sendJson(res, 200, sessionPublic(s));
        return;
      }
    }

    const closeMatch = p.match(/^\/sessions\/([^/]+)\/close$/);
    if (closeMatch && req.method === "POST") {
      // token-authenticated (any client with the shared password) or loopback
      const authed = isLoopback(req) || checkToken(req.socket.remoteAddress, url.searchParams.get("token")).ok;
      if (!authed) return sendJson(res, 401, { error: "bad token" });
      let closeId = closeMatch[1];
      try { closeId = decodeURIComponent(closeId); } catch { /* keep raw */ }
      const s = registry.get(closeId);
      if (!s) return sendJson(res, 404, { error: "no such session" });
      console.log(`[bridge] close ${closeId}: killing pane ${s.tmuxTarget} (${isLoopback(req) ? "extension" : "web UI"})`);
      // kill only the registered pane — a tmux session can host panes that
      // are NOT shared (other shells, other tools); kill-session would take
      // those down with it. tmux closes the session automatically if this
      // was the last pane. A pane that already died is not an error: the
      // liveness sweep would have dropped it anyway.
      try { await tmuxExec(s, ["kill-pane", "-t", s.tmuxTarget]); } catch {}
      registry.delete(closeId);
      dropSession(closeId); // offer dies with the registration (Web VII)
      // the pane is (being) killed: tell the connected clients and stop the
      // capture loop (the capture loop would also detect the dead pane and
      // send {type:"closed"}, but we send it ourselves so it is prompt and
      // the loop cannot race the deletion)
      broadcast(s, JSON.stringify({ type: "closed", reason: "tmux session ended" }));
      stopCapture(s, true); // pane being killed
      for (const ws of s.clients) if (ws.readyState === WebSocket.OPEN) ws.close(1000, "tmux session ended");
      broadcastSessions(); // session left the shared list
      broadcastFiles(); // the killed session's offers are gone
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && p === "/sessions") {
      if (!checkToken(req.socket.remoteAddress, url.searchParams.get("token")).ok) return sendJson(res, 401, { error: "bad token" });
      sendJson(res, 200, { sessions: sharedSessions() });
      return;
    }

    // File offers (Web VII): the agent's offer pipeline. POST /offers is
    // loopback-only like session registration (the extension is the only
    // caller); the GETs are token-gated like GET /sessions (the phone holds
    // the token; the file bytes are the session's content). Opaque ids only
    // — the URL segment is never a path.
    if (req.method === "POST" && p === "/offers" && isLoopback(req)) {
      const body = JSON.parse(await readBody(req) || "{}");
      if (!body.session || !registry.get(body.session))
        return sendJson(res, 404, { error: "no such session" });
      if (!body.path || typeof body.path !== "string")
        return sendJson(res, 400, { error: "session and path required" });
      // the caller sends the resolved (canonical) path; resolve again so a
      // relative value can never land in a surprise dir
      const r = offerFile({ session: body.session, path: path.resolve(body.path), name: typeof body.name === "string" && body.name ? body.name : path.basename(body.path) });
      if (!r.ok)
        return sendJson(res, r.reason === "file not found" ? 404 : r.reason.includes("offer size cap") ? 413 : 400, { error: r.reason });
      broadcastFiles(); // offer or replace (re-offer keeps the id): the
      // {type:"files"} frame carries the full list to every client (Web VII)
      sendJson(res, 200, { id: r.offer.id });
      return;
    }

    if (req.method === "GET" && p === "/offers") {
      if (!checkToken(req.socket.remoteAddress, url.searchParams.get("token")).ok) return sendJson(res, 401, { error: "bad token" });
      sendJson(res, 200, { offers: listOffers() });
      return;
    }

    const offerMatch = p.match(/^\/offers\/([^/]+)$/);
    if (offerMatch && req.method === "GET") {
      if (!checkToken(req.socket.remoteAddress, url.searchParams.get("token")).ok) return sendJson(res, 401, { error: "bad token" });
      const o = getOffer(offerMatch[1]);
      if (!o) return sendJson(res, 404, { error: "no such offer" });
      // re-stat at serve time: the offer tracks the LIVE path — a file
      // deleted/renamed after the offer is a 404 (no frozen copy is made)
      let st;
      try { st = fs.statSync(o.path); }
      catch { return sendJson(res, 404, { error: "file not found" }); }
      if (!st.isFile()) return sendJson(res, 404, { error: "file not found" });
      const safeName = (o.name || path.basename(o.path)).replace(/[\r\n"]/g, "");
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": st.size,
        "content-disposition": `attachment; filename="${safeName}"`,
        "cache-control": "no-store",
      });
      fs.createReadStream(o.path).pipe(res);
      return;
    }

    // slash-command list for the web composer's autocomplete. Token-gated
    // like GET /sessions (the web UI already holds the token; the list
    // contains descriptions that mirror shared session content).
    if (req.method === "GET" && p === "/api/commands") {
      if (!checkToken(req.socket.remoteAddress, url.searchParams.get("token")).ok) return sendJson(res, 401, { error: "bad token" });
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
        const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml" };
        // html revalidates every load: the page ships new UI (dropdown, …)
        // and a cached copy would silently miss the new /api/* endpoints of
        // a restarted bridge. .js/.css change with the page, revalidated too.
        // The UI references no external resources; the CSP keeps it that way
        // (the inline <style> block needs 'unsafe-inline'; the favicon/PWA icon
        // is a self-hosted /icon.svg, the manifest is /manifest.json).
        const csp = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'data:' 'self'; connect-src 'self';";
        res.writeHead(200, {
          "content-type": types[ext] || "application/octet-stream",
          "cache-control": "no-cache",
          "content-security-policy": csp,
        });
        let body = fs.readFileSync(fp);
        // index.html: the xterm scrollback must track the configured
        // historyLimit (MIRROR_HISTORY_LIMIT -> SCROLLBACK_LINES), or the
        // web UI could never scroll back as far as the bridge's scrollback
        // frame sends. The number is substituted at serve time (xterm reads
        // scrollback only at Terminal construction, so the client cannot
        // learn it later from an endpoint); the sentinel is replaced per
        // request, so a mirror.json change is live after the next bridge
        // start — no file edit, no cache (the page is no-cache anyway).
        // Replace the exact option line (a bare sentinel replace would hit the
        // comment mentioning it first and leave the option unsubstituted).
        if (f.endsWith("index.html"))
          body = String(body).replace(
            "scrollback: __SCROLLBACK__", `scrollback: ${SCROLLBACK_LINES}`);
        res.end(body);
        return;
      }
    }

    sendJson(res, 404, { error: "not found" });
  } catch (e) {
    sendJson(res, 500, { error: String(e.message) });
  }
}
const server = http.createServer(requestHandler);

// --------------------------------------------------------------- WS /stream
// maxPayload caps a single WS text frame at 64 KB. The default (100 MiB) lets
// any client with the token hold the bridge at ~200–300 MB per frame
// (buffer + toString copy); with an empty token file that's the whole LAN.
// A typed line is bytes — 64 KB is orders of magnitude above real input.
const wss = new WebSocketServer({ server, path: "/stream", maxPayload: 1 << 16 });

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, "http://x");
  if (!checkToken(req.socket.remoteAddress, url.searchParams.get("token")).ok) return ws.close(4001, "bad token");
  const s = registry.get(url.searchParams.get("session") || "");
  if (!s) return ws.close(4002, "unknown session");

  // Join this session's client set; the capture loop is per session (started
  // below if none is running), so N phones cost one capture per 150 ms.
  s.clients.add(ws);
  // Connect handshake (history -> full frame, in order) BEFORE startCapture:
  // the step is pending on s.bootQueue, so tick's first broadcast waits for
  // it — on a fresh capture, tick's first frame (the whole screen) must not
  // land before this client's scrollback frame.
  deliverInitial(s, ws);
  startCapture(s);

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
    if (ws.readyState !== WebSocket.OPEN) return;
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

  ws.on("close", () => leaveSession(s, ws));
  ws.on("error", () => leaveSession(s, ws));
});

// A client left the session: remove it from the client set; stop the capture
// loop once the last client is gone (no work needed while no one is
// watching — the next connection does a fresh full-screen capture).
function leaveSession(s, ws) {
  s.clients.delete(ws);
  if (s.clients.size === 0) stopCapture(s);
}


// liveness sweep: drop registrations whose tmux pane no longer exists
// (covers hard-killed panes where pi's session_shutdown never fired). The
// interval is unref'd so it does not keep the process alive on shutdown.
startLivenessSweep(registry, tmuxExec).unref();

// ---------------------------------------------------------------- startup validation
// The bridge is useful for the static UI + auth even if tmux is missing, so
// this validates and warns rather than aborting — but a clear message beats
// a mysterious capture failure every 150 ms.
function validateStartup() {
  const tmux = findTmuxBin();
  if (tmux === "tmux" || !fs.existsSync(tmux)) {
    console.warn(`[bridge] WARNING: tmux not found (resolved to ${tmux}) — capture will fail until tmux is on PATH or MIRROR_TMUX is set`);
  }
}
validateStartup();

// ---------------------------------------------------------------- listen (plain HTTP or TLS)
// Plain HTTP is the default and the intended setup (LAN reached through
// WireGuard/FritzBox). If MIRROR_TLS_CERT and MIRROR_TLS_KEY are set to
// existing files, serve over TLS instead — the web UI already switches to
// wss: when the page is loaded over https, so no client change is needed.
//
// The HTTP request handler always runs on `server` (the http.Server). For TLS,
// a tls.Server terminates the handshake and hands each decrypted socket to the
// http server via `secureConnection` → `server.emit("connection", socket)`. The
// WebSocket upgrade flows through the same http server, so the wss (attached to
// `server`) works unchanged over TLS.
let listenServer = server;
if (process.env.MIRROR_TLS_CERT && process.env.MIRROR_TLS_KEY) {
  if (!fs.existsSync(process.env.MIRROR_TLS_CERT) || !fs.existsSync(process.env.MIRROR_TLS_KEY)) {
    // Boot-fatal: write to the real stderr (not the log stream) so the
    // extension's pipe captures it and it stays in bridge.log even before the
    // log stream could have been set up.
    originalError(`[bridge] FATAL: MIRROR_TLS_CERT or MIRROR_TLS_KEY does not point to an existing file`);
    process.exit(1);
  }
  listenServer = tls.createServer({
    cert: fs.readFileSync(process.env.MIRROR_TLS_CERT),
    key: fs.readFileSync(process.env.MIRROR_TLS_KEY),
  });
  listenServer.on("secureConnection", (socket) => {
    server.emit("connection", socket);
  });
}

// Graceful shutdown: stop the capture loops, close the WS connections (so the
// phone sees a clean "closed" instead of a dropped socket), and exit. The
// extension never kills the bridge, so this is for NixOS updates / user
// restarts.
let shutdownStarted = false;
function shutdown() {
  if (shutdownStarted) return;
  shutdownStarted = true;
  console.log("[bridge] shutting down");
  for (const s of registry.values()) {
    stopCapture(s, true);
    for (const ws of s.clients) if (ws.readyState === WebSocket.OPEN) ws.close(1000, "bridge shutting down");
  }
  listenServer.close(() => process.exit(0));
  // Safety net: if connections keep the server open, exit after 2 s.
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

listenServer.listen(PORT, "0.0.0.0", () => {
  const nets = os.networkInterfaces();
  const ips = Object.values(nets).flat().filter((i) => i.family === "IPv4" && !i.internal).map((i) => i.address);
  const proto = listenServer === server ? "http" : "https";
  console.log(`[bridge] pi-web-terminal bridge listening on 0.0.0.0:${PORT} (${proto})`);
  ips.forEach((ip) => console.log(`[bridge] LAN URL: ${proto}://${ip}:${PORT}`));
  console.log(`[bridge] serving from ${WEB_DIR} (script dir: ${path.dirname(fileURLToPath(import.meta.url))})`);
  console.log(`[bridge] auth token file: ${TOKEN_FILE}`);
  // Effective config in one line — "which bridge is this, and what was it
  // told?" is answerable from the log alone (state dir is where .runtime
  // lives; the extension resolves it, the bridge only inherits it).
  console.log(`[bridge] config: historyLimit=${SCROLLBACK_LINES}, stateDir=${process.env.MIRROR_STATE_DIR || "(unset)"}, seed=${seedEnv === undefined ? "disabled (MIRROR_TMUX_SOCKET unset)" : SEED_TMUX_SOCKET || "default"}`);
  // Restore shared sessions from the live tmux server (bridge-restart
  // recovery — the registry is in-memory; see seedFromTmux). Fire-and-forget:
  // the scan is a few ms and never throws (seedFromTmux catches everything
  // and returns a count). Skipped when MIRROR_TMUX_SOCKET is unset.
  if (seedEnv !== undefined) {
    seedFromTmux(SEED_TMUX_SOCKET).then((n) => {
      if (n) {
        console.log(`[bridge] seed: done — ${n} shared session(s) restored from tmux`);
        broadcastSessions(); // push the restored list to already-connected clients
      }
      // n === 0 is NOT logged here: seedFromTmux already says WHY (no
      // server on the socket / no pi-phone-* session) — that is the line
      // that matters when debugging "why is the list empty?".
    });
  }
});
