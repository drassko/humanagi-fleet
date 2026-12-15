// Synthetic test data (CLAUDE.md §5.2): people and organizations under broker.example.test; not real data.
/**
 * The invitee verbs against the dev stack's Keycloak (F-31, plan item 17),
 * called in process with the provisioning account, as the broker calls them.
 * Also checks the plan's acknowledged assumptions on the pinned Keycloak:
 * a reissued code replaces the old one, the exact email lookup, and that every
 * kind of password write gives the credential a new creation time.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadRealmConfig } from "../../src/config.js";
import {
  clientCredentialsToken,
  createdId,
  defaultFetch,
  KeycloakAdmin,
} from "../../src/keycloak/admin-client.js";
import {
  CODE_SET_AT,
  PROVISIONER_CLIENT,
  REALM,
  REALM_ADMIN_CLIENT,
  TEST_CLIENT,
} from "../../src/keycloak/realm/spec.js";
import { inProcessBroker, type BrokerClient } from "../../src/provision/broker-client.js";

const cfg = loadRealmConfig(process.env);
const R = `/${REALM}`;
const DOMAIN = "broker.example.test";
const PREFIX = "btest-";
const unique = () => randomUUID().slice(0, 8);

let admin: KeycloakAdmin;
let broker: BrokerClient;

beforeAll(() => {
  admin = new KeycloakAdmin(
    cfg.keycloakUrl,
    clientCredentialsToken(cfg.keycloakUrl, "master", REALM_ADMIN_CLIENT, cfg.realmAdminSecret),
  );
  broker = inProcessBroker(
    new KeycloakAdmin(
      cfg.keycloakUrl,
      clientCredentialsToken(cfg.keycloakUrl, REALM, PROVISIONER_CLIENT, cfg.provisionerSecret),
    ),
  );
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

async function org(): Promise<string> {
  const alias = `${PREFIX}${unique()}`;
  return createdId(
    await admin.post(`${R}/organizations`, {
      name: `Synthetic ${alias}`,
      alias,
      enabled: true,
      domains: [{ name: `${alias}.${DOMAIN}`, verified: false }],
    }),
  );
}

/** The password grant's error description for these credentials ("" when it succeeded). */
async function signInError(email: string, password: string): Promise<string> {
  const res = await defaultFetch(
    `${cfg.keycloakUrl}/realms/${REALM}/protocol/openid-connect/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "password",
        client_id: TEST_CLIENT,
        username: email,
        password,
        scope: "openid",
      }).toString(),
    },
  );
  if (res.status === 200) return "";
  return String(
    (JSON.parse(await res.text()) as { error_description?: unknown }).error_description,
  );
}

const passwordCreatedAt = async (subject: string) =>
  (
    await admin.get<{ type: string; createdDate: number }[]>(`${R}/users/${subject}/credentials`)
  ).body.find((c) => c.type === "password")?.createdDate;

const args = (tenantId: string, orgId: string, email: string, over: object = {}) => ({
  tenantId,
  orgId,
  email,
  firstName: "Synthetic",
  lastName: "Invitee",
  admin: false,
  allowNew: true,
  allowExisting: false,
  ...over,
});

describe("the invitee verbs against Keycloak", () => {
  it("creates an invitee whose code works only for its own required actions, and reissue replaces it", async () => {
    const tenantId = randomUUID();
    const orgId = await org();
    const email = `ana-${unique()}@${DOMAIN}`;
    const first = await broker.ensureInvitee(args(tenantId, orgId, email));
    if (first.kind !== "new") throw new Error(`expected new, got ${first.kind}`);
    // The right code reaches the pending required action.
    expect(await signInError(email, first.code)).toMatch(/not fully set up/i);

    const again = await broker.reissueCode({
      tenantId,
      orgId,
      subject: first.subject,
      admin: false,
      discard: false,
    });
    if (again.kind !== "code" || again.code === null) throw new Error("expected a code");
    expect(await signInError(email, again.code)).toMatch(/not fully set up/i);
    // One failed attempt only, last: two failures within a second would trip
    // Keycloak's brute-force check and make every later attempt read as invalid.
    expect(await signInError(email, first.code)).toMatch(/invalid user credentials/i);

    const members = await broker.orgMembers({ tenantId, orgId });
    expect(members.map((m) => m.subject)).toEqual([first.subject]);
    const tagged = await broker.taggedAccounts({ tenantId, orgId });
    expect(tagged).toEqual([
      expect.objectContaining({ subject: first.subject, used: false, inOtherOrganization: false }),
    ]);
  });

  it("finds a user by email exactly, not by a prefix of it", async () => {
    const tenantId = randomUUID();
    const orgId = await org();
    const long = `ana.long-${unique()}@${DOMAIN}`;
    await broker.ensureInvitee(args(tenantId, orgId, long));
    const short = long.replace("ana.long-", "ana.");
    expect(await broker.ensureInvitee(args(tenantId, orgId, short, { allowNew: false }))).toEqual({
      kind: "not-found",
    });
  });

  it("an admin's password write gives the credential a new creation time, so the account is used", async () => {
    const tenantId = randomUUID();
    const orgId = await org();
    const email = `bo-${unique()}@${DOMAIN}`;
    const r = await broker.ensureInvitee(args(tenantId, orgId, email));
    if (r.kind !== "new") throw new Error("expected new");
    const before = await passwordCreatedAt(r.subject);
    const recorded = (
      await admin.get<{ attributes?: Record<string, string[]> }>(`${R}/users/${r.subject}`)
    ).body.attributes?.[CODE_SET_AT]?.[0];
    expect(recorded).toBe(String(before));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await admin.put(`${R}/users/${r.subject}/reset-password`, {
      type: "password",
      value: `Reset-${randomUUID()}`,
      temporary: true,
    });
    expect(await passwordCreatedAt(r.subject)).not.toBe(before);
    // Still UPDATE_PASSWORD pending, but no longer the code the module set: used.
    expect(
      await broker.reissueCode({
        tenantId,
        orgId,
        subject: r.subject,
        admin: false,
        discard: false,
      }),
    ).toEqual({ kind: "used" });
    expect(
      await broker.ensureInvitee(args(tenantId, orgId, email, { allowExisting: true })),
    ).toMatchObject({ kind: "existing" });
  });

  it("refuses another tenant's unused account, and deletes only owned unused ones", async () => {
    const [tenantA, tenantB] = [randomUUID(), randomUUID()];
    const [orgA, orgB] = [await org(), await org()];
    const email = `cy-${unique()}@${DOMAIN}`;
    const theirs = await broker.ensureInvitee(args(tenantB, orgB, email));
    if (theirs.kind !== "new") throw new Error("expected new");
    expect(await broker.ensureInvitee(args(tenantA, orgA, email, { allowExisting: true }))).toEqual(
      {
        kind: "pending-elsewhere",
      },
    );
    expect(
      await broker.discardInvitee({ tenantId: tenantA, orgId: orgA, subject: theirs.subject }),
    ).toEqual({ kind: "not-owned" });
    await broker.leaveOrganization({ tenantId: tenantB, orgId: orgB, subject: theirs.subject });
    expect(await broker.orgMembers({ tenantId: tenantB, orgId: orgB })).toEqual([]);
    expect(
      await broker.discardInvitee({ tenantId: tenantB, orgId: orgB, subject: theirs.subject }),
    ).toEqual({ kind: "discarded" });
    expect((await admin.get(`${R}/users/${theirs.subject}`, [200, 404])).status).toBe(404);
  });

  it("the user profile lets only admins edit email and the invitation attributes", async () => {
    const profile = (
      await admin.get<{ attributes: { name: string; permissions?: { edit?: string[] } }[] }>(
        `${R}/users/profile`,
      )
    ).body;
    const edit = (name: string) =>
      profile.attributes.find((a) => a.name === name)?.permissions?.edit;
    expect(edit("email")).toEqual(["admin"]);
    expect(edit(CODE_SET_AT)).toEqual(["admin"]);
  });
});
