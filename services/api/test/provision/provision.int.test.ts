// The provisioning service against the dev stack's Keycloak and database
// (F-04, Technical Plan §8; F-39 plan item 17). Runs in api-test after `pnpm dev`.
// Synthetic people and tenants only (example.test addresses).
import { randomBytes, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@humanagi/shared";
import { loadRealmConfig } from "../../src/config.js";
import { createDb, LockPoolBusy, type Db } from "../../src/db/index.js";
import {
  createPlatformDb,
  type PlatformContext,
  type PlatformDb,
  type PlatformDbOptions,
} from "../../src/db/platform.js";
import {
  clientCredentialsToken,
  defaultFetch,
  KeycloakAdmin,
  type Fetch,
} from "../../src/keycloak/admin-client.js";
import { PROVISIONER_CLIENT, REALM, REALM_ADMIN_CLIENT } from "../../src/keycloak/realm/spec.js";
import {
  createProvisioning,
  ProvisionRefused,
  type Person,
  type RefusalCode,
} from "../../src/provision/service.js";
import { emailKey } from "../../src/users/invitations.js";
import { resetTenantTables } from "../db/fixtures/synthetic/tenants.js";
import { connect, dbConfig, type TestRole } from "../db/support/connections.js";

const cfg = loadRealmConfig(process.env);
const R = `/${REALM}`;
let superuser: pg.Client;
let admin: KeycloakAdmin;
let logLines: string[] = [];
const logger = createLogger(
  "api-test",
  new Writable({
    write(chunk: Buffer, _e, cb) {
      logLines.push(chunk.toString());
      cb();
    },
  }),
);

const unique = () => randomUUID().slice(0, 8);
let plantName = "";
const DOMAIN = "provision.example.test";
/** The tenants' email domains (F-31): the synthetic admins' addresses are in it. */
const DOMAINS = [DOMAIN];
const email = (domain = DOMAIN) => `synthetic-${unique()}@${domain}`;
/** Outside DOMAINS, but still found by the clean-up's search. */
const OUTSIDE = `outside.${DOMAIN}`;
const person = (domain = DOMAIN): Person => ({
  email: email(domain),
  firstName: "Synthetic",
  lastName: "Admin",
});

/** Keycloak writes (not GETs) made through `provisioner()` clients since the last reset. */
let writes: string[] = [];

/** A Keycloak client for provisioning; `fail` decides which calls throw (failure injection). */
function provisioner(fail: (url: string, method: string) => boolean = () => false): KeycloakAdmin {
  const fetchImpl: Fetch = (url, init) => {
    if (init.method !== "GET") writes.push(`${init.method} ${url}`);
    return fail(url, init.method)
      ? Promise.reject(new Error("injected failure"))
      : defaultFetch(url, init);
  };
  return new KeycloakAdmin(
    cfg.keycloakUrl,
    clientCredentialsToken(cfg.keycloakUrl, REALM, PROVISIONER_CLIENT, cfg.provisionerSecret),
    fetchImpl,
  );
}

async function one<T extends object>(sql: string, params: unknown[] = []): Promise<T | undefined> {
  return (await superuser.query<T>(sql, params)).rows[0];
}

async function platformRows(requestId: string) {
  return (
    await superuser.query<{
      seq: string;
      a: string;
      actor_kind: string;
      actor_id: string | null;
      reason: string | null;
    }>(
      `SELECT seq::text, action || ':' || stage AS a, actor_kind, actor_id, reason
       FROM app.platform_audit_events e WHERE request_id = $1 ORDER BY e.seq`,
      [requestId],
    )
  ).rows;
}

async function tenantRows(tenantId: string) {
  return (
    await superuser.query<{
      action: string;
      actor_kind: string;
      reason: string | null;
      details: Record<string, string>;
    }>(
      "SELECT action, actor_kind, reason, details FROM app.audit_events WHERE tenant_id = $1 ORDER BY seq",
      [tenantId],
    )
  ).rows;
}

async function orgsWithAlias(alias: string) {
  return (
    await admin.get<{ id: string; alias: string }[]>(`${R}/organizations?first=0&max=1000`)
  ).body.filter((o) => o.alias === alias);
}

async function expectRefused(action: Promise<unknown>, code: RefusalCode): Promise<void> {
  const err = await action.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ProvisionRefused);
  expect((err as ProvisionRefused).code).toBe(code);
}

/** A used account (no pending password change), as someone who signed up would have. */
async function usedAccount(p: Person): Promise<void> {
  await admin.post(`${R}/users`, {
    username: p.email,
    email: p.email,
    firstName: "Existing",
    lastName: "Person",
    enabled: true,
  });
}

beforeAll(async () => {
  superuser = await connect("postgres");
  admin = new KeycloakAdmin(
    cfg.keycloakUrl,
    clientCredentialsToken(cfg.keycloakUrl, "master", REALM_ADMIN_CLIENT, cfg.realmAdminSecret),
  );
});

afterAll(async () => {
  await superuser.end();
});

/** The signed-in super admin: a person with the platform grant. */
let superAdminId = "";

beforeEach(async () => {
  await resetTenantTables(superuser);
  plantName = `Synthetic Plant ${unique()}`;
  writes = [];
  logLines = [];
  const row = await one<{ id: string }>(
    "INSERT INTO app.persons (keycloak_subject, display_name) VALUES ($1, 'Super Admin (synthetic)') RETURNING id",
    [`subject-${randomUUID()}`],
  );
  superAdminId = row?.id ?? "";
  await superuser.query(
    "INSERT INTO app.platform_grants (person_id, role) VALUES ($1, 'super_admin')",
    [superAdminId],
  );
});

afterEach(async () => {
  // Remove the synthetic Keycloak objects this file created.
  const users = (
    await admin.get<{ id: string; email?: string }[]>(`${R}/users?email=${DOMAIN}&max=200`)
  ).body;
  for (const u of users) await admin.delete(`${R}/users/${u.id}`, undefined, [204, 404]);
  const orgs = (
    await admin.get<{ id: string; alias: string }[]>(`${R}/organizations?first=0&max=1000`)
  ).body;
  for (const o of orgs.filter((x) => x.alias.startsWith("ptest-"))) {
    await admin.delete(`${R}/organizations/${o.id}`, undefined, [204, 404]);
  }
});

// The create and invite cases run under both logins (plan item 17): the
// command line's humanagi_platform with the raw append, and the broker's
// humanagi_provisioner with the provisioning append.
const MODES: [string, TestRole, NonNullable<PlatformDbOptions["append"]>][] = [
  ["humanagi_platform, raw append", "humanagi_platform", "raw"],
  ["humanagi_provisioner, provisioning append", "humanagi_provisioner", "provisioning"],
];

describe.each(MODES)("as %s", (_label, role, append) => {
  let platformDb: PlatformDb;
  let apiDb: Db;

  beforeAll(() => {
    platformDb = createPlatformDb(dbConfig(role), { append, lockMax: 2 });
    apiDb = createDb(dbConfig("humanagi_api"));
  });

  afterAll(async () => {
    await apiDb.close();
    await platformDb.close();
  });

  const service = (kc = provisioner(), now?: () => Date) =>
    createProvisioning({
      platformDb,
      keycloak: kc,
      publicOrigin: cfg.publicOrigin,
      logger,
      ...(now === undefined ? {} : { now }),
    });

  /** The console's context: the super admin, with a fresh request ID. */
  const ctx = (): PlatformContext => ({
    requestId: `api:test:${randomUUID()}`,
    actor: { kind: "person", id: superAdminId },
  });

  const create = (
    c: PlatformContext,
    p: Person,
    alias: string,
    domains = DOMAINS,
    kc?: KeycloakAdmin,
  ) =>
    // One name per alias: a repeat resumes, another alias is another tenant.
    service(kc).createTenant(c, {
      name: `${plantName} ${alias}`,
      alias,
      emailDomains: domains,
      admin: p,
    });

  describe("createTenant", () => {
    it("creates the organization, the tenant, its chain and the invited first admin, then activates it", async () => {
      const alias = `ptest-${unique()}`;
      const admin1 = person();
      const c = ctx();
      const issued = await create(c, admin1, alias);
      expect(issued.link).toBe(
        `${cfg.publicOrigin}/v1/auth/login?intent=tenant&org=${alias}&login_hint=${encodeURIComponent(admin1.email)}&step_up=1`,
      );
      expect(issued.code).toHaveLength(20);
      expect(issued.invitedUntil.getTime() - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
      expect(await one("SELECT status FROM app.tenants WHERE id = $1", [issued.tenantId])).toEqual({
        status: "active",
      });
      const membership = await one<{ status: string; invited_until: Date }>(
        "SELECT status, invited_until FROM app.memberships WHERE person_id = $1",
        [issued.personId],
      );
      expect(membership?.status).toBe("invited");
      expect(membership?.invited_until.getTime()).toBe(issued.invitedUntil.getTime());
      expect(
        await one("SELECT code_expires_at FROM app.persons WHERE id = $1", [issued.personId]),
      ).toEqual({ code_expires_at: null });

      const rows = await platformRows(c.requestId);
      expect(rows.map((r) => r.a)).toEqual([
        "platform.tenant.requested:requested",
        "platform.tenant.requested:succeeded",
        "audit.tenant_chain.opened:done",
        "platform.tenant.registered:done",
        "platform.tenant.email_domains_set:done",
        "platform.tenant_admin.invited:requested",
        // Written by the `complete` hook, in the outcome's transaction.
        "platform.person.provisioned:done",
        "platform.tenant_admin.invited:succeeded",
        "platform.tenant.created:done",
      ]);
      // The super admin on the platform rows; the chain opening is the system's.
      for (const r of rows) {
        expect([r.actor_kind, r.actor_id]).toEqual(
          r.a.startsWith("audit.") ? ["system", null] : ["person", superAdminId],
        );
      }
      const requested = rows.find((r) => r.a === "platform.tenant_admin.invited:requested");
      const chain = await tenantRows(issued.tenantId);
      expect(chain.map((r) => [r.action, r.actor_kind])).toEqual([
        ["audit.chain.opened", "system"],
        ["users.tenant_admin.platform_invited", "system"],
        ["users.role_grant.granted", "system"],
      ]);
      expect(chain[1]?.details).toMatchObject({
        person_id: issued.personId,
        platform_seq: requested?.seq,
        outcome: "invited",
      });

      const orgs = await orgsWithAlias(alias);
      expect(orgs).toHaveLength(1);
      const members = (
        await admin.get<{ email: string }[]>(`${R}/organizations/${orgs[0]?.id}/members`)
      ).body;
      expect(members.map((m) => m.email)).toEqual([admin1.email]);
    });

    it.each([
      [
        "the organization",
        (url: string, method: string) => method === "POST" && /\/organizations$/.test(url),
      ],
      ["the account", (url: string, method: string) => method === "POST" && /\/users$/.test(url)],
      // F-39 item 25a: the account exists with no password; the retry still gives a code.
      [
        "the code",
        (url: string, method: string) => method === "PUT" && url.endsWith("/reset-password"),
      ],
      [
        "the membership",
        (url: string, method: string) => method === "POST" && url.endsWith("/members"),
      ],
    ])(
      "resumes after a failure at %s: one organization, one member, then tenant-exists",
      async (_step, fail) => {
        const alias = `ptest-${unique()}`;
        const admin1 = person();
        await expect(create(ctx(), admin1, alias, DOMAINS, provisioner(fail))).rejects.toThrow(
          "failed with status 0",
        );
        const before = await one<{ status: string }>("SELECT status FROM app.tenants");
        expect(before === undefined || before.status === "provisioning").toBe(true);

        const issued = await create(ctx(), admin1, alias);
        expect(issued.code).toHaveLength(20);
        expect(
          await one("SELECT count(*)::text AS n FROM app.tenants WHERE status = 'active'"),
        ).toEqual({ n: "1" });
        const orgs = await orgsWithAlias(alias);
        expect(orgs).toHaveLength(1);
        const members = (await admin.get<unknown[]>(`${R}/organizations/${orgs[0]?.id}/members`))
          .body;
        expect(members).toHaveLength(1);
        await expectRefused(create(ctx(), admin1, alias), "tenant-exists");
      },
    );

    it("refuses to repeat a create on an active tenant, with no Keycloak write (CUJ 6)", async () => {
      const alias = `ptest-${unique()}`;
      const issued = await create(ctx(), person(), alias);
      const before = await one("SELECT * FROM app.tenants WHERE id = $1", [issued.tenantId]);
      writes = [];
      const c = ctx();
      await expectRefused(create(c, person(), alias, ["acme.example"]), "tenant-exists");
      expect(writes).toEqual([]);
      expect(await platformRows(c.requestId)).toEqual([]);
      expect(await one("SELECT * FROM app.tenants WHERE id = $1", [issued.tenantId])).toEqual(
        before,
      );
    });

    it("invites an existing account someone uses without a code, even outside the domains (D4)", async () => {
      const used = person(OUTSIDE);
      await usedAccount(used);
      const issued = await create(ctx(), used, `ptest-${unique()}`);
      expect(issued.code).toBeNull();
      expect(
        await one("SELECT status FROM app.memberships WHERE person_id = $1", [issued.personId]),
      ).toEqual({ status: "invited" });
    });

    it("refuses a new account outside the domains", async () => {
      const c = ctx();
      await expectRefused(
        create(c, person(OUTSIDE), `ptest-${unique()}`),
        "email-domain-not-allowed",
      );
      expect((await platformRows(c.requestId)).map((r) => r.a)).toContain(
        "platform.tenant_admin.invited:failed",
      );
      expect(await one("SELECT 1 FROM app.tenants WHERE status = 'active'")).toBeUndefined();
    });

    it("refuses an alias that belongs to another tenant name, with no Keycloak write", async () => {
      const alias = `ptest-${unique()}`;
      // An organization left by a create that failed after step 1.
      await expect(
        create(
          ctx(),
          person(),
          alias,
          DOMAINS,
          provisioner((url, method) => method === "POST" && /\/users$/.test(url)),
        ),
      ).rejects.toThrow();
      writes = [];
      // The tenant row is provisioning, so the name check decides.
      await expectRefused(
        service().createTenant(ctx(), {
          name: "Another Plant",
          alias,
          emailDomains: DOMAINS,
          admin: person(),
        }),
        "alias-taken",
      );
      expect(writes).toEqual([]);
    });

    it("refuses a resume with other domains (domains-differ)", async () => {
      const alias = `ptest-${unique()}`;
      const admin1 = person();
      await expect(
        create(
          ctx(),
          admin1,
          alias,
          DOMAINS,
          provisioner((url, method) => method === "POST" && url.endsWith("/members")),
        ),
      ).rejects.toThrow();
      await expectRefused(create(ctx(), admin1, alias, ["acme.example"]), "domains-differ");
      expect(await one<{ d: string[] }>("SELECT email_domains AS d FROM app.tenants")).toEqual({
        d: DOMAINS,
      });
    });

    it("refuses a domain that belongs to another tenant (domain-taken)", async () => {
      await create(ctx(), person(), `ptest-${unique()}`);
      await expectRefused(create(ctx(), person(), `ptest-${unique()}`), "domain-taken");
    });

    it("refuses a second create of one alias while the first holds its lock", async () => {
      const alias = `ptest-${unique()}`;
      const held = await platformDb.withLock(`humanagi.tenant-create:${alias}`, async () => {
        await expectRefused(create(ctx(), person(), alias), "in-progress");
        return "held";
      });
      expect(held).toBe("held");
      expect(await orgsWithAlias(alias)).toEqual([]);
    });

    it("stops with LockPoolBusy when the lock pool has no free connection", async () => {
      const small = createPlatformDb(dbConfig(role), { append, lockMax: 1 });
      try {
        const kc = provisioner();
        const s = createProvisioning({
          platformDb: small,
          keycloak: kc,
          publicOrigin: cfg.publicOrigin,
          logger,
        });
        await small.withLock(`test:${randomUUID()}`, async () => {
          await expect(
            s.createTenant(ctx(), {
              name: plantName,
              alias: `ptest-${unique()}`,
              emailDomains: DOMAINS,
              admin: person(),
            }),
          ).rejects.toBeInstanceOf(LockPoolBusy);
        });
      } finally {
        await small.close();
      }
    });
  });

  describe("inviteTenantAdmin", () => {
    /** An active tenant whose first admin has not signed in yet. */
    async function awaiting(domain = DOMAIN) {
      const alias = `ptest-${unique()}`;
      const first = person(domain);
      const issued = await create(ctx(), first, alias, [domain]);
      return { alias, first, issued };
    }

    const invite = (tenantId: string, p: Person, reason: string | null = null, c = ctx()) =>
      service().inviteTenantAdmin(c, { tenantId, admin: p, reason });

    it("re-invites the first admin: renewed, a new code, the reason on both chains", async () => {
      const { first, issued } = await awaiting();
      const c = ctx();
      const again = await invite(issued.tenantId, first, "Invitation expired", c);
      expect(again.personId).toBe(issued.personId);
      expect(again.code).toHaveLength(20);
      expect(again.code).not.toBe(issued.code);
      const requested = (await platformRows(c.requestId)).find(
        (r) => r.a === "platform.tenant_admin.invited:requested",
      );
      expect(requested?.reason).toBe("Invitation expired");
      expect(requested?.actor_id).toBe(superAdminId);
      const last = (await tenantRows(issued.tenantId)).at(-1);
      expect(last).toMatchObject({
        action: "users.tenant_admin.platform_invited",
        actor_kind: "system",
        reason: "Invitation expired",
        details: { outcome: "renewed", platform_seq: requested?.seq },
      });
    });

    it("invites a replacement email: a new invited membership", async () => {
      const { issued } = await awaiting();
      const replacement = person();
      const r = await invite(issued.tenantId, replacement);
      expect(r.personId).not.toBe(issued.personId);
      expect(
        await one("SELECT status FROM app.memberships WHERE id = $1", [r.membershipId]),
      ).toEqual({ status: "invited" });
      expect((await tenantRows(issued.tenantId)).at(-2)?.details).toMatchObject({
        outcome: "invited",
      });
    });

    it("refuses tenant-has-admins, tenant-not-found and tenant-not-active with no Keycloak write", async () => {
      const { issued } = await awaiting();
      await superuser.query(
        "UPDATE app.memberships SET status = 'active', invitation_id = NULL, invited_until = NULL WHERE person_id = $1",
        [issued.personId],
      );
      writes = [];
      await expectRefused(invite(issued.tenantId, person()), "tenant-has-admins");
      await expectRefused(invite(randomUUID(), person()), "tenant-not-found");
      // A domain belongs to one tenant (D6), so the second tenant has its own.
      const other = await awaiting(`second.${DOMAIN}`);
      await superuser.query("UPDATE app.tenants SET status = 'suspended' WHERE id = $1", [
        other.issued.tenantId,
      ]);
      writes = [];
      await expectRefused(invite(other.issued.tenantId, person()), "tenant-not-active");
      expect(writes).toEqual([]);
    });

    it("refuses with in-progress while F-31's email lock is held", async () => {
      const { first, issued } = await awaiting();
      const held = await apiDb.withEmailLock(emailKey(issued.tenantId, first.email), async () => {
        await expectRefused(invite(issued.tenantId, first), "in-progress");
        return "held";
      });
      expect(held).toBe("held");
    });
  });

  describe("listTenants", () => {
    it("lists tenants with their alias and first-admin state, and logs a stuck one", async () => {
      const { alias, issued } = await (async () => {
        const a = `ptest-${unique()}`;
        return { alias: a, issued: await create(ctx(), person(), a) };
      })();
      const stuckAlias = `ptest-${unique()}`;
      await expect(
        create(
          ctx(),
          person(),
          stuckAlias,
          ["stuck.example"],
          provisioner((url, method) => method === "POST" && url.endsWith("/members")),
        ),
      ).rejects.toThrow();
      const later = () => new Date(Date.now() + 2 * 3_600_000);
      const list = await service(provisioner(), later).listTenants(ctx());
      expect(list.find((t) => t.tenantId === issued.tenantId)).toMatchObject({
        alias,
        status: "active",
        emailDomains: DOMAINS,
        awaitingFirstAdmin: true,
      });
      const stuck = list.find((t) => t.alias === stuckAlias);
      expect(stuck?.status).toBe("provisioning");
      expect(logLines.join("\n")).toContain('"event":"provision.tenant_stuck"');
      expect(logLines.join("\n")).toContain(stuck?.tenantId ?? "missing");
    });
  });
});

describe("the command line's other commands (humanagi_platform)", () => {
  let platformDb: PlatformDb;
  beforeAll(() => {
    platformDb = createPlatformDb(dbConfig("humanagi_platform"), { lockMax: 1 });
  });
  afterAll(async () => {
    await platformDb.close();
  });

  const service = (kc = provisioner()) =>
    createProvisioning({
      platformDb,
      keycloak: kc,
      publicOrigin: cfg.publicOrigin,
      codeTtlS: 3600,
      logger,
    });
  const cli = (command: string): PlatformContext => ({
    requestId: `cli:${command}:${randomUUID()}`,
    actor: { kind: "system" },
  });

  describe("tenant:set-email-domains", () => {
    it("replaces the domains, and refuses an unknown alias", async () => {
      const alias = `ptest-${unique()}`;
      const issued = await service().createTenant(cli("tenant:create"), {
        name: plantName,
        alias,
        emailDomains: DOMAINS,
        admin: person(),
      });
      const set = await service().setEmailDomains(cli("tenant:set-email-domains"), alias, [
        DOMAIN,
        "acme.example",
      ]);
      expect(set.tenantId).toBe(issued.tenantId);
      expect(
        await one<{ d: string[] }>("SELECT email_domains AS d FROM app.tenants WHERE id = $1", [
          issued.tenantId,
        ]),
      ).toEqual({ d: [DOMAIN, "acme.example"] });
      await expectRefused(
        service().setEmailDomains(cli("tenant:set-email-domains"), "ptest-nobody", DOMAINS),
        "tenant-not-found",
      );
    });
  });

  describe("platform:create-super-admin", () => {
    it("creates the user, the person, the grant and the code's expiry; a rerun issues a new code", async () => {
      const p = person();
      const first = await service().createSuperAdmin(cli("platform:create-super-admin"), p);
      expect(first.link).toContain("intent=platform");
      expect(
        await one<{ n: string }>(
          "SELECT count(*)::text AS n FROM app.platform_grants WHERE person_id = $1",
          [first.personId],
        ),
      ).toEqual({ n: "1" });
      const c = cli("platform:create-super-admin");
      const second = await service().createSuperAdmin(c, p);
      expect(second.personId).toBe(first.personId);
      expect(second.code).not.toBe(first.code);
      // The super admin seeded for the console cases, and this one.
      expect(
        await one<{ n: string }>("SELECT count(*)::text AS n FROM app.platform_grants"),
      ).toEqual({ n: "2" });
      expect((await platformRows(c.requestId)).map((r) => r.a)).toContain(
        "platform.person.provisioned:done",
      );
    });
  });

  describe("person:reset-credentials", () => {
    async function addSession(personId: string): Promise<void> {
      await superuser.query(
        `INSERT INTO app.console_sessions (id_hash, person_id, authority, kc_sid, created_at, last_active_at, expires_at)
         VALUES ($1, $2, 'platform', 'kc', now(), now(), now() + interval '1 hour')`,
        [randomBytes(32), personId],
      );
    }

    it("ends the person's sessions and sets a new expiry even when Keycloak is unreachable", async () => {
      const p = person();
      const created = await service().createSuperAdmin(cli("platform:create-super-admin"), p);
      await addSession(created.personId);
      const unreachable = provisioner((url) => url.includes("/admin/realms/"));
      await expect(
        service(unreachable).resetCredentials(cli("person:reset-credentials"), p.email),
      ).rejects.toThrow();
      expect(
        await one<{ n: string }>(
          "SELECT count(*)::text AS n FROM app.console_sessions WHERE person_id = $1",
          [created.personId],
        ),
      ).toEqual({ n: "0" });
      const reset = await service().resetCredentials(cli("person:reset-credentials"), p.email);
      expect(reset.code).not.toBe(created.code);
      expect(reset.link).toContain("intent=platform");
    });

    it("refuses an unknown or ambiguous email", async () => {
      await expectRefused(
        service().resetCredentials(cli("person:reset-credentials"), email()),
        "person-not-found",
      );
      const shared = email();
      for (let i = 0; i < 2; i += 1) {
        await superuser.query(
          "INSERT INTO app.persons (keycloak_subject, display_name, email) VALUES ($1, 'Twin', $2)",
          [randomUUID(), shared],
        );
      }
      await expectRefused(
        service().resetCredentials(cli("person:reset-credentials"), shared.toUpperCase()),
        "person-ambiguous",
      );
    });
  });
});
