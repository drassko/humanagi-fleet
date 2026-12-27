"""The supervisor: job slots, leases, children and the heartbeat (F-20a Technical Plan §2, RV2).

The lease belongs to the process that lives longest, and the work to a
process that can be killed. Each slot thread claims a job, starts one child
process for it, extends the lease every 100 s until the child enters its
result transaction, and records the outcome when the child exits:

- exit 0 with "completed": done;
- exit 0 with a failure: `app.job_fail` with the child's error;
- any other exit: `app.job_fail` as a temporary failure, "child exited with …".

On a stop request the slots stop claiming, wait for running children up to
the grace period, then kill what is left and release its job, which refunds
the attempt. A killed child cannot commit afterwards: release clears the
token, so its `app.job_complete` raises a stale lease.

Each slot has its own spec (F-16 plan item 26): its queues, poll interval,
job client, an optional run limit (a child past it is killed and the job
failed permanently as `run_limit`), and whether every failure is permanent
(plan slots, whose jobs are never retried).
"""

from __future__ import annotations

import logging
import multiprocessing
import os
import random
import signal
import threading
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from multiprocessing.connection import Connection
from pathlib import Path
from typing import Any, Protocol

from humanagi_db import ClaimedJob, StaleLease

from humanagi_worker import child
from humanagi_worker.config import Config
from humanagi_worker.logging import bind_job, event

MAX_ATTEMPTS = 4
EXTEND_EVERY_S = 100.0
EXTEND_RETRY_S = 10.0
POLL_S = 1.5
POLL_JITTER_S = 0.5
KILL_WAIT_S = 2.0
HEALTHY_WITHIN_S = 15.0
HEARTBEAT_PATH = Path("/tmp/worker-heartbeat")  # noqa: S108 - the container's own /tmp


class JobQueue(Protocol):
    """The part of humanagi_db's JobClient the supervisor uses."""

    def claim(self, queues: Sequence[str]) -> ClaimedJob | None: ...
    def extend(self, job: ClaimedJob) -> Any: ...
    def fail(self, job: ClaimedJob, error: str, permanent: bool) -> None: ...
    def release(self, job: ClaimedJob) -> None: ...


class ChildProcess(Protocol):
    """A running child: its messages, its state, and how to stop it."""

    def messages(self) -> list[tuple[Any, ...]]: ...
    def is_alive(self) -> bool: ...
    def join(self, timeout: float) -> None: ...
    @property
    def exitcode(self) -> int | None: ...
    def terminate(self) -> None: ...
    def kill(self) -> None: ...


class SpawnedChild:
    """A child started with multiprocessing's spawn method, with a pipe for its reports."""

    def __init__(self, job: ClaimedJob, config: Config) -> None:
        ctx = multiprocessing.get_context("spawn")
        parent, child_end = ctx.Pipe(duplex=False)
        self._conn: Connection = parent
        self._process = ctx.Process(
            target=child.main, args=(job, child_end, config), name=f"job-{job.job_id}"
        )
        self._process.start()
        child_end.close()

    def messages(self) -> list[tuple[Any, ...]]:
        out: list[tuple[Any, ...]] = []
        try:
            while self._conn.poll():
                out.append(self._conn.recv())
        except (EOFError, OSError):
            pass
        return out

    def is_alive(self) -> bool:
        return self._process.is_alive()

    def join(self, timeout: float) -> None:
        self._process.join(timeout)

    @property
    def exitcode(self) -> int | None:
        return self._process.exitcode

    def terminate(self) -> None:
        self._process.terminate()

    def kill(self) -> None:
        self._process.kill()


def describe_exit(code: int | None) -> str:
    if code is None:
        return "child exited with an unknown status"
    if code < 0:
        try:
            return f"child exited with signal {signal.Signals(-code).name}"
        except ValueError:
            return f"child exited with signal {-code}"
    return f"child exited with code {code}"


RUN_LIMIT_ERROR = "run_limit"
"""The error a run-limit kill records; `app.job_facts` classifies exactly this text (F-16 §8)."""


@dataclass(frozen=True)
class SlotSpec:
    """One slot's work: what it claims, how often, through which client, and its limits."""

    queues: tuple[str, ...]
    client: JobQueue
    poll_s: float = POLL_S
    jitter_s: float = POLL_JITTER_S
    run_limit_s: float | None = None
    permanent_failures: bool = False

    def describe(self) -> dict[str, Any]:
        return {
            "queues": list(self.queues),
            "poll_s": self.poll_s,
            "jitter_s": self.jitter_s,
            "run_limit_s": self.run_limit_s,
            "permanent_failures": self.permanent_failures,
        }


@dataclass
class _Slot:
    index: int
    spec: SlotSpec
    last_progress: float = field(default_factory=time.monotonic)
    thread: threading.Thread | None = None


class Supervisor:
    def __init__(
        self,
        slots: Sequence[SlotSpec],
        spawn: Callable[[ClaimedJob], ChildProcess],
        log: logging.Logger,
        *,
        stop_grace_s: float,
        extend_every_s: float = EXTEND_EVERY_S,
        heartbeat_path: Path = HEARTBEAT_PATH,
    ) -> None:
        if not slots:
            raise ValueError("the supervisor needs at least one slot")
        self._spawn = spawn
        self._log = log
        self._slots = [_Slot(i, spec) for i, spec in enumerate(slots)]
        self._stop_grace_s = stop_grace_s
        self._extend_every_s = extend_every_s
        self._heartbeat_path = heartbeat_path
        self._stopping = threading.Event()
        self._stop_deadline = float("inf")
        self._heartbeat_thread: threading.Thread | None = None

    # Lifecycle ------------------------------------------------------------------

    def start(self) -> None:
        for slot in self._slots:
            slot.thread = threading.Thread(
                target=self._run_slot, args=(slot,), name=f"slot-{slot.index}", daemon=True
            )
            slot.thread.start()
        self._heartbeat_thread = threading.Thread(
            target=self._run_heartbeat, name="heartbeat", daemon=True
        )
        self._heartbeat_thread.start()

    def request_stop(self) -> None:
        """Stops claiming; running children get the grace period, then are killed."""
        if not self._stopping.is_set():
            self._stop_deadline = time.monotonic() + self._stop_grace_s
            self._stopping.set()

    def wait(self) -> None:
        """Waits until every slot has ended (after `request_stop`)."""
        for slot in self._slots:
            if slot.thread is not None:
                slot.thread.join()

    def wait_for_stop(self, timeout: float) -> bool:
        """True once a stop was requested; waits up to `timeout` for it."""
        return self._stopping.wait(timeout)

    @property
    def stopping(self) -> bool:
        return self._stopping.is_set()

    # Health -----------------------------------------------------------------------

    def healthy(self, now: float | None = None) -> bool:
        """True while every slot thread has made progress within 15 s."""
        now = time.monotonic() if now is None else now
        return all(now - slot.last_progress <= HEALTHY_WITHIN_S for slot in self._slots)

    def write_heartbeat(self) -> None:
        if self.healthy():
            tmp = self._heartbeat_path.with_suffix(".tmp")
            tmp.write_text(f"{time.time():.3f}\n")
            os.replace(tmp, self._heartbeat_path)

    def _run_heartbeat(self) -> None:
        while not self._stopping.wait(1.0):
            try:
                self.write_heartbeat()
            except OSError as err:
                event(self._log, "heartbeat_failed", logging.ERROR, error=str(err))

    # Slots ---------------------------------------------------------------------------

    def _run_slot(self, slot: _Slot) -> None:
        spec = slot.spec
        while not self._stopping.is_set():
            try:
                job = spec.client.claim(spec.queues)
            except Exception as err:
                event(
                    self._log, "claim_failed", logging.ERROR, error=f"{type(err).__name__}: {err}"
                )
                job = None
            else:
                slot.last_progress = time.monotonic()
            if job is None:
                pause = spec.poll_s + random.uniform(-spec.jitter_s, spec.jitter_s)  # noqa: S311
                self._stopping.wait(max(0.0, pause))
                continue
            self.run_job(slot, job)

    def run_job(self, slot: _Slot, job: ClaimedJob) -> None:
        """Supervises one job from its claim to its outcome."""
        spec = slot.spec
        client = spec.client
        log = bind_job(self._log, job)
        started = time.monotonic()
        event(log, "claimed")
        try:
            proc = self._spawn(job)
        except Exception as err:
            self._fail(
                slot, log, job, f"child did not start: {type(err).__name__}: {err}", False, started
            )
            return
        entering = False
        stale = False
        report: tuple[Any, ...] | None = None
        next_extend = time.monotonic() + self._extend_every_s

        def drain() -> None:
            nonlocal entering, report
            for message in proc.messages():
                if message and message[0] == child.ENTERING_RESULT:
                    entering = True
                elif message and message[0] in (child.COMPLETED, child.FAILED):
                    report = message

        while True:
            drain()
            slot.last_progress = time.monotonic()
            if not proc.is_alive():
                proc.join(KILL_WAIT_S)
                drain()
                break
            now = time.monotonic()
            if spec.run_limit_s is not None and now - started >= spec.run_limit_s:
                self._stop_child(proc)
                drain()
                if report is not None and report[0] == child.COMPLETED and proc.exitcode == 0:
                    break
                event(log, "run_limit", logging.WARNING, run_limit_s=spec.run_limit_s)
                if not stale:
                    self._fail(slot, log, job, RUN_LIMIT_ERROR, True, started)
                return
            if self._stopping.is_set() and now >= self._stop_deadline:
                self._stop_child(proc)
                drain()
                if report is not None and report[0] == child.COMPLETED:
                    break
                self._release(client, log, job, started, stale)
                return
            if not entering and not stale and now >= next_extend:
                try:
                    client.extend(job)
                    next_extend = now + self._extend_every_s
                except StaleLease:
                    drain()
                    if not entering:
                        # Another worker took the job over: this attempt cannot commit.
                        stale = True
                        event(log, "lease_lost", logging.WARNING)
                        self._stop_child(proc)
                except Exception as err:
                    event(log, "extend_failed", logging.ERROR, error=f"{type(err).__name__}: {err}")
                    next_extend = now + EXTEND_RETRY_S
            proc.join(0.2)

        code = proc.exitcode
        if report is not None and report[0] == child.COMPLETED and code == 0:
            event(log, "completed", duration_ms=_ms(started))
            return
        if stale:
            # The lease was lost before the result: the job is another worker's now.
            return
        if code == 0 and report is not None and report[0] == child.FAILED:
            error_type, error, permanent = report[1], report[2], bool(report[3])
            self._fail(slot, log, job, f"{error_type}: {error}", permanent, started)
            return
        self._fail(slot, log, job, describe_exit(code), False, started)

    def _stop_child(self, proc: ChildProcess) -> None:
        proc.terminate()
        proc.join(KILL_WAIT_S)
        if proc.is_alive():
            proc.kill()
            proc.join(KILL_WAIT_S)

    def _release(
        self, client: JobQueue, log: Any, job: ClaimedJob, started: float, stale: bool
    ) -> None:
        if stale:
            return
        try:
            client.release(job)
        except Exception as err:
            event(log, "release_failed", logging.ERROR, error=f"{type(err).__name__}: {err}")
            return
        event(log, "released", duration_ms=_ms(started))

    def _fail(
        self,
        slot: _Slot,
        log: Any,
        job: ClaimedJob,
        error: str,
        permanent: bool,
        started: float,
    ) -> None:
        # A slot with permanent failures (plan slots) never retries a job.
        permanent = permanent or slot.spec.permanent_failures
        try:
            slot.spec.client.fail(job, error, permanent)
        except Exception as err:
            # The lease lapses; the job is claimed again or made dead by cleanup.
            event(log, "fail_failed", logging.ERROR, error=f"{type(err).__name__}: {err}")
            return
        if permanent or job.attempt >= MAX_ATTEMPTS:
            event(
                log,
                "dead",
                logging.ERROR,
                dead_reason="permanent" if permanent else "failed",
                last_error=error,
                duration_ms=_ms(started),
            )
        else:
            event(log, "retry_scheduled", last_error=error, duration_ms=_ms(started))


def _ms(started: float) -> int:
    return int((time.monotonic() - started) * 1000)
