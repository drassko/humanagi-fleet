// Sensor kits in the database (F-11, Technical Plan §4; item 17): grants,
// triggers, the platform functions that assign and withdraw, the tenant
// functions that attach and detach, and the retirement trigger. Synthetic
// tenants, robots, serials and labels (CLAUDE.md §5.2).
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, TX_PRELUDE, type Db, type Query } from "../../src/db/index.js";
import {
  newRequestId,
  resetTenantTables,
  SEED,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";
import {
  assignKit,
  attachKit,
  ensureLaunchCatalogue,
  platformRow,
  seedKit,
  withdrawKit,
} from "./support/sensors.js";

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let seed: Seeded;

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  db = createDb(dbConfig("humanagi_api"));
});

afterAll(async () => {
  await db.close();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
  await ensureLaunchCatalogue(superuser);
});

const asA = () => ({
  tenantId: seed.A.tenantId,
  siteId: seed.A.siteIds[0],
  robotId: seed.A.robotId,
  personId: seed.persons.p1,
});

/** A tenant transaction as p1, tenant A's admin (fixture writes: nothing to audit). */
function underA<T>(fn: (q: Query) => Promise<T>): Promise<T> {
  return db.tx(
    {
      tenantId: seed.A.tenantId,
      requestId: newRequestId(),
      personId: seed.persons.p1,
      actor: { kind: "person" },
    },
    fn,
    SEED,
  );
}

/** A second robot in tenant A at its first site, of the given model. */
async function newRobot(model: "A2-W" | "GO2-W"): Promise<string> {
  const rows = await superuser.query<{ id: string }>(
    `INSERT INTO app.robots (tenant_id, site_id, name, model_id, hardware_serial, role, created_by)
     VALUES ($1, $2, $3, (SELECT id FROM app.robot_models WHERE code = $4), $5, 'inspection', $6)
     RETURNING id`,
    [
      seed.A.tenantId,
      seed.A.siteIds[0],
      `Robot ${randomUUID()}`,
      model,
      `SN-${randomUUID()}`,
      seed.persons.p1,
    ],
  );
  return rows.rows[0]?.id ?? "";
}

async function hintOf(action: Promise<unknown>): Promise<string> {
  const err = await expectSqlState(action, "P0001");
  return String((err as { hint?: unknown }).hint);
}

describe("platform tables", () => {
  it("the tenant role is refused on the unit tables", async () => {
    for (const table of ["sensor_units", "sensor_platform_units", "sensor_platform_unit_members"]) {
      await expectSqlState(
        underA((q) => q.query(`SELECT 1 FROM app.${table}`)),
        "42501",
      );
    }
  });

  it("a retired identifier and a retired label can be registered again", async () => {
    const unit = `INSERT INTO app.sensor_units (type_id, type_major, vendor, identifier_kind, identifier)
                  VALUES ('optris.pi-thermal', 1, 'Optris', 'vendor_serial', 'SYN-1') RETURNING id`;
    const first = await superuser.query<{ id: string }>(unit);
    await expectSqlState(superuser.query(unit), "23505");
    await superuser.query("UPDATE app.sensor_units SET retired_at = now() WHERE id = $1", [
      first.rows[0]?.id,
    ]);
    await superuser.query(unit);
    const kit = await seedKit(superuser, "Kit 1");
    await expectSqlState(seedKit(superuser, "Kit 1"), "23505");
    await superuser.query(
      "UPDATE app.sensor_platform_unit_members SET released_at = now() WHERE platform_unit_id = $1",
      [kit],
    );
    await superuser.query("UPDATE app.sensor_platform_units SET retired_at = now() WHERE id = $1", [
      kit,
    ]);
    await seedKit(superuser, "Kit 1");
  });

  it("sensor_platform_unit_members_frozen_while_held refuses changes to a held kit", async () => {
    const kit = await seedKit(superuser);
    await assignKit(platform, kit, seed.A.tenantId);
    expect(
      await hintOf(
        superuser.query(
          "UPDATE app.sensor_platform_unit_members SET released_at = now() WHERE platform_unit_id = $1",
          [kit],
        ),
      ),
    ).toBe("humanagi:unit-held");
  });

  it("sensor_descriptors_append_only refuses UPDATE and DELETE", async () => {
    expect(
      await hintOf(superuser.query("UPDATE app.sensor_descriptors SET loaded_at = now()")),
    ).toBe("humanagi:descriptor-immutable");
    expect(await hintOf(superuser.query("DELETE FROM app.sensor_descriptors"))).toBe(
      "humanagi:descriptor-immutable",
    );
  });
});

describe("the platform functions", () => {
  it("refuse a wrong, mismatched or missing platform sequence", async () => {
    const kit = await seedKit(superuser);
    const other = await seedKit(superuser);
    const requestId = newRequestId();
    const call = (seq: string | null, req = requestId) =>
      platform.query("SELECT app.platform_assign_sensor_kit($1, $2, $3, $4::bigint)", [
        seed.A.tenantId,
        kit,
        req,
        seq,
      ]);
    const forOther = await platformRow(
      platform,
      "sensors.platform_unit.assigned",
      other,
      seed.A.tenantId,
      requestId,
    );
    expect(await hintOf(call(forOther))).toBe("humanagi:anchor-mismatch");
    const forKit = await platformRow(
      platform,
      "sensors.platform_unit.assigned",
      kit,
      seed.A.tenantId,
      requestId,
    );
    expect(await hintOf(call(forKit, newRequestId()))).toBe("humanagi:anchor-mismatch");
    expect(await hintOf(call(null))).toBe("humanagi:anchor-mismatch");
  });

  it("refuse a withdrawal whose platform sequence is wrong, mismatched or missing", async () => {
    const kit = await seedKit(superuser);
    const other = await seedKit(superuser);
    await assignKit(platform, kit, seed.A.tenantId);
    const requestId = newRequestId();
    const call = (seq: string | null, req = requestId) =>
      platform.query("SELECT * FROM app.platform_withdraw_sensor_kit($1::uuid, $2, $3::bigint)", [
        kit,
        req,
        seq,
      ]);
    const row = (unit: string) =>
      platformRow(platform, "sensors.platform_unit.withdrawn", unit, seed.A.tenantId, requestId);
    expect(await hintOf(call(await row(other)))).toBe("humanagi:anchor-mismatch");
    expect(await hintOf(call(await row(kit), newRequestId()))).toBe("humanagi:anchor-mismatch");
    expect(await hintOf(call(null))).toBe("humanagi:anchor-mismatch");
    // The kit is still held: nothing was withdrawn.
    const held = await superuser.query<{ current_tenant_id: string | null }>(
      "SELECT current_tenant_id FROM app.sensor_platform_units WHERE id = $1",
      [kit],
    );
    expect(held.rows[0]?.current_tenant_id).toBe(seed.A.tenantId);
  });

  it("write both chain entries, the tenant entry naming the platform row, and restore the tenant", async () => {
    const kit = await seedKit(superuser);
    const requestId = newRequestId();
    await platform.query("BEGIN");
    const seq = await platformRow(
      platform,
      "sensors.platform_unit.assigned",
      kit,
      seed.A.tenantId,
      requestId,
    );
    const assigned = await platform.query<{ id: string }>(
      "SELECT app.platform_assign_sensor_kit($1, $2, $3, $4::bigint) AS id",
      [seed.A.tenantId, kit, requestId, seq],
    );
    const tenant = await platform.query<{ t: string | null }>(
      "SELECT current_setting('app.tenant_id', true) AS t",
    );
    await platform.query("COMMIT");
    expect(tenant.rows[0]?.t ?? "").toBe("");
    const entries = await superuser.query<{
      details: { assignment_id: string; platform_seq: string };
      actor_kind: string;
    }>(
      "SELECT details, actor_kind FROM app.audit_events WHERE tenant_id = $1 AND action = 'sensors.platform_unit.assigned'",
      [seed.A.tenantId],
    );
    expect(entries.rows).toEqual([
      { details: { assignment_id: assigned.rows[0]?.id, platform_seq: seq }, actor_kind: "system" },
    ]);
    const holder = await superuser.query<{ current_tenant_id: string }>(
      "SELECT current_tenant_id FROM app.sensor_platform_units WHERE id = $1",
      [kit],
    );
    expect(holder.rows[0]?.current_tenant_id).toBe(seed.A.tenantId);
  });

  it("refuse a second assignment, and a refused assign leaves no platform row", async () => {
    const kit = await seedKit(superuser);
    await assignKit(platform, kit, seed.A.tenantId);
    await expect(assignKit(platform, kit, seed.B.tenantId)).rejects.toMatchObject({
      hint: "humanagi:unit-held",
    });
    const rows = await superuser.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM app.platform_audit_events WHERE action = 'sensors.platform_unit.assigned' AND target_id = $1",
      [kit],
    );
    expect(rows.rows[0]?.n).toBe("1");
  });

  it("withdrawal ends the attachment with platform_withdrawn and records it", async () => {
    const kit = await seedKit(superuser);
    const assignment = await assignKit(platform, kit, seed.A.tenantId);
    await attachKit(db, asA(), assignment);
    expect(await withdrawKit(platform, kit, seed.A.tenantId)).toEqual({
      assignmentId: assignment,
      endedAttachment: true,
    });
    const attachment = await superuser.query<{ detach_reason: string; detached_by: string | null }>(
      "SELECT detach_reason, detached_by FROM app.sensor_attachments WHERE assignment_id = $1",
      [assignment],
    );
    expect(attachment.rows).toEqual([{ detach_reason: "platform_withdrawn", detached_by: null }]);
    const actions = await superuser.query<{ action: string }>(
      "SELECT action FROM app.audit_events WHERE tenant_id = $1 AND action LIKE 'sensors.%' ORDER BY seq",
      [seed.A.tenantId],
    );
    expect(actions.rows.map((r) => r.action)).toEqual([
      "sensors.platform_unit.assigned",
      "sensors.platform_unit.attached",
      "sensors.platform_unit.detached",
      "sensors.platform_unit.withdrawn",
    ]);
    // A still reads its ended rows; B reads none of them.
    const seen = (tenantId: string) =>
      db.tx({ tenantId, requestId: newRequestId(), actor: { kind: "system" } }, (q) =>
        q.query("SELECT id FROM app.sensor_platform_assignments WHERE id = $1", [assignment]),
      );
    expect(await seen(seed.A.tenantId)).toHaveLength(1);
    expect(await seen(seed.B.tenantId)).toHaveLength(0);
  });
});

describe("the tenant functions", () => {
  async function assignedToA(): Promise<string> {
    return assignKit(platform, await seedKit(superuser), seed.A.tenantId);
  }

  it("attach, and a repeat changes nothing and takes no lock", async () => {
    const assignment = await assignedToA();
    expect((await attachKit(db, asA(), assignment)).created).toBe(true);
    const repeat = await underA(async (q) => {
      const rows = await q.query("SELECT * FROM app.attach_sensor_kit($1, $2, $3)", [
        seed.A.siteIds[0],
        seed.A.robotId,
        assignment,
      ]);
      const xact = await q.query("SELECT pg_current_xact_id_if_assigned() IS NULL AS none");
      return { created: rows[0]?.["out_created"], none: xact[0]?.["none"] };
    });
    expect(repeat).toEqual({ created: false, none: true });
  });

  it("refuse with each condition's hint", async () => {
    const assignment = await assignedToA();
    const attach = (site: string, robot: string, a: string) =>
      hintOf(
        underA((q) => q.query("SELECT * FROM app.attach_sensor_kit($1, $2, $3)", [site, robot, a])),
      );
    expect(await attach(seed.A.siteIds[1], seed.A.robotId, assignment)).toBe("humanagi:not-found");
    expect(await attach(seed.A.siteIds[0], seed.A.robotId, randomUUID())).toBe(
      "humanagi:assignment-not-current",
    );
    const go2w = await newRobot("GO2-W");
    expect(await attach(seed.A.siteIds[0], go2w, assignment)).toBe("humanagi:kit-model-mismatch");
    await attachKit(db, asA(), assignment);
    const other = await newRobot("A2-W");
    expect(await attach(seed.A.siteIds[0], other, assignment)).toBe("humanagi:already-attached");
    expect(await attach(seed.A.siteIds[0], seed.A.robotId, await assignedToA())).toBe(
      "humanagi:robot-has-kit",
    );
  });

  it("refuse without a session tenant", async () => {
    const assignment = await assignedToA();
    const api = await connect("humanagi_api");
    try {
      await api.query(TX_PRELUDE);
      try {
        await api.query("SELECT set_config('app.person_id', $1, true)", [seed.persons.p1]);
        const err = await expectSqlState(
          api.query("SELECT * FROM app.attach_sensor_kit($1, $2, $3)", [
            seed.A.siteIds[0],
            seed.A.robotId,
            assignment,
          ]),
          "P0001",
        );
        expect(err.hint).toBe("humanagi:tenant-context");
      } finally {
        await api.query("ROLLBACK");
      }
    } finally {
      await api.end();
    }
  });

  it("refuse without a session person", async () => {
    const assignment = await assignedToA();
    const call = db.tx(
      { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
      (q) =>
        q.query("SELECT * FROM app.attach_sensor_kit($1, $2, $3)", [
          seed.A.siteIds[0],
          seed.A.robotId,
          assignment,
        ]),
    );
    expect(await hintOf(call)).toBe("humanagi:person-context");
  });

  it("detach records the session person, and refuses when nothing is attached", async () => {
    await attachKit(db, asA(), await assignedToA());
    const detach = () =>
      underA((q) =>
        q.query("SELECT app.detach_sensor_kit($1, $2)", [seed.A.siteIds[0], seed.A.robotId]),
      );
    await detach();
    const rows = await superuser.query<{ detached_by: string; detach_reason: string }>(
      "SELECT detached_by, detach_reason FROM app.sensor_attachments WHERE robot_id = $1",
      [seed.A.robotId],
    );
    expect(rows.rows).toEqual([{ detached_by: seed.persons.p1, detach_reason: "detached" }]);
    expect(await hintOf(detach())).toBe("humanagi:not-attached");
  });

  it("an ended attachment is never reopened", async () => {
    await attachKit(db, asA(), await assignedToA());
    await underA((q) =>
      q.query("SELECT app.detach_sensor_kit($1, $2)", [seed.A.siteIds[0], seed.A.robotId]),
    );
    await expectSqlState(
      underA((q) =>
        q.query("UPDATE app.sensor_attachments SET detached_at = NULL, detach_reason = NULL"),
      ),
      "42501",
    );
    expect(
      await hintOf(
        superuser.query(
          "UPDATE app.sensor_attachments SET detached_at = NULL, detached_by = NULL, detach_reason = NULL",
        ),
      ),
    ).toBe("humanagi:attachment-ended");
  });
});

describe("retiring a robot", () => {
  it("ends its kit's attachment with robot_retired, the retiring person and one audit entry", async () => {
    await attachKit(
      db,
      asA(),
      await assignKit(platform, await seedKit(superuser), seed.A.tenantId),
    );
    await underA((q) =>
      q.query(
        "UPDATE app.robots SET retired_at = now(), site_id = NULL, current_certificate_id = NULL WHERE id = $1",
        [seed.A.robotId],
      ),
    );
    const rows = await superuser.query<{ detach_reason: string; detached_by: string }>(
      "SELECT detach_reason, detached_by FROM app.sensor_attachments WHERE robot_id = $1",
      [seed.A.robotId],
    );
    expect(rows.rows).toEqual([{ detach_reason: "robot_retired", detached_by: seed.persons.p1 }]);
    const entries = await superuser.query<{ actor_kind: string; actor_id: string; reason: string }>(
      `SELECT actor_kind, actor_id, details->>'reason' AS reason FROM app.audit_events
       WHERE tenant_id = $1 AND action = 'sensors.platform_unit.detached'`,
      [seed.A.tenantId],
    );
    expect(entries.rows).toEqual([
      { actor_kind: "person", actor_id: seed.persons.p1, reason: "robot_retired" },
    ]);
  });
});

describe("concurrency", () => {
  it("runs at READ COMMITTED", async () => {
    const rows = await underA((q) =>
      q.query("SELECT current_setting('transaction_isolation') AS level"),
    );
    expect(rows[0]?.["level"]).toBe("read committed");
  });

  it("a withdrawal racing an attach never leaves a withdrawn kit attached", async () => {
    for (let i = 0; i < 5; i += 1) {
      const kit = await seedKit(superuser);
      const assignment = await assignKit(platform, kit, seed.A.tenantId);
      await Promise.allSettled([
        attachKit(db, asA(), assignment),
        withdrawKit(platform, kit, seed.A.tenantId),
      ]);
      const current = await superuser.query(
        `SELECT 1 FROM app.sensor_attachments a JOIN app.sensor_platform_assignments s ON s.id = a.assignment_id
         WHERE a.detached_at IS NULL AND s.withdrawn_at IS NOT NULL`,
      );
      expect(current.rows).toEqual([]);
      await superuser.query(
        "UPDATE app.sensor_attachments SET detached_at = now(), detach_reason = 'detached' WHERE detached_at IS NULL",
      );
    }
  });

  it("a retire racing an attach never leaves a kit on a retired robot", async () => {
    const robot = await newRobot("A2-W");
    const assignment = await assignKit(platform, await seedKit(superuser), seed.A.tenantId);
    await Promise.allSettled([
      attachKit(db, { ...asA(), robotId: robot }, assignment),
      underA((q) =>
        q.query("UPDATE app.robots SET retired_at = now(), site_id = NULL WHERE id = $1", [robot]),
      ),
    ]);
    const current = await superuser.query(
      `SELECT 1 FROM app.sensor_attachments a JOIN app.robots r ON r.id = a.robot_id
       WHERE a.detached_at IS NULL AND r.retired_at IS NOT NULL`,
    );
    expect(current.rows).toEqual([]);
  });
});
