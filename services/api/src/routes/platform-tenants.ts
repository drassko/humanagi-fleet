/**
 * The super admin's tenant routes (F-39 Technical Plan §4; design "Route
 * contracts"): list tenants, create a tenant with its first admin, and
 * re-invite the first admin of a tenant still awaiting one.
 *
 * `api` holds no login that can write platform rows, so every route calls the
 * provisioning broker, which runs the provisioning service as
 * `humanagi_provisioner` and writes the platform and tenant audit rows in its
 * own transactions. That is why the two POST routes declare `audit: "none"`.
 *
 * Before the broker call, in this order: the admin email must not hold a
 * platform grant (403 `forbidden`), then one token of the per-person rate
 * limit (429). The broker's refusal codes map to problem types as in §3.
 * Unreachable broker or full lock pool → 503 and timeout → 504 are mapped by the
 * problem handler.
 */
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { Logger } from "@humanagi/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Type } from "typebox";
import type { Db } from "../db/index.js";
import { ProblemError, type ProblemSlug } from "../plugins/problem.js";
import {
  BrokerTimeout,
  ProvisionRefusedError,
  type AdminBody,
  type BrokerClient,
} from "../provision/broker-client.js";
import { refusalMessage, type RefusalCode } from "../provision/refused.js";
import { normalizeDomain } from "../users/domains.js";
import type { InvitationLimit } from "../users/invitation-limit.js";
import { Email, PersonName, Timestamp, Uuid } from "./schemas.js";

export interface PlatformTenantDeps {
  db: Pick<Db, "platformGrantForEmail">;
  broker: BrokerClient;
  /** Shared by the two POST routes: PLATFORM_ACTIONS_PER_HOUR per super admin. */
  limit: InvitationLimit;
  logger: Pick<Logger, "warn">;
}

const Admin = Type.Object(
  { email: Email, firstName: PersonName, lastName: PersonName },
  { additionalProperties: false },
);

export const TenantSummarySchema = Type.Object(
  {
    tenantId: Uuid,
    name: Type.String(),
    // Null when the tenant's Keycloak organization could not be read.
    alias: Type.Union([Type.Null(), Type.String()]),
    status: Type.Union([
      Type.Literal("provisioning"),
      Type.Literal("active"),
      Type.Literal("suspended"),
    ]),
    emailDomains: Type.Array(Type.String()),
    createdAt: Timestamp,
    awaitingFirstAdmin: Type.Boolean(),
  },
  { additionalProperties: false },
);

const TenantListSchema = Type.Object(
  { items: Type.Array(TenantSummarySchema) },
  { additionalProperties: false },
);

const CreateTenantBody = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 200 }),
    alias: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,62}$" }),
    emailDomains: Type.Array(Type.String({ minLength: 1, maxLength: 253 }), {
      minItems: 1,
      maxItems: 20,
    }),
    admin: Admin,
  },
  { additionalProperties: false },
);

const InviteAdminBody = Type.Object(
  {
    admin: Admin,
    // Null first: Fastify's validator coerces types, and would turn null into ""
    // when the string branch is tried first.
    reason: Type.Union([Type.Null(), Type.String({ minLength: 1, maxLength: 500 })]),
  },
  { additionalProperties: false },
);

const TenantParams = Type.Object({ tenantId: Uuid }, { additionalProperties: false });

const issued = {
  link: Type.String(),
  code: Type.Optional(Type.String()),
  invitedUntil: Timestamp,
};
const TenantCreatedSchema = Type.Object(
  { tenantId: Uuid, ...issued },
  { additionalProperties: false },
);
const AdminInvitedSchema = Type.Object(
  { membershipId: Uuid, ...issued },
  { additionalProperties: false },
);

type Route = "create" | "invite";

/**
 * The problem type of each refusal code (§3). `in-progress` differs per route.
 * The codes the route's schema answers first, and those only the command line
 * reaches, are a fault if the broker sends them: null answers 500.
 */
const REFUSAL_PROBLEM: Record<RefusalCode, ProblemSlug | Record<Route, ProblemSlug> | null> = {
  "alias-taken": "alias-taken",
  "name-taken": "name-taken",
  "tenant-exists": "tenant-exists",
  "domains-differ": "domains-differ",
  "domain-taken": "domain-taken",
  "email-domain-not-allowed": "email-domain-not-allowed",
  "pending-elsewhere": "pending-elsewhere",
  "tenant-has-admins": "tenant-has-admins",
  "tenant-not-active": "tenant-not-active",
  "tenant-not-found": "not-found",
  "in-progress": { create: "provisioning-in-progress", invite: "invitation-in-progress" },
  "email-invalid": "validation",
  "alias-invalid": "validation",
  "name-invalid": "validation",
  "domains-required": "validation",
  "account-exists": null,
  "person-not-found": null,
  "person-ambiguous": null,
  // F-11: only the sensor host commands reach these.
  "descriptor-invalid": null,
  "descriptor-conflict": null,
  "descriptor-out-of-order": null,
  "descriptor-needs-major": null,
  "descriptor-id-not-local": null,
  "unknown-type": null,
  "unknown-robot-model": null,
  "unit-exists": null,
  "label-taken": null,
  "unit-not-found": null,
  "slot-mismatch": null,
  "unit-in-kit": null,
  "unit-retired": null,
  "unit-held": null,
  "not-assigned": null,
};

/** The problem a refusal answers on `route`. */
export function refusalProblem(code: RefusalCode, route: Route): ProblemSlug | null {
  const mapped = REFUSAL_PROBLEM[code];
  return mapped === null || typeof mapped === "string" ? mapped : mapped[route];
}

const lower = (email: string) => email.trim().toLowerCase();

/** The normal form of each domain; a failure or a duplicate answers 400 `validation`. */
function normalizeDomains(input: readonly string[]): string[] {
  const out: string[] = [];
  for (const [i, entry] of input.entries()) {
    const d = normalizeDomain(entry);
    if (d === null) {
      throw new ProblemError("validation", `emailDomains/${i} is not a valid domain name.`);
    }
    if (out.includes(d)) throw new ProblemError("validation", `emailDomains/${i} is a duplicate.`);
    out.push(d);
  }
  return out;
}

export function platformTenantRoutes(deps: PlatformTenantDeps) {
  const { db, broker, limit } = deps;

  const personId = (request: FastifyRequest): string => {
    const p = request.principal;
    if (p === null || p.authority !== "platform") throw new Error("no platform session");
    return p.personId;
  };

  /**
   * Runs a broker call, turning a refusal into its problem and logging a
   * timeout. The list never refuses; a refusal there answers 500.
   */
  async function call<T>(
    request: FastifyRequest,
    route: Route | "list",
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ProvisionRefusedError) {
        const slug = route === "list" ? null : refusalProblem(err.code, route);
        if (slug === null) throw err;
        throw new ProblemError(slug, refusalMessage(err.code));
      }
      if (err instanceof BrokerTimeout) {
        deps.logger.warn(
          { request_id: request.id, event: "platform.tenant.timeout", route },
          "provisioning timed out; the broker may still finish",
        );
      }
      throw err;
    }
  }

  /** The checks before a broker call: no platform grant on the email, then a rate token. */
  async function admit(request: FastifyRequest, admin: AdminBody): Promise<AdminBody> {
    const email = lower(admin.email);
    if (await db.platformGrantForEmail(email)) {
      throw new ProblemError("forbidden", "This person cannot be invited.");
    }
    limit.take(personId(request));
    return { ...admin, email };
  }

  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();
    const auth = { authority: "platform", mfa: true } as const;

    r.get(
      "/v1/platform/tenants",
      {
        config: { auth, audit: "none" },
        schema: {
          summary: "List every tenant",
          security: [{ consoleSession: [] }],
          response: { 200: TenantListSchema },
        },
      },
      async (request) => {
        const items = await call(request, "list", () => broker.listTenants(request.id));
        return { items: [...items].sort((a, b) => a.name.localeCompare(b.name)) };
      },
    );

    r.post(
      "/v1/platform/tenants",
      {
        config: { auth, audit: "none" },
        schema: {
          summary: "Create a tenant and invite its first tenant admin",
          security: [{ consoleSession: [] }],
          body: CreateTenantBody,
          response: { 201: TenantCreatedSchema },
        },
      },
      async (request, reply) => {
        const emailDomains = normalizeDomains(request.body.emailDomains);
        const admin = await admit(request, request.body.admin);
        const out = await call(request, "create", () =>
          broker.createTenant(request.id, {
            actorId: personId(request),
            name: request.body.name,
            alias: request.body.alias,
            emailDomains,
            admin,
          }),
        );
        if (out.code !== null) reply.header("cache-control", "no-store");
        return reply.code(201).send({
          tenantId: out.tenantId,
          link: out.link,
          ...(out.code === null ? {} : { code: out.code }),
          invitedUntil: out.invitedUntil,
        });
      },
    );

    r.post(
      "/v1/platform/tenants/:tenantId/admins",
      {
        config: { auth, audit: "none" },
        schema: {
          summary: "Re-invite the first tenant admin of a tenant awaiting one",
          security: [{ consoleSession: [] }],
          params: TenantParams,
          body: InviteAdminBody,
          response: { 201: AdminInvitedSchema },
        },
      },
      async (request, reply) => {
        const admin = await admit(request, request.body.admin);
        const out = await call(request, "invite", () =>
          broker.inviteTenantAdmin(request.id, {
            actorId: personId(request),
            tenantId: request.params.tenantId,
            reason: request.body.reason,
            admin,
          }),
        );
        if (out.code !== null) reply.header("cache-control", "no-store");
        return reply.code(201).send({
          membershipId: out.membershipId,
          link: out.link,
          ...(out.code === null ? {} : { code: out.code }),
          invitedUntil: out.invitedUntil,
        });
      },
    );
  };
}
