---
type: plan
updated: 2026-11-26
---

# Plan: phone pane opens the conversation of the pi that spawned it

User request: "If I open a tmux-session from inside a pi-session (mirror-tmux or
mirror-phone) I want it to open with loading the session file of the session it was
opened from."

## Decision: fork, not resume

- `/mirror-tmux`: already `pi --session <file>` (resume) — correct there: the desktop
  pi exits, the pane takes over the file. No change.
- `/mirror-phone`: this pi STAYS ALIVE → two live pi processes must not append to one
  session file (interleaved/corrupt transcript) → `pi --fork <file>`: loads the
  conversation of the pi that ran the command into a clean session file in the pane's
  cwd. No file (ephemeral / `--no-session`) → fresh `pi` fallback + info notice.
- Pushback given to user: `--fork` is a deliberate deviation from literal "load the
  session file"; `--session` is a one-word change if they want true shared-file resume.
  User confirmed "It works."

## Implementation

- `pi-tmux-mirror/index.ts` `/mirror-phone`:
  `cmd = sessionFile ? \`pi --fork ${JSON.stringify(sessionFile)}\` : "pi"` — same
  JSON.stringify quoting convention as `/mirror-tmux`. Session file from
  `ctx.sessionManager?.getSessionFile?.()` (optional chain — non-tmux pi has it too).
- Description + comments + success notification updated (forked-from path vs "(fresh)").
- Docs: README `/mirror-phone` row, architecture.md command entry.
- Synced `index.ts` to `~/.pi/agent/extensions/pi-tmux-mirror/` (live extension copy;
  AGENTS guard only covers `~/.pi/mirror/bridge/`).

## Verification

- `node --check` N/A for TS (jiti loads at pi startup) — block re-read after edit.
- User tested: "It works."

- [x] /mirror-phone spawns `pi --fork <session file>` (fresh-pi fallback)
- [x] docs updated (README, architecture.md)
- [x] extension copy synced
- [x] user verified
- [x] commit + push (user confirmed)
