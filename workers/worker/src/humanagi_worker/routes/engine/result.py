"""The plan result (F-16 TP §6, plan item 7).

Assembles `humanagi.route-plan-result.v1`: the outcome by TP §6's rules (`ok`
with nothing dropped and no warning; `ok_with_warnings` with a dropped stop or a
plan or leg warning; `infeasible` with no route), the caveats of what the
estimate leaves out, and reason and warning messages in CLAUDE.md §20.8 wording.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from humanagi_worker.routes.engine.legs import leg_via
from humanagi_worker.routes.engine.order import Dropped, Ordering
from humanagi_worker.routes.engine.tables import Tables
from humanagi_worker.routes.engine_version import ENGINE_VERSION

CAVEATS_BASE = ["travel_time_only", "energy_profile_unconfirmed", "capture_duration_unknown"]


def caveats(tables: Tables | None) -> list[str]:
    out = list(CAVEATS_BASE)
    if tables is None or tables.params.navigate_overhead_s == 0:
        out.append("navigate_turns_not_estimated")
    return out


def _name(names: Mapping[int, str], node: int) -> str:
    label = names.get(node)
    return f"{label} (node {node})" if label else f"Node {node}"


def dropped_message(d: Dropped, names: Mapping[int, str]) -> str:
    who = _name(names, d.node_id)
    if d.reason == "unreachable_from_start":
        return f"{who} can't be reached from the start"
    if d.reason == "no_way_to_end":
        return f"{who} has no way back to the end"
    if d.reason == "unreachable_in_order":
        return f"{who} can't be placed in any order of the stops"
    if d.reason == "node_not_in_version":
        return f"{who} is not in this map version"
    if d.reason == "chain_dropped":
        return f"{who} was left out with its locked chain: {cause_text(d.detail, names)}"
    return f"{who} was left out ({d.reason})"


def cause_text(detail: Mapping[str, object], names: Mapping[int, str]) -> str:
    """Why a locked chain was left out (F-17b TP §5 step 2), from its `chain_dropped` detail."""
    cause = str(detail.get("cause"))
    raw = detail.get("node")
    node = raw if isinstance(raw, int) else -1
    what = ("via-point at " if detail.get("via") else "") + _name(names, node)
    if cause == "via_unreachable":
        return f"{what} can't be reached"
    if cause == "unreachable_from_start":
        return f"{what} can't be reached from the start"
    if cause == "no_way_to_end":
        return f"{what} has no way back to the end"
    if cause == "node_not_in_version":
        return f"{what} is not in this map version"
    return f"{what} can't be placed in any order of the stops"


def pair_message(a: int, b: int, names: Mapping[int, str]) -> str:
    return f"Order {_name(names, a)} before {_name(names, b)} released: one of them was left out"


def build_result(
    tables: Tables | None,
    ordering: Ordering,
    *,
    version: Mapping[str, Any],
    robot_model: str,
    poi_of: Mapping[int, str],
    names: Mapping[int, str] | None = None,
    time_limit_s: float | None = 2.5,
    stop_intent: Mapping[int, tuple[bool, list[int]]] | None = None,
    end_intent: tuple[bool, list[int]] | None = (False, []),
) -> dict[str, Any]:
    """`poi_of` maps a stop node to its POI id; `names` maps nodes to display names. F-17b:
    `stop_intent` maps a stop node to its (locked, via-points) and `end_intent` is the end leg's;
    legs are joined through the via-points and the stops echo them (TP §6). `end_intent=None`: the
    end-tied chain was left out, so the end leg is plain and the end stop echoes nothing (the draft
    keeps its own end lock)."""
    names = names or {}
    stop_intent = stop_intent or {}
    params = tables.params if tables is not None else None
    engine = {
        "version": ENGINE_VERSION,
        "solver": ordering.solver,
        "limitFired": ordering.limit_fired,
        "solveMs": ordering.solve_ms,
        "chains": True,
        "params": {
            "hopOverheadS": params.hop_overhead_s if params else 0.0,
            "navigateOverheadS": params.navigate_overhead_s if params else 0.0,
            "blindFactor": params.blind_factor if params else 2.0,
            "solutionLimit": 200,
            "timeLimitS": time_limit_s,
        },
    }
    dropped = [
        {
            "poiId": poi_of.get(d.node_id),
            "nodeId": d.node_id,
            "reason": d.reason,
            "detail": dict(d.detail),
            "message": dropped_message(d, names),
        }
        for d in ordering.dropped
    ]
    warnings: list[dict[str, Any]] = [
        {
            "code": "order_pair_released",
            "objects": {"before": a, "after": b},
            "message": pair_message(a, b, names),
        }
        for a, b in ordering.released
    ]
    base: dict[str, Any] = {
        "planningSpace": "graph",
        "version": {"number": int(version["number"]), "id": str(version["id"])},
        "robotModel": robot_model,
        "engine": engine,
        "dropped": dropped,
        "warnings": warnings,
    }
    empty_totals = {
        "lengthM": 0.0,
        "travelTimeS": 0.0,
        "anchorCount": 0,
        "energy": None,
        "dwellS": None,
        "caveats": caveats(tables),
    }
    if ordering.reason is not None or tables is None or ordering.start is None:
        return {**base, "outcome": "infeasible", "stops": [], "legs": [], "totals": empty_totals}

    if ordering.end is None:
        return {**base, "outcome": "infeasible", "stops": [], "legs": [], "totals": empty_totals}
    sequence: list[int] = [ordering.start, *ordering.order, ordering.end]
    kinds = ["start", *(["poi"] * len(ordering.order)), "end"]
    stops: list[dict[str, Any]] = []
    legs: list[dict[str, Any]] = []
    elapsed = 0.0
    length = 0.0
    anchor_total = 0
    intents = [
        (False, []),
        *[stop_intent.get(n, (False, [])) for n in ordering.order],
        end_intent if end_intent is not None else (False, []),
    ]
    for k, node in enumerate(sequence):
        locked, via = intents[k]
        if k > 0:
            one = leg_via(tables, sequence[k - 1], via, node, label=f"Leg {k} → {k + 1}")
            legs.append(
                {
                    "from": k - 1,
                    "to": k,
                    "nodes": one.nodes,
                    "anchors": one.anchors,
                    "hops": one.hops,
                    "lengthM": one.length_m,
                    "timeS": one.time_s,
                    "anchorCount": one.anchor_count,
                    "warnings": one.warnings,
                }
            )
            elapsed += one.time_s
            length += one.length_m
            anchor_total += one.anchor_count
        stop: dict[str, Any] = {
            "kind": kinds[k],
            "poiId": poi_of.get(node) if kinds[k] == "poi" else None,
            "nodeId": node,
            "arrivalS": round(elapsed, 3),
        }
        if kinds[k] != "start" and not (kinds[k] == "end" and end_intent is None):
            stop["locked"] = locked
            stop["via"] = list(via)
        stops.append(stop)
    has_warning = bool(warnings) or any(lg["warnings"] for lg in legs)
    outcome = "ok_with_warnings" if dropped or has_warning else "ok"
    return {
        **base,
        "outcome": outcome,
        "stops": stops,
        "legs": legs,
        "totals": {
            "lengthM": round(length, 3),
            "travelTimeS": round(elapsed, 3),
            "anchorCount": anchor_total,
            "energy": None,
            "dwellS": None,
            "caveats": caveats(tables),
        },
    }
