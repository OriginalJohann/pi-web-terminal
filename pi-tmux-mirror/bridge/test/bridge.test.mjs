// Bridge integration test: real tmux (isolated socket) + real bridge (random port).
// Run: npm test   (from this directory; requires tmux on PATH and a token in
// ~/.pi/mirror/token for the WS parts — the bridge reads the SAME file, so
// the user's real password authenticates the test bridge.)
// Exit: 0 = pass, 1 = fail, 2 = environment (no tmux).

import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import assert from "node:assert";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { normalizeScreen, diffScreen } from "../screen.mjs";
import { parseTemplate, mergeCommands, buildCommandList } from "../commands.mjs";
import { matchCommands, buildCompletion } from "../web/commands.js";
import { buildManifest } from "../../index.ts";

const execFileP = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "..", "server.mjs");
const SOCK = `bridge-test-${process.pid}`;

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
// like tmux() but resolves to the exit code instead of rejecting (the tests
// assert on "is the server/session still there?", which is a failed command)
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

// Connect a WS stream to `id`; resolve with a client whose .text() is the
// accumulated frame content (frames carry cursor-move CSI codes, so compare
// against raw substrings of what the pane echoes).
function stream(port, token, id) {
  const w = new WebSocket(`ws://127.0.0.1:${port}/stream?token=${token}&session=${encodeURIComponent(id)}`);
  let buf = "";
  let size = null;
  let closedMsg = null;
  const client = {
    w,
    text: () => buf,
    size: () => size,
    closed: () => closedMsg,
  };
  w.on("message", (d) => {
    const s = d.toString();
    if (s.startsWith("{")) {
      const m = JSON.parse(s);
      if (m.type === "size") size = m;
      if (m.type === "closed") closedMsg = m.reason;
      return;
    }
    buf += s;
  });
  return new Promise((resolve, reject) => {
    w.on("open", () => resolve(client));
    w.on("error", (e) => reject(new Error(`ws: ${e.message}`)));
    setTimeout(() => reject(new Error("ws open timeout")), 5000);
  });
}

// Pure screen-helper asserts — the contract the web client's frame
// discriminator depends on: a non-empty diff frame ALWAYS starts with ESC,
// never with `{`. The client treats a string WS frame as control JSON iff it
// starts with `{`; these asserts fail if a future change breaks that split.
// Runs before the tmux check so it passes on a tmux-less machine.
function testScreen() {
  // unchanged screen -> empty frame (the server sends nothing)
  assert.strictEqual(diffScreen(["a", "b"], ["a", "b"]), "", "no change -> empty frame");
  // empty prev (first frame) -> every line, starts with ESC
  const first = diffScreen([], ["hello", "world"]);
  assert(first.startsWith("\x1b"), "first frame starts with ESC");
  assert(first.includes("\x1b[1;1Hhello") && first.includes("\x1b[2;1Hworld"), "first frame carries all lines");
  // changed middle line only, unchanged lines absent from the frame
  const mid = diffScreen(["keep", "old", "keep2"], ["keep", "new", "keep2"]);
  assert(mid.startsWith("\x1b"), "changed frame starts with ESC");
  assert(mid.includes("\x1b[2;1Hnew"), "changed line at its row");
  assert(!mid.includes("keep"), "unchanged lines are not re-sent");
  // the discriminator boundary: no diff frame may start with `{`
  for (const frame of [first, mid, diffScreen(["a"], ["{"]), diffScreen([], ["{".repeat(1000)])]) {
    if (frame) assert(frame[0] === "\x1b", "non-empty frame starts with ESC, never {" );
  }
  // normalizeScreen: trailing spaces per line stripped, trailing newlines gone
  assert.deepStrictEqual(normalizeScreen("a  \nb\n\n"), ["a", "b"], "normalize strips pad + trailing NL");
  assert.deepStrictEqual(normalizeScreen(""), [""], "empty screen is one empty line");
}
testScreen();

// Slash-command list helpers: template parsing (pi 1.6.0 frontmatter format),
// source merge (extension wins on clash), the extension's manifest shape, the
// disk builder (missing dirs = empty, never throw), and the client's pure
// match/complete functions. Runs before the tmux check, like testScreen.
function testCommands() {
  const t1 = parseTemplate("review", "---\ndescription: Review staged git changes\nargument-hint: \"[focus]\"\n---\nReview the staged changes.\n");
  assert.deepStrictEqual(t1, { name: "review", description: "Review staged git changes", argumentHint: "[focus]" });
  const t2 = parseTemplate("plain", "\n\nfirst line here\nsecond\n");
  assert.strictEqual(t2.description, "first line here", "no frontmatter -> first non-empty line");
  assert.strictEqual(t2.argumentHint, "");
  const merged = mergeCommands(
    [{ name: "model", description: "builtin" }],
    [{ name: "model", description: "template" }, { name: "foo", description: "t" }],
    [{ name: "model", description: "ext", argumentHint: "<m>" }],
  );
  const model = merged.commands.find((c) => c.name === "model");
  assert.strictEqual(model.description, "ext", "extension (last source) wins on name clash");
  assert.strictEqual(merged.commands.length, 2, "clash deduped, foo kept");
  assert.deepStrictEqual(
    buildManifest([{ name: "a", description: "d", argumentHint: "" }, { name: "b" }]),
    { commands: [{ name: "a", description: "d", argumentHint: "" }, { name: "b", description: "", argumentHint: "" }] },
  );
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-cmdtest-"));
  fs.mkdirSync(path.join(home, ".pi", "mirror"), { recursive: true });
  fs.mkdirSync(path.join(home, ".pi", "agent", "prompts"), { recursive: true });
  fs.writeFileSync(path.join(home, ".pi", "agent", "prompts", "review.md"),
    "---\ndescription: Review staged changes\nargument-hint: <focus>\n---\nbody\n");
  fs.writeFileSync(path.join(home, ".pi", "mirror", "commands.json"),
    JSON.stringify({ commands: [{ name: "review", description: "ext review", argumentHint: "" }] }));
  const list = buildCommandList({ home, cwd: home });
  const names = list.commands.map((c) => c.name);
  assert(names.includes("settings") && names.includes("reload"), "built-ins present");
  const review = list.commands.find((c) => c.name === "review");
  assert.strictEqual(review.description, "ext review", "template dir + manifest dedup: manifest wins");
  fs.rmSync(home, { recursive: true, force: true });
  const cmds = list.commands;
  assert.strictEqual(matchCommands(cmds, "/mi").length, 0, "no prefix match -> empty (built-ins have no 'mi...')");
  const all = [{ name: "mirror-name", description: "", argumentHint: "<x>" }, { name: "mirror-phone", description: "", argumentHint: "[WxH]" }];
  assert.deepStrictEqual(matchCommands(all, "/mirror"), all, "prefix match keeps order");
  assert.strictEqual(matchCommands(all, "mirror-name").length, 1, "slash-less token still matches (token may lack /)");
  assert.strictEqual(buildCompletion({ name: "mirror-name", argumentHint: "<x>" }), "/mirror-name", "required arg: no trailing space");
  assert.strictEqual(buildCompletion({ name: "mirror-phone", argumentHint: "[WxH]" }), "/mirror-phone ", "optional arg: trailing space");
  assert.strictEqual(buildCompletion({ name: "quit", argumentHint: "" }), "/quit");
}
testCommands();

async function main() {
  try {
    await execFileP("tmux", ["-V"]); // presence check only
  } catch {
    console.error("SKIP: tmux not on PATH");
    process.exit(2);
  }
  const bin = "tmux";

  const port = await freePort();
  // Throwaway home for the command list (MIRROR_HOME): the test never reads
  // or writes the real ~/.pi. Fixture = one extension manifest command +
  // one prompt template ("review" name clash: manifest wins).
  const testHome = path.join(os.tmpdir(), `mirror-test-home-${process.pid}`);
  fs.mkdirSync(path.join(testHome, ".pi", "mirror"), { recursive: true });
  fs.mkdirSync(path.join(testHome, ".pi", "agent", "prompts"), { recursive: true });
  fs.writeFileSync(path.join(testHome, ".pi", "agent", "prompts", "review.md"),
    "---\ndescription: template review\nargument-hint: <focus>\n---\nbody\n");
  fs.writeFileSync(path.join(testHome, ".pi", "mirror", "commands.json"),
    JSON.stringify({ commands: [{ name: "review", description: "ext review", argumentHint: "" },
                                  { name: "mirror-name", description: "rename", argumentHint: "<display name>" }] }));
  // Throwaway token: the test bridge reads it via MIRROR_TOKEN_FILE, so the WS
  // input path is tested WITHOUT (and independent of) the user's real
  // ~/.pi/mirror/token — fresh machines and CI run it for real, not skipped.
  token = Array.from({ length: 16 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");
  tokenFile = path.join(os.tmpdir(), `mirror-test-token-${process.pid}`);
  fs.writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
  const bridgeProc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, MIRROR_PORT: String(port), MIRROR_TOKEN_FILE: tokenFile, MIRROR_HOME: testHome },
    stdio: ["ignore", "inherit", "inherit"],
  });
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    await new Promise((r) => setTimeout(r, 100));
    up = (await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null))?.ok === true;
  }
  if (!up) throw new Error("bridge did not start");
  console.error(`[test] bridge on :${port}`);

  // ---- /api/commands: token-gated; manifest + template wiring
  const cmdsNoTok = await httpJson(port, "GET", "/api/commands");
  assert(cmdsNoTok.status === 401, "/api/commands without token must be 401");
  const cmdsR = await httpJson(port, "GET", `/api/commands?token=${token}`);
  assert(cmdsR.status === 200 && Array.isArray(cmdsR.json.commands), "/api/commands returns {commands: []}");
  const names = cmdsR.json.commands.map((c) => c.name);
  assert(names.includes("settings") && names.includes("reload"), "built-ins present");
  const review = cmdsR.json.commands.find((c) => c.name === "review");
  assert(review && review.description === "ext review", "manifest beats template on name clash");
  const mname = cmdsR.json.commands.find((c) => c.name === "mirror-name");
  assert(mname && mname.argumentHint === "<display name>", "manifest argumentHint survives the endpoint");
  // cache: mutating the manifest within the TTL must NOT change the response
  fs.writeFileSync(path.join(testHome, ".pi", "mirror", "commands.json"),
    JSON.stringify({ commands: [{ name: "review", description: "CHANGED" }, { name: "mirror-late", description: "late" }] }));
  const cmdsCached = await httpJson(port, "GET", `/api/commands?token=${token}`);
  const cachedReview = cmdsCached.json.commands.find((c) => c.name === "review");
  assert(cachedReview.description === "ext review" && !cmdsCached.json.commands.some((c) => c.name === "mirror-late"),
    "list is cached within the TTL (manifest mutation not re-read)");
  try { fs.rmSync(testHome, { recursive: true, force: true }); } catch {}

  // one session, two panes running `cat` (every byte we send is echoed)
  await tmux(bin, "new-session", "-d", "-s", "test", "-x", "80", "-y", "24", "cat");
  await tmux(bin, "split-window", "-t", "test", "cat");
  const panes = (await tmux(bin, "list-panes", "-t", "test", "-F", "#{pane_id}")).stdout.trim().split("\n");
  assert(panes.length === 2, `expected 2 panes, got ${panes.length}`);
  const [paneA, paneB] = panes;
  const idA = `pi:${paneA}`, idB = `pi:${paneB}`;

  // the test server is on a custom socket (-L <SOCK>); the bridge must be
  // told its full path, exactly like the extension does from $TMUX.
  const socketPath = `/tmp/tmux-${process.getuid()}/${SOCK}`;
  const reg = (id, extra = {}) =>
    httpJson(port, "POST", "/sessions", { id, tmuxTarget: id.slice(3), name: id, cwd: "/", tmuxSocket: socketPath, ...extra });

  // ---- registration: shared flag preserved on re-POST, list is token-gated
  await reg(idA);
  await reg(idB, { shared: true });
  const wrongTok = await httpJson(port, "GET", "/sessions?token=definitely-wrong");
  assert(wrongTok.status === 401, "GET /sessions with wrong token must be 401");
  const ra = await httpJson(port, "GET", `/sessions/${encodeURIComponent(idA)}`);
  assert(ra.status === 200 && ra.json.shared === false, "A registered shared:false");
  await reg(idA, { shared: false }); // re-POST must NOT flip B's shared:true
  const rb = await httpJson(port, "GET", `/sessions/${encodeURIComponent(idB)}`);
  assert(rb.status === 200 && rb.json.shared === true, "re-POST preserved shared:true");

  // ---- tmuxSocket validation (audit finding 4)
  const rel = await httpJson(port, "POST", "/sessions", { id: "pi:rel", tmuxTarget: paneA, tmuxSocket: "relative/path" });
  assert(rel.status === 400, "relative tmuxSocket must be 400");
  const abs = await httpJson(port, "POST", "/sessions", { id: "pi:abs", tmuxTarget: paneA, tmuxSocket: "/tmp/tmux-relay" });
  assert(abs.status === 200, "absolute tmuxSocket must be accepted");
  await httpJson(port, "DELETE", `/sessions/${encodeURIComponent("pi:abs")}`);

  // ---- WS input path (token from the throwaway file above — always runs)
  const a = await stream(port, token, idA);
  assert(await waitFor(() => a.size(), 3000, "size frame A"), "size frame");
  // input roundtrip, in order
  a.w.send("ECHO-ORDER-12345");
  assert(await waitFor(() => a.text().includes("ECHO-ORDER-12345"), 3000, "input echo"), "input roundtrip");
  // Esc byte: `cat` prints it as ^[
  a.w.send("\x1b");
  assert(await waitFor(() => a.text().includes("^["), 3000, "esc echo"), "Esc byte arrives");

  const b = await stream(port, token, idB);
  assert(await waitFor(() => b.size(), 3000, "size frame B"), "size frame B");
  // toolbar arrow key: BINARY frame {type:"key",key:"up"} -> named Up ->
  // cat echoes the CSI as ^[[A
  b.w.send(Buffer.from(JSON.stringify({ type: "key", key: "up" })));
  assert(await waitFor(() => b.text().includes("^[[A"), 3000, "arrow CSI"), "arrow key -> CSI bytes in order");
  // the exact key-object string TYPED as a text frame must be typed
  // verbatim, not consumed as a key (the frame kind is the discriminator)
  b.w.send('{"type":"key","key":"tab"}');
  assert(
    await waitFor(() => b.text().includes('{"type":"key","key":"tab"}'), 3000, "typed key-object echo"),
    "typed key-object string stays literal",
  );
  // paste: one 200-char frame. `cat` wraps it at the pane width and the diff
  // frames carry cursor codes between lines, so assert (a) the trailing
  // marker lands and (b) at least 200 'A's were echoed in total.
  b.w.send("A".repeat(200) + "PASTE-END");
  assert(await waitFor(() => b.text().includes("PASTE-END"), 3000, "paste end marker"), "paste arrives");
  const echoed = (b.text().match(/A/g) || []).length;
  assert(echoed >= 200, `expected >=200 A's echoed, got ${echoed}`);

  // ---- C1 phone-shaped session: the {type:"size"} frame must report the
  // phone pane (cols:50 rows:100) and capture-pane must return lines capped at
  // 50 cols — the exact contract the client auto-fit (web/index.html) relies on
  // to size the font so the terminal fills the width with no horizontal scroll.
  // (Separate tmux session "phone" so it doesn't disturb the "test" pane count
  //  the close test below asserts on.)
  await tmux(bin, "new-session", "-d", "-s", "phone", "-x", "50", "-y", "100", "cat");
  const phonePanes = (await tmux(bin, "list-panes", "-t", "phone", "-F", "#{pane_id}")).stdout.trim().split("\n");
  const phonePane = phonePanes[0];
  const idPhone = `pi:${phonePane}`;
  await httpJson(port, "POST", "/sessions", {
    id: idPhone, tmuxTarget: phonePane, name: "phone", cwd: "/", tmuxSocket: socketPath, shared: true,
  });
  const ph = await stream(port, token, idPhone);
  assert(await waitFor(() => ph.size(), 3000, "size frame phone"), "phone size frame");
  assert(ph.size().cols === 50 && ph.size().rows === 100,
    `phone pane must be 50x100, got ${ph.size().cols}x${ph.size().rows}`);
  // capture-pane of a 50-col pane is capped at 50 chars/line; the auto-fit
  // trusts this cap (it renders exactly `cols` columns, so width always fits).
  const cap = (await tmux(bin, "capture-pane", "-p", "-t", phonePane)).stdout;
  const capMax = Math.max(0, ...cap.replace(/\n+$/, "").split("\n").map((l) => l.length));
  assert(capMax <= 50, `capture-pane must cap at 50 cols, got max line ${capMax}`);
  ph.w.close();
  await tmuxAlive(bin, "kill-session", "-t", "phone");

  // ---- close kills the PANE, not the session (audit finding 1).
  // Both panes are still alive here: killing B must leave A (and the
  // session) running.
  const closeRes = await httpJson(port, "POST", `/sessions/${encodeURIComponent(idB)}/close?token=${token}`);
  assert(closeRes.status === 200, "close ok");
  await new Promise((r) => setTimeout(r, 500));
  assert(await tmuxAlive(bin, "has-session", "-t", "test"), "session survives killing one pane");
  const remaining = (await tmux(bin, "list-panes", "-t", "test", "-F", "#{pane_id}")).stdout.trim().split("\n").length;
  assert(remaining === 1, `one pane should remain, got ${remaining}`);
  const bGone = (await httpJson(port, "GET", `/sessions/${encodeURIComponent(idB)}`)).status === 404;
  assert(bGone, "closed pane deregistered");

  // C-c byte (after the close test, so A is the last live pane): `cat` dies
  // on SIGINT, the stream reports closed
  a.w.send("\x03");
  assert(await waitFor(() => a.closed() !== null, 5000, "closed after C-c"), "C-c byte arrives (pane dies)");

  // ---- liveness sweep drops the dead session (30 s interval).
  // The server may already be gone (last pane died with C-c); kill-server
  // is best-effort here.
  await tmuxAlive(bin, "kill-server");
  await waitFor(
    async () => (await httpJson(port, "GET", `/sessions/${encodeURIComponent(idA)}`)).status === 404,
    35000,
    "liveness sweep",
  );
  console.error("[test] all assertions passed (screen contract + tmux integration)");
  return bridgeProc;
}

let bridgeProc = null;
let token = null;
let tokenFile = null;
try {
  bridgeProc = await main();
} catch (e) {
  console.error(`FAIL: ${e.message}`);
  process.exit(1);
} finally {
  try { bridgeProc?.kill(); } catch {}
  try { await execFileP("tmux", ["-L", SOCK, "kill-server"], { timeout: 5000 }); } catch {}
  try { fs.unlinkSync(tokenFile); } catch {}
  process.exit(0);
}
