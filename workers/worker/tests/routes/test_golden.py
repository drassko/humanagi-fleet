"""Golden tests on real data (F-16 TP §14, plan item 20).

Sites A and C with their legacy stop lists (packages/shared/fixtures/maps/site-*/stops.json,
the missions' distinct navigate targets other than home), run through the core with
OR-Tools' wall-clock limit off. The optimum is computed independently by an exhaustive
search with pruning (branch and bound) written here.
"""

from __future__ import annotations

import json
import math
import random

import pytest
from route_graphs import MAP_FIXTURES, site_space

from humanagi_worker.routes.engine import Tables, build_tables, path, plan


def stop_list(site: str) -> list[int]:
    targets = json.loads((MAP_FIXTURES / f"site-{site}" / "stops.json").read_text())
    seen: list[int] = []
    for t in targets["navigateTargets"]:
        if t != 0 and t not in seen:
            seen.append(t)
    return seen


def cost(tables: Tables, a: int, b: int) -> float:
    idx = tables.index
    return 0.0 if a == b else float(tables.cost[idx[a], idx[b]])


def route_cost(tables: Tables, start: int, order: list[int]) -> float:
    seq = [start, *order, start]
    return sum(cost(tables, a, b) for a, b in zip(seq, seq[1:], strict=False))


def branch_and_bound(tables: Tables, start: int, stops: list[int]) -> float:
    """The optimum route cost over all orders: depth-first, pruned by the cheapest exit of
    every unvisited stop and by dominated branches."""
    best = math.inf
    cheapest_out = {
        s: min([cost(tables, s, t) for t in stops if t != s] + [cost(tables, s, start)])
        for s in stops
    }

    reached: dict[tuple[int, frozenset[int]], float] = {}

    def visit(current: int, left: frozenset[int], so_far: float) -> None:
        nonlocal best
        # Dominance: a branch at the same stop with the same stops left, already cheaper.
        key = (current, left)
        if reached.get(key, math.inf) <= so_far:
            return
        reached[key] = so_far
        if not left:
            best = min(best, so_far + cost(tables, current, start))
            return
        if so_far + sum(cheapest_out[s] for s in left) >= best:
            return
        for nxt in sorted(left, key=lambda s: cost(tables, current, s)):
            step = cost(tables, current, nxt)
            if math.isfinite(step):
                visit(nxt, left - {nxt}, so_far + step)

    visit(start, frozenset(stops), 0.0)
    return best


def legacy_cost(tables: Tables, start: int, kept: list[int], legacy: list[int]) -> float:
    """The legacy order's cost over the engine's least-cost legs, with the plan's drops removed."""
    order = [s for s in legacy if s in kept]
    return route_cost(tables, start, order)


@pytest.fixture(scope="module")
def site_a() -> Tables:
    return build_tables(site_space("site-a"))


@pytest.fixture(scope="module")
def site_c() -> Tables:
    return build_tables(site_space("site-c"))


def check_constraints(tables: Tables, start: int, order: list[int]) -> None:
    seq = [start, *order, start]
    for a, b in zip(seq, seq[1:], strict=False):
        nodes = path(tables, a, b)
        assert nodes, (a, b)
        for x, y in zip(nodes, nodes[1:], strict=False):
            assert (x, y) in tables.arcs


def test_site_c_planned_order_has_the_optimum_cost(site_c: Tables) -> None:
    stops = stop_list("c")
    assert len(stops) == 9
    result = plan(site_c, stops, [], time_limit_s=None)
    assert result.solver == "exact" and not result.dropped
    check_constraints(site_c, 0, result.order)
    planned = route_cost(site_c, 0, result.order)
    assert planned == pytest.approx(branch_and_bound(site_c, 0, stops))
    assert planned <= legacy_cost(site_c, 0, result.order, stops) + 1e-6


def test_site_a_is_no_worse_than_the_legacy_order_and_names_its_missing_targets(
    site_a: Tables,
) -> None:
    stops = stop_list("a")
    assert len(stops) == 25
    result = plan(site_a, stops, [], time_limit_s=None)
    assert result.solver == "ortools"
    missing = {d.node_id for d in result.dropped if d.reason == "node_not_in_version"}
    assert len(missing) == 2  # the two targets the graph no longer has (input 5)
    check_constraints(site_a, 0, result.order)
    # OR-Tools works in whole centiseconds of cost, so allow its rounding per leg.
    assert route_cost(site_a, 0, result.order) <= legacy_cost(
        site_a, 0, result.order, stops
    ) + 0.01 * (len(result.order) + 1)


def test_site_a_isolated_nodes_are_unreachable_from_the_start(site_a: Tables) -> None:
    isolated = [n for n in site_a.node_ids if n != 0 and not path(site_a, 0, n)]
    assert isolated  # site A has 4 isolated nodes (input 5)
    result = plan(site_a, isolated, [])
    assert {d.reason for d in result.dropped} == {"unreachable_from_start"}
    assert result.reason == "no_reachable_stops"


def two_opt(tables: Tables, start: int, order: list[int]) -> float:
    best = list(order)
    improved = True
    while improved:
        improved = False
        for i in range(len(best) - 1):
            for j in range(i + 1, len(best)):
                trial = best[:i] + best[i : j + 1][::-1] + best[j + 1 :]
                if route_cost(tables, start, trial) < route_cost(tables, start, best) - 1e-9:
                    best, improved = trial, True
    return route_cost(tables, start, best)


def test_the_twelve_stop_boundary(site_a: Tables) -> None:
    reachable = [n for n in site_a.node_ids if n != 0 and path(site_a, 0, n) and path(site_a, n, 0)]
    rng = random.Random(12)  # noqa: S311 - a seeded sample, not security
    twelve = rng.sample(reachable, 12)
    exact = plan(site_a, twelve, [], time_limit_s=None)
    assert exact.solver == "exact"
    assert route_cost(site_a, 0, exact.order) == pytest.approx(branch_and_bound(site_a, 0, twelve))
    thirteen = rng.sample(reachable, 13)
    solved = plan(site_a, thirteen, [], time_limit_s=None)
    assert solved.solver == "ortools"
    # OR-Tools works in whole centiseconds of cost, so allow its rounding.
    assert route_cost(site_a, 0, solved.order) <= two_opt(site_a, 0, thirteen) + 0.01 * 14
