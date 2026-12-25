/**
 * The history reads (F-14b Technical Plan §2, §3; plan item 4). For 1–20
 * robots of a site and a period of at most 12 hours: kept points, stops, gaps,
 * state spans, events and commands, derived here (F14b-D8) with the shared
 * functions in `@humanagi/shared/history`; and each robot's last stored sample
 * at a moment. `fleet.view` at the site; reads are not audited. The queries run
 * one after another in one tenant transaction (F14b-R3).
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import {
  bucketSeconds,
  findStops,
  gaps,
  HISTORY_MAX_AGE_MS,
  HISTORY_MAX_ROBOTS,
  HISTORY_MAX_SPAN_MS,
  inScope,
  orderEvents,
  placementRuns,
  stateSpans,
  type KeptPoint,
} from "@humanagi/shared/history";
import { mapOfPosition, type MapPeriod } from "@humanagi/shared/maps/map-rule";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { Static } from "typebox";
import type { Query } from "../db/audited-tx.js";
import {
  historyCommands,
  historyEvents,
  historyMaps,
  historyStates,
  sampleAt,
  type HistoryStateRow,
} from "../db/history.js";
import { positionPoints, positionRobots, type PositionPointRow } from "../db/live-map.js";
import { assertSite, sitePeriods } from "../db/maps.js";
import { ProblemError } from "../plugins/problem.js";
import { serverTime } from "../robots/store.js";
import { HistoryAtQuery, HistoryAtSchema, HistoryQuery, HistorySchema } from "./history-schemas.js";
import { SiteParams } from "./schemas.js";

const view = { name: "fleet.view" as const, level: "site" as const, siteParam: "siteId" };

/** A history read slower than this logs a warning (Technical Plan §2). */
export const SLOW_HISTORY_READ_MS = 1_500;
/** How far ahead of the server's clock a period may end (Technical Plan §2). */
const FUTURE_SLACK_MS = 60_000;
const ALL_FRAMES = ["map", "geo", "unknown"] as const;

export type History = Static<typeof HistorySchema>;
type RobotHistory = History["robots"][number];

/** Metres to 1 cm, radians to 0.01 (F-14a's rounding). */
const round2 = (v: number | null): number | null => (v === null ? null : Math.round(v * 100) / 100);
const versionOf = (v: string | null): number => (v === null ? 0 : Number(v));

/** The period and robot checks of Technical Plan §2, in its order (after `fleet.view`). */
export function checkPeriod(fromMs: number, toMs: number, nowMs: number, robots: number): void {
  if (!(toMs > fromMs) || toMs - fromMs > HISTORY_MAX_SPAN_MS) {
    throw new ProblemError("period-too-long", "A period is more than 0 and at most 12 hours.");
  }
  if (toMs > nowMs + FUTURE_SLACK_MS || fromMs < nowMs - HISTORY_MAX_AGE_MS) {
    throw new ProblemError(
      "period-out-of-range",
      "A period ends at or before now and starts at most 90 days back.",
    );
  }
  checkRobots(robots);
}

function checkRobots(robots: number): void {
  if (robots > HISTORY_MAX_ROBOTS) {
    throw new ProblemError(
      "too-many-robots",
      `Ask for at most ${HISTORY_MAX_ROBOTS} robots at a time.`,
    );
  }
}

const robotIds = (raw: string): string[] => [...new Set(raw.toLowerCase().split(","))];

/** Places a stored row on a Map by the F-14a rule (map frame only). */
function keptPoint(p: PositionPointRow, periods: readonly MapPeriod[]): KeptPoint {
  const t = p.time.getTime();
  const base = { t, frame: p.frame, x: round2(p.x_m), y: round2(p.y_m), h: round2(p.heading_rad) };
  if (p.frame !== "map") return { ...base, mapId: null, basis: null, reason: null };
  const placed = mapOfPosition(periods, { mapVersion: versionOf(p.map_version), at: t });
  return "reason" in placed
    ? { ...base, mapId: null, basis: null, reason: placed.reason }
    : { ...base, mapId: placed.mapId, basis: placed.basis, reason: null };
}

function groupBy<T extends { robot_id: string }>(rows: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const list = out.get(r.robot_id);
    if (list === undefined) out.set(r.robot_id, [r]);
    else list.push(r);
  }
  return out;
}

const stateRow = (r: HistoryStateRow) => ({
  time: r.time.getTime(),
  siteId: r.site_id,
  gapBefore: r.gap_before,
  connected: r.connected,
  activity: r.activity,
  paused: r.paused,
  errorReason: r.error_reason,
  errorMessage: r.error_message,
  runId: r.run_id,
  missionName: r.mission_name,
});

export interface HistoryCounts {
  points: number;
  stops: number;
  stateRows: number;
  events: number;
}

/**
 * Which part of the history a read returns (F14b-R4's fallback, applied after
 * the measurement, plan item 17): `main` everything but events and commands,
 * `events` only events, event gaps and commands (state rows are still read,
 * for the site-scope rule, but not returned), `all` both, for the measurement.
 */
export type HistoryPart = "all" | "main" | "events";

/**
 * The history read inside a tenant transaction: the queries, then every
 * derivation (Technical Plan §2, §4). Exported for the measurement script
 * (plan item 16).
 */
export async function readHistory(
  q: Query,
  siteId: string,
  asked: readonly string[],
  from: Date,
  to: Date,
  part: HistoryPart = "all",
): Promise<{ history: History; counts: HistoryCounts }> {
  const withMain = part !== "events";
  const withEvents = part !== "main";
  const fromMs = from.getTime();
  const toMs = to.getTime();
  const sitePeriodRows = await sitePeriods(q, siteId);
  if (sitePeriodRows.length === 0)
    throw new ProblemError("unknown-map", "The site has no Map yet.");
  const periods: MapPeriod[] = sitePeriodRows.map((p) => ({
    ...p,
    currentFrom: Date.parse(p.currentFrom),
  }));
  const robots = await positionRobots(q, siteId, asked);
  const ids = robots.map((r) => r.robot_id);
  const bucket = bucketSeconds(toMs - fromMs);
  const pointRows =
    ids.length === 0 || !withMain
      ? []
      : await positionPoints(q, siteId, ids, from, to, {
          bucketSeconds: bucket,
          frames: ALL_FRAMES,
          origin: from,
        });
  const stateRows = ids.length === 0 ? [] : await historyStates(q, ids, from, to);
  const eventRows =
    ids.length === 0 || !withEvents ? [] : await historyEvents(q, siteId, ids, from, to);
  const commandRows =
    ids.length === 0 || !withEvents ? [] : await historyCommands(q, ids, from, to);
  const siteMaps = await historyMaps(q, siteId);

  // Dictionaries for the columnar events (F14b-R4).
  const eventTypes: string[] = [];
  const strings: string[] = [];
  const indexIn = (list: string[], v: string): number => {
    const i = list.indexOf(v);
    if (i >= 0) return i;
    list.push(v);
    return list.length - 1;
  };
  const stringIndex = (v: string | null): number | null =>
    v === null ? null : indexIn(strings, v);
  const usedMaps: string[] = [];
  const mapIndex = (mapId: string): number => indexIn(usedMaps, mapId);
  const sec = (ms: number): number => Math.max(0, Math.round((ms - fromMs) / 1000));

  const pointsByRobot = groupBy(pointRows);
  const statesByRobot = groupBy(stateRows);
  const eventsByRobot = groupBy(eventRows);
  const commandsByRobot = groupBy(commandRows);
  const counts: HistoryCounts = {
    points: pointRows.length,
    stops: 0,
    stateRows: withMain ? stateRows.length : 0,
    events: 0,
  };

  const out: RobotHistory[] = robots.map((robot) => {
    const kept = (pointsByRobot.get(robot.robot_id) ?? []).map((p) => keptPoint(p, periods));
    const spans = stateSpans(
      (statesByRobot.get(robot.robot_id) ?? []).map(stateRow),
      siteId,
      fromMs,
      toMs,
    );
    const stops = findStops(kept, fromMs, toMs);
    const ordered = orderEvents(
      (eventsByRobot.get(robot.robot_id) ?? []).map((e) => ({
        time: e.time.getTime(),
        receivedAt: e.received_at.getTime(),
        receivedSeq: e.received_seq,
        fromPreviousBoot: e.from_previous_boot,
        gapBefore: e.gap_before,
        type: e.type,
        runId: e.run_id,
        nodeId: e.node_id,
        nodeName: e.node_name,
        reason: e.reason,
      })),
      fromMs,
    );
    // Site scope (F14b-R1): events and commands only inside state or offline spans.
    const events = ordered.events.filter((e) => inScope(spans, e.displayTime));
    const commands = (commandsByRobot.get(robot.robot_id) ?? []).filter((c) =>
      inScope(spans, c.created_at.getTime()),
    );
    counts.stops += stops.length;
    counts.events += events.length;
    return {
      robotId: robot.robot_id,
      topSpeedMps: robot.max_speed_mps === null ? null : Number(robot.max_speed_mps),
      points: {
        t: kept.map((p) => sec(p.t)),
        x: kept.map((p) => p.x),
        y: kept.map((p) => p.y),
        h: kept.map((p) => p.h),
      },
      placement: placementRuns(kept).map((r) => ({
        first: r.first,
        last: r.last,
        frame: r.frame,
        map: r.mapId === null ? null : mapIndex(r.mapId),
        basis: r.basis,
        reason: r.reason,
      })),
      stops: stops.map((s) => ({
        from: sec(s.from),
        to: sec(s.to),
        x: s.x,
        y: s.y,
        map: mapIndex(s.mapId),
        openStart: s.openStart,
        openEnd: s.openEnd,
      })),
      gaps: (withMain ? gaps(kept, fromMs, toMs) : []).map((g) => ({
        from: sec(g.from),
        to: sec(g.to),
        kind: g.kind,
      })),
      states: withMain ? spans.map((s) => ({ ...s, from: sec(s.from), to: sec(s.to) })) : [],
      events: {
        t: events.map((e) => sec(e.displayTime)),
        type: events.map((e) => indexIn(eventTypes, e.type)),
        node: events.map((e) => e.nodeId),
        nodeName: events.map((e) => stringIndex(e.nodeName)),
        reason: events.map((e) => stringIndex(e.reason)),
        runId: events.map((e) => stringIndex(e.runId)),
        previousBoot: events.map((e) => e.fromPreviousBoot),
      },
      eventGaps: ordered.gaps.map((g) => ({ from: sec(g.from), to: sec(g.to) })),
      commands: commands.map((c) => ({
        at: sec(c.created_at.getTime()),
        verb: c.verb,
        state: c.state,
        answeredAt: c.answered_at === null ? null : sec(c.answered_at.getTime()),
        rejectReason: c.reject_reason,
      })),
    };
  });

  // Periods in or before the period; their Maps join the list.
  const periodsOut = periods
    .filter((p) => p.currentFrom <= toMs)
    .map((p) => {
      mapIndex(p.mapId);
      return {
        mapId: p.mapId,
        versionNumber: p.number,
        currentFrom: new Date(p.currentFrom).toISOString(),
      };
    });
  const names = new Map(siteMaps.map((m) => [m.id, m.name]));
  return {
    history: {
      from: from.toISOString(),
      to: to.toISOString(),
      bucketSeconds: bucket,
      maps: usedMaps.map((mapId) => ({ mapId, name: names.get(mapId) ?? "" })),
      periods: periodsOut,
      eventTypes,
      strings,
      robots: out,
    },
    counts,
  };
}

export function historyRoutes() {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    const periodRead =
      (part: HistoryPart) =>
      async (request: {
        params: { siteId: string };
        query: { from: string; to: string; robots: string };
        tenantTx: <T>(fn: (q: Query) => Promise<T>) => Promise<T>;
        log: FastifyBaseLogger;
      }) => {
        const started = performance.now();
        const { siteId } = request.params;
        const asked = robotIds(request.query.robots);
        const from = new Date(request.query.from);
        const to = new Date(request.query.to);
        const read = await request.tenantTx(async (q) => {
          await assertSite(q, siteId);
          const now = await serverTime(q);
          checkPeriod(from.getTime(), to.getTime(), now.getTime(), asked.length);
          return readHistory(q, siteId, asked, from, to, part);
        });
        const bytes = Buffer.byteLength(JSON.stringify(read.history));
        const durationMs = Math.round(performance.now() - started);
        const line = {
          event: part === "events" ? "history.events" : "history.read",
          siteId,
          spanSeconds: Math.round((to.getTime() - from.getTime()) / 1000),
          robotsAsked: asked.length,
          robotsReturned: read.history.robots.length,
          ...read.counts,
          bytes,
          durationMs,
        };
        if (durationMs > SLOW_HISTORY_READ_MS) request.log.warn(line, "slow history read");
        else request.log.info(line, "history read");
        return read.history;
      };
    const PERIOD_RULES =
      "For 1–20 robots (`robots`, comma-separated) and a period (`from`, `to`) of at most " +
      "12 hours, ending at or before now and starting at most 90 days back, limited to the " +
      "time each robot was at the site. One response holds the whole period: an exception to " +
      "the rule that lists are pages of at most 1,000 rows. A longer period is " +
      "`period-too-long`; one out of range is `period-out-of-range`; more than 20 robots is " +
      "`too-many-robots`; a site with no Map is `unknown-map`. Robots never at the site are omitted.";

    r.get(
      "/v1/sites/:siteId/history",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A site's history for a period: paths, stops, gaps and state (F-14b)",
          description:
            "The last stored sample per bucket, stops, gaps and state spans; events, event gaps " +
            "and commands are left empty and come from `/history/events`. " +
            PERIOD_RULES,
          security: [{ consoleSession: [] }],
          params: SiteParams,
          querystring: HistoryQuery,
          response: { 200: HistorySchema },
        },
      },
      periodRead("main"),
    );

    r.get(
      "/v1/sites/:siteId/history/events",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A site's events and commands for a period (F-14b)",
          description:
            "The same shape as `/history`, holding only events, event gaps and commands (and " +
            "the event dictionaries); points, placement, stops, gaps and states are empty. " +
            PERIOD_RULES,
          security: [{ consoleSession: [] }],
          params: SiteParams,
          querystring: HistoryQuery,
          response: { 200: HistorySchema },
        },
      },
      periodRead("events"),
    );

    r.get(
      "/v1/sites/:siteId/history/at",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "Each robot's last stored sample at a site at or before a moment (F-14b)",
          description:
            "For 1–20 robots, the last stored sample at the site at or before `t`, with its age " +
            "in seconds and its Map. `t` at most 60 s ahead and 90 days back " +
            "(`period-out-of-range`).",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          querystring: HistoryAtQuery,
          response: { 200: HistoryAtSchema },
        },
      },
      async (request) => {
        const started = performance.now();
        const { siteId } = request.params;
        const asked = robotIds(request.query.robots);
        const t = new Date(request.query.t);
        const read = await request.tenantTx(async (q) => {
          await assertSite(q, siteId);
          const now = await serverTime(q);
          if (
            t.getTime() > now.getTime() + FUTURE_SLACK_MS ||
            t.getTime() < now.getTime() - HISTORY_MAX_AGE_MS
          ) {
            throw new ProblemError(
              "period-out-of-range",
              "A moment is at or before now and at most 90 days back.",
            );
          }
          checkRobots(asked.length);
          const periods: MapPeriod[] = (await sitePeriods(q, siteId)).map((p) => ({
            ...p,
            currentFrom: Date.parse(p.currentFrom),
          }));
          const ids = (await positionRobots(q, siteId, asked)).map((r) => r.robot_id);
          const rows = ids.length === 0 ? [] : await sampleAt(q, siteId, ids, t);
          return { periods, rows };
        });
        const robots = read.rows.map((row) => {
          if (row.time === null || row.frame === null) {
            return {
              robotId: row.robot_id,
              at: null,
              ageSeconds: null,
              frame: null,
              x: null,
              y: null,
              h: null,
              mapId: null,
              basis: null,
              reason: null,
            };
          }
          const placed =
            row.frame === "map"
              ? mapOfPosition(read.periods, {
                  mapVersion: versionOf(row.map_version),
                  at: row.time.getTime(),
                })
              : null;
          return {
            robotId: row.robot_id,
            at: row.time.toISOString(),
            ageSeconds: Math.round((t.getTime() - row.time.getTime()) / 100) / 10,
            frame: row.frame,
            x: round2(row.x_m),
            y: round2(row.y_m),
            h: round2(row.heading_rad),
            mapId: placed !== null && !("reason" in placed) ? placed.mapId : null,
            basis: placed !== null && !("reason" in placed) ? placed.basis : null,
            reason: placed !== null && "reason" in placed ? placed.reason : null,
          };
        });
        request.log.info(
          {
            event: "history.at",
            siteId,
            robots: asked.length,
            durationMs: Math.round(performance.now() - started),
          },
          "history moment read",
        );
        return { t: t.toISOString(), robots };
      },
    );
  };
}
