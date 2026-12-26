"""The display grid (F-13 design §8; ADR-0049).

A picture for people. Cells are classified only where the ground height is
known from the route graph; elsewhere they are unknown:

1. ground at the nodes, measured with the ground probe; the median of node
   height minus ground is the LiDAR's height for this map; seeds every 0.25 m
   along the edges, with interpolated heights;
2. the cloud binned into 0.5 m cells, each cell's points grouped into height
   clusters (gaps over 0.1 m separate clusters);
3. ground grows from the seeded cells to a neighbouring cell with a cluster
   whose base is within 0.25 m of the height carried there;
4. at 0.05 m, a point 0.15–1.8 m above its cell's ground is an obstacle point;
   a fine cell holding one is occupied when its 3 × 3 neighbourhood holds at
   least 3 (a lone point is noise); other fine cells of a reached cell are
   free; the rest unknown;
5. an 8-bit PNG (0 free, 100 occupied, 255 unknown; row 0 at the top,
   maximum y), with the resolution doubled until the image fits 8,192 cells.

Beside step 3, a second walk keeps every level it reaches per coarse cell: as
in step 3, a neighbour's cluster nearest the height carried is reached, here
only within 0.15 m (a 17° ramp per 0.5 m cell, so a wall is not climbed), and a
cell already reached at another height gains it as a new level when no level
of that cell is within 0.1 m. Seeds along the robot's own edges cover the
stairs it drove. The result, the walkable
surfaces connected to where the robot drove, is the ground index (F-15a design
§4, F15a-D23, R11; `ground_index()`); the display grid still uses step 3's
first level only.

Every number is a named parameter, stored with the grid. Every grid has trust
`display`: no bundle, no planning, warnings only (ADR-0049).
"""

from __future__ import annotations

import io
import math
import struct
from collections import deque
from collections.abc import Sequence
from dataclasses import asdict, dataclass, field
from typing import Any

import numpy as np
from numpy.typing import NDArray
from PIL import Image
from scipy import ndimage

from humanagi_worker.maps.probe import GroundProbe, Node, ProbeParams

# 2: a cell is occupied only when its 3 × 3 neighbourhood holds enough obstacle
# points (F-13 manual check, 2026-12-23): single stray points no longer count.
# 3: the ground index beside the grid (F-15a); the display grid is unchanged.
ALGO_VERSION = 3

GROUND_MAGIC = b"HFGI"
GROUND_FORMAT = 1
GROUND_HEADER = struct.Struct("<4sHHddffII")
"""magic, format, algo, origin_x, origin_y, cell_m, sensor_height_m, width, height (40 bytes)."""

FREE = 0
OCCUPIED = 100
UNKNOWN = 255


@dataclass(frozen=True)
class GridParams:
    seed_step_m: float = 0.25
    coarse_m: float = 0.5
    cluster_gap_m: float = 0.1
    step_m: float = 0.25
    resolution_m: float = 0.05
    obstacle_min_m: float = 0.15
    obstacle_max_m: float = 1.8
    obstacle_min_points_3x3: int = 3
    """Obstacle points a cell's 3 × 3 neighbourhood must hold for the cell, itself
    holding one, to be occupied: a lone point (dust, a reflection, a person
    walking beside the robot while it mapped) is not an obstacle; a wall, a
    line of points, is."""
    max_cells: int = 8192
    sensor_height_tolerance_m: float = 0.15
    level_merge_m: float = 0.1
    """A level reached within this of a level the cell already has is the same level."""
    level_step_m: float = 0.15
    """The ground index's walk steps up or down at most this per 0.5 m cell (a 17°
    ramp): a wall in the fixtures' 0.25 m voxels can't be climbed, and stairs the
    robot drove are covered by its own seeds along the edges."""
    probe: ProbeParams = field(default_factory=ProbeParams)

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class Edge:
    a: int
    b: int


@dataclass
class Grid:
    image: NDArray[np.uint8] = field(repr=False)
    """Rows from the top (maximum y), columns from the left (minimum x)."""
    resolution_m: float
    origin_x: float
    """Map-frame x of the image's lower-left corner."""
    origin_y: float
    sensor_height_m: float
    sensor_height_spread_m: float
    warnings: list[dict[str, Any]]
    params: dict[str, Any]
    levels: dict[tuple[int, int], list[float]] = field(default_factory=dict, repr=False)
    """Ground heights per coarse cell (column from min x, row from min y), sorted."""
    cell_m: float = 0.5
    level_width: int = 0
    level_height: int = 0

    def ground_index(self) -> bytes:
        """The ground index file (F-15a plan item 2): little-endian header, then
        width × height u32 offsets (row-major from the minimum x, y corner; 0 =
        no levels; a byte position from the start of the file), then records
        `u8 count, f32 heights[count]`."""
        w, h = self.level_width, self.level_height
        header = GROUND_HEADER.pack(
            GROUND_MAGIC,
            GROUND_FORMAT,
            ALGO_VERSION,
            self.origin_x,
            self.origin_y,
            self.cell_m,
            self.sensor_height_m,
            w,
            h,
        )
        offsets = np.zeros(w * h, dtype="<u4")
        records = bytearray()
        base = GROUND_HEADER.size + 4 * w * h
        for (col, row), heights in sorted(self.levels.items(), key=lambda kv: (kv[0][1], kv[0][0])):
            if not (0 <= col < w and 0 <= row < h) or not heights:
                continue
            kept = heights[:255]
            offsets[row * w + col] = base + len(records)
            records += struct.pack(f"<B{len(kept)}f", len(kept), *kept)
        return header + offsets.tobytes() + bytes(records)

    @property
    def width(self) -> int:
        return int(self.image.shape[1])

    @property
    def height(self) -> int:
        return int(self.image.shape[0])

    def counts(self) -> dict[str, int]:
        return {
            "free": int((self.image == FREE).sum()),
            "occupied": int((self.image == OCCUPIED).sum()),
            "unknown": int((self.image == UNKNOWN).sum()),
        }

    def state_at(self, x: float, y: float) -> int:
        """The cell value under a map-frame point (UNKNOWN outside the image)."""
        col = math.floor((x - self.origin_x) / self.resolution_m)
        row_from_bottom = math.floor((y - self.origin_y) / self.resolution_m)
        row = self.height - 1 - row_from_bottom
        if 0 <= col < self.width and 0 <= row < self.height:
            return int(self.image[row, col])
        return UNKNOWN

    def png(self) -> bytes:
        out = io.BytesIO()
        Image.fromarray(self.image, mode="L").save(out, format="PNG", optimize=True)
        return out.getvalue()


class NoGround(Exception):  # noqa: N818 - the grid's failure reason
    """No node of the graph finds ground: nothing can be classified."""


def edge_samples(
    nodes: dict[int, Node], grounds: dict[int, float], edges: Sequence[Edge], step: float
) -> list[tuple[float, float, float]]:
    """Points every `step` along each edge, with ground heights interpolated between its nodes."""
    out: list[tuple[float, float, float]] = []
    for e in edges:
        a, b = nodes.get(e.a), nodes.get(e.b)
        if a is None or b is None:
            continue
        length = math.hypot(b.x - a.x, b.y - a.y)
        steps = max(1, math.ceil(length / step))
        for k in range(steps + 1):
            t = k / steps
            out.append(
                (
                    a.x + t * (b.x - a.x),
                    a.y + t * (b.y - a.y),
                    grounds[e.a] + t * (grounds[e.b] - grounds[e.a]),
                )
            )
    return out


def build_grid(
    points: NDArray[np.float32],
    nodes: Sequence[Node],
    edges: Sequence[Edge],
    params: GridParams | None = None,
    expected_sensor_height_m: float | None = None,
) -> Grid:
    p = params or GridParams()
    pts = points.astype(np.float64)
    probe = GroundProbe(points, p.probe)

    # 1. Ground at the nodes; the LiDAR's height; seeds along the edges.
    measured = probe.grounds(nodes)
    heights = [n.z - g for n in nodes if (g := measured[n.node_id]) is not None]
    if not heights:
        raise NoGround("no node finds ground")
    sensor = float(np.median(heights))
    spread = float(np.percentile(heights, 90) - np.percentile(heights, 10))
    grounds = {
        n.node_id: (g if (g := measured[n.node_id]) is not None else n.z - sensor) for n in nodes
    }
    by_id = {n.node_id: n for n in nodes}
    seeds = [(n.x, n.y, grounds[n.node_id]) for n in nodes]
    seeds += edge_samples(by_id, grounds, edges, p.seed_step_m)

    # 2. Coarse cells and their height clusters (each cluster's base height).
    min_x, min_y = float(pts[:, 0].min()), float(pts[:, 1].min())
    max_x, max_y = float(pts[:, 0].max()), float(pts[:, 1].max())
    c = p.coarse_m
    ci = np.floor((pts[:, 0] - min_x) / c).astype(np.int64)
    cj = np.floor((pts[:, 1] - min_y) / c).astype(np.int64)
    order = np.lexsort((pts[:, 2], cj, ci))
    ci_s, cj_s, z_s = ci[order], cj[order], pts[order, 2]
    key = ci_s * (int(cj.max()) + 1) + cj_s
    starts = np.r_[0, np.nonzero(np.diff(key))[0] + 1]
    ends = np.r_[starts[1:], len(key)]
    bases: dict[tuple[int, int], NDArray[np.float64]] = {}
    for s, e in zip(starts.tolist(), ends.tolist(), strict=True):
        z = z_s[s:e]
        gaps = np.nonzero(np.diff(z) > p.cluster_gap_m)[0]
        bases[(int(ci_s[s]), int(cj_s[s]))] = z[np.r_[0, gaps + 1]]

    def nearest_base(cell: tuple[int, int], height: float, step: float = p.step_m) -> float | None:
        candidates = bases.get(cell)
        if candidates is None:
            return None
        d = np.abs(candidates - height)
        i = int(np.argmin(d))
        return float(candidates[i]) if d[i] <= step else None

    # 3. Grow the ground from the seeded cells.
    ground: dict[tuple[int, int], float] = {}
    queue: deque[tuple[int, int]] = deque()
    for x, y, zg in seeds:
        cell = (math.floor((x - min_x) / c), math.floor((y - min_y) / c))
        if cell in ground:
            continue
        found = nearest_base(cell, zg)
        ground[cell] = found if found is not None else zg
        queue.append(cell)
    while queue:
        cell = queue.popleft()
        carried = ground[cell]
        for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            nb = (cell[0] + dx, cell[1] + dy)
            if nb in ground:
                continue
            found = nearest_base(nb, carried)
            if found is not None:
                ground[nb] = found
                queue.append(nb)

    # 3b. Every level reachable in steps of at most step_m (the ground index).
    levels: dict[tuple[int, int], list[float]] = {}
    walk: deque[tuple[tuple[int, int], float]] = deque()

    def add_level(cell: tuple[int, int], z: float) -> None:
        have = levels.setdefault(cell, [])
        if all(abs(z - h) > p.level_merge_m for h in have):
            have.append(z)
            walk.append((cell, z))

    for x, y, _ in seeds:
        cell = (math.floor((x - min_x) / c), math.floor((y - min_y) / c))
        add_level(cell, ground[cell])
    while walk:
        cell, carried = walk.popleft()
        for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            found = nearest_base((cell[0] + dx, cell[1] + dy), carried, p.level_step_m)
            if found is not None:
                add_level((cell[0] + dx, cell[1] + dy), found)

    # 4. Classification at the fine resolution (doubled until it fits).
    res = p.resolution_m
    while max(max_x - min_x, max_y - min_y) / res > p.max_cells:
        res *= 2
    width = max(1, math.ceil((max_x - min_x) / res))
    height = max(1, math.ceil((max_y - min_y) / res))
    n_ci, n_cj = int(ci.max()) + 1, int(cj.max()) + 1
    reached = np.zeros((n_ci, n_cj), dtype=bool)
    ground_z = np.full((n_ci, n_cj), np.nan)
    for (a, b), g in ground.items():
        if 0 <= a < n_ci and 0 <= b < n_cj:
            reached[a, b] = True
            ground_z[a, b] = g
    col_coarse = np.minimum(np.floor((np.arange(width) + 0.5) * res / c).astype(np.int64), n_ci - 1)
    row_coarse = np.minimum(
        np.floor((np.arange(height) + 0.5) * res / c).astype(np.int64), n_cj - 1
    )
    # Indexed [x column, y row from the bottom].
    reached_fine = reached[np.ix_(col_coarse, row_coarse)]
    rel = pts[:, 2] - ground_z[ci, cj]
    obstacle = (rel > p.obstacle_min_m) & (rel < p.obstacle_max_m)
    hits = np.zeros((width, height), dtype=np.int32)
    fx = np.minimum(np.floor((pts[obstacle, 0] - min_x) / res).astype(np.int64), width - 1)
    fy = np.minimum(np.floor((pts[obstacle, 1] - min_y) / res).astype(np.int64), height - 1)
    np.add.at(hits, (fx, fy), 1)
    hood = ndimage.convolve(hits, np.ones((3, 3), dtype=np.int32), mode="constant")
    occ = (hits > 0) & (hood >= p.obstacle_min_points_3x3) & reached_fine

    grid_xy = np.full((width, height), UNKNOWN, dtype=np.uint8)
    grid_xy[reached_fine] = FREE
    grid_xy[occ] = OCCUPIED
    image = np.ascontiguousarray(np.flipud(grid_xy.T))

    warnings: list[dict[str, Any]] = []
    if (
        expected_sensor_height_m is not None
        and abs(sensor - expected_sensor_height_m) > p.sensor_height_tolerance_m
    ):
        warnings.append(
            {
                "code": "sensor_height_differs",
                "detail": (
                    f"The map's LiDAR height is {sensor:.2f} m; the configured height is "
                    f"{expected_sensor_height_m:.2f} m."
                ),
            }
        )
    stored = p.as_dict()
    stored.update(
        {
            "resolution_m": res,
            "sensor_height_m": round(sensor, 4),
            "sensor_height_spread_m": round(spread, 4),
            "nodes_without_ground": sorted(i for i, g in measured.items() if g is None),
        }
    )
    for heights in levels.values():
        heights.sort()
    return Grid(
        image,
        res,
        min_x,
        min_y,
        sensor,
        spread,
        warnings,
        stored,
        levels=levels,
        cell_m=c,
        level_width=n_ci,
        level_height=n_cj,
    )
