/**
 * Sites (F-31 Technical Plan §6, design "Route contracts"): list, create,
 * edit and delete. Create and delete are tenant-level and admin-only (second
 * factor); edit is site-level, so a site manager edits their own sites. The
 * database refuses deleting a site any grant points at (RESTRICT key, 23503).
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { Grant } from "@humanagi/shared/access";
import type { FastifyInstance } from "fastify";
import type { Query } from "../db/index.js";
import { ProblemError } from "../plugins/problem.js";
import {
  CreateSiteBody,
  DEFAULT_LIMIT,
  NoContent,
  PageQuery,
  SiteListSchema,
  SiteParams,
  SiteSchema,
  UpdateSiteBody,
} from "./schemas.js";

interface SiteRow {
  id: string;
  name: string;
  timezone: string;
  address: string | null;
  updated_at: Date;
}

export interface Site {
  id: string;
  name: string;
  timezone: string;
  address: string | null;
  updatedAt: string;
}

const toSite = (r: SiteRow): Site => ({
  id: r.id,
  name: r.name,
  timezone: r.timezone,
  address: r.address,
  updatedAt: r.updated_at.toISOString(),
});

const TIMEZONES = new Set(Intl.supportedValuesOf("timeZone"));
// Intl lists canonical zones; UTC is valid everywhere but listed only by some runtimes.
TIMEZONES.add("UTC");

export function isIanaTimezone(tz: string): boolean {
  return TIMEZONES.has(tz);
}

function checkTimezone(tz: string | undefined): void {
  if (tz !== undefined && !isIanaTimezone(tz)) {
    throw new ProblemError("validation", "timezone is not an IANA time zone");
  }
}

/** Opaque site cursor: base64url of the last row's name and ID. */
function encodeCursor(name: string, id: string): string {
  return Buffer.from(JSON.stringify([name, id])).toString("base64url");
}

function decodeCursor(cursor: string): [string, string] {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      typeof value[1] === "string" &&
      /^[0-9a-f-]{36}$/i.test(value[1])
    ) {
      return [value[0], value[1]];
    }
  } catch {
    // Answered below.
  }
  throw new ProblemError("validation", "cursor is not valid");
}

const pgCode = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/** The sites a person may see: all for any all-sites grant, otherwise those of their grants. */
function visibleSiteIds(grants: readonly Grant[]): string[] | null {
  if (grants.some((g) => g.siteId === null)) return null;
  return [...new Set(grants.flatMap((g) => (g.siteId === null ? [] : [g.siteId])))];
}

async function listSites(
  q: Query,
  grants: readonly Grant[],
  cursor: string | undefined,
  limit: number,
) {
  const after = cursor === undefined ? null : decodeCursor(cursor);
  const ids = visibleSiteIds(grants);
  const rows = await q.query<SiteRow>(
    `SELECT id, name, timezone, address, updated_at FROM app.sites
     WHERE ($1::uuid[] IS NULL OR id = ANY ($1::uuid[]))
       AND ($2::text IS NULL OR (name, id) > ($2::text, $3::uuid))
     ORDER BY name, id
     LIMIT $4`,
    [ids, after?.[0] ?? null, after?.[1] ?? null, limit + 1],
  );
  const items = rows.slice(0, limit).map(toSite);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > limit && last !== undefined ? encodeCursor(last.name, last.id) : null,
  };
}

export function siteRoutes() {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.get(
      "/v1/sites",
      {
        config: { auth: { authority: "tenant" }, audit: "none" },
        schema: {
          summary: "The sites the signed-in person may see",
          security: [{ consoleSession: [] }],
          querystring: PageQuery,
          response: { 200: SiteListSchema },
        },
      },
      (request) =>
        request.tenantTx((q, grants) =>
          listSites(q, grants, request.query.cursor, request.query.limit ?? DEFAULT_LIMIT),
        ),
    );

    r.post(
      "/v1/sites",
      {
        config: {
          auth: {
            authority: "tenant",
            capability: { name: "sites.create", level: "tenant" },
            mfa: true,
          },
          audit: { action: "sites.site.created" },
        },
        schema: {
          summary: "Create a site",
          security: [{ consoleSession: [] }],
          body: CreateSiteBody,
          response: { 201: SiteSchema },
        },
      },
      async (request, reply) => {
        const { name, timezone, address } = request.body;
        checkTimezone(timezone);
        try {
          const site = await request.tenantTx(async (q) => {
            const rows = await q.query<SiteRow>(
              `INSERT INTO app.sites (tenant_id, name, timezone, address)
               VALUES (app.current_tenant(), $1, $2, $3)
               RETURNING id, name, timezone, address, updated_at`,
              [name, timezone, address ?? null],
            );
            const row = rows[0];
            if (row === undefined) throw new Error("site insert returned no row");
            q.audit({
              action: "sites.site.created",
              target: { kind: "site", id: row.id },
              details: { site_id: row.id },
            });
            return toSite(row);
          });
          return await reply.code(201).send(site);
        } catch (err) {
          if (pgCode(err) === "23505") throw new ProblemError("name-taken");
          throw err;
        }
      },
    );

    r.patch(
      "/v1/sites/:siteId",
      {
        config: {
          auth: {
            authority: "tenant",
            capability: { name: "sites.edit", level: "site", siteParam: "siteId" },
          },
          audit: { action: "sites.site.updated" },
        },
        schema: {
          summary: "Edit a site",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          body: UpdateSiteBody,
          response: { 200: SiteSchema },
        },
      },
      async (request) => {
        const { siteId } = request.params;
        const body = request.body;
        checkTimezone(body.timezone);
        try {
          return await request.tenantTx(async (q) => {
            const rows = await q.query<SiteRow>(
              `UPDATE app.sites SET
                 name = coalesce($2, name),
                 timezone = coalesce($3, timezone),
                 address = CASE WHEN $4::boolean THEN $5 ELSE address END
               WHERE id = $1
               RETURNING id, name, timezone, address, updated_at`,
              [
                siteId,
                body.name ?? null,
                body.timezone ?? null,
                body.address !== undefined,
                body.address ?? null,
              ],
            );
            const row = rows[0];
            if (row === undefined) throw new ProblemError("not-found");
            q.audit({
              action: "sites.site.updated",
              target: { kind: "site", id: siteId },
              details: { site_id: siteId },
            });
            return toSite(row);
          });
        } catch (err) {
          if (pgCode(err) === "23505") throw new ProblemError("name-taken");
          throw err;
        }
      },
    );

    r.delete(
      "/v1/sites/:siteId",
      {
        config: {
          auth: {
            authority: "tenant",
            capability: { name: "sites.delete", level: "tenant" },
            mfa: true,
          },
          audit: { action: "sites.site.deleted" },
        },
        schema: {
          summary: "Delete a site no grant points at",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          response: { 204: NoContent },
        },
      },
      async (request, reply) => {
        const { siteId } = request.params;
        try {
          await request.tenantTx(async (q) => {
            const rows = await q.query<{ id: string }>(
              "DELETE FROM app.sites WHERE id = $1 RETURNING id",
              [siteId],
            );
            if (rows.length === 0) throw new ProblemError("not-found");
            q.audit({
              action: "sites.site.deleted",
              target: { kind: "site", id: siteId },
              details: { site_id: siteId },
            });
          });
        } catch (err) {
          if (pgCode(err) === "23503") throw new ProblemError("site-in-use");
          throw err;
        }
        return reply.code(204).send(null);
      },
    );
  };
}
