/**
 * Request and correlation IDs (F-03, T4). Nginx sets X-Request-Id; an incoming
 * value is kept only if it is 1–64 characters of [A-Za-z0-9-] (the shared
 * `correlationId` rule), otherwise the API generates a UUID. X-Correlation-Id
 * follows the same rule and defaults to the request ID. Both are returned as
 * response headers and carried by the request logger.
 *
 * Fastify's own request logging is off (server.ts): its lines are written
 * before this plugin adds the correlation ID, and the shared logger's redaction
 * flattens the raw request objects it logs. One line per request is written
 * here instead, without the query string, which may hold secrets.
 */
import type { IncomingMessage } from "node:http";
import { correlationId, withContext } from "@humanagi/shared";
import fp from "fastify-plugin";

declare module "fastify" {
  interface FastifyRequest {
    correlationId: string;
  }
}

// Polled by the container health check every few seconds.
const QUIET_PATHS = new Set(["/v1/health", "/v1/ready"]);

function header(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Passed to the Fastify constructor as `genReqId` (server.ts). */
export function genReqId(req: IncomingMessage): string {
  return correlationId(header(req.headers["x-request-id"]));
}

export const requestIdPlugin = fp(
  (app) => {
    app.decorateRequest("correlationId", "");
    app.addHook("onRequest", (request, _reply, done) => {
      const incoming = header(request.headers["x-correlation-id"]);
      request.correlationId = incoming === undefined ? request.id : correlationId(incoming);
      // Fastify's request logger already carries request_id (requestIdLogLabel).
      request.log = withContext(request.log, { correlation_id: request.correlationId });
      done();
    });
    app.addHook("onSend", (request, reply, payload, done) => {
      reply.header("x-request-id", request.id);
      reply.header("x-correlation-id", request.correlationId);
      done(null, payload);
    });
    app.addHook("onResponse", (request, reply, done) => {
      const path = request.url.split("?", 1)[0] ?? "";
      const fields = {
        method: request.method,
        path,
        status_code: reply.statusCode,
        response_time_ms: Math.round(reply.elapsedTime * 10) / 10,
      };
      if (QUIET_PATHS.has(path) && reply.statusCode < 400) {
        request.log.debug(fields, "request completed");
      } else {
        request.log.info(fields, "request completed");
      }
      done();
    });
  },
  { name: "humanagi-request-id" },
);
