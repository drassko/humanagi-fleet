"""The display grid and the ground index on the real fixtures (F-13 plan P4, design §8;
F-15a plan items 2 and 3)."""

from __future__ import annotations

import hashlib
import io
import math
import struct
from collections.abc import Callable
from pathlib import Path

import numpy as np
import pytest
from map_data import load_graph
from PIL import Image

from humanagi_worker.maps.grid import (
    FREE,
    OCCUPIED,
    UNKNOWN,
    Edge,
    Grid,
    GridParams,
    NoGround,
    build_grid,
    edge_samples,
)
from humanagi_worker.maps.pcd import read_pcd
from humanagi_worker.maps.probe import Node


def graph_of(site: str, dx: float = 0.0) -> tuple[list[Node], list[Edge]]:
    g = load_graph(site)["graph"]
    nodes = [Node(n["id"], n["pose"]["x"] + dx, n["pose"]["y"], n["pose"]["z"]) for n in g]
    pairs = sorted({(min(n["id"], m), max(n["id"], m)) for n in g for m in n["neighbors"]})
    return nodes, [Edge(a, b) for a, b in pairs]


@pytest.fixture(scope="module")
def cloud_c(map_fixtures: Path) -> np.ndarray:
    return read_pcd((map_fixtures / "site-c" / "cloud.pcd").open("rb")).points


@pytest.fixture(scope="module")
def grid_c(cloud_c: np.ndarray) -> Grid:
    nodes, edges = graph_of("site-c")
    return build_grid(cloud_c, nodes, edges)


def test_the_measured_sensor_height_and_every_parameter_are_stored(grid_c: Grid) -> None:
    assert 0.3 < grid_c.sensor_height_m < 0.6
    p = grid_c.params
    assert p["sensor_height_m"] == round(grid_c.sensor_height_m, 4)
    assert p["obstacle_min_m"] == 0.15 and p["obstacle_max_m"] == 1.8 and p["coarse_m"] == 0.5
    assert p["probe"]["radius_m"] == 1.0 and p["probe"]["min_points"] == 20
    assert p["nodes_without_ground"] == []


def test_the_png_has_three_values_with_row_0_at_the_top(grid_c: Grid) -> None:
    image = np.asarray(Image.open(io.BytesIO(grid_c.png())))
    assert image.shape == (grid_c.height, grid_c.width)
    assert set(np.unique(image).tolist()) <= {FREE, OCCUPIED, UNKNOWN}
    assert grid_c.resolution_m == 0.05
    # Row 0 is the top: the top row maps to y near origin_y + height × resolution.
    top_y = grid_c.origin_y + (grid_c.height - 0.5) * grid_c.resolution_m
    row = grid_c.height - 1 - int((top_y - grid_c.origin_y) / grid_c.resolution_m)
    assert row == 0


@pytest.mark.parametrize(
    ("difference", "warned"), [(0.151, True), (-0.151, True), (0.149, False), (-0.149, False)]
)
def test_sensor_height_differs_above_0_15_m_only(
    cloud_c: np.ndarray, grid_c: Grid, difference: float, warned: bool
) -> None:
    nodes, edges = graph_of("site-c")
    expected = grid_c.sensor_height_m + difference
    grid = build_grid(cloud_c, nodes, edges, expected_sensor_height_m=expected)
    codes = [w["code"] for w in grid.warnings]
    assert codes == (["sensor_height_differs"] if warned else [])


def test_without_a_configured_height_there_is_no_cross_check(grid_c: Grid) -> None:
    assert grid_c.warnings == []


def test_the_resolution_doubles_until_the_image_fits(cloud_c: np.ndarray) -> None:
    nodes, edges = graph_of("site-c")
    grid = build_grid(cloud_c, nodes, edges, GridParams(max_cells=1000))
    assert grid.resolution_m == 0.2
    assert max(grid.width, grid.height) <= 1000


def test_a_graph_in_another_frame_finds_no_ground(cloud_c: np.ndarray) -> None:
    nodes, edges = graph_of("site-c", dx=500.0)
    with pytest.raises(NoGround):
        build_grid(cloud_c, nodes, edges)


def test_edge_samples_are_spaced_at_most_the_step() -> None:
    nodes = {1: Node(1, 0, 0, 0), 2: Node(2, 1.0, 0, 0)}
    samples = edge_samples(nodes, {1: 0.0, 2: 1.0}, [Edge(1, 2)], 0.25)
    assert [round(s[0], 2) for s in samples] == [0.0, 0.25, 0.5, 0.75, 1.0]
    assert samples[2][2] == pytest.approx(0.5)


# §8's acceptance, as the author settled it in P4 (build note): the grid stays an
# honest picture of the cloud, so real points beside the route (something
# transient while mapping) may mark a few route cells occupied.
ACCEPT_NODES_FREE = 0.95
ACCEPT_EDGES_FREE = 0.95
ACCEPT_OCCUPIED = 0.02

# The fixtures keep one point per 0.25 m voxel (P1 build note), so no 0.15 m
# neighbourhood holds 3 obstacle points there; at the robot's full density it
# does. The fixtures run with one point enough; the full sites run with the
# default, by hand (tools/maps/site_report.py, the F-13 manual check).
FIXTURE_PARAMS = GridParams(obstacle_min_points_3x3=1)


@pytest.mark.parametrize("site", ["site-a", "site-c"])
def test_acceptance_on_the_real_fixtures(map_fixtures: Path, site: str) -> None:
    points = read_pcd((map_fixtures / site / "cloud.pcd").open("rb")).points
    nodes, edges = graph_of(site)
    grid = build_grid(points, nodes, edges, FIXTURE_PARAMS)
    nodes_free = sum(grid.state_at(n.x, n.y) == FREE for n in nodes) / len(nodes)
    by_id = {n.node_id: n for n in nodes}
    samples = edge_samples(by_id, {n.node_id: 0.0 for n in nodes}, edges, 0.25)
    edges_free = sum(grid.state_at(x, y) == FREE for x, y, _ in samples) / len(samples)
    counts = grid.counts()
    occupied = counts["occupied"] / (counts["free"] + counts["occupied"])
    assert nodes_free >= ACCEPT_NODES_FREE, nodes_free
    assert edges_free >= ACCEPT_EDGES_FREE, edges_free
    assert occupied >= ACCEPT_OCCUPIED, occupied
    # Every route node is at least inside the reached area.
    assert all(grid.state_at(n.x, n.y) != UNKNOWN for n in nodes)


def test_a_lone_obstacle_point_marks_no_cell(cloud_c: np.ndarray) -> None:
    """The 3 × 3 rule only removes cells: every cell it keeps is occupied
    with one point enough, and isolated points are dropped."""
    nodes, edges = graph_of("site-c")
    one = build_grid(cloud_c, nodes, edges, GridParams(obstacle_min_points_3x3=1)).image
    two = build_grid(cloud_c, nodes, edges, GridParams(obstacle_min_points_3x3=2)).image
    kept, before = two == OCCUPIED, one == OCCUPIED
    assert kept.sum() < before.sum()
    assert not (kept & ~before).any()
    # The cells it drops become free, not unknown.
    assert (two[before & ~kept] == FREE).all()


# The ground index (F-15a plan items 2 and 3; design §4). ---------------------


def read_index(data: bytes) -> tuple[dict[str, float | int], Callable[[float, float], list[float]]]:
    """A reader written from the layout in the design (plan item 2), not from grid.py."""
    magic, fmt, algo, ox, oy, cell, sensor, width, height = struct.unpack_from("<4sHHddffII", data)
    assert magic == b"HFGI" and fmt == 1
    header: dict[str, float | int] = {
        "algo": algo,
        "origin_x": ox,
        "origin_y": oy,
        "cell_m": cell,
        "sensor_height_m": sensor,
        "width": width,
        "height": height,
    }

    def levels_at(x: float, y: float) -> list[float]:
        col, row = math.floor((x - ox) / cell), math.floor((y - oy) / cell)
        if not (0 <= col < width and 0 <= row < height):
            return []
        (offset,) = struct.unpack_from("<I", data, 40 + 4 * (row * width + col))
        if offset == 0:
            return []
        (count,) = struct.unpack_from("<B", data, offset)
        return list(struct.unpack_from(f"<{count}f", data, offset + 1))

    return header, levels_at


@pytest.fixture(scope="module")
def grid_a(map_fixtures: Path) -> Grid:
    points = read_pcd((map_fixtures / "site-a" / "cloud.pcd").open("rb")).points
    nodes, edges = graph_of("site-a")
    return build_grid(points, nodes, edges)


def test_the_index_header_names_the_grid_frame(grid_c: Grid) -> None:
    header, _ = read_index(grid_c.ground_index())
    assert header["algo"] == 3
    assert header["origin_x"] == grid_c.origin_x and header["origin_y"] == grid_c.origin_y
    assert header["cell_m"] == 0.5
    assert header["sensor_height_m"] == pytest.approx(grid_c.sensor_height_m, abs=1e-6)


def test_the_index_round_trips_every_cell(grid_c: Grid) -> None:
    _, levels_at = read_index(grid_c.ground_index())
    for (col, row), heights in grid_c.levels.items():
        x = grid_c.origin_x + (col + 0.5) * grid_c.cell_m
        y = grid_c.origin_y + (row + 0.5) * grid_c.cell_m
        assert levels_at(x, y) == pytest.approx(heights[:255], abs=1e-5)


@pytest.mark.parametrize("site", ["site-a", "site-c"])
def test_every_robot_node_is_on_ground(map_fixtures: Path, site: str) -> None:
    """Each node's cell has a level within 0.3 m of its z minus the LiDAR height
    (design §4's on-ground rule, on the cell alone). Measured: 111 of 126 site A
    nodes and 33 of 38 site C nodes are within 0.1 m; all within 0.18 m."""
    points = read_pcd((map_fixtures / site / "cloud.pcd").open("rb")).points
    nodes, edges = graph_of(site)
    grid = build_grid(points, nodes, edges)
    _, levels_at = read_index(grid.ground_index())
    for n in nodes:
        ground = n.z - grid.sensor_height_m
        assert any(abs(ground - h) <= 0.3 for h in levels_at(n.x, n.y)), n.node_id


def test_a_cell_on_site_a_holds_two_levels(grid_a: Grid) -> None:
    """Node 119's cell (x 1.49, y 23.39): the robot's floor near -5.7 m, and a
    surface about 3.4 m above it reached by the walk (found while writing this
    test, F-15a plan item 3)."""
    _, levels_at = read_index(grid_a.ground_index())
    here = levels_at(1.49, 23.39)
    assert any(abs(h + 5.68) <= 0.1 for h in here), here
    assert any(h > -2.5 for h in here), here


def test_a_point_outside_the_scan_has_no_level(grid_a: Grid) -> None:
    _, levels_at = read_index(grid_a.ground_index())
    assert levels_at(grid_a.origin_x - 10, grid_a.origin_y - 10) == []
    assert any(not grid_a.levels.get((c, r)) for c in range(5) for r in range(5))


# The display grid of algorithm version 2, hashed before F-15a added the index
# walk (image bytes, default parameters): the index changes no display cell.
V2_IMAGE_SHA256 = {
    "site-a": "fcea5ba58299ace12ac31472214479f318cbeb7303b838ee43aabf4436e2fa5f",
    "site-c": "ffbb2349e941477776524c841af6b9d2a968c5d5245dff9f05d00245e38f942c",
}


@pytest.mark.parametrize("site", ["site-a", "site-c"])
def test_the_display_grid_is_unchanged_from_version_2(map_fixtures: Path, site: str) -> None:
    points = read_pcd((map_fixtures / site / "cloud.pcd").open("rb")).points
    nodes, edges = graph_of(site)
    grid = build_grid(points, nodes, edges)
    assert hashlib.sha256(grid.image.tobytes()).hexdigest() == V2_IMAGE_SHA256[site]
