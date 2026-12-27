# F-20a Worker runtime and job queue

*   **Author:** Dragan Stankovski
*   **Status:** Done (2026-12-22; built in P1–P5, deviations in Build notes). Approved (2026-12-22) by the author, after the brainstorm, the draft and `/egm:egm-review` Stages 5–9. Every section was approved by the author while drafting. `/egm:egm-review` Stages 5–9 then ran, and the findings were resolved in an interactive breakdown with the author (review decisions RV1–RV8 below). Records: `zoom_out_report.md`, `comprehension_report.md`, `critic_report.md`, `intermediate_zoom_out_report.md`, `implementation_readiness_report.md`, `goldfish_review_report.md`.
*   **Date:** 2026-12-22
*   **Backlog item:** F-20a (Full), [`docs/backlog.md`](../backlog.md)
*   **Implements:**
    *   the job-processing half of the "Analysis, thresholds, alarms and reports" section of the [architecture document](../architecture/architecture-design.md), as amended here;
    *   for the worker: NFR-17 (jobs survive restarts) and NFR-11 (a service restarts in under 60 s);
    *   decisions:
        *   D-10, the job queue: replaced by our own tables (ADR-0050, which supersedes [ADR-0010](../adr/0010-job-queue-pg-boss.md));
        *   D-14: a tenant on every record, with row-level security;
        *   D-28, outbound access by allow-list: the worker gets no route out;
        *   D-30: TLS 1.3 with certificate checks on every internal hop;
        *   D-35, audit rows written by database functions: here, written as the system;
        *   D-37, database roles and the tenant entry point: extended to Python (ADR-0051, which amends [ADR-0037](../adr/0037-database-roles-and-tenant-context.md) and [ADR-0044](../adr/0044-shared-database-package.md)).
*   **Depends on:** F-03 (tenancy), F-05 (audit), F-12 (object keys and the `analysis_ready` rows of [ADR-0046](../adr/0046-ready-for-analysis-rows.md)).
*   **Unblocks:** F-13 P4. The F-13 design's header lists six needs. F-20a meets them as follows:
    1.  "The pg-boss schema and its grants": met by our own queue tables and their functions (Technical Plan §§ 3–5).
    2.  The roles `humanagi_worker` and `humanagi_worker_rw`.
    3.  Adding a job inside the caller's open transaction: `app.job_enqueue`, with a TypeScript wrapper and a Python wrapper.
    4.  The Python job consumer, with retries, a deadline, the tenant entry point and an object-storage client using TLS 1.3.
    5.  The `worker` compose service.
    6.  The grant pattern for `app.audit_append`.

    Seven things change for F-13. They are listed in a "Note from F-20a" on the F-13 design (Technical Plan §13).
*   **Decisions made in drafting** (2026-12-22, by the author):
    *   minio-py as the S3 client (Technical Plan §10; Alternatives S and T);
    *   `last_error` kept on `app.jobs`, under row-level security, not on the slot (§4);
    *   at most 5 database connections per worker (§2). RV2 brought it down to 4.
*   **Review decisions** (2026-12-22, by the author, in the Stage 9 resolution):
    *   **RV1:** one result transaction per attempt, which completes the job first (§9).
    *   **RV2:** the supervisor owns the lease, and each job runs in a child process started for it (§2). This replaces the drafting-time process model and the cooperative cancel.
    *   **RV3:** one fixed lease of 300 s and a fixed 4 attempts. The per-job lease and attempt options are dropped. This amends [brief #13](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps).
    *   **RV4:** no `delay_scale` on `app.job_fail`. Tests move the clock instead.
    *   **RV5:** the stats line reports counts by state. This amends [brief #10](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps).
    *   **RV6:** the test-results table is created only by the test harness, never by a migration.
    *   **RV7:** the MinIO client `mc` is the RustFS admin client, and the P1 check has an explicit pass rule (§10). In P1 `mc` turned out to be no longer published, so RustFS's own CLI `rc` is used, the fallback RV7 named (Build notes, P1).
    *   **RV8:** CLAUDE.md keeps "high-priority" for the planning queue. The priority lane is deferred to F-16.

    The other Stage 5–9 findings were applied as proposed (P1–P25 in `goldfish_review_report.md`). Two were contested and the design kept as it was: an `on_dead` hook (Alternative L) and Compose replicas (Alternative U).
*   **Predecessor:** the F-20a brainstorm brief, which seven Goldfish lenses reviewed and in which the author made 15 decisions. It is published with this design as [`RFC-F-20a-worker-runtime.md`](RFC-F-20a-worker-runtime.md). "Brief #n" below means decision n in its [Key Decisions](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps).

--------------------------------------------------------------------------------

## Terms

| Term | Meaning in this design |
| --- | --- |
| Job | One unit of background work for one tenant. It has a queue name, a JSON payload, a correlation ID and the clocks defined below. A job runs at least once. It is retried until it is completed or dead. |
| Queue | A name such as `map.import`. A job's queue picks the handler that runs it. Queue names form a closed list in code (`QUEUE_NAMES`, mirrored by the worker's handler registry), not free text. |
| Slot | A job's row in `app.job_slots`. It holds the job's tenant, queue, state, clocks, attempt count, lease token, unique key and correlation ID, but not its payload. The worker claims slots. |
| Payload row | A job's row in `app.jobs`. It holds the tenant, the payload and the last error, under row-level security. It is read only inside the job's tenant transaction. |
| Attempt | One run of a job by a worker. An attempt counts when the job is claimed. Every job has at most 4 attempts: the first run and 3 retries. The number is fixed. |
| Lease | The time one attempt may run before another worker may claim the job again. The length is fixed at 300 s. `lease_until` is the moment the current lease ends. The supervisor extends it every 100 s while the attempt runs. |
| Lease token | A new random value issued with every claim. Every later call about that attempt must present it. If another worker has taken the job over, the first worker's token is stale. Its `payload`, `extend` and `complete` calls then raise `stale_lease`, and its `fail` and `release` calls do nothing. |
| Retry delay | When a failed job may be claimed again (`run_after`): about 30 s after the first failure, 60 s after the second and 120 s after the third, each ±20 %. |
| Deadline | `expires_at`, the latest time a job may be claimed. It is counted from when the job was added. After it, the job becomes dead with the reason `expired`. |
| Dead | The final state of a job that used up its attempts, failed permanently, lost its lease with no attempts left, or passed its deadline. F-20a never deletes dead slots. F-20 gives them a view and sets their retention. ADR-0010 calls this the dead-letter queue. |
| Unique key | An optional key given when a job is added. While an unfinished job with the same tenant, queue and key exists, adding another one does nothing and returns null. |
| Result transaction | The one tenant transaction per attempt in which a handler writes its results. Its first statement completes the job (§9). |
| Supervisor, child | The worker's long-lived main process and the short-lived process it starts for each job (§2). |
| Loop | A periodic task in the supervisor that is not a job: cleaning up the queue, writing the stats line, and running features' sweeps. A loop has no tenant, no retries and no deadline. Its next tick acts as its retry. |
| Tick | One run of a loop. |
| Tenant entry point | The one code path a service uses to touch tenant data. It begins a transaction, switches to the tenant role, and sets the tenant and the request context for that transaction only (D-37, ADR-0037). In TypeScript it is `@humanagi/db` (ADR-0044). In Python it is `humanagi_db`, added by this design. |
| Existing database roles | From ADR-0037 and later items: `humanagi_owner` owns every object in schema `app` and never logs in; migrations switch to it. `humanagi_tenant_rw` is `api`'s tenant role: the role with rights on tenant tables, entered per transaction. `humanagi_api` is `api`'s login, which may only switch to `humanagi_tenant_rw`. `humanagi_platform` is the login for platform tables such as `tenants`. `humanagi_ingest_rw` is `ingest`'s tenant role. |
| T1, T2 | Two rules of ADR-0037. **T1:** migrations create the roles, and a separate provisioning step gives the login roles their passwords. **T2:** runtime roles never read platform tables, and definer functions return only rows of the caller's own tenant. The slot table is a recorded relaxation of T2 (§4). |
| System actor | Who an audit row names when no person acts: `actor_kind = 'system'`. A job always acts as the system, never as the person who added it (F-05). |
| Risk R8, NFR-04 | Risk R8 in the architecture document is an analysis backlog after long patrols. NFR-04 says patrol data is analysed within 15 minutes of upload. |
| Rules | CLAUDE.md §2, cited by number: **8** a tenant ID and row-level security on every tenant table, and the tenant context on every request and job; **9** no silent data loss; **10** object storage only through the S3 API; **11** analysis work written in the same transaction as its source data; **14** outbound access by allow-list; **15** no secrets in logs. |
| Product phase 1, P1–P5 | "Product phase 1" is the platform's first release (CLAUDE.md §1). "P1"–"P5" are this design's build phases. "F-13's P4" is a build phase of the F-13 design. |

## Overview

The platform has work that must not run inside a request:

*   F-13 must read a 20 MB point cloud, check it, copy it and derive a grid from it.
*   F-20 must analyse every capture a robot uploads.
*   F-19 must render reports.

This work needs Python (numpy and the analysis libraries) and may take minutes. It must survive a restart (NFR-17), and it must never run without its tenant (rule 8).

F-20a builds the place where that work runs, and the queue that feeds it. It adds no analyser and no screen.

1.  **The `worker` container.** A Python 3.12 service that listens on no port. It connects out to PostgreSQL (TLS 1.3, checking the certificate and the host name) and to object storage (TLS 1.3, through the S3 API), and to nothing else. A long-lived supervisor process owns each job's lease. Each job runs in a child process started for it. Its health check runs inside the container.
2.  **The Python tenant entry point.** A shared package, `packages/db/python` (imported as `humanagi_db`), that does what `@humanagi/db` does in TypeScript. Every use of tenant data happens in a transaction that has switched to the tenant role and set the tenant and the request context. Two new database roles go with it: `humanagi_worker`, the worker's login, and `humanagi_worker_rw`, its tenant role.
3.  **Our own job queue.** Our migrations create two tables:
    *   `app.job_slots`, which the worker claims jobs from;
    *   `app.jobs`, which holds each job's payload under row-level security.

    A producer adds a job with one SQL function, `app.job_enqueue`, inside its own open transaction, so the job commits or rolls back together with the producer's writes. The worker claims, extends, completes and fails jobs only through database functions. pg-boss is not used.
4.  **Retries, deadlines and dead jobs.** A failed job is retried 3 times, with a longer delay each time, and then becomes dead. A job that isn't claimed before its deadline also becomes dead. Dead jobs are kept with their last error.
5.  **Loops.** Periodic work that has no tenant runs as timed loops in the supervisor. Each loop calls its own database function, which takes a lock so that only one copy runs at a time.
6.  **What an operator sees.** A structured log line for every job event, and a stats line for each queue every minute: counts by state, and the age of the oldest job waiting.

**F-20a is done** when `pnpm test:worker` passes (Goal 10).

## The Problem

Nothing on the platform can run background work today:

*   `workers/worker` is a skeleton: a `pyproject.toml` with no dependencies, a logging module and its tests. It has no Dockerfile and no compose service.
*   No Python code can reach tenant data. ADR-0037 sends every access to a tenant table through one entry point, which switches the role and sets the tenant for each transaction. Only TypeScript has that entry point (`packages/db`).
*   There is no job queue. ADR-0010 chose pg-boss, but nothing ever installed it. F-12 wrote `analysis_ready` rows instead (ADR-0046). `services/api/src/db/jobs.ts` holds a helper for pg-boss jobs that only tests call.

pg-boss, as ADR-0010 assumed it, doesn't fit this platform:

*   **It creates its own tables when a Node process starts**, and migrates them on upgrade. ADR-0037 forbids runtime roles from creating objects. Our migrations are forward-only and run by dbmate as a separate, explicit step (D-25).
*   **Its upkeep runs only in Node.** Expiring jobs, scheduling retries and moving jobs to the dead-letter queue all happen in a Node process with pg-boss's supervisor turned on. Our consumer is Python.
*   **Python has no client.** A Python consumer would have to read and write pg-boss's internal tables directly. Their layout changed between major versions: v10 split the jobs table by queue.
*   **`send()` uses its own connection**, not the caller's open transaction. Rule 11 (work and its data in one transaction) would need a custom adapter.
*   **Its tables have no tenant column and no row-level security.** ADR-0046 already lists this.

Since we would own the schema, the consumer and the upkeep, pg-boss would have almost nothing left to do ([brief #1](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)).

Failure modes this design must prevent. Each one has a row in Risks and Mitigations.

*   **A job runs without its tenant**, or in another tenant's context, and so reads or writes another tenant's data (rule 8).
*   **A job and its data come apart.** A job added outside the producer's transaction can exist without its data, or the data can exist without its job (rule 11).
*   **Work is done twice.** A worker stalls past its lease, another worker takes the job over, and then the first worker commits too, doubling the results.
*   **Work silently stops.** A job fails, or expires while the worker is down, and disappears without a trace. Or an import stays "verifying" forever because its job died (rule 9).
*   **A restart kills healthy jobs.** If a graceful stop during an upgrade used up an attempt, three upgrades in a row would make a healthy job dead.
*   **The worker can reach too much.** It has a network route out of the platform, or storage keys that can delete any tenant's captures, when today it only needs map files (rule 14).

## Goals

1.  **The worker runs in every install and only connects out.** A `worker` compose service built from `workers/worker`, with no published port and no route outside the platform network. It uses TLS 1.3 to PostgreSQL with `verify-full`, and TLS 1.3 to object storage, where its client refuses TLS 1.2.
    *   *Acceptance:* `check-isolation.sh` probes show:
        *   no published port and no route out;
        *   `pg_stat_ssl` reporting TLS 1.3 for `humanagi_worker`;
        *   a TLS 1.2-only server refused by the worker's client.
2.  **Python reaches tenant data only through the tenant entry point.** `humanagi_db` opens each tenant transaction as `@humanagi/db` does, with the same six context settings. PostgreSQL refuses any tenant-table query made outside it.
    *   *Acceptance:*
        *   a contract test that the Python and TypeScript entry points send the same statements;
        *   a database test that a worker query without a tenant fails closed;
        *   a test that a job in tenant A can't read or write tenant B's rows.
3.  **A job commits or rolls back together with the producer's writes.** `app.job_enqueue` adds a job inside the caller's transaction and takes the tenant from it.
    *   *Acceptance:* a database test that adds a job and rolls back, and one that adds a job without a tenant and fails.
4.  **A job's results are written at most once.** A claim hands out a lease token. Each attempt writes its results in one result transaction, whose first statement checks the token and completes the job. A stalled worker's late results are therefore refused and rolled back with the completion.
    *   *Acceptance:* database tests in which the same job is claimed twice. The first holder's result transaction is refused, including when it wrote rows before trying to complete.
5.  **Failures are retried, then end where they can be seen.**
    *   A job is tried at most 4 times, with delays of 30, 60 and 120 s (±20 %) between attempts.
    *   A permanent failure skips the remaining retries.
    *   A job not claimed before its deadline becomes dead, with the reason `expired`.
    *   Dead jobs keep their attempt count and last error, F-20a never deletes them, and each one logs an error line.

    *Acceptance:* the stack tests of CUJs 2, 3 and 6, and database tests for the delays, the deadline and the cleanup.
6.  **Restarts don't kill healthy jobs.** On a graceful stop, the supervisor stops claiming and waits up to 30 s for its children. It then kills any child still running and releases its job, which refunds the attempt. This works even if the handler never yields. A crash counts the attempt and schedules a retry with its delay and error.
    *   *Acceptance:* the CUJ 5 stack test, with a handler that busy-loops.
7.  **Platform-wide work runs one copy at a time.** Loops call database functions that take a transaction-level advisory lock, and report "skipped" when another session holds it.
    *   *Acceptance:* the CUJ 8 database test.
8.  **An operator can see the queue.** Each job event logs one structured line with the job, queue, attempt, tenant and correlation ID. Each queue logs a stats line every minute, counted from the slot table:
    *   current counts: queued, active and dead;
    *   completed and dead in the last 60 s;
    *   the age of the oldest job waiting to run.

    *Acceptance:* a unit test of the line formats, and a stack test that reads a `queue_stats` line and CUJ 1's `claimed` and `completed` lines from the worker's log.
9.  **The worker's storage key reaches only map files.** The worker's object-storage user may read, write and delete only under `t/*/sites/*/maps/`.
    *   *Acceptance:* the storage probe in `check-isolation.sh`, which shows writes allowed under `maps/` and refused under `robots/`.
10. **Done check.** `pnpm test:worker` exits 0. It runs the Python database tests and the stack tests of CUJs 1–3 and 5–7, and Goal 8's log test. CUJ 1 (a job added inside an `api` transaction is completed by the worker in the right tenant) and CUJ 2 (a job forced to fail is tried 4 times and then becomes dead) are its core.

## Non-Goals

*   **F-20's and F-21's parts of the job runtime.** F-20 adds:
    *   the dead-job view in the console;
    *   `worker-gpu` as a consumer;
    *   queue-depth alerts;
    *   job counters in the console.

    F-21 adds the Worker API for external workers (`/v1/jobs` claim and result). It will reuse `app.job_payload`, `app.job_complete` and `app.job_fail` through `humanagi_tenant_rw`, with a tenant-scoped claim added by F-21.
*   **The analysers and the `analysis_ready` relay.** These are F-20's. The relay will be one more loop on F-20a's mechanism.
*   **F-13's jobs.** `map.import`, `map.grid`, `app.map_imports_sweep` and the `job_id` column on `map_imports` belong to F-13's P4. F-20a supplies only the queue, the loop runner and the test queues.
*   **Scheduled jobs in the queue.** Periodic work runs as loops instead ([brief #3](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)).
*   **A `NOTIFY` wake-up.** The worker polls every 1–2 s. A wake-up waits for F-16's 5 s planning target ([brief #10](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)).
*   **A priority lane for planning.** No queue is preferred in F-20a. F-16 adds a lane, for example a supervisor slot that claims only `plan.*`, next to `NOTIFY`. CLAUDE.md keeps "high-priority" for the planning queue (RV8).
*   **A per-queue hook for dead jobs.** Each feature's own sweep closes the domain state of its dead jobs ([brief #14](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps); Alternative L).
*   **Exactly-once writes to object storage.** Writes in the result transaction happen at most once. Object writes can repeat and must be idempotent: their keys depend on the work, never on the attempt.
*   **Throughput with several workers.** Product phase 1 runs one host per install (D-02). Lease fencing and loop locks are tested with two sessions (CUJs 4 and 8). Throughput with several workers is neither tested nor tuned.
*   **MQTT or another message broker.**

## Open Questions

*   **RustFS users limited to a path prefix [VERIFIED in P1, 2026-12-22: PASS on RustFS 1.0.7 with `rc`; Build notes].** Goal 9 depends on RustFS 1.0 accepting a user whose policy allows only `t/*/sites/*/maps/*`, created through its admin API with a CLI (RV7). Checked in P1 with RustFS's `rc`: PASS (Build notes).
    *   The first step of P1 is a check with an explicit pass rule (Technical Plan §10).
    *   If it fails, P4 is blocked until the author records a fallback in the P1 PR. The options: try RustFS's own `rc` CLI; use the root keys, as `api` and `ingest` do, and record the risk; or wait for RustFS support.
    *   The rest of F-20a doesn't depend on it.

## Critical User Journeys (CUJs)

The "users" here are features that queue work, and the operator who runs the install. Each journey is one stack or database test in the implementation plan.

### CUJ 1: A request queues work and the worker does it

*   **Given:** the stack is up, with the worker running, the test queues switched on (`WORKER_TEST_HOOKS=1`), and the test-results table created by the test harness.
*   **When:** a test, using `@humanagi/db` as `api` does, writes a row and calls `enqueue(q, "test.echo", {...})` in one tenant transaction for tenant A, then commits.
*   **Then:**
    *   within 5 s the worker claims the job, runs the `test.echo` handler in a child process, and writes its result row in the attempt's result transaction, which completes the job;
    *   the result row is in tenant A and is not visible from tenant B;
    *   the worker's log has a `claimed` line and a `completed` line, each with the job ID, queue, attempt 1, tenant A and the request's correlation ID.

### CUJ 2: A failing job is retried, then becomes dead

*   **Given:** as CUJ 1.
*   **When:** a `test.fail` job is queued that raises an ordinary error on every attempt. After each failure, the test sets the slot's `run_after` to now() as the superuser, so it doesn't wait out the real delays. The database test checks those delays (§5).
*   **Then:**
    *   the job is claimed 4 times;
    *   after the fourth failure its slot is `dead`, with `attempts = 4` and `dead_reason = 'failed'`, and its `app.jobs` row holds the last error;
    *   the worker logs one error-level `dead` line;
    *   the cleanup loop does not delete the slot.

### CUJ 3: A permanent failure skips the retries

*   **Given:** as CUJ 1.
*   **When:** a `test.fail` job is queued with `{"permanent": true}`, and its handler raises `PermanentFailure`.
*   **Then:** the slot is `dead` after one attempt, with `dead_reason = 'permanent'`.

### CUJ 4: A worker stalls and another takes over

*   **Given:** a database test with two sessions acting as two workers. Worker 1 has claimed a job. The test moves `lease_until` into the past, as if worker 1 had stopped extending.
*   **When:** worker 2 claims the job, so the slot gets a new lease token and `attempts = 2`. Worker 1 then opens a result transaction with its old token.
*   **Then:** worker 1's `app.job_complete` raises `stale_lease`, and its whole transaction rolls back. A second case covers a worker 1 that wrote a result row before calling complete: the row rolls back too. Only worker 2's result is kept.

### CUJ 5: An upgrade restarts the worker mid-job

*   **Given:** a `test.spin` job, whose handler busy-loops for 60 s and never checks for cancellation, has been claimed (`attempts = 1`).
*   **When:** the worker is stopped gracefully (`docker compose stop worker`, which sends SIGTERM) and started again.
*   **Then:**
    *   the supervisor stops claiming at once;
    *   after 30 s it kills the child and releases the job, which sets the slot back to `queued` with `attempts = 0`;
    *   the worker exits before Compose's 40 s grace period ends;
    *   after the restart the job is claimed again with `attempts = 1` and completes.

### CUJ 6: The worker is down longer than a job's deadline

*   **Given:** the worker is stopped.
*   **When:** a job is queued with a 30-minute deadline. The test sets `expires_at` in the past as the superuser instead of waiting, then starts the worker.
*   **Then:** the job is never claimed. The cleanup loop marks it `dead` with `dead_reason = 'expired'` and logs an error line with the job ID and that reason.

### CUJ 7: A duplicate is ignored while the first is unfinished

*   **Given:** a job with unique key `k` is queued or active for tenant A.
*   **When:**
    *   a second `enqueue` with the same queue and key `k` is made in tenant A;
    *   another `enqueue` with key `k` is made in tenant B;
    *   after the first job completes, `enqueue` with key `k` is made in tenant A again.
*   **Then:**
    *   the second call returns null and adds nothing;
    *   tenant B's call adds a job, because keys are per tenant;
    *   the call after completion adds a new job.

### CUJ 8: Only one copy of a loop runs

*   **Given:** two database sessions.
*   **When:** session 1 opens a transaction and takes the cleanup lock (`pg_advisory_xact_lock(hashtextextended('humanagi.jobs.cleanup', 0))`). Session 2 then calls `app.job_cleanup()`.
*   **Then:** session 2 returns `{"skipped": true}` at once, without waiting for the lock.

## Technical Plan (Architecture)

### 1. Components and data flow

```text
                          one tenant transaction (producer)
  api / ingest / worker ──────────────────────────────────────────────┐
     writes its rows, then calls app.job_enqueue(queue, data, opts)   │
                                                                      ▼
                      ┌──────────────────────────── PostgreSQL ────────────────────────────┐
                      │  app.jobs        (tenant, payload, last error; forced RLS)          │
                      │  app.job_slots   (tenant, queue, state, clocks, lease token, key,   │
                      │                   correlation ID; no RLS, definer functions only)   │
                      └─────────────────────────────────────────────────────────────────────┘
       claim, extend, fail, release ▲                    ▲ payload, result transaction
       as humanagi_worker / _rw     │                    │ (job_complete first), as humanagi_worker_rw
  ┌──────────────────────────── worker (Python 3.12, no port) ─────────────────────────────┐
  │  supervisor: one slot per WORKER_CONCURRENCY (2); owns each job's lease (claim,        │
  │              extend every 100 s, fail, release); loops; health heartbeat; SIGTERM       │
  │  child process, one per job: payload → handler → result transaction                    │
  │  humanagi_db (packages/db/python): tenant entry point, job client, loop runner          │
  └──────────────────────────────────────┬──────────────────────────────────────────────────┘
                                         │  TLS 1.3, internal CA, the worker's own key (maps prefix)
                                         ▼
                                   objectstore (RustFS, S3 API)
```

*   **Producers** add jobs inside their own tenant transaction, through one SQL function (§5). Today that is `api` (F-13's `POST …/uploaded`) and the worker itself (F-13's `map.grid`). Later it will be `ingest` or the relay (F-20).
*   **The worker** is the only consumer in F-20a. The supervisor claims across tenants with one definer function. Everything that touches a job's data happens in that job's tenant transaction, through the tenant entry point.
*   **Nothing else changes in the request path.** `api` gains no connection and no new port, and it still never connects to object storage.

### 2. The `worker` container

**Image.** `workers/worker/Dockerfile` (layout in item 42): Python 3.12 slim and uv, pinned by digest, a non-root user, and both projects installed from their lock files. `ENTRYPOINT ["python", "-m", "humanagi_worker"]`.

**Processes (RV2).** The lease belongs to the process that lives longest, and the work to a process that can be killed.

*   **The supervisor** is the container's main process. It runs `WORKER_CONCURRENCY` job slots (default 2, range 1–4). For each free slot it:
    1.  claims a job (`app.job_claim`);
    2.  starts **one child process for that job** (`multiprocessing`, `spawn`), passing the claimed job (ID, tenant, queue, attempt, lease token, correlation ID) through a pipe;
    3.  extends the lease every 100 s (`app.job_extend`) until the child finishes;
    4.  when the child exits, acts on how it exited:
        *   exit 0 after the child reported "completed" means the job is done;
        *   exit 0 after `PermanentFailure` or another handler error means the child has already reported the failure, and the supervisor calls `app.job_fail` with it;
        *   any other exit (non-zero, a signal, running out of memory) means the supervisor calls `app.job_fail` as a temporary failure, with `last_error` = "child exited with <code or signal>".

    The attempt still counts ([brief #13](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)), and the retry gets its delay and an error text. `lease_lapsed` is then left only for the case where the whole container dies.
*   **The child** reads the payload, runs the handler and runs the attempt's one result transaction (§9). Just before opening that transaction, it tells the supervisor "entering result" through the pipe. From then on the supervisor stops extending. If the child later exits 0, a `stale_lease` from an extend that was already in flight is treated as normal, because the job completed. This avoids a false stale event when the heartbeat races the result transaction.
*   **Threads in the supervisor.** One thread per slot runs claim, extend and child supervision. One thread per loop runs its ticks, each with a timeout. One thread writes the health heartbeat. A slow loop, such as a sweep deleting objects, never delays a lease extension or the heartbeat.
*   **Connections.** The supervisor holds a pool of 2: one for claims and extends, and one for the loops. Each child holds 1. That makes at most 4 with two slots, and at most 6 with four, within ADR-0037's budget of 10 per process.
*   **Starting a child** costs about 1 s, against jobs that run for seconds to minutes.

**Polling.** A slot with nothing to do waits 1.5 s ±0.5 s before claiming again. After a job ends, the slot claims again at once.

**Graceful stop.** On SIGTERM the supervisor:
1.  stops claiming;
2.  waits up to `WORKER_STOP_GRACE_S` (30 s) for running children to finish;
3.  kills every child still running, then calls `app.job_release` for its job, which puts the job back in `queued` and refunds the attempt;
4.  exits.

Because release clears the token, a killed child can't commit anything afterwards: its `app.job_complete` raises `stale_lease`, and its result transaction rolls back. This doesn't depend on the handler ever checking for cancellation. Compose's `stop_grace_period` is 40 s, so Docker's SIGKILL comes only if the supervisor itself hangs. In that case the leases lapse and the attempts count.

**Health.** The supervisor writes the current time to `/tmp/worker-heartbeat` each second, as long as its slot threads have made a claim attempt or a lease extension in the last 15 s. A long job doesn't stop this, because the slot thread extends its lease. The compose health check, `python -m humanagi_worker.health`, fails when the file is older than 15 s.

**Configuration.** All from the environment. Every variable has a default except the secrets (item 44):

| Variable | Default and purpose |
| --- | --- |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | `postgres`, 5432, the install's database, `humanagi_worker`, and the password from `.env` |
| `TLS_DIR` | `/etc/humanagi/tls`, which holds the internal CA (`ca.pem`) |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` | `https://objectstore:9000` (must be `https`), `us-east-1`, `humanagi`, and the worker's own key (§10) |
| `WORKER_CONCURRENCY` | 2 (1–4) |
| `WORKER_STOP_GRACE_S` | 30 |
| `LOG_LEVEL` | `info` |
| `WORKER_TEST_HOOKS` | `0`. `1` registers the test queues. Only the dev override sets it, as with `INGEST_TEST_HOOKS`. |

**Networks.** The worker is on `internal` only. That network has `internal: true`, so it has no route out. The worker publishes no port.

### 3. Database roles and the Python tenant entry point

**Roles** (ADR-0051). A migration creates both roles without login (NOLOGIN). `db-provision` gives the login its password (ADR-0037 T1).

| Role | Purpose | Granted |
| --- | --- | --- |
| `humanagi_worker` | The worker's login | `INHERIT FALSE, SET TRUE` on `humanagi_worker_rw`, so it can only switch to it. `EXECUTE` on the cross-tenant functions `app.job_claim`, `app.job_cleanup` and `app.job_stats` only. No table rights. `search_path = app, public`, `statement_timeout = 30s`, `idle_in_transaction_session_timeout = 60s`. |
| `humanagi_worker_rw` | The worker's tenant role | `EXECUTE` on `app.current_tenant`, the tenant-scoped job functions (§5), `app.job_enqueue`, `app.audit_append` (with an `-- audit-reviewed:` marker) and `app.audit_head_seq`. No table rights in F-20a. Each feature grants what its handlers need and adds the role to those tables' policies. F-13's P4 does this for the map tables. |

**Entry point.** `humanagi_db.TenantDb(pool).tx(ctx, fn, *, audit_exempt=None)` does what `@humanagi/db`'s `tx` does:
1.  **It checks the context.** The tenant must be a UUID. The request ID must be 1–128 characters, the same rule as `audit_events.request_id`. The actor is always `system` for a job.
2.  **It opens the transaction.** It sends `BEGIN; SET LOCAL ROLE humanagi_worker_rw`. The pool's connections use autocommit, so psycopg never opens a transaction of its own first.
3.  **It sets the context.** It sets the six settings with the same statement as `TX_CONTEXT` in `packages/db/src/core.ts`: `app.tenant_id`, `app.request_id`, `app.person_id` (empty), `app.actor_kind` (`system`), `app.actor_id` (empty) and `app.on_behalf_of` (empty).
4.  **It records the audit chain head.** It reads `app.audit_head_seq()`, the current tenant's audit chain sequence number.
5.  **It runs `fn(q)`.** `q` offers `query`, `audit` and `enqueue`, and nothing that controls the transaction:
    *   statements starting with `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` and the like are refused, as `firstKeyword` refuses them in TypeScript;
    *   `query` always passes a parameter tuple, even an empty one. psycopg sends a statement with parameters over the extended protocol, which accepts one statement per call. It sends one without parameters over the simple protocol, so `humanagi_db` prepares those instead, and PostgreSQL refuses to prepare more than one command (P3 build note);
    *   `query` also refuses SQL with a `;` outside a string literal or comment, so `"SELECT 1; COMMIT"` can't end the transaction.
6.  **The audit check.** If the transaction wrote anything (`pg_current_xact_id_if_assigned() IS NOT NULL`), it must have an audit row, or `audit_exempt` must be set. An audit row counts if either:
    *   an entry was queued through `q.audit`; or
    *   `app.audit_head_seq()` is now higher than at step 4. This covers a row written inside the database by a function the transaction called, such as F-13's `app.map_import_commit`, an invoker function that calls the definer `app.audit_append`.

    Comparing sequence numbers works inside subtransactions, and it ignores `audit_record_status`, which changes a head's status but not its sequence.
7.  **It commits.** It appends the queued audit entries last, then commits.

**Exempt transactions.** The job client's own calls (`extend`, `fail` and `release`, §5) open their transactions with `audit_exempt='job bookkeeping'`, set inside `JobClient`. Handlers can't pass an exemption. Their only route is declaring their queue `AuditNone` (§9).

**Audit entries from Python.** `check_entry` checks:
*   the action name and stage;
*   the target kind, and that the target ID is a UUID where one is required;
*   `details` at most 1,900 bytes and `reason` at most 500 characters;
*   the correlates rule.

It doesn't check the shape of `details`, which TypeScript checks with TypeBox. ADR-0051 records this limit. At run time, the actions a queue may write are the ones its registry entry declares. The contract test checks those names against the generated `actions.json` (item 36).

**The request ID of a job's transaction is the job's correlation ID.** The audit rows a job writes then carry the same request ID as the request that queued it. The job ID is in every log line and in the audit row's `details` (`job_id`).

**Contract test.** A Python test reads `packages/db/src/core.ts`. It changes `$n` to `%s`, normalises whitespace, and compares `TX_CONTEXT`, `APPEND` and the opening statement with `humanagi_db`'s constants. It also compares the `firstKeyword` cases from `core.test.ts`, and the `TRANSACTION_CONTROL` set from `audited-tx.ts`. The contract covers the statements and the guard against transaction control. The audit check differs on purpose (step 6), as ADR-0051 records.

### 4. The queue tables

**`app.jobs`**: a tenant table, created as F-03 and the catalog test require.

| Column | Type | Notes |
| --- | --- | --- |
| `tenant_id` | uuid NOT NULL | References `tenants` |
| `id` | uuid NOT NULL | Primary key `(tenant_id, id)`, the same ID as the slot. Foreign key `(tenant_id, id)` to `app.job_slots` with `ON DELETE CASCADE`, so deleting a slot deletes its payload. PostgreSQL runs referential actions without row-level security, so the cleanup loop can delete across tenants without reading any payload. |
| `queue` | text NOT NULL | |
| `data` | jsonb NOT NULL | At most 64 KiB (`CHECK (octet_length(data::text) <= 65536)`). Large inputs go in object storage or tables, and the payload holds their IDs. |
| `last_error` | text | At most 2,000 characters. The handler's error type and message from the latest failed attempt, never the payload. It is kept here, under row-level security, not on the slot, because an exception message can quote tenant data. |
| `created_at` | timestamptz NOT NULL | |

The table has forced RLS and the standard `tenant_isolation` policy for `humanagi_tenant_rw`, `humanagi_owner` and `humanagi_worker_rw`, and no direct grants to any runtime role. Rows are written only by `app.job_enqueue` and `app.job_fail` (`last_error`). They are read only by `app.job_payload` and, from F-20, by the dead-job view.

**`app.job_slots`**: a platform table outside RLS (the relaxation, below).

| Column | Type | Notes |
| --- | --- | --- |
| `id` | uuid NOT NULL | Primary key |
| `tenant_id` | uuid NOT NULL | References `tenants`; `UNIQUE (tenant_id, id)` for the payload's foreign key |
| `queue` | text NOT NULL | |
| `state` | text NOT NULL | `queued`, `active`, `completed` or `dead` |
| `attempts` | smallint NOT NULL DEFAULT 0 | Counted at claim; at most 4 |
| `run_after` | timestamptz NOT NULL | When it may next be claimed |
| `lease_until` | timestamptz | Set while `active` |
| `lease_token` | uuid | A new value at every claim. Null when not `active`. |
| `expires_at` | timestamptz NOT NULL | Deadline |
| `unique_key` | text | At most 200 characters. IDs only, never personal data or secrets (ADR-0050). |
| `correlation_id` | text NOT NULL | 1–128 characters: the producer's request ID, copied unchanged, the same rule as `audit_events.request_id`. It is kept here because `app.job_claim` runs without a tenant and so can't read `app.jobs` (forced RLS binds the owner too). Request IDs carry no personal data (ADR-0039). |
| `dead_reason` | text | `failed`, `permanent`, `expired` or `lease_lapsed` |
| `created_at`, `started_at`, `finished_at` | timestamptz | |

**Indexes:**
*   **Claiming:** `(queue, run_after) WHERE state = 'queued'`.
*   **Lapsed leases:** `(lease_until) WHERE state = 'active'`.
*   **Uniqueness:** `(tenant_id, queue, unique_key) WHERE unique_key IS NOT NULL AND state IN ('queued', 'active')`, unique ([brief #8](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)).
*   **Cleanup:** `(finished_at) WHERE state = 'completed'`.

The slot table gets autovacuum settings suited to a table with many updates (item 19).

**The relaxation, recorded in ADR-0051.** `app.job_slots` copies each job's tenant ID, queue, state, unique key and correlation ID outside row-level security, which rule 8 and ADR-0037 T2 otherwise forbid. It is allowed within four limits:
1.  No runtime role has any grant on the table.
2.  Only definer functions owned by `humanagi_owner` read or change it.
3.  The cross-tenant functions (`job_claim`, `job_cleanup`, `job_stats`) return no payload and no `last_error`. `job_claim` returns only what the worker needs to open the job's tenant transaction.
4.  Every other function checks `tenant_id = app.current_tenant()`.

The catalog test names `app.job_slots` as the one table in schema `app` that has a `tenant_id` column and no RLS. It checks the four limits as facts in the database catalog: no grants, the definer owners, and each function's grant list.

**The test-results table (RV6).** The test queue `test.echo` writes to `app.zz_test_job_results`. No migration creates this table. `pnpm test:worker` creates it as the superuser, with its RLS policy and its grants to `humanagi_worker_rw`, before the stack tests run, so no install ever has it. The catalog test ignores tables whose names start with `zz_test_`.

### 5. The job functions

Every function here:
*   is `SECURITY DEFINER`, owned by `humanagi_owner`;
*   sets `SET search_path = pg_catalog, app, pg_temp` and names every table and function with its schema in its body;
*   has `REVOKE ALL … FROM PUBLIC`;
*   is written in a migration.

The constants are fixed and stated in ADR-0050 (RV3):
*   a lease of 300 s;
*   4 attempts;
*   retry delays of 30 s × 2^(n−1) × (0.8 + 0.4 × random()), capped at 10 minutes, where n is the number of attempts used;
*   a 24 h default deadline.

| Function | Called by (role) | In which transaction |
| --- | --- | --- |
| `app.job_enqueue(queue text, data jsonb, opts jsonb) → uuid` | `humanagi_tenant_rw`, `humanagi_worker_rw` (later `humanagi_ingest_rw`) | The producer's tenant transaction |
| `app.job_claim(queues text[]) → (job_id, tenant_id, queue, attempt, lease_token, lease_until, correlation_id)` | `humanagi_worker` | Its own short transaction, outside any tenant |
| `app.job_payload(job_id uuid, token uuid) → jsonb` | `humanagi_worker_rw` | The child's read transaction |
| `app.job_extend(job_id uuid, token uuid) → timestamptz` | `humanagi_worker_rw` | A short tenant transaction from the supervisor, every 100 s |
| `app.job_complete(job_id uuid, token uuid)` | `humanagi_worker_rw` | **The first statement of the attempt's result transaction** |
| `app.job_fail(job_id uuid, token uuid, error text, permanent boolean)` | `humanagi_worker_rw` | Its own tenant transaction, from the supervisor |
| `app.job_release(job_id uuid, token uuid)` | `humanagi_worker_rw` | Its own tenant transaction, on a graceful stop |
| `app.job_state(job_id uuid) → (state, dead_reason, attempts)` | `humanagi_tenant_rw`, `humanagi_worker_rw` | Any tenant transaction |
| `app.job_cleanup() → jsonb` | `humanagi_worker` | A loop tick |
| `app.job_stats() → setof (queue, queued, active, dead_total, completed_60s, dead_60s, oldest_due_s)` | `humanagi_worker` | A loop tick |
| `app.audit_head_seq() → bigint` | `humanagi_worker_rw` | Any tenant transaction (§3) |
| `app.job_retry_delay(attempts int) → interval` | none (used inside `job_fail`) | — |

What each one does:

*   **`job_enqueue`.**
    *   Takes the tenant from `app.current_tenant()` and the correlation ID from `app.request_id`, unchanged. It raises `humanagi:tenant-context` if either is unset.
    *   Checks that the queue name matches `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`.
    *   Reads two options from `opts`: `uniqueKey` (1–200 characters) and `expireInSeconds` (60–604,800, default 86,400).
    *   Inserts the slot, then the payload row.
    *   If a unique key conflicts with an unfinished slot, inserts nothing and returns null. Otherwise returns the job ID.
*   **`job_claim`.**
    *   Looks at two candidates with `FOR UPDATE SKIP LOCKED`, each served by its own index: the oldest due `queued` slot in `queues` (`run_after <= now()`), and the oldest `active` slot in `queues` whose lease lapsed with attempts left. A candidate must also have `expires_at > now()`.
    *   Takes the older of the two and sets `state = 'active'`, `attempts + 1`, a new `lease_token`, `lease_until = now() + 300 s`, and `started_at` if it is null.
    *   Reads nothing from `app.jobs` and returns no payload.
*   **`job_payload`.** Raises `stale_lease` unless the slot is `active`, holds this token, and belongs to `app.current_tenant()`. Returns `data`.
*   **`job_extend`.** The same token check, then `lease_until = now() + 300 s`.
*   **`job_complete`.**
    *   Takes `FOR UPDATE` on the slot and does the same token check.
    *   Sets `state = 'completed'` and `finished_at`, and clears the lease.
    *   If the token is stale it raises, and the whole result transaction rolls back, results included (Goal 4).
    *   While the result transaction holds the row lock, `job_claim`'s `SKIP LOCKED` can't take the job.
*   **`job_fail`.**
    *   Does the same token check.
    *   If `permanent`, or `attempts` has reached 4, sets `dead` (`dead_reason` `permanent` or `failed`) and `finished_at`.
    *   Otherwise sets `queued` with `run_after = now() + app.job_retry_delay(attempts)`.
    *   Stores `last_error`, cut to 2,000 characters, on the job's `app.jobs` row, and clears the slot's lease.
    *   A stale token returns without change, because another worker already owns the job.
*   **`job_release`.** The same token check, then `state = 'queued'`, `attempts - 1`, `run_after = now()`, and clears the lease. A stale token returns without change.
*   **`job_state`.** Returns the state of a job in `app.current_tenant()`, or nothing. Features' sweeps use it to close the domain rows of dead jobs ([brief #14](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)).
*   **`job_cleanup`.**
    *   Takes `pg_try_advisory_xact_lock(hashtextextended('humanagi.jobs.cleanup', 0))` and returns `{"skipped": true}` if another session holds it.
    *   Marks dead with `expired`: `queued` slots with `expires_at < now()`, and `active` slots with `lease_until < now()` and `expires_at < now()`.
    *   Marks dead with `lease_lapsed`: `active` slots with `lease_until < now()` and `attempts` at 4.
    *   Deletes `completed` slots whose `finished_at` is more than 7 days ago, at most 10,000 per tick. Their payload rows go with them through the cascade.
    *   Returns `{"expired": [{job_id, tenant_id, queue, correlation_id}], "lease_lapsed": [ … ], "deleted": n}`.
    *   **F-20a never deletes dead slots.**
*   **`job_stats`.** Takes `pg_try_advisory_xact_lock(hashtextextended('humanagi.jobs.stats', 0))`, returning nothing if skipped. Then returns per queue:
    *   the current counts of `queued`, `active` and `dead` slots;
    *   `completed` and `dead` slots with `finished_at` in the last 60 s;
    *   the age in seconds of the oldest `queued` slot that is due.
*   **`audit_head_seq`.** Reads the current tenant's `audit_heads.seq`, or 0 if there is none. Changes nothing.
*   **`job_retry_delay`.** Returns 30 s × 2^(attempts−1), capped at 10 minutes. It is immutable: `job_fail` applies the ±20 % jitter.

**Retry delays count against the deadline.** A retry whose `run_after` falls after `expires_at` is never claimed, and `job_cleanup` marks the job `expired`.

**`stale_lease`** is raised as SQLSTATE `P0001` with the hint `humanagi:stale-lease`, so both entry points recognise it.

### 6. Job lifecycle

```text
                 enqueue
                    │
                    ▼
   ┌──────────► queued ──── past expires_at (cleanup) ─────────────────────┐
   │   fail,        │ claim: attempts+1, new token                          │
   │   attempts<4   ▼                                                       ▼
   │   (run_after) active ── job_complete (token ok) ──► completed      dead (expired)
   │                │                                       │              ▲
   │  release ──────┤ (graceful stop: attempts−1)          (7 days)        │
   └────────────────┤                                       ▼              │
                    │                                    deleted           │
                    ├── fail, permanent ───────────► dead (permanent)      │
                    ├── fail, attempts = 4 ────────► dead (failed)         │
                    ├── lease lapsed, attempts = 4 ► dead (lease_lapsed)   │  [cleanup]
                    ├── lease lapsed, past deadline ───────────────────────┘  [cleanup]
                    └── lease lapsed, attempts < 4: claimable again
```

*   **An attempt** counts when the job is claimed, so a crash uses it up. A graceful release gives it back.
*   **A child that crashes** is reported by the supervisor at once, through `job_fail` as a temporary failure. A lapsed lease, and so `lease_lapsed`, happens only when the whole worker dies.
*   **An attempt still running after the deadline** may finish. The deadline only stops new claims.
*   **Writes in the result transaction happen at most once.** `job_complete` checks the token first and commits together with the results (Goal 4). Object writes can repeat, so their keys must not depend on the attempt (handler contract, §9).

### 7. Loops

A loop is a registry entry `Loop(name, interval_s, run)` that the supervisor runs on its own thread. Each tick:
1.  takes the supervisor's loop connection, as `humanagi_worker`, outside any tenant;
2.  calls the loop's database function, which takes its own transaction-level advisory lock and returns "skipped" when another session holds it;
3.  logs one line with `loop`, `outcome` (`ran`, `skipped` or `failed`), the duration and the function's summary.

A failed tick, or one that runs past its timeout, is logged at error level, and the next tick runs on schedule. Ticks of the same loop never overlap.

| Loop | Interval | Function | Lock key |
| --- | --- | --- | --- |
| `jobs.cleanup` | 30 s | `app.job_cleanup()`, then one error-level `dead` line for each job it returns in `expired` and `lease_lapsed` (§11) | `humanagi.jobs.cleanup` |
| `jobs.stats` | 60 s | `app.job_stats()`, then one `queue_stats` line per queue (§11) | `humanagi.jobs.stats` |

**Later loops.** Features add their own loops to the same registry:
*   F-13's P4: `maps.imports_sweep`, calling `app.map_imports_sweep`, which locks on `humanagi.maps.imports-sweep`;
*   F-20: the `analysis_ready` relay.

The supervisor holds an object-storage client for loops that delete objects.

**Work done after a loop's commit.** A loop's lock ends at commit. So any work done after the commit, such as deleting the objects a sweep returns, must be claimed inside the locked transaction, so that it is handed out only once. If that work fails, the next tick retries it. This duty is on each feature's sweep, and F-13's sweep meets it (§13, the F-13 note).

**Lock keys** are text, turned into numbers with `hashtextextended(key, 0)`, as F-31 already does. ADR-0050 lists every key, so two loops can't collide.

### 8. Adding jobs from TypeScript and Python

*   **TypeScript.** `enqueue(q, queue, data, options?)` in `packages/db/src/jobs.ts` (new; exported from `@humanagi/db`).
    *   It calls `SELECT app.job_enqueue($1, $2::jsonb, $3::jsonb)` through the caller's `Query`, and returns the job ID or null.
    *   Options: `uniqueKey` and `expireInSeconds`, with the units in the names.
    *   `queue` has type `QueueName`, a union of the names in `QUEUE_NAMES`, exported by `@humanagi/shared/jobs`. That list is the closed list of queue names, and the Python registry is checked against it by a contract test.
    *   Callers must be inside a tenant transaction, or `job_enqueue` raises `humanagi:tenant-context`.
*   **Python.** `q.enqueue(queue, data, *, unique_key=None, expire_in_seconds=None)` on `humanagi_db`'s transaction. It calls the same function, mapping the keywords to `uniqueKey` and `expireInSeconds`.
*   **`services/api/src/db/jobs.ts` is deleted.** It was a pg-boss-era helper that only tests call. Running jobs is the worker's job, and no TypeScript service consumes jobs in F-20a.

### 9. The handler contract

A queue is registered in `workers/worker/src/humanagi_worker/handlers/` with `Handler(queue, run, audit)`:
*   `queue` is its name. The registry refuses a name missing from `QUEUE_NAMES`.
*   `run(job: JobContext) -> None` is the handler.
*   `audit` is either `Audited(action)`, where the result transaction must write an audit row with that action, or `AuditNone(reason)`, where the result transaction is exempt, with a fixed reason reviewed with the queue.

**What the child does for each job (RV1):**
1.  **Read the payload.** In a read-only tenant transaction (`job.read_tx()`: tenant from the claim, request ID = correlation ID, system actor), it calls `app.job_payload` and passes the result to the handler. The handler parses its own payload. If it can't, it raises `PermanentFailure("bad_payload")`. There is no JSON Schema at run time.
2.  **Run the handler.** Slow work happens **outside** any transaction: reads from object storage, computation, writes of objects whose keys depend on the work.
3.  **Write the results in one transaction.** The handler calls `job.result_tx(fn)`, which may happen at most once per attempt:
    1.  the child tells the supervisor "entering result" (§2);
    2.  the transaction opens with the job's tenant;
    3.  its first statement is `app.job_complete(job_id, token)`;
    4.  `fn(q)` writes the results;
    5.  the audit check of §3 runs, against the queue's `audit` declaration;
    6.  the transaction commits.

    A handler with nothing to write still ends with `job.result_tx(lambda q: None)`. A handler may not open any other tenant write transaction: `read_tx()` refuses writes, and a second `result_tx()` raises. Work outside the database after the commit, such as deleting an incoming object, is allowed, because the job is already complete.
4.  **Report.** The child reports "completed", or the failure (its type, message and whether it was permanent) through the pipe, and exits. The supervisor then calls `app.job_fail` (§2). A handler that returns without calling `result_tx()` is a contract violation, reported as `PermanentFailure("no_result")`.

**Duties of every handler** (in the registry module's docstring and in ADR-0050):
*   **Be idempotent.** A job can run more than once until it completes.
*   **Use object keys that depend on the work** (an import, a capture, an analyser), never on the attempt.
*   **Write every result in the one result transaction.** Don't keep it open across slow work.
*   **Statement timeout.** The login's `statement_timeout` (30 s) applies to every statement. A queue that needs longer sets `SET LOCAL statement_timeout` inside its result transaction, and says why.
*   **Payload changes are additive.** A newer worker must read jobs queued by an older `api`, and the other way round.
*   **Provide a sweep.** For every domain row that waits on a job, the feature provides a sweep that closes the row when its job is dead, expired or gone (`app.job_state`).

**Test queues.** These are registered only when `WORKER_TEST_HOOKS=1`. All are `AuditNone("test queue")`.

| Queue | What it does |
| --- | --- |
| `test.echo` | Writes a row to `app.zz_test_job_results` (§4) in its result transaction |
| `test.fail` | Raises: a temporary failure, or `PermanentFailure` when the payload has `{"permanent": true}` |
| `test.slow` | Sleeps for `data.seconds`, then echoes |
| `test.spin` | Busy-loops for `data.seconds` without ever checking for cancellation (CUJ 5), then echoes |

### 10. Object storage

*   **Client.** minio-py, pinned (a decision made in drafting).
    *   The worker builds a `urllib3.PoolManager`. Its `ssl_context` has `minimum_version = TLSv1_3`, loads only `TLS_DIR/ca.pem`, and checks the host name. It also sets timeouts (connect 5 s, read 60 s) and up to 3 retries.
    *   The worker passes that pool manager to `Minio(host_port, …, secure=True, region=S3_REGION, http_client=…)`. `host_port` is `S3_ENDPOINT` without its `https://` scheme. Passing the region stops the client from calling GetBucketLocation, which the worker's policy doesn't allow.
    *   Only plain S3 calls are used: get (streamed), put, copy, stat and delete. Rule 10 holds.
    *   The client is `humanagi_worker.storage`, a thin wrapper. The supervisor and every child get one. It checks that keys start with `t/` and hold no `..`.
*   **The worker's key** ([brief #15](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps); RV7).
    *   `dev-secrets.sh` generates `RUSTFS_WORKER_ACCESS_KEY` and `RUSTFS_WORKER_SECRET_KEY`.
    *   A one-shot `objectstore-provision` service (tools profile) runs RustFS's CLI `rc` (image `rustfs/rc@sha256:2efea3a709947d58b6d501aa62272dad09970de8225664875e7b3f733d558f43`, rc 0.1.40; Build notes, P1). Its `sh` script:
        1.  sets an alias with the root keys, read from the environment and never echoed;
        2.  creates the bucket if it is missing (`rc bucket create --ignore-existing`);
        3.  adds or updates the worker's user, whose name is its access key `RUSTFS_WORKER_ACCESS_KEY` (P4 build note);
        4.  creates the policy `humanagi-worker-maps`, which allows `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `arn:aws:s3:::${S3_BUCKET}/t/*/sites/*/maps/*` and nothing else;
        5.  attaches the policy to the user.

      The root keys reach `rc` as `RC_HOST_root=https://<key>:<secret>@objectstore:9000` in its environment, never on a command line, and the worker's secret through `--secret-from-env`. The CA comes from `./certs/objectstore-provision/ca.pem`, named by `SSL_CERT_FILE`.
    *   `pnpm dev` runs `objectstore-provision` after `db-provision` and before `up -d`, so the worker has its key when it starts. `humanagi install` and `upgrade` (F-29) do the same.
    *   **The admin API** is RustFS-specific. Only this install step uses it; no running service does. Rule 10 holds for the product, and ADR-0051 records this boundary.
    *   **Customers who bring their own S3** create an equivalent key themselves. The install documentation says how.
*   **The P1 check** (the Open Question). Against the dev stack, after `pnpm dev`:
    *   **Pass:** put, get and delete all succeed under `t/x/sites/y/maps/`, and all three return AccessDenied under `t/x/robots/` and `t/x/staging/`.
    *   **Fail:** any other result. P4 is then blocked until the author records the fallback in the P1 PR.

### 11. What an operator sees

*   **One log line per job event,** in the shared JSON format (`humanagi_worker.logging`, which already redacts secret-named keys).
    *   **Events:** `claimed`, `completed`, `retry_scheduled`, `released` and `dead`.
    *   **Fields:** `job_id`, `queue`, `attempt`, `tenant_id`, `correlation_id` and `duration_ms`. `retry_scheduled` adds `run_after`. `dead` adds `dead_reason`, plus `last_error` when the supervisor holds it.
    *   **Levels:** `dead` is logged at error level, the others at info.
    *   **Payloads are never logged.**
*   **One `dead` line per job the cleanup loop makes dead,** with `dead_reason` `expired` or `lease_lapsed`. These lines carry no `last_error`, because the loop has no tenant. The job ID and correlation ID lead to the request and its logs.
*   **One stats line per queue every minute,** from `app.job_stats()`: `{"event":"queue_stats","queue":…,"queued":…,"active":…,"dead_total":…,"completed_60s":…,"dead_60s":…,"oldest_due_s":…}`. The counts come from the slot table, so they cover every worker and survive restarts. Per-event counts come from the event lines. A queue that no worker serves shows as a growing `oldest_due_s`.
*   **One line per loop tick** (§7).
*   **The health check** fails when the supervisor has neither claimed nor extended for 15 s (§2), so Compose shows the worker as unhealthy, not just as running.

### 12. Isolation and TLS

These are the worker's additions to `check-isolation.sh`. A probe that can't run counts as broken, never as passed.

*   **No route out.** `worker` joins the outbound-access loop. It must reach nothing outside, on Linux and on Docker Desktop alike, because it is on `internal` only.
*   **No published port.** `worker` joins the existing check of the `config --format json` output for services that publish nothing.
*   **PostgreSQL over TLS 1.3.** A separate step checks that `pg_stat_ssl` shows `TLSv1.3` for every `humanagi_worker` connection.
*   **The S3 client refuses TLS 1.2.**
    *   The probe starts a throwaway `alpine/openssl` container (pinned by digest) running `s_server -tls1_2 -accept 9443` on `${COMPOSE_PROJECT_NAME:-humanagi}_internal`, with the alias `tls12-probe` and a certificate that `dev-certs.sh` issues for that name.
    *   It then runs `python -m humanagi_worker.tlsprobe tls12-probe 9443` in the worker container.
    *   `tlsprobe` exits 0 only on an `SSLError` whose reason is a protocol-version failure, 1 if the handshake succeeds, and 2 on any other error.
*   **The storage key is limited to maps.** `python -m humanagi_worker.storageprobe` in the worker container:
    *   puts, stats and deletes a throwaway key under `t/00000000-0000-0000-0000-000000000000/sites/00000000-0000-0000-0000-000000000000/maps/probe/`, all of which must succeed;
    *   puts under `t/00000000-0000-0000-0000-000000000000/robots/probe`, which must fail with AccessDenied.

The worker connects to PostgreSQL with `sslmode=verify-full`, `sslrootcert=TLS_DIR/ca.pem` and `ssl_min_protocol_version=TLSv1.3`, through psycopg 3 with `psycopg_pool`.

### 13. Departures from the architecture, ADRs and documents

**New ADRs:**
*   **ADR-0050, "Job queue in PostgreSQL tables of our own"** (decision log D-10; supersedes ADR-0010).
    *   **Contents:**
        *   §§ 4–7 and 9;
        *   the constants (4 attempts; delays of 30, 60 and 120 s ±20 %, capped at 10 minutes; a 300 s lease; a 24 h default deadline);
        *   release on a graceful stop;
        *   completed jobs deleted after 7 days, dead jobs kept;
        *   unique keys that apply only while a job is unfinished;
        *   loops instead of scheduled jobs, and the list of lock keys;
        *   the handler duties, including additive payloads;
        *   the alternatives A–E, G–O, W and Y.
    *   **When to revisit:** job throughput loads PostgreSQL visibly, a consumer in another language appears, or priorities, cron schedules or job dependencies are needed (then Procrastinate is worth weighing again).
    *   **Effect on older ADRs:** ADR-0010 becomes "Superseded by ADR-0050". ADR-0046 gets an "Amended by ADR-0050" note. "The job queue (F-20) relays each row into jobs, keyed by capture and analyser" becomes: "the relay (F-20, a loop on ADR-0050's runtime) enqueues one job per analyser; doing the work once is enforced by the results table; `relayed_at` stops a second relay".
*   **ADR-0051, "Worker database access and the Python entry point"** (no decision of its own; amends ADR-0037 and ADR-0044).
    *   **Contents:**
        *   §3, including the audit check through `app.audit_head_seq` and the limit that Python doesn't check the shape of `details`;
        *   the `app.job_slots` relaxation and its four limits;
        *   the `audit_append` grant and the system actor;
        *   the shared Python package (a change to CLAUDE.md §4);
        *   the boundary for RustFS's admin API;
        *   the alternatives F, P, Q, R and X.
    *   **Effect on older ADRs:** ADR-0037 and ADR-0044 get "Amended by ADR-0051" notes.

**Documents changed in the same PR.** Every pg-boss mention changes. The CI drift check compares IDs, containers, entities, the roles table, the Envelope and the tokens, but not prose, so prose has to be checked by reading.
*   **CLAUDE.md:**
    *   the list of ADRs in the reference material;
    *   §3, the `postgres` row: "job queue tables (ADR-0050)" in place of "pg-boss job queue";
    *   §4: add `packages/db/python`;
    *   §10: "own high-priority pg-boss queue" becomes "own high-priority queue (ADR-0050)" (RV8);
    *   §12 Jobs: "(pg-boss)" becomes "(our job tables, ADR-0050)", and "dead-letter queue shown to admins" becomes "dead jobs, kept and shown to admins (F-20)";
    *   §15: the sentence on analysis jobs;
    *   §17 D-10: "Job queue in PostgreSQL tables of our own (ADR-0050); 3 retries with backoff; dead jobs kept".
*   **The architecture document:** the same edits, in the container table, NFR-17, Job processing, the data model, the tech stack table and the D-10 line. The diagram's `postgres` box changes too (`humanagi-fleet-architecture.drawio`, with the PNG re-exported). **The claude.ai original gets the same edits.**
*   **ADRs:**
    *   ADR-0024: a dated note on the planning queue's wording ("own high-priority queue (ADR-0050)");
    *   ADR-0037: the F-20 mentions become F-20a;
    *   `docs/adr/README.md`: rows for 0050 (Accepted, D-10) and 0051, and 0010 marked superseded.
*   **Backlog:**
    *   F-20a: "internal TLS on its ports" becomes "TLS 1.3 on its outbound connections", and pg-boss is replaced;
    *   F-20: the relay as a loop, and its scope gains the dead-job view, `worker-gpu`, alerts and counters (lines 338, 341, 348);
    *   F-21: the Worker API reuses ADR-0050's functions, with a tenant-scoped claim;
    *   F-12's stub note (line 227).
*   **Designs:**
    *   the forward notes in F-03, F-05 and F-12 that name pg-boss or `withJobTenant` get a one-line "Note from F-20a";
    *   `docs/designs/README.md` (the pg-boss mention in its F-13 row).

    The historical RFC files stay as they are.
*   **Code:** `eslint.config.js`, the pg-boss comment.

**A note from F-20a on the F-13 design.** F-13 is `building`, so this is a dated note in the F-12 build-note format, plus in-place amendments marked "(F-20a note)". Seven things change:
1.  **The needs list.** Need (1), "the pg-boss schema and its grants", is met by ADR-0050's tables and functions. In §7, "F-20a's pg-boss grants" becomes "EXECUTE on the job functions, granted by F-20a to `humanagi_worker_rw`".
2.  **The expiry job becomes a loop.** `map.imports.expire` is no longer a job but a loop, `maps.imports_sweep`, calling `app.map_imports_sweep` every 60 s. F-13's job table row and its `expire.py` item change to match.
    *   The function takes `pg_try_advisory_xact_lock(hashtextextended('humanagi.maps.imports-sweep', 0))`.
    *   It marks each import it ends as ended **in the same transaction** that returns its incoming object keys, so each key is handed out once.
    *   The loop deletes the objects after the commit. A key stays in a `cleanup_pending` column until it has been deleted, so a failed delete is retried on the next tick.
3.  **Closing an import whose job died.**
    *   `map_imports` gains `job_id uuid`, set by `POST …/uploaded` from `enqueue`'s result.
    *   The sweep ends `verifying` imports whose job `app.job_state` reports as `dead`. The failure reason is `processing_error`, or `expired` when the job's `dead_reason` is `expired`.
    *   The 30-minute `p_job_ttl` rule stays as a backstop, and the `map.import` enqueue passes `expireInSeconds: 1800`.
    *   `app.map_import_commit` refuses an import that is not in `verifying`.
4.  **§13's "F-20a stats line"** is the `queue_stats` line. F-13's own counters (imports committed and failed by reason, grid durations) belong to F-13's P4, logged in the same JSON format.
5.  **Handlers.**
    *   `map.import` is `Audited("maps.import.requested")`. Its outcome row is written by `app.map_import_commit`, an invoker function that calls the definer `app.audit_append`; the audit check sees it through `app.audit_head_seq`. Because the function is an invoker, F-13's P4 grants `humanagi_worker_rw` the map-table rights listed in F-13 §7 and adds the role to those tables' policies.
    *   `map.grid` is `AuditNone("derived display data")` unless F-13's P4 decides otherwise.
    *   Both jobs fit the one result transaction (RV1): the commit, or the grid row, is that transaction.
6.  **Statement timeout.** The login's 30 s `statement_timeout` applies to `map_import_commit`. If a commit can take longer, the handler sets `SET LOCAL statement_timeout` inside its result transaction.
7.  **The outcome of a dead import job.** When a `map.import` job dies, F-13's sweep marks the import `failed` on its next tick. This is F-13's test, not F-20a's (CUJ 6).

## Alternatives Considered

"Brief #n" below links to the [brief's Key Decisions](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps). "RV" refers to the review decisions in the header.

### The queue itself

#### Alternative A: pg-boss, used directly

*   **Pros:**
    *   It is a maintained library with retries, expiry, dead letters and scheduling built in.
    *   ADR-0010 already chose it.
*   **Cons:**
    *   It creates and migrates its own tables when a Node process starts, which ADR-0037 (runtime roles never create objects) and forward-only dbmate migrations (D-25) forbid.
    *   Its upkeep runs only in a Node process with its supervisor turned on.
    *   Python has no client, so the worker would depend on pg-boss's internal table layout, which changed in v10.
    *   `send()` uses its own connection, not the caller's transaction (rule 11).
    *   Its tables have no tenant column or row-level security (ADR-0046).
*   **Reason for rejection:** Rejected by author ([brief #1](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)). Once we own the schema, the consumer and the upkeep, pg-boss has almost nothing left to provide.

#### Alternative B: pg-boss, run by a small Node process beside the Python worker

*   **Pros:** pg-boss's upkeep would run as designed, and Node code could consume jobs too.
*   **Cons:**
    *   It adds a second runtime to the worker image, or a twelfth container.
    *   pg-boss would still create its own schema at run time.
    *   The Python worker would still read pg-boss's tables directly.
    *   It still has no tenant column or row-level security.
*   **Reason for rejection:** Rejected by author ([brief #1](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)): it keeps every problem of Alternative A and adds a process.

#### Alternative C: Procrastinate (a Python queue on PostgreSQL)

*   **Pros:** It is Python-native and runs on PostgreSQL alone. Its SQL could be copied into our migrations.
*   **Cons:**
    *   It has no tenant column or row-level security.
    *   Its SQL would have to be copied again at every upgrade.
    *   It owns its connections, so the tenant entry point couldn't wrap them.
    *   Adding jobs is Python-first, so TypeScript producers would need their own insert.
*   **Reason for rejection:** Rejected in the brainstorm (in the Goldfish review, and the author agreed). The tenancy and transaction rules would have to be bolted on from outside. Revisit when priorities, cron schedules or job dependencies are needed.

#### Alternative D: graphile-worker or River

*   **Pros:** Mature queues built on PostgreSQL, with transactional enqueue.
*   **Cons:**
    *   graphile-worker runs only on Node, and River only in Go. Neither runs in our Python worker.
    *   Neither has a tenant column or row-level security.
*   **Reason for rejection:** Rejected by author in the brainstorm. Neither can run the Python consumer, and both have the same gap in tenancy.

#### Alternative E: a platform-owned jobs table with no tenant column

*   **Pros:** One simple table, claimed with one statement, and no relaxation to record.
*   **Cons:** Jobs belong to tenants. Payloads and errors would sit outside row-level security.
*   **Reason for rejection:** Rejected by author ([brief #2](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)). Putting tenant payloads outside row-level security breaks rule 8.

#### Alternative W: the `analysis_ready` row itself as the job

*   **Pros:** There would be no second table and no relay for analysis work.
*   **Cons:**
    *   ADR-0046 lets only `relayed_at` change on that row.
    *   One capture becomes several jobs, one for each analyser.
    *   It covers only analysis, not map imports or reports.
*   **Reason for rejection:** Rejected in the brainstorm. The row's immutability and its one-to-many relation to jobs don't fit a single queue row.

### How the worker claims across tenants

#### Alternative F: one tenant table, claimed round-robin over tenants

*   **Pros:** No relaxation. Every job row stays under row-level security.
*   **Cons:**
    *   An idle poll costs one query per tenant.
    *   There is no oldest-first order across tenants.
    *   The cost grows with the number of tenants.
*   **Reason for rejection:** Rejected by author ([brief #7](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)) in favour of the split slot table with a recorded relaxation. The chosen design doesn't make claiming fair between tenants either. Risks and Mitigations records that as a limit of product phase 1, with what would trigger a fix.

#### Alternative X: one table, with a second cross-tenant policy for the claiming role

*   **Pros:** No second row per job, no cascade, no copied correlation ID.
*   **Cons:** The second policy would let the claiming role read every column across tenants, including payloads and `last_error`.
*   **Reason for rejection:** Rejected in the review (Stage 5 finding Z12, resolved as proposed). It moves the relaxation onto the payloads, which [brief #7](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps) exists to keep inside row-level security.

### Unique keys

#### Alternative G: unique forever

*   **Pros:** Matches ADR-0046's wording ("keyed `(capture_id, analyser)`") literally.
*   **Cons:**
    *   Deleting finished jobs deletes their keys anyway.
    *   Re-running an analysis or reviving a dead job needs a made-up new key.
*   **Reason for rejection:** Rejected by author ([brief #8](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)). Making sure the work is done once is the results table's job.

#### Alternative H: no unique key in F-20a

*   **Pros:** Less to build, since F-13 doesn't need one.
*   **Cons:** The key's index depends on the slot table's state column. Adding it later is still possible, because options travel in `opts jsonb`, but the table's shape is settled now.
*   **Reason for rejection:** Rejected by author ([brief #8](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)). It is one column and one partial index, settled together with the slot table's shape.

### Periodic work

#### Alternative I: scheduled jobs stored in the queue

*   **Pros:** One mechanism for all background work, with retries.
*   **Cons:** Platform-wide work has no tenant, so it can't be a row in a tenant-owned queue.
*   **Reason for rejection:** Rejected by author ([brief #3](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)). Platform-wide work runs as loops in the worker, each calling its own definer function.

#### Alternative Y: F-13's `map.imports.expire` as a queued job with retries

*   **Pros:** It would get retries and a dead state like any job.
*   **Cons:** It runs across tenants, and the next tick already acts as a retry.
*   **Reason for rejection:** Rejected by author in the brainstorm. A periodic call to `app.map_imports_sweep` is enough.

#### Alternative J: `api` as the scheduler (Fastify timers)

*   **Pros:** `api` already runs a timer, the F-05 anchor runner.
*   **Cons:** `api` never connects to object storage, and sweeps delete objects.
*   **Reason for rejection:** Rejected in the brainstorm ([Alternatives Weighed](RFC-F-20a-worker-runtime.md#alternatives-weighed)). It would give `api` a connection to object storage, which it never has.

#### Alternative K: loops without locks, since there is one worker per host

*   **Pros:** Less code.
*   **Cons:** Two workers (`worker-gpu`, a scaled service, or an overlap during an upgrade) would each run every sweep, and nothing would test whether the sweeps are safe to run twice.
*   **Reason for rejection:** Rejected by author ([brief #9](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)). A lock inside each function costs one statement and makes the second run a no-op.

#### Alternative L: a per-queue hook when a job becomes dead

*   **Pros:** The domain row (an import) fails within seconds of the job's last attempt.
*   **Cons:**
    *   `app.job_cleanup` marks expired and lapsed jobs dead without a tenant. A hook called from it would have to write feature tables such as `map_imports` across tenants from a definer function. That would widen ADR-0051's relaxation from one scheduling table to every feature's tables.
    *   It is one more concept in the runtime.
*   **Reason for rejection:** Rejected by author ([brief #14](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)). It was contested again in the review (finding Z8) and kept: each feature's own sweep closes its rows inside the feature's tenant transactions.

### Visibility and wake-ups

#### Alternative M: no stats line until F-20

*   **Pros:** A smaller F-20a.
*   **Cons:**
    *   F-13 §13 relies on the line.
    *   Before F-20, a growing backlog would show only in SQL.
*   **Reason for rejection:** Rejected by author ([brief #10](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)). Without it, operators would have no view of the queue until F-20.

#### Alternative N: a `NOTIFY` wake-up now

*   **Pros:** Jobs would start within milliseconds, not 1–2 s.
*   **Cons:** It changes ADR-0044's rule that only `live-pg.ts` uses LISTEN/NOTIFY, and the check that enforces that rule. Nothing in F-20a or F-13 needs the speed.
*   **Reason for rejection:** Rejected by author for now ([brief #10](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)). It returns with F-16's 5 s planning target.

#### Alternative O: per-process counters, or a counter table, for the stats line

*   **Pros:**
    *   Per-process counters need no query.
    *   A counter table, updated by every job function, would give exact per-event counts.
*   **Cons:**
    *   Per-process counts reset on restart, and with two workers each reports only its own half.
    *   A counter table adds a row that every claim and every failure updates, which means lock contention and dead rows, only to produce a log line.
*   **Reason for rejection:** Rejected in the brainstorm (per-process counters) and in the review (the counter table, RV5). The line reports counts by state from the slot table. Per-event counts come from the event lines.

### Code layout and records

#### Alternative P: the Python entry point inside `workers/worker`

*   **Pros:** No layout change and no ADR.
*   **Cons:** `exporter` and `worker-gpu` will need it, and copying it is what ADR-0044 rejected for TypeScript.
*   **Reason for rejection:** Rejected by author ([brief #11](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)). Copies would drift apart. The entry point is a shared package, `packages/db/python`, from the start.

#### Alternative Q: one ADR for everything

*   **Pros:** Less to write.
*   **Cons:** A relaxation of a tenancy rule would sit inside a "job queue" record, where someone reading ADR-0037's "Amended by" list would not look for it.
*   **Reason for rejection:** Rejected by author ([brief #12](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)). With two ADRs, each record is about one thing.

### Object storage

#### Alternative R: the RustFS root keys, as `api` and `ingest` use

*   **Pros:**
    *   Nothing new to provision.
    *   No dependence on RustFS's admin API.
*   **Cons:** The worker could read and delete any tenant's captures, so a bug in a sweep's list of keys could destroy data (rule 9).
*   **Reason for rejection:** Rejected by author ([brief #15](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps)). It remains one fallback if the RustFS check in Open Questions fails.

#### Alternative S: boto3, with TLS 1.3 forced by replacing botocore's HTTP session

*   **Pros:** The most widely used Python S3 client.
*   **Cons:** It offers no supported way to pass an SSL context. If botocore changed that internal class, the client would silently fall back to TLS 1.2, and only the isolation probe would notice.
*   **Reason for rejection:** Rejected by author in drafting (header, "Decisions made in drafting"). minio-py takes the TLS context through a documented parameter.

#### Alternative T: TLS 1.3 through a process-wide OpenSSL setting

*   **Pros:** No code. It would work with any client.
*   **Cons:** urllib3 2 sets its own minimum version (TLS 1.2), which overrides the OpenSSL setting [UNVERIFIED], so it would probably have no effect.
*   **Reason for rejection:** Rejected by author in drafting. Even if it worked, a setting that silently doesn't apply would go unnoticed except by the probe.

### Python process model

#### Alternative U: one process with threads, or one job per container

*   **Pros:**
    *   Threads: simpler, with one pool shared by all jobs.
    *   One job per container (Compose replicas): Docker restarts each container, and each has its own health check.
*   **Cons:**
    *   Threads: numpy work holds Python's interpreter lock for part of its run, so CPU-bound jobs would slow each other down, a crash would take all of them down, and a running thread can't be killed.
    *   Replicas: `check-isolation.sh` expects one `worker` container, and CUJ 5 stops the service by name. Docker's SIGKILL still bypasses the handler, so each replica would still need a process that releases the lease when a job is killed.
*   **Reason for rejection:**
    *   Threads: rejected in drafting.
    *   Replicas: rejected in the review (finding Z5, contested; RV2).

    The supervisor-and-child model kills a job cleanly and keeps one container.

#### Alternative V: asyncio with an async PostgreSQL driver

*   **Pros:** Many concurrent waits in one process.
*   **Cons:** The work is CPU-bound, not I/O-bound, so asyncio doesn't help, and numpy calls would block the event loop.
*   **Reason for rejection:** Rejected in drafting. Synchronous psycopg 3 runs in a supervisor process and in one child process per job.

## Non-Functional Requirements

*   **Security and privacy:**
    *   **The worker's exposure.** It publishes no port, has no route out, connects only with TLS 1.3, and its storage key reaches map files only (Goals 1 and 9).
    *   **The slot table's relaxation** has four limits, and the catalog test checks them (Technical Plan §4).
    *   **Payloads.** They hold IDs, not files or personal data, and they are never logged. `last_error` holds the error type and message only, under row-level security.
    *   **Definer functions.** Every one sets `search_path = pg_catalog, app, pg_temp`, so a temporary table can't stand in for a real one.
    *   **Passwords and keys.** The worker's database password and storage key come from `.env` only and are never logged (rule 15).
*   **Performance and latency:**
    *   **Start-up delay.** A job starts within about 3 s of its commit when the worker is idle: up to 2 s of polling and about 1 s to start the child. That is within F-13's 60 s import target and NFR-04's 15-minute analysis budget.
    *   **Cost of a claim.** Two index-backed probes, run as one statement. An idle worker costs PostgreSQL 2 claims every 1.5 s and 3 loop calls a minute.
    *   **Connections.** At most 4 per worker with the default 2 slots (§2).
    *   **Payload size.** 64 KiB at most.
    *   **Throughput.** Not a target in product phase 1, and not tested with several workers.
*   **Availability:**
    *   **Graceful stop.** A stop with SIGTERM completes within 40 s (NFR-11), even if a handler never yields (Goal 6).
    *   **Jobs survive restarts.** Jobs live only in PostgreSQL (NFR-17).
    *   **While the worker is down.** Producers keep committing jobs, which wait until their deadline. After the deadline they become dead and are logged, and each feature's sweep closes its domain rows (CUJ 6).
*   **Rollout and rollback:**
    *   **New objects only.** The migrations add new tables, functions and roles, and change no existing table.
    *   **No producer yet.** Nothing in production queues jobs before F-13's P4.
    *   **Rollback** is a forward migration (D-25). Stopping the `worker` service stops all background work without affecting requests.
*   **Data retention:**
    *   **Completed jobs** are deleted after 7 days.
    *   **Dead jobs** are kept until F-20 gives them a view and a retention rule. Even if every job of a busy site died (say 500 jobs a day), that is under 200,000 slot rows a year per site, each under 1 KiB plus a payload of at most 64 KiB.

## Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| A job runs without its tenant, or in another tenant's | Goal 2. The tenant entry point and the fail-closed policies (§3, §4). Cross-tenant and fail-closed database tests (P2). |
| A job and its data come apart | Goal 3. `app.job_enqueue` runs inside the producer's transaction. |
| Work is done twice | Goal 4. The lease token, and one result transaction that completes the job first (RV1). Object keys depend on the work, never on the attempt. |
| Work silently stops | Goal 5. Dead jobs are kept and logged at error level, including those the cleanup loop makes dead (§11). Each feature's sweep closes its domain rows. |
| A restart kills healthy jobs | Goal 6. The supervisor kills the child and releases its job, refunding the attempt (RV2). |
| The worker reaches too much | Goals 1 and 9. `internal` network only, no published port, a storage key limited to maps, and the isolation probes. |
| A job expires while the worker is down ([brief #13](RFC-F-20a-worker-runtime.md#key-decisions--staging-for-next-steps), accepted) | It becomes dead with the reason `expired` and is logged. For F-13, the person starts the import again. |
| RustFS can't limit a key to a prefix | The P1 check, with its pass rule (§10). If it fails, the author records a fallback before P4: `rc`, the root keys (Alternative R), or waiting for RustFS. |
| Customers who bring their own S3 must create the key themselves | The install documentation gives the policy. `S3_BUCKET` is substituted into it. |
| Object writes can repeat | The handler duty: keys depend on the work, never on the attempt (§9). |
| The slot table's relaxation widens over time | The catalog test enforces its four limits. Any new column or grant fails the build until ADR-0051 is amended. |
| Dead slots grow until F-20 | Kept on purpose. A bound is given under Data retention. F-20 sets their retention. |
| Polling loads PostgreSQL | 2 claims every 1.5 s plus 3 loop calls a minute per worker. `NOTIFY` with F-16 if needed. |
| A queue of our own to maintain | Twelve small SQL functions, all with tests. ADR-0050's "when to revisit" names Procrastinate. |
| RustFS or F-13's P4 slips | F-20a's goals don't depend on F-13. Only Goal 9's key depends on RustFS, and it has a recorded fallback. |
| One tenant's backlog delays the others (no fairness) | Accepted for product phase 1: F-13's imports are rare and started by a person. Trigger: F-20's analysis volume, or the shared-cloud rollout. Planned remedy: a cap on active jobs per tenant inside `job_claim`. |
| A job uses up the host's CPU or memory | No fixed Compose limits, since no service sets them. `WORKER_CPUS` and `WORKER_MEM_LIMIT` are optional settings, and sizing belongs to F-29. A child that runs out of memory is a crash: the supervisor reports it and the retry gets its delay (RV2). |
| A payload changes shape across an upgrade | Payload changes are additive (handler duty). A payload that can't be parsed is a permanent failure with the reason `bad_payload`. |
| Planning waits behind long jobs | No priority lane in F-20a (RV8). F-16 adds one with its 5 s target. |
| A stuck handler that is still alive holds a slot | The supervisor keeps extending the lease while the child lives. The job's deadline stops new claims, not a running attempt. Accepted for product phase 1, because handlers set timeouts on their storage calls (§10). Trigger for a limit per attempt: the first stuck job seen in operation. |

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Phases

Each phase is one PR (or one commit on `develop`), green on CI before the next begins. Within a phase, the schema and the contract come first, then the code (CLAUDE.md §5.3). Migration timestamps are chosen when each PR opens, later than any F-13 migration already merged.

| Phase | Contents | Needs |
| --- | --- | --- |
| P1 | The RustFS check (§10) first, its result recorded in the PR. Then the documents: ADR-0050, ADR-0051, every pg-boss mention, the F-13 note, the backlog. | — |
| P2 | The database: roles, queue tables and functions, `app.audit_head_seq`, the catalog and tenancy tests in `api-test`, and the TypeScript `enqueue` and queue names. | P1 |
| P3 | `humanagi_db` (Python): the tenant entry point, the job client, the loop runner, unit and contract tests. | P2 |
| P4 | The worker: image, supervisor, child runner, loops, test queues, storage client, compose services, the worker's storage key, isolation probes. Also the Python database tests and their CI step. | P3, and a passing P1 check (or the author's recorded fallback) |
| P5 | The stack tests (`pnpm test:worker`), their CI step, and the done check. | P4 |

If the P1 check fails, P4 waits until the author records the fallback in the P1 PR. P2 and P3 don't depend on it.

### Target Files to Create/Modify

#### Phase P1: the RustFS check and the documents

##### 1. `deploy/compose/scripts/probe-rustfs-policy.sh` (Create in P1; delete in P4)

*   **Type / scope:** a throwaway check script, run after `pnpm dev`, when the bucket exists.
*   **Proposed changes:** it uses RustFS's CLI `rc` (pinned by digest; `minio/mc` is no longer published, Build notes P1) on the `internal` network, with the dev CA named by `SSL_CERT_FILE`. The script:
    1.  sets an alias with the root keys from `.env`, never echoed;
    2.  creates a test user and a policy allowing `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `arn:aws:s3:::humanagi/t/*/sites/*/maps/*`;
    3.  as that user, runs put, get and delete under `t/x/sites/y/maps/`, then the same three under `t/x/robots/` and `t/x/staging/`;
    4.  prints PASS when the first three succeed and the other six return AccessDenied, and FAIL with the first difference otherwise;
    5.  deletes the test user and policy.

    The output goes in the P1 PR. On FAIL, the author records a fallback there before P4: RustFS's `rc` CLI, the root keys, or waiting.

##### 2. `docs/adr/0050-job-queue-in-postgresql.md` (Create)

*   **Type / scope:** an ADR (template `docs/adr/template.md`). Decision log D-10. It supersedes ADR-0010 and amends ADR-0046.
*   **Proposed changes:** the decision records:
    *   the two tables, and why they are split (Technical Plan §4);
    *   the functions (§5), the lifecycle (§6), and the constants (4 attempts; 30, 60 and 120 s ±20 %, capped at 10 min; a 300 s lease; a 24 h default deadline);
    *   release on a graceful stop;
    *   completed jobs deleted after 7 days, dead jobs kept;
    *   unique keys that apply only while a job is unfinished. Keys hold IDs only, never personal data or secrets;
    *   loops instead of scheduled jobs, and the lock keys `humanagi.jobs.cleanup`, `humanagi.jobs.stats` and `humanagi.maps.imports-sweep`;
    *   the handler duties (§9), including that payload changes are additive;
    *   the options considered: Alternatives A–E, G–O, W and Y of this design, condensed.

    **When to revisit:**
    *   job throughput loads PostgreSQL visibly;
    *   a consumer in another language appears;
    *   priorities, cron schedules or job dependencies are needed, which is when Procrastinate is worth weighing again.

##### 3. `docs/adr/0051-worker-database-access.md` (Create)

*   **Type / scope:** an ADR. Decision log "—"; it amends ADR-0037 and ADR-0044, as ADR-0040 did.
*   **Proposed changes:** it records:
    *   the two roles and their grants (§3);
    *   the Python entry point and its six settings;
    *   autocommit pools and one statement per call;
    *   the audit check through `app.audit_head_seq`, and that Python doesn't check the shape of `details`;
    *   the request ID of a job transaction (the correlation ID, 1–128 characters);
    *   the `app.job_slots` relaxation of rule 8 and T2, its four limits, and how the catalog test enforces them;
    *   that `app.zz_test_job_results` exists only in test runs;
    *   the shared package `packages/db/python`, a change to CLAUDE.md §4;
    *   the worker's storage key, with the boundary that only the install step uses RustFS's admin API (rule 10);
    *   the options considered: Alternatives F, P, Q, R and X.

##### 4. `docs/adr/0010-job-queue-pg-boss.md` (Modify)

*   **Proposed changes:** Status becomes "Superseded by ADR-0050". A dated note at the end points to ADR-0050. The rest stays as written (supersede, never rewrite).

##### 5. `docs/adr/0046-ready-for-analysis-rows.md` (Modify)

*   **Proposed changes:** "Amended by: ADR-0050" in the header, and a dated section. "The relay (F-20)" becomes a loop on ADR-0050's runtime. "Jobs are keyed `(capture_id, analyser)`" becomes: "one job per analyser, unique while unfinished; the results table makes sure the work is done once; `relayed_at` stops a second relay".

##### 6. `docs/adr/0037-database-roles-and-tenant-context.md` and `docs/adr/0044-shared-database-package.md` (Modify)

*   **Proposed changes:**
    *   both get an "Amended by: ADR-0051" header line and a dated note, in the format of their existing notes;
    *   ADR-0037's "Python workers from F-20" becomes "F-20a";
    *   ADR-0044 notes that `@humanagi/db` exports `enqueue`, and that `packages/db/python` is its Python twin.

##### 7. `docs/adr/0024-route-planner-and-on-robot-replanning.md` (Modify)

*   **Proposed changes:** a dated note. "on its own high-priority pg-boss queue" now reads "on its own high-priority queue (ADR-0050); the priority lane arrives with F-16". The original sentence is kept.

##### 8. `docs/adr/README.md` (Modify)

*   **Proposed changes:**
    *   a row for ADR-0050: Accepted, with D-10 in the decision column, so the drift check still finds D-10;
    *   a row for ADR-0051;
    *   the ADR-0010 row marked "Superseded by ADR-0050".

##### 9. `CLAUDE.md` (Modify)

*   **Proposed changes:**
    *   **Reference material, ADR list:** "ADR-0050 and ADR-0051 in F-20a", with what they refine.
    *   **§3, the `postgres` row:** "pg-boss job queue" becomes "job queue tables (ADR-0050)".
    *   **§4:** `packages/db/` gains "and `python/`, its Python twin (ADR-0051)".
    *   **§10, the planning engine:** "own high-priority pg-boss queue" becomes "own high-priority queue (ADR-0050)" (RV8).
    *   **§12, Jobs:**
        *   "(pg-boss)" becomes "(our job tables, ADR-0050)";
        *   "3 retries with exponential backoff" stays;
        *   "dead-letter queue shown to admins" becomes "dead jobs, kept and shown to admins (F-20)".
    *   **§15, the sentence on analysis jobs:** "Analysis jobs live in pg-boss tables" becomes "Analysis jobs live in the job tables (ADR-0050)".
    *   **§17, D-10:** "Job queue in PostgreSQL tables of our own (ADR-0050); 3 retries with backoff; dead jobs kept".

##### 10. `docs/architecture/architecture-design.md` (Modify)

*   **Proposed changes:** the same edits in the matching places:
    *   the container table (the `postgres` row);
    *   NFR-17 ("pg-boss jobs" becomes "jobs in PostgreSQL");
    *   Job processing;
    *   the data-model sentence;
    *   the tech-stack row "Job queue and live events";
    *   the D-10 line.

    **The claude.ai original gets the same edits.** That is a manual step, listed in the PR.

##### 11. `docs/architecture/humanagi-fleet-architecture.drawio` and `.png` (Modify)

*   **Proposed changes:** the `postgres` box's "pg-boss" label becomes "job queue". The PNG is exported again.

##### 12. `docs/backlog.md` (Modify)

*   **Proposed changes:**
    *   **F-20a (line 242 onwards):**
        *   pg-boss becomes "our own job tables (ADR-0050)";
        *   "internal TLS (ADR-0030) on its ports" becomes "TLS 1.3 on its outbound connections (it listens on no port)";
        *   add the worker's storage key, the shared Python package, the stats line, and `pnpm test:worker` as the done check;
        *   the status becomes `approved` when the design is approved.
    *   **F-20 (lines 338, 341, 348):**
        *   add the dead-job view, `worker-gpu`, queue-depth alerts and console counters (F-21 gets the Worker API's tenant-scoped claim);
        *   the relay becomes a loop;
        *   "jobs keyed `(capture_id, analyser)`" changes as in ADR-0046's note;
        *   delete "install pg-boss" and "move `withJobTenant`".
    *   **F-12's stub note (line 227):** the pg-boss mention.
    *   **F-13:** "Depends on: … F-20a (from P4)" stays. F-13's P4 needs now point at this design.
    *   **F-16:** "a priority lane for planning (F-20a, RV8)".

##### 13. `docs/designs/F-13-map-upload.md` (Modify)

*   **Proposed changes:**
    *   a dated "Note from F-20a (2026-12-22)" under the header, with the seven points of Technical Plan §13;
    *   in-place amendments, each marked "(F-20a note)":
        *   the §7 grant sentence;
        *   the `map.imports.expire` row in the job table;
        *   §13's stats sentence;
        *   F-13's P4 file list (the `expire.py` item becomes the `maps.imports_sweep` loop; add the `job_id` and `cleanup_pending` columns, `expireInSeconds: 1800`, and the map-table grants for the invoker `app.map_import_commit`).

##### 14. `docs/designs/F-03-tenancy-rls.md`, `docs/designs/F-05-audit-log.md`, `docs/designs/F-12-upload-integrity.md` (Modify)

*   **Proposed changes:** each gets a one-line dated "Note from F-20a": pg-boss was replaced by ADR-0050's tables, and `withJobTenant` was removed (F-03, F-05 and F-12 mention it). Their historical text stays.

##### 15. `docs/designs/README.md`, `docs/designs/F-20a-worker-runtime.md`, `docs/designs/RFC-F-20a-worker-runtime.md` (Modify)

*   **Proposed changes:**
    *   **The index:** the F-20a row's status; the pg-boss mention in the F-13 row (line 35).
    *   **This design:** as approved.
    *   **The RFC:** unchanged, except a note that RV3 and RV5 amend brief #13 and brief #10.

##### 16. `eslint.config.js` (Modify)

*   **Proposed changes:**
    *   delete the comment "pg-boss (F-12) stays allowed";
    *   add `"**/.venv/**"` to the ignores, as `stylelint.config.mjs` has it.

#### Phase P2: the database, and the TypeScript `enqueue`

##### 17. `db/migrations/<timestamp>_worker_roles.sql` (Create)

*   **Type / scope:** a forward-only dbmate migration, in the shape of `20261223100000_ingest_roles.sql`.
*   **Proposed changes:**
    *   **Roles.** Create `humanagi_worker` and `humanagi_worker_rw` as NOLOGIN, NOSUPERUSER, NOBYPASSRLS, NOCREATEROLE and NOCREATEDB, without failing if they already exist.
    *   **Membership.** `GRANT humanagi_worker_rw TO humanagi_worker WITH INHERIT FALSE, SET TRUE`.
    *   **Role settings.** `ALTER ROLE humanagi_worker SET search_path = app, public`, `statement_timeout = '30s'` and `idle_in_transaction_session_timeout = '60s'`.
    *   **Grants**, inside `SET LOCAL ROLE humanagi_owner; … RESET ROLE;`:
        *   `USAGE` on schema `app` for both roles;
        *   `EXECUTE` on `app.current_tenant()` for `humanagi_worker_rw`;
        *   `GRANT EXECUTE ON FUNCTION app.audit_append(text, text, bigint, text, uuid, text, jsonb) TO humanagi_worker_rw; -- audit-reviewed: F-20a, a job's audit rows are written as the system (ADR-0051)`.

##### 18. `db/migrations/<timestamp>_job_queue.sql` (Create)

*   **Type / scope:** a dbmate migration. Its objects are created inside `SET LOCAL ROLE humanagi_owner; … RESET ROLE;`.
*   **Proposed changes:**
    *   **Tables.** First `app.job_slots`, then `app.jobs` (Technical Plan §4), with:
        *   their constraints and indexes;
        *   on the slots, `WITH (fillfactor = 80, autovacuum_vacuum_scale_factor = 0.05)`;
        *   on `app.jobs`: RLS enabled and forced, and a `tenant_isolation` policy for `humanagi_tenant_rw`, `humanagi_owner` and `humanagi_worker_rw`;
        *   no table grants.
    *   **Functions.** The twelve functions of §5. Each is `SECURITY DEFINER`, owned by `humanagi_owner`, with `SET search_path = pg_catalog, app, pg_temp` and schema-qualified names in its body, and `REVOKE ALL … FROM PUBLIC`. Grants:
        *   `job_claim`, `job_cleanup` and `job_stats` to `humanagi_worker`;
        *   `job_enqueue` and `job_state` to `humanagi_tenant_rw` and `humanagi_worker_rw`;
        *   `job_payload`, `job_extend`, `job_complete`, `job_fail`, `job_release` and `audit_head_seq` to `humanagi_worker_rw`;
        *   `job_retry_delay` to no role (it is `IMMUTABLE`, and `job_fail` adds the jitter).
    *   **Errors.** `stale_lease` and the tenant-context errors use `RAISE … USING HINT = 'humanagi:stale-lease'` and the existing `humanagi:tenant-context` hint.
    *   **Audit markers.** Every line that mentions `app.audit_*` or `app.audit_heads` carries `-- audit-reviewed: F-20a, the worker's audit check reads the chain head (ADR-0051)`. Names are never left unqualified to avoid the check.

##### 19. `tools/check-audit-migrations.sh` (no change)

*   **Proposed changes:** none. The markers in items 17 and 18 satisfy it. `pnpm check:audit-migrations` runs on this PR.

##### 20. `packages/shared/src/jobs/queues.ts`, `queues.json` and `queues.test.ts` (Create), and `packages/shared/package.json` (Modify)

*   **Type / scope:** the closed list of queue names.
*   **Proposed changes:**
    *   `queues.ts` exports `QUEUE_NAMES = ["test.echo", "test.fail", "test.slow", "test.spin"] as const` and `type QueueName = (typeof QUEUE_NAMES)[number]`. F-13's P4 adds `map.import` and `map.grid`.
    *   `queues.json` is generated from it by the script `gen:queues` (in `packages/shared/package.json`).
    *   `queues.test.ts` fails if the committed JSON differs.
    *   `package.json` gains the subpath export `"./jobs": "./src/jobs/queues.ts"`.
    *   `index.ts` is unchanged.

##### 21. `packages/db/src/jobs.ts` and `packages/db/src/jobs.test.ts` (Create)

*   **Type / scope:** a TypeScript module and its unit test.
*   **Proposed changes:**
    *   `enqueue(q: Query, queue: QueueName, data: Record<string, unknown>, options?: { uniqueKey?: string; expireInSeconds?: number }): Promise<string | null>`. It sends `SELECT app.job_enqueue($1, $2::jsonb, $3::jsonb) AS id`.
    *   `QueueName` is imported from `@humanagi/shared/jobs`.
    *   It checks values before the call and raises `RangeError` when:
        *   `expireInSeconds` is outside 60–604,800;
        *   `uniqueKey` is not 1–200 characters;
        *   `data` serialises to more than 64 KiB.
    *   The unit test uses a fake `Query` and checks the statement, the parameters and the range errors.

##### 22. `packages/db/src/index.ts`, `packages/db/src/errors.ts`, `packages/db/src/errors.test.ts`, `packages/db/package.json` (Modify)

*   **Proposed changes:**
    *   export `enqueue` and `isStaleLeaseError`;
    *   `isStaleLeaseError(err)` recognises SQLSTATE `P0001` with the hint `humanagi:stale-lease`, with a test;
    *   `@humanagi/db` depends on `@humanagi/shared` (`workspace:*`) if it doesn't already.

##### 23. `packages/db/src/audit/actions.json`, `packages/db/src/audit/actions.test.ts` (Create), and `packages/db/package.json` (Modify)

*   **Proposed changes:**
    *   `actions.ts` stays exactly as it is.
    *   `actions.json` is generated from `AUDIT_ACTIONS` by the script `gen:actions`. It holds `{action: {targetKind, stages}}` only.
    *   `actions.test.ts` fails if the committed file differs from what `AUDIT_ACTIONS` would generate.
    *   Python reads it only in its contract test (item 34).

##### 24. `services/api/src/db/jobs.ts` (Delete), and `services/api/test/db/jobs.int.test.ts` (Rewrite)

*   **Proposed changes:**
    *   **Delete** the pg-boss-era `withJobTenant`.
    *   **Rewrite** `jobs.int.test.ts` as the database tests of the queue.
        *   **Roles.** The producer side uses `createDb(dbConfig("humanagi_api"))`. The consumer side uses `createCoreDb(dbConfig("humanagi_worker"), { tenantRole: "humanagi_worker_rw", applicationName: "jobs-test" })`, so it sends the same prelude as production.
        *   **Seed data.** `seedTwoTenants`.
        *   **Queue names.** Every job uses queue names no handler registers (`dbtest.a`, `dbtest.b`), so the live worker on the dev stack never claims them.
    *   **Cases:**
        *   enqueue and rollback leave nothing (Goal 3);
        *   enqueue without a tenant fails with `humanagi:tenant-context`;
        *   enqueue with a 100-character request ID containing `_` and `:` succeeds;
        *   claim returns tenant A's job without a payload, with `lease_until`, oldest first across tenants;
        *   `job_payload` in tenant B's context raises;
        *   CUJ 4: a stale token's `job_complete` raises, and its result transaction rolls back, including rows written before the call;
        *   `job_fail` sets delays within 24–36, 48–72 and 96–144 s, then `dead` with `failed` after 4 attempts;
        *   a permanent failure is `dead` after 1 attempt;
        *   `job_release` refunds the attempt;
        *   a lapsed lease with attempts left is claimable again;
        *   cleanup:
            *   with no attempts left, it makes the job `dead` with `lease_lapsed`;
            *   when `expires_at` is past, the job is never claimed and cleanup makes it `dead` with `expired`. The returned JSON lists both cases.
            *   these cases set each slot's clocks just before calling `app.job_cleanup()` directly, and check their own slots by ID;
            *   it deletes completed slots older than 7 days along with their payload rows, and never deletes dead ones;
        *   uniqueness, as in CUJ 7;
        *   CUJ 8: session 1 holds `pg_advisory_xact_lock(hashtextextended('humanagi.jobs.cleanup', 0))` in an open transaction, and session 2's `app.job_cleanup()` returns `{"skipped": true}`;
        *   `job_stats` counts by state;
        *   `job_state` sees only its own tenant;
        *   `audit_head_seq` rises after an `audit_append`, including one made inside an `EXCEPTION` block;
        *   tenancy:
            *   as `humanagi_api`, a direct `SELECT` on `job_slots` or `jobs` returns 42501;
            *   as `humanagi_worker_rw` with no tenant, `jobs` raises P0001 with hint `humanagi:tenant-context`;
            *   under tenant A, B's `jobs` rows are invisible;
            *   `job_slots` returns 42501 for every runtime role.

##### 25. `services/api/test/db/support/connections.ts`, `fixtures/synthetic/tenants.ts`, `fail-closed.int.test.ts` (Modify)

*   **Proposed changes:**
    *   **`connections.ts`:**
        *   `tenantTables()` excludes a named `JOB_TABLES = ["job_slots", "jobs"]`, the same way `AUDIT_TABLES` is excluded, and also tables whose names start with `zz_test_`;
        *   `connect("humanagi_worker")` reads `WORKER_DB_PASSWORD`.
    *   **`tenants.ts`:** add `seedJobs(superuser, seed)`, which queues one `dbtest.seed` job per tenant through `app.job_enqueue` in each tenant's context. `seedAll` and the cross-tenant setup call it. `resetTenantTables` needs no change, because it already truncates every `app` table.
    *   **`fail-closed.int.test.ts`:** the `withJobTenant` case becomes "`app.job_payload` and `app.job_enqueue` are refused without a tenant".

##### 26. `services/api/test/db/catalog.int.test.ts` (Modify)

*   **Proposed changes:**
    1.  **Roles.** The expected roles gain `humanagi_worker` (may log in) and `humanagi_worker_rw` (may not).
    2.  **Memberships.** `humanagi_worker` is a member of `humanagi_worker_rw` with INHERIT FALSE and SET TRUE. Neither role is a member of `humanagi_tenant_rw`, `humanagi_robot_link_rw` or `humanagi_ingest_rw`.
    3.  **Logins.** `humanagi_worker` joins the list of logins that hold nothing on tenant tables (line 130).
    4.  **Table rights.** A rule that `humanagi_worker_rw` holds no table rights in F-20a. F-13's P4 changes it to F-13's map tables.
    5.  **Session limits.** `humanagi_worker` joins the `it.each` of statement and idle limits (30 s and 60 s).
    6.  **Audit functions.** In the audit-function grant map, `audit_append` gains the grantee `humanagi_worker_rw`, and `audit_head_seq: definer(["humanagi_worker_rw"])` is added.
    7.  **The relaxation.** `TENANT_TABLES` excludes `job_slots` by name, and tables named `zz_test_*`. A relaxation test checks that `job_slots`:
        *   has no grants except its owner's;
        *   is read only by definer functions owned by `humanagi_owner`;
        *   is reached by `job_claim`, `job_cleanup` and `job_stats`, none of which returns a payload or `last_error`.
    8.  **Per-function checks.** An F-20a block checks, for each function in §5: the owner, that it is a definer, `search_path = pg_catalog, app, pg_temp`, and its grants.
    9.  **Worker tables.** A `WORKER_TABLES` list (`jobs`) whose policies also name `humanagi_worker_rw`.

##### 27. `services/api/test/db/cross-tenant.int.test.ts` (no change)

*   **Proposed changes:** none. The job tables are excluded by item 25, and their own tenancy cases are in item 24.

##### 28. `deploy/compose/postgres/provision-roles.sql`, `deploy/compose/.env.example`, `deploy/compose/docker-compose.yml` (`db-provision`, `api-test`) (Modify)

*   **Proposed changes:**
    *   **`provision-roles.sql`:**
        *   reads `WORKER_DB_PASSWORD` with the same missing and empty checks as the other passwords;
        *   runs `ALTER ROLE humanagi_worker WITH LOGIN PASSWORD :'worker_password'`;
        *   extends the closing `\echo`.
    *   **`.env.example`:** adds `WORKER_DB_PASSWORD=change-me` directly under a `# secret` line. The explanatory comment goes above the `# secret` line.
    *   **`docker-compose.yml`:** `db-provision` and `api-test` get `WORKER_DB_PASSWORD`.
    *   **`dev-secrets.sh`:** no change. It already generates every key marked `# secret`.

#### Phase P3: `humanagi_db` (Python)

##### 29. `packages/db/python/pyproject.toml`, `uv.lock`, `.python-version` (Create)

*   **Type / scope:** a Python 3.12 package, `humanagi-db`, built with `uv_build`.
*   **Proposed changes:**
    *   ruff and mypy settings copied from `workers/worker/pyproject.toml`;
    *   `[tool.pytest.ini_options] testpaths = ["tests"]`, so `uv run pytest` skips `tests_db`;
    *   dependencies `psycopg[binary]` and `psycopg-pool`, pinned;
    *   dev group: `pytest`, `ruff`, `mypy`.

##### 30. `packages/db/python/src/humanagi_db/__init__.py`, `py.typed` (Create)

*   **Proposed changes:** exports `QUEUE_NAMES` (a Python tuple, kept equal to `queues.json` by the contract test), `connect_pool`, `TenantDb`, `TenantContext`, `TenantQuery`, `JobClient`, `ClaimedJob`, `LoopRunner`, `StaleLease`, `TenantContextMissing`, `AuditMissing`, `AuditEntryInvalid` and `TransactionControlRefused`.

##### 31. `packages/db/python/src/humanagi_db/connection.py` (Create)

*   **Proposed changes:** `connect_pool(*, host, port, dbname, user, password, ca_file, size, application_name)` returns a `psycopg_pool.ConnectionPool`:
    *   with `kwargs={"autocommit": True, "sslmode": "verify-full", "sslrootcert": ca_file, "ssl_min_protocol_version": "TLSv1.3", "application_name": …}`;
    *   with `open=True`;
    *   with the password passed as a keyword, never inside a connection string that could be logged.

##### 32. `packages/db/python/src/humanagi_db/tenant.py` (Create)

*   **Proposed changes:**
    *   **Context.** `TenantContext(tenant_id: str, request_id: str)`, which checks for a UUID and 1–128 characters. The actor is always `system`.
    *   **The transaction.** `TenantDb(pool).tx(ctx, fn, *, audit_exempt=None, read_only=False)` follows Technical Plan §3, steps 1–7. `TX_PRELUDE`, `TX_CONTEXT` and `APPEND` are module constants, so the contract test can compare them.
    *   **`TenantQuery`.**
        *   `query(sql, params=())` always passes a tuple, refuses SQL whose `first_keyword` is transaction control, and refuses a `;` outside literals and comments.
        *   `audit(entry)`.
        *   `enqueue(queue, data, *, unique_key=None, expire_in_seconds=None)`, which maps the keywords to `uniqueKey` and `expireInSeconds` with the range checks of item 21.
        *   With `read_only=True`, the transaction raises before commit if it wrote anything.
    *   **Audit entries.** `check_entry` covers the action name and stage, the target kind, the target UUID, `details` up to 1,900 bytes, `reason` up to 500 characters, and the correlates rule. It doesn't check the shape of `details`.
    *   **Errors.** `AuditMissing`, `AuditEntryInvalid`, `TenantContextMissing` and `TransactionControlRefused`.

##### 33. `packages/db/python/src/humanagi_db/jobs.py` and `loops.py` (Create)

*   **Proposed changes:**
    *   **`jobs.py`.** `JobClient(pool)` with:
        *   `claim(queues) -> ClaimedJob | None`, on its own connection and short transaction;
        *   `payload(q, job)`;
        *   `complete(q, job)`, the first statement of a result transaction;
        *   `extend(job)`, `fail(job, error, permanent)` and `release(job)`, each in its own tenant transaction with `audit_exempt='job bookkeeping'`;
        *   `state(q, job_id)`;
        *   `cleanup() -> dict` and `stats() -> list[dict]`, outside any tenant.

        `StaleLease` is raised for the hint `humanagi:stale-lease`. `ClaimedJob` is a frozen dataclass with `job_id`, `tenant_id`, `queue`, `attempt`, `lease_token`, `lease_until` and `correlation_id`.
    *   **`loops.py`.** `Loop(name, interval_s, run, timeout_s)` and `LoopRunner(pool, loops)`. The runner runs each loop on its own thread, never overlaps ticks of the same loop, applies the timeout, and calls a log callback with the name, outcome, duration and summary.

##### 34. `packages/db/python/tests/test_contract.py` (Create)

*   **Type / scope:** pure unit tests, with no database.
*   **Proposed changes:** the test:
    *   reads `packages/db/src/core.ts`, changes `$n` to `%s`, normalises whitespace, and checks that `TX_CONTEXT`, `APPEND` and the prelude pattern match `humanagi_db`'s constants;
    *   ports the `firstKeyword` cases from `packages/db/src/core.test.ts` by parsing its `it.each` table;
    *   compares the `TRANSACTION_CONTROL` set in `audited-tx.ts` with Python's;
    *   checks that `QUEUE_NAMES` equals `packages/shared/src/jobs/queues.json`;
    *   checks that every action a registered handler declares with `Audited(...)` exists in `packages/db/src/audit/actions.json` (run from `workers/worker/tests/test_registry.py`, which imports both).

##### 35. `packages/db/python/tests/test_tenant.py`, `test_jobs.py`, `test_loops.py` (Create)

*   **Type / scope:** unit tests with a fake connection.
*   **Proposed changes:** they cover:
    *   context checks, including the 1–128 rule;
    *   the order of statements, including both `audit_head_seq` reads;
    *   refused transaction control, `"SELECT 1; COMMIT"` and `"SELECT 1; SET ROLE x"`;
    *   the audit check:
        *   a write with no audit row raises;
        *   an exemption passes;
        *   a sequence that rose passes;
        *   a read-only transaction that wrote raises;
    *   `extend`, `fail` and `release` each commit without an audit row;
    *   mapping errors to `StaleLease`;
    *   the range checks of `enqueue`;
    *   the loop runner: no overlap, the timeout, and the log callback.

##### 36. `.github/workflows/ci.yml` (Modify: the `python` job)

*   **Proposed changes:**
    *   the matrix key becomes `path: [workers/worker, workers/worker-gpu, workers/exporter, packages/db/python]`;
    *   `working-directory: ${{ matrix.path }}`;
    *   the steps stay (`uv sync --locked`, ruff, mypy, `uv run pytest`), and `testpaths` keeps `tests_db` out of them.

#### Phase P4: the worker

##### 37. `packages/db/python/tests_db/` (Create; written in P4, run by `worker-pytest`)

*   **Type / scope:** database tests in the stack.
*   **Proposed changes:**
    *   **Fail-closed.** As `humanagi_worker` with no tenant, reading `app.jobs` and calling `job_payload` are refused.
    *   **Cross-tenant.** A job claimed for tenant A and run through `TenantDb.tx` in A's context can't read B's rows.
    *   **Enqueue from Python.** A job added from Python is gone after a rollback.
    *   **Open transaction.** The transaction stays open after a refused `"SELECT 1; COMMIT"`.
    *   **Queue names.** The tests use the `dbtest.*` queues.
    *   **Fixtures.** Synthetic tenants seeded through `humanagi_platform`, in `tests_db/fixtures/synthetic/tenants.py`, with the synthetic header line.

##### 38. `workers/worker/pyproject.toml` and `uv.lock` (Modify)

*   **Proposed changes:**
    *   dependencies: `humanagi-db` as a uv path source (`{ path = "../../packages/db/python", editable = true }`), plus `minio` and `urllib3`, pinned;
    *   the description no longer says "skeleton".

##### 39. `workers/worker/Dockerfile` (Create)

*   **Type / scope:** a multi-stage image. The build context is the repository root.
*   **Proposed changes:**
    *   **`build`:**
        *   from `python:3.12-slim-bookworm`, pinned by digest, with `uv` copied from `ghcr.io/astral-sh/uv` at 0.13.x, pinned by digest;
        *   `WORKDIR /app`;
        *   copies `packages/db/python` to `/app/packages/db/python` and `workers/worker` to `/app/workers/worker`;
        *   sets `ENV UV_PROJECT_ENVIRONMENT=/app/.venv`;
        *   runs `uv sync --locked --no-dev --project workers/worker`.
    *   **`test`:** the `build` stage plus the dev group (`uv sync --locked --project workers/worker` and `--project packages/db/python`) and `packages/db/python/tests_db`. `CMD ["/app/.venv/bin/pytest", "/app/packages/db/python/tests_db"]`.
    *   **`runtime`:**
        *   the same slim base;
        *   copies `/app/.venv`, `/app/packages/db/python` and `/app/workers/worker` to the same paths, because uv installed both projects as editable;
        *   runs as user `worker` (UID 10002), with `ENV PATH=/app/.venv/bin:$PATH`;
        *   `ENTRYPOINT ["python", "-m", "humanagi_worker"]`.

        It needs no internet access at run time, because all packages are installed at build time. Its only network is `internal`.

##### 40. `workers/worker/src/humanagi_worker/__main__.py`, `supervisor.py` (Create)

*   **Proposed changes:** what the supervisor does (Technical Plan §2):
    *   **Startup.** Reads the configuration (item 41) and sets up logging, passing `LOG_LEVEL` to `create_logger`.
    *   **Slots.** Starts `WORKER_CONCURRENCY` slot threads. Each one:
        1.  claims a job through `JobClient`;
        2.  starts a child with `multiprocessing.get_context("spawn").Process(target=child.main, args=(job, pipe))`;
        3.  extends the lease every 100 s until the child sends "entering result" or exits;
        4.  on exit, follows §2's rules, calling `fail` with the child's reported error, or with "child exited with …";
        5.  logs each event.
    *   **Loops.** Starts the `LoopRunner` with the registry from `loops.py`.
    *   **Health.** Writes `/tmp/worker-heartbeat` each second, as long as some slot thread has claimed or extended within 15 s.
    *   **SIGTERM / SIGINT.** Stops claiming and waits up to `WORKER_STOP_GRACE_S`. Then it terminates every remaining child, waits 2 s, kills it if it is still alive, and calls `release` for its job. Finally it exits 0.

##### 41. `workers/worker/src/humanagi_worker/config.py` (Create)

*   **Proposed changes:** a frozen dataclass loaded from the environment, with every variable and default in Technical Plan §2.
    *   `S3_ENDPOINT` must start with `https://`. The client gets `host:port`.
    *   `WORKER_CONCURRENCY` must be 1–4.
    *   A missing secret fails startup, naming the variable but never its value.

##### 42. `workers/worker/src/humanagi_worker/child.py` (Create)

*   **Proposed changes:**
    *   **The child's entry point.** It:
        1.  opens its own pool of 1;
        2.  builds `JobContext(job, s3)` with `read_tx(fn)` and `result_tx(fn)` (§9);
        3.  reads the payload in `read_tx`;
        4.  looks up the handler and runs it;
        5.  checks that `result_tx` ran exactly once, or reports `PermanentFailure("no_result")`;
        6.  reports "completed" or the failure through the pipe;
        7.  exits 0.
    *   **`result_tx`.** It sends "entering result", opens the tenant transaction, calls `JobClient.complete`, runs `fn(q)`, applies the queue's `audit` declaration, and commits. A second call raises.

##### 43. `workers/worker/src/humanagi_worker/loops.py` (Create)

*   **Proposed changes:** the registry `LOOPS = [Loop("jobs.cleanup", 30, cleanup, 20), Loop("jobs.stats", 60, stats, 20)]`.
    *   `cleanup` logs one error-level `dead` line for each job in `expired` and `lease_lapsed`.
    *   `stats` logs one `queue_stats` line per returned row.

##### 44. `workers/worker/src/humanagi_worker/handlers/__init__.py`, `registry.py`, `testing.py` (Create)

*   **Proposed changes:**
    *   **`registry.py`:**
        *   `Handler(queue, run, audit)`;
        *   `Audited(action)` and `AuditNone(reason)`;
        *   `PermanentFailure(reason)`;
        *   `register()`, which refuses a queue missing from the queue list built into the package (`QUEUE_NAMES`, kept equal to `queues.json` by the contract test);
        *   the duties docstring (§9).
    *   **`testing.py`:** `test.echo`, `test.fail`, `test.slow` and `test.spin`, registered only when `WORKER_TEST_HOOKS=1`. All are `AuditNone("test queue")`.
    *   **`__init__.py`:** imports the handlers that apply.

##### 45. `workers/worker/src/humanagi_worker/storage.py` (Create)

*   **Proposed changes:** `ObjectStore`, built from the configuration.
    *   **Connection.** A `urllib3.PoolManager` with:
        *   an `ssl.SSLContext(PROTOCOL_TLS_CLIENT)` with `minimum_version = TLSv1_3`, the CA from `TLS_DIR/ca.pem` and `check_hostname = True`;
        *   `timeout=urllib3.Timeout(connect=5, read=60)`;
        *   `retries=urllib3.Retry(total=3, backoff_factor=0.5)`.

        It is passed to `Minio(host_port, access_key, secret_key, secure=True, region=S3_REGION, http_client=...)`.
    *   **Methods:** `get_stream(key)`, `put(key, stream, size, content_type)`, `copy(src, dst)`, `stat(key)` and `delete(key)`, all within `S3_BUCKET`.
    *   **Keys** must start with `t/` and hold no `..`.

##### 46. `workers/worker/src/humanagi_worker/health.py`, `tlsprobe.py`, `storageprobe.py` (Create)

*   **Proposed changes:**
    *   **`health.py`** exits 0 if `/tmp/worker-heartbeat` is younger than 15 s, otherwise 1.
    *   **`tlsprobe.py <host> <port>`** opens a TLS connection with the storage module's context. It exits 0 only on an `ssl.SSLError` whose reason is a protocol-version failure (`UNSUPPORTED_PROTOCOL` or `TLSV1_ALERT_PROTOCOL_VERSION`), 1 if the handshake succeeds, and 2 on any other error.
    *   **`storageprobe.py`** does, with the worker's own key:
        *   a put, a stat and a delete under `t/00000000-0000-0000-0000-000000000000/sites/00000000-0000-0000-0000-000000000000/maps/probe/`, which must all succeed;
        *   a put under `t/00000000-0000-0000-0000-000000000000/robots/probe`, which must fail with AccessDenied.

        It exits 0, 1 (the policy is wrong) or 2 (the probe is broken).

##### 47. `workers/worker/src/humanagi_worker/logging.py` and `tests/test_smoke.py` → `tests/test_logging.py` (Modify, Rename)

*   **Proposed changes:**
    *   `bind_job` takes a `ClaimedJob`, so the correlation ID comes from the claim, not the payload. The context keys gain `job_id`, `queue`, `attempt` and `loop`.
    *   `create_logger` takes the level.
    *   `test_smoke.py` is renamed to `test_logging.py` and keeps its 8 logging and redaction tests (rule 15). New tests cover the new keys, the `dead` and `queue_stats` formats, and that no payload field is ever logged.

##### 48. `workers/worker/tests/` (Create: `test_config.py`, `test_supervisor.py`, `test_child.py`, `test_loops.py`, `test_storage.py`, `test_registry.py`)

*   **Type / scope:** unit tests with fakes, run in the Python CI job.
*   **Proposed changes:** they cover:
    *   **Configuration:** defaults, the scheme check and the concurrency range.
    *   **Supervisor**, with a fake `JobClient` and fake children:
        *   extending stops after "entering result";
        *   on a stop, the supervisor kills the child and releases the job;
        *   a crash becomes `fail` with the exit code;
        *   a stale extend after a completed child is not an error;
        *   the health heartbeat.
    *   **Child:**
        *   the result transaction completes first;
        *   a second `result_tx` raises;
        *   `no_result`;
        *   `bad_payload`.
    *   **Loops:** the log lines.
    *   **Storage:**
        *   TLS 1.3 minimum and host-name checking;
        *   the scheme is stripped;
        *   the region is passed, so no location call is made (stubbed `http_client`);
        *   the timeouts;
        *   the key checks.
    *   **Registry:** an unknown queue is refused, and the test queues register only with the flag set.

##### 49. `deploy/compose/docker-compose.yml` (Modify: `worker`, `worker-pytest`, `objectstore-provision`)

*   **Proposed changes:**
    *   **`worker`:**
        *   build `workers/worker/Dockerfile`, target `runtime`; image `humanagi/worker:dev`; `restart: unless-stopped`;
        *   `depends_on`: postgres and objectstore healthy;
        *   environment: the variables in Technical Plan §2, including:
            *   `DB_USER: humanagi_worker` and `DB_PASSWORD: ${WORKER_DB_PASSWORD:?…}`;
            *   `S3_ENDPOINT: https://objectstore:9000`, `S3_ACCESS_KEY: ${RUSTFS_WORKER_ACCESS_KEY:?…}` and `S3_SECRET_KEY: ${RUSTFS_WORKER_SECRET_KEY:?…}`;
            *   optional `WORKER_CPUS` and `WORKER_MEM_LIMIT`, passed to `cpus` and `mem_limit` only when set;
        *   volume `./certs/worker:/etc/humanagi/tls:ro`;
        *   health check `["CMD", "python", "-m", "humanagi_worker.health"]`, interval 5 s, retries 20;
        *   `stop_grace_period: 40s`;
        *   `networks: [internal]`, and no `ports`.
    *   **`worker-pytest`:**
        *   tools profile, target `test`;
        *   the superuser, platform and worker passwords, as `api-test` has them, and the CA;
        *   `depends_on` postgres and worker healthy;
        *   `networks: [internal]`.
    *   **`objectstore-provision`:**
        *   tools profile;
        *   image `rustfs/rc@sha256:2efea3a709947d58b6d501aa62272dad09970de8225664875e7b3f733d558f43` (rc 0.1.40);
        *   runs `sh /provision/provision-worker-user.sh` with the root keys, the worker keys and `S3_BUCKET` from the environment;
        *   `depends_on` objectstore healthy;
        *   `./certs/objectstore-provision` mounted read-only, with `SSL_CERT_FILE` pointing at its `ca.pem`;
        *   `networks: [internal]`.

##### 50. `deploy/compose/objectstore/provision-worker-user.sh` and `worker-maps-policy.json` (Create)

*   **Proposed changes:**
    *   **The policy:**
        *   allows `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `arn:aws:s3:::${S3_BUCKET}/t/*/sites/*/maps/*`, and nothing else;
        *   the bucket name is substituted by the script.
    *   **The script** (`sh`, `set -eu`), in order:
        1.  the alias `root` comes from `RC_HOST_root`, built from the root keys in the environment and never echoed;
        2.  `rc bucket create root/${S3_BUCKET} --ignore-existing`;
        3.  `rc admin user add root "$RUSTFS_WORKER_ACCESS_KEY" --secret-from-env RUSTFS_WORKER_SECRET_KEY`, which also sets the secret of an existing user (P4 build note);
        4.  `rc admin policy create root humanagi-worker-maps <file>`, which replaces an existing one;
        5.  `rc admin policy attach root humanagi-worker-maps --user "$RUSTFS_WORKER_ACCESS_KEY"`; when the policy is already attached, `rc admin user info` confirms it.

        It prints only "worker user ready", or the step that failed. Running it again changes nothing.

##### 51. `deploy/compose/docker-compose.dev.yml` (Modify)

*   **Proposed changes:**
    *   **`worker`:**
        *   `WORKER_TEST_HOOKS: "1"`;
        *   read-only source mounts `../../workers/worker/src:/app/workers/worker/src:ro` and `../../packages/db/python/src:/app/packages/db/python/src:ro`. Edits take effect after `docker compose restart worker`, which a comment says.
    *   **`worker-pytest`:** the same source mounts, plus `tests_db`.

##### 52. `deploy/compose/.env.example` (Modify)

*   **Proposed changes:**
    *   `RUSTFS_WORKER_ACCESS_KEY=change-me` and `RUSTFS_WORKER_SECRET_KEY=change-me`, each directly under a `# secret` line;
    *   above them, a comment pointing at `objectstore-provision`, the customer-provided S3 note, and the optional `WORKER_CPUS` and `WORKER_MEM_LIMIT`.

##### 53. `deploy/compose/scripts/dev-certs.sh`, `dev.sh` and `wait-healthy.sh` (Modify)

*   **Proposed changes:**
    *   **`dev-certs.sh`:**
        *   the client-only loop gains `worker`, `worker-pytest`, `worker-test` and `objectstore-provision`;
        *   add `issue tls12-probe "DNS:tls12-probe"` for the isolation probe's throwaway server.
    *   **`dev.sh`:**
        *   it builds `worker`;
        *   after `db-provision` and before `up -d`, it runs `objectstore-provision`, which starts `objectstore` and creates the bucket if needed;
        *   the 120 s budget stays.
    *   **`wait-healthy.sh`:** `services` gains `worker`.

##### 54. `deploy/compose/scripts/check-isolation.sh` (Modify)

*   **Proposed changes** (Technical Plan §12):
    *   `worker=$(id_of worker)`;
    *   `worker` joins the no-route-out loop, with no Docker Desktop exception;
    *   `worker` joins the `config --format json` check for services that publish no ports;
    *   a separate `pg_stat_ssl` step for the login `humanagi_worker`;
    *   the TLS 1.2 probe:
        1.  `docker run -d --rm --network ${COMPOSE_PROJECT_NAME:-humanagi}_internal --network-alias tls12-probe -v certs/tls12-probe:/c:ro alpine/openssl@<digest> s_server -tls1_2 -accept 9443 -cert /c/cert.pem -key /c/key.pem`;
        2.  then `docker exec <worker> python -m humanagi_worker.tlsprobe tls12-probe 9443`;
        3.  exit 0 passes, 1 fails, and 2 counts as broken;
        4.  the server container is removed afterwards;
    *   the storage-key probe, `docker exec <worker> python -m humanagi_worker.storageprobe`, read the same way.

##### 55. `deploy/compose/scripts/probe-rustfs-policy.sh` (Delete)

*   **Proposed changes:** P1's check, now replaced by items 50 and 54.

##### 56. `.github/workflows/ci.yml` (Modify: the `compose-stack` job, P4)

*   **Proposed changes:**
    *   after "Database tenancy tests", a step "Worker database tests (F-20a)": `docker compose -f docker-compose.yml -f docker-compose.dev.yml build worker-pytest && docker compose … run --rm worker-pytest`;
    *   `timeout-minutes` rises to 30.

#### Phase P5: the stack tests, CI and the done check

##### 57. `services/api/Dockerfile` (Modify: new target `worker-test`)

*   **Proposed changes:** `FROM install AS worker-test`, like `ingest-test`: root, with the Docker CLI, so the tests can stop and start `worker`. `CMD ["pnpm", "--filter", "@humanagi/api", "run", "test:worker"]`.

##### 58. `services/api/vitest.worker.config.ts` (Create), `services/api/package.json` (Modify: script `test:worker`)

*   **Proposed changes:**
    *   modelled on `vitest.ingest.config.ts`, with:
        *   `include: ["test/worker/**/*.stack.test.ts"]`;
        *   `fileParallelism: false`;
        *   `testTimeout: 180_000`;
        *   `hookTimeout: 120_000`;
    *   `test:worker` runs `vitest run --config vitest.worker.config.ts`.

##### 59. `services/api/test/worker/worker.stack.test.ts` and `services/api/test/worker/support.ts` (Create)

*   **Type / scope:** Vitest stack tests against the running worker.
*   **Proposed changes:**
    *   **Setup (`beforeAll`).** As the superuser, it creates `app.zz_test_job_results (tenant_id uuid, job_id uuid, echoed jsonb, written_at timestamptz, PRIMARY KEY (tenant_id, job_id))`, with forced RLS, a `tenant_isolation` policy for `humanagi_worker_rw`, and `INSERT, SELECT` for `humanagi_worker_rw`. It uses `CREATE TABLE IF NOT EXISTS`, and is idempotent. It also seeds two synthetic tenants.
    *   **CUJs 1, 2, 3, 5, 6 and 7:**
        *   jobs are added with `@humanagi/db`'s `enqueue` in a `createDb(…humanagi_api…)` tenant transaction, which also writes an audit row (`withTestActions`);
        *   results are read from `app.zz_test_job_results` and `app.job_slots` as the superuser, polling until a deadline, not with fixed sleeps;
        *   **CUJ 2:** after each failure, it sets `run_after = now()` on the slot;
        *   **CUJ 5:**
            1.  it stops and starts the worker with the existing `docker("stop" | "start", "worker")` helper in `test/link/support.ts`, during a 60 s `test.spin` job;
            2.  it checks that the slot is `queued` with attempts 0 within 35 s;
            3.  after the restart, it sees the job complete with attempts 1;
        *   **CUJ 6:** it stops the worker, enqueues, sets `expires_at` in the past, starts the worker, and waits for the cleanup tick.
    *   **Goal 8.** It reads the worker's log through the Docker socket and parses one `queue_stats` line, and CUJ 1's `claimed` and `completed` lines.

##### 60. `deploy/compose/docker-compose.yml` (Modify: `worker-test`) and `package.json` (Modify: script `test:worker`)

*   **Proposed changes:**
    *   **`worker-test`:**
        *   tools profile, target `worker-test`;
        *   the passwords and `COMPOSE_PROJECT`;
        *   the Docker socket and `./certs/worker-test`;
        *   `depends_on` postgres and worker healthy;
        *   `networks: [internal]`.
    *   **The root script `test:worker`:** builds and runs `worker-pytest`, then `worker-test`, in the same style as `test:ingest`.

##### 61. `.github/workflows/ci.yml` (Modify: the `compose-stack` job, P5)

*   **Proposed changes:** after the P4 step, a step "Worker stack tests (F-20a)" runs `docker compose … build worker-test && docker compose … run --rm worker-test` directly, as the database-test step does.

##### 62. `tools/check-workspace-tests.mjs` (no change)

*   **Proposed changes:** none. It reads only `package.json` files, so it doesn't see `packages/db/python`.

### Verification Plan

*   **Build:**
    *   `pnpm install`;
    *   `docker compose … build worker worker-pytest worker-test api-test`;
    *   `uv sync --locked` in `packages/db/python` and `workers/worker`.
*   **Unit tests:**
    *   `pnpm test`, which includes `packages/db/src/jobs.test.ts`, `errors.test.ts` and `audit/actions.test.ts`, and `packages/shared/src/jobs/queues.test.ts`;
    *   `uv run pytest` in `packages/db/python` and `workers/worker`.
*   **Static analysis and linting:**
    *   `pnpm lint` and `pnpm typecheck`;
    *   `uv run ruff check`, `uv run ruff format --check` and `uv run mypy src`, in both Python projects;
    *   `pnpm check:docs`, `pnpm check:migrations`, `pnpm check:audit-migrations` and `pnpm check:live`.
*   **Database tests:** `pnpm test:db` (`jobs.int.test.ts`, the catalog, cross-tenant and fail-closed tests).
*   **Stack:**
    *   `pnpm dev`, healthy within 120 s, with `worker` in the list;
    *   `bash deploy/compose/scripts/check-isolation.sh`, including the worker's probes;
    *   `pnpm test:worker`, which runs `worker-pytest`, then CUJs 1–3, 5–7 and Goal 8's log test. **The done check is `pnpm test:worker` exiting 0.**
*   **Coverage:** every function in Technical Plan §5 has at least one database test, and every state change in §6 has a test that reaches it (items 24 and 59). The PR lists them, instead of a percentage.
*   **Manual:**
    *   P1's RustFS check output, pasted into the P1 PR;
    *   the claude.ai architecture original updated (item 10), confirmed in the PR;
    *   one look at the worker's logs during `pnpm test:worker`: `claimed`, `completed`, `retry_scheduled`, `released`, `dead` and `queue_stats` lines, with no payload in any line.

## Build notes

### P1 (2026-12-22)

*   **RustFS accepts a key limited to map files (the Open Question): PASS.** `deploy/compose/scripts/probe-rustfs-policy.sh`, run against the dev stack (RustFS 1.0.7), created a user with the maps-only policy. As that user, put, get and delete succeeded under `t/…/sites/…/maps/`, and all six calls under `robots/` and `staging/` returned AccessDenied. The existing objects there were untouched. The probe user and its policy were removed afterwards. Goal 9 goes ahead as designed.
*   **`rc` instead of `mc` (RV7's fallback).**
    *   The MinIO client image is no longer published: Docker Hub refuses `minio/mc`, and `quay.io/minio/mc` needs a login. The check and P4's `objectstore-provision` therefore use RustFS's own CLI, `rc` 0.1.40 (`rustfs/rc@sha256:2efea3a7…`), the fallback RV7 named.
    *   How the keys travel:
        *   the root keys reach `rc` as `RC_HOST_<alias>` in its environment, passed through a file descriptor from the object store container's own environment, so they never appear on a command line, in output or in a file;
        *   a new user's secret goes through `--secret-from-env`;
        *   the dev CA is named by `SSL_CERT_FILE`.
    *   §10 and items 1, 49 and 50 are updated to `rc`.
*   **The Worker API is F-21, not F-20.** The backlog has a separate item, F-21 (External Worker API). The Non-Goals, §13, item 12, ADR-0050 and ADR-0051 now give F-21 the Worker API and its tenant-scoped claim.
*   **The architecture diagram's PNG is not exported yet.** The `.drawio` source now reads "job queue" in place of "pg-boss". Exporting the PNG needs draw.io, which this environment doesn't have. It is a manual step, together with updating the claude.ai original of the architecture document.
*   **ADR-0024 and ADR-0037 got dated notes,** and their accepted text was left as written, except "F-20" → "F-20a" in ADR-0037, which names the item that now does the work.

### P2 (2026-12-22)

*   **The functions' result columns carry the `out_` prefix**, as every other definer function here does (`out_job_id`, `out_tenant_id`, `out_queue`, `out_attempt`, `out_lease_token`, `out_lease_until`, `out_correlation_id`; `app.job_state` and `app.job_stats` likewise). Technical Plan §5 lists them without it. Python's `JobClient` (P3) maps them to `ClaimedJob`'s fields.
*   **`app.job_enqueue` checks its options more strictly than §5 says:**
    *   an unknown key is refused (`22023`), so a misspelt option can't be silently ignored;
    *   `expireInSeconds` must be a whole number;
    *   `uniqueKey` must be a string.

    The TypeScript `enqueue` checks the same ranges before calling it.
*   **No `seedJobs` fixture (item 25).** The job tables are left out of the generic tenancy loops (`JOB_TABLES` in `connections.ts`, and `zz_test_*` tables), so the loops need no job rows. The tenancy cases of item 24 are in `jobs.int.test.ts`. `cross-tenant.int.test.ts` is unchanged (item 27).
*   **The worker's bookkeeping exemption in tests** is a fixture constant, `JOB_BOOKKEEPING`, beside `SEED`. ESLint forbids `auditExempt` in test files outside the fixtures.
*   **Generated JSON.** `queues.json` and `actions.json` are refreshed with `pnpm --filter @humanagi/shared gen:queues` and `pnpm --filter @humanagi/db gen:actions`. These are test runs with `UPDATE_GENERATED=1`, the same pattern as `openapi:update`. Both files are in `.prettierignore`, because their bytes are compared exactly.
*   **The test that `audit_head_seq` rises inside a subtransaction** is in `jobs.int.test.ts`. It calls `app.audit_append` from a PL/pgSQL `BEGIN … EXCEPTION` block, as `humanagi_worker_rw` with the system actor.
*   **Checked by hand on the dev stack** before the tests existed: cleanup, run as `humanagi_worker` with no tenant set, deletes a completed slot, and the cascade deletes its payload row in `app.jobs` (forced RLS doesn't block referential actions).
*   **`greatest` and `least`** are SQL constructs, not `pg_catalog` functions, so they are written without the schema prefix.

### P3 (2026-12-22)

*   **psycopg and the extended protocol.** An empty parameter tuple does not make psycopg use the extended protocol: a statement without parameters goes over the simple protocol, which runs several statements in one call. `run_statement` prepares such statements (`prepare=True`), and PostgreSQL refuses to prepare more than one command. The `;` check in `query` stays the first guard. §3 and ADR-0051 carry a note.
*   **Audit actions in Python.** Python has no copy of the action list. `TenantDb.tx` takes `actions`, a mapping of action name to `ActionSpec(target_kind, stages)`, and `q.audit` refuses any action not in it. In P4 the registry's `Audited(...)` supplies the spec, and `test_registry.py` checks it against `actions.json`. Stages and outcome stages are compared with `actions.ts` by the contract test.
*   **More modules than item 30 lists.** `audit.py` (`AuditEntry`, `ActionSpec`, `check_entry`), `errors.py` and `queues.py` sit beside `connection.py`, `tenant.py`, `jobs.py` and `loops.py`. The package also exports `ReadOnlyViolated`, `AuditWriteFailed`, `CommitOutcomeUnknown`, `JobState`, `JOB_BOOKKEEPING`, `job_cleanup`, `job_stats`, `LoopTick` and `MAX_JOB_DATA_BYTES`.
*   **`QueueName` is a `Literal`,** and `QUEUE_NAMES` is read from it, as TypeScript's union is read from its list. `q.enqueue` does not refuse other names at run time, so P4's `tests_db` can use the `dbtest.*` queues; mypy refuses them in worker code.
*   **A read-only transaction** raises `ReadOnlyViolated`, both when it wrote and when it queues an audit row.
*   **The second `audit_head_seq` read** happens only when it decides something: the transaction wrote, queued no entry and is not exempt.
*   **Loops.** `Loop.run` receives a login connection. A tick past `timeout_s` has its query cancelled (`cancel_safe`) and is logged as `failed`. Missed intervals are skipped, not run in a burst. `app.job_stats` returns no rows when its lock is held, so a skipped stats tick logs as `ran` with no queue lines.
*   **Pinned:** psycopg 3.3.10 (binary) and psycopg-pool 3.3.4. Pool connections are checked at checkout (`ConnectionPool.check_connection`), so a connection lost while idle is replaced rather than handed to a job.
*   **Tests:** 112 unit tests with a fake connection; no database. The database tests are P4's `tests_db`.

### P4 (2026-12-22)

*   **Verified on the dev stack.**
    *   The worker starts healthy, and both loops tick.
    *   A `test.echo` job completed. A permanent `test.fail` became dead (`permanent`) with one error-level `dead` line.
    *   `docker stop` during a 60 s `test.spin` released the job after the 30 s grace, with the slot back in `queued` and its attempt refunded (CUJ 5).
    *   `check-isolation.sh` passes, with five new checks: no route out, TLS 1.3 to postgres, TLS 1.2 refused by the storage client, the storage key limited to maps, and no published ports.
    *   As a sanity check, `tlsprobe` against object storage, which offers TLS 1.3, returns 1, so the probe tells the cases apart.
    *   `worker-pytest` passes 16 tests, and `pnpm test:db` still passes 683.
*   **The storage user is named by its access key.** In RustFS, as in MinIO, a user's name is its access key, so the user is `RUSTFS_WORKER_ACCESS_KEY`, not `humanagi-worker`. rc 0.1.40 has no `user passwd`:
    *   `user add` on an existing user sets its secret;
    *   `policy create` replaces an existing policy;
    *   an attach that is refused because the policy is already attached is accepted after `user info` shows the policy.

    Running the step twice was checked. §10 and item 50 are updated.
*   **The harness table belongs to `humanagi_owner`.** The catalog test requires everything in `app` to belong to `humanagi_owner`. The first run of `tests_db` created `app.zz_test_job_results` as the superuser, and `pnpm test:db` then reported it. The harness now sets the owner after `CREATE TABLE IF NOT EXISTS`, and writes the policy as `tenant_id = (SELECT app.current_tenant())`. **P5's stack-test setup (item 59) must do the same.**
*   **Health counts progress, not only claims and extends.** Each slot thread records progress on every pass of its loop: a successful claim, or every 0.2 s while it supervises a child. Extends come only every 100 s, so counting them alone would mark a long job unhealthy, contrary to §2. A claim that raises (the database is down) does not count, so the worker turns unhealthy while it cannot claim. The heartbeat requires every slot to have progressed within 15 s.
*   **`retry_scheduled` has no `run_after`.** `app.job_fail` returns nothing (P2). The line carries `last_error` and `duration_ms`. The time can be read from `app.job_slots`.
*   **Supervisor details beyond §2:**
    *   a stale extend before "entering result" logs `lease_lost` and stops the child, with neither `fail` nor `release`, because the job is another worker's;
    *   an error raised after the result transaction committed is logged as `after_result_failed`, and the job stays completed;
    *   a child that exits 0 without a report counts as a crash.

    Further event lines: `started`, `stop_requested`, `stopped`, `claim_failed`, `extend_failed`, `fail_failed`, `release_failed`, `heartbeat_failed` and `loop_tick`.
*   **`Audited(action, target_kind, stages)`** carries the spec that `TenantDb.tx` needs (P3 note). `test_registry.py` checks it against `actions.json`.
*   **Compose:**
    *   `cpus` and `mem_limit` read `WORKER_CPUS` and `WORKER_MEM_LIMIT`, with a default of `0`, meaning no limit, because Compose can't leave a key out conditionally;
    *   `.env.example` adds `WORKER_CONCURRENCY`;
    *   `worker-pytest` depends on postgres only, because the database tests don't use the running worker.
*   **Image:**
    *   the runtime stage copies only the two `src` folders and the virtual environment;
    *   `UV_PYTHON_DOWNLOADS=never` keeps the image's own Python;
    *   Python caches are added to `.dockerignore`.
*   **`tests_db` gives each test its own queue** (`dbtest.p<hex>`), so a claim never sees another test's job. It also checks that PostgreSQL refuses two commands in a prepared statement, the second guard of P3.
*   **Tests:** 84 worker unit tests, including the 8 logging tests kept from `test_smoke.py`.

### P5 (2026-12-22)

*   **The done check passes.** `pnpm test:worker` exits 0 on the dev stack:
    *   `worker-pytest`: 16 passed;
    *   `worker-test`: 7 passed in 90 s, covering CUJs 1, 2, 3, 5, 6 and 7, a two-tenant echo, and Goal 8's `claimed`, `completed`, `dead` and `queue_stats` lines.
*   **The manual log look.** The worker's log during the run held `claimed` (13), `completed` (7), `retry_scheduled` (3), `released` (1), `dead` (3) and `queue_stats` (30) lines. None of them carried a payload field.
*   **The harness table belongs to `humanagi_owner`** in `test/worker/support.ts`, as in `tests_db` (P4 note). Its policy uses `(SELECT app.current_tenant())`.
*   **The producer's audit row.** `addJob` writes a test-only action, `test.job.queued`, through `withTestActions`. That makes `NODE_ENV=test` necessary in `worker-test`'s environment. This is how a feature's request transaction would audit its own change beside the job.
*   **CUJ 5 uses a 40 s spin, not 60 s.** It still outlasts the 30 s grace, and the run is 20 s shorter. The release is checked within 35 s of the stop.
*   **CUJ 6 also checks the stats line,** because the restart starts the stats loop at once, so Goal 8 needs no separate wait.
*   **`pnpm test:worker`** builds `worker-pytest` and `worker-test`, then runs them in that order, as item 60 says. CI runs them as two steps of the `compose-stack` job.

### Note from F-13 P4 (2026-12-23)

*   **`JobContext.complete_only()`.** A handler whose work is already done, such as a retry of an import that already committed, completes the job with a result transaction that runs only `app.job_complete`. It is exempt as job bookkeeping, as extend, fail and release are. Without it, an `Audited` queue's audit check would refuse the completion, because `app.job_complete` writes. It counts as the attempt's one result transaction (§9).
*   **The supervisor's storage client** now serves the first loop that deletes objects, `maps.imports_sweep` (§7).

--------------------------------------------------------------------------------

*Drafted with EGM*

### Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`. The status line said "Approved" for a built item; it now says Done.

### Drift report (2026-12-28)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `ac22266`. The text above is kept as approved.

- **Accepted: per-slot work (F-16, ADR-0058, ADR-0050's F-16 note).** The `Supervisor` takes one `SlotSpec` per slot (queues, job client, poll and jitter, an optional run limit, whether failures are permanent) in place of one queue list and a concurrency. `__main__` builds `WORKER_CONCURRENCY` general slots (every queue but `plan.route`) and `WORKER_PLAN_SLOTS` (1–2, default 1) plan slots: a 0.2 s poll, a 15 s run limit recorded as `run_limit` (with a `run_limit` event), every failure permanent. The health rule is unchanged, per slot. There is no `NOTIFY` wake-up: the priority lane this design left to F-16 is a poll.
- **Corrected: connections.** Plan slots claim on their own pool of 1 beside the pool of 2, plus one per running child: up to 6 connections at the defaults (2 general and 1 plan slot) and 9 at most (4 and 2), within ADR-0037's budget of 10 per service.
- **Accepted: more `job_slots` readers (ADR-0051's F-16 note).** `app.job_facts` (no grantee; the plan sweep's, tenant-checked), `app.job_queue_depth_tenant` (tenant-checked) and `app.job_queue_depth` (cross-tenant, a count, granted to `humanagi_tenant_rw` as a reviewed exception). The function count, the cross-tenant list and "every other function checks the current tenant" are wider now.
- **Corrected: settings, loops and lock keys.** The settings table also has `WORKER_PLAN_SLOTS` (F-16) and `MAP_SENSOR_HEIGHT_M` (F-13). The loops are now `jobs.cleanup`, `jobs.stats`, `maps.poi_links` (F-15b), `routes.plans_sweep` (F-16) and, with storage, `maps.imports_sweep`; ADR-0050 rule 9 lists their lock keys and `humanagi.routes.plan-request`.
- **Accepted: the queue list and `pnpm test:worker`.** The queues are extended by F-15a (`map.publish`, `map.backfill_keys`) and F-16 (`routes.tables`, `plan.route`), as this design intended. `pnpm test:worker` also runs F-16's `routes.stack.test.ts`; the helper `worker()` gained `kill`.
