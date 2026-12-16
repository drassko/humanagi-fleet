/**
 * Invitations (F-31 Technical Plan §4; design "Route contracts").
 *
 * An invitation runs under the email lock, tried and never waited for, in this order:
 * 1. a tenant transaction (`request.tenantTx`): delegation, the outstanding cap,
 *    and the email's state in this tenant. An active member, a suspended one or
 *    an invitation already pending answers here, with no `requested` row.
 * 2. `runOutsideEffect`: the `requested` row, the broker call, then the outcome
 *    transaction, which also writes the person, the `invited` membership and
 *    its grants (`complete`). A broker refusal is recorded as `failed`.
 *
 * Invite again and reissue renew an `invited` membership. A code is set only on
 * an unused account owned by this tenant. For a used account the answer says
 * `codeWithheld: "used"`. An existing account invited by a tenant admin never
 * gets a code.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { withExactRedaction, type Logger } from "@humanagi/shared";
import { canReissueAtSite, type Grant, type TenantRole } from "@humanagi/shared/access";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Type } from "typebox";
import { runOutsideEffect } from "../audit/outside-effect.js";
import type { Db, Query } from "../db/index.js";
import {
  insertGrant,
  insertInvitedMembership,
  membershipById,
  membershipForUpdate,
  memberByEmail,
  replacePendingGrants,
  type MemberRow,
} from "../db/tenant-people.js";
import { ProblemError } from "../plugins/problem.js";
import { BrokerUnavailable, type BrokerClient } from "../provision/broker-client.js";
import { domainAllowed } from "../users/domains.js";
import type { InvitationLimit } from "../users/invitation-limit.js";
import {
  BasicRoleSchema,
  Email,
  GrantSchema,
  PersonName,
  SiteIdOrAll,
  SiteParams,
  TenantRoleSchema,
  Timestamp,
  Uuid,
} from "./schemas.js";
import { emailKey, INVITATION_DAYS } from "../users/invitations.js";

export { INVITATION_DAYS } from "../users/invitations.js";

export interface InvitationDeps {
  db: Pick<Db, "tx" | "withEmailLock" | "platformGrantForEmail" | "upsertPerson">;
  broker: BrokerClient;
  limit: InvitationLimit;
  maxOutstanding: number;
  publicOrigin: string;
  now: () => Date;
  logger: Pick<Logger, "debug" | "info" | "warn" | "error">;
}

/**
 * The invitation routes' logger (F-31 §4, rule 15): `code` is redacted by exact
 * key, so a one-time code can never reach a log line from these routes.
 */
export function invitationLog(logger: Pick<Logger, "debug" | "info" | "warn" | "error">) {
  return withExactRedaction(logger, ["code"]);
}

/** A broker that is not configured: every call answers 503 (servers built without one). */
export const NO_BROKER: BrokerClient = new Proxy({} as BrokerClient, {
  get: () => () => Promise.reject(new BrokerUnavailable("no provisioning broker configured")),
});

const GrantInput = Type.Object(
  { role: TenantRoleSchema, siteId: SiteIdOrAll },
  { additionalProperties: false },
);
const TenantInviteBody = Type.Object(
  {
    invitationId: Uuid,
    email: Email,
    firstName: PersonName,
    lastName: PersonName,
    grants: Type.Array(GrantInput, { minItems: 1, maxItems: 20 }),
  },
  { additionalProperties: false },
);
const SiteInviteBody = Type.Object(
  {
    invitationId: Uuid,
    email: Email,
    firstName: PersonName,
    lastName: PersonName,
    roles: Type.Array(BasicRoleSchema, { minItems: 1, maxItems: 3, uniqueItems: true }),
  },
  { additionalProperties: false },
);
const TenantReissueBody = Type.Object(
  {
    invitationId: Uuid,
    grants: Type.Optional(Type.Array(GrantInput, { minItems: 1, maxItems: 20 })),
  },
  { additionalProperties: false },
);
const SiteReissueBody = Type.Object(
  {
    invitationId: Uuid,
    roles: Type.Optional(
      Type.Array(BasicRoleSchema, { minItems: 1, maxItems: 3, uniqueItems: true }),
    ),
  },
  { additionalProperties: false },
);
const MembershipParams = Type.Object({ membershipId: Uuid }, { additionalProperties: false });
const SiteMembershipParams = Type.Object(
  { siteId: Uuid, membershipId: Uuid },
  { additionalProperties: false },
);

export const InvitationSchema = Type.Object(
  {
    membershipId: Uuid,
    invitedUntil: Timestamp,
    link: Type.String(),
    code: Type.Optional(Type.String()),
    codeWithheld: Type.Optional(Type.Literal("used")),
  },
  { additionalProperties: false },
);
const MemberGrantedSchema = Type.Object(
  { personId: Uuid, grants: Type.Array(GrantSchema) },
  { additionalProperties: false },
);

export interface Invitation {
  membershipId: string;
  invitedUntil: string;
  link: string;
  code?: string;
  codeWithheld?: "used";
}

interface WantedGrant {
  role: TenantRole;
  siteId: string | null;
}

/** What step 1 decided. */
type Step1 =
  | {
      kind: "granted";
      personId: string;
      grants: { grantId: string; role: TenantRole; siteId: string | null }[];
    }
  | { kind: "new"; allowNew: boolean; orgId: string }
  | { kind: "reissue"; member: MemberRow; orgId: string; callerGrants: readonly Grant[] };

const lower = (email: string) => email.trim().toLowerCase();

/** The plan's audit details for an invitation. */
const details = (invitationId: string, grants: readonly WantedGrant[]) => ({
  invitation_id: invitationId,
  roles: grants.map((g) => g.role),
  site_ids: grants.map((g) => g.siteId),
});

async function tenantOrgId(q: Query): Promise<string> {
  const rows = await q.query<{ org: string | null }>("SELECT app.tenant_org_id() AS org");
  const org = rows[0]?.org;
  if (org === undefined || org === null) throw new Error("tenant has no organization");
  return org;
}

export function invitationRoutes(options: InvitationDeps) {
  const deps = { ...options, logger: invitationLog(options.logger) };
  const { db, broker } = deps;

  const link = (request: FastifyRequest, email: string, grants: readonly WantedGrant[]) => {
    const params = new URLSearchParams({
      intent: "tenant",
      org: request.principal?.orgAlias ?? "",
      login_hint: email,
    });
    if (grants.some((g) => g.role === "tenant_admin")) params.set("step_up", "1");
    return `${deps.publicOrigin}/v1/auth/login?${params.toString()}`;
  };

  const personTx =
    (request: FastifyRequest) =>
    <T>(fn: (q: Query) => Promise<T>): Promise<T> => {
      const p = request.principal;
      if (p === null || p.tenantId === null) throw new Error("no tenant session");
      return db.tx(
        {
          tenantId: p.tenantId,
          requestId: request.id,
          personId: p.personId,
          actor: { kind: "person" },
        },
        fn,
      );
    };

  /** Adds the grants and their audit rows; answers the grants. */
  async function addGrants(q: Query, personId: string, grants: readonly WantedGrant[]) {
    const out = [];
    for (const g of grants) {
      const { grant, created } = await insertGrant(q, personId, g.role, g.siteId);
      if (created) {
        q.audit({
          action: "users.role_grant.granted",
          target: { kind: "role_grant", id: grant.grantId },
          details: { person_id: personId, role: g.role, site_id: g.siteId },
        });
      }
      out.push(grant);
    }
    return out;
  }

  /** Invite again or reissue: renews an `invited` membership (§4). */
  async function reissue(
    request: FastifyRequest,
    member: MemberRow,
    orgId: string,
    invitationId: string,
    grants: readonly WantedGrant[] | undefined,
  ): Promise<Invitation> {
    const p = request.principal;
    if (p === null || p.tenantId === null) throw new Error("no tenant session");
    const tenantId = p.tenantId;
    const finalGrants: readonly WantedGrant[] =
      grants ?? member.grants.map((g) => ({ role: g.role, siteId: g.siteId }));
    const admin = finalGrants.some((g) => g.role === "tenant_admin");
    const invitedUntil = new Date(deps.now().getTime() + INVITATION_DAYS * 86_400_000);
    const outcome = await runOutsideEffect(
      personTx(request),
      {
        action: "users.invitation.reissued",
        target: { kind: "membership", id: member.membershipId },
        details: details(invitationId, finalGrants),
      },
      () => Promise.resolve(),
      async () =>
        member.accountCreated
          ? broker.reissueCode({ tenantId, orgId, subject: member.subject, admin, discard: false })
          : ({ kind: "existing" } as const),
      deps.logger,
      {
        refused: (r) => r.kind === "not-owned",
        complete: async (q) => {
          const locked = await membershipForUpdate(q, member.membershipId);
          if (locked?.status !== "invited") throw new ProblemError("not-found");
          await q.query(
            `UPDATE app.memberships
             SET invitation_id = $2, invited_until = $3, invited_by = $4, code_voided_at = NULL
             WHERE id = $1`,
            [member.membershipId, invitationId, invitedUntil, p.personId],
          );
          if (grants !== undefined) {
            await replacePendingGrants(q, member.personId, []);
            await addGrants(q, member.personId, grants);
          }
        },
      },
    );
    if (outcome.kind === "not-owned") throw new ProblemError("pending-elsewhere");
    return {
      membershipId: member.membershipId,
      invitedUntil: invitedUntil.toISOString(),
      link: link(request, member.email ?? "", finalGrants),
      ...(outcome.kind === "code" && outcome.code !== null ? { code: outcome.code } : {}),
      ...(outcome.kind === "used" ? { codeWithheld: "used" as const } : {}),
    };
  }

  /** The shared invitation flow of both routes (§4). */
  async function invite(
    request: FastifyRequest,
    route: "tenant" | "site",
    body: { invitationId: string; email: string; firstName: string; lastName: string },
    grants: readonly WantedGrant[],
  ): Promise<
    | { status: 200; granted: Extract<Step1, { kind: "granted" }> }
    | { status: 201; invitation: Invitation }
  > {
    if (grants.some((g) => g.role === "tenant_admin" && g.siteId !== null)) {
      throw new ProblemError("validation", "a tenant_admin grant applies to all sites");
    }
    const p = request.principal;
    if (p === null || p.tenantId === null) throw new Error("no tenant session");
    const tenantId = p.tenantId;
    const email = lower(body.email);
    deps.limit.take(p.personId);

    const result = await db.withEmailLock(emailKey(tenantId, email), async () => {
      if (await db.platformGrantForEmail(email)) {
        throw new ProblemError("forbidden", "This person cannot be invited.");
      }
      const step1 = await request.tenantTx(async (q, callerGrants): Promise<Step1> => {
        const member = await memberByEmail(q, email);
        if (member?.status === "active") {
          if (route === "tenant") throw new ProblemError("already-member");
          return {
            kind: "granted",
            personId: member.personId,
            grants: await addGrants(q, member.personId, grants),
          };
        }
        if (member?.status === "suspended") throw new ProblemError("member-suspended");
        const orgId = await tenantOrgId(q);
        if (member?.status === "invited") return { kind: "reissue", member, orgId, callerGrants };
        const pending = await q.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM app.memberships WHERE status = 'invited' AND invited_until > $1",
          [deps.now()],
        );
        if ((pending[0]?.n ?? 0) >= deps.maxOutstanding) throw new ProblemError("invitation-limit");
        const domains =
          (await q.query<{ d: string[] }>("SELECT app.tenant_email_domains() AS d"))[0]?.d ?? [];
        const allowNew = domainAllowed(email, domains);
        if (!allowNew && route === "site") throw new ProblemError("email-domain-not-allowed");
        return { kind: "new", allowNew, orgId };
      });

      if (step1.kind === "granted") return { status: 200 as const, granted: step1 };
      if (step1.kind === "reissue") {
        // Invite again; a retry after a lost answer keeps the invitation ID.
        if (route === "site" && !canReissueAtSite(step1.callerGrants, step1.member.grants)) {
          throw new ProblemError("forbidden");
        }
        const invitation = await reissue(
          request,
          step1.member,
          step1.orgId,
          body.invitationId,
          grants,
        );
        return { status: 201 as const, invitation };
      }

      const admin = grants.some((g) => g.role === "tenant_admin");
      const invitedUntil = new Date(deps.now().getTime() + INVITATION_DAYS * 86_400_000);
      let membershipId = "";
      const outcome = await runOutsideEffect(
        personTx(request),
        {
          action: "users.invitation.created",
          target: { kind: "membership" },
          details: details(body.invitationId, grants),
        },
        () => Promise.resolve(),
        () =>
          broker.ensureInvitee({
            tenantId,
            orgId: step1.orgId,
            email,
            firstName: body.firstName,
            lastName: body.lastName,
            admin,
            allowNew: step1.allowNew,
            allowExisting: route === "tenant",
          }),
        deps.logger,
        {
          refused: (r) =>
            r.kind === "not-found" ||
            r.kind === "pending-elsewhere" ||
            (r.kind === "existing" && route === "site"),
          complete: async (q, r) => {
            if (r.kind !== "new" && r.kind !== "existing") return;
            // The person row from the broker's answer, never from the inviter's input.
            const { personId } = await db.upsertPerson(r.subject, r.name, r.email);
            membershipId = await insertInvitedMembership(q, {
              personId,
              invitationId: body.invitationId,
              invitedUntil,
              invitedBy: p.personId,
              accountCreated: r.kind === "new",
            });
            await addGrants(q, personId, grants);
          },
        },
      );
      if (outcome.kind === "not-found") throw new ProblemError("email-domain-not-allowed");
      if (outcome.kind === "pending-elsewhere") {
        throw new ProblemError(
          "pending-elsewhere",
          "This person has a pending invitation from another organization.",
        );
      }
      if (outcome.kind === "existing" && route === "site")
        throw new ProblemError("invite-needs-admin");
      return {
        status: 201 as const,
        invitation: {
          membershipId,
          invitedUntil: invitedUntil.toISOString(),
          link: link(request, email, grants),
          ...(outcome.kind === "new" ? { code: outcome.code } : {}),
        },
      };
    });
    if (result === "busy") throw new ProblemError("invitation-in-progress");
    return result;
  }

  /** The explicit reissue routes: the membership must be `invited`. */
  async function reissueRoute(
    request: FastifyRequest,
    route: "tenant" | "site",
    membershipId: string,
    invitationId: string,
    grants: readonly WantedGrant[] | undefined,
  ): Promise<Invitation> {
    const p = request.principal;
    if (p === null || p.tenantId === null) throw new Error("no tenant session");
    const tenantId = p.tenantId;
    deps.limit.take(p.personId);
    const found = await request.tenantTx(async (q, callerGrants) => {
      const rows = await q.query<{ person_id: string }>(
        "SELECT person_id FROM app.memberships WHERE id = $1",
        [membershipId],
      );
      const personId = rows[0]?.person_id;
      if (personId === undefined) throw new ProblemError("not-found");
      const people = await q.query<{ out_email: string | null }>(
        "SELECT out_email FROM app.tenant_people() WHERE out_person_id = $1",
        [personId],
      );
      return { email: lower(people[0]?.out_email ?? ""), callerGrants };
    });
    const result = await db.withEmailLock(emailKey(tenantId, found.email), async () => {
      const step = await request.tenantTx(async (q) => {
        const member = await membershipById(q, membershipId);
        if (member === null || member.status !== "invited") throw new ProblemError("not-found");
        return { member, orgId: await tenantOrgId(q) };
      });
      if (route === "site" && !canReissueAtSite(found.callerGrants, step.member.grants)) {
        throw new ProblemError("forbidden");
      }
      return reissue(request, step.member, step.orgId, invitationId, grants);
    });
    if (result === "busy") throw new ProblemError("invitation-in-progress");
    return result;
  }

  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();
    const admin = {
      authority: "tenant",
      capability: { name: "users.invite", level: "tenant" },
      mfa: true,
    } as const;
    const site = {
      authority: "tenant",
      capability: { name: "users.invite_basic", level: "site", siteParam: "siteId" },
    } as const;

    r.post(
      "/v1/invitations",
      {
        config: { auth: admin, audit: { action: "users.invitation.created" } },
        schema: {
          summary: "Invite a person with grants",
          security: [{ consoleSession: [] }],
          body: TenantInviteBody,
          response: { 201: InvitationSchema },
        },
      },
      async (request, reply) => {
        const out = await invite(request, "tenant", request.body, request.body.grants);
        if (out.status !== 201) throw new Error("tenant invitation answered a grant");
        return reply.code(201).header("cache-control", "no-store").send(out.invitation);
      },
    );

    r.post(
      "/v1/sites/:siteId/invitations",
      {
        config: { auth: site, audit: { action: "users.invitation.created" } },
        schema: {
          summary: "Invite a person with operator, analyst or viewer on this site",
          security: [{ consoleSession: [] }],
          params: SiteParams,
          body: SiteInviteBody,
          response: { 200: MemberGrantedSchema, 201: InvitationSchema },
        },
      },
      async (request, reply) => {
        const grants = request.body.roles.map((role) => ({ role, siteId: request.params.siteId }));
        const out = await invite(request, "site", request.body, grants);
        if (out.status === 200) {
          return reply.code(200).send({
            personId: out.granted.personId,
            grants: out.granted.grants.map((g) => ({ ...g, readOnly: false })),
          });
        }
        return reply.code(201).header("cache-control", "no-store").send(out.invitation);
      },
    );

    r.post(
      "/v1/invitations/:membershipId/reissue",
      {
        config: { auth: admin, audit: { action: "users.invitation.reissued" } },
        schema: {
          summary: "Reissue an invitation",
          security: [{ consoleSession: [] }],
          params: MembershipParams,
          body: TenantReissueBody,
          response: { 200: InvitationSchema },
        },
      },
      async (request, reply) => {
        const { grants } = request.body;
        if (grants?.some((g) => g.role === "tenant_admin" && g.siteId !== null)) {
          throw new ProblemError("validation", "a tenant_admin grant applies to all sites");
        }
        const out = await reissueRoute(
          request,
          "tenant",
          request.params.membershipId,
          request.body.invitationId,
          grants,
        );
        return reply.code(200).header("cache-control", "no-store").send(out);
      },
    );

    r.post(
      "/v1/sites/:siteId/invitations/:membershipId/reissue",
      {
        config: { auth: site, audit: { action: "users.invitation.reissued" } },
        schema: {
          summary: "Reissue an invitation for basic roles on this site",
          security: [{ consoleSession: [] }],
          params: SiteMembershipParams,
          body: SiteReissueBody,
          response: { 200: InvitationSchema },
        },
      },
      async (request, reply) => {
        const grants = request.body.roles?.map((role) => ({ role, siteId: request.params.siteId }));
        const out = await reissueRoute(
          request,
          "site",
          request.params.membershipId,
          request.body.invitationId,
          grants,
        );
        return reply.code(200).header("cache-control", "no-store").send(out);
      },
    );
  };
}
