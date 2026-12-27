"""Fakes for the worker's unit tests: a job client, scripted children, a log stream.

Synthetic test data (CLAUDE.md §5.2): IDs and messages only; not real data.
"""

from __future__ import annotations

import io
import json
import time
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Any

from humanagi_db import ClaimedJob, StaleLease

TENANT = "11111111-1111-4111-8111-111111111111"
JOB_ID = "33333333-3333-4333-8333-333333333333"
TOKEN = "44444444-4444-4444-8444-444444444444"  # noqa: S105 - a synthetic lease token


def claimed(attempt: int = 1, queue: str = "test.echo") -> ClaimedJob:
    return ClaimedJob(
        JOB_ID, TENANT, queue, attempt, TOKEN, datetime(2026, 12, 22, tzinfo=UTC), "req-1"
    )


class FakeClient:
    def __init__(self, jobs: Sequence[ClaimedJob] = (), stale_extend: bool = False) -> None:
        self.jobs = list(jobs)
        self.stale_extend = stale_extend
        self.extends = 0
        self.extend_times: list[float] = []
        self.failed: list[tuple[str, bool]] = []
        self.released: list[str] = []
        self.claims = 0
        self.claimed_queues: list[tuple[str, ...]] = []

    def claim(self, queues: Sequence[str]) -> ClaimedJob | None:
        self.claims += 1
        self.claimed_queues.append(tuple(queues))
        return self.jobs.pop(0) if self.jobs else None

    def extend(self, job: ClaimedJob) -> Any:
        self.extends += 1
        self.extend_times.append(time.monotonic())
        if self.stale_extend:
            raise StaleLease("stale")
        return None

    def fail(self, job: ClaimedJob, error: str, permanent: bool) -> None:
        self.failed.append((error, permanent))

    def release(self, job: ClaimedJob) -> None:
        self.released.append(job.job_id)


class FakeChild:
    """A child that sends `script` messages at their times and exits at `exit_at`.

    `exit_at=None` means it runs until terminated or killed.
    """

    def __init__(
        self,
        script: Sequence[tuple[float, tuple[Any, ...]]] = (),
        exit_at: float | None = 0.0,
        exitcode: int = 0,
        ignore_terminate: bool = False,
    ) -> None:
        self.started = time.monotonic()
        self.script = list(script)
        self.exit_at = exit_at
        self._exitcode = exitcode
        self.ignore_terminate = ignore_terminate
        self.stopped_with: int | None = None
        self.terminated = False
        self.killed = False

    def _elapsed(self) -> float:
        return time.monotonic() - self.started

    def messages(self) -> list[tuple[Any, ...]]:
        due = [m for at, m in self.script if at <= self._elapsed()]
        self.script = [(at, m) for at, m in self.script if at > self._elapsed()]
        return due

    def is_alive(self) -> bool:
        if self.stopped_with is not None:
            return False
        return self.exit_at is None or self._elapsed() < self.exit_at

    def join(self, timeout: float) -> None:
        if self.is_alive():
            time.sleep(min(timeout, 0.01))

    @property
    def exitcode(self) -> int | None:
        if self.stopped_with is not None:
            return self.stopped_with
        return None if self.is_alive() else self._exitcode

    def terminate(self) -> None:
        self.terminated = True
        if not self.ignore_terminate:
            self.stopped_with = -15

    def kill(self) -> None:
        self.killed = True
        self.stopped_with = -9


def lines(stream: io.StringIO) -> list[dict[str, Any]]:
    return [json.loads(line) for line in stream.getvalue().splitlines()]


def events(stream: io.StringIO) -> list[str]:
    return [line.get("event", line["message"]) for line in lines(stream)]
