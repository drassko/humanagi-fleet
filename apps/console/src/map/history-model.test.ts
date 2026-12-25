// Synthetic history responses (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";
import { MAP_BEFORE, MAP_NOW, Q05 } from "../pages/live-map/fixtures/synthetic/live-map";
import { historyMain, historyResponse } from "../pages/live-map/fixtures/synthetic/history";
import {
  entriesOf,
  keptPoints,
  mapAt,
  pointAt,
  statusOf,
  stopsOn,
  ticksOf,
  timelineOf,
  tracksAt,
  withEvents,
  withSample,
} from "./history-model";

const h = historyResponse();
const from = Date.parse(h.from);
const at = (s: number) => from + s * 1000;
const robot = h.robots[0];
if (robot === undefined) throw new Error("fixture");

describe("history-model", () => {
  it("expands placement runs into placed points", () => {
    const pts = keptPoints(h, robot);
    expect(pts).toHaveLength(robot.points.t.length);
    expect(pts[0]).toMatchObject({ t: from, mapId: MAP_NOW, basis: "assumed" });
  });

  it("finds the Map current at a moment, and none before the first period", () => {
    expect(mapAt(h, at(0))).toEqual({ mapId: MAP_NOW, versionNumber: 2 });
    const old = historyResponse(24 * 400);
    expect(mapAt(old, Date.parse("2026-12-02T00:00:00Z"))).toEqual({
      mapId: MAP_BEFORE,
      versionNumber: 1,
    });
    expect(mapAt(h, Date.parse("2026-11-01T00:00:00Z"))).toBeNull();
  });

  it("places a robot at its nearest kept point, and nowhere in a gap", () => {
    const pts = keptPoints(h, robot);
    expect(pointAt(pts, at(125))?.t).toBe(at(120));
    expect(pointAt(pts, at(2000))).toBeNull();
    const tracks = tracksAt(h, at(200), MAP_NOW);
    expect(tracks.get(Q05)?.latest).toMatchObject({ onMap: true, x: 3, y: -1.5 });
    expect(tracksAt(h, at(2000), MAP_NOW).get(Q05)?.latest).toBeNull();
    expect(tracksAt(h, at(200), MAP_BEFORE).get(Q05)?.latest).toMatchObject({
      onMap: false,
      reason: "replaced_map",
    });
  });

  it("moves a robot to its moment sample, and keeps robots without one (Technical Plan §5)", () => {
    const tracks = tracksAt(h, at(200), MAP_NOW);
    expect(withSample(tracks, undefined, MAP_NOW)).toBe(tracks);
    const sample = (x: number, onMap: string | null, when: string | null) => ({
      t: "",
      robots: [
        {
          robotId: Q05,
          at: when,
          ageSeconds: 4,
          frame: "map" as const,
          x,
          y: -1,
          h: 0,
          mapId: onMap,
          basis: "assumed" as const,
          reason: null,
        },
      ],
    });
    const moved = withSample(tracks, sample(4, MAP_NOW, new Date(at(196)).toISOString()), MAP_NOW);
    expect(moved.get(Q05)?.latest).toMatchObject({ x: 4, y: -1, onMap: true, at: at(196) });
    expect(moved.get(Q05)?.points).toBe(tracks.get(Q05)?.points);
    const elsewhere = withSample(
      tracks,
      sample(4, MAP_BEFORE, new Date(at(196)).toISOString()),
      MAP_NOW,
    );
    expect(elsewhere.get(Q05)?.latest).toMatchObject({ onMap: false, reason: "replaced_map" });
    const none = withSample(tracks, sample(4, MAP_NOW, null), MAP_NOW);
    expect(none.get(Q05)?.latest).toEqual(tracks.get(Q05)?.latest);
  });

  it("puts stops on their Map only", () => {
    expect(stopsOn(h, MAP_NOW)).toHaveLength(1);
    expect(stopsOn(h, MAP_BEFORE)).toHaveLength(0);
  });

  it("gives a state span its status: error, paused, activity; unknown and other site none", () => {
    expect(
      statusOf({
        from: 0,
        to: 1,
        kind: "state",
        activity: "navigating",
        error: { reason: "x", message: null },
      }),
    ).toBe("error");
    expect(statusOf({ from: 0, to: 1, kind: "state", activity: "navigating", paused: true })).toBe(
      "paused",
    );
    expect(statusOf({ from: 0, to: 1, kind: "state", activity: "inspecting" })).toBe("inspecting");
    expect(statusOf({ from: 0, to: 1, kind: "offline" })).toBe("offline");
    expect(statusOf({ from: 0, to: 1, kind: "unknown" })).toBeNull();
    expect(statusOf({ from: 0, to: 1, kind: "other_site" })).toBeNull();
  });

  it("lists entries of every kind in time order, waypoints as node reported", () => {
    const entries = entriesOf(h);
    expect(new Set(entries.map((e) => e.kind))).toEqual(
      new Set(["stop", "gap", "state", "event", "command"]),
    );
    expect(entries.map((e) => e.at)).toEqual([...entries.map((e) => e.at)].sort((a, b) => a - b));
    expect(entries.find((e) => e.word === "Waypoint reported")?.node).toBe(
      "node 1 (node reported)",
    );
    expect(entries.find((e) => e.word === "Error raised")?.detail).toBe("position lost");
  });

  it("builds a robot's lanes and marks with status words", () => {
    const { lanes, marks } = timelineOf(entriesOf(h), Q05, () => "00:00");
    expect(lanes.map((l) => l.id)).toEqual(["state", "position", "events"]);
    expect(lanes[0]?.spans.map((s) => s.status)).toEqual(["navigating", "error", "navigating"]);
    expect(lanes[1]?.spans.map((s) => s.pattern ?? "solid")).toEqual(["solid", "dashed"]);
    expect(marks.map((m) => m.label.split(" 00:00")[0])).toEqual([
      "Capture done",
      "Error raised",
      "Command: pause",
      "Error cleared",
      "Waypoint reported",
    ]);
  });

  it("adds the second read's events and commands to the first read (F14b-R4's fallback)", () => {
    const main = historyMain();
    expect(withEvents(main, undefined)).toBe(main);
    expect(withEvents(undefined, h)).toBeUndefined();
    const both = withEvents(main, h);
    expect(both?.eventTypes).toEqual(h.eventTypes);
    expect(both?.robots[0]?.events).toEqual(robot.events);
    expect(both?.robots[0]?.commands).toEqual(robot.commands);
    expect(both?.robots[0]?.points).toEqual(main.robots[0]?.points);
    expect(entriesOf(both ?? main)).toEqual(entriesOf(h));
  });

  it("marks the tick where the UTC offset changes", () => {
    // Europe/Berlin leaves summer time at 01:00 UTC on 2026-10-25.
    const ticks = ticksOf(Date.UTC(2026, 9, 24, 22), Date.UTC(2026, 9, 25, 4), "Europe/Berlin");
    const change = ticks.find((t) => t.offsetChange === true);
    expect(change?.at).toBe(Date.UTC(2026, 9, 25, 1));
    expect(change?.label).toContain("GMT+1");
  });
});
