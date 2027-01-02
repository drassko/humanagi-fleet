/**
 * Route dispatch and dispatched runs (F-18a design §5, §7). `robots.command`
 * at the site dispatches (tenant admins, site managers, operators); `fleet.view`
 * reads runs. One audited transaction stores the run, its delivery and the file
 * bytes; `robot-link` carries the offer and the command (robot.delivery.queued).
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { LiveBus } from "@humanagi/shared/live";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { hashSessionId, SESSION_COOKIE } from "../auth/session.js";
import { dispatch, dispatchCheck } from "../db/dispatch.js";
import { getRunProgress } from "../db/run-progress.js";
import { getRun, listRuns } from "../db/runs.js";
import { VALIDITY_EXEMPT } from "../db/routes.js";
import type { TablesCache } from "../db/route-tables.js";
import { ProblemError } from "../plugins/problem.js";
import type { SigningKeyOrMissing } from "../signing/key.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import {
  DispatchBody,
  DispatchCheckQuery,
  DispatchCheckSchema,
  DispatchedSchema,
  RunListQuery,
  RunListSchema,
  RunParams,
  RunProgressSchema,
  RunSchema,
} from "./dispatch-schemas.js";
import { VersionParams } from "./route-schemas.js";
import { DEFAULT_LIMIT, SiteParams } from "./schemas.js";

const command = { name: "robots.command" as const, level: "site" as const, siteParam: "siteId" };
const view = { name: "fleet.view" as const, level: "site" as const, siteParam: "siteId" };

export interface DispatchRouteOptions {
  bus: LiveBus;
  tables: TablesCache;
  signingKey: SigningKeyOrMissing | undefined;
  now?: () => Date;
  /** Dispatch requests per console session per minute (as commands). */
  ratePerMin?: number;
}

function personOf(request: FastifyRequest): string {
  const id = request.principal?.personId;
  if (id === undefined || id === null) throw new Error("dispatch endpoint without a person");
  return id;
}

function tenantOf(request: FastifyRequest): string {
  const id = request.principal?.tenantId;
  if (id === undefined || id === null) throw new Error("dispatch endpoint without a tenant");
  return id;
}

export function dispatchRoutes({
  bus,
  tables,
  signingKey,
  now = () => new Date(),
  ratePerMin,
}: DispatchRouteOptions) {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();
    const version = "/v1/sites/:siteId/routes/:routeId/versions/:number";
    // Per console session, as the command route (F-08 §29).
    const rateLimit = {
      max: ratePerMin ?? 30,
      timeWindow: 60_000,
      keyGenerator: (request: FastifyRequest) => {
        const cookie = request.cookies[SESSION_COOKIE];
        return cookie ? `session:${hashSessionId(cookie).toString("hex")}` : `ip:${request.ip}`;
      },
    };

    r.get(
      `${version}/dispatch-check`,
      {
        config: { auth: { authority: "tenant", capability: command }, audit: "none" },
        schema: {
          summary: "The refusals that apply to dispatching a route version to a robot now (F-18a)",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          querystring: DispatchCheckQuery,
          response: { 200: DispatchCheckSchema },
        },
      },
      async (request) => {
        const { siteId, routeId, number } = request.params;
        const tenantId = tenantOf(request);
        // A check may store a derived validity answer (F-17a TP §3).
        return request.tenantTx(
          (q) =>
            dispatchCheck(q, {
              tenantId,
              siteId,
              routeId,
              number,
              robotId: request.query.robotId,
              cache: tables,
              signingKey,
            }),
          VALIDITY_EXEMPT,
        );
      },
    );

    r.post(
      `${version}/dispatches`,
      {
        config: {
          auth: { authority: "tenant", capability: command },
          audit: { action: "missions.run.dispatched" },
          rateLimit,
        },
        schema: {
          summary: "Dispatch a published route version to a robot (F-18a)",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          body: DispatchBody,
          response: { 200: DispatchedSchema, 202: DispatchedSchema },
        },
      },
      async (request, reply) => {
        const { siteId, routeId, number } = request.params;
        const b = request.body;
        // §10: every dispatch request is logged, and a refusal with its codes in check order.
        request.log.info(
          {
            event: "dispatch.requested",
            site_id: siteId,
            route_id: routeId,
            route_version: number,
            robot_id: b.robotId,
          },
          "dispatch requested",
        );
        // A repeat only reads; a dispatch queues its audit entries (§5).
        const result = await request
          .tenantTx((q) =>
            dispatch(q, {
              tenantId: tenantOf(request),
              siteId,
              routeId,
              number,
              robotId: b.robotId,
              requestId: b.requestId,
              ...(b.thermalRange === undefined ? {} : { thermalRange: b.thermalRange }),
              personId: personOf(request),
              correlationId: request.correlationId,
              cache: tables,
              signingKey,
              bus,
              now: now(),
            }),
          )
          .catch((err: unknown) => {
            if (err instanceof ProblemError) {
              request.log.info(
                {
                  event: "dispatch.refused",
                  robot_id: b.robotId,
                  problem: err.slug,
                  codes: (err.reasons ?? []).map((x) => x.code),
                },
                "dispatch refused",
              );
            }
            throw err;
          });
        request.log.info(
          {
            event: "dispatch.accepted",
            robot_id: b.robotId,
            run_id: result.runId,
            repeated: result.repeated,
          },
          "dispatch accepted",
        );
        return reply.code(result.repeated ? 200 : 202).send({ runId: result.runId });
      },
    );

    r.get(
      "/v1/sites/:siteId/runs",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "The site's dispatched runs, newest first (F-18a)",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          querystring: RunListQuery,
          response: { 200: RunListSchema },
        },
      },
      async (request) => {
        const { siteId } = request.params;
        const limit = request.query.limit ?? DEFAULT_LIMIT;
        const before =
          request.query.cursor === undefined ? undefined : decodeCursor(request.query.cursor);
        const items = await request.tenantTx((q) =>
          listRuns(q, siteId, {
            ...(request.query.robotId === undefined ? {} : { robotId: request.query.robotId }),
            ...(request.query.active === undefined ? {} : { active: request.query.active }),
            ...(before === undefined ? {} : { before: { at: before[0], id: before[1] } }),
            limit: limit + 1,
          }),
        );
        const page = items.slice(0, limit);
        const last = page[page.length - 1];
        return {
          items: page,
          nextCursor:
            items.length > limit && last !== undefined
              ? encodeCursor(last.createdAt, last.id)
              : null,
        };
      },
    );

    r.get(
      "/v1/sites/:siteId/runs/:runId",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "One dispatched run (F-18a)",
          security: [{ consoleSession: [] }],
          params: RunParams,
          response: { 200: RunSchema },
        },
      },
      async (request) =>
        request.tenantTx((q) => getRun(q, request.params.siteId, request.params.runId)),
    );

    r.get(
      "/v1/sites/:siteId/runs/:runId/progress",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A dispatched run's POI progress (F-18b)",
          security: [{ consoleSession: [] }],
          params: RunParams,
          response: { 200: RunProgressSchema },
        },
      },
      async (request) =>
        request.tenantTx((q) => getRunProgress(q, request.params.siteId, request.params.runId)),
    );
  };
}
