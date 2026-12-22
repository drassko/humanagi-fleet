"""The maps.imports_sweep loop against the fakes (F-13 plan P4)."""

from __future__ import annotations

import io
import json
from typing import Any

from maps_fakes import MemoryStore

from humanagi_worker.logging import create_logger
from humanagi_worker.maps import expire

K1 = "t/11111111-1111-4111-8111-111111111111/sites/s/maps/m/incoming/a.pcd"
K2 = "t/11111111-1111-4111-8111-111111111111/sites/s/maps/m/incoming/b.pcd"


class Cursor:
    def __init__(self, conn: FakeConn) -> None:
        self._conn = conn
        self._row: tuple[Any, ...] | None = None

    def __enter__(self) -> Cursor:
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def execute(self, sql: str, params: tuple[Any, ...]) -> None:
        self._conn.calls.append((sql, params))
        if sql == expire.SWEEP:
            self._row = (self._conn.summary,)
        elif sql == expire.CLEANED:
            self._row = (len(json.loads(params[0])),)

    def fetchone(self) -> tuple[Any, ...] | None:
        return self._row


class FakeConn:
    def __init__(self, summary: dict[str, Any]) -> None:
        self.summary = summary
        self.calls: list[tuple[str, tuple[Any, ...]]] = []

    def cursor(self) -> Cursor:
        return Cursor(self)


def item(key: str) -> dict[str, str]:
    return {"tenant_id": "t", "import_id": key[-5:], "key": key}


def test_deletes_the_returned_keys_and_hands_back_the_deleted_ones() -> None:
    store = MemoryStore({K1: b"x", K2: b"y"})
    store.fail_delete = {K2}
    conn = FakeConn({"cleanup": [item(K1), item(K2)], "expired": 1, "failed": 0})
    log = io.StringIO()
    result = expire.sweep(conn, store, create_logger("worker", log))  # type: ignore[arg-type]
    assert result == {"expired": 1, "failed": 0, "deleted": 1, "delete_failed": 1}
    assert K1 not in store.objects and K2 in store.objects
    sweep_call, cleaned_call = conn.calls
    assert sweep_call == (expire.SWEEP, ("1 hour", "30 minutes"))
    assert json.loads(cleaned_call[1][0]) == [item(K1)]
    # The failed key stays pending; it is handed out again on the next tick.
    assert "maps.import.cleanup_failed" in log.getvalue()


def test_nothing_to_delete_calls_nothing_else() -> None:
    conn = FakeConn({"cleanup": [], "expired": 0, "failed": 2})
    result = expire.sweep(conn, MemoryStore(), create_logger("worker", io.StringIO()))  # type: ignore[arg-type]
    assert result == {"expired": 0, "failed": 2, "deleted": 0, "delete_failed": 0}
    assert len(conn.calls) == 1


def test_a_skipped_sweep_is_reported_as_skipped() -> None:
    conn = FakeConn({"skipped": True})
    assert expire.sweep(conn, MemoryStore(), create_logger("worker", io.StringIO())) == {  # type: ignore[arg-type]
        "skipped": True
    }


def test_the_loop_runs_every_60_s() -> None:
    loop = expire.loop(MemoryStore(), create_logger("worker", io.StringIO()))  # type: ignore[arg-type]
    assert (loop.name, loop.interval_s, loop.timeout_s) == ("maps.imports_sweep", 60, 50)
