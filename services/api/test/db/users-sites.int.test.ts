// F-31's database layer (Technical Plan §2): the invitation CHECK, the RESTRICT
// site key, the last-tenant-admin trigger, the new functions and their grants,
// and the people queries of src/db/tenant-people.ts.
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db, type Query } from "../../src/db/index.js";
import {
  expiredInvitations,
  insertGrant,
  insertInvitedMembership,
  listPeople,
  memberByEmail,
  memberById,
  personById,
} from "../../src/db/tenant-people.js";
import {
  newRequestId,
  resetTenantTables,
  SEED,
  seedGrant,
  seedMembership,
  seedPerson,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";

const SYSTEM = { kind: "system" } as const;

let superuser: pg.Client;
let platform: pg.Client;
let api: pg.Client;
let db: Db;
let seed: Seeded;

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  api = await connect("humanagi_api");
  db = createDb(dbConfig("humanagi_api"), { lockConnections: 2 });
});

afterAll(async () => {
  await db.close();
  await api.end();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
});

/** A seeding transaction in `tenantId` (nothing to audit). */
function inTenant<T>(tenantId: string, fn: (q: Query) => Promise<T>): Promise<T> {
  return db.tx({ tenantId, requestId: newRequestId(), actor: SYSTEM }, fn, SEED);
}

async function personWithEmail(name: string, email: string): Promise<string> {
  const id = await seedPerson(platform, name);
  await platform.query("UPDATE app.persons SET email = $2 WHERE id = $1", [id, email]);
  return id;
}

describe("the invitation CHECK and the defaults", () => {
  it("defaults a new membership to active", async () => {
    const person = await seedPerson(platform, "Default Person (synthetic)");
    const status = await inTenant(seed.A.tenantId, async (q) => {
      await q.query("INSERT INTO app.memberships (tenant_id, person_id) VALUES ($1, $2)", [
        seed.A.tenantId,
        person,
      ]);
      return q.query<{ status: string }>(
        "SELECT status FROM app.memberships WHERE person_id = $1",
        [person],
      );
    });
    expect(status).toEqual([{ status: "active" }]);
  });

  it("refuses an invited membership without its invitation, and invitation columns on an active one", async () => {
    const person = await seedPerson(platform, "Checked Person (synthetic)");
    await expectSqlState(
      inTenant(seed.A.tenantId, (q) =>
        q.query(
          "INSERT INTO app.memberships (tenant_id, person_id, status) VALUES ($1, $2, 'invited')",
          [seed.A.tenantId, person],
        ),
      ),
      "23514",
    );
    await expectSqlState(
      inTenant(seed.A.tenantId, (q) =>
        q.query(
          "INSERT INTO app.memberships (tenant_id, person_id, status, invitation_id, invited_until) VALUES ($1, $2, 'active', gen_random_uuid(), now())",
          [seed.A.tenantId, person],
        ),
      ),
      "23514",
    );
  });
});

describe("the RESTRICT site key", () => {
  it("refuses deleting a site a grant points at, and allows an empty one", async () => {
    await expectSqlState(
      inTenant(seed.A.tenantId, (q) =>
        q.query("DELETE FROM app.sites WHERE id = $1", [seed.A.siteIds[0]]),
      ),
      "23503",
    );
    await inTenant(seed.A.tenantId, (q) =>
      q.query("DELETE FROM app.sites WHERE id = $1", [seed.A.siteIds[1]]),
    );
  });
});

describe("the last-tenant-admin trigger", () => {
  // In the seed, p1 is each tenant's only (all-sites) tenant admin.
  const p1Admin = () =>
    "DELETE FROM app.role_grants WHERE person_id = $1 AND role = 'tenant_admin'";

  it("refuses removing, demoting or suspending the only active admin", async () => {
    for (const [sql, params] of [
      [p1Admin(), [seed.persons.p1]],
      ["DELETE FROM app.memberships WHERE person_id = $1", [seed.persons.p1]],
      ["UPDATE app.memberships SET status = 'suspended' WHERE person_id = $1", [seed.persons.p1]],
    ] as const) {
      const err = await expectSqlState(
        inTenant(seed.A.tenantId, (q) => q.query(sql, [...params])),
        "P0001",
      );
      expect(err.hint).toBe("humanagi:last-admin");
    }
  });

  it("allows it while another active admin remains, and never counts an invited or site-limited one", async () => {
    await inTenant(seed.A.tenantId, (q) =>
      seedGrant(q, seed.A.tenantId, seed.persons.p2, "tenant_admin"),
    );
    await inTenant(seed.A.tenantId, (q) => q.query(p1Admin(), [seed.persons.p1]));

    // An invited admin does not count: p2 is now the only active one.
    const invited = await seedPerson(platform, "Invited Admin (synthetic)");
    await inTenant(seed.A.tenantId, async (q) => {
      await seedMembership(q, seed.A.tenantId, invited, "invited");
      await seedGrant(q, seed.A.tenantId, invited, "tenant_admin");
    });
    await expectSqlState(
      inTenant(seed.A.tenantId, (q) =>
        q.query("UPDATE app.memberships SET status = 'suspended' WHERE person_id = $1", [
          seed.persons.p2,
        ]),
      ),
      "P0001",
    );
  });

  it("ignores changes to members who are not tenant admins, in a tenant without one", async () => {
    await inTenant(seed.A.tenantId, async (q) => {
      // Suspending an operator never runs the count.
      await q.query("UPDATE app.memberships SET status = 'suspended' WHERE person_id = $1", [
        seed.persons.p2,
      ]);
    });
  });

  it("lets exactly one of two admins demoting each other commit", async () => {
    await inTenant(seed.A.tenantId, (q) =>
      seedGrant(q, seed.A.tenantId, seed.persons.p2, "tenant_admin"),
    );
    let arrived = 0;
    let release: () => void = () => undefined;
    const bothDeleted = new Promise<void>((resolve) => (release = resolve));
    const demote = (person: string) =>
      inTenant(seed.A.tenantId, async (q) => {
        await q.query(p1Admin(), [person]);
        arrived += 1;
        if (arrived === 2) release();
        await bothDeleted;
      });
    const results = await Promise.allSettled([demote(seed.persons.p1), demote(seed.persons.p2)]);
    const failed = results.filter((r) => r.status === "rejected");
    expect(failed).toHaveLength(1);
    expect((failed[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "P0001",
      hint: "humanagi:last-admin",
    });
  });

  it("raises when the transaction runs above READ COMMITTED", async () => {
    await inTenant(seed.A.tenantId, (q) =>
      seedGrant(q, seed.A.tenantId, seed.persons.p2, "tenant_admin"),
    );
    await superuser.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    try {
      await superuser.query(p1Admin(), [seed.persons.p1]);
      await expectSqlState(superuser.query("COMMIT"), "P0001");
    } finally {
      await superuser.query("ROLLBACK").catch(() => undefined);
    }
  });
});

describe("tenant functions (humanagi_tenant_rw)", () => {
  it("list only the current tenant's people and subjects", async () => {
    const outsider = await seedPerson(platform, "Outsider (synthetic)");
    await inTenant(seed.B.tenantId, (q) => seedMembership(q, seed.B.tenantId, outsider));
    const people = await inTenant(seed.A.tenantId, (q) =>
      q.query<{ out_person_id: string }>("SELECT out_person_id FROM app.tenant_people()"),
    );
    expect(people.map((p) => p.out_person_id).sort()).toEqual(
      [seed.persons.p1, seed.persons.p2].sort(),
    );
    const subjects = await inTenant(seed.A.tenantId, (q) =>
      q.query("SELECT out_subject FROM app.tenant_member_subjects()"),
    );
    expect(subjects).toHaveLength(2);
  });

  it("reads the current tenant's email domains", async () => {
    await platform.query("UPDATE app.tenants SET email_domains = $2 WHERE id = $1", [
      seed.A.tenantId,
      ["example.test"],
    ]);
    const rows = await inTenant(seed.A.tenantId, (q) =>
      q.query<{ d: string[] }>("SELECT app.tenant_email_domains() AS d"),
    );
    expect(rows).toEqual([{ d: ["example.test"] }]);
  });

  it("session_delete_for_member ends the member's sessions in the current tenant only", async () => {
    const session = async (tenantId: string) => {
      const idHash = randomBytes(32);
      const now = new Date();
      await db.sessionCreate({
        idHash,
        personId: seed.persons.p2,
        authority: "tenant",
        tenantId,
        orgAlias: "alias",
        kcSid: randomUUID(),
        stepUpAt: null,
        now,
        expiresAt: new Date(now.getTime() + 3_600_000),
      });
      return idHash;
    };
    const inA = await session(seed.A.tenantId);
    const inB = await session(seed.B.tenantId);
    const deleted = await inTenant(seed.A.tenantId, (q) =>
      q.query<{ n: number }>("SELECT app.session_delete_for_member($1) AS n", [seed.persons.p2]),
    );
    expect(deleted).toEqual([{ n: 1 }]);
    expect(await db.sessionGet(inA)).toBeNull();
    expect(await db.sessionGet(inB)).not.toBeNull();
  });

  it("are refused outside a tenant transaction", async () => {
    for (const fn of [
      "app.tenant_people()",
      "app.tenant_email_domains()",
      "app.tenant_member_subjects()",
      `app.session_delete_for_member('${seed.persons.p1}')`,
    ]) {
      await expectSqlState(api.query(`SELECT ${fn}`), "42501");
    }
  });
});

describe("platform functions (humanagi_api)", () => {
  it("platform_grant_for_email answers for a super admin's email, case-insensitively", async () => {
    const admin = await personWithEmail("Super Admin (synthetic)", "Root@Example.test");
    await platform.query(
      "INSERT INTO app.platform_grants (person_id, role) VALUES ($1, 'super_admin')",
      [admin],
    );
    expect(await db.platformGrantForEmail("root@example.TEST")).toBe(true);
    expect(await db.platformGrantForEmail("someone@example.test")).toBe(false);
  });

  it("repair_tenants lists the active tenants and their organizations", async () => {
    const rows = await db.repairTenants();
    expect(rows).toEqual(
      expect.arrayContaining([
        { tenantId: seed.A.tenantId, orgId: seed.A.orgId },
        { tenantId: seed.B.tenantId, orgId: seed.B.orgId },
      ]),
    );
  });

  it("are refused to the tenant role", async () => {
    await expectSqlState(
      inTenant(seed.A.tenantId, (q) => q.query("SELECT app.platform_grant_for_email('x@y.test')")),
      "42501",
    );
    await expectSqlState(
      inTenant(seed.A.tenantId, (q) => q.query("SELECT * FROM app.repair_tenants()")),
      "42501",
    );
  });
});

describe("the email lock", () => {
  it("answers busy while another holder has the key, and runs once it is free", async () => {
    let inside: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (inside = resolve));
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => (finish = resolve));
    const first = db.withEmailLock("humanagi.invite:test:a@example.test", async () => {
      inside();
      await done;
      return "first";
    });
    await held;
    expect(
      await db.withEmailLock("humanagi.invite:test:a@example.test", () => Promise.resolve(1)),
    ).toBe("busy");
    expect(
      await db.withEmailLock("humanagi.invite:test:b@example.test", () => Promise.resolve(2)),
    ).toBe(2);
    finish();
    expect(await first).toBe("first");
    expect(
      await db.withEmailLock("humanagi.invite:test:a@example.test", () => Promise.resolve(3)),
    ).toBe(3);
  });
});

describe("the people queries", () => {
  it("lists people with grants, inviter and paging, and filters by site", async () => {
    const page1 = await inTenant(seed.A.tenantId, (q) => listPeople(q, { limit: 1 }));
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).not.toBeNull();
    const after = page1.items[0];
    const page2 = await inTenant(seed.A.tenantId, (q) =>
      listPeople(q, {
        limit: 1,
        ...(after === undefined ? {} : { after: { name: after.name, personId: after.personId } }),
      }),
    );
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
    expect(page2.items[0]?.personId).not.toBe(after?.personId);

    // Site 2 has no grants; the all-sites tenant admin p1 is still listed.
    const onSite2 = await inTenant(seed.A.tenantId, (q) =>
      listPeople(q, { siteId: seed.A.siteIds[1], limit: 10 }),
    );
    expect(onSite2.items.map((p) => p.personId)).toEqual([seed.persons.p1]);
  });

  it("finds a member by email or ID, and an invited one with its inviter", async () => {
    const invitee = await personWithEmail("Ivo Invitee (synthetic)", "ivo@example.test");
    const until = new Date(Date.now() + 7 * 86_400_000);
    const membershipId = await inTenant(seed.A.tenantId, (q) =>
      insertInvitedMembership(q, {
        personId: invitee,
        invitationId: randomUUID(),
        invitedUntil: until,
        invitedBy: seed.persons.p1,
        accountCreated: true,
      }),
    );
    const byEmail = await inTenant(seed.A.tenantId, (q) => memberByEmail(q, "IVO@example.test"));
    expect(byEmail).toMatchObject({ membershipId, personId: invitee, status: "invited" });
    expect(await inTenant(seed.B.tenantId, (q) => memberByEmail(q, "ivo@example.test"))).toBeNull();
    const byId = await inTenant(seed.A.tenantId, (q) => memberById(q, invitee));
    expect(byId?.accountCreated).toBe(true);
    const person = await inTenant(seed.A.tenantId, (q) => personById(q, invitee));
    expect(person).toMatchObject({
      status: "invited",
      joinedWithCode: true,
      invitedBy: { personId: seed.persons.p1, name: "Person One (synthetic)" },
    });
  });

  it("adds a grant once and answers the existing one after", async () => {
    const first = await inTenant(seed.A.tenantId, (q) =>
      insertGrant(q, seed.persons.p2, "viewer", seed.A.siteIds[1]),
    );
    const again = await inTenant(seed.A.tenantId, (q) =>
      insertGrant(q, seed.persons.p2, "viewer", seed.A.siteIds[1]),
    );
    expect(first.created).toBe(true);
    expect(again).toEqual({ grant: first.grant, created: false });
    const allSites = await inTenant(seed.A.tenantId, (q) =>
      insertGrant(q, seed.persons.p2, "analyst", null),
    );
    const allSitesAgain = await inTenant(seed.A.tenantId, (q) =>
      insertGrant(q, seed.persons.p2, "analyst", null),
    );
    expect(allSitesAgain.grant.grantId).toBe(allSites.grant.grantId);
  });

  it("lists expired invitations of created accounts whose code is not voided", async () => {
    const make = async (name: string, until: Date, accountCreated: boolean) => {
      const id = await seedPerson(platform, name);
      await inTenant(seed.A.tenantId, (q) =>
        insertInvitedMembership(q, {
          personId: id,
          invitationId: randomUUID(),
          invitedUntil: until,
          invitedBy: seed.persons.p1,
          accountCreated,
        }),
      );
      return id;
    };
    const past = new Date(Date.now() - 86_400_000);
    const expired = await make("Expired (synthetic)", past, true);
    await make("Existing account (synthetic)", past, false);
    await make("Pending (synthetic)", new Date(Date.now() + 86_400_000), true);
    const rows = await inTenant(seed.A.tenantId, (q) => expiredInvitations(q, new Date()));
    expect(rows.map((r) => r.personId)).toEqual([expired]);
  });
});
