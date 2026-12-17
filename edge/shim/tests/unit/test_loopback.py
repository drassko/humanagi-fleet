# Synthetic test data (CLAUDE.md §5.2): made-up robot secrets.
"""The loopback server over real gRPC and TLS (F-41, Technical Plan §3)."""

from __future__ import annotations

import socket
import threading
from collections.abc import Iterator
from pathlib import Path

import grpc
import pytest

from humanagi_shim._gen import navigation_service_pb2 as nav
from humanagi_shim._gen import navigation_service_pb2_grpc as nav_grpc
from humanagi_shim.loopback import CA_FILE, make_loopback_certs, serve
from humanagi_shim.store import RETENTION_EXTRA_MS, Store

from .conftest import Harness, make_harness, status

SECRET = "a-synthetic-robot-secret-of-forty-chars!"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture
def gateway(tmp_path: Path) -> Iterator[tuple[Harness, nav_grpc.NavigationServiceStub]]:
    h = make_harness(tmp_path)
    certs = tmp_path / "loopback"
    make_loopback_certs(certs)
    port = free_port()
    server = serve(h.core, h.store, h.core._log, certs, f"127.0.0.1:{port}")
    channel = grpc.secure_channel(
        f"127.0.0.1:{port}",
        grpc.ssl_channel_credentials(root_certificates=(certs / CA_FILE).read_bytes()),
    )
    yield h, nav_grpc.NavigationServiceStub(channel)
    channel.close()
    server.stop(0)


def meta(secret: str) -> list[tuple[str, str]]:
    return [("x-api-key", "shared-pilot-key"), ("x-robot-secret", secret)]


def test_the_first_secret_is_pinned_and_another_is_refused(
    gateway: tuple[Harness, nav_grpc.NavigationServiceStub],
) -> None:
    h, stub = gateway
    assert stub.UpdateStatus(status(timestamp=1), metadata=meta(SECRET), timeout=5).success
    with pytest.raises(grpc.RpcError) as refused:
        stub.UpdateStatus(status(timestamp=2), metadata=meta("another-secret"), timeout=5)
    assert refused.value.code() == grpc.StatusCode.UNAUTHENTICATED
    with pytest.raises(grpc.RpcError):
        stub.UpdateStatus(
            status(timestamp=3), metadata=[("x-api-key", "shared-pilot-key")], timeout=5
        )
    logs = [line["event"] for line in h.logs()]
    assert "shim.pin_set" in logs and "shim.pin_mismatch" in logs
    assert SECRET not in h.log_stream.getvalue()


def test_the_command_channel_connects_the_agent_and_ticks(
    gateway: tuple[Harness, nav_grpc.NavigationServiceStub],
) -> None:
    h, stub = gateway
    sent = threading.Event()

    def requests() -> Iterator[nav.RobotMessage]:
        yield nav.RobotMessage(hello=nav.Hello(robot_id="HGI-TEST", agent_version="9.9"))
        sent.wait(10)

    call = stub.CommandChannel(requests(), metadata=meta(SECRET))
    first = next(call)
    assert first.HasField("tick") and first.issued_at_ms > 0
    assert h.core.agent_connected and h.core.agent_version == "9.9"
    sent.set()
    call.cancel()


def test_r5_periods_restart_after_a_reboot(tmp_path: Path) -> None:
    mono = [1_000]
    store = Store(tmp_path / "s.db", "boot-a", mono=lambda: mono[0], wall=lambda: 10**12)
    store.remember("c1", b"ack", 10_000)
    mono[0] += 10_000 + RETENTION_EXTRA_MS - 1
    assert store.remembered("c1") == b"ack"
    mono[0] += 2
    assert store.remembered("c1") is None
    store.remember("c2", b"ack2", 10_000)
    store.close()
    # After a reboot the monotonic clock restarts; the row gets a full period again.
    rebooted = Store(tmp_path / "s.db", "boot-b", mono=lambda: 5, wall=lambda: 10**12)
    rebooted.start_up()
    assert rebooted.remembered("c2") == b"ack2"


def test_a_new_channel_replacing_a_live_one_is_handled_as_a_drop(
    gateway: tuple[Harness, nav_grpc.NavigationServiceStub],
) -> None:
    from humanagi.robot.v1 import commands_pb2

    from .test_core import acks, dispatch, online

    h, stub = gateway
    hold_first, hold_second = threading.Event(), threading.Event()

    def requests(hold: threading.Event) -> Iterator[nav.RobotMessage]:
        yield nav.RobotMessage(hello=nav.Hello(robot_id="HGI-TEST", agent_version="9.9"))
        hold.wait(10)

    first = stub.CommandChannel(requests(hold_first), metadata=meta(SECRET))
    next(first)
    online(h)
    dispatch(h)
    assert h.core._slot == "c1"
    second = stub.CommandChannel(requests(hold_second), metadata=meta(SECRET))
    next(second)
    answer = acks(h.drain())[0]
    assert answer.reject_reason == commands_pb2.REJECT_REASON_ROBOT_ERROR
    assert h.core._slot is None and h.core.agent_connected
    events = [line for line in h.logs() if line["event"] == "agent.disconnected"]
    assert events and "agent_version" in events[0]
    hold_first.set()
    hold_second.set()
    first.cancel()
    second.cancel()
