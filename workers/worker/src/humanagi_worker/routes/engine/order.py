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
    units: int = 0  # F-17b: the units ordered (a chain counts once)
    chains: int = 0  # F-17b: units that carry a lock


@dataclass
class Unit:
    """A locked chain, or one free stop (F-17b TP §5 step 1)."""

    members: list[int]  # stop nodes, in order
    vias: list[list[int]]  # vias[k]: the via-points of the leg into members[k]
    tied_start: bool = False
    tied_end: bool = False
    end_via: list[int] = field(default_factory=list)

    @property
    def head(self) -> int:
        return self.members[0]

    @property
    def tail(self) -> int:
        return self.members[-1]

    @property
    def weight(self) -> int:
        return len(self.members)

    @property
    def locked(self) -> bool:
        return self.weight > 1 or self.tied_start or self.tied_end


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


def _via_break(tables: Tables, a: int, via: list[int], b: int) -> int | None:
    """The first node of a joined leg a → via → b that cannot be reached (F-17b TP §3), or
    None when the whole leg can be driven."""
    for x, y in zip([a, *via], [*via, b], strict=True):
        if not _finite(tables, x, y):
            return y
    return None


def _units(
    stops: list[int],
    locks: list[bool],
    vias: list[list[int]],
    end_locked: bool,
    end_via: list[int],
) -> list[Unit]:
    units: list[Unit] = []
    for i, node in enumerate(stops):
        lock = locks[i] if i < len(locks) else False
        via = list(vias[i]) if i < len(vias) else []
        if lock and units:
            units[-1].members.append(node)
            units[-1].vias.append(via)
        else:
            units.append(Unit([node], [via], tied_start=lock and i == 0))
    if end_locked and units:
        units[-1].tied_end = True
        units[-1].end_via = list(end_via)
    return units


def _chain_drop(unit: Unit, cause: str, node: int, via: bool) -> list[Dropped]:
    detail: dict[str, object] = {"cause": cause, "node": node, "via": via}
    return [Dropped(m, "chain_dropped", dict(detail)) for m in unit.members]


def _check_unit(
    tables: Tables, unit: Unit, origin: int, target: int
) -> tuple[str, int, bool] | None:
    """The first reason a unit cannot be driven, as (cause, node, via), or None (TP §5 step
    2): nodes in the version, the inside legs, the way in from `origin`, the way out to
    `target`."""
    idx = tables.index
    for m in unit.members:
        if m not in idx:
            return ("node_not_in_version", m, False)
    ins = [unit.vias[0] if unit.tied_start else [], *unit.vias[1:], unit.end_via]
    for via in ins:
        for v in via:
            if v not in idx:
                return ("node_not_in_version", v, True)
    for k in range(1, unit.weight):
        broken = _via_break(tables, unit.members[k - 1], unit.vias[k], unit.members[k])
        if broken is not None:
            if unit.vias[k]:
                return ("via_unreachable", broken, broken != unit.members[k])
            return ("unreachable_in_order", broken, False)
    in_via = unit.vias[0] if unit.tied_start else []
    broken = _via_break(tables, origin, in_via, unit.head)
    if broken is not None:
        if in_via and broken != unit.head:
            return ("via_unreachable", broken, True)
        return ("unreachable_from_start", unit.head, False)
    out_via = unit.end_via if unit.tied_end else []
    broken = _via_break(tables, unit.tail, out_via, target)
    if broken is not None:
        if out_via and broken != target:
            return ("via_unreachable", broken, True)
        return ("no_way_to_end", unit.tail, False)
    return None


def _single_drop(unit: Unit, cause: str, start: int, end: int) -> Dropped:
    """A free single stop keeps F-16's reasons and details."""
    node = unit.head
    if cause == "unreachable_from_start":
        return Dropped(node, cause, {"start": start})
    if cause == "no_way_to_end":
        return Dropped(node, cause, {"end": end})
    return Dropped(node, cause)


def plan_order(
    tables: Tables,
    stops: list[int],
    docks: list[int],
    start: int | None = None,
    end: int | None = None,
    kind: str = "free",
    pairs: list[tuple[int, int]] | None = None,
    time_limit_s: float | None = TIME_LIMIT_S,
    *,
    locks: list[bool] | None = None,
    vias: list[list[int]] | None = None,
    end_locked: bool = False,
    end_via: list[int] | None = None,
) -> Ordering:
    """Orders POI stop nodes. `pairs` are (before, after) node pairs for `partial`. F-17b:
    `locks[i]` keeps stop i right after stop i-1 (or the start), `vias[i]` are the via-points of
    the leg into it, `end_locked`/`end_via` the same for the leg into the end; each chain is
    ordered as one unit (TP §5)."""
    t0 = clock.monotonic()
    home = default_home(tables, docks)
    s = start if start is not None else home
    e = end if end is not None else home
    if s is None or e is None:
        return Ordering(s, e, [], [], [], "none", None, 0, "no_home")

    units = _units(stops, locks or [], vias or [], end_locked, end_via or [])
    dropped: list[Dropped] = []
    # The tied units first: they move the solver's origin and target (TP §5 step 2). A
    # start-tied chain must reach the end, as every stop must; an end-tied chain is entered
    # from the start-tied chain's tail when there is one.
    first = units[0] if units and units[0].tied_start else None
    last = units[-1] if units and units[-1].tied_end else None
    problems: dict[int, tuple[str, int, bool]] = {}
    origin, target = s, e
    if first is not None:
        problem = _check_unit(tables, first, s, e)
        if problem is None:
            origin = first.tail
        else:
            problems[id(first)] = problem
    if last is not None and last is not first:
        problem = _check_unit(tables, last, origin, e)
        if problem is None:
            target = last.head
        else:
            problems[id(last)] = problem
    for u in units:
        if u is not first and u is not last:
            problem = _check_unit(tables, u, origin, target)
            if problem is not None:
                problems[id(u)] = problem
        problem = problems.get(id(u))
        if problem is None:
            continue
        if u.locked:
            dropped += _chain_drop(u, *problem)
        else:
            dropped.append(_single_drop(u, problem[0], origin, target))
    dead = set(problems)
    free = [u for u in units if id(u) not in dead and u is not first and u is not last]
    kept_nodes = {m for u in units if id(u) not in dead for m in u.members}

    released: list[tuple[int, int]] = []
    active_pairs: list[tuple[int, int]] = []
    for a, b in pairs or []:
        if a in kept_nodes and b in kept_nodes:
            active_pairs.append((a, b))
        else:
            released.append((a, b))

    limit: str | None = None
    head = [first] if first is not None and id(first) not in dead else []
    tail = [last] if last is not None and id(last) not in dead and last is not first else []
    if not free:
        ordered: list[Unit] = []
        solver = "none" if not head and not tail else "fixed"
    elif kind == "fixed" or (first is not None and first is last):
        ordered, extra = _fixed(tables, origin, free)
        dropped += extra
        solver = "fixed"
    elif len(free) <= EXACT_MAX:
        ordered, extra = _held_karp(tables, origin, target, free, active_pairs)
        dropped += extra
        solver = "exact"
    else:
        ordered, extra, limit = _ortools(tables, origin, target, free, active_pairs, time_limit_s)
        dropped += extra
        solver = "ortools"
    order = [m for u in [*head, *ordered, *tail] for m in u.members]

    for a, b in list(active_pairs):
        if a not in order or b not in order:
            released.append((a, b))
    ms = int((clock.monotonic() - t0) * 1000)
    reason = "no_reachable_stops" if stops and not order else None
    return Ordering(
        s,
        e,
        order,
        dropped,
        released,
        solver,
        limit,
        ms,
        reason,
        units=len(units),
        chains=sum(1 for u in units if u.locked),
    )


def _drop_units(units: list[Unit], kept: list[Unit]) -> list[Dropped]:
    """Units a solver left out, in their request order (F-16's order for single stops)."""
    ids = {id(u) for u in kept}
    out: list[Dropped] = []
    for u in units:
        if id(u) in ids:
            continue
        if u.locked:
            out += _chain_drop(u, "unreachable_in_order", u.head, False)
        else:
            out.append(Dropped(u.head, "unreachable_in_order"))
    return out


def _fixed(tables: Tables, s: int, units: list[Unit]) -> tuple[list[Unit], list[Dropped]]:
    order: list[Unit] = []
    dropped: list[Dropped] = []
    prev = s
    for u in units:
        if _finite(tables, prev, u.head):
            order.append(u)
            prev = u.tail
        elif u.locked:
            dropped += _chain_drop(u, "unreachable_in_order", u.head, False)
        else:
            dropped.append(Dropped(u.head, "unreachable_in_order", {"from": prev}))
    return order, dropped


def _held_karp(
    tables: Tables, s: int, e: int, units: list[Unit], pairs: list[tuple[int, int]]
) -> tuple[list[Unit], list[Dropped]]:
    """Exact order over units: the cost from u to w is tail(u) → head(w); a missing unit costs
    DROP_PENALTY × its weight (TP §5 step 3)."""
    m = len(units)
    pos = {u.head: i for i, u in enumerate(units)}
    preds = [0] * m
    for a, b in pairs:
        preds[pos[b]] |= 1 << pos[a]
    c = [[_c(tables, x.tail, y.head) for y in units] for x in units]
    from_s = [_c(tables, s, y.head) for y in units]
    to_e = [_c(tables, x.tail, e) for x in units]
    weight = [u.weight for u in units]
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
    total = sum(weight)
    kept_w = [0] * full
    for mask in range(1, full):
        low = mask & -mask
        kept_w[mask] = kept_w[mask ^ low] + weight[low.bit_length() - 1]
    best = DROP_PENALTY * total  # the empty route: every unit dropped
    best_mask, best_v = 0, -1
    for mask in range(1, full):
        missing = total - kept_w[mask]
        for v in range(m):
            if dp[mask][v] == inf or to_e[v] == inf:
                continue
            value = dp[mask][v] + to_e[v] + DROP_PENALTY * missing
            if value < best:
                best, best_mask, best_v = value, mask, v
    order: list[Unit] = []
    mask, v = best_mask, best_v
    while v >= 0:
        order.append(units[v])
        pv = parent[mask][v]
        mask &= ~(1 << v)
        v = pv
    order.reverse()
    return order, _drop_units(units, order)


def _ortools(
    tables: Tables,
    s: int,
    e: int,
    units: list[Unit],
    pairs: list[tuple[int, int]],
    time_limit_s: float | None,
) -> tuple[list[Unit], list[Dropped], str | None]:
    from ortools.constraint_solver import pywrapcp, routing_enums_pb2

    same = s == e
    n = len(units) + (1 if same else 2)
    end_index = 0 if same else n - 1
    manager = pywrapcp.RoutingIndexManager(n, 1, [0], [end_index])
    routing = pywrapcp.RoutingModel(manager)
    # An impossible arc costs more than dropping any unit (TP §5 step 3); with no locks every
    # weight is 1 and this is F-16's price.
    big = int(DROP_PENALTY * 10 * max(u.weight for u in units))

    def leaving(k: int) -> int:
        return s if k == 0 else (e if k == n - 1 and not same else units[k - 1].tail)

    def entering(k: int) -> int:
        return e if k == end_index else units[k - 1].head

    def arc_cost(i: int, j: int) -> int:
        a, b = leaving(manager.IndexToNode(i)), entering(manager.IndexToNode(j))
        value = _c(tables, a, b)
        return big if not math.isfinite(value) else int(round(value * 100))

    transit = routing.RegisterTransitCallback(arc_cost)
    routing.SetArcCostEvaluatorOfAllVehicles(transit)
    for k, u in enumerate(units, start=1):
        routing.AddDisjunction([manager.NodeToIndex(k)], int(DROP_PENALTY * u.weight))
    if pairs:
        one = routing.RegisterUnaryTransitCallback(lambda _i: 1)
        routing.AddDimension(one, 0, n + 1, True, "position")
        position = routing.GetDimensionOrDie("position")
        where = {u.head: k + 1 for k, u in enumerate(units)}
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
    order: list[Unit] = []
    if solution is not None:
        i = routing.Start(0)
        while not routing.IsEnd(i):
            k = manager.IndexToNode(i)
            if 1 <= k <= len(units):
                order.append(units[k - 1])
            i = solution.Value(routing.NextVar(i))
    # A unit the solver reached at the "unreachable" price is dropped whole, latest first.
    changed = True
    while changed and order:
        changed = False
        prev = s
        for k, u in enumerate(order):
            if not _finite(tables, prev, u.head):
                order.pop(k)
                changed = True
                break
            prev = u.tail
        if not changed and not _finite(tables, prev, e):
            order.pop()
            changed = True
    return order, _drop_units(units, order), limit
