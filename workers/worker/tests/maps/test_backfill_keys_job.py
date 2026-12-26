"""The map.backfill_keys job against the fakes (F-15a plan item 27).

Synthetic graph files: made-up unknown keys on a stub graph.
"""

from __future__ import annotations

import io
import json
from datetime import UTC, datetime
from typing import Any

from humanagi_db import ClaimedJob
from maps_fakes import MemoryStore, RecordingDb, RecordingJobs

from humanagi_worker.child import JobContext
from humanagi_worker.logging import bind_job, create_logger
from humanagi_worker.maps import backfill_keys_job

TENANT = "11111111-1111-4111-8111-111111111111"
CLAIM = ClaimedJob(
    "55555555-5555-4555-8555-555555555555",
    TENANT,
    "map.backfill_keys",
    1,
    "66666666-6666-4666-8666-666666666666",
    datetime(2026, 12, 26, tzinfo=UTC),
    "req-1",
)
WITH_KEYS = (
    b'{"zeta": 1, "graph": [], "humanagi": {"x": 1}, "alpha": {"b": [1, 2]}, "next_node_id": 3}'
)
WITHOUT = b'{"graph": [], "map_id": "m"}'


def test_stores_each_versions_unknown_keys_in_file_order() -> None:
    versions = [
        {"id": "v1", "graph_file_key": "k1"},
        {"id": "v2", "graph_file_key": "k2"},
    ]

    def respond(sql: str, params: tuple[Any, ...]) -> list[dict[str, Any]] | None:
        return versions if sql == backfill_keys_job.MISSING else None

    db = RecordingDb(respond)
    store = MemoryStore({"k1": WITH_KEYS, "k2": WITHOUT})
    ctx = JobContext(
        CLAIM,
        {},
        backfill_keys_job.HANDLER,
        db,  # type: ignore[arg-type]
        RecordingJobs(db),  # type: ignore[arg-type]
        store,  # type: ignore[arg-type]
        bind_job(create_logger("worker", io.StringIO()), CLAIM),
        lambda _: None,
    )
    backfill_keys_job.run(ctx)
    # The fake names a statement by the first app. function it calls: the insert's current_tenant().
    inserts = [params for name, params in db.calls if name == "current_tenant"]
    assert [(v, json.loads(k)) for v, k in inserts] == [
        ("v1", [["zeta", 1], ["alpha", {"b": [1, 2]}]]),
        ("v2", []),
    ]
    assert db.txs[-1].get("audit_exempt") is not None
