// Fake-pi fixture: loads the REAL extension factory and drives it, so the
// suite tests behaviour (what the user sees) instead of internals.
//
// The fixture implements just enough of the pi extension API for the factory
// to load: `on("session_start" | "session_shutdown", …)` and
// `registerCommand(…)`. It captures the handlers/commands the factory
// registers and lets a test:
//   1. load the real factory  — `factory(fake.pi)`
//   2. emit a lifecycle event — `await fake.emit("session_start", ev, ctx)`
//   3. invoke a command       — `await fake.invoke("mirror-start", "", ctx)`
//
// The context passed in is RECORDED: every user-visible interaction
// (ui.notify / ui.confirm / ui.editor / waitForIdle / shutdown) lands in an
// array the test asserts on. The fixture's PUBLIC types are the installed
// pi's extension types — the SAME types the gate typechecks the entry
// against (one contract, two consumers: index.ts receives ExtensionAPI,
// the fixture provides it). The implementations are minimal stubs (a fake),
// cast to those types so the public surface is the real contract.
//
// .mts so it is unambiguously ESM under the gate's NodeNext resolution; runs
// directly under Node (type-stripping) — no build step. Lives in the
// repo-root test/ dir (outside the package's `files` boundary), so npm pack /
// pi install never ship it.
// ship it.

// The installed pi's extension types (one contract, two consumers). A bare
// `@earendil-works/…` import would not resolve from test/ (the dependency
// lives in pi-tmux-mirror/node_modules), so we import the same declarations
// by relative path — the gate typechecks this file against them.
import type {
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionUIContext,
  SessionShutdownEvent,
  SessionStartEvent,
  SlashCommandInfo,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/index.js";

// ---------------------------------------------------------------------------
// Recording UI: every user-visible call is captured for later assertion.
// ---------------------------------------------------------------------------

export interface NotifyRec {
  message: string;
  type: "info" | "warning" | "error";
}
export interface ConfirmRec {
  title: string;
  message: string;
}
export interface EditorRec {
  title: string;
}

/**
 * A UI context that RECORDS interactions. The recordings live on the
 * `notifies` / `confirms` / `editors` arrays; `confirm`/`editor` resolve to
 * `onConfirm`/`onEditor` (a test can pre-program the answer, or read the
 * recordings afterwards to assert on what was asked).
 */
export function makeUi(opts: { onConfirm?: () => boolean; onEditor?: () => string | null } = {}): ExtensionUIContext & {
  notifies: NotifyRec[];
  confirms: ConfirmRec[];
  editors: EditorRec[];
} {
  const ui = {
    notifies: [] as NotifyRec[],
    confirms: [] as ConfirmRec[],
    editors: [] as EditorRec[],
    select: async () => undefined,
    confirm: async (title: string, message: string) => {
      ui.confirms.push({ title, message });
      return opts.onConfirm ? opts.onConfirm() : true;
    },
    input: async () => undefined,
    notify: (message: string, type: "info" | "warning" | "error" = "info") => {
      ui.notifies.push({ message, type });
    },
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    editor: async (title: string) => {
      ui.editors.push({ title });
      return opts.onEditor ? opts.onEditor() : null;
    },
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    getAllThemes: () => ({}),
    getTheme: () => undefined,
    setTheme: () => ({}),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
  } as unknown as ExtensionUIContext & { notifies: NotifyRec[]; confirms: ConfirmRec[]; editors: EditorRec[] };
  return ui;
}

// ---------------------------------------------------------------------------
// Context: the object the factory's handlers receive.
// ---------------------------------------------------------------------------

export interface ContextRecord {
  ui: ReturnType<typeof makeUi>;
  /** waitForIdle() calls. */
  waits: number;
  /** shutdown() calls. */
  shutdowns: number;
  /** the session file, as the real pi would report it. */
  sessionFile: string | undefined;
}

/**
 * Build a recorded command context. `cwd`/`sessionFile` are what the test
 * wants the extension to see; `ui` is a fresh recording UI unless supplied.
 * `waitForIdle`/`shutdown` are counted (a test asserts on the counts, e.g.
 * `/mirror-tmux` waits for idle then shuts the pi down).
 */
export function makeContext(opts: { cwd?: string; sessionFile?: string; ui?: ContextRecord["ui"] } = {}): ExtensionCommandContext & ContextRecord {
  const ui = opts.ui ?? makeUi();
  const rec: ContextRecord = { ui, waits: 0, shutdowns: 0, sessionFile: opts.sessionFile };
  const ctx = {
    // ExtensionContext
    ui,
    mode: "tui" as const,
    hasUI: true,
    cwd: opts.cwd ?? process.cwd(),
    sessionManager: { getSessionFile: () => rec.sessionFile },
    modelRegistry: {},
    model: undefined,
    scopedModels: [] as readonly unknown[],
    isIdle: () => true,
    isProjectTrusted: () => true,
    signal: undefined,
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {
      rec.shutdowns++;
    },
    getContextUsage: () => undefined,
    compact: () => {},
    getSystemPrompt: () => "",
    // ExtensionCommandContext
    getSystemPromptOptions: () => ({}),
    waitForIdle: async () => {
      rec.waits++;
    },
    newSession: async () => ({ cancelled: false }),
    fork: async () => ({ cancelled: false }),
    navigateTree: async () => ({ cancelled: false }),
    switchSession: async () => ({ cancelled: false }),
    reload: async () => {},
  } as unknown as ExtensionCommandContext & ContextRecord;
  return ctx;
}

// ---------------------------------------------------------------------------
// The fake ExtensionAPI: load the real factory, then drive it.
// ---------------------------------------------------------------------------

interface RegisteredCommandRec {
  name: string;
  description?: string;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

/**
 * A tool the factory registered via `pi.registerTool`, recorded as the real
 * ExtensionAPI receives it (ToolDefinition). `execute` is invoked by the
 * test with a RECORDED context (makeContext) in place of pi's real
 * ExtensionToolContext — the recorded context's `cwd` is the session cwd
 * the extension resolves against, and the tool never needs the
 * `tools`/`executeTool` surface (no nested calls in this product).
 */
export interface RegisteredToolRec {
  name: string;
  label?: string;
  description?: string;
  /** The system-prompt snippet ("when to use it"); absent = not opted in. */
  promptSnippet?: string;
  parameters: unknown;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionCommandContext,
  ): Promise<unknown>;
}

export interface FakePi {
  /** Pass this to the real extension factory: `factory(fake.pi)`. */
  pi: { getCommands?: () => SlashCommandInfo[] } & Record<string, unknown>;
  /** Emit a lifecycle event to the handler the factory registered. */
  emit(
    event: "session_start" | "session_shutdown",
    payload: SessionStartEvent | SessionShutdownEvent,
    ctx: ExtensionContext,
  ): Promise<void>;
  /** Invoke a command the factory registered, by name. */
  invoke(name: string, args: string, ctx: ExtensionCommandContext): Promise<void>;
  /** Names of the commands the factory registered (manifest source). */
  commandNames(): string[];
  /** The tools the factory registered (ToolDefinition records). */
  tools(): RegisteredToolRec[];
  /** Invoke a tool the factory registered, by name (drives execute). */
  invokeTool(
    name: string,
    params: Record<string, unknown>,
    ctx: ExtensionCommandContext,
  ): Promise<unknown>;
}

/**
 * Create the fake pi. Then load the real factory: `factory(fake.pi)` (the
 * factory is `export default` from index.ts (the package entry).
 *
 * `opts.commands` records the session's FULL command list — extension
 * commands, prompt templates, skill commands — in the documented list shape
 * (name, description, source, sourceInfo; skill entries named `skill:<name>`).
 * When supplied, the fake pi answers `getCommands()` with it, exactly as
 * pi's ExtensionAPI does once the runtime is bound (during extension
 * loading the real pi throws — the list only ever matters from
 * session_start on, which is when the extension consumes it).
 */
export function createFakePi(opts: { commands?: SlashCommandInfo[] } = {}): FakePi {
  const handlers: Partial<Record<"session_start" | "session_shutdown", (event: unknown, ctx: ExtensionContext) => unknown>> = {};
  const commands: RegisteredCommandRec[] = [];
  const tools: RegisteredToolRec[] = [];

  const pi: { getCommands?: () => SlashCommandInfo[] } & Record<string, unknown> = {
    on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
      if (event === "session_start" || event === "session_shutdown") {
        handlers[event] = handler;
      }
      return () => {};
    },
    registerCommand: (name: string, options: { description?: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) => {
      commands.push({ name, description: options.description, handler: options.handler });
    },
    // ToolDefinition is structural: record the surface the tests assert on
    // (name/label/description/promptSnippet/parameters) and drive execute.
    registerTool: (tool: RegisteredToolRec) => {
      tools.push(tool);
    },
  };
  if (opts.commands) pi.getCommands = () => opts.commands!;

  return {
    pi,
    async emit(event, payload, ctx) {
      const h = handlers[event];
      if (!h) throw new Error(`no handler registered for ${event} (load the factory first)`);
      await (h as (e: unknown, c: ExtensionContext) => unknown)(payload, ctx);
    },
    async invoke(name, args, ctx) {
      const cmd = commands.find((c) => c.name === name);
      if (!cmd) throw new Error(`command not registered: ${name} (have: ${commands.map((c) => c.name).join(", ")})`);
      await cmd.handler(args, ctx);
    },
    commandNames: () => commands.map((c) => c.name),
    tools: () => tools,
    async invokeTool(name, params, ctx) {
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error(`tool not registered: ${name} (have: ${tools.map((t) => t.name).join(", ") || "none"})`);
      // The real pi passes an ExtensionToolContext; the recorded context is
      // the same ExtensionContext surface (plus cwd) the tool reads.
      return tool.execute(`call-${name}`, params, undefined, undefined, ctx as ExtensionCommandContext);
    },
  };
}
