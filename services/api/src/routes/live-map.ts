/**
 * The live map's positions read (F-14a Technical Plan §5, §6, §11; plan item
 * 27): for 1–50 robots of a site, the newest position at the site and the last
 * hour's path on the Map being drawn. `fleet.view` at the site; reads are not
 * audited. The Map rule (`mapOfPosition`) is the one the console applies to
 * live positions, so stored and live points are placed alike.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { mapOfPosition, type MapPeriod } from "@humanagi/shared/maps/map-rule";
import type { FastifyInstance } from "fastify";
import type { Static } from "typebox";
import {
  positionPoints,
  positionRobots,
  siteHasMap,
  type PositionPointRow,
  type PositionRobotRow,
} from "../db/live-map.js";
import { assertSite, sitePeriods } from "../db/maps.js";
import { ProblemError } from "../plugins/problem.js";
import { serverTime } from "../robots/store.js";
import {
  MAX_POSITION_READ_ROBOTS,
  PositionsQuery,
  PositionsSchema,
  type LatestPositionSchema,
} from "./live-map-schemas.js";
import { SiteParams } from "./schemas.js";

const view = { name: "fleet.view" as const, level: "site" as const, siteParam: "siteId" };

/** The path's span (Technical Plan §5). */
const HOUR_MS = 60 * 60 * 1000;
/** A read slower than this logs a warning (Technical Plan §11). */
export const SLOW_POSITIONS_READ_MS = 1_000;

type Latest = Static<typeof LatestPositionSchema>;
type Points = Static<typeof PositionsSchema>["robots"][number]["points"];

/** Metres to 1 cm, radians to 0.01 (Technical Plan §5). */
const round2 = (v: number): number => Math.round(v * 100) / 100;
const versionOf = (v: string | null): number => (v === null ? 0 : Number(v));

/** The newest sample, placed by the Map rule against the Map being drawn. */
export function latestOf(
  r: PositionRobotRow,
  periods: readonly MapPeriod[],
  mapId: string,
): Latest | null {
  if (r.at === null || r.frame === null) return null;
  const mapVersion = versionOf(r.map_version);
  const base = {
    at: r.at.toISOString(),
    frame: r.frame,
    x: r.x_m === null ? null : round2(r.x_m),
    y: r.y_m === null ? null : round2(r.y_m),
    heading: r.heading_rad === null ? null : round2(r.heading_rad),
    confidence: r.confidence,
    mapVersion,
  };
  if (r.frame === "unknown") {
    return { ...base, basis: null, onMap: false, reason: "not_localized" };
  }
  if (r.frame === "geo") return { ...base, basis: null, onMap: false, reason: "gps" };
  const placed = mapOfPosition(periods, { mapVersion, at: r.at.getTime() });
  if ("reason" in placed) return { ...base, basis: null, onMap: false, reason: placed.reason };
  if (placed.mapId !== mapId) {
    // Only one Map of a site is not replaced (F-13), and the console draws it:
    // a position on another Map is on a replaced one.
    return {
      ...base,
      basis: placed.basis,
      onMap: false,
      reason: "replaced_map",
      reasonMapId: placed.mapId,
    };
  }
  return { ...base, basis: placed.basis, onMap: true };
}

/** The kept points of one robot that the Map rule puts on `mapId`, columnar and rounded. */
export function pointsOf(
  rows: readonly PositionPointRow[],
  periods: readonly MapPeriod[],
  mapId: string,
  fromMs: number,
): Points {
  const out: Points = { t: [], x: [], y: [], h: [] };
  for (const p of rows) {
    const at = p.time.getTime();
    const placed = mapOfPosition(periods, { mapVersion: versionOf(p.map_version), at });
    if ("reason" in placed || placed.mapId !== mapId) continue;
    // The live read asks for map-frame rows only; the guard keeps the type honest (F-14b).
    if (p.x_m === null || p.y_m === null) continue;
    out.t.push(Math.max(0, Math.round((at - fromMs) / 1000)));
    out.x.push(round2(p.x_m));
    out.y.push(round2(p.y_m));
    out.h.push(p.heading_rad === null ? null : round2(p.heading_rad));
  }
  return out;
}

export function liveMapRoutes() {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.get(
      "/v1/sites/:siteId/live-map/positions",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "Robots' newest positions and last-hour paths on a site's Map (F-14a)",
          description:
            "For 1–50 robots (`robots`, comma-separated), the newest position recorded at the " +
            "site at any age and the last hour's positions on the Map `mapId`, at most one per " +
            "2 seconds. One response holds the hour for every robot asked: an exception to the " +
            "rule that lists are pages of at most 1,000 rows. More than 50 robots is " +
            "`too-many-robots`; a Map the site does not have is `unknown-map`.",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          querystring: PositionsQuery,
          response: { 200: PositionsSchema },
        },
      },
      async (request) => {
        const started = performance.now();
        const { siteId } = request.params;
        const { mapId } = request.query;
        const robots = [...new Set(request.query.robots.toLowerCase().split(","))];
        if (robots.length > MAX_POSITION_READ_ROBOTS) {
          throw new ProblemError(
            "too-many-robots",
            `Ask for at most ${MAX_POSITION_READ_ROBOTS} robots at a time.`,
          );
        }
        const read = await request.tenantTx(async (q) => {
          await assertSite(q, siteId);
          if (!(await siteHasMap(q, siteId, mapId))) throw new ProblemError("unknown-map");
          const now = await serverTime(q);
          const from = new Date(now.getTime() - HOUR_MS);
          const periods = (await sitePeriods(q, siteId)).map((p) => ({
            ...p,
            currentFrom: Date.parse(p.currentFrom),
          }));
          const rows = await positionRobots(q, siteId, robots);
          const points = await positionPoints(q, siteId, robots, from, now);
          return { now, from, periods, rows, points };
        });

        const byRobot = new Map<string, PositionPointRow[]>();
        for (const p of read.points) {
          const list = byRobot.get(p.robot_id);
          if (list === undefined) byRobot.set(p.robot_id, [p]);
          else list.push(p);
        }
        let returned = 0;
        const out = read.rows.map((row) => {
          const points = pointsOf(
            byRobot.get(row.robot_id) ?? [],
            read.periods,
            mapId,
            read.from.getTime(),
          );
          returned += points.t.length;
          return {
            robotId: row.robot_id,
            topSpeedMps: row.max_speed_mps === null ? null : Number(row.max_speed_mps),
            latest: latestOf(row, read.periods, mapId),
            points,
          };
        });

        const durationMs = Math.round(performance.now() - started);
        const line = {
          event: "live_map.positions",
          siteId,
          robotsAsked: robots.length,
          rowsRead: read.points.length + read.rows.length,
          rowsReturned: returned,
          durationMs,
        };
        if (durationMs > SLOW_POSITIONS_READ_MS) request.log.warn(line, "slow positions read");
        else request.log.info(line, "positions read");

        return {
          serverTime: read.now.toISOString(),
          from: read.from.toISOString(),
          robots: out,
        };
      },
    );
  };
}
