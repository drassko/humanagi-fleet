#!/usr/bin/env python3
"""Make a committed map fixture from a real sample site (F-13, design plan P1).

Reads one site of the git-ignored sample maps (input 5) and writes a reduced copy:
the point cloud voxel-downsampled, node and site names replaced, coordinates
unchanged. Run by hand on the machine that holds the samples; never in CI:

    uv run --with numpy python tools/maps/reduce_sample_map.py \
        --source sample_maps --site <file stem> --label site-a \
        --out packages/shared/fixtures/maps/site-a [--header-variant <dir>] \
        [--mission sample_maps/missions/<file>.json]

The source folder holds ``pcd_maps/<stem>.pcd`` and ``poses/<stem>.json``. With
``--mission`` (F-16 plan item 18) it also writes ``stops.json``: the mission's
``navigate`` targets as node ids in mission order; no asset or site name is written. The
fixtures are real data (CLAUDE.md §5.2); the owner agreed to commit reduced
copies of sites A and C on 2026-12-21 (docs/inputs/maps/SOURCE.md). This script
runs no probe or grid code: the worker's tests check the fixtures (plan P4).
"""

from __future__ import annotations

import argparse
import json
import uuid
from pathlib import Path

import numpy as np

MAX_BYTES = 4 * 1024 * 1024  # 4 MiB per cloud (raised from 2 MiB in P1: see the F-13 build notes)
KEPT_NAMES = {"home"}  # generic names that identify nothing


def read_pcd(path: Path) -> tuple[list[str], np.ndarray]:
    """The header lines and the x y z float32 points of a binary PCD v0.7 file."""
    raw = path.read_bytes()
    header: list[str] = []
    pos = 0
    while True:
        end = raw.index(b"\n", pos)
        line = raw[pos:end].decode("ascii").strip()
        pos = end + 1
        header.append(line)
        if line.startswith("DATA"):
            break
    fields = dict(line.split(" ", 1) for line in header if not line.startswith("#"))
    if fields.get("FIELDS") != "x y z" or fields.get("DATA") != "binary":
        raise SystemExit(f"{path}: expected binary x y z, got {fields}")
    count = int(fields["POINTS"])
    points = np.frombuffer(raw, dtype="<f4", count=count * 3, offset=pos).reshape(count, 3)
    return header, points


def downsample(points: np.ndarray, voxel: float) -> np.ndarray:
    """One real point per voxel (the first in file order), in file order."""
    keys = np.floor(points / voxel).astype(np.int64)
    _, first = np.unique(keys, axis=0, return_index=True)
    return points[np.sort(first)]


def write_pcd(path: Path, points: np.ndarray) -> None:
    n = len(points)
    header = (
        "# .PCD v0.7 - Point Cloud Data file format\n"
        "VERSION 0.7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\n"
        f"WIDTH {n}\nHEIGHT 1\nVIEWPOINT 0 0 0 1 0 0 0\nPOINTS {n}\nDATA binary\n"
    )
    path.write_bytes(header.encode("ascii") + points.astype("<f4").tobytes())


def anonymise(graph: dict, label: str) -> tuple[dict, dict[str, str]]:
    """Node names become asset-NN in order of first appearance; the site name becomes the label."""
    renamed: dict[str, str] = {}
    for node in graph["graph"]:
        name = node.get("name") or ""
        if name and name not in KEPT_NAMES:
            renamed.setdefault(name, f"asset-{len(renamed) + 1:02d}")
            node["name"] = renamed[name]
    if "path" in graph:
        graph["path"] = f"/home/unitree/poses/{label}.json"
    for key in ("graph_name", "map_name"):
        if key in graph:
            graph[key] = label
    return graph, renamed


def header_variant(graph: dict, label: str) -> dict:
    """The graph with an identity header, next_node_id and two edge_settings entries added."""
    nodes = graph["graph"]
    edges = sorted({tuple(sorted((n["id"], m))) for n in nodes for m in n["neighbors"]})
    out: dict = {
        "graph_id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"humanagi-fixture:{label}:graph")),
        "graph_name": f"{label}-route",
        "map_id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"humanagi-fixture:{label}:map")),
        "map_name": label,
        "next_node_id": max(graph.get("next_node_id", 0), max(n["id"] for n in nodes) + 1),
        "edge_settings": [
            {"nodes": list(edges[0]), "blind": True},
            {"nodes": list(edges[1]), "speed": 0.3},
        ],
    }
    out.update({k: v for k, v in graph.items() if k not in out})
    return out


def navigate_targets(mission: dict) -> list[int]:
    """The mission's navigate targets, as node ids in mission order (F-16 plan item 18)."""
    out: list[int] = []

    def find(value: object) -> int | None:
        if isinstance(value, dict):
            for key, inner in value.items():
                if key == "target_node_id":
                    return int(inner)
                found = find(inner)
                if found is not None:
                    return found
        elif isinstance(value, list):
            for inner in value:
                found = find(inner)
                if found is not None:
                    return found
        return None

    for step in mission.get("mission_steps", []):
        target = find(step)
        if target is not None:
            out.append(target)
    return out


def reduce_mission(mission: dict, label: str) -> dict:
    """The mission with its names replaced (F-18a P1): the mission ID and the map and graph
    paths carry the site name; steps, node ids and sensor entries are kept as they are."""
    steps = []
    for step in mission.get("mission_steps", []):
        step = dict(step)
        if step.get("action") == "relocate":
            step["map_file"] = f"/home/unitree/map/{label}.pcd"
            step["graph_file"] = f"/home/unitree/poses/{label}.json"
        steps.append(step)
    out = {"mission_id": f"{label}-mission", "mission_steps": steps}
    unknown = sorted(set(mission) - {"mission_id", "mission_steps"})
    if unknown:
        raise SystemExit(f"unexpected mission keys (may carry names): {unknown}")
    return out


def write_json(path: Path, value: dict) -> None:
    path.write_text(json.dumps(value, indent=4) + "\n", encoding="utf-8")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--source", type=Path, required=True)
    ap.add_argument("--site", required=True, help="file stem in pcd_maps/ and poses/")
    ap.add_argument("--label", required=True, help="neutral site name, e.g. site-a")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--voxel", type=float, default=0.25)
    ap.add_argument("--header-variant", type=Path, help="also write a graph with a header here")
    ap.add_argument("--mission", type=Path, help="also write stops.json from this mission file")
    ap.add_argument(
        "--stops-consent", default="2026-12-27", help="date of the owner's consent to the stop list"
    )
    ap.add_argument(
        "--mission-only",
        action="store_true",
        help="write only mission.json (the reduced mission) into --out, beside an existing fixture",
    )
    ap.add_argument(
        "--mission-consent", default="2027-01-01", help="date of the owner's consent to the mission"
    )
    args = ap.parse_args()

    if args.mission_only:
        if not args.mission:
            raise SystemExit("--mission-only needs --mission")
        mission = json.loads(args.mission.read_text(encoding="utf-8"))
        write_json(args.out / "mission.json", reduce_mission(mission, args.label))
        with (args.out / "SOURCE.md").open("a", encoding="utf-8") as f:
            f.write(
                "- Mission: `mission.json` is the legacy mission with its names replaced (mission ID,\n"
                "  map and graph paths); steps, node ids and sensor entries unchanged. Committed with\n"
                f"  the owner's consent ({args.mission_consent}) for F-18a's compiler tests.\n"
            )
        return

    _, points = read_pcd(args.source / "pcd_maps" / f"{args.site}.pcd")
    reduced = downsample(points, args.voxel)
    size = 200 + 12 * len(reduced)
    if size > MAX_BYTES:
        raise SystemExit(f"{len(reduced)} points ({size} bytes) exceed 4 MiB; raise --voxel")
    graph = json.loads((args.source / "poses" / f"{args.site}.json").read_text(encoding="utf-8"))
    graph, renamed = anonymise(graph, args.label)

    stops: list[int] | None = None
    if args.mission:
        stops = navigate_targets(json.loads(args.mission.read_text(encoding="utf-8")))

    args.out.mkdir(parents=True, exist_ok=True)
    write_pcd(args.out / "cloud.pcd", reduced)
    if stops is not None:
        write_json(
            args.out / "stops.json",
            {"source": f"{args.label}, legacy mission", "navigateTargets": stops},
        )
    write_json(args.out / "graph.json", graph)
    nodes = graph["graph"]
    (args.out / "SOURCE.md").write_text(
        f"# Map fixture {args.label} (real data, reduced)\n\n"
        "Reduced copy of a real sample site (input 5, docs/inputs/maps/SOURCE.md), committed\n"
        "with the owner's consent (2026-12-21). Made with tools/maps/reduce_sample_map.py.\n\n"
        f"- Point cloud: voxel-downsampled at {args.voxel} m, one real point per voxel;"
        f" {len(points)} points before, {len(reduced)} after. Coordinates unchanged.\n"
        f"- Graph: {len(nodes)} nodes. {len(renamed)} node names replaced with `asset-NN`"
        " (in order of first appearance; a repeated name keeps one label); `home` kept;"
        f" the site name replaced with `{args.label}`.\n"
        + (
            f"- Stop list: `stops.json` holds the legacy mission's `navigate` targets as node ids,\n"
            f"  in mission order ({len(stops)} steps); no asset or site name. Committed with the\n"
            f"  owner's consent ({args.stops_consent}) for F-16's golden tests.\n"
            if stops is not None
            else "- The mission file is left out: F-13 doesn't read missions.\n"
        )
        + "- The probe and grid checks on this fixture run in the worker's tests (F-13 plan P4).\n",
        encoding="utf-8",
    )
    if args.header_variant:
        args.header_variant.mkdir(parents=True, exist_ok=True)
        write_json(args.header_variant / "graph.json", header_variant(graph, args.label))
        (args.header_variant / "SOURCE.md").write_text(
            f"# Map fixture {args.label}-header (real data, with synthetic additions)\n\n"
            f"The graph of `{args.label}` (same nodes, poses and names), with keys ADDED for tests\n"
            "(synthetic; no sample carries them): an identity header (`graph_id`, `map_id` as\n"
            "fixed UUIDv5 values, `graph_name`, `map_name`), `next_node_id`, and two\n"
            "`edge_settings` entries (one blind edge, one edge at 0.3 m/s) on the first two\n"
            f"edges. Use it with `../{args.label}/cloud.pcd`.\n",
            encoding="utf-8",
        )
    print(f"{args.label}: {len(points)} -> {len(reduced)} points, {len(renamed)} names replaced")


if __name__ == "__main__":
    main()
