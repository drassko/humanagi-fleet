import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, readSettings, SETTINGS_KEY, writeSettings } from "./settings";

class MemoryStorage implements Storage {
  private readonly data = new Map<string, string>();
  get length() {
    return this.data.size;
  }
  clear() {
    this.data.clear();
  }
  getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  key(index: number) {
    return [...this.data.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
  setItem(key: string, value: string) {
    this.data.set(key, value);
  }
}

describe("settings", () => {
  it("falls back to dark and expanded when nothing is stored", () => {
    expect(readSettings(new MemoryStorage())).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS).toEqual({ theme: "dark", navCollapsed: false });
  });

  it("falls back to the default on invalid JSON", () => {
    const storage = new MemoryStorage();
    storage.setItem(SETTINGS_KEY, "{not json");
    expect(readSettings(storage)).toEqual(DEFAULT_SETTINGS);
  });

  it("ignores an unknown theme and a non-boolean collapse", () => {
    const storage = new MemoryStorage();
    storage.setItem(SETTINGS_KEY, JSON.stringify({ theme: "sepia", navCollapsed: "yes" }));
    expect(readSettings(storage)).toEqual(DEFAULT_SETTINGS);
  });

  it("round-trips, merging partial writes", () => {
    const storage = new MemoryStorage();
    writeSettings({ theme: "light" }, storage);
    writeSettings({ navCollapsed: true }, storage);
    expect(readSettings(storage)).toEqual({ theme: "light", navCollapsed: true });
  });

  it("survives a storage that refuses", () => {
    const refusing = new MemoryStorage();
    refusing.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    expect(() => writeSettings({ theme: "light" }, refusing)).not.toThrow();
    expect(readSettings(undefined)).toEqual(DEFAULT_SETTINGS);
  });

  it("uses the same key as public/theme-init.js", () => {
    const script = readFileSync(
      path.join(import.meta.dirname, "..", "..", "public", "theme-init.js"),
      "utf8",
    );
    expect(script).toContain(`"${SETTINGS_KEY}"`);
  });
});
