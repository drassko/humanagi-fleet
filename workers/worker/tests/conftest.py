"""Shared fixtures for the worker's tests: the real reduced map fixtures (F-13 plan P4)."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

# The helper modules of tests/maps (maps_fakes, map_data) and tests/routes (route_graphs) are
# imported by bare name; both folders are on the path so any test file runs on its own.
for folder in ("maps", "routes"):
    path = str(Path(__file__).resolve().parent / folder)
    if path not in sys.path:
        sys.path.insert(0, path)

MAP_FIXTURES = Path(__file__).resolve().parents[3] / "packages/shared/fixtures/maps"


@pytest.fixture(scope="session")
def map_fixtures() -> Path:
    assert MAP_FIXTURES.is_dir(), MAP_FIXTURES
    return MAP_FIXTURES
