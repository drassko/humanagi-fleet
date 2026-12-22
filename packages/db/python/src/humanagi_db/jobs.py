"""The worker's side of the job queue (F-20a, ADR-0050).

`JobClient` calls the job functions of `db/migrations/*_job_queue.sql`:
- `claim`, `cleanup` and `stats` run as the login, outside any tenant, each in
  its own short transaction (the pool's connections use autocommit);
- `payload`, `complete` and `state` run inside the caller's tenant
  transaction; `complete` is the first statement of a result transaction;
- `extend`, `fail` and `release` each open their own tenant transaction,
  exempt from the audit check as job bookkeeping. Handlers cannot pass an
  exemption themselves.
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from typing import Any

import psycopg

from humanagi_db.errors import STALE_LEASE_HINT, StaleLease
from humanagi_db.tenant import TenantContext, TenantDb, TenantQuery, run_statement

JOB_BOOKKEEPING = "job bookkeeping"
"""The audit exemption of the client's own transactions (ADR-0051)."""

ERROR_MAX_CHARS = 2_000

CLAIM = "SELECT * FROM app.job_claim(%s::text[])"
PAYLOAD = "SELECT app.job_payload(%s, %s) AS data"
EXTEND = "SELECT app.job_extend(%s, %s) AS lease_until"
COMPLETE = "SELECT app.job_complete(%s, %s)"
FAIL = "SELECT app.job_fail(%s, %s, %s, %s)"
RELEASE = "SELECT app.job_release(%s, %s)"
STATE = "SELECT * FROM app.job_state(%s)"
CLEANUP = "SELECT app.job_cleanup() AS summary"
STATS = "SELECT * FROM app.job_stats()"


@dataclass(frozen=True)
class ClaimedJob:
    """A job this worker holds the lease of."""

    job_id: str
    tenant_id: str
    queue: str
    attempt: int
    lease_token: str
    lease_until: datetime
    correlation_id: str

    def context(self) -> TenantContext:
        """The job's tenant transactions: its tenant, and its correlation ID as the request ID."""
        return TenantContext(self.tenant_id, self.correlation_id)


@dataclass(frozen=True)
class JobState:
    state: str
    dead_reason: str | None
    attempts: int


def is_stale_lease(err: BaseException) -> bool:
    """True for the database's refusal of a lease token that no longer holds."""
    if not isinstance(err, psycopg.Error):
        return False
    return err.sqlstate == "P0001" and err.diag.message_hint == STALE_LEASE_HINT


@contextmanager
def _stale_lease() -> Iterator[None]:
    try:
        yield
    except psycopg.Error as err:
        if is_stale_lease(err):
            raise StaleLease(str(err)) from err
        raise


def job_cleanup(conn: psycopg.Connection[Any]) -> dict[str, Any]:
    """`app.job_cleanup()` on a login connection: `{"skipped": true}` or what it did."""
    rows = run_statement(conn, CLEANUP, ())
    summary = rows[0]["summary"] if rows else None
    return dict(summary) if isinstance(summary, dict) else {}


def job_stats(conn: psycopg.Connection[Any]) -> list[dict[str, Any]]:
    """`app.job_stats()` on a login connection: one row per queue, without the `out_` prefix.

    No rows means no queue has a job, or another session holds the stats lock.
    """
    return [
        {key.removeprefix("out_"): value for key, value in row.items()}
        for row in run_statement(conn, STATS, ())
    ]


class JobClient:
    """Claims jobs and reports their outcome."""

    def __init__(self, pool: Any, db: TenantDb | None = None) -> None:
        self._pool = pool
        self._db = db if db is not None else TenantDb(pool)

    # As the login, outside any tenant ---------------------------------------

    def claim(self, queues: Sequence[str]) -> ClaimedJob | None:
        """Claims the oldest due job of `queues`, in any tenant, or returns None."""
        with self._pool.connection() as conn:
            rows = run_statement(conn, CLAIM, (list(queues),))
        if not rows:
            return None
        row = rows[0]
        return ClaimedJob(
            job_id=str(row["out_job_id"]),
            tenant_id=str(row["out_tenant_id"]),
            queue=row["out_queue"],
            attempt=int(row["out_attempt"]),
            lease_token=str(row["out_lease_token"]),
            lease_until=row["out_lease_until"],
            correlation_id=row["out_correlation_id"],
        )

    def cleanup(self) -> dict[str, Any]:
        with self._pool.connection() as conn:
            return job_cleanup(conn)

    def stats(self) -> list[dict[str, Any]]:
        with self._pool.connection() as conn:
            return job_stats(conn)

    # Inside the caller's tenant transaction -------------------------------------

    def payload(self, q: TenantQuery, job: ClaimedJob) -> dict[str, Any]:
        with _stale_lease():
            rows = q.query(PAYLOAD, (job.job_id, job.lease_token))
        data = rows[0]["data"] if rows else None
        return dict(data) if isinstance(data, dict) else {}

    def complete(self, q: TenantQuery, job: ClaimedJob) -> None:
        """Marks the job completed; the first statement of its result transaction."""
        with _stale_lease():
            q.query(COMPLETE, (job.job_id, job.lease_token))

    def state(self, q: TenantQuery, job_id: str) -> JobState | None:
        rows = q.query(STATE, (job_id,))
        if not rows:
            return None
        row = rows[0]
        return JobState(row["out_state"], row["out_dead_reason"], int(row["out_attempts"]))

    # Bookkeeping, each in its own tenant transaction ---------------------------

    def extend(self, job: ClaimedJob) -> datetime:
        """Extends the lease; returns the new end. Raises StaleLease if it no longer holds."""

        def run(q: TenantQuery) -> datetime:
            with _stale_lease():
                rows = q.query(EXTEND, (job.job_id, job.lease_token))
            lease_until: datetime = rows[0]["lease_until"]
            return lease_until

        return self._db.tx(job.context(), run, audit_exempt=JOB_BOOKKEEPING)

    def fail(self, job: ClaimedJob, error: str, permanent: bool) -> None:
        """Records a failure: retried later, or dead when permanent or out of attempts."""
        message = error[:ERROR_MAX_CHARS]
        self._db.tx(
            job.context(),
            lambda q: q.query(FAIL, (job.job_id, job.lease_token, message, permanent)),
            audit_exempt=JOB_BOOKKEEPING,
        )

    def release(self, job: ClaimedJob) -> None:
        """Gives the job back unrun (a graceful stop); its attempt is refunded."""
        self._db.tx(
            job.context(),
            lambda q: q.query(RELEASE, (job.job_id, job.lease_token)),
            audit_exempt=JOB_BOOKKEEPING,
        )
