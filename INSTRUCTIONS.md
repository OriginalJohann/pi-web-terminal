# Instructions for Pi-Agent Web Mirror & tmux Bridge Development

## 1. Role & Objective

* **Goal:** Develop a `pi` coding agent extension, a local background bridge/web server, and a mobile-friendly web UI to mirror active `pi` terminal sessions 1:1 from a desktop PC to other devices on the local network (primarily smartphones), allowing seamless session switching and interactive input.

* **Target Features:**

  * **1:1 Terminal Mirroring via `tmux`:**

    * Mirror active `pi` sessions running inside `tmux` with full ANSI colors, TUI layouts, status lines, and custom widgets intact.

    * Preserve 100% of native `pi` functionality, including all installed third-party extensions, skills, prompt templates, and tools.

  * **Pi-Agent Extension (`TypeScript`) & Slash Commands:**

    * Automatically detect when `pi` runs inside a `tmux` session and register the active session (session ID/path, working directory, PID, `tmux` socket/session/window/pane target) with the local bridge service.

    * Keep session metadata synchronized across `pi` lifecycle events (`session_start`, `session_switch`, `session_shutdown`, `/new`, `/resume`, `/fork`, `/reload`) without interfering with existing UI hooks or other extensions.

    * **Slash Command Control (`/mirror ...`):** Expose interactive slash commands inside `pi` to manage `tmux` migration and sharing state directly from the agent prompt:

      * `/mirror tmux` (or equivalent subcommand): Migrate/re-open the currently active `pi` session inside a `tmux` session (e.g., spawning a new `tmux` session/window resuming the current `pi` session file and replacing/handing over the non-`tmux` process cleanly) if `pi` was originally started outside of `tmux`.

      * `/mirror start`: Enable/publish web mirroring for the active `tmux`-backed session (and ensure the bridge service is reachable/active).

      * `/mirror stop`: Disable/unpublish web mirroring for the active session without terminating the underlying `pi` or `tmux` session.

      * `/mirror status`: Display current mirror state, `tmux` target details (session/window/pane), bridge connection status, and the local network URL (plus auth token/QR hint if applicable).

  * **Added 2026-11-21 (user requirement):** a slash command that opens the password/token file (`~/.pi/mirror/token`) in the system's default editor, so the user can set/change the password from inside pi without leaving the prompt.

  * **Local Bridge & Web Server:**

    * Maintain a live registry of shared `pi` sessions backed by `tmux`.

    * Stream real-time PTY/pane output over WebSockets and forward user input back to the target `tmux` pane (`send-keys` / PTY attachment).

    * Secure LAN access with token/password authentication.

  * **Mobile-First Web UI (`xterm.js`):**

    * Provide a session switcher displaying all active shared `pi` sessions (including project directory / CWD and status).

    * Render the selected `tmux` pane 1:1 via `xterm.js` with touch-friendly scrolling/zooming and an optional resize-lock mode so mobile clients do not inadvertently shrink the desktop terminal layout (`SIGWINCH`).

    * Provide an on-screen mobile helper toolbar for essential terminal control keys (`Esc`, `Ctrl+C`, `Enter`, `Alt+Enter`, `Tab`, arrow keys).

## 2. Communication & Documentation Standards

* **User Communication:** Primary language for chat interface communication is **English**.

* **Code & Documentation:** Write ALL documentation, commit messages, code comments, system notes, and planning files in **English**.

* **User Notifications:** Promptly inform the user whenever manual verification on a smartphone/LAN device or starting a live `pi` session inside `tmux` is required for testing.

## 3. Core Functional Requirements

* **tmux Integration, Migration & Session Lifecycle:**

  * Rely on `tmux` as the session multiplexer and terminal state backend.

  * Support seamless transition via `/mirror tmux` when a user starts `pi` in a regular terminal and later decides to mirror it—preserving the active conversation/session state (`--session` / resume mechanism) during handover into `tmux`.

  * Support explicit opt-in/opt-out sharing controls via `/mirror start` and `/mirror stop` (as well as configurable auto-share behavior if desired).

  * Cleanly deregister or mark sessions inactive when `pi` exits, sharing is stopped, or the underlying `tmux` pane closes.

* **Full Compatibility Guarantee:**

  * Never wrap `pi` in `--mode rpc` or `--mode json` if doing so strips native TUI rendering or disables third-party interactive extensions; mirror the genuine interactive terminal session.

  * Ensure the registration extension and `/mirror` commands operate alongside any user-installed extensions without claiming exclusive TUI overrides.

* **Analysis & Resource Handling:**

  * Write all architecture notes, protocol specifications, and analysis results as Markdown files in the `./resources` folder.

  * Utilize existing files in `./resources` as reference and context sources.

* **Environment Integration (if applicable):**

  * Keep dependencies clean, self-contained, and reproducible (e.g., local `package.json` or Nix shell definitions in `./shells` if working in a NixOS environment).

## 4. Execution Guidelines & AI Constraints

* **Adherence to AGENTS.md:** Respect all workspace limits, planning steps (`./plans/`), execution logging (`./scratchpad/`), security rules, and stop conditions defined in `AGENTS.md` (if present in the workspace).

* **No Unverified Assumptions:** Ask the user before proceeding if `pi` extension API details (e.g., slash command registration API, session resume flags, or process handover behavior), `tmux` socket/session naming conventions, preferred runtime (Node.js vs. Bun), or LAN authentication mechanisms are ambiguous.

* **Isolated Testing:**

  * Test `tmux` attachment, `/mirror` command handlers, input injection, and multi-session switching using dedicated, isolated test `tmux` server sockets (`tmux -L pi-mirror-test ...`) so the user's active desktop terminal sessions are never disrupted during automated tests.
