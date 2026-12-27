// Support for the worker stack tests (F-20a item 59): run by the worker-test
// container on the internal network, against the real worker and PostgreSQL.
// Dev and CI only. Jobs are added as api adds them, with `enqueue` inside an
// audited tenant transaction; outcomes are read as the superuser.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { enqueue, type EnqueueOptions } from "@humanagi/db";
import type { QueueName } from "@humanagi/shared/jobs";
import type pg from "pg";
import { Type } from "typebox";
import { withTestActions } from "../../src/audit/actions.js";
import { createDb, type Db } from "../../src/db/index.js";
import { connect, dbConfig } from "../db/support/connections.js";
import { seedTenant } from "../db/fixtures/synthetic/tenants.js";
import { containerOf, sleep, until } from "../link/support.js";

export { containerOf, sleep, until };

// The test-results table the test queues write to (RV6). No migration creates
// it; test runs do, so no install ever has it. It belongs to humanagi_owner,
// as everything in app does (the catalog test checks it; P4 build note).
const HARNESS_TABLE = `
CREATE TABLE IF NOT EXISTS app.zz_test_job_results (
  tenant_id uuid NOT NULL,
  job_id uuid NOT NULL,
  echoed jsonb,
  written_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, job_id)
);
ALTER TABLE app.zz_test_job_results OWNER TO humanagi_owner;
ALTER TABLE app.zz_test_job_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.zz_test_job_results FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname = 'app' AND tablename = 'zz_test_job_results') THEN
    CREATE POLICY tenant_isolation ON app.zz_test_job_results FOR ALL TO humanagi_worker_rw
      USING (tenant_id = (SELECT app.current_tenant()))
      WITH CHECK (tenant_id = (SELECT app.current_tenant()));
  END IF;
END $$;
GRANT INSERT, SELECT ON app.zz_test_job_results TO humanagi_worker_rw;
`;

/** The audit action the test producer writes beside each job, as a feature's request would. */
const QUEUED = "test.job.queued";
const TEST_ACTIONS = {
  [QUEUED]: { targetKind: "test_job", stages: ["done"] as const, details: Type.Object({}) },
};

export interface Stack {
  superuser: pg.Client;
  db: Db;
  tenants: { A: string; B: string };
  close(): Promise<void>;
}

export async function stack(): Promise<Stack> {
  const superuser = await connect("postgres");
  const platform = await connect("humanagi_platform");
  const db = createDb(dbConfig("humanagi_api"), { max: 4 });
  await superuser.query(HARNESS_TABLE);
  const tenants = {
    A: await seedTenant(platform, `worker A ${randomUUID().slice(0, 8)}`, `org-${randomUUID()}`),
    B: await seedTenant(platform, `worker B ${randomUUID().slice(0, 8)}`, `org-${randomUUID()}`),
  };
  await platform.end();
  return {
    superuser,
    db,
    tenants,
    async close() {
      await db.close();
      await superuser.end();
    },
  };
}

/** Adds a job in `tenantId`'s audited transaction, as api would; returns its ID or null. */
export function addJob(
  s: Stack,
  tenantId: string,
  queue: QueueName,
  data: Record<string, unknown>,
  options: EnqueueOptions = {},
  requestId = `test-${randomUUID()}`,
): Promise<string | null> {
  return withTestActions(TEST_ACTIONS, () =>
    s.db.tx({ tenantId, requestId, actor: { kind: "system" } }, async (q) => {
      const id = await enqueue(q, queue, data, options);
      q.audit({ action: QUEUED as never, target: { kind: "test_job" } });
      return id;
    }),
  );
}

export interface Slot {
  state: string;
  attempts: number;
  dead_reason: string | null;
  last_error: string | null;
}

export async function slotOf(s: Stack, jobId: string): Promise<Slot | undefined> {
  const r = await s.superuser.query<Slot>(
    `SELECT s.state, s.attempts, s.dead_reason, j.last_error
     FROM app.job_slots s LEFT JOIN app.jobs j ON j.id = s.id AND j.tenant_id = s.tenant_id
     WHERE s.id = $1`,
    [jobId],
  );
  return r.rows[0];
}

/** Waits until the job's slot satisfies `check`; returns the slot. */
export async function waitFor(
  s: Stack,
  jobId: string,
  check: (slot: Slot) => boolean,
  timeoutMs: number,
): Promise<Slot> {
  let last: Slot | undefined;
  try {
    await until(async () => {
      last = await slotOf(s, jobId);
      return last !== undefined && check(last);
    }, timeoutMs);
  } catch (err) {
    throw new Error(`job ${jobId}: last slot ${JSON.stringify(last)}`, { cause: err });
  }
  return last as Slot;
}

export async function echoed(s: Stack, jobId: string): Promise<unknown> {
  const r = await s.superuser.query<{ echoed: unknown }>(
    "SELECT echoed FROM app.zz_test_job_results WHERE job_id = $1",
    [jobId],
  );
  return r.rows[0]?.echoed;
}

/**
 * docker stop, start or kill of the worker; stop returns once the container has exited, and
 * kill (F-16) ends it at once, with no grace period, as a host crash would.
 */
export function worker(action: "stop" | "start" | "kill"): void {
  execFileSync("docker", [action, containerOf("worker", action === "start")], {
    stdio: "pipe",
    timeout: 90_000,
  });
}

/** Waits until the worker reports healthy. */
export async function workerHealthy(timeoutMs = 60_000): Promise<void> {
  await until(() => {
    const status = execFileSync("docker", [
      "inspect",
      "-f",
      "{{.State.Health.Status}}",
      containerOf("worker"),
    ])
      .toString()
      .trim();
    return status === "healthy";
  }, timeoutMs);
}

/** The worker's JSON log lines since `sinceIso`. */
export function workerLogs(sinceIso: string): Record<string, unknown>[] {
  const out = execFileSync("docker", ["logs", "--since", sinceIso, containerOf("worker", true)], {
    maxBuffer: 64 * 1024 * 1024,
  }).toString();
  return out
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

export { sleep as pause };
