"""The parity fixtures are current (F-16 plan item 19): regenerated in memory, they equal
the committed files (the tables compared after decompression)."""

from __future__ import annotations

import json

import pytest
from gen_golden_legs import legs_for, tables_for
from route_graphs import ROUTE_FIXTURES

from humanagi_worker.routes.engine import encode
from humanagi_worker.routes.engine.tables import decode_body


@pytest.mark.parametrize("site", ["a", "c"])
def test_parity_fixtures_are_current(site: str) -> None:
    tables = tables_for(site)
    committed = (ROUTE_FIXTURES / f"tables-site-{site}.bin").read_bytes()
    assert decode_body(committed) == decode_body(encode(tables))
    golden = json.loads((ROUTE_FIXTURES / f"golden-legs-site-{site}.json").read_text())
    assert golden == json.loads(json.dumps(legs_for(site, tables)))
