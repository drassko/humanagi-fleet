// The provisioning service against the dev stack's Keycloak and database
// (F-04, Technical Plan §8; plan item 17). Runs in api-test after `pnpm dev`.
// Synthetic people and tenants only (example.test addresses).
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@humanagi/shared";
import { loadRealmConfig } from "../../src/config.js";
import { createPlatformDb, type PlatformDb } from "../../src/db/platform.js";
import {
  clientCredentialsToken,
  defaultFetch,
  KeycloakAdmin,
  type Fetch,
} from "../../src/keycloak/admin-client.js";
import { PROVISIONER_CLIENT, REALM, REALM_ADMIN_CLIENT } from "../../src/keycloak/realm/spec.js";
import { createProvisioning, ProvisionRefused } from "../../src/provision/service.js";
import { resetTenantTables } from "../db/fixtures/synthetic/tenants.js";
import { connect, dbConfig } from "../db/support/connections.js";

const cfg = loadRealmConfig(process.env);
const R = `/${REALM}`;
let superuser: pg.Client;
let platformDb: PlatformDb;
let admin: KeycloakAdmin;
const logger = createLogger("api-test");

const unique = () => randomUUID().slice(0, 8);
let plantName = "";
const email = () => `synthetic-${unique()}@provision.example.test`;
/** The tenants' email domains (F-31): the synthetic admins' addresses are in it. */
const DOMAINS = ["provision.example.test"];
const person = () => ({ email: email(), firstName: "Synthetic", lastName: "Admin" });

/** A Keycloak client for provisioning; `fail` decides which calls throw (failure injection). */
function provisioner(fail: (url: string, method: string) => boolean = () => false): KeycloakAdmin {
  const fetchImpl: Fetch = (url, init) =>
    fail(url, init.method)
      ? Promise.reject(new Error("injected failure"))
      : defaultFetch(url, init);
  return new KeycloakAdmin(
    cfg.keycloakUrl,
    clientCredentialsToken(cfg.keycloakUrl, REALM, PROVISIONER_CLIENT, cfg.provisionerSecret),
    fetchImpl,
  );
}

const service = (kc = provisioner()) =>
  createProvisioning({
    platformDb,
    keycloak: kc,
    publicOrigin: cfg.publicOrigin,
    codeTtlS: 3600,
    logger,
  });

async function one<T extends object>(sql: string, params: unknown[] = []): Promise<T | undefined> {
  return (await superuser.query<T>(sql, params)).rows[0];
}

async function platformActions(): Promise<string[]> {
  const rows = await superuser.query<{ a: string }>(
    "SELECT action || ':' || stage AS a FROM app.platform_audit_events WHERE request_id LIKE 'cli:%' ORDER BY seq",
  );
  return rows.rows.map((r) => r.a);
}

beforeAll(async () => {
  superuser = await connect("postgres");
  platformDb = createPlatformDb(dbConfig("humanagi_platform"));
  admin = new KeycloakAdmin(
    cfg.keycloakUrl,
    clientCredentialsToken(cfg.keycloakUrl, "master", REALM_ADMIN_CLIENT, cfg.realmAdminSecret),
  );
});

afterAll(async () => {
  await platformDb.close();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  plantName = `Synthetic Plant ${unique()}`;
});

afterEach(async () => {
  // Remove the synthetic Keycloak objects this file created.
  const users = (
    await admin.get<{ id: string; email?: string }[]>(
      `${R}/users?email=provision.example.test&max=200`,
    )
  ).body;
  for (const u of users) await admin.delete(`${R}/users/${u.id}`, undefined, [204, 404]);
  const orgs = (
    await admin.get<{ id: string; alias: string }[]>(`${R}/organizations?first=0&max=1000`)
  ).body;
  for (const o of orgs.filter((x) => x.alias.startsWith("ptest-"))) {
    await admin.delete(`${R}/organizations/${o.id}`, undefined, [204, 404]);
  }
});

describe("tenant:create", () => {
  it("creates the organization, the tenant, its chain and the first admin, then activates it", async () => {
    const alias = `ptest-${unique()}`;
    const admin1 = person();
    const issued = await service().createTenant(plantName, alias, admin1, DOMAINS);
    expect(issued.link).toBe(
      `${cfg.publicOrigin}/v1/auth/login?intent=tenant&org=${alias}&login_hint=${encodeURIComponent(admin1.email)}&step_up=1`,
    );
    expect(issued.code).toHaveLength(20);
    const tenant = await one<{ status: string }>("SELECT status FROM app.tenants WHERE id = $1", [
      issued.tenantId,
    ]);
    expect(tenant?.status).toBe("active");
    expect(
      await one<{ status: string }>("SELECT status FROM app.memberships WHERE person_id = $1", [
        issued.personId,
      ]),
    ).toEqual({ status: "active" });
    const expires = await one<{ code_expires_at: Date }>(
      "SELECT code_expires_at FROM app.persons WHERE id = $1",
      [issued.personId],
    );
    expect(expires?.code_expires_at.getTime()).toBe(issued.codeExpiresAt.getTime());
    expect(await platformActions()).toEqual([
      "platform.tenant.requested:requested",
      "platform.tenant.requested:succeeded",
      "audit.tenant_chain.opened:done",
      "platform.tenant.registered:done",
      // F-31: the tenant's email domains, recorded with the tenant row.
      "platform.tenant.email_domains_set:done",
      "platform.tenant_admin.invited:requested",
      "platform.tenant_admin.invited:succeeded",
      "platform.person.provisioned:done",
      "platform.tenant.created:done",
    ]);
    const orgs = (
      await admin.get<{ id: string; alias: string }[]>(`${R}/organizations?first=0&max=1000`)
    ).body.filter((o) => o.alias === alias);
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
    [
      "the membership",
      (url: string, method: string) => method === "POST" && url.endsWith("/members"),
    ],
  ])(
    "resumes after a failure at %s: one organization, one member, a new code",
    async (_step, fail) => {
      const alias = `ptest-${unique()}`;
      const admin1 = person();
      await expect(
        service(provisioner(fail)).createTenant(plantName, alias, admin1, DOMAINS),
      ).rejects.toThrow("failed with status 0");
      const before = await one<{ status: string }>("SELECT status FROM app.tenants");
      expect(before === undefined || before.status === "provisioning").toBe(true);

      const issued = await service().createTenant(plantName, alias, admin1, DOMAINS);
      expect(
        await one<{ n: string }>(
          "SELECT count(*)::text AS n FROM app.tenants WHERE status = 'active'",
        ),
      ).toEqual({ n: "1" });
      const orgs = (
        await admin.get<{ id: string; alias: string }[]>(`${R}/organizations?first=0&max=1000`)
      ).body.filter((o) => o.alias === alias);
      expect(orgs).toHaveLength(1);
      const members = (await admin.get<unknown[]>(`${R}/organizations/${orgs[0]?.id}/members`))
        .body;
      expect(members).toHaveLength(1);
      const again = await service().createTenant(plantName, alias, admin1, DOMAINS);
      expect(again.code).not.toBe(issued.code);
      expect(again.personId).toBe(issued.personId);
    },
  );

  it("refuses an existing account that the command did not create", async () => {
    const taken = person();
    await admin.post(`${R}/users`, {
      username: taken.email,
      email: taken.email,
      firstName: "Existing",
      lastName: "Person",
      enabled: true,
    });
    await expect(
      service().createTenant(plantName, `ptest-${unique()}`, taken, DOMAINS),
    ).rejects.toBeInstanceOf(ProvisionRefused);
    expect(await one("SELECT 1 FROM app.tenants WHERE status = 'active'")).toBeUndefined();
  });

  it("refuses an alias that belongs to another tenant name", async () => {
    const alias = `ptest-${unique()}`;
    await service().createTenant(plantName, alias, person(), DOMAINS);
    await expect(
      service().createTenant("Another Plant", alias, person(), DOMAINS),
    ).rejects.toBeInstanceOf(ProvisionRefused);
  });
});

describe("tenant:create's email domains (F-31)", () => {
  it("refuses a first admin outside the domains, and tenant:set-email-domains replaces them", async () => {
    await expect(
      service().createTenant(plantName, `ptest-${unique()}`, person(), ["other.example.test"]),
    ).rejects.toBeInstanceOf(ProvisionRefused);
    const alias = `ptest-${unique()}`;
    const issued = await service().createTenant(plantName, alias, person(), DOMAINS);
    const set = await service().setEmailDomains(alias, ["provision.example.test", "acme.example"]);
    expect(set.tenantId).toBe(issued.tenantId);
    expect(
      await one<{ d: string[] }>("SELECT email_domains AS d FROM app.tenants WHERE id = $1", [
        issued.tenantId,
      ]),
    ).toEqual({ d: ["provision.example.test", "acme.example"] });
    await expect(service().setEmailDomains("ptest-nobody", DOMAINS)).rejects.toBeInstanceOf(
      ProvisionRefused,
    );
  });

  it("refuses an existing account someone uses, even one this command once created", async () => {
    const alias = `ptest-${unique()}`;
    const p = person();
    const first = await service().createTenant(plantName, alias, p, DOMAINS);
    // The admin sets their own password: the account is used from now on.
    const users = (
      await admin.get<{ id: string }[]>(
        `${R}/users?email=${encodeURIComponent(p.email)}&exact=true`,
      )
    ).body;
    const id = users[0]?.id ?? "";
    await admin.put(`${R}/users/${id}/reset-password`, {
      type: "password",
      value: `Own-${randomUUID()}`,
      temporary: false,
    });
    await expect(service().createTenant(plantName, alias, p, DOMAINS)).rejects.toBeInstanceOf(
      ProvisionRefused,
    );
    expect(first.tenantId).toBeDefined();
  });
});

describe("platform:create-super-admin", () => {
  it("creates the user, the person, the grant and the code's expiry; a rerun issues a new code", async () => {
    const p = person();
    const first = await service().createSuperAdmin(p);
    expect(first.link).toContain("intent=platform");
    expect(
      await one<{ n: string }>(
        "SELECT count(*)::text AS n FROM app.platform_grants WHERE person_id = $1",
        [first.personId],
      ),
    ).toEqual({ n: "1" });
    const second = await service().createSuperAdmin(p);
    expect(second.personId).toBe(first.personId);
    expect(second.code).not.toBe(first.code);
    expect(await one<{ n: string }>("SELECT count(*)::text AS n FROM app.platform_grants")).toEqual(
      {
        n: "1",
      },
    );
    expect(await platformActions()).toContain("platform.super_admin.granted:done");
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
    const created = await service().createSuperAdmin(p);
    await addSession(created.personId);
    const unreachable = provisioner((url) => url.includes("/admin/realms/"));
    await expect(service(unreachable).resetCredentials(p.email)).rejects.toThrow();
    expect(
      await one<{ n: string }>(
        "SELECT count(*)::text AS n FROM app.console_sessions WHERE person_id = $1",
        [created.personId],
      ),
    ).toEqual({ n: "0" });
    const reset = await service().resetCredentials(p.email);
    expect(reset.code).not.toBe(created.code);
    expect(reset.link).toContain("intent=platform");
  });

  it("refuses an unknown or ambiguous email", async () => {
    await expect(service().resetCredentials(email())).rejects.toBeInstanceOf(ProvisionRefused);
    const shared = email();
    for (let i = 0; i < 2; i += 1) {
      await superuser.query(
        "INSERT INTO app.persons (keycloak_subject, display_name, email) VALUES ($1, 'Twin', $2)",
        [randomUUID(), shared],
      );
    }
    await expect(service().resetCredentials(shared.toUpperCase())).rejects.toBeInstanceOf(
      ProvisionRefused,
    );
  });
});
