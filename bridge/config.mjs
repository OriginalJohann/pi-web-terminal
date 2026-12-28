// Extension config file reader — shared by the extension (index.ts) and the
// bridge modules that need the values (log.mjs, registry.mjs read them via
// env; the extension passes them at bridge spawn).
//
// The config file is `mirror.json` in the package ROOT dir (the dir that
// holds index.ts — repo root == package root, cf. pi-discord-bridge layout):
//   <package root>/mirror.json   (installed: the package install dir;
//                                  repo: the repo root)
// Keys (all optional; missing file / missing keys / malformed JSON => defaults):
//   "historyLimit": int >= 1  — tmux history-limit (and the scrollback lines
//                                the web UI can scroll back to). Default 20000.
//   "logging":        bool    — write the bridge log (.runtime/bridge.log).
//                                Default true.
import fs from "node:fs";
import path from "node:path";

export const CONFIG_FILENAME = "mirror.json";
export const DEFAULT_CONFIG = { historyLimit: 20000, logging: true };

// Resolve the extension ROOT dir from a dir inside the extension. Walks up
// three layouts:
//   <root>/bridge/…          (repo + installed: root = parent of caller dir)
//   <root>/…                (callers already at the root, e.g. index.ts)
//   (there is no separate installed copy — the bridge always ships in the
//    extension dir's bridge/, so <root>/bridge is the only real layout; the
//    other candidates exist so the walk-up stays correct for callers that
//    already sit at the root, e.g. index.ts).
// Returns the first candidate that actually contains the config file, or the
// most-likely root (the caller's parent) when the file is absent — the loader
// treats "absent" as defaults, so the return value only needs a sane default.
export function resolveExtDir(callerDir) {
  const self = path.resolve(callerDir);
  const candidates = [self, path.dirname(self)];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, CONFIG_FILENAME))) return c;
  }
  return path.dirname(self);
}

// Read and validate the config. Never throws: any problem yields the
// defaults (a broken user config must not take the bridge down).
export function loadConfig(callerDir, { log = () => {} } = {}) {
  const cfg = { ...DEFAULT_CONFIG };
  const file = path.join(resolveExtDir(callerDir), CONFIG_FILENAME);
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
  return cfg;
}
