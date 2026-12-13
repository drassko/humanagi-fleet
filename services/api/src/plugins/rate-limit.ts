/**
 * Rate limiting, wired but applied to no F-03 route (T4). A route opts in with
 * `config.rateLimit`. The key is the client address: Nginx overwrites
 * X-Forwarded-For with $remote_addr and Fastify trusts exactly one proxy hop
 * (`trustProxy: 1`, server.ts), so a client cannot choose its own key. The
 * store is in memory, per process, which matches the single-host deployment.
 */
import rateLimit from "@fastify/rate-limit";
import fp from "fastify-plugin";
import { RateLimitedError } from "./problem.js";

export const rateLimitPlugin = fp(
  async (app) => {
    await app.register(rateLimit, {
      global: false,
      keyGenerator: (request) => request.ip,
      errorResponseBuilder: (_request, context) =>
        new RateLimitedError(Math.ceil(context.ttl / 1000)),
    });
  },
  { name: "humanagi-rate-limit" },
);
