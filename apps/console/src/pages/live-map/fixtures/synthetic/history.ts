// Synthetic (CLAUDE.md §5.2): history responses for the F-14b page tests; not real robots or positions.
import type { History } from "../../../maps/maps-api";
import { MAP_BEFORE, MAP_NOW, Q05 } from "./live-map";

/** Fixed when the module loads, so every call in a test gives the same period. */
const PERIOD_END = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;

/** A period from two hours ago, one hour long, in whole seconds. */
export function historyPeriod(): { from: number; to: number } {
  const to = PERIOD_END;
  return { from: to - 3_600_000, to };
}

/**
 * Q-05 over the period: walking for 2 min, a 6 min stop at (3, -1.5), walking
 * to 20 min, then no position to the end. Navigating, then an error from 4 to
 * 6 min; a capture, a waypoint and the error events; one pause command.
 */
export function historyResponse(remappedHoursAgo = 48): History {
  const { from, to } = historyPeriod();
  const t: number[] = [];
  const x: number[] = [];
  const y: number[] = [];
  for (let s = 0; s <= 1200; s += 10) {
    t.push(s);
    const standing = s >= 120 && s <= 480;
    x.push(standing ? 3 : Math.min(6, s / 200));
    y.push(standing ? -1.5 : 0);
  }
  const n = t.length;
  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    bucketSeconds: 2,
    maps: [{ mapId: MAP_NOW, name: "Map 2" }],
    periods: [
      { mapId: MAP_BEFORE, versionNumber: 1, currentFrom: "2026-12-01T08:00:00.000Z" },
      {
        mapId: MAP_NOW,
        versionNumber: 2,
        currentFrom: new Date(Date.now() - remappedHoursAgo * 3_600_000).toISOString(),
      },
    ],
    eventTypes: ["capture_done", "waypoint_reached", "error_raised", "error_cleared"],
    strings: ["node 1", "position lost"],
    robots: [
      {
        robotId: Q05,
        topSpeedMps: 1.5,
        points: { t, x, y, h: t.map(() => 0) },
        placement: [
          { first: 0, last: n - 1, frame: "map", map: 0, basis: "assumed", reason: null },
        ],
        stops: [{ from: 120, to: 480, x: 3, y: -1.5, map: 0, openStart: false, openEnd: false }],
        gaps: [{ from: 1200, to: 3600, kind: "no_position" }],
        states: [
          {
            from: 0,
            to: 240,
            kind: "state",
            activity: "navigating",
            paused: false,
            runId: "r1",
            missionName: "Route A",
          },
          {
            from: 240,
            to: 360,
            kind: "state",
            activity: "error",
            paused: false,
            error: { reason: "position_lost", message: "position lost" },
            runId: "r1",
            missionName: "Route A",
          },
          {
            from: 360,
            to: 3600,
            kind: "state",
            activity: "navigating",
            paused: false,
            runId: "r1",
            missionName: "Route A",
          },
        ],
        events: {
          t: [200, 240, 360, 600],
          type: [0, 2, 3, 1],
          node: [null, null, null, 1],
          nodeName: [null, null, null, 0],
          reason: [null, 1, null, null],
          runId: [null, null, null, null],
          previousBoot: [false, false, false, false],
        },
        eventGaps: [],
        commands: [
          { at: 300, verb: "pause", state: "completed", answeredAt: 301, rejectReason: null },
        ],
      },
    ],
  };
}

/** The first read's answer (F14b-R4's fallback): the same period with its event parts empty. */
export function historyMain(remappedHoursAgo = 48): History {
  const h = historyResponse(remappedHoursAgo);
  return {
    ...h,
    eventTypes: [],
    strings: [],
    robots: h.robots.map((r) => ({
      ...r,
      events: { t: [], type: [], node: [], nodeName: [], reason: [], runId: [], previousBoot: [] },
      eventGaps: [],
      commands: [],
    })),
  };
}
