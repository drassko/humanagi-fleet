"""Shared fixtures for the worker's tests: the real reduced map fixtures (F-13 plan P4)."""

from __future__ import annotations

from pathlib import Path

import pytest

MAP_FIXTURES = Path(__file__).resolve().parents[3] / "packages/shared/fixtures/maps"


@pytest.fixture(scope="session")
def map_fixtures() -> Path:
    assert MAP_FIXTURES.is_dir(), MAP_FIXTURES
    return MAP_FIXTURES
