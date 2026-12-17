// Robot commands in the database (F-08 §4, §7, build phase 3): api queues a
// command with its audit `requested` row in one transaction (the row records
// that entry's number through afterAudit); robot-link moves the state with an
// outcome audit row correlated to it, as its real login humanagi_robot_link;
// neither can do the other's part; the cross-tenant due list is robot-link's.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createCoreDb,
  dueCommands,
  openDedicatedClient,
  type CoreDb,
  type DedicatedClient,
} from "@humanagi/db";
import { Repo } from "@humanagi/robot-link/repo";
import { createDb, type Db, type Query } from "../../src/db/index.js";
import {
  newRequestId,
  resetTenantTables,
  seedTwoTenants,
  type Seeded,
  type SeededTenant,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";

let superuser: pg.Client;
let platform: pg.Client;
let api: Db;
let link: CoreDb;
let dedicated: DedicatedClient;
let repo: Repo;
let seed: Seeded;

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  api = createDb(dbConfig("humanagi_api"));
  link = createCoreDb(dbConfig("humanagi_robot_link"), {
    tenantRole: "humanagi_robot_link_rw",
    applicationName: "humanagi-robot-link-test",
    max: 2,
  });
  dedicated = openDedicatedClient(dbConfig("humanagi_robot_link"), {
    applicationName: "humanagi-robot-link-test-due",
  });
  repo = new Repo(link);
});

afterAll(async () => {
  await dedicated.close();
  await link.close();
  await api.close();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, api);
});

// Synthetic command bytes and hash (fixture policy: protocol messages).
const PAYLOAD = Buffer.from([0x0a, 0x00]);
const HASH = Buffer.alloc(32, 7);

/** Queues a pause command the way api's POST does; returns its ID and requested seq. */
async function queue(t: SeededTenant, ttlMs = 10_000): Promise<{ id: string; seq: bigint }> {
  const id = randomUUID();
  let seq = 0n;
  await api.tx(
    {
      tenantId: t.tenantId,
      requestId: newRequestId(),
      actor: { kind: "person" },
      personId: seed.persons.p1,
    },
    (q: Query) => {
      const ref = q.audit({
        action: "robots.command.issued",
        stage: "requested",
        target: { kind: "robot", id: t.robotId },
        details: { command_id: id, verb: "pause", ttl_ms: ttlMs },
      });
      q.afterAudit(async (tail) => {
        seq = tail.seqOf(ref);
        await tail.query(
          `INSERT INTO app.commands (tenant_id, id, robot_id, verb, payload, issued_at, ttl_ms,
             expires_at, requested_seq, request_hash, issued_by, correlation_id)
           VALUES ($1, $2, $3, 'pause', $4, now(), $5::integer, now() + make_interval(secs => $5::integer / 1000.0),
             $6, $7, $8, 'req-synthetic')`,
          [t.tenantId, id, t.robotId, PAYLOAD, ttlMs, seq.toString(), HASH, seed.persons.p1],
        );
      });
      return Promise.resolve();
    },
  );
  return { id, seq };
}

async function auditRows(tenantId: string) {
  const r = await superuser.query<{
    seq: string;
    stage: string;
    actor_kind: string;
    actor_id: string | null;
    correlates_seq: string | null;
    details: Record<string, unknown>;
  }>(
    `SELECT seq::text AS seq, stage, actor_kind, actor_id, correlates_seq::text AS correlates_seq, details
     FROM app.audit_events WHERE tenant_id = $1 AND action = 'robots.command.issued' ORDER BY seq`,
    [tenantId],
  );
  return r.rows;
}

const stateOf = async (id: string) =>
  (await superuser.query<{ state: string }>("SELECT state FROM app.commands WHERE id = $1", [id]))
    .rows[0]?.state;

describe("queueing (api)", () => {
  it("records the command with the number of its audit requested row", async () => {
    const { id, seq } = await queue(seed.A);
    const rows = await auditRows(seed.A.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      seq: seq.toString(),
      stage: "requested",
      actor_kind: "person",
    });
    const c = await superuser.query<{ requested_seq: string; state: string }>(
      "SELECT requested_seq::text AS requested_seq, state FROM app.commands WHERE id = $1",
      [id],
    );
    expect(c.rows[0]).toEqual({ requested_seq: seq.toString(), state: "queued" });
  });

  it("rolls back the audit row when the command insert fails", async () => {
    const { id } = await queue(seed.A);
    // Same primary key again: the afterAudit insert fails, nothing commits.
    await expect(
      api.tx(
        { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
        (q) => {
          q.audit({
            action: "robots.command.issued",
            stage: "requested",
            target: { kind: "robot", id: seed.A.robotId },
            details: { command_id: id, verb: "pause", ttl_ms: 10_000 },
          });
          q.afterAudit((tail) =>
            tail
              .query(
                `INSERT INTO app.commands (tenant_id, id, robot_id, verb, payload, issued_at, ttl_ms,
                   expires_at, requested_seq, request_hash, issued_by, correlation_id)
                 SELECT tenant_id, id, robot_id, verb, payload, issued_at, ttl_ms, expires_at,
                   requested_seq, request_hash, issued_by, correlation_id
                 FROM app.commands WHERE id = $1`,
                [id],
              )
              .then(() => undefined),
          );
          return Promise.resolve();
        },
      ),
    ).rejects.toMatchObject({ code: "23505" });
    expect(await auditRows(seed.A.tenantId)).toHaveLength(1);
  });

  it("api's tenant role cannot change a command's state", async () => {
    const { id } = await queue(seed.A);
    await expectSqlState(
      api.tx(
        { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
        (q) => q.query("UPDATE app.commands SET state = 'accepted' WHERE id = $1", [id]),
      ),
      "42501",
    );
  });
});

describe("answers (robot-link)", () => {
  it("moves the state with an outcome row as the robot, correlated to requested", async () => {
    const { id, seq } = await queue(seed.A);
    const moved = await repo.move({
      tenantId: seed.A.tenantId,
      robotId: seed.A.robotId,
      commandId: id,
      to: "rejected",
      rejectReason: "not_allowed_in_state",
      answeredBy: seed.A.robotId,
      requestId: "req-synthetic",
    });
    expect(moved).toEqual({ verb: "pause", correlationId: "req-synthetic" });
    expect(await stateOf(id)).toBe("rejected");
    const rows = await auditRows(seed.A.tenantId);
    expect(rows[1]).toMatchObject({
      stage: "rejected",
      actor_kind: "robot",
      actor_id: seed.A.robotId,
      correlates_seq: seq.toString(),
      details: {
        command_id: id,
        verb: "pause",
        ttl_ms: 10_000,
        reject_reason: "not_allowed_in_state",
      },
    });
  });

  it("writes nothing for a duplicate answer (R5)", async () => {
    const { id } = await queue(seed.A);
    const m = {
      tenantId: seed.A.tenantId,
      robotId: seed.A.robotId,
      commandId: id,
      to: "completed" as const,
      missionResult: "done",
      answeredBy: seed.A.robotId,
      requestId: "r",
    };
    expect(await repo.move(m)).toBeDefined();
    expect(await repo.move(m)).toBeUndefined();
    expect((await auditRows(seed.A.tenantId)).map((r) => r.stage)).toEqual([
      "requested",
      "completed",
    ]);
  });

  it("lets one of two concurrent identical answers move the command, the other writing nothing", async () => {
    const { id } = await queue(seed.A);
    const m = {
      tenantId: seed.A.tenantId,
      robotId: seed.A.robotId,
      commandId: id,
      to: "accepted" as const,
      answeredBy: seed.A.robotId,
      requestId: "r",
    };
    // The second UPDATE waits on the first's row lock, then finds nothing to
    // move: it must roll back quietly, not fail the commit check.
    const results = await Promise.all([repo.move(m), repo.move(m)]);
    expect(results.filter((x) => x !== undefined)).toHaveLength(1);
    expect((await auditRows(seed.A.tenantId)).map((r) => r.stage)).toEqual([
      "requested",
      "accepted",
    ]);
  });

  it("expires as system, and a late answer still moves an expired command", async () => {
    const { id } = await queue(seed.A);
    const base = { tenantId: seed.A.tenantId, robotId: seed.A.robotId, commandId: id };
    expect(await repo.move({ ...base, to: "expired", requestId: "x" })).toBeDefined();
    expect(
      await repo.move({ ...base, to: "accepted", answeredBy: seed.A.robotId, requestId: "y" }),
    ).toBeDefined();
    const rows = await auditRows(seed.A.tenantId);
    expect(rows.map((r) => [r.stage, r.actor_kind])).toEqual([
      ["requested", "person"],
      ["expired", "system"],
      ["accepted", "robot"],
    ]);
  });

  it("cannot move another tenant's command", async () => {
    const { id } = await queue(seed.B);
    const moved = await repo.move({
      tenantId: seed.A.tenantId,
      robotId: seed.B.robotId,
      commandId: id,
      to: "accepted",
      answeredBy: seed.B.robotId,
      requestId: "r",
    });
    expect(moved).toBeUndefined();
    expect(await stateOf(id)).toBe("queued");
  });

  it("robot-link's tenant role cannot queue a command", async () => {
    await expectSqlState(
      link.tx(
        { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
        (q) =>
          q.query(
            `INSERT INTO app.commands (tenant_id, id, robot_id, verb, payload, issued_at, ttl_ms,
               expires_at, requested_seq, request_hash, issued_by, correlation_id)
             VALUES ($1, $2, $3, 'pause', $4, now(), 1000, now() + interval '1 second', 1, $5, $6, 'x')`,
            [seed.A.tenantId, randomUUID(), seed.A.robotId, PAYLOAD, HASH, seed.persons.p1],
          ),
      ),
      "42501",
    );
  });
});

describe("the due list", () => {
  it("lists queued commands across tenants, and not answered ones", async () => {
    const a = await queue(seed.A);
    const b = await queue(seed.B);
    const answered = await queue(seed.A);
    await repo.move({
      tenantId: seed.A.tenantId,
      robotId: seed.A.robotId,
      commandId: answered.id,
      to: "accepted",
      answeredBy: seed.A.robotId,
      requestId: "r",
    });
    const due = await dueCommands(dedicated);
    expect(due.map((d) => d.commandId).sort()).toEqual([a.id, b.id].sort());
    expect(due.find((d) => d.commandId === b.id)).toMatchObject({
      tenantId: seed.B.tenantId,
      robotId: seed.B.robotId,
      correlationId: "req-synthetic",
    });
  });

  it("drops a suspended tenant's commands", async () => {
    await queue(seed.B);
    await superuser.query("UPDATE app.tenants SET status = 'suspended' WHERE id = $1", [
      seed.B.tenantId,
    ]);
    expect(await dueCommands(dedicated)).toEqual([]);
  });

  it("is not callable by api's login", async () => {
    const c = await connect("humanagi_api");
    try {
      await expectSqlState(c.query("SELECT * FROM app.robot_link_due_commands()"), "42501");
    } finally {
      await c.end();
    }
  });
});
