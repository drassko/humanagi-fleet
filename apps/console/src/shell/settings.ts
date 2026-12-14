/**
 * Per-browser settings (F-02, Technical Plan §5): theme and nav collapse, under
 * one versioned key. F-04 moves them to the server and this key becomes their
 * cache. public/theme-init.js reads the same key before the first paint.
 */
export const SETTINGS_KEY = "humanagi.settings.v1";

export type Theme = "dark" | "light";

export interface Settings {
  theme: Theme;
  navCollapsed: boolean;
}

export const DEFAULT_SETTINGS: Settings = { theme: "dark", navCollapsed: false };

function browserStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** The stored settings; any error or unknown value falls back to the default. */
export function readSettings(storage: Storage | undefined = browserStorage()): Settings {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(SETTINGS_KEY) ?? "{}");
    if (typeof raw !== "object" || raw === null) return DEFAULT_SETTINGS;
    const { theme, navCollapsed } = raw as Record<string, unknown>;
    return {
      theme: theme === "light" || theme === "dark" ? theme : DEFAULT_SETTINGS.theme,
      navCollapsed:
        typeof navCollapsed === "boolean" ? navCollapsed : DEFAULT_SETTINGS.navCollapsed,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/** Stores part of the settings; a storage that refuses (private mode, quota) is ignored. */
export function writeSettings(
  partial: Partial<Settings>,
  storage: Storage | undefined = browserStorage(),
): void {
  try {
    storage?.setItem(SETTINGS_KEY, JSON.stringify({ ...readSettings(storage), ...partial }));
  } catch {
    // The setting lasts for this page only.
  }
}
