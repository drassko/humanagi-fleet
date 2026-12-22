"""The child process that runs one job (F-20a Technical Plan §2 and §9, RV1, RV2).

The supervisor holds the lease; the child does the work and can be killed.
For each job the child:

1. reads the payload in a read-only tenant transaction;
2. runs the handler, which does slow work outside any transaction;
3. lets the handler write its results in one result transaction, whose first
   statement is `app.job_complete`. Just before opening it, the child tells
   the supervisor "entering result", so the supervisor stops extending;
4. reports "completed" or the failure through the pipe, and exits 0.
"""

from __future__ import annotations

import signal
from collections.abc import Callable
from dataclasses import dataclass
from logging import ERROR
from multiprocessing.connection import Connection
from typing import Any, TypeVar

from humanagi_db import (
    JOB_BOOKKEEPING,
    ClaimedJob,
    JobClient,
    TenantDb,
    TenantQuery,
    connect_pool,
)

from humanagi_worker.config import Config
from humanagi_worker.handlers.registry import Audited, Handler, PermanentFailure, Registry
from humanagi_worker.logging import JobLogger, bind_job, create_logger, event
from humanagi_worker.storage import ObjectStore

T = TypeVar("T")

ENTERING_RESULT = "entering_result"
COMPLETED = "completed"
FAILED = "failed"
ERROR_MAX_CHARS = 2_000


@dataclass(frozen=True)
class Report:
    """What the child tells the supervisor at the end of a job."""

    outcome: str  # COMPLETED or FAILED
    error_type: str = ""
    error: str = ""
    permanent: bool = False


class JobContext:
    """What a handler receives: the claim, the payload, storage, a logger and the transactions."""

    def __init__(
        self,
        claim: ClaimedJob,
        data: dict[str, Any],
        handler: Handler,
        db: TenantDb,
        client: JobClient,
        store: ObjectStore | None,
        log: JobLogger,
        notify: Callable[[str], None],
    ) -> None:
        self.claim = claim
        self.data = data
        self.store = store
        self.log = log
        self._handler = handler
        self._db = db
        self._client = client
        self._notify = notify
        self.result_started = False
        self.result_committed = False

    def read_tx(self, fn: Callable[[TenantQuery], T]) -> T:
        """A read-only transaction in the job's tenant; a write raises ReadOnlyViolated."""
        return self._db.tx(self.claim.context(), fn, read_only=True)

    def complete_only(self) -> None:
        """Completes the job and writes nothing else: its work is already done (a retry).

        Job bookkeeping, exempt from the audit check as extend, fail and
        release are (ADR-0051); it counts as the attempt's result transaction.
        """
        if self.result_started:
            raise RuntimeError("result_tx runs at most once per attempt")
        self.result_started = True
        self._notify(ENTERING_RESULT)
        self._db.tx(
            self.claim.context(),
            lambda q: self._client.complete(q, self.claim),
            audit_exempt=JOB_BOOKKEEPING,
        )
        self.result_committed = True

    def result_tx(self, fn: Callable[[TenantQuery], T]) -> T:
        """The attempt's one result transaction: completes the job and writes `fn`'s results."""
        if self.result_started:
            raise RuntimeError("result_tx runs at most once per attempt")
        self.result_started = True
        self._notify(ENTERING_RESULT)

        def run(q: TenantQuery) -> T:
            self._client.complete(q, self.claim)
            return fn(q)

        audit = self._handler.audit
        if isinstance(audit, Audited):
            value = self._db.tx(self.claim.context(), run, actions=audit.actions())
        else:
            value = self._db.tx(self.claim.context(), run, audit_exempt=audit.reason)
        self.result_committed = True
        return value


def _failed(err: BaseException, permanent: bool = False) -> Report:
    if isinstance(err, PermanentFailure):
        return Report(FAILED, "PermanentFailure", err.reason[:ERROR_MAX_CHARS], True)
    return Report(FAILED, type(err).__name__, str(err)[:ERROR_MAX_CHARS], permanent)


def run_job(
    claim: ClaimedJob,
    registry: Registry,
    db: TenantDb,
    client: JobClient,
    store: ObjectStore | None,
    log: JobLogger,
    notify: Callable[[str], None],
) -> Report:
    """Runs one claimed job and returns the report; never raises."""
    handler = registry.get(claim.queue)
    if handler is None:
        return Report(FAILED, "PermanentFailure", "no_handler", True)
    context: JobContext | None = None
    try:
        data = db.tx(claim.context(), lambda q: client.payload(q, claim), read_only=True)
        context = JobContext(claim, data, handler, db, client, store, log, notify)
        handler.run(context)
        if not context.result_started:
            raise PermanentFailure("no_result")
        return Report(COMPLETED)
    except Exception as err:
        if context is not None and context.result_committed:
            # The job is complete; work after the commit failed. It is logged,
            # and the job stays completed (Technical Plan §9).
            event(log, "after_result_failed", ERROR, error=f"{type(err).__name__}: {err}")
            return Report(COMPLETED)
        return _failed(err)


def main(claim: ClaimedJob, conn: Connection, config: Config) -> None:
    """The child process's entry point (multiprocessing, spawn)."""
    # Ctrl-C in a terminal reaches the whole process group; only the supervisor acts on it.
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    log = bind_job(create_logger("worker", level=config.log_level), claim)

    def notify(message: str) -> None:
        conn.send((message,))

    pool = None
    try:
        pool = connect_pool(
            host=config.db_host,
            port=config.db_port,
            dbname=config.db_name,
            user=config.db_user,
            password=config.db_password,
            ca_file=str(config.ca_file),
            size=1,
            application_name="humanagi-worker-job",
        )
        from humanagi_worker.handlers import build_registry

        report = run_job(
            claim,
            build_registry(config.test_hooks, config.map_sensor_height_m),
            TenantDb(pool),
            JobClient(pool),
            ObjectStore.from_config(config),
            log,
            notify,
        )
    except Exception as err:
        report = _failed(err)
    try:
        conn.send((report.outcome, report.error_type, report.error, report.permanent))
    finally:
        conn.close()
        if pool is not None:
            pool.close()
