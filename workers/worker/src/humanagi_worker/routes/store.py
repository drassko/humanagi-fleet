"""Reading a version's rows and its travel tables, and writing tables (F-16 TP §3).

Shared by the `routes.tables` job and the plan job: both run in a tenant
transaction, and both write a tables row through `app.route_tables_put` in their
result transaction.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from humanagi_db import TenantQuery

from humanagi_worker.routes.engine import (
    MAX_NODES,
    GraphTooLarge,
    Space,
    Tables,
    build_space,
    build_tables,
    decode,
    encode,
)
from humanagi_worker.routes.engine_version import ENGINE_VERSION

VERSION = """
SELECT v.id::text AS id, v.number, v.settings, v.edge_settings
FROM app.map_versions v WHERE v.id = %s
"""
NODES = """
SELECT n.node_id, n.neighbors, n.dock, n.name FROM app.route_nodes n
WHERE n.version_id = %s ORDER BY n.node_id
"""
EDGES = """
SELECT e.node_a, e.node_b, e.length_m, e.direction, e.cost_factor FROM app.route_edges e
WHERE e.version_id = %s
"""
TABLES = """
SELECT t.engine_version, t.status, t.node_count, t.tables, t.error_code
FROM app.route_travel_tables t WHERE t.version_id = %s
"""
PUT = "SELECT app.route_tables_put(%s, %s, %s, %s, %s, %s) AS wrote"


@dataclass
class VersionRows:
    id: str
    number: int
    settings: dict[str, Any]
    edge_settings: list[Any]
    nodes: list[dict[str, Any]]
    edges: list[dict[str, Any]]

    @property
    def docks(self) -> list[int]:
        return [int(n["id"]) for n in self.nodes if n.get("dock")]

    @property
    def names(self) -> dict[int, str]:
        return {int(n["id"]): n["name"] for n in self.nodes if n.get("name")}


@dataclass
class BuiltRow:
    """A tables row to write: ready (with tables), too_large or failed."""

    status: str
    node_count: int
    tables: Tables | None = None
    error_code: str | None = None

    def blob(self) -> bytes | None:
        return None if self.tables is None else encode(self.tables)


def read_version(q: TenantQuery, version_id: str) -> VersionRows | None:
    rows = q.query(VERSION, (version_id,))
    if not rows:
        return None
    v = rows[0]
    nodes = [
        {
            "id": int(r["node_id"]),
            "neighbors": [int(x) for x in (r["neighbors"] or [])],
            "dock": bool(r["dock"]),
            "name": r["name"],
        }
        for r in q.query(NODES, (version_id,))
    ]
    edges = [dict(r) for r in q.query(EDGES, (version_id,))]
    return VersionRows(
        id=v["id"],
        number=int(v["number"]),
        settings=dict(v["settings"] or {}),
        edge_settings=list(v["edge_settings"] or []),
        nodes=nodes,
        edges=edges,
    )


def space_of(rows: VersionRows) -> Space:
    return build_space(rows.nodes, rows.edges, rows.edge_settings, rows.settings)


def build_row(rows: VersionRows) -> BuiltRow:
    """Builds the version's tables row. A deterministic build error (an invalid graph, an
    engine exception on the data) becomes a `failed` row with its code; I/O errors never
    reach here, because the rows are already read."""
    if len(rows.nodes) > MAX_NODES:
        return BuiltRow("too_large", len(rows.nodes))
    try:
        return BuiltRow("ready", len(rows.nodes), tables=build_tables(space_of(rows)))
    except GraphTooLarge as err:
        return BuiltRow("too_large", err.node_count)
    except (ValueError, KeyError, TypeError, ArithmeticError) as err:
        return BuiltRow("failed", len(rows.nodes), error_code=type(err).__name__[:64])


@dataclass
class StoredRow:
    engine_version: int
    status: str
    node_count: int
    tables: Tables | None
    error_code: str | None

    @property
    def fresh(self) -> bool:
        """Not stale: built by this engine version or a later one."""
        return self.engine_version >= ENGINE_VERSION


def read_tables(q: TenantQuery, version_id: str) -> StoredRow | None:
    rows = q.query(TABLES, (version_id,))
    if not rows:
        return None
    r = rows[0]
    blob = r["tables"]
    return StoredRow(
        int(r["engine_version"]),
        r["status"],
        int(r["node_count"]),
        None if blob is None else decode(bytes(blob)),
        r["error_code"],
    )


def put_row(q: TenantQuery, version_id: str, row: BuiltRow) -> bool:
    result = q.query(
        PUT, (version_id, ENGINE_VERSION, row.status, row.node_count, row.blob(), row.error_code)
    )
    return bool(result[0]["wrote"])
