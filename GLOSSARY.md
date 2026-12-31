# pi-web-terminal

Domain language for the pi tmux mirror: a pi extension, a local bridge, and a
mobile web UI that mirror tmux-backed pi sessions over the LAN.

## Language

**Mirror**:
A 1:1 view of a tmux pane — what the pane renders is what the viewer sees —
delivered by the bridge to a device over the LAN.
_Avoid_: session (a mirror is of a pane, not of the whole tmux session)

**Registration**:
A pane telling the bridge it exists: id, pane target, socket, working
directory. Re-registering an existing id (the keep-alive) updates connection
fields; it never changes display name or shared state.
_Avoid_: check-in

**Keep-alive**:
The periodic re-registration by which a running pane re-asserts itself to
the bridge; it is what heals the bridge's in-memory registry after a bridge
restart.
_Avoid_: heartbeat

**Shared state**:
Whether a mirror is visible in the phone's session list. A property of the
pane, not of a registration: it survives re-registration, so a pane whose
pi cycles does not silently stop mirroring.
_Avoid_: shared flag, visibility

**Handover**:
Moving a running pi session into a tmux session or pane so that it can be
mirrored — either out of a plain terminal (migration) or into a dedicated
phone-shaped session (the phone mirror).
_Avoid_: migration, spawn, fork (forking is one step inside a handover)

**Phone mirror**:
A mirror of a dedicated phone-sized tmux session that forks a pi session
from the session that ran the command; the pane is driven from the phone.
_Avoid_: phone session, mobile mirror

**Scrollback**:
How far above the visible screen a phone can scroll: one configured value
that sizes the tmux history, the bridge's connect frame, and the client's
buffer together.
_Avoid_: history limit (that is the tmux-side setting the value drives)

**Bridge**:
The local HTTP/WS server that captures panes, keeps the session registry,
and serves the web UI. Owned by the extension (spawned on demand), never
killed by it.
_Avoid_: server (too generic), service

**Command manifest**:
The `commands.json` in the bridge state dir (`~/.pi/mirror/runtime/`) — a pi session's FULL command
list (extension commands, prompt templates, skill commands named
`skill:<name>`) projected by the pi-tmux-mirror extension at session start
from pi's own command list (the very objects pi loaded — a projection, not
a second hardcoded list), and served by the bridge's GET /api/commands for
the web composer's autocomplete. Skills are triggered in the composer via
the `/skill:` token; the manifest carries no argument hints from pi — the
extension projects them (own commands: as registered, skills: `[request]`,
prompt templates: none). Without a manifest (standalone bridge) the bridge
serves its disk-derived fallback (prompt templates from disk + built-in
table).
_Avoid_: slash-command list (the dropdown renders the manifest; the term
is the file and its content)

**User-state dir**:
`~/.pi/mirror/` — the one directory that survives a reinstall: the shared
secret (token), the user config (mirror.json) AND the bridge state dir
(`runtime/`: the command manifest, the bridge log, the pid file) live here,
outside the install dir the installer can wipe — state follows the user,
not the install.
_Avoid_: state dir (too generic)

**Match rule**:
The composer-autocomplete filter applied to the first token —
case-insensitive substring containment on the command name, capped at 8
rows, list order.
_Avoid_: fuzzy (that is subsequence matching), prefix (the retired v1 rule)

**File offer**:
A file a pane has made downloadable on its mirror. A property of the
registration: it lives and dies with the pane's current pi session
(`/new`, `/resume`, `/fork`, quit, `/reload`, pane death, bridge restart),
and re-offering the same resolved path replaces it (latest bytes win).
Directories cannot be offered; size is bounded by the **offer size cap**.
_Avoid_: upload (that would be phone→agent, a non-goal), share (pane
*visibility*, not file transfer), attachment (a browser mechanic, not the
domain)

**Offer size cap**:
The maximum size at which the bridge will accept a **file offer** —
`maxOfferMb` in the user config, default 100 MiB, enforced at offer time.
The tool pre-checks the same value for the fast, agent-facing error.
_Avoid_: upload limit, download limit

**mirror_offer** (the offer tool):
The agent-side of the **file offer**: the tool the LLM calls (not a
slash command) to hand a file to its mirror. Registered at extension
load, present in every pi session, with a system-prompt snippet that
says when to use it (the user asks for a file on the phone/mirror).
Refusals, in order: **bridge not running**, pane **not shared**, not a
regular file, unreadable, over the **offer size cap** — each relayable,
each naming the fix.
_Avoid_: offer command (it is not a command), upload (phone→agent is a
non-goal), share (pane visibility, not file transfer)
