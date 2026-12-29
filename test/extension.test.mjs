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

import { spawn, spawnSync } from "node:child_process";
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
  // Manifest state isolation (clobber regression): the extension writes the
  // command manifest into the BRIDGE STATE DIR — in production the
  // user-state dir's runtime/ (~/.pi/mirror/runtime, next to the token and
  // mirror.json: a reinstall can never orphan it, see the migration block
  // below). Seam: MIRROR_STATE_DIR, the SAME override the bridge's manifest
  // reader uses (bridge/commands.mjs). Set before the bridge spawn (the
  // child inherits it, so extension and bridge view ONE state dir) and before
  // the factory import, so this test's fake session_start writes the
  // manifest into a throwaway dir and never into live state (pre-fix, the
  // write went into the install-dir .runtime: the web UI then served this
  // test's two fake skills instead of the live session's, until the next
  // session_start). Pre/post bytes of the live files prove it stays put.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "exttest-state-"));
  process.env.MIRROR_STATE_DIR = stateDir;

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
  // The live-state snapshots (or absence) — the clobber regression reads them
  // back after the session_start blocks: the user-state manifest (what a
  // production bridge reads) and the install-dir .runtime (the pre-fix
  // location — must stay byte-identical too: nothing writes there anymore).
  const liveStateFiles = [
    path.join(os.homedir(), ".pi", "mirror", "runtime", "commands.json"),
    path.join(".runtime", "commands.json"),
  ];
  const liveStateBefore = liveStateFiles.map((f) =>
    fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);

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
  // The manifest file: BRIDGE_STATE_DIR/commands.json — $MIRROR_STATE_DIR under
  // this seam (the extension honors the same override the bridge's reader
  // does), ~/.pi/mirror/runtime/ in production.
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

    const manifestFile = path.join(stateDir, "commands.json");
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

  // ---- clobber regression: the LIVE manifest survives this test -----------
  // Both session_starts above fired the real writeManifest. With the state
  // dir honored, both live files (user-state manifest + the old install-dir
  // .runtime) must be exactly what they were before (or still absent): this
  // test may never write them.
  const liveStateAfter = liveStateFiles.map((f) =>
    fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);
  assert.deepStrictEqual(liveStateAfter, liveStateBefore,
    "extension test wrote live manifest state (MIRROR_STATE_DIR seam not honored)");

  // ---- install-location regression: state follows the USER, not the ----
  // install. BRIDGE_STATE_DIR is the user-state dir (~/.pi/mirror/runtime —
  // next to the token + mirror.json), so a reinstall or an install-location
  // change (local checkout -> git install: the user's real incident, where
  // the live session wrote its manifest to the NEW install's .runtime while
  // the running bridge kept reading the OLD one) can never orphan state.
  // First load migrates the last manifest from an old location (<install>/
  // .runtime, then ~/.pi/mirror/commands.json — the old standalone-bridge
  // fallback) into the new file; the new file's existence is the marker.
  // Driven in a child process with a throwaway HOME and MIRROR_STATE_DIR
  // UNSET (this process already imported the factory with the seam set, so
  // only a fresh process re-runs the module-scope migration).
  {
    // The fake install dir: a copy of the extension entry + its module
    // graph (index.ts, bridge/, lib/, mirror.json — the shipped files). The
    // child imports THIS copy, so candidate (a) <install>/.runtime is the
    // fake install's own .runtime — controllable, and exactly the shape of
    // the user's incident (two install dirs, each with its own .runtime).
    const migHome = fs.mkdtempSync(path.join(os.tmpdir(), "exttest-mig-home-"));
    const fakeInstall = path.join(migHome, "install");
    for (const rel of ["index.ts", "bridge", "lib", "mirror.json"])
      fs.cpSync(path.join(HERE, "..", rel), path.join(fakeInstall, rel), { recursive: true });
    // The fake install's .runtime: the manifest the OLD install wrote (the
    // user's incident: the running bridge reads this one).
    const oldA = path.join(fakeInstall, ".runtime", "commands.json");
    const sentinel = JSON.stringify({
      commands: [{ name: "mig-sentinel", description: "migrated", argumentHint: "" }],
    }, null, 2) + "\n";
    fs.mkdirSync(path.dirname(oldA), { recursive: true });
    fs.writeFileSync(oldA, sentinel, { mode: 0o600 });
    // Old location (b): the old standalone-bridge fallback in the user-state
    // dir — only wins when (a) is absent (newest first).
    const migOldFallback = path.join(migHome, ".pi", "mirror", "commands.json");
    fs.mkdirSync(path.dirname(migOldFallback), { recursive: true });
    const sentinelB = sentinel.replace("mig-sentinel", "mig-sentinel-b");
    fs.writeFileSync(migOldFallback, sentinelB, { mode: 0o600 });
    const migNew = path.join(migHome, ".pi", "mirror", "runtime", "commands.json");

    // Child script: import the REAL extension entry from the FAKE install
    // (the migration runs at module scope — the same place the factory
    // import does it in a live pi load; the factory itself is NOT called).
    // Then delete both old locations so the new file's content can only have
    // come from the migration, and echo its bytes.
    const migScript = path.join(migHome, "mig.mjs");
    fs.writeFileSync(migScript, [
      `const fs = await import("node:fs");`,
      `await import(${JSON.stringify(fakeInstall + "/index.ts")});`,
      `fs.rmSync(process.env.MIG_OLD_A, { force: true });`,
      `fs.rmSync(process.env.MIG_OLD_B, { force: true });`,
      `const dest = process.env.MIG_NEW_FILE;`,
      `if (process.argv[2] === "junk")`,
      `  fs.writeFileSync(dest, "JUNK (marker: no re-migration)\\n");`,
      `process.stdout.write(fs.readFileSync(dest, "utf8"));`,
      `process.exit(0);`,
    ].join("\n"));
    const runMig = (marker) => spawnSync(process.execPath, [migScript, ...(marker ? [marker] : [])], {
        env: {
          PATH: process.env.PATH,
          HOME: migHome, // MIRROR_DIR = <throwaway>/... — never the real ~/.pi/mirror
          MIG_OLD_A: oldA,
          MIG_OLD_B: migOldFallback,
          MIG_NEW_FILE: migNew,
          MIRROR_CONFIG_FILE: path.join(migHome, "cfg.json"), // config seeding stays in the temp home
        },
        encoding: "utf8",
        timeout: 30000,
      });

    // Run 1: no MIRROR_STATE_DIR, new file absent, BOTH old locations
    // present -> the install-side (a) wins (newest first), bytes intact.
    const r1 = runMig("");
    assert.strictEqual(r1.status, 0, `migration child failed: ${r1.stderr}`);
    assert.strictEqual(r1.stdout, sentinel,
      "first load migrated the <install>/.runtime manifest into ~/.pi/mirror/runtime/ (bytes intact)");

    // Marker: new file present -> a second load (even with junk in it) must
    // NOT re-migrate over it. (b) is present on purpose: a broken marker
    // (migration runs again) would overwrite the JUNK with sentinelB and the
    // assert below would catch it.
    fs.writeFileSync(migOldFallback, sentinelB, { mode: 0o600 });
    fs.writeFileSync(migNew, "JUNK (marker: no re-migration)\n");
    const r2 = runMig("junk");
    assert.strictEqual(r2.status, 0, `marker child failed: ${r2.stderr}`);
    assert.strictEqual(r2.stdout, "JUNK (marker: no re-migration)\n",
      "migration is one-shot: the new file's existence is the marker");

    // Fallback (b): with (a) gone (a wiped install dir — the user's incident
    // after the reinstall), the user-state fallback is the migration source.
    // (The child script deletes both old locations after copying, so reset
    // the scene: new file absent, only (b) present.)
    fs.rmSync(migNew, { force: true });
    fs.writeFileSync(migOldFallback, sentinelB, { mode: 0o600 });
    const r3 = runMig("");
    assert.strictEqual(r3.status, 0, `fallback child failed: ${r3.stderr}`);
    assert.strictEqual(r3.stdout, sentinelB,
      "with <install>/.runtime gone, the ~/.pi/mirror/commands.json fallback migrates");

    try { fs.rmSync(migHome, { recursive: true, force: true }); } catch {}
  }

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
