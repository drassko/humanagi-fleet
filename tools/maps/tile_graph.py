"""A 10,000-node pose graph for timing F-13's graph checks (design NFR, Verification Plan).

Run by hand, never in CI:

    python3 tools/maps/tile_graph.py --out graph-10000.json

It tiles fixture C's real graph (packages/shared/fixtures/maps/site-c) side by
side, 200 m apart, with each copy's ids offset so they stay unique, until it has
exactly 10,000 nodes; nodes past 10,000 are dropped with their links. The file
is only for timing: its positions don't match any cloud, so an import of it
fails at the worker's frame check, which is expected.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

NODES = 10_000
SPACING_M = 200.0
SOURCE = (
    Path(__file__).resolve().parents[2]
    / "packages/shared/fixtures/maps/site-c/graph.json"
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    base = json.loads(SOURCE.read_text())["graph"]
    step = max(n["id"] for n in base) + 1
    nodes: list[dict] = []
    copy = 0
    while len(nodes) < NODES:
        for n in base:
            pose = dict(n["pose"], x=n["pose"]["x"] + copy * SPACING_M)
            nodes.append(
                {
                    "id": n["id"] + copy * step,
                    "name": n.get("name", ""),
                    "neighbors": [m + copy * step for m in n["neighbors"]],
                    "pose": pose,
                }
            )
        copy += 1
    nodes = nodes[:NODES]
    kept = {n["id"] for n in nodes}
    for n in nodes:
        n["neighbors"] = [m for m in n["neighbors"] if m in kept]
    args.out.write_text(json.dumps({"graph": nodes}))
    edges = sum(len(n["neighbors"]) for n in nodes) // 2
    size = args.out.stat().st_size
    print(f"{args.out}: {len(nodes)} nodes, {edges} edges, {size:,} bytes")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
