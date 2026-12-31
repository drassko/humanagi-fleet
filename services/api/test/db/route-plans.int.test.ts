// F-16 (plan item 31; design TP §8, §10): plan requests, app.route_plan_finish and
// app.route_plan_sweep against the real database. Route rows come from the real reduced fixture
// of site C (seedMapSite); POIs, people, plans and job slots are synthetic. The live worker may
// claim the plan.route jobs requests enqueue, so the caps are made deterministic with job slots
// the superuser inserts with run_after an hour ahead (no worker claims them; the depth
// functions count them), and the sweep's cases use plans and slots the superuser writes, with
// assertions on the rows (the live sweep may close them first, with the same answer).
import { randomUUID } from "node:crypto";
import type { DocPoi } from "@humanagi/shared/maps/editor";
import type { RoutePlanRequest } from "@humanagi/shared/routes";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/index.js";
import { PLAN_REQUEST_EXEMPT, requestPlan, type PlanCaps } from "../../src/db/route-plans.js";
import { ProblemError } from "../../src/plugins/problem.js";
import { resetTenantTables, seedTwoTenants, type Seeded } from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";
import { publishSeedVersion, seedMapSite } from "./support/maps.js";

let superuser: pg.Client;
let platform: pg.Client;
let workerLogin: pg.Client;
let listener: pg.Client;
let db: Db;
let seed: Seeded;
let site: { siteId: string; mapId: string };
let number: number;
const notices: string[] = [];
const PUMP = randomUUID();
const VALVE = randomUUID();
const CAPS: PlanCaps = { maxPending: 10, maxPendingTenant: 6 };

const tenant = () => seed.A.tenantId;
const person = () => seed.persons.p1;
const poi = (nodeId: number, name: string, id: string): DocPoi => ({
  id,
  nodeId,
  name,
  sensorPlatformType: null,
  aim: [],
  tasks: {},
});
const body = (): RoutePlanRequest => ({
  mapVersion: number,
  robotModel: "GO2-W",
  stops: [{ poiId: PUMP }, { poiId: VALVE }],
  order: { kind: "free" },
});

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  workerLogin = await connect("humanagi_worker");
  listener = await connect("postgres");
  await listener.query("LISTEN hf_live_site");
  listener.on("notification", (n) => {
    if (n.payload !== undefined) notices.push(n.payload);
  });
  db = createDb(dbConfig("humanagi_api"));
});

afterAll(async () => {
  await db.close();
  await listener.end();
  await workerLogin.end();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  await superuser.query("DELETE FROM app.job_slots WHERE queue = 'plan.route'");
  seed = await seedTwoTenants(platform, db);
  site = await seedMapSite(superuser, db, tenant(), person());
  number = await publishSeedVersion(superuser, db, tenant(), person(), site.siteId, (d) => ({
    ...d,
    pois: [poi(6, "Pump P-101", PUMP), poi(9, "Valve V-7", VALVE)],
  }));
  notices.length = 0;
});

async function rows<R extends object>(sql: string, params: unknown[] = []): Promise<R[]> {
  return (await superuser.query<R>(sql, params)).rows;
}

function request(
  tenantId = tenant(),
  personId = person(),
  caps = CAPS,
  b: RoutePlanRequest = body(),
): Promise<string> {
  return db.tx(
    { tenantId, requestId: `test-${randomUUID()}`, personId, actor: { kind: "person" } },
    (q) => requestPlan(q, { siteId: site.siteId, personId, body: b, caps }),
    PLAN_REQUEST_EXEMPT,
  );
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ProblemError) return err.slug;
    throw err;
  }
  return "accepted";
}

/** `n` queued plan.route slots of a tenant that no worker claims for an hour. */
async function parked(tenantId: string, n: number): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    await superuser.query(
      `INSERT INTO app.job_slots (tenant_id, queue, run_after, expires_at, correlation_id)
       VALUES ($1, 'plan.route', now() + interval '1 hour', now() + interval '2 hours', 'test')`,
      [tenantId],
    );
  }
}

/** As the worker's tenant role in `tenantId`, as the plan job's result transaction runs. */
async function asWorker<R extends object>(
  tenantId: string,
  sql: string,
  params: unknown[],
): Promise<R[]> {
  await superuser.query("BEGIN");
  try {
    await superuser.query("SET LOCAL ROLE humanagi_worker_rw");
    await superuser.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const out = await superuser.query<R>(sql, params);
    await superuser.query("COMMIT");
    return out.rows;
  } catch (err) {
    await superuser.query("ROLLBACK");
    throw err;
  }
}

/** A pending plan and its job slot, written as the superuser (no worker claims a slot it can't). */
async function planWithSlot(slot: {
  state: "queued" | "active" | "dead" | "missing";
  deadReason?: string;
  lastError?: string;
  expiresIn?: string;
  leaseIn?: string;
}): Promise<string> {
  const planId = randomUUID();
  const jobId = randomUUID();
  const [v] = await rows<{ id: string }>(
    "SELECT id FROM app.map_versions WHERE site_id = $1 AND number = $2",
    [site.siteId, number],
  );
  if (slot.state !== "missing") {
    await superuser.query(
      `INSERT INTO app.job_slots (id, tenant_id, queue, state, run_after, expires_at, correlation_id,
         dead_reason, finished_at, lease_until, lease_token, attempts)
       VALUES ($1, $2, 'plan.route', $3, now() + interval '1 hour', now() + $4::interval, 'test',
         $5, CASE WHEN $3 = 'dead' THEN now() END,
         CASE WHEN $3 = 'active' THEN now() + $6::interval END,
         CASE WHEN $3 = 'active' THEN gen_random_uuid() END, 1)`,
      [
        jobId,
        tenant(),
        slot.state,
        slot.expiresIn ?? "1 hour",
        slot.deadReason ?? null,
        slot.leaseIn ?? "300 seconds",
      ],
    );
    await superuser.query(
      `INSERT INTO app.jobs (tenant_id, id, queue, data, last_error)
       VALUES ($1, $2, 'plan.route', jsonb_build_object('planId', $3::text), $4)`,
      [tenant(), jobId, planId, slot.lastError ?? null],
    );
  }
  await superuser.query(
    `INSERT INTO app.route_plans (id, tenant_id, site_id, map_id, version_id, robot_model_id,
       requested_by, request, state, job_id)
     VALUES ($1, $2, $3, $4, $5, (SELECT id FROM app.robot_models WHERE code = 'GO2-W'), $6, '{}',
       'pending', $7)`,
    [planId, tenant(), site.siteId, site.mapId, v?.id, person(), jobId],
  );
  return planId;
}

const stateOf = async (planId: string) =>
  (
    await rows<{ state: string; reason: string | null }>(
      "SELECT state, reason FROM app.route_plans WHERE id = $1",
      [planId],
    )
  )[0];

const sweep = () => workerLogin.query("SELECT app.route_plan_sweep() AS summary");

async function noticeFor(planId: string): Promise<Record<string, unknown> | undefined> {
  for (let i = 0; i < 20; i += 1) {
    const hit = notices
      .map((n) => JSON.parse(n) as Record<string, unknown>)
      .find((n) => n["planId"] === planId);
    if (hit !== undefined) return hit;
    await new Promise((r) => setTimeout(r, 50));
  }
  return undefined;
}

describe("plan requests", () => {
  it("insert a pending plan with its job, and supersede the person's earlier pending plan", async () => {
    const first = await request();
    const [row] = await rows<{ state: string; job_id: string; request: RoutePlanRequest }>(
      "SELECT state, job_id, request FROM app.route_plans WHERE id = $1",
      [first],
    );
    expect(row?.request).toEqual(body());
    const [job] = await rows<{ queue: string; data: unknown }>(
      `SELECT s.queue, j.data FROM app.job_slots s JOIN app.jobs j ON j.id = s.id WHERE s.id = $1`,
      [row?.job_id],
    );
    expect(job).toEqual({ queue: "plan.route", data: { planId: first } });
    const second = await request();
    // The live worker may have finished the first plan already; if not, it is superseded.
    const before = await stateOf(first);
    expect(["superseded", "no_home", null]).toContain(before?.reason ?? null);
    expect(second).not.toBe(first);
  });

  it("refuse a version that is not current, rolling the supersede back", async () => {
    const first = await planWithSlot({ state: "queued" });
    const stale = { ...body(), mapVersion: number - 1 };
    expect(await refusal(request(tenant(), person(), CAPS, stale))).toBe("map-not-current");
    expect(await stateOf(first)).toEqual({ state: "pending", reason: null });
  });

  it("refuse a POI that is not placed in the version", async () => {
    const b = { ...body(), stops: [{ poiId: PUMP }, { poiId: randomUUID() }] };
    expect(await refusal(request(tenant(), person(), CAPS, b))).toBe("poi-not-in-version");
  });

  it("check via-points against the version's nodes and the POIs' own nodes (F-17b)", async () => {
    const withVia = (via: number[]) => ({
      ...body(),
      start: { nodeId: 0 },
      stops: [{ poiId: PUMP }, { poiId: VALVE, locked: true, via }],
    });
    expect(await refusal(request(tenant(), person(), CAPS, withVia([99999])))).toBe("unknown-node");
    // The valve sits on node 9: a via-point there is its own leg's end.
    expect(await refusal(request(tenant(), person(), CAPS, withVia([9])))).toBe("invalid-via");
    const [free] = await rows<{ node_id: number }>(
      `SELECT n.node_id FROM app.route_nodes n JOIN app.map_versions v ON v.id = n.version_id
        WHERE v.site_id = $1 AND v.number = $2 AND n.node_id NOT IN (0, 6, 9)
        ORDER BY n.node_id LIMIT 1`,
      [site.siteId, number],
    );
    expect(await refusal(request(tenant(), person(), CAPS, withVia([free?.node_id ?? -1])))).toBe(
      "accepted",
    );
  });

  it("refuse at the tenant's cap, counting another tenant's jobs only for the install's", async () => {
    await parked(tenant(), 6);
    expect(await refusal(request())).toBe("too-many-pending-plans");
    await superuser.query("DELETE FROM app.job_slots WHERE queue = 'plan.route'");
    await parked(seed.B.tenantId, 10);
    expect(await refusal(request())).toBe("planning-busy");
    await superuser.query("DELETE FROM app.job_slots WHERE queue = 'plan.route'");
    await parked(seed.B.tenantId, 9);
    expect(await refusal(request())).toBe("accepted");
  });

  it("count superseded plans' queued jobs against the tenant's cap", async () => {
    await parked(tenant(), 4);
    await request();
    // The second request supersedes the first plan, but its job still counts (depth 5 → 6).
    expect(await refusal(request())).toBe("accepted");
    expect(await refusal(request())).toBe("too-many-pending-plans");
  });

  it("let exactly one of two concurrent requests through one below the cap", async () => {
    await parked(tenant(), 5);
    const outcomes = await Promise.all([
      refusal(request(tenant(), seed.persons.p1)),
      refusal(request(tenant(), seed.persons.p2)),
    ]);
    expect(outcomes.sort()).toEqual(["accepted", "too-many-pending-plans"]);
  });

  it("refuse a person's seventh request in a minute, across their superseded plans", async () => {
    const roomy = { maxPending: 1000, maxPendingTenant: 1000 };
    for (let i = 0; i < 6; i += 1) {
      expect(await refusal(request(tenant(), person(), roomy))).toBe("accepted");
    }
    expect(await refusal(request(tenant(), person(), roomy))).toBe("too-many-pending-plans");
  });
});

describe("app.route_plan_finish", () => {
  it("writes a pending plan once, in its own tenant only, and publishes the plan id", async () => {
    const planId = await planWithSlot({ state: "active", leaseIn: "300 seconds" });
    const result = { outcome: "infeasible" };
    const call = "SELECT app.route_plan_finish($1, $2, $3, $4, $5) AS wrote";
    const asB = await asWorker<{ wrote: boolean }>(seed.B.tenantId, call, [
      planId,
      "infeasible",
      result,
      "no_home",
      null,
    ]);
    expect(asB).toEqual([{ wrote: false }]);
    expect((await stateOf(planId))?.state).toBe("pending");
    const asA = await asWorker<{ wrote: boolean }>(tenant(), call, [
      planId,
      "infeasible",
      result,
      "no_home",
      null,
    ]);
    expect(asA).toEqual([{ wrote: true }]);
    expect(await stateOf(planId)).toEqual({ state: "infeasible", reason: "no_home" });
    expect(await noticeFor(planId)).toMatchObject({
      v: 1,
      type: "site.route_plan.finished",
      tenantId: tenant(),
      siteId: site.siteId,
      planId,
    });
    const again = await asWorker<{ wrote: boolean }>(tenant(), call, [
      planId,
      "ok",
      result,
      null,
      null,
    ]);
    expect(again).toEqual([{ wrote: false }]);
  });

  it.each([
    ["ok without a result", ["ok", null, null, null]],
    ["ok with a reason", ["ok", {}, "no_home", null]],
    ["infeasible without a reason", ["infeasible", {}, null, null]],
    ["failed with a result", ["failed", {}, "engine_error", null]],
    ["bad_input without a detail", ["failed", null, "bad_input", null]],
    ["a detail on another reason", ["failed", null, "engine_error", { code: "poi_moved" }]],
    ["an unknown outcome", ["maybe", null, null, null]],
  ])("refuses %s", async (_name, args) => {
    const planId = await planWithSlot({ state: "active" });
    await expectSqlState(
      asWorker(tenant(), "SELECT app.route_plan_finish($1, $2, $3, $4, $5)", [planId, ...args]),
      "22023",
    );
  });
});

describe("app.route_plan_sweep", () => {
  it("closes plans whose job ended without a result, and leaves running ones", async () => {
    const timeout = await planWithSlot({
      state: "dead",
      deadReason: "permanent",
      lastError: "run_limit",
    });
    const expired = await planWithSlot({ state: "dead", deadReason: "expired" });
    const neverClaimed = await planWithSlot({ state: "queued", expiresIn: "-1 second" });
    const crashed = await planWithSlot({
      state: "dead",
      deadReason: "permanent",
      lastError: "child exited with signal SIGKILL",
    });
    const lost = await planWithSlot({ state: "active", leaseIn: "100 seconds" });
    const missing = await planWithSlot({ state: "missing" });
    const running = await planWithSlot({ state: "active", leaseIn: "299 seconds" });
    const waiting = await planWithSlot({ state: "queued" });
    await sweep();
    expect(await stateOf(timeout)).toEqual({ state: "failed", reason: "timeout" });
    expect(await stateOf(expired)).toEqual({ state: "failed", reason: "busy" });
    expect(await stateOf(neverClaimed)).toEqual({ state: "failed", reason: "busy" });
    expect(await stateOf(crashed)).toEqual({ state: "failed", reason: "internal_error" });
    expect(await stateOf(lost)).toEqual({ state: "failed", reason: "worker_lost" });
    expect(await stateOf(missing)).toEqual({ state: "failed", reason: "job_missing" });
    expect(await stateOf(running)).toEqual({ state: "pending", reason: null });
    expect(await stateOf(waiting)).toEqual({ state: "pending", reason: null });
    expect(await noticeFor(timeout)).toMatchObject({ type: "site.route_plan.finished" });
    // The context it set for each tenant is put back.
    const [ctx] = (
      await workerLogin.query<{ t: string | null }>(
        "SELECT current_setting('app.tenant_id', true) AS t",
      )
    ).rows;
    expect(ctx?.t ?? "").toBe("");
  });

  it("deletes plans finished more than 7 days ago", async () => {
    const old = await planWithSlot({ state: "missing" });
    const recent = await planWithSlot({ state: "missing" });
    await superuser.query(
      "UPDATE app.route_plans SET state = 'failed', reason = 'busy', finished_at = now() - interval '8 days' WHERE id = $1",
      [old],
    );
    await superuser.query(
      "UPDATE app.route_plans SET state = 'failed', reason = 'busy', finished_at = now() - interval '6 days' WHERE id = $1",
      [recent],
    );
    await sweep();
    expect(await stateOf(old)).toBeUndefined();
    expect(await stateOf(recent)).toEqual({ state: "failed", reason: "busy" });
  });
});
