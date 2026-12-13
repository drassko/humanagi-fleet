import { describe, expect, it } from "vitest";
import { CONTRAST_PAIRS } from "./contrast-pairs.js";
import { contrast } from "./support/contrast.js";
import { readThemeColours, readThemeLiterals, readTokens, type Theme } from "./support/tokens.js";

const tokens = readTokens();
const theme = readThemeColours();
const THEMES: Theme[] = ["dark", "light"];

function expr(name: string): string {
  const value = theme.get(name);
  if (value === undefined) throw new Error(`No theme colour ${name} in theme.css`);
  return value;
}

describe("contrast pairs", () => {
  it("name only theme colours that exist", () => {
    for (const pair of CONTRAST_PAIRS) {
      for (const name of [pair.fg, pair.bg, pair.under].filter(
        (n): n is string => n !== undefined,
      )) {
        expect(theme.has(name), `${pair.group}: ${name} is not a theme colour`).toBe(true);
      }
    }
  });

  for (const t of THEMES) {
    describe(t, () => {
      for (const pair of CONTRAST_PAIRS) {
        const label = `${pair.group}: ${pair.fg} on ${pair.bg}${pair.under ? ` over ${pair.under}` : ""} (${t})`;
        it(label, () => {
          const ratio = contrast(
            expr(pair.fg),
            expr(pair.bg),
            pair.under === undefined ? undefined : expr(pair.under),
            tokens[t],
          );
          expect(
            ratio,
            `${label}: ${ratio.toFixed(2)}:1, needs ${pair.min}:1`,
          ).toBeGreaterThanOrEqual(pair.min);
        });
      }
    });
  }
});

describe("theme.css literal values", () => {
  it("equal the tokens they stand for", () => {
    const literals = readThemeLiterals();
    const expected: Record<string, string> = {
      "radius-sm": "radius-sm",
      "radius-md": "radius-md",
      "radius-lg": "radius-lg",
      "radius-xl": "radius-xl",
      "font-ui": "font-sans",
      "font-data": "font-mono",
    };
    for (const [themeName, token] of Object.entries(expected)) {
      expect(literals.get(themeName), `--${themeName}`).toBe(tokens.dark.get(token));
    }
  });
});
