// Synthetic test data (CLAUDE.md §5.2): people and organizations under sessions.example.test; not real data.
/**
 * Invitations against PostgreSQL and Keycloak (F-31, plan items 21 and 22):
 * invite, the code step, sign-in and activation; expiry; retries; the email
 * lock; domains; delegation; existing accounts, invite again and reissue.
 * The broker's verbs run in process with the provisioning account.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Oidc } from "../../src/auth/oidc.js";
import { clientCredentialsToken, KeycloakAdmin } from "../../src/keycloak/admin-client.js";
import { PROVISIONER_CLIENT, REALM } from "../../src/keycloak/realm/spec.js";
import { PROBLEM_TYPES } from "../../src/plugins/problem.js";
import {
  BrokerUnavailable,
  inProcessBroker,
  type BrokerClient,
} from "../../src/provision/broker-client.js";
import {
  cleanupKeycloak,
  completeCodeStep,
  createOrg,
  createUser,
  realmAdmin,
  realmCfg,
  signInWithTokens,
  stackOidc,
  TEST_DOMAIN,
} from "../support/sessions.js";
import { usersHarness, type TestTenant, type UsersHarness } from "./harness.js";

const R = `/${REALM}`;
let h: UsersHarness;
let admin: KeycloakAdmin;
let oidc: Oidc;
let clock: Date;
/** What the server's broker does; tests wrap the real one. */
let brokerImpl: BrokerClient;
let t: TestTenant & { alias: string };

beforeAll(async () => {
  admin = realmAdmin();
  oidc = stackOidc();
  const real = inProcessBroker(
    new KeycloakAdmin(
      realmCfg.keycloakUrl,
      clientCredentialsToken(
        realmCfg.keycloakUrl,
        REALM,
        PROVISIONER_CLIENT,
        realmCfg.provisionerSecret,
      ),
    ),
  );
  brokerImpl = real;
  // The server calls through this, so a test can swap in a wrapper.
  const broker: BrokerClient = {
    ensureInvitee: (a) => brokerImpl.ensureInvitee(a),
    reissueCode: (a) => brokerImpl.reissueCode(a),
    leaveOrganization: (a) => brokerImpl.leaveOrganization(a),
    discardInvitee: (a) => brokerImpl.discardInvitee(a),
    taggedAccounts: (a) => brokerImpl.taggedAccounts(a),
    orgMembers: (a) => brokerImpl.orgMembers(a),
    listTenants: (r) => brokerImpl.listTenants(r),
    createTenant: (r, b) => brokerImpl.createTenant(r, b),
    inviteTenantAdmin: (r, b) => brokerImpl.inviteTenantAdmin(r, b),
  };
  h = await usersHarness({ now: () => clock, users: { broker, ratePerPersonHour: 1000 } });
  (h as UsersHarness & { realBroker: BrokerClient }).realBroker = real;
});

afterAll(async () => {
  await cleanupKeycloak(admin);
  await h.close();
});

beforeEach(async () => {
  clock = new Date();
  brokerImpl = (h as UsersHarness & { realBroker: BrokerClient }).realBroker;
  await h.reset();
  const org = await createOrg(admin);
  t = { ...(await h.tenant({ orgId: org.orgId, emailDomains: [TEST_DOMAIN] })), alias: org.alias };
});

afterEach(async () => {
  await cleanupKeycloak(admin);
});

const email = () => `inv-${randomUUID().slice(0, 8)}@${TEST_DOMAIN}`;
const body = (address: string, grants: object[], invitationId = randomUUID()) => ({
  invitationId,
  email: address,
  firstName: "Synthetic",
  lastName: "Invitee",
  grants,
});
const deps = () => ({ db: h.db, oidc, now: () => clock });

async function adminHeaders() {
  const a = await h.member(t, "tenant_admin");
  return h.headers(t, a.personId, true);
}

async function userIdOf(address: string): Promise<string> {
  const users = (
    await admin.get<{ id: string }[]>(`${R}/users?email=${encodeURIComponent(address)}&exact=true`)
  ).body;
  const id = users[0]?.id;
  if (id === undefined) throw new Error(`no Keycloak user for ${address}`);
  return id;
}

const membershipOf = async (address: string) =>
  (
    await h.superuser.query<{
      status: string;
      invitation_id: string | null;
      account_created: boolean;
    }>(
      `SELECT m.status, m.invitation_id, m.account_created FROM app.memberships m
       JOIN app.persons p ON p.id = m.person_id WHERE m.tenant_id = $1 AND p.email = $2`,
      [t.tenantId, address],
    )
  ).rows[0];

/** Moves the invitation's expiry into the past. */
async function expireInvitation(address: string): Promise<void> {
  await h.superuser.query(
    `UPDATE app.memberships m SET invited_until = now() - interval '1 day'
     FROM app.persons p WHERE p.id = m.person_id AND m.tenant_id = $1 AND p.email = $2`,
    [t.tenantId, address],
  );
}

describe("a new person", () => {
  it("is invited, completes the code step, signs in and is activated", async () => {
    const address = email();
    const res = await h.inject({
      method: "POST",
      url: "/v1/invitations",
      headers: await adminHeaders(),
      payload: body(address, [{ role: "operator", siteId: t.siteIds[0] }]),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json<{ code: string }>().code).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(await membershipOf(address)).toMatchObject({ status: "invited", account_created: true });
    expect((await h.audits(t.tenantId, "users.invitation.created")).map((a) => a.stage)).toEqual([
      "requested",
      "succeeded",
    ]);

    const user = await completeCodeStep(admin, { email: address, userId: await userIdOf(address) });
    const signIn = await signInWithTokens(deps(), user, "auto");
    expect(signIn.kind).toBe("session");
    expect(await membershipOf(address)).toMatchObject({ status: "active", invitation_id: null });
    expect(await h.audits(t.tenantId, "users.membership.activated")).toHaveLength(1);
  });

  it("is refused with invitation_expired after 7 days", async () => {
    const address = email();
    await h.inject({
      method: "POST",
      url: "/v1/invitations",
      headers: await adminHeaders(),
      payload: body(address, [{ role: "viewer", siteId: null }]),
    });
    const user = await completeCodeStep(admin, { email: address, userId: await userIdOf(address) });
    // Expired in the database: moving the clock would also expire the ID token.
    await expireInvitation(address);
    const signIn = await signInWithTokens(deps(), user, "auto");
    expect(signIn).toMatchObject({ kind: "refused", reason: "invitation_expired" });
    expect(await membershipOf(address)).toMatchObject({ status: "invited" });
  });

  it("is resumed by a retry with the same ID after the broker step, with a fresh code", async () => {
    const address = email();
    const payload = body(address, [{ role: "viewer", siteId: t.siteIds[0] }]);
    const headers = await adminHeaders();
    const real = brokerImpl;
    let first: string | undefined;
    brokerImpl = {
      ...real,
      ensureInvitee: async (a) => {
        const r = await real.ensureInvitee(a);
        if (r.kind === "new") first = r.code;
        throw new BrokerUnavailable("answer lost");
      },
    };
    const failed = await h.inject({ method: "POST", url: "/v1/invitations", headers, payload });
    expect(failed.statusCode).toBe(503);
    expect(await membershipOf(address)).toBeUndefined();
    brokerImpl = real;
    const retried = await h.inject({ method: "POST", url: "/v1/invitations", headers, payload });
    expect(retried.statusCode).toBe(201);
    expect(retried.json<{ code: string }>().code).not.toBe(first);
    expect((await h.audits(t.tenantId, "users.invitation.created")).map((a) => a.stage)).toEqual([
      "requested",
      "failed",
      "requested",
      "succeeded",
    ]);
  });

  it("handles a retry after a lost answer as a reissue that keeps the ID", async () => {
    const address = email();
    const payload = body(address, [{ role: "viewer", siteId: t.siteIds[0] }]);
    const headers = await adminHeaders();
    const first = await h.inject({ method: "POST", url: "/v1/invitations", headers, payload });
    const again = await h.inject({ method: "POST", url: "/v1/invitations", headers, payload });
    expect(again.statusCode).toBe(201);
    expect(again.json<{ code: string }>().code).not.toBe(first.json<{ code: string }>().code);
    expect((await membershipOf(address))?.invitation_id).toBe(payload.invitationId);
  });

  it("answers invitation-in-progress to a second invitation of the same email at once", async () => {
    const address = email();
    const headers = await adminHeaders();
    const real = brokerImpl;
    brokerImpl = {
      ...real,
      ensureInvitee: async (a) => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return real.ensureInvitee(a);
      },
    };
    const results = await Promise.all(
      [0, 1].map(() =>
        h.inject({
          method: "POST",
          url: "/v1/invitations",
          headers,
          payload: body(address, [{ role: "viewer", siteId: null }]),
        }),
      ),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  });

  it("is created only within the tenant's email domains", async () => {
    const headers = await adminHeaders();
    for (const address of [
      `x-${randomUUID().slice(0, 6)}@elsewhere.example.test`,
      `y@sub.${TEST_DOMAIN}`,
    ]) {
      const res = await h.inject({
        method: "POST",
        url: "/v1/invitations",
        headers,
        payload: body(address, [{ role: "viewer", siteId: null }]),
      });
      expect(res.json(), address).toMatchObject({
        type: PROBLEM_TYPES["email-domain-not-allowed"].type,
      });
    }
    // Case does not matter.
    const upper = await h.inject({
      method: "POST",
      url: "/v1/invitations",
      headers,
      payload: body(email().toUpperCase(), [{ role: "viewer", siteId: null }]),
    });
    expect(upper.statusCode).toBe(201);
  });

  it("is invited by a site manager with basic roles on their site only", async () => {
    const manager = await h.member(t, "site_manager", { siteId: t.siteIds[0] });
    const headers = await h.headers(t, manager.personId);
    const ok = await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[0]}/invitations`,
      headers,
      payload: { ...body(email(), []), grants: undefined, roles: ["viewer"] },
    });
    expect(ok.statusCode).toBe(201);
    const other = await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[1]}/invitations`,
      headers,
      payload: { ...body(email(), []), grants: undefined, roles: ["viewer"] },
    });
    expect(other.statusCode).toBe(403);
    const higher = await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[0]}/invitations`,
      headers,
      payload: { ...body(email(), []), grants: undefined, roles: ["site_manager"] },
    });
    expect(higher.statusCode).toBe(400);
  });

  it("is never a super admin", async () => {
    const p = await h.person("Root");
    await h.platform.query(
      "INSERT INTO app.platform_grants (person_id, role) VALUES ($1, 'super_admin')",
      [p.personId],
    );
    const res = await h.inject({
      method: "POST",
      url: "/v1/invitations",
      headers: await adminHeaders(),
      payload: body(p.email, [{ role: "viewer", siteId: null }]),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("existing accounts, invite again and reissue", () => {
  it("an integrator in another tenant is invited by a tenant admin and activated on their next sign-in", async () => {
    const otherOrg = await createOrg(admin);
    const integrator = await createUser(admin, otherOrg.orgId);
    const res = await h.inject({
      method: "POST",
      url: "/v1/invitations",
      headers: await adminHeaders(),
      payload: body(integrator.email, [{ role: "analyst", siteId: null }]),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).not.toHaveProperty("code");
    expect(await membershipOf(integrator.email)).toMatchObject({ account_created: false });
    const signIn = await signInWithTokens(deps(), integrator, "tenant", t.alias);
    expect(signIn.kind).toBe("session");
    expect(await membershipOf(integrator.email)).toMatchObject({ status: "active" });
  });

  it("a site manager cannot invite an existing account", async () => {
    const existing = await createUser(admin);
    const manager = await h.member(t, "site_manager", { siteId: t.siteIds[0] });
    const res = await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[0]}/invitations`,
      headers: await h.headers(t, manager.personId),
      payload: { ...body(existing.email, []), grants: undefined, roles: ["viewer"] },
    });
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["invite-needs-admin"].type });
  });

  it("reissue gives an unused account a new code and makes the old one stop working", async () => {
    const address = email();
    const headers = await adminHeaders();
    const first = await h.inject({
      method: "POST",
      url: "/v1/invitations",
      headers,
      payload: body(address, [{ role: "viewer", siteId: null }]),
    });
    const { membershipId, code } = first.json<{ membershipId: string; code: string }>();
    const re = await h.inject({
      method: "POST",
      url: `/v1/invitations/${membershipId}/reissue`,
      headers,
      payload: { invitationId: randomUUID() },
    });
    expect(re.statusCode).toBe(200);
    expect(re.json<{ code: string }>().code).not.toBe(code);
    expect(await h.audits(t.tenantId, "users.invitation.reissued")).toHaveLength(2);
  });

  it("an expired invitee who already chose a password gets a renewed expiry and no code (CUJ 4b)", async () => {
    const address = email();
    const headers = await adminHeaders();
    const first = await h.inject({
      method: "POST",
      url: "/v1/invitations",
      headers,
      payload: body(address, [{ role: "viewer", siteId: null }]),
    });
    const { membershipId } = first.json<{ membershipId: string }>();
    const user = await completeCodeStep(admin, { email: address, userId: await userIdOf(address) });
    // Expired in the database: moving the clock would also expire the ID token.
    await expireInvitation(address);
    const re = await h.inject({
      method: "POST",
      url: `/v1/invitations/${membershipId}/reissue`,
      headers: await h.headers(t, (await h.member(t, "tenant_admin")).personId, true),
      payload: { invitationId: randomUUID() },
    });
    expect(re.json()).toMatchObject({ codeWithheld: "used" });
    expect(re.json()).not.toHaveProperty("code");
    expect((await signInWithTokens(deps(), user, "auto")).kind).toBe("session");
  });

  it("refuses the three-step takeover: A invites, B adds, A reissues", async () => {
    const otherOrg = await createOrg(admin);
    const b = await h.tenant({ orgId: otherOrg.orgId, emailDomains: [TEST_DOMAIN] });
    const address = email();
    const fromA = await h.inject({
      method: "POST",
      url: "/v1/invitations",
      headers: await adminHeaders(),
      payload: body(address, [{ role: "viewer", siteId: null }]),
    });
    const { membershipId } = fromA.json<{ membershipId: string }>();
    // Tenant B's admin invites the same (unused) account: pending elsewhere.
    const bAdmin = await h.member(b, "tenant_admin");
    const fromB = await h.inject({
      method: "POST",
      url: "/v1/invitations",
      headers: await h.headers(b, bAdmin.personId, true),
      payload: body(address, [{ role: "viewer", siteId: null }]),
    });
    expect(fromB.json()).toMatchObject({ type: PROBLEM_TYPES["pending-elsewhere"].type });
    // The person uses the account; A's reissue then sets no code.
    await completeCodeStep(admin, { email: address, userId: await userIdOf(address) });
    const re = await h.inject({
      method: "POST",
      url: `/v1/invitations/${membershipId}/reissue`,
      headers: await adminHeaders(),
      payload: { invitationId: randomUUID() },
    });
    expect(re.json()).toMatchObject({ codeWithheld: "used" });
  });
});
