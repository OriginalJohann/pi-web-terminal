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

// The shared password file. Read on every check so the user can change the
// password live (overwrite the file) without restarting the bridge.
export function currentSecret(tokenFile = resolveTokenFile()) {
  try {
    const t = fs.readFileSync(tokenFile, "utf8").trim();
    if (t.length >= 4) return t;
  } catch {}
  return null;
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
// Brute-force protection for /auth: the shared password is a 48-hex value and
// the bridge is reachable from the whole LAN, so an attacker could try many
// passwords per second. Lock an IP out for 30 s after 5 consecutive failures
// (a correct password resets the counter). In-memory: a bridge restart clears
// it — acceptable for a LAN product. The lockout is returned as 429 (not 401)
// so it does not reveal whether the password was right.
const AUTH_MAX_FAILS = 5;
const AUTH_LOCK_MS = 30_000;
const authFailures = new Map(); // ip -> { count, lockedUntil }
export function authLocked(ip) {
  const e = authFailures.get(ip);
  return !!(e && e.lockedUntil > Date.now());
}
export function authRecordFailure(ip) {
  const e = authFailures.get(ip) || { count: 0, lockedUntil: 0 };
  e.count++;
  if (e.count >= AUTH_MAX_FAILS) e.lockedUntil = Date.now() + AUTH_LOCK_MS;
  authFailures.set(ip, e);
}
export function authRecordSuccess(ip) {
  authFailures.delete(ip);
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
