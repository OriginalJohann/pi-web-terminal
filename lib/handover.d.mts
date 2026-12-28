// Type declarations for handover.mjs (the module itself stays plain JS — pi
// loads the entry via jiti, and the .mjs files never go through a build step).

export type HandoverMode = "phone" | "tmux";

/** Async events that outlive the returned promise (slow path only). */
export interface HandoverEventDetail {
  paneId: string;
  paneName: string;
  /** late-died only: the pane stderr log tail. */
  logTail?: string;
}

export interface HandoverConfig {
  mode: HandoverMode;
  /** The verified session file, or null (the pane runs a fresh pi). */
  sessionFile: string | null;
  cols: number;
  rows: number;
  /** The tmux session name (caller: `pi-phone-…` / `pi-mirror-…`). */
  paneName: string;
  /** The env tmux socket the pane is spawned into (null = default socket). */
  socket: string | null;
  /** Is the CALLER inside tmux (its pane env present)? */
  insideTmux: boolean;
  /** Is the caller's pane still alive on its socket? (stale-env guard). */
  probeCallerPane: () => Promise<boolean>;
  /** The pane stderr log path (phone mode; the glue owns the file). */
  paneLog?: string | null;
  /**
   * Spawn the pane (`tmux new-session -d -s <paneName> -x <cols>
   * -y <rows> <cmd>` on <socket>), then resolve the pane id.
   * RESOLVES the paneId; REJECTS when the spawn fails or no pane is found.
   */
  spawn: (cmd: string, socket: string | null) => Promise<string>;
  pollRegistration: (id: string) => Promise<boolean>;
  share: (id: string) => Promise<void>;
  probePane: () => Promise<boolean>;
  captureLastScreen: (paneId: string) => Promise<string>;
  readLog: (paneLog: string) => Promise<string>;
  /** The slow path's async events (late-ready / late-died). */
  onEvent: (event: "late-ready" | "late-died", detail: HandoverEventDetail) => void;
  /** Injectable clock (ms). */
  now?: () => number;
  /** Injectable sleep. */
  wait?: (ms: number) => Promise<void>;
  /** One-shot at +ms (tests inject a manual pump). */
  schedule?: (ms: number, fn: () => Promise<void>) => void;
  /** Override the mode budgets (tests). */
  budget?: { waitMs?: number; paceMs?: number; bgMs?: number };
  /** The pane is up (glue: apply the history-limit). */
  onSpawned?: (name: string) => void;
}

export interface HandoverEvidence {
  lastScreen: string;
  logTail: string;
  paneLog: string;
}

export type HandoverResult =
  | { status: "refused"; reason: "stale-tmux-env"; paneId: null; forkSkipped: boolean }
  | { status: "ready"; paneId: string; sessionFile: string | null; forkSkipped: boolean }
  | { status: "slow"; paneId: string; sessionFile: string | null; forkSkipped: boolean }
  | { status: "died"; paneId: string; forkSkipped: boolean; evidence: HandoverEvidence }
  | { status: "spawn-failed"; paneId: null; error: string; forkSkipped: boolean };

export function paneCommand(p: {
  mode: HandoverMode;
  sessionFile: string | null;
  paneLog?: string | null;
}): string;

export function runHandover(cfg: HandoverConfig): Promise<HandoverResult>;
