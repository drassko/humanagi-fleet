"""The maps.poi_links loop against a fake connection (F-15b plan item 18).

The sweep's rules run in SQL and are tested against the real database in
services/api/test/db/poi-links.int.test.ts; this tests the loop around it.
"""

from __future__ import annotations

from typing import Any

from humanagi_worker.maps import poi_links


class Cursor:
    def __init__(self, conn: FakeConn) -> None:
        self._conn = conn

    def __enter__(self) -> Cursor:
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def execute(self, sql: str, params: tuple[Any, ...]) -> None:
        self._conn.calls.append((sql, params))

    def fetchone(self) -> tuple[Any, ...] | None:
        return (self._conn.summary,)


class FakeConn:
    def __init__(self, summary: dict[str, Any] | None) -> None:
        self.summary = summary
        self.calls: list[tuple[str, tuple[Any, ...]]] = []

    def cursor(self) -> Cursor:
        return Cursor(self)


def test_the_loop_calls_the_sweep_with_its_cap_every_minute() -> None:
    lp = poi_links.loop()
    assert (lp.name, lp.interval_s, lp.timeout_s) == ("maps.poi_links", 60, 50)
    conn = FakeConn({"linked": {"node_given": 3}, "unmatched": {"no_poi_ref": 1}})
    assert poi_links.sweep(conn) == {  # type: ignore[arg-type]
        "linked": {"node_given": 3},
        "unmatched": {"no_poi_ref": 1},
    }
    assert conn.calls == [(poi_links.SWEEP, (1000,))]


def test_a_busy_sweep_is_reported_as_skipped() -> None:
    assert poi_links.sweep(FakeConn({"skipped": True})) == {"skipped": True}  # type: ignore[arg-type]


def test_an_empty_answer_gives_empty_counts() -> None:
    assert poi_links.sweep(FakeConn(None)) == {"linked": {}, "unmatched": {}}  # type: ignore[arg-type]
