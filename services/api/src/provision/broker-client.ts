/**
 * How `api` reaches the provisioning broker (F-31 Technical Plan §3): one
 * interface, two implementations. `createBrokerClient` calls the broker
 * container over HTTPS with mutual TLS 1.3 (ADR-0030); `inProcessBroker` runs
 * the invitee module directly (integration tests, which cannot present `api`'s
 * client certificate). Routes and the repair step depend on the interface only.
 */
import { Agent, fetch as undiciFetch } from "undici";
import type { KeycloakAdmin } from "../keycloak/admin-client.js";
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
}

/** The broker or Keycloak could not be reached, or answered an error: answered 503. */
export class BrokerUnavailable extends Error {
  override name = "BrokerUnavailable";
}

/** The broker's verb paths (JSON POST each). */
export const VERBS = {
  ensureInvitee: "/v1/invitee.ensure",
  reissueCode: "/v1/invitee.reissue",
  leaveOrganization: "/v1/member.leave",
  discardInvitee: "/v1/invitee.discard",
  taggedAccounts: "/v1/tenant.tagged_accounts",
  orgMembers: "/v1/org.members",
} as const;

/** The invitee module behind the interface, with no network hop. */
export function inProcessBroker(kc: KeycloakAdmin): BrokerClient {
  const v = createInvitees(kc);
  return {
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
  };
}
