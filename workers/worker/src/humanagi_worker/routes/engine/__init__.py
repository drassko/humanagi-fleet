"""The route planning engine core (F-16 TP §1–§6, plan item 2).

Pure: it imports no database or storage module. Callers pass plain rows and get
plain data back: the tables job, the plan job, and later F-27's guide routes.
"""

from humanagi_worker.routes.engine.legs import (
    Leg,
    anchors,
    joined_path,
    leg,
    leg_from_nodes,
    leg_via,
    path,
)
from humanagi_worker.routes.engine.order import Dropped, Ordering, default_home, plan_order
from humanagi_worker.routes.engine.result import build_result, caveats
from humanagi_worker.routes.engine.space import (
    MAX_NODES,
    Arc,
    GraphTooLarge,
    Params,
    Space,
    build_space,
)
from humanagi_worker.routes.engine.tables import Tables, build_tables, decode, encode


def plan(
    tables: Tables,
    stops: list[int],
    docks: list[int],
    *,
    start: int | None = None,
    end: int | None = None,
    kind: str = "free",
    pairs: list[tuple[int, int]] | None = None,
    time_limit_s: float | None = 2.5,
    locks: list[bool] | None = None,
    vias: list[list[int]] | None = None,
    end_locked: bool = False,
    end_via: list[int] | None = None,
) -> Ordering:
    """Orders POI stop nodes on built tables (TP §5); `time_limit_s=None` turns OR-Tools'
    wall-clock limit off, for tests. F-17b: locks and via-points (TP §5)."""
    return plan_order(
        tables,
        stops,
        docks,
        start,
        end,
        kind,
        pairs,
        time_limit_s,
        locks=locks,
        vias=vias,
        end_locked=end_locked,
        end_via=end_via,
    )


__all__ = [
    "MAX_NODES",
    "Arc",
    "Dropped",
    "GraphTooLarge",
    "Leg",
    "Ordering",
    "Params",
    "Space",
    "Tables",
    "anchors",
    "build_result",
    "build_space",
    "build_tables",
    "caveats",
    "decode",
    "default_home",
    "encode",
    "joined_path",
    "leg",
    "leg_from_nodes",
    "leg_via",
    "path",
    "plan",
]
