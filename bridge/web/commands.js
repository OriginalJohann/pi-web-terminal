// Pure helpers for the composer slash-command autocomplete (web/commands.js).
// Kept free of DOM so the same functions run in node (test/bridge.test.mjs)
// and in the browser (index.html, <script type="module">).
export function matchCommands(list, token) {
  // token = "/foo" (first composer token, slash included, no whitespace)
  // -> commands whose NAME CONTAINS the token string, case-insensitive
  // (plain contiguous containment — no fuzzy/subsequence), name-only
  // (description/hint are display-only), list order, capped for the dropdown.
  const q = (token || "").replace(/^\//, "").toLowerCase();
  return (list || []).filter((c) => c.name && c.name.toLowerCase().includes(q)).slice(0, 8);
}
export function buildCompletion(cmd) {
  // "/name" + trailing space only when the hint marks an OPTIONAL arg
  // ([...]) — a required (<...>) arg gets no space: the user types it next.
  return "/" + cmd.name + (cmd.argumentHint && cmd.argumentHint.startsWith("[") ? " " : "");
}
