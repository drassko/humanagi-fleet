"""F-13's manual check on the full sample sites (design, Verification Plan).

Run by hand on the owner's machine, never in CI (the samples are git-ignored):

    uv run --project workers/worker python tools/maps/site_report.py \
        --samples sample_maps --out <folder for the grid images>

For every site (one `pcd_maps/<name>.pcd` with its `poses/<name>.json`) it runs
the worker's own code, with the default parameters, and prints:
  - the frame check: how many route nodes find ground (at least 95 % must);
  - the measured LiDAR height above the ground (the median and its spread);
  - the grid acceptance figures (design §8): route nodes on free cells,
    samples every 0.25 m along edges on free cells (both at least 95 %), and
    the occupied share of the reached area (at least 2 %);
  - how long the grid took to build on this machine.
It writes each grid as `<name>.png` in the output folder, to compare by eye
with `map_images/<name>.png`. The site names stay on this machine: copy the
figures into the PR under the letters A–E, as docs/inputs/maps/SOURCE.md does.
"""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

from humanagi_worker.maps.grid import FREE, Edge, build_grid, edge_samples
from humanagi_worker.maps.pcd import read_pcd
from humanagi_worker.maps.probe import GroundProbe, Node

ACCEPT_NODES_FREE = 0.95
ACCEPT_EDGES_FREE = 0.95
ACCEPT_OCCUPIED = 0.02


def graph_of(path: Path) -> tuple[list[Node], list[Edge]]:
    g = json.loads(path.read_text())["graph"]
    nodes = [Node(n["id"], n["pose"]["x"], n["pose"]["y"], n["pose"]["z"]) for n in g]
    pairs = sorted(
        {(min(n["id"], m), max(n["id"], m)) for n in g for m in n["neighbors"]}
    )
    return nodes, [Edge(a, b) for a, b in pairs]


def report(name: str, cloud: Path, graph: Path, out: Path) -> bool:
    with cloud.open("rb") as f:
        points = read_pcd(f).points
    nodes, edges = graph_of(graph)

    grounds = GroundProbe(points).grounds(nodes)
    found = sum(g is not None for g in grounds.values())
    frame = found / len(nodes)

    started = time.monotonic()
    grid = build_grid(points, nodes, edges)
    seconds = time.monotonic() - started

    nodes_free = sum(grid.state_at(n.x, n.y) == FREE for n in nodes) / len(nodes)
    by_id = {n.node_id: n for n in nodes}
    samples = edge_samples(by_id, {n.node_id: 0.0 for n in nodes}, edges, 0.25)
    edges_free = sum(grid.state_at(x, y) == FREE for x, y, _ in samples) / len(samples)
    counts = grid.counts()
    occupied = counts["occupied"] / (counts["free"] + counts["occupied"])
    spread = grid.sensor_height_spread_m
    (out / f"{name}.png").write_bytes(grid.png())

    ok = (
        frame >= 0.95
        and nodes_free >= ACCEPT_NODES_FREE
        and edges_free >= ACCEPT_EDGES_FREE
        and occupied >= ACCEPT_OCCUPIED
    )
    print(f"== {name}: {len(points):,} points, {len(nodes)} nodes, {len(edges)} edges")
    print(
        f"   frame check: {found}/{len(nodes)} nodes find ground ({frame:.1%}; needs 95 %)"
    )
    print(f"   LiDAR height: {grid.sensor_height_m:.3f} m (spread {spread:.3f} m)")
    print(
        f"   grid: {grid.width} x {grid.height} cells of {grid.resolution_m} m, "
        f"built in {seconds:.1f} s on this machine"
    )
    print(
        f"   acceptance: nodes free {nodes_free:.1%}, edge samples free {edges_free:.1%} "
        f"(both need 95 %), occupied {occupied:.1%} (needs 2 %): {'PASS' if ok else 'FAIL'}"
    )
    if grid.warnings:
        print(f"   grid warnings: {[w['code'] for w in grid.warnings]}")
    return ok


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--samples", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    results = []
    for cloud in sorted((args.samples / "pcd_maps").glob("*.pcd")):
        graph = args.samples / "poses" / f"{cloud.stem}.json"
        if not graph.is_file():
            print(f"== {cloud.stem}: no poses/{cloud.stem}.json, skipped")
            continue
        results.append(report(cloud.stem, cloud, graph, args.out))
    return 0 if results and all(results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
