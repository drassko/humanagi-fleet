/**
 * Leg lookups (F-16 TP §7; plan item 13): one leg between two nodes of a map
 * version, read from the version's stored travel tables. `api` resolves no
 * speeds and computes no costs: it follows the stored `next` pointers, takes
 * each hop from the stored arc table and runs the anchor walk over the stored
 * legacy BFS parents.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { MAX_VIA, viaProblemMessage, viaProblems } from "@humanagi/shared/routes";
import { Type } from "typebox";
import { hashSessionId, SESSION_COOKIE } from "../auth/session.js";
import {
  legVia,
  robotModelExists,
  TABLES_ENQUEUE_EXEMPT,
  TablesCache,
  versionTables,
} from "../db/route-tables.js";
import { problem, ProblemError, sendProblem } from "../plugins/problem.js";
import { Uuid } from "./schemas.js";

const plan = { name: "routes.plan" as const, level: "site" as const, siteParam: "siteId" };

const NodeId = Type.Integer({ minimum: 0, maximum: 2_147_483_647 });

const LegParams = Type.Object(
  { siteId: Uuid, number: Type.Integer({ minimum: 1, maximum: 2_147_483_647 }) },
  { additionalProperties: false },
);

const LegQuery = Type.Object(
  {
    from: NodeId,
    to: NodeId,
    robotModel: Type.Optional(Type.String({ minLength: 1, maxLength: 16 })),
    // F-17b TP §4: a joined leg through these via-points, in order (repeatable).
    via: Type.Optional(Type.Array(NodeId, { maxItems: MAX_VIA })),
  },
  { additionalProperties: false },
);

/** Mirrors `@humanagi/shared/routes`' route-leg schema (the tests check the answers against it). */
const LegSchema = Type.Object(
  {
    nodes: Type.Array(NodeId),
    anchors: Type.Array(NodeId),
    hops: Type.Array(
      Type.Object(
        {
          a: NodeId,
          b: NodeId,
          lengthM: Type.Number(),
          speedMps: Type.Number(),
          speedSource: Type.Union([Type.Literal("edge_setting"), Type.Literal("assumed")]),
          blind: Type.Boolean(),
          timeS: Type.Number(),
        },
        { additionalProperties: false },
      ),
    ),
    lengthM: Type.Number(),
    timeS: Type.Number(),
    anchorCount: Type.Integer(),
    warnings: Type.Array(
      Type.Object(
        {
          code: Type.Union([
            Type.Literal("blind_edges"),
            Type.Literal("one_way_guidance"),
            Type.Literal("order_pair_released"),
          ]),
          objects: Type.Record(Type.String(), Type.Unknown()),
          message: Type.String(),
        },
        { additionalProperties: false },
      ),
    ),
    reason: Type.Optional(Type.Literal("unreachable")),
    caveats: Type.Array(
      Type.Union([
        Type.Literal("travel_time_only"),
        Type.Literal("energy_profile_unconfirmed"),
        Type.Literal("capture_duration_unknown"),
        Type.Literal("navigate_turns_not_estimated"),
      ]),
    ),
  },
  { additionalProperties: false },
);

/** 120 lookups a minute per console session (TP §7, endpoint table). */
const rateLimit = {
  max: 120,
  timeWindow: "1 minute",
  keyGenerator: (request: FastifyRequest) => {
    const cookie = request.cookies[SESSION_COOKIE];
    return cookie ? `session:${hashSessionId(cookie).toString("hex")}` : `ip:${request.ip}`;
  },
};

export interface RouteLegOptions {
  /** Decoded tables shared across requests; tests pass their own. */
  cache?: TablesCache;
}

export function routeLegRoutes({ cache = new TablesCache() }: RouteLegOptions = {}) {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.get(
      "/v1/sites/:siteId/map-versions/:number/route-leg",
      {
        config: { auth: { authority: "tenant", capability: plan }, audit: "none", rateLimit },
        schema: {
          summary: "One leg between two nodes of a map version, from its travel tables (F-16)",
          security: [{ consoleSession: [] }],
          params: LegParams,
          querystring: LegQuery,
          response: { 200: LegSchema },
        },
      },
      async (request, reply) => {
        const { siteId, number } = request.params;
        const { from, to, robotModel, via = [] } = request.query;
        const tenantId = request.principal?.tenantId;
        if (tenantId === undefined || tenantId === null) {
          throw new Error("route-leg without a tenant");
        }
        // A pending answer commits the enqueue, so the transaction returns a
        // marker instead of throwing (a throw would roll the enqueue back).
        const found = await request.tenantTx(async (q) => {
          if (robotModel !== undefined && !(await robotModelExists(q, robotModel))) {
            throw new ProblemError("unknown-robot-model");
          }
          return versionTables(q, cache, tenantId, siteId, number);
        }, TABLES_ENQUEUE_EXEMPT);
        if (found.kind === "pending") {
          reply.header("Retry-After", "5");
          return sendProblem(reply, problem("route-tables-pending", request.id));
        }
        if (found.kind === "too_large") throw new ProblemError("graph-too-large");
        if (found.kind === "failed") throw new ProblemError("route-tables-failed");
        const t = found.tables;
        if (!t.index.has(from) || !t.index.has(to)) throw new ProblemError("unknown-node");
        const bad = viaProblems((id) => t.index.has(id), from, via, to);
        if (bad?.rule === "not_in_version") throw new ProblemError("unknown-node");
        if (bad !== null) throw new ProblemError("invalid-via", viaProblemMessage(bad, via));
        return legVia(t, from, via, to);
      },
    );
  };
}
