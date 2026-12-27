"""The routes.plans_sweep loop (F-16 TP §8; plan item 28).

Every 10 s it calls `app.route_plan_sweep()`, which closes, tenant by tenant,
the pending plans whose job ended without a result (timeout, busy,
internal_error, worker_lost, job_missing), publishes `site.route_plan.finished`
for each, and deletes plans finished more than 7 days ago. The tick hands the
counts back as its summary, which the loop runner's log line carries.
"""

from __future__ import annotations

from typing import Any

import psycopg
from humanagi_db import Loop

INTERVAL_S = 10
TIMEOUT_S = 8

SWEEP = "SELECT app.route_plan_sweep() AS summary"


def sweep(conn: psycopg.Connection[Any]) -> dict[str, Any]:
    with conn.cursor() as cur:
        cur.execute(SWEEP)
        row = cur.fetchone()
    summary: dict[str, Any] = dict(row[0]) if row and row[0] else {}
    if summary.get("skipped") is True:
        return {"skipped": True}
    return {"closed": summary.get("closed") or {}, "deleted": int(summary.get("deleted") or 0)}


def loop() -> Loop:
    return Loop("routes.plans_sweep", INTERVAL_S, sweep, TIMEOUT_S)
