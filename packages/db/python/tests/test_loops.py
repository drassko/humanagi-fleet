"""LoopRunner with a fake pool (F-20a item 35): no overlap, the timeout, the log callback."""

from __future__ import annotations

import threading
import time
from typing import Any

import pytest
from fakes import FakeConnection, FakePool

from humanagi_db import Loop, LoopRunner, LoopTick


def collect() -> tuple[list[LoopTick], Any]:
    ticks: list[LoopTick] = []
    lock = threading.Lock()

    def log(tick: LoopTick) -> None:
        with lock:
            ticks.append(tick)

    return ticks, log


def test_a_tick_reports_ran_with_the_summary() -> None:
    ticks, log = collect()
    loop = Loop("jobs.cleanup", 30, lambda conn: {"deleted": 3}, 5)
    result = LoopRunner(FakePool(), [loop], log).tick(loop)
    assert result.outcome == "ran" and result.summary == {"deleted": 3}
    assert ticks == [result]


def test_a_skipped_summary_reports_skipped() -> None:
    ticks, log = collect()
    loop = Loop("jobs.cleanup", 30, lambda conn: {"skipped": True}, 5)
    assert LoopRunner(FakePool(), [loop], log).tick(loop).outcome == "skipped"


def test_an_error_reports_failed_and_does_not_raise() -> None:
    ticks, log = collect()

    def run(conn: Any) -> None:
        raise RuntimeError("database gone")

    loop = Loop("jobs.stats", 60, run, 5)
    result = LoopRunner(FakePool(), [loop], log).tick(loop)
    assert result.outcome == "failed"
    assert result.error == "RuntimeError: database gone"


def test_a_tick_past_its_timeout_is_cancelled_and_reported() -> None:
    ticks, log = collect()
    conn = FakeConnection()

    def run(c: Any) -> None:
        time.sleep(0.3)

    loop = Loop("jobs.stats", 60, run, 0.05)
    result = LoopRunner(FakePool(conn), [loop], log).tick(loop)
    assert conn.cancelled == 1
    assert result.outcome == "failed"
    assert result.error is not None and "timeout" in result.error


def test_a_failing_log_callback_does_not_stop_the_tick() -> None:
    def log(tick: LoopTick) -> None:
        raise OSError("stdout closed")

    loop = Loop("jobs.stats", 60, lambda conn: None, 5)
    assert LoopRunner(FakePool(), [loop], log).tick(loop).outcome == "ran"


def test_ticks_of_one_loop_never_overlap_and_keep_their_schedule() -> None:
    ticks, log = collect()
    running = 0
    most = 0
    guard = threading.Lock()

    def run(conn: Any) -> dict[str, Any]:
        nonlocal running, most
        with guard:
            running += 1
            most = max(most, running)
        time.sleep(0.03)  # longer than the interval
        with guard:
            running -= 1
        return {}

    runner = LoopRunner(FakePool(), [Loop("slow", 0.01, run, 5)], log)
    runner.start()
    time.sleep(0.2)
    runner.stop()
    assert most == 1
    assert len(ticks) >= 3
    assert all(t.outcome == "ran" for t in ticks)


def test_each_loop_runs_on_its_own_thread() -> None:
    ticks, log = collect()
    blocker = threading.Event()

    def stuck(conn: Any) -> None:
        blocker.wait(1)

    runner = LoopRunner(
        FakePool(),
        [Loop("stuck", 0.01, stuck, 5), Loop("fast", 0.01, lambda conn: None, 5)],
        log,
    )
    runner.start()
    time.sleep(0.1)
    fast = [t for t in ticks if t.loop == "fast"]
    blocker.set()
    runner.stop()
    assert len(fast) >= 3


def test_stop_ends_the_threads() -> None:
    ticks, log = collect()
    runner = LoopRunner(FakePool(), [Loop("a", 10, lambda conn: None, 5)], log)
    runner.start()
    runner.stop(timeout_s=1)
    assert len(ticks) == 1
    assert not any(th.is_alive() for th in runner._threads)


def test_duplicate_loop_names_are_refused() -> None:
    loop = Loop("a", 1, lambda conn: None, 1)
    with pytest.raises(ValueError):
        LoopRunner(FakePool(), [loop, loop], lambda tick: None)


@pytest.mark.parametrize(("interval", "timeout"), [(0, 1), (1, 0), (-1, 1)])
def test_a_loop_needs_a_positive_interval_and_timeout(interval: float, timeout: float) -> None:
    with pytest.raises(ValueError):
        Loop("a", interval, lambda conn: None, timeout)
