/**
 * People and basic grants at one site (F-31 Technical Plan §1, §5, §6). A site
 * manager acts here on the sites they manage, for operator, analyst and viewer
 * only, and only on one named site; tenant admins may use these routes too.
 * All-sites grants are shown read-only and changed only at tenant level.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { canRevokeAtSite, visibleGrants } from "@humanagi/shared/access";
import type { FastifyInstance } from "fastify";
import { Type } from "typebox";
import { listPeople } from "../db/tenant-people.js";
import { ProblemError } from "../plugins/problem.js";
import { grantById, grantToMember, personResponse, readCursor, revokeGrant } from "./people.js";
import {
  BasicRoleSchema,
  DEFAULT_LIMIT,
  GrantSchema,
  NoContent,
  PageQuery,
  PersonListSchema,
  SiteParams,
  Uuid,
} from "./schemas.js";

const site = (name: "users.grant_basic") =>
  ({ authority: "tenant", capability: { name, level: "site", siteParam: "siteId" } }) as const;

const SitePersonParams = Type.Object(
  { siteId: Uuid, personId: Uuid },
  { additionalProperties: false },
);
const SiteGrantParams = Type.Object(
  { siteId: Uuid, grantId: Uuid },
  { additionalProperties: false },
);
const BasicGrantBody = Type.Object({ role: BasicRoleSchema }, { additionalProperties: false });

export function sitePeopleRoutes() {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.get(
      "/v1/sites/:siteId/people",
      {
        config: { auth: site("users.grant_basic"), audit: "none" },
        schema: {
          summary: "People with a grant on this site or on all sites",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          querystring: PageQuery,
          response: { 200: PersonListSchema },
        },
      },
      (request) => {
        const { siteId } = request.params;
        const after = readCursor(request.query.cursor);
        return request.tenantTx(async (q) => {
          const page = await listPeople(q, {
            siteId,
            limit: request.query.limit ?? DEFAULT_LIMIT,
            ...(after === undefined ? {} : { after }),
          });
          return {
            items: page.items.map((p) => personResponse(p, visibleGrants(siteId, p.grants))),
            nextCursor: page.nextCursor,
          };
        });
      },
    );

    r.post(
      "/v1/sites/:siteId/people/:personId/grants",
      {
        config: { auth: site("users.grant_basic"), audit: { action: "users.role_grant.granted" } },
        schema: {
          summary: "Grant operator, analyst or viewer on this site to a member",
          security: [{ consoleSession: [] }],
          params: SitePersonParams,
          body: BasicGrantBody,
          response: { 200: GrantSchema, 201: GrantSchema },
        },
      },
      async (request, reply) => {
        const { siteId, personId } = request.params;
        // The capability check passed for this site; the schema allows basic roles only.
        const { grant, created } = await request.tenantTx((q) =>
          grantToMember(q, personId, request.body.role, siteId),
        );
        return reply.code(created ? 201 : 200).send({ ...grant, readOnly: false });
      },
    );

    r.delete(
      "/v1/sites/:siteId/grants/:grantId",
      {
        config: { auth: site("users.grant_basic"), audit: { action: "users.role_grant.revoked" } },
        schema: {
          summary: "Revoke a basic grant on this site",
          security: [{ consoleSession: [] }],
          params: SiteGrantParams,
          response: { 204: NoContent },
        },
      },
      async (request, reply) => {
        const { siteId, grantId } = request.params;
        await request.tenantTx(async (q, grants) => {
          const grant = await grantById(q, grantId);
          // All-sites grants and other sites' grants change only at tenant level.
          if (!canRevokeAtSite(grants, grant, siteId)) throw new ProblemError("forbidden");
          await revokeGrant(q, grant);
        });
        return reply.code(204).send(null);
      },
    );
  };
}
