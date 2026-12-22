# ADR-0010: Job queue in PostgreSQL with pg-boss; 3 retries with backoff; dead-letter queue

- **Status:** Superseded by [ADR-0050](0050-job-queue-in-postgresql.md) (2026-12-22)
- **Date:** 2026-11-25
- **Decision log:** D-10
- **Phase:** 1
- **Deciders:** Dragan Stankovski

## Context

Analysis, report generation, map processing and customer exports run asynchronously. Jobs must survive restarts (NFR-17). An analysis job must exist if and only if its upload was committed. GPU jobs must not block CPU work. External workers claim jobs through the Worker API.

## Decision

- Jobs live in pg-boss tables inside PostgreSQL.
- `ingest` creates analysis jobs in the same transaction that records the upload.
- Workers claim a job with a lease, process it, and write results idempotently, so a repeated job does no harm.
- A failed job retries three times with exponential backoff, then moves to a dead-letter queue shown to admins in the console.
- Each job type has its own queue (CPU, GPU, export, report), so GPU jobs wait only for a GPU worker.
- External workers see the same jobs through the Worker API (claim with lease, post results or failure); an unclaimed or expired job returns to the queue.

## Options considered

### Option A — pg-boss in PostgreSQL (chosen)

- Pros: no extra component; transactional job creation with the data; covered by the database backup.
- Cons: throughput bounded by PostgreSQL; fine at our volumes.

### Option B — Redis-based queue (BullMQ)

- Pros: very fast, widely used with Node.js.
- Cons: another stateful container to back up; jobs not transactional with the data, so uploads and jobs can drift apart.
- Rejected.

### Option C — RabbitMQ or Kafka

- Pros: high throughput, rich routing.
- Cons: heavy to operate on one-host installs; skills the team does not need yet.
- Rejected.

## Consequences

**Positive**

- No lost or orphaned jobs after a crash.
- Queue depth and dead letters visible in the console.

**Negative / costs we accept**

- Python workers need a small client for pg-boss's tables (or go through an internal API).

**Follow-up work**

- Queue-depth alerts (risk R8: analysis backlog after long patrols).

## Revisit when

- Job throughput loads PostgreSQL noticeably, or many independent consumers appear.

## Amended by ADR-0046 (2026-12-19)

[ADR-0046](0046-ready-for-analysis-rows.md) amends the second bullet of the Decision: `ingest` writes a ready-for-analysis row per verified capture in the upload's transaction, and the job queue (F-20) relays each row into jobs, keyed by capture and analyser. pg-boss is installed by F-20, not F-12.

## Superseded by ADR-0050 (2026-12-22)

F-20a replaced pg-boss with job tables of our own, created by our migrations and reached only through definer functions ([ADR-0050](0050-job-queue-in-postgresql.md); design [`docs/designs/F-20a-worker-runtime.md`](../designs/F-20a-worker-runtime.md)). pg-boss creates its own schema at run time, runs its upkeep only in Node, has no Python client, doesn't add jobs in the caller's transaction, and has no tenant column or row-level security. The three retries with backoff and the dead-letter idea stay: a job has 4 attempts, and dead jobs are kept for F-20's view. The text above is kept as it was decided.

## References

- Architecture Design Document: Analysis, thresholds, alarms and reports (Job processing, External worker protocol); NFR-17; Risk R8
- Related: ADR-0009, ADR-0017, ADR-0021
