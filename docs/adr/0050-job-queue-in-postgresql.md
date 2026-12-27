# ADR-0050: Job queue in PostgreSQL tables of our own

- **Status:** Accepted
- **Date:** 2026-12-22
- **Decision log:** D-10 (Architecture Design Document); supersedes ADR-0010
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-20a ([`docs/designs/F-20a-worker-runtime.md`](../designs/F-20a-worker-runtime.md), Technical Plan §§ 4–9)
- **Amends:** ADR-0046 (how the relay turns ready-for-analysis rows into jobs)
- **Noted by:** F-16 (ADR-0058, 2026-12-27: plan slots, two lock keys; see the note below)

## Context

ADR-0010 chose pg-boss for the job queue. F-12 left it uninstalled (ADR-0046). F-13's map import is the first work that needs a queue. Its consumer is a Python worker, because the work needs numpy.

pg-boss doesn't fit the platform as ADR-0010 assumed:

- **Schema.** It creates and migrates its own tables when a Node process starts. ADR-0037 forbids runtime roles from creating objects, and our migrations are forward-only, run as an explicit step (D-25).
- **Upkeep.** Expiring jobs, scheduling retries and moving jobs to the dead-letter queue run only in a Node process with pg-boss's supervisor on.
- **Python.** There is no Python client. A Python consumer would depend on pg-boss's internal table layout, which changed in v10.
- **Transactions.** `send()` uses its own connection, not the caller's open transaction, which rule 11 needs.
- **Tenancy.** Its tables have no tenant column and no row-level security (ADR-0046).

Once we own the schema, the consumer and the upkeep, pg-boss has almost nothing left to provide.

## Decision

**The job queue is two tables of our own, created by our migrations and reached only through definer functions.**

### The two tables

1. **`app.job_slots`** holds each job's tenant, queue, state, clocks, attempt count, lease token, unique key, correlation ID and dead reason, but no payload. It sits outside row-level security, a relaxation recorded in ADR-0051. The worker claims from it.
2. **`app.jobs`** holds the payload and the last error, under forced row-level security. A foreign key to the slot cascades on delete.

### Adding and claiming jobs

3. **Enqueue.** `app.job_enqueue(queue, data, opts)` runs inside the producer's own tenant transaction, so the job commits or rolls back together with the producer's writes. It takes the tenant from the transaction and the correlation ID from `app.request_id`, unchanged (1–128 characters). It has two options:
   - `uniqueKey`: unique only while the job is unfinished;
   - `expireInSeconds`: 60 to 604,800, default 86,400.
4. **Claim.** `app.job_claim(queues)` picks the oldest due job across tenants with `SKIP LOCKED`. It counts the attempt, issues a new lease token and returns the job's tenant, queue, attempt, token, lease end and correlation ID, but no payload.

### Leases and results

5. **Lease.** A fixed 300 s, extended every 100 s while the attempt runs. Every call about an attempt (payload, extend, complete, fail, release) presents the token. A stale token raises `stale_lease` (SQLSTATE `P0001`, hint `humanagi:stale-lease`), or, for fail and release, does nothing.
6. **One result transaction per attempt.** Its first statement is `app.job_complete(job, token)`, which locks the slot and checks the token. The handler's results are written in the same transaction, so they are kept at most once.

### Failure and cleanup

7. **Failure and retries.** A job has at most 4 attempts. The retry delays are 30, 60 and 120 s, each ±20 %, capped at 10 minutes, and they count against the deadline. A permanent failure ends the job at once. An attempt counts when the job is claimed. A release on a graceful stop refunds it.
8. **Dead jobs.** A job is dead when:
   - its attempts are used up (`failed`);
   - its handler failed permanently (`permanent`);
   - its lease lapsed with no attempts left (`lease_lapsed`);
   - it passed its deadline (`expired`).

   Dead jobs are kept with their last error. F-20 gives them a view and sets their retention. Completed jobs are deleted after 7 days.

### Periodic work

9. **Loops, not scheduled jobs.** Periodic and platform-wide work runs as timed loops in the worker. Each loop calls its own definer function, which takes a transaction-level advisory lock and reports "skipped" when another session holds it. Work done after a loop's commit, such as deleting objects, is claimed inside the locked transaction, so it is handed out once. Lock keys go through `hashtextextended(key, 0)`:
   - `humanagi.jobs.cleanup`
   - `humanagi.jobs.stats`
   - `humanagi.maps.imports-sweep` (F-13)
10. **Stats.** `app.job_stats()` reports, per queue:
    - counts by state (queued, active, dead);
    - completed and dead in the last 60 s;
    - the age of the oldest due job.

### Handler duties

11. **What every handler must do:**
    - be idempotent;
    - use object keys that depend on the work, never on the attempt;
    - write every result in the one result transaction;
    - keep payload changes additive. A payload a handler can't parse is a permanent failure;
    - for every domain row that waits on a job, have the feature provide a sweep that closes it when its job is dead (`app.job_state`).

### The relay for analysis (amends ADR-0046)

12. **The relay.** F-20's relay is a loop on this runtime. It enqueues one job per analyser for each `analysis_ready` row. The results table enforces that each analysis is done once, and `relayed_at` stops a second relay.

## Options considered

### Option A — Our own tables, split into slot and payload (chosen)

- **Pros:**
  - it follows the platform's rules: forward-only migrations, row-level security and enqueue in the caller's transaction;
  - it has one consumer in the right language;
  - completion is fenced by the lease token.
- **Cons:**
  - we maintain twelve small SQL functions;
  - the slot table is a recorded relaxation (ADR-0051).

### Option B — pg-boss, used directly or through a Node process beside the worker

- **Pros:** a maintained library with retries, expiry and scheduling built in.
- **Cons:** the five points in Context.
- **Why rejected:** we would own its schema, consumer and upkeep anyway.

### Option C — Procrastinate (a Python queue on PostgreSQL)

- **Pros:** Python-native, and PostgreSQL only.
- **Cons:**
  - it has no tenant column or row-level security;
  - its SQL would have to be copied again at every upgrade;
  - it owns its connections;
  - adding jobs is Python-first.
- **Why rejected:** the tenancy and transaction rules would have to be added from outside.

### Option D — graphile-worker or River

- **Pros:** mature, with transactional enqueue.
- **Cons:** they run on Node and Go, and have no tenancy.
- **Why rejected:** they can't run the Python consumer.

### Option E — One table, platform-owned, or claimed round-robin over tenants

- **Pros:** no split.
- **Cons:**
  - a platform-owned table puts payloads outside row-level security (rule 8);
  - round-robin costs one query per tenant on every idle poll;
  - a second cross-tenant policy would expose payloads to the claiming role.
- **Why rejected:** the split keeps payloads and errors inside row-level security.

### Option F — Unique forever, or no unique key

- **Pros:**
  - unique forever matches ADR-0046's wording;
  - no key at all means less to build.
- **Cons:**
  - finished jobs are deleted, so their keys go with them;
  - a re-run would need a made-up key.
- **Why rejected:** the results table enforces "once"; the key only stops duplicates while a job is unfinished.

### Option G — Scheduled jobs, a per-queue dead hook, or loops without locks

- **Cons:**
  - platform work has no tenant, so it can't be a job row;
  - a hook run from the cleanup loop would write feature tables without a tenant;
  - unlocked sweeps would run twice when two workers exist.
- **Why rejected:** each fails one of the rules above.

### Option H — A `NOTIFY` wake-up, or a counter table for stats

- **Cons:**
  - `NOTIFY` changes ADR-0044's rule on LISTEN/NOTIFY for a speed nothing needs yet;
  - a counter row updated by every job function adds contention, only to produce a log line.
- **Why rejected:** neither is needed now. The wake-up returns with F-16.

The design's Alternatives A–E, G–O, W and Y give each option in full.

## Consequences

**Positive**

- **Rule 11 holds.** A job commits or rolls back with its producer's writes.
- **Results are written at most once,** including after a stalled worker is taken over.
- **No failure is silent.** Every failure ends in a retry or a kept, logged dead job.
- **One mechanism serves all.** The same functions serve the Python worker now and F-21's Worker API later, through `humanagi_tenant_rw`.

**Negative / costs we accept**

- **We maintain the queue.** Twelve functions, their tests, and the catalog test's relaxation checks.
- **No fairness between tenants.** One tenant's backlog can delay the others, which is accepted for phase 1 (design, Risks and Mitigations).
- **No priority lane.** The planning queue's priority arrives with F-16, together with `NOTIFY`.
- **Dead jobs accumulate** until F-20 sets their retention.

**Follow-up work**

- **F-13's P4:**
  - the `map.import` and `map.grid` handlers;
  - the `maps.imports_sweep` loop;
  - the `job_id` column on `map_imports`.
- **F-20:**
  - the relay;
  - the dead-job view;
  - `worker-gpu`;
  - alerts.
- **F-21:** the Worker API, with a tenant-scoped claim.
- **F-16:** a priority lane for planning, and `NOTIFY`.

## Note from F-16 (2026-12-27)

[ADR-0058](0058-route-planning-on-the-graph.md) adds per-slot work to the supervisor. Each worker slot has its own queues, poll interval, job client, an optional run limit and whether its failures are permanent. `WORKER_PLAN_SLOTS` (1–2) slots claim only `plan.route`, poll every 200 ms on their own connection, kill a child after 15 s and record it with `app.job_fail(…, 'run_limit', permanent => true)`, and fail every other job of theirs permanently: plan jobs are never retried (rule 3's three retries do not apply to them). A graceful stop still releases the job. There is no `NOTIFY` wake-up; the follow-up "F-16: a priority lane for planning, and `NOTIFY`" is done without `NOTIFY`. Rule 9's lock keys gain `humanagi.routes.plans-sweep` (the `routes.plans_sweep` loop) and `humanagi.routes.plan-request` (taken by `api`'s plan request transaction, so the caps it counts hold under concurrency).

## Revisit when

- Job throughput visibly loads PostgreSQL.
- A consumer in another language appears.
- Priorities, cron schedules or job dependencies are needed. Then weigh Procrastinate or a similar library again.

## References

- [`docs/designs/F-20a-worker-runtime.md`](../designs/F-20a-worker-runtime.md) and its brief [`RFC-F-20a-worker-runtime.md`](../designs/RFC-F-20a-worker-runtime.md)
- ADR-0010 (superseded), ADR-0046 (amended), ADR-0037, ADR-0044, ADR-0051
- Architecture Design Document: Analysis, thresholds, alarms and reports (Job processing); NFR-17; Risk R8
