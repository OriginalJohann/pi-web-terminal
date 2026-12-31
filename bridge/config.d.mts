// Type declarations for config.mjs (the module itself stays plain JS — pi
// loads the entry via jiti, and the .mjs files never go through a build step).

export const CONFIG_FILENAME: "mirror.json";

export const DEFAULT_CONFIG: {
  historyLimit: number;
  logging: boolean;
  maxOfferMb: number;
};

/**
 * Validate the user config; absent/malformed values fall back to defaults.
 * The authoritative file lives in the user-state dir (next to the shared
 * secret); on the first load where it is absent, an old-location (package
 * root) config file is migrated once, or the built-in defaults seed it.
 */
export function loadConfig(
  callerDir: string,
  opts?: { log?: (msg: string) => void },
): {
  historyLimit: number;
  logging: boolean;
  maxOfferMb: number;
};

/** Resolve the extension ROOT dir from a dir inside the extension. */
export function resolveExtDir(callerDir: string): string;

/**
 * The authoritative config file: the user-state dir (next to the shared
 * secret); MIRROR_CONFIG_FILE overrides (test seam).
 */
export function resolveConfigFile(): string;
