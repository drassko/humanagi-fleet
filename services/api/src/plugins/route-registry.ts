/**
 * Every route declares what it writes to the audit log (F-03 for F-05, rule 16).
 * A state-changing route without `config.audit` stops the server at startup.
 */
import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";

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

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const routeRegistryPlugin = fp(
  (app) => {
    const routes: RegisteredRoute[] = [];
    app.decorate("routeRegistry", routes);
    app.addHook("onRoute", (route) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      const audit = (route.config as { audit?: AuditDeclaration } | undefined)?.audit;
      for (const method of methods) {
        if (STATE_CHANGING.has(method) && audit === undefined) {
          throw new Error(`Route ${method} ${route.url} must declare config.audit`);
        }
        routes.push({ method, url: route.url, audit });
      }
    });
  },
  { name: "humanagi-route-registry" },
);

/** Every route registered on `app`, with its audit declaration (F-05 reads this). */
export function listRoutes(app: FastifyInstance): readonly RegisteredRoute[] {
  return app.routeRegistry;
}
