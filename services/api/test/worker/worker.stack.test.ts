// The worker against the running stack (F-20a item 59; CUJs 1, 2, 3, 5, 6 and 7,
// Goal 8). Jobs are added as api adds them; outcomes are read from the slot
// table and the test-results table, polling to a deadline, never fixed sleeps.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addJob,
  echoed,
  slotOf,
  stack,
  until,
  waitFor,
  worker,
  workerHealthy,
  workerLogs,
  type Stack,
} from "./support.js";

let s: Stack;

beforeAll(async () => {
  s = await stack();
  await workerHealthy();
});

afterAll(async () => {
  await s.close();
});

/** Makes a retry due now instead of after its back-off (CUJ 2). */
async function dueNow(jobId: string): Promise<void> {
  await s.superuser.query(
    "UPDATE app.job_slots SET run_after = now() WHERE id = $1 AND state = 'queued'",
    [jobId],
  );
}

describe("the worker", () => {
  it("runs a queued job and writes its result once (CUJ 1, Goal 8's job lines)", async () => {
    const since = new Date().toISOString();
    const jobId = await addJob(s, s.tenants.A, "test.echo", { cuj: 1 });
    expect(jobId).not.toBeNull();
    const slot = await waitFor(s, jobId as string, (x) => x.state === "completed", 30_000);
    expect(slot.attempts).toBe(1);
    expect(await echoed(s, jobId as string)).toEqual({ cuj: 1 });
    await until(
      () => workerLogs(since).some((l) => l["event"] === "completed" && l["job_id"] === jobId),
      10_000,
    );
    const lines = workerLogs(since).filter((l) => l["job_id"] === jobId);
    const claimed = lines.find((l) => l["event"] === "claimed");
    const completed = lines.find((l) => l["event"] === "completed");
    expect(claimed).toMatchObject({ queue: "test.echo", attempt: 1, tenant_id: s.tenants.A });
    expect(completed).toMatchObject({ queue: "test.echo", attempt: 1 });
    expect(typeof completed?.["duration_ms"]).toBe("number");
    // The payload is never logged.
    expect(JSON.stringify(lines)).not.toContain('"cuj"');
  });

  it("keeps each tenant's result in its own tenant", async () => {
    const a = await addJob(s, s.tenants.A, "test.echo", { who: "A" });
    const b = await addJob(s, s.tenants.B, "test.echo", { who: "B" });
    for (const id of [a, b]) await waitFor(s, id as string, (x) => x.state === "completed", 30_000);
    const rows = await s.superuser.query<{ tenant_id: string; job_id: string }>(
      "SELECT tenant_id, job_id FROM app.zz_test_job_results WHERE job_id = ANY($1::uuid[])",
      [[a, b]],
    );
    const byJob = Object.fromEntries(rows.rows.map((r) => [r.job_id, r.tenant_id]));
    expect(byJob).toEqual({ [a as string]: s.tenants.A, [b as string]: s.tenants.B });
  });

  it("retries a failing job, then makes it dead after four attempts (CUJ 2)", async () => {
    const jobId = (await addJob(s, s.tenants.A, "test.fail", {})) as string;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await waitFor(s, jobId, (x) => x.state === "queued" && x.attempts === attempt, 30_000);
      await dueNow(jobId);
    }
    const dead = await waitFor(s, jobId, (x) => x.state === "dead", 30_000);
    expect(dead).toMatchObject({ attempts: 4, dead_reason: "failed" });
    expect(dead.last_error).toContain("RuntimeError: test.fail asked for a temporary failure");
  });

  it("makes a permanent failure dead at once (CUJ 3)", async () => {
    const jobId = (await addJob(s, s.tenants.A, "test.fail", { permanent: true })) as string;
    const dead = await waitFor(s, jobId, (x) => x.state === "dead", 30_000);
    expect(dead).toMatchObject({ attempts: 1, dead_reason: "permanent" });
    expect(dead.last_error).toContain("PermanentFailure");
  });

  it("ignores a duplicate while the first is unfinished, not after (CUJ 7)", async () => {
    const key = `cuj7-${Date.now()}`;
    const first = await addJob(s, s.tenants.A, "test.slow", { seconds: 2 }, { uniqueKey: key });
    expect(first).not.toBeNull();
    expect(
      await addJob(s, s.tenants.A, "test.slow", { seconds: 2 }, { uniqueKey: key }),
    ).toBeNull();
    // Another tenant has its own keys.
    expect(await addJob(s, s.tenants.B, "test.echo", {}, { uniqueKey: key })).not.toBeNull();
    await waitFor(s, first as string, (x) => x.state === "completed", 30_000);
    const again = await addJob(s, s.tenants.A, "test.echo", {}, { uniqueKey: key });
    expect(again).not.toBeNull();
    expect(again).not.toBe(first);
  });

  it("releases a running job on stop and finishes it after the restart (CUJ 5)", async () => {
    // test.spin never checks for cancellation; 40 s outlasts the 30 s grace.
    const jobId = (await addJob(s, s.tenants.A, "test.spin", { seconds: 40 })) as string;
    await waitFor(s, jobId, (x) => x.state === "active", 30_000);
    const stopped = Date.now();
    worker("stop");
    const released = await waitFor(s, jobId, (x) => x.state === "queued", 5_000);
    expect(Date.now() - stopped).toBeLessThan(35_000);
    expect(released.attempts).toBe(0);
    worker("start");
    const done = await waitFor(s, jobId, (x) => x.state === "completed", 120_000);
    expect(done.attempts).toBe(1);
    expect(await echoed(s, jobId)).toEqual({ seconds: 40 });
  });

  it("makes a job dead when the worker was down past its deadline (CUJ 6, Goal 8's stats line)", async () => {
    worker("stop");
    const jobId = (await addJob(s, s.tenants.A, "test.echo", { cuj: 6 })) as string;
    await s.superuser.query(
      "UPDATE app.job_slots SET expires_at = now() - interval '1 second' WHERE id = $1",
      [jobId],
    );
    const since = new Date().toISOString();
    worker("start");
    const dead = await waitFor(s, jobId, (x) => x.state === "dead", 60_000);
    expect(dead).toMatchObject({ attempts: 0, dead_reason: "expired" });
    expect(await echoed(s, jobId)).toBeUndefined();
    await until(
      () => workerLogs(since).some((l) => l["event"] === "dead" && l["job_id"] === jobId),
      10_000,
    );
    const line = workerLogs(since).find((l) => l["event"] === "dead" && l["job_id"] === jobId);
    expect(line).toMatchObject({ level: "error", dead_reason: "expired", queue: "test.echo" });
    // The stats loop ticks at start: one line per queue with every count.
    await until(() => workerLogs(since).some((l) => l["event"] === "queue_stats"), 10_000);
    const stats = workerLogs(since).find(
      (l) => l["event"] === "queue_stats" && l["queue"] === "test.echo",
    );
    expect(Object.keys(stats ?? {})).toEqual(
      expect.arrayContaining([
        "queued",
        "active",
        "dead_total",
        "completed_60s",
        "dead_60s",
        "oldest_due_s",
      ]),
    );
    await workerHealthy();
    expect(await slotOf(s, jobId)).toBeDefined();
  });
});
