// Synthetic test data (CLAUDE.md §5.2): tenants and people under example.test; not real data.
/**
 * The super admin's tenant routes end to end (F-39 plan item 33): `api`'s
 * routes over the real database, an in-process broker running the provisioning
 * service as `humanagi_provisioner` with the provisioning append, and the dev
 * stack's Keycloak. The routes declare `audit: "none"`, so this file checks the
 * rows the broker's transactions write: the platform chain under `api`'s
 * request ID with the super admin as actor, and the tenant chain as `system`
 * pointing at the platform row. Runs in api-test after `pnpm dev`.
 */
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadRealmConfig } from "../../src/config.js";
import { createPlatformDb, type PlatformDb } from "../../src/db/platform.js";
import { clientCredentialsToken, KeycloakAdmin } from "../../src/keycloak/admin-client.js";
import { PROVISIONER_CLIENT, REALM, REALM_ADMIN_CLIENT } from "../../src/keycloak/realm/spec.js";
import { PROBLEM_TYPES } from "../../src/plugins/problem.js";
import { inProcessBroker } from "../../src/provision/broker-client.js";
import { createProvisioning } from "../../src/provision/service.js";
import { dbConfig } from "../db/support/connections.js";
import { usersHarness, type UsersHarness } from "./harness.js";

const cfg = loadRealmConfig(process.env);
const R = `/${REALM}`;
const DOMAIN = "ptenants.example.test";
const PREFIX = "pttest-";
const unique = () => randomUUID().slice(0, 8);
const quiet = createLogger("provision-broker", new Writable({ write: (_c, _e, cb) => cb() }));

let h: UsersHarness;
let platformDb: PlatformDb;
let admin: KeycloakAdmin;
let superAdmin = "";
let headers: Record<string, string> = {};

beforeAll(async () => {
  admin = new KeycloakAdmin(
    cfg.keycloakUrl,
    clientCredentialsToken(cfg.keycloakUrl, "master", REALM_ADMIN_CLIENT, cfg.realmAdminSecret),
  );
  platformDb = createPlatformDb(dbConfig("humanagi_provisioner"), {
    lockMax: 2,
    applicationName: "humanagi-broker-test",
    append: "provisioning",
  });
  const kc = new KeycloakAdmin(
    cfg.keycloakUrl,
    clientCredentialsToken(cfg.keycloakUrl, REALM, PROVISIONER_CLIENT, cfg.provisionerSecret),
  );
  const provisioning = createProvisioning({
    platformDb,
    keycloak: kc,
    publicOrigin: cfg.publicOrigin,
    logger: quiet,
  });
  h = await usersHarness({ users: { broker: inProcessBroker(kc, provisioning) } });
});

afterAll(async () => {
  await h.close();
  await platformDb.close();
});

beforeEach(async () => {
  await h.reset();
  const row = await h.superuser.query<{ id: string }>(
    "INSERT INTO app.persons (keycloak_subject, display_name) VALUES ($1, 'Super Admin (synthetic)') RETURNING id",
    [`subject-${randomUUID()}`],
  );
  superAdmin = row.rows[0]?.id ?? "";
  await h.superuser.query(
    "INSERT INTO app.platform_grants (person_id, role) VALUES ($1, 'super_admin')",
    [superAdmin],
  );
  headers = await h.platformSession(superAdmin);
});

afterEach(async () => {
  const users = (await admin.get<{ id: string }[]>(`${R}/users?email=${DOMAIN}&max=200`)).body;
  for (const u of users) await admin.delete(`${R}/users/${u.id}`, undefined, [204, 404]);
  const orgs = (
    await admin.get<{ id: string; alias: string }[]>(`${R}/organizations?first=0&max=1000`)
  ).body;
  for (const o of orgs.filter((x) => x.alias.startsWith(PREFIX))) {
    await admin.delete(`${R}/organizations/${o.id}`, undefined, [204, 404]);
  }
});

const adminPerson = () => ({
  email: `synthetic-${unique()}@${DOMAIN}`,
  firstName: "Synthetic",
  lastName: "Admin",
});

function post(url: string, payload: object, requestId = randomUUID()) {
  return h.inject({
    method: "POST",
    url,
    headers: { ...headers, "x-request-id": requestId },
    payload,
  });
}

async function createTenant(alias = `${PREFIX}${unique()}`, requestId = randomUUID()) {
  const body = {
    name: `Synthetic Plant ${alias}`,
    alias,
    emailDomains: [DOMAIN],
    admin: adminPerson(),
  };
  const res = await post("/v1/platform/tenants", body, requestId);
  return { res, body, requestId };
}

async function platformRows(requestId: string) {
  return (
    await h.superuser.query<{
      a: string;
      actor_kind: string;
      actor_id: string | null;
      reason: string | null;
    }>(
      `SELECT action || ':' || stage AS a, actor_kind, actor_id, reason
       FROM app.platform_audit_events e WHERE request_id = $1 ORDER BY e.seq`,
      [requestId],
    )
  ).rows;
}

async function tenantRows(tenantId: string) {
  return (
    await h.superuser.query<{
      action: string;
      actor_kind: string;
      request_id: string;
      reason: string | null;
      details: Record<string, unknown>;
    }>(
      "SELECT action, actor_kind, request_id, reason, details FROM app.audit_events WHERE tenant_id = $1 ORDER BY seq",
      [tenantId],
    )
  ).rows;
}

async function listed(tenantId: string) {
  const res = await h.inject({ method: "GET", url: "/v1/platform/tenants", headers });
  expect(res.statusCode).toBe(200);
  return res
    .json<{ items: { tenantId: string; status: string; awaitingFirstAdmin: boolean }[] }>()
    .items.find((t) => t.tenantId === tenantId);
}

/** The first admin's first sign-in activates the membership (F-31 §7). */
async function activate(tenantId: string) {
  await h.superuser.query(
    "UPDATE app.memberships SET status = 'active', invitation_id = NULL, invited_until = NULL, code_voided_at = NULL WHERE tenant_id = $1",
    [tenantId],
  );
}

describe("POST /v1/platform/tenants", () => {
  it("creates the tenant and its invited first admin, recorded under api's request ID", async () => {
    const { res, requestId } = await createTenant();
    expect(res.statusCode).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const out = res.json<{ tenantId: string; code: string; link: string }>();
    expect(out.code).toHaveLength(20);

    const platform = await platformRows(requestId);
    expect(platform.map((r) => r.a)).toEqual([
      "platform.tenant.requested:requested",
      "platform.tenant.requested:succeeded",
      "audit.tenant_chain.opened:done",
      "platform.tenant.registered:done",
      "platform.tenant.email_domains_set:done",
      "platform.tenant_admin.invited:requested",
      "platform.person.provisioned:done",
      "platform.tenant_admin.invited:succeeded",
      "platform.tenant.created:done",
    ]);
    // The super admin on the platform rows; the chain opening is the system's.
    for (const r of platform) {
      expect([r.a, r.actor_kind, r.actor_id]).toEqual(
        r.a.startsWith("audit.") ? [r.a, "system", null] : [r.a, "person", superAdmin],
      );
    }

    const tenant = await tenantRows(out.tenantId);
    expect(tenant.map((r) => r.action)).toEqual([
      "audit.chain.opened",
      "users.tenant_admin.platform_invited",
      "users.role_grant.granted",
    ]);
    expect(tenant.every((r) => r.actor_kind === "system")).toBe(true);
    const invited = tenant[1];
    expect(invited?.request_id).toBe(requestId);
    expect(invited?.details).toMatchObject({ outcome: "invited" });
    expect(typeof invited?.details["platform_seq"]).toBe("string");

    expect(await listed(out.tenantId)).toMatchObject({
      status: "active",
      awaitingFirstAdmin: true,
    });
  });

  it("refuses a repeat of an active tenant with tenant-exists and changes nothing (CUJ 6)", async () => {
    const alias = `${PREFIX}${unique()}`;
    const first = await createTenant(alias);
    const tenantId = first.res.json<{ tenantId: string }>().tenantId;
    const before = await tenantRows(tenantId);

    const again = await post("/v1/platform/tenants", { ...first.body, admin: adminPerson() });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ type: PROBLEM_TYPES["tenant-exists"].type });
    expect(await tenantRows(tenantId)).toEqual(before);
  });

  it("refuses an admin email holding a platform grant, writing nothing", async () => {
    const email = `synthetic-${unique()}@${DOMAIN}`;
    await h.superuser.query("UPDATE app.persons SET email = $2 WHERE id = $1", [superAdmin, email]);
    const requestId = randomUUID();
    const res = await post(
      "/v1/platform/tenants",
      {
        name: "Synthetic Plant refused",
        alias: `${PREFIX}${unique()}`,
        emailDomains: [DOMAIN],
        admin: { email: email.toUpperCase(), firstName: "Super", lastName: "Admin" },
      },
      requestId,
    );
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES.forbidden.type });
    expect(await platformRows(requestId)).toEqual([]);
  });
});

describe("POST /v1/platform/tenants/:tenantId/admins", () => {
  it("re-invites the first admin with the reason on both chains, then refuses once an admin is active", async () => {
    const { res } = await createTenant();
    const tenantId = res.json<{ tenantId: string }>().tenantId;
    const reason = "Recover the first admin's code after a timeout";
    const requestId = randomUUID();

    const again = await post(
      `/v1/platform/tenants/${tenantId}/admins`,
      { admin: adminPerson(), reason },
      requestId,
    );
    expect(again.statusCode).toBe(201);
    expect(again.headers["cache-control"]).toBe("no-store");
    expect(again.json<{ code: string }>().code).toHaveLength(20);

    const platform = await platformRows(requestId);
    expect(platform.find((r) => r.a === "platform.tenant_admin.invited:requested")).toMatchObject({
      actor_kind: "person",
      actor_id: superAdmin,
      reason,
    });
    const tenant = (await tenantRows(tenantId)).filter((r) => r.request_id === requestId);
    expect(tenant.find((r) => r.action === "users.tenant_admin.platform_invited")).toMatchObject({
      actor_kind: "system",
      reason,
    });

    await activate(tenantId);
    expect(await listed(tenantId)).toMatchObject({ awaitingFirstAdmin: false });
    const refused = await post(`/v1/platform/tenants/${tenantId}/admins`, {
      admin: adminPerson(),
      reason: null,
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ type: PROBLEM_TYPES["tenant-has-admins"].type });
  });

  it("answers not-found for an unknown tenant", async () => {
    const res = await post(`/v1/platform/tenants/${randomUUID()}/admins`, {
      admin: adminPerson(),
      reason: null,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["not-found"].type });
  });
});
