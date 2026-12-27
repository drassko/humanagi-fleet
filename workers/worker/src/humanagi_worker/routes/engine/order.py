"""Stop ordering (F-16 TP §5, plan item 6).

In TP §5's order: the default start and end (node 0, else the lowest-id extra
dock, else `no_home`); reachability before solving; `fixed` order with drops;
Held–Karp up to 12 POI stops, over all subsets with a drop penalty and
precedence; OR-Tools above 12; released precedence pairs; `no_reachable_stops`.
Costs come from the `cost` table, so the engine minimises cost, not time.
"""

from __future__ import annotations

import math
import time as clock
from dataclasses import dataclass, field

from humanagi_worker.routes.engine.tables import Tables

EXACT_MAX = 12
SOLUTION_LIMIT = 200
TIME_LIMIT_S = 2.5
# Larger than any route cost, so a stop is dropped only when no order can include it.
DROP_PENALTY = 1e9


@dataclass
class Dropped:
    node_id: int
    reason: str
    detail: dict[str, object] = field(default_factory=dict)


@dataclass
class Ordering:
    start: int | None
    end: int | None
    order: list[int]  # kept POI stop nodes, in order
    dropped: list[Dropped]
    released: list[tuple[int, int]]
    solver: str  # exact, ortools, fixed or none
    limit_fired: str | None
    solve_ms: int
    reason: str | None = None  # an infeasible plan's reason


def default_home(tables: Tables, docks: list[int]) -> int | None:
    idx = tables.index
    if 0 in idx:
        return 0
    for d in sorted(docks):
        if d in idx:
            return d
    return None


def _finite(tables: Tables, a: int, b: int) -> bool:
    idx = tables.index
    return a == b or math.isfinite(float(tables.cost[idx[a], idx[b]]))


def _c(tables: Tables, a: int, b: int) -> float:
    idx = tables.index
    return 0.0 if a == b else float(tables.cost[idx[a], idx[b]])


def plan_order(
    tables: Tables,
    stops: list[int],
    docks: list[int],
    start: int | None = None,
    end: int | None = None,
    kind: str = "free",
    pairs: list[tuple[int, int]] | None = None,
    time_limit_s: float | None = TIME_LIMIT_S,
) -> Ordering:
    """Orders POI stop nodes. `pairs` are (before, after) node pairs for `partial`."""
    t0 = clock.monotonic()
    home = default_home(tables, docks)
    s = start if start is not None else home
    e = end if end is not None else home
    if s is None or e is None:
        return Ordering(s, e, [], [], [], "none", None, 0, "no_home")

    dropped: list[Dropped] = []
    kept: list[int] = []
    idx = tables.index
    for node in stops:
        if node not in idx:
            dropped.append(Dropped(node, "node_not_in_version"))
        elif not _finite(tables, s, node):
            dropped.append(Dropped(node, "unreachable_from_start", {"start": s}))
        elif not _finite(tables, node, e):
            dropped.append(Dropped(node, "no_way_to_end", {"end": e}))
        else:
            kept.append(node)

    released: list[tuple[int, int]] = []
    active_pairs: list[tuple[int, int]] = []
    for a, b in pairs or []:
        if a in kept and b in kept:
            active_pairs.append((a, b))
        else:
            released.append((a, b))

    limit: str | None = None
    if not kept:
        order: list[int] = []
        solver = "none"
    elif kind == "fixed":
        order, extra = _fixed(tables, s, kept)
        dropped += extra
        solver = "fixed"
    elif len(kept) <= EXACT_MAX:
        order, extra = _held_karp(tables, s, e, kept, active_pairs)
        dropped += extra
        solver = "exact"
    else:
        order, extra, limit = _ortools(tables, s, e, kept, active_pairs, time_limit_s)
        dropped += extra
        solver = "ortools"

    for a, b in list(active_pairs):
        if a not in order or b not in order:
            released.append((a, b))
    ms = int((clock.monotonic() - t0) * 1000)
    reason = "no_reachable_stops" if stops and not order else None
    return Ordering(s, e, order, dropped, released, solver, limit, ms, reason)


def _fixed(tables: Tables, s: int, stops: list[int]) -> tuple[list[int], list[Dropped]]:
    order: list[int] = []
    dropped: list[Dropped] = []
    prev = s
    for node in stops:
        if _finite(tables, prev, node):
            order.append(node)
            prev = node
        else:
            dropped.append(Dropped(node, "unreachable_in_order", {"from": prev}))
    return order, dropped


def _held_karp(
    tables: Tables, s: int, e: int, stops: list[int], pairs: list[tuple[int, int]]
) -> tuple[list[int], list[Dropped]]:
    m = len(stops)
    pos = {node: i for i, node in enumerate(stops)}
    preds = [0] * m
    for a, b in pairs:
        preds[pos[b]] |= 1 << pos[a]
    c = [[_c(tables, x, y) for y in stops] for x in stops]
    from_s = [_c(tables, s, y) for y in stops]
    to_e = [_c(tables, x, e) for x in stops]
    inf = math.inf
    full = 1 << m
    dp = [[inf] * m for _ in range(full)]
    parent = [[-1] * m for _ in range(full)]
    for v in range(m):
        if preds[v] == 0 and math.isfinite(from_s[v]):
            dp[1 << v][v] = from_s[v]
    for mask in range(1, full):
        row = dp[mask]
        for v in range(m):
            base = row[v]
            if base == inf:
                continue
            cv = c[v]
            for w in range(m):
                bit = 1 << w
                if mask & bit or (preds[w] & mask) != preds[w]:
                    continue
                step = cv[w]
                if step == inf:
                    continue
                nm = mask | bit
                value = base + step
                if value < dp[nm][w]:
                    dp[nm][w] = value
                    parent[nm][w] = v
    best = DROP_PENALTY * m  # the empty route: every stop dropped
    best_mask, best_v = 0, -1
    for mask in range(1, full):
        missing = m - bin(mask).count("1")
        for v in range(m):
            if dp[mask][v] == inf or to_e[v] == inf:
                continue
            value = dp[mask][v] + to_e[v] + DROP_PENALTY * missing
            if value < best:
                best, best_mask, best_v = value, mask, v
    order: list[int] = []
    mask, v = best_mask, best_v
    while v >= 0:
        order.append(stops[v])
        pv = parent[mask][v]
        mask &= ~(1 << v)
        v = pv
    order.reverse()
    dropped = [Dropped(node, "unreachable_in_order") for node in stops if node not in order]
    return order, dropped


def _ortools(
    tables: Tables,
    s: int,
    e: int,
    stops: list[int],
    pairs: list[tuple[int, int]],
    time_limit_s: float | None,
) -> tuple[list[int], list[Dropped], str | None]:
    from ortools.constraint_solver import pywrapcp, routing_enums_pb2

    same = s == e
    points = [s, *stops] if same else [s, *stops, e]
    n = len(points)
    end_index = 0 if same else n - 1
    manager = pywrapcp.RoutingIndexManager(n, 1, [0], [end_index])
    routing = pywrapcp.RoutingModel(manager)
    big = int(DROP_PENALTY * 10)

    def arc_cost(i: int, j: int) -> int:
        a, b = points[manager.IndexToNode(i)], points[manager.IndexToNode(j)]
        value = _c(tables, a, b)
        return big if not math.isfinite(value) else int(round(value * 100))

    transit = routing.RegisterTransitCallback(arc_cost)
    routing.SetArcCostEvaluatorOfAllVehicles(transit)
    for k in range(1, len(stops) + 1):
        routing.AddDisjunction([manager.NodeToIndex(k)], int(DROP_PENALTY))
    if pairs:
        one = routing.RegisterUnaryTransitCallback(lambda _i: 1)
        routing.AddDimension(one, 0, n + 1, True, "position")
        position = routing.GetDimensionOrDie("position")
        where = {node: k + 1 for k, node in enumerate(stops)}
        solver = routing.solver()
        for a, b in pairs:
            ia, ib = manager.NodeToIndex(where[a]), manager.NodeToIndex(where[b])
            # Enforced only while both stops are on the route.
            solver.Add(
                routing.ActiveVar(ia)
                * routing.ActiveVar(ib)
                * (position.CumulVar(ia) + 1 - position.CumulVar(ib))
                <= 0
            )
    params = pywrapcp.DefaultRoutingSearchParameters()
    params.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PATH_CHEAPEST_ARC
    params.local_search_metaheuristic = (
        routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    )
    params.solution_limit = SOLUTION_LIMIT
    if time_limit_s is not None:
        params.time_limit.FromMilliseconds(int(time_limit_s * 1000))
    t0 = clock.monotonic()
    solution = routing.SolveWithParameters(params)
    elapsed = clock.monotonic() - t0
    limit = "time" if time_limit_s is not None and elapsed >= time_limit_s - 0.05 else "solutions"
    order: list[int] = []
    if solution is not None:
        i = routing.Start(0)
        while not routing.IsEnd(i):
            node = manager.IndexToNode(i)
            if 1 <= node <= len(stops):
                order.append(points[node])
            i = solution.Value(routing.NextVar(i))
    # A leg the solver crossed at the "unreachable" price is dropped, latest stop first.
    changed = True
    while changed and order:
        changed = False
        prev = s
        for k, node in enumerate(order):
            if not _finite(tables, prev, node):
                order.pop(k)
                changed = True
                break
            prev = node
        if not changed and not _finite(tables, prev, e):
            order.pop()
            changed = True
    dropped = [Dropped(node, "unreachable_in_order") for node in stops if node not in order]
    return order, dropped, limit
