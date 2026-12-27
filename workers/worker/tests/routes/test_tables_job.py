"""The routes.tables job against the fakes (F-16 plan item 20).

Synthetic test data: IDs; the graph is site C's real reduced fixture, and the small
graphs are synthetic (route_graphs.py).
"""

from __future__ import annotations

import io
from datetime import UTC, datetime
from typing import Any

import psycopg
import pytest
from humanagi_db import ClaimedJob
from maps_fakes import RecordingDb, RecordingJobs
from route_graphs import site_rows

from humanagi_worker.child import JobContext
from humanagi_worker.handlers.registry import PermanentFailure
from humanagi_worker.logging import bind_job, create_logger
from humanagi_worker.routes import store, tables_job
from humanagi_worker.routes.engine import decode
from humanagi_worker.routes.engine.space import MAX_NODES

TENANT = "11111111-1111-4111-8111-111111111111"
VERSION = "22222222-2222-4222-8222-222222222222"
CLAIM = ClaimedJob(
    "55555555-5555-4555-8555-555555555555",
    TENANT,
    "routes.tables",
    1,
    "66666666-6666-4666-8666-666666666666",
    datetime(2026, 12, 27, tzinfo=UTC),
    "req-1",
)


def responder(
    nodes: list[dict[str, Any]], edges: list[dict[str, Any]], stored: dict[str, Any] | None
):  # type: ignore[no-untyped-def]
    def respond(sql: str, params: tuple[Any, ...]) -> list[dict[str, Any]] | None:
        if sql == store.TABLES:
            return [stored] if stored else []
        if sql == store.VERSION:
            return [
                {
                    "id": VERSION,
                    "number": 4,
                    "settings": {"assumed_robot_speed_mps": 0.5},
                    "edge_settings": [],
                }
            ]
        if sql == store.NODES:
            return [
                {"node_id": n["id"], "neighbors": n["neighbors"], "dock": False, "name": None}
                for n in nodes
            ]
        if sql == store.EDGES:
            return edges
        if sql == store.PUT:
            return [{"wrote": True}]
        return None

    return respond


def run(db: RecordingDb, data: dict[str, Any] | None = None) -> None:
    ctx = JobContext(
        CLAIM,
        data if data is not None else {"versionId": VERSION},
        tables_job.HANDLER,
        db,  # type: ignore[arg-type]
        RecordingJobs(db),  # type: ignore[arg-type]
        None,
        bind_job(create_logger("worker", io.StringIO()), CLAIM),
        lambda _: None,
    )
    tables_job.run(ctx)


def puts(db: RecordingDb) -> list[tuple[Any, ...]]:
    return [p for name, p in db.calls if name == "route_tables_put"]


def test_writes_ready_tables_for_site_c() -> None:
    nodes, edges, _ = site_rows("site-c")
    db = RecordingDb(responder(nodes, edges, None))
    run(db)
    [(version, engine, status, count, blob, error)] = puts(db)
    assert (version, engine, status, count, error) == (VERSION, 1, "ready", len(nodes), None)
    assert decode(blob).node_ids == sorted(n["id"] for n in nodes)


def test_writes_too_large_above_the_node_limit() -> None:
    nodes = [{"id": i, "neighbors": []} for i in range(MAX_NODES + 1)]
    db = RecordingDb(responder(nodes, [], None))
    run(db)
    [(_, _, status, count, blob, _)] = puts(db)
    assert (status, count, blob) == ("too_large", MAX_NODES + 1, None)


def test_a_deterministic_build_error_writes_failed() -> None:
    nodes = [{"id": 0, "neighbors": [1]}, {"id": 1, "neighbors": [0]}]
    bad_edges = [
        {"node_a": 0, "node_b": 1, "length_m": "x", "direction": "both", "cost_factor": None}
    ]
    db = RecordingDb(responder(nodes, bad_edges, None))
    run(db)
    [(_, _, status, _, blob, error)] = puts(db)
    assert (status, blob, error) == ("failed", None, "ValueError")


def test_a_fresh_row_is_left_alone_and_a_stale_one_is_rebuilt() -> None:
    nodes, edges, _ = site_rows("site-c")
    fresh = {
        "engine_version": 1,
        "status": "too_large",
        "node_count": 1,
        "tables": None,
        "error_code": None,
    }
    db = RecordingDb(responder(nodes, edges, fresh))
    run(db)
    assert puts(db) == []
    stale = {**fresh, "engine_version": 0}
    db = RecordingDb(responder(nodes, edges, stale))
    run(db)
    assert len(puts(db)) == 1


def test_a_bad_payload_is_permanent() -> None:
    with pytest.raises(PermanentFailure):
        tables_job.version_id_of({"versionId": "nope"})


def test_an_io_error_raises_for_retry_and_writes_no_row() -> None:
    nodes, edges, _ = site_rows("site-c")
    respond = responder(nodes, edges, None)

    def flaky(sql: str, params: tuple[Any, ...]) -> list[dict[str, Any]] | None:
        if sql == store.EDGES:
            raise psycopg.OperationalError("connection lost")
        return respond(sql, params)

    db = RecordingDb(flaky)
    with pytest.raises(psycopg.OperationalError):
        run(db)
    # No failed row: an I/O error is not a property of the graph, so the queue retries it.
    assert puts(db) == []
    assert "job_complete" not in db.names()
