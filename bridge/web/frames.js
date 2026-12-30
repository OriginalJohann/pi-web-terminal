// Pure helpers for the WS frame protocol of the phone UI (web/index.html).
// Kept free of DOM so the same functions run in node (test/bridge.test.mjs)
// and in the browser (index.html, <script type="module">) — same convention
// as commands.js.
//
// The frame-kind contract (server side is pinned by testScreen in the test
// suite): a non-empty screen diff frame ALWAYS starts with ESC (\x1b);
// control frames are JSON objects. The client treats a frame as control only
// when it starts with `{` AND parses as JSON AND its `type` is one of the
// control types it handles — anything else (a typed-verbatim `{"type":"key"}`
// string, an unknown future type, a broken frame) is ANSI screen content.
// Content can never distinguish a real control frame from a typed one, so
// the handled-type whitelist is the only sound discriminator.

// `files` (Web VII ticket 02): the full offer list, fanned out to every
// connected client of every session; the client filters it to its open
// stream (ticket 04 builds that handling — until a client's whitelist
// accepts the kind, the frame is inert ANSI, the protocol's existing
// safety property).
export const CONTROL_TYPES = ["size", "closed", "sessions", "files"];

export function classifyFrame(str) {
  if (!str.startsWith("{")) return "ansi";
  try {
    const m = JSON.parse(str);
    if (m && typeof m.type === "string" && CONTROL_TYPES.includes(m.type)) return "control";
  } catch {}
  return "ansi";
}
