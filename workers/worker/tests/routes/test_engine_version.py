"""The worker's engine version equals packages/shared's (F-16 plan item 8)."""

from __future__ import annotations

import json

from route_graphs import ROOT

from humanagi_worker.routes.engine_version import ENGINE_VERSION


def test_engine_version_matches_the_shared_json() -> None:
    shared = json.loads((ROOT / "packages/shared/src/routes/engine-version.json").read_text())
    assert shared == {"engineVersion": ENGINE_VERSION}
