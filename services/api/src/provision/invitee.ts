/**
 * The Keycloak steps of an invitation (F-31 Technical Plan §3): the six broker
 * verbs over the Admin API. The broker serves them (`broker.ts`), the
 * integration tests call them in process (`inProcessBroker`), and
 * `tenant:create` uses `ensureInvitee` for its first admin.
 *
 * The ownership rule, applied by every verb that sets a code or deletes an
 * account: the account is owned by the calling tenant (tagged for it, and in
 * no other organization) and unused (Terms: UPDATE_PASSWORD pending and the
 * password still the one this module set, by its creation time in
 * `humanagi.code_set_at`; or, from F-39, a tagged account with no password
 * and no identity-provider link). Codes are never logged.
 */
import { createHash } from "node:crypto";
import { createdId, KeycloakError, type KeycloakAdmin } from "../keycloak/admin-client.js";
import { CODE_SET_AT, PROVISIONED_FOR, REALM } from "../keycloak/realm/spec.js";
import { generateCode, setOneTimeCode } from "./credential.js";

const R = `/${REALM}`;
const enc = encodeURIComponent;

interface KcUser {
  id: string;
  username: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  createdTimestamp?: number;
  requiredActions?: string[];
  attributes?: Record<string, string[]>;
}

/** The tag of an account created for a tenant's invitation. */
export const invitationTag = (tenantId: string): string => `invitation:${tenantId}`;

/** A short hash of a Keycloak subject, for audit details and logs (never the subject itself). */
export const subjectHash = (subject: string): string =>
  createHash("sha256").update(subject).digest("hex").slice(0, 16);

export type EnsureResult =
  | { kind: "new"; subject: string; code: string; name: string; email: string }
  | { kind: "existing"; subject: string; name: string; email: string }
  | { kind: "not-found" }
  | { kind: "pending-elsewhere" };

export type ReissueResult =
  { kind: "code"; code: string | null } | { kind: "used" } | { kind: "not-owned" };

export type DiscardResult = { kind: "discarded" } | { kind: "used" } | { kind: "not-owned" };

export interface TaggedAccount {
  subject: string;
  email: string | null;
  used: boolean;
  inOtherOrganization: boolean;
  createdAt: Date | null;
}

export interface OrgMember {
  subject: string;
  email: string | null;
}

/** Keycloak refused the email (for example, not a valid address for the realm). */
export class InviteeRefused extends Error {
  override name = "InviteeRefused";
}

export interface EnsureArgs {
  tenantId: string;
  orgId: string;
  email: string;
  firstName: string;
  lastName: string;
  /** Adds CONFIGURE_TOTP to the code's required actions (a tenant_admin grant). */
  admin: boolean;
  allowNew: boolean;
  allowExisting: boolean;
}

const fullName = (u: KcUser): string =>
  [u.firstName ?? "", u.lastName ?? ""].join(" ").trim() || (u.email ?? u.username);

export function createInvitees(kc: KeycloakAdmin, options: { code?: () => string } = {}) {
  const code = options.code ?? generateCode;

  async function findUser(email: string): Promise<KcUser | null> {
    const users = (
      await kc.get<KcUser[]>(`${R}/users?email=${enc(email)}&exact=true&briefRepresentation=false`)
    ).body;
    const lower = email.toLowerCase();
    return users.find((u) => (u.email ?? u.username).toLowerCase() === lower) ?? null;
  }

  const getUser = async (subject: string): Promise<KcUser | null> => {
    const res = await kc.get<KcUser>(`${R}/users/${subject}`, [200, 404]);
    return res.status === 404 ? null : res.body;
  };

  async function orgIdsOf(subject: string): Promise<string[]> {
    const orgs = (
      await kc.get<{ id: string }[]>(
        `${R}/organizations/members/${subject}/organizations?briefRepresentation=true`,
      )
    ).body;
    return orgs.map((o) => o.id);
  }

  async function passwordCreatedAt(subject: string): Promise<number | null> {
    const credentials = (
      await kc.get<{ type: string; createdDate?: number }[]>(`${R}/users/${subject}/credentials`)
    ).body;
    return credentials.find((c) => c.type === "password")?.createdDate ?? null;
  }

  /** Tagged for this tenant (F-31's tag, or F-04's bare tenant ID). */
  const taggedFor = (u: KcUser, tenantId: string): boolean => {
    const tag = u.attributes?.[PROVISIONED_FOR]?.[0];
    return tag === invitationTag(tenantId) || tag === tenantId;
  };

  async function hasIdentityProviderLink(subject: string): Promise<boolean> {
    const links = (await kc.get<unknown[]>(`${R}/users/${subject}/federated-identity`)).body;
    return links.length > 0;
  }

  /**
   * Unused: nobody can have signed in. Either the password is still the code
   * this module set (UPDATE_PASSWORD pending, `humanagi.code_set_at` matching),
   * or (F-39 item 25a) the code step failed after the account was created: an
   * account this platform tagged, with no password and no identity-provider
   * link. An account that signs in through single sign-on has no tag.
   */
  async function isUnused(u: KcUser): Promise<boolean> {
    const created = await passwordCreatedAt(u.id);
    if (created === null) {
      if (u.attributes?.[PROVISIONED_FOR]?.[0] === undefined) return false;
      return !(await hasIdentityProviderLink(u.id));
    }
    if (!(u.requiredActions ?? []).includes("UPDATE_PASSWORD")) return false;
    const recorded = u.attributes?.[CODE_SET_AT]?.[0];
    if (recorded === undefined) return false;
    return String(created) === recorded;
  }

  async function owned(u: KcUser, tenantId: string, orgId: string): Promise<boolean> {
    if (!taggedFor(u, tenantId)) return false;
    return (await orgIdsOf(u.id)).every((id) => id === orgId);
  }

  /**
   * The only writer of `humanagi.code_set_at`: sets a fresh code, then records
   * the new password's creation time on the user.
   */
  async function setInviteeCode(subject: string, admin: boolean): Promise<string> {
    const oneTime = await setOneTimeCode(kc, subject, code(), { totp: admin });
    const createdAt = await passwordCreatedAt(subject);
    const path = `${R}/users/${subject}`;
    const user = (await kc.get<KcUser>(path)).body;
    await kc.put(path, {
      ...user,
      attributes: { ...user.attributes, [CODE_SET_AT]: [String(createdAt)] },
    });
    return oneTime;
  }

  const joinOrg = (orgId: string, subject: string) =>
    // The body is the user ID as a JSON string (M0/M1 spike, Q6); 409: already a member.
    kc.post(`${R}/organizations/${orgId}/members`, subject, [201, 204, 409]);

  async function ensureInvitee(a: EnsureArgs): Promise<EnsureResult> {
    const user = await findUser(a.email);
    if (user === null) {
      if (!a.allowNew) return { kind: "not-found" };
      let subject: string;
      try {
        subject = createdId(
          await kc.post(`${R}/users`, {
            username: a.email.toLowerCase(),
            email: a.email.toLowerCase(),
            emailVerified: true,
            firstName: a.firstName,
            lastName: a.lastName,
            enabled: true,
            attributes: { [PROVISIONED_FOR]: [invitationTag(a.tenantId)] },
          }),
        );
      } catch (err) {
        if (err instanceof KeycloakError && err.status === 400) {
          throw new InviteeRefused("Keycloak refused the email address", { cause: err });
        }
        throw err;
      }
      const oneTime = await setInviteeCode(subject, a.admin);
      await joinOrg(a.orgId, subject);
      return {
        kind: "new",
        subject,
        code: oneTime,
        name: `${a.firstName} ${a.lastName}`,
        email: a.email.toLowerCase(),
      };
    }
    const email = user.email ?? user.username;
    const unused = await isUnused(user);
    if (unused) {
      if (!(await owned(user, a.tenantId, a.orgId))) return { kind: "pending-elsewhere" };
      if (!a.allowNew && !a.allowExisting) return { kind: "not-found" };
      const oneTime = await setInviteeCode(user.id, a.admin);
      await joinOrg(a.orgId, user.id);
      return { kind: "new", subject: user.id, code: oneTime, name: fullName(user), email };
    }
    if (a.allowExisting) await joinOrg(a.orgId, user.id);
    return { kind: "existing", subject: user.id, name: fullName(user), email };
  }

  async function reissueCode(a: {
    tenantId: string;
    orgId: string;
    subject: string;
    admin: boolean;
    discard: boolean;
  }): Promise<ReissueResult> {
    const user = await getUser(a.subject);
    if (user === null || !(await owned(user, a.tenantId, a.orgId))) return { kind: "not-owned" };
    if (!(await isUnused(user))) return { kind: "used" };
    const oneTime = await setInviteeCode(user.id, a.admin);
    await joinOrg(a.orgId, user.id);
    return { kind: "code", code: a.discard ? null : oneTime };
  }

  async function leaveOrganization(a: { orgId: string; subject: string }): Promise<void> {
    await kc.delete(`${R}/organizations/${a.orgId}/members/${a.subject}`, undefined, [204, 404]);
  }

  async function discardInvitee(a: {
    tenantId: string;
    orgId: string;
    subject: string;
  }): Promise<DiscardResult> {
    const user = await getUser(a.subject);
    if (user === null) return { kind: "discarded" };
    if (!(await owned(user, a.tenantId, a.orgId))) return { kind: "not-owned" };
    if (!(await isUnused(user))) return { kind: "used" };
    await kc.delete(`${R}/users/${user.id}`, undefined, [204, 404]);
    return { kind: "discarded" };
  }

  async function taggedAccounts(a: { tenantId: string; orgId: string }): Promise<TaggedAccount[]> {
    const out: TaggedAccount[] = [];
    for (const tag of [invitationTag(a.tenantId), a.tenantId]) {
      for (let first = 0; ; first += 100) {
        const page = (
          await kc.get<KcUser[]>(
            `${R}/users?q=${enc(`${PROVISIONED_FOR}:${tag}`)}&first=${first}&max=100&briefRepresentation=false`,
          )
        ).body;
        for (const u of page) {
          // The search may match by prefix; keep exact tags only.
          if (u.attributes?.[PROVISIONED_FOR]?.[0] !== tag) continue;
          const orgs = await orgIdsOf(u.id);
          out.push({
            subject: u.id,
            email: u.email ?? null,
            used: !(await isUnused(u)),
            inOtherOrganization: orgs.some((id) => id !== a.orgId),
            createdAt: u.createdTimestamp === undefined ? null : new Date(u.createdTimestamp),
          });
        }
        if (page.length < 100) break;
      }
    }
    return out;
  }

  async function orgMembers(a: { orgId: string }): Promise<OrgMember[]> {
    const out: OrgMember[] = [];
    for (let first = 0; ; first += 100) {
      const page = (
        await kc.get<KcUser[]>(`${R}/organizations/${a.orgId}/members?first=${first}&max=100`)
      ).body;
      for (const u of page) out.push({ subject: u.id, email: u.email ?? null });
      if (page.length < 100) break;
    }
    return out;
  }

  return {
    ensureInvitee,
    reissueCode,
    leaveOrganization,
    discardInvitee,
    taggedAccounts,
    orgMembers,
  };
}

export type Invitees = ReturnType<typeof createInvitees>;
