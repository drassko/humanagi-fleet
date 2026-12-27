"""The handler registry (F-20a items 34 and 48).

Also the contract check that every action a handler declares with `Audited`
exists in the generated `packages/db/src/audit/actions.json`, with the same
target kind and allowed stages.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from humanagi_worker.handlers import build_registry, product_handlers
from humanagi_worker.handlers.registry import Audited, AuditNone, Handler, Registry

ROOT = Path(__file__).resolve().parents[3]
ACTIONS_JSON = ROOT / "packages/db/src/audit/actions.json"


def noop(job: object) -> None:
    return None


def test_an_unknown_queue_is_refused() -> None:
    with pytest.raises(ValueError, match="QUEUE_NAMES"):
        Registry([Handler("maps.nothing", noop, AuditNone("x"))])


def test_a_queue_registered_twice_is_refused() -> None:
    handler = Handler("test.echo", noop, AuditNone("x"))
    with pytest.raises(ValueError, match="twice"):
        Registry([handler, handler])


def test_audit_none_needs_a_reason() -> None:
    with pytest.raises(ValueError):
        AuditNone(" ")


def test_the_test_queues_register_only_with_the_flag() -> None:
    assert build_registry(test_hooks=False).queues == sorted(h.queue for h in product_handlers())
    assert build_registry(test_hooks=False).queues == [
        "map.backfill_keys",
        "map.grid",
        "map.import",
        "map.publish",
        "plan.route",
        "routes.tables",
    ]
    assert build_registry(test_hooks=True).queues == [
        "map.backfill_keys",
        "map.grid",
        "map.import",
        "map.publish",
        "plan.route",
        "routes.tables",
        "test.echo",
        "test.fail",
        "test.slow",
        "test.spin",
    ]


def test_the_test_queues_are_exempt_as_test_queues() -> None:
    for handler in build_registry(test_hooks=True).handlers():
        if handler.queue.startswith("test."):
            assert handler.audit == AuditNone("test queue")


def test_the_route_queues_declare_no_audit() -> None:
    registry = build_registry(test_hooks=False)
    tables, plans = registry.get("routes.tables"), registry.get("plan.route")
    assert tables is not None and plans is not None
    assert plans.audit == AuditNone("a plan is a proposal (F-16 TP §11)")
    assert tables.audit == AuditNone("derived data, rebuilt from a published version")


def test_the_map_queues_declare_their_audit() -> None:
    registry = build_registry(test_hooks=False)
    imp, grid = registry.get("map.import"), registry.get("map.grid")
    assert imp is not None and grid is not None
    assert imp.audit == Audited("maps.import.requested", "map_import", ("succeeded", "failed"))
    assert grid.audit == AuditNone("derived display data")
    publish, backfill = registry.get("map.publish"), registry.get("map.backfill_keys")
    assert publish is not None and backfill is not None
    assert publish.audit == Audited(
        "maps.publish.requested", "map_publish", ("succeeded", "failed")
    )
    assert isinstance(backfill.audit, AuditNone)


def test_every_declared_audit_action_matches_actions_json() -> None:
    actions = json.loads(ACTIONS_JSON.read_text())
    for handler in build_registry(test_hooks=True).handlers():
        if isinstance(handler.audit, Audited):
            spec = actions.get(handler.audit.action)
            assert spec is not None, f"{handler.queue}: unknown action {handler.audit.action}"
            assert spec["targetKind"] == handler.audit.target_kind
            assert set(handler.audit.stages) <= set(spec["stages"])
