// Extension demo test (ticket 06 acceptance): the FAKE-PI fixture loads the
// REAL extension factory and, with a tmux env, emits `session_start` — the
// resulting registration must be observable on the REAL bridge seam (the
// bridge's HTTP API), not on a fake. This is the seam that proves the fixture
// drives the real extension end-to-end; tickets 07/08 build their checks on
// this exact harness.
//
// Runs the real extension against a real bridge subprocess on a random port;
// the extension is told the port via MIRROR_PORT (read at index.ts load), so
// it must be set before the factory import. Outside the factory import, the
// test sets a FAKE tmux env (TMUX/TMUX_PANE) so inTmux() is true without a
// real tmux pane — registration only needs the bridge, and the display-name
// tmux lookup falls back to the session-file basename (caught, non-fatal).
//
// Run: npm test   (no tmux required for THIS file).

import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import assert from "node:assert";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "..", "bridge", "server.mjs");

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

async function main() {
  // ---- boot the real bridge on a random port -------------------------------
  const port = await freePort();
  const throwHome = fs.mkdtempSync(path.join(os.tmpdir(), "exttest-home-"));
  const token = Array.from({ length: 16 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");
  const tokenFile = path.join(os.tmpdir(), `exttest-token-${process.pid}`);
  fs.writeFileSync(tokenFile, token + "\n", { mode: 0o600 });

  const bridge = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      MIRROR_PORT: String(port),
      MIRROR_TOKEN_FILE: tokenFile,
      MIRROR_HOME: throwHome,
      MIRROR_AUTH_LOCK_MS: "200",
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    await new Promise((r) => setTimeout(r, 100));
    up = (await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null))?.ok === true;
  }
  assert(up, "real bridge did not start");

  // The factory reads MIRROR_PORT at import; the tmux env is read at call
  // time. Set the port now (before the import), and a FAKE tmux env so the
  // extension believes it is inside a tmux pane (no real pane needed — the
  // display-name tmux lookup fails and falls back to the session basename).
  process.env.MIRROR_PORT = String(port);
  const PANE = "%9876";
  process.env.TMUX = `/tmp/does-not-matter-${process.pid},1,::0`;
  process.env.TMUX_PANE = PANE;
  // The entry LOADS the config at import: throwaway file, never the real
  // ~/.pi/mirror (and the one-shot migration/seeding never fires here).
  process.env.MIRROR_CONFIG_FILE = path.join(os.tmpdir(), `exttest-cfg-${process.pid}.json`);

  // Import the REAL factory + the fixture (both .ts — Node strips types).
  const { default: factory } = await import("../index.ts");
  const { createFakePi, makeContext } = await import("./fake-pi.mts");

  // The factory registers the real command set (manifest source of truth).
  {
    const probe = createFakePi();
    await factory(probe.pi);
    const names = probe.commandNames();
    assert(names.includes("mirror-start") && names.includes("mirror-stop") && names.includes("mirror-tmux") && names.includes("mirror-phone"),
      "real factory registers the /mirror-* commands");
  }

  // Feature 02 ticket 01: the recorded pi context answers a command-list
  // query — extension, prompt, and skill entries in the documented list
  // shape (name, description, source, sourceInfo; skills named
  // `skill:<name>`), the same shape pi's ExtensionAPI.getCommands() returns
  // in a real session. The real factory loads unchanged against the wider
  // fake pi.
  {
    const recorded = [
      { name: "mirror-name", description: "Set the session display name", source: "extension",
        sourceInfo: { path: "index.ts", label: "extension:index" } },
      { name: "tplgreet", description: "Greet the user", source: "prompt",
        sourceInfo: { path: "tplgreet.md" } },
      { name: "skill:code-review", description: "Review the changes", source: "skill",
        sourceInfo: { path: "code-review/SKILL.md" } },
    ];
    const recPi = createFakePi({ commands: recorded });
    await factory(recPi.pi); // the factory loads unchanged against the wider fake pi
    const list = recPi.pi.getCommands();
    assert(Array.isArray(list) && list.length === recorded.length,
      "recorded pi context answers the command-list query");
    const skill = list.find((c) => c.name === "skill:code-review");
    assert(skill && skill.source === "skill" && typeof skill.description === "string" && skill.sourceInfo,
      "skill entry recorded as `skill:<name>` with the documented shape");
    assert(list.some((c) => c.source === "extension") && list.some((c) => c.source === "prompt"),
      "recorded list carries extension and prompt entries too");
  }

  // ---- feature 02 ticket 02: the manifest the REAL factory writes is
  // exactly the session's command list with the projected hints ----
  // The manifest file: BRIDGE_STATE_DIR/commands.json (repo-root .runtime/ —
  // gitignored runtime state, same location the standalone bridge reads).
  // The recorded list is the full session list pi would expose: every
  // extension command (this process loads only THIS extension), one prompt
  // template, and skill commands named `skill:<name>`.
  // sessionFile (shared with the demo below): this block's session_start
  // registers the same pane id, and re-registration never changes the
  // display name — so the FIRST registration's session-file basename is
  // the name the demo asserts.
  const sessionFile = path.join(os.tmpdir(), `exttest-session-${process.pid}.jsonl`);
  fs.writeFileSync(sessionFile, "{}\n");
  {
    const fake = createFakePi();
    await factory(fake.pi);
    const extEntries = fake.commandNames().map((name) => ({
      name, description: `recording of ${name}`, source: "extension",
      sourceInfo: { path: "index.ts", label: "extension:index" },
    }));
    const recorded = [
      ...extEntries,
      { name: "tplgreet", description: "Greet the user", source: "prompt",
        sourceInfo: { path: "tplgreet.md" } },
      { name: "skill:code-review", description: "Review the changes", source: "skill",
        sourceInfo: { path: "code-review/SKILL.md" } },
      { name: "skill:grilling", description: "Stress-test thinking", source: "skill",
        sourceInfo: { path: "grilling/SKILL.md" } },
    ];
    const fake2 = createFakePi({ commands: recorded });
    await factory(fake2.pi);
    const ctx = makeContext({ cwd: process.cwd(), sessionFile });
    await fake2.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

    const manifestFile = path.join(".runtime", "commands.json");
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8").replace(/\n$/, ""));
    // exactly the recorded list, in order, names exactly as invokable.
    assert.deepStrictEqual(
      manifest.commands.map((c) => c.name),
      recorded.map((c) => c.name),
      "manifest is exactly the recorded session command list (order + names)");
    // hint projection: own commands keep the hints they registered with
    // (mirror-name <display name>, mirror-phone [WxH], the rest none),
    // skills get the optional-arg [request], prompt templates get none.
    for (const e of manifest.commands) {
      if (e.name === "mirror-name")
        assert.strictEqual(e.argumentHint, "<display name>", "own command keeps its registered hint (mirror-name)");
      else if (e.name === "mirror-phone")
        assert.strictEqual(e.argumentHint, "[WxH]", "own command keeps its registered hint (mirror-phone)");
      else if (e.name.startsWith("mirror-"))
        assert.strictEqual(e.argumentHint, "", "own command without a registered hint stays empty");
      else if (e.name.startsWith("skill:"))
        assert.strictEqual(e.argumentHint, "[request]", "skill entry gets the optional-arg [request]");
      else
        assert.strictEqual(e.argumentHint, "", "prompt template entry gets no hint");
    }
    // descriptions come from the recorded list (pi's projection), not re-derived.
    const skill = manifest.commands.find((c) => c.name === "skill:code-review");
    assert.strictEqual(skill.description, "Review the changes",
      "skill description comes from the recorded list (the skill's frontmatter)");
    const tpl = manifest.commands.find((c) => c.name === "tplgreet");
    assert.strictEqual(tpl.description, "Greet the user", "prompt description comes from the recorded list");
  }

  // ---- the demo: session_start in a tmux env -> registration on the seam ----
  const fake = createFakePi();
  await factory(fake.pi);
  const ctx = makeContext({ cwd: process.cwd(), sessionFile });

  await fake.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

  // registerWithBridge is fire-and-forget (retries up to 30 s); the pane id
  // is the registration key. Poll the REAL bridge until it appears.
  const id = `pi:${PANE}`;
  let listed = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 10000) {
    const r = await httpJson(port, "GET", `/sessions/${encodeURIComponent(id)}`);
    if (r.status === 200) { listed = r.json; break; }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(listed, "session_start registration never reached the real bridge");
  assert.strictEqual(listed.id, id, "registered under the pane id");
  assert.strictEqual(listed.sessionFile, sessionFile, "sessionFile flows to the registration");
  assert.strictEqual(listed.shared, false, "a fresh session_start registers shared:false");
  // display name: no real tmux pane -> the tmux lookup fails and the name
  // falls back to the session-file basename.
  assert.strictEqual(listed.name, path.basename(sessionFile), "display name falls back to session basename without a real pane");

  // ---- a command round-trips through the real bridge too (/mirror-start) ----
  // ensureBridge sees the (already-up) bridge via /healthz, then POST+PATCH
  // the shared flag — observable as shared:true on the seam.
  await fake.invoke("mirror-start", "", makeContext({ cwd: process.cwd(), sessionFile }));
  let sharedNow = null;
  const t1 = Date.now();
  while (Date.now() - t1 < 5000) {
    const r = await httpJson(port, "GET", `/sessions/${encodeURIComponent(id)}`);
    if (r.status === 200) { sharedNow = r.json.shared; break; }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.strictEqual(sharedNow, true, "/mirror-start flips shared:true on the real bridge");

  // ---- teardown -----------------------------------------------------------
  // session_shutdown(quit) clears the keep-alive interval (so the test process
  // does not linger) and schedules the deregister.
  await fake.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, makeContext({ cwd: process.cwd(), sessionFile }));
  bridge.kill("SIGTERM");
  await new Promise((r) => bridge.on("exit", r));
  for (const f of [tokenFile, sessionFile]) try { fs.rmSync(f, { force: true }); } catch {}
  try { fs.rmSync(throwHome, { recursive: true, force: true }); } catch {}
  delete process.env.MIRROR_PORT;
  delete process.env.TMUX;
  delete process.env.TMUX_PANE;

  console.log("[extension] ok — session_start in tmux env -> registration on the real bridge seam");
  console.log("[extension] ok — /mirror-start flips shared:true through the real bridge");
}

main().catch((e) => {
  console.error("[extension] FAIL");
  console.error(String(e && e.stack ? e.stack : e));
  process.exit(1);
});
