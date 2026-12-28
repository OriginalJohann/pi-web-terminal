// Type declarations for config.mjs (the module itself stays plain JS — pi
// loads the entry via jiti, and the .mjs files never go through a build step).

export const CONFIG_FILENAME: "mirror.json";

export const DEFAULT_CONFIG: { historyLimit: number; logging: boolean };

/** Validate the user config; absent/malformed values fall back to defaults. */
export function loadConfig(
  callerDir: string,
  opts?: { log?: (msg: string) => void },
): { historyLimit: number; logging: boolean };

/** Resolve the extension ROOT dir from a dir inside the extension. */
export function resolveExtDir(callerDir: string): string;
