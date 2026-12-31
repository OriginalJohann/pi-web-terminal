// Web UI test (ticket 09, Web I): the phone-side page verified against the
// test bridge — the browser is a second CLIENT of the existing loopback
// HTTP/WS seam, never a third wire implementation.
//
// Two execution modes, one test file, one run path (npm test):
//   1. BROWSER (preferred): a real headless Chromium driven through the
//      page — login (wrong/correct password), localStorage token, session
//      switcher, live pane (screen frame into the rendered terminal),
//      size frame applied, stored-token re-login, rejected-token → login,
//      ticket 11 (Web III): slash-command autocomplete — slash token shows
//      the dropdown of matching commands (name + description + argument
//      hint), the rows exactly the live bridge /api/commands list filtered
//      (manifest + seeded template + built-ins, never a fixture),
//      tap/Tab completion fills the composer (trailing space only for
//      optional-arg hints), the completed form submits verbatim (byte-exact
//      pane-side), dropdown closes on send and on outside tap (which keeps
//      the composer text), inside-composer typing re-opens it.
//      Playwright is NOT a package dependency: it is resolved at runtime
//      from (a) MIRROR_WEBUI_PLAYWRIGHT env override, (b) the package's
//      own node_modules (if installed there), (c) pi's global install
//      (~/.pi/agent/npm/node_modules — the pi-playwright extension's
//      location; its browser already lives in ~/.cache/ms-playwright).
//      A resolvable install whose browser is not executable is
//      "unavailable" too (launch would fail opaquely) — HTTP mode.
//      Deterministic opt-out: MIRROR_WEBUI_NO_BROWSER=1 forces HTTP mode even
//      when a Playwright is resolvable — the dev box, whose resolvable
//      headless-Chromium path it cannot survive (the driver OOMs it);
//      browser mode is CI's check (CI never sets the var).
//   2. HTTP-level (fallback when playwright is unavailable): the SAME
//      page↔bridge endpoints the page's own scripts call, with the token
//      the page would use (the /auth token from the throwaway token
//      file): served login form, wrong password rejected, correct password
//      → token, stored-token re-login, GET /sessions REST listing, WS
//      /stream — token accepted, live screen frame, 100-row size frame,
//      and the marker typed into the tmux pane arrives in a frame;
//      ticket 11 (Web III) at HTTP level: the dropdown's list source (the
//      same seeded manifest + template + built-ins the page would render,
//      via the page's own /api/commands) and the served page's dropdown
//      wiring (#cmds element, ./commands.js helpers import, /api/commands
//      fetch — the DOM behaviour itself is browser-mode only).
// Both modes drive the same real tmux `cat` pane (phone-shaped 50x100)
// registered shared against the same test bridge instance.
//
// Dev-only: lives in the repo-root test/ dir (outside the package files boundary),
// so npm pack / pi install never ship it. Run: npm test.
// Exit: 0 = pass, 1 = fail, 2 = environment (no tmux).

import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import assert from "node:assert";
import { fileURLToPath } from "node:url";
// The dropdown's expected rows use the SAME pure match rule the served page
// imports (web/commands.js:matchCommands) — the test never re-implements the
// rule, so a rule regression (e.g. back to prefix) fails the round trip,
// not just the unit tests. Unit-tested in test/bridge.test.mjs.
import { matchCommands } from "../bridge/web/commands.js";
import { createRequire } from "node:module";

const requirePkgRoot = createRequire(new URL("../index.ts", import.meta.url));
const requireHome = createRequire(import.meta.url);
const { WebSocket } = requirePkgRoot("ws"); // the package's declared runtime dep

// Playwright is resolved, never installed: env override → package node_modules
// (if the developer installed it there) → pi's global install. All candidates
// are probes, the first that loads wins; none available → HTTP mode.
function loadPlaywright() {
  // Deterministic opt-out: MIRROR_WEBUI_NO_BROWSER=1 forces HTTP mode even
  // when a Playwright is resolvable. The dev box is exactly this case — it
  // has a resolvable Playwright (the pi-playwright extension's global install,
  // and/or a stray package-local copy) whose headless-Chromium path it cannot
  // survive (the driver OOMs it); browser mode is CI's check, not the dev
  // box's. CI never sets the var, so it always runs browser mode there.
  if (process.env.MIRROR_WEBUI_NO_BROWSER) {
    console.error("[test] MIRROR_WEBUI_NO_BROWSER set — running in HTTP mode (browser mode is CI's check)");
    return null;
  }
  const tried = [];
  const tries = [];
  if (process.env.MIRROR_WEBUI_PLAYWRIGHT)
    tries.push(() => require(process.env.MIRROR_WEBUI_PLAYWRIGHT));
  tries.push(() => requirePkgRoot("playwright"));
  tries.push(() => requireHome(path.join(os.homedir(), ".pi", "agent", "npm", "node_modules", "playwright")));
  for (const t of tries) {
    try {
      const pw = t();
      if (!pw || typeof pw.chromium?.launch !== "function") continue;
      // resolvable but the browser is not installed (npx playwright install
      // was never run) is "unavailable" too — launch would fail opaquely
      const exe = pw.chromium.executablePath();
      if (!exe || !fs.existsSync(exe)) { tried.push(`browser missing: ${exe}`); continue; }
      return pw;
    } catch (e) {
      tried.push(e.code || e.message);
    }
  }
  console.error(`[test] playwright unavailable (${tried.join("; ")}) — running in HTTP mode`);
  return null;
}

const execFileP = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = path.join(HERE, "..", "bridge");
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
// Ticket 11: the expected dropdown rows come from the live bridge list
// (the test client's own GET /api/commands — the same endpoint the page
// fetches), filtered with the documented match rule — the SAME imported
// matchCommands the served page uses (case-insensitive containment on the
// name, capped at 8, list order; test/bridge.test.mjs unit-tests it). The
// expected values are data from the bridge, never a test-side constant.
const expectedMatchRows = (list, query) => matchCommands(list, query);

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

    // ---- ticket 11: slash-command autocomplete dropdown, served from the
    // bridge's REAL command list. The list source is seeded on disk before
    // the bridge started (extension manifest in the exact shape
    // index.ts:writeManifest writes + one pi 1.6.0 prompt template), so
    // /api/commands answers built-ins + template + manifest. The page
    // fetches that endpoint once after login; the test client fetches the
    // same endpoint, and every expected value below (dropdown rows,
    // completions) derives from that live list — never a test-side constant.

    console.error("[t11] list source");
    // The endpoint the page itself fetches: the test client GETs the same
    // /api/commands with the page's token — the seeded manifest command,
    // the seeded template command, and the bridge's built-ins are all in
    // the served list (the list is the bridge's, not a page fixture). Every
    // expected value below derives from this live list.
    const liveApi = await httpJson(port, "GET", `/api/commands?token=${token}`);
    assert.strictEqual(liveApi.status, 200, "dropdown source: /api/commands serves the list");
    const liveList = liveApi.json.commands;
    assert(Array.isArray(liveList) && liveList.length > 0, "bridge serves a command list");
    const seededExt = liveList.find((c) => c.name === "webext-opt");
    assert(seededExt && seededExt.argumentHint === "[target]",
      "list source: the seeded extension manifest command is served with its argument hint");
    const seededTpl = liveList.find((c) => c.name === "tplgreet");
    assert(seededTpl && seededTpl.description === "Seeded template greet" && seededTpl.argumentHint === "[who]",
      "list source: the seeded prompt template is served with frontmatter metadata");
    assert(liveList.some((c) => c.name === "model"), "list source: the bridge's built-ins are in the list");

    console.error("[t11] dropdown rows");
    // slash token -> dropdown of matching commands: the query is a
    // distinctive 2-char fragment so the assertion is a match, not the
    // whole list. The expected rows are the live bridge list filtered with
    // the documented match rule (web/commands.js:matchCommands semantics —
    // case-insensitive containment, capped at 8, list order; unit-tested in
    // test/bridge.test.mjs), and the rendered rows are asserted against
    // them row for row: each row shows the command name, its description
    // and its argument hint. The seed is shaped so containment and prefix
    // yield DIFFERENT rows: the middle-name row matches only under
    // containment (a regression to prefix fails here, not just in the
    // unit tests).
    {
      const tok = "/we";
      const expected = expectedMatchRows(liveList, tok).map((c) => ({
        name: c.name, desc: c.description || "", hint: c.argumentHint || null,
      }));
      assert(expected.length > 0, "containment query matches at least one command");
      assert(expected.every((r) => r.name.toLowerCase().includes("we")),
        "the match is containment on the name");
      const midNameRow = expected.find((r) => !r.name.toLowerCase().startsWith("we"));
      assert(midNameRow,
        "seed divergence: at least one row matches only by containment (not prefix)");
      await page.fill("#composer", tok);
      await page.waitForFunction(
        () => document.getElementById("cmds").classList.contains("hidden") === false,
        undefined,
        { timeout: 5000 },
      );
      const domRows = await page.$$eval("#cmds li",
        (lis) => lis.map((li) => ({
          name: li.querySelector(".nm")?.textContent || "",
          desc: li.querySelector(".ds")?.textContent || "",
          hint: li.querySelector(".hint")?.textContent || null,
        })),
      );
      assert.deepStrictEqual(domRows.map((r) => r.name).map((n) => n.replace(/^\//, "")),
        expected.map((r) => r.name),
        "dropdown lists exactly the matching commands");
      domRows.forEach((r, i) => {
        assert.strictEqual(r.desc, expected[i].desc, `row ${expected[i].name}: description shown`);
        assert.strictEqual(r.hint, expected[i].hint, `row ${expected[i].name}: argument hint shown`);
      });
      // no-match query hides the dropdown again (the list is a filter, not
      // a static overlay)
      await page.fill("#composer", "/zzz-no-such-command");
      await page.waitForSelector("#cmds.hidden", { state: "attached", timeout: 5000 });
    }

    console.error("[t11] dropdown placement");
    // SEAM CONTRACT (not an accident): with the dropdown open, its bottom
    // edge sits EXACTLY on the composer's (the #composer textarea's) top
    // edge — no terminal, no gap between list and field — and the field is
    // ALWAYS fully visible (the list floats over the terminal pane only).
    // The seam is asserted exactly (±1px rounding) at the composer's
    // minimum height AND after it has grown to the 120px cap (the field's
    // rising top edge must be tracked), AND after a viewport change
    // (rotation/keyboard resizes the page; the window resize re-anchor
    // must keep the seam flush), plus a list-height sanity check (the open
    // list stays within its 180px cap).
    {
      const seamFlush = (m) => Math.abs(m.compTop - m.listBottom) <= 1;
      const seamAssert = (label, m) => {
        assert(m.compTop >= m.listBottom,
          `placement: ${label} — the field is fully below the open list (no cover)`);
        assert(seamFlush(m),
          `placement: ${label} — the seam is flush (list bottom == composer top, ±1px)`);
      };
      const rects = () => {
        const cmds = document.getElementById("cmds").getBoundingClientRect();
        const comp = document.getElementById("composer").getBoundingClientRect();
        return { listBottom: cmds.bottom, compTop: comp.top, listHeight: cmds.height };
      };
      // at the composer's minimum height: a fresh matching token
      await page.fill("#composer", "/we");
      await page.waitForFunction(
        () => !document.getElementById("cmds").classList.contains("hidden"),
        undefined, { timeout: 5000 },
      );
      let m = await page.evaluate(rects);
      seamAssert("at the composer's minimum height", m);
      assert(m.listHeight <= 180 + 1,
        "placement: the open list stays within its 180px cap");
      // grown to the cap: a multi-line draft keeps the first token matching,
      // so the list stays open and must track the field's rising top edge —
      // this is exactly the case the static-offset bug re-covered
      const grownDraft = "/we\n" + Array.from({ length: 5 }, (_, i) => `pad line ${i + 1}`).join("\n");
      // fill leaves the caret at the END of the draft — and the dropdown
      // deliberately closes once the cursor leaves the first token
      // (editing a later line of a draft never re-opens it). The gesture
      // this phase pins: caret INSIDE the first token, i.e. after "/we" on
      // line 1 — set it and fire the page's own input event, which
      // re-filters (and re-anchors) exactly like a keystroke would.
      await page.$eval("#composer", (el, v) => {
        el.value = v;
        el.setSelectionRange(3, 3);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }, grownDraft);
      await page.waitForFunction(
        () => !document.getElementById("cmds").classList.contains("hidden")
          && document.getElementById("composer").style.height === "120px",
        undefined, { timeout: 5000 },
      );
      m = await page.evaluate(rects);
      seamAssert("with the composer grown to its 120px cap", m);
      // viewport change: rotation/keyboard resizes the page WITHOUT an
      // input event — the window resize re-anchor must keep the seam flush
      // (the composer stays at its 120px inline height, the list follows
      // the field's new top edge). Landscape swap for the measurable change;
      // restored before the later phases so their layout is unchanged.
      await page.setViewportSize({ width: 844, height: 390 });
      m = await page.evaluate(rects);
      seamAssert("after a viewport change", m);
      await page.setViewportSize({ width: 390, height: 844 });
    }

    console.error("[t11] completion");
    // completion fills the composer: tap (the mobile-primary path) and Tab
    // (the keyboard path). The optional-arg hint ([...]) gets the trailing
    // space so the user types the arg next; the required hint (<...>) does
    // not — the arg must follow immediately.
    {
      // type the query up to the row (the "/" query caps at 8 rows, so the
      // seeded manifest commands are not in the initial dropdown)
      const fillTap = async (name, query) => {
        await page.fill("#composer", query);
        await page.waitForFunction(
          (n) => [...document.getElementById("cmds").children].some((li) => li.dataset.name === n),
          name,
          { timeout: 5000 },
        );
        await page.click(`#cmds li[data-name="${name}"]`);
        await page.waitForSelector("#cmds.hidden", { state: "attached", timeout: 5000 });
        return page.$eval("#composer", (el) => el.value);
      };
      const optVal = await fillTap("webext-opt", "/webext-o");
      const reqVal = await fillTap("webext-req", "/webext-r");
      // the byte contract, known-good literals: optional-arg hints ([...])
      // get the trailing space so the arg is typed next; required (<...>)
      // do not. (Same values the live list carries — the source above
      // already asserted that.)
      assert.strictEqual(optVal, "/webext-opt ",
        "optional-arg completion: /name + trailing space (arg typed next)");
      assert.strictEqual(reqVal, "/webext-req",
        "required-arg completion: /name, no trailing space (arg comes next)");
      // Tab completes the highlighted row too (the keyboard path)
      await page.fill("#composer", "/we");
      await page.waitForFunction(
        () => document.getElementById("cmds").classList.contains("hidden") === false,
        undefined,
        { timeout: 5000 },
      );
      await page.press("#composer", "Tab");
      await page.waitForSelector("#cmds.hidden", { state: "attached", timeout: 5000 });
      const tabVal = await page.$eval("#composer", (el) => el.value);
      assert.strictEqual(tabVal, "/webext-opt ",
        `Tab completed the highlighted row (first /we match = seeded manifest command, optional hint -> trailing space), got ${JSON.stringify(tabVal)}`);
      assert.strictEqual(await page.$eval("#composer", (el) => document.activeElement === el), true,
        "completion keeps focus in the composer (no focus move)");
    }

    console.error("[t11] send closes");
    // the fill IS what gets submitted: sending the completed optional-arg
    // form submits `/name ` verbatim — the trailing space is part of the
    // send (byte-exact pane-side oracle), and the send closes the dropdown.
    {
      const from = paneFileOffset(paneFile);
      await page.fill("#composer", "/webext-opt ");
      await page.press("#composer", "Enter");
      const want = composerSendBytes("/webext-opt ");
      await waitFor(() => paneDelta(paneFile, from).length >= want.length, 5000,
        "pane received the completed form send");
      bytesAre(paneDelta(paneFile, from), want,
        "completed completion submits verbatim (trailing space included)");
      // close on send: the submit cleared the composer, and the dropdown
      // is hidden again (the documented interaction, asserted live).
      assert.strictEqual(await page.$eval("#composer", (el) => el.value), "",
        "send clears the composer");
      await page.waitForSelector("#cmds.hidden", { state: "attached", timeout: 5000 });
    }

    console.error("[t11] outside tap");
    // close on outside tap: a pointerdown OUTSIDE the dropdown (on the
    // terminal wrap — a safe, focus-inert target) dismisses the dropdown
    // WITHOUT touching the composer (the dismiss must not eat typed text);
    // a keypress inside the composer re-filters instead (the documented
    // exception — typing must re-open the list, not be swallowed by it).
    {
      // the query stays matching through the re-open: "/w" (matches the
      // seeded webext-* commands), then "/we" after the re-open
      await page.fill("#composer", "/w");
      await page.waitForFunction(
        () => document.getElementById("cmds").classList.contains("hidden") === false,
        undefined,
        { timeout: 5000 },
      );
      await page.dispatchEvent("#term-wrap", "pointerdown", { button: 0, bubbles: true });
      await page.waitForSelector("#cmds.hidden", { state: "attached", timeout: 5000 });
      assert.strictEqual(await page.$eval("#composer", (el) => el.value), "/w",
        "outside-tap dismiss keeps the composer text");
      await page.locator("#composer").press("e");
      await page.waitForFunction(
        () => document.getElementById("cmds").classList.contains("hidden") === false,
        undefined,
        { timeout: 5000 },
      );
      assert.strictEqual(await page.$eval("#composer", (el) => el.value), "/we",
        "inside-composer typing re-filters (the dropdown re-opens)");
      await page.fill("#composer", "");
    }

    // ---- feature 02 (Web IV): the /skill: token lists the session's skills
    // in the SAME dropdown. No new client logic: the seeded manifest carries
    // a skill entry in the exact shape index.ts:writeManifest projects
    // (name `skill:<name>`, frontmatter description, the optional-arg
    // [request] hint), and the existing match/completion helpers carry it —
    // the same pane-side byte oracle as tickets 10/11.

    console.error("[web-iv] list source");
    const liveSkillApi = await httpJson(port, "GET", `/api/commands?token=${token}`);
    assert.strictEqual(liveSkillApi.status, 200, "dropdown source: /api/commands serves the list");
    const liveSkillList = liveSkillApi.json.commands;
    const seededSkill = liveSkillList.find((c) => c.name === "skill:code-review");
    assert(seededSkill && seededSkill.argumentHint === "[request]" && seededSkill.description === "Review the changes",
      "list source: the seeded skill command is served (skill:<name>, frontmatter description, [request] hint)");

    console.error("[web-iv] dropdown rows");
    // `/skill:` opens the dropdown with exactly the skill rows: name,
    // description, and argument hint rendered per row.
    {
      await page.fill("#composer", "/skill:");
      await page.waitForFunction(
        () => document.getElementById("cmds").classList.contains("hidden") === false,
        undefined,
        { timeout: 5000 },
      );
      const domRows = await page.$$eval("#cmds li",
        (lis) => lis.map((li) => ({
          name: li.querySelector(".nm")?.textContent || "",
          desc: li.querySelector(".ds")?.textContent || "",
          hint: li.querySelector(".hint")?.textContent || null,
        })),
      );
      assert.deepStrictEqual(
        domRows.map((r) => r.name).map((n) => n.replace(/^\//, "")),
        expectedMatchRows(liveSkillList, "/skill:").map((c) => c.name),
        "/skill: lists exactly the matching skill rows");
      const row = domRows.find((r) => r.name === "/skill:code-review");
      assert(row, "the skill row is rendered");
      assert.strictEqual(row.desc, "Review the changes", "skill row shows the description");
      assert.strictEqual(row.hint, "[request]", "skill row shows the argument hint");
    }

    // a plain / token shows no skill rows: the command list stays what it is
    // today (the first 8 matches are the current leading entries — the skills
    // sit past the cap, and the /skill: namespace is the only skill trigger).
    {
      const expected = expectedMatchRows(liveSkillList, "/").map((c) => c.name);
      assert(expected.length > 0 && expected.every((n) => !n.startsWith("skill:")),
        "plain / match carries no skill entries");
      await page.fill("#composer", "/");
      await page.waitForFunction(
        () => document.getElementById("cmds").classList.contains("hidden") === false,
        undefined,
        { timeout: 5000 },
      );
      const domRows = await page.$$eval("#cmds li",
        (lis) => lis.map((li) => li.dataset.name));
      assert.deepStrictEqual(domRows, expected, "plain / dropdown = the plain / matches (no skill rows)");
    }

    console.error("[web-iv] completion");
    // completing a skill fills /skill:<name> with the trailing space (the
    // optional-arg [request] hint — the free-text request follows) and keeps
    // focus in the composer; tap and Tab both complete.
    {
      await page.fill("#composer", "/skill:");
      await page.waitForFunction(
        () => [...document.getElementById("cmds").children].some((li) => li.dataset.name === "skill:code-review"),
        undefined,
        { timeout: 5000 },
      );
      await page.click('#cmds li[data-name="skill:code-review"]');
      await page.waitForSelector("#cmds.hidden", { state: "attached", timeout: 5000 });
      assert.strictEqual(await page.$eval("#composer", (el) => el.value), "/skill:code-review ",
        "skill completion: /skill:<name> + trailing space (request follows)");
      // Tab completes the highlighted row (the keyboard path)
      await page.fill("#composer", "/skill:");
      await page.waitForFunction(
        () => document.getElementById("cmds").classList.contains("hidden") === false,
        undefined,
        { timeout: 5000 },
      );
      await page.press("#composer", "Tab");
      await page.waitForSelector("#cmds.hidden", { state: "attached", timeout: 5000 });
      const tabVal = await page.$eval("#composer", (el) => el.value);
      assert.strictEqual(tabVal, "/skill:code-review ",
        `Tab completed the skill row, got ${JSON.stringify(tabVal)}`);
      assert.strictEqual(await page.$eval("#composer", (el) => document.activeElement === el), true,
        "skill completion keeps focus in the composer (no focus move)");
    }

    console.error("[web-iv] send verbatim");
    // the filled /skill:<name> form submits VERBATIM to the mirrored pane —
    // the forced skill invocation is exactly what hand-typing in the pi TUI
    // sends (byte-exact pane-side oracle), and the send closes the dropdown.
    {
      const from = paneFileOffset(paneFile);
      await page.fill("#composer", "/skill:code-review ");
      await page.press("#composer", "Enter");
      const want = composerSendBytes("/skill:code-review ");
      await waitFor(() => paneDelta(paneFile, from).length >= want.length, 5000,
        "pane received the completed skill form");
      bytesAre(paneDelta(paneFile, from), want,
        "completed skill form submits verbatim (trailing space included)");
      assert.strictEqual(await page.$eval("#composer", (el) => el.value), "",
        "send clears the composer");
    }

    // ---- Web VII ticket 05: file offers — the phone-side mail button +
    // file sheet. The page's offer state is seeded from GET /offers at
    // connect time (ONE fetch, like the session/command lists), then updated
    // only by the pushed {"type":"files"} frame (no client fetch). The mail
    // light and the sheet rows are the SAME data, filtered to the open
    // stream (currentSession). The agent-side is POST /offers (loopback,
    // extension-only) — the exact source the page consumes. No new pure
    // helper is built; the light/rows are ticket 04's offerLight/offersFor
    // over the page's list.
    {
      const offerA = path.join(os.tmpdir(), `webui-offer-a-${process.pid}.bin`);
      const bytesA = Buffer.from("OFFER-A-bytes-0123456789\nsecond-line\n");
      fs.writeFileSync(offerA, bytesA);
      const nameA = path.basename(offerA);
      const offerB = path.join(os.tmpdir(), `webui-offer-b-${process.pid}.bin`);
      const saved = path.join(os.tmpdir(), `webui-dl-${process.pid}.bin`);
      // A second shared session (a distinct id; the page has not opened it):
      // the "other stream" the offer list must filter against.
      const id2 = `${id}-alt`;
      const reg2 = await httpJson(port, "POST", "/sessions", {
        id: id2, tmuxTarget: pane, name: "web-test-alt", cwd: "/tmp",
        tmuxSocket: path.join(os.tmpdir(), "nonexistent-socket"), shared: true,
      });
      assert.strictEqual(reg2.status, 200, "t5: second shared session registers");

      // Count the page's /offers GETs from HERE (login's seed already fired
      // at page load). Live updates must come ONLY from the files frame —
      // the count must never grow after an offer is made.
      let offersFetches = 0;
      const reqCount = (req) => { if (req.url().includes("/offers?")) offersFetches++; };
      page.on("request", reqCount);

      const btnLit = () => page.evaluate(() => {
        const b = document.getElementById("files-btn");
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { cls: b.className, pe: getComputedStyle(b).pointerEvents, hit: hit === b, title: b.title };
      });
      const sheetRows = () => page.evaluate(() =>
        Array.from(document.querySelectorAll("#files-list li")).map((li) => ({
          id: li.dataset.id,
          name: li.querySelector(".f-name").textContent,
          meta: li.querySelector(".f-meta").textContent,
        })));

      // (a) grey + inert baseline: no offers yet — the button is off,
      // pointer-inert (unclickable: the hit-test misses the button), and a
      // tap opens no sheet (the empty state does not exist).
      {
        await page.waitForFunction(() =>
          document.getElementById("files-btn") !== null &&
          document.getElementById("files-btn").className.indexOf("off") !== -1);
        const off = await btnLit();
        assert(off.cls.indexOf("off") !== -1, "t5 (a): no-offer state is the off (grey) class");
        assert.strictEqual(off.pe, "none", "t5 (a): off state is pointer-inert");
        assert.strictEqual(off.hit, false, "t5 (a): off button is unclickable (hit-test misses it)");
        // A real click at the button's position lands on nothing (pointer-
        // inert): the sheet stays shut. (A synthetic .click() is ignored too,
        // because openFilesSheet re-derives and finds no offer.)
        await page.evaluate(() => document.getElementById("files-btn").dispatchEvent(new MouseEvent("click", { bubbles: true })));
        assert.strictEqual(await page.locator("#files-sheet").isVisible(), false, "t5 (a): off state opens no sheet");
      }

      // (b) live light-up: POST /offers (the agent's side) — the page's open
      // stream gets the pushed files frame; the light turns ON live, with NO
      // extra GET /offers (frame-driven, not a fetch).
      const fetchesBefore = offersFetches;
      const postA = await httpJson(port, "POST", "/offers", { session: id, path: offerA });
      assert.strictEqual(postA.status, 200, "t5 (b): agent offers a file to the open session");
      const idA = postA.json.id;
      await page.waitForFunction(() =>
        document.getElementById("files-btn").className.indexOf("lit") !== -1, { timeout: 5000 });
      const litState = await btnLit();
      assert(litState.cls.indexOf("lit") !== -1, "t5 (b): light is ON after the offer");
      assert.strictEqual(litState.pe, "auto", "t5 (b): lit state is tappable");
      assert.strictEqual(litState.hit, true, "t5 (b): lit button is tappable (hit-test hits it)");
      assert.strictEqual(offersFetches, fetchesBefore, "t5 (b): live light-up came from the frame, not a fetch");

      // (c) the sheet lists ONLY the open stream's offers: one row, with the
      // offer's name, a size, and an offered-at.
      await page.click("#files-btn"); // lit + tappable → opens the sheet
      await page.waitForSelector("#files-list li[data-id]");
      const rows1 = await sheetRows();
      assert.strictEqual(rows1.length, 1, "t5 (c): sheet has exactly the open stream's one offer");
      assert.strictEqual(rows1[0].id, idA, "t5 (c): row id is the offer id");
      assert.strictEqual(rows1[0].name, nameA, "t5 (c): row shows the offer's name");
      assert(rows1[0].meta.length > 0, "t5 (c): row shows a size + offered-at");
      assert.strictEqual(await page.locator("#files-sheet").isVisible(), true, "t5 (c): sheet is open");

      // (d) row tap → download, byte-identical (the bytes the bridge serves
      // for the offer id — the same file the agent offered).
      {
        const [dl] = await Promise.all([
          page.waitForEvent("download"),
          page.click(`#files-list li[data-id='${idA}']`),
        ]);
        await dl.saveAs(saved);
        const got = fs.readFileSync(saved);
        assert.strictEqual(dl.suggestedFilename(), nameA, "t5 (d): download is named after the offer");
        assert(got.equals(bytesA), "t5 (d): downloaded bytes are byte-identical to the offered file");
      }

      // (e) other session's offer: the frame carries the FULL list, but the
      // open stream's light/rows stay filtered — the other offer does NOT
      // appear, and the open stream's single row is unchanged.
      fs.writeFileSync(offerB, Buffer.from("OFFER-B-bytes\n"));
      const postB = await httpJson(port, "POST", "/offers", { session: id2, path: offerB });
      assert.strictEqual(postB.status, 200, "t5 (e): agent offers a file to the OTHER session");
      const idB = postB.json.id;
      await page.waitForFunction(() =>
        document.getElementById("files-btn").className.indexOf("lit") !== -1, { timeout: 5000 });
      const rows2 = await sheetRows();
      assert.strictEqual(rows2.length, 1, "t5 (e): the other session's offer is filtered out of the open stream's sheet");
      assert.strictEqual(rows2[0].id, idA, "t5 (e): the open stream's row is unchanged");

      // (f) tap a file that is GONE: the download 404s (the bridge re-stats
      // the live path), the row drops, and the light re-evaluates to off.
      fs.unlinkSync(offerA); // the live path disappears (the offer tracks it)
      await page.click(`#files-list li[data-id='${idA}']`);
      await page.waitForFunction(() =>
        document.querySelectorAll("#files-list li").length === 0, { timeout: 5000 });
      assert.strictEqual(await page.locator("#files-sheet").isVisible(), true, "t5 (f): the sheet is still open (rows re-rendered in place)");
      const offAgain = await page.waitForFunction(() => {
        const b = document.getElementById("files-btn");
        return b.className.indexOf("off") !== -1;
      }, { timeout: 5000 }).then(() => btnLit());
      assert(offAgain.cls.indexOf("off") !== -1, "t5 (f): the light re-evaluates to off (grey)");
      assert.strictEqual(offAgain.pe, "none", "t5 (f): the light is inert again (no offers for the stream)");

      // (g) session switch = a re-filter, no fetch: the other stream (id2)
      // has its own offer — switching to it shows THAT offer, with NO extra
      // GET /offers (a client-side filter of the already-received list).
      // First close the (now empty) sheet, then switch via the session sheet.
      await page.click("#files-x"); // close the empty sheet (its ✕)
      const fetchesBeforeSwitch = offersFetches;
      await page.click("#refresh"); // open the session sheet
      await page.waitForSelector(`#sheet-list li[data-id='${id2}']`);
      await page.click(`#sheet-list li[data-id='${id2}']`); // switch to id2
      const litOther = await page.waitForFunction(() => {
        const b = document.getElementById("files-btn");
        return b.className.indexOf("lit") !== -1;
      }, { timeout: 5000 }).then(() => btnLit());
      assert(litOther.cls.indexOf("lit") !== -1, "t5 (g): the other stream's offer lights its own mail button");
      assert.strictEqual(offersFetches, fetchesBeforeSwitch, "t5 (g): session switch is a re-filter, no fetch");
      // And the re-filtered sheet now lists id2's offer (its name).
      await page.click("#files-btn");
      const rows3 = await page.waitForFunction(() =>
        document.querySelectorAll("#files-list li").length > 0
          ? Array.from(document.querySelectorAll("#files-list li")).map((li) => li.dataset.id)
          : null, { timeout: 5000 });
      assert.deepStrictEqual(rows3, [idB], "t5 (g): the switched-to stream's sheet lists its own offer");

      // tidy up
      const sheetVisible = await page.locator("#files-sheet").isVisible();
      if (sheetVisible) await page.click("#files-x");
      page.off("request", reqCount);
      fs.rmSync(offerA, { force: true });
      fs.rmSync(offerB, { force: true });
      fs.rmSync(saved, { force: true });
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
    console.error("[test] web UI login → switcher → live pane → composer → autocomplete + file offers verified in a real browser");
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

  // ---- ticket 11 (HTTP mode): the dropdown's LIST SOURCE the page's
  // autocomplete serves from — the seeded extension manifest (the exact
  // shape index.ts:writeManifest writes), the seeded prompt template, and
  // the bridge's built-ins (the live list, not a fixture) — plus the
  // served page's dropdown wiring (the #cmds element, the ./commands.js
  // helpers import, the /api/commands fetch). The DOM behaviour itself is
  // browser-mode only (needs the page's render loop).
  {
    const cmds = await httpJson(port, "GET", `/api/commands?token=${token}`);
    assert.strictEqual(cmds.status, 200, "dropdown source: /api/commands accepts the page's token");
    const list = cmds.json.commands;
    const seededExt = list.find((c) => c.name === "webext-opt");
    assert(seededExt && seededExt.argumentHint === "[target]",
      "dropdown source: the seeded extension manifest command is served with its argument hint");
    const seededTpl = list.find((c) => c.name === "tplgreet");
    assert(seededTpl && seededTpl.description === "Seeded template greet" && seededTpl.argumentHint === "[who]",
      "dropdown source: the seeded prompt template is served with frontmatter metadata");
    assert(list.some((c) => c.name === "model"), "dropdown source: the bridge's built-ins are in the list");
    // feature 06 (Web VI): the middle-name containment row rides the same
    // list (the /we query's divergence row: contained, not prefixed)
    const seededMid = list.find((c) => c.name === "reweave");
    assert(seededMid,
      "dropdown source: the seeded middle-name containment command is served");
    // feature 02 (Web IV): the seeded skill command rides the same list
    const seededSkill = list.find((c) => c.name === "skill:code-review");
    assert(seededSkill && seededSkill.argumentHint === "[request]" && seededSkill.description === "Review the changes",
      "dropdown source: the seeded skill command is served (skill:<name>, frontmatter description, [request] hint)");
    assert(html.includes('id="cmds"'), "served page carries the autocomplete dropdown element");
    assert(html.includes("./commands.js"), "served page imports the autocomplete helpers (matchCommands/buildCompletion)");
    assert(html.includes("/api/commands"), "served page fetches the command list from the bridge");
  }

  // ---- Web VII ticket 05 (HTTP mode): the offer endpoints the page drives,
  // plus the served page's own wiring. The DOM behaviour (mail light, sheet
  // rows, download) is browser-mode only; here the SAME page↔bridge
  // contract: the page ships the button/sheet and imports offers.js;
  // GET /offers is the page's one seed; POST /offers (the agent's loopback
  // side) pushes a {"type":"files"} frame carrying the FULL list to every
  // client (fan-out: the other session's offer rides the same frame);
  // GET /offers/:id serves the bytes byte-exactly, and a deleted file
  // re-stats to a 404 (the live-path contract the page's drop-on-404 relies on).
  {
    const offerA = path.join(os.tmpdir(), `webui-http-offer-a-${process.pid}.bin`);
    const bytesA = Buffer.from("HTTP-OFFER-A-bytes-0123456789\nline2\n");
    fs.writeFileSync(offerA, bytesA);
    const nameA = path.basename(offerA);
    // A second shared session: the "other stream" — the frame must carry
    // the FULL list (both offers); the client filters to its own.
    const id2 = `${id}-alt`;
    const reg2 = await httpJson(port, "POST", "/sessions", {
      id: id2, tmuxTarget: pane, name: "web-test-alt", cwd: "/tmp",
      tmuxSocket: path.join(os.tmpdir(), "nonexistent-socket"), shared: true,
    });
    assert.strictEqual(reg2.status, 200, "t5 http: second shared session registers");

    // Served page wiring: the button, the sheet, and the offers.js import.
    assert(html.includes('id="files-btn"'), "served page carries the mail button (#files-btn)");
    assert(html.includes('id="files-sheet"'), "served page carries the file sheet (#files-sheet)");
    assert(html.includes('./offers.js'), "served page imports the offer helpers (./offers.js)");

    // The page's connect-time seed: GET /offers (token-gated), empty shape.
    const seed = await httpJson(port, "GET", `/offers?token=${token}`);
    assert.strictEqual(seed.status, 200, "t5 http: GET /offers accepts the page's token");
    assert(Array.isArray(seed.json.offers), "t5 http: GET /offers is the page's seed (an offers array)");

    // A stream client on the open session, exactly as the page connects:
    // it must observe the pushed {"type":"files"} frame (the live source).
    let filesFrame = null;
    const fw = new WebSocket(`ws://127.0.0.1:${port}/stream?token=${token}&session=${encodeURIComponent(id)}`);
    await new Promise((res, rej) => { fw.on("open", res); fw.on("error", rej); });
    fw.on("message", (d) => {
      const t = d.toString();
      if (t.startsWith("{")) {
        try { const m = JSON.parse(t); if (m.type === "files") filesFrame = m; } catch {}
      }
    });

    // The agent offers a file to the OPEN session: 200 + id, and the pushed
    // frame carries the FULL list (it will gain the other offer below too).
    const postA = await httpJson(port, "POST", "/offers", { session: id, path: offerA });
    assert.strictEqual(postA.status, 200, "t5 http: agent offers a file (POST /offers)");
    const idA = postA.json.id;
    assert(typeof idA === "string" && idA.length > 0, "t5 http: the offer has an opaque id");
    await waitFor(() => filesFrame && filesFrame.offers.length >= 1, 5000, "the pushed files frame lands");
    assert(filesFrame.offers.some((o) => o.id === idA), "t5 http: the pushed frame carries the new offer");

    // The agent offers to the OTHER session: the SAME frame is fanned out to
    // every client and now carries the FULL list (both offers) — the fan-out
    // the page filters to its open stream.
    const offerB = path.join(os.tmpdir(), `webui-http-offer-b-${process.pid}.bin`);
    fs.writeFileSync(offerB, Buffer.from("HTTP-OFFER-B-bytes\n"));
    const postB = await httpJson(port, "POST", "/offers", { session: id2, path: offerB });
    assert.strictEqual(postB.status, 200, "t5 http: agent offers a file to the OTHER session");
    const idB = postB.json.id;
    await waitFor(() => filesFrame && filesFrame.offers.length >= 2, 5000, "the re-pushed files frame carries the full list");
    assert(filesFrame.offers.some((o) => o.id === idA) && filesFrame.offers.some((o) => o.id === idB),
      "t5 http: the frame is the FULL list (fan-out: both sessions' offers ride it)");

    // GET /offers/:id serves the offered bytes (the file the agent pointed
    // at), byte-exactly — the download source.
    const bytes = await fetch(`http://127.0.0.1:${port}/offers/${idA}?token=${token}`);
    assert.strictEqual(bytes.status, 200, "t5 http: GET /offers/:id serves the offered file");
    assert((bytes.headers.get("content-disposition") || "").includes(nameA),
      "t5 http: the served bytes are named after the offer (attachment filename)");
    const served = Buffer.from(await bytes.arrayBuffer());
    assert(served.equals(bytesA), "t5 http: the served bytes are byte-identical to the offered file");

    // The live-path contract: the file is deleted after the offer → the
    // re-stat 404s (no frozen copy). This is what the page's drop-on-404
    // (row drops + light re-evaluates) relies on.
    fs.unlinkSync(offerA);
    const gone = await fetch(`http://127.0.0.1:${port}/offers/${idA}?token=${token}`);
    assert.strictEqual(gone.status, 404, "t5 http: a deleted file's offer re-stats to a 404 (the live path)");

    fw.close();
    fs.rmSync(offerA, { force: true });
    fs.rmSync(offerB, { force: true });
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
  console.error("[test] web UI login → switcher → live pane → composer → autocomplete verified at HTTP level (no playwright)");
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
  fs.mkdirSync(path.join(testHome, ".pi", "mirror", "runtime"), { recursive: true });

  // The command list the page's autocomplete fetches is seeded BEFORE the
  // bridge starts (the first /api/commands response seeds the bridge's TTL
  // cache): the extension manifest — the exact shape index.ts:writeManifest
  // writes, i.e. the projection of the session's command list (the
  // extension's registered commands + one skill command) — and one prompt
  // template (pi 1.6.0 frontmatter: description + argument-hint).
  // The dropdown's list is then the bridge's REAL command list: manifest +
  // templates + built-ins, not a hardcoded fixture.
  fs.writeFileSync(path.join(testHome, ".pi", "mirror", "runtime", "commands.json"), JSON.stringify({
    commands: [
      { name: "webext-opt", description: "Seeded extension optional-arg", argumentHint: "[target]" },
      { name: "webext-req", description: "Seeded extension required-arg", argumentHint: "<file>" },
      // feature 06 (Web VI): a middle-name containment row — "we" (the
      // /we distinctive query) occurs only in the MIDDLE of this name, so
      // the row matches under containment but NOT under the retired prefix
      // rule: a regression to prefix fails the dropdown round trip, not
      // just the unit tests.
      { name: "reweave", description: "Seeded extension middle-name containment", argumentHint: "" },
      // Feature 02 (Web IV): a skill command, in the exact manifest shape
      // index.ts:writeManifest projects from pi.getCommands() — name
      // `skill:<name>`, description from the skill's frontmatter, the
      // optional-arg hint the extension projects for skills.
      { name: "skill:code-review", description: "Review the changes", argumentHint: "[request]" },
    ],
  }, null, 2) + "\n");
  fs.mkdirSync(path.join(testHome, ".pi", "agent", "prompts"), { recursive: true });
  fs.writeFileSync(path.join(testHome, ".pi", "agent", "prompts", "tplgreet.md"),
    "---\ndescription: Seeded template greet\nargument-hint: \"[who]\"\n---\nGreet the user warmly.\n");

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
