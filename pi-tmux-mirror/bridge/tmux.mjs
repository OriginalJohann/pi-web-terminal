// Shared tmux binary resolution, used by both the bridge (server.mjs) and the
// pi extension (../index.ts). Both need the full resolution because both run
// tmux themselves — the bridge for capture-pane/liveness, the extension for
// registration and the /mirror-tmux, /mirror-phone handovers.
//
// NixOS: tmux usually only exists in the Nix store (no system PATH entry).
// The extension passes MIRROR_TMUX (already resolved) when it spawns the
// bridge; the store scan is the fallback for manually started bridges and
// for the extension running outside a nix-shell. The result is cached and
// re-resolved if the cached path vanishes (NixOS updates).
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

// A registered session carries tmuxSocket (full path, used with `tmux -S`) or
// null for the default socket, plus tmuxTarget ("session" or "session:win.pane").
function tmuxBase(s) {
  return s.tmuxSocket ? ["-S", s.tmuxSocket] : [];
}

// Run a tmux command against a session's socket. Resolves with stdout; rejects
// with the stderr (or the error message) on non-zero exit. Used by the
// registry (capture, liveness) and by the server (send-keys, kill-pane).
export function tmuxExec(s, args, { timeout = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(findTmuxBin(), [...tmuxBase(s), ...args], { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error(stderr?.trim() || err.message), { code: err.code }));
      else resolve(stdout);
    });
  });
}

let tmuxBinCache = null;
export function findTmuxBin() {
  if (tmuxBinCache) {
    try { if (fs.existsSync(tmuxBinCache)) return tmuxBinCache; } catch {}
    tmuxBinCache = null; // vanished — re-resolve
  }
  const envBin = process.env.MIRROR_TMUX;
  if (envBin && path.isAbsolute(envBin)) return (tmuxBinCache = envBin);
  // PATH: scan synchronously (a probe via execFile would be async).
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const p = path.join(dir, "tmux");
    try { if (fs.existsSync(p)) return (tmuxBinCache = p); } catch {}
  }
  // NixOS fallback: tmux may only exist in the Nix store.
  try {
    const dirs = fs.readdirSync("/nix/store").filter((n) => n.includes("-tmux-"));
    for (const n of dirs.sort()) {
      const p = path.join("/nix/store", n, "bin", "tmux");
      if (fs.existsSync(p)) return (tmuxBinCache = p);
    }
  } catch {}
  return "tmux"; // last resort: let ENOENT surface with a clear hint at the call site
}
