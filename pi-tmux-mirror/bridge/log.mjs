// Bridge log: the bridge owns its log file. Default is the runtime state dir
// passed by the extension (MIRROR_STATE_DIR/<...>/bridge.log — the extension
// dir's .runtime/); MIRROR_LOG_FILE overrides the exact file (tests); if
// neither is set (e.g. the bridge running standalone) it falls back to
// ~/.pi/mirror/bridge.log. It redirects console.log/console.error to
// an append stream and rotates at 1 MB (rename -> .1, reopen), so the log
// can't grow unbounded. The extension also pipes the child's stdout/stderr
// into the same file as a safety net for boot errors that happen before this
// stream is set up (e.g. a syntax error or missing dependency). Console is
// written only to the stream (not stdout), so the extension's pipe doesn't
// double-log the normal output.
//
// This module is imported by server.mjs and does the redirection at import
// time, so every subsequent console.* call in the process lands in the log.
//
// Logging can be switched OFF via the extension config ("logging": false in
// mirror.json — the extension passes MIRROR_LOGGING=0 at spawn). Then there is
// NO log file, NO rotation, and console.* go to the real stdout (the extension
// closes its pipe, so nothing is written anywhere). Note: with logging off,
// boot-fatal errors are visible nowhere — that is the trade the user opted
// into; the default is on for exactly this reason.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const LOGGING_ENABLED = (process.env.MIRROR_LOGGING ?? "1").trim().toLowerCase() !== "0" && (process.env.MIRROR_LOGGING ?? "1").trim().toLowerCase() !== "false";

export const LOG_FILE = LOGGING_ENABLED
  ? (process.env.MIRROR_LOG_FILE
    || (process.env.MIRROR_STATE_DIR ? path.join(process.env.MIRROR_STATE_DIR, "bridge.log") : null)
    || path.join(process.env.MIRROR_HOME || os.homedir(), ".pi", "mirror", "bridge.log"))
  : null;
const LOG_MAX_BYTES = 1024 * 1024; // 1 MB
let logStream = null;
function openLogStream() {
  if (!LOGGING_ENABLED || !LOG_FILE) return;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    logStream = fs.createWriteStream(LOG_FILE, { flags: "a" });
  } catch {
    logStream = null; // fall back to real stdout below
  }
}
function rotateLog() {
  if (!LOGGING_ENABLED || !LOG_FILE) return;
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) {
      if (logStream) logStream.close();
      fs.renameSync(LOG_FILE, LOG_FILE + ".1");
      logStream = fs.createWriteStream(LOG_FILE, { flags: "a" });
    }
  } catch {}
}
// Bind the original console methods BEFORE reassigning, so the fallback can
// still write to the real stdout (which the extension pipes into the log).
const _originalLog = console.log.bind(console);
const _originalError = console.error.bind(console);
const _originalWarn = console.warn.bind(console);
function logLine(kind, msg) {
  // UTC ISO timestamp on every line (ms precision): the log is the only
  // timeline of what the bridge did (registrations, seed, drops, auth), so
  // events can be placed relative to each other and to the extension's own
  // /mirror* actions. Multi-line messages get the timestamp on the first
  // line only — keep log messages single-line.
  const line = `${new Date().toISOString()} ${msg}`;
  if (logStream) {
    rotateLog();
    logStream.write(`${line}\n`);
  } else if (kind === "error") {
    _originalError(line);
  } else if (kind === "warn") {
    _originalWarn(line);
  } else {
    _originalLog(line);
  }
}
openLogStream();
console.log = (...args) => logLine("log", args.map(String).join(" "));
console.error = (...args) => logLine("error", args.map(String).join(" "));
console.warn = (...args) => logLine("warn", args.map(String).join(" "));

// The real stderr (pre-redirect) — used for boot-fatal errors that must reach
// the extension's pipe even before the log stream could be useful. Exported so
// server.mjs can write fatal messages to genuine stderr.
export const originalError = _originalError;
