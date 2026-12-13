import { formatHex8, parse, wcagContrast, type Rgb } from "culori";
import { resolveVars, type TokenMap } from "./tokens.js";

/** An opaque or translucent sRGB colour. */
function toRgb(value: string): Rgb {
  const mix = /^color-mix\(\s*in srgb,\s*(.+?)\s+(\d+(?:\.\d+)?)%,\s*transparent\s*\)$/.exec(value);
  if (mix?.[1] && mix[2]) {
    // color-mix(in srgb, C p%, transparent) is C at alpha p (premultiplied mixing).
    const base = toRgb(mix[1]);
    return { ...base, alpha: (base.alpha ?? 1) * (Number(mix[2]) / 100) };
  }
  const parsed = parse(value);
  if (!parsed) throw new Error(`Not a colour: ${value}`);
  const { r, g, b, alpha } = parsed as Rgb;
  return { mode: "rgb", r, g, b, alpha: alpha ?? 1 };
}

/** Composites a possibly translucent colour over an opaque one. */
function over(top: Rgb, bottom: Rgb): Rgb {
  const a = top.alpha ?? 1;
  return {
    mode: "rgb",
    r: top.r * a + bottom.r * (1 - a),
    g: top.g * a + bottom.g * (1 - a),
    b: top.b * a + bottom.b * (1 - a),
    alpha: 1,
  };
}

/**
 * WCAG contrast of `fg` on `bg`; `under` is the surface a translucent `bg`
 * (a tint) sits on. Expressions are theme expressions (var(), color-mix()).
 */
export function contrast(
  fg: string,
  bg: string,
  under: string | undefined,
  tokens: TokenMap,
): number {
  let background = toRgb(resolveVars(bg, tokens));
  if ((background.alpha ?? 1) < 1) {
    if (under === undefined)
      throw new Error(`Translucent background ${bg} needs a surface under it`);
    background = over(background, toRgb(resolveVars(under, tokens)));
  }
  const foreground = over(toRgb(resolveVars(fg, tokens)), background);
  return wcagContrast(formatHex8(foreground), formatHex8(background));
}
