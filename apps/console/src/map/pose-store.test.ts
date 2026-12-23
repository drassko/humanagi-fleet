// Synthetic test data: robots, Maps and positions are made up (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";
import type { Positions } from "../pages/maps/maps-api";
import type { LivePosition } from "../shell/live";
import { PATH_SPAN_MS, placeLive, PoseStore } from "./pose-store";

const MAP = "4a000000-0000-4000-8000-000000000001";
const OLD = "4a000000-0000-4000-8000-000000000002";
const R1 = "7b000000-0000-4000-8000-000000000001";
const NOW = Date.parse("2026-12-23T10:00:00Z");
const FROM = NOW - PATH_SPAN_MS;
const PERIODS = [
  { number: 1, mapId: OLD, currentFrom: Date.parse("2026-12-20T08:00:00Z") },
  { number: 2, mapId: MAP, currentFrom: Date.parse("2026-12-23T08:00:00Z") },
];

function read(t: number[], x: number[]): Positions {
  return {
    serverTime: new Date(NOW).toISOString(),
    from: new Date(FROM).toISOString(),
    robots: [
      {
        robotId: R1,
        topSpeedMps: 1.5,
        latest: null,
        points: { t, x, y: x.map(() => 0), h: x.map(() => null) },
      },
    ],
  };
}

const live = (at: number, x: number, mapVersion = 0): LivePosition => ({
  robotId: R1,
  siteId: "5a1e0000-0000-4000-8000-000000000001",
  at,
  pose: { frame: "map", x, y: 0, heading: 0, mapVersion, confidence: 0.9 },
});

describe("PoseStore (F-14a plan item 40)", () => {
  it("drops live points not newer than the read's last point and appends the rest", () => {
    const store = new PoseStore(MAP, PERIODS, () => NOW);
    store.load(read([3000, 3500], [1, 2]));
    store.add(live(FROM + 3_500_000, 9));
    store.add(live(FROM + 3_400_000, 9));
    store.add(live(FROM + 3_510_000, 3));
    const track = store.getSnapshot().get(R1);
    expect(track?.points.map((p) => p.x)).toEqual([1, 2, 3]);
    expect(track?.latest).toMatchObject({ x: 3, onMap: true, basis: "assumed" });
    expect(track?.topSpeedMps).toBe(1.5);
  });

  it("trims points older than an hour", () => {
    let now = NOW;
    const store = new PoseStore(MAP, PERIODS, () => now);
    store.load(read([10, 20, 3000], [1, 2, 3]));
    now = NOW + 15_000;
    store.add(live(now, 4));
    expect(
      store
        .getSnapshot()
        .get(R1)
        ?.points.map((p) => p.x),
    ).toEqual([2, 3, 4]);
  });

  it("replaces everything with a full read", () => {
    const store = new PoseStore(MAP, PERIODS, () => NOW);
    store.load(read([3000], [1]));
    store.add(live(NOW, 5));
    store.load(read([3100], [7]));
    expect(
      store
        .getSnapshot()
        .get(R1)
        ?.points.map((p) => p.x),
    ).toEqual([7]);
  });

  it("keeps a live position on another Map out of the path, and says why", () => {
    const store = new PoseStore(MAP, PERIODS, () => NOW);
    store.load(read([], []));
    store.add(live(NOW, 5, 1));
    const track = store.getSnapshot().get(R1);
    expect(track?.points).toEqual([]);
    expect(track?.latest).toMatchObject({ onMap: false, reason: "replaced_map", reasonMapId: OLD });
  });

  it("tells its subscribers of every change, with a new snapshot", () => {
    const store = new PoseStore(MAP, PERIODS, () => NOW);
    let calls = 0;
    const off = store.subscribe(() => (calls += 1));
    const before = store.getSnapshot();
    store.load(read([3000], [1]));
    expect(store.getSnapshot()).not.toBe(before);
    off();
    store.add(live(NOW, 2));
    expect(calls).toBe(1);
  });

  it("places unknown and GPS positions with their reasons", () => {
    const at = NOW;
    const base = { robotId: R1, siteId: "s", at };
    expect(placeLive({ ...base, pose: { frame: "unknown" } }, PERIODS, MAP)).toMatchObject({
      onMap: false,
      reason: "not_localized",
    });
    expect(
      placeLive(
        { ...base, pose: { frame: "geo", lat: 1, lon: 2, heading: 0, accuracy: 3 } },
        PERIODS,
        MAP,
      ),
    ).toMatchObject({ onMap: false, reason: "gps" });
  });
});
