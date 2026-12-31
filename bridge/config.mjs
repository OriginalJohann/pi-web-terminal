// Extension config file reader — shared by the extension (index.ts) and the
// bridge modules that need the values (log.mjs, registry.mjs read them via
// env; the extension passes them at bridge spawn).
//
// The AUTHORITATIVE config file lives in the USER-STATE dir, next to the
// shared secret (~/.pi/mirror/token):
//   ~/.pi/mirror/mirror.json
// A reinstall (or an install-dir wipe) can never wipe it: config and secret
// survive together in one directory.
//
// The package ALSO ships a prefilled mirror.json (the dir holding index.ts):
// that copy is the REFERENCE SHAPE only — explicit defaults a user can read
// and edit — never the authoritative file. On the first load where the
// user-state file is absent, the loader materialises it exactly once:
//   1. migration: an old-location config file (the package-root mirror.json
//      carrying the user's values) is copied into the user-state dir; the
//      old location is IGNORED from then on — the new file's existence is
//      the migration marker, so the copy happens at most once and the
//      loader never reads the old file again (the packaged reference stays
//      in place as the reference shape, and a user edit there after the
//      migration has no effect: edit ~/.pi/mirror/mirror.json instead);
//   2. seeding: otherwise the prefilled reference shape is written there,
//      so a fresh install has a visible file to edit (or the built-in
//      defaults, if even the reference is absent — never a hard failure).
//
// A broken write (unreadable reference, non-writable dir) never fails the
// load: the defaults apply (the pre-existing behaviour).
//
// Keys (all optional; missing file / missing keys / malformed JSON => defaults):
//   "historyLimit": int >= 1  — tmux history-limit (and the scrollback lines
//                                the web UI can scroll back to). Default 20000.
//   "logging":        bool    — write the bridge log (.runtime/bridge.log).
//                                Default true.
//   "maxOfferMb":     int >= 1 — the offer size cap (Web VII): the maximum
//                                MiB the bridge accepts for a FILE OFFER,
//                                enforced at offer time (offers.mjs). Default 100.
//                                The extension passes it to the bridge child
//                                as MIRROR_MAX_OFFER_MB (cf. MIRROR_HISTORY_LIMIT).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export const CONFIG_FILENAME = "mirror.json";
export const DEFAULT_CONFIG = { historyLimit: 20000, logging: true, maxOfferMb: 100 };

// Resolve the package ROOT dir from a dir inside the extension. Walks up
// three layouts:
//   <root>/bridge/…          (repo + installed: root = parent of caller dir)
//   <root>/…                (callers already at the root, e.g. index.ts)
//   (there is no separate installed copy — the bridge always ships in the
//    extension dir's bridge/, so <root>/bridge is the only real layout; the
//    other candidates exist so the walk-up stays correct for callers that
//    already sit at the root, e.g. index.ts).
// Returns the first candidate that actually contains the config file, or the
// most-likely root (the caller's parent) when the file is absent.
export function resolveExtDir(callerDir) {
  const self = path.resolve(callerDir);
  const candidates = [self, path.dirname(self)];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, CONFIG_FILENAME))) return c;
  }
  return path.dirname(self);
}

// The user-state dir: the directory that already holds the shared secret
// (~/.pi/mirror/token) — the one answer to "what survives a reinstall".
// MIRROR_CONFIG_FILE is a test seam (file-path override, cf. the
// MIRROR_TOKEN_FILE override in auth.mjs); the default is the real file.
export function resolveConfigFile() {
  return process.env.MIRROR_CONFIG_FILE
    || path.join(os.homedir(), ".pi", "mirror", CONFIG_FILENAME);
}

// Read and validate the config. Never throws: any problem yields the
// defaults (a broken user config must not take the bridge down).
// On the first load where the user-state file is absent, migrates an
// old-location (package-root) config file once, or seeds the prefilled
// reference shape — see the module header.
export function loadConfig(callerDir, { log = () => {} } = {}) {
  const file = resolveConfigFile();
  // The package-root copy (the dir holding index.ts) doubles as the old
  // location AND the reference shape: if it exists at all, its bytes are
  // what an upgrading user has (possibly edited) — migrate those; if the
  // package never shipped one, seed the built-in defaults.
  const oldFile = path.join(resolveExtDir(callerDir), CONFIG_FILENAME);
  try {
    if (!fs.existsSync(file)) {
      let raw, from;
      if (fs.existsSync(oldFile)) {
        raw = fs.readFileSync(oldFile, "utf8");
        from = oldFile;
      } else {
        raw = JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n";
        from = "(built-in defaults)";
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, raw, { mode: 0o600 });
      log(`[config] ${from === oldFile ? "migrated" : "seeded"} ${file} from ${from} — edit it there from now on`);
    }
  } catch (e) {
    log(`[config] could not materialise ${file} (${e.message}) — using the file on disk or defaults`);
  }
  const cfg = { ...DEFAULT_CONFIG };
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch { return cfg; } // absent: defaults
  let obj;
  try { obj = JSON.parse(raw); }
  catch (e) { log(`[config] ${file} is not valid JSON (${e.message}) — using defaults`); return cfg; }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    log(`[config] ${file} must be a JSON object — using defaults`); return cfg;
  }
  if (typeof obj.historyLimit === "number" && Number.isInteger(obj.historyLimit) && obj.historyLimit >= 1) {
    cfg.historyLimit = obj.historyLimit;
  } else if (obj.historyLimit !== undefined) {
    log(`[config] "historyLimit" must be an integer >= 1 — ignoring`);
  }
  if (typeof obj.logging === "boolean") cfg.logging = obj.logging;
  else if (obj.logging !== undefined) log(`[config] "logging" must be a boolean — ignoring`);
  if (typeof obj.maxOfferMb === "number" && Number.isInteger(obj.maxOfferMb) && obj.maxOfferMb >= 1) {
    cfg.maxOfferMb = obj.maxOfferMb;
  } else if (obj.maxOfferMb !== undefined) {
    log(`[config] "maxOfferMb" must be an integer >= 1 — ignoring`);
  }
  return cfg;
}
