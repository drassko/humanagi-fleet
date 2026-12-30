"""Writes the parity fixtures (F-16 plan item 19).

For sites A and C: `tables-site-{a,c}.bin` (blob format 1) and `golden-legs-site-{a,c}.json`,
with 200 ordered node pairs chosen by a fixed seed plus every ordered pair among the stop
list's distinct navigate targets and the home node (node 0), unreachable pairs included,
each with the engine's leg as the leg lookup returns it, and (F-17b) `joined`: legs through
via-points, seeded, with a U-turn and an unreachable via. `test_legs.py` regenerates both in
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

from humanagi_worker.routes.engine import (  # noqa: E402
    Leg,
    Tables,
    build_tables,
    caveats,
    encode,
    leg,
    leg_via,
    path,
)

SEED = 16
SEEDED_PAIRS = 200
JOINED_SEED = 17
JOINED_CASES = 40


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


def body_of(tables: Tables, one: Leg) -> dict[str, Any]:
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
    return body


def joined_for(tables: Tables) -> list[tuple[int, list[int], int]]:
    """F-17b: (from, via, to) cases for joined legs, seeded, plus a U-turn at the first node
    with one neighbour and one via-point that cannot be reached."""
    rng = random.Random(JOINED_SEED)  # noqa: S311 - a seeded sample, not security
    ids = tables.node_ids
    reach = [n for n in ids if n != 0 and path(tables, 0, n) and path(tables, n, 0)]
    cases: list[tuple[int, list[int], int]] = []
    for _ in range(JOINED_CASES):
        a, b = rng.choice(reach), rng.choice(reach)
        via = [rng.choice(reach) for _ in range(rng.randint(1, 3))]
        cases.append((a, via, b))
    ends = [n for n in reach if sum(1 for (x, _y) in tables.arcs if x == n) == 1]
    if ends:
        dead = ends[0]
        a = next(n for n in reach if n != dead)
        cases.append((a, [dead], a))
    lonely = [n for n in ids if n != 0 and not path(tables, 0, n)]
    if lonely:
        cases.append((reach[0], [lonely[0]], reach[1]))
    return cases


def legs_for(site: str, tables: Tables) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for a, b in pairs_for(site, tables):
        out[f"{a}>{b}"] = body_of(tables, leg(tables, a, b))
    joined = [
        {"from": a, "via": via, "to": b, "leg": body_of(tables, leg_via(tables, a, via, b))}
        for a, via, b in joined_for(tables)
    ]
    return {
        "source": f"site {site.upper()}: the Python engine's legs",
        "legs": out,
        "joined": joined,
    }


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
