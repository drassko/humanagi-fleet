"""The maps.poi_links loop (F-15b design TP §7; plan item 17).

Every 60 s it calls `app.poi_link_sweep(1000)`, which links up to 1,000
verified captures per tenant to their POIs, once each, by the fixed `poi_ref`
grammar, and returns counts by method and by reason. The tick hands those
counts back as its summary, which the loop runner's log line carries.
"""

from __future__ import annotations

from typing import Any

import psycopg
from humanagi_db import Loop

INTERVAL_S = 60
TIMEOUT_S = 50
LIMIT = 1000

SWEEP = "SELECT app.poi_link_sweep(%s) AS summary"


def sweep(conn: psycopg.Connection[Any]) -> dict[str, Any]:
    with conn.cursor() as cur:
        cur.execute(SWEEP, (LIMIT,))
        row = cur.fetchone()
    summary: dict[str, Any] = dict(row[0]) if row and row[0] else {}
    if summary.get("skipped") is True:
        return {"skipped": True}
    return {"linked": summary.get("linked") or {}, "unmatched": summary.get("unmatched") or {}}


def loop() -> Loop:
    return Loop("maps.poi_links", INTERVAL_S, sweep, TIMEOUT_S)
