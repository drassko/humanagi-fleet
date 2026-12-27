"""Writes the parity fixtures (F-16 plan item 19).

For sites A and C: `tables-site-{a,c}.bin` (blob format 1) and `golden-legs-site-{a,c}.json`,
with 200 ordered node pairs chosen by a fixed seed plus every ordered pair among the stop
list's distinct navigate targets and the home node (node 0), unreachable pairs included,
each with the engine's leg as the leg lookup returns it. `test_legs.py` regenerates both in
memory and fails when a committed file differs. Run from workers/worker:

    uv run python tests/routes/gen_golden_legs.py
"""

from __future__ import annotations

import json
import random
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from route_graphs import MAP_FIXTURES, ROUTE_FIXTURES, site_space  # noqa: E402

from humanagi_worker.routes.engine import Tables, build_tables, caveats, encode, leg  # noqa: E402

SEED = 16
SEEDED_PAIRS = 200


def tables_for(site: str) -> Tables:
    return build_tables(site_space(f"site-{site}"))


def pairs_for(site: str, tables: Tables) -> list[tuple[int, int]]:
    stops = json.loads((MAP_FIXTURES / f"site-{site}" / "stops.json").read_text())
    targets = sorted({0, *stops["navigateTargets"]} & set(tables.node_ids))
    rng = random.Random(SEED)  # noqa: S311 - a seeded sample, not security
    ids = tables.node_ids
    chosen = {(rng.choice(ids), rng.choice(ids)) for _ in range(SEEDED_PAIRS)}
    chosen |= {(a, b) for a in targets for b in targets}
    return sorted(chosen)


def legs_for(site: str, tables: Tables) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for a, b in pairs_for(site, tables):
        one = leg(tables, a, b)
        body: dict[str, Any] = {
            "nodes": one.nodes,
            "anchors": one.anchors,
            "hops": one.hops,
            "lengthM": one.length_m,
            "timeS": one.time_s,
            "anchorCount": one.anchor_count,
            "warnings": one.warnings,
            "caveats": caveats(tables),
        }
        if not one.reachable:
            body["reason"] = "unreachable"
        out[f"{a}>{b}"] = body
    return {"source": f"site {site.upper()}: the Python engine's legs", "legs": out}


def write() -> None:
    ROUTE_FIXTURES.mkdir(parents=True, exist_ok=True)
    for site in ("a", "c"):
        tables = tables_for(site)
        (ROUTE_FIXTURES / f"tables-site-{site}.bin").write_bytes(encode(tables))
        (ROUTE_FIXTURES / f"golden-legs-site-{site}.json").write_text(
            json.dumps(legs_for(site, tables), separators=(",", ":"), sort_keys=True) + "\n"
        )


if __name__ == "__main__":
    write()
    print("wrote tables-site-{a,c}.bin and golden-legs-site-{a,c}.json")
