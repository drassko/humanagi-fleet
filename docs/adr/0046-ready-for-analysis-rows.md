# ADR-0046: Ready-for-analysis rows instead of analysis jobs until the job queue exists

- **Status:** Accepted
- **Date:** 2026-12-19
- **Decision log:** — (amends D-10; no decision of its own)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amends:** [ADR-0010](0010-job-queue-pg-boss.md)
- **Amended by:** [ADR-0050](0050-job-queue-in-postgresql.md) (2026-12-22; see the note below)

## Context

ADR-0010 and CLAUDE.md §2 rule 11 say that `ingest` creates analysis jobs in the same transaction that records the upload, so a job exists if and only if its data was committed. F-12 builds `ingest`, but nothing it could put in a job is known yet:

- no inspection task or analyser exists before F-16 and F-20, so a job can name neither its queue nor its analyser;
- pg-boss isn't installed, and jobs nobody consumes would expire into the dead-letter queue before F-20 exists;
- captures uploaded before F-20 still have to be analysed once it exists.

The F-12 design is [`docs/designs/F-12-upload-integrity.md`](../designs/F-12-upload-integrity.md) (§13; brainstorm Q1).

## Decision

`ingest` writes one `analysis_ready` row per verified capture, in the transaction that commits the capture. It creates no job. The job queue relays the rows into jobs.

- **The row:** `(tenant_id, capture_id)` primary key, `run_id`, `correlation_id`, `ready_at`, `relayed_at` (null until relayed). Only `relayed_at` may change, once, from null.
- **The relay (F-20):** in one transaction per row, it creates the jobs for the capture's analysers and sets `relayed_at`. Jobs are keyed `(capture_id, analyser)`, so a retry neither duplicates nor skips one.
- **The backfill:** rows written before F-20 are relayed the same way; nothing else is needed.
- **The correlation ID** of the upload is stored on the row and copied into each job's payload.
- **Latency:** the relay polls at least every 10 s (or listens for a notify), so waiting for it adds at most 10 s to NFR-04's 15-minute budget.
- **Why a separate table** rather than a column on `captures`: `captures` rows are immutable once verified, and the relay marks only its own table.

Rule 11 is reworded: "Analysis work and its source data are written in the same transaction: a job, or a ready-for-analysis row that becomes exactly one job per analyser (ADR-0046)."

## Options considered

### Option A — Ready-for-analysis rows, relayed by F-20 (chosen)

- Pros: keeps rule 11's purpose (nothing is ready without a durable record written with the data); no queue nobody consumes; F-20 decides queues and analysers with tasks known; the backfill is the normal relay.
- Cons: a second step between upload and job; the relay must be idempotent and has to exist before anything is analysed.

### Option B — Install pg-boss in F-12 and enqueue one generic `capture.ready` job per capture

- Pros: meets rule 11 as written.
- Cons: a job type that only routes to the real ones; jobs wait unconsumed until F-20; tenant scope rides in the payload, since pg-boss tables have no `tenant_id` or row-level security.
- Why rejected: the holding row serves the same purpose without the queue (author, brainstorm Q1).

### Option C — Create per-capture analysis jobs now, with nothing consuming them

- Cons: no task or analyser exists to name the queue, and pg-boss's expiry would move them all to the dead-letter queue before F-20.
- Why rejected: the jobs would be wrong and then dead.

## Consequences

**Positive**

- Every verified capture is durably recorded as ready, in its own transaction.
- F-20 creates jobs knowing the tasks and analysers.

**Negative / costs we accept**

- Until F-20, captures are verified and stored but not analysed; the console says "Not analysed yet".
- One more table, and a relay F-20 must build.

**Follow-up work**

- F-20: install pg-boss; the relay and backfill; the correlation ID in the job payload (backlog F-20).

## Revisit when

- The relay's delay becomes a visible share of NFR-04's budget.
- A second producer of analysis work appears that doesn't go through `captures`.

## Amended by ADR-0050 (2026-12-22)

The job queue is now ADR-0050's tables, not pg-boss. The relay (F-20) is a loop on that runtime: for each `analysis_ready` row it enqueues one job per analyser, in one transaction that also sets `relayed_at`. "Jobs are keyed `(capture_id, analyser)`" now means:

- a job's unique key holds only while the job is unfinished (ADR-0050 decision 3);
- the results table enforces that each analysis is done once (`UNIQUE` on tenant, capture, analyser and analyser version, written with upserts);
- `relayed_at` stops a second relay.

The correlation ID on the row is copied to the slot's `correlation_id`.

## References

- Architecture Design Document: Inspection missions, upload and data integrity; Analysis
- [ADR-0010](0010-job-queue-pg-boss.md), [ADR-0005](0005-chunked-upload-integrity-chain.md)
- [`docs/designs/F-12-upload-integrity.md`](../designs/F-12-upload-integrity.md) §13
