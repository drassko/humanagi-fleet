"""The map.backfill_keys job (F-15a design §16; F15a-D18, R10; plan item 25).

A one-off copy: for each version of the job's tenant without a
`map_version_extras` row, it reads the version's stored graph file and
inserts its unknown top-level keys in file order (skipping the platform's
`humanagi` stamp), or an empty list. Until a version has its row, the api
refuses to open a draft from it (`draft-not-ready`), so no draft drops keys a
robot's file carries. The row is derived from stored data and changes nothing
a person sees: the result transaction is exempt from the audit check.
"""

from __future__ import annotations

import json
from typing import Any

from humanagi_db import TenantQuery

from humanagi_worker.child import JobContext
from humanagi_worker.handlers.registry import AuditNone, Handler
from humanagi_worker.logging import event

AUDIT = AuditNone("a one-off copy of existing data, no state change visible to a person")

KNOWN_TOP_LEVEL = frozenset(
    {
        "graph",
        "graph_id",
        "graph_name",
        "map_id",
        "map_name",
        "next_node_id",
        "edge_settings",
        "humanagi",
    }
)

MISSING = """
SELECT v.id::text AS id, v.graph_file_key FROM app.map_versions v
WHERE NOT EXISTS (SELECT 1 FROM app.map_version_extras x WHERE x.version_id = v.id)
ORDER BY v.created_at
"""
INSERT = """
INSERT INTO app.map_version_extras (tenant_id, version_id, extra_keys)
VALUES (app.current_tenant(), %s, %s::jsonb) ON CONFLICT DO NOTHING
"""


def unknown_keys(data: bytes) -> list[list[Any]]:
    """The file's unknown top-level keys and values, in file order."""
    doc = json.loads(data)
    if not isinstance(doc, dict):
        return []
    return [[key, value] for key, value in doc.items() if key not in KNOWN_TOP_LEVEL]


def run(job: JobContext) -> None:
    store = job.store
    if store is None:
        raise RuntimeError("map.backfill_keys needs object storage")
    versions = job.read_tx(lambda q: q.query(MISSING))
    extras: list[tuple[str, list[list[Any]]]] = []
    for v in versions:
        response = store.get_stream(v["graph_file_key"])
        try:
            data = response.read()
        finally:
            response.close()
            response.release_conn()
        extras.append((v["id"], unknown_keys(data)))

    def write(q: TenantQuery) -> None:
        for version_id, keys in extras:
            q.query(INSERT, (version_id, json.dumps(keys)))

    job.result_tx(write)
    event(job.log, "maps.backfill_keys.done", versions=len(extras))


HANDLER = Handler("map.backfill_keys", run, AUDIT)
