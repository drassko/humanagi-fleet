"""The ground probe and the frame check (F-13 design §3).

The ground probe, defined once and used by the frame check and the grid (§8):
among the cloud points within 1 m horizontally of a node and from 3 m below to
0.5 m above it, the ground is the highest cluster of at least 20 points within
0.1 m of height; a node with no such cluster has no ground. Every threshold is
a named parameter, stored with each import and grid.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import asdict, dataclass
from typing import Any

import numpy as np
from numpy.typing import NDArray
from scipy.spatial import cKDTree


@dataclass(frozen=True)
class ProbeParams:
    radius_m: float = 1.0
    below_m: float = 3.0
    above_m: float = 0.5
    band_m: float = 0.1
    min_points: int = 20
    frame_min_fraction: float = 0.95
    """The share of nodes that must find ground for the graph to be in the cloud's frame."""

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class Node:
    node_id: int
    x: float
    y: float
    z: float


class FrameMismatch(Exception):  # noqa: N818 - the import's failure reason
    """Too few nodes find ground: the graph is not in the cloud's frame."""

    def __init__(self, missing: list[int], fraction: float) -> None:
        super().__init__(f"{len(missing)} nodes find no ground ({fraction:.1%} do)")
        self.missing = missing
        self.fraction = fraction


class GroundProbe:
    """Ground heights under points of the map, from one cloud."""

    def __init__(self, points: NDArray[np.float32], params: ProbeParams | None = None) -> None:
        self.params = params or ProbeParams()
        self._points = points
        self._tree = cKDTree(points[:, :2])

    def ground_at(self, x: float, y: float, z: float) -> float | None:
        p = self.params
        idx = self._tree.query_ball_point([x, y], p.radius_m)
        if len(idx) < p.min_points:
            return None
        zs = np.sort(self._points[idx, 2].astype(np.float64))
        zs = zs[(zs >= z - p.below_m) & (zs <= z + p.above_m)]
        if len(zs) < p.min_points:
            return None
        # For each point, how many points lie within band_m above it.
        upper = np.searchsorted(zs, zs + p.band_m, side="right")
        counts = upper - np.arange(len(zs))
        dense = np.nonzero(counts >= p.min_points)[0]
        if len(dense) == 0:
            return None
        start = int(dense[-1])
        return float(np.median(zs[start : int(upper[start])]))

    def grounds(self, nodes: Sequence[Node]) -> dict[int, float | None]:
        return {n.node_id: self.ground_at(n.x, n.y, n.z) for n in nodes}


def frame_check(probe: GroundProbe, nodes: Sequence[Node]) -> dict[int, float | None]:
    """Each node's ground; FrameMismatch when fewer than frame_min_fraction find it."""
    grounds = probe.grounds(nodes)
    if not nodes:
        return grounds
    missing = sorted(i for i, g in grounds.items() if g is None)
    fraction = 1 - len(missing) / len(nodes)
    if fraction < probe.params.frame_min_fraction:
        raise FrameMismatch(missing, fraction)
    return grounds


def nodes_from_rows(route_rows: dict[str, Any]) -> list[Node]:
    """The route rows' nodes (api's normalised form, packages/shared/src/maps)."""
    return [
        Node(int(n["node_id"]), float(n["x"]), float(n["y"]), float(n["z"]))
        for n in route_rows.get("nodes", [])
    ]
