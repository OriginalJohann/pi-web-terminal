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
import { pathToFileURL } from "node:url";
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

async function waitFor(fn, ms, what) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout: ${what}`);
}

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

  // ---- web vii ticket 03: the mirror_offer tool — the agent hands a file to
  // its mirror. The REAL factory registers the tool at load (every session —
  // the fake-pi fixture records it, like the commands); the test drives
  // execute() with the RECORDED context (its cwd IS the session cwd; the
  // pane env + registration above make it a live, shared pane) and observes
  // the offer at the REAL bridge seam (offer-list + file GET with the
  // token the extension never knows).
  {
    const offerDir = fs.mkdtempSync(path.join(os.tmpdir(), "exttest-offer-"));
    const toOffer = path.join(offerDir, "HANDOFF.txt");
    fs.writeFileSync(toOffer, "handoff bytes from the agent");
    const offerSub = path.join(offerDir, "adir");
    fs.mkdirSync(offerSub);
    const offerFake = createFakePi();
    await factory(offerFake.pi);
    // Registration: name + description + prompt snippet present in the
    // session's tool surface (the snippet is the system-prompt "when to
    // use it" the ticket pins).
    const offerTool = offerFake.tools().find((t) => t.name === "mirror_offer");
    assert(offerTool, "real factory registers the mirror_offer tool (agent side of file offers)");
    assert(typeof offerTool.description === "string" && offerTool.description.length > 0,
      "tool carries the LLM-facing description");
    assert(typeof offerTool.promptSnippet === "string" && offerTool.promptSnippet.length > 0,
      "tool carries the system-prompt snippet (when to use it)");
    // parameters: a typebox object schema with a string `path`.
    const props = offerTool.parameters && offerTool.parameters.properties;
    assert(props && props.path && props.path.type === "string",
      "tool parameters are a string schema for `path`");
    const offerCtx = makeContext({ cwd: offerDir, sessionFile });
    const offerText = (r) => (r && r.content ? r.content.map((c) => c.text || "").join("") : "");
    // Local file refusals, with the REAL bridge up (the gate already passed):
    // each gets its OWN error, and none of them is the gate text.
    const dirRes = await offerFake.invokeTool("mirror_offer", { path: offerSub }, offerCtx);
    assert.strictEqual(dirRes.isError, true, "directory offer is an error");
    assert(/not a regular file/i.test(offerText(dirRes)),
      "directory refusal is its own error (the agent zips and offers the archive)");
    assert(!/bridge not running/i.test(offerText(dirRes)), "directory refusal is not the bridge-down refusal");
    const missingRes = await offerFake.invokeTool("mirror_offer", { path: "nope.txt" }, offerCtx);
    assert.strictEqual(missingRes.isError, true, "missing path is an error");
    assert(/not found|no such file/i.test(offerText(missingRes)), "missing path is the not-found error");
    assert(!/bridge not running/i.test(offerText(missingRes)), "missing-path refusal is not the bridge-down refusal");
    assert(!/pane not shared/i.test(offerText(missingRes)), "missing-path refusal is not the not-shared refusal");
    // Relative + @-prefixed paths resolve against the session cwd (some
    // models prefix tool paths with @): the canonical path the tool sends
    // is the file's real path.
    const relRes = await offerFake.invokeTool("mirror_offer", { path: "@./HANDOFF.txt" }, offerCtx);
    assert(!relRes.isError, "leading @ is stripped and relative paths resolve against the session cwd");
    // Success: the offer lands on the REAL bridge (offer-list row for THIS
    // session) and the result carries the download address + a
    // confirmation line.
    assert.strictEqual(relRes.details && typeof relRes.details.id === "string", true,
      "success result details carry the offer id");
    const dl = await waitFor(async () => {
      const l = await httpJson(port, "GET", `/offers?token=${token}`);
      const row = l.json && Array.isArray(l.json.offers) && l.json.offers.find((o) => o.session === id);
      return row || null;
    }, 5000, "offer row in the bridge offer-list for this session");
    assert.strictEqual(dl.id, relRes.details.id, "the bridge row is the offer the tool made");
    assert.strictEqual(dl.name, "HANDOFF.txt", "row carries the display name");
    const url = offerText(relRes).match(/https?:\/\/[^\s]+\/offers\/[^\s]+/);
    assert(url, "result text carries the download address");
    assert.strictEqual(new URL(url[0]).pathname, `/offers/${relRes.details.id}`, "download address targets the offer id");
    const bytes = await fetch(`http://127.0.0.1:${port}/offers/${relRes.details.id}?token=${token}`);
    assert.strictEqual(await bytes.text(), "handoff bytes from the agent",
      "the download address serves the offered bytes (bridge seam)");
    assert(/phone|sheet/i.test(offerText(relRes)), "result carries a short confirmation line (where it appears)");
    // Re-offer: replace (latest bytes win, same id, no duplicate row).
    fs.writeFileSync(toOffer, "handoff bytes v2 (fresh)");
    const reRes = await offerFake.invokeTool("mirror_offer", { path: toOffer }, offerCtx);
    assert(!reRes.isError && reRes.details.id === relRes.details.id,
      "re-offer replaces (same id — the phone serves the latest bytes, never a stale duplicate row)");
    const bytes2 = await fetch(`http://127.0.0.1:${port}/offers/${relRes.details.id}?token=${token}`);
    assert.strictEqual(await bytes2.text(), "handoff bytes v2 (fresh)", "re-offer serves the fresh bytes");
    const listCount = (await httpJson(port, "GET", `/offers?token=${token}`)).json.offers.length;
    assert.strictEqual(listCount, 1, "no duplicate row (this session's offers are the replace, not a second row)");
    // Gating: pane registered but NOT shared -> the "pane not shared"
    // refusal, distinct from the bridge-down refusal and from the local
    // errors. (Unshared pane's offers are invisible by construction — the
    // phone only sees shared streams — so the tool offers no value there.)
    const unshareRes = await httpJson(port, "PATCH", `/sessions/${encodeURIComponent(id)}`, { shared: false });
    assert.strictEqual(unshareRes.status, 200, "unshare for the gate test");
    const unsharedRes = await offerFake.invokeTool("mirror_offer", { path: toOffer }, offerCtx);
    assert.strictEqual(unsharedRes.isError, true, "offer from a registered-but-not-shared pane is refused");
    assert(/not shared/i.test(offerText(unsharedRes)), "the refusal says the pane is not shared");
    assert(!/bridge not running/i.test(offerText(unsharedRes)),
      "not-shared refusal is distinguishable from bridge-not-running");
    // The two refusals must be relayable: name the fix (share it, or start
    // the bridge respectively).
    assert(/mirror.start/i.test(offerText(unsharedRes)), "not-shared refusal names /mirror-start");
    // Share again for the rest of the file (shared:true is the pane's
    // remembered state after this test's /mirror-start).
    await httpJson(port, "PATCH", `/sessions/${encodeURIComponent(id)}`, { shared: true });
    // Over-cap: decided LOCALLY (the cap named, sparse file — no 100 MiB
    // allocation), no bridge round-trip for what the tool can decide itself.
    // The tool pre-checks the SAME value the bridge enforces (single source
    // of truth) for the fast, agent-facing error.
    const capFile = path.join(offerDir, "cap.bin");
    {
      const h = fs.openSync(capFile, "w");
      fs.ftruncateSync(h, 101 * 1024 * 1024); // sparse: apparent size only
      fs.closeSync(h);
    }
    const capRes = await offerFake.invokeTool("mirror_offer", { path: capFile }, offerCtx);
    assert.strictEqual(capRes.isError, true, "over-cap file is refused");
    assert(/100\s*MiB/.test(offerText(capRes)), "over-cap error names the cap");
    assert(!/bridge not running/i.test(offerText(capRes)), "over-cap is a local refusal (no bridge round-trip needed)");
    fs.rmSync(offerDir, { recursive: true, force: true });
    console.log("[extension] ok — mirror_offer: local refusals + success + replace on the real bridge seam");
  }

  // ---- web vii ticket 03: the gate refusals — bridge not running vs pane
  // not shared. The tool reads the port at index.ts import, so a fresh
  // process is the only honest way to point it at a dead port: child
  // imports the REAL factory (fake tmux env, MIRROR_PORT at an unused
  // port), loads it, and drives mirror_offer. The refusal must be
  // distinguishable from "pane not shared" (and both from the local
  // errors). Child prints the result; the parent asserts.
  {
    const deadPort = await freePort();
    const offerDir = fs.mkdtempSync(path.join(os.tmpdir(), "exttest-offer2-"));
    const someFile = path.join(offerDir, "x.txt");
    fs.writeFileSync(someFile, "x");
    const someDir = path.join(offerDir, "adir");
    fs.mkdirSync(someDir);
    const childScript = path.join(offerDir, "gate.mjs");
    fs.writeFileSync(childScript, [
      `const { default: factory } = await import(${JSON.stringify(path.join(HERE, "..", "index.ts"))});`,
      `const { createFakePi, makeContext } = await import(${JSON.stringify(path.join(HERE, "fake-pi.mts"))});`,
      `const fake = createFakePi();`,
      `await factory(fake.pi);`,
      `const ctx = makeContext({ cwd: process.cwd() });`,
      `const r = await fake.invokeTool("mirror_offer", { path: process.env.OFFER_PATH }, ctx);`,
      `// ticket order: with the bridge DOWN, even a DIRECTORY (a local-file case)`,
      `// gets the bridge-down refusal — the gate is checked before the file.`,
      `const r2 = await fake.invokeTool("mirror_offer", { path: process.env.OFFER_DIR2 }, ctx);`,
      `process.stdout.write(JSON.stringify({ isError: r.isError, text: r.content.map((c) => c.text || "").join(""), dirIsError: r2.isError, dirText: r2.content.map((c) => c.text || "").join("") }));`,
      `process.exit(0);`,
    ].join("\n"));
    const gate = spawnSync(process.execPath, [childScript], {
      env: {
        ...process.env,
        MIRROR_PORT: String(deadPort), // dead: nothing listens there
        OFFER_PATH: someFile,
        OFFER_DIR2: someDir,
      },
      encoding: "utf8",
      timeout: 30000,
    });
    assert.strictEqual(gate.status, 0, `gate child failed: ${gate.stderr}`);
    const out = JSON.parse(gate.stdout);
    assert.strictEqual(out.isError, true, "bridge-down offer is an error");
    assert(/bridge not running/i.test(out.text), "bridge-down refusal says the bridge is not running");
    assert(!/not shared/i.test(out.text), "bridge-down refusal is distinguishable from pane-not-shared");
    // ticket order: the gate (bridge down) is checked BEFORE the file checks —
    // a directory with a dead bridge is "bridge not running", not "not a
    // regular file".
    assert.strictEqual(out.dirIsError, true, "bridge-down directory offer is an error");
    assert(/bridge not running/i.test(out.dirText), "bridge-down beats the local file checks (ticket order: gate first)");
    assert(!/not a regular file/i.test(out.dirText), "no local-file text while the bridge is down");
    fs.rmSync(offerDir, { recursive: true, force: true });
    console.log("[extension] ok — mirror_offer: bridge-not-running refusal (distinct from pane-not-shared)");
  }

  // ---- web vii ticket 03: the cap env flow — the user-config maxOfferMb
  // reaches the bridge CHILD as MIRROR_MAX_OFFER_MB (same pattern as
  // MIRROR_HISTORY_LIMIT), and the REAL bridge enforces it at offer time
  // (the bridge is the single source of truth; the tool's local pre-check
  // uses the same value). Child: throwaway user config with maxOfferMb: 1,
  // REAL factory (fake tmux env, throwaway state dirs), /mirror-start spawns
  // the REAL bridge child, then an over-cap file (2 MiB > 1) is POSTed
  // straight to the bridge from the child's OWN loopback — bypassing the
  // tool's local pre-check — so the BRIDGE's 413 is what the test observes.
  // Child prints the result; the parent asserts.
  {
    const capCfg = fs.mkdtempSync(path.join(os.tmpdir(), "exttest-cap-cfg-"));
    const capCfgFile = path.join(capCfg, "mirror.json");
    fs.writeFileSync(capCfgFile, JSON.stringify({ historyLimit: 20000, logging: true, maxOfferMb: 1 }));
    const capState = fs.mkdtempSync(path.join(os.tmpdir(), "exttest-cap-state-"));
    const capWork = fs.mkdtempSync(path.join(os.tmpdir(), "exttest-cap-work-"));
    const capFile = path.join(capWork, "big.bin");
    {
      const h = fs.openSync(capFile, "w");
      fs.ftruncateSync(h, 2 * 1024 * 1024); // 2 MiB sparse: apparent size only
      fs.closeSync(h);
    }
    const capPort = await freePort();
    const capChildScript = path.join(capWork, "cap.mjs");
    fs.writeFileSync(capChildScript, [
      `const { default: factory } = await import(${JSON.stringify(pathToFileURL(path.join(HERE, "..", "index.ts")).toString())});`,
      `const { createFakePi, makeContext } = await import(${JSON.stringify(pathToFileURL(path.join(HERE, "fake-pi.mts")).toString())});`,
      `const fake = createFakePi();`,
      `await factory(fake.pi);`,
      `const ctx = makeContext({ cwd: process.env.OFFER_DIR });`,
      `// The REAL /mirror-start: ensureBridge spawns the REAL bridge child with`,
      `// the env computed from the throwaway user config (MIRROR_MAX_OFFER_MB).`,
      `await fake.invoke("mirror-start", "", ctx);`,
      `const port = Number(process.env.MIRROR_PORT);`,
      `let up = false;`,
      `for (let i = 0; i < 50 && !up; i++) {`,
      `  await new Promise((r) => setTimeout(r, 100));`,
      `  up = (await fetch(\`http://127.0.0.1:\${port}/healthz\`).catch(() => null))?.ok === true;`,
      `}`,
      `if (!up) { process.stdout.write(JSON.stringify({ up: false })); process.exit(0); }`,
      `// Bypass the tool's local pre-check: POST straight to the bridge from`,
      `// this loopback — the BRIDGE's own enforcement is what is observed.`,
      `const r = await fetch(\`http://127.0.0.1:\${port}/offers\`, {`,
      `  method: "POST",`,
      `  headers: { "content-type": "application/json" },`,
      `  body: JSON.stringify({ session: \`pi:\${process.env.TMUX_PANE}\`, path: process.env.OFFER_PATH, name: "big.bin" }),`,
      `});`,
      `const body = await r.json().catch(() => ({}));`,
      `process.stdout.write(JSON.stringify({ up: true, status: r.status, json: body }));`,
      `process.exit(0);`,
    ].join("\n"));
    const cap = spawnSync(process.execPath, [capChildScript], {
      env: {
        ...process.env,
        MIRROR_PORT: String(capPort),
        MIRROR_STATE_DIR: capState,
        MIRROR_CONFIG_FILE: capCfgFile,
        OFFER_DIR: capWork,
        OFFER_PATH: capFile,
      },
      encoding: "utf8",
      timeout: 60000,
    });
    assert.strictEqual(cap.status, 0, `cap child failed: ${cap.stderr}`);
    const capOut = JSON.parse(cap.stdout);
    assert.strictEqual(capOut.up, true, "cap bridge came up (real /mirror-start)");
    assert.strictEqual(capOut.status, 413, "the REAL bridge refuses the over-cap file");
    assert(/1\s*MiB/.test(JSON.stringify(capOut.json)), "the bridge's 413 names the 1 MiB cap from the user config");
    // teardown: kill the spawned (detached) bridge child
    try {
      const pidFile = path.join(capState, "bridge.pid");
      if (fs.existsSync(pidFile)) process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGTERM");
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
    fs.rmSync(capCfg, { recursive: true, force: true });
    fs.rmSync(capState, { recursive: true, force: true });
    fs.rmSync(capWork, { recursive: true, force: true });
    console.log("[extension] ok — maxOfferMb env flow: config value reaches the bridge child and the real bridge enforces it");
  }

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
