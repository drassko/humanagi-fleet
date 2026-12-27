"""The worker's loops and their log lines (F-20a item 48)."""

from __future__ import annotations

import io
from typing import Any

import pytest
from fakes import lines
from humanagi_db import LoopTick

from humanagi_worker import loops
from humanagi_worker.logging import create_logger


def build(
    monkeypatch: pytest.MonkeyPatch, cleanup: Any = None, stats: Any = None
) -> tuple[dict[str, Any], io.StringIO]:
    if cleanup is not None:
        monkeypatch.setattr(loops, "job_cleanup", lambda conn: cleanup)
    if stats is not None:
        monkeypatch.setattr(loops, "job_stats", lambda conn: stats)
    stream = io.StringIO()
    built = {loop.name: loop for loop in loops.build_loops(create_logger("worker", stream))}
    return built, stream


def test_the_registry_has_cleanup_and_stats_with_their_intervals(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    built, _ = build(monkeypatch)
    assert {(n, lp.interval_s, lp.timeout_s) for n, lp in built.items()} == {
        ("jobs.cleanup", 30, 20),
        ("jobs.stats", 60, 20),
        ("maps.poi_links", 60, 50),
        ("routes.plans_sweep", 10, 8),
    }
    # The imports sweep (F-13) deletes objects, so it runs only with a store.
    with_store = loops.build_loops(create_logger("worker", io.StringIO()), object())  # type: ignore[arg-type]
    assert [lp.name for lp in with_store] == [
        "jobs.cleanup",
        "jobs.stats",
        "maps.poi_links",
        "routes.plans_sweep",
        "maps.imports_sweep",
    ]


def test_cleanup_logs_one_dead_line_per_job(monkeypatch: pytest.MonkeyPatch) -> None:
    job = {"job_id": "j1", "tenant_id": "t1", "queue": "test.echo", "correlation_id": "c1"}
    summary = {"expired": [job], "lease_lapsed": [{**job, "job_id": "j2"}], "deleted": 4}
    built, stream = build(monkeypatch, cleanup=summary)
    result = built["jobs.cleanup"].run(None)  # type: ignore[arg-type]
    assert result == {"deleted": 4, "expired": 1, "lease_lapsed": 1}
    dead = lines(stream)
    assert [(d["event"], d["level"], d["dead_reason"], d["job_id"]) for d in dead] == [
        ("dead", "error", "expired", "j1"),
        ("dead", "error", "lease_lapsed", "j2"),
    ]
    assert dead[0]["correlation_id"] == "c1" and "last_error" not in dead[0]


def test_a_skipped_cleanup_logs_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    built, stream = build(monkeypatch, cleanup={"skipped": True})
    assert built["jobs.cleanup"].run(None) == {"skipped": True}  # type: ignore[arg-type]
    assert stream.getvalue() == ""


def test_stats_logs_one_line_per_queue(monkeypatch: pytest.MonkeyPatch) -> None:
    row = {
        "queue": "test.echo",
        "queued": 2,
        "active": 1,
        "dead_total": 0,
        "completed_60s": 5,
        "dead_60s": 0,
        "oldest_due_s": 1.23456,
    }
    built, stream = build(monkeypatch, stats=[row, {**row, "queue": "test.fail"}])
    assert built["jobs.stats"].run(None) == {"queues": 2}  # type: ignore[arg-type]
    out = lines(stream)
    assert [o["queue"] for o in out] == ["test.echo", "test.fail"]
    assert out[0]["event"] == "queue_stats" and out[0]["oldest_due_s"] == 1.235


@pytest.mark.parametrize(
    ("outcome", "level"), [("ran", "info"), ("skipped", "info"), ("failed", "error")]
)
def test_tick_lines(outcome: str, level: str) -> None:
    stream = io.StringIO()
    tick = LoopTick(
        "jobs.cleanup", outcome, 0.012, {"deleted": 1}, "boom" if outcome == "failed" else None
    )  # type: ignore[arg-type]
    loops.tick_logger(create_logger("worker", stream))(tick)
    line = lines(stream)[0]
    assert (line["event"], line["loop"], line["outcome"], line["level"]) == (
        "loop_tick",
        "jobs.cleanup",
        outcome,
        level,
    )
    assert line["duration_ms"] == 12 and line["summary"] == {"deleted": 1}


class _Cursor:
    def __init__(self, row: Any) -> None:
        self.row = row
        self.sql: list[str] = []

    def __enter__(self) -> _Cursor:
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def execute(self, sql: str, params: Any = None) -> None:
        self.sql.append(sql)

    def fetchone(self) -> Any:
        return self.row


class _Conn:
    def __init__(self, row: Any) -> None:
        self.cur = _Cursor(row)

    def cursor(self) -> _Cursor:
        return self.cur


def test_the_plans_sweep_returns_its_counts() -> None:
    from humanagi_worker.routes import plans_sweep

    conn = _Conn(({"closed": {"timeout": 2, "busy": 1}, "deleted": 4},))
    assert plans_sweep.sweep(conn) == {"closed": {"timeout": 2, "busy": 1}, "deleted": 4}  # type: ignore[arg-type]
    assert conn.cur.sql == [plans_sweep.SWEEP]
    assert plans_sweep.sweep(_Conn(({"skipped": True},))) == {"skipped": True}  # type: ignore[arg-type]
