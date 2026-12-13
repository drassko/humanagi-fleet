import { describe, expect, it } from "vitest";
import { cn } from "../src/lib/cn.js";

describe("cn", () => {
  it("keeps a colour and a font size, which do not conflict", () => {
    expect(cn("text-hf-primary", "text-body")).toBe("text-hf-primary text-body");
  });

  it("keeps the last of two text colours", () => {
    expect(cn("text-hf-primary", "text-hf-muted")).toBe("text-hf-muted");
  });

  it("keeps the last of two font sizes", () => {
    expect(cn("text-body", "text-h2")).toBe("text-h2");
  });

  it("keeps the last of two paddings", () => {
    expect(cn("p-4", "p-6")).toBe("p-6");
  });

  it("keeps the last of two background colours", () => {
    expect(cn("bg-hf-surface", "bg-hf-raised")).toBe("bg-hf-raised");
  });
});
