"""The map.publish job against the fakes (F-15a plan item 27; design §5, §8).

Real reduced fixture A for the graph, the display grid and the ground index
(CLAUDE.md §5.2); IDs, keys and hashes are synthetic.
"""

from __future__ import annotations

import hashlib
import io
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from humanagi_db import ClaimedJob
from map_data import load_graph
from maps_fakes import MemoryStore, RecordingDb, RecordingJobs

from humanagi_worker.child import JobContext
from humanagi_worker.handlers.registry import PermanentFailure
from humanagi_worker.logging import bind_job, create_logger
from humanagi_worker.maps import publish_job
from humanagi_worker.maps.grid import Edge, Grid, build_grid
from humanagi_worker.maps.pcd import read_pcd
from humanagi_worker.maps.probe import Node

TENANT = "11111111-1111-4111-8111-111111111111"
SITE = "22222222-2222-4222-8222-222222222222"
MAP = "33333333-3333-4333-8333-333333333333"
PUBLISH = "44444444-4444-4444-8444-444444444444"
VERSION = "88888888-8888-4888-8888-888888888888"
PREFIX = f"t/{TENANT}/sites/{SITE}/maps/{MAP}"
GRAPH_KEY = f"{PREFIX}/graphs/{VERSION}.json"
GRID_KEY = f"{PREFIX}/grids/g.png"
GROUND_KEY = f"{PREFIX}/grids/g-ground.bin"
FILE = b'{"graph": []}\n'
CLAIM = ClaimedJob(
    "55555555-5555-4555-8555-555555555555",
    TENANT,
    "map.publish",
    1,
    "66666666-6666-4666-8666-666666666666",
    datetime(2026, 12, 26, tzinfo=UTC),
    "req-1",
)


@pytest.fixture(scope="module")
def grid_a(map_fixtures: Path) -> Grid:
    g = load_graph("site-a")["graph"]
    nodes = [Node(n["id"], n["pose"]["x"], n["pose"]["y"], n["pose"]["z"]) for n in g]
    pairs = sorted({(min(n["id"], m), max(n["id"], m)) for n in g for m in n["neighbors"]})
    points = read_pcd((map_fixtures / "site-a" / "cloud.pcd").open("rb")).points
    return build_grid(points, nodes, [Edge(a, b) for a, b in pairs])


def rows_a(extra: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    g = load_graph("site-a")["graph"]
    nodes = [
        {
            "node_id": n["id"],
            "x": n["pose"]["x"],
            "y": n["pose"]["y"],
            "z": n["pose"]["z"],
            "z_source": "robot",
        }
        for n in g
    ]
    edges = sorted(
        {(min(n["id"], m), max(n["id"], m)) for n in g for m in n["neighbors"]},
    )
    return {
        "nodes": nodes + (extra or []),
        "edges": [{"node_a": a, "node_b": b} for a, b in edges],
    }


def publish_row(grid: Grid, **over: Any) -> dict[str, Any]:
    row = {
        "id": PUBLISH,
        "tenant_id": TENANT,
        "site_id": SITE,
        "map_id": MAP,
        "version_id": VERSION,
        "state": "queued",
        "graph_bytes": FILE,
        "graph_sha256": hashlib.sha256(FILE).hexdigest(),
        "rows": rows_a(),
        "grid_key": GRID_KEY,
        "ground_key": GROUND_KEY,
        "width": grid.width,
        "height": grid.height,
        "resolution_m": grid.resolution_m,
        "origin_x": grid.origin_x,
        "origin_y": grid.origin_y,
    }
    row.update(over)
    return row


def store_for(grid: Grid) -> MemoryStore:
    return MemoryStore({GRID_KEY: grid.png(), GROUND_KEY: grid.ground_index()})


def run(
    row: dict[str, Any] | None,
    store: MemoryStore,
    number: int | None = 7,
    data: dict[str, Any] | None = None,
    log: io.StringIO | None = None,
) -> RecordingDb:
    def respond(sql: str, params: tuple[Any, ...]) -> list[dict[str, Any]] | None:
        if sql == publish_job.READ_PUBLISH:
            return [row] if row is not None else []
        if sql == publish_job.COMMIT:
            return [{"number": number}]
        if sql == publish_job.FAIL:
            return [{"done": True}]
        if sql == publish_job.FAILURE_REASON:
            return [{"failure_reason": "map_changed"}]
        return None

    db = RecordingDb(respond)
    ctx = JobContext(
        CLAIM,
        data if data is not None else {"publishId": PUBLISH},
        publish_job.HANDLER,
        db,  # type: ignore[arg-type]
        RecordingJobs(db),  # type: ignore[arg-type]
        store,  # type: ignore[arg-type]
        bind_job(create_logger("worker", log if log is not None else io.StringIO()), CLAIM),
        lambda _: None,
    )
    publish_job.run(ctx)
    return db


def test_stores_reads_back_and_commits_with_the_grid_warnings(grid_a: Grid) -> None:
    store = store_for(grid_a)
    db = run(publish_row(grid_a), store)
    assert store.objects[GRAPH_KEY] == FILE
    commit = dict(db.calls)["map_publish_commit"]
    assert commit[0] == PUBLISH and commit[1] == GRAPH_KEY
    warnings = json.loads(commit[2])
    # Site A's real grid: the robot's own nodes are reached, and every warning is a grid rule.
    assert {w["rule"] for w in warnings} <= {
        "grid_node_occupied",
        "grid_node_unknown",
        "grid_edge_occupied",
    }
    assert all(w["severity"] == "warning" for w in warnings)
    assert not any(w["rule"] == "grid_node_unknown" for w in warnings)
    assert "map_publish_fail" not in db.names()
    assert db.txs[1].get("actions") is not None
    # F-16: the new version's travel tables are enqueued in the same result transaction.
    queue, data, options = dict(db.calls)["enqueue"]
    assert queue == "routes.tables"
    assert options["unique_key"] == f"route-tables:{data['versionId']}"


def test_a_retry_of_an_ended_publish_only_completes_the_job(grid_a: Grid) -> None:
    db = run(publish_row(grid_a, state="committed"), store_for(grid_a))
    assert "map_publish_commit" not in db.names() and "map_publish_fail" not in db.names()


def test_a_read_back_mismatch_fails_the_publish_and_deletes_nothing(grid_a: Grid) -> None:
    store = store_for(grid_a)
    db = run(publish_row(grid_a, graph_sha256="0" * 64), store)
    fail = dict(db.calls)["map_publish_fail"]
    assert fail[1] == "read_back_mismatch"
    assert GRAPH_KEY in store.objects  # the sweep's clean-up deletes it
    assert "map_publish_commit" not in db.names()


def test_a_node_placed_outside_the_scan_fails_with_no_ground(grid_a: Grid) -> None:
    outside = {"node_id": 9000, "x": 500.0, "y": 500.0, "z": 0.0, "z_source": "ground_index"}
    db = run(publish_row(grid_a, rows=rows_a([outside])), store_for(grid_a))
    fail = dict(db.calls)["map_publish_fail"]
    assert fail[1] == "no_ground"
    assert json.loads(fail[2])["nodes"] == [9000]


def test_a_robot_node_outside_the_scan_is_not_checked(grid_a: Grid) -> None:
    outside = {"node_id": 9000, "x": 500.0, "y": 500.0, "z": 0.0, "z_source": "robot"}
    db = run(publish_row(grid_a, rows=rows_a([outside])), store_for(grid_a))
    assert "map_publish_fail" not in db.names()
    warnings = json.loads(dict(db.calls)["map_publish_commit"][2])
    assert {"rule": "grid_node_unknown", "id": "node:9000"}.items() <= {
        k: v for w in warnings if w["id"] == "node:9000" for k, v in w.items()
    }.items()


def test_a_platform_node_on_scanned_ground_passes(grid_a: Grid) -> None:
    g = {n["id"]: n for n in load_graph("site-a")["graph"]}
    near = g[3]["pose"]
    placed = {
        "node_id": 9001,
        "x": near["x"] + 0.3,
        "y": near["y"],
        "z": near["z"],
        "z_source": "ground_index",
    }
    db = run(publish_row(grid_a, rows=rows_a([placed])), store_for(grid_a))
    assert "map_publish_fail" not in db.names()


def test_without_a_ground_index_a_platform_node_fails_ground_index_missing(grid_a: Grid) -> None:
    placed = {"node_id": 9001, "x": 1.0, "y": 0.0, "z": 0.0, "z_source": "ground_index"}
    db = run(publish_row(grid_a, rows=rows_a([placed]), ground_key=None), store_for(grid_a))
    assert dict(db.calls)["map_publish_fail"][1] == "ground_index_missing"


def test_a_commit_that_finds_the_site_changed_logs_its_reason(grid_a: Grid) -> None:
    log = io.StringIO()
    run(publish_row(grid_a), store_for(grid_a), number=None, log=log)
    [line] = [json.loads(x) for x in log.getvalue().splitlines() if "maps.publish.failed" in x]
    assert line["reason"] == "map_changed"


def test_a_refused_commit_enqueues_no_tables(grid_a: Grid) -> None:
    db = run(publish_row(grid_a), store_for(grid_a), number=None)
    assert "enqueue" not in db.names()


def test_without_a_ready_grid_there_are_no_grid_warnings(grid_a: Grid) -> None:
    db = run(publish_row(grid_a, grid_key=None, ground_key=None), store_for(grid_a))
    assert json.loads(dict(db.calls)["map_publish_commit"][2]) == []


def test_a_bad_payload_is_permanent() -> None:
    with pytest.raises(PermanentFailure):
        publish_job.publish_id_of({"publishId": "x"})
