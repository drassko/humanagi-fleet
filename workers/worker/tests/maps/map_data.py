"""The real reduced map fixtures (packages/shared/fixtures/maps; F-13 plan P1)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

MAP_FIXTURES = Path(__file__).resolve().parents[4] / "packages/shared/fixtures/maps"


def load_graph(site: str) -> dict[str, Any]:
    data: dict[str, Any] = json.loads((MAP_FIXTURES / site / "graph.json").read_text())
    return data
