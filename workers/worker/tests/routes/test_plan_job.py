"""The plan.route job against the fakes (F-16 plan item 31).

Synthetic test data: IDs, POI ids and names; the graph is site C's real reduced fixture, and
the small graphs are synthetic.
"""

from __future__ import annotations

import io
import json
from datetime import UTC, datetime
from typing import Any

import pytest
from humanagi_db import ClaimedJob
from maps_fakes import RecordingDb, RecordingJobs
from route_graphs import site_rows

from humanagi_worker.child import JobContext
from humanagi_worker.handlers.registry import PermanentFailure
from humanagi_worker.logging import bind_job, create_logger
from humanagi_worker.routes import plan_job, store
from humanagi_worker.routes.engine import build_tables, encode
from humanagi_worker.routes.engine.space import MAX_NODES
from humanagi_worker.routes.store import space_of

TENANT = "11111111-1111-4111-8111-111111111111"
SITE = "33333333-3333-4333-8333-333333333333"
MAP = "44444444-4444-4444-8444-444444444444"
VERSION = "22222222-2222-4222-8222-222222222222"
PLAN = "77777777-7777-4777-8777-777777777777"
POI_A = "70000000-0000-4000-8000-00000000000a"
POI_B = "70000000-0000-4000-8000-00000000000b"
CLAIM = ClaimedJob(
    "55555555-5555-4555-8555-555555555555",
    TENANT,
    "plan.route",
    1,
    "66666666-6666-4666-8666-666666666666",
    datetime(2026, 12, 27, tzinfo=UTC),  # lease_until: claimed at 2026-12-26 23:55
    "req-1",
)
REQUEST = {
    "mapVersion": 4,
    "robotModel": "GO2-W",
    "stops": [{"poiId": POI_A}, {"poiId": POI_B}],
    "order": {"kind": "free"},
}


class World:
    def __init__(
        self,
        nodes: list[dict[str, Any]],
        edges: list[dict[str, Any]],
        *,
        state: str = "pending",
        current: str = VERSION,
        pois: dict[str, int] | None = None,
        stored: dict[str, Any] | None = None,
        wrote: bool = True,
        request: dict[str, Any] | None = None,
    ) -> None:
        self.nodes, self.edges = nodes, edges
        self.state, self.current = state, current
        self.pois = {POI_A: 6, POI_B: 9} if pois is None else pois
        self.stored, self.wrote = stored, wrote
        self.request = REQUEST if request is None else request

    def respond(self, sql: str, params: tuple[Any, ...]) -> list[dict[str, Any]] | None:
        if sql == plan_job.PLAN:
            return [
                {
                    "id": PLAN,
                    "state": self.state,
                    "site_id": SITE,
                    "map_id": MAP,
                    "version_id": VERSION,
                    "request": self.request,
                    "requested_at": datetime(2026, 12, 26, 23, 55, tzinfo=UTC),
                }
            ]
        if sql == plan_job.CURRENT:
            return [{"version_id": self.current}]
        if sql == plan_job.POIS:
            wanted = params[1]
            return [
                {"poi_id": p, "node_id": n, "name": f"POI {n}"}
                for p, n in self.pois.items()
                if p in wanted
            ]
        if sql == store.TABLES:
            return [self.stored] if self.stored else []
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
                for n in self.nodes
            ]
        if sql == store.EDGES:
            return self.edges
        if sql == store.PUT:
            return [{"wrote": True}]
        if sql == plan_job.FINISH:
            return [{"wrote": self.wrote}]
        return None


def run(db: RecordingDb, data: dict[str, Any] | None = None, hooks: bool = False) -> str:
    stream = io.StringIO()
    handler = plan_job.handler(test_hooks=hooks)
    ctx = JobContext(
        CLAIM,
        data if data is not None else {"planId": PLAN},
        handler,
        db,  # type: ignore[arg-type]
        RecordingJobs(db),  # type: ignore[arg-type]
        None,
        bind_job(create_logger("worker", stream), CLAIM),
        lambda _: None,
    )
    plan_job.run(ctx, hooks)
    return stream.getvalue()


def finishes(db: RecordingDb) -> list[tuple[Any, ...]]:
    return [p for name, p in db.calls if name == "route_plan_finish"]


def puts(db: RecordingDb) -> list[tuple[Any, ...]]:
    return [p for name, p in db.calls if name == "route_tables_put"]


def obj(value: Any) -> Any:
    """A Jsonb parameter's object."""
    return None if value is None else value.obj


def site_c() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    nodes, edges, _ = site_rows("site-c")
    return nodes, edges


def ready_row(nodes: list[dict[str, Any]], edges: list[dict[str, Any]]) -> dict[str, Any]:
    rows = store.VersionRows(VERSION, 4, {"assumed_robot_speed_mps": 0.5}, [], nodes, edges)
    blob = encode(build_tables(space_of(rows)))
    return {
        "engine_version": 1,
        "status": "ready",
        "node_count": len(nodes),
        "tables": blob,
        "error_code": None,
    }


def test_plans_on_stored_tables_and_finishes_once_in_the_result_transaction() -> None:
    nodes, edges = site_c()
    db = RecordingDb(World(nodes, edges, stored=ready_row(nodes, edges)).respond)
    log = run(db)
    [(plan, outcome, result, reason, detail)] = finishes(db)
    assert (plan, reason, obj(detail)) == (PLAN, None, None)
    assert outcome in ("ok", "ok_with_warnings")
    res = obj(result)
    assert res["outcome"] == outcome
    assert [s["poiId"] for s in res["stops"] if s["kind"] == "poi"] in (
        [POI_A, POI_B],
        [POI_B, POI_A],
    )
    assert puts(db) == []
    # The finish is the last statement before the commit of the one result transaction.
    assert db.names()[-4:] == ["BEGIN", "job_complete", "route_plan_finish", "COMMIT"]
    assert '"event": "plan_completed"' in log


def test_missing_tables_are_built_inline_and_written_before_the_finish() -> None:
    nodes, edges = site_c()
    db = RecordingDb(World(nodes, edges).respond)
    run(db)
    [(_, _, status, _, blob, _)] = puts(db)
    assert status == "ready" and blob is not None
    names = db.names()
    assert names.index("route_tables_put") < names.index("route_plan_finish")
    # Both in the result transaction: no COMMIT between them.
    between = names[names.index("route_tables_put") : names.index("route_plan_finish")]
    assert "COMMIT" not in between
    [(_, outcome, _, _, _)] = finishes(db)
    assert outcome in ("ok", "ok_with_warnings")


def test_a_superseded_plan_completes_without_planning_or_writing() -> None:
    nodes, edges = site_c()
    db = RecordingDb(World(nodes, edges, state="failed").respond)
    run(db)
    assert finishes(db) == [] and puts(db) == []
    assert "job_complete" in db.names()


@pytest.mark.parametrize(
    ("world", "code"),
    [
        ({"current": "99999999-9999-4999-8999-999999999999"}, "version_changed"),
        ({"pois": {POI_A: 6}}, "poi_moved"),
    ],
)
def test_bad_input_is_written_as_failed_with_its_code(world: dict[str, Any], code: str) -> None:
    nodes, edges = site_c()
    db = RecordingDb(World(nodes, edges, **world).respond)
    run(db)
    [(_, outcome, result, reason, detail)] = finishes(db)
    assert (outcome, result, reason, obj(detail)) == ("failed", None, "bad_input", {"code": code})


def test_a_failed_tables_row_fails_the_plan() -> None:
    nodes, edges = site_c()
    failed = {
        "engine_version": 1,
        "status": "failed",
        "node_count": 3,
        "tables": None,
        "error_code": "ValueError",
    }
    db = RecordingDb(World(nodes, edges, stored=failed).respond)
    run(db)
    assert finishes(db)[0][1:4] == ("failed", None, "tables_failed")


def test_tables_that_fail_to_build_inline_are_written_and_fail_the_plan() -> None:
    nodes = [{"id": 6, "neighbors": [9]}, {"id": 9, "neighbors": [6]}]
    bad = [{"node_a": 6, "node_b": 9, "length_m": "x", "direction": "both", "cost_factor": None}]
    db = RecordingDb(World(nodes, bad).respond)
    run(db)
    assert puts(db)[0][2] == "failed"
    assert finishes(db)[0][1:4] == ("failed", None, "tables_failed")


def test_a_graph_too_large_is_infeasible() -> None:
    nodes = [{"id": i, "neighbors": []} for i in range(MAX_NODES + 1)]
    db = RecordingDb(World(nodes, []).respond)
    run(db)
    assert puts(db)[0][2] == "too_large"
    [(_, outcome, result, reason, _)] = finishes(db)
    assert (outcome, reason) == ("infeasible", "graph_too_large")
    assert obj(result)["engine"]["solver"] == "none"


def test_an_engine_exception_is_written_as_engine_error(monkeypatch: pytest.MonkeyPatch) -> None:
    nodes, edges = site_c()

    def boom(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("solver crashed")

    monkeypatch.setattr(plan_job, "plan", boom)
    db = RecordingDb(World(nodes, edges, stored=ready_row(nodes, edges)).respond)
    log = run(db)
    assert finishes(db)[0][1:4] == ("failed", None, "engine_error")
    assert "solver crashed" not in log  # the error type is logged, never its text


def test_no_home_is_infeasible_with_its_reason() -> None:
    nodes = [{"id": 6, "neighbors": [9]}, {"id": 9, "neighbors": [6]}]
    edges = [{"node_a": 6, "node_b": 9, "length_m": 1.0, "direction": "both", "cost_factor": None}]
    db = RecordingDb(World(nodes, edges).respond)
    run(db)
    [(_, outcome, _, reason, _)] = finishes(db)
    assert (outcome, reason) == ("infeasible", "no_home")


def test_a_plan_closed_meanwhile_logs_and_completes() -> None:
    nodes, edges = site_c()
    db = RecordingDb(World(nodes, edges, stored=ready_row(nodes, edges), wrote=False).respond)
    log = run(db)
    assert '"event": "plan_already_closed"' in log
    assert '"event": "plan_completed"' not in log


def test_the_test_delay_needs_the_hooks(monkeypatch: pytest.MonkeyPatch) -> None:
    slept: list[float] = []
    monkeypatch.setattr(plan_job.time, "sleep", slept.append)
    nodes, edges = site_c()
    db = RecordingDb(World(nodes, edges, stored=ready_row(nodes, edges)).respond)
    run(db, {"planId": PLAN, "testDelayS": 3}, hooks=False)
    assert slept == []
    db = RecordingDb(World(nodes, edges, stored=ready_row(nodes, edges)).respond)
    run(db, {"planId": PLAN, "testDelayS": 3}, hooks=True)
    assert slept == [3.0]


def test_a_bad_payload_is_permanent() -> None:
    with pytest.raises(PermanentFailure):
        plan_job.plan_id_of({"planId": "nope"})


def test_plan_completed_carries_ids_stop_counts_and_stage_durations() -> None:
    nodes, edges = site_c()
    db = RecordingDb(World(nodes, edges, stored=ready_row(nodes, edges)).respond)
    done = [json.loads(x) for x in run(db).splitlines() if '"plan_completed"' in x][0]
    assert (done["plan_id"], done["version_id"]) == (PLAN, VERSION)
    assert (done["stops_requested"], done["stops_planned"], done["stops_dropped"]) == (2, 2, 0)
    for stage in ("queue_wait_ms", "startup_ms", "load_ms", "solve_ms", "write_ms"):
        assert isinstance(done[stage], int) and done[stage] >= 0, stage
    # Claimed at lease_until − 300 s = 2026-12-26 23:55, the plan was requested then too.
    assert done["queue_wait_ms"] == 0


def test_an_inline_build_logs_travel_tables_built() -> None:
    nodes, edges = site_c()
    built = [
        json.loads(x)
        for x in run(RecordingDb(World(nodes, edges).respond)).splitlines()
        if '"travel_tables_built"' in x
    ]
    assert len(built) == 1
    assert (built[0]["status"], built[0]["node_count"], built[0]["inline"]) == (
        "ready",
        len(nodes),
        True,
    )
    assert isinstance(built[0]["duration_ms"], int)


# --- F-17b: locks and via-points ----------------------------------------------------


def _via_node(nodes: list[dict[str, Any]], edges: list[dict[str, Any]]) -> int:
    """A site C node, other than the stops and home, reachable both ways from both stops."""
    from humanagi_worker.routes.engine import path

    rows = store.VersionRows(VERSION, 4, {"assumed_robot_speed_mps": 0.5}, [], nodes, edges)
    tables = build_tables(space_of(rows))
    for n in tables.node_ids:
        if n in (0, 6, 9):
            continue
        if all(path(tables, a, b) for a, b in [(6, n), (n, 9), (9, n), (n, 6)]):
            return int(n)
    raise AssertionError("no via node")


def test_a_locked_request_plans_its_chain_and_echoes_it() -> None:
    nodes, edges = site_c()
    via = _via_node(nodes, edges)
    request = {
        **REQUEST,
        "stops": [{"poiId": POI_A}, {"poiId": POI_B, "locked": True, "via": [via]}],
    }
    db = RecordingDb(World(nodes, edges, stored=ready_row(nodes, edges), request=request).respond)
    log = run(db)
    [(_, outcome, result, _, _)] = finishes(db)
    assert outcome in ("ok", "ok_with_warnings")
    res = obj(result)
    pois = [s for s in res["stops"] if s["kind"] == "poi"]
    assert [(s["poiId"], s["locked"], s["via"]) for s in pois] == [
        (POI_A, False, []),
        (POI_B, True, [via]),
    ]
    assert via in res["legs"][1]["nodes"]
    assert res["engine"]["chains"] is True
    done = [json.loads(x) for x in log.splitlines() if '"plan_completed"' in x][0]
    assert (done["unit_count"], done["chain_count"], done["via_count"]) == (1, 1, 1)
    assert done["chain_dropped_count"] == 0


def test_pairs_with_locks_fail_as_bad_input() -> None:
    nodes, edges = site_c()
    request = {
        **REQUEST,
        "stops": [{"poiId": POI_A}, {"poiId": POI_B, "locked": True}],
        "order": {"kind": "partial", "pairs": [[POI_A, POI_B]]},
    }
    db = RecordingDb(World(nodes, edges, request=request).respond)
    run(db)
    [(_, outcome, result, reason, detail)] = finishes(db)
    assert (outcome, obj(result), reason, obj(detail)) == (
        "failed",
        None,
        "bad_input",
        {"code": "pairs_with_locks"},
    )
