// Synthetic test data (CLAUDE.md §5.2): people and organizations under broker.example.test; not real data.
/**
 * The invitee verbs against the dev stack's Keycloak (F-31, plan item 17),
 * called in process with the provisioning account, as the broker calls them.
 * Also checks the plan's acknowledged assumptions on the pinned Keycloak:
 * a reissued code replaces the old one, the exact email lookup, and that every
 * kind of password write gives the credential a new creation time.
 */
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  BROKER_DB_CONNECTIONS,
  BROKER_LOCK_CONNECTIONS,
  loadRealmConfig,
} from "../../src/config.js";
import { createPlatformDb, type PlatformDb } from "../../src/db/platform.js";
import { buildBroker } from "../../src/provision/broker.js";
import { createInvitees } from "../../src/provision/invitee.js";
import { createProvisioning } from "../../src/provision/service.js";
import { resetTenantTables } from "../db/fixtures/synthetic/tenants.js";
import { connect, dbConfig } from "../db/support/connections.js";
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
import {
  inProcessBroker,
  PLATFORM_VERBS,
  type BrokerClient,
} from "../../src/provision/broker-client.js";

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

// F-39 (plan item 23): the platform verbs, served by the real broker over the
// provisioner's database login, with the dev stack's Keycloak.
describe("the platform verbs over humanagi_provisioner", () => {
  let superuser: pg.Client;
  let platformDb: PlatformDb;
  let app: Awaited<ReturnType<typeof buildBroker>>;
  let lines: string[];
  let superAdmin = "";

  beforeAll(async () => {
    superuser = await connect("postgres");
    platformDb = createPlatformDb(dbConfig("humanagi_provisioner"), {
      max: BROKER_DB_CONNECTIONS,
      lockMax: BROKER_LOCK_CONNECTIONS,
      applicationName: "humanagi-broker-test",
      append: "provisioning",
    });
  });

  afterAll(async () => {
    await platformDb.close();
    await superuser.end();
  });

  beforeEach(async () => {
    await resetTenantTables(superuser);
    const row = await superuser.query<{ id: string }>(
      "INSERT INTO app.persons (keycloak_subject, display_name) VALUES ($1, 'Super Admin (synthetic)') RETURNING id",
      [`subject-${randomUUID()}`],
    );
    superAdmin = row.rows[0]?.id ?? "";
    await superuser.query(
      "INSERT INTO app.platform_grants (person_id, role) VALUES ($1, 'super_admin')",
      [superAdmin],
    );
    lines = [];
    const kc = new KeycloakAdmin(
      cfg.keycloakUrl,
      clientCredentialsToken(cfg.keycloakUrl, REALM, PROVISIONER_CLIENT, cfg.provisionerSecret),
    );
    const logger = createLogger(
      "provision-broker",
      new Writable({
        write(chunk: Buffer, _e, cb) {
          lines.push(chunk.toString());
          cb();
        },
      }),
    );
    app = await buildBroker({
      invitees: createInvitees(kc),
      provisioning: createProvisioning({
        platformDb,
        keycloak: kc,
        publicOrigin: cfg.publicOrigin,
        logger,
      }),
      logger,
    });
  });

  afterEach(async () => {
    await app.close();
  });

  const call = (path: string, payload: object, requestId: string) =>
    app.inject({ method: "POST", url: path, payload, headers: { "x-request-id": requestId } });

  it("creates a tenant under api's request ID, never logs the code, and refuses a repeat", async () => {
    const alias = `${PREFIX}${unique()}`;
    const body = {
      actorId: superAdmin,
      name: `Synthetic ${alias}`,
      alias,
      emailDomains: [DOMAIN],
      admin: { email: `first-${unique()}@${DOMAIN}`, firstName: "First", lastName: "Admin" },
    };
    const requestId = randomUUID();
    const res = await call(PLATFORM_VERBS.createTenant, body, requestId);
    expect(res.statusCode).toBe(200);
    const created = res.json<{ tenantId: string; code: string }>();
    expect(created.code).toHaveLength(20);
    expect(lines.join("")).not.toContain(created.code);

    const rows = await superuser.query<{ actor_kind: string; actor_id: string | null }>(
      "SELECT DISTINCT actor_kind, actor_id FROM app.platform_audit_events WHERE request_id = $1 AND action LIKE 'platform.%'",
      [requestId],
    );
    expect(rows.rows).toEqual([{ actor_kind: "person", actor_id: superAdmin }]);

    const list = await call(PLATFORM_VERBS.listTenants, {}, randomUUID());
    expect(list.json()).toEqual([
      expect.objectContaining({ tenantId: created.tenantId, alias, awaitingFirstAdmin: true }),
    ]);

    const again = await call(PLATFORM_VERBS.createTenant, body, randomUUID());
    expect([again.statusCode, again.json()]).toEqual([
      409,
      { error: "refused", code: "tenant-exists" },
    ]);
  });

  it("refuses a create by a person without the platform grant: nothing is written", async () => {
    await superuser.query("DELETE FROM app.platform_grants WHERE person_id = $1", [superAdmin]);
    const requestId = randomUUID();
    const res = await call(
      PLATFORM_VERBS.createTenant,
      {
        actorId: superAdmin,
        name: "Synthetic refused",
        alias: `${PREFIX}${unique()}`,
        emailDomains: [DOMAIN],
        admin: { email: `x-${unique()}@${DOMAIN}`, firstName: "X", lastName: "Y" },
      },
      requestId,
    );
    expect(res.statusCode).toBe(502);
    const rows = await superuser.query(
      "SELECT 1 FROM app.platform_audit_events WHERE request_id = $1",
      [requestId],
    );
    expect(rows.rows).toEqual([]);
  });
});
