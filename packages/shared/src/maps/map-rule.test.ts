import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mapOfPosition, type MapOfPosition, type MapPeriod } from "./map-rule.js";

interface CaseFile {
  periods: { number: number; mapId: string; currentFrom: string }[];
  cases: { name: string; mapVersion: number; at: string; expected: MapOfPosition }[];
}

// The synthetic case table P5 also runs through the positions read.
const file = JSON.parse(
  readFileSync(
    new URL("../../fixtures/synthetic/maps/map-rule-cases.json", import.meta.url),
    "utf8",
  ),
) as CaseFile;
const periods: MapPeriod[] = file.periods.map((p) => ({
  ...p,
  currentFrom: Date.parse(p.currentFrom),
}));

describe("mapOfPosition (F-14a Technical Plan §6)", () => {
  it.each(file.cases)("$name", ({ mapVersion, at, expected }) => {
    expect(mapOfPosition(periods, { mapVersion, at: Date.parse(at) })).toEqual(expected);
  });

  it("gives the same answer whatever order the periods come in", () => {
    const reversed = [...periods].reverse();
    for (const c of file.cases) {
      expect(mapOfPosition(reversed, { mapVersion: c.mapVersion, at: Date.parse(c.at) })).toEqual(
        c.expected,
      );
    }
  });

  it("finds nothing for a site with no periods", () => {
    expect(mapOfPosition([], { mapVersion: 0, at: 0 })).toEqual({ reason: "before_first_map" });
    expect(mapOfPosition([], { mapVersion: 1, at: 0 })).toEqual({ reason: "unknown_version" });
  });
});
