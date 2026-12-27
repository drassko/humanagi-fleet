"""The route engine core (F-16 TP §2–§6, plan item 20): space, tables, legs, ordering, result.

Small graphs here are synthetic test data (see graphs.py); sites A and C are the real
reduced fixtures.
"""

from __future__ import annotations

import math
import random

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
    leg,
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
