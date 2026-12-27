"""The planning space (F-16 TP §2, plan item 3).

A directed graph built from one published version's rows: nodes with their
`neighbors` in file order, edges with direction and cost factor, the compiled
`edge_settings` and the version's settings. Per arc: the speed and where it came
from, the travel time and the cost the engine minimises. Keep-out needs no
handling: F-15a's publish blocks every edge a wall or no-go zone crosses
(ADR-0054). Pure: no database or storage access.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

MAX_NODES = 1_000
# scipy's csgraph treats an explicit 0 as "no edge"; a zero-length arc gets this floor.
MIN_COST = 1e-6

SOURCE_EDGE_SETTING = "edge_setting"
SOURCE_ASSUMED = "assumed"


class GraphTooLarge(Exception):  # noqa: N818 - the reason code's name
    def __init__(self, node_count: int) -> None:
        super().__init__(f"{node_count} nodes > {MAX_NODES}")
        self.node_count = node_count


@dataclass(frozen=True)
class Params:
    """The engine's cost parameters (named in TP §2; carried in the blob header)."""

    hop_overhead_s: float = 0.0
    navigate_overhead_s: float = 0.0
    blind_factor: float = 2.0


@dataclass(frozen=True)
class Arc:
    a: int
    b: int
    length_m: float
    speed_mps: float
    speed_source: str  # SOURCE_EDGE_SETTING or SOURCE_ASSUMED
    blind: bool
    one_way: bool
    time_s: float
    cost: float


@dataclass
class Space:
    node_ids: list[int]
    index: dict[int, int]
    neighbors: dict[int, list[int]]
    docks: list[int]
    arcs: dict[tuple[int, int], Arc]
    params: Params
    out: dict[int, list[Arc]] = field(default_factory=dict)

    def has(self, node_id: int) -> bool:
        return node_id in self.index


def _edge_settings(
    entries: Iterable[Mapping[str, Any]] | None,
) -> dict[tuple[int, int], Mapping[str, Any]]:
    out: dict[tuple[int, int], Mapping[str, Any]] = {}
    for entry in entries or ():
        nodes = entry.get("nodes")
        if not isinstance(nodes, Sequence) or len(nodes) != 2:
            continue
        a, b = int(nodes[0]), int(nodes[1])
        # An entry applies both ways, as the robot reads it (edge_settings.hpp).
        out[(min(a, b), max(a, b))] = entry
    return out


def build_space(
    nodes: Sequence[Mapping[str, Any]],
    edges: Sequence[Mapping[str, Any]],
    edge_settings: Iterable[Mapping[str, Any]] | None,
    settings: Mapping[str, Any] | None,
    params: Params | None = None,
) -> Space:
    """Builds the directed space; raises GraphTooLarge above MAX_NODES nodes.

    `nodes`: {id, neighbors, dock?}; `edges`: {node_a, node_b, length_m, direction,
    cost_factor}; `edge_settings`: the version's compiled entries; `settings`: the
    version's settings (`assumed_robot_speed_mps`).
    """
    p = params or Params()
    if len(nodes) > MAX_NODES:
        raise GraphTooLarge(len(nodes))
    node_ids = sorted(int(n["id"]) for n in nodes)
    index = {nid: i for i, nid in enumerate(node_ids)}
    neighbors = {int(n["id"]): [int(x) for x in (n.get("neighbors") or [])] for n in nodes}
    docks = sorted(int(n["id"]) for n in nodes if n.get("dock"))
    assumed = float((settings or {}).get("assumed_robot_speed_mps", 0.5))
    compiled = _edge_settings(edge_settings)
    arcs: dict[tuple[int, int], Arc] = {}
    for e in edges:
        a, b = int(e["node_a"]), int(e["node_b"])
        if a not in index or b not in index:
            continue
        lo, hi = min(a, b), max(a, b)
        entry = compiled.get((lo, hi), {})
        speed_value = entry.get("speed")
        if speed_value is not None:
            speed, source = float(speed_value), SOURCE_EDGE_SETTING
        else:
            speed, source = assumed, SOURCE_ASSUMED
        blind = bool(entry.get("blind", False))
        length = float(e["length_m"])
        cost_factor = float(e.get("cost_factor") or 1.0)
        time_s = length / speed + p.hop_overhead_s
        cost = max(time_s * cost_factor * (p.blind_factor if blind else 1.0), MIN_COST)
        direction = e.get("direction") or "both"
        one_way = direction != "both"
        # Stored node_a < node_b; a_to_b runs lo → hi.
        pairs: list[tuple[int, int]] = []
        if direction in ("both", "a_to_b"):
            pairs.append((lo, hi))
        if direction in ("both", "b_to_a"):
            pairs.append((hi, lo))
        for x, y in pairs:
            arcs[(x, y)] = Arc(x, y, length, speed, source, blind, one_way, time_s, cost)
    space = Space(node_ids, index, neighbors, docks, arcs, p)
    for arc in sorted(arcs.values(), key=lambda r: (r.a, r.b)):
        space.out.setdefault(arc.a, []).append(arc)
    return space
