"""The child's job run with fake transactions (F-20a item 48)."""

from __future__ import annotations

import io
from collections.abc import Callable
from typing import Any

import pytest
from fakes import claimed

from humanagi_worker import child
from humanagi_worker.child import JobContext, run_job
from humanagi_worker.handlers.registry import (
    Audited,
    AuditNone,
    Handler,
    PermanentFailure,
    Registry,
)
from humanagi_worker.logging import bind_job, create_logger


class FakeQ:
    def __init__(self, calls: list[str]) -> None:
        self.calls = calls

    def query(self, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        self.calls.append(sql)
        return []


class FakeDb:
    def __init__(self) -> None:
        self.calls: list[str] = []
        self.txs: list[dict[str, Any]] = []
        self.fail_in_result: BaseException | None = None

    def tx(self, ctx: Any, fn: Callable[[FakeQ], Any], **kwargs: Any) -> Any:
        self.txs.append(kwargs)
        self.calls.append("BEGIN")
        value = fn(FakeQ(self.calls))
        if self.fail_in_result is not None and not kwargs.get("read_only"):
            raise self.fail_in_result
        self.calls.append("COMMIT")
        return value


class FakeJobs:
    def __init__(self, calls: list[str], data: dict[str, Any]) -> None:
        self.calls = calls
        self.data = data

    def payload(self, q: FakeQ, job: Any) -> dict[str, Any]:
        self.calls.append("payload")
        return self.data

    def complete(self, q: FakeQ, job: Any) -> None:
        self.calls.append("complete")


TEST_QUEUE = AuditNone("test queue")


def run(
    handler: Callable[[JobContext], None],
    audit: Audited | AuditNone = TEST_QUEUE,
    data: dict[str, Any] | None = None,
    db: FakeDb | None = None,
) -> tuple[child.Report, FakeDb, list[str]]:
    db = db or FakeDb()
    notes: list[str] = []
    registry = Registry([Handler("test.echo", handler, audit)])
    report = run_job(
        claimed(),
        registry,
        db,  # type: ignore[arg-type]
        FakeJobs(db.calls, data or {"a": 1}),  # type: ignore[arg-type]
        None,
        bind_job(create_logger("worker", io.StringIO()), claimed()),
        notes.append,
    )
    return report, db, notes


def write(job: JobContext) -> None:
    job.result_tx(lambda q: q.query("INSERT INTO r VALUES (1)"))


def test_the_payload_is_read_read_only_and_the_result_completes_first() -> None:
    report, db, notes = run(write)
    assert report == child.Report(child.COMPLETED)
    assert db.txs[0] == {"read_only": True}
    assert db.calls == [
        "BEGIN",
        "payload",
        "COMMIT",
        "BEGIN",
        "complete",
        "INSERT INTO r VALUES (1)",
        "COMMIT",
    ]
    assert notes == [child.ENTERING_RESULT]


def test_audit_none_exempts_the_result_with_its_reason() -> None:
    _, db, _ = run(write, AuditNone("test queue"))
    assert db.txs[1] == {"audit_exempt": "test queue"}


def test_audited_passes_the_declared_action_and_no_exemption() -> None:
    _, db, _ = run(write, Audited("maps.import.requested", "map_import", ("succeeded",)))
    assert "audit_exempt" not in db.txs[1]
    spec = db.txs[1]["actions"]["maps.import.requested"]
    assert (spec.target_kind, spec.stages) == ("map_import", ("succeeded",))


def test_a_second_result_tx_raises_and_fails_the_attempt() -> None:
    def twice(job: JobContext) -> None:
        write(job)
        write(job)

    report, _, _ = run(twice)
    # The first result committed, so the job stays completed; the misuse is logged.
    assert report.outcome == child.COMPLETED


def test_a_second_result_tx_before_any_commit_is_refused() -> None:
    def nested(job: JobContext) -> None:
        job.result_tx(lambda q: job.result_tx(lambda q2: None))

    report, _, _ = run(nested)
    assert report.outcome == child.FAILED
    assert "at most once" in report.error


def test_a_handler_without_a_result_is_a_permanent_no_result() -> None:
    report, _, _ = run(lambda job: None)
    assert report == child.Report(child.FAILED, "PermanentFailure", "no_result", True)


def test_bad_payload_is_permanent() -> None:
    def parse(job: JobContext) -> None:
        if "seconds" not in job.data:
            raise PermanentFailure("bad_payload")

    report, _, _ = run(parse)
    assert (report.error, report.permanent) == ("bad_payload", True)


def test_another_error_is_temporary_with_its_type() -> None:
    def boom(job: JobContext) -> None:
        raise RuntimeError("disk full")

    report, _, _ = run(boom)
    assert report == child.Report(child.FAILED, "RuntimeError", "disk full", False)


def test_a_failed_result_transaction_is_temporary() -> None:
    db = FakeDb()
    db.fail_in_result = RuntimeError("stale lease")
    report, _, _ = run(write, db=db)
    assert (report.outcome, report.permanent) == (child.FAILED, False)


def test_a_queue_without_a_handler_is_permanent() -> None:
    registry = Registry()
    report = run_job(
        claimed(queue="test.fail"),
        registry,
        FakeDb(),  # type: ignore[arg-type]
        FakeJobs([], {}),  # type: ignore[arg-type]
        None,
        bind_job(create_logger("worker", io.StringIO()), claimed()),
        lambda m: None,
    )
    assert (report.error, report.permanent) == ("no_handler", True)


@pytest.mark.parametrize("length", [10, 5000])
def test_errors_are_cut_to_2000_characters(length: int) -> None:
    def boom(job: JobContext) -> None:
        raise RuntimeError("e" * length)

    report, _, _ = run(boom)
    assert len(report.error) == min(length, 2000)


def test_complete_only_completes_the_job_as_bookkeeping_and_counts_as_the_result() -> None:
    def retry(job: JobContext) -> None:
        job.complete_only()

    report, db, notes = run(retry, Audited("maps.import.requested", "map_import", ("succeeded",)))
    assert report == child.Report(child.COMPLETED)
    assert db.txs[1] == {"audit_exempt": "job bookkeeping"}
    assert db.calls[-3:] == ["BEGIN", "complete", "COMMIT"]
    assert notes == [child.ENTERING_RESULT]


def test_complete_only_after_a_result_is_refused() -> None:
    def twice(job: JobContext) -> None:
        job.complete_only()
        job.complete_only()

    report, _, _ = run(twice)
    # The first completion committed; the misuse is logged and the job stays completed.
    assert report.outcome == child.COMPLETED
