"""The map.import job (F-13 design §2 step 5, §3, §7).

For a new cloud: copies the incoming object to `…/bases/{sha256}.pcd`, then
reads the base once, computing its SHA-256 and size and parsing it, and runs
the frame check. For the current Map's cloud: the same read of the existing
base. Then writes the graph file as uploaded and, in the attempt's one result
transaction, calls `app.map_import_commit` and queues the grid.

A refused upload, cloud or frame is the import's failure, not the job's: the
objects this import created are deleted, and `app.map_import_fail` records
the reason in the result transaction, so the job completes. Anything else
(object storage or the database unavailable) raises, and the queue retries.
The incoming object is deleted by the imports sweep (`expire.py`), never here.

A retry finds the import already ended and only completes the job.
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import re
from dataclasses import dataclass
from typing import Any

from humanagi_db import TenantQuery
from minio.error import S3Error

from humanagi_worker.child import JobContext
from humanagi_worker.handlers.registry import Audited, Handler, PermanentFailure
from humanagi_worker.logging import event
from humanagi_worker.maps.grid import ALGO_VERSION
from humanagi_worker.maps.pcd import PcdRefused, read_pcd
from humanagi_worker.maps.probe import (
    FrameMismatch,
    GroundProbe,
    ProbeParams,
    frame_check,
    nodes_from_rows,
)
from humanagi_worker.storage import ObjectStore

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

AUDIT = Audited("maps.import.requested", "map_import", ("succeeded", "failed"))

READ_IMPORT = """
SELECT i.id::text AS id, i.tenant_id::text AS tenant_id, i.site_id::text AS site_id,
       i.map_id::text AS map_id, i.state, i.incoming_key, encode(i.pcd_sha256, 'hex') AS pcd_sha256,
       i.pcd_size, i.pcd_points, i.graph_bytes, i.route_rows,
       (SELECT b.object_key FROM app.map_bases b
        WHERE b.map_id = i.map_id AND b.sha256 = i.pcd_sha256) AS current_base_key
FROM app.map_imports i WHERE i.id = %s
"""
SET_FRAME = "UPDATE app.map_imports SET frame_params = %s::jsonb WHERE id = %s"
COMMIT = "SELECT app.map_import_commit(%s, %s::jsonb) AS number"
FAIL = "SELECT app.map_import_fail(%s, %s, %s::jsonb) AS done"
FAILURE_REASON = "SELECT failure_reason FROM app.map_imports WHERE id = %s"
PENDING_GRID = """
SELECT g.id::text AS id FROM app.map_grids g JOIN app.map_bases b ON b.id = g.base_id
WHERE b.map_id = %s AND b.sha256 = decode(%s, 'hex') AND g.algo_version = %s AND g.state = 'pending'
"""


class ImportRefused(Exception):  # noqa: N818 - the import's failure, not the job's
    def __init__(self, reason: str, detail: dict[str, Any]) -> None:
        super().__init__(reason)
        self.reason = reason
        self.detail = detail


@dataclass(frozen=True)
class ImportRow:
    id: str
    tenant_id: str
    site_id: str
    map_id: str
    state: str
    incoming_key: str | None
    pcd_sha256: str
    pcd_size: int
    pcd_points: int
    graph_bytes: bytes | None
    route_rows: dict[str, Any] | None
    current_base_key: str | None

    def prefix(self) -> str:
        return f"t/{self.tenant_id}/sites/{self.site_id}/maps/{self.map_id}"

    @property
    def new_cloud(self) -> bool:
        return self.incoming_key is not None


class HashingReader:
    """Reads a stream while hashing it, so the digest covers a file the parser refused too."""

    def __init__(self, stream: Any) -> None:
        self._stream = stream
        self._digest = hashlib.sha256()
        self.size = 0

    def read(self, n: int = -1) -> bytes:
        data: bytes = self._stream.read(n)
        self._digest.update(data)
        self.size += len(data)
        return data

    def drain(self) -> None:
        while self.read(8 * 1024 * 1024):
            pass

    @property
    def sha256(self) -> str:
        return self._digest.hexdigest()


def import_id_of(data: dict[str, Any]) -> str:
    value = data.get("importId")
    if not isinstance(value, str) or not _UUID.match(value):
        raise PermanentFailure("bad_payload")
    return value


def run(job: JobContext) -> None:
    import_id = import_id_of(job.data)
    store = job.store
    if store is None:
        raise RuntimeError("map.import needs object storage")

    def read(q: TenantQuery) -> ImportRow | None:
        rows = q.query(READ_IMPORT, (import_id,))
        if not rows:
            return None
        r = rows[0]
        graph = r["graph_bytes"]
        return ImportRow(
            id=r["id"],
            tenant_id=r["tenant_id"],
            site_id=r["site_id"],
            map_id=r["map_id"],
            state=r["state"],
            incoming_key=r["incoming_key"],
            pcd_sha256=r["pcd_sha256"],
            pcd_size=int(r["pcd_size"]),
            pcd_points=int(r["pcd_points"]),
            graph_bytes=None if graph is None else bytes(graph),
            route_rows=r["route_rows"],
            current_base_key=r["current_base_key"],
        )

    imp = job.read_tx(read)
    if imp is None or imp.state != "verifying":
        # Gone, or already ended (a retry after the commit or the failure).
        job.complete_only()
        return
    if imp.graph_bytes is None or imp.route_rows is None:
        raise PermanentFailure("import_without_graph")

    base_key = (
        f"{imp.prefix()}/bases/{imp.pcd_sha256}.pcd" if imp.new_cloud else imp.current_base_key
    )
    graph_key = f"{imp.prefix()}/graphs/{imp.id}.json"
    created: list[str] = []
    try:
        if base_key is None:
            raise ImportRefused("upload_mismatch", {"detail": "The current map's base is gone."})
        if imp.incoming_key is not None:
            _copy(store, imp.incoming_key, base_key)
            created.append(base_key)
        cloud, nodes_ground = _verify(store, base_key, imp)
        store.put(graph_key, io.BytesIO(imp.graph_bytes), len(imp.graph_bytes), "application/json")
        created.append(graph_key)
    except ImportRefused as refusal:
        _delete_all(store, created, job.log)
        _fail(job, imp, refusal.reason, refusal.detail)
        return

    frame = {
        "probe": ProbeParams().as_dict(),
        "nodes_without_ground": sorted(i for i, g in nodes_ground.items() if g is None),
    }
    p_base = {
        "object_key": base_key,
        "size": cloud["size"],
        "point_count": cloud["points"],
        "bounds": cloud["bounds"],
        "pcd_header": cloud["header"],
        "graph_file_key": graph_key,
        "grid_algo_version": ALGO_VERSION,
    }

    def commit(q: TenantQuery) -> int | None:
        q.query(SET_FRAME, (json.dumps(frame), imp.id))
        number = q.query(COMMIT, (imp.id, json.dumps(p_base)))[0]["number"]
        if number is not None and imp.new_cloud:
            for grid in q.query(PENDING_GRID, (imp.map_id, imp.pcd_sha256, ALGO_VERSION)):
                q.enqueue("map.grid", {"gridId": grid["id"]}, unique_key=f"map-grid:{grid['id']}")
        return None if number is None else int(number)

    number = job.result_tx(commit)
    if number is None:
        # A site check failed at commit: the import is failed with the site's
        # code as its reason, and its audit row (app.map_import_commit).
        _delete_all(store, created, job.log)
        rows = job.read_tx(lambda q: q.query(FAILURE_REASON, (imp.id,)))
        reason = rows[0]["failure_reason"] if rows else None
        event(
            job.log,
            "maps.import.failed",
            logging.WARNING,
            import_id=imp.id,
            site_id=imp.site_id,
            reason=reason or "site_check",
        )
        return
    event(
        job.log,
        "maps.import.committed",
        import_id=imp.id,
        site_id=imp.site_id,
        version_number=number,
        new_map=imp.new_cloud,
    )


def _copy(store: ObjectStore, src: str, dst: str) -> None:
    try:
        store.copy(src, dst)
    except S3Error as err:
        if err.code in ("NoSuchKey", "NoSuchObject"):
            raise ImportRefused(
                "upload_mismatch", {"detail": "Nothing was uploaded for this import."}
            ) from err
        raise


def _verify(
    store: ObjectStore, key: str, imp: ImportRow
) -> tuple[dict[str, Any], dict[int, float | None]]:
    response = store.get_stream(key)
    try:
        reader = HashingReader(response)
        try:
            cloud = read_pcd(reader)  # type: ignore[arg-type]
            refusal: PcdRefused | None = None
        except PcdRefused as err:
            refusal = err
            reader.drain()
    finally:
        response.close()
        response.release_conn()
    if reader.sha256 != imp.pcd_sha256 or reader.size != imp.pcd_size:
        raise ImportRefused(
            "upload_mismatch",
            {
                "detail": "The stored point cloud differs from the one the browser checked.",
                "size": reader.size,
                "expected_size": imp.pcd_size,
            },
        )
    if refusal is not None:
        raise ImportRefused(refusal.reason, {"detail": refusal.detail})
    if cloud.count != imp.pcd_points:
        raise ImportRefused(
            "pcd_invalid", {"detail": f"{cloud.count} points, the header said {imp.pcd_points}"}
        )
    nodes = nodes_from_rows(imp.route_rows or {})
    try:
        grounds = frame_check(GroundProbe(cloud.points), nodes)
    except FrameMismatch as err:
        raise ImportRefused(
            "frame_mismatch",
            {
                "detail": f"{len(err.missing)} of {len(nodes)} nodes find no ground in the cloud.",
                "nodes": err.missing[:200],
            },
        ) from err
    return (
        {
            "size": cloud.size,
            "points": cloud.count,
            "bounds": cloud.bounds(),
            "header": cloud.header,
        },
        grounds,
    )


def _fail(job: JobContext, imp: ImportRow, reason: str, detail: dict[str, Any]) -> None:
    def write(q: TenantQuery) -> None:
        q.query(FAIL, (imp.id, reason, json.dumps(detail)))

    job.result_tx(write)
    event(
        job.log,
        "maps.import.failed",
        logging.WARNING,
        import_id=imp.id,
        site_id=imp.site_id,
        reason=reason,
    )


def _delete_all(store: ObjectStore, keys: list[str], log: Any) -> None:  # noqa: ARG001
    """Deletes what this attempt created; a failed delete raises, so the job retries."""
    for key in reversed(keys):
        store.delete(key)


HANDLER = Handler("map.import", run, AUDIT)
