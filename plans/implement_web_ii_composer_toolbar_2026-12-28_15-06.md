# Ticket 10 — Web II: composer send + toolbar keys, end-to-end in a real browser

Feature 01 of pi-web-terminal. Extends `test/web-ui.test.mjs` (ticket 09's
file) with browser-mode coverage of:

1. Single-line composer submit landing in the pane.
2. Multi-line composer send: each line as raw bytes, newline key (altenter)
   BETWEEN lines only, final submit key (enter) after the last line, no
   trailing newline.
3. Toolbar key buttons (Esc, Enter, ↑, ↓) each reaching the pane and
   acting — asserted by the pane-side effect observed on the captured
   screen, full round trip: browser → bridge → tmux pane → captured back.

## Status: DONE

All steps complete; `cd pi-tmux-mirror && npm test` is green (browser mode,
real headless Chromium). The pane-side oracles above were confirmed
byte-exact on a live pane: single-line `X` → `X LF`; multi-line `A\nB` →
`A ESC LF B LF` (no trailing newline); `esc`→`ESC`, `enter`→`LF`, `up`→`ESC [ A`,
`down`→`ESC [ B`. A targeted negative check (injecting a wrong expected
byte) confirms each assertion actually fails when the pane's received bytes
are not the expected stream.

Also fixed a pre-existing cleanup bug found while testing: on a FAILED run
the `catch` called `process.exit(1)` immediately, skipping the `finally`
cleanup and orphaning the test bridge + tmux server. Now the `catch` sets
`process.exitCode = 1` and the `finally` does the cleanup (kill bridge,
`tmux kill-server`, unlink token) before `process.exit(process.exitCode ?? 0)`,
so a failed run leaves no orphans either.

## Design

The primary test pane command changes from `cat` to `cat | tee <file>`:

- `tee` still echoes to the screen exactly like `cat`, so ticket-09's
  screen assertions are untouched.
- `tee` ALSO writes the pane's received stdin to `<file>` — the pane's
  received-byte stream, the byte-exact pane-side oracle. No second pane
  or session needed.

Pane-side oracles (probed on tmux 3.8, pane 50x100). The pty's ICRNL
converts CR→NL, so at the program level:

- Raw text typed via the composer renders on the captured screen verbatim
  (reliable marker) — the round-trip proof.
- `enter` (CR) arrives as `LF` (0x0a).
- `altenter` (ESC CR) arrives as `ESC LF` (0x1b 0x0a).
- `esc` arrives as `ESC` (0x1b).
- `up` (CSI A) arrives as `ESC [ A` (0x1b 0x5b 0x41).
- `down` (CSI B) arrives as `ESC [ B` (0x1b 0x5b 0x42).

The pane is canonical, so `tee` flushes only at a newline: a bare control
key (esc/up/down) is buffered and reaches the file only when a following
`enter` completes the line. Each toolbar assertion sends the key then an
`enter`, so the key's bytes reach the file.

Composer contract (byte-exact in the file):

- Single-line `X` → `X` `LF` (raw line + final submit).
- Multi-line `A\nB` → `A` `ESC LF` `B` `LF` — raw line, newline key BETWEEN
  lines, submit key after the last line, **no** trailing newline.

Each toolbar key's received bytes are distinct, so the assertions are
unambiguous: `esc`→`ESC`, `enter`→`LF`, `up`→`ESC [ A`, `down`→`ESC [ B`.

## Test additions (in `test/web-ui.test.mjs`)

Shared: `ctx` gains `paneFile` (the tee target). A `resetPaneFile()`
helper truncates it to 0 bytes before each ticket-10 assertion so each
sees only its own bytes; `paneBytes()` reads it as a Buffer.

### BROWSER mode (preferred, real headless Chromium)

- **Composer single-line submit**: fill `#composer` with a unique marker,
  press Enter in the field (the page's own `sendComposer()`). Assert the
  marker appears in the rendered xterm DOM (`.xterm-rows` textContent) —
  the round trip browser → bridge → tmux pane → screen frame → xterm. Then
  assert the file is `marker` + `LF`.
- **Composer multi-line send**: fill `#composer` with `LINE1\nLINE2`
  (unique markers), press Enter. Assert both markers appear in the xterm
  DOM. Then assert the file is byte-exact `LINE1  ESC LF  LINE2  LF`.
- **Toolbar keys**: click each toolbar button (esc, enter, up, down); for
  each, assert the file gains that key's distinct bytes (esc→`ESC`,
  enter→`LF`, up→`ESC [ A`, down→`ESC [ B`), each followed by an `enter`
  so the bytes flush.

### HTTP mode (fallback when playwright unavailable)

Same three behaviors through the page's own stream seam (the `stream()`
helper's WebSocket — the same full-duplex WS the page uses for both screen
frames and input), sending exactly `sendComposer()`'s frames:

- **Composer single-line submit**: text frame `marker` + binary
  `{type:"key",key:"enter"}`. Assert the marker arrives in the screen
  frame AND the file is `marker` + `LF`.
- **Composer multi-line send**: text `LINE1` + binary `{key:"altenter"}`
  + text `LINE2` + binary `{key:"enter"}`. Assert both markers arrive in
  screen frames AND the file is `LINE1  ESC LF  LINE2  LF`.
- **Toolbar keys**: binary `{key:"esc"}`, `{key:"enter"}`, `{key:"up"}`,
  `{key:"down"}`. Assert each reaches the pane and acts — the file gains
  that key's distinct bytes.

## Steps

- [x] 1. Change the pane command to `cat | tee <file>`; add `paneFile` to ctx
      + `resetPaneFile()`/`paneBytes()` helpers.
- [x] 2. Add the three browser-mode assertions + the three HTTP-mode
      assertions.
- [x] 3. Run `cd pi-tmux-mirror && npm test` — green.
- [x] 4. Update `STRUCTURE.md` (single test file change — the `test/` entry
      now also describes ticket 10 / Web II).
- [x] 5. Commit; run code-review skill.

## Out of scope

- Left/Right toolbar buttons (not in the UI toolbar — only esc/enter/up/
  down ship).
- Any change to `index.html` / bridge (the feature under test already
  works; this is verification).
