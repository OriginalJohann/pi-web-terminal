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

**User-state dir**:
`~/.pi/mirror/` — the one directory that survives a reinstall: the shared
secret (token) AND the user config (mirror.json) live here, outside the
install dir the installer can wipe.
_Avoid_: state dir (too generic — the bridge's runtime log/pid dir is
separate)
