"""The ground probe and the frame check on the real fixtures (F-13 plan P4, §3)."""

from __future__ import annotations

from pathlib import Path

import pytest
from map_data import load_graph

from humanagi_worker.maps.pcd import read_pcd
from humanagi_worker.maps.probe import FrameMismatch, GroundProbe, Node, frame_check


def nodes_of(site: str, dx: float = 0.0) -> list[Node]:
    return [
        Node(n["id"], n["pose"]["x"] + dx, n["pose"]["y"], n["pose"]["z"])
        for n in load_graph(site)["graph"]
    ]


@pytest.fixture(scope="module", params=["site-a", "site-c"])
def site(request: pytest.FixtureRequest, map_fixtures: Path) -> tuple[str, GroundProbe]:
    cloud = read_pcd((map_fixtures / request.param / "cloud.pcd").open("rb"))
    return request.param, GroundProbe(cloud.points)


def test_every_node_finds_ground(site: tuple[str, GroundProbe]) -> None:
    name, probe = site
    grounds = frame_check(probe, nodes_of(name))
    assert all(g is not None for g in grounds.values())


def test_the_lidar_height_is_plausible_for_a_quadruped(site: tuple[str, GroundProbe]) -> None:
    name, probe = site
    nodes = nodes_of(name)
    grounds = probe.grounds(nodes)
    heights = sorted(n.z - g for n in nodes if (g := grounds[n.node_id]) is not None)
    median = heights[len(heights) // 2]
    # Measured on the fixtures: 0.446 m (A) and 0.430 m (C); input 4 confirms the A2-W's.
    assert 0.3 < median < 0.6


def test_a_graph_shifted_by_500_m_is_in_another_frame(site: tuple[str, GroundProbe]) -> None:
    name, probe = site
    with pytest.raises(FrameMismatch) as caught:
        frame_check(probe, nodes_of(name, dx=500.0))
    assert caught.value.fraction == 0.0
    assert len(caught.value.missing) == len(nodes_of(name))


def test_an_empty_graph_passes_the_frame_check(site: tuple[str, GroundProbe]) -> None:
    assert frame_check(site[1], []) == {}
