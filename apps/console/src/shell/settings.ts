/**
 * Settings (F-02, Technical Plan §5; F-04 §9): theme and nav collapse. Since
 * F-04 they are stored on the server (`PUT /v1/me/settings`, `settings` in
 * `/v1/me`); this key is their cache, which public/theme-init.js and Keycloak's
 * pages read before the first paint. On the first sign-in (`settings: null`)
 * the cache is uploaded once; afterwards the server wins.
 */
import type { MeSettings } from "@humanagi/shared/access";
import { apiFetch, loadedHereNow } from "./api";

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

/** Saves the settings on the server; a failure keeps the cache, which the next save sends again. */
export async function uploadSettings(settings: Settings): Promise<void> {
  try {
    await apiFetch("/v1/me/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(settings),
    });
  } catch {
    // Offline or the API is down: the browser keeps the value for now.
  }
}

/** Stores part of the settings in the cache and, once `/v1/me` has loaded, on the server. */
export function saveSettings(partial: Partial<Settings>): void {
  writeSettings(partial);
  if (loadedHereNow() !== null) void uploadSettings(readSettings());
}

/**
 * After `/v1/me` loads: the server's settings replace the cache, or, for a
 * person with none saved yet, the cache is uploaded once. Returns the theme to
 * show.
 */
export function syncSettingsOnLoad(server: MeSettings | null): Settings {
  if (server === null) {
    const cached = readSettings();
    void uploadSettings(cached);
    return cached;
  }
  writeSettings(server);
  return server;
}
