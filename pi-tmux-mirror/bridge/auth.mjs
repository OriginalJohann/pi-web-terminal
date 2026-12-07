// Auth for the bridge: the single shared secret and /auth rate limiting.
//
// The shared password IS the file content (~/.pi/mirror/token). It is read on
// every check so the user can change the password live: just overwrite the
// file, no bridge restart needed. The file is created with a random value only
// if it is missing entirely; an existing empty file means "password not set
// yet".
//
// Kept out of server.mjs: it is file I/O with no server state, so it can be
// imported and tested on its own (the same convention as screen.mjs /
// commands.mjs). The rate limiter is in-memory (a bridge restart clears it —
// acceptable for a LAN product).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// MIRROR_TOKEN_FILE override lets tests run against a throwaway token; the
// default is the real shared-password file (~/.pi/mirror/token).
export function resolveTokenFile() {
  return process.env.MIRROR_TOKEN_FILE || path.join(os.homedir(), ".pi", "mirror", "token");
}

// The shared password file. Live password changes still work without a
// restart: the file is watched by mtime, so any overwrite that updates
// mtime (every real write) is picked up on the next check. A write that
// lands in the SAME mtime tick would be missed until the next change —
// accepted: the rate limiter still caps brute force, and the file can
// always be re-written. statSync (cheap) on every check; readFileSync
// only on first sight or mtime change (audit T8: the old code re-read
// the file per request, so a hostile LAN client spinning wrong tokens
// spun the disk on every attempt).
let secretCache = { file: null, mtimeMs: -1, value: null };
export function currentSecret(tokenFile = resolveTokenFile()) {
  let st;
  try { st = fs.statSync(tokenFile); }
  catch { secretCache = { file: tokenFile, mtimeMs: -1, value: null }; return null; }
  if (secretCache.file === tokenFile && secretCache.mtimeMs === st.mtimeMs) return secretCache.value;
  let value = null;
  try {
    const t = fs.readFileSync(tokenFile, "utf8").trim();
    if (t.length >= 4) value = t;
  } catch {}
  secretCache = { file: tokenFile, mtimeMs: st.mtimeMs, value };
  return value;
}

// Create the secret file only if it is missing entirely. An existing empty
// file means "password not set yet" — we warn but do not generate a value
// (so we never silently enable auth with a random password the user chose
// not to set).
export function initAuth({ tokenFile = resolveTokenFile() } = {}) {
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  try {
    fs.accessSync(tokenFile);
    const t = fs.readFileSync(tokenFile, "utf8").trim();
    if (t.length >= 4) return;
    console.warn(`[bridge] WARNING: password file ${tokenFile} is empty — auth is disabled until you set a password there.`);
  } catch (e) {
    if (e.code === "ENOENT") {
      const t = crypto.randomBytes(24).toString("hex");
      fs.writeFileSync(tokenFile, t + "\n", { mode: 0o600 });
      console.log(`[bridge] created new auth token in ${tokenFile}`);
    }
  }
}

// ---------------------------------------------------------------- rate limiting
// Brute-force protection for /auth AND the token checks (checkToken): the
// shared password is a 48-hex value and the bridge is reachable from the whole
// LAN, so an attacker could try many passwords per second. Lock an IP out for
// 30 s after 5 failures within a 60 s window (one success or a 60 s quiet gap
// resets the count; while locked, even a correct password/token is rejected).
// In-memory: a bridge restart clears
// it — acceptable for a LAN product. The lockout is returned as 429 (not 401)
// so it does not reveal whether the password was right.
// Failures inside AUTH_WINDOW_MS accumulate toward AUTH_MAX_FAILS; a gap
// longer than the window (or one success) resets the count. Without this, a
// single historical lockout re-locked the IP forever (every later wrong
// attempt renewed the lock for another full window).
const AUTH_WINDOW_MS = 60_000;
const AUTH_MAX_FAILS = 5;
// Lockout duration; MIRROR_AUTH_LOCK_MS lets tests use a short window (the
// server-side lockout table is per-process, so the test can't reset it from
// its own process — a short lock simply expires).
const AUTH_LOCK_MS = Number(process.env.MIRROR_AUTH_LOCK_MS) > 0 ? Number(process.env.MIRROR_AUTH_LOCK_MS) : 30_000;
const authFailures = new Map(); // ip -> { count, lockedUntil }
// Internal to this module (used by checkAuth/checkToken below; no external
// caller, hence not exported).
function authLocked(ip) {
  const e = authFailures.get(ip);
  return !!(e && e.lockedUntil > Date.now());
}
// A failure while the lock has EXPIRED starts a fresh count: the old
// "count >= 5 -> re-lock" shape meant one historical lockout re-locked the
// IP forever (every later wrong attempt renewed it for another full window).
function authRecordFailure(ip) {
  const e = authFailures.get(ip);
  const fresh = !e || (Date.now() - e.lastAt) > AUTH_WINDOW_MS;
  const entry = fresh ? { count: 0, lastAt: Date.now(), lockedUntil: 0 } : e;
  entry.count = Math.min(entry.count + 1, AUTH_MAX_FAILS);
  entry.lastAt = Date.now();
  if (entry.count >= AUTH_MAX_FAILS) entry.lockedUntil = Date.now() + AUTH_LOCK_MS;
  authFailures.set(ip, entry);
}
function authRecordSuccess(ip) {
  authFailures.delete(ip);
}

// Test seam: the whole limiter is in memory, so a test that locks an IP can
// reset it without waiting 30 s. Never called by the bridge itself.
export function authResetForTest() {
  authFailures.clear();
}

// Constant-time token comparison for the query-string token checks
// (`GET /sessions`, `WS /stream`, ...). The token is 48 hex chars, so
// brute force is infeasible anyway — but the /auth rate limit must not be
// the ONLY limiter on a token guess: every wrong token here counts toward
// the same per-IP lockout, so a locked IP gets rejected on token checks
// too (and a correct token from a locked IP is rejected as well — the
// point is to stop guessing, not to judge the password). The comparison
// itself is timing-safe so response time never leaks a prefix match.
export function checkToken(ip, supplied, tokenFile = resolveTokenFile()) {
  if (authLocked(ip)) return { ok: false, locked: true };
  const secret = currentSecret(tokenFile);
  const ok = !!supplied && secret !== null && timingEqual(supplied, secret);
  if (ok) authRecordSuccess(ip);
  else authRecordFailure(ip);
  return { ok, locked: false };
}

function timingEqual(a, b) {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) {
    // Still burn a comparison (do not branch on length visibly faster);
    // length is short in the same way as content, so it is not a leak.
    crypto.timingSafeEqual(ba, Buffer.alloc(ba.length));
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

// Evaluate a login attempt against the shared secret, applying rate limiting.
// Returns { ok, code, body }:
//   429 { error: "too many attempts" }  while locked out
//   200 { token }                       on success
//   401 { error: "wrong password" }     on failure / no secret set
// The caller sends the response as-is; this keeps the auth logic (secret
// comparison + lockout bookkeeping) out of the HTTP router.
export function checkAuth(ip, password, tokenFile = resolveTokenFile()) {
  if (authLocked(ip)) return { code: 429, body: { error: "too many attempts" } };
  const secret = currentSecret(tokenFile);
  if (secret && password === secret) {
    authRecordSuccess(ip);
    return { code: 200, body: { token: secret } };
  }
  authRecordFailure(ip);
  return { code: 401, body: { error: "wrong password" } };
}
