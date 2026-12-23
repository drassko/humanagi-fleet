import { describe, expect, it } from "vitest";
import { classVar, mapPathStyle, parseColour, robotMarker } from "../src/components/map-markers.js";

// F-14a (MapMarkers.md, CLAUDE.md §20.4): the marker's shape, rings and halo.
describe("robotMarker", () => {
  it("is a 20 px filled circle with a wedge and a map-free halo", () => {
    const m = robotMarker("navigating");
    expect(m).toMatchObject({
      radius: 10,
      hollow: null,
      dash: null,
      wedge: { length: 6, halfWidth: 5 },
      rings: [],
      halo: { radius: 12, width: 2, colourVar: "--map-free" },
    });
    expect(m.colourVar).toBe(classVar(m.fillClass));
  });

  it("draws Offline hollow and dashed, without a wedge, whatever the last activity", () => {
    const m = robotMarker("inspecting", { offline: true });
    expect(m).toMatchObject({ hollow: "dashed", dash: [3, 2], wedge: null });
    expect(m.colourVar).toBe(robotMarker("offline").colourVar);
  });

  it("draws Maintenance hollow with a solid outline", () => {
    expect(robotMarker("maintenance")).toMatchObject({ hollow: "solid", dash: null, wedge: null });
  });

  it("adds the pulsing error ring inside the accent ring, and the halo outside both", () => {
    const m = robotMarker("error", { selected: true });
    expect(m.rings.map((r) => [r.radius, r.width, r.colourVar, r.pulse])).toEqual([
      [12, 2, robotMarker("error").colourVar, true],
      [15, 2, "--accent", false],
    ]);
    expect(m.halo.radius).toBe(18);
    // The wedge reaches 6 px past the accent ring's outer edge (16 px).
    expect(m.radius + (m.wedge?.length ?? 0)).toBe(22);
  });

  it("gives an offline robot whose last state was an error the error ring", () => {
    expect(robotMarker("offline", { error: true }).rings).toHaveLength(1);
    expect(robotMarker("idle").rings).toHaveLength(0);
  });

  it("styles the last-hour path in text-muted, the selected robot's in accent", () => {
    expect(mapPathStyle).toEqual({
      width: 2,
      colourVar: "--text-muted",
      selectedColourVar: "--accent",
    });
  });
});

describe("classVar and parseColour", () => {
  it("names the token behind a theme class, and refuses anything else", () => {
    expect(classVar("stroke-hf-accent")).toBe("--accent");
    expect(classVar("fill-hf-map-free")).toBe("--map-free");
    expect(() => classVar("fill-none")).toThrow();
  });

  /* eslint-disable no-restricted-syntax -- parseColour's inputs are colour strings: test data, not styles. */
  it("reads the colour forms getComputedStyle returns", () => {
    expect(parseColour("#0A0E13")).toEqual([10, 14, 19, 255]);
    expect(parseColour(" #abc ")).toEqual([170, 187, 204, 255]);
    expect(parseColour("#FF5C5733")).toEqual([255, 92, 87, 51]);
    expect(parseColour("rgb(1, 2, 3)")).toEqual([1, 2, 3, 255]);
    expect(parseColour("rgba(1, 2, 3, 0.5)")).toEqual([1, 2, 3, 128]);
    expect(parseColour("rgb(1 2 3 / 50%)")).toEqual([1, 2, 3, 128]);
    expect(parseColour("color-mix(in srgb, red 14%, transparent)")).toBeNull();
  });
  /* eslint-enable no-restricted-syntax */
});
