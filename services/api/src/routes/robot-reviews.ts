/**
 * Robot review routes (F-15a design Technical Plan §10, §14; plan item 39):
 * a robot's changed graph file is brought back, compared three ways and its
 * changes accepted onto the draft or dismissed. `maps.manage` at the site.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { assertSite } from "../db/maps.js";
import { acceptReview, createReview, dismissReview, readReview } from "../db/robot-reviews.js";
import { ProblemError } from "../plugins/problem.js";
import {
  AcceptedReviewSchema,
  AcceptReviewBody,
  CreatedReviewSchema,
  CreateReviewBody,
  DismissedReviewSchema,
  ReviewParams,
  ReviewSchema,
} from "./robot-review-schemas.js";
import { MAP_IMPORT_BODY_LIMIT } from "./map-schemas.js";
import { SiteParams } from "./schemas.js";

const manage = { name: "maps.manage" as const, level: "site" as const, siteParam: "siteId" };
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function personOf(request: FastifyRequest): string {
  const id = request.principal?.personId;
  if (id === undefined) throw new Error("robot review route without a person");
  return id;
}

function tenantOf(request: FastifyRequest): string {
  const id = request.principal?.tenantId;
  if (id === undefined || id === null) throw new Error("robot review route without a tenant");
  return id;
}

export function robotReviewRoutes() {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.post(
      "/v1/sites/:siteId/robot-reviews",
      {
        bodyLimit: MAP_IMPORT_BODY_LIMIT,
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "maps.review.created" },
        },
        schema: {
          summary: "Bring a robot's changed graph file back for review against the draft (F-15a)",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          body: CreateReviewBody,
          response: { 201: CreatedReviewSchema },
        },
      },
      async (request, reply) => {
        const { siteId } = request.params;
        const { robotId, graph, baseVersion } = request.body;
        if (graph.fileBase64.length % 4 !== 0 || !BASE64.test(graph.fileBase64)) {
          throw new ProblemError("review-refused", "The graph file is not valid base64.", [
            { code: "graph_invalid", detail: "The graph file is not valid base64." },
          ]);
        }
        const bytes = Buffer.from(graph.fileBase64, "base64");
        const personId = personOf(request);
        const created = await request.tenantTx(async (q) => {
          await assertSite(q, siteId);
          return createReview(q, siteId, personId, {
            robotId,
            fileName: graph.fileName,
            bytes,
            baseVersion,
          });
        });
        request.log.info(
          {
            event: "maps.review.created",
            tenant_id: tenantOf(request),
            site_id: siteId,
            robot_id: robotId,
            review_id: created.id,
          },
          "robot review created",
        );
        return reply.code(201).send(created);
      },
    );

    r.get(
      "/v1/sites/:siteId/robot-reviews/:reviewId",
      {
        config: { auth: { authority: "tenant", capability: manage }, audit: "none" },
        schema: {
          summary: "A robot review compared with its base and the live draft (F-15a)",
          security: [{ consoleSession: [] }],
          params: ReviewParams,
          response: { 200: ReviewSchema },
        },
      },
      async (request) => {
        const { siteId, reviewId } = request.params;
        return request.tenantTx((q) => readReview(q, siteId, reviewId));
      },
    );

    r.post(
      "/v1/sites/:siteId/robot-reviews/:reviewId/accept",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "maps.review.accepted" },
        },
        schema: {
          summary: "Apply chosen changes of a robot review to the draft (F-15a)",
          security: [{ consoleSession: [] }],
          params: ReviewParams,
          body: AcceptReviewBody,
          response: { 200: AcceptedReviewSchema },
        },
      },
      async (request) => {
        const { siteId, reviewId } = request.params;
        const personId = personOf(request);
        const result = await request.tenantTx((q) =>
          acceptReview(q, siteId, reviewId, personId, request.body),
        );
        request.log.info(
          {
            event: "maps.review.accepted",
            tenant_id: tenantOf(request),
            site_id: siteId,
            review_id: reviewId,
          },
          "robot review accepted",
        );
        return result;
      },
    );

    r.post(
      "/v1/sites/:siteId/robot-reviews/:reviewId/dismiss",
      {
        config: {
          auth: { authority: "tenant", capability: manage },
          audit: { action: "maps.review.dismissed" },
        },
        schema: {
          summary:
            "Dismiss a robot review; a file with no change confirms the robot's base (F-15a)",
          security: [{ consoleSession: [] }],
          params: ReviewParams,
          response: { 200: DismissedReviewSchema },
        },
      },
      async (request) => {
        const { siteId, reviewId } = request.params;
        const personId = personOf(request);
        return request.tenantTx((q) => dismissReview(q, siteId, reviewId, personId));
      },
    );
  };
}
