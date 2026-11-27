// Bridge log: the bridge owns its log file (default ~/.pi/mirror/bridge.log,
// overridable via MIRROR_LOG_FILE). It redirects console.log/console.error to
// an append stream and rotates at 1 MB (rename -> .1, reopen), so the log
// can't grow unbounded. The extension also pipes the child's stdout/stderr
// into the same file as a safety net for boot errors that happen before this
// stream is set up (e.g. a syntax error or missing dependency). Console is
// written only to the stream (not stdout), so the extension's pipe doesn't
// double-log the normal output.
//
// This module is imported by server.mjs and does the redirection at import
// time, so every subsequent console.* call in the process lands in the log.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export const LOG_FILE = process.env.MIRROR_LOG_FILE || path.join(process.env.MIRROR_HOME || os.homedir(), ".pi", "mirror", "bridge.log");
const LOG_MAX_BYTES = 1024 * 1024; // 1 MB
let logStream = null;
function openLogStream() {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    logStream = fs.createWriteStream(LOG_FILE, { flags: "a" });
  } catch {
    logStream = null; // fall back to real stdout below
  }
}
function rotateLog() {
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
  if (logStream) {
    rotateLog();
    // No prefix: every message already carries its own "[bridge]" prefix.
    logStream.write(`${msg}\n`);
  } else if (kind === "error") {
    _originalError(msg);
  } else if (kind === "warn") {
    _originalWarn(msg);
  } else {
    _originalLog(msg);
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
