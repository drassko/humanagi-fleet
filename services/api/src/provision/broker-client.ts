/**
 * How `api` reaches the provisioning broker (F-31 Technical Plan §3): one
 * interface, two implementations. `createBrokerClient` calls the broker
 * container over HTTPS with mutual TLS 1.3 (ADR-0030); `inProcessBroker` runs
 * the invitee module directly (integration tests, which cannot present `api`'s
 * client certificate). Routes and the repair step depend on the interface only.
 *
 * F-39 adds three platform verbs (Technical Plan §3): the tenant list, tenant
 * creation and the first admin's re-invite. They run the provisioning service
 * in the broker, which holds the database login `api` does not have.
 */
import { Agent, fetch as undiciFetch } from "undici";
import type { KeycloakAdmin } from "../keycloak/admin-client.js";
import { isRefusalCode, ProvisionRefused, type RefusalCode } from "./refused.js";
import type { Provisioning } from "./service.js";
import {
  createInvitees,
  InviteeRefused,
  type DiscardResult,
  type EnsureArgs,
  type EnsureResult,
  type OrgMember,
  type ReissueResult,
  type TaggedAccount,
} from "./invitee.js";

export interface BrokerClient {
  ensureInvitee(a: EnsureArgs): Promise<EnsureResult>;
  reissueCode(a: {
    tenantId: string;
    orgId: string;
    subject: string;
    admin: boolean;
    discard: boolean;
  }): Promise<ReissueResult>;
  leaveOrganization(a: { tenantId: string; orgId: string; subject: string }): Promise<void>;
  discardInvitee(a: { tenantId: string; orgId: string; subject: string }): Promise<DiscardResult>;
  taggedAccounts(a: { tenantId: string; orgId: string }): Promise<TaggedAccount[]>;
  orgMembers(a: { tenantId: string; orgId: string }): Promise<OrgMember[]>;
  /** F-39: every tenant. */
  listTenants(requestId: string): Promise<BrokerTenant[]>;
  /** F-39: a tenant and its first admin's invitation, as the super admin `actorId`. */
  createTenant(requestId: string, body: CreateTenantBody): Promise<TenantCreated>;
  /** F-39: re-invites the first admin of a tenant awaiting one, as the super admin `actorId`. */
  inviteTenantAdmin(requestId: string, body: InviteAdminBody): Promise<AdminInvitedWire>;
}

export interface AdminBody {
  email: string;
  firstName: string;
  lastName: string;
}

export interface CreateTenantBody {
  actorId: string;
  name: string;
  alias: string;
  emailDomains: string[];
  admin: AdminBody;
}

export interface InviteAdminBody {
  actorId: string;
  tenantId: string;
  reason: string | null;
  admin: AdminBody;
}

/** A tenant as the broker answers it; times are ISO 8601 strings, as on the wire. */
export interface BrokerTenant {
  tenantId: string;
  name: string;
  alias: string | null;
  status: "provisioning" | "active" | "suspended";
  emailDomains: string[];
  createdAt: string;
  awaitingFirstAdmin: boolean;
}

export interface TenantCreated {
  tenantId: string;
  personId: string;
  link: string;
  code: string | null;
  invitedUntil: string;
}

export interface AdminInvitedWire {
  membershipId: string;
  personId: string;
  link: string;
  code: string | null;
  invitedUntil: string;
}

/** The broker or Keycloak could not be reached, or answered an error: answered 503. */
export class BrokerUnavailable extends Error {
  override name = "BrokerUnavailable";
  /** Seconds, when the broker gave a Retry-After (a full lock pool). */
  readonly retryAfter: number | undefined;

  constructor(message: string, options?: ErrorOptions & { retryAfter?: number }) {
    super(message, options);
    this.retryAfter = options?.retryAfter;
  }
}

/** `api` gave up waiting for a platform verb; the broker may still finish it (504). */
export class BrokerTimeout extends BrokerUnavailable {
  override name = "BrokerTimeout";
}

/** The broker refused a platform verb with a stable code (F-39 §3). */
export class ProvisionRefusedError extends Error {
  override name = "ProvisionRefusedError";
  readonly code: RefusalCode;

  constructor(code: RefusalCode, options?: ErrorOptions) {
    super(`provisioning refused: ${code}`, options);
    this.code = code;
  }
}

export { isRefusalCode };

/** The broker's verb paths (JSON POST each). */
export const VERBS = {
  ensureInvitee: "/v1/invitee.ensure",
  reissueCode: "/v1/invitee.reissue",
  leaveOrganization: "/v1/member.leave",
  discardInvitee: "/v1/invitee.discard",
  taggedAccounts: "/v1/tenant.tagged_accounts",
  orgMembers: "/v1/org.members",
} as const;

/** A service refusal as the broker client reports it. */
async function refusalsAsErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ProvisionRefused) throw new ProvisionRefusedError(err.code, { cause: err });
    throw err;
  }
}

/**
 * The invitee module, and optionally the provisioning service, behind the
 * interface, with no network hop. Without `provisioning` the platform verbs
 * throw (F-31's callers do not need them).
 */
export function inProcessBroker(kc: KeycloakAdmin, provisioning?: Provisioning): BrokerClient {
  const v = createInvitees(kc);
  const service = (): Provisioning => {
    if (provisioning === undefined) throw new Error("inProcessBroker: no provisioning service");
    return provisioning;
  };
  return {
    listTenants: (requestId) =>
      refusalsAsErrors(async () =>
        (await service().listTenants({ requestId, actor: { kind: "system" } })).map((t) => ({
          ...t,
          createdAt: t.createdAt.toISOString(),
        })),
      ),
    createTenant: (requestId, b) =>
      refusalsAsErrors(async () => {
        const r = await service().createTenant(
          { requestId, actor: { kind: "person", id: b.actorId } },
          { name: b.name, alias: b.alias, emailDomains: b.emailDomains, admin: b.admin },
        );
        return {
          tenantId: r.tenantId,
          personId: r.personId,
          link: r.link,
          code: r.code,
          invitedUntil: r.invitedUntil.toISOString(),
        };
      }),
    inviteTenantAdmin: (requestId, b) =>
      refusalsAsErrors(async () => {
        const r = await service().inviteTenantAdmin(
          { requestId, actor: { kind: "person", id: b.actorId } },
          { tenantId: b.tenantId, admin: b.admin, reason: b.reason },
        );
        return {
          membershipId: r.membershipId,
          personId: r.personId,
          link: r.link,
          code: r.code,
          invitedUntil: r.invitedUntil.toISOString(),
        };
      }),
    ensureInvitee: (a) => v.ensureInvitee(a),
    reissueCode: (a) => v.reissueCode(a),
    leaveOrganization: (a) => v.leaveOrganization(a),
    discardInvitee: (a) => v.discardInvitee(a),
    taggedAccounts: (a) => v.taggedAccounts(a),
    orgMembers: (a) => v.orgMembers(a),
  };
}

export interface BrokerClientConfig {
  /** For example https://provision-broker:8445 */
  url: string;
  cert: Buffer;
  key: Buffer;
  ca: Buffer;
  timeoutMs: number;
}

export function createBrokerClient(cfg: BrokerClientConfig): BrokerClient {
  const agent = new Agent({
    connect: { ca: cfg.ca, cert: cfg.cert, key: cfg.key, minVersion: "TLSv1.3" },
  });

  async function call<T>(path: string, body: unknown): Promise<T> {
    let res: Awaited<ReturnType<typeof undiciFetch>>;
    try {
      res = await undiciFetch(`${cfg.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        dispatcher: agent,
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
    } catch (err) {
      throw new BrokerUnavailable(`provision broker ${path} unreachable`, { cause: err });
    }
    const text = await res.text();
    if (res.status === 400 && text.includes('"email-refused"')) {
      throw new InviteeRefused("Keycloak refused the email address");
    }
    if (res.status !== 200) {
      throw new BrokerUnavailable(`provision broker ${path} answered ${res.status}`);
    }
    return (text === "" ? undefined : JSON.parse(text)) as T;
  }

  return {
    ensureInvitee: (a) => call(VERBS.ensureInvitee, a),
    reissueCode: (a) => call(VERBS.reissueCode, a),
    leaveOrganization: async (a) => {
      await call(VERBS.leaveOrganization, a);
    },
    discardInvitee: (a) => call(VERBS.discardInvitee, a),
    taggedAccounts: async (a) =>
      (
        await call<(Omit<TaggedAccount, "createdAt"> & { createdAt: string | null })[]>(
          VERBS.taggedAccounts,
          a,
        )
      ).map((t) => ({ ...t, createdAt: t.createdAt === null ? null : new Date(t.createdAt) })),
    orgMembers: (a) => call(VERBS.orgMembers, a),
    // The HTTP calls for the platform verbs arrive with the broker's verbs (F-39 Phase 3).
    listTenants: () => Promise.reject(new BrokerUnavailable("tenant.list is not served yet")),
    createTenant: () => Promise.reject(new BrokerUnavailable("tenant.create is not served yet")),
    inviteTenantAdmin: () =>
      Promise.reject(new BrokerUnavailable("tenant.invite_admin is not served yet")),
  };
}
