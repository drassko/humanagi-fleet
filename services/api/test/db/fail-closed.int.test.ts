// Failing closed (F-03, CUJ 2): outside db.tx, tenant tables are refused with
// 42501 whether or not they have rows; inside the tenant role with no tenant
// set, queries raise "tenant context not set" instead of returning zero rows.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  TX_PRELUDE,
  TenantContextMissing,
  type Db,
  type Query,
} from "../../src/db/index.js";
import {
  newRequestId,
  resetTenantTables,
  seedCommands,
  seedMaps,
  seedPresence,
  seedEvents,
  seedStateChanges,
  seedTelemetry,
  seedTwoTenants,
  seedUploads,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState, tenantTables } from "./support/connections.js";
import { seedSensorKits } from "./support/sensors.js";

let superuser: pg.Client;
let platform: pg.Client;
let api: pg.Client;
let db: Db;
let seed: Seeded;
let tables: string[];

/** SELECT, INSERT, UPDATE and DELETE on `table`; each must be refused. */
function statements(table: string): string[] {
  return [
    `SELECT * FROM app.${table}`,
    `INSERT INTO app.${table} (tenant_id) VALUES (NULL)`,
    `UPDATE app.${table} SET tenant_id = tenant_id`,
    `DELETE FROM app.${table}`,
  ];
}

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  api = await connect("humanagi_api");
  db = createDb(dbConfig("humanagi_api"));
  tables = await tenantTables(superuser);
  await resetTenantTables(superuser);
  seed = await seedAll();
});

/**
 * The tenants, and rows in the tables no tenant seed fills. A scan that meets
 * no row never evaluates the policy, so an empty table cannot show that it
 * fails closed: a hypertable with no chunks plans an empty scan (F-08), and
 * F-12's upload tables are empty until seeded.
 */
async function seedAll(): Promise<Seeded> {
  const seeded = await seedTwoTenants(platform, db);
  await seedTelemetry(superuser, seeded);
  await seedPresence(superuser, seeded);
  await seedCommands(superuser, seeded);
  const kits = await seedSensorKits(platform, superuser, db, seeded);
  await seedUploads(superuser, seeded, kits);
  await seedMaps(superuser, seeded);
  return seeded;
}

afterAll(async () => {
  await db.close();
  await api.end();
  await platform.end();
  await superuser.end();
});

describe("outside db.tx", () => {
  it("humanagi_api is refused on every tenant table, with rows seeded", async () => {
    for (const table of tables) {
      for (const sql of statements(table)) await expectSqlState(api.query(sql), "42501");
    }
  });

  it("humanagi_api is refused on every tenant table, after the tables are emptied", async () => {
    await resetTenantTables(superuser);
    try {
      for (const table of tables) {
        for (const sql of statements(table)) await expectSqlState(api.query(sql), "42501");
      }
    } finally {
      // Every table gets its rows back, so the tests after this one see them.
      seed = await seedAll();
    }
  });

  it("a connection reused after a committed tenant transaction is refused", async () => {
    // The same statements db.tx sends, on one connection that stays open afterwards.
    await api.query(TX_PRELUDE);
    await api.query("SELECT set_config('app.tenant_id', $1, true)", [seed.A.tenantId]);
    const inside = await api.query("SELECT id FROM app.sites");
    expect(inside.rows.length).toBe(2);
    await api.query("COMMIT");
    for (const table of tables)
      await expectSqlState(api.query(`SELECT * FROM app.${table}`), "42501");
  });

  it("humanagi_platform is refused on every tenant table", async () => {
    for (const table of tables) {
      for (const sql of statements(table)) await expectSqlState(platform.query(sql), "42501");
    }
  });
});

describe("ingest's login outside its tenant role (F-12)", () => {
  it("humanagi_ingest is refused on every tenant table", async () => {
    const ingest = await connect("humanagi_ingest");
    try {
      for (const table of tables) {
        for (const sql of statements(table)) await expectSqlState(ingest.query(sql), "42501");
      }
    } finally {
      await ingest.end();
    }
  });

  it("inside humanagi_ingest_rw without a tenant, its tables raise 'tenant context not set'", async () => {
    const ingest = await connect("humanagi_ingest");
    try {
      for (const table of [
        "mission_runs",
        "captures",
        "upload_files",
        "robots",
        "sensor_attachments",
      ]) {
        await ingest.query("BEGIN; SET LOCAL ROLE humanagi_ingest_rw");
        try {
          const err = await expectSqlState(
            ingest.query(`SELECT * FROM app.${table}`),
            "P0001",
          ).catch((e: unknown) => {
            throw new Error(`app.${table}: ${(e as Error).message}`);
          });
          expect(err.hint, table).toBe("humanagi:tenant-context");
        } finally {
          await ingest.query("ROLLBACK");
        }
      }
    } finally {
      await ingest.end();
    }
  });
});

describe("the audit tables outside db.tx (F-05)", () => {
  it("humanagi_api is refused on audit_events and audit_heads", async () => {
    await expectSqlState(api.query("SELECT * FROM app.audit_events"), "42501");
    await expectSqlState(api.query("SELECT * FROM app.audit_heads"), "42501");
  });

  it("inside the tenant role without a tenant, audit_events raises and audit_heads is refused", async () => {
    await api.query(TX_PRELUDE);
    try {
      const err = await expectSqlState(api.query("SELECT * FROM app.audit_events"), "P0001");
      expect(err.hint).toBe("humanagi:tenant-context");
    } finally {
      await api.query("ROLLBACK");
    }
    await api.query(TX_PRELUDE);
    try {
      await expectSqlState(api.query("SELECT * FROM app.audit_heads"), "42501");
    } finally {
      await api.query("ROLLBACK");
    }
  });
});

describe("inside the tenant role without a tenant", () => {
  async function inTenantRole(setting: string | null, sql: string): Promise<unknown> {
    await api.query(TX_PRELUDE);
    try {
      if (setting !== null)
        await api.query("SELECT set_config('app.tenant_id', $1, true)", [setting]);
      return await api.query(sql);
    } finally {
      await api.query("ROLLBACK");
    }
  }

  // A hypertable with no chunks (the tables are emptied above) plans an empty
  // scan: its policy is never evaluated, so it returns no rows instead of
  // raising. Nothing leaks; the test below checks it raises once it has rows.
  const HYPERTABLES = new Set(["telemetry_samples", "robot_state_changes", "robot_events"]);
  const plainTables = () => tables.filter((t) => !HYPERTABLES.has(t));

  /** expectSqlState, naming the table when the statement does not raise. */
  const raises = (table: string, run: Promise<unknown>) =>
    expectSqlState(run, "P0001").catch((err: unknown) => {
      throw new Error(`app.${table}: ${(err as Error).message}`);
    });

  // Whether a scan of an empty table evaluates the policy depends on the plan
  // (an index scan does, a sequential scan does not), so every table must have
  // rows for these checks to mean anything.
  it("starts with rows in every plain tenant table", async () => {
    for (const table of plainTables()) {
      const { rows } = await superuser.query(`SELECT 1 FROM app.${table} LIMIT 1`);
      expect(rows, `app.${table} has no row; seed it in seedAll()`).toHaveLength(1);
    }
  });

  it("raises 'tenant context not set' when no tenant is set", async () => {
    for (const table of plainTables()) {
      const err = await raises(table, inTenantRole(null, `SELECT * FROM app.${table}`));
      expect(err.message).toBe("tenant context not set");
      expect(err.hint).toBe("humanagi:tenant-context");
    }
  });

  it("raises 'tenant context not set' when the tenant is an empty string", async () => {
    for (const table of plainTables()) {
      const err = await raises(table, inTenantRole("", `SELECT * FROM app.${table}`));
      expect(err.message).toBe("tenant context not set");
    }
  });

  it("raises tenant context not set on the hypertables once they have rows", async () => {
    await resetTenantTables(superuser);
    seed = await seedTwoTenants(platform, db);
    await seedTelemetry(superuser, seed);
    await seedStateChanges(superuser, seed);
    await seedEvents(superuser, seed);
    for (const table of HYPERTABLES) {
      for (const setting of [null, ""]) {
        const err = await raises(table, inTenantRole(setting, `SELECT * FROM app.${table}`));
        expect(err.message).toBe("tenant context not set");
      }
    }
    // Empty, they return nothing: closed, though without the error.
    await resetTenantTables(superuser);
    for (const table of HYPERTABLES) {
      expect(await inTenantRole(null, `SELECT * FROM app.${table}`)).toMatchObject({ rows: [] });
    }
  });

  it("raises the cast error (22P02) when the tenant is not a UUID", async () => {
    // The case above ends with the tenant tables empty, and a scan of an empty table never
    // evaluates its policy: seed the tenants (and their sites) first, as that case does.
    seed = await seedTwoTenants(platform, db);
    await expectSqlState(inTenantRole("not-a-uuid", "SELECT * FROM app.sites"), "22P02");
  });
});

describe("the entry points refuse a missing tenant before any query", () => {
  it("tx refuses a tenant ID that is not a UUID", async () => {
    let ran = false;
    await expect(
      db.tx(
        { tenantId: "not-a-uuid", requestId: newRequestId(), actor: { kind: "system" } },
        () => {
          ran = true;
          return Promise.resolve();
        },
      ),
    ).rejects.toBeInstanceOf(TenantContextMissing);
    expect(ran).toBe(false);
  });

  it("tx refuses a person ID that is not a UUID", async () => {
    await expect(
      db.tx(
        {
          tenantId: seed.A.tenantId,
          requestId: newRequestId(),
          personId: "nobody",
          actor: { kind: "system" },
        },
        () => Promise.resolve(),
      ),
    ).rejects.toBeInstanceOf(TenantContextMissing);
  });

  it("tx refuses a robot actor whose ID is not a UUID (F-07)", async () => {
    let ran = false;
    await expect(
      db.tx(
        {
          tenantId: seed.A.tenantId,
          requestId: newRequestId(),
          actor: { kind: "robot", robotId: "Q-07" },
        },
        () => {
          ran = true;
          return Promise.resolve();
        },
      ),
    ).rejects.toBeInstanceOf(TenantContextMissing);
    expect(ran).toBe(false);
  });

  it("the job functions refuse a caller without a tenant (F-20a)", async () => {
    const worker = await connect("humanagi_worker");
    try {
      await worker.query("BEGIN; SET LOCAL ROLE humanagi_worker_rw");
      const err = await expectSqlState(
        worker.query("SELECT app.job_enqueue('dbtest.a', '{}'::jsonb, '{}'::jsonb)"),
        "P0001",
      );
      expect(err.hint).toBe("humanagi:tenant-context");
      await worker.query("ROLLBACK; BEGIN; SET LOCAL ROLE humanagi_worker_rw");
      const err2 = await expectSqlState(
        worker.query("SELECT app.job_payload(gen_random_uuid(), gen_random_uuid())"),
        "P0001",
      );
      expect(err2.hint).toBe("humanagi:tenant-context");
      await worker.query("ROLLBACK");
    } finally {
      await worker.end();
    }
  });

  it("a Query used after its transaction ended throws", async () => {
    let kept: Query | undefined;
    await db.tx(
      { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
      (q) => {
        kept = q;
        return Promise.resolve();
      },
    );
    await expect(kept?.query("SELECT 1")).rejects.toThrow("Query used after its transaction ended");
  });
});
