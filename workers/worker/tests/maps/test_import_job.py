"""The map.import job against the fakes (F-13 plan P4; design §2 step 5).

Real reduced fixture C for the cloud and graph; IDs and keys are synthetic.
"""

from __future__ import annotations

import hashlib
import io
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from humanagi_db import JOB_BOOKKEEPING, ClaimedJob
from map_data import MAP_FIXTURES, load_graph
from maps_fakes import MemoryStore, RecordingDb, RecordingJobs

from humanagi_worker.child import ENTERING_RESULT, JobContext
from humanagi_worker.handlers.registry import PermanentFailure
from humanagi_worker.logging import bind_job, create_logger
from humanagi_worker.maps import import_job

TENANT = "11111111-1111-4111-8111-111111111111"
SITE = "22222222-2222-4222-8222-222222222222"
MAP = "33333333-3333-4333-8333-333333333333"
IMPORT = "44444444-4444-4444-8444-444444444444"
PREFIX = f"t/{TENANT}/sites/{SITE}/maps/{MAP}"
INCOMING = f"{PREFIX}/incoming/{IMPORT}.pcd"
CLOUD = (MAP_FIXTURES / "site-c" / "cloud.pcd").read_bytes()
SHA = hashlib.sha256(CLOUD).hexdigest()
BASE = f"{PREFIX}/bases/{SHA}.pcd"
GRAPH_KEY = f"{PREFIX}/graphs/{IMPORT}.json"
GRAPH = (MAP_FIXTURES / "site-c" / "graph.json").read_bytes()
CLAIM = ClaimedJob(
    "55555555-5555-4555-8555-555555555555",
    TENANT,
    "map.import",
    1,
    "66666666-6666-4666-8666-666666666666",
    datetime(2026, 12, 23, tzinfo=UTC),
    "req-1",
)


def route_rows(dx: float = 0.0) -> dict[str, Any]:
    return {
        "nodes": [
            {"node_id": n["id"], "x": n["pose"]["x"] + dx, "y": n["pose"]["y"], "z": n["pose"]["z"]}
            for n in load_graph("site-c")["graph"]
        ],
        "edges": [],
    }


def import_row(**over: Any) -> dict[str, Any]:
    row = {
        "id": IMPORT,
        "tenant_id": TENANT,
        "site_id": SITE,
        "map_id": MAP,
        "state": "verifying",
        "incoming_key": INCOMING,
        "pcd_sha256": SHA,
        "pcd_size": len(CLOUD),
        "pcd_points": 138_882,
        "graph_bytes": GRAPH,
        "route_rows": route_rows(),
        "current_base_key": None,
    }
    row.update(over)
    return row


def run(
    row: dict[str, Any] | None,
    store: MemoryStore,
    number: int | None = 1,
    data: dict[str, Any] | None = None,
    log: io.StringIO | None = None,
) -> tuple[RecordingDb, list[str]]:
    def respond(sql: str, params: tuple[Any, ...]) -> list[dict[str, Any]] | None:
        if sql == import_job.READ_IMPORT:
            return [row] if row is not None else []
        if sql == import_job.COMMIT:
            return [{"number": number}]
        if sql == import_job.PENDING_GRID:
            return [{"id": "77777777-7777-4777-8777-777777777777"}]
        if sql == import_job.FAIL:
            return [{"done": True}]
        if sql == import_job.FAILURE_REASON:
            return [{"failure_reason": "map_on_other_site"}]
        return None

    db = RecordingDb(respond)
    notes: list[str] = []
    ctx = JobContext(
        CLAIM,
        data if data is not None else {"importId": IMPORT, "requestedBy": TENANT},
        import_job.HANDLER,
        db,  # type: ignore[arg-type]
        RecordingJobs(db),  # type: ignore[arg-type]
        store,  # type: ignore[arg-type]
        bind_job(create_logger("worker", log if log is not None else io.StringIO()), CLAIM),
        notes.append,
    )
    import_job.run(ctx)
    assert ctx.result_started
    return db, notes


def test_a_new_cloud_is_copied_verified_and_committed_with_its_grid_queued() -> None:
    store = MemoryStore({INCOMING: CLOUD})
    db, notes = run(import_row(), store)
    assert store.calls == [("copy", BASE), ("get", BASE), ("put", GRAPH_KEY)]
    assert store.objects[BASE] == CLOUD and store.objects[GRAPH_KEY] == GRAPH
    # The incoming object is the sweep's to delete.
    assert INCOMING in store.objects
    assert db.names() == [
        "BEGIN",
        "SELECT i.id::text AS",
        "COMMIT",
        "BEGIN",
        "job_complete",
        "UPDATE app.map_imports SET",
        "map_import_commit",
        "SELECT g.id::text AS",
        "enqueue",
        "COMMIT",
    ]
    assert db.txs[0] == {"read_only": True}
    assert "actions" in db.txs[1] and "audit_exempt" not in db.txs[1]
    commit = dict(db.calls)["map_import_commit"]
    base = json.loads(commit[1])
    assert (
        base["object_key"] == BASE and base["size"] == len(CLOUD) and base["point_count"] == 138_882
    )
    assert base["graph_file_key"] == GRAPH_KEY
    queue, data, options = dict(db.calls)["enqueue"]
    assert (queue, data) == ("map.grid", {"gridId": "77777777-7777-4777-8777-777777777777"})
    assert options == {"unique_key": "map-grid:77777777-7777-4777-8777-777777777777"}
    assert notes == [ENTERING_RESULT]


def test_the_current_maps_cloud_is_read_in_place_and_no_grid_is_queued() -> None:
    store = MemoryStore({BASE: CLOUD})
    db, _ = run(import_row(incoming_key=None, current_base_key=BASE), store)
    assert store.calls == [("get", BASE), ("put", GRAPH_KEY)]
    assert "enqueue" not in db.names()


@pytest.mark.parametrize(
    ("objects", "reason"),
    [
        ({}, "upload_mismatch"),  # nothing was uploaded
        ({INCOMING: CLOUD[:-1] + b"\x00"}, "upload_mismatch"),  # one byte differs
        ({INCOMING: CLOUD + b"\x00" * 12}, "upload_mismatch"),  # longer than declared
    ],
)
def test_a_refused_upload_fails_the_import_and_deletes_what_it_created(
    objects: dict[str, bytes], reason: str
) -> None:
    store = MemoryStore(objects)
    db, _ = run(import_row(), store)
    assert BASE not in store.objects and GRAPH_KEY not in store.objects
    fail = dict(db.calls)["map_import_fail"]
    assert fail[1] == reason
    assert "map_import_commit" not in db.names()
    assert db.names()[-3:] == ["job_complete", "map_import_fail", "COMMIT"]


def test_a_graph_in_another_frame_fails_with_frame_mismatch() -> None:
    store = MemoryStore({INCOMING: CLOUD})
    db, _ = run(import_row(route_rows=route_rows(dx=500.0)), store)
    fail = dict(db.calls)["map_import_fail"]
    assert fail[1] == "frame_mismatch"
    assert len(json.loads(fail[2])["nodes"]) == 38
    assert BASE not in store.objects


def test_a_cloud_with_another_point_count_than_declared_is_pcd_invalid() -> None:
    store = MemoryStore({INCOMING: CLOUD})
    db, _ = run(import_row(pcd_points=100), store)
    assert dict(db.calls)["map_import_fail"][1] == "pcd_invalid"


def test_a_site_check_failing_at_commit_deletes_the_new_objects() -> None:
    store = MemoryStore({INCOMING: CLOUD})
    log = io.StringIO()
    db, _ = run(import_row(), store, number=None, log=log)
    assert "map_import_commit" in db.names() and "enqueue" not in db.names()
    assert BASE not in store.objects and GRAPH_KEY not in store.objects
    # The log line carries the site's code, as the import row does (§2 step 5.3, §13).
    [line] = [json.loads(x) for x in log.getvalue().splitlines() if "maps.import.failed" in x]
    assert line["reason"] == "map_on_other_site" and line["site_id"] == import_row()["site_id"]


@pytest.mark.parametrize("state", ["committed", "failed", "cancelled", "expired"])
def test_a_retry_of_an_ended_import_only_completes_the_job(state: str) -> None:
    store = MemoryStore({INCOMING: CLOUD})
    db, notes = run(import_row(state=state), store)
    assert store.calls == []
    assert db.names()[-3:] == ["BEGIN", "job_complete", "COMMIT"]
    assert db.txs[-1] == {"audit_exempt": JOB_BOOKKEEPING}
    assert notes == [ENTERING_RESULT]


def test_a_failed_delete_raises_so_the_job_retries_before_failing_the_import() -> None:
    store = MemoryStore({INCOMING: CLOUD[:-1] + b"\x00"})
    store.fail_delete = {BASE}
    with pytest.raises(Exception, match="InternalError"):
        run(import_row(), store)


@pytest.mark.parametrize("data", [{}, {"importId": "nope"}, {"importId": 7}])
def test_a_bad_payload_is_permanent(data: dict[str, Any]) -> None:
    with pytest.raises(PermanentFailure, match="bad_payload"):
        run(import_row(), MemoryStore(), data=data)


def test_the_fixture_path_exists() -> None:
    assert Path(MAP_FIXTURES / "site-c" / "cloud.pcd").is_file()
