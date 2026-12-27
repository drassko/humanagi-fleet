"""The map.publish job (F-15a design §8; F15a-D8, D23; plan item 24).

The api has parked the generated graph file, the rows and the document on the
publish. The job stores the file under `…/graphs/{version_id}.json`, reads it
back and compares its SHA-256, computes the grid warnings from the base's
newest ready display grid, checks every node placed on the platform against
that grid's ground index, and calls `app.map_publish_commit` in its one result
transaction. A finding (`no_ground`, `ground_index_missing`,
`read_back_mismatch`) fails the publish through `app.map_publish_fail`, and
the job completes; the commit itself fails the publish when the site moved on
(`map_changed`, `map_not_current`). Anything else (object storage or the
database unavailable) raises, and the queue retries; a job that runs out of
attempts leaves the publish to the sweep (`expired`). The job deletes
nothing: a failed publish's object is deleted by the sweep's clean-up.

A retry finds the publish already ended and only completes the job.
"""

from __future__ import annotations

import io
import json
import logging
import math
import re
from dataclasses import dataclass
from typing import Any

import numpy as np
from humanagi_db import TenantQuery
from PIL import Image

from humanagi_worker.child import JobContext
from humanagi_worker.handlers.registry import Audited, Handler, PermanentFailure
from humanagi_worker.logging import event
from humanagi_worker.maps.grid import OCCUPIED, UNKNOWN
from humanagi_worker.maps.ground_index import GroundIndexError, read_ground_index
from humanagi_worker.maps.import_job import HashingReader
from humanagi_worker.storage import ObjectStore

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

AUDIT = Audited("maps.publish.requested", "map_publish", ("succeeded", "failed"))

READ_PUBLISH = """
SELECT p.id::text AS id, p.tenant_id::text AS tenant_id, p.site_id::text AS site_id,
       p.map_id::text AS map_id, p.version_id::text AS version_id, p.state, p.graph_bytes,
       encode(p.graph_sha256, 'hex') AS graph_sha256, p.rows,
       g.object_key AS grid_key, g.ground_key, g.width, g.height, g.resolution_m, g.origin_x,
       g.origin_y
FROM app.map_publishes p
JOIN app.map_versions b ON b.id = p.base_version_id
LEFT JOIN LATERAL (
  SELECT * FROM app.map_grids g WHERE g.base_id = b.base_id AND g.state = 'ready'
  ORDER BY g.algo_version DESC LIMIT 1
) g ON true
WHERE p.id = %s
"""
COMMIT = "SELECT app.map_publish_commit(%s, %s, %s::jsonb) AS number"
FAIL = "SELECT app.map_publish_fail(%s, %s, %s::jsonb) AS done"
FAILURE_REASON = "SELECT failure_reason FROM app.map_publishes WHERE id = %s"


class PublishRefused(Exception):  # noqa: N818 - the publish's failure, not the job's
    def __init__(self, reason: str, detail: dict[str, Any]) -> None:
        super().__init__(reason)
        self.reason = reason
        self.detail = detail


@dataclass(frozen=True)
class PublishRow:
    id: str
    tenant_id: str
    site_id: str
    map_id: str
    version_id: str
    state: str
    graph_bytes: bytes | None
    graph_sha256: str
    rows: dict[str, Any] | None
    grid_key: str | None
    ground_key: str | None
    width: int | None
    height: int | None
    resolution_m: float | None
    origin_x: float | None
    origin_y: float | None

    def graph_key(self) -> str:
        prefix = f"t/{self.tenant_id}/sites/{self.site_id}/maps/{self.map_id}"
        return f"{prefix}/graphs/{self.version_id}.json"


def publish_id_of(data: dict[str, Any]) -> str:
    value = data.get("publishId")
    if not isinstance(value, str) or not _UUID.match(value):
        raise PermanentFailure("bad_payload")
    return value


def run(job: JobContext) -> None:
    publish_id = publish_id_of(job.data)
    store = job.store
    if store is None:
        raise RuntimeError("map.publish needs object storage")

    def read(q: TenantQuery) -> PublishRow | None:
        rows = q.query(READ_PUBLISH, (publish_id,))
        if not rows:
            return None
        r = rows[0]
        graph = r["graph_bytes"]
        return PublishRow(
            id=r["id"],
            tenant_id=r["tenant_id"],
            site_id=r["site_id"],
            map_id=r["map_id"],
            version_id=r["version_id"],
            state=r["state"],
            graph_bytes=None if graph is None else bytes(graph),
            graph_sha256=r["graph_sha256"],
            rows=r["rows"],
            grid_key=r["grid_key"],
            ground_key=r["ground_key"],
            width=r["width"],
            height=r["height"],
            resolution_m=r["resolution_m"],
            origin_x=r["origin_x"],
            origin_y=r["origin_y"],
        )

    pub = job.read_tx(read)
    if pub is None or pub.state != "queued":
        job.complete_only()
        return
    if pub.graph_bytes is None or pub.rows is None:
        raise PermanentFailure("publish_without_file")

    key = pub.graph_key()
    try:
        store.put(key, io.BytesIO(pub.graph_bytes), len(pub.graph_bytes), "application/json")
        _read_back(store, key, pub.graph_sha256)
        warnings = grid_warnings(store, pub)
        _check_ground(store, pub)
    except PublishRefused as refusal:
        _fail(job, pub, refusal.reason, refusal.detail)
        return

    def commit(q: TenantQuery) -> int | None:
        number = q.query(COMMIT, (pub.id, key, json.dumps(warnings)))[0]["number"]
        if number is None:
            return None
        # F-16 (plan item 12): the new version's travel tables, built by their own job, so a
        # table build can never fail a publish.
        q.enqueue(
            "routes.tables",
            {"versionId": pub.version_id},
            unique_key=f"route-tables:{pub.version_id}",
        )
        return int(number)

    number = job.result_tx(commit)
    if number is None:
        rows = job.read_tx(lambda q: q.query(FAILURE_REASON, (pub.id,)))
        event(
            job.log,
            "maps.publish.failed",
            logging.WARNING,
            publish_id=pub.id,
            site_id=pub.site_id,
            reason=(rows[0]["failure_reason"] if rows else None) or "commit",
        )
        return
    event(
        job.log,
        "maps.publish.committed",
        publish_id=pub.id,
        site_id=pub.site_id,
        map_id=pub.map_id,
        version_number=number,
        grid_warnings=len(warnings),
    )


def _read_back(store: ObjectStore, key: str, expected: str) -> None:
    response = store.get_stream(key)
    try:
        reader = HashingReader(response)
        reader.drain()
    finally:
        response.close()
        response.release_conn()
    if reader.sha256 != expected:
        raise PublishRefused(
            "read_back_mismatch",
            {"detail": "The stored graph file differs from the one generated."},
        )


def _cell_state(image: np.ndarray, pub: PublishRow, x: float, y: float) -> int:
    res = float(pub.resolution_m or 0)
    col = math.floor((x - float(pub.origin_x or 0)) / res)
    row = image.shape[0] - 1 - math.floor((y - float(pub.origin_y or 0)) / res)
    if 0 <= col < image.shape[1] and 0 <= row < image.shape[0]:
        return int(image[row, col])
    return UNKNOWN


def grid_warnings(store: ObjectStore, pub: PublishRow) -> list[dict[str, Any]]:
    """Design §5's grid warnings, from the base's newest ready display grid (none without one)."""
    if pub.grid_key is None or not pub.resolution_m or pub.rows is None:
        return []
    response = store.get_stream(pub.grid_key)
    try:
        image = np.asarray(Image.open(io.BytesIO(response.read())))
    finally:
        response.close()
        response.release_conn()
    nodes = {int(n["node_id"]): n for n in pub.rows.get("nodes", [])}
    out: list[dict[str, Any]] = []
    for node_id, n in sorted(nodes.items()):
        state = _cell_state(image, pub, float(n["x"]), float(n["y"]))
        if state == OCCUPIED:
            out.append(
                _warning(
                    "grid_node_occupied",
                    f"node:{node_id}",
                    f"Node {node_id} is on an occupied cell.",
                )
            )
        elif state == UNKNOWN:
            out.append(
                _warning(
                    "grid_node_unknown",
                    f"node:{node_id}",
                    f"Node {node_id} is outside the scanned area.",
                )
            )
    step = float(pub.resolution_m) / 2
    for e in pub.rows.get("edges", []):
        a, b = nodes.get(int(e["node_a"])), nodes.get(int(e["node_b"]))
        if a is None or b is None:
            continue
        ax, ay, bx, by = float(a["x"]), float(a["y"]), float(b["x"]), float(b["y"])
        samples = max(1, math.ceil(math.hypot(bx - ax, by - ay) / step))
        hits = sum(
            _cell_state(image, pub, ax + (bx - ax) * k / samples, ay + (by - ay) * k / samples)
            == OCCUPIED
            for k in range(samples + 1)
        )
        if hits > 0:
            key = f"edge:{e['node_a']}-{e['node_b']}"
            out.append(
                _warning(
                    "grid_edge_occupied",
                    key,
                    f"Edge {e['node_a']}–{e['node_b']} crosses {hits} occupied sample(s) "
                    "of the display grid.",
                )
            )
    return out


def _warning(rule: str, element: str, detail: str) -> dict[str, Any]:
    return {"rule": rule, "id": element, "severity": "warning", "detail": detail}


def _check_ground(store: ObjectStore, pub: PublishRow) -> None:
    placed = [n for n in (pub.rows or {}).get("nodes", []) if n.get("z_source") == "ground_index"]
    if not placed:
        return
    if pub.ground_key is None:
        raise PublishRefused(
            "ground_index_missing",
            {"detail": "The map has no ground index yet, so nodes placed here can't be checked."},
        )
    response = store.get_stream(pub.ground_key)
    try:
        data = response.read()
    finally:
        response.close()
        response.release_conn()
    try:
        index = read_ground_index(data)
    except GroundIndexError as err:
        raise PublishRefused(
            "ground_index_missing", {"detail": f"The ground index is unreadable: {err}"}
        ) from err
    missing = sorted(
        int(n["node_id"])
        for n in placed
        if not index.on_ground(float(n["x"]), float(n["y"]), float(n["z"]))
    )
    if missing:
        raise PublishRefused(
            "no_ground",
            {
                "detail": f"{len(missing)} node(s) placed here have no ground in the scan.",
                "nodes": missing[:200],
            },
        )


def _fail(job: JobContext, pub: PublishRow, reason: str, detail: dict[str, Any]) -> None:
    def write(q: TenantQuery) -> None:
        q.query(FAIL, (pub.id, reason, json.dumps(detail)))

    job.result_tx(write)
    event(
        job.log,
        "maps.publish.failed",
        logging.WARNING,
        publish_id=pub.id,
        site_id=pub.site_id,
        reason=reason,
    )


HANDLER = Handler("map.publish", run, AUDIT)
