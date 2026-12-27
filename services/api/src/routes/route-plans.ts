/**
 * Route plans (F-16 TP §8; plan item 23): a request answers 202 with the plan
 * id at once; the worker's plan.route job writes the result, and the console
 * reads the plan on `site.route_plan.finished` (or every 10 s until final).
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { hashSessionId, SESSION_COOKIE } from "../auth/session.js";
import { PLAN_REQUEST_EXEMPT, planOf, requestPlan, type PlanCaps } from "../db/route-plans.js";
import { ProblemError } from "../plugins/problem.js";
import { PlanAccepted, PlanParams, PlanRequestBody, PlanSchema } from "./route-plan-schemas.js";
import { SiteParams } from "./schemas.js";

const plan = { name: "routes.plan" as const, level: "site" as const, siteParam: "siteId" };

/** The caps' answers ask the console to wait 10 s (TP §8, endpoint table). */
const CAP_RETRY_AFTER_S = 10;

/** 5 requests per 10 s per console session (TP §8). */
const rateLimit = {
  max: 5,
  timeWindow: "10 seconds",
  keyGenerator: (request: FastifyRequest) => {
    const cookie = request.cookies[SESSION_COOKIE];
    return cookie ? `session:${hashSessionId(cookie).toString("hex")}` : `ip:${request.ip}`;
  },
};

export interface RoutePlanOptions {
  caps?: PlanCaps;
}

export function routePlanRoutes({
  caps = { maxPending: 10, maxPendingTenant: 6 },
}: RoutePlanOptions = {}) {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.post(
      "/v1/sites/:siteId/route-plans",
      {
        config: { auth: { authority: "tenant", capability: plan }, audit: "none", rateLimit },
        schema: {
          summary: "Ask for a route plan over a map version's route graph (F-16)",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          body: PlanRequestBody,
          response: { 202: PlanAccepted },
        },
      },
      async (request, reply) => {
        const personId = request.principal?.personId;
        if (personId === undefined || personId === null) {
          throw new Error("route-plans without a person");
        }
        try {
          const planId = await request.tenantTx(
            (q) =>
              requestPlan(q, { siteId: request.params.siteId, personId, body: request.body, caps }),
            PLAN_REQUEST_EXEMPT,
          );
          return reply.code(202).send({ planId });
        } catch (err) {
          if (
            err instanceof ProblemError &&
            (err.slug === "too-many-pending-plans" || err.slug === "planning-busy")
          ) {
            reply.header("Retry-After", String(CAP_RETRY_AFTER_S));
          }
          throw err;
        }
      },
    );

    r.get(
      "/v1/sites/:siteId/route-plans/:planId",
      {
        config: { auth: { authority: "tenant", capability: plan }, audit: "none" },
        schema: {
          summary: "A route plan: its state, request and result (F-16)",
          security: [{ consoleSession: [] }],
          params: PlanParams,
          response: { 200: PlanSchema },
        },
      },
      async (request) => {
        const { siteId, planId } = request.params;
        return request.tenantTx((q) => planOf(q, siteId, planId));
      },
    );
  };
}
