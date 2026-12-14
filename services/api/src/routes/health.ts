/**
 * Liveness and readiness (F-03, T4). Neither returns version or configuration
 * details. /v1/ready is not reachable through Nginx (it answers 404 there), so
 * the database state is visible only inside the Docker network.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { Type } from "typebox";
import { problem, sendProblem } from "../plugins/problem.js";

export interface HealthDeps {
  ping(): Promise<void>;
  isShuttingDown(): boolean;
}

const ProblemSchema = Type.Object(
  {
    type: Type.String(),
    title: Type.String(),
    status: Type.Integer(),
    detail: Type.Optional(Type.String()),
    request_id: Type.String(),
  },
  { additionalProperties: true },
);

export function healthRoutes(deps: HealthDeps) {
  return (app: FastifyInstance) => {
    const typed = app.withTypeProvider<TypeBoxTypeProvider>();

    typed.get(
      "/v1/health",
      {
        config: { auth: "public", audit: "none" },
        schema: { response: { 200: Type.Object({ status: Type.Literal("ok") }) } },
      },
      () => ({ status: "ok" as const }),
    );

    typed.get(
      "/v1/ready",
      {
        config: { auth: "public", audit: "none" },
        schema: {
          response: {
            200: Type.Object({ status: Type.Literal("ready") }),
            503: ProblemSchema,
          },
        },
      },
      async (request, reply) => {
        if (deps.isShuttingDown()) {
          return sendProblem(
            reply,
            problem("service-unavailable", request.id, { detail: "Shutting down." }),
          );
        }
        try {
          await deps.ping();
        } catch (err) {
          request.log.warn({ err }, "readiness: database ping failed");
          return sendProblem(
            reply,
            problem("service-unavailable", request.id, { detail: "Database unavailable." }),
          );
        }
        return { status: "ready" as const };
      },
    );
  };
}
