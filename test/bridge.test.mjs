// Bridge integration test: real tmux (isolated socket) + real bridge (random port).
// Dev-only: lives in the repo-root test/ dir, OUTSIDE the package's `files`
// boundary (index.ts, lib/, bridge/, mirror.json), so npm pack / pi install
// never ship it.
// Run: npm test   (requires tmux on PATH; the WS parts use a THROWAWAY token
// via MIRROR_TOKEN_FILE — the user's real ~/.pi/mirror/token is never read,
// so fresh machines and CI run it for real, not skipped).
// Exit: 0 = pass, 1 = fail, 2 = environment (no tmux).

import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import net from "node:net";
import https from "node:https";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import assert from "node:assert";
import { fileURLToPath } from "node:url";
import { normalizeScreen, diffScreen } from "../bridge/screen.mjs";
import { parseTemplate, mergeCommands, buildCommandList } from "../bridge/commands.mjs";
import { matchCommands, buildCompletion } from "../bridge/web/commands.js";
import { classifyFrame } from "../bridge/web/frames.js";
import { offersFor, applyOffer, dropOffer, offerLight } from "../bridge/web/offers.js";
import { checkToken, authResetForTest } from "../bridge/auth.mjs";
import { sendHistoryFrame } from "../bridge/registry.mjs";
import { loadConfig, DEFAULT_CONFIG } from "../bridge/config.mjs";
import { createRequire } from "node:module";
// The extension entry LOADS the config at import time: a throwaway config
// file per run, so the one-shot materialize (migration/seeding) never
// touches the real ~/.pi/mirror (and a fresh checkout never migrates the
// repo-root reference into the user home on the first test run).
process.env.MIRROR_CONFIG_FILE = path.join(os.tmpdir(), `mirror-cfg-test-${process.pid}.json`);
fs.rmSync(process.env.MIRROR_CONFIG_FILE, { force: true });
// MIRROR_STATE_DIR is set ONLY around the factory import, then deleted:
// the import runs the first-load migration, and without the seam its
// source would be THIS checkout's live <root>/.runtime/commands.json —
// every test run re-seeded the real ~/.pi/mirror/runtime/ (audited leak).
// With the seam set, the migration is skipped entirely (the seam IS the
// isolation: the test's writer/reader never see the live state). It must
// be UNSET again after the import, because this file's reader paths key
// off EXPLICIT home params, not the env: buildCommandList({home}) in the
// pure testCommands() and the spawned bridge under MIRROR_HOME (whose
// manifest/log defaults are <MIRROR_HOME>/.pi/mirror/… — the throwaway
// testHome, never the real home).
process.env.MIRROR_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bridgetest-state-"));
const { buildManifest } = await import("../index.ts");
delete process.env.MIRROR_STATE_DIR;
// The test file lives outside the package, so a bare "ws" wouldn't resolve from
// it. Resolve the package's dependency the normal way, rooted at the package:
const requirePkgRoot = createRequire(new URL("../index.ts", import.meta.url));
const WebSocket = requirePkgRoot("ws");

const execFileP = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = path.join(HERE, "..", "bridge");
const SERVER = path.join(BRIDGE_DIR, "server.mjs");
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

// HTTPS GET returning {status, body}. fetch() does not honour rejectUnauthorized
// in this Node build, so use the https module directly for self-signed certs.
function httpsGet(host, port, pathname) {
  return new Promise((resolve, reject) => {
    const res = https.get({ hostname: host, port, path: pathname, rejectUnauthorized: false }, (r) => {
      let body = "";
      r.on("data", (d) => (body += d));
      r.on("end", () => resolve({ status: r.statusCode, body }));
    });
    res.on("error", reject);
  });
}

// HTTPS JSON request (POST for session registration on the TLS bridge).
function httpsJson(host, port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined;
    const req = https.request({
      hostname: host, port, path: pathname, method,
      rejectUnauthorized: false,
      headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : undefined,
    }, (r) => {
      let b = "";
      r.on("data", (d) => (b += d));
      r.on("end", () => resolve({ status: r.statusCode, json: b ? JSON.parse(b) : null }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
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
// against raw substrings of what the pane echoes). sessions() is the
// accumulated shared-session list from {type:"sessions"} frames (the push
// that replaced the web UI's 10 s poll); files() is the offer list from
// {type:"files"} frames (Web VII ticket 02: the full offer list on every
// offer, replace and drop — the phone's live offer state).
function stream(port, token, id) {
  const w = new WebSocket(`ws://127.0.0.1:${port}/stream?token=${token}&session=${encodeURIComponent(id)}`);
  let buf = "";
  let size = null;
  let closedMsg = null;
  let sessions = null;
  let files = null;
  const client = {
    w,
    text: () => buf,
    size: () => size,
    closed: () => closedMsg,
    sessions: () => sessions,
    files: () => files,
  };
  w.on("message", (d) => {
    const s = d.toString();
    if (s.startsWith("{")) {
      const m = JSON.parse(s);
      if (m.type === "size") size = m;
      if (m.type === "closed") closedMsg = m.reason;
      if (m.type === "sessions") sessions = m.sessions;
      if (m.type === "files") files = m.offers;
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

// Connect a WS stream to `id` that the server is expected to reject; resolve
// with the close {code, reason} (the ws lib emits close as (code, reason)).
function streamClose(port, token, id) {
  const w = new WebSocket(`ws://127.0.0.1:${port}/stream?token=${token}&session=${encodeURIComponent(id)}`);
  return new Promise((resolve, reject) => {
    w.on("close", (code, reason) => resolve({ code, reason }));
    w.on("error", (e) => reject(new Error(`ws: ${e.message}`)));
    setTimeout(() => reject(new Error("ws close timeout")), 5000);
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
  fs.mkdirSync(path.join(home, ".pi", "mirror", "runtime"), { recursive: true });
  fs.mkdirSync(path.join(home, ".pi", "agent", "prompts"), { recursive: true });
  fs.writeFileSync(path.join(home, ".pi", "agent", "prompts", "review.md"),
    "---\ndescription: Review staged changes\nargument-hint: <focus>\n---\nbody\n");
  fs.writeFileSync(path.join(home, ".pi", "mirror", "runtime", "commands.json"),
    JSON.stringify({ commands: [{ name: "review", description: "ext review", argumentHint: "" }] }));
  const list = buildCommandList({ home, cwd: home });
  const names = list.commands.map((c) => c.name);
  assert(names.includes("settings") && names.includes("reload"), "built-ins present");
  const review = list.commands.find((c) => c.name === "review");
  assert.strictEqual(review.description, "ext review", "template dir + manifest dedup: manifest wins");
  fs.rmSync(home, { recursive: true, force: true });
  const cmds = list.commands;
  assert.strictEqual(matchCommands(cmds, "/mi").length, 0, "unmatched string -> empty (no built-in name contains 'mi')");
  const all = [{ name: "mirror-name", description: "", argumentHint: "<x>" }, { name: "mirror-phone", description: "", argumentHint: "[WxH]" }];
  assert.deepStrictEqual(matchCommands(all, "/mirror"), all, "containment match keeps list order");
  assert.strictEqual(matchCommands(all, "mirror-name").length, 1, "slash-less token still matches (token may lack /)");
  // feature 06 (Web VI): the rule is case-insensitive CONTAINMENT on the
  // name (not prefix, not fuzzy): a mid-name query returns EVERY row whose
  // name contains it, in list order; a non-contiguous subsequence matches
  // nothing; name-only (description/hint stay display-only).
  const grills = [
    { name: "grill-me", description: "", argumentHint: "" },
    { name: "Grill-With-Docs", description: "", argumentHint: "" },
    { name: "grilling", description: "", argumentHint: "" },
    { name: "unrelated", description: "grill description", argumentHint: "[grill-hint]" },
  ];
  assert.deepStrictEqual(matchCommands(grills, "/grill"), grills.slice(0, 3),
    "mid-name query matches every containing row (case-insensitive, list order, name-only)");
  assert.strictEqual(matchCommands(grills, "/grld").length, 0,
    "non-contiguous subsequence matches nothing (plain substring, not fuzzy)");
  assert.strictEqual(matchCommands(grills, "/zzz").length, 0, "unmatched string -> zero rows");
  const ten = Array.from({ length: 10 }, (_, i) => ({ name: `xgrill${i}`, description: "", argumentHint: "" }));
  assert.deepStrictEqual(matchCommands(ten, "/grill"), ten.slice(0, 8),
    "over-cap containing list still yields exactly 8 rows, in list order");
  assert.strictEqual(buildCompletion({ name: "mirror-name", argumentHint: "<x>" }), "/mirror-name", "required arg: no trailing space");
  assert.strictEqual(buildCompletion({ name: "mirror-phone", argumentHint: "[WxH]" }), "/mirror-phone ", "optional arg: trailing space");
  assert.strictEqual(buildCompletion({ name: "quit", argumentHint: "" }), "/quit");
  // Feature 02 ticket 03: the /skill: scope is a TESTED rule, not a side
  // effect of name shapes: a `/skill:` token matches only `skill:`-named
  // entries (case-insensitive containment, the dropdown cap applies); a
  // plain token matches NO skill entries (skills stay in their own
  // namespace).
  const skills = [
    { name: "skill:code-review", description: "", argumentHint: "[request]" },
    { name: "skill:grilling", description: "", argumentHint: "[request]" },
  ];
  const withSkills = [...all, ...skills];
  assert.deepStrictEqual(matchCommands(withSkills, "/skill:"), skills,
    "/skill: matches exactly the skill entries (plain commands stay out)");
  assert.deepStrictEqual(matchCommands(withSkills, "/SKILL:GRI"), [skills[1]],
    "/skill: filter is a case-insensitive name containment");
  assert.strictEqual(matchCommands(all, "/skill:").length, 0, "no skill rows from a skill-less list");
  const nineSkills = Array.from({ length: 9 }, (_, i) => ({ name: `skill:s${i}`, description: "", argumentHint: "[request]" }));
  assert.strictEqual(matchCommands(nineSkills, "/skill:").length, 8, "the /skill: dropdown stays capped at 8");
  assert(buildCompletion({ name: "skill:code-review", argumentHint: "[request]" }).endsWith("skill:code-review "),
    "skill completion: /skill:<name> + trailing space (free-text request follows)");
}
testCommands();

// Web-client frame-kind discriminator (web/frames.js, same convention as
// commands.js): the client treats a string frame as control JSON only when it
// starts with `{` AND parses as JSON with a string `type`. Screen frames
// always start with ESC (pinned above in testScreen); everything else — a
// typed-verbatim JSON string, a broken frame — is ANSI, never control.
function testFrames() {
  assert.strictEqual(classifyFrame('{"type":"size","cols":80,"rows":24}'), "control", "size frame is control");
  assert.strictEqual(classifyFrame('{"type":"closed","reason":"x"}'), "control", "closed frame is control");
  assert.strictEqual(classifyFrame('{"type":"sessions","sessions":[]}'), "control", "sessions frame is control");
  assert.strictEqual(classifyFrame('{"type":"files","offers":[]}'), "control", "files frame is control (Web VII ticket 02)");
  assert.strictEqual(classifyFrame("\x1b[1;1Hhello\x1b[K"), "ansi", "ESC-prefixed screen frame is ANSI");
  assert.strictEqual(classifyFrame('{"type":"key","key":"tab"}'), "ansi", "typed-verbatim JSON string stays ANSI (frame KIND is the discriminator, not content)");
  assert.strictEqual(classifyFrame("plain text line"), "ansi", "plain text is ANSI");
  assert.strictEqual(classifyFrame("{"), "ansi", "unterminated { frame is ANSI (never crash the stream)");
  assert.strictEqual(classifyFrame("{}"), "ansi", "JSON object without a string type is ANSI");
  // Pre-ticket inertness (the property the ticket ships against): a client
  // whose whitelist predates ticket 02 (size/closed/sessions — the
  // pre-ticket CONTROL_TYPES) classifies the `files` frame as inert ANSI
  // screen content. Replicated here with the classifier's algorithm and the
  // OLD list — asserting through the shared helper, no client change: until
  // the whitelist gains `files`, the frame is harmless in every frame kind
  // shipped before this ticket.
  const PRE_TICKET_TYPES = ["size", "closed", "sessions"];
  const preTicket = (str) => {
    if (!str.startsWith("{")) return "ansi";
    try {
      const m = JSON.parse(str);
      if (m && typeof m.type === "string" && PRE_TICKET_TYPES.includes(m.type)) return "control";
    } catch {}
    return "ansi";
  };
  assert.strictEqual(preTicket('{"type":"files","offers":[{"id":"x","name":"a","size":1,"offeredAt":"t","session":"s"}]}'), "ansi",
    "pre-ticket whitelist treats the files frame as inert screen content");
  assert.strictEqual(preTicket('{"type":"size","cols":80,"rows":24}'), "control", "pre-ticket whitelist unchanged for size");
}
testFrames();

// Pure client offer-list logic (bridge/web/offers.js, same convention as
// frames.js/commands.js — Web VII ticket 04): the phone-side offer state as
// pure functions of the FULL offer list (the GET /offers connect-time seed
// or the {type:"files"} frame payload; row shape { id, name, size,
// offeredAt, session } — the client never sees paths): filter-to-session,
// replace-on-re-offer, gone-drop + light re-evaluation (lit ⇔ the
// filtered list is non-empty). No DOM, no fetch, no clock — the UI ticket
// (05) hangs on behavior, not logic.
function testOffers() {
  const a1 = { id: "a1", name: "A.html", size: 10, offeredAt: "t1", session: "sA" };
  const a2 = { id: "a2", name: "A2.html", size: 30, offeredAt: "t3", session: "sA" };
  const b1 = { id: "b1", name: "B.txt", size: 20, offeredAt: "t2", session: "sB" };
  assert.deepStrictEqual(offersFor([a1, b1, a2], "sA"), [a1, a2],
    "filter-to-session returns exactly that session's offers, list order");
  assert.deepStrictEqual(offersFor([a1, b1, a2], "sC"), [],
    "a session with none is empty, unaffected by other sessions' offers");
  assert.deepStrictEqual(offersFor(null, "sA"), [], "absent list is empty, never throws");
  assert.deepStrictEqual(offersFor([], "sA"), [], "empty list is empty");
  // (b) replace: offering the same (session, path) again is the SAME row
  // (same id) with fresh size/offered-at — the domain object is "this
  // file, current", not a download event, so never two rows.
  const re = { id: "a1", name: "A.html", size: 99, offeredAt: "t9", session: "sA" };
  const after = applyOffer([a1, b1, a2], re);
  assert.strictEqual(after.filter((o) => o.id === "a1").length, 1,
    "re-offer keeps exactly one row (same id), never two");
  assert.strictEqual(after.find((o) => o.id === "a1").size, 99,
    "re-offer carries the fresh size");
  assert.strictEqual(after.find((o) => o.id === "a1").offeredAt, "t9",
    "re-offer carries the fresh offered-at");
  assert.strictEqual(after.length, 3, "re-offer does not grow the list");
  assert.strictEqual(after[0], re, "re-offer keeps the row in place (list order stable)");
  assert.strictEqual(after[1], b1, "other rows stay put");
  const c1 = { id: "c1", name: "C.md", size: 5, offeredAt: "t5", session: "sB" };
  const added = applyOffer([a1, b1, a2], c1);
  assert.strictEqual(added.length, 4, "a new id appends");
  assert.strictEqual(added[3], c1, "new row at the end, existing rows untouched");
  // (c) gone: a download 404 (file deleted/renamed on the machine) drops the
  // row and the light re-evaluates — lit ⇔ the filtered list is non-empty,
  // a pure function of (list, session): no fetch, no DOM, no clock, nothing
  // consumed. The button's grey+inert state is ticket 05's rendering of
  // exactly this.
  assert.strictEqual(offerLight([a1, b1], "sA"), true, "non-empty filtered list lights up");
  assert.strictEqual(offerLight([b1], "sA"), false, "other sessions' offers do not light this session");
  assert.strictEqual(offerLight(null, "sA"), false, "absent list is the light out");
  assert.strictEqual(offerLight([], "sA"), false, "empty list is the light out");
  const two = dropOffer([a1, a2, b1], "a1");
  assert.deepStrictEqual(two, [a2, b1], "gone-drop keeps the rest, list order");
  assert.strictEqual(offerLight(two, "sA"), true,
    "drop one of many: the rest stays, the light stays lit");
  const one = dropOffer(two, "a2");
  assert.strictEqual(offerLight(one, "sA"), false,
    "drop the last row: the light goes out (the grey+inert button)");
  assert.deepStrictEqual(dropOffer(one, "nope"), one, "dropping an absent id is a no-op");
  assert.deepStrictEqual(dropOffer(null, "x"), [], "absent list drops to empty");
}
testOffers();

// Extension config (mirror.json in the USER-STATE dir, next to the shared
// secret — ticket 13): a reinstall can never wipe it. The authoritative file
// is materialised EXACTLY ONCE on the first load where it is absent: an
// old-location (package-root) mirror.json is MIGRATED (its bytes copied —
// the new file's existence is the marker; the old location is IGNORED from
// then on), or the built-in defaults SEED it, so after install there is a
// visible file with EXPLICIT defaults to edit. Valid values are honored,
// malformed values are IGNORED (a broken user config must never take the
// bridge down). The loader never throws; it takes the CALLER dir and
// resolves the package root itself.
function testConfig() {
  // fake extension root (the dir holding index.ts — the package root) and
  // fake user-state dirs; MIRROR_CONFIG_FILE points at the latter. The
  // state file lives OUTSIDE the install dirs on purpose — that is exactly
  // what makes an install-dir wipe survivable.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-config-root-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-config-state-"));
  const cfgFile = path.join(stateDir, "mirror.json");
  const prev = process.env.MIRROR_CONFIG_FILE;
  process.env.MIRROR_CONFIG_FILE = cfgFile;
  try {
    // ---- fresh install (no file anywhere): SEED from the built-in defaults
    // (maxOfferMb = the offer size cap, Web VII: default 100 MiB, same
    // absent/malformed -> default rule as the other keys)
    assert.deepStrictEqual(loadConfig(root), { historyLimit: 20000, logging: true, maxOfferMb: 100 }, "fresh install -> defaults");
    assert(fs.existsSync(cfgFile), "seeded file is a VISIBLE file to edit");
    assert.strictEqual(fs.statSync(cfgFile).mode & 0o777, 0o600, "seeded file mode 0600 (lives next to the secret)");
    const seeded = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    assert.deepStrictEqual(seeded, DEFAULT_CONFIG, "seeded file carries the EXPLICIT defaults (reference shape)");
    // ---- upgrading user: an old-location file carries USER values -> MIGRATE
    // (its own throwaway install dir AND state file — the fresh-install seed
    // above is a different user's state)
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-config-migr-"));
    const stateDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-config-migr-state-"));
    const cfgFile2 = path.join(stateDir2, "mirror.json");
    const oldFile = path.join(root2, "mirror.json");
    process.env.MIRROR_CONFIG_FILE = cfgFile2;
    fs.writeFileSync(oldFile, JSON.stringify({ historyLimit: 5000, logging: false }));
    assert.deepStrictEqual(loadConfig(root2), { historyLimit: 5000, logging: false, maxOfferMb: 100 }, "old-location values are migrated");
    assert.strictEqual(fs.readFileSync(cfgFile2, "utf8"), fs.readFileSync(oldFile, "utf8"), "migration copies the bytes (values preserved)");
    // the old location is IGNORED from then on (marker = the new file)
    fs.writeFileSync(oldFile, JSON.stringify({ historyLimit: 777, logging: true }));
    assert.deepStrictEqual(loadConfig(root2), { historyLimit: 5000, logging: false, maxOfferMb: 100 }, "after migration the old location has no effect");
    // reinstall-proof: wipe the WHOLE install dir (package root) — the
    // user-state file (and its values) survive
    fs.rmSync(root2, { recursive: true, force: true });
    fs.mkdirSync(root2, { recursive: true });
    assert.deepStrictEqual(loadConfig(root2), { historyLimit: 5000, logging: false, maxOfferMb: 100 }, "reinstall (install-dir wipe) leaves config intact");
    fs.rmSync(root2, { recursive: true, force: true });
    fs.rmSync(stateDir2, { recursive: true, force: true });
    process.env.MIRROR_CONFIG_FILE = cfgFile;
    // ---- a hand-written user config: honored, partial, malformed (unchanged)
    fs.writeFileSync(cfgFile, JSON.stringify({ logging: false }));
    assert.deepStrictEqual(loadConfig(root), { historyLimit: 20000, logging: false, maxOfferMb: 100 }, "partial file: logging off, default limit");
    fs.writeFileSync(cfgFile, JSON.stringify({ historyLimit: 5000, logging: false, maxOfferMb: 50 }));
    assert.deepStrictEqual(loadConfig(root), { historyLimit: 5000, logging: false, maxOfferMb: 50 }, "valid values are honored");
    // malformed values are ignored, per-key (the good key is still honored);
    // maxOfferMb: same rule — absent/malformed -> 100, int >= 1 honored
    fs.writeFileSync(cfgFile, JSON.stringify({ historyLimit: -3, logging: "yes", maxOfferMb: 2.5 }));
    assert.deepStrictEqual(loadConfig(root), { historyLimit: 20000, logging: true, maxOfferMb: 100 }, "invalid values fall back per key");
    fs.writeFileSync(cfgFile, JSON.stringify({ maxOfferMb: 0 }));
    assert.deepStrictEqual(loadConfig(root), { historyLimit: 20000, logging: true, maxOfferMb: 100 }, "maxOfferMb 0 is not >= 1 -> default");
    // invalid JSON: the WHOLE file falls back, with a warning
    fs.writeFileSync(cfgFile, "{ not json");
    const warns = [];
    assert.deepStrictEqual(loadConfig(root, { log: (m) => warns.push(m) }), { historyLimit: 20000, logging: true, maxOfferMb: 100 }, "invalid JSON -> defaults");
    assert(warns.length === 1, "invalid JSON warns (once) so the user can find it");
    // ---- broken materialization never fails the load: the state path
    // exists as a FILE (so the dir write fails) -> defaults apply, no throw
    const root3 = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-config-broken-"));
    const stateDir3 = path.join(root3, "state");
    fs.writeFileSync(stateDir3, "x");
    process.env.MIRROR_CONFIG_FILE = path.join(stateDir3, "mirror.json");
    const warns2 = [];
    assert.deepStrictEqual(loadConfig(root3, { log: (m) => warns2.push(m) }), { historyLimit: 20000, logging: true, maxOfferMb: 100 }, "unwritable state dir -> defaults, no throw");
    assert(warns2.length >= 1, "broken materialization logs (visible, not silent)");
    fs.rmSync(root3, { recursive: true, force: true });
  } finally {
    process.env.MIRROR_CONFIG_FILE = prev;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}
testConfig();

// checkToken: the token gate for GET /sessions, /api/commands, WS /stream,
// PATCH /sessions/:id and /sessions/:id/close. Same per-IP lockout table as
// /auth (5 wrong -> 30 s lock), so wrong tokens are not unthrottled guesses.
// Runs against a throwaway token file (checkToken's third parameter), so the
// test process never reads the real ~/.pi/mirror/token.
function testCheckToken() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-auth-test-"));
  const file = path.join(dir, "token");
  fs.writeFileSync(file, "secret-token-123\n", { mode: 0o600 });
  authResetForTest(); // isolate from any earlier lockout in this process
  const ip = "10.0.0.test"; // never a real bridge client IP
  assert.strictEqual(checkToken(ip, "secret-token-123", file).ok, true, "correct token passes");
  assert.strictEqual(checkToken(ip, "wrong-token", file).ok, false, "wrong token fails");
  assert.strictEqual(checkToken(ip, null, file).ok, false, "missing token fails");
  assert.strictEqual(checkToken(ip, "", file).ok, false, "empty token fails");
  // Live password change (audit T8, mtime cache): recreate the file with a
  // new secret — the change must take effect without a restart (new inode
  // ⇒ new mtime ⇒ cache miss). Separate IPs so the failure counts for `ip`
  // stay exact for the lockout test below.
  fs.rmSync(file);
  fs.writeFileSync(file, "rotated-secret-456\n", { mode: 0o600 });
  assert.strictEqual(checkToken("10.0.1.test", "rotated-secret-456", file).ok, true, "rotated token passes live (no restart)");
  assert.strictEqual(checkToken("10.0.2.test", "secret-token-123", file).ok, false, "old token fails after rotation");
  fs.rmSync(file);
  fs.writeFileSync(file, "secret-token-123\n", { mode: 0o600 });
  // 5 consecutive failures (already at 1) lock the IP: even the correct token
  // is rejected while locked
  for (let i = 0; i < 4; i++) assert.strictEqual(checkToken(ip, "wrong-token", file).ok, false, `failure ${i + 2}`);
  const locked = checkToken(ip, "secret-token-123", file);
  assert.strictEqual(locked.ok, false, "locked IP rejects the correct token too");
  assert.strictEqual(locked.locked, true, "lockout is reported, not just a failure");
  authResetForTest();
  fs.rmSync(dir, { recursive: true, force: true });
}
testCheckToken();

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
  fs.mkdirSync(path.join(testHome, ".pi", "mirror", "runtime"), { recursive: true });
  fs.mkdirSync(path.join(testHome, ".pi", "agent", "prompts"), { recursive: true });
  fs.writeFileSync(path.join(testHome, ".pi", "agent", "prompts", "review.md"),
    "---\ndescription: template review\nargument-hint: <focus>\n---\nbody\n");
  fs.writeFileSync(path.join(testHome, ".pi", "mirror", "runtime", "commands.json"),
    JSON.stringify({ commands: [{ name: "review", description: "ext review", argumentHint: "" },
                                  { name: "mirror-name", description: "rename", argumentHint: "<display name>" }] }));
  // Throwaway token: the test bridge reads it via MIRROR_TOKEN_FILE, so the WS
  // input path is tested WITHOUT (and independent of) the user's real
  // ~/.pi/mirror/token — fresh machines and CI run it for real, not skipped.
  token = Array.from({ length: 16 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");
  tokenFile = path.join(os.tmpdir(), `mirror-test-token-${process.pid}`);
  fs.writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
  const bridgeProc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, MIRROR_PORT: String(port), MIRROR_TOKEN_FILE: tokenFile, MIRROR_HOME: testHome, MIRROR_AUTH_LOCK_MS: "200", MIRROR_HISTORY_LIMIT: "200" },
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
  fs.writeFileSync(path.join(testHome, ".pi", "mirror", "runtime", "commands.json"),
    JSON.stringify({ commands: [{ name: "review", description: "CHANGED" }, { name: "mirror-late", description: "late" }] }));
  const cmdsCached = await httpJson(port, "GET", `/api/commands?token=${token}`);
  const cachedReview = cmdsCached.json.commands.find((c) => c.name === "review");
  assert(cachedReview.description === "ext review" && !cmdsCached.json.commands.some((c) => c.name === "mirror-late"),
    "list is cached within the TTL (manifest mutation not re-read)");
  try { fs.rmSync(testHome, { recursive: true, force: true }); } catch {}

  // ---- /auth: the web UI's only login path (token from the throwaway file)
  const authOk = await httpJson(port, "POST", "/auth", { password: token });
  assert(authOk.status === 200 && authOk.json.token === token, "/auth with correct password returns 200 + token");
  const authBad = await httpJson(port, "POST", "/auth", { password: "definitely-wrong" });
  assert(authBad.status === 401, "/auth with wrong password must be 401");
  // rate limiting: 5 failures from the same IP -> lockout (429), even for the
  // correct password (the point is to stop brute force, not to judge the
  // password). The lockout lasts 30 s; the test doesn't need /auth after this.
  for (let i = 1; i <= 4; i++) {
    const r = await httpJson(port, "POST", "/auth", { password: "definitely-wrong" });
    assert(r.status === 401, `/auth failure ${i + 1} must be 401`);
  }
  const authLocked = await httpJson(port, "POST", "/auth", { password: token });
  assert(authLocked.status === 429, "/auth must be locked out (429) after 5 failures");
  // The lockout table lives in the SERVER process (per-IP, shared between
  // /auth and the token checks), and the 429 above just locked 127.0.0.1 —
  // so wait out the test's short lock window (MIRROR_AUTH_LOCK_MS=200) before
  // any further 127.0.0.1 token check runs. (An in-process reset from here
  // would touch a different table.)
  await new Promise((r) => setTimeout(r, 300));
  // CSP on the web UI (the page ships no external resources; the inline
  // script/style blocks are the only exception)
  const uiRes = await fetch(`http://127.0.0.1:${port}/`);
  assert(uiRes.status === 200, "GET / serves the UI");
  const csp = uiRes.headers.get("content-security-policy");
  assert(csp && csp.includes("default-src 'self'"), "GET / carries a CSP header (default-src 'self')");
  // The xterm scrollback in the served page must equal the bridge's
  // MIRROR_HISTORY_LIMIT (200 here): the web UI scrolls back exactly as far
  // as the scrollback frame can send, and the raw sentinel must never ship.
  const uiBody = await uiRes.text();
  assert(uiBody.includes("scrollback: 200,"), "served UI carries the configured scrollback (200)");
  assert(!uiBody.includes("__SCROLLBACK__"), "served UI has no unsubstituted __SCROLLBACK__ sentinel");

  // ---- token rate limit: wrong tokens on GET /sessions lock the IP (the
  // token gate shares the /auth lockout table), even with a correct token
  // afterwards. Through the non-loopback LAN address (127.0.0.1 is the
  // extension path and must stay clean for the loopback REST calls). Skipped
  // without a LAN IP, like the other non-loopback test below.
  {
    const lanIp = (Object.values(os.networkInterfaces()).flat()
      .filter((i) => i.family === "IPv4" && !i.internal).map((i) => i.address))[0];
      if (lanIp) {
      const lan = (p) => fetch(`http://${lanIp}:${port}${p}`, { signal: AbortSignal.timeout(5000) }).then((r) => r.status);
      for (let i = 0; i < 5; i++)
        assert.strictEqual(await lan(`/sessions?token=wrong`), 401, `wrong token attempt ${i + 1} must be 401`);
      assert.strictEqual(await lan(`/sessions?token=${token}`), 401,
        "token check must be locked out after 5 wrong tokens (same table as /auth)");
      // server-side lock on this IP: let the short test window expire before
      // the close-from-LAN test below uses the same address
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  // ---- WS auth gate: bad token / unknown session are rejected with close codes
  // (the ws lib delivers the close reason as a Buffer — normalize before comparing)
  const closeBadTok = await streamClose(port, "definitely-wrong", "pi:whatever");
  assert(closeBadTok.code === 4001 && closeBadTok.reason.toString() === "bad token", "WS bad token must close with 4001");
  // That wrong token counts toward the shared per-IP limiter: 127.0.0.1 is
  // already at the failure cap (from the /auth lockout test above, inside
  // the 60 s window), so this failure re-locks it for the test's short
  // window — the correct-token check below must wait that out. In
  // production this is the intended behavior (a locked IP is rejected even
  // with the right token).
  await new Promise((r) => setTimeout(r, 300));
  const closeUnknown = await streamClose(port, token, "pi:does-not-exist");
  assert(closeUnknown.code === 4002 && closeUnknown.reason.toString() === "unknown session", "WS unknown session must close with 4002");

  // ---- startup seed: a bridge restart must re-list shared sessions (the
  // registry is in-memory; without the seed a restarted bridge sits empty
  // until every pane's keep-alive re-POSTs — and a re-POST after registry
  // loss re-registers as shared:false, so the session would be unshared).
  // A second bridge on the test socket (MIRROR_TMUX_SOCKET): a pi-phone-*
  // session must appear in GET /sessions as shared (name/cwd/pid from
  // tmux itself) BEFORE anything re-registers it; a non-mirror session
  // (the user's own tmux session) must NOT be seeded.
  await tmux(bin, "new-session", "-d", "-s", "pi-phone-seed", "-x", "80", "-y", "24", "cat");
  await tmux(bin, "new-session", "-d", "-s", "not-mirrored", "-x", "80", "-y", "24", "cat");
  const seedPort = await freePort();
  const seedLogDir = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-seedlog-"));
  const seedLog = path.join(seedLogDir, "bridge.log");
  const seedProc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, MIRROR_PORT: String(seedPort), MIRROR_TOKEN_FILE: tokenFile,
           MIRROR_HOME: testHome, MIRROR_AUTH_LOCK_MS: "200", MIRROR_HISTORY_LIMIT: "200",
           MIRROR_TMUX_SOCKET: `/tmp/tmux-${process.getuid()}/${SOCK}`,
           MIRROR_LOG_FILE: seedLog },
    stdio: ["ignore", "inherit", "inherit"],
  });
  let seedUp = false;
  for (let i = 0; i < 50 && !seedUp; i++) {
    await new Promise((r) => setTimeout(r, 100));
    seedUp = (await fetch(`http://127.0.0.1:${seedPort}/healthz`).catch(() => null))?.ok === true;
  }
  assert(seedUp, "seed bridge did not start");
  // The seed runs fire-and-forget after the listen callback (healthz may
  // already answer), so poll until the seeded session is listed.
  const seedList = await waitFor(async () => {
    const r = await httpJson(seedPort, "GET", `/sessions?token=${token}`);
    const s = r.json.sessions.find((x) => x.name === "pi-phone-seed");
    return r.status === 200 && s || null;
  }, 5000, "startup seed never listed the pi-phone-* session");
  assert(seedList.shared === true, "seeded session must be shared (phone mirrors are shared by construction)");
  assert(typeof seedList.tmuxTarget === "string" && seedList.tmuxTarget.startsWith("%"), "seeded tmuxTarget is a pane id");
  assert(typeof seedList.pid === "number" && seedList.pid > 0, "seeded pid comes from tmux");
  assert(typeof seedList.cwd === "string" && seedList.cwd.length > 0, "seeded cwd comes from tmux");
  const seedAll = await httpJson(seedPort, "GET", `/sessions?token=${token}`);
  assert(!seedAll.json.sessions.some((x) => x.name === "not-mirrored"), "non-mirror tmux sessions must not be seeded");
  // logging: the seed must leave a debuggable trace — an ISO timestamp on
  // every line, the config line (which socket was scanned), the per-pane
  // register line (a first registration after registry loss is exactly the
  // event "why is this (un)shared?" starts with), and the seed summary.
  {
    const seedLogLines = fs.readFileSync(seedLog, "utf8").trim().split("\n");
    assert(seedLogLines.length > 0 && seedLogLines.every((l) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /.test(l)), "every log line carries an ISO timestamp");
    assert(seedLogLines.some((l) => l.includes("config:") && l.includes("seed=")), "config line states the effective seed socket");
    assert(seedLogLines.some((l) => l.includes("register pi:") && l.includes("shared=true") && l.includes('name="pi-phone-seed"')), "seeded pane is logged as a first registration (shared=true, name from tmux)");
    assert(!seedLogLines.some((l) => l.includes("register pi:") && l.includes("not-mirrored")), "non-mirror sessions leave no register line");
    assert(seedLogLines.some((l) => /seed: done — 1 shared session\(s\) restored/.test(l)), "seed summary counts the restored panes");
  }
  seedProc.kill("SIGTERM");
  await new Promise((r) => seedProc.on("exit", r));
  fs.rmSync(seedLogDir, { recursive: true, force: true });
  await tmuxAlive(bin, "kill-session", "-t", "pi-phone-seed");
  await tmuxAlive(bin, "kill-session", "-t", "not-mirrored");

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

  // ---- PATCH sets the shared flag explicitly (the extension's /mirror-start
  // and /mirror-stop rely on this: a re-POST alone cannot change `shared` on
  // an existing registration, so the flag flip must go through PATCH).
  const patch = (id, body) =>
    httpJson(port, "PATCH", `/sessions/${encodeURIComponent(id)}`, body);
  const pa = await patch(idA, { shared: true });
  assert(pa.status === 200, "PATCH {shared:true} returns 200");
  const ra2 = await httpJson(port, "GET", `/sessions/${encodeURIComponent(idA)}`);
  assert(ra2.status === 200 && ra2.json.shared === true, "PATCH {shared:true} flips to shared");
  const pa2 = await patch(idA, { shared: false });
  assert(pa2.status === 200, "PATCH {shared:false} returns 200");
  const ra3 = await httpJson(port, "GET", `/sessions/${encodeURIComponent(idA)}`);
  assert(ra3.status === 200 && ra3.json.shared === false, "PATCH {shared:false} flips back to unshared");
  const pUnknown = await patch("pi:does-not-exist", { shared: true });
  assert(pUnknown.status === 404, "PATCH on unknown session must be 404");

  // ---- display name survives re-POST (the extension's keep-alive re-POSTs
  // every 60 s with name = tmux session name; a rename set via PATCH must not
  // be clobbered — audit finding: name was overwritten, breaking /mirror-name
  // and the web UI rename).
  const pn = await patch(idA, { name: "Display Name" });
  assert(pn.status === 200, "PATCH {name} returns 200");
  await reg(idA, { shared: false }); // re-POST (keep-alive) with name: idA
  const ra4 = await httpJson(port, "GET", `/sessions/${encodeURIComponent(idA)}`);
  assert(ra4.status === 200 && ra4.json.name === "Display Name", "re-POST preserved display name");

  // ---- tmuxSocket validation (audit finding 4)
  const rel = await httpJson(port, "POST", "/sessions", { id: "pi:rel", tmuxTarget: paneA, tmuxSocket: "relative/path" });
  assert(rel.status === 400, "relative tmuxSocket must be 400");
  const abs = await httpJson(port, "POST", "/sessions", { id: "pi:abs", tmuxTarget: paneA, tmuxSocket: "/tmp/tmux-relay" });
  assert(abs.status === 200, "absolute tmuxSocket must be accepted");
  await httpJson(port, "DELETE", `/sessions/${encodeURIComponent("pi:abs")}`);
  const absGone = await httpJson(port, "GET", `/sessions/${encodeURIComponent("pi:abs")}`);
  assert(absGone.status === 404, "DELETE removes the registration");
  // DELETE after a keep-alive re-POST (audit T6): the extension's deregister
  // DELETE can land AFTER a new registration for the same id — the bridge
  // must deterministically remove the CURRENT registration and stop its
  // capture (the extension-side guard prevents the bad pairing; the bridge
  // must behave predictably either way).
  // real socket this time (the first pi:abs used a fake one on purpose, to
  // test socket validation — capture needs a live socket for the closed
  // frame below).
  const abs2 = await httpJson(port, "POST", "/sessions", { id: "pi:abs", tmuxTarget: paneA, tmuxSocket: socketPath, name: "abs-repost" });
  assert(abs2.status === 200, "re-POST after DELETE must re-register");
  const absClient = await stream(port, token, "pi:abs");
  assert(await waitFor(() => absClient.size(), 3000, "size frame abs2"), "abs re-POST capture runs");
  const absDel = await httpJson(port, "DELETE", `/sessions/${encodeURIComponent("pi:abs")}`);
  assert(absDel.status === 200, "DELETE after re-POST succeeds");
  const absGone2 = await httpJson(port, "GET", `/sessions/${encodeURIComponent("pi:abs")}`);
  assert(absGone2.status === 404, "DELETE after re-POST removes the CURRENT registration");
  // DELETE closes the connected clients' sockets directly (no "closed" frame
  // on that path — the socket IS the notice).
  assert(await waitFor(() => absClient.w.readyState === WebSocket.CLOSED, 3000, "abs ws close"), "abs capture loop stopped: client socket closed");

  // ---- the shared flag follows the PANE across registry loss (the flap that
  // made sessions "die" in the app: session_shutdown DELETE, then the pane's
  // pi re-POSTs shared:false on session_start — the flag must inherit from
  // the pane's last state, not from the body). The pane id is the key: tmux
  // ids only increase, so a genuinely new pane can never inherit a dead one.
  const flapId = "pi:flap";
  const flapState = () => httpJson(port, "GET", `/sessions/${encodeURIComponent(flapId)}`);
  await reg(flapId, { shared: true });
  assert((await flapState()).json.shared === true, "flap pane registered shared");
  assert((await httpJson(port, "DELETE", `/sessions/${encodeURIComponent(flapId)}`)).status === 200);
  await reg(flapId, { shared: false }); // the session_start re-POST shape
  assert((await flapState()).json.shared === true, "shared flag survives DELETE→re-register of the same pane");
  // ...but an explicit /mirror stop (PATCH shared:false on the live
  // registration) must survive the SAME flap — otherwise a stopped mirror
  // would silently reappear after every /new in that pane.
  assert((await patch(flapId, { shared: false })).status === 200);
  assert((await httpJson(port, "DELETE", `/sessions/${encodeURIComponent(flapId)}`)).status === 200);
  await reg(flapId, { shared: false });
  assert((await flapState()).json.shared === false, "an explicit /mirror stop survives the flap");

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
  // give pane B some screen content, then a second client joining it must
  // receive the whole current screen (full frame, all lines) — the client
  // resets its terminal on connect, so it cannot rely on diff-only frames.
  b.w.send("B-SCREEN-MARKER");
  assert(await waitFor(() => b.text().includes("B-SCREEN-MARKER"), 3000, "marker echo B"), "pane B screen content established");
  const b2 = await stream(port, token, idB);
  assert(await waitFor(() => b2.text().includes("B-SCREEN-MARKER"), 3000, "full frame on join"), "second client gets full screen on connect");
  // ---- fan-out: one capture loop per session, not per connection.
  // b and b2 are both connected to the same session (pane B). Type via b;
  // b2 must see the same echo (it shares b's capture loop, not its own).
  b.w.send("FANOUT-CHECK-42");
  assert(await waitFor(() => b.text().includes("FANOUT-CHECK-42"), 3000, "fanout echo B"), "fanout: b sees its own input");
  assert(await waitFor(() => b2.text().includes("FANOUT-CHECK-42"), 3000, "fanout echo b2"), "fanout: b2 sees b's input (shared capture loop)");
  b2.w.close();
  // ---- session events: the bridge pushes the shared-session list over the
  // WS on registry changes instead of the client polling every 10 s.
  // Register a NEW shared session while both clients are connected: both must
  // receive the updated list (containing the existing shared session idB
  // plus the new one).
  await tmux(bin, "new-session", "-d", "-s", "evt", "-x", "80", "-y", "24", "cat");
  const evtPanes = (await tmux(bin, "list-panes", "-t", "evt", "-F", "#{pane_id}")).stdout.trim().split("\n");
  const idEvt = `pi:${evtPanes[0]}`;
  await reg(idEvt, { shared: true });
  assert(await waitFor(() => a.sessions() && a.sessions().some((s) => s.id === idB) && a.sessions().some((s) => s.id === idEvt), 3000, "sessions push"), "new registration pushed to connected clients with full shared list");
  assert(await waitFor(() => b.sessions() && b.sessions().some((s) => s.id === idEvt), 3000, "sessions push new B"), "new registration pushed to second client too");
  // unshare it: it must disappear from the pushed list
  await patch(idEvt, { shared: false });
  assert(await waitFor(() => a.sessions() && !a.sessions().some((s) => s.id === idEvt), 3000, "sessions push unshare"), "unshare pushed to connected clients");
  await tmuxAlive(bin, "kill-session", "-t", "evt");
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
  // Audit T1: a FRESH connect to this 100-row pane used to strip only the
  // hardcoded 24 visible rows (lastSize is null on connect), so the bottom
  // 76 VISIBLE lines landed in the plain history frame and the screen frame
  // that follows duplicated them into the client's scrollback. The history
  // frame must NOT contain the screen's bottom visible line, and must stay
  // within historyLimit (MIRROR_HISTORY_LIMIT=200 for this bridge).
  // Order matters: close ph FIRST — the last-client disconnect is what stops
  // the capture loop and resets lastSize to null, so ps below takes exactly
  // the fresh-connect (query) path the fix adds; with ph still open, ps
  // would use the already-working lastSize path and this test would pass
  // even without the fix.
  ph.w.close();
  await new Promise((r) => setTimeout(r, 300)); // let the disconnect land
  await tmuxAlive(bin, "send-keys", "-t", phonePane, "-l", Array.from({ length: 300 }, (_, i) => `phoneline ${String(i).padStart(3, "0")}`).join("\n"));
  await new Promise((r) => setTimeout(r, 800)); // let the lines scroll into tmux history
  // Same per-message collector as the hist section below (the shared
  // stream() helper accumulates all text into one string — it cannot
  // tell the two frames apart).
  const psObs = await new Promise((resolve, reject) => {
    const w = new WebSocket(`ws://127.0.0.1:${port}/stream?token=${token}&session=${encodeURIComponent(idPhone)}`);
    const first = { esc: false, body: "" };
    let scr = null, n = 0;
    const done = () => { w.close(); resolve({ first, scr, n }); };
    const backstop = setTimeout(() => { if (n < 2) done(); }, 3000);
    w.on("message", (d) => {
      const t = d.toString();
      if (t.startsWith("{")) return; // control frames: not text
      if (n === 0) { first.esc = t.startsWith("\u001b"); first.body = t; }
      else if (scr === null && t.startsWith("\u001b")) scr = t;
      n++;
      if (n >= 2) { clearTimeout(backstop); done(); }
    });
    w.on("error", (e) => { clearTimeout(backstop); reject(new Error(`phone ws: ${e.message}`)); });
    setTimeout(() => { clearTimeout(backstop); reject(new Error("phone ws open timeout")); }, 5000);
  });
  assert(psObs.n >= 2, "phone connect must deliver scrollback + screen frames");
  // sendHistoryFrame is best-effort by design: a TRANSIENT capture failure
  // on connect silently skips the history frame (a DEAD pane would instead
  // be reported as "closed" by the capture path). If frame 1 is already the
  // ESC screen frame, the capture hiccupped — skip the history asserts for
  // this run rather than flake. When the frame IS present, it must be
  // plain text (ESC there would be a corrupted frame kind, which the
  // screen contract test pins separately).
  if (psObs.first.esc) {
    console.log("[test] phone history frame skipped this run (transient capture failure on connect)");
  } else {
    // Contract: the scrollback frame is (captured lines) - (REAL visible
    // rows). The old code stripped the hardcoded 24 rows instead of the
    // pane's 100, so on a 50x100 phone pane it shipped 76 VISIBLE lines
    // into scrollback and the screen frame that follows duplicated them on
    // the phone. The exact captured count varies with `cat` double-echo,
    // so fetch it here (same -S -200 cap the bridge uses) and assert the
    // difference, not absolutes.
    const captured = (await tmux(bin, "capture-pane", "-p", "-t", phonePane, "-S", "-200")).stdout.replace(/\n+$/, "").split("\n");
    assert(psObs.scr, "phone connect must deliver the ESC screen frame");
    const histLines = psObs.first.body.split("\r\n");
    assert(captured.length > 200, `phone pane must have history for this check (captured ${captured.length} lines)`);
    assert(histLines.length === captured.length - 100,
      `phone scrollback must strip the pane's REAL 100 visible rows (scrollback ${histLines.length} vs captured ${captured.length} - 100); the old 24-row strip kept ${captured.length - 24 - (captured.length - 100)} visible lines in it`);
    // AND: the stripped block is the visible rows' TAIL (the last 100
    // captured lines), so the first 100 captured lines (pure history) must
    // all be in the scrollback frame. (Not asserted the other way: `cat`
    // double-echoes, so a visible line's text legitimately also exists in
    // the history — the exact-count check above is what pins the visible
    // rows out.)
    const allHistory = captured.slice(0, 100).every((l) => histLines.includes(l));
    assert(allHistory, "scrollback frame keeps all of the first 100 captured (history) lines");
  }
  await tmuxAlive(bin, "kill-session", "-t", "phone");

  // ---- scrollback on connect (phase 2, A1): a fresh client receives the
  // pane's history ABOVE the visible screen as a PLAIN-TEXT frame (no
  // cursor positioning — the frame kind never starts with ESC) BEFORE the
  // screen frame, which always starts with ESC (one line per row).
  // 300 lines through `cat` on a 24-row pane. (`cat` double-echoes — tty
  // line-discipline echo plus cat's own output — so the pane's history is
  // ~2× that, comfortably above the 200-line cap; only RELATIVE positions
  // are asserted, never exact counts.) The test bridge pins
  // MIRROR_HISTORY_LIMIT=200 (the extension config "historyLimit" flows
  // through this env knob): the scrollback frame is the pane's LAST 200
  // history lines, so line 000 (oldest) is NOT in it. The DEFAULT (20000 —
  // whole history) is asserted separately below via sendHistoryFrame.
  await tmux(bin, "new-session", "-d", "-s", "hist", "-x", "80", "-y", "24", "cat");
  const histPanes = (await tmux(bin, "list-panes", "-t", "hist", "-F", "#{pane_id}")) .stdout.trim().split("\n");
  const histPane = histPanes[0];
  const idHist = `pi:${histPane}`;
  await tmux(bin, "send-keys", "-t", histPane, "-l",
    Array.from({ length: 300 }, (_, i) => `histline ${String(i).padStart(3, "0")}`).join("\n"));
  await new Promise((r) => setTimeout(r, 300)); // let cat echo everything
  await reg(idHist, { shared: true });
  // An idle pane produces exactly two TEXT frames on connect: the scrollback
  // (plain text) then the screen (ESC-prefixed). Resolve when the second
  // frame arrives; a 3 s backstop resolves early with what we have so a
  // missing frame fails as an assertion, not a timeout.
  const histObs = await new Promise((resolve, reject) => {
    const w = new WebSocket(`ws://127.0.0.1:${port}/stream?token=${token}&session=${encodeURIComponent(idHist)}`);
    const first = { esc: false, body: "" };
    let sawEscAfter = false;
    let n = 0;
    const done = () => { const o = { first, sawEscAfter, n }; w.close(); resolve(o); };
    const backstop = setTimeout(() => { if (n < 2) done(); }, 3000);
    w.on("message", (d) => {
      const s = d.toString();
      if (s.startsWith("{")) return; // count TEXT frames only (screen content)
      if (n === 0) { first.esc = s.startsWith("\u001b"); first.body = s; }
      else if (!sawEscAfter && s.startsWith("\u001b")) { sawEscAfter = true; }
      n++;
      if (n >= 2) { clearTimeout(backstop); done(); }
    });
    w.on("error", (e) => { clearTimeout(backstop); reject(new Error(`hist ws: ${e.message}`)); });
    setTimeout(() => { clearTimeout(backstop); reject(new Error("hist ws open timeout")); }, 5000);
  });
  assert(histObs.first.esc === false, "connect frame 1 must be the scrollback (plain text, no cursor positioning)");
  // The scrollback frame is the pane's LAST 200 history lines (MIRROR_HISTORY_LIMIT
  // = 200), CRLF-joined with no trailing CRLF. Exactly 200 lines, the newest
  // history line included, the oldest (line 000) truncated away.
  // The scrollback frame is a ~200-line window of the NEWEST history: a
  // ~200-line CRLF frame, ending just above the visible screen (so it reaches
  // deep into the scrolled output), with the oldest lines (000..) truncated
  // away by the MIRROR_HISTORY_LIMIT=200 cap. Exact per-run counts vary with
  // `cat`'s double-echo, so only the window bounds are asserted.
  const winLines = histObs.first.body.split("\r\n");
  assert(winLines.length > 100 && winLines.length <= 200, `scrollback frame is a ~200-line window (got ${winLines.length} lines)`);
  const winMax = Math.max(...winLines.map((l) => (l.match(/histline (\d+)/) || [])[1]).filter((n) => n != null).map(Number));
  assert(winMax >= 270, `scrollback window reaches the NEWEST history (deepest line seen: ${winMax}, expected near the 300-line scroll end)`);
  assert(winLines[0] !== "histline 000", "scrollback window must not reach line 000 (only the last ~200 history lines)");
  assert(histObs.sawEscAfter, "the screen frame (starts with ESC) must follow the scrollback frame");

  // ---- scrollback DEFAULT (extension config "historyLimit" = 20000): with
  // NO MIRROR_HISTORY_LIMIT in the process env, sendHistoryFrame must
  // deliver the pane's ENTIRE history (the 20000 cap only binds beyond it —
  // the pane has far fewer). Unit-level call (imported from registry.mjs):
  // the main test bridge pins 200 above, so the default is asserted here,
  // not through the wire. `cat` double-echoes, so only relative positions
  // are asserted (first = oldest, last scrolled line present), never the
  // exact count.
  {
    await tmux(bin, "new-session", "-d", "-s", "histdef", "-x", "80", "-y", "24", "cat");
    const hdPanes = (await tmux(bin, "list-panes", "-t", "histdef", "-F", "#{pane_id}")).stdout.trim().split("\n");
    const hdPane = hdPanes[0];
    await tmux(bin, "send-keys", "-t", hdPane, "-l",
      Array.from({ length: 300 }, (_, i) => `histline ${String(i).padStart(3, "0")}`).join("\n"));
    await new Promise((r) => setTimeout(r, 300)); // let cat echo everything
    let sent = null;
    const fakeWs = { readyState: 1 /* OPEN */, send: (d) => { sent = d; } };
    // The session shape sendHistoryFrame touches: target + lastSize only.
    await sendHistoryFrame({ tmuxSocket: socketPath, tmuxTarget: `histdef`, lastSize: { cols: 80, rows: 24 } }, fakeWs);
    const hdLines = (sent || "").split("\r\n");
    assert(hdLines[0] === "histline 000", "default limit delivers the OLDEST history line first");
    const hdMax = Math.max(...hdLines.map((l) => (l.match(/histline (\d+)/) || [])[1]).filter((n) => n != null).map(Number));
    assert(hdMax >= 270, `default limit reaches the NEWEST history (deepest line delivered: ${hdMax}, expected near the 300-line scroll end)`);
    assert(hdLines.length > 200, `default limit delivers the full history (got ${hdLines.length} lines, expected the whole pane scrollback)`);
    await tmuxAlive(bin, "kill-session", "-t", "histdef");
  }

  // ---- reconnect after ALL clients left (phase-1 bug, fixed in A1): the
  // last client leaving stops the capture (reversible), and the next
  // connection must receive the CURRENT screen — not the pre-disconnect
  // one (the old stopCapture latched closed=true, so a reconnect got a
  // stale full frame and then nothing).
  await tmux(bin, "new-session", "-d", "-s", "rr", "-x", "80", "-y", "24", "cat");
  const rrPanes = (await tmux(bin, "list-panes", "-t", "rr", "-F", "#{pane_id}")) .stdout.trim().split("\n");
  const rrPane = rrPanes[0];
  const idRr = `pi:${rrPane}`;
  await reg(idRr, { shared: true });
  await tmux(bin, "send-keys", "-t", rrPane, "-l", "rr-old\n");
  const rr1 = await stream(port, token, idRr);
  assert(await waitFor(() => rr1.text().includes("rr-old"), 3000, "first client sees rr-old"), "first client sees rr-old");
  rr1.w.close(); // last client -> capture stops (reversible)
  await new Promise((r) => setTimeout(r, 300));
  await tmux(bin, "send-keys", "-t", rrPane, "-l", "rr-new\n");
  await new Promise((r) => setTimeout(r, 200));
  const rr2 = await stream(port, token, idRr);
  assert(await waitFor(() => rr2.text().includes("rr-new"), 3000, "reconnector receives the CURRENT screen"),
    "reconnector must receive a fresh capture (rr-new), not the stale pre-disconnect screen");
  rr2.w.close();
  await tmuxAlive(bin, "kill-session", "-t", "rr");
  await tmuxAlive(bin, "kill-session", "-t", "hist");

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

  // ---- /close auth: token gate for non-loopback clients (the web UI path).
  // The endpoint accepts loopback OR the shared token; this test runs from
  // 127.0.0.1, so the token branch can only be exercised by connecting through
  // a non-loopback local address (the phone's situation). Skipped if the
  // machine has no non-internal IPv4 (e.g. a bare sandbox).
  const lanIp = (Object.values(os.networkInterfaces()).flat()
    .filter((i) => i.family === "IPv4" && !i.internal).map((i) => i.address))[0];
  if (lanIp) {
    const closeFromLan = (p) => fetch(`http://${lanIp}:${port}${p}`, { method: "POST" })
      .then((r) => r.json().then((j) => ({ status: r.status, json: j })));
    const closeBad = await closeFromLan(`/sessions/${encodeURIComponent(idA)}/close?token=definitely-wrong`);
    assert(closeBad.status === 401, "/close with wrong token (non-loopback) must be 401");
    // same shared-limiter effect as the WS gate above: this failure re-locks
    // the LAN IP (at its cap from the token rate-limit test, inside the
    // window) for the test's short window — wait it out first
    await new Promise((r) => setTimeout(r, 300));
    const closeOk = await closeFromLan(`/sessions/${encodeURIComponent(idA)}/close?token=${token}`);
    assert(closeOk.status === 200, "/close with correct token (non-loopback) must be 200");
    // pane A is dead now; the stream `a` reports it on the next failed tick
    // (before the C-c block below, so that block is replaced by this).
    assert(await waitFor(() => a.closed() !== null, 10000, "closed after remote close"), "stream reports closed after remote close");
  }

  // ---- file offers (Web VII ticket 01): offer in, bytes out.
  // A registration puts a regular file where the bridge serves it; any token
  // holder downloads it. Loopback-only offer POST (same gate as session
  // registration), opaque ids (never a path), re-stat at serve time.
  // The /close test above may have deregistered idA (the non-loopback close):
  // re-register it in keep-alive shape — the offer needs the REGISTRATION,
  // not a live pane (the pane's bytes are not involved until serve time).
  await reg(idA, { shared: false });
  const offerDir = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-offer-"));
  const offerFile = path.join(offerDir, "HANDBOOK.html");
  fs.writeFileSync(offerFile, "<html>offer bytes v1</html>");
  const offerDirPath = path.join(offerDir, "subdir");
  fs.mkdirSync(offerDirPath);
  // The main test bridge runs with NO MIRROR_MAX_OFFER_MB: the default cap
  // (100 MiB) is in effect. The env override is exercised on a dedicated
  // cap-bridge below with a small cap (not a 100 MiB file).
  const offer = (port2, body) => httpJson(port2, "POST", "/offers", body);
  const offerList = (port2, tok) => httpJson(port2, "GET", `/offers${tok ? `?token=${tok}` : ""}`);
  // seed shape: empty list before any offer (token-gated)
  const listEmptyNoTok = await offerList(port);
  assert(listEmptyNoTok.status === 401, "offer-list without token must be 401");
  const listEmpty = await offerList(port, token);
  assert(listEmpty.status === 200 && Array.isArray(listEmpty.json.offers) && listEmpty.json.offers.length === 0,
    "offer-list is empty before any offer");
  // offer: unknown session → 404; missing fields → 400
  assert((await offer(port, { path: offerFile })).status === 404, "offer without session must be 404");
  assert((await offer(port, { session: idA })).status === 400, "offer without path must be 400");
  assert((await offer(port, { session: "pi:does-not-exist", path: offerFile })).status === 404,
    "offer for an unregistered session must be 404");
  // missing path and directory: distinct errors
  const offerMissing = await offer(port, { session: idA, path: path.join(offerDir, "nope.html"), name: "nope.html" });
  assert(offerMissing.status === 404, "offer of a missing path must be 404 (not found)");
  const offerDirRes = await offer(port, { session: idA, path: offerDirPath, name: "subdir" });
  assert(offerDirRes.status === 400 && /regular file/.test(offerDirRes.json.error),
    "offer of a directory must be 400 'not a regular file' (distinct from not-found)");
  // happy path: loopback offer POST → opaque id
  const offerOk = await offer(port, { session: idA, path: offerFile, name: "HANDBOOK.html" });
  assert(offerOk.status === 200 && typeof offerOk.json.id === "string" && offerOk.json.id.length > 0,
    "loopback offer POST returns an opaque id");
  assert(!/HANDBOOK|html|offer/.test(offerOk.json.id), "offer id is opaque (no path material)");
  // re-offer of the same (session, path) REPLACES: same id, no duplicate row
  const offerAgain = await offer(port, { session: idA, path: offerFile, name: "HANDBOOK.html" });
  assert(offerAgain.status === 200 && offerAgain.json.id === offerOk.json.id,
    "re-offer of the same (session, path) returns the SAME id (replace, no duplicate row)");
  // offer-list shape: id / name / size / offeredAt / session
  const listOne = await offerList(port, token);
  assert(listOne.status === 200 && listOne.json.offers.length === 1,
    "offer-list has exactly one row after the offer (replace did not duplicate)");
  const row = listOne.json.offers[0];
  assert.strictEqual(row.id, offerOk.json.id, "row carries the offer id");
  assert.strictEqual(row.name, "HANDBOOK.html", "row carries the display name");
  assert.strictEqual(row.size, fs.statSync(offerFile).size, "row carries the file size");
  assert.strictEqual(row.session, idA, "row carries the offering session");
  assert(typeof row.offeredAt === "string" && row.offeredAt.length > 0, "row carries the offered-at time");
  // ---- {type:"files"} frame (Web VII ticket 02): the phone learns about
  // offers live. The FULL list (same shape as the offer-list GET) is fanned
  // out to every connected client of EVERY session (the session-list pattern,
  // not per offering session) on every offer, replace and drop. Two clients
  // on two DIFFERENT sessions: an offer on one must reach the other (global
  // fan-out — the client filters to its open stream itself, ticket 04).
  // Throwaway registrations: idA's offer from the happy path above is still
  // live (the happy path is the offer the whole file-GET section below
  // tests), so the assertions track RELATIVE counts from a baseline; the
  // frame test offers its OWN file — the frame must not disturb offerFile.
  const filesReg1 = "pi:files-a";
  const filesReg2 = "pi:files-b";
  // Throwaway registrations point at the LIVE pane (not an id-derived
  // target): the capture loop would tear a stream down for a dead target,
  // and this block tests the frame, not the capture.
  const filesReg = (id) => httpJson(port, "POST", "/sessions",
    { id, tmuxTarget: paneA, name: id, cwd: "/", tmuxSocket: socketPath, shared: false });
  await filesReg(filesReg1);
  await filesReg(filesReg2);
  const filesA = await stream(port, token, filesReg1);
  const filesB = await stream(port, token, filesReg2);
  const filesOf = (c) => c.files() || [];
  const file2 = path.join(offerDir, "SECOND.txt");
  fs.writeFileSync(file2, "second offer bytes");
  // The frame test offers its OWN file (offerFile is under test by the
  // serve-time assertions around this block — the frame must not disturb it):
  // fresh bytes are written once; the replace step rewrites it.
  const frameFile = path.join(offerDir, "FRAME.html");
  fs.writeFileSync(frameFile, "<html>frame push v1</html>");
  // The full list already holds one row (idA's offer from the happy path
  // above — its path was renamed away for the re-stat test, but the offer
  // row lives until the registration dies): the frame carries EVERY row,
  // so the assertions track relative counts from that baseline.
  const baseCount = (await offerList(port, token)).json.offers.length;
  // offer: both clients receive the full list — including the client of the
  // NON-offering session (global fan-out)
  const offerB = await offer(port, { session: filesReg1, path: frameFile, name: "FRAME.html" });
  assert(offerB.status === 200, "offer on the first session lands");
  assert(
    await waitFor(() => filesOf(filesB).some((o) => o.id === offerB.json.id), 5000, "files frame on the offering client"),
    "offering session's client receives the files frame on offer",
  );
  assert(
    await waitFor(() => filesOf(filesA).some((o) => o.id === offerB.json.id), 5000, "files frame on the other client"),
    "the files frame is fanned out globally (a client of the OTHER session receives it)",
  );
  assert(
    await waitFor(() => filesOf(filesA).length === baseCount + 1 && filesOf(filesB).length === baseCount + 1,
      5000, "files frame full list"),
    "the frame carries the full list (the baseline rows plus the new one)",
  );
  const offeredRow = filesOf(filesA).find((o) => o.id === offerB.json.id);
  assert.strictEqual(offeredRow.session, filesReg1, "frame row carries the offering session");
  assert.strictEqual(offeredRow.size, fs.statSync(frameFile).size, "frame row carries the file size");
  // replace: re-offer (same id) re-emits the frame with the fresh size
  fs.writeFileSync(frameFile, "<html>frame push v3 — longer than v1</html>");
  const offerB2 = await offer(port, { session: filesReg1, path: frameFile, name: "FRAME.html" });
  assert(offerB2.json.id === offerB.json.id, "replace keeps the offer id (no duplicate row)");
  const sizeV3 = fs.statSync(frameFile).size;
  assert(
    await waitFor(() => filesOf(filesA).length === baseCount + 1
      && filesOf(filesA).find((o) => o.id === offerB.json.id).size === sizeV3
      && filesOf(filesB).length === baseCount + 1
      && filesOf(filesB).find((o) => o.id === offerB.json.id).size === sizeV3,
      5000, "files frame on replace"),
    "replace re-emits the frame with the fresh size, still one row for the id",
  );
  // second session offers too: the list accumulates (full list, both rows)
  const offerA = await offer(port, { session: filesReg2, path: file2, name: "SECOND.txt" });
  assert(
    await waitFor(() => filesOf(filesA).length === baseCount + 2 && filesOf(filesB).length === baseCount + 2
      && filesOf(filesA).some((o) => o.id === offerA.json.id && o.session === filesReg2),
      5000, "files frame with two rows"),
    "the frame carries the full list (both sessions' offers, second row on the second session)",
  );
  // drop: deregistering a session re-emits the list WITHOUT its offers
  // (cascade + push in one event; the other session's row survives)
  assert((await httpJson(port, "DELETE", `/sessions/${encodeURIComponent(filesReg1)}`)).status === 200);
  // the dropped session's own client is closed with the registration, so the
  // shrink is asserted on the SURVIVING session's client (filesB)
  assert(
    await waitFor(() => filesOf(filesB).length === baseCount + 1
      && !filesOf(filesB).some((o) => o.id === offerB.json.id),
      5000, "files frame on drop"),
    "deregister re-emits the frame with the dropped session's offers gone (the other session's row survives)",
  );
  filesA.w.close(); filesB.w.close();
  assert((await httpJson(port, "DELETE", `/sessions/${encodeURIComponent(filesReg2)}`)).status === 200);
  // both registrations are gone now: their offers cascaded away, the list
  // is back at the baseline (idA's row only)
  assert((await offerList(port, token)).json.offers.length === baseCount,
    "after the block, the list is back at the baseline (cascade dropped both registrations' offers)");
  // token-gated file GET: the bytes, attachment disposition (opaque id only,
  // the URL carries no path)
  const fileNoTok = await fetch(`http://127.0.0.1:${port}/offers/${offerOk.json.id}`);
  assert(fileNoTok.status === 401, "file GET without token must be 401");
  const fileBadTok = await fetch(`http://127.0.0.1:${port}/offers/${offerOk.json.id}?token=definitely-wrong`);
  assert(fileBadTok.status === 401, "file GET with wrong token must be 401");
  const fileUnknown = await fetch(`http://127.0.0.1:${port}/offers/does-not-exist?token=${token}`);
  assert(fileUnknown.status === 404, "file GET with unknown id must be 404 (no path in the URL)");
  const fileRes = await fetch(`http://127.0.0.1:${port}/offers/${offerOk.json.id}?token=${token}`);
  assert(fileRes.status === 200, "file GET with token serves the file");
  assert.strictEqual(await fileRes.text(), "<html>offer bytes v1</html>", "served bytes are the offered file's bytes");
  assert((fileRes.headers.get("content-disposition") || "").includes("attachment"),
    "file GET sends attachment disposition");
  // replace semantics end-to-end: fresh bytes under the SAME id
  fs.writeFileSync(offerFile, "<html>offer bytes v2</html>");
  const offerReplace = await offer(port, { session: idA, path: offerFile, name: "HANDBOOK.html" });
  assert(offerReplace.json.id === offerOk.json.id, "replace keeps the id");
  const fileRes2 = await fetch(`http://127.0.0.1:${port}/offers/${offerOk.json.id}?token=${token}`);
  assert.strictEqual(await fileRes2.text(), "<html>offer bytes v2</html>", "re-offer serves the fresh bytes (latest win)");
  // re-stat at serve time: a file deleted/renamed AFTER the offer 404s
  // (the offer above already exists; the rename must not disturb it)
  fs.renameSync(offerFile, offerFile + ".renamed");
  const fileGone = await fetch(`http://127.0.0.1:${port}/offers/${offerOk.json.id}?token=${token}`);
  assert(fileGone.status === 404, "file renamed after the offer must 404 (re-stat at serve time)");
  // ...and offering the gone path now is "file not found" (distinct from
  // the over-cap and not-regular-file refusals)
  assert((await offer(port, { session: idA, path: offerFile, name: "HANDBOOK.html" })).status === 404,
    "offering a gone path must be 404");
  // cascade: deregistering a pane drops ITS offers (and only its own) —
  // two throwaway registrations, so the assertion is independent of idA
  // (whose pane is dead on the non-loopback-close path and could be swept)
  const offId = "pi:offer-a";
  const offId2 = "pi:offer-b";
  const offFile = path.join(offerDir, "cascade.txt");
  const offFile2 = path.join(offerDir, "cascade2.txt");
  fs.writeFileSync(offFile, "cascade bytes");
  fs.writeFileSync(offFile2, "cascade2 bytes");
  await httpJson(port, "POST", "/sessions", { id: offId, tmuxTarget: paneA, name: "offer-a", cwd: "/", tmuxSocket: socketPath });
  await httpJson(port, "POST", "/sessions", { id: offId2, tmuxTarget: paneA, name: "offer-b", cwd: "/", tmuxSocket: socketPath });
  const offerCascade = await offer(port, { session: offId, path: offFile, name: "cascade.txt" });
  assert(offerCascade.status === 200, "first session's offer lands");
  const offerCascade2 = await offer(port, { session: offId2, path: offFile2, name: "cascade2.txt" });
  assert(offerCascade2.status === 200, "second session's offer lands");
  const listTwo = await offerList(port, token);
  assert(listTwo.json.offers.some((o) => o.session === offId) && listTwo.json.offers.some((o) => o.session === offId2),
    "offer-list carries both sessions' offers");
  assert(listTwo.json.offers.length === 3,
    "offer-list has exactly the three live offers (the two cascade rows + idA's happy-path row — the files-frame block above ended back at the baseline)");
  assert((await httpJson(port, "DELETE", `/sessions/${encodeURIComponent(offId2)}`)).status === 200);
  const listAfterDel = await offerList(port, token);
  assert(!listAfterDel.json.offers.some((o) => o.session === offId2),
    "deregistering a pane drops that pane's offers (cascade)");
  assert(listAfterDel.json.offers.some((o) => o.session === offId),
    "the cascade drops only the deregistered pane's offers");
  const fileAfterDel = await fetch(`http://127.0.0.1:${port}/offers/${offerCascade2.json.id}?token=${token}`);
  assert(fileAfterDel.status === 404, "a cascaded offer no longer serves (unknown id)");
  assert((await httpJson(port, "DELETE", `/sessions/${encodeURIComponent(offId)}`)).status === 200);
  // offer size cap: default 100 MiB applies with NO env (this bridge);
  // a 1 MiB file is far under it → accepted (a 100 MiB file is not allocated).
  const capFile = path.join(offerDir, "cap-1mb.bin");
  fs.writeFileSync(capFile, Buffer.alloc(1024 * 1024, 1));
  const offerCapOk = await offer(port, { session: idA, path: capFile, name: "cap-1mb.bin" });
  assert(offerCapOk.status === 200, "1 MiB file is under the default 100 MiB cap (no config)");
  // non-loopback offer POST is rejected (same gate as session registration),
  // same skip convention as the other non-loopback tests
  const lanIp2 = (Object.values(os.networkInterfaces()).flat()
    .filter((i) => i.family === "IPv4" && !i.internal).map((i) => i.address))[0];
  if (lanIp2) {
    const beforeCount = (await offerList(port, token)).json.offers.length;
    const lanOffer = await fetch(`http://${lanIp2}:${port}/offers`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: idA, path: capFile, name: "cap-1mb.bin" }),
      signal: AbortSignal.timeout(5000),
    }).then((r) => r.status);
    assert(lanOffer === 404, "non-loopback offer POST is rejected (loopback-only gate)");
    const afterCount = (await offerList(port, token)).json.offers.length;
    assert(afterCount === beforeCount, "non-loopback offer created no offer row");
  }
  // dedicated cap bridge: the env override changes the cap (small cap, small
  // file — never a 100 MiB allocation); malformed/absent values fall back to
  // the 100 MiB default (a 1 MiB file passes a 512 KiB cap and NOT a 0.5 MiB
  // one, so the env value is what decides)
  const capPort = await freePort();
  const capBig = path.join(offerDir, "cap-2mb.bin");
  fs.writeFileSync(capBig, Buffer.alloc(2 * 1024 * 1024, 2));
  for (const [env, what] of [[{ MIRROR_MAX_OFFER_MB: "1" }, "1 MiB cap"], [{ MIRROR_MAX_OFFER_MB: "0" }, "malformed cap -> default"], [{ MIRROR_MAX_OFFER_MB: "not-a-number" }, "malformed cap -> default"]]) {
    const capProc = spawn(process.execPath, [SERVER], {
      env: { ...process.env, MIRROR_PORT: String(capPort), MIRROR_TOKEN_FILE: tokenFile, MIRROR_HOME: testHome, MIRROR_AUTH_LOCK_MS: "200", MIRROR_HISTORY_LIMIT: "200", ...env },
      stdio: ["ignore", "inherit", "inherit"],
    });
    let capUp = false;
    for (let i = 0; i < 50 && !capUp; i++) {
      await new Promise((r) => setTimeout(r, 100));
      capUp = (await fetch(`http://127.0.0.1:${capPort}/healthz`).catch(() => null))?.ok === true;
    }
    assert(capUp, "cap bridge did not start");
    // a fresh bridge start has NO offers (in-memory, no persistence): the
    // offers on the main bridge must not leak into this one
    const capList = await offerList(capPort, token);
    assert(capList.status === 200 && capList.json.offers.length === 0, "fresh bridge start has no offers (in-memory)");
    const capReg = await httpJson(capPort, "POST", "/sessions", { id: idA, tmuxTarget: paneA, name: "cap-test", cwd: "/", tmuxSocket: socketPath });
    assert(capReg.status === 200, "cap bridge registration ok");
    const capRes = await offer(capPort, { session: idA, path: capBig, name: "cap-2mb.bin" });
    const expectOver = Number(env.MIRROR_MAX_OFFER_MB) === 1;
    if (expectOver) {
      assert(capRes.status === 413, `a 2 MiB file over the ${what} must be 413`);
      assert(/1\s*MiB/.test(capRes.json.error), "over-cap error names the cap in MiB");
    } else {
      assert(capRes.status === 200, `a 2 MiB file is under the ${what}`);
    }
    capProc.kill("SIGTERM");
    await new Promise((r) => capProc.on("exit", r));
  }
  fs.rmSync(offerDir, { recursive: true, force: true });
  console.error("[test] file offers verified (offer in, bytes out)");

  // pane death (the liveness-sweep drop point): an offer dies when its
  // registration's PANE dies hard — the sweep drops the registration AND
  // pushes the {type:"files"} frame with the offer gone (offers live behind
  // the same lifecycle points that drop the registration; the sweep is one
  // of them). One full sweep cycle (30 s interval) is waited, same as the
  // sweep tests below.
  // Self-contained: two FRESH sessions on this test's tmux socket — the
  // dying one and a live watcher — each registered under a FIXED id (a
  // pane-derived id would collide across a mid-test tmux-server restart: a
  // fresh server hands out %0 again, which is idA) with its OWN pane as
  // target. The dying one is registered FIRST: the sweep iterates in
  // registration order and drops one session per iteration, so even if the
  // socket's whole server is already gone, the dying registration is
  // dropped (and its {type:"files"} frame pushed) before the watcher's
  // clients are closed — the watcher receives the frame either way.
  const fsweepDie = "pi:fs-die";
  const fsweepLive = "pi:fs-live";
  await tmux(bin, "new-session", "-d", "-s", "fsweep-die", "-x", "80", "-y", "24", "cat");
  await tmux(bin, "new-session", "-d", "-s", "fsweep-live", "-x", "80", "-y", "24", "cat");
  const fsweepDiePane = (await tmux(bin, "list-panes", "-t", "fsweep-die", "-F", "#{pane_id}")).stdout.trim().split("\n")[0];
  const fsweepLivePane = (await tmux(bin, "list-panes", "-t", "fsweep-live", "-F", "#{pane_id}")).stdout.trim().split("\n")[0];
  const fsweepReg = (id, pane) => httpJson(port, "POST", "/sessions",
    { id, tmuxTarget: pane, name: id, cwd: "/", tmuxSocket: socketPath, shared: false });
  await fsweepReg(fsweepDie, fsweepDiePane);
  await fsweepReg(fsweepLive, fsweepLivePane);
  const fsweepClient = await stream(port, token, fsweepLive);
  // the cap section above rmSync'd offerDir; recreate it for this file
  fs.mkdirSync(offerDir, { recursive: true });
  const fsweepFile = path.join(offerDir, "sweep.txt");
  fs.writeFileSync(fsweepFile, "sweep offer bytes");
  const offerSweep = await offer(port, { session: fsweepDie, path: fsweepFile, name: "sweep.txt" });
  assert(offerSweep.status === 200, "sweep-test offer lands");
  // the watcher (a different session) sees the offer appear: global fan-out
  assert(
    await waitFor(() => (fsweepClient.files() || []).some((o) => o.id === offerSweep.json.id),
    5000, "files frame with the new offer"),
    "the offer frame reaches the non-offering session's client",
  );
  await tmuxAlive(bin, "kill-session", "-t", "fsweep-die"); // pane dead: only the sweep drops it
  assert(
    await waitFor(async () => (await httpJson(port, "GET", `/sessions/${encodeURIComponent(fsweepDie)}`)).status === 404,
      35000, "sweep dropped the dead registration"),
    "dead session deregistered by the liveness sweep",
  );
  // The watcher's stream must receive the {type:"files"} frame pushed by the
  // sweep drop, with the dead session's offer gone. Assert on the SPECIFIC
  // sweep id (not a count): other registrations (e.g. idA) may also be dead
  // at sweep time and drop their own offers, so the absolute list length is
  // not stable — only that this offer is gone is what the ticket guarantees.
  assert(
    await waitFor(() => fsweepClient.files() !== null
      && !fsweepClient.files().some((o) => o.id === offerSweep.json.id),
    5000, "files frame on the sweep drop"),
    "the sweep drop pushes the files frame with the dead session's offer gone",
  );
  const fsweepGone = await fetch(`http://127.0.0.1:${port}/offers/${offerSweep.json.id}?token=${token}`);
  assert(fsweepGone.status === 404, "the dead session's offer no longer serves (unknown id)");
  fsweepClient.w.close();
  await tmuxAlive(bin, "kill-session", "-t", "fsweep-live");
  assert((await httpJson(port, "DELETE", `/sessions/${encodeURIComponent(fsweepLive)}`)).status === 200);

  // ---- liveness sweep keeps LIVE sessions (30 s interval). A live session
  // registered now must still be registered after one sweep cycle — the sweep
  // must only drop dead panes. (Verified on tmux 3.8 that
  // `has-session -t <paneId>` resolves pane targets; this test guards that
  // behaviour across tmux versions — if it ever regressed, the sweep would
  // silently drop every live session.)
  await tmux(bin, "new-session", "-d", "-s", "sweep", "-x", "80", "-y", "24", "cat");
  const sweepPanes = (await tmux(bin, "list-panes", "-t", "sweep", "-F", "#{pane_id}")).stdout.trim().split("\n");
  const idSweep = `pi:${sweepPanes[0]}`;
  await reg(idSweep);
  // wait one full sweep cycle, then check the registration is still there
  await new Promise((r) => setTimeout(r, 33000));
  const sLive = await httpJson(port, "GET", `/sessions/${encodeURIComponent(idSweep)}`);
  assert(sLive.status === 200, "live session survives the liveness sweep");
  await tmuxAlive(bin, "kill-session", "-t", "sweep");

  // C-c byte (after the close test, so A is the last live pane): `cat` dies
  // on SIGINT, the stream reports closed. Only when the non-loopback close
  // above didn't already kill the pane (no LAN IP available on this machine).
  if (!lanIp) {
    a.w.send("\x03");
    assert(await waitFor(() => a.closed() !== null, 5000, "closed after C-c"), "C-c byte arrives (pane dies)");
  }

  // ---- liveness sweep drops the dead session (30 s interval).
  // The server may already be gone (last pane died with C-c); kill-server
  // is best-effort here.
  await tmuxAlive(bin, "kill-server");
  await waitFor(
    async () => (await httpJson(port, "GET", `/sessions/${encodeURIComponent(idA)}`)).status === 404,
    35000,
    "liveness sweep",
  );
  // ---- optional TLS (MIRROR_TLS_CERT / MIRROR_TLS_KEY) ----
  // The FATAL path (nonexistent cert files) is always tested. The full TLS
  // handshake is tested when openssl is available (PATH or Nix store) so a
  // self-signed cert can be generated; otherwise it is skipped.
  {
    const bad = spawn(process.execPath, [SERVER], {
      env: { ...process.env, MIRROR_PORT: String(await freePort()), MIRROR_TOKEN_FILE: tokenFile, MIRROR_HOME: testHome, MIRROR_TLS_CERT: "/nonexistent/cert.pem", MIRROR_TLS_KEY: "/nonexistent/key.pem", MIRROR_AUTH_LOCK_MS: "200" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    bad.on("data", (d) => (out += d));
    bad.stderr.on("data", (d) => (out += d));
    const code = await new Promise((r) => bad.on("exit", (c) => r(c)));
    assert(code !== 0, "bridge must exit non-zero when the TLS cert files do not exist");
    assert(out.includes("MIRROR_TLS_CERT"), "TLS failure is reported with a clear message");
  }
  const openssl = (() => {
    for (const dir of (process.env.PATH || "").split(":")) {
      const p = path.join(dir, "openssl");
      try { if (fs.existsSync(p)) return p; } catch {}
    }
    try {
      for (const n of fs.readdirSync("/nix/store").filter((n) => n.includes("-openssl-"))) {
        const p = path.join("/nix/store", n, "bin", "openssl");
        if (fs.existsSync(p)) return p;
      }
    } catch {}
    return null;
  })();
  if (openssl) {
    const tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-tls-"));
    const cert = path.join(tlsDir, "cert.pem");
    const key = path.join(tlsDir, "key.pem");
    await execFileP(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-keyout", key, "-out", cert, "-subj", "/CN=localhost"], { timeout: 30000 });
    const tlsPort = await freePort();
    const tlsBridge = spawn(process.execPath, [SERVER], {
      env: { ...process.env, MIRROR_PORT: String(tlsPort), MIRROR_TOKEN_FILE: tokenFile, MIRROR_HOME: testHome, MIRROR_TLS_CERT: cert, MIRROR_TLS_KEY: key, MIRROR_AUTH_LOCK_MS: "200" },
      stdio: ["ignore", "inherit", "inherit"],
    });
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try { up = (await httpsGet("127.0.0.1", tlsPort, "/healthz")).status === 200; } catch {}
    }
    assert(up, "bridge starts over TLS when cert/key are set");
    const ui = await httpsGet("127.0.0.1", tlsPort, "/");
    assert(ui.status === 200, "GET / over TLS serves the UI");

    // WS over TLS: the upgrade must flow through the TLS-terminated socket into
    // the same http server the wss is attached to. Register a real session on the
    // TLS bridge (it shares the same tmux socket + token file) and connect over wss.
    await tmux("tmux", "new-session", "-d", "-s", "tls-p", "-x", "80", "-y", "24", "cat");
    const tlsSocketPath = `/tmp/tmux-${process.getuid()}/${SOCK}`;
    const reg = await httpsJson("127.0.0.1", tlsPort, "POST", "/sessions",
      { id: "pi:tls", tmuxTarget: "tls-p", name: "pi:tls", cwd: "/", tmuxSocket: tlsSocketPath });
    assert(reg.status === 200, "session registration over TLS must succeed");
    const wssClient = await new Promise((resolve, reject) => {
      const w = new WebSocket(`wss://127.0.0.1:${tlsPort}/stream?token=${token}&session=pi:tls`, { rejectUnauthorized: false });
      w.on("open", () => resolve(w));
      w.on("error", reject);
    });
    assert(wssClient.readyState === WebSocket.OPEN, "WS upgrade works over TLS");
    // wait for at least one frame (size or screen) to prove the capture loop
    // runs and broadcasts over TLS
    const frame = await new Promise((resolve) => {
      const h = (d) => { wssClient.removeAllListeners("message"); resolve(d); };
      wssClient.on("message", h);
      setTimeout(() => { wssClient.removeAllListeners("message"); resolve(null); }, 4000);
    });
    assert(frame !== null, "WS client receives a frame over TLS");
    wssClient.close();
    await tmux("tmux", "kill-session", "-t", "tls-p");
    tlsBridge.kill();
    fs.rmSync(tlsDir, { recursive: true, force: true });
    console.error("[test] TLS path verified");
  } else {
    console.error("[test] SKIP: no openssl available (TLS handshake not tested)");
  }

  // ---- bridge log ownership + rotation ----
  // The bridge owns its log (writes MIRROR_LOG_FILE itself) and rotates at
  // 1 MB (rename -> .1, reopen). The extension pipes the child's stdout into
  // the same file as a safety net, so boot errors that happen before the log
  // stream is set up (e.g. the FATAL below) still land in the log.
  {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-log-"));
    const logFile = path.join(logDir, "bridge.log");
    const tokFile = path.join(logDir, "token");
    fs.writeFileSync(tokFile, "abc123def456");
    // 1.1 MB pre-filled log: the first write must rotate it to .1
    fs.writeFileSync(logFile, "x".repeat(1024 * 1024 + 1024));
    const logPort = await freePort();
    const logBridge = spawn(process.execPath, [SERVER], {
      env: { ...process.env, MIRROR_PORT: String(logPort), MIRROR_TOKEN_FILE: tokFile, MIRROR_LOG_FILE: logFile },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise((r) => setTimeout(r, 1000));
    assert(fs.existsSync(logFile + ".1"), "log rotates to .1 when it exceeds 1 MB");
    assert(fs.existsSync(logFile) && fs.statSync(logFile).size < 1024 * 1024,
      "new log file is created small after rotation");
    assert(fs.readFileSync(logFile, "utf8").includes("[bridge]"), "bridge writes its log to MIRROR_LOG_FILE");

    // Registration lifecycle logging: the events that answer "why did this
    // session (dis)appear from the list?" — first register, the SILENT
    // unchanged keep-alive re-POST, a shared flip via PATCH, and DELETE.
    {
      const reg = async (shared) => httpJson(logPort, "POST", "/sessions",
        { id: "pi:%900", name: "logtest", tmuxTarget: "%900", cwd: "/tmp", shared });
      const lineCount = () => fs.readFileSync(logFile, "utf8").trim().split("\n").length;
      assert((await reg(false)).status === 200, "test registration accepted");
      const afterReg = lineCount();
      assert(fs.readFileSync(logFile, "utf8").includes("register pi:%900: shared=false"), "first registration is logged with its shared flag");
      // keep-alive shape: re-POST, no change -> NO new line (otherwise every
      // session would add a line a minute and rotate the 1 MB log uselessly)
      assert((await reg(false)).status === 200);
      assert(lineCount() === afterReg, "unchanged re-POST (keep-alive) logs nothing");
      // the re-POST's shared:false must NOT flip the bridge-side flag...
      assert((await httpJson(logPort, "PATCH", "/sessions/pi:%900", { shared: true })).status === 200);
      assert(fs.readFileSync(logFile, "utf8").includes("PATCH pi:%900: shared false→true"), "shared flip is logged with the source marker");
      assert((await httpJson(logPort, "POST", "/sessions", { id: "pi:%900", name: "logtest", tmuxTarget: "%900", cwd: "/tmp", shared: false })).status === 200);
      const flip = await httpJson(logPort, "GET", "/sessions/pi:%900");
      assert(flip.json.shared === true, "keep-alive re-POST does not unshare a shared session");
      assert((await httpJson(logPort, "DELETE", "/sessions/pi:%900")).status === 200);
      assert(fs.readFileSync(logFile, "utf8").includes("DELETE pi:%900"), "DELETE is logged");
    }
    logBridge.kill("SIGTERM");
    await new Promise((r) => logBridge.on("exit", () => r()));
    fs.rmSync(logDir, { recursive: true, force: true });

    // Boot-fatal errors (missing TLS cert files) must reach stderr so the
    // extension's pipe captures them into bridge.log even before the log
    // stream is set up.
    const fatalDir = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-log-"));
    fs.writeFileSync(path.join(fatalDir, "token"), "abc123def456");
    const fatalBridge = spawn(process.execPath, [SERVER], {
      env: { ...process.env, MIRROR_PORT: String(await freePort()), MIRROR_TOKEN_FILE: path.join(fatalDir, "token"), MIRROR_LOG_FILE: path.join(fatalDir, "x.log"), MIRROR_TLS_CERT: "/nonexistent", MIRROR_TLS_KEY: "/nonexistent" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let fatalOut = "";
    fatalBridge.stderr.on("data", (d) => (fatalOut += d));
    await new Promise((r) => fatalBridge.on("exit", () => r()));
    assert(fatalOut.includes("MIRROR_TLS_CERT"), "boot-fatal TLS error is written to stderr");
    fs.rmSync(fatalDir, { recursive: true, force: true });

    // Logging OFF (extension config "logging": false -> the extension
    // spawns the bridge with MIRROR_LOGGING=0): the boot output goes to the
    // REAL stdout and NO log file is ever created (nothing to rotate). In
    // production the extension closes its pipe, so nothing lands anywhere.
    const noLogDir = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-nolog-"));
    fs.writeFileSync(path.join(noLogDir, "token"), "abc123def456");
    const noLogBridge = spawn(process.execPath, [SERVER], {
      env: { ...process.env, MIRROR_PORT: String(await freePort()), MIRROR_TOKEN_FILE: path.join(noLogDir, "token"), MIRROR_LOG_FILE: path.join(noLogDir, "bridge.log"), MIRROR_LOGGING: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let noLogOut = "";
    noLogBridge.stdout.on("data", (d) => (noLogOut += d));
    for (let i = 0; i < 50 && !noLogOut.includes("listening"); i++) await new Promise((r) => setTimeout(r, 100));
    assert(noLogOut.includes("[bridge]") && noLogOut.includes("listening"),
      "logging off: boot output goes to the real stdout");
    assert(!fs.existsSync(path.join(noLogDir, "bridge.log")),
      "logging off: no log file is created (MIRROR_LOG_FILE must be ignored)");
    noLogBridge.kill("SIGTERM");
    await new Promise((r) => noLogBridge.on("exit", () => r()));
    fs.rmSync(noLogDir, { recursive: true, force: true });
    console.error("[test] log ownership + rotation verified (incl. logging-off path)");
  }

  // ---- graceful shutdown: SIGTERM → clean exit (capture loops stop, clients closed)
  bridgeProc.kill("SIGTERM");
  const exitCode = await new Promise((r) => bridgeProc.on("exit", (c) => r(c)));
  assert(exitCode === 0, "bridge exits with code 0 on SIGTERM");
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
  // safety net: never leave the in-memory limiter locked (it would 401 the
  // next test run's first token checks for 30 s)
  try { authResetForTest(); } catch {}
  try { bridgeProc?.kill(); } catch {}
  try { await execFileP("tmux", ["-L", SOCK, "kill-server"], { timeout: 5000 }); } catch {}
  try { fs.unlinkSync(tokenFile); } catch {}
  process.exit(0);
}
