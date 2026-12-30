---
type: research
updated: 2026-12-30
---

# Agent-offered files → downloadable in the web session

Question: can pi-web-terminal be expanded so the agent can hand files to the web
session — e.g. "hand me the HANDBOOK.html" → the file appears as a download in the
phone UI?

**Conclusion: yes, and it maps onto existing seams with two new pieces.** The
agent side needs one custom tool (`pi.registerTool`, first-party extension API);
the bridge side needs one loopback POST + one token-gated GET (the same two
endpoint shapes this product already uses for `/sessions`); the UI side needs one
new WS control frame type (the protocol already has exactly one open slot).
Nothing here requires new dependencies, new auth concepts, or a transport change.

## What already exists (primary: this repo's source)

### The bridge's endpoint grammar covers the needed roles exactly

`bridge/server.mjs` (request handler + header comment) already separates traffic
into three roles:

- **loopback, no auth** — extension → bridge control channel:
  `POST /sessions`, `PATCH /sessions/:id` (loopback or token),
  `DELETE /sessions/:id`. Gated by `isLoopback()` (source IP `127.0.0.1`/`::1`
  only). The extension already talks to the bridge exactly this way
  (README: "loopback-only REST (that's how the extension talks to the bridge)").
- **token-gated, any IP** — shared web clients: `GET /sessions`,
  `GET /api/commands`, `WS /stream?token=…` — all via `checkToken()`
  (shared secret in `~/.pi/mirror/token`, `bridge/auth.mjs`).
- **no auth** — `POST /auth`, `GET /healthz`, static UI + font.

A file offer is a loopback POST (agent → bridge); a file download is a
token-gated GET (bridge → phone). Both shapes exist; only the paths are new.

### The WS frame protocol has one open slot

`bridge/web/frames.js` is explicit about the contract: a frame is control **only**
if it starts with `{`, parses as JSON, and `type` is in the handled whitelist —
`CONTROL_TYPES = ["size", "closed", "sessions"]` — everything else is ANSI screen
content. The client applies the same whitelist (`web/index.html` line ~371:
`m.type === "sessions"` pushes a sheet re-render). Server-side frame senders
already in the file: `broadcast()` per-session, `broadcastSessions()` global
(`bridge/registry.mjs`). Adding `"files"` to `CONTROL_TYPES` and handling
`m.type === "files"` in the page's frame switch is a one-constant + one-branch
change; until then the frame is inert ANSI (harmless — a `{`-starting control
frame never arrives from the pane as anything but terminal scrollback bytes).

### Push, not poll, is already the session-list pattern

`{type:"sessions"}` frames are pushed to every client on registration/share/name
changes (`broadcastSessions()` at `server.mjs` and `registry.mjs:103`). A files
list can ride the identical pattern: a registry entry per offer, one
`broadcastSessions()`-style push on each new offer, `GET /api/files` (token) as
the connect-time source — mirroring how `/api/commands` seeds the autocomplete and
the WS frame refreshes it.

### Static serving already handles "bytes out, right content-type"

The static handler (`server.mjs`, "static web UI" block) serves files with an
extension → content-type map, `no-cache`, and a self-only CSP — the same code
path would serve offered files (with `content-disposition` for attachment
semantics and a type sniff beyond the static map, e.g. `.html` →
`text/html; charset=utf-8`).

## What does not exist (the two new pieces)

### Piece 1 — the agent needs a *tool*, not a slash command

pi's extension API (primary: installed pi 1.10.0 docs, `extensions.md`
"Key capabilities" / "Custom Tools"):

- **Custom tools** — "Register tools the LLM can call via `pi.registerTool()`".
  This is the only first-party mechanism by which the *model itself* initiates
  an action mid-run; `pi.registerCommand()` (slash commands) fires only on user
  typing, and in this product the user is on the phone — the whole point of
  "hand me X.html" is that the agent does it unprompted-by-keyboard.
- `pi.registerTool()` "works both during extension load and after startup. …
  New tools are refreshed immediately in the same session" — so `index.ts` can
  register it at load, exactly where it already registers `/mirror-*`.
- `promptSnippet` puts "a one-line entry in the `<tools>` section of the default
  system prompt" — how the model learns when to use it (e.g. "Offer a local
  file to the phone mirror for download"). Without it, custom tools stay out of
  the system prompt and the agent would not reliably discover the tool.
- `execute(toolCallId, params, signal, onUpdate, ctx)` gets the LLM's
  validated JSON args and returns model-facing `content` (+ optional
  `details`/`structuredContent`) — the tool hands the agent back the download
  URL/`id` so it can confirm in the pane.
- Parameter note from the same doc: "Some models include the @ prefix in tool
  path arguments. … If your custom tool accepts a path, normalize a leading @ as
  well" — the offer tool's `path` param must strip a leading `@`.
- Errors: throw from `execute` (or return `isError: true`) — the model sees the
  failure (e.g. "not a file", "not readable") and can fix or report.

Shape: `mirror_offer` (name per the repo's flat naming), params
`{ path: string, note?: string }`. `execute` resolves the path (absolute, strip
leading `@`), `realpath` + stat (regular file only, readable), then
`POST 127.0.0.1:$MIRROR_PORT/files` with `{ path, name, session }` — the same
loopback fetch the extension already does for `/sessions`. Returns the served
URL (`/files/<id>`) so the agent can confirm what it put where.

Why not alternatives:

- **Watched directory** (agent writes to `scratchpad/`, bridge watches): works
  without a tool, but the pane has no feedback loop — the agent cannot know the
  phone got it, cannot confirm the URL, and "write a file" is not something a
  user can point at. The tool is strictly more capable and costs less code.
- **Paste base64 through the pane**: the bridge's own design says input is
  `send-keys -l` into the pane — round-tripping megabytes as terminal input is
  slow and corruptable; it is not a transport this product is shaped for.
- **A `pi.registerCommand`** (`/mirror-give X`): user-initiated only; wrong
  actor for the wish. (Could still be a companion command later: the user on the
  desktop asks for something after the fact.)

### Piece 2 — bridge side: offer registry + two endpoints

In-memory registry (bridge restart clears it — same as the session registry,
which is accepted product behavior per README "registry lost on bridge
restart"):

- `POST /files` (loopback, no auth — same gate as `POST /sessions`)
  body `{ path, name?, session? }` → `{ id, url }`. The bridge resolves the
  path itself (realpath, regular file, non-zero size check optional), assigns
  the opaque `id`.
- `GET /files/:id?token=…` (token-gated, same `checkToken` as `/sessions`)
  → file bytes with `content-disposition: attachment; filename="<name>"`,
  sniffed content-type, `no-cache`.
- `GET /api/files?token=…` (token-gated) → current offer list
  (id, name, size, session, mtime) — seed source for the UI, same TTL-free
  pattern as `/api/commands`.
- On new offer: push `{type:"files", files:[…]}` to clients — piggyback on
  `broadcastSessions()`'s channel (every connected `/stream` client) so phones
  watching any session see it; same one-line call site as
  `broadcastSessions()`.

Security notes (consistent with the product's existing model — one shared
password, no per-user accounts):

- The **client only ever sees `id`** (opaque), never a path: the URL segment
  cannot traverse, because the mapping lives in the in-memory registry and the
  path comes from the loopback extension, which runs with full local OS
  permissions anyway.
- Re-`stat` the path at serve time and verify it still resolves to the stored
  realpath, so a moved/renamed file between offer and download 404s instead of
  serving a different inode.
- Token-gating is the same trust boundary as `/stream` (a token holder already
  has a live terminal in every shared pane — file download adds no new
  capability class; the shared secret *is* the security model per README).
- Cap the response (or not, deliberately) — the bridge already `readFileSync`
  whole files (static UI, fonts); an offered file of reasonable size rides the
  same path. A size cap on the offer (e.g. refuse >100 MiB) keeps the promise
  that the tool never hangs a phone UI.

### Piece 3 — UI side: mail button in the header + sheet list

All three UI ingredients already exist in `bridge/web/index.html`:

- **The header slot.** The top bar is `<header>` with the title, the
  `#refresh` button (`⟳`) that opens the session picker, a spacer, the status
  dot and status text. A second button next to `⟳` (a mail glyph — `✉` or a
  Nerd Font envelope; the page already loads the bundled Nerd Font) is one
  `<button>` in that header, exactly the way `#refresh` sits there.
- **The "lights up" pattern.** The status dot already implements this state
  pattern: `.dot` + `.open`/`.reconnecting`/`.down` classes set by JS
  (green/amber/red). The mail button lights the same way: dim when the
  current session has no offers, accent (optionally a count badge) when the
  filtered list is non-empty. No new CSS concept — one class toggle.
- **The open-on-tap list.** The session picker's bottom sheet is the
  established "header button → list" pattern in this product (row tap opens
  the thing, `✕` closes, backdrop tap closes). The files list reuses that
  component: rows are files of the CURRENT session only — row tap →
  `fetch('/files/<id>?token=…')` + `URL.createObjectURL` + `<a download>`
  click (plain browser behavior, no new deps — the vendored-only constraint
  is unaffected).

Data flow per open session: the offer-registry entry carries the session id
(from the `POST /files` body), so "files provided during the session" is a
one-field filter. Both sources are already planned: connect-time seed from
`GET /api/files` (token — the page already holds it) and the pushed
`{type:"files"}` frame, which is what re-lights the mail button live while
the pane streams. Switching sessions re-renders the same list against the new
session id — the exact behavior the session sheet already does when `⟳`
opens it. (The slash-command dropdown is a second, composer-anchored precedent
for a dropdown list; the sheet is the right reuse for a header button.)

## Fit / risk notes

- **No new dependencies**: everything is `node:http`/`node:fs`/`node:path` on
  the bridge (already imported) and stock browser APIs in the page. The
  `ws`-only-dep invariant of `package.json` holds.
- **No build step, no new seam types**: the offer tool is thin glue over
  `index.ts`'s existing loopback fetch; the bridge endpoints are the existing
  handler's next two `if` blocks; the frame is one constant + one branch.
- **Testing seams already exist**: `MIRROR_PORT` (loopback fetch target),
  `MIRROR_STATE_DIR`/`MIRROR_TOKEN_FILE`/`MIRROR_AUTH_LOCK_MS` (auth + state
  in tests), the fake-pi fixture that "loads the REAL extension factory and
  drives it … with a RECORDED session command list" — a new registered tool is
  observable through that same fixture, and the web-UI test already drives the
  page against "the same test bridge". An offer → frame → list-row →
  downloaded-bytes round trip slots into the documented run path
  (`npm test`) without inventing a harness.
- **Feature numbering**: existing features are 01 (fully-automated
  verification/packaging), 02 (Web IV skill autocomplete), 03 (Web V dropdown
  seam) — this is **Feature 04**; following the `Web IV/V/VI` series it is
  **Web VII** (files are a web-facing feature).
- **Deliberate non-goals** (keep the product honest): no upload (phone →
  agent), no directory browsing, no multi-user ACLs, no cross-machine file
  transfer (the bridge is one machine by design).

## Primary sources

- `bridge/server.mjs` — endpoint list (header comment), `isLoopback()`,
  token-gated `GET /sessions` / `GET /api/commands`, static-serve block,
  `WS /stream` wiring, `POST /sessions` loopback gate.
- `bridge/web/frames.js` — `CONTROL_TYPES` whitelist + the frame-kind contract
  comment (client whitelist is "the only sound discriminator").
- `bridge/registry.mjs` — `broadcast()` / `broadcastSessions()` fan-out,
  `{type:"sessions"}` / `{type:"size"}` / `{type:"closed"}` frame producers.
- `bridge/web/index.html` — frame switch (`m.type === "sessions"`),
  `/api/commands` fetch pattern, single-`/stream` connection.
- `README.md` — loopback-only REST, shared-secret auth model,
  "registry lost on bridge restart", no-build / `ws`-only dep invariant.
- `STRUCTURE.md` — module map, test seams, feature/`Web N` naming.
- pi 1.10.0 docs (`/nix/store/…pi-coding-agent-1.10.0…/docs/extensions.md`) —
  "Custom tools — Register tools the LLM can call via `pi.registerTool()`",
  `registerTool` timing ("works both during extension load and after
  startup"), `promptSnippet` system-prompt entry, `execute` signature +
  `content`/`details`/`isError` result contract, `@`-prefix path note,
  error-signaling rules.
