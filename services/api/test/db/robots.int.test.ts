// Robot tables and the current-certificate read (F-07, plan item 9): the
// constraints of Technical Plan §2, and app.robot_current_certificates() as
// robot-link and ingest will call it. Synthetic data (fixtures/synthetic).
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db, type Query } from "../../src/db/index.js";
import {
  newRequestId,
  resetTenantTables,
  SEED,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";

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
});

function underA<T>(fn: (q: Query) => Promise<T>): Promise<T> {
  return db.tx(
    { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
    fn,
    SEED,
  );
}

const MODEL = "(SELECT id FROM app.robot_models WHERE code = 'GO2-W')";

function register(q: Query, name: string, serial: string, siteId = seed.A.siteIds[0]) {
  return q.query(
    `INSERT INTO app.robots (tenant_id, site_id, name, model_id, hardware_serial, role, created_by)
     VALUES ($1, $2, $3, ${MODEL}, $4, 'inspection', $5) RETURNING id`,
    [seed.A.tenantId, siteId, name, serial, seed.persons.p1],
  );
}

/** Retires a robot as the API does: no site, the site's name kept, no current certificate. */
function retire(q: Query, robotId: string) {
  return q.query(
    `UPDATE app.robots SET retired_at = now(), retired_by = $2, site_id = NULL,
       site_name_at_retire = 'Plant A1', current_certificate_id = NULL WHERE id = $1`,
    [robotId, seed.persons.p1],
  );
}

/** The current certificates, called as robot-link's role will call them. */
async function currentCertificates(): Promise<{ tenant: string; robot: string }[]> {
  await superuser.query("BEGIN");
  try {
    await superuser.query("SET LOCAL ROLE humanagi_robot_gateway");
    const result = await superuser.query<{ out_tenant_id: string; out_robot_id: string }>(
      "SELECT out_tenant_id, out_robot_id FROM app.robot_current_certificates()",
    );
    return result.rows.map((r) => ({ tenant: r.out_tenant_id, robot: r.out_robot_id }));
  } finally {
    await superuser.query("ROLLBACK");
  }
}

describe("the model catalogue", () => {
  it("ships GO2-W, A2-W and G1 with physical values to confirm", async () => {
    const result = await superuser.query<{ code: string; specs_status: string }>(
      "SELECT code, specs_status FROM app.robot_models WHERE max_speed_mps IS NULL ORDER BY code",
    );
    expect(result.rows).toEqual([
      { code: "A2-W", specs_status: "to_confirm" },
      { code: "G1", specs_status: "to_confirm" },
      { code: "GO2-W", specs_status: "to_confirm" },
    ]);
  });

  it("refuses a confirmed model without its physical values", async () => {
    await expectSqlState(
      superuser.query("UPDATE app.robot_models SET specs_status = 'confirmed' WHERE code = 'G1'"),
      "23514",
    );
  });

  it("cannot be changed by the tenant role", async () => {
    await expectSqlState(
      underA((q) => q.query("UPDATE app.robot_models SET name = 'x' WHERE code = 'G1'")),
      "42501",
    );
  });
});

describe("robots", () => {
  it("keeps the serial number and name unique among robots that are not retired", async () => {
    await expectSqlState(
      underA((q) => register(q, "Robot A1", "other-serial")),
      "23505",
    );
    const serial = await superuser.query<{ hardware_serial: string }>(
      "SELECT hardware_serial FROM app.robots WHERE id = $1",
      [seed.A.robotId],
    );
    const original = serial.rows[0]?.hardware_serial ?? "";
    // Case and whitespace do not make a different serial number.
    await expectSqlState(
      underA((q) => register(q, "Another", ` ${original.toLowerCase()} `)),
      "23505",
    );
    // Once retired, both are free again.
    await underA(async (q) => {
      await retire(q, seed.A.robotId);
      await register(q, "Robot A1", original);
    });
  });

  it("allows the same serial number in another tenant", async () => {
    const serial = await superuser.query<{ hardware_serial: string }>(
      "SELECT hardware_serial FROM app.robots WHERE id = $1",
      [seed.A.robotId],
    );
    await db.tx(
      { tenantId: seed.B.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
      (q) =>
        q.query(
          `INSERT INTO app.robots (tenant_id, site_id, name, model_id, hardware_serial, role, created_by)
           VALUES ($1, $2, 'Twin', ${MODEL}, $3, 'guide', $4)`,
          [seed.B.tenantId, seed.B.siteIds[0], serial.rows[0]?.hardware_serial, seed.persons.p1],
        ),
      SEED,
    );
  });

  it("refuses a site without a robot that is not retired, and a retired robot with a site", async () => {
    await expectSqlState(
      underA((q) =>
        q.query("UPDATE app.robots SET site_id = NULL WHERE id = $1", [seed.A.robotId]),
      ),
      "23514",
    );
    await expectSqlState(
      underA((q) =>
        q.query(
          "UPDATE app.robots SET retired_at = now(), current_certificate_id = NULL WHERE id = $1",
          [seed.A.robotId],
        ),
      ),
      "23514",
    );
  });

  it("refuses a retired robot that still has a current certificate", async () => {
    await expectSqlState(
      underA((q) =>
        q.query("UPDATE app.robots SET retired_at = now(), site_id = NULL WHERE id = $1", [
          seed.A.robotId,
        ]),
      ),
      "23514",
    );
  });

  it("blocks deleting a site with an active robot (23503), but not after it is retired", async () => {
    // The second site has no grants, so only the robot can block its deletion.
    const site = seed.A.siteIds[1];
    const [robot] = await underA((q) => register(q, "Robot on site 2", "serial-site-2", site));
    const robotId = (robot as { id: string }).id;
    await expectSqlState(
      underA((q) => q.query("DELETE FROM app.sites WHERE id = $1", [site])),
      "23503",
    );
    await underA(async (q) => {
      await retire(q, robotId);
      await q.query("DELETE FROM app.sites WHERE id = $1", [site]);
    });
    const after = await superuser.query<{ site_id: string | null; site_name_at_retire: string }>(
      "SELECT site_id, site_name_at_retire FROM app.robots WHERE id = $1",
      [robotId],
    );
    expect(after.rows[0]).toEqual({ site_id: null, site_name_at_retire: "Plant A1" });
  });

  it("allows one unused, uncancelled token per robot", async () => {
    const insert = (q: Query) =>
      q.query(
        `INSERT INTO app.robot_enrollment_tokens (tenant_id, robot_id, secret_sha256, issued_by, expires_at)
         VALUES ($1, $2, decode(md5('a') || md5('b'), 'hex'), $3, now() + interval '1 day')`,
        [seed.A.tenantId, seed.A.robotId, seed.persons.p1],
      );
    await underA(insert);
    await expectSqlState(underA(insert), "23505");
  });
});

describe("app.robot_current_certificates()", () => {
  it("lists the current certificates of every active tenant", async () => {
    expect(await currentCertificates()).toEqual(
      expect.arrayContaining([
        { tenant: seed.A.tenantId, robot: seed.A.robotId },
        { tenant: seed.B.tenantId, robot: seed.B.robotId },
      ]),
    );
    expect(await currentCertificates()).toHaveLength(2);
  });

  it("omits a suspended tenant's robots", async () => {
    await platform.query("UPDATE app.tenants SET status = 'suspended' WHERE id = $1", [
      seed.B.tenantId,
    ]);
    expect(await currentCertificates()).toEqual([
      { tenant: seed.A.tenantId, robot: seed.A.robotId },
    ]);
  });

  it("drops a certificate as soon as a revoke commits", async () => {
    await underA((q) =>
      q.query(
        `WITH ended AS (
           UPDATE app.robot_certificates SET ended_at = now(), end_reason = 'revoked', ended_by = $2
           WHERE id = $1 RETURNING robot_id)
         UPDATE app.robots SET current_certificate_id = NULL WHERE id IN (SELECT robot_id FROM ended)`,
        [seed.A.certificateId, seed.persons.p1],
      ),
    );
    expect(await currentCertificates()).toEqual([
      { tenant: seed.B.tenantId, robot: seed.B.robotId },
    ]);
  });

  it("drops a retired robot", async () => {
    await underA(async (q) => {
      await q.query(
        "UPDATE app.robot_certificates SET ended_at = now(), end_reason = 'retired', ended_by = $2 WHERE id = $1",
        [seed.A.certificateId, seed.persons.p1],
      );
      await retire(q, seed.A.robotId);
    });
    expect(await currentCertificates()).toEqual([
      { tenant: seed.B.tenantId, robot: seed.B.robotId },
    ]);
  });

  it("lists only the new certificate after a renewal supersedes the old one", async () => {
    const fingerprint = async (id: string) =>
      (
        await superuser.query<{ fp: string }>(
          "SELECT encode(fingerprint_sha256, 'hex') AS fp FROM app.robot_certificates WHERE id = $1",
          [id],
        )
      ).rows[0]?.fp;
    const old = await fingerprint(seed.A.certificateId);
    const newId = await underA(async (q) => {
      const [token] = await q.query<{ id: string }>(
        `INSERT INTO app.robot_enrollment_tokens (tenant_id, robot_id, secret_sha256, issued_by, expires_at)
         VALUES ($1, $2, decode(md5('c') || md5('d'), 'hex'), $3, now() + interval '1 day') RETURNING id`,
        [seed.A.tenantId, seed.A.robotId, seed.persons.p1],
      );
      const [cert] = await q.query<{ id: string }>(
        `INSERT INTO app.robot_certificates (tenant_id, robot_id, serial_hex, fingerprint_sha256,
           public_key_sha256, not_before, not_after, issuer_key_id, certificate_pem, token_id)
         VALUES ($1, $2, md5('e'), decode(md5('f') || md5('g'), 'hex'), decode(md5('h') || md5('i'), 'hex'),
           now(), now() + interval '365 days', 'ab', 'synthetic', $3) RETURNING id`,
        [seed.A.tenantId, seed.A.robotId, token?.id],
      );
      await q.query(
        "UPDATE app.robot_certificates SET ended_at = now(), end_reason = 'superseded' WHERE id = $1",
        [seed.A.certificateId],
      );
      await q.query(
        `UPDATE app.robot_enrollment_tokens SET used_at = now(),
           bound_public_key_sha256 = decode(md5('h') || md5('i'), 'hex'), certificate_id = $2 WHERE id = $1`,
        [token?.id, cert?.id],
      );
      await q.query("UPDATE app.robots SET current_certificate_id = $2 WHERE id = $1", [
        seed.A.robotId,
        cert?.id,
      ]);
      return cert?.id ?? "";
    });
    const renewed = await fingerprint(newId);
    await superuser.query("BEGIN");
    try {
      await superuser.query("SET LOCAL ROLE humanagi_robot_gateway");
      const rows = await superuser.query<{ fp: string }>(
        "SELECT encode(out_fingerprint_sha256, 'hex') AS fp FROM app.robot_current_certificates() WHERE out_robot_id = $1",
        [seed.A.robotId],
      );
      expect(rows.rows.map((r) => r.fp)).toEqual([renewed]);
      expect(rows.rows.map((r) => r.fp)).not.toContain(old);
    } finally {
      await superuser.query("ROLLBACK");
    }
  });

  it("restores the caller's tenant context", async () => {
    await superuser.query("BEGIN");
    try {
      await superuser.query("SELECT set_config('app.tenant_id', $1, true)", [seed.A.tenantId]);
      await superuser.query("SET LOCAL ROLE humanagi_robot_gateway");
      await superuser.query("SELECT * FROM app.robot_current_certificates()");
      const after = await superuser.query<{ t: string }>(
        "SELECT current_setting('app.tenant_id', true) AS t",
      );
      expect(after.rows[0]?.t).toBe(seed.A.tenantId);
    } finally {
      await superuser.query("ROLLBACK");
    }
  });

  it("cannot be executed by humanagi_api or humanagi_tenant_rw", async () => {
    const api = await connect("humanagi_api");
    try {
      await expectSqlState(api.query("SELECT * FROM app.robot_current_certificates()"), "42501");
    } finally {
      await api.end();
    }
    await expectSqlState(
      underA((q) => q.query("SELECT * FROM app.robot_current_certificates()")),
      "42501",
    );
  });
});
