"""Engine output against the v1 contract's generated JSON Schemas (F-16 plan item 9).

The schemas are `packages/shared/src/routes/*.schema.json`, generated from `schema.ts`. Results
come from the engine on the real reduced graphs of sites A and C with their real stop lists
(the golden tests' inputs); the legs are the committed golden legs. POI ids are synthetic.
"""

from __future__ import annotations

import json
import uuid
from typing import Any

import pytest
from jsonschema import Draft202012Validator
from route_graphs import MAP_FIXTURES, ROOT, ROUTE_FIXTURES, site_space

from humanagi_worker.routes.engine import Tables, build_result, build_tables, plan
from humanagi_worker.routes.engine.order import Ordering

SCHEMAS = ROOT / "packages/shared/src/routes"


def validator(name: str) -> Draft202012Validator:
    schema = json.loads((SCHEMAS / f"{name}.schema.json").read_text())
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema)


RESULT = validator("route-plan-result")
LEG = validator("route-leg")


def stops_of(site: str) -> list[int]:
    stops = json.loads((MAP_FIXTURES / site / "stops.json").read_text())
    return sorted({n for n in stops["navigateTargets"] if n != 0})


def result_for(site: str, tables: Tables, extra: list[int] | None = None) -> dict[str, Any]:
    stops = stops_of(site) + (extra or [])
    ordering = plan(tables, stops, [])
    poi_of = {n: str(uuid.uuid5(uuid.NAMESPACE_OID, f"{site}:{n}")) for n in stops}
    return build_result(
        tables,
        ordering,
        version={"id": str(uuid.uuid4()), "number": 4},
        robot_model="GO2-W",
        poi_of=poi_of,
        names={},
    )


def errors(v: Draft202012Validator, value: Any) -> list[str]:
    return [e.message for e in v.iter_errors(value)]


@pytest.mark.parametrize("site", ["site-a", "site-c"])
def test_engine_results_match_the_result_schema(site: str) -> None:
    tables = build_tables(site_space(site))
    result = result_for(site, tables)
    assert errors(RESULT, result) == []
    if site == "site-a":
        # Site A's stop list names nodes its graph no longer has: dropped entries validate too.
        assert result["dropped"]


def test_a_result_with_chains_matches_the_result_schema() -> None:
    """F-17b: locked stops, via-points, a dropped chain and `engine.chains` validate."""
    tables = build_tables(site_space("site-c"))
    stops = stops_of("site-c")[:6]
    locks = [False, True, True, False, False, True]
    vias: list[list[int]] = [[], [], [], [], [], [999]]  # the last chain's via is not in the graph
    ordering = plan(tables, stops, [], locks=locks, vias=vias, end_locked=False)
    poi_of = {n: str(uuid.uuid5(uuid.NAMESPACE_OID, f"c:{n}")) for n in stops}
    result = build_result(
        tables,
        ordering,
        version={"id": str(uuid.uuid4()), "number": 4},
        robot_model="GO2-W",
        poi_of=poi_of,
        stop_intent={n: (locks[i], vias[i]) for i, n in enumerate(stops)},
    )
    assert any(d["reason"] == "chain_dropped" for d in result["dropped"])
    assert result["engine"]["chains"] is True
    assert errors(RESULT, result) == []


def test_an_infeasible_result_matches_the_result_schema() -> None:
    ordering = Ordering(None, None, [], [], [], "none", None, 0, "graph_too_large")
    result = build_result(
        None,
        ordering,
        version={"id": str(uuid.uuid4()), "number": 1},
        robot_model="GO2-W",
        poi_of={},
    )
    assert result["outcome"] == "infeasible"
    assert errors(RESULT, result) == []


def test_the_result_schema_rejects_extra_fields() -> None:
    tables = build_tables(site_space("site-c"))
    result = result_for("site-c", tables)
    assert errors(RESULT, {**result, "colour": "red"})
    leg = {**result["legs"][0], "extra": 1}
    assert errors(RESULT, {**result, "legs": [leg, *result["legs"][1:]]})


@pytest.mark.parametrize("site", ["a", "c"])
def test_golden_legs_match_the_leg_schema(site: str) -> None:
    legs = json.loads((ROUTE_FIXTURES / f"golden-legs-site-{site}.json").read_text())["legs"]
    bad = {key: errors(LEG, leg) for key, leg in legs.items() if errors(LEG, leg)}
    assert bad == {}
