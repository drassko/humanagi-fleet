"""The plan.route job (F-16 TP §8, §9; plan item 27).

Runs on a plan slot: a 15 s run limit and no retries. It reads the plan row
and, if the plan is still pending, resolves its POIs to the version's nodes,
loads the version and its travel tables (building missing or stale ones
inline), runs the engine and, in one result transaction, writes any tables it
built and then the plan's outcome through `app.route_plan_finish`. Every
failure it can see is written to the plan as `failed` with its reason, so the
job itself completes; the sweep closes plans whose job never got this far.
"""

from __future__ import annotations

import logging
import re
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

from humanagi_db import TenantQuery
from psycopg.types.json import Jsonb

from humanagi_worker.child import JobContext
from humanagi_worker.handlers.registry import AuditNone, Handler, PermanentFailure
from humanagi_worker.logging import event
from humanagi_worker.routes.engine import Ordering, Tables, build_result, plan
from humanagi_worker.routes.store import (
    BuiltRow,
    VersionRows,
    build_row,
    put_row,
    read_tables,
    read_version,
)

AUDIT = AuditNone("a plan is a proposal (F-16 TP §11)")
QUEUE = "plan.route"
TEST_DELAY_MAX_S = 120.0
LEASE_S = 300
"""ADR-0050's fixed lease: a claim sets `lease_until` to now + 300 s, so the claim time is
`lease_until` − 300 s (TP §13's queue wait and child start-up)."""
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

PLAN = """
SELECT r.id::text AS id, r.state, r.site_id::text AS site_id, r.map_id::text AS map_id,
       r.version_id::text AS version_id, r.request, r.requested_at
FROM app.route_plans r WHERE r.id = %s
"""
CURRENT = """
SELECT m.current_version_id::text AS version_id
FROM app.site_maps s JOIN app.maps m ON m.id = s.current_map_id
WHERE s.site_id = %s
"""
POIS = """
SELECT p.poi_id::text AS poi_id, p.node_id, p.name
FROM app.map_pois p WHERE p.version_id = %s AND p.poi_id = ANY(%s::uuid[])
"""
FINISH = "SELECT app.route_plan_finish(%s, %s, %s, %s, %s) AS wrote"


def plan_id_of(data: dict[str, object]) -> str:
    value = data.get("planId")
    if not isinstance(value, str) or not _UUID.match(value):
        raise PermanentFailure("bad_payload")
    return value


@dataclass
class Finish:
    """What `app.route_plan_finish` is called with."""

    outcome: str
    result: dict[str, Any] | None = None
    reason: str | None = None
    detail: dict[str, Any] | None = None
    stats: dict[str, int] = field(default_factory=dict)  # F-17b: for the completion log


def has_locks(request: dict[str, Any]) -> bool:
    """Whether a plan request carries any lock or via-point (F-17b TP §6)."""
    end = request.get("end") or {}
    if end.get("locked") or end.get("via"):
        return True
    return any(s.get("locked") or s.get("via") for s in request.get("stops", []))


@dataclass
class Loaded:
    """Everything the engine needs, read in one transaction."""

    request: dict[str, Any]
    rows: VersionRows | None = None
    tables: Tables | None = None
    stored_status: str | None = None
    poi_nodes: dict[str, int] | None = None
    poi_names: dict[int, str] | None = None
    bad_input: str | None = None


def load(q: TenantQuery, row: dict[str, Any]) -> Loaded:
    request = dict(row["request"])
    out = Loaded(request=request)
    if request.get("order", {}).get("pairs") and has_locks(request):
        # api refuses this (pairs-with-locks); a request that gets here anyway fails (TP §5).
        out.bad_input = "pairs_with_locks"
        return out
    current = q.query(CURRENT, (row["site_id"],))
    if not current or current[0]["version_id"] != row["version_id"]:
        out.bad_input = "version_changed"
        return out
    poi_ids = [str(s["poiId"]).lower() for s in request.get("stops", [])]
    pois = q.query(POIS, (row["version_id"], poi_ids))
    found = {r["poi_id"]: int(r["node_id"]) for r in pois}
    if any(p not in found for p in poi_ids):
        out.bad_input = "poi_moved"
        return out
    out.poi_nodes = found
    out.poi_names = {int(r["node_id"]): r["name"] for r in pois}
    stored = read_tables(q, row["version_id"])
    if stored is not None and stored.fresh:
        out.stored_status = stored.status
        out.tables = stored.tables
        if stored.status == "failed":
            return out
    # The version's docks and node names, and the rows to build missing or stale tables from.
    out.rows = read_version(q, row["version_id"])
    return out


def solve(loaded: Loaded, version: dict[str, Any]) -> Finish:
    """Runs the engine on loaded data; returns the plan's outcome."""
    request = loaded.request
    poi_nodes = loaded.poi_nodes or {}
    stops = [poi_nodes[str(s["poiId"]).lower()] for s in request["stops"]]
    poi_of = {node: poi for poi, node in poi_nodes.items()}
    order = request.get("order", {})
    pairs = [(poi_nodes[a.lower()], poi_nodes[b.lower()]) for a, b in order.get("pairs", [])]
    start = request.get("start", {}).get("nodeId")
    end_req = request.get("end", {})
    end = end_req.get("nodeId")
    locks = [bool(s.get("locked")) for s in request["stops"]]
    vias = [[int(v) for v in s.get("via", [])] for s in request["stops"]]
    end_locked = bool(end_req.get("locked"))
    end_via = [int(v) for v in end_req.get("via", [])]
    stop_intent = {node: (locks[i], vias[i]) for i, node in enumerate(stops)}
    rows = loaded.rows
    assert rows is not None  # noqa: S101 - load() always reads rows when the tables are usable
    names = {**rows.names, **(loaded.poi_names or {})}
    if loaded.tables is None:
        # A too_large graph: no tables, no solve (TP §6).
        ordering = Ordering(None, None, [], [], [], "none", None, 0, "graph_too_large")
    else:
        ordering = plan(
            loaded.tables,
            stops,
            rows.docks,
            start=start,
            end=end,
            kind=str(order.get("kind", "free")),
            pairs=pairs or None,
            locks=locks,
            vias=vias,
            end_locked=end_locked,
            end_via=end_via,
        )
    result = build_result(
        loaded.tables,
        ordering,
        version=version,
        robot_model=str(request["robotModel"]),
        poi_of=poi_of,
        names=names,
        stop_intent=stop_intent,
        # The end-tied chain honoured only when its last stop was planned (TP §6).
        end_intent=(end_locked, end_via)
        if not end_locked or (stops and stops[-1] in ordering.order)
        else None,
    )
    stats = {
        "unit_count": ordering.units,
        "chain_count": ordering.chains,
        "via_count": sum(len(v) for v in vias) + len(end_via),
        "chain_dropped_count": sum(1 for d in ordering.dropped if d.reason == "chain_dropped"),
    }
    if result["outcome"] == "infeasible":
        return Finish("infeasible", result, ordering.reason or "no_reachable_stops", stats=stats)
    return Finish(result["outcome"], result, stats=stats)


def _ms(seconds: float) -> int:
    return max(0, int(seconds * 1000))


def run(job: JobContext, test_hooks: bool = False) -> None:
    plan_id = plan_id_of(job.data)
    started = time.monotonic()
    claimed_at = job.claim.lease_until - timedelta(seconds=LEASE_S)
    startup_ms = _ms((datetime.now(UTC) - claimed_at).total_seconds())
    row = job.read_tx(lambda q: _first(q.query(PLAN, (plan_id,))))
    if row is None or row["state"] != "pending":
        # Superseded, or already closed: nothing to write (ADR-0050 has no cancel).
        job.complete_only()
        return
    requested_at = row.get("requested_at")
    queue_wait_ms = (
        _ms((claimed_at - requested_at).total_seconds())
        if isinstance(requested_at, datetime)
        else None
    )
    delay = job.data.get("testDelayS")
    if test_hooks and isinstance(delay, (int, float)) and 0 < delay <= TEST_DELAY_MAX_S:
        time.sleep(float(delay))

    t_load = time.monotonic()
    loaded = job.read_tx(lambda q: load(q, row))
    load_ms = _ms(time.monotonic() - t_load)
    built: BuiltRow | None = None
    solve_ms: int | None = None
    finish: Finish
    if loaded.bad_input is not None:
        finish = Finish("failed", reason="bad_input", detail={"code": loaded.bad_input})
    elif loaded.stored_status == "failed":
        finish = Finish("failed", reason="tables_failed")
    else:
        try:
            if loaded.tables is None and loaded.stored_status != "too_large":
                assert loaded.rows is not None  # noqa: S101 - read with the plan's version
                t_build = time.monotonic()
                built = build_row(loaded.rows)
                loaded.tables = built.tables
                event(
                    job.log,
                    "travel_tables_built",
                    logging.INFO if built.status != "failed" else logging.WARNING,
                    version_id=row["version_id"],
                    status=built.status,
                    node_count=built.node_count,
                    duration_ms=_ms(time.monotonic() - t_build),
                    inline=True,
                )
            if built is not None and built.status == "failed":
                finish = Finish("failed", reason="tables_failed")
            else:
                version = {
                    "id": row["version_id"],
                    "number": loaded.rows.number if loaded.rows else 0,
                }
                t_solve = time.monotonic()
                finish = solve(loaded, version)
                solve_ms = _ms(time.monotonic() - t_solve)
        except Exception as err:  # noqa: BLE001 - every engine error is written to the plan
            event(
                job.log,
                "plan_engine_error",
                logging.ERROR,
                plan_id=plan_id,
                error_type=type(err).__name__,
            )
            finish = Finish("failed", reason="engine_error")

    def write(q: TenantQuery) -> bool:
        if built is not None:
            put_row(q, row["version_id"], built)
        result = q.query(
            FINISH,
            (
                plan_id,
                finish.outcome,
                _json(finish.result),
                finish.reason,
                _json(finish.detail),
            ),
        )
        return bool(result[0]["wrote"])

    t_write = time.monotonic()
    wrote = job.result_tx(write)
    write_ms = _ms(time.monotonic() - t_write)
    if not wrote:
        event(job.log, "plan_already_closed", plan_id=plan_id)
        return
    result = finish.result or {}
    engine = result.get("engine", {})
    event(
        job.log,
        "plan_completed",
        logging.INFO if finish.outcome != "failed" else logging.WARNING,
        plan_id=plan_id,
        version_id=row["version_id"],
        site_id=row["site_id"],
        outcome=finish.outcome,
        reason=finish.reason,
        solver=engine.get("solver"),
        limit_fired=engine.get("limitFired"),
        stops_requested=len(loaded.request.get("stops", [])),
        stops_planned=sum(1 for s in result.get("stops", []) if s.get("kind") == "poi"),
        stops_dropped=len(result.get("dropped", [])),
        tables_built=built.status if built is not None else None,
        queue_wait_ms=queue_wait_ms,
        startup_ms=startup_ms,
        load_ms=load_ms,
        solve_ms=solve_ms,
        engine_solve_ms=engine.get("solveMs"),
        write_ms=write_ms,
        duration_ms=_ms(time.monotonic() - started),
        **finish.stats,
    )


def _first(rows: list[dict[str, Any]]) -> dict[str, Any] | None:
    return rows[0] if rows else None


def _json(value: dict[str, Any] | None) -> Jsonb | None:
    return None if value is None else Jsonb(value)


def handler(test_hooks: bool = False) -> Handler:
    return Handler(QUEUE, lambda job: run(job, test_hooks), AUDIT)
