// The coverage test's drivers (F-05, Technical Plan §5): one per state-changing
// route. Each later item that adds a route adds its driver here; a route
// without one fails the coverage test. Writers outside routes need no driver:
// the commit check in db.tx covers them.
import type { FastifyInstance, InjectOptions } from "fastify";

// Routes that need a session get one from test/support/sessions.ts
// (`sessionCookie`), from real Keycloak tokens (F-04, plan item 27).
export interface DriverHarness {
  /** A server built with a real Db, logged in as humanagi_api. */
  app: FastifyInstance;
  /** A seeded tenant. */
  tenantId: string;
  /** Sends a request with the given X-Request-Id, which the test then looks up. */
  inject(options: InjectOptions, requestId: string): Promise<{ statusCode: number }>;
}

/** Keyed "METHOD url"; each driver makes one successful request and returns its request ID. */
export const ROUTE_DRIVERS: Record<string, (h: DriverHarness) => Promise<{ requestId: string }>> =
  {};
