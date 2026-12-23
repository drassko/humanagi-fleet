/**
 * Reads the design tokens and the Tailwind theme for the contrast check (F-01).
 * Token values come from the generated tokens.css, per theme; theme names
 * (hf-surface, hf-status-idle-tint …) resolve to token expressions through
 * theme.css's @theme inline entries, so there is no second hand-written map.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import postcss, { type Rule } from "postcss";

export const STYLES = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/styles");
export type Theme = "dark" | "light";
export type TokenMap = Map<string, string>;

/** Custom properties per theme. Light = dark (incl. the theme-independent :root block) overridden by the light block. */
export function readTokens(): Record<Theme, TokenMap> {
  const root = postcss.parse(readFileSync(resolve(STYLES, "tokens.css"), "utf8"));
  const dark: TokenMap = new Map();
  const lightOnly: TokenMap = new Map();
  root.walkRules((rule: Rule) => {
    const selectors = rule.selectors.map((s) => s.trim());
    const target = selectors.includes('[data-theme="light"]')
      ? lightOnly
      : selectors.includes(":root") || selectors.includes('[data-theme="dark"]')
        ? dark
        : null;
    if (!target) return;
    rule.walkDecls((decl) => {
      if (decl.prop.startsWith("--")) target.set(decl.prop.slice(2), decl.value.trim());
    });
  });
  const light: TokenMap = new Map([...dark, ...lightOnly]);
  return { dark, light };
}

/** Theme colour names (without the namespace) to their value expression, from theme.css. */
export function readThemeColours(): Map<string, string> {
  const css = readFileSync(resolve(STYLES, "theme.css"), "utf8");
  const names = new Map<string, string>();
  const entry =
    /--(?:(?:background|text|border|ring|outline)-color|fill|stroke)-(hf-[a-z0-9-]+):\s*([^;]+);/g;
  for (const m of css.matchAll(entry)) {
    const [, name, raw] = m;
    if (name === undefined || raw === undefined) continue;
    // Formatting may wrap a long value across lines; compare and store it on one line.
    const value = raw.replace(/\s+/g, " ").trim();
    const existing = names.get(name);
    if (existing !== undefined && existing !== value) {
      throw new Error(`Theme name ${name} maps to two values: ${existing} and ${value}`);
    }
    names.set(name, value);
  }
  return names;
}

/** Literal values in theme.css's plain @theme block (radius, font families). */
export function readThemeLiterals(): Map<string, string> {
  const css = readFileSync(resolve(STYLES, "theme.css"), "utf8");
  const literals = new Map<string, string>();
  for (const m of css.matchAll(/^\s*--((?:radius|font)-[a-z-]+):\s*([^;]+);/gm)) {
    if (m[1] && m[2]) literals.set(m[1], m[2].trim());
  }
  return literals;
}

/** Resolves var(--x) references recursively against a theme's tokens. */
export function resolveVars(value: string, tokens: TokenMap, depth = 0): string {
  if (depth > 10) throw new Error(`Too many var() levels in ${value}`);
  return value.replace(/var\(--([a-z0-9-]+)\)/g, (_m, name: string) => {
    const v = tokens.get(name);
    if (v === undefined) throw new Error(`Unknown token --${name}`);
    return resolveVars(v, tokens, depth + 1);
  });
}
