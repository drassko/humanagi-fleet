// Synthetic test data (CLAUDE.md §5.2): one POI with an 8-step aim per named node of the real site A.
/**
 * The POI validator rules' cost (F-15b NFR, Verification Plan): site A with 25 POIs of 8 steps
 * must validate, POI and capture-settings rules included, with a median under 50 ms over 50 runs.
 */
import { describe, expect, it } from "vitest";
import { validate } from "./validate.js";
import { A2W_KIT, sitePois, siteWithLayers } from "./test-support.js";

describe("validation cost with POIs (site A)", () => {
  it("has a median under 50 ms over 50 runs", () => {
    // F-15d: every POI carries thermal capture settings, so the task checks run too.
    const pois = sitePois("site-a").map((p) => ({
      ...p,
      tasks: { thermal: { action: "capture", params: { emissivity: 0.9, frames: 3 } } },
    }));
    const doc = { ...siteWithLayers("site-a"), pois };
    expect(doc.pois).toHaveLength(25);
    const times: number[] = [];
    for (let i = 0; i < 50; i += 1) {
      const t = performance.now();
      validate(doc, { base: doc, types: [A2W_KIT] });
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    expect(times[25]).toBeLessThan(50);
  });
});
