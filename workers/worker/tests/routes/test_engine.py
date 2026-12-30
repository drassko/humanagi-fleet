"""The route engine core (F-16 TP §2–§6, plan item 20): space, tables, legs, ordering, result.

Small graphs here are synthetic test data (see graphs.py); sites A and C are the real
reduced fixtures.
"""

from __future__ import annotations

import math
import random
from typing import Any

import numpy as np
import pytest
from route_graphs import site_space, tiny_space

from humanagi_worker.routes.engine import (
    GraphTooLarge,
    Params,
    anchors,
    build_result,
    build_space,
    build_tables,
    decode,
    encode,
    joined_path,
    leg,
    leg_via,
    path,
    plan,
)
from humanagi_worker.routes.engine.space import MAX_NODES

# --- space ------------------------------------------------------------------------


def test_speed_comes_from_compiled_edge_settings_else_the_assumed_speed() -> None:
    space = tiny_space(
        [(0, 1, 3.0), (1, 2, 3.0)],
        edge_settings=[{"nodes": [2, 1], "speed": 0.3, "blind": True}],
    )
    a01, a12, a21 = space.arcs[(0, 1)], space.arcs[(1, 2)], space.arcs[(2, 1)]
    assert (a01.speed_mps, a01.speed_source, a01.blind) == (0.5, "assumed", False)
    assert (a12.speed_mps, a12.speed_source, a12.blind) == (0.3, "edge_setting", True)
    assert a21.speed_source == "edge_setting"  # an entry applies both ways
    assert a12.time_s == pytest.approx(10.0)
    assert a12.cost == pytest.approx(20.0)  # blind factor 2


def test_direction_gives_one_arc_and_cost_factor_scales_cost_not_time() -> None:
    space = tiny_space(
        [(0, 1, 1.0), (1, 2, 1.0)],
        directions={(1, 2): "b_to_a"},
        cost_factors={(0, 1): 3.0},
    )
    assert (2, 1) in space.arcs and (1, 2) not in space.arcs
    assert space.arcs[(2, 1)].one_way
    assert space.arcs[(0, 1)].time_s == pytest.approx(2.0)
    assert space.arcs[(0, 1)].cost == pytest.approx(6.0)


def test_more_than_the_node_limit_is_refused() -> None:
    nodes = [{"id": i, "neighbors": []} for i in range(MAX_NODES + 1)]
    with pytest.raises(GraphTooLarge):
        build_space(nodes, [], [], {})


# --- tables -----------------------------------------------------------------------


def test_ties_go_to_the_smaller_node_id() -> None:
    # 0 → 3 by 1 or by 2, both 2 m: the smaller successor wins.
    tables = build_tables(tiny_space([(0, 2, 1.0), (2, 3, 1.0), (0, 1, 1.0), (1, 3, 1.0)]))
    assert path(tables, 0, 3) == [0, 1, 3]


@pytest.mark.parametrize("site", ["site-a", "site-c"])
def test_summed_hop_times_equal_the_time_table(site: str) -> None:
    tables = build_tables(site_space(site))
    ids = tables.node_ids
    for a in ids:
        for b in ids:
            nodes = path(tables, a, b)
            if not nodes or a == b:
                continue
            total = sum(tables.arcs[(x, y)].time_s for x, y in zip(nodes, nodes[1:], strict=False))
            i, j = tables.index[a], tables.index[b]
            assert total == pytest.approx(float(tables.time[i, j]), abs=1e-3)


def test_bfs_replicates_first_visit_in_neighbour_order() -> None:
    # 0's neighbours listed 2 before 1: BFS reaches 3 through 2, though 1 is the smaller id.
    space = tiny_space(
        [(0, 1, 1.0), (0, 2, 1.0), (1, 3, 1.0), (2, 3, 1.0)],
        neighbor_order={0: [2, 1]},
    )
    tables = build_tables(space)
    i0, i3 = tables.index[0], tables.index[3]
    assert tables.node_ids[int(tables.bfs[i0, i3])] == 2


def test_blob_round_trip() -> None:
    tables = build_tables(site_space("site-c", Params(navigate_overhead_s=1.5)))
    back = decode(encode(tables))
    assert back.node_ids == tables.node_ids
    assert np.array_equal(back.next, tables.next) and np.array_equal(back.bfs, tables.bfs)
    assert np.array_equal(back.cost, tables.cost)
    assert back.params.navigate_overhead_s == 1.5
    assert set(back.arcs) == set(tables.arcs)


# --- legs and anchors --------------------------------------------------------------


def test_anchor_where_the_robot_bfs_would_leave_the_plan() -> None:
    # Planned 0-1-2-3 (cheap); BFS from 0 reaches 3 directly over the long edge 0-3.
    space = tiny_space([(0, 1, 1.0), (1, 2, 1.0), (2, 3, 1.0), (0, 3, 50.0)])
    tables = build_tables(space)
    nodes = path(tables, 0, 3)
    assert nodes == [0, 1, 2, 3]
    assert anchors(tables, nodes) == [2, 3]


def test_a_fewest_hop_path_has_one_anchor_and_a_zero_length_leg_none() -> None:
    tables = build_tables(tiny_space([(0, 1, 1.0), (1, 2, 1.0)]))
    assert anchors(tables, [0, 1, 2]) == [2]
    assert leg(tables, 1, 1).anchor_count == 0


def test_leg_warnings_and_navigate_overhead() -> None:
    space = tiny_space(
        [(0, 1, 1.0), (1, 2, 1.0)],
        directions={(1, 2): "a_to_b"},
        edge_settings=[{"nodes": [0, 1], "blind": True}],
        params=Params(navigate_overhead_s=4.0),
    )
    one = leg(build_tables(space), 0, 2, label="Leg 1 → 2")
    codes = [w["code"] for w in one.warnings]
    assert codes == ["blind_edges", "one_way_guidance"]
    assert one.warnings[0]["message"] == "Leg 1 → 2 uses 1 blind edge: obstacle avoidance off"
    assert one.time_s == pytest.approx(2.0 + 2.0 + 4.0)


def test_unreachable_leg_is_empty() -> None:
    tables = build_tables(tiny_space([(0, 1, 1.0), (2, 3, 1.0)]))
    assert not leg(tables, 0, 3).reachable


# --- ordering ----------------------------------------------------------------------


def test_default_home_is_node_0_else_the_lowest_extra_dock_else_no_home() -> None:
    tables = build_tables(tiny_space([(0, 1, 1.0), (1, 2, 1.0)], docks=[2]))
    assert plan(tables, [1], [2]).start == 0
    no_zero = build_tables(tiny_space([(1, 2, 1.0), (2, 3, 1.0)], docks=[3, 2]))
    assert plan(no_zero, [3], [3, 2]).start == 2
    none = build_tables(tiny_space([(1, 2, 1.0)]))
    assert plan(none, [2], []).reason == "no_home"


def test_reachability_drops_with_reasons() -> None:
    space = tiny_space(
        [(0, 1, 1.0), (1, 2, 1.0), (4, 5, 1.0)],
        directions={(1, 2): "a_to_b"},
    )
    result = plan(build_tables(space), [1, 2, 4, 9], [])
    reasons = {d.node_id: d.reason for d in result.dropped}
    assert reasons == {
        2: "no_way_to_end",
        4: "unreachable_from_start",
        9: "node_not_in_version",
    }
    assert result.order == [1]


def test_every_stop_dropped_is_infeasible() -> None:
    tables = build_tables(tiny_space([(0, 1, 1.0), (4, 5, 1.0)]))
    assert plan(tables, [4, 5], []).reason == "no_reachable_stops"


def test_exact_solver_honours_precedence_and_releases_dropped_pairs() -> None:
    line = [(i, i + 1, 1.0) for i in range(6)]
    tables = build_tables(tiny_space(line))
    free = plan(tables, [5, 2, 4], [], kind="free")
    assert free.order == [2, 4, 5] and free.solver == "exact"
    forced = plan(tables, [5, 2, 4], [], kind="partial", pairs=[(5, 2)])
    assert forced.order.index(5) < forced.order.index(2)
    released = plan(tables, [2, 9], [], kind="partial", pairs=[(9, 2)])
    assert released.released == [(9, 2)]


def test_fixed_order_drops_an_unreachable_leg() -> None:
    space = tiny_space([(0, 1, 1.0), (1, 2, 1.0)], directions={(1, 2): "b_to_a"})
    # 2 is reachable only from 1 (2 → 1 one way), so the start cannot reach it.
    result = plan(build_tables(space), [2, 1], [], kind="fixed")
    assert result.order == [1]
    assert result.dropped[0].reason == "unreachable_from_start"


def _brute(tables, start, stops):  # type: ignore[no-untyped-def]
    import itertools

    idx = tables.index
    best = math.inf
    for perm in itertools.permutations(stops):
        seq = [start, *perm, start]
        cost = sum(float(tables.cost[idx[a], idx[b]]) for a, b in zip(seq, seq[1:], strict=False))
        best = min(best, cost)
    return best


def _route_cost(tables, start, order):  # type: ignore[no-untyped-def]
    idx = tables.index
    seq = [start, *order, start]
    return sum(float(tables.cost[idx[a], idx[b]]) for a, b in zip(seq, seq[1:], strict=False))


def test_exact_solver_is_optimal_on_site_c() -> None:
    tables = build_tables(site_space("site-c"))
    rng = random.Random(4)  # noqa: S311 - a seeded sample, not security
    stops = rng.sample([i for i in tables.node_ids if i != 0], 7)
    result = plan(tables, stops, [])
    assert _route_cost(tables, 0, result.order) == pytest.approx(_brute(tables, 0, stops))


def test_ortools_above_twelve_stops() -> None:
    tables = build_tables(site_space("site-a"))
    reachable = [i for i in tables.node_ids if i != 0 and path(tables, 0, i)]
    stops = random.Random(7).sample(reachable, 13)  # noqa: S311 - a seeded sample
    result = plan(tables, stops, [], time_limit_s=None)
    assert result.solver == "ortools" and result.limit_fired == "solutions"
    assert sorted(result.order) == sorted(stops)


# --- result -------------------------------------------------------------------------


def test_result_outcomes_and_caveats() -> None:
    tables = build_tables(tiny_space([(0, 1, 1.0), (1, 2, 1.0), (4, 5, 1.0)]))
    version = {"number": 3, "id": "11111111-1111-1111-1111-111111111111"}
    ok = build_result(
        tables, plan(tables, [2], []), version=version, robot_model="A2-W", poi_of={2: "p2"}
    )
    assert ok["outcome"] == "ok"
    assert [s["kind"] for s in ok["stops"]] == ["start", "poi", "end"]
    assert ok["stops"][1]["poiId"] == "p2"
    assert ok["totals"]["energy"] is None
    assert "navigate_turns_not_estimated" in ok["totals"]["caveats"]
    warned = build_result(
        tables,
        plan(tables, [2, 4], []),
        version=version,
        robot_model="A2-W",
        poi_of={},
        names={4: "Pump 3"},
    )
    assert warned["outcome"] == "ok_with_warnings"
    assert warned["dropped"][0]["message"] == "Pump 3 (node 4) can't be reached from the start"
    infeasible = build_result(
        tables, plan(tables, [4], []), version=version, robot_model="A2-W", poi_of={}
    )
    assert infeasible["outcome"] == "infeasible" and infeasible["stops"] == []


# --- F-17b: joined legs ------------------------------------------------------------


def test_a_joined_leg_goes_through_its_via_points_in_order() -> None:
    # 0-1-2-3 is the cheap line; 1-4-2 a longer branch the via-point forces.
    space = tiny_space(
        [(0, 1, 1.0), (1, 2, 1.0), (2, 3, 1.0), (1, 4, 2.0), (4, 2, 2.0)],
        params=Params(navigate_overhead_s=3.0),
    )
    tables = build_tables(space)
    one = leg_via(tables, 0, [4], 3)
    assert one.nodes == [0, 1, 4, 2, 3]
    assert one.anchors == anchors(tables, one.nodes)
    travel = sum(tables.arcs[(a, b)].time_s for a, b in zip(one.nodes, one.nodes[1:], strict=False))
    # The navigate overhead counts once per anchor of the whole list, not per piece.
    assert one.time_s == pytest.approx(travel + 3.0 * len(one.anchors))
    assert leg_via(tables, 0, [], 3).nodes == leg(tables, 0, 3).nodes


def test_a_u_turn_at_a_dead_end_via_point_becomes_an_anchor() -> None:
    tables = build_tables(tiny_space([(0, 1, 1.0), (1, 2, 1.0), (1, 5, 1.0)]))
    one = leg_via(tables, 0, [5], 2)
    assert one.nodes == [0, 1, 5, 1, 2]
    assert 5 in one.anchors


def test_an_unreachable_via_point_gives_an_empty_leg() -> None:
    tables = build_tables(tiny_space([(0, 1, 1.0), (1, 2, 1.0), (7, 8, 1.0)]))
    assert not leg_via(tables, 0, [7], 2).reachable
    assert joined_path(tables, 0, [7], 2) == []


def test_joined_legs_on_site_a_pass_one_and_three_via_points() -> None:
    tables = build_tables(site_space("site-a"))
    reachable = [i for i in tables.node_ids if i != 0 and path(tables, 0, i) and path(tables, i, 0)]
    rng = random.Random(17)  # noqa: S311 - a seeded sample
    a, b, *vias = rng.sample(reachable, 5)
    for via in ([vias[0]], vias):
        one = leg_via(tables, a, via, b)
        pieces = [a]
        for x, y in zip([a, *via], [*via, b], strict=True):
            pieces += path(tables, x, y)[1:]
        assert one.nodes == pieces
        assert one.anchors == anchors(tables, one.nodes)


# --- F-17b: chains -----------------------------------------------------------------


def _site_reachable(site: str) -> tuple[Any, list[int]]:
    tables = build_tables(site_space(site))
    ok = [i for i in tables.node_ids if i != 0 and path(tables, 0, i) and path(tables, i, 0)]
    return tables, ok


def _cost(tables, seq):  # type: ignore[no-untyped-def]
    idx = tables.index
    return sum(float(tables.cost[idx[a], idx[b]]) for a, b in zip(seq, seq[1:], strict=False))


def _chain_request(stops: list[int], sizes: list[int]) -> tuple[list[int], list[bool]]:
    locks: list[bool] = []
    for size in sizes:
        locks += [False] + [True] * (size - 1)
    return stops[: len(locks)], locks


def _contiguous(order: list[int], chain: list[int]) -> bool:
    i = order.index(chain[0])
    return order[i : i + len(chain)] == chain


@pytest.mark.parametrize("site", ["site-a", "site-c"])
def test_chains_with_the_exact_solver_are_optimal_over_unit_orders(site: str) -> None:
    import itertools

    tables, ok = _site_reachable(site)
    stops, locks = _chain_request(random.Random(3).sample(ok, 9), [3, 2, 1, 1, 2])  # noqa: S311
    result = plan(tables, stops, [], locks=locks)
    assert result.solver == "exact" and result.units == 5 and result.chains == 3
    units: list[list[int]] = []
    for node, lock in zip(stops, locks, strict=True):
        if lock:
            units[-1].append(node)
        else:
            units.append([node])
    best = min(
        _cost(tables, [0, *[n for u in perm for n in u], 0])
        for perm in itertools.permutations(units)
    )
    assert _cost(tables, [0, *result.order, 0]) == pytest.approx(best)
    for u in units:
        assert _contiguous(result.order, u)


def test_twenty_stops_in_eight_units_use_the_exact_solver() -> None:
    tables, ok = _site_reachable("site-a")
    stops, locks = _chain_request(random.Random(5).sample(ok, 20), [4, 3, 3, 3, 2, 2, 2, 1])  # noqa: S311
    result = plan(tables, stops, [], locks=locks)
    assert result.solver == "exact" and result.units == 8
    assert sorted(result.order) == sorted(stops)


def test_more_than_twelve_free_units_use_ortools_and_keep_chains_together() -> None:
    tables, ok = _site_reachable("site-a")
    sizes = [3, 2] + [1] * 12
    stops, locks = _chain_request(random.Random(11).sample(ok, sum(sizes)), sizes)  # noqa: S311
    result = plan(tables, stops, [], locks=locks, time_limit_s=None)
    assert result.solver == "ortools" and result.units == 14
    assert sorted(result.order) == sorted(stops)
    assert _contiguous(result.order, stops[0:3]) and _contiguous(result.order, stops[3:5])


def test_start_tied_end_tied_and_fully_locked_chains() -> None:
    line = [(i, i + 1, 1.0) for i in range(8)] + [(8, 0, 1.0)]
    tables = build_tables(tiny_space(line))
    start = plan(tables, [5, 6, 2, 3], [], locks=[True, True, False, False])
    assert start.order[:2] == [5, 6]
    end = plan(tables, [5, 6, 2, 3], [], locks=[False, False, False, True], end_locked=True)
    assert end.order[-2:] == [2, 3]
    every = plan(tables, [5, 2, 7], [], locks=[True, True, True], end_locked=True)
    assert every.order == [5, 2, 7] and every.solver == "fixed"


def test_an_unreachable_member_or_via_drops_the_whole_chain_with_its_cause() -> None:
    space = tiny_space([(0, 1, 1.0), (1, 2, 1.0), (2, 3, 1.0), (3, 0, 1.0), (7, 8, 1.0)])
    tables = build_tables(space)
    member = plan(tables, [1, 2, 7, 3], [], locks=[False, False, True, False])
    assert sorted(member.order) == [1, 3]
    chain = [d for d in member.dropped if d.reason == "chain_dropped"]
    assert [d.node_id for d in chain] == [2, 7]
    assert chain[0].detail == {"cause": "unreachable_in_order", "node": 7, "via": False}
    missing = plan(tables, [1, 2, 99], [], locks=[False, False, True])
    assert missing.dropped[0].detail == {"cause": "node_not_in_version", "node": 99, "via": False}
    via = plan(tables, [1, 2, 3], [], locks=[False, True, False], vias=[[], [7], []])
    dropped = {d.node_id: d for d in via.dropped}
    assert set(dropped) == {1, 2}
    assert dropped[2].detail == {"cause": "via_unreachable", "node": 7, "via": True}
    assert via.order == [3]


def _exclusive() -> Any:
    # S=0 → X=1 → E=20 and S → c2 → … → c11 → E, all one way: X and the chain cannot both
    # be placed (nothing leaves X but E, nothing reaches X but S).
    edges = [(0, 1, 1.0), (1, 20, 1.0), (0, 2, 1.0), (11, 20, 1.0)]
    edges += [(k, k + 1, 1.0) for k in range(2, 11)]
    directions = {(a, b): "a_to_b" for a, b, _ in edges}
    return build_tables(tiny_space(edges, directions=directions))


def test_the_drop_penalty_counts_stops_so_a_chain_beats_a_single_stop() -> None:
    tables = _exclusive()
    chain = list(range(2, 12))
    stops = [1, *chain]
    locks = [False, False] + [True] * 9
    result = plan(tables, stops, [], start=0, end=20, locks=locks)
    assert result.order == chain
    assert [d.node_id for d in result.dropped] == [1]


def test_ortools_keeps_the_heavier_chain_and_crosses_no_impossible_arc(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from humanagi_worker.routes.engine import order as order_module

    monkeypatch.setattr(order_module, "EXACT_MAX", 0)
    tables = _exclusive()
    chain = list(range(2, 12))
    locks = [False, False] + [True] * 9
    result = plan(tables, [1, *chain], [], start=0, end=20, locks=locks, time_limit_s=None)
    assert result.solver == "ortools"
    assert result.order == chain


def test_a_free_unit_is_checked_from_a_start_tied_tail() -> None:
    edges = [(0, 1, 1.0), (1, 9, 1.0), (0, 2, 1.0), (2, 9, 1.0)]
    tables = build_tables(tiny_space(edges, directions={(a, b): "a_to_b" for a, b, _ in edges}))
    after = plan(tables, [1, 2], [], start=0, end=9, locks=[True, False])
    assert after.order == [1]
    assert (after.dropped[0].node_id, after.dropped[0].reason) == (2, "unreachable_from_start")
    assert after.dropped[0].detail == {"start": 1}


def test_a_free_unit_with_no_way_to_an_end_tied_head_is_dropped() -> None:
    edges = [(0, 2, 1.0), (2, 9, 1.0), (0, 1, 1.0), (1, 9, 1.0)]
    tables = build_tables(tiny_space(edges, directions={(a, b): "a_to_b" for a, b, _ in edges}))
    result = plan(tables, [2, 1], [], start=0, end=9, locks=[False, False], end_locked=True)
    # The end-tied unit is [1]: 2 cannot reach 1, so it has no way to the end (via 1).
    assert result.order == [1]
    assert (result.dropped[0].node_id, result.dropped[0].reason) == (2, "no_way_to_end")


def test_fixed_order_with_locks_and_the_result_echo() -> None:
    line = [(i, i + 1, 1.0) for i in range(5)] + [(5, 0, 1.0), (1, 9, 1.0), (9, 2, 1.0)]
    tables = build_tables(tiny_space(line))
    ordering = plan(
        tables, [1, 2, 4], [], kind="fixed", locks=[False, True, False], vias=[[], [9], []]
    )
    assert ordering.order == [1, 2, 4]
    version = {"number": 3, "id": "11111111-1111-1111-1111-111111111111"}
    result = build_result(
        tables,
        ordering,
        version=version,
        robot_model="A2-W",
        poi_of={1: "p1", 2: "p2", 4: "p4"},
        stop_intent={1: (False, []), 2: (True, [9]), 4: (False, [])},
        end_intent=(True, [3]),
    )
    pois = [s for s in result["stops"] if s["kind"] != "start"]
    assert [(s["locked"], s["via"]) for s in pois] == [
        (False, []),
        (True, [9]),
        (False, []),
        (True, [3]),
    ]
    assert result["legs"][1]["nodes"] == [1, 9, 2]
    assert result["legs"][3]["nodes"][:2] == [4, 3]
    assert result["engine"]["chains"] is True


def test_a_chain_dropped_message_names_the_cause() -> None:
    tables = build_tables(tiny_space([(0, 1, 1.0), (1, 2, 1.0), (2, 0, 1.0), (7, 8, 1.0)]))
    ordering = plan(tables, [1, 2], [], locks=[False, True], vias=[[], [7]])
    version = {"number": 3, "id": "11111111-1111-1111-1111-111111111111"}
    result = build_result(
        tables, ordering, version=version, robot_model="A2-W", poi_of={1: "p1", 2: "p2"}
    )
    messages = [d["message"] for d in result["dropped"]]
    assert messages[0] == (
        "Node 1 was left out with its locked chain: via-point at Node 7 can't be reached"
    )


def test_a_dropped_end_tied_chain_echoes_no_end_lock_and_a_plain_end_leg() -> None:
    edges = [(0, 1, 1.0), (1, 2, 1.0), (2, 0, 1.0), (0, 3, 1.0), (7, 8, 1.0)]
    tables = build_tables(tiny_space(edges))
    # Stop 3 is free; [1, 2] is tied to the end and its via-point 7 cannot be reached.
    ordering = plan(
        tables, [3, 1, 2], [], locks=[False, False, True], vias=[[], [], [7]], end_locked=True
    )
    assert ordering.order == [3]
    version = {"number": 3, "id": "11111111-1111-1111-1111-111111111111"}
    result = build_result(
        tables,
        ordering,
        version=version,
        robot_model="A2-W",
        poi_of={1: "p1", 2: "p2", 3: "p3"},
        end_intent=None,
    )
    end = next(st for st in result["stops"] if st["kind"] == "end")
    assert "locked" not in end and "via" not in end
    assert result["legs"][-1]["nodes"] == [3, 0]
