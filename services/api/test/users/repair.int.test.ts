// Synthetic test data (CLAUDE.md §5.2): people and organizations under sessions.example.test; not real data.
/**
 * The repair step against PostgreSQL and Keycloak (F-31, plan item 23): each of
 * §8's four steps, the email lock, retries, the 30-day deletion and one pass
 * at a time. Also the lock pool's 503 while sign-in-sized work still runs.
 */
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clientCredentialsToken, KeycloakAdmin } from "../../src/keycloak/admin-client.js";
import { PROVISIONER_CLIENT, REALM } from "../../src/keycloak/realm/spec.js";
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
  createUser,
  realmAdmin,
  realmCfg,
  TEST_DOMAIN,
} from "../support/sessions.js";
import { usersHarness, type TestTenant, type UsersHarness } from "./harness.js";

const R = `/${REALM}`;
const HOUR = 3_600_000;
let h: UsersHarness;
let admin: KeycloakAdmin;
let real: BrokerClient;
let t: TestTenant;
let orgId: string;

const quiet = createLogger("repair", new Writable({ write: (_c, _e, cb) => cb() }));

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
  h = await usersHarness({ users: { broker: real, ratePerPersonHour: 1000 } });
});

afterAll(async () => {
  await cleanupKeycloak(admin);
  await h.close();
});

beforeEach(async () => {
  await h.reset();
  orgId = (await createOrg(admin)).orgId;
  t = await h.tenant({ orgId, emailDomains: [TEST_DOMAIN] });
});

afterEach(async () => {
  await cleanupKeycloak(admin);
});

const repair = (now: Date, broker: BrokerClient = real) =>
  createRepair({ db: h.db, broker, logger: quiet, now: () => now });
const countsOf = async (now: Date, broker?: BrokerClient) =>
  (await repair(now, broker).runOnce())?.get(t.tenantId);
const email = () => `rep-${randomUUID().slice(0, 8)}@${TEST_DOMAIN}`;

async function invite(address: string): Promise<{ membershipId: string }> {
  const a = await h.member(t, "tenant_admin");
  const res = await h.inject({
    method: "POST",
    url: "/v1/invitations",
    headers: await h.headers(t, a.personId, true),
    payload: {
      invitationId: randomUUID(),
      email: address,
      firstName: "Synthetic",
      lastName: "Invitee",
      grants: [{ role: "viewer", siteId: null }],
    },
  });
  if (res.statusCode !== 201) throw new Error(`invite answered ${res.statusCode}: ${res.body}`);
  return res.json();
}

async function expire(membershipId: string, daysAgo = 1): Promise<void> {
  await h.superuser.query(
    `UPDATE app.memberships SET invited_until = now() - make_interval(days => $2) WHERE id = $1`,
    [membershipId, daysAgo],
  );
}

const voidedAt = async (membershipId: string) =>
  (
    await h.superuser.query<{ v: Date | null }>(
      "SELECT code_voided_at AS v FROM app.memberships WHERE id = $1",
      [membershipId],
    )
  ).rows[0]?.v ?? null;

const userId = async (address: string) =>
  (await admin.get<{ id: string }[]>(`${R}/users?email=${encodeURIComponent(address)}&exact=true`))
    .body[0]?.id ?? "";

describe("step 1: expired codes", () => {
  it("voids an expired code once, retries after a failure, and again after a reissue expires", async () => {
    const { membershipId } = await invite(email());
    await expire(membershipId);
    const failing: BrokerClient = {
      ...real,
      reissueCode: () => Promise.reject(new BrokerUnavailable("down")),
    };
    expect(await countsOf(new Date(), failing)).toMatchObject({ codesVoided: 0, failed: 1 });
    expect(await voidedAt(membershipId)).toBeNull();
    expect(await countsOf(new Date())).toMatchObject({ codesVoided: 1 });
    expect(await voidedAt(membershipId)).not.toBeNull();
    expect(await countsOf(new Date())).toMatchObject({ codesVoided: 0 });

    // A reissue clears the mark; once it expires too, the code is voided again.
    const a = await h.member(t, "tenant_admin");
    const re = await h.inject({
      method: "POST",
      url: `/v1/invitations/${membershipId}/reissue`,
      headers: await h.headers(t, a.personId, true),
      payload: { invitationId: randomUUID() },
    });
    expect(re.statusCode).toBe(200);
    expect(await voidedAt(membershipId)).toBeNull();
    await expire(membershipId);
    expect(await countsOf(new Date())).toMatchObject({ codesVoided: 1 });
    expect(
      (await h.audits(t.tenantId, "users.invitation.code_voided")).map((x) => x.stage),
    ).toEqual(["requested", "failed", "requested", "succeeded", "requested", "succeeded"]);
  });

  it("marks an expired invitation of a used account once and never retries it", async () => {
    const address = email();
    const { membershipId } = await invite(address);
    await completeCodeStep(admin, { email: address, userId: await userId(address) });
    await expire(membershipId);
    expect(await countsOf(new Date())).toMatchObject({ codesVoided: 1 });
    expect(await voidedAt(membershipId)).not.toBeNull();
    expect(await countsOf(new Date())).toMatchObject({ codesVoided: 0 });
  });

  it("skips a candidate whose email lock is held", async () => {
    const address = email();
    const { membershipId } = await invite(address);
    await expire(membershipId);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let inside: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => (inside = resolve));
    const holder = h.db.withEmailLock(`humanagi.invite:${t.tenantId}:${address}`, async () => {
      inside();
      await held;
    });
    await holding;
    expect(await countsOf(new Date())).toMatchObject({ codesVoided: 0, skippedBusy: 1 });
    release();
    await holder;
    expect(await countsOf(new Date())).toMatchObject({ codesVoided: 1 });
  });
});

describe("step 2: old invitations", () => {
  it("deletes an invitation 30 days after it expired, not before", async () => {
    const { membershipId } = await invite(email());
    await expire(membershipId, 29);
    expect(await countsOf(new Date())).toMatchObject({ invitationsExpired: 0 });
    expect(await countsOf(new Date(Date.now() + 2 * 86_400_000))).toMatchObject({
      invitationsExpired: 1,
    });
    expect(await h.audits(t.tenantId, "users.invitation.expired")).toHaveLength(1);
  });
});

describe("steps 3 and 4: leftovers", () => {
  it("discards an unused tagged account without a membership after the grace period", async () => {
    const r = await real.ensureInvitee({
      tenantId: t.tenantId,
      orgId,
      email: email(),
      firstName: "Left",
      lastName: "Over",
      admin: false,
      allowNew: true,
      allowExisting: false,
    });
    if (r.kind !== "new") throw new Error("expected new");
    expect(await countsOf(new Date())).toMatchObject({ accountsDiscarded: 0 });
    expect(await countsOf(new Date(Date.now() + 2 * HOUR))).toMatchObject({ accountsDiscarded: 1 });
    expect((await admin.get(`${R}/users/${r.subject}`, [200, 404])).status).toBe(404);
  });

  it("removes an organization member without a membership row, and counts the opposite", async () => {
    const stray = await createUser(admin, orgId);
    await h.member(t, "viewer");
    const counts = await countsOf(new Date());
    expect(counts).toMatchObject({ orgMembersRemoved: 1, missingFromOrganization: 1 });
    const members = (
      await admin.get<{ id: string }[]>(`${R}/organizations/${orgId}/members`)
    ).body.map((m) => m.id);
    expect(members).not.toContain(stray.userId);
  });
});

describe("one pass at a time", () => {
  it("lets only one of two processes run a pass", async () => {
    const results = await Promise.all([repair(new Date()).runOnce(), repair(new Date()).runOnce()]);
    expect(results.filter((r) => r === null)).toHaveLength(1);
  });
});

describe("the email-lock pool", () => {
  it("answers 503 beyond its connections while other requests still work", async () => {
    // The harness's lock pool has 2 connections; a slow broker keeps them busy.
    const slow: BrokerClient = {
      ...real,
      ensureInvitee: async (a) => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return real.ensureInvitee(a);
      },
    };
    const slowHarness = await usersHarness({ users: { broker: slow, ratePerPersonHour: 1000 } });
    try {
      const a = await slowHarness.member(t, "tenant_admin");
      const headers = await slowHarness.headers(t, a.personId, true);
      const send = () =>
        slowHarness.inject({
          method: "POST",
          url: "/v1/invitations",
          headers,
          payload: {
            invitationId: randomUUID(),
            email: email(),
            firstName: "Synthetic",
            lastName: "Invitee",
            grants: [{ role: "viewer", siteId: null }],
          },
        });
      const pending = [send(), send(), send()];
      // Meanwhile an ordinary request still gets a connection.
      const sites = await slowHarness.inject({ method: "GET", url: "/v1/sites", headers });
      expect(sites.statusCode).toBe(200);
      const statuses = (await Promise.all(pending)).map((r) => r.statusCode).sort();
      expect(statuses).toEqual([201, 201, 503]);
    } finally {
      await slowHarness.close();
    }
  });
});
