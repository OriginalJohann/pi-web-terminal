// Web UI test (ticket 09, Web I): the phone-side page verified against the
// test bridge — the browser is a second CLIENT of the existing loopback
// HTTP/WS seam, never a third wire implementation.
//
// Two execution modes, one test file, one run path (npm test):
//   1. BROWSER (preferred): a real headless Chromium driven through the
//      page — login (wrong/correct password), localStorage token, session
//      switcher, live pane (screen frame into the rendered terminal),
//      size frame applied, stored-token re-login, rejected-token → login.
//      Playwright is NOT a package dependency: it is resolved at runtime
//      from (a) MIRROR_WEBUI_PLAYWRIGHT env override, (b) the package's
//      own node_modules (if installed there), (c) pi's global install
//      (~/.pi/agent/npm/node_modules — the pi-playwright extension's
//      location; its browser already lives in ~/.cache/ms-playwright).
//   2. HTTP-level (fallback when playwright is unavailable): the SAME
//      page↔bridge endpoints the page's own scripts call, with the token
//      the page would use (the /auth token from the throwaway token
//      file): served login form, wrong password rejected, correct password
//      → token, stored-token re-login, GET /sessions REST listing, WS
//      /stream — token accepted, live screen frame, 100-row size frame,
//      and the marker typed into the tmux pane arrives in a frame.
// Both modes drive the same real tmux `cat` pane (phone-shaped 50x100)
// registered shared against the same test bridge instance.
//
// Dev-only: lives in the workspace-root test/ dir (outside pi-tmux-mirror/),
// so rollout copies never ship it. Run: cd pi-tmux-mirror && npm test.
// Exit: 0 = pass, 1 = fail, 2 = environment (no tmux).

import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import assert from "node:assert";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const requirePkgRoot = createRequire(new URL("../pi-tmux-mirror/index.ts", import.meta.url));
const requireHome = createRequire(import.meta.url);
const { WebSocket } = requirePkgRoot("ws"); // the package's declared runtime dep

// Playwright is resolved, never installed: env override → package node_modules
// (if the developer installed it there) → pi's global install. All candidates
// are probes, the first that loads wins; none available → HTTP mode.
function loadPlaywright() {
  const tried = [];
  const tries = [];
  if (process.env.MIRROR_WEBUI_PLAYWRIGHT)
    tries.push(() => require(process.env.MIRROR_WEBUI_PLAYWRIGHT));
  tries.push(() => requirePkgRoot("playwright"));
  tries.push(() => requireHome(path.join(os.homedir(), ".pi", "agent", "npm", "node_modules", "playwright")));
  for (const t of tries) {
    try {
      const pw = t();
      if (pw && typeof pw.chromium?.launch === "function") return pw;
    } catch (e) {
      tried.push(e.code || e.message);
    }
  }
  console.error(`[test] playwright not resolvable (${tried.join("; ")}) — running in HTTP mode`);
  return null;
}

const execFileP = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = path.join(HERE, "..", "pi-tmux-mirror", "bridge");
const SERVER = path.join(BRIDGE_DIR, "server.mjs");
const SOCK = `web-ui-test-${process.pid}`;

// Pane-side byte oracles (ticket 10). The test pane runs `cat | tee
// <file>`: tee echoes to the screen like `cat` (ticket 09 untouched) AND
// writes the pane's received stdin to <file> — the byte-exact pane-side
// oracle. The pty's ICRNL turns CR into NL, so at the program level:
//   enter    (CR)        -> LF  (0x0a)
//   altenter (ESC CR)    -> ESC LF  (0x1b 0x0a)   newline between lines
//   esc                 -> ESC  (0x1b)
//   up   (CSI A)        -> ESC [ A  (0x1b 0x5b 0x41)
//   down (CSI B)        -> ESC [ B  (0x1b 0x5b 0x42)
const KEY_BYTES = {
  enter: [0x0a],
  esc: [0x1b],
  up: [0x1b, 0x5b, 0x41],
  down: [0x1b, 0x5b, 0x42],
  altenter: [0x1b, 0x0a],
};
// A composer send of text joined by a newline, exactly what the page's
// sendComposer() emits: each raw line, altenter BETWEEN lines only, one
// final enter after the last line (no trailing newline).
function composerSendBytes(text) {
  const lines = text.split("\n");
  const out = [];
  lines.forEach((line, i) => {
    for (const ch of line) out.push(ch.charCodeAt(0));
    if (i < lines.length - 1) out.push(...KEY_BYTES.altenter);
  });
  out.push(...KEY_BYTES.enter);
  return out;
}
// The pane's received stdin is the pane-side oracle, but tee holds the file
// open and writes at its own (never-reset) offset, so the test never
// truncates — it records the file size before a check and reads the tail
// after (tee flushes at each newline, and every check ends in an enter).
function paneFileOffset(paneFile) { return fs.statSync(paneFile).size; }
function paneDelta(paneFile, from) { return Buffer.from(fs.readFileSync(paneFile)).slice(from); }
function bytesAre(buf, expected, msg) {
  const got = [...buf];
  assert.deepStrictEqual(got, expected, msg + ` (got ${got.join(",")}, want ${expected.join(",")})`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen({ port: 0, host: "127.0.0.1" }, () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

const tmux = (bin, ...args) => execFileP(bin, ["-L", SOCK, ...args], { timeout: 10000 });
const tmuxAlive = async (bin, ...args) => {
  try { await execFileP(bin, ["-L", SOCK, ...args], { timeout: 10000 }); return true; }
  catch { return false; }
};

async function waitFor(fn, ms, what) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout: ${what}`);
}

const httpJson = (port, method, p, body) =>
  fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  }).then((r) => r.json().then((j) => ({ status: r.status, json: j })));

// Connect the test bridge's WS stream to `id` exactly as the page's client
// would (token + session query). Returns a client whose .text() is the
// accumulated SCREEN frames (string frames that are not control JSON) and
// .size() the last {type:"size"} control frame. (bridge.test.mjs keeps a
// separate WS for its own assertions; this is THIS test's stream.)
function stream(port, token, id) {
  const w = new WebSocket(`ws://127.0.0.1:${port}/stream?token=${token}&session=${encodeURIComponent(id)}`);
  let buf = "";
  let size = null;
  w.on("message", (d) => {
    const s = d.toString();
    if (s.startsWith("{")) {
      const m = JSON.parse(s);
      if (m.type === "size") size = m;
      return;
    }
    buf += s;
  });
  return new Promise((resolve, reject) => {
    w.on("open", () => resolve({ w, text: () => buf, size: () => size }));
    w.on("error", (e) => reject(new Error(`ws: ${e.message}`)));
    setTimeout(() => reject(new Error("ws open timeout")), 5000);
  });
}

// ---- browser mode: one real Chromium through the page's own scripts ----
async function testBrowser({ pw, port, token, tokenFile, id, bin, pane, paneFile }) {
  const { chromium } = pw;
  const url = `http://127.0.0.1:${port}/`;
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();

    // ---- login: fresh context (no stored token) shows the login screen
    await page.goto(url);
    await page.waitForSelector("#login:not(.hidden)");
    assert.strictEqual(await page.evaluate(() => localStorage.getItem("mirror-token")), null, "no token stored yet");

    // ---- wrong password: rejected, the login screen stays
    await page.fill("#password", "definitely-wrong");
    await page.click("#login-btn");
    await page.waitForFunction(() => document.getElementById("login-err").textContent.length > 0);
    assert.strictEqual(await page.evaluate(() => localStorage.getItem("mirror-token")), null, "wrong password stores nothing");
    assert.strictEqual(await page.locator("#login").isVisible(), true, "wrong password keeps the login screen");
    assert((await page.locator("#login-err").textContent()).includes("wrong password"), "login error is shown");

    // ---- correct password: token stored, app proceeds
    await page.fill("#password", token);
    await page.click("#login-btn");
    await page.waitForSelector("#app:not(.hidden)");
    assert.strictEqual(await page.evaluate(() => localStorage.getItem("mirror-token")), token, "login stores the token");

    // ---- session switcher: the sheet lists the shared session from the
    // bridge (the page's own fetch of GET /sessions — the REST listing
    // verified through the page, not a test client).
    await page.click("#refresh");
    await page.waitForSelector("#sheet-list li[data-id]");
    const listed = await page.$eval("#sheet-list li[data-id]", (el) => ({
      id: el.dataset.id,
      name: el.querySelector(".s-name").textContent,
    }));
    assert.strictEqual(listed.id, id, "sheet lists the shared session");
    assert.strictEqual(listed.name, "web-test", "sheet shows the session name");
    await page.click("#sheet-x"); // dismiss (the stream auto-opens anyway)

    // ---- live pane: the stream auto-opened on the listed session (the
    // load-bearing renderSessions auto-open). Type into the tmux pane:
    // the echo must land in the RENDERED terminal (screen frame through
    // the page's own WS, into xterm's DOM).
    const marker = "WEB-LIVE-7431";
    await tmux(bin, "send-keys", "-t", pane, "-l", `${marker}\n`);
    await page.waitForFunction(
      (m) => (document.querySelector("#term .xterm-rows")?.textContent || "").includes(m),
      marker,
      { timeout: 15000 },
    );
    assert(true, "screen frame arrives: pane content rendered in the terminal");

    // ---- size frame applied: the terminal renders at the pane's 50x100 —
    // exactly `rows` rendered lines (and the 50-col capture cap in effect,
    // the size contract the client auto-fit trusts).
    const gridRows = await page.evaluate(() => document.querySelectorAll("#term .xterm-rows > div").length);
    assert.strictEqual(gridRows, 100, `terminal renders the pane's 100 rows (size frame applied), got ${gridRows}`);
    const cap = (await tmux(bin, "capture-pane", "-p", "-t", pane)).stdout;
    const capMax = Math.max(0, ...cap.replace(/\n+$/, "").split("\n").map((l) => l.length));
    assert(capMax <= 50, `capture-pane caps at the pane's 50 cols, got max line ${capMax}`);

    // ---- connection status: the stream is open (the page's own status —
    // no harness WS on the page's path).
    assert.strictEqual((await page.locator("#status").textContent()).trim(), "connected", "page reports the stream connected");

    // ---- ticket 10: composer send + toolbar keys, end-to-end. The pane
    // runs `cat | tee <paneFile>` — the round trip (browser -> bridge ->
    // tmux pane -> screen frame -> xterm) is asserted on the rendered
    // terminal, and the pane-side contract is asserted byte-exactly on the
    // pane's received stdin (the tee file, read as an offset delta).

    // single-line composer submit lands in the pane: the marker renders in
    // the terminal (round trip) and the pane received `marker` + LF (raw
    // line + final submit).
    {
      const marker = "WEB-T10-SINGLE-1";
      const from = paneFileOffset(paneFile);
      await page.fill("#composer", marker);
      await page.press("#composer", "Enter");
      await page.waitForFunction(
        (m) => (document.querySelector("#term .xterm-rows")?.textContent || "").includes(m),
        marker,
        { timeout: 15000 },
      );
      const want = composerSendBytes(marker);
      await waitFor(() => paneDelta(paneFile, from).length >= want.length, 5000, "pane received the single-line send");
      bytesAre(paneDelta(paneFile, from), want, `single-line composer: pane received raw line + final submit`);
    }

    // multi-line composer send: each line as raw bytes, the newline key
    // (altenter) BETWEEN lines only, the final submit key after the last
    // line, no trailing newline — both markers render (round trip) and the
    // pane received the byte-exact contract.
    {
      const line1 = "WEB-T10-L1-2";
      const line2 = "WEB-T10-L2-3";
      const from = paneFileOffset(paneFile);
      await page.fill("#composer", `${line1}\n${line2}`);
      await page.press("#composer", "Enter");
      await page.waitForFunction(
        (m) => {
          const t = document.querySelector("#term .xterm-rows")?.textContent || "";
          return t.includes(m) && t.includes("WEB-T10-L2-3");
        },
        line1,
        { timeout: 15000 },
      );
      const want = composerSendBytes(`${line1}\n${line2}`);
      await waitFor(() => paneDelta(paneFile, from).length >= want.length, 5000, "pane received the multi-line send");
      bytesAre(paneDelta(paneFile, from), want, `multi-line composer: raw line, altenter between, enter after last, no trailing newline`);
    }

    // toolbar keys: each button's named key reaches the pane and acts —
    // asserted byte-exactly on the pane's received stdin. Each key is
    // followed by an enter so the pane's canonical line flushes the key's
    // bytes into the tee file.
    for (const key of ["esc", "enter", "up", "down"]) {
      const from = paneFileOffset(paneFile);
      await page.click(`#toolbar button[data-k="${key}"]`);
      await page.click(`#toolbar button[data-k="enter"]`); // flush the canonical line
      const want = [...KEY_BYTES[key], ...KEY_BYTES.enter];
      await waitFor(() => paneDelta(paneFile, from).length >= want.length, 5000, `toolbar ${key} reached the pane`);
      bytesAre(paneDelta(paneFile, from), want, `toolbar ${key}: pane received the named key then the flushing enter`);
    }

    // ---- stored-token re-login: a new page in the same context skips
    // /auth — init() verifies the stored token against the bridge and
    // goes straight to the app.
    {
      const page2 = await context.newPage();
      await page2.goto(url);
      await page2.waitForSelector("#app:not(.hidden)");
      assert.strictEqual(await page2.evaluate(() => localStorage.getItem("mirror-token")), token, "stored token survives across pages");
      await page2.close();
    }

    // ---- rejected stored token: a context whose stored token is WRONG
    // (rotated out from under the page) lands on the login screen and
    // clears the token — the page↔bridge auth gate through the page.
    {
      fs.rmSync(tokenFile);
      fs.writeFileSync(tokenFile, "rotated-999\n", { mode: 0o600 }); // mtime change: bridge picks it up
      const page3 = await context.newPage();
      await page3.goto(url);
      await page3.waitForSelector("#login:not(.hidden)");
      assert.strictEqual(await page3.evaluate(() => localStorage.getItem("mirror-token")), null, "rejected stored token is cleared from localStorage");
      await page3.close();
    }

    await context.close();
    console.error("[test] web UI login → switcher → live pane verified in a real browser");
  } finally {
    await browser.close();
  }
}

// ---- HTTP mode: the page's own endpoints, with the token the page would
// hold (the /auth token from the throwaway file — the same value /auth
// hands the browser). ----
async function testHttp({ port, token, id, bin, pane, paneFile }) {
  // ---- login: the /auth flow the login screen drives (same shape as the
  // page's doLogin(): POST {password} → {token})
  const authBad = await httpJson(port, "POST", "/auth", { password: "definitely-wrong" });
  assert.strictEqual(authBad.status, 401, "login: wrong password is rejected");
  const authOk = await httpJson(port, "POST", "/auth", { password: token });
  assert.strictEqual(authOk.status, 200, "login: correct password accepted");
  assert.strictEqual(authOk.json.token, token, "login: the token the page stores is the bridge's");

  // ---- served page: the login form ships (fresh profile starts at it) and
  // carries the stored-token contract (mirror-token in localStorage)
  const ui = await fetch(`http://127.0.0.1:${port}/`);
  assert.strictEqual(ui.status, 200, "GET / serves the UI");
  const html = await ui.text();
  assert(html.includes('id="login"') && html.includes('id="password"') && html.includes('id="login-btn"'), "served page carries the login form");
  assert(html.includes('id="sheet-list"'), "served page carries the session switcher (sheet list)");
  assert(html.includes("mirror-token"), "served page reads/stores the mirror-token in localStorage");
  assert(html.includes("/stream?token="), "served page opens the stream with its stored token");

  // ---- stored-token re-login: the token the page would keep in
  // localStorage is accepted by GET /sessions (the page's init() path)
  const sess = await httpJson(port, "GET", `/sessions?token=${token}`);
  assert.strictEqual(sess.status, 200, "stored token: GET /sessions accepted");
  const listed = sess.json.sessions.find((s) => s.id === id);
  assert(listed, "session switcher source: the shared session is listed");
  assert.strictEqual(listed.name, "web-test", "session switcher source: listed with its name");

  // ---- live pane + size frame: the page's stream for the session (as
  // the page's openStream() connects it) — a live screen frame arrives
  // with the marker typed into the tmux pane, and the size frame is the
  // pane's 50x100.
  const s = await stream(port, token, id);
  assert(await waitFor(() => s.size(), 3000, "size frame"), "size frame arrives");
  assert.strictEqual(s.size().cols, 50, "size frame: pane cols");
  assert.strictEqual(s.size().rows, 100, "size frame: pane rows");
  const marker = "WEB-LIVE-7431";
  await tmux(bin, "send-keys", "-t", pane, "-l", `${marker}\n`);
  assert(await waitFor(() => s.text().includes(marker), 5000, "live screen frame"), "marker typed into the pane arrives in a screen frame");
  const cap = (await tmux(bin, "capture-pane", "-p", "-t", pane)).stdout;
  const capMax = Math.max(0, ...cap.replace(/\n+$/, "").split("\n").map((l) => l.length));
  assert(capMax <= 50, `capture-pane caps at the pane's 50 cols, got max line ${capMax}`);

  // ---- ticket 10 (HTTP mode): the SAME composer send + toolbar keys the
  // browser drives, through the page's own stream seam (s.w — the same
  // full-duplex WS the page uses for both screen frames and input),
  // sending exactly sendComposer()'s frames. The pane-side contract is
  // asserted byte-exactly on the pane's received stdin (the tee file).
  const keyFrame = (key) => s.w.send(new TextEncoder().encode(JSON.stringify({ type: "key", key })));

  // single-line composer submit: text frame + final enter.
  {
    const marker = "WEB-T10-SINGLE-1";
    const from = paneFileOffset(paneFile);
    s.w.send(marker); // raw text frame (typed line)
    keyFrame("enter"); // final submit
    assert(await waitFor(() => s.text().includes(marker), 5000, "live screen frame"), "single-line: marker arrives in a screen frame");
    const want = composerSendBytes(marker);
    await waitFor(() => paneDelta(paneFile, from).length >= want.length, 5000, "pane received the single-line send");
    bytesAre(paneDelta(paneFile, from), want, `single-line composer: pane received raw line + final submit`);
  }

  // multi-line composer send: raw line, altenter BETWEEN lines, enter after
  // the last line, no trailing newline.
  {
    const line1 = "WEB-T10-L1-2";
    const line2 = "WEB-T10-L2-3";
    const from = paneFileOffset(paneFile);
    s.w.send(line1);
    keyFrame("altenter");
    s.w.send(line2);
    keyFrame("enter");
    assert(await waitFor(() => s.text().includes(line1) && s.text().includes(line2), 5000, "live screen frame"), "multi-line: both markers arrive in screen frames");
    const want = composerSendBytes(`${line1}\n${line2}`);
    await waitFor(() => paneDelta(paneFile, from).length >= want.length, 5000, "pane received the multi-line send");
    bytesAre(paneDelta(paneFile, from), want, `multi-line composer: raw line, altenter between, enter after last, no trailing newline`);
  }

  // toolbar keys: each named key reaches the pane and acts — byte-exactly
  // on the pane's received stdin (each followed by an enter so the pane's
  // canonical line flushes the key's bytes).
  for (const key of ["esc", "enter", "up", "down"]) {
    const from = paneFileOffset(paneFile);
    keyFrame(key);
    keyFrame("enter"); // flush the canonical line
    const want = [...KEY_BYTES[key], ...KEY_BYTES.enter];
    await waitFor(() => paneDelta(paneFile, from).length >= want.length, 5000, `toolbar ${key} reached the pane`);
    bytesAre(paneDelta(paneFile, from), want, `toolbar ${key}: pane received the named key then the flushing enter`);
  }

  s.w.close();

  // ---- rejected token: a stored token that is no longer valid is
  // rejected by the same GET /sessions the page's init() calls (the
  // page then shows the login screen and clears the token).
  {
    fs.rmSync(tokenFile);
    fs.writeFileSync(tokenFile, "rotated-999\n", { mode: 0o600 });
    const badTok = await httpJson(port, "GET", `/sessions?token=${token}`);
    assert.strictEqual(badTok.status, 401, "rejected token: GET /sessions 401s");
  }
  console.error("[test] web UI login → switcher → live pane verified at HTTP level (no playwright)");
}

let token = null;
let tokenFile = null;
let bridgeProc = null;
try {
  try {
    await execFileP("tmux", ["-V"]); // presence check only
  } catch {
    console.error("SKIP: tmux not on PATH");
    process.exit(2);
  }
  const bin = "tmux";

  const port = await freePort();
  token = Array.from({ length: 16 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");
  tokenFile = path.join(os.tmpdir(), `mirror-web-ui-token-${process.pid}`);
  fs.writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
  const testHome = path.join(os.tmpdir(), `mirror-web-ui-home-${process.pid}`);
  fs.mkdirSync(path.join(testHome, ".pi", "mirror"), { recursive: true });

  bridgeProc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, MIRROR_PORT: String(port), MIRROR_TOKEN_FILE: tokenFile, MIRROR_HOME: testHome, MIRROR_AUTH_LOCK_MS: "200", MIRROR_HISTORY_LIMIT: "200" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    await new Promise((r) => setTimeout(r, 100));
    up = (await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null))?.ok === true;
  }
  if (!up) throw new Error("bridge did not start");
  console.error(`[test] web-ui bridge on :${port}`);

  // One real tmux pane, phone-shaped (50x100 — the phone mirror default)
  // running `cat | tee <paneFile>`: tee echoes to the live screen the
  // capture loop frames out (ticket 09) AND writes the pane's received
  // stdin to <paneFile> — the byte-exact pane-side oracle for ticket 10.
  const paneFile = path.join(os.tmpdir(), `mirror-web-ui-pane-${process.pid}`);
  await tmux(bin, "new-session", "-d", "-s", "webtest", "-x", "50", "-y", "100", `cat | tee ${paneFile}`);
  const pane = (await tmux(bin, "list-panes", "-t", "webtest", "-F", "#{pane_id}")).stdout.trim();
  const id = `pi:${pane}`;
  const socketPath = `/tmp/tmux-${process.getuid()}/${SOCK}`;
  const reg = await httpJson(port, "POST", "/sessions", {
    id, tmuxTarget: pane, name: "web-test", cwd: "/tmp", tmuxSocket: socketPath, shared: true,
  });
  assert.strictEqual(reg.status, 200, "test pane registration");

  const ctx = { port, token, tokenFile, id, bin, pane, paneFile };
  const pw = loadPlaywright();
  if (pw) await testBrowser({ pw, ...ctx });
  else await testHttp(ctx);
} catch (e) {
  console.error(`FAIL: ${e.message}`);
  process.exitCode = 1; // set the code, don't exit — the finally must clean up
} finally {
  try { bridgeProc?.kill(); } catch {}
  try { await execFileP("tmux", ["-L", SOCK, "kill-server"], { timeout: 5000 }); } catch {}
  try { fs.unlinkSync(tokenFile); } catch {}
  process.exit(process.exitCode ?? 0);
}
