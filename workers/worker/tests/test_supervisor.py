"""The supervisor with a fake job client and scripted children (F-20a item 48)."""

from __future__ import annotations

import io
import threading
import time
from pathlib import Path

import pytest
from fakes import FakeChild, FakeClient, claimed, events, lines

from humanagi_worker import child, health
from humanagi_worker.logging import create_logger
from humanagi_worker.supervisor import Supervisor, _Slot, describe_exit

COMPLETED = (child.COMPLETED, "", "", False)
ENTERING = (child.ENTERING_RESULT,)


def make(
    client: FakeClient,
    proc: FakeChild,
    tmp_path: Path,
    **kwargs: float,
) -> tuple[Supervisor, io.StringIO]:
    stream = io.StringIO()
    options = {"concurrency": 1, "stop_grace_s": 5.0, "extend_every_s": 0.05, **kwargs}
    sup = Supervisor(
        client,
        ["test.echo"],
        lambda job: proc,
        create_logger("worker", stream),
        concurrency=int(options["concurrency"]),
        stop_grace_s=options["stop_grace_s"],
        extend_every_s=options["extend_every_s"],
        poll_s=0.01,
        poll_jitter_s=0.0,
        heartbeat_path=tmp_path / "heartbeat",
    )
    return sup, stream


def test_a_completed_child_completes_the_job(tmp_path: Path) -> None:
    client = FakeClient()
    proc = FakeChild([(0.0, ENTERING), (0.0, COMPLETED)], exit_at=0.02)
    sup, stream = make(client, proc, tmp_path)
    sup.run_job(_Slot(0), claimed())
    assert events(stream) == ["claimed", "completed"]
    assert client.failed == [] and client.released == []


def test_extending_stops_once_the_child_enters_its_result(tmp_path: Path) -> None:
    client = FakeClient()
    proc = FakeChild([(0.2, ENTERING), (0.5, COMPLETED)], exit_at=0.5)
    sup, _ = make(client, proc, tmp_path)
    sup.run_job(_Slot(0), claimed())
    assert client.extends >= 2
    assert all(t - proc.started < 0.2 + 0.05 for t in client.extend_times)


def test_a_crash_becomes_a_temporary_failure_with_the_exit(tmp_path: Path) -> None:
    client = FakeClient()
    proc = FakeChild([], exit_at=0.02, exitcode=-9)
    sup, stream = make(client, proc, tmp_path)
    sup.run_job(_Slot(0), claimed(attempt=1))
    assert client.failed == [("child exited with signal SIGKILL", False)]
    assert events(stream)[-1] == "retry_scheduled"


def test_a_reported_permanent_failure_makes_the_job_dead(tmp_path: Path) -> None:
    client = FakeClient()
    report = (child.FAILED, "PermanentFailure", "bad_payload", True)
    proc = FakeChild([(0.0, report)], exit_at=0.02)
    sup, stream = make(client, proc, tmp_path)
    sup.run_job(_Slot(0), claimed())
    assert client.failed == [("PermanentFailure: bad_payload", True)]
    dead = lines(stream)[-1]
    assert (dead["event"], dead["level"], dead["dead_reason"]) == ("dead", "error", "permanent")


def test_a_temporary_failure_on_the_last_attempt_is_dead_failed(tmp_path: Path) -> None:
    client = FakeClient()
    proc = FakeChild([(0.0, (child.FAILED, "RuntimeError", "boom", False))], exit_at=0.02)
    sup, stream = make(client, proc, tmp_path)
    sup.run_job(_Slot(0), claimed(attempt=4))
    assert client.failed == [("RuntimeError: boom", False)]
    assert lines(stream)[-1]["dead_reason"] == "failed"


def test_a_child_that_exits_0_without_a_report_counts_as_a_crash(tmp_path: Path) -> None:
    client = FakeClient()
    sup, _ = make(client, FakeChild([], exit_at=0.0), tmp_path)
    sup.run_job(_Slot(0), claimed())
    assert client.failed == [("child exited with code 0", False)]


def test_on_stop_the_child_is_killed_after_the_grace_and_its_job_released(tmp_path: Path) -> None:
    client = FakeClient()
    proc = FakeChild([], exit_at=None, ignore_terminate=True)
    sup, stream = make(client, proc, tmp_path, stop_grace_s=0.1)
    sup.request_stop()
    sup.run_job(_Slot(0), claimed())
    assert proc.terminated and proc.killed
    assert client.released == [claimed().job_id]
    assert client.failed == []
    assert events(stream)[-1] == "released"


def test_a_child_that_finishes_within_the_grace_is_not_released(tmp_path: Path) -> None:
    client = FakeClient()
    proc = FakeChild([(0.05, ENTERING), (0.05, COMPLETED)], exit_at=0.06)
    sup, stream = make(client, proc, tmp_path, stop_grace_s=2.0)
    sup.request_stop()
    sup.run_job(_Slot(0), claimed())
    assert client.released == []
    assert events(stream)[-1] == "completed"


def test_a_stale_extend_racing_a_completed_result_is_not_an_error(tmp_path: Path) -> None:
    client = FakeClient(stale_extend=True)
    # The child enters its result just as the extend is refused.
    proc = FakeChild([(0.05, ENTERING), (0.1, COMPLETED)], exit_at=0.1)
    sup, stream = make(client, proc, tmp_path, extend_every_s=0.05)
    sup.run_job(_Slot(0), claimed())
    assert events(stream)[-1] == "completed"
    assert client.failed == [] and client.released == []
    assert not proc.terminated


def test_a_lease_lost_before_the_result_stops_the_child_without_failing(tmp_path: Path) -> None:
    client = FakeClient(stale_extend=True)
    proc = FakeChild([], exit_at=None)
    sup, stream = make(client, proc, tmp_path)
    sup.run_job(_Slot(0), claimed())
    assert proc.terminated
    assert client.failed == [] and client.released == []
    assert "lease_lost" in events(stream)


def test_slots_claim_and_stop(tmp_path: Path) -> None:
    client = FakeClient([claimed()])
    proc = FakeChild([(0.0, ENTERING), (0.0, COMPLETED)], exit_at=0.01)
    sup, stream = make(client, proc, tmp_path, concurrency=2)
    sup.start()
    deadline = time.monotonic() + 2
    while "completed" not in events(stream) and time.monotonic() < deadline:
        time.sleep(0.01)
    sup.request_stop()
    sup.wait()
    assert "completed" in events(stream)
    assert client.claims >= 2


def test_health_follows_slot_progress(tmp_path: Path) -> None:
    sup, _ = make(FakeClient(), FakeChild(), tmp_path)
    assert sup.healthy()
    now = time.monotonic()
    assert not sup.healthy(now + 16)
    sup.write_heartbeat()
    assert health.check(tmp_path / "heartbeat")
    assert not health.check(tmp_path / "heartbeat", now=time.time() + 16)
    assert not health.check(tmp_path / "missing")


def test_an_unhealthy_supervisor_does_not_refresh_the_heartbeat(tmp_path: Path) -> None:
    sup, _ = make(FakeClient(), FakeChild(), tmp_path)
    sup._slots[0].last_progress = time.monotonic() - 60
    sup.write_heartbeat()
    assert not (tmp_path / "heartbeat").exists()


@pytest.mark.parametrize(
    ("code", "text"),
    [(-9, "signal SIGKILL"), (-15, "signal SIGTERM"), (1, "code 1"), (None, "unknown")],
)
def test_describe_exit(code: int | None, text: str) -> None:
    assert text in describe_exit(code)


def test_request_stop_is_idempotent(tmp_path: Path) -> None:
    sup, _ = make(FakeClient(), FakeChild(), tmp_path)
    sup.request_stop()
    first = sup._stop_deadline
    threading.Event().wait(0.01)
    sup.request_stop()
    assert sup._stop_deadline == first


def test_a_heartbeat_rounded_into_the_future_still_counts(tmp_path: Path) -> None:
    path = tmp_path / "heartbeat"
    now = time.time()
    path.write_text(f"{now + 0.0005:.3f}\n")
    assert health.check(path, now=now)
    path.write_text(f"{now + 5:.3f}\n")
    assert not health.check(path, now=now)
