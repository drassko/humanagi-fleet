import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePoiRef, resolvePoiRef, type PoiRef } from "./poi-ref.js";

const table = JSON.parse(
  readFileSync(new URL("./fixtures/synthetic/poi-refs.json", import.meta.url), "utf8"),
) as { examples: { ref: string | null; parsed: PoiRef }[] };

describe("parsePoiRef", () => {
  it.each(table.examples)("parses $ref", ({ ref, parsed }) => {
    expect(parsePoiRef(ref)).toEqual(parsed);
  });
});

describe("resolvePoiRef", () => {
  const stops = [
    { poiId: "3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90", nodeId: 7 },
    { poiId: "11111111-2222-4333-8444-555555555555", nodeId: 12 },
  ];
  const graph = "9B1C2D3E-0000-4000-8000-000000000001";

  it("finds a POI by ID and a node by number", () => {
    expect(
      resolvePoiRef(parsePoiRef("poi:11111111-2222-4333-8444-555555555555"), stops, graph),
    ).toBe(1);
    expect(resolvePoiRef(parsePoiRef("node:7"), stops, graph)).toBe(0);
  });

  it("checks a given graph ID against the Map's, case ignored", () => {
    expect(resolvePoiRef(parsePoiRef(`node:${graph.toLowerCase()}:12`), stops, graph)).toBe(1);
    expect(resolvePoiRef(parsePoiRef("node:other:12"), stops, graph)).toBe(-1);
    expect(resolvePoiRef(parsePoiRef(`node:${graph}:12`), stops, null)).toBe(-1);
    expect(resolvePoiRef(parsePoiRef("node:12"), stops, null)).toBe(1);
  });

  it("leaves a node several stops share unmatched (F-18b Risks)", () => {
    const shared = [...stops, { poiId: "22222222-2222-4333-8444-555555555555", nodeId: 7 }];
    expect(resolvePoiRef(parsePoiRef("node:7"), shared, graph)).toBe(-1);
  });

  it("never matches a label, none, an unknown POI or a node of no stop", () => {
    expect(resolvePoiRef(parsePoiRef("Pump P-101"), stops, graph)).toBe(-1);
    expect(resolvePoiRef(parsePoiRef(null), stops, graph)).toBe(-1);
    expect(
      resolvePoiRef(parsePoiRef("poi:99999999-2222-4333-8444-555555555555"), stops, graph),
    ).toBe(-1);
    expect(resolvePoiRef(parsePoiRef("node:99"), stops, graph)).toBe(-1);
  });
});
