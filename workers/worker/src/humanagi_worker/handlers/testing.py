"""The test queues (F-20a Technical Plan §9). Registered only when WORKER_TEST_HOOKS=1.

`test.echo` writes to `app.zz_test_job_results`, which no migration creates:
the test harness creates it, so no install ever has it (RV6).
"""

from __future__ import annotations

import json
import time
from typing import Any

from humanagi_db import TenantQuery

from humanagi_worker.child import JobContext
from humanagi_worker.handlers.registry import AuditNone, Handler, PermanentFailure

TEST_QUEUE = AuditNone("test queue")

ECHO = (
    "INSERT INTO app.zz_test_job_results (tenant_id, job_id, echoed, written_at) "
    "VALUES (app.current_tenant(), %s, %s::jsonb, now()) "
    "ON CONFLICT (tenant_id, job_id) DO NOTHING"
)


def _seconds(data: dict[str, Any]) -> float:
    value = data.get("seconds", 0)
    if isinstance(value, bool) or not isinstance(value, int | float) or not 0 <= value <= 600:
        raise PermanentFailure("bad_payload")
    return float(value)


def _echo(job: JobContext) -> None:
    echoed = json.dumps(job.data)

    def write(q: TenantQuery) -> None:
        q.query(ECHO, (job.claim.job_id, echoed))

    job.result_tx(write)


def echo(job: JobContext) -> None:
    _echo(job)


def fail(job: JobContext) -> None:
    if job.data.get("permanent") is True:
        raise PermanentFailure("test.fail asked for a permanent failure")
    raise RuntimeError("test.fail asked for a temporary failure")


def slow(job: JobContext) -> None:
    time.sleep(_seconds(job.data))
    _echo(job)


def spin(job: JobContext) -> None:
    """Busy-loops without ever checking for cancellation (CUJ 5), then echoes."""
    end = time.monotonic() + _seconds(job.data)
    while time.monotonic() < end:
        pass
    _echo(job)


HANDLERS = (
    Handler("test.echo", echo, TEST_QUEUE),
    Handler("test.fail", fail, TEST_QUEUE),
    Handler("test.slow", slow, TEST_QUEUE),
    Handler("test.spin", spin, TEST_QUEUE),
)
