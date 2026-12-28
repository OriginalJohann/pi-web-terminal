// Extension checks I (ticket 07): three of the five manual extension checks,
// automated. The FAKE-PI fixture loads the REAL extension factory and drives
// it against a REAL bridge on a real tmux socket — the same seam the
// extension uses in production:
//
//   1. bridge-restart survival — the bridge restarts (registry lost); the
//      startup seed restores the shared flag from the live tmux server and
//      the keep-alive re-POSTs land on the seeded registration: shared must
//      stay true and the name must stay stable — the re-POST (shared:false,
//      name = tmux session name) never clobbers them.
//      (The /mirror-name display name itself lives in the in-memory
//      registry; what the re-POST must never do is clobber the name the
//      bridge has — that is the invariant under test.)
//   2. display-name survival — a rename set via /mirror-name is still
//      present after the next keep-alive re-POST.
//   3. quit deregistration — session_shutdown(reason:"quit") removes the
//      registration (the 500 ms delayed DELETE); a NON-quit reason
//      ("reload" — /reload, /new, /resume, /fork) does NOT: no DELETE, the
//      registration stays.
//
// The pane's tmux session IS named pi-phone-<…>: that is the shape of a
// phone mirror, and the bridge's startup seed (a separate, already-tested
// mechanism) is the production path that restores a shared flag after
// registry loss — the keep-alive re-POST then lands on the seeded
// registration and must not clobber shared or the display name. Without the
// seed a fresh registry takes `shared` from the body (always false), so the
// survival would not hold even in production.
//
// The keep-alive interval (production: 60 s) is shortened via the
// MIRROR_KEEPALIVE_MS env seam (read at session_start — the extension runs
// in-process under the fixture, so the env IS the injection): the test never
// waits 60 s. The deregister delay (500 ms) and the sweep (30 s) stay
// real. The pane is a REAL tmux pane (running `cat`) so the bridge liveness
// sweep's probes succeed and never report "session ended".
//
// Run: cd pi-tmux-mirror && npm test   (requires tmux on PATH).

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import assert from "node:assert";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);
const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "pi-tmux-mirror", "bridge", "server.mjs");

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

const httpJson = (port, method, p, body) =>
  fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  }).then((r) => r.json().then((j) => ({ status: r.status, json: j })));

// Poll a predicate until it is truthy or the timeout expires.
async function until(fn, ms, what) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timeout: " + what);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function startBridge(port, env) {
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, MIRROR_PORT: String(port), MIRROR_AUTH_LOCK_MS: "200", ...env },
    stdio: ["ignore", "inherit", "inherit"],
  });
  await until(async () => (await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null))?.ok === true,
    5000, `bridge on :${port} did not start`);
  return proc;
}

async function main() {
  // ---- real tmux on an isolated socket (never the user's server) -----------
  try {
    await execFileP("tmux", ["-V"]);
  } catch {
    console.error("SKIP: tmux not on PATH");
    process.exit(2);
  }
  const SOCK = `extchecks-${process.pid}`;
  const tmux = (...args) => execFileP("tmux", ["-L", SOCK, ...args], { timeout: 10000 });
  const socketPath = `/tmp/tmux-${process.getuid()}/${SOCK}`;
  // pi-phone-*: a phone mirror by name — the restarted bridge's seed
  // restores its shared flag (the production recovery path).
  const SESSION = "pi-phone-extchecks";
  await tmux("new-session", "-d", "-s", SESSION, "-x", "80", "-y", "24", "cat");
  const paneId = (await tmux("list-panes", "-t", SESSION, "-F", "#{pane_id}")).stdout.trim().split("\n")[0];
  const id = `pi:${paneId}`;

  // ---- real bridge on a random port (throwaway home + token) ---------------
  const port = await freePort();
  const throwHome = fs.mkdtempSync(path.join(os.tmpdir(), "extchecks-home-"));
  const token = Array.from({ length: 16 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");
  const tokenFile = path.join(os.tmpdir(), `extchecks-token-${process.pid}`);
  fs.writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
  // The FIRST bridge boots with seeding disabled (MIRROR_TMUX_SOCKET unset):
  // the registration under test must come from the extension, not a seed.
  const bridgeEnv = { MIRROR_TOKEN_FILE: tokenFile, MIRROR_HOME: throwHome };
  // The RESTARTED bridge is seeded from the live tmux server (the
  // production recovery path: the extension always re-spawns the bridge
  // with MIRROR_TMUX_SOCKET set).
  const restartedEnv = { ...bridgeEnv, MIRROR_TMUX_SOCKET: socketPath };

  let bridge = await startBridge(port, bridgeEnv);

  // ---- real extension in-process via the fixture ---------------------------
  // MIRROR_PORT is read at index.ts load (before the import); the tmux env,
  // the shortened keep-alive interval (150 ms — never a real 60 s wait) and
  // the session env are read at call time.
  process.env.MIRROR_PORT = String(port);
  process.env.TMUX = `${socketPath},1,::0`;
  process.env.TMUX_PANE = paneId;
  process.env.MIRROR_KEEPALIVE_MS = "150";

  const { default: factory } = await import("../pi-tmux-mirror/index.ts");
  const { createFakePi, makeContext } = await import("./fake-pi.mts");
  const fake = createFakePi();
  await factory(fake.pi);

  const sessionFile = path.join(os.tmpdir(), `extchecks-session-${process.pid}.jsonl`);
  fs.writeFileSync(sessionFile, "{}\n");
  const ctx = makeContext({ cwd: process.cwd(), sessionFile });
  const get = () => httpJson(port, "GET", `/sessions/${encodeURIComponent(id)}`);

  await fake.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  await until(async () => (await get()).status === 200, 10000, "session_start registration on the real bridge");
  let s = (await get()).json;
  assert.strictEqual(s.shared, false, "fresh registration is shared:false");
  assert.strictEqual(s.name, SESSION, "display name = tmux session name from the REAL pane");

  // ---- check 2: display-name survival — /mirror-name, then keep-alives ----
  // /mirror-name is the extension's rename path (loopback PATCH with {name});
  // the keep-alive re-POSTs carry the tmux session name, so a re-POST that
  // applied its body would clobber the display name.
  await fake.invoke("mirror-name", "Renamed-by-check", ctx);
  await until(async () => (await get()).json.name === "Renamed-by-check", 5000, "rename via /mirror-name");
  // At least two keep-alive re-POSTs (150 ms interval) must land before the
  // assertion — the rename must survive the next keep-alive.
  await new Promise((r) => setTimeout(r, 400));
  s = (await get()).json;
  assert.strictEqual(s.name, "Renamed-by-check", "rename survives the keep-alive re-POSTs");

  // ---- check 1: bridge-restart survival --------------------------------------
  // The pane's share goes ON through the extension's own share path
  // (/mirror-start: ensureBridge sees the up bridge, POST shared:true,
  // PATCH shared:true) so the survival is asserted on the documented state,
  // not a test-side flag.
  await fake.invoke("mirror-start", "", ctx);
  await until(async () => (await get()).json.shared === true, 5000, "/mirror-start shared:true on the real bridge");

  // Restart the bridge: the registry (in-memory) is lost; the pane is still
  // live in tmux. The restart recovery is the startup seed (restores the
  // shared flag from the live tmux server), then the keep-alive re-POSTs
  // land on the seeded registration: shared:false in the body and the tmux
  // session name must NOT be applied to the existing state — shared must
  // stay true and the name must stay stable (the re-POST never clobbers
  // display name or shared state).
  bridge.kill("SIGTERM");
  await new Promise((r) => bridge.on("exit", r));
  // Wait for the port to be RELEASED (healthz stops answering): the graceful
  // SIGTERM shutdown drains up to 2 s before process.exit.
  await until(async () => (await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null))?.ok !== true, 5000, "port released before bridge restart");
  bridge = await startBridge(port, restartedEnv);
  await until(async () => (await get()).status === 200, 5000, "registration restored after bridge restart");
  // The seed registers with sessionFile:"" (it cannot know it); only the
  // keep-alive re-POST merges the extension's session file in. Polling for
  // the non-empty value is the deterministic proof the keep-alive re-POST
  // landed (at the shortened interval, not after a real 60 s).
  await until(async () => (await get()).json.sessionFile === sessionFile, 5000,
    "keep-alive re-POST landed after the bridge restart (sessionFile merged back in)");
  s = (await get()).json;
  assert.strictEqual(s.shared, true, "shared flag survives the bridge restart (seed) + keep-alive re-POST");
  // The display name set via /mirror-name lives in the in-memory registry:
  // the seed restores the name the tmux server reports (the session name).
  // What the keep-alive re-POSTs must never do is CLOBBER it — assert the
  // name is stable across several re-POSTs (no flapping to the POST body's
  // session-name value, which is the same string here, but must not change).
  assert.strictEqual(s.name, SESSION, "post-restart name is the seeded tmux session name");
  await new Promise((r) => setTimeout(r, 400)); // >=2 keep-alive re-POSTs
  s = (await get()).json;
  assert.strictEqual(s.shared, true, "shared still intact after post-restart keep-alive re-POSTs");
  assert.strictEqual(s.name, SESSION, "name stable across post-restart keep-alive re-POSTs");

  // ---- check 3: quit deregistration -----------------------------------------
  // (a) non-quit reason: /reload, /new, /resume, /fork keep the same process
  //     and pane — NO deregistration may happen. Emit "reload": the
  //     registration must survive well past the 500 ms deregister window.
  await fake.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
  // 1500 ms >> the 500 ms deregister window: a wrong DELETE would have
  // landed and the registration would be gone (404).
  await new Promise((r) => setTimeout(r, 1500));
  const afterReload = await get();
  assert.strictEqual(afterReload.status, 200, "non-quit session_shutdown must NOT deregister");
  assert.strictEqual(afterReload.json.shared, true, "non-quit shutdown left the registration untouched");

  // (b) real quit: the delayed DELETE removes the registration.
  await fake.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  await until(async () => (await get()).status === 404, 5000, "quit deregistration (DELETE after 500 ms)");

  // ---- teardown ------------------------------------------------------------
  bridge.kill("SIGTERM");
  await new Promise((r) => bridge.on("exit", r));
  try { await tmux("kill-server"); } catch {}
  for (const f of [tokenFile, sessionFile]) try { fs.rmSync(f, { force: true }); } catch {}
  try { fs.rmSync(throwHome, { recursive: true, force: true }); } catch {}
  for (const k of ["MIRROR_PORT", "TMUX", "TMUX_PANE", "MIRROR_KEEPALIVE_MS"]) delete process.env[k];

  console.log("[extension-checks] ok — rename survives the keep-alive re-POSTs");
  console.log("[extension-checks] ok — shared flag survives the bridge restart + keep-alive re-POSTs; name stable under re-POSTs");
  console.log("[extension-checks] ok — quit deregisters; non-quit (reload) does not");
}

main().catch((e) => {
  console.error("[extension-checks] FAIL");
  console.error(String(e && e.stack ? e.stack : e));
  process.exit(1);
});
