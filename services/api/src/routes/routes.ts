/**
 * Route endpoints (F-17a TP §6; plan item 9): routes, their leased drafts,
 * publishing, versions and validity. Tenant admins and site managers edit
 * (`routes.edit`); every role reads (`fleet.view`). Reads that compute a
 * validity answer may store it (VALIDITY_EXEMPT, TP §3); the draft findings may
 * enqueue a tables build (TABLES_ENQUEUE_EXEMPT, as F-16's lookups). Rate limits are the
 * server's defaults, as for the map editor's endpoints.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { Query } from "@humanagi/db";
import type { LiveBus } from "@humanagi/shared/live";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { TABLES_ENQUEUE_EXEMPT, type TablesCache } from "../db/route-tables.js";
import {
  createRoute,
  deleteRoute,
  discardDraft,
  DRAFT_EXEMPT,
  draftFindings,
  getDraft,
  getRoute,
  getVersion,
  listRoutes,
  openDraft,
  publish,
  PUBLISH_EXEMPT,
  renameRoute,
  renewLease,
  saveDraft,
  takeOver,
  VALIDITY_EXEMPT,
} from "../db/routes.js";
import { problem, sendProblem } from "../plugins/problem.js";
import {
  DiscardedSchema,
  FindingsSchema,
  NameBody,
  PublishBody,
  PublishedSchema,
  RouteCreatedSchema,
  RouteDraftSchema,
  RouteFencingBody,
  RouteLeaseSchema,
  RouteListSchema,
  RouteParams,
  RouteSchema,
  RouteTakenOverSchema,
  SavedRouteSchema,
  SaveRouteDraftBody,
  ValidityQuery,
  ValiditySchema,
  VersionParams,
  VersionSchema,
} from "./route-schemas.js";
import { SiteParams } from "./schemas.js";

const view = { name: "fleet.view" as const, level: "site" as const, siteParam: "siteId" };
const edit = { name: "routes.edit" as const, level: "site" as const, siteParam: "siteId" };

export interface RouteRouteOptions {
  bus: LiveBus;
  /** The decoded travel tables shared with the leg lookups (F-16). */
  tables: TablesCache;
  now?: () => Date;
}

function personOf(request: FastifyRequest): string {
  const id = request.principal?.personId;
  if (id === undefined || id === null) throw new Error("route endpoint without a person");
  return id;
}

function tenantOf(request: FastifyRequest): string {
  const id = request.principal?.tenantId;
  if (id === undefined || id === null) throw new Error("route endpoint without a tenant");
  return id;
}

export function routeRoutes({ bus, tables, now = () => new Date() }: RouteRouteOptions) {
  const changed = async (q: Query, tenantId: string, siteId: string, routeId: string) => {
    await bus.publish(
      { v: 1, type: "site.route.changed", tenantId, siteId, routeId, at: now().toISOString() },
      q,
    );
  };

  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();
    const base = "/v1/sites/:siteId/routes";
    const one = `${base}/:routeId`;
    const draftUrl = `${one}/draft`;

    r.get(
      base,
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary:
            "The site's routes, with each latest version's validity on the current map (F-17a)",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          response: { 200: RouteListSchema },
        },
      },
      async (request) => {
        const tenantId = tenantOf(request);
        const items = await request.tenantTx(
          (q) =>
            listRoutes(q, tables, tenantId, request.params.siteId, (f) =>
              request.log.info({ ...f, tenant_id: tenantId }, "route validity computed"),
            ),
          VALIDITY_EXEMPT,
        );
        return { items };
      },
    );

    r.post(
      base,
      {
        config: {
          auth: { authority: "tenant", capability: edit },
          audit: { action: "routes.route.created" },
        },
        schema: {
          summary: "Create a route (F-17a)",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          body: NameBody,
          response: { 201: RouteCreatedSchema },
        },
      },
      async (request, reply) => {
        const { siteId } = request.params;
        const tenantId = tenantOf(request);
        const created = await request.tenantTx(async (q) => {
          const c = await createRoute(q, siteId, personOf(request), request.body.name);
          await changed(q, tenantId, siteId, c.id);
          return c;
        });
        return reply.code(201).send(created);
      },
    );

    r.patch(
      one,
      {
        config: {
          auth: { authority: "tenant", capability: edit },
          audit: { action: "routes.route.renamed" },
        },
        schema: {
          summary: "Rename a route (F-17a)",
          security: [{ consoleSession: [] }],
          params: RouteParams,
          body: NameBody,
          response: { 200: RouteCreatedSchema },
        },
      },
      (request) => {
        const { siteId, routeId } = request.params;
        const tenantId = tenantOf(request);
        return request.tenantTx(async (q) => {
          const renamed = await renameRoute(q, siteId, routeId, request.body.name);
          await changed(q, tenantId, siteId, routeId);
          return renamed;
        });
      },
    );

    r.delete(
      one,
      {
        config: {
          auth: { authority: "tenant", capability: edit },
          audit: { action: "routes.route.deleted" },
        },
        schema: {
          summary: "Delete a route that has no published version (F-17a)",
          security: [{ consoleSession: [] }],
          params: RouteParams,
          response: { 204: { description: "Deleted", type: "null" } },
        },
      },
      async (request, reply) => {
        const { siteId, routeId } = request.params;
        const tenantId = tenantOf(request);
        await request.tenantTx(async (q) => {
          await deleteRoute(q, siteId, routeId);
          await changed(q, tenantId, siteId, routeId);
        });
        return reply.code(204).send(null);
      },
    );

    r.get(
      one,
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A route and its published versions (F-17a)",
          security: [{ consoleSession: [] }],
          params: RouteParams,
          response: { 200: RouteSchema },
        },
      },
      (request) =>
        request.tenantTx((q) => getRoute(q, request.params.siteId, request.params.routeId)),
    );

    r.get(
      `${one}/versions/:number`,
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A route version, with its validity on the site's current map version (F-17a)",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          response: { 200: VersionSchema },
        },
      },
      (request) => {
        const { siteId, routeId, number } = request.params;
        const tenantId = tenantOf(request);
        return request.tenantTx(
          (q) =>
            getVersion(q, tables, tenantId, siteId, routeId, number, null, (f) =>
              request.log.info({ ...f, tenant_id: tenantId }, "route validity computed"),
            ),
          VALIDITY_EXEMPT,
        );
      },
    );

    r.get(
      `${one}/versions/:number/validity`,
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A route version's validity on one map version (F-17a)",
          security: [{ consoleSession: [] }],
          params: VersionParams,
          querystring: ValidityQuery,
          response: { 200: ValiditySchema },
        },
      },
      async (request) => {
        const { siteId, routeId, number } = request.params;
        const tenantId = tenantOf(request);
        const v = await request.tenantTx(
          (q) =>
            getVersion(
              q,
              tables,
              tenantId,
              siteId,
              routeId,
              number,
              request.query.mapVersion,
              (f) => request.log.info({ ...f, tenant_id: tenantId }, "route validity computed"),
            ),
          VALIDITY_EXEMPT,
        );
        return v.validity;
      },
    );

    r.get(
      draftUrl,
      {
        config: { auth: { authority: "tenant", capability: edit }, audit: "none" },
        schema: {
          summary: "A route's draft, its holder and state (F-17a)",
          security: [{ consoleSession: [] }],
          params: RouteParams,
          response: { 200: RouteDraftSchema },
        },
      },
      (request) =>
        request.tenantTx((q) => getDraft(q, request.params.siteId, request.params.routeId)),
    );

    r.post(
      draftUrl,
      {
        config: {
          auth: { authority: "tenant", capability: edit },
          audit: { action: "routes.draft.opened" },
        },
        schema: {
          summary: "Open or reopen a route's draft, and hold it if nobody does (F-17a)",
          security: [{ consoleSession: [] }],
          params: RouteParams,
          response: { 200: RouteDraftSchema, 201: RouteDraftSchema },
        },
      },
      async (request, reply) => {
        const { siteId, routeId } = request.params;
        const tenantId = tenantOf(request);
        // Taking a free lease on an open draft writes no audit row.
        const opened = await request.tenantTx(async (q) => {
          const o = await openDraft(q, siteId, routeId, personOf(request));
          if (o.created) await changed(q, tenantId, siteId, routeId);
          return o;
        }, DRAFT_EXEMPT);
        return reply.code(opened.created ? 201 : 200).send(opened.draft);
      },
    );

    r.put(
      draftUrl,
      {
        config: { auth: { authority: "tenant", capability: edit }, audit: "none" },
        schema: {
          summary: "Save the whole route draft document (revision and fencing number) (F-17a)",
          security: [{ consoleSession: [] }],
          params: RouteParams,
          body: SaveRouteDraftBody,
          response: { 200: SavedRouteSchema },
        },
      },
      (request) => {
        const { siteId, routeId } = request.params;
        return request.tenantTx(
          (q) => saveDraft(q, siteId, routeId, personOf(request), request.body),
          DRAFT_EXEMPT,
        );
      },
    );

    r.post(
      `${draftUrl}/lease`,
      {
        config: { auth: { authority: "tenant", capability: edit }, audit: "none" },
        schema: {
          summary: "Renew the hold on a route draft (F-17a)",
          security: [{ consoleSession: [] }],
          params: RouteParams,
          body: RouteFencingBody,
          response: { 200: RouteLeaseSchema },
        },
      },
      (request) =>
        request.tenantTx(
          (q) => renewLease(q, request.params.routeId, personOf(request), request.body.fencing),
          DRAFT_EXEMPT,
        ),
    );

    r.post(
      `${draftUrl}/takeover`,
      {
        config: {
          auth: { authority: "tenant", capability: edit },
          audit: { action: "routes.draft.taken_over" },
        },
        schema: {
          summary:
            "Take a route draft over: a free one, or (tenant admins) one someone else holds (F-17a)",
          security: [{ consoleSession: [] }],
          params: RouteParams,
          response: { 200: RouteTakenOverSchema },
        },
      },
      (request) => {
        const { siteId, routeId } = request.params;
        const tenantId = tenantOf(request);
        return request.tenantTx(async (q, grants) => {
          const taken = await takeOver(q, siteId, routeId, personOf(request), grants);
          await changed(q, tenantId, siteId, routeId);
          return taken;
        });
      },
    );

    r.delete(
      draftUrl,
      {
        config: {
          auth: { authority: "tenant", capability: edit },
          audit: { action: "routes.draft.discarded" },
        },
        schema: {
          summary:
            "Discard a route draft's changes; a route with no published version is deleted (F-17a)",
          security: [{ consoleSession: [] }],
          params: RouteParams,
          body: RouteFencingBody,
          response: { 200: DiscardedSchema },
        },
      },
      (request) => {
        const { siteId, routeId } = request.params;
        const tenantId = tenantOf(request);
        return request.tenantTx(async (q) => {
          const out = await discardDraft(
            q,
            siteId,
            routeId,
            personOf(request),
            request.body.fencing,
          );
          await changed(q, tenantId, siteId, routeId);
          return out;
        });
      },
    );

    r.get(
      `${draftUrl}/findings`,
      {
        config: { auth: { authority: "tenant", capability: edit }, audit: "none" },
        schema: {
          summary: "Validate a route draft on the site's current map version (F-17a)",
          security: [{ consoleSession: [] }],
          params: RouteParams,
          response: { 200: FindingsSchema },
        },
      },
      async (request, reply) => {
        const { siteId, routeId } = request.params;
        const tenantId = tenantOf(request);
        // A pending answer commits the tables enqueue, so it returns a marker (as F-16's lookups).
        const out = await request.tenantTx(
          (q) => draftFindings(q, tables, tenantId, siteId, routeId),
          TABLES_ENQUEUE_EXEMPT,
        );
        if (out.kind === "pending") {
          reply.header("Retry-After", "5");
          return sendProblem(reply, problem("route-tables-pending", request.id));
        }
        return { mapVersion: out.mapVersion, findings: out.findings };
      },
    );

    r.post(
      `${draftUrl}/publish`,
      {
        config: {
          auth: { authority: "tenant", capability: edit },
          audit: { action: "routes.version.published" },
        },
        schema: {
          summary: "Publish a route draft as a new route version (F-17a)",
          security: [{ consoleSession: [] }],
          params: RouteParams,
          body: PublishBody,
          response: { 201: PublishedSchema },
        },
      },
      async (request, reply) => {
        const { siteId, routeId } = request.params;
        const tenantId = tenantOf(request);
        const started = Date.now();
        const out = await request.tenantTx(async (q) => {
          const p = await publish(q, tables, tenantId, siteId, routeId, personOf(request), {
            fencing: request.body.fencing,
            note: request.body.note ?? null,
          });
          if (p.kind === "published") await changed(q, tenantId, siteId, routeId);
          return p;
        }, PUBLISH_EXEMPT);
        if (out.kind === "pending") {
          reply.header("Retry-After", "5");
          return sendProblem(reply, problem("route-tables-pending", request.id));
        }
        request.log.info(
          {
            event: "route_version_published",
            tenant_id: tenantId,
            site_id: siteId,
            route_id: routeId,
            number: out.number,
            map_version: out.mapVersion,
            stop_count: out.stopCount,
            legs_recomputed: out.legCount,
            duration_ms: Date.now() - started,
          },
          "route version published",
        );
        return reply.code(201).send({
          routeId: out.routeId,
          number: out.number,
          versionId: out.versionId,
          mapVersion: out.mapVersion,
          stopCount: out.stopCount,
          legCount: out.legCount,
        });
      },
    );
  };
}
