"""The plan core's solve time (F-16 plan item 30).

100 POI stops on site A's main component (the nodes reachable from and back to node 0), chosen
by a fixed seed, with OR-Tools' time limit off (solution limit 200, so the search is
deterministic); the median of 5 runs, printed as JSON. With `--baseline <file>` it exits 1
when the median exceeds 2 × the file's median; when the file is absent it prints the median
and passes (the first CI run's median is copied into the file by hand). Run from
workers/worker:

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


def measure() -> dict[str, object]:
    tables, stops = main_component_stops()
    times: list[float] = []
    solver = None
    for _ in range(RUNS):
        t0 = time.perf_counter()
        ordering = plan(tables, stops, [], time_limit_s=None)  # type: ignore[arg-type]
        times.append(time.perf_counter() - t0)
        solver = ordering.solver
    return {
        "site": "A",
        "stops": STOPS,
        "runs": RUNS,
        "solver": solver,
        "median_s": round(statistics.median(times), 3),
        "times_s": [round(t, 3) for t in times],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path)
    args = parser.parse_args(argv)
    result = measure()
    print(json.dumps(result))
    if args.baseline is None or not args.baseline.exists():
        return 0
    baseline = float(json.loads(args.baseline.read_text())["median_s"])
    if float(result["median_s"]) > SLOWER_THAN * baseline:  # type: ignore[arg-type]
        print(f"median {result['median_s']} s is over {SLOWER_THAN} × the baseline {baseline} s")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
