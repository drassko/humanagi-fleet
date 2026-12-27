"""The routes.tables job (F-16 TP §3, plan item 11).

Builds one version's travel tables and writes them through
`app.route_tables_put` in the result transaction: `ready` with the tables,
`too_large` above 1,000 nodes, or `failed` with the code of a deterministic
build error. An I/O error raises, so the queue retries (general slots keep
F-20a's retries). Enqueued at publish, at import, by `api` on a missing or stale
row, and by the migration's backfill, with unique key `route-tables:<version>`.
"""

from __future__ import annotations

import logging
import re
import time

from humanagi_worker.child import JobContext
from humanagi_worker.handlers.registry import AuditNone, Handler, PermanentFailure
from humanagi_worker.logging import event
from humanagi_worker.routes.store import build_row, put_row, read_tables, read_version

AUDIT = AuditNone("derived data, rebuilt from a published version")
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def version_id_of(data: dict[str, object]) -> str:
    value = data.get("versionId")
    if not isinstance(value, str) or not _UUID.match(value):
        raise PermanentFailure("bad_payload")
    return value


def run(job: JobContext) -> None:
    version_id = version_id_of(job.data)

    def read(q):  # type: ignore[no-untyped-def]
        stored = read_tables(q, version_id)
        if stored is not None and stored.fresh:
            return None, True
        return read_version(q, version_id), False

    rows, fresh = job.read_tx(read)
    if fresh:
        job.complete_only()
        return
    if rows is None:
        raise PermanentFailure("version_missing")
    t0 = time.monotonic()
    built = build_row(rows)
    duration_ms = int((time.monotonic() - t0) * 1000)
    wrote = job.result_tx(lambda q: put_row(q, version_id, built))
    event(
        job.log,
        "travel_tables_built",
        logging.INFO if built.status != "failed" else logging.WARNING,
        version_id=version_id,
        status=built.status,
        node_count=built.node_count,
        duration_ms=duration_ms,
        wrote=wrote,
    )


HANDLER = Handler("routes.tables", run, AUDIT)
