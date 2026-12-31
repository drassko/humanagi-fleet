import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ParamSpec } from "@humanagi/shared/sensors";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { Param } from "./types.js";
import { parseDescriptor } from "./parse.js";
import { validateDescriptor, validateSnapshot } from "./validate.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/synthetic/", import.meta.url));
const read = (name: string) => readFileSync(`${FIXTURES}${name}`, "utf8");

interface Expected {
  stage: "parse" | "validate";
  message?: string;
  pointer?: string;
}
const expectedOf = (name: string) => JSON.parse(read(name)) as Expected;

describe("validateDescriptor", () => {
  const cases = readdirSync(FIXTURES)
    .filter((f) => f.endsWith(".expected.json"))
    .map((f) => ({ name: f.replace(".expected.json", ""), expected: expectedOf(f) }))
    .filter((c) => c.expected.stage === "validate");

  it("has a case for each check", () => {
    expect(cases.length).toBeGreaterThanOrEqual(9);
  });

  it.each(cases)("refuses $name at its pointer", ({ name, expected }) => {
    const result = validateDescriptor(parseDescriptor(read(`${name}.yaml`)));
    expect(result.ok).toBe(false);
    expect(result.errors.map((e) => e.pointer)).toContain(expected.pointer);
  });

  it("accepts a compatibility fixture", () => {
    expect(validateDescriptor(parseDescriptor(read("same.stored.yaml")))).toEqual({
      ok: true,
      errors: [],
      warnings: [],
    });
  });

  it("refuses an unknown kind", () => {
    expect(validateDescriptor({ kind: "Sensor" }).errors).toEqual([
      { pointer: "/kind", message: "must be SensorType or SensorPlatformType" },
    ]);
  });

  it("warns about analysers F-20 has not defined yet", () => {
    const doc = parseDescriptor(read("same.stored.yaml")) as Record<string, unknown>;
    const result = validateDescriptor({ ...doc, analysers: ["hotspot_detect"] });
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([
      { pointer: "/analysers/0", message: 'analyser "hotspot_detect" is not defined yet (F-20)' },
    ]);
  });

  it("refuses a driver image without a digest", () => {
    const doc = parseDescriptor(read("same.stored.yaml")) as Record<string, unknown>;
    const result = validateDescriptor({ ...doc, driver: { image: "registry.example/x:1.2" } });
    expect(result.ok).toBe(false);
  });
});

describe("validateSnapshot", () => {
  it("accepts an identity-only snapshot and refuses extra fields", () => {
    const snapshot = {
      platformType: { id: "synthetic.kit", major: 1 },
      label: "Kit 1",
      slots: [
        {
          slot: "main",
          sensorUnitId: "00000000-0000-4000-8000-000000000001",
          sensorType: { id: "synthetic.camera", major: 1 },
          vendor: null,
          identifierKind: "asset_tag",
          identifier: "SYN-1",
          calibration: null,
        },
      ],
    };
    expect(validateSnapshot(snapshot).ok).toBe(true);
    expect(validateSnapshot({ ...snapshot, model: "x" }).ok).toBe(false);
  });
});

describe("Param and the shared ParamSpec (F-15d)", () => {
  it("a descriptor parameter is a ParamSpec, so the shared checks read it", () => {
    expectTypeOf<Param>().toExtend<ParamSpec>();
  });
});
