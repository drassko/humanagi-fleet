// Synthetic test data (CLAUDE.md §5.2): people and organizations under sessions.example.test; not real data.
/**
 * Remove and cancel against PostgreSQL and Keycloak (F-31, plan item 24):
 * sessions end, another tenant and a used account stay, a Keycloak failure
 * leaves no access and the repair step finishes it, a cancelled invitation's
 * account is deleted, and remove-then-invite never sets a code on a used
 * account.
 */
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clientCredentialsToken, KeycloakAdmin } from "../../src/keycloak/admin-client.js";
import { PROVISIONER_CLIENT, REALM } from "../../src/keycloak/realm/spec.js";
import { PROBLEM_TYPES } from "../../src/plugins/problem.js";
import { SEED } from "../db/fixtures/synthetic/tenants.js";
import {
  BrokerUnavailable,
  inProcessBroker,
  type BrokerClient,
} from "../../src/provision/broker-client.js";
import { createRepair } from "../../src/users/repair.js";
import {
  cleanupKeycloak,
  completeCodeStep,
  createOrg,
  realmAdmin,
  realmCfg,
  TEST_DOMAIN,
} from "../support/sessions.js";
import { usersHarness, type TestTenant, type UsersHarness } from "./harness.js";

const R = `/${REALM}`;
let h: UsersHarness;
let admin: KeycloakAdmin;
let real: BrokerClient;
let brokerImpl: BrokerClient;
let t: TestTenant;
let orgId: string;

beforeAll(async () => {
  admin = realmAdmin();
  real = inProcessBroker(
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
  h = await usersHarness({ users: { broker, ratePerPersonHour: 1000 } });
});

afterAll(async () => {
  await cleanupKeycloak(admin);
  await h.close();
});

beforeEach(async () => {
  brokerImpl = real;
  await h.reset();
  orgId = (await createOrg(admin)).orgId;
  t = await h.tenant({ orgId, emailDomains: [TEST_DOMAIN] });
});

afterEach(async () => {
  await cleanupKeycloak(admin);
});

const email = () => `rem-${randomUUID().slice(0, 8)}@${TEST_DOMAIN}`;
const userId = async (address: string) =>
  (await admin.get<{ id: string }[]>(`${R}/users?email=${encodeURIComponent(address)}&exact=true`))
    .body[0]?.id ?? "";
const orgMembers = async () =>
  (await admin.get<{ id: string }[]>(`${R}/organizations/${orgId}/members`)).body.map((m) => m.id);

async function adminHeaders() {
  const a = await h.member(t, "tenant_admin");
  return h.headers(t, a.personId, true);
}

async function invite(headers: Record<string, string>, address: string) {
  const res = await h.inject({
    method: "POST",
    url: "/v1/invitations",
    headers,
    payload: {
      invitationId: randomUUID(),
      email: address,
      firstName: "Synthetic",
      lastName: "Invitee",
      grants: [{ role: "viewer", siteId: null }],
    },
  });
  return res;
}

const personIdOf = async (address: string) =>
  (
    await h.superuser.query<{ id: string }>("SELECT id FROM app.persons WHERE email = $1", [
      address,
    ])
  ).rows[0]?.id ?? "";

describe("remove", () => {
  it("ends the member's sessions, leaves the organization and keeps their used account", async () => {
    const headers = await adminHeaders();
    const address = email();
    await invite(headers, address);
    const subject = await userId(address);
    await completeCodeStep(admin, { email: address, userId: subject });
    const personId = await personIdOf(address);
    await h.superuser.query(
      "UPDATE app.memberships SET status = 'active', invitation_id = NULL, invited_until = NULL WHERE person_id = $1",
      [personId],
    );
    const theirs = await h.headers(t, personId);
    expect((await h.inject({ method: "GET", url: "/v1/sites", headers: theirs })).statusCode).toBe(
      200,
    );

    const res = await h.inject({ method: "DELETE", url: `/v1/people/${personId}`, headers });
    expect(res.statusCode).toBe(204);
    expect((await h.inject({ method: "GET", url: "/v1/sites", headers: theirs })).statusCode).toBe(
      401,
    );
    expect(await orgMembers()).not.toContain(subject);
    expect((await admin.get(`${R}/users/${subject}`, [200, 404])).status).toBe(200);
    expect((await h.audits(t.tenantId, "users.membership.removed")).map((a) => a.stage)).toEqual([
      "requested",
      "succeeded",
    ]);
  });

  it("leaves the person's other tenant untouched", async () => {
    const other = await h.tenant();
    const shared = await h.member(t, "viewer");
    await h.db.tx(
      { tenantId: other.tenantId, requestId: `test-${shared.personId}`, actor: { kind: "system" } },
      (q) =>
        q.query(
          "INSERT INTO app.memberships (tenant_id, person_id) VALUES (app.current_tenant(), $1)",
          [shared.personId],
        ),
      SEED,
    );
    await h.inject({
      method: "DELETE",
      url: `/v1/people/${shared.personId}`,
      headers: await adminHeaders(),
    });
    const left = await h.superuser.query(
      "SELECT tenant_id FROM app.memberships WHERE person_id = $1",
      [shared.personId],
    );
    expect(left.rows).toEqual([{ tenant_id: other.tenantId }]);
  });

  it("succeeds while Keycloak is down; the repair step finishes the organization part", async () => {
    const headers = await adminHeaders();
    const address = email();
    await invite(headers, address);
    const subject = await userId(address);
    await completeCodeStep(admin, { email: address, userId: subject });
    const personId = await personIdOf(address);
    brokerImpl = {
      ...real,
      leaveOrganization: () => Promise.reject(new BrokerUnavailable("down")),
    };
    const res = await h.inject({ method: "DELETE", url: `/v1/people/${personId}`, headers });
    expect(res.statusCode).toBe(204);
    expect(await orgMembers()).toContain(subject);
    expect((await h.audits(t.tenantId, "users.membership.removed")).map((a) => a.stage)).toEqual([
      "requested",
      "failed",
    ]);
    brokerImpl = real;
    const quiet = createLogger("repair", new Writable({ write: (_c, _e, cb) => cb() }));
    await createRepair({ db: h.db, broker: real, logger: quiet }).runOnce();
    expect(await orgMembers()).not.toContain(subject);
  });
});

describe("cancel", () => {
  it("deletes an unused invitee's account when the invitation is cancelled", async () => {
    const headers = await adminHeaders();
    const address = email();
    await invite(headers, address);
    const subject = await userId(address);
    const res = await h.inject({
      method: "DELETE",
      url: `/v1/people/${await personIdOf(address)}`,
      headers,
    });
    expect(res.statusCode).toBe(204);
    expect((await admin.get(`${R}/users/${subject}`, [200, 404])).status).toBe(404);
  });

  it("remove, then invite again, never sets a code on a used account", async () => {
    const headers = await adminHeaders();
    const address = email();
    await invite(headers, address);
    await completeCodeStep(admin, { email: address, userId: await userId(address) });
    await h.inject({ method: "DELETE", url: `/v1/people/${await personIdOf(address)}`, headers });
    const again = await invite(headers, address);
    expect(again.statusCode).toBe(201);
    expect(again.json()).not.toHaveProperty("code");
    expect(await orgMembers()).toContain(await userId(address));
  });

  it("answers not-on-self", async () => {
    const a = await h.member(t, "tenant_admin");
    const res = await h.inject({
      method: "DELETE",
      url: `/v1/people/${a.personId}`,
      headers: await h.headers(t, a.personId, true),
    });
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["not-on-self"].type });
  });
});
