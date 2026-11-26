// Pure screen helpers shared by the bridge server and its test. No I/O, no deps.
//
// Contract the web client (web/index.html) depends on: a non-empty diff frame
// ALWAYS starts with ESC (\x1b) — the client treats a string WS frame as
// control JSON iff it starts with `{`, everything else is an ANSI frame.
// `diffScreen` never emits a frame without the ESC prefix (each changed line
// is prefixed `\x1b[{i};1H`), so the two frame kinds never overlap.

// strip trailing spaces per line for stable diffs (tmux pads with spaces)
export function normalizeScreen(text) {
  return text.replace(/\n+$/, "").split("\n").map((l) => l.replace(/\s+$/, ""));
}

// Diff two screens: returns a minimal ANSI frame updating only changed lines.
// Empty string when nothing changed (the server sends nothing in that case).
export function diffScreen(prev, cur) {
  const rows = Math.max(prev.length, cur.length);
  let out = "";
  for (let i = 0; i < rows; i++) {
    const a = prev[i] ?? "", b = cur[i] ?? "";
    if (a !== b) {
      // move to column 1 of row i+1 (1-based), print line, clear to end of line
      out += `\x1b[${i + 1};1H${b}\x1b[K`;
    }
  }
  return out;
}
