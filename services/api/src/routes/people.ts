/**
 * People, grants, suspend and reactivate at tenant level (F-31 Technical Plan
 * §5, §6; design "Route contracts"). Every route here needs an admin-only
 * capability, so the second factor. The last-tenant-admin rule is the
 * database's (deferred trigger), mapped to 409 `last-admin` by the problem
 * handler.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { Type } from "typebox";
import type { Logger } from "@humanagi/shared";
import { runOutsideEffect } from "../audit/outside-effect.js";
import type { Db, Query } from "../db/index.js";
import type { BrokerClient } from "../provision/broker-client.js";
import {
  decodeCursor,
  insertGrant,
  listPeople,
  memberById,
  personById,
  type GrantRow,
  type PersonRow,
} from "../db/tenant-people.js";
import { ProblemError } from "../plugins/problem.js";
import { emailKey } from "../users/invitations.js";
import {
  DEFAULT_LIMIT,
  GrantSchema,
  NoContent,
  PageQuery,
  PersonListSchema,
  PersonSchema,
  SiteIdOrAll,
  TenantRoleSchema,
  Uuid,
} from "./schemas.js";

/** A grant as the routes answer it. */
export interface GrantResponse extends GrantRow {
  readOnly: boolean;
}

export interface PersonResponse {
  membershipId: string;
  personId: string;
  name: string;
  email: string | null;
  status: PersonRow["status"];
  invitedUntil: string | null;
  invitedBy: { personId: string; name: string | null } | null;
  joinedWithCode: boolean;
  grants: GrantResponse[];
}

/** The answer shape of a person; `grants` defaults to the person's own, all editable. */
export function personResponse(row: PersonRow, grants?: GrantResponse[]): PersonResponse {
  return {
    membershipId: row.membershipId,
    personId: row.personId,
    name: row.name,
    email: row.email,
    status: row.status,
    invitedUntil: row.invitedUntil === null ? null : new Date(row.invitedUntil).toISOString(),
    invitedBy: row.invitedBy,
    joinedWithCode: row.joinedWithCode,
    grants: grants ?? row.grants.map((g) => ({ ...g, readOnly: false })),
  };
}

/** A list cursor, or 400 when it cannot be read. */
export function readCursor(cursor: string | undefined) {
  if (cursor === undefined) return undefined;
  const after = decodeCursor(cursor);
  if (after === null) throw new ProblemError("validation", "cursor is not valid");
  return after;
}

const pgCode = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/**
 * Adds a grant to a member (active or invited). 404 when the person is not a
 * member or the site is not the tenant's; audited only when a grant was added.
 */
export async function grantToMember(
  q: Query,
  personId: string,
  role: GrantRow["role"],
  siteId: string | null,
): Promise<{ grant: GrantRow; created: boolean }> {
  const member = await memberById(q, personId);
  if (member === null) throw new ProblemError("not-found");
  let result: { grant: GrantRow; created: boolean };
  try {
    result = await insertGrant(q, personId, role, siteId);
  } catch (err) {
    if (pgCode(err) === "23503") throw new ProblemError("not-found", "site not found");
    throw err;
  }
  if (result.created) {
    q.audit({
      action: "users.role_grant.granted",
      target: { kind: "role_grant", id: result.grant.grantId },
      details: { person_id: personId, role, site_id: siteId },
    });
  }
  return result;
}

/** Deletes a grant; audited. The trigger refuses removing the last admin at commit. */
export async function revokeGrant(q: Query, grant: GrantRow & { personId: string }): Promise<void> {
  await q.query("DELETE FROM app.role_grants WHERE id = $1", [grant.grantId]);
  q.audit({
    action: "users.role_grant.revoked",
    target: { kind: "role_grant", id: grant.grantId },
    details: { person_id: grant.personId, role: grant.role, site_id: grant.siteId },
  });
}

/** The grant with this ID in the current tenant, or 404. */
export async function grantById(
  q: Query,
  grantId: string,
): Promise<GrantRow & { personId: string }> {
  const rows = await q.query<{
    id: string;
    person_id: string;
    role: GrantRow["role"];
    site_id: string | null;
  }>("SELECT id, person_id, role, site_id FROM app.role_grants WHERE id = $1", [grantId]);
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found");
  return { grantId: row.id, personId: row.person_id, role: row.role, siteId: row.site_id };
}

const PersonParams = Type.Object({ personId: Uuid }, { additionalProperties: false });
const GrantParams = Type.Object({ grantId: Uuid }, { additionalProperties: false });
const GrantBody = Type.Object(
  { role: TenantRoleSchema, siteId: SiteIdOrAll },
  { additionalProperties: false },
);

const admin = (name: "users.manage" | "users.grant" | "users.suspend") =>
  ({ authority: "tenant", capability: { name, level: "tenant" }, mfa: true }) as const;

export interface PeopleDeps {
  db: Pick<Db, "tx" | "withEmailLock">;
  broker: BrokerClient;
  logger: Pick<Logger, "error" | "warn">;
}

export function peopleRoutes(deps: PeopleDeps) {
  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    // Cancel and remove (§4): in reverse order. The membership, its grants and
    // the person's sessions in this tenant go first, in the transaction that
    // records the request; then the broker. A broker failure is recorded as
    // `failed` and the removal still answers 204: access is already gone, and
    // the repair step finishes the Keycloak part.
    r.delete(
      "/v1/people/:personId",
      {
        config: {
          auth: {
            authority: "tenant",
            capability: { name: "users.remove", level: "tenant" },
            mfa: true,
          },
          audit: { action: "users.membership.removed" },
        },
        schema: {
          summary: "Remove a member, or cancel an invitation",
          security: [{ consoleSession: [] }],
          params: PersonParams,
          response: { 204: NoContent },
        },
      },
      async (request, reply) => {
        const { personId } = request.params;
        const p = request.principal;
        if (p === null || p.tenantId === null) throw new Error("no tenant session");
        if (personId === p.personId) throw new ProblemError("not-on-self");
        const tenantId = p.tenantId;
        const found = await request.tenantTx(async (q) => {
          const member = await memberById(q, personId);
          if (member === null) throw new ProblemError("not-found");
          const org = await q.query<{ org: string | null }>("SELECT app.tenant_org_id() AS org");
          return { member, orgId: org[0]?.org ?? "" };
        });
        const { member, orgId } = found;
        const result = await deps.db.withEmailLock(emailKey(tenantId, member.email), async () => {
          await runOutsideEffect(
            (fn) =>
              deps.db.tx(
                {
                  tenantId,
                  requestId: request.id,
                  personId: p.personId,
                  actor: { kind: "person" },
                },
                fn,
              ),
            {
              action: "users.membership.removed",
              target: { kind: "membership", id: member.membershipId },
              details: {
                person_id: personId,
                roles: member.grants.map((g) => g.role),
                site_ids: member.grants.map((g) => g.siteId),
              },
            },
            async (q) => {
              const gone = await q.query<{ id: string }>(
                "DELETE FROM app.memberships WHERE id = $1 RETURNING id",
                [member.membershipId],
              );
              if (gone.length === 0) throw new ProblemError("not-found");
              await q.query("SELECT app.session_delete_for_member($1)", [personId]);
              // Live sockets of those sessions close once this commits (F-09).
              q.afterCommit(() => request.server.live.closePerson(tenantId, personId));
            },
            async () => {
              try {
                await deps.broker.leaveOrganization({ tenantId, orgId, subject: member.subject });
                if (member.status === "invited" && member.accountCreated) {
                  await deps.broker.discardInvitee({ tenantId, orgId, subject: member.subject });
                }
                return { done: true };
              } catch (err) {
                deps.logger.warn(
                  { event: "users.remove.keycloak_failed", err },
                  "removal done; the repair step finishes Keycloak",
                );
                return { done: false };
              }
            },
            deps.logger,
            { refused: (r2) => !r2.done },
          );
        });
        if (result === "busy") throw new ProblemError("invitation-in-progress");
        return reply.code(204).send(null);
      },
    );

    r.get(
      "/v1/people",
      {
        config: { auth: admin("users.manage"), audit: "none" },
        schema: {
          summary: "The tenant's people with their status and grants",
          security: [{ consoleSession: [] }],
          querystring: PageQuery,
          response: { 200: PersonListSchema },
        },
      },
      (request) => {
        const after = readCursor(request.query.cursor);
        return request.tenantTx(async (q) => {
          const page = await listPeople(q, {
            limit: request.query.limit ?? DEFAULT_LIMIT,
            ...(after === undefined ? {} : { after }),
          });
          return { items: page.items.map((p) => personResponse(p)), nextCursor: page.nextCursor };
        });
      },
    );

    r.post(
      "/v1/people/:personId/grants",
      {
        config: { auth: admin("users.grant"), audit: { action: "users.role_grant.granted" } },
        schema: {
          summary: "Grant a role, on all sites or one site",
          security: [{ consoleSession: [] }],
          params: PersonParams,
          body: GrantBody,
          response: { 200: GrantSchema, 201: GrantSchema },
        },
      },
      async (request, reply) => {
        const { role, siteId } = request.body;
        if (role === "tenant_admin" && siteId !== null) {
          throw new ProblemError("validation", "a tenant_admin grant applies to all sites");
        }
        const { grant, created } = await request.tenantTx((q) =>
          grantToMember(q, request.params.personId, role, siteId),
        );
        return reply.code(created ? 201 : 200).send({ ...grant, readOnly: false });
      },
    );

    r.delete(
      "/v1/grants/:grantId",
      {
        config: { auth: admin("users.grant"), audit: { action: "users.role_grant.revoked" } },
        schema: {
          summary: "Revoke a grant",
          security: [{ consoleSession: [] }],
          params: GrantParams,
          response: { 204: NoContent },
        },
      },
      async (request, reply) => {
        await request.tenantTx(async (q) =>
          revokeGrant(q, await grantById(q, request.params.grantId)),
        );
        return reply.code(204).send(null);
      },
    );

    for (const [path, from, to, action] of [
      ["suspend", "active", "suspended", "users.membership.suspended"],
      ["reactivate", "suspended", "active", "users.membership.reactivated"],
    ] as const) {
      r.post(
        `/v1/people/:personId/${path}`,
        {
          config: { auth: admin("users.suspend"), audit: { action } },
          schema: {
            summary: path === "suspend" ? "Suspend a member" : "Reactivate a suspended member",
            security: [{ consoleSession: [] }],
            params: PersonParams,
            response: { 200: PersonSchema },
          },
        },
        (request) => {
          const { personId } = request.params;
          if (personId === request.principal?.personId) throw new ProblemError("not-on-self");
          return request.tenantTx(async (q) => {
            const member = await memberById(q, personId);
            if (member === null) throw new ProblemError("not-found");
            if (member.status === "invited") {
              throw new ProblemError(
                "bad-request",
                "An invitation cannot be suspended or reactivated; cancel it instead.",
              );
            }
            if (member.status === from) {
              await q.query("UPDATE app.memberships SET status = $2 WHERE id = $1", [
                member.membershipId,
                to,
              ]);
              if (to === "suspended") {
                await q.query("SELECT app.session_delete_for_member($1)", [personId]);
                // Live sockets of those sessions close once this commits (F-09).
                const tenantId = request.principal?.tenantId;
                if (tenantId)
                  q.afterCommit(() => request.server.live.closePerson(tenantId, personId));
              }
              q.audit({
                action,
                target: { kind: "membership", id: member.membershipId },
                details: { person_id: personId },
              });
            }
            const row = await personById(q, personId);
            if (row === null) throw new ProblemError("not-found");
            return personResponse(row);
          });
        },
      );
    }
  };
}
