"""Legs and anchors (F-16 TP §2, §4; plan item 5).

A leg follows `next` pointers from one stop's node to the next stop's, through any
via-points (F-17b: a joined leg); its hops
come from the arc table. Anchors are where a `navigate` step ends: from the
current anchor c, the farthest node of the leg up to which the legacy robot's
own BFS route still matches the planned path (read from the `bfs` array); the
leg's last node is always an anchor.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from humanagi_worker.routes.engine.tables import Tables


@dataclass
class Leg:
    nodes: list[int]
    anchors: list[int]
    hops: list[dict[str, Any]]
    length_m: float
    time_s: float
    warnings: list[dict[str, Any]] = field(default_factory=list)

    @property
    def anchor_count(self) -> int:
        return len(self.anchors)

    @property
    def reachable(self) -> bool:
        return bool(self.nodes)


def path(tables: Tables, a: int, b: int) -> list[int]:
    """The least-cost path from node a to node b, as node ids; [] when unreachable."""
    idx = tables.index
    if a not in idx or b not in idx:
        return []
    i, j = idx[a], idx[b]
    if i == j:
        return [a]
    if int(tables.next[i, j]) < 0:
        return []
    out = [a]
    k = i
    while k != j:
        k = int(tables.next[k, j])
        out.append(tables.node_ids[k])
    return out


def anchors(tables: Tables, nodes: list[int]) -> list[int]:
    """The anchors of a planned path (TP §4)."""
    if len(nodes) < 2:
        return []  # a zero-length leg: the robot is already there, no navigate step
    idx = tables.index
    out: list[int] = []
    c = 0
    while c < len(nodes) - 1:
        src = idx[nodes[c]]
        j = c + 1
        while j < len(nodes) and int(tables.bfs[src, idx[nodes[j]]]) == idx[nodes[j - 1]]:
            j += 1
        anchor = j - 1
        out.append(nodes[anchor])
        c = anchor
    return out


def blind_message(label: str, count: int) -> str:
    noun = "blind edge" if count == 1 else "blind edges"
    return f"{label} uses {count} {noun}: obstacle avoidance off"


def one_way_message(label: str, a: int, b: int) -> str:
    return (
        f"{label} uses one-way edge {a} → {b}: kept on the planned path, "
        "not during the robot's own recovery"
    )


def joined_path(tables: Tables, a: int, via: list[int], b: int) -> list[int]:
    """The least-cost path from a through each via-point in order to b, joined into one
    node list (F-17b TP §3 step 1); [] when any piece is unreachable."""
    out: list[int] = []
    for x, y in zip([a, *via], [*via, b], strict=True):
        piece = path(tables, x, y)
        if not piece:
            return []
        out.extend(piece if not out else piece[1:])
    return out


def leg(tables: Tables, a: int, b: int, label: str | None = None) -> Leg:
    """One leg from node a to node b. `label` names it in warnings ("Leg 3 → 4"); without
    one (a leg lookup), warnings name the hop ("Hop 12 → 13")."""
    return leg_via(tables, a, [], b, label)


def leg_via(tables: Tables, a: int, via: list[int], b: int, label: str | None = None) -> Leg:
    """A joined leg from a through `via` to b (F-17b TP §3): one leg, its anchors and time
    worked out over the whole joined node list."""
    return leg_from_nodes(tables, joined_path(tables, a, via, b), label)


def leg_from_nodes(tables: Tables, nodes: list[int], label: str | None = None) -> Leg:
    """Hops, warnings, anchors, length and time of a planned node list (F-17b TP §3 step 2).
    The navigate overhead is counted once per anchor of the whole list."""
    if not nodes:
        return Leg([], [], [], 0.0, 0.0)
    hops: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    blind_hops: list[tuple[int, int]] = []
    for x, y in zip(nodes, nodes[1:], strict=False):
        arc = tables.arcs[(x, y)]
        hops.append(
            {
                "a": x,
                "b": y,
                "lengthM": round(arc.length_m, 3),
                "speedMps": round(arc.speed_mps, 3),
                "speedSource": arc.speed_source,
                "blind": arc.blind,
                "timeS": round(arc.time_s, 3),
            }
        )
        if arc.blind:
            blind_hops.append((x, y))
        if arc.one_way:
            name = label or f"Hop {x} → {y}"
            warnings.append(
                {
                    "code": "one_way_guidance",
                    "objects": {"a": x, "b": y},
                    "message": one_way_message(name, x, y),
                }
            )
    if blind_hops:
        if label is None:
            for x, y in blind_hops:
                warnings.insert(
                    0,
                    {
                        "code": "blind_edges",
                        "objects": {"a": x, "b": y},
                        "message": f"Hop {x} → {y} is blind: obstacle avoidance off",
                    },
                )
        else:
            warnings.insert(
                0,
                {
                    "code": "blind_edges",
                    "objects": {"hops": [[x, y] for x, y in blind_hops]},
                    "message": blind_message(label, len(blind_hops)),
                },
            )
    found = anchors(tables, nodes)
    length = sum(h["lengthM"] for h in hops)
    time = sum(tables.arcs[(x, y)].time_s for x, y in zip(nodes, nodes[1:], strict=False))
    time += tables.params.navigate_overhead_s * len(found)
    return Leg(nodes, found, hops, round(length, 3), round(time, 3), warnings)
