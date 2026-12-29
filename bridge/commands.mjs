// Slash-command list builder for the web composer's autocomplete.
// Pure helpers — no server, no timers — so tests import this without booting
// the bridge (same split as screen.mjs). The server owns the TTL cache.
//
// The list mirrors what pi's TUI shows after "/": extension commands, prompt
// templates, TUI built-ins. pi runs in TUI mode (no RPC), so this module
// derives the data from disk:
//   1. extension manifest <home>/.pi/mirror/commands.json — written by the
//      pi-tmux-mirror extension at load (it registers the very objects it
//      writes, so the manifest is a projection, not a second hardcoded list)
//   2. prompt templates — .md files in <home>/.pi/agent/prompts/ and
//      <cwd>/.pi/agent/prompts/; filename stem = command name, frontmatter
//      description/argument-hint = metadata (pi 1.6.0 template format)
//   3. built-ins — static table below (TUI-only commands that execute when
//      typed through the composer; never in pi.getCommands, static for
//      pi 1.6.0 per docs/slash-commands.md)

import fs from "node:fs";
import path from "node:path";

export const BUILTIN_COMMANDS = [
  { name: "settings", description: "Open settings", argumentHint: "" },
  { name: "model", description: "Select a model", argumentHint: "[provider/model]" },
  { name: "thinking", description: "Set the thinking level", argumentHint: "[level]" },
  { name: "scoped-models", description: "Configure the models used by interactive cycling", argumentHint: "" },
  { name: "login", description: "Add provider authentication", argumentHint: "[provider]" },
  { name: "logout", description: "Remove provider authentication", argumentHint: "" },
  { name: "llama", description: "Manage models on the configured llama.cpp router", argumentHint: "" },
  { name: "new", description: "Start a new session", argumentHint: "" },
  { name: "resume", description: "Resume another session", argumentHint: "" },
  { name: "name", description: "Set the session display name", argumentHint: "[name]" },
  { name: "session", description: "Show current session information and statistics", argumentHint: "" },
  { name: "tree", description: "Navigate the session tree", argumentHint: "" },
  { name: "fork", description: "Create a new session from an earlier user message", argumentHint: "" },
  { name: "clone", description: "Duplicate the current session at its current position", argumentHint: "" },
  { name: "compact", description: "Compact the current context", argumentHint: "[instructions]" },
  { name: "import", description: "Import a JSONL session", argumentHint: "<path>" },
  { name: "copy", description: "Copy the last assistant message", argumentHint: "" },
  { name: "export", description: "Export the session as HTML or JSONL", argumentHint: "[path]" },
  { name: "share", description: "Upload the session and return a viewer link", argumentHint: "" },
  { name: "bug", description: "Prepare a private bug report", argumentHint: "[description]" },
  { name: "trust", description: "Save a project trust decision for future Pi processes", argumentHint: "" },
  { name: "mcp", description: "Manage MCP servers", argumentHint: "" },
  { name: "reload", description: "Reload keybindings, extensions, skills, templates, themes, and context files", argumentHint: "" },
  { name: "hotkeys", description: "Show active keyboard shortcuts", argumentHint: "" },
  { name: "changelog", description: "Show changelog entries", argumentHint: "" },
  { name: "quit", description: "Quit Pi", argumentHint: "" },
];

// Strip a single pair of matching surrounding quotes (frontmatter values may
// be quoted, e.g. argument-hint: "[focus]").
function unquote(v) {
  const t = v.trim();
  if (t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'"))))
    return t.slice(1, -1).trim();
  return t;
}

// One prompt template file -> command entry (pi 1.6.0 template format:
// frontmatter keys "description"/"argument-hint"; no description -> first
// non-empty line; the filename stem is the command name — the caller supplies it).
export function parseTemplate(name, content) {
  let description = "", hint = "";
  const fm = content.match(/^---\n([\s\S]*?)\n---/);
  if (fm) {
    for (const line of fm[1].split("\n")) {
      const kv = line.match(/^(\S[^:]*):\s*(.*)$/);
      if (!kv) continue;
      if (kv[1] === "description") description = unquote(kv[2]);
      if (kv[1] === "argument-hint") hint = unquote(kv[2]);
    }
  }
  if (!description) {
    for (const line of content.split("\n")) {
      const t = line.trim();
      if (t) { description = t; break; }
    }
  }
  return { name, description, argumentHint: hint };
}

// Merge command sources in precedence order: LATER sources win on a name
// clash, so callers pass built-ins first, then templates, then the extension
// manifest (extension commands always win).
export function mergeCommands(...sources) {
  // forward pass with a Map: order keeps first appearance, but a later source
  // OVERWRITES an earlier one on a name clash (extension wins).
  const order = [];
  const map = new Map();
  for (const src of sources) {
    for (const c of src || []) {
      if (!c || typeof c.name !== "string" || !c.name) continue;
      if (!map.has(c.name)) order.push(c.name);
      map.set(c.name, { name: c.name, description: c.description || "", argumentHint: c.argumentHint || "" });
    }
  }
  return { commands: order.map((n) => map.get(n)) };
}

// Full list from disk for one home dir + bridge cwd. Missing dirs and a bad
// manifest are treated as empty (the bridge is useful on its own, and a
// manifest half-written by a dying pi must not break the endpoint).
// No caching here — the server wraps this in a TTL cache.
export function buildCommandList({ home, cwd }) {
  let manifest = [];
  try {
    const manifestPath = process.env.MIRROR_STATE_DIR
      ? path.join(process.env.MIRROR_STATE_DIR, "commands.json")
      : path.join(home, ".pi", "mirror", "runtime", "commands.json");
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")).commands || [];
  } catch {}
  const templateDirs = [path.join(home, ".pi", "agent", "prompts"), path.join(cwd, ".pi", "agent", "prompts")];
  const templates = [];
  for (const dir of templateDirs) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")); } catch {} // missing dir = no templates
    for (const f of files) {
      let content = "";
      try { content = fs.readFileSync(path.join(dir, f), "utf8"); } catch {}
      templates.push(parseTemplate(f.replace(/\.md$/, ""), content));
    }
  }
  return mergeCommands(BUILTIN_COMMANDS, templates, manifest);
}
