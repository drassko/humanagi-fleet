"""Graphs for the route engine's tests (F-16 plan item 20).

`site_space` reads the real reduced site fixtures (packages/shared/fixtures/maps),
as the published rows would hold them. `tiny_space` builds small synthetic graphs
for algorithm cases: synthetic test data, no real-world physics (CLAUDE.md §5.2).
"""

from __future__ import annotations

import json
import math
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from humanagi_worker.routes.engine import Params, Space, build_space

ROOT = Path(__file__).resolve().parents[4]
MAP_FIXTURES = ROOT / "packages/shared/fixtures/maps"
ROUTE_FIXTURES = ROOT / "packages/shared/fixtures/routes"


def site_rows(site: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[Any]]:
    graph = json.loads((MAP_FIXTURES / site / "graph.json").read_text())
    nodes = [{"id": n["id"], "neighbors": n["neighbors"], "dock": False} for n in graph["graph"]]
    pose = {n["id"]: n["pose"] for n in graph["graph"]}
    edges: dict[tuple[int, int], dict[str, Any]] = {}
    for n in graph["graph"]:
        for m in n["neighbors"]:
            if m not in pose or m == n["id"]:
                continue
            a, b = min(n["id"], m), max(n["id"], m)
            p, q = pose[a], pose[b]
            edges[(a, b)] = {
                "node_a": a,
                "node_b": b,
                "length_m": math.dist((p["x"], p["y"], p["z"]), (q["x"], q["y"], q["z"])),
                "direction": "both",
                "cost_factor": None,
            }
    return nodes, list(edges.values()), graph.get("edge_settings") or []


def site_space(site: str, params: Params | None = None) -> Space:
    nodes, edges, settings = site_rows(site)
    return build_space(nodes, edges, settings, {"assumed_robot_speed_mps": 0.5}, params)


def tiny_space(
    edges: Sequence[tuple[int, int, float]],
    *,
    directions: Mapping[tuple[int, int], str] | None = None,
    cost_factors: Mapping[tuple[int, int], float] | None = None,
    edge_settings: Sequence[Mapping[str, Any]] = (),
    docks: Sequence[int] = (),
    neighbor_order: Mapping[int, list[int]] | None = None,
    extra_nodes: Sequence[int] = (),
    params: Params | None = None,
) -> Space:
    """A synthetic graph from (a, b, length) edges, both ways unless `directions` says so."""
    ids = sorted({x for a, b, _ in edges for x in (a, b)} | set(extra_nodes))
    neighbors: dict[int, list[int]] = {i: [] for i in ids}
    for a, b, _ in edges:
        neighbors[a].append(b)
        neighbors[b].append(a)
    for i in ids:
        neighbors[i] = sorted(neighbors[i])
    if neighbor_order:
        neighbors.update(neighbor_order)
    nodes = [{"id": i, "neighbors": neighbors[i], "dock": i in docks} for i in ids]
    rows = [
        {
            "node_a": min(a, b),
            "node_b": max(a, b),
            "length_m": length,
            "direction": (directions or {}).get((min(a, b), max(a, b)), "both"),
            "cost_factor": (cost_factors or {}).get((min(a, b), max(a, b))),
        }
        for a, b, length in edges
    ]
    return build_space(nodes, rows, edge_settings, {"assumed_robot_speed_mps": 0.5}, params)
