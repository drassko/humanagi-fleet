// F-16 plan slots against the running stack (plan item 31; design TP §8, §9): the run limit,
// a worker lost mid-plan and a plan never claimed in time, each closed by the plans sweep with
// its live event. Run by worker-test (it has the Docker socket); the worker runs with
// WORKER_TEST_HOOKS=1, so a job's testDelayS holds the plan before it reads anything. The plan
// rows are synthetic and written as the superuser with foreign keys off (the jobs never get
// as far as reading the site, Map or version).
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect } from "../db/support/connections.js";
import { addJob, stack, until, waitFor, worker, workerHealthy, type Stack } from "./support.js";

let s: Stack;
let listener: pg.Client;
const notices: Record<string, unknown>[] = [];

beforeAll(async () => {
  s = await stack();
  listener = await connect("postgres");
  await listener.query("LISTEN hf_live_site");
  listener.on("notification", (n) => {
    if (n.payload !== undefined) notices.push(JSON.parse(n.payload) as Record<string, unknown>);
  });
  await workerHealthy();
});

afterAll(async () => {
  await listener.end();
  await s.close();
});

/** Enqueues plan.route as api does (60 s expiry) and inserts the plan row naming the job. */
async function plan(testDelayS: number): Promise<{ planId: string; jobId: string }> {
  const planId = randomUUID();
  const jobId = await addJob(
    s,
    s.tenants.A,
    "plan.route",
    { planId, testDelayS },
    { expireInSeconds: 60 },
  );
  if (jobId === null) throw new Error("no plan job");
  await s.superuser.query("BEGIN");
  try {
    await s.superuser.query("SET LOCAL session_replication_role = replica");
    await s.superuser.query(
      `INSERT INTO app.route_plans (id, tenant_id, site_id, map_id, version_id, robot_model_id,
         requested_by, request, state, job_id)
       VALUES ($1, $2, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
         (SELECT id FROM app.robot_models WHERE code = 'GO2-W'), gen_random_uuid(), '{}', 'pending', $3)`,
      [planId, s.tenants.A, jobId],
    );
    await s.superuser.query("COMMIT");
  } catch (err) {
    await s.superuser.query("ROLLBACK");
    throw err;
  }
  return { planId, jobId };
}

async function closedAs(planId: string, timeoutMs: number): Promise<string | null> {
  let reason: string | null = null;
  await until(async () => {
    const r = await s.superuser.query<{ state: string; reason: string | null }>(
      "SELECT state, reason FROM app.route_plans WHERE id = $1",
      [planId],
    );
    reason = r.rows[0]?.state === "failed" ? (r.rows[0]?.reason ?? null) : null;
    return reason !== null;
  }, timeoutMs);
  await until(() => notices.some((n) => n["planId"] === planId), 5_000);
  expect(notices.find((n) => n["planId"] === planId)).toMatchObject({
    type: "site.route_plan.finished",
    tenantId: s.tenants.A,
  });
  return reason;
}

describe("plan slots and the plans sweep", () => {
  it("kill a plan past the 15 s run limit, and the sweep closes it as timeout", async () => {
    const { planId, jobId } = await plan(20);
    const dead = await waitFor(s, jobId, (x) => x.state === "dead", 40_000);
    expect(dead).toMatchObject({ attempts: 1, dead_reason: "permanent", last_error: "run_limit" });
    expect(await closedAs(planId, 30_000)).toBe("timeout");
  }, 90_000);

  it("close a plan whose worker died as worker_lost, before its lease lapses", async () => {
    const { planId, jobId } = await plan(30);
    await waitFor(s, jobId, (x) => x.state === "active", 20_000);
    worker("kill");
    try {
      // The claim is under 20 s old: the sweep (if any runs) leaves it.
      expect(
        (
          await s.superuser.query(
            "SELECT 1 FROM app.route_plans WHERE id = $1 AND state = 'pending'",
            [planId],
          )
        ).rowCount,
      ).toBe(1);
    } finally {
      worker("start");
    }
    await workerHealthy(90_000);
    expect(await closedAs(planId, 60_000)).toBe("worker_lost");
    // The lease has not lapsed: the job is still active, and no worker ran it again.
    const slot = await waitFor(s, jobId, () => true, 1_000);
    expect(slot.attempts).toBe(1);
  }, 180_000);

  it("close a plan never claimed within its 60 s as busy", async () => {
    worker("stop");
    let ids: { planId: string; jobId: string };
    try {
      ids = await plan(0);
      await new Promise((r) => setTimeout(r, 70_000));
    } finally {
      worker("start");
    }
    await workerHealthy(90_000);
    expect(await closedAs(ids.planId, 60_000)).toBe("busy");
  }, 240_000);
});
