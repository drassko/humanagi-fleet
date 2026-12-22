"""Timed loops (F-20a Technical Plan §7, ADR-0050).

A loop calls one database function on a schedule, as the login, outside any
tenant. The function takes its own transaction-level advisory lock and
reports "skipped" when another session holds it, so a second worker never
runs the same tick at the same time. Here each loop runs on its own thread:
ticks of one loop never overlap, a tick past its timeout has its query
cancelled, and every tick is reported to a log callback.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

import psycopg

Outcome = Literal["ran", "skipped", "failed"]


@dataclass(frozen=True)
class Loop:
    """A named function run every `interval_s` seconds, cancelled after `timeout_s`.

    `run` receives a login connection (autocommit) and returns a summary for the
    log line; a summary with `"skipped": True` means another session held the lock.
    """

    name: str
    interval_s: float
    run: Callable[[psycopg.Connection[Any]], Mapping[str, Any] | None]
    timeout_s: float

    def __post_init__(self) -> None:
        if self.interval_s <= 0 or self.timeout_s <= 0:
            raise ValueError("interval_s and timeout_s must be positive")


@dataclass(frozen=True)
class LoopTick:
    """One tick, as the log callback receives it."""

    loop: str
    outcome: Outcome
    duration_s: float
    summary: Mapping[str, Any] = field(default_factory=dict)
    error: str | None = None


class LoopRunner:
    """Runs each loop on its own thread until `stop()`."""

    def __init__(
        self,
        pool: Any,
        loops: Sequence[Loop],
        log: Callable[[LoopTick], None],
    ) -> None:
        names = [loop.name for loop in loops]
        if len(set(names)) != len(names):
            raise ValueError("Loop names must be unique")
        self._pool = pool
        self._loops = tuple(loops)
        self._log = log
        self._stop = threading.Event()
        self._threads: list[threading.Thread] = []

    def start(self) -> None:
        if self._threads:
            raise RuntimeError("LoopRunner already started")
        for loop in self._loops:
            thread = threading.Thread(
                target=self._run_loop, args=(loop,), name=f"loop:{loop.name}", daemon=True
            )
            self._threads.append(thread)
            thread.start()

    def stop(self, timeout_s: float = 10.0) -> None:
        """Stops scheduling new ticks and waits for running ones."""
        self._stop.set()
        deadline = time.monotonic() + timeout_s
        for thread in self._threads:
            thread.join(max(0.0, deadline - time.monotonic()))

    def _run_loop(self, loop: Loop) -> None:
        next_due = time.monotonic()
        while not self._stop.is_set():
            self.tick(loop)
            next_due += loop.interval_s
            now = time.monotonic()
            if next_due < now:
                # A tick ran past one or more intervals: skip the missed ones.
                missed = int((now - next_due) // loop.interval_s) + 1
                next_due += missed * loop.interval_s
            self._stop.wait(next_due - now)

    def tick(self, loop: Loop) -> LoopTick:
        """Runs one tick of `loop` and logs it; never raises."""
        started = time.monotonic()
        timed_out = threading.Event()
        try:
            with self._pool.connection() as conn:

                def cancel() -> None:
                    timed_out.set()
                    conn.cancel_safe()

                timer = threading.Timer(loop.timeout_s, cancel)
                timer.daemon = True
                timer.start()
                try:
                    summary = loop.run(conn)
                finally:
                    timer.cancel()
            if timed_out.is_set():
                raise TimeoutError(f"tick ran past its timeout of {loop.timeout_s} s")
            summary = dict(summary or {})
            outcome: Outcome = "skipped" if summary.get("skipped") is True else "ran"
            result = LoopTick(loop.name, outcome, time.monotonic() - started, summary)
        except Exception as err:
            message = (
                f"tick ran past its timeout of {loop.timeout_s} s"
                if timed_out.is_set()
                else f"{type(err).__name__}: {err}"
            )
            result = LoopTick(loop.name, "failed", time.monotonic() - started, {}, message)
        try:
            self._log(result)
        except Exception:  # noqa: S110 - a failing logger must not stop the loop
            pass
        return result
