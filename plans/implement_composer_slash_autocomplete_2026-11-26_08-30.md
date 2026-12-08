---
type: plan
updated: 2026-11-27
---

# Plan: In-composer slash-command autocomplete (option B)

Status: **done** (implemented per the subtasks below; test suite green).

## Confirmed facts (subtask 1)
- Template frontmatter keys: `description`, `argument-hint`; no `description` → first
  non-empty line (verified in pi 1.6.0 `docs/prompt-templates.md` + dist loader).
- `pi.registerCommand(name, {description, handler, getArgumentCompletions?})` — **no
  `argumentHint` field exists in pi 1.6.0**; the manifest's `argumentHint` stays an
  extension-local field projected into `commands.json` (we don't rely on pi echoing it).
- Built-in list: `docs/slash-commands.md` (pi 1.6.0) — 27 commands, all typed via the
  composer, static table in `bridge/commands.mjs`.
- No live-TUI command file found; the manifest-file IPC stands (design unchanged).

## Deviations from the drafted design (all smaller, all same contract)
- Pure helpers landed in `bridge/commands.mjs` (new file) instead of inline in
  `server.mjs` — `server.mjs` auto-starts the HTTP listener on import, so it can't be
  imported by the test without booting a second server. Same split as the existing
  `screen.mjs`. Client pure helpers likewise in `bridge/web/commands.js` (imported by
  the now-module main `<script>` in `index.html` and by the node test).
- Extension `reg()` helper registers + records `{name, description, argumentHint}` in one
  place; `writeManifest()` at load writes `~/.pi/mirror/commands.json` atomically
  (temp + rename), best-effort (failure → `logBridgeFail`, extension still works).
- `MIRROR_HOME` env override added to the bridge (tests point the command builder at a
  throwaway home; default is real `$HOME`); `MIRROR_HOME`+`MIRROR_TOKEN_FILE` in the
  test env keep the test off the user's real `~/.pi`.
Decision locked in: **B-only.** Option A (Tab toolbar button) is dropped because B completes
the command *locally in the composer*; the finished text is sent as plain bytes on Enter, so
pi's native pane popup never needs a Tab-accept.

Perf gate (the user's requirement): B must not hit the input hot path. The rule that keeps it free:
**one cached `GET /api/commands` (per focus / on load), all filtering client-side, zero extra
WS frames on the input path.** The submit path stays byte-for-byte identical to today.

---

## Verified facts (base for the plan)

- Composer submit today (`bridge/web/index.html` `sendComposer()`): split on `\n`, each non-empty
  line → WS text frame (→ `tmux send-keys -l`), Alt+↵ between lines, one final `enter` key frame.
  **This contract is preserved unchanged.**
- Bridge (`bridge/server.mjs`) is HTTP+WS, dep `ws` only. It already serves the web assets and a
  REST registry + `/stream` WS. Adding one GET route is the only server-side change.
- `get_commands` **is an RPC-mode command** (`{"type":"get_commands"}` → `{commands:[{name,
  description, source: "extension"|"prompt"|"skill", sourceInfo}]}`). **Not usable here**: our pi
  runs TUI-mode in tmux, not RPC. So the bridge must build the list itself (below).
- Prompt templates: `.md` files in `~/.pi/agent/prompts/` (user) and `<cwd>/.pi/agent/prompts/`
  (project). Filename stem = command name. Frontmatter `description` (or first non-empty line if
  omitted) + optional `argument-hint` (`<req>` / `[opt]`). **Bridge can enumerate these directly**
  (it knows `cwd`).
- Built-in TUI commands (`/settings`, `/hotkeys`, `/model`, ...) are **not** in `get_commands`
  (TUI-only) **but DO execute** through the composer (chars land in the TUI editor). So a small
  **static** built-in list (per pi version) is the right source for those.
- Our extension commands (`pi-tmux-mirror/index.ts`), with argument semantics read from handlers:
  | command            | arg            | semantics |
  |--------------------|----------------|-----------|
  | `/mirror-status`   | none           | no arg     |
  | `/mirror-start`    | none           | no arg     |
  | `/mirror-stop`     | none           | no arg     |
  | `/mirror-tmux`     | none           | no arg     |
  | `/mirror-phone`    | `[WxH]`        | optional; matched `^(\d{1,3})[x×](\d{1,3})$`, default 50x100 |
  | `/mirror-phone-stop`| none          | no arg     |
  | `/mirror-cleanup`  | none           | no arg     |
  | `/mirror-name`     | `<name>`       | **required** (`(args||"").trim()`, empty = no-op/error today) |
  | `/mirror-password` | (built-in editor) | arg via editor, not a positional token |
  | `/mirror-install`  | `[arg]`        | optional   |
- AGENTS.md: English comments (why+how); add reusable tests to the unit suite; update STRUCTURE.md
  in the same step a file/module changes; commit only after user confirmation; ask if a fact is
  missing; no orphaned entry points; no TODOs in core logic.
- STRUCTURE.md: bridge is single-file Node HTTP+WS (`server.mjs`), dep `ws` only; web UI in
  `web/index.html`; test in `test/bridge.test.mjs` (isolated tmux socket, throwaway token).
  Extension = `index.ts`. Commands are flat (one string each).

### Facts to CONFIRM at implementation time (ask if blocked, don't guess)
- Exact frontmatter keys pi reads for templates (`description`, `argument-hint`) — confirm against
  the installed pi's template loader, not memory.
- Whether pi exposes a stable file the *running* TUI already writes for commands (would let the
  bridge read live data instead of re-deriving). Quick grep before building the manifest writer.
- The exact static built-in command list for pi 1.6.0 (from `pi --help` / keybindings doc).

---

## Design

### Data contract: `GET /api/commands`
Returns JSON, built **once at bridge startup** (cheap) and re-served from memory; refreshed lazily
(see Refresh). Shape:
```jsonc
{
  "commands": [
    { "name": "mirror-name", "description": "rename THIS session",
      "argumentHint": "<display name>",            // raw hint, e.g. "<name>", "[WxH]", "" 
      "source": "extension" }                      // "extension" | "prompt" | "builtin"
  ]
}
```
- `name` has **no** leading slash (caller renders `/name`).
- `argumentHint` is the raw hint string ("" = none). Client renders `<…>`/`[…]` verbatim.
- `source` lets the client badge origin if ever useful; not required for behavior.

**Bridge builds the list from three sources, merged + deduped (extension wins on name clash):**
1. **Extension manifest** (source of truth for `/mirror-*`): the extension, at registration, writes
   `~/.pi/mirror/commands.json` = `{commands:[{name, description, argumentHint}]}` for each
   `pi.registerCommand`. Single source of truth: the *same* object the extension registers from is
   what the manifest holds (no drift). Bridge reads the file at startup; if missing → extension
   commands simply absent (bridge is useful on its own too).
   - *Why a file*: bridge and pi are separate processes; a file in `~/.pi/mirror/` (already the
     bridge's state dir) is the minimal, dependency-free IPC. No socket, no spawn.
2. **Prompt templates** (source of truth: disk): bridge reads `~/.pi/agent/prompts/*.md` and
   `<cwd>/.pi/agent/prompts/*.md`. Filename stem → `name`; frontmatter `description`/
   `argument-hint` → fields. Pure file read, no pi process.
3. **Built-ins** (source of truth: static table in `server.mjs`): a small hardcoded array of the
   useful TUI built-ins (`/settings`, `/hotkeys`, `/model`, `/thinking`, `/compact`, ...),
   each `argumentHint: ""` unless known. Commented as "TUI-only; not in get_commands; static for
   pi 1.6.0".

**Refresh / invalidation:** built once at startup. Rebuild (a) when the bridge starts, and
(b) lazily on `GET /api/commands` if older than a TTL **and** a cheap "changed" signal fired —
simplest correct version: TTL (e.g. 60 s) is enough, because template edits + `/reload` are the
only mutators and they're rare. Document the TTL. No per-keystroke work, ever.

### Client: composer dropdown (`bridge/web/index.html`)
Pure client-side, no new dependency (plain DOM + the existing JS). States:
- **Hidden** (default).
- **Name stage**: composer's first token (up to first whitespace) starts with `/`. Show candidates
  whose `name` prefix-matches the token (case-insensitive). Row = `/name` + muted `description`
  + right-aligned `argumentHint`. Cap visible rows (e.g. 8) with no scroll (mobile) — cap, don't
  scroll.
- **Arg stage** (only if the matched command has an enumerable arg set — none of ours today except
  possibly `/mirror-phone [WxH]`; keep the hook, seed empty): second token filtered against
  `getArgumentCompletions`-style list if present. **Out of scope for v1** unless trivially done —
  we ship the *shape* (arg hint rendered) now, arg *values* later.
- **Completion (Tab / tap / ↑↓+Enter)**: fills `/name` (name stage) or `/name arg` (arg stage)
  **into the composer only** — cursor after it, **no submit**. Then the human presses Send/Enter
  (unchanged contract) to execute.
- **Dismiss**: Esc hides; typing a space ends name-stage; moving cursor out of the `/`-token hides.

**Key handling (must not break existing composer keys):**
- The composer is a `<textarea>`. Intercept `Tab` (preventDefault) → complete top candidate, do NOT
  let Tab move focus. ArrowUp/Down navigate when the dropdown is open (else keep current history
  behavior — *reconcile*: see "Interaction with existing ↑/↓" below). Enter = **send** (unchanged);
  Enter also accepts the highlighted candidate **only if** the candidate would leave a required arg
  empty AND the user is still in name-stage? **No** — Enter always sends verbatim (the invariant);
  completion is Tab/tap only. This keeps "Enter = send" absolute.
- **Literal Tab passthrough**: if the user somehow inserts a real tab char, it still goes to the
  pane verbatim (we only intercept the *key* event for completion; a tab already in the value is
  sent as-is). Edge case preserved.

**Interaction with existing ↑/↓ (history):** Today ↑/↓ (toolbar + key) drive *composer history*.
Dropdown open → ↑/↓ navigate the dropdown (standard). Dropdown closed → ↑/↓ keep history. One
shared handler branches on `dropdownOpen`. No behavior lost; documented in code.

**Why not a `<datalist>`:** `<datalist>` can't show description + arg hint per option, can't
complete-on-Tab without focus loss, and its popup is unstyleable on mobile. A small custom
`<ul>` under the composer is more controllable and matches pi's look. (Comment this choice.)

### Extension change (`pi-tmux-mirror/index.ts`)
- Add `argumentHint` to each `pi.registerCommand` where meaningful:
  `/mirror-name` → `"<display name>"`; `/mirror-phone` → `"[WxH]"`; `/mirror-install` → `"[path]"`
  (confirm handler); others `""`. (Confirm `pi.registerCommand` accepts `argumentHint`/
  `getArgumentCompletions` in pi 1.6.0 — the docs showed `getArgumentCompletions`; verify the
  exact field name the *manifest writer* reads, and add `getArgumentCompletions` only if we
  implement arg-value completion — v1 uses `argumentHint` text only.)
- **Write the manifest** at registration time: collect the registered commands into
  `{commands:[{name, description, argumentHint}]}` and write `~/.pi/mirror/commands.json`
  (atomic: write temp + rename, or JSON.stringify to a temp file then `fs.renameSync`). Guard:
  only if the dir is writable; on failure, log to `~/.pi/mirror/bridge.log`-style and continue
  (manifest is best-effort; the extension still works). This is a **new reachable behavior**
  (satisfies AGENTS "no orphaned entry points" — it's driven by registration, runs on load).
- Keep the manifest a *projection* of the same objects, not a second hardcoded list (avoid drift).

### Tests (unit suite — AGENTS rule: add reusable tests)
- **Bridge** (`test/bridge.test.mjs`, existing file, isolated env):
  - `GET /api/commands` returns 200 + array; includes an extension command *iff* a manifest file
    is present (fixture: write a temp manifest, point bridge at it, assert presence; then remove,
    assert absence) — proves the file→endpoint wiring without a live pi.
  - Prompt-template parsing: create temp `<cwd>/.pi/agent/prompts/foo.md` with frontmatter, assert
    `foo` appears with its `description`/`argumentHint`; assert no-frontmatter falls back to first
    line.
  - Dedup: extension + template same name → extension wins.
  - Cache: two GETs return same object identity / no re-read (assert via a read counter or mtime
    bump not reflected within TTL).
  - **No regression**: existing capture-pane / stream / send-keys tests still pass unchanged.
- **Client**: no JS test harness exists; keep the dropdown logic in small pure functions
  (e.g. `matchCommands(list, token)`, `buildCompletion(name, arg)`) that *are* unit-testable, and
  add a tiny node test for those two functions (mirror the bridge test style). DOM wiring itself
  verified by hand on the phone.
- **Extension**: the manifest write is verified indirectly — a test can call the manifest-build
  helper (extracted, pure: `buildManifest(registrations) -> object`) and assert shape; the actual
  `fs` write is thin. Keep `buildManifest` pure and tested; the fs write is 3 lines.

### STRUCTURE.md update (same step as the code)
- Note `/api/commands` route in the bridge description.
- Note `web/index.html` now renders a composer autocomplete dropdown.
- Note the extension writes `~/.pi/mirror/commands.json`.
- Keep the tree accurate (no new files, so mostly one-line annotations; `commands.json` is a
  runtime artifact under `~/.pi/mirror/`, already the state dir — mention it).

---

## Subtasks (order matters)

1. **Confirm open facts** (no guessing; ask user if a fact can't be verified locally):
   template frontmatter keys; `registerCommand`'s arg-hint field name in pi 1.6.0; static
   built-in list; whether a live TUI command file already exists to read.
2. **Bridge `/api/commands`**: implement the 3-source builder (extension manifest read,
   template dir scan, static built-ins), merge+dedup (extension wins), in-memory cache w/ TTL.
   Pure helpers (`parseTemplateFile`, `mergeCommands`) extracted for tests.
3. **Extension manifest writer**: extract `buildManifest(registrations)` (pure) + write
   `~/.pi/mirror/commands.json` at registration; add `argumentHint` to the `/mirror-*`
   registrations.
4. **Client dropdown**: add `matchCommands`/`buildCompletion` (pure) + DOM dropdown + key handling
   (Tab complete, ↑↓ navigate, Esc dismiss), reconciled with history. No submit-path change.
5. **Tests**: bridge (endpoint + template parse + dedup + cache + no-regression), client pure
   fns, extension `buildManifest`.
6. **STRUCTURE.md** + plan status → done.
7. **Run the whole test suite** (`npm test` in `pi-tmux-mirror/bridge`) before declaring done.
8. **Commit** — only after user confirmation; precise message; then clean `scratchpad/` per AGENTS.

## Out of scope (explicit, to avoid scope creep)
- Arg-*value* completion (enumerable sets) — v1 ships arg *hint text* only; the arg hook is stubbed
  for a later PR.
- Fuzzy matching — v1 is prefix match on the first token (pi-like, cheap).
- Any per-keystroke server call — forbidden by the perf gate.
- Changing the Enter/submit contract — forbidden (invariant).

## Risks / open questions (answer before coding; ask user if unsure)
- **R1** Does `pi.registerCommand` accept `argumentHint`? Docs showed `getArgumentCompletions`;
  if `argumentHint` isn't a recognized field it's harmless (we read it from our own object for the
  manifest), but confirm we're not relying on pi to echo it back. *Likely fine* — the manifest is
  ours, not pi's.
- **R2** Manifest write timing: extension loads at `session_start`; bridge may start *before* the
  extension writes the manifest (bridge auto-starts). Then the first `GET /api/commands` misses
  extension commands until the next TTL rebuild. **Fix**: TTL rebuild (60 s) self-heals; also
  bridge can re-read the manifest lazily on each GET if mtime changed (cheap stat). Document.
- **R3** Mobile keyboards rarely expose Tab. Completion must be **tap-on-row** primarily; Tab is a
  bonus for hardware-keyboard users. So the dropdown rows are tappable (that's the main path).
  This actually argues the dropdown is *more* necessary than a Tab button — good, B-only stands.
- **R4** Two prompt dirs may not exist on a machine (user dir exists, project may not) → treat
  missing dir as empty, never throw.
- **R5** `/api/commands` behind the same token/auth as the rest of the bridge? Match the existing
  auth model of the other routes (verify how `/stream`/registry auth works; reuse it). If the
  bridge is token-gated, this route must be too.
