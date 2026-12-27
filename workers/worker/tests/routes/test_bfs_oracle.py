"""The replicated BFS equals the legacy C++ (F-16 TP §4, plan item 20).

The oracle fixtures are written by tools/routes/gen_bfs_oracle.sh, which compiles the
legacy path_finder.cpp unmodified and runs findPathBFS for every ordered pair of the
real site graphs.
"""

from __future__ import annotations

import json

import pytest
from route_graphs import ROUTE_FIXTURES, site_space

from humanagi_worker.routes.engine import build_tables


def bfs_path(tables, a: int, b: int) -> list[int]:  # type: ignore[no-untyped-def]
    idx = tables.index
    i, j = idx[a], idx[b]
    if i == j:
        return [a]
    if int(tables.bfs[i, j]) < 0:
        return []
    out = [b]
    k = j
    while k != i:
        k = int(tables.bfs[i, k])
        out.append(tables.node_ids[k])
    return list(reversed(out))


@pytest.mark.parametrize("site", ["a", "c"])
def test_replicated_bfs_equals_the_legacy_cpp(site: str) -> None:
    oracle = json.loads((ROUTE_FIXTURES / f"bfs-site-{site}.json").read_text())["paths"]
    tables = build_tables(site_space(f"site-{site}"))
    mismatches = []
    for key, expected in oracle.items():
        a, b = (int(x) for x in key.split(">"))
        if bfs_path(tables, a, b) != expected:
            mismatches.append(key)
    assert mismatches == []
