/**
 * The provisioning service (F-04, Technical Plan §8; ADR-0034), behind the
 * bootstrap commands and, from F-39, the provisioning broker's platform verbs
 * (F-39 Technical Plan §2; ADR-0040). Every step is resumable, so a
 * half-finished run denies access (a tenant stays `provisioning`) and running
 * it again finishes it. Keycloak calls go through `runOutsideEffect` (an
 * intent row, then an outcome row on the platform chain); database changes go
 * through `platformDb.platformTx` with their own entries.
 *
 * Every exported function takes the platform context: the request ID and the
 * actor. The command line passes `system` and a `cli:` request ID; the broker
 * passes the signed-in super admin and `api`'s request ID. The tenant helpers
 * call the `app.prov_*` functions, so the same calls work as
 * `humanagi_platform` (command line) and as `humanagi_provisioner` (broker).
 */
import { randomUUID } from "node:crypto";
import type { Logger } from "@humanagi/shared";
import type { CommandSource } from "../audit/actions.js";
import { runOutsideEffect } from "../audit/outside-effect.js";
import {
  findPersonsByEmail,
  findTenantByOrg,
  holdsSuperAdmin,
  insertPlatformGrant,
  insertPlatformInvitation,
  insertTenant,
  inviteCheck,
  listTenants as listTenantRows,
  openTenantChain,
  platformUpsertPerson,
  sessionDeleteByPerson,
  setCodeExpiry,
  setTenantActive,
  setTenantEmailDomains,
  tenantById,
  type PlatformContext,
  type PlatformDb,
  type TenantRow,
} from "../db/platform.js";
import type { Query } from "../db/index.js";
import { createdId, type KeycloakAdmin } from "../keycloak/admin-client.js";
import { CODE_SET_AT, PROVISIONED_FOR, REALM } from "../keycloak/realm/spec.js";
import { domainAllowed } from "../users/domains.js";
import { emailKey, INVITATION_DAYS } from "../users/invitations.js";
import { generateCode, setOneTimeCode } from "./credential.js";
import { createInvitees, InviteeRefused, type EnsureResult } from "./invitee.js";
import { ProvisionRefused } from "./refused.js";

export { ProvisionRefused, type RefusalCode } from "./refused.js";

/** The four bootstrap commands. */
export type CliCommand = Extract<
  CommandSource,
  | "platform:create-super-admin"
  | "tenant:create"
  | "person:reset-credentials"
  | "tenant:set-email-domains"
>;

export interface ProvisionDeps {
  platformDb: PlatformDb;
  keycloak: KeycloakAdmin;
  publicOrigin: string;
  /** The one-time code's lifetime; needed by createSuperAdmin and resetCredentials only. */
  codeTtlS?: number;
  logger: Logger;
  now?: () => Date;
  code?: () => string;
}

/** A super admin's code, or a reset code (the person's own expiry). */
export interface Issued {
  email: string;
  personId: string;
  /** The sign-in link; it carries no secret. */
  link: string;
  /** The one-time code; printed once, never logged. */
  code: string;
  codeExpiresAt: Date;
}

/** A tenant admin's invitation: a code only for a new or unused account (D4). */
export interface AdminInvited {
  email: string;
  personId: string;
  link: string;
  code: string | null;
  invitedUntil: Date;
}

export interface TenantIssued extends AdminInvited {
  tenantId: string;
}

export interface AdminReinvited extends AdminInvited {
  membershipId: string;
}

export interface TenantSummary {
  tenantId: string;
  name: string;
  /** Null when the tenant's organization is no longer in Keycloak. */
  alias: string | null;
  status: TenantRow["status"];
  emailDomains: string[];
  createdAt: Date;
  awaitingFirstAdmin: boolean;
}

export interface Person {
  email: string;
  firstName: string;
  lastName: string;
}

const R = `/${REALM}`;
const enc = encodeURIComponent;
const ALIAS = /^[a-z0-9][a-z0-9-]{0,62}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STUCK_AFTER_MS = 60 * 60 * 1000;

interface KcUser {
  id: string;
  username: string;
  attributes?: Record<string, string[]>;
}

interface KcOrg {
  id: string;
  name: string;
  alias: string;
}

function checkPerson(p: Person): void {
  if (!EMAIL.test(p.email)) throw new ProvisionRefused("email-invalid");
  if (p.firstName.trim() === "" || p.lastName.trim() === "") {
    throw new ProvisionRefused("name-invalid", "First and last name are required");
  }
}

const sameDomains = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join(",") === [...b].sort().join(",");

export function createProvisioning(deps: ProvisionDeps) {
  const now = deps.now ?? (() => new Date());
  const code = deps.code ?? generateCode;
  const kc = deps.keycloak;
  const invitees = createInvitees(kc, { code });

  const runner =
    (ctx: PlatformContext) =>
    <T>(fn: (q: Query) => Promise<T>): Promise<T> =>
      deps.platformDb.platformTx(ctx, fn);

  /** The command line acts as `system`; the console as the signed-in super admin. */
  const sourceOf = (ctx: PlatformContext, cli: CliCommand, console: CommandSource) =>
    ctx.actor.kind === "system" ? cli : console;

  async function findUser(email: string): Promise<KcUser | null> {
    const users = (
      await kc.get<KcUser[]>(`${R}/users?email=${enc(email)}&exact=true&briefRepresentation=false`)
    ).body;
    return users.find((u) => u.username.toLowerCase() === email.toLowerCase()) ?? users[0] ?? null;
  }

  /** Reuses a user this command created for `owner`; refuses any other existing account. */
  async function ensureUser(person: Person, owner: string): Promise<string> {
    const existing = await findUser(person.email);
    if (existing) {
      if (existing.attributes?.[PROVISIONED_FOR]?.[0] === owner) return existing.id;
      throw new ProvisionRefused("account-exists");
    }
    return createdId(
      await kc.post(`${R}/users`, {
        username: person.email,
        email: person.email,
        emailVerified: true,
        firstName: person.firstName,
        lastName: person.lastName,
        enabled: true,
        attributes: { [PROVISIONED_FOR]: [owner] },
      }),
    );
  }

  const name = (p: Person) => `${p.firstName} ${p.lastName}`;
  const expiry = () => {
    if (deps.codeTtlS === undefined) throw new Error("codeTtlS is not configured");
    return new Date(now().getTime() + deps.codeTtlS * 1000);
  };
  const link = (params: Record<string, string>) =>
    `${deps.publicOrigin}/v1/auth/login?${new URLSearchParams({ ...params, step_up: "1" }).toString()}`;
  const tenantLink = (alias: string, email: string) =>
    link({ intent: "tenant", org: alias, login_hint: email });

  async function createSuperAdmin(ctx: PlatformContext, person: Person): Promise<Issued> {
    checkPerson(person);
    const command: CliCommand = "platform:create-super-admin";
    const issued = await runOutsideEffect(
      runner(ctx),
      { action: "platform.super_admin.invited", target: { kind: "person" }, details: { command } },
      () => Promise.resolve(),
      async () => {
        const userId = await ensureUser(person, "platform");
        return { userId, code: await setOneTimeCode(kc, userId, code()) };
      },
      deps.logger,
    );
    const codeExpiresAt = expiry();
    const personId = await deps.platformDb.platformTx(ctx, async (q) => {
      const id = await platformUpsertPerson(q, issued.userId, name(person), person.email);
      await setCodeExpiry(q, id, codeExpiresAt);
      q.audit({
        action: "platform.person.provisioned",
        target: { kind: "person", id },
        details: { command, person_id: id },
      });
      if (await insertPlatformGrant(q, id)) {
        q.audit({
          action: "platform.super_admin.granted",
          target: { kind: "person", id },
          details: { command, person_id: id },
        });
      }
      return id;
    });
    return {
      email: person.email,
      personId,
      link: link({ intent: "platform", login_hint: person.email }),
      code: issued.code,
      codeExpiresAt,
    };
  }

  /** Every organization, 100 per page. */
  async function listOrgs(): Promise<KcOrg[]> {
    const out: KcOrg[] = [];
    for (let first = 0; ; first += 100) {
      const page = (
        await kc.get<KcOrg[]>(`${R}/organizations?first=${first}&max=100&briefRepresentation=true`)
      ).body;
      out.push(...page);
      if (page.length < 100) return out;
    }
  }

  /** Keycloak's organization search matches names and domains, not aliases: list and match the alias. */
  async function orgByAlias(alias: string): Promise<KcOrg | null> {
    return (await listOrgs()).find((o) => o.alias === alias) ?? null;
  }

  async function createOrg(tenantName: string, alias: string): Promise<string> {
    const res = await kc.post(
      `${R}/organizations`,
      { name: tenantName, alias, enabled: true },
      [201, 409],
    );
    if (res.status === 409) throw new ProvisionRefused("name-taken");
    return createdId(res);
  }

  /**
   * Steps 4 and 5 (Technical Plan §2): the admin's account and code in
   * Keycloak, then the person, the invited membership and the grant, written
   * with the outcome row. Shared by createTenant and inviteTenantAdmin.
   */
  async function inviteAdmin(
    ctx: PlatformContext,
    command: CommandSource,
    tenant: { id: string; orgId: string; alias: string; emailDomains: readonly string[] },
    admin: Person,
    reason: string | null,
  ): Promise<AdminReinvited> {
    const invitedUntil = new Date(now().getTime() + INVITATION_DAYS * 86_400_000);
    let written: { personId: string; membershipId: string } | undefined;
    let result: EnsureResult;
    try {
      result = await runOutsideEffect(
        runner(ctx),
        {
          action: "platform.tenant_admin.invited",
          target: { kind: "person" },
          details: { command, tenant_id: tenant.id },
          ...(reason === null ? {} : { reason }),
        },
        () => Promise.resolve(),
        () =>
          // A new account, or an unused one this tenant owns (a resumed run, a
          // re-invite), gets a fresh code; an account someone uses joins
          // without one (D4). A new account must be within the domains.
          invitees.ensureInvitee({
            tenantId: tenant.id,
            orgId: tenant.orgId,
            email: admin.email,
            firstName: admin.firstName,
            lastName: admin.lastName,
            admin: true,
            allowNew: domainAllowed(admin.email, tenant.emailDomains),
            allowExisting: true,
          }),
        deps.logger,
        {
          refused: (r) => r.kind === "not-found" || r.kind === "pending-elsewhere",
          complete: async (q, r, requestSeq) => {
            if (r.kind !== "new" && r.kind !== "existing") return;
            const personId = await platformUpsertPerson(q, r.subject, r.name, r.email);
            const { membershipId } = await insertPlatformInvitation(q, {
              tenantId: tenant.id,
              personId,
              invitationId: randomUUID(),
              invitedUntil,
              invitedBy: ctx.actor.kind === "person" ? ctx.actor.id : null,
              accountCreated: r.kind === "new",
              requestId: ctx.requestId,
              platformSeq: requestSeq,
              reason,
            });
            q.audit({
              action: "platform.person.provisioned",
              target: { kind: "person", id: personId },
              details: { command, person_id: personId, tenant_id: tenant.id },
            });
            written = { personId, membershipId };
          },
        },
      );
    } catch (err) {
      if (err instanceof InviteeRefused)
        throw new ProvisionRefused("email-invalid", undefined, { cause: err });
      throw err;
    }
    if (result.kind === "not-found") throw new ProvisionRefused("email-domain-not-allowed");
    if (result.kind === "pending-elsewhere") throw new ProvisionRefused("pending-elsewhere");
    if (written === undefined) throw new Error("The invitation was not written");
    return {
      email: admin.email,
      personId: written.personId,
      membershipId: written.membershipId,
      link: tenantLink(tenant.alias, admin.email),
      code: result.kind === "new" ? result.code : null,
      invitedUntil,
    };
  }

  async function createTenant(
    ctx: PlatformContext,
    args: { name: string; alias: string; emailDomains: readonly string[]; admin: Person },
  ): Promise<TenantIssued> {
    const { name: tenantName, alias, emailDomains, admin } = args;
    if (tenantName.trim() === "" || tenantName.length > 200) {
      throw new ProvisionRefused("name-invalid", "The tenant name must be 1 to 200 characters");
    }
    if (!ALIAS.test(alias)) throw new ProvisionRefused("alias-invalid");
    checkPerson(admin);
    if (emailDomains.length === 0) throw new ProvisionRefused("domains-required");
    const command = sourceOf(ctx, "tenant:create", "console:create-tenant");

    const out = await deps.platformDb.withLock(`humanagi.tenant-create:${alias}`, async () => {
      // Checks before any Keycloak write (D5): an active tenant is never
      // touched again by a create, and an alias of another name is refused.
      const found = await orgByAlias(alias);
      if (found !== null) {
        const row = await deps.platformDb.platformTx(ctx, (q) => findTenantByOrg(q, found.id));
        if (row !== null && row.status !== "provisioning") {
          throw new ProvisionRefused("tenant-exists");
        }
        if (found.name !== tenantName) throw new ProvisionRefused("alias-taken");
      }

      // 1. The Keycloak organization.
      const orgId = await runOutsideEffect(
        runner(ctx),
        {
          action: "platform.tenant.requested",
          target: { kind: "tenant" },
          details: { command, alias },
        },
        () => Promise.resolve(),
        () => (found !== null ? Promise.resolve(found.id) : createOrg(tenantName, alias)),
        deps.logger,
      );

      // 2–3. The tenant row (provisioning), its email domains and its audit chain.
      const tenantId = await deps.platformDb.platformTx(ctx, async (q) => {
        const existing = await findTenantByOrg(q, orgId);
        // A resumed create must not change the domains it started with (D5).
        const stored = existing?.emailDomains ?? [];
        if (stored.length > 0 && !sameDomains(stored, emailDomains)) {
          throw new ProvisionRefused("domains-differ");
        }
        let id = existing?.id ?? null;
        let wrote = false;
        if (id === null) {
          id = await insertTenant(q, tenantName, orgId);
          wrote = true;
        }
        if (await openTenantChain(q, id, ctx.requestId)) wrote = true;
        if (wrote) {
          q.audit({
            action: "platform.tenant.registered",
            target: { kind: "tenant", id },
            details: { command, tenant_id: id, org_id: orgId },
          });
        }
        if (await setTenantEmailDomains(q, id, emailDomains)) {
          q.audit({
            action: "platform.tenant.email_domains_set",
            target: { kind: "tenant", id },
            details: { command, domain_count: emailDomains.length },
          });
        }
        return id;
      });

      // 4–5. The first admin: account and code, then person and invited membership.
      const invited = await inviteAdmin(
        ctx,
        command,
        { id: tenantId, orgId, alias, emailDomains },
        admin,
        null,
      );

      // 6. Active: from now on, sign-in to the tenant is possible.
      await deps.platformDb.platformTx(ctx, async (q) => {
        if (await setTenantActive(q, tenantId)) {
          q.audit({
            action: "platform.tenant.created",
            target: { kind: "tenant", id: tenantId },
            details: { command, tenant_id: tenantId },
          });
        }
      });

      return {
        email: invited.email,
        personId: invited.personId,
        tenantId,
        link: invited.link,
        code: invited.code,
        invitedUntil: invited.invitedUntil,
      };
    });
    if (out === "busy") throw new ProvisionRefused("in-progress");
    return out;
  }

  /**
   * Invites a tenant admin from the platform: only while the tenant awaits its
   * first admin (D2), under F-31's email lock.
   */
  async function inviteTenantAdmin(
    ctx: PlatformContext,
    args: { tenantId: string; admin: Person; reason: string | null },
  ): Promise<AdminReinvited> {
    const { tenantId, admin, reason } = args;
    checkPerson(admin);
    const out = await deps.platformDb.withLock(emailKey(tenantId, admin.email), async () => {
      const { check, tenant } = await deps.platformDb.platformTx(ctx, async (q) => ({
        check: await inviteCheck(q, tenantId),
        tenant: await tenantById(q, tenantId),
      }));
      if (check !== "ok") throw new ProvisionRefused(check);
      if (tenant === null) throw new ProvisionRefused("tenant-not-found");
      const org = await kc.get<KcOrg>(`${R}/organizations/${tenant.orgId}`, [200, 404]);
      if (org.status === 404) throw new Error("The tenant's organization is missing in Keycloak");
      return inviteAdmin(
        ctx,
        "console:invite-tenant-admin",
        {
          id: tenant.id,
          orgId: tenant.orgId,
          alias: org.body.alias,
          emailDomains: tenant.emailDomains,
        },
        admin,
        reason,
      );
    });
    if (out === "busy") throw new ProvisionRefused("in-progress");
    return out;
  }

  /** Every tenant, with its alias; logs each tenant stuck in `provisioning` for over an hour. */
  async function listTenants(ctx: PlatformContext): Promise<TenantSummary[]> {
    const rows = await deps.platformDb.platformTx(ctx, (q) => listTenantRows(q));
    const aliases = new Map((await listOrgs()).map((o) => [o.id, o.alias]));
    const at = now().getTime();
    for (const r of rows) {
      const age = at - r.createdAt.getTime();
      if (r.status === "provisioning" && age > STUCK_AFTER_MS) {
        deps.logger.warn(
          { event: "provision.tenant_stuck", tenant_id: r.id, age_s: Math.floor(age / 1000) },
          "tenant stuck in provisioning",
        );
      }
    }
    return rows
      .map((r) => ({
        tenantId: r.id,
        name: r.name,
        alias: aliases.get(r.orgId) ?? null,
        status: r.status,
        emailDomains: r.emailDomains,
        createdAt: r.createdAt,
        awaitingFirstAdmin: r.awaitingFirstAdmin,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async function resetCredentials(ctx: PlatformContext, email: string): Promise<Issued> {
    const command: CliCommand = "person:reset-credentials";
    const { person, superAdmin } = await deps.platformDb.platformTx(ctx, async (q) => {
      const matches = await findPersonsByEmail(q, email);
      if (matches.length === 0) throw new ProvisionRefused("person-not-found");
      if (matches.length > 1) throw new ProvisionRefused("person-ambiguous");
      const p = matches[0] as { id: string; subject: string };
      return { person: p, superAdmin: await holdsSuperAdmin(q, p.id) };
    });
    const codeExpiresAt = expiry();
    const oneTime = await runOutsideEffect(
      runner(ctx),
      {
        action: "platform.credentials.reset",
        target: { kind: "person", id: person.id },
        details: { command, person_id: person.id },
      },
      // Our sessions end first, in the transaction that records the request,
      // so a Keycloak failure cannot keep them alive (§5, §8).
      async (q) => {
        await sessionDeleteByPerson(q, person.id);
        await setCodeExpiry(q, person.id, codeExpiresAt);
      },
      async () => {
        const userPath = `${R}/users/${person.subject}`;
        const oneTimeCode = await setOneTimeCode(kc, person.subject, code());
        // A reset password is not an invitation code: the account counts as
        // used from now on (F-31 Terms, "Used"), so no tenant can set a code on it.
        const user = (await kc.get<{ attributes?: Record<string, string[]> }>(userPath)).body;
        if (user.attributes?.[CODE_SET_AT] !== undefined) {
          const attributes = { ...user.attributes };
          delete attributes[CODE_SET_AT];
          await kc.put(userPath, { ...user, attributes });
        }
        const credentials = (
          await kc.get<{ id: string; type: string }[]>(`${userPath}/credentials`)
        ).body;
        for (const c of credentials.filter((x) => x.type === "otp")) {
          await kc.delete(`${userPath}/credentials/${c.id}`);
        }
        await kc.delete(
          `${R}/attack-detection/brute-force/users/${person.subject}`,
          undefined,
          [204, 404],
        );
        await kc.post(`${userPath}/logout`);
        return oneTimeCode;
      },
      deps.logger,
    );
    return {
      email,
      personId: person.id,
      link: link(
        superAdmin
          ? { intent: "platform", login_hint: email }
          : { intent: "auto", login_hint: email },
      ),
      code: oneTime,
      codeExpiresAt,
    };
  }

  /** `tenant:set-email-domains` (F-31 decision 19): replaces a tenant's email domains. */
  async function setEmailDomains(
    ctx: PlatformContext,
    alias: string,
    emailDomains: readonly string[],
  ) {
    if (emailDomains.length === 0) throw new ProvisionRefused("domains-required");
    const command: CliCommand = "tenant:set-email-domains";
    const org = await orgByAlias(alias);
    if (org === null) throw new ProvisionRefused("tenant-not-found");
    return deps.platformDb.platformTx(ctx, async (q) => {
      const tenant = await findTenantByOrg(q, org.id);
      if (tenant === null) throw new ProvisionRefused("tenant-not-found");
      if (await setTenantEmailDomains(q, tenant.id, emailDomains)) {
        q.audit({
          action: "platform.tenant.email_domains_set",
          target: { kind: "tenant", id: tenant.id },
          details: { command, domain_count: emailDomains.length },
        });
      }
      return { tenantId: tenant.id, emailDomains: [...emailDomains] };
    });
  }

  return {
    createSuperAdmin,
    createTenant,
    inviteTenantAdmin,
    listTenants,
    resetCredentials,
    setEmailDomains,
  };
}

export type Provisioning = ReturnType<typeof createProvisioning>;
