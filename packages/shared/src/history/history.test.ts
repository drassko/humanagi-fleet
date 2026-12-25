// Synthetic positions, state rows and events (CLAUDE.md §5.2): no real robot data.
import { describe, expect, it } from "vitest";
import {
  bucketSeconds,
  findStops,
  gaps,
  inScope,
  orderEvents,
  placementRuns,
  stateSpans,
  type EventRow,
  type KeptPoint,
  type StateRow,
} from "./index.js";
import { syntheticWalk } from "./fixtures/synthetic/walk.js";

const T0 = Date.UTC(2026, 11, 25, 6, 0, 0);
const S = 1000;
const H = 3_600_000;

/** Map-frame points every `stepS` seconds at the given positions. */
function at(points: [number, number, number][], mapId = "m1"): KeptPoint[] {
  return points.map(([tS, x, y]) => ({
    t: T0 + tS * S,
    frame: "map",
    x,
    y,
    h: 0,
    mapId,
    basis: "assumed",
    reason: null,
  }));
}

/** Standing points from `fromS` to `toS` every 10 s at (x, y), with a wander. */
function standing(
  fromS: number,
  toS: number,
  x: number,
  y: number,
  wander = 0,
): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let t = fromS; t <= toS; t += 10)
    out.push([t, x + (wander * (t - fromS)) / Math.max(1, toS - fromS), y]);
  return out;
}

/** Walking points: 1 m every 10 s along x from `x0`. */
function walking(fromS: number, toS: number, x0: number): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let t = fromS, x = x0; t <= toS; t += 10, x += 1) out.push([t, x, 0]);
  return out;
}

describe("bucketSeconds", () => {
  it("is 2 s up to 2 hours, then sized to at most 4,320 buckets", () => {
    expect([1, 2, 3, 8, 12].map((h) => bucketSeconds(h * H))).toEqual([2, 2, 3, 7, 10]);
  });
});

describe("findStops", () => {
  it("finds stops of 31 s and 6 min, not 29 s", () => {
    const pts = at([
      ...walking(0, 100, 0),
      ...standing(110, 141, 50, 0).map(([t, x, y]) => [t, x, y] as [number, number, number]),
      ...walking(150, 250, 60),
      [260, 100, 0],
      [270, 100, 0],
      [280, 100, 0],
      [289, 100, 0],
      ...walking(300, 400, 120),
      ...standing(410, 770, 200, 0),
      ...walking(780, 900, 210),
    ]);
    const stops = findStops(pts, T0, T0 + 900 * S);
    const lengths = stops.map((s) => (s.to - s.from) / S);
    expect(lengths).toContain(360);
    expect(lengths.some((l) => l >= 30 && l <= 31)).toBe(true);
    expect(lengths.some((l) => l === 29)).toBe(false);
  });

  it("keeps one stop under 3 cm jitter and under a 0.3 m wander; splits a 0.8 m wander", () => {
    const jitter = at(
      standing(0, 360, 5, 5).map(([t, x, y], i) => [t, x + (i % 2 ? 0.03 : -0.03), y]),
    );
    expect(findStops(jitter, T0, T0 + 360 * S)).toHaveLength(1);
    expect(findStops(at(standing(0, 360, 5, 5, 0.3)), T0, T0 + 360 * S)).toHaveLength(1);
    expect(findStops(at(standing(0, 360, 5, 5, 0.8)), T0, T0 + 360 * S)).toHaveLength(2);
  });

  it("splits at a 40 s gap, but not at exactly 30 s", () => {
    const gap40 = at([...standing(0, 60, 1, 1), ...standing(100, 160, 1, 1)]);
    expect(findStops(gap40, T0, T0 + 160 * S)).toHaveLength(2);
    const gap30 = at([...standing(0, 60, 1, 1), ...standing(90, 150, 1, 1)]);
    expect(findStops(gap30, T0, T0 + 150 * S)).toHaveLength(1);
  });

  it("splits at a Map change and at a frame change", () => {
    const pts = [...at(standing(0, 60, 1, 1), "m1"), ...at(standing(70, 130, 1, 1), "m2")];
    expect(findStops(pts, T0, T0 + 130 * S).map((s) => s.mapId)).toEqual(["m1", "m2"]);
    const lost = at(standing(0, 130, 1, 1)).map((p, i) =>
      i === 7 ? { ...p, frame: "unknown" as const, x: null, y: null, mapId: null } : p,
    );
    expect(findStops(lost, T0, T0 + 130 * S)).toHaveLength(2);
  });

  it("marks stops at the period's edges as open", () => {
    const pts = at([
      ...standing(0, 60, 1, 1),
      ...walking(70, 200, 10),
      ...standing(210, 300, 40, 0),
    ]);
    const stops = findStops(pts, T0, T0 + 300 * S);
    expect(stops[0]).toMatchObject({ openStart: true, openEnd: false });
    expect(stops.at(-1)).toMatchObject({ openStart: false, openEnd: true });
  });
});

describe("gaps", () => {
  it("names gaps at both edges and inside, joins at exactly 30 s, and ignores speed", () => {
    const pts = at([
      [40, 0, 0],
      [70, 0, 0],
      [100, 500, 0], // a jump: a speed break, not a gap
      [140, 500, 0],
      [160, 500, 0],
    ]);
    expect(gaps(pts, T0, T0 + 200 * S)).toEqual([
      { from: T0, to: T0 + 40 * S, kind: "no_position" },
      { from: T0 + 100 * S, to: T0 + 140 * S, kind: "no_position" },
      { from: T0 + 160 * S, to: T0 + 200 * S, kind: "no_position" },
    ]);
  });

  it("names not-localized and off-frame spans", () => {
    const pts = at(standing(0, 60, 1, 1)).map((p, i) =>
      i < 3
        ? { ...p, frame: "unknown" as const, x: null, y: null, mapId: null }
        : i < 5
          ? { ...p, frame: "geo" as const, x: null, y: null, mapId: null }
          : p,
    );
    expect(gaps(pts, T0, T0 + 60 * S)).toEqual([
      { from: T0, to: T0 + 20 * S, kind: "not_localized" },
      { from: T0 + 30 * S, to: T0 + 40 * S, kind: "off_frame" },
    ]);
  });

  it("is the whole period with no points", () => {
    expect(gaps([], T0, T0 + H)).toEqual([{ from: T0, to: T0 + H, kind: "no_position" }]);
  });
});

describe("placementRuns", () => {
  it("groups consecutive points by frame, Map, basis and reason", () => {
    const pts = [...at(standing(0, 20, 1, 1), "m1"), ...at(standing(30, 40, 1, 1), "m2")];
    expect(placementRuns(pts).map((r) => [r.first, r.last, r.mapId])).toEqual([
      [0, 2, "m1"],
      [3, 4, "m2"],
    ]);
  });
});

const SITE = "site-a";
const row = (tS: number, over: Partial<StateRow> = {}): StateRow => ({
  time: T0 + tS * S,
  siteId: SITE,
  gapBefore: false,
  connected: true,
  activity: "navigating",
  paused: false,
  errorReason: null,
  errorMessage: null,
  runId: "r1",
  missionName: "Route A",
  ...over,
});

describe("stateSpans", () => {
  const span = (from: number, to: number) => ({ from: T0 + from * S, to: T0 + to * S });

  it("opens with the last row before the period and merges progress-only rows", () => {
    const spans = stateSpans(
      [row(-100), row(100), row(200, { activity: "inspecting" })],
      SITE,
      T0,
      T0 + 300 * S,
    );
    expect(spans.map((s) => [s.from, s.to, s.kind, s.activity])).toEqual([
      [span(0, 0).from, span(0, 200).to, "state", "navigating"],
      [span(200, 0).from, span(0, 300).to, "state", "inspecting"],
    ]);
  });

  it("makes the span before a gap row unknown, and the tail unknown when the row after the period is one", () => {
    const spans = stateSpans(
      [row(0), row(100, { gapBefore: true }), row(400, { gapBefore: true })],
      SITE,
      T0,
      T0 + 300 * S,
    );
    // Both spans are unknown and adjacent, so they merge over the whole period.
    expect(spans).toEqual([{ ...span(0, 300), kind: "unknown" }]);
  });

  it("names offline, another site and no site; another site wins over offline", () => {
    const spans = stateSpans(
      [
        row(0, { connected: false }),
        row(100, { siteId: "site-b" }),
        row(200, { siteId: null }),
        row(250, { siteId: "site-b", connected: false }),
      ],
      SITE,
      T0,
      T0 + 300 * S,
    );
    expect(spans.map((s) => s.kind)).toEqual(["offline", "other_site"]);
    expect(spans[1]).toEqual({ ...span(100, 300), kind: "other_site" });
  });

  it("is unknown before the first row and over a period with no rows", () => {
    expect(stateSpans([row(100)], SITE, T0, T0 + 300 * S)[0]).toMatchObject({
      ...span(0, 100),
      kind: "unknown",
    });
    expect(stateSpans([], SITE, T0, T0 + 300 * S)).toEqual([{ ...span(0, 300), kind: "unknown" }]);
  });

  it("scopes events and commands to state and offline spans", () => {
    const spans = stateSpans(
      [row(0), row(100, { siteId: "site-b" }), row(200, { connected: false })],
      SITE,
      T0,
      T0 + 300 * S,
    );
    expect(inScope(spans, T0 + 50 * S)).toBe(true);
    expect(inScope(spans, T0 + 150 * S)).toBe(false);
    expect(inScope(spans, T0 + 250 * S)).toBe(true);
  });
});

const ev = (tS: number, recvS: number, seq: number, over: Partial<EventRow> = {}): EventRow => ({
  time: T0 + tS * S,
  receivedAt: T0 + recvS * S,
  receivedSeq: String(seq),
  fromPreviousBoot: false,
  gapBefore: false,
  type: "waypoint_reached",
  runId: "r1",
  nodeId: 4,
  nodeName: "node 4",
  reason: null,
  ...over,
});

describe("orderEvents", () => {
  it("places previous-boot rows of a replay just before its earliest current-boot event", () => {
    const rows = [
      ev(500, 500, 10, { fromPreviousBoot: true, type: "mission_started" }),
      ev(500, 500, 11, { fromPreviousBoot: true, type: "error_raised" }),
      ev(300, 500, 12),
      ev(320, 500, 13),
      ev(340, 501, 14),
    ];
    const { events } = orderEvents(rows, T0);
    expect(events.map((e) => e.type).slice(0, 2)).toEqual(["mission_started", "error_raised"]);
    expect(events[1]?.displayTime).toBeLessThan(T0 + 300 * S);
    expect(events[2]?.displayTime).toBe(T0 + 300 * S);
  });

  it("places a previous-boot row with no replay at its arrival, and clips before the period", () => {
    const alone = orderEvents([ev(200, 200, 3, { fromPreviousBoot: true })], T0).events[0];
    expect(alone?.displayTime).toBe(T0 + 200 * S);
    const early = orderEvents(
      [ev(10, 10, 1, { fromPreviousBoot: true }), ev(-60, 10, 2)],
      T0,
    ).events;
    expect(early.every((e) => e.displayTime >= T0)).toBe(true);
  });

  it("makes an events-may-be-missing span back to the previous row in arrival order", () => {
    const { gaps: g } = orderEvents([ev(100, 100, 1), ev(400, 400, 1, { gapBefore: true })], T0);
    expect(g).toEqual([{ from: T0 + 100 * S, to: T0 + 400 * S }]);
    const first = orderEvents([ev(100, 100, 1, { gapBefore: true })], T0).gaps;
    expect(first).toEqual([{ from: T0, to: T0 + 100 * S }]);
  });

  it("drops the node of events other than waypoint reached and skipped", () => {
    const { events } = orderEvents([ev(1, 1, 1, { type: "mission_started" }), ev(2, 2, 2)], T0);
    expect(events.map((e) => e.nodeId)).toEqual([null, 4]);
  });
});

describe("syntheticWalk", () => {
  it("walks the site A graph with the given stops and gaps, found by findStops", () => {
    const from = T0;
    const to = T0 + H;
    const walk = syntheticWalk(42, {
      robotIds: ["r1"],
      fromMs: from,
      toMs: to,
      stopsMs: [6 * 60 * S],
      gapsMs: [5 * 60 * S],
      jitterM: 0.03,
      rateHz: 1,
    });
    const points = walk.get("r1") ?? [];
    expect(points.length).toBeGreaterThan(3000);
    const stops = findStops(points, from, to);
    expect(stops.some((s) => s.to - s.from >= 6 * 60 * S - 2 * S)).toBe(true);
    expect(
      gaps(points, from, to).some((g) => g.kind === "no_position" && g.to - g.from >= 5 * 60 * S),
    ).toBe(true);
  });
});
