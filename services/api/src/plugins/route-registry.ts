/**
 * Every route declares what it writes to the audit log (F-03 for F-05, rule 16).
 * For a state-changing route, startup stops when the declaration is missing,
 * names an action outside the closed list, or is `"none"` without an entry in
 * the reviewed list (F-05, Technical Plan §5). GET routes may declare `"none"`
 * freely: they change nothing.
 */
import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { isAuditAction } from "../audit/actions.js";
import { NO_AUDIT_ROUTES, type NoAuditRoute } from "../audit/no-audit-routes.js";

export type AuditDeclaration = { action: string } | "none";

declare module "fastify" {
  interface FastifyContextConfig {
    audit?: AuditDeclaration;
  }
  interface FastifyInstance {
    routeRegistry: RegisteredRoute[];
  }
}

export interface RegisteredRoute {
  method: string;
  url: string;
  audit: AuditDeclaration | undefined;
}

export interface RouteRegistryOptions {
  /** The reviewed list of state-changing routes that may declare "none" (tests pass their own). */
  noAuditRoutes?: readonly NoAuditRoute[];
}

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const routeRegistryPlugin = fp<RouteRegistryOptions>(
  (app, options) => {
    const allowed = options.noAuditRoutes ?? NO_AUDIT_ROUTES;
    const routes: RegisteredRoute[] = [];
    app.decorate("routeRegistry", routes);
    app.addHook("onRoute", (route) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      const audit = (route.config as { audit?: AuditDeclaration } | undefined)?.audit;
      for (const method of methods) {
        if (STATE_CHANGING.has(method)) {
          if (audit === undefined) {
            throw new Error(`Route ${method} ${route.url} must declare config.audit`);
          }
          if (audit === "none") {
            if (!allowed.some((r) => r.method === method && r.url === route.url)) {
              throw new Error(
                `Route ${method} ${route.url} declares audit "none" but is not in NO_AUDIT_ROUTES`,
              );
            }
          } else if (!isAuditAction(audit.action)) {
            throw new Error(
              `Route ${method} ${route.url} declares an unknown audit action ${audit.action}`,
            );
          }
        }
        routes.push({ method, url: route.url, audit });
      }
    });
  },
  { name: "humanagi-route-registry" },
);

/** Every route registered on `app`, with its audit declaration (the coverage test reads this). */
export function listRoutes(app: FastifyInstance): readonly RegisteredRoute[] {
  return app.routeRegistry;
}
