import { describe, expect, it } from "vitest";
import {
  budgetProblems,
  measureBuild,
  sizeOfBytes,
  type Budget,
  type Manifest,
  type Size,
} from "./check-bundle-budget";

// Synthetic manifest: file names and sizes only (CLAUDE.md §5.2).
const MANIFEST: Manifest = {
  "index.html": {
    file: "assets/index.js",
    isEntry: true,
    imports: ["_shared.js", "_vendor.js"],
    dynamicImports: ["src/pages/Sites.tsx"],
    css: ["assets/index.css"],
  },
  "_vendor.js": { file: "assets/vendor.js", imports: ["_shared.js"] },
  "_shared.js": { file: "assets/shared.js" },
  "src/pages/Sites.tsx": {
    file: "assets/Sites.js",
    isDynamicEntry: true,
    imports: ["_shared.js"],
    css: ["assets/Sites.css"],
  },
  // F-14a: a lazy chunk whose library the build split into chunks of its own.
  "src/map/MapView.tsx": {
    file: "assets/MapView.js",
    isDynamicEntry: true,
    imports: ["_deck.js", "_shared.js"],
    dynamicImports: ["luma/webgl-device.js"],
  },
  // A part of the library it loads itself with import(), after MapView.
  "luma/webgl-device.js": {
    file: "assets/webgl-device.js",
    isDynamicEntry: true,
    imports: ["_luma.js", "_deck.js"],
  },
  "_deck.js": { file: "assets/deck.js", imports: ["_luma.js", "_shared.js"] },
  "_luma.js": { file: "assets/luma.js", imports: ["_deck.js"] },
};

const KIB = 1024;
const SIZES: Record<string, Size> = {
  "assets/index.js": { raw: 100 * KIB, gzip: 30 * KIB },
  "assets/vendor.js": { raw: 300 * KIB, gzip: 90 * KIB },
  "assets/shared.js": { raw: 50 * KIB, gzip: 15 * KIB },
  "assets/index.css": { raw: 90 * KIB, gzip: 15 * KIB },
  "assets/Sites.js": { raw: 120 * KIB, gzip: 40 * KIB },
  "assets/Sites.css": { raw: 2 * KIB, gzip: 1 * KIB },
  "assets/MapView.js": { raw: 20 * KIB, gzip: 6 * KIB },
  "assets/deck.js": { raw: 600 * KIB, gzip: 170 * KIB },
  "assets/luma.js": { raw: 250 * KIB, gzip: 70 * KIB },
  "assets/webgl-device.js": { raw: 30 * KIB, gzip: 9 * KIB },
};
const sizeOf = (file: string) => SIZES[file] ?? { raw: 0, gzip: 0 };

const BUDGET: Budget = {
  firstLoadJs: { gzipKiB: 250, rawKiB: 800 },
  routeChunk: { gzipKiB: 100, rawKiB: 350 },
  firstLoadCss: { gzipKiB: 50, rawKiB: 150 },
  overrides: {},
};

const byName = (budget: Budget) =>
  Object.fromEntries(measureBuild(MANIFEST, budget, sizeOf).map((r) => [r.name, r]));

describe("measureBuild", () => {
  it("walks static imports from the entry, counting a shared chunk once", () => {
    const first = byName(BUDGET)["first-load JavaScript"];
    expect(first?.files.sort()).toEqual([
      "assets/index.js",
      "assets/shared.js",
      "assets/vendor.js",
    ]);
    expect(first?.size).toEqual({ raw: 450 * KIB, gzip: 135 * KIB });
    expect(first?.over).toBe(false);
  });

  it("measures first-load CSS and each lazily loaded chunk on its own", () => {
    const results = byName(BUDGET);
    expect(results["first-load CSS"]?.files).toEqual(["assets/index.css"]);
    expect(results["route chunk src/pages/Sites.tsx"]?.files).toEqual(["assets/Sites.js"]);
    expect(results["route CSS src/pages/Sites.tsx"]?.files).toEqual(["assets/Sites.css"]);
  });

  it("measures a lazy chunk with the chunks it imports outside the first load, each once (F-14a)", () => {
    const map = byName(BUDGET)["route chunk src/map/MapView.tsx"];
    expect(map?.files.sort()).toEqual(["assets/MapView.js", "assets/deck.js", "assets/luma.js"]);
    expect(map?.size).toEqual({ raw: 870 * KIB, gzip: 246 * KIB });
    expect(map?.over).toBe(true);
  });

  it("leaves out of a lazy chunk what the chunk that imports it lazily has loaded (F-14a)", () => {
    const device = byName(BUDGET)["route chunk luma/webgl-device.js"];
    expect(device?.files).toEqual(["assets/webgl-device.js"]);
    expect(device?.over).toBe(false);
  });

  it("measures the page entry only, not the Keycloak theme's stylesheet entry (F-04)", () => {
    const withTheme: Manifest = {
      ...MANIFEST,
      "src/keycloak-theme.css": { file: "assets/index.css", isEntry: true },
    };
    const names = measureBuild(withTheme, BUDGET, sizeOf).map((r) => r.name);
    expect(names).toEqual(measureBuild(MANIFEST, BUDGET, sizeOf).map((r) => r.name));
  });

  it("fails a measurement over either limit", () => {
    const tight = { ...BUDGET, routeChunk: { gzipKiB: 100, rawKiB: 100 } };
    expect(byName(tight)["route chunk src/pages/Sites.tsx"]?.over).toBe(true);
    const gzipTight = { ...BUDGET, firstLoadJs: { gzipKiB: 100, rawKiB: 800 } };
    expect(byName(gzipTight)["first-load JavaScript"]?.over).toBe(true);
  });

  it("applies a named override to its chunk", () => {
    const budget: Budget = {
      ...BUDGET,
      routeChunk: { gzipKiB: 10, rawKiB: 350 },
      overrides: {
        "src/pages/Sites.tsx": { gzipKiB: 50, rawKiB: 350, reason: "Map layers" },
      },
    };
    const result = byName(budget)["route chunk src/pages/Sites.tsx"];
    expect(result?.limit.gzipKiB).toBe(50);
    expect(result?.over).toBe(false);
  });
});

describe("budgetProblems", () => {
  it("rejects an override without a reason", () => {
    const budget = {
      ...BUDGET,
      overrides: { "src/pages/Sites.tsx": { gzipKiB: 50, rawKiB: 350, reason: " " } },
    };
    expect(budgetProblems(budget, MANIFEST)).toEqual([
      'override "src/pages/Sites.tsx" has no reason',
    ]);
  });

  it("rejects an override that matches no lazily loaded chunk", () => {
    const budget = {
      ...BUDGET,
      overrides: { "src/pages/Gone.tsx": { gzipKiB: 50, rawKiB: 350, reason: "Old page" } },
    };
    expect(budgetProblems(budget, MANIFEST)).toEqual([
      'override "src/pages/Gone.tsx" matches no lazily loaded chunk',
    ]);
  });
});

describe("sizeOfBytes", () => {
  it("gives raw and gzip sizes", () => {
    const size = sizeOfBytes(new TextEncoder().encode("a".repeat(10_000)));
    expect(size.raw).toBe(10_000);
    expect(size.gzip).toBeLessThan(200);
  });
});
