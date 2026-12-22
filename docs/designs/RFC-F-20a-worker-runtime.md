# F-20a Worker runtime and job queue

* **Author:** Dragan Stankovski
* **Date:** 2026-12-22
* **Note (2026-12-22):** this brief is kept as written. The approved design, [`F-20a-worker-runtime.md`](F-20a-worker-runtime.md), amends two of its decisions in review. RV3 fixes the lease at 300 s and the attempts at 4, where decision 13 allowed them per job. RV5 makes the stats line report counts by state, where decision 10 asked for claimed, retried and dead counts. The design also names the RustFS admin client `rc` in place of `mc` (RV7's fallback), and assigns the Worker API to F-21.

## Overview

F-20a gives the platform a place to run background work, and a queue that feeds it. It is infrastructure only: it adds no analyser and no console page. Its first user is F-13 P4. F-13's map import and display-grid work must run in Python, with numpy, against the uploaded point cloud.

What F-20a adds:

* **A Python `worker` container.** It listens on no port. It only connects out:
  * to PostgreSQL, with TLS `verify-full`;
  * to object storage (RustFS, through the S3 API), with TLS 1.3.

  Its health check runs inside the container. The isolation probes prove that it publishes nothing and has no route outside.
* **A Python tenant entry point.** It follows ADR-0037: begin a transaction, switch to the tenant role, set the tenant and the other context settings for that transaction only, and fail closed. It comes with two database roles: `humanagi_worker`, which logs in, and `humanagi_worker_rw`, the tenant role.
* **Our own job queue table, not pg-boss.** Our dbmate migrations create it.
  * Each job is a tenant row under forced row-level security.
  * Producers add a job inside their own open transaction, so a job exists if and only if the data it refers to was committed.
  * The worker claims, completes and fails jobs only through database functions.
  * A job is retried 3 times with backoff, then becomes dead.
  * Each job carries its correlation ID and runs as the system, never as the person who queued it.
* **Timed loops in the worker.** They run queue upkeep and platform-wide sweeps, such as F-13's import sweep, outside the queue.
* **A grant pattern for `app.audit_append`.** Work done by a job is audited as the system.

**Done when:** a stack test shows two things.
* A job added inside an `api` transaction is completed by the Python worker, in the right tenant.
* A job forced to fail is retried 3 times and then lands in the dead state.

## Analysis

Seven review lenses read the concept. All seven agreed that replacing pg-boss with our own table is justified, for these reasons:
* pg-boss creates and migrates its own tables at runtime, which ADR-0037 and forward-only migrations forbid.
* Its upkeep runs only in a Node process, and our consumer is Python.
* Its table layout changed between major versions.
* Its `send()` doesn't use the caller's open transaction.
* Its tables have no `tenant_id` and no row-level security, a defect that ADR-0046 already lists.

With the schema, the consumer and the upkeep all ours, pg-boss would provide almost nothing.

The risk is not the choice to build rather than adopt a library. It lies in five places where the concept is still unclear.

### 1. Claiming across tenants under forced row-level security

Forced row-level security also binds the table owner (`humanagi_owner`). So a definer function can't scan all tenants' jobs in one statement. There are two ways around this, and the reviewers disagreed between them.

* **Split table.** A thin platform table, `app.job_slots`, holds each job's id, tenant, queue, state, timing columns, lease token and attempt count, but no payload. The payload stays in the tenant-owned `app.jobs`.
  * Only definer functions reach the slot table. It is recorded as an ADR-0037 T2 relaxation, like `app.robot_link_certificates()`.
  * This gives one fair, oldest-first claim across all tenants.
  * *It fails when* someone treats the slot table as harmless and widens it. It is a second copy of tenant identity, outside row-level security.
* **One table, round-robin over tenants.** A stored cursor walks the tenants one at a time, as `app.robot_link_due_commands` and `app.ingest_sweep_stale` already do. No relaxation is needed.
  * *It fails when* there are many tenants. An idle poll then costs one query per tenant, and tenants late in the walk wait longer. That makes risk R8 (an analysis backlog) worse.

Either way, the catalog test has to change. It expects exactly one `tenant_isolation` policy and an index led by `tenant_id`. Its rules must be extended on purpose, not worked around.

### 2. Committing the result and fencing the lease

The danger: the claim commits a lease, and the result is committed later in a separate transaction. A stalled worker can then commit after another worker has already reclaimed the job. The reviewers agreed on one pattern to prevent this:

* Each claim issues a new lease token.
* `app.job_complete(job_id, lease_token)` runs inside the same tenant transaction that writes the result. A stale token raises an error, and the result rolls back with it. Database effects therefore happen exactly once.
* Failing a job runs in its own transaction, because the work transaction has already rolled back.
* Long jobs extend their lease with a heartbeat (`app.job_extend`). F-13's grid can take 2 minutes.
* Object-storage keys are fixed per piece of work, never per attempt.
* Slow S3 reads and computation happen outside the tenant transaction, so the transaction isn't held open.

There is also a grant trap. The worker enters the tenant role with `SET LOCAL ROLE`, and the role is granted with `INHERIT FALSE`. Inside the tenant transaction, the login's rights on functions are therefore lost. Each function must be granted to the role that actually calls it.

### 3. Adding jobs from Python too, so do it in SQL

F-13's commit transaction in the worker queues `map.grid`, so a TypeScript-only `enqueue` isn't enough. And a TypeScript `enqueue` couldn't supply the tenant anyway, because its `Query` doesn't expose it.

The fix is one SQL function, `app.job_enqueue(queue, data, options)`:
* it takes the tenant from `app.current_tenant()` and the request ID from the transaction's settings;
* it raises an error if either is missing;
* it is granted to every role that produces jobs, so no role needs `INSERT` on the table.

The TypeScript and Python wrappers become one-liners.

### 4. Three clocks are used but not defined

F-13's "30-minute expiry" means a deadline for the whole job. In pg-boss, expiry was a time limit per attempt. The design needs three separate fields:

* **`lease_until`:** how long one attempt may run before the job can be claimed again.
* **`run_after`:** when a retry may start. The design gives the base delay, growth factor, cap and random spread (jitter) as numbers.
* **`expires_at`:** an absolute deadline. After it, the job is never claimed again and becomes dead with the reason `expired`.

The design must also answer:
* Does "3 retries" mean 3 attempts or 4?
* Does a lapsed lease use up an attempt?
* Does the deadline start when the job is added, or when it is first claimed? This matters when `api` adds jobs while the worker is down.

A graceful shutdown (SIGTERM) must not use up attempts. The worker stops claiming. It then finishes the job within the grace period, or releases it and gives the attempt back. It exits within 60 s (NFR-11). Without this, three upgrades in a row would kill a healthy job.

### 5. Unique job keys: forever, or only while a job is active

ADR-0046 wants each `(capture, analyser)` pair never to be queued twice. But deleting finished jobs also deletes their keys. And re-running an analysis, or reviving a dead job, needs a new job. There are three options:

* **Unique only while active.** The key is unique only among unfinished jobs (a partial unique index).
  * The guarantee that the work is done once lives in the result table: `UNIQUE(tenant, capture, analyser, analyser_version)`, written with upserts.
  * The relay's `relayed_at` already stops the same job being added twice.
* **Unique forever.** A plain `UNIQUE(tenant, queue, key)`, with conflicts ignored.
  * This matches ADR-0046 as written.
  * But nothing can be re-run without a new key.
* **Decide later.** F-13 doesn't need a key, so the choice could wait for F-20.

Whichever is chosen, `enqueue` must say whether it added the job or ignored a duplicate. For example, it returns the job ID, or null for a duplicate.

### Secondary points

* **Most upkeep can happen at claim time, not in loops.**
  * A failure sets `run_after` or, on the last attempt, the dead state directly.
  * A job whose lease has expired counts as claimable.
  * The deadline is checked at claim time.

  That leaves only two kinds of timed work: deleting old finished jobs, and the platform sweeps.
  * Where a loop must run only once at a time, the lock goes inside the database function (`pg_try_advisory_xact_lock`). A session lock held from Python would leak on pooled connections.
  * One reviewer argued that the lock isn't needed yet, since there is one worker per host (D-02) and the sweeps are idempotent.
  * One registry lists every loop: its name, interval, lock key and function.
* **Dead jobs need care until F-20 shows them.**
  * Dead is a state on the job's row, recording the attempt count and a cleaned-up `last_error`. It is not a separate queue.
  * Deleting old jobs never deletes dead ones.
  * Every job that becomes dead logs a line at error level.
  * The design must say what closes the domain state of a dead job, such as an import stuck in `verifying`: a hook per queue that runs when the job dies, or F-13's sweep alone.
* **Where the Python entry point lives.** `exporter` and `worker-gpu` will consume jobs later.
  * A copy inside `workers/worker/` repeats the duplication ADR-0044 rejected.
  * A shared Python package changes the repository layout in CLAUDE.md §4, which needs an ADR.
  * The entry point must set all six context settings that `packages/db/src/core.ts` sets, not only the tenant.
  * A contract test should check that Python and TypeScript issue the same SQL.
* **The audit check on writes.** F-13's `app.map_import_commit` writes its own audit row inside the database. A Python copy of TypeScript's "no write without an audit entry" check would therefore refuse every import commit. Still to decide:
  * the Python rule, including a named exemption for queue bookkeeping (the system actor is `actor_kind='system'`);
  * whether the transaction's request ID is the job ID or the correlation ID;
  * whether the tenant comes from the job's column or its payload. Today's `withJobTenant` (`services/api/src/db/jobs.ts`) reads the payload, so its future must be decided too.
* **TLS 1.3 to RustFS from Python.** RustFS also accepts TLS 1.2, so the client must refuse it itself.
  * botocore has no simple minimum-version setting. The options are a custom SSL context or `OPENSSL_CONF`.
  * A probe should show that a TLS 1.2 connection is refused.
  * Still to decide: which S3 keys the worker uses. Either the RustFS root keys, as `api` and `ingest` do, or a key limited to what the worker needs.
* **Connections.** ADR-0037 caps each process's pool within 100 connections in total. Proposed defaults: 2 concurrent jobs, a pool of 2, and a poll every 2 s when idle. Use processes rather than threads, because the numpy work is CPU-heavy.
* **What operators can see.** F-13 §13 relies on "F-20a's stats line", which this concept moved to F-20. Either F-20a keeps one structured log line per queue, or F-13 §13 changes. That line would hold claimed, completed, retried and dead counts, and the age of the oldest due job.
  * Every log line carries the job, queue, attempt, tenant and correlation ID.
  * The health check shows that the claim loop is alive (a heartbeat timestamp), not just that the process exists.
* **Waking the worker.** Route planning must take 5 s or less, so a slow poll may later be too slow.
  * A `NOTIFY` that carries IDs only, with polling still the source of truth, would need the live-events check (`tools/check_live_events.py`) to change.
  * A poll every 1–2 s may be enough for F-20a.
* **The future Worker API.** The core functions could be scoped to one tenant, for example `app.job_claim_in_tenant(queues[])`. The cross-tenant claimer would then only pick a tenant and call them. Later, external workers could claim through `api` under row-level security, using the lease token as their claim handle.
* **Things the concept assumed that don't exist yet.**
  * `app.map_imports_sweep` is an F-13 P4 deliverable. F-20a supplies only the loop that will call it.
  * Logins are not created in migrations. The worker's password needs: `provision-roles.sql`, the `db-provision` environment, `.env.example`, `dev-secrets.sh`, the catalog test's role lists, and its creation on existing installs during upgrade.
  * `workers/worker` has no Dockerfile and no dependencies.

### Ideal Final Result

* A job is one row whose state follows from its timestamps and attempt count. No background process has to tend it.
* Adding a job is one SQL call inside the producer's own tenant transaction, the same from TypeScript and Python.
* A claim is one fair statement that returns a lease token.
* Completing a job is a fenced call inside the transaction that writes the result.
* Dead jobs are never deleted silently.
* The only timed work is deleting old jobs and running the platform sweeps, each locked inside the database.
* The same functions serve the Python worker now and the Worker API later.
* The worker has no ports and no route out, and probes prove it.
* ADR-0010 is superseded cleanly, and every document, including the claude.ai original, says the same thing.

## Goals vs. Non-Goals

* **In-Scope Goals:**
  * The `worker` container, its compose service and its Dockerfile.
  * Connections out only: PostgreSQL with `verify-full`, and object storage with TLS 1.3 enforced by the client.
  * A health check inside the container, and the isolation probes for the worker.
  * The Python tenant entry point and the roles `humanagi_worker` and `humanagi_worker_rw`, with the worker's login password provisioned.
  * Our own job queue table and its definer functions: enqueue, claim, extend, complete, fail.
  * 3 retries with backoff, a deadline, the dead state, the correlation ID, and jobs that run as the system.
  * TypeScript and Python wrappers for enqueue.
  * The Python consumer and its handler contract, including a way to signal "permanent failure, don't retry".
  * Timed loops in the worker for queue upkeep and platform sweeps.
  * The grant pattern for `app.audit_append`.
  * The ADRs, with every pg-boss mention changed in the same PR.
  * A per-queue stats log line every minute.
  * The end-to-end stack test as the definition of done.
* **Out-of-Scope Non-Goals (to F-20 or later):**
  * The dead-letter view in the console.
  * The Worker API for external workers (`/v1/jobs` claim and result).
  * `worker-gpu` as a consumer.
  * Queue-depth alerts and job counters in the console (the stats log line is in scope).
  * The `analysis_ready` relay and the analysers.
  * F-13's jobs themselves (`map.import`, `map.grid`) and `app.map_imports_sweep`, which are F-13 P4.
  * Scheduled jobs stored in the queue.
  * A `NOTIFY` wake-up for the worker (polling only in F-20a).
  * MQTT or any other message broker.

## Alternatives Weighed

* **pg-boss, used directly or through a Node process beside the worker.** Rejected by author. Owning the schema, the consumer and the upkeep left almost nothing for pg-boss to provide. Its specific problems:
  * it creates and migrates its own tables at runtime, against ADR-0037 and forward-only migrations;
  * its upkeep runs only in Node;
  * its internal layout changes between major versions, and a Python consumer would depend on it;
  * `send()` doesn't use the caller's transaction;
  * its tables have no tenant column or row-level security.
* **Procrastinate (a Python queue built on PostgreSQL).** The strongest outside candidate, raised by the reviewers. Worth revisiting if our queue grows beyond about five functions. Not chosen, because:
  * it has no tenant column or row-level security;
  * its SQL would have to be copied into our migrations again at every upgrade;
  * it owns its connections;
  * adding jobs is Python-first.
* **graphile-worker and River.** Raised by the reviewers, but not yet compared with our own table in detail. graphile-worker runs on Node only; River is written in Go. The design should compare them briefly.
* **A platform-owned jobs table with no tenant column.** Rejected by author: jobs belong to tenants (rule 8). They are tenant rows under row-level security, reached through definer functions.
* **Scheduled or periodic jobs stored in the queue.** Rejected by author: platform-wide work has no tenant, so it runs as timed loops in the worker, each calling its own definer function.
* **F-13's `map.imports.expire` as a queued job with retries.** Rejected by author: a periodic call to `app.map_imports_sweep` is enough, and the next run acts as the retry.
* **`api` as the scheduler, with Fastify timers.** Rejected: `api` never connects to object storage, and the sweep deletes objects.
* **The `analysis_ready` row itself as the job.** Rejected: ADR-0046 lets only `relayed_at` change, and one capture becomes several jobs.

## Key Decisions & Staging for Next Steps

**Decided by the author:**
1. Our own job queue table instead of pg-boss, with an ADR for D-10. ADR-0010 is superseded (see open question 6), and ADR-0046 gets an "Amended by" note.
2. Jobs are tenant rows under forced row-level security. The worker claims them through definer functions.
3. Queue upkeep and platform sweeps run as timed loops in the Python worker. F-13's import expiry becomes a loop that calls `app.map_imports_sweep`.
4. The dead-letter view, the Worker API, `worker-gpu`, alerts and counters go to F-20.
5. F-20a is done when the end-to-end stack test passes: a job is completed in the right tenant, and a failing job is dead after 3 retries.
6. The worker listens on no port. The backlog's "internal TLS on its ports" is reworded to cover outbound connections only.
7. **Claim shape: a split slot table.** A thin platform table, `app.job_slots`, holds each job's id, tenant, queue, state, timing columns, lease token and attempt count, but no payload. The payload stays in the tenant-owned `app.jobs` under forced row-level security. Only definer functions reach the slot table. This is recorded in the ADR as a relaxation of rule 8 and ADR-0037 T2, with the catalog test's rules extended to name it.
8. **Unique job key: unique only while the job is unfinished.** It is a partial unique index over unfinished jobs, scoped by tenant and queue. `enqueue` returns the job ID, or null when an unfinished job with the same key already exists. The guarantee that work is done once lives in the results: F-20's results table carries `UNIQUE(tenant, capture, analyser, analyser_version)` and is written with upserts. ADR-0046's "jobs keyed (capture_id, analyser)" is amended to match. Re-running an analysis or reviving a dead job then needs no new key. The key lives in the slot table, outside row-level security, so the ADR states that keys never carry personal data or secrets.
9. **Single-run loops: a lock inside each function.** Each definer function a loop calls takes `pg_try_advisory_xact_lock` on its own key, released at commit, and returns "skipped" when another process holds it. No session locks are held from Python. Lock keys are listed in one registry beside F-31's (ADR-0037). Because a lock ends at commit, any work done after the commit (such as deleting the objects a sweep returns) must be claimed inside the locked transaction, so it is handed out only once; F-13's sweep marks an import ended in the same transaction that returns its keys, and a failed delete is retried on the next tick.
10. **A stats line in F-20a; `NOTIFY` deferred.** The worker writes one structured log line per queue every minute: claimed, completed, retried and dead counts, and the age of the oldest due job. Every job log line carries the job, queue, attempt, tenant and correlation ID. F-13's own counters (imports committed and failed by reason, grid durations) are F-13 P4's, written on the same line format. The worker wakes by polling every 1–2 s; a `NOTIFY` wake-up waits for F-16's planning target, when the live-events rule (ADR-0044) is revisited. The per-minute counts are read from the slot table, not kept in each process's memory, so they survive restarts and cover every worker.
11. **The Python entry point is a shared package from the start.** It follows the `packages/proto/python` precedent: `packages/db/python` (import name `humanagi_db`), Python 3.12, used by `worker` now and by `exporter` and `worker-gpu` later through a uv path dependency. It holds the tenant entry point (all six context settings, as `packages/db/src/core.ts` sets them), the job client (enqueue, claim, extend, complete, fail) and the loop runner. A contract test checks that its SQL matches the TypeScript package's. The layout change to CLAUDE.md §4 is recorded in an ADR. Its database tests run in the stack, like `api-test`; the Python CI job runs only its pure unit tests.
12. **Two ADRs.** ADR-0050, "Job queue in PostgreSQL" (decision log D-10, supersedes ADR-0010; ADR-0046 gets an "Amended by" note): our own tables, the slot and payload split, lease tokens, the three clocks, retries and the dead state, uniqueness while unfinished, dead rows kept, and timed loops instead of scheduled jobs. ADR-0051, "Worker database access" (no decision of its own; amends ADR-0037 and ADR-0044, as ADR-0040 did): the roles `humanagi_worker` and `humanagi_worker_rw`, the slot table's relaxation of rule 8 and T2, the `app.audit_append` grant and the system actor, the six context settings, and the shared Python package (a change to CLAUDE.md §4). The numbers follow the next free ADR numbers at drafting time.
13. **The numbers.**
    * **Attempts:** 4 in all (the first run and 3 retries), counted at claim, so a worker that crashes on every attempt still reaches dead.
    * **Retry delay:** 30 s, then 60 s, then 120 s, with ±20 % random spread and a 10-minute cap.
    * **Lease:** 5 minutes per attempt by default, set per job, extended by a heartbeat.
    * **Deadline (`expires_at`):** counted from enqueue; 24 h by default, set per job (F-13: 30 minutes). Retry delays count against it. Past it a job is never claimed again and becomes dead with reason `expired`; an attempt already running may finish, within its lease. Accepted risk: if the worker is down longer than a job's deadline, the job expires without being tried, and for F-13 the person starts the import again.
    * **Graceful shutdown:** stop claiming; wait up to 30 s; then release the job and refund its attempt. Compose `stop_grace_period` 40 s (NFR-11).
    * **Cleanup:** completed jobs deleted after 7 days; dead jobs kept until F-20 gives them a view.
    * **Pool and polling:** 2 concurrent jobs per worker, a pool of 2, polling every 1–2 s when idle.
14. **A dead job's domain state is closed by the feature's own sweep.** The runtime has no per-queue hook. Each feature that queues jobs owns a sweep that ends domain rows whose job is dead, expired or missing; F-13's `app.map_imports_sweep` does this for imports (failure reason `processing_error`, or `expired`), so an import whose job died closes on the sweep's next tick. The handler contract in the design states this duty, so a feature that queues jobs can't skip it. To let the sweep see this, the job functions expose a job's state to the tenant that owns it (by job ID). For F-13 this needs a `job_id` column on `map_imports`, so the sweep can close an import whose job died on its next tick; the 30-minute `p_job_ttl` rule stays as a backstop. Both go in the "Note from F-20a" on the F-13 design.
15. **The worker has its own object-storage key, limited to what it needs.** The install and upgrade step (dev: `dev-secrets.sh` and a one-shot setup step; installs: `humanagi install` and `upgrade`, F-29) creates a worker user whose policy allows read, write and delete only under `t/*/sites/*/maps/` for now; F-20 widens it to run data. Product code still uses only the S3 API (rule 10): creating the user and policy is an install-time admin step, not something the worker does. Risks to settle in the design:
    * **[UNVERIFIED]** RustFS 1.0's support for users and prefix-scoped policies through its admin API. A stack test must show that the worker's key is refused outside its prefix (for example, a read of a capture key) before the design relies on it; the RustFS pilot (F-30) adds it to its suite.
    * Customers who bring their own S3 must create an equivalent key themselves; the install documentation says how.
    * The admin API is RustFS-specific. It is used only by the install tooling, never by a running service, so rule 10 holds; the ADR states this boundary.

**Open, for `/egm:egm-draft` (author decides):**
1. *(Decided: split slot table, see decision 7.)*
2. *(Decided: unique while unfinished, see decision 8.)*
3. *(Decided: lock inside each function, see decision 9.)*
4. *(Decided: stats line in F-20a, `NOTIFY` deferred, see decision 10.)*
5. *(Decided: shared package from the start, see decision 11.)*
6. *(Decided: two ADRs, see decision 12.)*
7. *(Decided: see decision 13.)*
8. *(Decided: each feature's own sweep, see decision 14.)*
9. *(Decided: a key limited to what the worker needs, see decision 15.)*

All open questions are decided.

**Carried into the draft as requirements:**
* A lease token fences every change to a job's state. Completion happens inside the transaction that writes the result. Failure is recorded in its own transaction.
* `app.job_enqueue` is one SQL function that takes the tenant from the transaction. TypeScript and Python both use it.
* Dead rows are never deleted. Each records its last error and logs an error line.
* The Python entry point sets all six context settings. The audit check exempts queue bookkeeping.
* Every pg-boss mention changes in the same PR:
  * CLAUDE.md;
  * the architecture document and its diagram;
  * ADRs 0010, 0024, 0037 and 0046, and the ADR index;
  * the backlog;
  * the F-03, F-05, F-12 and F-13 designs;
  * two code comments.

  F-13 also gets a "Note from F-20a" covering its §7 grants, its job list and §13. The claude.ai original of the architecture document gets the same edits.
