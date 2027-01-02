// Synthetic test data (CLAUDE.md §5.2): tenants, sites and people under example.test; not real data.
/**
 * Sign-in and sessions against the dev stack's Keycloak and PostgreSQL (F-04,
 * Technical Plan §14; plan item 27). Runs in api-test after `pnpm dev`.
 * Outcomes that need a browser (Keycloak's error, the step-up legs,
 * stale_authentication) are covered by src/auth tests and the end-to-end tests.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type { FastifyInstance, InjectOptions } from "fastify";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NO_AUDIT_ROUTES } from "../../src/audit/no-audit-routes.js";
import type { Oidc } from "../../src/auth/oidc.js";
import { hashSessionId } from "../../src/auth/session.js";
import { startSweeper } from "../../src/auth/sweeper.js";
import { createDb, type Db } from "../../src/db/index.js";
import { createPlatformDb, type PlatformDb } from "../../src/db/platform.js";
import { clientCredentialsToken, KeycloakAdmin } from "../../src/keycloak/admin-client.js";
import { PROVISIONER_CLIENT } from "../../src/keycloak/realm/spec.js";
import { PROBLEM_TYPES } from "../../src/plugins/problem.js";
import { listRoutes } from "../../src/plugins/route-registry.js";
import { createProvisioning } from "../../src/provision/service.js";
import { buildServer } from "../../src/server.js";
import {
  resetTenantTables,
  SEED,
  seedGrant,
  seedMembership,
  seedRobot,
  seedSite,
  seedTenant,
} from "../db/fixtures/synthetic/tenants.js";
import { connect, dbConfig } from "../db/support/connections.js";
import {
  authCfg,
  cleanupKeycloak,
  createOrg,
  createUser,
  personFor,
  realmAdmin,
  realmCfg,
  sessionCookie,
  signInWithTokens,
  stackOidc,
  type TestUser,
} from "../support/sessions.js";

let superuser: pg.Client;
let platform: pg.Client;
let platformDb: PlatformDb;
let db: Db;
let admin: KeycloakAdmin;
let oidc: Oidc;
let app: FastifyInstance;
let clock: Date;

const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };
const quiet = () => createLogger("api", new Writable({ write: (_c, _e, cb) => cb() }));
const now = () => clock;

function testRoutes(a: FastifyInstance) {
  a.get("/v1/test/sites", { config: { auth: { authority: "tenant" }, audit: "none" } }, (req) =>
    req.tenantTx(async (q) =>
      (await q.query<{ id: string }>("SELECT id FROM app.sites ORDER BY id")).map((r) => r.id),
    ),
  );
  a.get(
    "/v1/test/users",
    {
      config: {
        auth: {
          authority: "tenant",
          capability: { name: "users.manage", level: "tenant" },
          mfa: true,
        },
        audit: "none",
      },
    },
    (req) => req.tenantTx(() => Promise.resolve({ ok: true })),
  );
  a.get(
    "/v1/test/platform",
    { config: { auth: { authority: "platform", mfa: true }, audit: "none" } },
    () => ({
      ok: true,
    }),
  );
}

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  platformDb = createPlatformDb(dbConfig("humanagi_platform"));
  db = createDb(dbConfig("humanagi_api"));
  admin = realmAdmin();
  oidc = stackOidc();
  app = await buildServer({
    config: { nodeEnv: "test", auth: authCfg },
    db,
    oidc,
    logger: quiet(),
    now,
    noAuditRoutes: NO_AUDIT_ROUTES,
    routes: testRoutes,
    // F-13: map imports sign an upload; signing opens no connection.
    objectStore: {
      endpoint: "https://objectstore:9000",
      bucket: "humanagi",
      accessKey: "access-synthetic",
      secretKey: "secret-synthetic",
    },
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await cleanupKeycloak(admin);
  await db.close();
  await platformDb.close();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  clock = new Date();
  await resetTenantTables(superuser);
});

afterEach(async () => {
  await cleanupKeycloak(admin);
});

/** A tenant with a Keycloak organization and one site. */
async function tenant(status = "active") {
  const org = await createOrg(admin);
  const tenantId = await seedTenant(platform, `Synthetic ${org.alias}`, org.orgId);
  if (status !== "active")
    await superuser.query("UPDATE app.tenants SET status = $2 WHERE id = $1", [tenantId, status]);
  const siteId = await db.tx(
    { tenantId, requestId: `test-${org.alias}`, actor: { kind: "system" } },
    (q) => seedSite(q, tenantId, "Site 1"),
    SEED,
  );
  return { ...org, tenantId, siteId };
}

type Role = "tenant_admin" | "site_manager" | "viewer";

/** A user in the tenant's organization, with a membership and grants. */
async function member(
  t: { orgId: string; tenantId: string; siteId: string },
  role: Role | null,
  membership: "active" | "suspended" | null = "active",
): Promise<TestUser & { personId: string }> {
  const user = await createUser(admin, t.orgId);
  const personId = await personFor(db, user, oidc);
  if (membership !== null) {
    await db.tx(
      { tenantId: t.tenantId, requestId: `test-${personId}`, actor: { kind: "system" } },
      async (q) => {
        await seedMembership(q, t.tenantId, personId, membership);
        if (role !== null)
          await seedGrant(q, t.tenantId, personId, role, role === "site_manager" ? t.siteId : null);
      },
      SEED,
    );
  }
  return { ...user, personId };
}

async function superAdmin(): Promise<TestUser & { personId: string }> {
  const user = await createUser(admin);
  const personId = await personFor(db, user, oidc);
  await platform.query(
    "INSERT INTO app.platform_grants (person_id, role) VALUES ($1, 'super_admin')",
    [personId],
  );
  return { ...user, personId };
}

const deps = () => ({ db, oidc, superuser, now });

function inject(cookie: string | null, context: string | null, options: InjectOptions) {
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string> | undefined),
  };
  if (cookie !== null) headers["cookie"] = `__Host-hf_session=${cookie}`;
  if (context !== null) headers["x-hf-context"] = context;
  return app.inject({ ...options, headers });
}

describe("the outcome table with real tokens", () => {
  it("creates a tenant session for an active member", async () => {
    const t = await tenant();
    const user = await member(t, "viewer");
    const result = await signInWithTokens(deps(), user, "auto");
    expect(result).toMatchObject({
      kind: "session",
      session: { authority: "tenant", tenantId: t.tenantId, orgAlias: t.alias, stepUpAt: null },
    });
  });

  it("asks a tenant admin for the second factor", async () => {
    const t = await tenant();
    const user = await member(t, "tenant_admin");
    expect(await signInWithTokens(deps(), user, "tenant", t.alias)).toMatchObject({
      kind: "step-up",
      person: user.personId,
      org: t.alias,
      loginHint: user.email,
    });
  });

  it.each<[string, () => Promise<{ user: TestUser; intent: "auto" | "platform"; reason: string }>]>(
    [
      [
        "a tenant still provisioning",
        async () => ({
          user: await member(await tenant("provisioning"), "viewer"),
          intent: "auto",
          reason: "tenant_unavailable",
        }),
      ],
      [
        "a suspended tenant",
        async () => ({
          user: await member(await tenant("suspended"), "viewer"),
          intent: "auto",
          reason: "tenant_unavailable",
        }),
      ],
      [
        "an organization unknown to the platform",
        async () => ({
          user: await createUser(admin, (await createOrg(admin)).orgId),
          intent: "auto",
          reason: "tenant_unavailable",
        }),
      ],
      [
        "a person in no organization",
        async () => ({ user: await createUser(admin), intent: "auto", reason: "no_organization" }),
      ],
      [
        "a member of an organization without a membership",
        async () => ({
          user: await member(await tenant(), null, null),
          intent: "auto",
          reason: "no_membership",
        }),
      ],
      [
        "a suspended membership",
        async () => ({
          user: await member(await tenant(), "viewer", "suspended"),
          intent: "auto",
          reason: "no_membership",
        }),
      ],
      [
        "the platform without the grant",
        async () => ({
          user: await createUser(admin),
          intent: "platform",
          reason: "no_platform_access",
        }),
      ],
    ],
  )("refuses %s", async (_name, setup) => {
    const { user, intent, reason } = await setup();
    expect(await signInWithTokens(deps(), user, intent)).toEqual({ kind: "refused", reason });
    expect((await superuser.query("SELECT 1 FROM app.console_sessions")).rowCount).toBe(0);
  });

  it("refuses a one-time code past its expiry for any intent, and clears one within it", async () => {
    const t = await tenant();
    const user = await member(t, "viewer");
    await superuser.query("UPDATE app.persons SET code_expires_at = $2 WHERE id = $1", [
      user.personId,
      new Date(clock.getTime() - 1000),
    ]);
    for (const intent of ["auto", "platform"] as const) {
      expect(await signInWithTokens(deps(), user, intent)).toEqual({
        kind: "refused",
        reason: "code_expired",
      });
    }
    await superuser.query("UPDATE app.persons SET code_expires_at = $2 WHERE id = $1", [
      user.personId,
      new Date(clock.getTime() + 60_000),
    ]);
    expect((await signInWithTokens(deps(), user, "auto")).kind).toBe("session");
    const row = await superuser.query("SELECT code_expires_at FROM app.persons WHERE id = $1", [
      user.personId,
    ]);
    expect(row.rows[0]).toEqual({ code_expires_at: null });
  });

  it("creates a platform session for a super admin", async () => {
    const user = await superAdmin();
    expect(await signInWithTokens(deps(), user, "platform")).toMatchObject({
      kind: "session",
      session: { authority: "platform", tenantId: null, orgAlias: null },
    });
  });
});

describe("sessions through the API", () => {
  it("answers /v1/me with the tenant's name and alias from the database", async () => {
    const t = await tenant();
    const user = await member(t, "viewer");
    const cookie = await sessionCookie(deps(), user, "auto");
    const res = await inject(cookie, `tenant:${t.tenantId}`, { method: "GET", url: "/v1/me" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      person: { id: user.personId, name: "Synthetic Person", email: user.email },
      platform: { roles: [] },
      tenant: {
        id: t.tenantId,
        name: `Synthetic ${t.alias}`,
        alias: t.alias,
        grants: [{ role: "viewer", siteId: null }],
      },
      settings: null,
    });
  });

  it("stores settings for the session's person, through the API", async () => {
    const t = await tenant();
    const user = await member(t, "viewer");
    const ctx = `tenant:${t.tenantId}`;
    const cookie = await sessionCookie(deps(), user, "auto");
    const put = await inject(cookie, ctx, {
      method: "PUT",
      url: "/v1/me/settings",
      headers: SAME_ORIGIN,
      payload: { theme: "light", navCollapsed: true },
    });
    expect(put.statusCode).toBe(204);
    // Another session of the same person sees them.
    const other = await sessionCookie(deps(), user, "auto");
    const res = await inject(other, ctx, { method: "GET", url: "/v1/me" });
    expect(res.json()).toMatchObject({ settings: { theme: "light", navCollapsed: true } });
  });

  it("keeps two tenants' sessions apart, and refuses another tab's context", async () => {
    const a = await tenant();
    const b = await tenant();
    const ca = await sessionCookie(deps(), await member(a, "viewer"), "auto");
    const cb = await sessionCookie(deps(), await member(b, "viewer"), "auto");
    expect(
      (await inject(ca, `tenant:${a.tenantId}`, { method: "GET", url: "/v1/test/sites" })).json(),
    ).toEqual([a.siteId]);
    expect(
      (await inject(cb, `tenant:${b.tenantId}`, { method: "GET", url: "/v1/test/sites" })).json(),
    ).toEqual([b.siteId]);
    const crossed = await inject(ca, `tenant:${b.tenantId}`, {
      method: "GET",
      url: "/v1/test/sites",
    });
    expect(crossed.statusCode).toBe(409);
    expect(crossed.json()).toMatchObject({ type: PROBLEM_TYPES["session-changed"].type });
  });

  it("asks for a recent second factor on an admin route (injected window)", async () => {
    const t = await tenant();
    const user = await member(t, "tenant_admin");
    const ctx = `tenant:${t.tenantId}`;
    const without = await sessionCookie(deps(), user, "auto");
    const res = await inject(without, ctx, { method: "GET", url: "/v1/test/users" });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["step-up-required"].type });

    const fresh = await sessionCookie(deps(), user, "auto", { stepUpAt: clock });
    expect((await inject(fresh, ctx, { method: "GET", url: "/v1/test/users" })).statusCode).toBe(
      200,
    );
    const old = await sessionCookie(deps(), user, "auto", {
      stepUpAt: new Date(clock.getTime() - (authCfg.mfaMaxAgeS + 1) * 1000),
    });
    expect((await inject(old, ctx, { method: "GET", url: "/v1/test/users" })).statusCode).toBe(403);
  });

  it("refuses a membership suspended during the session on the next request", async () => {
    const t = await tenant();
    const user = await member(t, "tenant_admin");
    // A second active admin, so the last-admin trigger (F-31) allows the suspension.
    await member(t, "tenant_admin");
    const ctx = `tenant:${t.tenantId}`;
    const cookie = await sessionCookie(deps(), user, "auto", { stepUpAt: clock });
    expect((await inject(cookie, ctx, { method: "GET", url: "/v1/test/users" })).statusCode).toBe(
      200,
    );
    await superuser.query("UPDATE app.memberships SET status = 'suspended' WHERE person_id = $1", [
      user.personId,
    ]);
    const res = await inject(cookie, ctx, { method: "GET", url: "/v1/test/users" });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES.forbidden.type });
  });

  it("ends a session when its tenant is no longer active", async () => {
    const t = await tenant();
    const cookie = await sessionCookie(deps(), await member(t, "viewer"), "auto");
    await superuser.query("UPDATE app.tenants SET status = 'suspended' WHERE id = $1", [
      t.tenantId,
    ]);
    expect(
      (await inject(cookie, `tenant:${t.tenantId}`, { method: "GET", url: "/v1/me" })).statusCode,
    ).toBe(401);
    expect((await superuser.query("SELECT 1 FROM app.console_sessions")).rowCount).toBe(0);
  });

  it("ends a platform session on the next request once the grant is gone, and refuses tenant routes", async () => {
    const user = await superAdmin();
    const cookie = await sessionCookie(deps(), user, "platform", { stepUpAt: clock });
    expect(
      (await inject(cookie, "platform", { method: "GET", url: "/v1/test/platform" })).statusCode,
    ).toBe(200);
    const wrong = await inject(cookie, "platform", { method: "GET", url: "/v1/test/sites" });
    expect(wrong.json()).toMatchObject({ type: PROBLEM_TYPES["wrong-authority"].type });
    await superuser.query("DELETE FROM app.platform_grants WHERE person_id = $1", [user.personId]);
    expect(
      (await inject(cookie, "platform", { method: "GET", url: "/v1/test/platform" })).statusCode,
    ).toBe(401);
  });

  it("ends an idle session (injected clock), and the sweeper deletes ended rows", async () => {
    const t = await tenant();
    const user = await member(t, "viewer");
    const idle = await sessionCookie(deps(), user, "auto");
    const kept = await sessionCookie(deps(), user, "auto");
    clock = new Date(clock.getTime() + (authCfg.sessionIdleS + 1) * 1000);
    expect(
      (await inject(idle, `tenant:${t.tenantId}`, { method: "GET", url: "/v1/me" })).statusCode,
    ).toBe(401);
    const left = await superuser.query<{ id_hash: Buffer }>(
      "SELECT id_hash FROM app.console_sessions",
    );
    expect(left.rows.map((r) => r.id_hash.toString("hex"))).toEqual([
      hashSessionId(kept).toString("hex"),
    ]);
    const sweeper = startSweeper({ db, logger: quiet(), idleS: authCfg.sessionIdleS, now });
    expect(await sweeper.runOnce()).toBe(1);
    await sweeper.stop();
  });

  it("person:reset-credentials ends the person's sessions", async () => {
    const t = await tenant();
    const user = await member(t, "viewer");
    const cookie = await sessionCookie(deps(), user, "auto");
    const provisioning = createProvisioning({
      platformDb,
      keycloak: new KeycloakAdmin(
        realmCfg.keycloakUrl,
        clientCredentialsToken(
          realmCfg.keycloakUrl,
          "humanagi",
          PROVISIONER_CLIENT,
          realmCfg.provisionerSecret,
        ),
      ),
      publicOrigin: realmCfg.publicOrigin,
      codeTtlS: 3600,
      logger: quiet(),
    });
    await provisioning.resetCredentials(
      { requestId: `cli:person:reset-credentials:${randomUUID()}`, actor: { kind: "system" } },
      user.email,
    );
    expect(
      (await inject(cookie, `tenant:${t.tenantId}`, { method: "GET", url: "/v1/me" })).statusCode,
    ).toBe(401);
  });

  it("starts a sign-in at Keycloak's public authorization endpoint", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/auth/login?intent=platform" });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toMatch(
      new RegExp(`^${authCfg.publicOrigin}/auth/realms/humanagi/protocol/openid-connect/auth\\?`),
    );
  });
});

describe("the permission matrix (§14)", () => {
  type Persona =
    | "none"
    | "platform"
    | "tenantAdmin"
    | "siteManager"
    | "otherSiteManager"
    | "viewer"
    | "suspended";
  const PERSONAS: Persona[] = [
    "none",
    "platform",
    "tenantAdmin",
    "siteManager",
    "otherSiteManager",
    "viewer",
    "suspended",
  ];
  const all = (status: number) =>
    Object.fromEntries(PERSONAS.map((p) => [p, status])) as Record<Persona, number>;
  const signedIn = (status: number) => ({ ...all(status), none: 401 });

  /** Every route, keyed "METHOD url"; a route without an entry fails the test. */
  const EXPECTED: Record<string, Record<Persona, number>> = {
    "GET /v1/health": all(200),
    "GET /v1/ready": all(200),
    "GET /v1/auth/login": all(303),
    "POST /v1/auth/callback": all(303),
    "POST /v1/auth/logout": all(200),
    "GET /v1/me": signedIn(200),
    // F-09: a plain GET without Origin is refused before any session check;
    // the WebSocket itself is tested in src/live/route.test.ts.
    "GET /v1/live": all(403),
    "PUT /v1/me/settings": signedIn(204),
    "GET /v1/test/sites": { ...signedIn(200), platform: 403 },
    "GET /v1/test/users": { ...signedIn(403), tenantAdmin: 200 },
    "GET /v1/test/platform": { ...signedIn(403), platform: 200 },
    // F-31 sites (plan item 10). The matrix site has a site manager's grant, so
    // deleting it answers site-in-use.
    "GET /v1/sites": { ...signedIn(200), platform: 403 },
    "POST /v1/sites": { ...signedIn(403), tenantAdmin: 201 },
    "PATCH /v1/sites/:siteId": { ...signedIn(403), tenantAdmin: 200, siteManager: 200 },
    "DELETE /v1/sites/:siteId": { ...signedIn(403), tenantAdmin: 409 },
    // F-31 people and grants (plan item 12), on a target member with an
    // all-sites viewer and analyst grant and an operator grant on the matrix site.
    "GET /v1/people": { ...signedIn(403), tenantAdmin: 200 },
    "POST /v1/people/:personId/grants": { ...signedIn(403), tenantAdmin: 201 },
    "DELETE /v1/grants/:grantId": { ...signedIn(403), tenantAdmin: 204 },
    "POST /v1/people/:personId/suspend": { ...signedIn(403), tenantAdmin: 200 },
    "POST /v1/people/:personId/reactivate": { ...signedIn(403), tenantAdmin: 200 },
    "GET /v1/sites/:siteId/people": { ...signedIn(403), tenantAdmin: 200, siteManager: 200 },
    // The tenant admin adds the grant; the site manager then finds it identical.
    "POST /v1/sites/:siteId/people/:personId/grants": {
      ...signedIn(403),
      tenantAdmin: 201,
      siteManager: 200,
    },
    // The tenant admin revokes it; the site manager then finds it gone.
    "DELETE /v1/sites/:siteId/grants/:grantId": {
      ...signedIn(403),
      tenantAdmin: 204,
      siteManager: 404,
    },
    // F-31 invitations (plan item 19). The matrix server has no broker, so an
    // invitation that reaches it answers 503; the site route names the target,
    // an active member, so it grants at once; reissue finds no invitation.
    "POST /v1/invitations": { ...signedIn(403), tenantAdmin: 503 },
    "POST /v1/sites/:siteId/invitations": { ...signedIn(403), tenantAdmin: 200, siteManager: 200 },
    "POST /v1/invitations/:membershipId/reissue": { ...signedIn(403), tenantAdmin: 404 },
    "POST /v1/sites/:siteId/invitations/:membershipId/reissue": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    // F-31 remove (plan item 24): runs after every other route but logout, since
    // it removes the target. Without a broker the Keycloak part fails; the
    // removal still answers 204.
    "DELETE /v1/people/:personId": { ...signedIn(403), tenantAdmin: 204 },
    // F-39 tenant routes (plan item 33): platform sessions only. The matrix
    // server has no broker, so the super admin's calls answer 503.
    "GET /v1/platform/tenants": { ...signedIn(403), platform: 503 },
    "POST /v1/platform/tenants": { ...signedIn(403), platform: 503 },
    "POST /v1/platform/tenants/:tenantId/admins": { ...signedIn(403), platform: 503 },
    // F-07 robots (plan item 28), on one enrolled robot at the matrix site. The
    // matrix server has no robot CA, so token issue and enrollment answer 503.
    "GET /v1/robot-models": { ...signedIn(200), platform: 403 },
    // F-10: the fleet read computes the person's fleet.view sites from their
    // grants; every tenant role holds it somewhere. A suspended member has no
    // grants in effect.
    "GET /v1/fleet": { ...signedIn(200), platform: 403, suspended: 403 },
    "GET /v1/sites/:siteId/robots": { ...signedIn(403), tenantAdmin: 200, siteManager: 200 },
    // The site manager registers the same name again.
    "POST /v1/sites/:siteId/robots": { ...signedIn(403), tenantAdmin: 201, siteManager: 409 },
    "GET /v1/sites/:siteId/robots/:robotId": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
    },
    "PATCH /v1/sites/:siteId/robots/:robotId": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
    },
    // The tenant admin revokes the certificate; the site manager then finds nothing to revoke.
    "POST /v1/sites/:siteId/robots/:robotId/revoke": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 400,
    },
    "POST /v1/sites/:siteId/robots/:robotId/enrollment-token": {
      ...signedIn(403),
      tenantAdmin: 503,
    },
    "DELETE /v1/sites/:siteId/robots/:robotId/enrollment-token": {
      ...signedIn(403),
      tenantAdmin: 404,
    },
    // F-08: the state read needs fleet.view at the robot's site, which every
    // role holds there; the robot has no presence yet, so it reads offline.
    "GET /v1/sites/:siteId/robots/:robotId/state": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
      viewer: 200,
    },
    // F-12: captures and uploads need fleet.view at the robot's site, as the state read.
    "GET /v1/sites/:siteId/robots/:robotId/captures": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
      viewer: 200,
    },
    "GET /v1/sites/:siteId/robots/:robotId/uploads": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
      viewer: 200,
    },
    // F-08 commands: robots.command is held by the tenant admin and the site
    // manager (and the operator) at the robot's site. The POST runs first: the
    // tenant admin queues the command (202), the site manager repeats the same
    // request and gets the stored command (200).
    "POST /v1/sites/:siteId/robots/:robotId/commands": {
      ...signedIn(403),
      tenantAdmin: 202,
      siteManager: 200,
    },
    "GET /v1/sites/:siteId/robots/:robotId/commands": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
      viewer: 200,
    },
    "GET /v1/sites/:siteId/robots/:robotId/commands/:commandId": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
      viewer: 200,
    },
    // F-11 sensor kits (run before the retire): the robot has no kit, and the
    // PUT names an assignment that does not exist, so those who may act get
    // the refusal (409); fleet.view reads, robots.manage lists and writes.
    "GET /v1/sites/:siteId/robots/:robotId/sensor-kit": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
      viewer: 200,
    },
    "GET /v1/sites/:siteId/sensor-kits/pool": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
    },
    "PUT /v1/sites/:siteId/robots/:robotId/sensor-kit": {
      ...signedIn(403),
      tenantAdmin: 409,
      siteManager: 409,
    },
    "DELETE /v1/sites/:siteId/robots/:robotId/sensor-kit": {
      ...signedIn(403),
      tenantAdmin: 409,
      siteManager: 409,
    },
    // F-13 maps (plan P3): maps.manage imports, fleet.view reads. The tenant
    // admin's import is recorded (201); the site manager's then finds it in
    // flight (409). The matrix import ID and version 1 do not exist (404).
    "POST /v1/sites/:siteId/map-imports": {
      ...signedIn(403),
      tenantAdmin: 201,
      siteManager: 409,
    },
    "DELETE /v1/sites/:siteId/map-imports/:importId": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/map-imports/:importId/uploaded": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    // P5: version 1 doesn't exist at the matrix site (404) for maps.manage holders.
    "POST /v1/sites/:siteId/map-versions/:number/export/cloud": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    // F-15a: make-current answers 409 to maps.manage holders (replaced by rollback),
    // and rollback finds no Map at the matrix site (404).
    "POST /v1/sites/:siteId/map-versions/:number/make-current": {
      ...signedIn(403),
      tenantAdmin: 409,
      siteManager: 409,
    },
    "POST /v1/sites/:siteId/map-versions/:number/rollback": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "GET /v1/sites/:siteId/map-imports/:importId": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    // F-14a: the positions read asks for a Map the matrix site does not have (404).
    "GET /v1/sites/:siteId/live-map/positions": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    // F-14b: the history reads, on a site with no Map (404 where permitted).
    "GET /v1/sites/:siteId/history": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    "GET /v1/sites/:siteId/history/events": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    // The moment read needs no Map: 200 where permitted.
    "GET /v1/sites/:siteId/history/at": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
      viewer: 200,
    },
    "GET /v1/sites/:siteId/maps": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
      viewer: 200,
    },
    "GET /v1/sites/:siteId/map-versions/:number": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    "GET /v1/sites/:siteId/map-versions/:number/graph": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    "GET /v1/sites/:siteId/map-versions/:number/export/graph": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    // F-15a: the map editor. The matrix site has no Map, so maps.manage holders
    // find nothing (404); fleet.view holders read empty handover lists (200) and
    // no version or publish (404).
    "GET /v1/sites/:siteId/maps/:mapId/draft": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/maps/:mapId/draft": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "PUT /v1/sites/:siteId/maps/:mapId/draft": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "DELETE /v1/sites/:siteId/maps/:mapId/draft": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/maps/:mapId/draft/lease": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/maps/:mapId/draft/takeover": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/maps/:mapId/draft/ids": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "GET /v1/sites/:siteId/maps/:mapId/draft/findings": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/maps/:mapId/draft/publish": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/map-versions/:number/handovers": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "GET /v1/sites/:siteId/map-publishes/:publishId": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    "GET /v1/sites/:siteId/map-versions/:number/compare/:other": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    "GET /v1/sites/:siteId/map-versions/:number/zones": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    "GET /v1/sites/:siteId/map-versions/:number/notes": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    "GET /v1/sites/:siteId/robots/:robotId/handovers": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
      viewer: 200,
    },
    "GET /v1/sites/:siteId/handovers/latest": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
      viewer: 200,
    },
    // F-15b: a version's POIs (no version at the matrix site: 404 where permitted), and the
    // sensor platform types the aims use (maps.manage).
    "GET /v1/sites/:siteId/map-versions/:number/pois": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    // F-16: a leg lookup (routes.plan; no version at the matrix site: 404 where permitted).
    "GET /v1/sites/:siteId/map-versions/:number/route-leg": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    // F-16 P2: plans (no version at the matrix site: 409 map-not-current; no such plan: 404).
    "POST /v1/sites/:siteId/route-plans": {
      ...signedIn(403),
      tenantAdmin: 409,
      siteManager: 409,
    },
    "GET /v1/sites/:siteId/route-plans/:planId": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    // F-17a: routes (fleet.view reads, routes.edit writes). The matrix site has no route of
    // the matrix id and no map: 404 where permitted. A second create of the same name is 409.
    "GET /v1/sites/:siteId/routes": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
      viewer: 200,
    },
    "POST /v1/sites/:siteId/routes": {
      ...signedIn(403),
      tenantAdmin: 201,
      siteManager: 409,
    },
    "PATCH /v1/sites/:siteId/routes/:routeId": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "DELETE /v1/sites/:siteId/routes/:routeId": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "GET /v1/sites/:siteId/routes/:routeId": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    "GET /v1/sites/:siteId/routes/:routeId/versions/:number": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    "GET /v1/sites/:siteId/routes/:routeId/versions/:number/validity": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    // F-18a: robots.command dispatches (tenant admin, site manager, operator); the route
    // version does not exist, so those who may act get 404. fleet.view reads runs.
    "GET /v1/sites/:siteId/routes/:routeId/versions/:number/dispatch-check": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/routes/:routeId/versions/:number/dispatches": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "GET /v1/sites/:siteId/runs": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
      viewer: 200,
    },
    "GET /v1/sites/:siteId/runs/:runId": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    "GET /v1/sites/:siteId/runs/:runId/progress": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
      viewer: 404,
    },
    "GET /v1/sites/:siteId/routes/:routeId/draft": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/routes/:routeId/draft": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "PUT /v1/sites/:siteId/routes/:routeId/draft": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/routes/:routeId/draft/lease": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/routes/:routeId/draft/takeover": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "DELETE /v1/sites/:siteId/routes/:routeId/draft": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "GET /v1/sites/:siteId/routes/:routeId/draft/findings": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/routes/:routeId/draft/publish": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "GET /v1/sites/:siteId/sensor-platform-types": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 200,
    },
    // F-15a P5: robot reviews; the robot and the review don't exist (404 where permitted).
    "POST /v1/sites/:siteId/robot-reviews": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "GET /v1/sites/:siteId/robot-reviews/:reviewId": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/robot-reviews/:reviewId/accept": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/robot-reviews/:reviewId/dismiss": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 404,
    },
    "GET /v1/robot-enrollment/ca": all(503),
    "POST /v1/robot-enrollment": all(503),
    // Run after the routes above: the tenant admin retires the robot; it then
    // has no site, so the site manager and the move find nothing (404), except
    // that the move checks the destination grant first.
    "POST /v1/sites/:siteId/robots/:robotId/retire": {
      ...signedIn(403),
      tenantAdmin: 200,
      siteManager: 404,
    },
    "POST /v1/sites/:siteId/robots/:robotId/move": {
      ...signedIn(403),
      tenantAdmin: 404,
      siteManager: 403,
    },
  };

  const MATRIX_COMMAND = "6f0b9a0c-0000-4000-8000-0000000000c1";
  const MATRIX_IMPORT = "6f0b9a0c-0000-4000-8000-0000000000e1";
  /** F-16: a plan id no plan has. */
  const MATRIX_PLAN = "6f0b9a0c-0000-4000-8000-0000000000f1";
  /** Request bodies of the routes that need one, keyed "METHOD url". */
  let targetEmail = "";
  const PAYLOADS: Record<string, unknown> = {
    "POST /v1/invitations": {
      invitationId: "6f0b9a0c-0000-4000-8000-000000000001",
      email: "matrix-new@sessions.example.test",
      firstName: "Matrix",
      lastName: "New",
      grants: [{ role: "viewer", siteId: null }],
    },
    get "POST /v1/sites/:siteId/invitations"() {
      return {
        invitationId: "6f0b9a0c-0000-4000-8000-000000000002",
        email: targetEmail,
        firstName: "Matrix",
        lastName: "Target",
        roles: ["viewer"],
      };
    },
    "POST /v1/invitations/:membershipId/reissue": {
      invitationId: "6f0b9a0c-0000-4000-8000-000000000003",
    },
    "POST /v1/sites/:siteId/invitations/:membershipId/reissue": {
      invitationId: "6f0b9a0c-0000-4000-8000-000000000004",
    },
    "PUT /v1/me/settings": { theme: "dark", navCollapsed: false },
    "POST /v1/sites": { name: "Matrix site", timezone: "UTC" },
    "PATCH /v1/sites/:siteId": { address: "Matrix road" },
    "POST /v1/people/:personId/grants": { role: "operator", siteId: null },
    "POST /v1/sites/:siteId/people/:personId/grants": { role: "analyst" },
    "POST /v1/platform/tenants": {
      name: "Matrix tenant",
      alias: "matrix-tenant",
      emailDomains: ["matrix.example.test"],
      admin: { email: "admin@matrix.example.test", firstName: "Matrix", lastName: "Admin" },
    },
    "POST /v1/platform/tenants/:tenantId/admins": {
      admin: { email: "admin@matrix.example.test", firstName: "Matrix", lastName: "Admin" },
      reason: null,
    },
    get "POST /v1/sites/:siteId/robots"() {
      return {
        name: "Matrix robot",
        modelId: matrixModelId,
        hardwareSerial: "MX-1",
        role: "guide",
      };
    },
    "PATCH /v1/sites/:siteId/robots/:robotId": { legacyName: "HGI-MX" },
    get "POST /v1/sites/:siteId/robots/:robotId/move"() {
      return { toSiteId: matrixOtherSite };
    },
    "POST /v1/robot-enrollment": { token: "hfe1.matrix", csr: "matrix" },
    "POST /v1/sites/:siteId/robots/:robotId/commands": {
      commandId: MATRIX_COMMAND,
      verb: "stop_request",
    },
    // F-18a: a well-formed dispatch, so each role reaches its own checks.
    get "POST /v1/sites/:siteId/routes/:routeId/versions/:number/dispatches"() {
      return { robotId: randomUUID(), requestId: randomUUID() };
    },
    "PUT /v1/sites/:siteId/robots/:robotId/sensor-kit": {
      assignmentId: "6f0b9a0c-0000-4000-8000-0000000000d1",
    },
    // F-15a: well-formed bodies, so each route reaches its own checks.
    "PUT /v1/sites/:siteId/maps/:mapId/draft": {
      revision: 1,
      fencing: 0,
      document: {
        nodes: [],
        edges: [],
        zones: [],
        notes: [],
        pois: [],
        settings: { assumedRobotSpeedMps: 0.5 },
        extraKeys: [],
        header: { mapId: null, mapName: null, graphId: null, graphName: null },
      },
    },
    "DELETE /v1/sites/:siteId/maps/:mapId/draft": { fencing: 0 },
    "POST /v1/sites/:siteId/maps/:mapId/draft/lease": { fencing: 0 },
    "POST /v1/sites/:siteId/map-versions/:number/rollback": { fencing: 0 },
    "POST /v1/sites/:siteId/maps/:mapId/draft/ids": { fencing: 0, count: 1 },
    "POST /v1/sites/:siteId/maps/:mapId/draft/publish": {
      fencing: 0,
      revision: 1,
      acknowledged: [],
    },
    get "POST /v1/sites/:siteId/map-versions/:number/handovers"() {
      return { robotId: MATRIX_IMPORT };
    },
    get "POST /v1/sites/:siteId/robot-reviews"() {
      return {
        robotId: MATRIX_IMPORT,
        graph: {
          fileName: "graph.json",
          fileBase64: readFileSync(
            new URL("../../../../packages/shared/fixtures/maps/site-c/graph.json", import.meta.url),
          ).toString("base64"),
        },
      };
    },
    "POST /v1/sites/:siteId/routes": { name: "Matrix route" },
    "PATCH /v1/sites/:siteId/routes/:routeId": { name: "Matrix route renamed" },
    "PUT /v1/sites/:siteId/routes/:routeId/draft": {
      revision: 1,
      fencing: 1,
      document: {
        robotModel: null,
        startNode: null,
        endNode: null,
        stops: [],
        plan: null,
        legs: { versionNumber: null, items: [] },
      },
    },
    "POST /v1/sites/:siteId/routes/:routeId/draft/lease": { fencing: 1 },
    "DELETE /v1/sites/:siteId/routes/:routeId/draft": { fencing: 1 },
    "POST /v1/sites/:siteId/routes/:routeId/draft/publish": { fencing: 1 },
    "POST /v1/sites/:siteId/route-plans": {
      mapVersion: 1,
      robotModel: "GO2-W",
      stops: [{ poiId: MATRIX_IMPORT }],
      order: { kind: "free" },
    },
    "POST /v1/sites/:siteId/robot-reviews/:reviewId/accept": {
      draftRevision: null,
      accept: [],
      choices: {},
    },
    // F-13: the real site C graph (CLAUDE.md §5.2) and a synthetic point cloud's metadata.
    "POST /v1/sites/:siteId/map-imports": {
      pcd: { fileName: "cloud.pcd", size: 1_666_840, sha256: "ab".repeat(32), points: 138_882 },
      graph: {
        fileName: "graph.json",
        fileBase64: readFileSync(
          new URL("../../../../packages/shared/fixtures/maps/site-c/graph.json", import.meta.url),
        ).toString("base64"),
      },
    },
  };
  let matrixModelId = "";
  let matrixOtherSite = "";

  it("answers every route as expected for every kind of session", async () => {
    const t = await tenant();
    const cookies: Record<Persona, { cookie: string | null; context: string | null }> = {
      none: { cookie: null, context: null },
      platform: {
        cookie: await sessionCookie(deps(), await superAdmin(), "platform", { stepUpAt: clock }),
        context: "platform",
      },
      tenantAdmin: {
        cookie: await sessionCookie(deps(), await member(t, "tenant_admin"), "auto", {
          stepUpAt: clock,
        }),
        context: `tenant:${t.tenantId}`,
      },
      siteManager: {
        cookie: await sessionCookie(deps(), await member(t, "site_manager"), "auto"),
        context: `tenant:${t.tenantId}`,
      },
      otherSiteManager: { cookie: "", context: `tenant:${t.tenantId}` },
      viewer: {
        cookie: await sessionCookie(deps(), await member(t, "viewer"), "auto"),
        context: `tenant:${t.tenantId}`,
      },
      suspended: { cookie: "", context: `tenant:${t.tenantId}` },
    };
    // A site manager of a second site, which the matrix's routes never name.
    const otherSite = await db.tx(
      { tenantId: t.tenantId, requestId: `test-other-${t.alias}`, actor: { kind: "system" } },
      (q) => seedSite(q, t.tenantId, "Site 2"),
      SEED,
    );
    // The people routes' target: all-sites viewer and analyst, operator on the matrix site.
    const target = await member(t, "viewer");
    targetEmail = target.email;
    const membershipId =
      (
        await superuser.query<{ id: string }>(
          "SELECT id FROM app.memberships WHERE person_id = $1 AND tenant_id = $2",
          [target.personId, t.tenantId],
        )
      ).rows[0]?.id ?? "";
    await db.tx(
      { tenantId: t.tenantId, requestId: `test-target-${t.alias}`, actor: { kind: "system" } },
      async (q) => {
        await seedGrant(q, t.tenantId, target.personId, "analyst", null);
        await seedGrant(q, t.tenantId, target.personId, "operator", t.siteId);
      },
      SEED,
    );
    const grantIds = (
      await superuser.query<{ id: string; role: string }>(
        "SELECT id, role FROM app.role_grants WHERE person_id = $1",
        [target.personId],
      )
    ).rows;
    const grantOf = (role: string) => grantIds.find((g) => g.role === role)?.id ?? "";
    // F-07: one enrolled robot at the matrix site.
    matrixOtherSite = otherSite;
    matrixModelId =
      (await superuser.query<{ id: string }>("SELECT id FROM app.robot_models WHERE code = 'G1'"))
        .rows[0]?.id ?? "";
    const matrixRobot = await db.tx(
      { tenantId: t.tenantId, requestId: `test-robot-${t.alias}`, actor: { kind: "system" } },
      (q) => seedRobot(q, t.tenantId, t.siteId, target.personId, "Matrix enrolled robot"),
      SEED,
    );
    /** The URL a route is called with: its parameters filled in per route. */
    const urlOf = (method: string, url: string) =>
      url
        .replace(":siteId", t.siteId)
        .replace(":tenantId", t.tenantId)
        .replace(":personId", target.personId)
        .replace(":membershipId", membershipId)
        .replace(":robotId", matrixRobot.robotId)
        .replace(":commandId", MATRIX_COMMAND)
        .replace(":importId", MATRIX_IMPORT)
        .replace(":mapId", MATRIX_IMPORT)
        .replace(":publishId", MATRIX_IMPORT)
        .replace(":reviewId", MATRIX_IMPORT)
        .replace(":planId", MATRIX_PLAN)
        .replace(":runId", MATRIX_IMPORT)
        .replace(":routeId", MATRIX_IMPORT)
        .replace(":other", "1")
        .replace(":number", "1")
        .replace(
          ":grantId",
          method === "DELETE" && url.startsWith("/v1/sites/")
            ? grantOf("operator")
            : grantOf("analyst"),
        ) +
      (url.endsWith("/live-map/positions")
        ? `?mapId=${MATRIX_IMPORT}&robots=${matrixRobot.robotId}`
        : url.endsWith("/history") || url.endsWith("/history/events")
          ? `?from=${new Date(Date.now() - 3_600_000).toISOString()}&to=${new Date().toISOString()}&robots=${matrixRobot.robotId}`
          : url.endsWith("/history/at")
            ? `?t=${new Date().toISOString()}&robots=${matrixRobot.robotId}`
            : url.endsWith("/route-leg")
              ? "?from=0&to=1"
              : url.endsWith("/validity")
                ? "?mapVersion=1"
                : url.endsWith("/dispatch-check")
                  ? `?robotId=${matrixRobot.robotId}`
                  : "");
    cookies.otherSiteManager.cookie = await sessionCookie(
      deps(),
      await member({ ...t, siteId: otherSite }, "site_manager"),
      "auto",
    );
    // A session whose membership is suspended after it was created.
    const s = await member(t, "viewer");
    cookies.suspended.cookie = await sessionCookie(deps(), s, "auto");
    await superuser.query("UPDATE app.memberships SET status = 'suspended' WHERE person_id = $1", [
      s.personId,
    ]);

    const routes = listRoutes(app).filter((r) => r.method !== "HEAD");
    const keys = routes.map((r) => `${r.method} ${r.url}`).sort();
    expect(keys).toEqual(Object.keys(EXPECTED).sort());

    // Logout ends the session, so it runs last.
    // Removing the target runs after the routes that use it; logout ends the session, so it runs last.
    // F-07: retiring the robot, then moving it, run after the other robot routes.
    // F-08: queueing the command runs first, so the command reads find it.
    const rank = (r: { method: string; url: string }) =>
      r.method === "POST" && r.url.endsWith("/commands")
        ? -1
        : r.url === "/v1/auth/logout"
          ? 3
          : r.method === "DELETE" && r.url === "/v1/people/:personId"
            ? 1
            : r.url.endsWith("/retire")
              ? 1.5
              : r.url.endsWith("/move")
                ? 1.6
                : 0;
    const ordered = [...routes].sort((x, y) => rank(x) - rank(y));
    const failures: string[] = [];
    for (const route of ordered) {
      for (const persona of PERSONAS) {
        const { cookie, context } = cookies[persona];
        const payload = PAYLOADS[`${route.method} ${route.url}`];
        const res = await inject(cookie, context, {
          method: route.method,
          url: urlOf(route.method, route.url),
          ...(route.method === "GET" ? {} : { headers: SAME_ORIGIN }),
          ...(payload === undefined ? {} : { payload: payload as object }),
        });
        const want = EXPECTED[`${route.method} ${route.url}`]?.[persona];
        if (res.statusCode !== want)
          failures.push(
            `${route.method} ${route.url} as ${persona}: ${res.statusCode}, expected ${want}`,
          );
      }
    }
    expect(failures).toEqual([]);
  });
});
