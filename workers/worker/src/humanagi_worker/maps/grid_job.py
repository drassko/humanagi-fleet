"""The map.grid job (F-13 design §8).

Derives the display grid of a base from its cloud and the route graph of the
newest version on that base, stores the PNG under `…/grids/{grid}.png` and
the ground index under `…/grids/{grid}-ground.bin` (F-15a plan item 2), and
fills the grid's row, `ground_key` included. A grid that can't be derived (no node finds ground) is
marked failed with its reason; the Map and version stay current. The row is
derived display data: the result transaction is exempt from the audit check
(AuditNone, F-20a note 5).
"""

from __future__ import annotations

import io
import json
import logging
import re
import time
from typing import Any

from humanagi_db import TenantQuery

from humanagi_worker.child import JobContext
from humanagi_worker.handlers.registry import AuditNone, Handler, PermanentFailure
from humanagi_worker.logging import event
from humanagi_worker.maps.grid import Edge, GridParams, NoGround, build_grid
from humanagi_worker.maps.pcd import PcdRefused, read_pcd
from humanagi_worker.maps.probe import Node

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

AUDIT = AuditNone("derived display data")

READ_GRID = """
SELECT g.id::text AS id, g.state, g.algo_version, b.object_key AS base_key,
       b.tenant_id::text AS tenant_id, m.site_id::text AS site_id, m.id::text AS map_id,
       (SELECT v.id::text FROM app.map_versions v WHERE v.base_id = b.id
        ORDER BY v.number DESC LIMIT 1) AS version_id
FROM app.map_grids g JOIN app.map_bases b ON b.id = g.base_id JOIN app.maps m ON m.id = b.map_id
WHERE g.id = %s
"""
READ_NODES = """
SELECT node_id, public.ST_X(position) AS x, public.ST_Y(position) AS y, public.ST_Z(position) AS z
FROM app.route_nodes WHERE version_id = %s
"""
READ_EDGES = "SELECT node_a, node_b FROM app.route_edges WHERE version_id = %s"
READY = """
UPDATE app.map_grids SET state = 'ready', object_key = %s, width = %s, height = %s,
  resolution_m = %s, origin_x = %s, origin_y = %s, counts = %s::jsonb, warnings = %s::jsonb,
  params = %s::jsonb, ground_key = %s
WHERE id = %s AND state = 'pending'
"""
FAILED = """
UPDATE app.map_grids SET state = 'failed', failure_reason = %s, params = %s::jsonb
WHERE id = %s AND state = 'pending'
"""


def grid_id_of(data: dict[str, Any]) -> str:
    value = data.get("gridId")
    if not isinstance(value, str) or not _UUID.match(value):
        raise PermanentFailure("bad_payload")
    return value


def run(
    job: JobContext, params: GridParams | None = None, sensor_height_m: float | None = None
) -> None:
    grid_id = grid_id_of(job.data)
    store = job.store
    if store is None:
        raise RuntimeError("map.grid needs object storage")
    p = params or GridParams()

    def read(q: TenantQuery) -> tuple[dict[str, Any], list[Node], list[Edge]] | None:
        rows = q.query(READ_GRID, (grid_id,))
        if not rows or rows[0]["state"] != "pending" or rows[0]["version_id"] is None:
            return None
        row = rows[0]
        nodes = [
            Node(int(n["node_id"]), float(n["x"]), float(n["y"]), float(n["z"]))
            for n in q.query(READ_NODES, (row["version_id"],))
        ]
        edges = [
            Edge(int(e["node_a"]), int(e["node_b"]))
            for e in q.query(READ_EDGES, (row["version_id"],))
        ]
        return row, nodes, edges

    found = job.read_tx(read)
    if found is None:
        job.complete_only()
        return
    row, nodes, edges = found
    started = time.monotonic()

    response = store.get_stream(row["base_key"])
    try:
        cloud = read_pcd(response)  # type: ignore[arg-type]
    except PcdRefused as err:
        # The base passed this check at import; a refusal now means it changed.
        _failed(job, row, grid_id, "base_unreadable", p, err.detail)
        return
    finally:
        response.close()
        response.release_conn()
    try:
        grid = build_grid(cloud.points, nodes, edges, p, sensor_height_m)
    except NoGround as err:
        _failed(job, row, grid_id, "no_ground", p, str(err))
        return

    prefix = f"t/{row['tenant_id']}/sites/{row['site_id']}/maps/{row['map_id']}/grids/{grid_id}"
    key = f"{prefix}.png"
    png = grid.png()
    store.put(key, io.BytesIO(png), len(png), "image/png")
    ground_key = f"{prefix}-ground.bin"
    index = grid.ground_index()
    store.put(ground_key, io.BytesIO(index), len(index), "application/octet-stream")

    def write(q: TenantQuery) -> None:
        q.query(
            READY,
            (
                key,
                grid.width,
                grid.height,
                grid.resolution_m,
                grid.origin_x,
                grid.origin_y,
                json.dumps(grid.counts()),
                json.dumps(grid.warnings),
                json.dumps(grid.params),
                ground_key,
                grid_id,
            ),
        )

    job.result_tx(write)
    event(
        job.log,
        "maps.grid.ready",
        site_id=row["site_id"],
        map_id=row["map_id"],
        grid_id=grid_id,
        width=grid.width,
        height=grid.height,
        resolution_m=grid.resolution_m,
        sensor_height_m=round(grid.sensor_height_m, 3),
        ground_index_bytes=len(index),
        warnings=[w["code"] for w in grid.warnings],
        duration_ms=int((time.monotonic() - started) * 1000),
    )


def _failed(
    job: JobContext, row: dict[str, Any], grid_id: str, reason: str, p: GridParams, detail: str
) -> None:
    stored = {**p.as_dict(), "failure_detail": detail}

    def write(q: TenantQuery) -> None:
        q.query(FAILED, (reason, json.dumps(stored), grid_id))

    job.result_tx(write)
    event(
        job.log,
        "maps.grid.failed",
        logging.WARNING,
        site_id=row["site_id"],
        map_id=row["map_id"],
        grid_id=grid_id,
        reason=reason,
    )


def handler(params: GridParams | None = None, sensor_height_m: float | None = None) -> Handler:
    return Handler("map.grid", lambda job: run(job, params, sensor_height_m), AUDIT)
