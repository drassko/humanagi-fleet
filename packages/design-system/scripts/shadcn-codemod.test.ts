import { describe, expect, it } from "vitest";
import { COLOUR_MAP, transform, transformClass } from "./shadcn-codemod.js";

const FILE = "src/components/ui/button.tsx";
const one = (cls: string, file = FILE) => transformClass(cls, file);

describe("transform directives", () => {
  it("drops a leading use client directive", () => {
    const { output } = transform('"use client";\n\nimport * as React from "react";\n', FILE);
    expect(output).toBe('import * as React from "react";\n');
  });
});

describe("transformClass", () => {
  it("maps every shadcn colour in the table, keeping variants", () => {
    for (const [from, to] of Object.entries(COLOUR_MAP)) {
      expect(one(`hover:${from}`).out).toEqual([`hover:${to}`]);
    }
  });

  it("keeps arbitrary variants and maps the colour after them", () => {
    expect(one("data-[size=sm]:bg-muted").out).toEqual(["data-[size=sm]:bg-hf-raised"]);
    expect(one("has-[>[data-slot=field]]:border-input").out).toEqual([
      "has-[>[data-slot=field]]:border-hf-control",
    ]);
  });

  it("removes reserved colours and dark: classes, and reports them", () => {
    for (const cls of ["bg-destructive", "aria-invalid:border-destructive", "dark:bg-input/30"]) {
      const r = one(cls);
      expect(r.out).toEqual([]);
      expect(r.reasons.length).toBe(1);
    }
  });

  it("removes opacity modifiers and maps the colour", () => {
    expect(one("bg-input/30")).toEqual({
      out: ["bg-hf-raised"],
      reasons: ["opacity modifier removed"],
    });
    expect(one("focus-visible:ring-ring/50").out).toEqual(["focus-visible:ring-hf-focus"]);
  });

  it("maps the dialog backdrop and reports it", () => {
    const r = one("bg-black/10", "src/components/ui/dialog.tsx");
    expect(r.out).toEqual(["bg-hf-canvas", "opacity-70"]);
    expect(r.reasons).toContain("backdrop bg-black mapped to bg-hf-canvas opacity-70");
  });

  it("maps font sizes", () => {
    expect(one("text-sm").out).toEqual(["text-body"]);
    expect(one("text-xs").out).toEqual(["text-small"]);
  });

  it("keeps shadows on overlays only", () => {
    expect(one("shadow-md", "src/components/ui/select.tsx").out).toEqual(["shadow-hf-overlay"]);
    expect(one("shadow-md", "src/components/ui/table.tsx").out).toEqual([]);
    expect(one("shadow-xs").out).toEqual([]);
    expect(one("shadow-none").out).toEqual(["shadow-none"]);
  });

  it("moves spacing to the nearest token step, and reports what it cannot", () => {
    expect(one("gap-1.5").out).toEqual(["gap-2"]);
    expect(one("px-2.5").out).toEqual(["px-3"]);
    expect(one("py-0.5").out).toEqual(["py-1"]);
    expect(one("p-5").out).toEqual(["p-6"]);
    expect(one("p-4")).toEqual({ out: ["p-4"], reasons: [] });
    const far = one("pr-18");
    expect(far.out).toEqual(["pr-18"]);
    expect(far.reasons[0]).toMatch(/fix by hand/);
  });

  it("maps control heights", () => {
    expect(one("h-9").out).toEqual(["h-control-md"]);
    expect(one("h-8").out).toEqual(["h-control-sm"]);
    expect(one("h-10").out).toEqual(["h-control-lg"]);
  });

  it("maps arbitrary ring widths and keeps Base UI's positioning variables", () => {
    expect(one("focus-visible:ring-[3px]").out).toEqual([
      "focus-visible:ring-2",
      "focus-visible:ring-offset-2",
      "focus-visible:ring-offset-hf-canvas",
    ]);
    expect(one("w-(--anchor-width)")).toEqual({ out: ["w-(--anchor-width)"], reasons: [] });
    expect(one("text-[13px]").reasons[0]).toMatch(/arbitrary value/);
    expect(one("w-(--my-width)").reasons[0]).toMatch(/arbitrary value/);
  });

  it("narrows the 3 px focus ring to 2 px", () => {
    expect(one("focus-visible:ring-3").out).toEqual([
      "focus-visible:ring-2",
      "focus-visible:ring-offset-2",
      "focus-visible:ring-offset-hf-canvas",
    ]);
    expect(one("aria-invalid:ring-3").out).toEqual(["aria-invalid:ring-2"]);
    expect(one("focus-visible:ring-2").out).toEqual(["focus-visible:ring-2"]);
  });

  it("drops the line-height modifier from font sizes", () => {
    expect(one("text-sm/relaxed").out).toEqual(["text-body"]);
  });

  it("maps pixel and calc radii to the radius steps", () => {
    expect(one("rounded-[4px]").out).toEqual(["rounded-sm"]);
    expect(one("[&>kbd]:rounded-[calc(var(--radius)-5px)]").out).toEqual(["[&>kbd]:rounded-sm"]);
  });

  it("moves arbitrary spacing to the nearest token step", () => {
    expect(one("p-[3px]").out).toEqual(["p-1"]);
    expect(one("has-[>button]:ml-[-0.3rem]").out).toEqual(["has-[>button]:-ml-1"]);
  });

  it("leaves arbitrary values in layout and size utilities", () => {
    expect(one("grid-rows-[auto_1fr]")).toEqual({ out: ["grid-rows-[auto_1fr]"], reasons: [] });
    expect(one("max-w-[calc(100%-2rem)]").reasons).toEqual([]);
    expect(one("rounded-[3px]").reasons[0]).toMatch(/arbitrary value/);
  });

  it("maps shadcn's clamped radii and its 0.8rem text size", () => {
    expect(one("rounded-[min(var(--radius-md),10px)]").out).toEqual(["rounded-md"]);
    expect(one("in-data-[slot=x]:rounded-[min(var(--radius-md),12px)]").out).toEqual([
      "in-data-[slot=x]:rounded-md",
    ]);
    expect(one("text-[0.8rem]").out).toEqual(["text-small"]);
  });

  it("leaves radius and animation classes alone", () => {
    for (const cls of ["rounded-md", "rounded-full", "data-open:animate-in", "zoom-in-95"]) {
      expect(one(cls)).toEqual({ out: [cls], reasons: [] });
    }
  });
});

describe("transform", () => {
  it("rewrites class strings and the @/ alias in a file", () => {
    const source = [
      'import { cn } from "@/lib/cn"',
      'import { Button } from "@/components/ui/button"',
      'const x = cn("bg-primary text-primary-foreground dark:bg-input/30 bg-destructive gap-1.5")',
    ].join("\n");
    const { output, reports } = transform(source, "src/components/ui/tooltip.tsx");
    expect(output).toContain('from "../../lib/cn"');
    expect(output).toContain('from "./button"');
    expect(transform('import { cn } from "cn"', "src/components/ui/button.tsx").output).toBe(
      'import { cn } from "../../lib/cn"',
    );
    expect(output).toContain('cn("bg-hf-accent text-hf-on-accent gap-2")');
    expect(reports.map((r) => r.line)).toEqual([3, 3, 3]);
  });
});
