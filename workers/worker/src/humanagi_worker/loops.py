"""The worker's timed loops (F-20a Technical Plan §7 and §11).

Features add their loops here (F-13's `maps.imports_sweep`, F-15b's
`maps.poi_links`, F-16's `routes.plans_sweep`, F-20's relay).
Each loop's database function takes its own advisory lock.
"""

from __future__ import annotations

import logging
from typing import Any

import psycopg
from humanagi_db import Loop, LoopTick, job_cleanup, job_stats

from humanagi_worker.logging import JobLogger, bind_loop, event
from humanagi_worker.maps.expire import loop as imports_sweep
from humanagi_worker.maps.poi_links import loop as poi_links
from humanagi_worker.routes.plans_sweep import loop as plans_sweep
from humanagi_worker.storage import ObjectStore


def build_loops(log: logging.Logger, store: ObjectStore | None = None) -> list[Loop]:
    def cleanup(conn: psycopg.Connection[Any]) -> dict[str, Any]:
        summary = job_cleanup(conn)
        if summary.get("skipped") is True:
            return {"skipped": True}
        counts: dict[str, Any] = {"deleted": summary.get("deleted", 0)}
        for reason in ("expired", "lease_lapsed"):
            jobs = summary.get(reason) or []
            counts[reason] = len(jobs)
            for job in jobs:
                # No last_error: the loop has no tenant (§11).
                event(
                    log,
                    "dead",
                    logging.ERROR,
                    dead_reason=reason,
                    job_id=job.get("job_id"),
                    tenant_id=job.get("tenant_id"),
                    queue=job.get("queue"),
                    correlation_id=job.get("correlation_id"),
                )
        return counts

    def stats(conn: psycopg.Connection[Any]) -> dict[str, Any]:
        rows = job_stats(conn)
        for row in rows:
            event(
                log,
                "queue_stats",
                queue=row["queue"],
                queued=row["queued"],
                active=row["active"],
                dead_total=row["dead_total"],
                completed_60s=row["completed_60s"],
                dead_60s=row["dead_60s"],
                oldest_due_s=round(float(row["oldest_due_s"]), 3),
            )
        return {"queues": len(rows)}

    loops = [
        Loop("jobs.cleanup", 30, cleanup, 20),
        Loop("jobs.stats", 60, stats, 20),
        # F-15b: links verified captures to POIs; needs no object store.
        poi_links(),
        # F-16: closes plans whose job ended without a result.
        plans_sweep(),
    ]
    if store is not None:
        # F-13: the imports sweep deletes incoming objects, so it needs storage.
        loops.append(imports_sweep(store, log))
    return loops


def tick_logger(log: logging.Logger) -> Any:
    """The LoopRunner's log callback: one line per tick, at error level when it failed."""

    def write(tick: LoopTick) -> None:
        loop_log: JobLogger = bind_loop(log, tick.loop)
        fields: dict[str, Any] = {
            "outcome": tick.outcome,
            "duration_ms": int(tick.duration_s * 1000),
            "summary": dict(tick.summary),
        }
        if tick.error is not None:
            fields["error"] = tick.error
        event(
            loop_log,
            "loop_tick",
            logging.ERROR if tick.outcome == "failed" else logging.INFO,
            **fields,
        )

    return write
