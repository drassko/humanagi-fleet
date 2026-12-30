"""The plan core's solve time (F-16 plan item 30).

100 POI stops on site A's main component (the nodes reachable from and back to node 0), chosen
by a fixed seed, with OR-Tools' time limit off (solution limit 200, so the search is
deterministic); the median of 5 runs, printed as JSON. F-17b adds a second case,
`site_a_100_chains`: the same 100 stops in 40 units (locked chains) with 10 via-points, 3 runs.
With `--baseline <file>` it exits 1 when a case's median exceeds 2 × its baseline in the file's
`cases`; a case whose baseline is absent or null prints its median and passes (the first CI
run's median is copied into the file by hand). Run from workers/worker:

    uv run python tests/routes/bench_plan.py --baseline tests/routes/bench-baseline.json
"""

from __future__ import annotations

import argparse
import json
import random
import statistics
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from route_graphs import site_space  # noqa: E402

from humanagi_worker.routes.engine import build_tables, plan  # noqa: E402

SEED = 16
STOPS = 100
RUNS = 5
SLOWER_THAN = 2.0


def main_component_stops() -> tuple[object, list[int]]:
    tables = build_tables(site_space("site-a"))
    home = tables.index[0]
    main = [
        n
        for n in tables.node_ids
        if n != 0
        and np.isfinite(tables.cost[home, tables.index[n]])
        and np.isfinite(tables.cost[tables.index[n], home])
    ]
    rng = random.Random(SEED)  # noqa: S311 - a seeded sample, not security
    return tables, rng.sample(main, STOPS)


def chain_request(stops: list[int]) -> tuple[list[bool], list[list[int]]]:
    """40 units over 100 stops: 20 chains of 4 and 20 single stops, a via-point on 10 of
    the chains' locked legs (the next chain's head, a reachable node of the main component)."""
    locks: list[bool] = []
    vias: list[list[int]] = []
    for c in range(20):
        locks += [False, True, True, True]
        vias += [[], [stops[(c * 4 + 4) % len(stops)]] if c < 10 else [], [], []]
    locks += [False] * 20
    vias += [[] for _ in range(20)]
    return locks, vias


def measure_case(name: str) -> dict[str, object]:
    tables, stops = main_component_stops()
    chains = name == "site_a_100_chains"
    locks, vias = chain_request(stops) if chains else ([], [])
    runs = 3 if chains else RUNS
    times: list[float] = []
    solver = None
    for _ in range(runs):
        t0 = time.perf_counter()
        ordering = plan(
            tables,  # type: ignore[arg-type]
            stops,
            [],
            time_limit_s=None,
            locks=locks or None,
            vias=vias or None,
        )
        times.append(time.perf_counter() - t0)
        solver = ordering.solver
    return {
        "case": name,
        "site": "A",
        "stops": STOPS,
        "runs": runs,
        "solver": solver,
        "median_s": round(statistics.median(times), 3),
        "times_s": [round(t, 3) for t in times],
    }


CASES = ["site_a_100", "site_a_100_chains"]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path)
    args = parser.parse_args(argv)
    baselines: dict[str, object] = {}
    if args.baseline is not None and args.baseline.exists():
        baselines = json.loads(args.baseline.read_text()).get("cases", {})
    failed = False
    for name in CASES:
        result = measure_case(name)
        print(json.dumps(result))
        entry = baselines.get(name)
        base = entry.get("median_s") if isinstance(entry, dict) else None
        if base is None:
            continue
        if float(result["median_s"]) > SLOWER_THAN * float(base):  # type: ignore[arg-type]
            print(f"{name}: median {result['median_s']} s is over {SLOWER_THAN} × {base} s")
            failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
