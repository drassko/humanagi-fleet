/**
 * The provisioning service behind the bootstrap commands (F-04, Technical
 * Plan §8; ADR-0034). Every step is resumable, so a half-finished run denies
 * access (a tenant stays `provisioning`) and running the command again
 * finishes it. Keycloak calls go through `runOutsideEffect` (an intent row,
 * then an outcome row on the platform chain); database changes go through
 * `platformDb.platformTx` with their own entries. The actor is `system`: no
 * one is signed in at the command line (§13).
 */
import { randomUUID } from "node:crypto";
import type { Logger } from "@humanagi/shared";
import { runOutsideEffect } from "../audit/outside-effect.js";
import {
  chainOpened,
  findPersonsByEmail,
  findTenantByOrg,
  holdsSuperAdmin,
  insertPlatformGrant,
  insertTenant,
  openTenantChain,
  platformUpsertPerson,
  provisionTenantAdmin,
  sessionDeleteByPerson,
  setCodeExpiry,
  setTenantActive,
  setTenantEmailDomains,
  type PlatformDb,
} from "../db/platform.js";
import type { Query } from "../db/index.js";
import { createdId, type KeycloakAdmin } from "../keycloak/admin-client.js";
import { CODE_SET_AT, PROVISIONED_FOR, REALM } from "../keycloak/realm/spec.js";
import { domainAllowed } from "../users/domains.js";
import { generateCode, setOneTimeCode } from "./credential.js";
import { createInvitees } from "./invitee.js";

export type Command =
  | "platform:create-super-admin"
  | "tenant:create"
  | "person:reset-credentials"
  | "tenant:set-email-domains";

/** A refusal the operator can act on (exit 1), as opposed to a failure (exit 2). */
export class ProvisionRefused extends Error {
  override name = "ProvisionRefused";
}

export interface ProvisionDeps {
  platformDb: PlatformDb;
  keycloak: KeycloakAdmin;
  publicOrigin: string;
  codeTtlS: number;
  logger: Pick<Logger, "error">;
  now?: () => Date;
  code?: () => string;
}

export interface Issued {
  email: string;
  personId: string;
  /** The sign-in link; it carries no secret. */
  link: string;
  /** The one-time code; printed once, never logged. */
  code: string;
  codeExpiresAt: Date;
  tenantId?: string;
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

interface KcUser {
  id: string;
  username: string;
  attributes?: Record<string, string[]>;
}

function checkPerson(p: Person): void {
  if (!EMAIL.test(p.email)) throw new ProvisionRefused("The email address is not valid");
  if (p.firstName.trim() === "" || p.lastName.trim() === "") {
    throw new ProvisionRefused("First and last name are required");
  }
}

export function createProvisioning(deps: ProvisionDeps) {
  const now = deps.now ?? (() => new Date());
  const code = deps.code ?? generateCode;
  const kc = deps.keycloak;
  const invitees = createInvitees(kc, { code });

  const context = (command: Command) => ({
    requestId: `cli:${command}:${randomUUID()}`,
    actor: { kind: "system" } as const,
  });
  const runner =
    (ctx: ReturnType<typeof context>) =>
    <T>(fn: (q: Query) => Promise<T>): Promise<T> =>
      deps.platformDb.platformTx(ctx, fn);

  async function findUser(email: string): Promise<KcUser | null> {
    const users = (
      await kc.get<KcUser[]>(`${R}/users?email=${enc(email)}&exact=true&briefRepresentation=false`)
    ).body;
    return users.find((u) => u.username.toLowerCase() === email.toLowerCase()) ?? users[0] ?? null;
  }

  /** Reuses a user this command created for `owner`; refuses any other existing account (F-31 handles those). */
  async function ensureUser(person: Person, owner: string): Promise<string> {
    const existing = await findUser(person.email);
    if (existing) {
      if (existing.attributes?.[PROVISIONED_FOR]?.[0] === owner) return existing.id;
      throw new ProvisionRefused(
        "The email already has an account that this command did not create; inviting an existing account comes with F-31",
      );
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
  const expiry = () => new Date(now().getTime() + deps.codeTtlS * 1000);
  const link = (params: Record<string, string>) =>
    `${deps.publicOrigin}/v1/auth/login?${new URLSearchParams({ ...params, step_up: "1" }).toString()}`;

  async function createSuperAdmin(person: Person): Promise<Issued> {
    checkPerson(person);
    const command: Command = "platform:create-super-admin";
    const ctx = context(command);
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

  /** Keycloak's organization search matches names and domains, not aliases: list and match the alias. */
  async function orgByAlias(alias: string): Promise<{ id: string; name: string } | null> {
    for (let first = 0; ; first += 100) {
      const page = (
        await kc.get<{ id: string; name: string; alias: string }[]>(
          `${R}/organizations?first=${first}&max=100&briefRepresentation=true`,
        )
      ).body;
      const found = page.find((o) => o.alias === alias);
      if (found) return found;
      if (page.length < 100) return null;
    }
  }

  async function findOrCreateOrg(tenantName: string, alias: string): Promise<string> {
    const found = await orgByAlias(alias);
    if (found) {
      if (found.name !== tenantName) {
        throw new ProvisionRefused(`The alias ${alias} already belongs to another tenant`);
      }
      return found.id;
    }
    const res = await kc.post(
      `${R}/organizations`,
      { name: tenantName, alias, enabled: true },
      [201, 409],
    );
    if (res.status === 409) {
      throw new ProvisionRefused(`A tenant named ${tenantName} already exists with another alias`);
    }
    return createdId(res);
  }

  /**
   * Records the tenant's email domains when they differ (F-31 decision 19),
   * audited on the platform chain. The domains are already in normal form.
   */
  async function recordEmailDomains(
    q: Query,
    command: Command,
    tenantId: string,
    emailDomains: readonly string[],
  ): Promise<void> {
    if (await setTenantEmailDomains(q, tenantId, emailDomains)) {
      q.audit({
        action: "platform.tenant.email_domains_set",
        target: { kind: "tenant", id: tenantId },
        details: { command, domain_count: emailDomains.length },
      });
    }
  }

  async function createTenant(
    tenantName: string,
    alias: string,
    admin: Person,
    emailDomains: readonly string[],
  ): Promise<Issued> {
    if (tenantName.trim() === "" || tenantName.length > 200) {
      throw new ProvisionRefused("The tenant name must be 1 to 200 characters");
    }
    if (!ALIAS.test(alias)) {
      throw new ProvisionRefused("The alias must be lower-case letters, digits and hyphens");
    }
    checkPerson(admin);
    if (emailDomains.length === 0) {
      throw new ProvisionRefused("At least one email domain is required (--email-domains)");
    }
    if (!domainAllowed(admin.email, emailDomains)) {
      throw new ProvisionRefused(
        "The first admin's email must be in one of the tenant's email domains",
      );
    }
    const command: Command = "tenant:create";
    const ctx = context(command);

    // 1. The Keycloak organization.
    const orgId = await runOutsideEffect(
      runner(ctx),
      {
        action: "platform.tenant.requested",
        target: { kind: "tenant" },
        details: { command, alias },
      },
      () => Promise.resolve(),
      () => findOrCreateOrg(tenantName, alias),
      deps.logger,
    );

    // 2–3. The tenant row (provisioning) and its audit chain.
    const tenantId = await deps.platformDb.platformTx(ctx, async (q) => {
      let tenant = await findTenantByOrg(q, orgId);
      let wrote = false;
      if (tenant === null) {
        tenant = {
          id: await insertTenant(q, tenantName, orgId),
          name: tenantName,
          status: "provisioning",
        };
        wrote = true;
      }
      if (!(await chainOpened(q, tenant.id))) {
        await openTenantChain(q, tenant.id, ctx.requestId);
        wrote = true;
      }
      if (wrote) {
        q.audit({
          action: "platform.tenant.registered",
          target: { kind: "tenant", id: tenant.id },
          details: { command, tenant_id: tenant.id, org_id: orgId },
        });
      }
      await recordEmailDomains(q, command, tenant.id, emailDomains);
      return tenant.id;
    });

    // 4. The first admin in Keycloak: user, one-time code, membership.
    const issued = await runOutsideEffect(
      runner(ctx),
      {
        action: "platform.tenant_admin.invited",
        target: { kind: "person" },
        details: { command, tenant_id: tenantId },
      },
      () => Promise.resolve(),
      async () => {
        // The shared invitee module (F-31 §3): a new account tagged for this
        // tenant, or an unused one it already tagged (a resumed run), gets a
        // fresh code and joins the organization. An account someone already
        // uses never gets a code.
        const result = await invitees.ensureInvitee({
          tenantId,
          orgId,
          email: admin.email,
          firstName: admin.firstName,
          lastName: admin.lastName,
          admin: true,
          allowNew: true,
          allowExisting: false,
        });
        if (result.kind === "new") return { userId: result.subject, code: result.code };
        throw new ProvisionRefused(
          result.kind === "pending-elsewhere"
            ? "The email has a pending invitation from another tenant"
            : "The email already has an account that this command did not create or that is in use; invite it from the console once the tenant exists, or reset it with person:reset-credentials",
        );
      },
      deps.logger,
    );

    // 5. The person, the code's expiry, the membership and the grant.
    const codeExpiresAt = expiry();
    const personId = await deps.platformDb.platformTx(ctx, async (q) => {
      const id = await platformUpsertPerson(q, issued.userId, name(admin), admin.email);
      await setCodeExpiry(q, id, codeExpiresAt);
      await provisionTenantAdmin(q, tenantId, id, ctx.requestId);
      q.audit({
        action: "platform.person.provisioned",
        target: { kind: "person", id },
        details: { command, person_id: id, tenant_id: tenantId },
      });
      return id;
    });

    // 6. Active: from now on, sign-in to the tenant is possible.
    await deps.platformDb.platformTx(ctx, async (q) => {
      const tenant = await findTenantByOrg(q, orgId);
      if (tenant?.status !== "active") {
        await setTenantActive(q, tenantId);
        q.audit({
          action: "platform.tenant.created",
          target: { kind: "tenant", id: tenantId },
          details: { command, tenant_id: tenantId },
        });
      }
    });

    return {
      email: admin.email,
      personId,
      tenantId,
      link: link({ intent: "tenant", org: alias, login_hint: admin.email }),
      code: issued.code,
      codeExpiresAt,
    };
  }

  async function resetCredentials(email: string): Promise<Issued> {
    const command: Command = "person:reset-credentials";
    const ctx = context(command);
    const { person, superAdmin } = await deps.platformDb.platformTx(ctx, async (q) => {
      const matches = await findPersonsByEmail(q, email);
      if (matches.length === 0) throw new ProvisionRefused("No person has that email address");
      if (matches.length > 1) {
        throw new ProvisionRefused(
          "Several people have that email address; reset by Keycloak is needed",
        );
      }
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
  async function setEmailDomains(alias: string, emailDomains: readonly string[]) {
    if (emailDomains.length === 0) {
      throw new ProvisionRefused("At least one email domain is required (--email-domains)");
    }
    const command: Command = "tenant:set-email-domains";
    const ctx = context(command);
    const org = await orgByAlias(alias);
    if (org === null) throw new ProvisionRefused(`No tenant has the alias ${alias}`);
    return deps.platformDb.platformTx(ctx, async (q) => {
      const tenant = await findTenantByOrg(q, org.id);
      if (tenant === null) throw new ProvisionRefused(`No tenant has the alias ${alias}`);
      await recordEmailDomains(q, command, tenant.id, emailDomains);
      return { tenantId: tenant.id, emailDomains: [...emailDomains] };
    });
  }

  return { createSuperAdmin, createTenant, resetCredentials, setEmailDomains };
}
