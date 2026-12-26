"""The maps.imports_sweep loop (F-13 design §2; the F-20a note).

Every 60 s it calls `app.map_imports_sweep('1 hour', '30 minutes')`, which ends
imports whose link expired or whose job died, with their audit rows, and
returns those imports (each logged as `maps.import.failed` with its reason) and
every incoming key still to delete. The loop deletes those objects
after the sweep's commit and hands back the ones deleted, so their
`cleanup_pending` is cleared; a key whose delete failed is handed out again on
the next tick. Only this loop deletes incoming objects.

F-15a (plan item 26): the sweep also fails publishes still queued after 15
minutes and returns every failed publish's graph object in
`publish_cleanup`; the loop deletes those the same way and hands them back to
`app.map_publishes_cleaned`. Only this loop deletes a failed publish's object.
"""

from __future__ import annotations

import json
import logging
from typing import Any

import psycopg
from humanagi_db import Loop
from minio.error import S3Error

from humanagi_worker.logging import event
from humanagi_worker.storage import KeyRefused, ObjectStore

LINK_TTL = "1 hour"
JOB_TTL = "30 minutes"
INTERVAL_S = 60
TIMEOUT_S = 50

SWEEP = "SELECT app.map_imports_sweep(%s::interval, %s::interval) AS summary"
CLEANED = "SELECT app.map_imports_cleaned(%s::jsonb) AS cleared"
PUBLISHES_CLEANED = "SELECT app.map_publishes_cleaned(%s::jsonb) AS cleared"


def sweep(conn: psycopg.Connection[Any], store: ObjectStore, log: logging.Logger) -> dict[str, Any]:
    with conn.cursor() as cur:
        cur.execute(SWEEP, (LINK_TTL, JOB_TTL))
        row = cur.fetchone()
    summary: dict[str, Any] = dict(row[0]) if row and row[0] else {}
    if summary.get("skipped") is True:
        return {"skipped": True}
    # One line per import the sweep ended, as the job logs the imports it ends.
    for ended in summary.get("ended") or []:
        event(
            log,
            "maps.import.failed",
            logging.WARNING,
            tenant_id=ended.get("tenant_id"),
            site_id=ended.get("site_id"),
            import_id=ended.get("import_id"),
            correlation_id=ended.get("correlation_id"),
            state=ended.get("state"),
            reason=ended.get("reason"),
        )
    done: list[dict[str, str]] = []
    failed = 0
    for item in summary.get("cleanup") or []:
        try:
            store.delete(item["key"])
        except (S3Error, KeyRefused, OSError) as err:
            failed += 1
            event(
                log,
                "maps.import.cleanup_failed",
                logging.WARNING,
                tenant_id=item.get("tenant_id"),
                import_id=item.get("import_id"),
                error=f"{type(err).__name__}",
            )
            continue
        done.append(item)
    cleared = 0
    if done:
        with conn.cursor() as cur:
            cur.execute(CLEANED, (json.dumps(done),))
            result = cur.fetchone()
            cleared = int(result[0]) if result else 0
    published, publish_failed = _clean(
        conn, store, log, summary.get("publish_cleanup") or [], PUBLISHES_CLEANED
    )
    if published:
        event(log, "maps.publish.cleaned", deleted=published)
    return {
        "expired": summary.get("expired", 0),
        "failed": summary.get("failed", 0),
        "deleted": cleared,
        "delete_failed": failed + publish_failed,
        "publishes_failed": summary.get("publishes_failed", 0),
        "publishes_deleted": published,
    }


def _clean(
    conn: psycopg.Connection[Any],
    store: ObjectStore,
    log: logging.Logger,
    items: list[dict[str, Any]],
    cleaned_sql: str,
) -> tuple[int, int]:
    """Deletes each entry's object, then clears the entries deleted; returns (cleared, failed)."""
    done: list[dict[str, Any]] = []
    failed = 0
    for item in items:
        try:
            store.delete(item["key"])
        except (S3Error, KeyRefused, OSError) as err:
            failed += 1
            event(
                log,
                "maps.publish.cleanup_failed",
                logging.WARNING,
                tenant_id=item.get("tenant_id"),
                publish_id=item.get("publish_id"),
                error=f"{type(err).__name__}",
            )
            continue
        done.append(item)
    if not done:
        return 0, failed
    with conn.cursor() as cur:
        cur.execute(cleaned_sql, (json.dumps(done),))
        result = cur.fetchone()
    return (int(result[0]) if result else 0), failed


def loop(store: ObjectStore, log: logging.Logger) -> Loop:
    return Loop("maps.imports_sweep", INTERVAL_S, lambda conn: sweep(conn, store, log), TIMEOUT_S)
