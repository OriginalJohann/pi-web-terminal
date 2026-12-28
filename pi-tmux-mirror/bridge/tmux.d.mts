// Type declarations for tmux.mjs (the module itself stays plain JS — pi loads
// the entry via jiti, and the .mjs files never go through a build step).

/** A session-like object; only `tmuxSocket` is used by the wrapper. */
export interface TmuxSession {
  /** Full tmux socket path, or null for the default socket. */
  tmuxSocket?: string | null;
}

/**
 * Run a tmux command against `s`'s socket. Resolves with stdout; rejects with
 * an Error carrying `code` on failure.
 */
export function tmuxExec(
  s: TmuxSession,
  args: string[],
  opts?: { timeout?: number },
): Promise<string>;

/** Resolve the tmux binary (MIRROR_TMUX > PATH > /nix/store > "tmux"). */
export function findTmuxBin(): string;
