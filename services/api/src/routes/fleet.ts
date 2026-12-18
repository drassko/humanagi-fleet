/**
 * The fleet read (F-10, Technical Plan §3.1): every robot on every site where
 * the person holds `fleet.view`, across the tenant, with presence v2 and the
 * latest stop request. Screen 01 reads it at load, after a burst of live-event
 * subscribes and every 20 s; a card refreshes one robot with `?robotId=`.
 *
 * `fleet.view` is granted per site and the path names no site, so the route
 * declares no capability: it computes the person's sites from their grants
 * inside the tenant transaction. A person with none gets 403. No position.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { capabilitiesOf, type Grant } from "@humanagi/shared/access";
import type { FastifyInstance } from "fastify";
import type { Static } from "typebox";
import type { Query } from "../db/index.js";
import { ProblemError } from "../plugins/problem.js";
import { fleetOf, serverTime, toPresence, type FleetRow } from "../robots/store.js";
import {
  FleetQuery,
  FleetSchema,
  type CommandStateSchema,
  type FleetRobotSchema,
} from "./robot-schemas.js";

/** The most robots one read returns (F-08 sizes an install at 200). */
export const FLEET_LIMIT = 1_000;

/**
 * The sites where the grants hold `fleet.view`, by name: every site of the
 * tenant for an all-sites grant, otherwise the granted sites. Null when the
 * grants hold it nowhere.
 */
export async function fleetSites(
  q: Query,
  grants: readonly Grant[],
): Promise<{ id: string; name: string }[] | null> {
  const caps = capabilitiesOf(grants);
  const all = caps.allSites.includes("fleet.view");
  const granted = Object.entries(caps.bySite)
    .filter(([, c]) => c.includes("fleet.view"))
    .map(([siteId]) => siteId);
  if (!all && granted.length === 0) return null;
  return q.query<{ id: string; name: string }>(
    `SELECT id, name FROM app.sites WHERE $1::boolean OR id = ANY($2::uuid[]) ORDER BY name, id`,
    [all, granted],
  );
}

export function toFleetRobot(r: FleetRow): Static<typeof FleetRobotSchema> {
  return {
    id: r.id,
    name: r.name,
    siteId: r.site_id,
    role: r.role,
    model: { code: r.model_code, name: r.model_name },
    ...toPresence(r),
    latestStop:
      r.stop_id === null ||
      r.stop_state === null ||
      r.stop_issued_at === null ||
      r.stop_expires_at === null
        ? null
        : {
            commandId: r.stop_id,
            state: r.stop_state as Static<typeof CommandStateSchema>,
            issuedAt: r.stop_issued_at.toISOString(),
            expiresAt: r.stop_expires_at.toISOString(),
            issuedBy: r.stop_issued_by,
          },
  };
}

export function fleetRoutes() {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.get(
      "/v1/fleet",
      {
        config: { auth: { authority: "tenant" }, audit: "none" },
        schema: {
          summary: "Every robot on the sites where the person may view the fleet (F-10)",
          security: [{ consoleSession: [] }],
          querystring: FleetQuery,
          response: { 200: FleetSchema },
        },
      },
      (request) =>
        request.tenantTx(async (q, grants) => {
          const sites = await fleetSites(q, grants);
          if (sites === null) throw new ProblemError("forbidden");
          const { siteId, robotId } = request.query;
          let siteIds = sites.map((s) => s.id);
          if (siteId !== undefined) {
            if (!siteIds.includes(siteId)) throw new ProblemError("not-found");
            siteIds = [siteId];
          }
          const rows = await fleetOf(q, siteIds, robotId ?? null, FLEET_LIMIT + 1);
          if (robotId !== undefined && rows.length === 0) throw new ProblemError("not-found");
          return {
            serverTime: (await serverTime(q)).toISOString(),
            sites,
            robots: rows.slice(0, FLEET_LIMIT).map(toFleetRobot),
            truncated: rows.length > FLEET_LIMIT,
          };
        }),
    );
  };
}
