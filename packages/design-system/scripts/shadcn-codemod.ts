/**
 * Rewrites shadcn's generated parts to the design system's vocabulary (F-01,
 * T2, R1): our per-role hf- colour names, type styles, overlay-only shadows,
 * token-step spacing and control heights; removes dark: classes, opacity
 * modifiers and reserved (destructive) colours; rewrites the @/ import alias to
 * relative paths. Every change it cannot make, and every removal, is reported.
 * It always exits 0: `pnpm lint` fails on anything left unmapped.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface Report {
  line: number;
  cls: string;
  reason: string;
}

/** shadcn colour utility → ours (complete for the base-nova parts F-01 adds). */
export const COLOUR_MAP: Readonly<Record<string, string>> = {
  "bg-background": "bg-hf-canvas",
  "bg-card": "bg-hf-surface",
  "bg-popover": "bg-hf-overlay",
  "bg-muted": "bg-hf-raised",
  "bg-secondary": "bg-hf-raised",
  "bg-accent": "bg-hf-raised",
  "bg-primary": "bg-hf-accent",
  "bg-input": "bg-hf-raised",
  "bg-border": "bg-hf-subtle",
  "bg-foreground": "bg-hf-overlay",
  "text-foreground": "text-hf-primary",
  "text-card-foreground": "text-hf-primary",
  "text-popover-foreground": "text-hf-primary",
  "text-accent-foreground": "text-hf-primary",
  "text-secondary-foreground": "text-hf-primary",
  "text-muted-foreground": "text-hf-muted",
  "text-primary-foreground": "text-hf-on-accent",
  "text-primary": "text-hf-accent",
  "text-background": "text-hf-primary",
  "border-border": "border-hf-subtle",
  "border-input": "border-hf-control",
  "border-primary": "border-hf-accent",
  "border-ring": "border-hf-focus",
  "ring-ring": "ring-hf-focus",
  "outline-ring": "outline-hf-focus",
  "ring-background": "ring-hf-canvas",
  "ring-foreground": "ring-hf-subtle",
  "fill-foreground": "fill-current",
};
/** Mappings that change meaning a person should check. */
const COLOUR_REPORTED = new Set(["bg-foreground", "text-background"]);
const FONT_SIZES: Readonly<Record<string, string>> = {
  "text-xs": "text-small",
  "text-sm": "text-body",
  "text-base": "text-body",
};
const CONTROL_HEIGHTS: Readonly<Record<string, string>> = {
  "h-7": "h-control-sm",
  "h-8": "h-control-sm",
  "h-9": "h-control-md",
  "h-10": "h-control-lg",
  "h-11": "h-control-lg",
};
const SPACING_STEPS = [0, 1, 2, 3, 4, 6, 8, 12];
const SPACING_NAMES =
  "(p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y)";
const TOKEN_ARBITRARY =
  /^-?(?:bg|text|border|ring|outline|fill|stroke|shadow|rounded(?:-[a-z]+)?|p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|font|leading|tracking|decoration)-(\[[^\]]*\]|\([^)]*\))(?:\/[0-9]+)?$/;
const SPACING =
  /^(-?)(p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y)-([0-9]+(?:\.[0-9]+)?)$/;
const OVERLAY_PARTS = [
  "select",
  "combobox",
  "dropdown-menu",
  "dialog",
  "alert-dialog",
  "tooltip",
  "popover",
];
const BASE_UI_VARS =
  /^\(--(?:anchor-width|anchor-height|available-width|available-height|transform-origin)\)$/;
const SHADCN_COLOUR =
  /^(?:bg|text|border|ring|outline|fill|stroke)-(?:background|foreground|card|popover|primary|secondary|muted|accent|destructive|border|input|ring|sidebar|chart|black|white)/;

/** Splits a class into its variant prefix ("hover:data-[x=y]:") and the utility. */
function splitVariants(cls: string): [string, string] {
  let depth = 0;
  let cut = -1;
  for (let i = 0; i < cls.length; i++) {
    const c = cls[i];
    if (c === "[" || c === "(") depth++;
    else if (c === "]" || c === ")") depth--;
    else if (c === ":" && depth === 0) cut = i;
  }
  return cut < 0 ? ["", cls] : [cls.slice(0, cut + 1), cls.slice(cut + 1)];
}

function variantNames(prefix: string): string[] {
  const names: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < prefix.length; i++) {
    const c = prefix[i];
    if (c === "[" || c === "(") depth++;
    else if (c === "]" || c === ")") depth--;
    else if (c === ":" && depth === 0) {
      names.push(prefix.slice(start, i));
      start = i + 1;
    }
  }
  return names;
}

function nearestStep(n: number): number {
  let best = SPACING_STEPS[0] ?? 0;
  for (const step of SPACING_STEPS) {
    const d = Math.abs(step - n);
    const bestD = Math.abs(best - n);
    if (d < bestD || (d === bestD && step > best)) best = step;
  }
  return best;
}

/** Rewrites one class; returns the replacement classes (empty to delete) and any report reason. */
export function transformClass(cls: string, file: string): { out: string[]; reasons: string[] } {
  const reasons: string[] = [];
  const important = cls.startsWith("!") ? "!" : "";
  const [prefix, rawUtility] = splitVariants(important ? cls.slice(1) : cls);
  let utility = rawUtility;
  const wrap = (u: string) => `${important}${prefix}${u}`;

  if (variantNames(prefix).includes("dark"))
    return { out: [], reasons: ["dark: class removed (no dark variant)"] };
  if (/destructive/.test(utility)) {
    return {
      out: [],
      reasons: ["reserved colour removed from ui/* (apply a tones.ts treatment in the wrapper)"],
    };
  }

  const opacity =
    /^((?:bg|text|border|ring|outline|fill|stroke)-[a-z-]+)\/(?:[0-9]+|\[[^\]]+\])$/.exec(utility);
  if (opacity?.[1]) {
    utility = opacity[1];
    reasons.push("opacity modifier removed");
  }

  const colour = COLOUR_MAP[utility];
  if (colour !== undefined) {
    if (COLOUR_REPORTED.has(utility))
      reasons.push(`mapped ${utility} → ${colour}; check the inverted context`);
    return { out: [wrap(colour)], reasons };
  }
  if (utility === "bg-black") {
    reasons.push("backdrop bg-black mapped to bg-hf-canvas opacity-70");
    return { out: [wrap("bg-hf-canvas"), wrap("opacity-70")], reasons };
  }
  if (SHADCN_COLOUR.test(utility))
    return { out: [wrap(utility)], reasons: [...reasons, "unmapped shadcn colour"] };

  // Our type styles carry their own line height, so a /leading modifier is dropped.
  const sizeWithLeading = /^(text-(?:xs|sm|base))\/[a-z0-9]+$/.exec(utility);
  if (sizeWithLeading?.[1]) {
    const mapped = FONT_SIZES[sizeWithLeading[1]] ?? "text-body";
    return { out: [wrap(mapped)], reasons: [...reasons, `font size ${utility} → ${mapped}`] };
  }
  const size = FONT_SIZES[utility];
  if (size !== undefined)
    return { out: [wrap(size)], reasons: [...reasons, `font size ${utility} → ${size}`] };

  if (/^shadow(?:-[a-z0-9]+)?$/.test(utility) && utility !== "shadow-none") {
    const overlay = OVERLAY_PARTS.some((p) => posix.basename(file).startsWith(`${p}.`));
    if (overlay && /^shadow-(?:md|lg|xl|2xl)$/.test(utility)) {
      return {
        out: [wrap("shadow-hf-overlay")],
        reasons: [...reasons, `${utility} → shadow-hf-overlay`],
      };
    }
    return {
      out: [],
      reasons: [...reasons, `${utility} removed (cards never cast shadows, §20.3)`],
    };
  }

  const height = CONTROL_HEIGHTS[utility];
  if (height !== undefined)
    return { out: [wrap(height)], reasons: [...reasons, `${utility} → ${height}`] };

  const spacing = SPACING.exec(utility);
  if (spacing) {
    const [, neg = "", name = "", step = ""] = spacing;
    const n = Number(step);
    if (!SPACING_STEPS.includes(n)) {
      const nearest = nearestStep(n);
      if (Math.abs(nearest - n) * 4 > 8) {
        return {
          out: [wrap(utility)],
          reasons: [...reasons, "spacing off the token steps by more than 8 px; fix by hand"],
        };
      }
      return {
        out: [wrap(`${neg}${name}-${nearest}`)],
        reasons: [...reasons, `spacing ${utility} → ${name}-${nearest}`],
      };
    }
  }

  const radius = /^rounded(-[a-z]+)?-\[min\(var\(--radius-(sm|md|lg|xl)\),[0-9.]+px\)\]$/.exec(
    utility,
  );
  if (radius?.[2]) {
    const mapped = `rounded${radius[1] ?? ""}-${radius[2]}`;
    return { out: [wrap(mapped)], reasons: [...reasons, `${utility} → ${mapped}`] };
  }
  const pxRadius = /^rounded(-[a-z]+)?-\[(4|6|10|14)px\]$/.exec(utility);
  if (pxRadius?.[2]) {
    const steps: Readonly<Record<string, string>> = {
      "4": "sm",
      "6": "md",
      "10": "lg",
      "14": "xl",
    };
    const mapped = `rounded${pxRadius[1] ?? ""}-${steps[pxRadius[2]] ?? "md"}`;
    return { out: [wrap(mapped)], reasons: [...reasons, `${utility} → ${mapped}`] };
  }
  // shadcn derives small inner radii from --radius; ours is the smallest step.
  const calcRadius = /^rounded(-[a-z]+)?-\[calc\(var\(--radius\)-[0-9.]+px\)\]$/.exec(utility);
  if (calcRadius) {
    const mapped = `rounded${calcRadius[1] ?? ""}-sm`;
    return { out: [wrap(mapped)], reasons: [...reasons, `${utility} → ${mapped}`] };
  }
  const arbitrarySpacing = new RegExp(`^(-?)${SPACING_NAMES}-\\[(-?)([0-9.]+)(px|rem)\\]$`).exec(
    utility,
  );
  if (arbitrarySpacing) {
    const [, neg = "", name = "", innerNeg = "", amount = "0", unit = "px"] = arbitrarySpacing;
    const px = Number(amount) * (unit === "rem" ? 16 : 1);
    const nearest = nearestStep(px / 4);
    if (Math.abs(nearest * 4 - px) <= 8) {
      const mapped = `${neg || innerNeg ? "-" : ""}${name}-${nearest}`;
      return { out: [wrap(mapped)], reasons: [...reasons, `${utility} → ${mapped}`] };
    }
  }
  if (utility === "text-[0.8rem]")
    return { out: [wrap("text-small")], reasons: [...reasons, "text-[0.8rem] → text-small"] };

  // The focus ring is 2 px with a 2 px offset in the page colour (CLAUDE.md §20.9); shadcn
  // draws 3 px with no offset. Only shadcn's rings (ring-3, ring-[Npx]) are rewritten, so a
  // second run adds nothing.
  const focusRing = () => {
    const focus = prefix.includes("focus-visible");
    return {
      out: focus
        ? [wrap("ring-2"), wrap("ring-offset-2"), wrap("ring-offset-hf-canvas")]
        : [wrap("ring-2")],
      reasons: [...reasons, `${utility} → ring-2${focus ? " with a 2 px canvas offset" : ""}`],
    };
  };
  if (utility === "ring-3") return focusRing();
  const ringWidth = /^(ring|outline)-\[[0-9.]+px\]$/.exec(utility);
  if (ringWidth?.[1] === "ring") return focusRing();
  if (ringWidth?.[1])
    return {
      out: [wrap(`${ringWidth[1]}-2`)],
      reasons: [...reasons, `${utility} → ${ringWidth[1]}-2`],
    };

  // Arbitrary values are reported only in utilities that carry design tokens
  // (colour, spacing, type, radius, shadow); layout and size utilities may use
  // them. Arbitrary variables are reported everywhere except Base UI's.
  const arbitrary = TOKEN_ARBITRARY.exec(utility) ?? /^-?[a-z0-9-]*(\([^)]*\))$/.exec(utility);
  if (arbitrary?.[1] && !BASE_UI_VARS.test(arbitrary[1])) {
    return {
      out: [wrap(utility)],
      reasons: [...reasons, "arbitrary value; replace with a theme name"],
    };
  }
  return { out: [wrap(utility)], reasons };
}

function relativeImport(file: string, target: string): string {
  const from = posix.dirname(file.split("\\").join("/"));
  let rel = posix.relative(from, `src/${target}`);
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel;
}

/** Rewrites one source file. `file` is the path relative to the package root. */
export function transform(source: string, file: string): { output: string; reports: Report[] } {
  const reports: Report[] = [];
  const lineAt = (index: number) => source.slice(0, index).split("\n").length;

  // The CLI adds "use client" on some runs and not others; the console is a
  // Vite SPA without React Server Components, so the directive is dropped.
  let output = source.replace(/^(["'])use client\1;?\s*\n/, "");
  output = output.replace(
    /(from\s+|import\s+)(["'])@\/([^"']+)\2/g,
    (_m, kw: string, q: string, path: string) => {
      const target = path === "lib/utils" ? "lib/cn" : path;
      return `${kw}${q}${relativeImport(file, target)}${q}`;
    },
  );
  // The registry's parts import cn from the npm package "cn"; ours knows the hf- theme names.
  output = output.replace(
    /(from\s+)(["'])cn\2/g,
    (_m, kw: string, q: string) => `${kw}${q}${relativeImport(file, "lib/cn")}${q}`,
  );

  output = output.replace(
    /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g,
    (literal: string, quote: string, body: string, offset: number) => {
      if (body.startsWith(".") || body.startsWith("@/") || !/[a-z]/.test(body)) return literal;
      const tokens = body.split(/(\s+)/);
      let changed = false;
      const rebuilt = tokens
        .map((tok) => {
          if (/^\s*$/.test(tok)) return tok;
          const { out, reasons } = transformClass(tok, file);
          for (const reason of reasons) reports.push({ line: lineAt(offset), cls: tok, reason });
          const joined = out.join(" ");
          if (joined !== tok) changed = true;
          return joined;
        })
        .join("")
        .replace(/ {2,}/g, " ")
        .replace(/^ | $/g, "");
      return changed ? `${quote}${rebuilt}${quote}` : literal;
    },
  );
  return { output, reports };
}

function listFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => join(dir, f));
}

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const files =
    args.length > 0 ? args.map((a) => resolve(pkg, a)) : listFiles(join(pkg, "src/components/ui"));
  for (const path of files) {
    const rel = relative(pkg, path).split("\\").join("/");
    const { output, reports } = transform(readFileSync(path, "utf8"), rel);
    writeFileSync(path, output);
    for (const r of reports) console.log(`${rel}:${r.line} ${r.cls} ${r.reason}`);
  }
}
