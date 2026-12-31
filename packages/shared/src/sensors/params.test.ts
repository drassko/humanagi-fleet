import { describe, expect, it } from "vitest";
import {
  acceptable,
  clampValue,
  covered,
  escape,
  inBounds,
  typeOk,
  type ParamSpec,
} from "./params.js";

const emissivity: ParamSpec = { type: "number", exclusiveMin: 0.01, max: 1 };
const frames: ParamSpec = { type: "integer", min: 1, max: 20 };
const range: ParamSpec = { type: "enum", values: ["M20-100", "0-250", "150-900"] };

describe("typeOk", () => {
  it("checks each type", () => {
    expect(typeOk({ type: "boolean" }, true)).toBe(true);
    expect(typeOk({ type: "boolean" }, "true")).toBe(false);
    expect(typeOk({ type: "string" }, "roi")).toBe(true);
    expect(typeOk({ type: "string" }, 3)).toBe(false);
    expect(typeOk(frames, 3)).toBe(true);
    expect(typeOk(frames, 3.5)).toBe(false);
    expect(typeOk(emissivity, 0.5)).toBe(true);
    expect(typeOk(emissivity, "0.5")).toBe(false);
  });
  it("treats an enum value outside its list as a type error", () => {
    expect(typeOk(range, "0-250")).toBe(true);
    expect(typeOk(range, "0-500")).toBe(false);
  });
  it("allows null only when nullable", () => {
    expect(typeOk({ type: "number" }, null)).toBe(false);
    expect(typeOk({ type: "number", nullable: true }, null)).toBe(true);
  });
  it("ignores bounds", () => {
    expect(typeOk(frames, 25)).toBe(true);
  });
});

describe("inBounds", () => {
  it("checks inclusive and exclusive bounds", () => {
    expect(inBounds(frames, 1)).toBe(true);
    expect(inBounds(frames, 20)).toBe(true);
    expect(inBounds(frames, 0)).toBe(false);
    expect(inBounds(frames, 21)).toBe(false);
    expect(inBounds(emissivity, 0.01)).toBe(false);
    expect(inBounds(emissivity, 0.011)).toBe(true);
    expect(inBounds({ type: "number", exclusiveMax: 5 }, 5)).toBe(false);
  });
  it("treats any non-number as in bounds", () => {
    expect(inBounds(frames, "x")).toBe(true);
    expect(inBounds(frames, null)).toBe(true);
  });
});

describe("acceptable", () => {
  it("needs both type and bounds", () => {
    expect(acceptable(frames, 5)).toBe(true);
    expect(acceptable(frames, 25)).toBe(false);
    expect(acceptable(frames, 5.5)).toBe(false);
  });
});

describe("clampValue", () => {
  it("names the inclusive bound crossed", () => {
    expect(clampValue(frames, 25)).toBe(20);
    expect(clampValue(frames, 0)).toBe(1);
  });
  it("names nothing for an exclusive bound or a value in bounds", () => {
    expect(clampValue(emissivity, 0.005)).toBeNull();
    expect(clampValue(frames, 5)).toBeNull();
  });
});

describe("covered and escape", () => {
  it("matches a pointer or a parent", () => {
    expect(covered(["/actions/1/params/roi"], "/actions/1/params/roi")).toBe(true);
    expect(covered(["/actions/1"], "/actions/1/params/roi")).toBe(true);
    expect(covered(["/actions/1/params/r"], "/actions/1/params/roi")).toBe(false);
  });
  it("escapes a pointer segment", () => {
    expect(escape("a/b~c")).toBe("a~1b~0c");
  });
});
