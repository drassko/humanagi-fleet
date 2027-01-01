# Synthetic test data (CLAUDE.md §5.2).
"""A Python stand-in for robot-link, for the shim's integration tests (F-41, §11).

A RobotLink server with mutual TLS, from robot-sim's development robot CA
(.certs/servers/robot-link/cert.pem, key.pem and .certs/root.pem), as
TestLinkServer uses them. It records every Envelope it receives, answers each
ClockProbe at once, and sends commands on request.
"""

from __future__ import annotations

import queue
import threading
import time
from collections.abc import Iterator
from concurrent import futures
from pathlib import Path
from typing import Any, Callable

import grpc
from google.protobuf import timestamp_pb2
from humanagi.robot.v1 import (
    commands_pb2,
    delivery_pb2,
    envelope_pb2,
    ingest_pb2_grpc,
    robot_link_pb2_grpc,
)

from .fake_ingest import FakeIngest


class FakeLink(robot_link_pb2_grpc.RobotLinkServicer):
    def __init__(self) -> None:
        self.received: list[envelope_pb2.Envelope] = []
        self._cond = threading.Condition()
        self._out: queue.Queue[envelope_pb2.Envelope | None] | None = None
        self._seq = 0
        self.streams = 0
        self.ended = 0
        self.ingest = FakeIngest()

    def Connect(
        self, request_iterator: Iterator[envelope_pb2.Envelope], context: Any
    ) -> Iterator[envelope_pb2.Envelope]:
        out: queue.Queue[envelope_pb2.Envelope | None] = queue.Queue()
        with self._cond:
            if self._out is not None:
                self._out.put(None)  # R10: the newest stream wins
            self._out = out
            self._seq = 0
            self.streams += 1

        def read() -> None:
            try:
                for env in request_iterator:
                    with self._cond:
                        self.received.append(env)
                        self._cond.notify_all()
                    if env.WhichOneof("body") == "clock_probe":
                        sample = commands_pb2.ClockSample(echo_t0_ms=env.clock_probe.probe_t0_ms)
                        sample.issued_at.GetCurrentTime()
                        self._send(out, clock_sample=sample)
            except grpc.RpcError:
                pass  # the robot ended the stream
            finally:
                out.put(None)

        threading.Thread(target=read, daemon=True).start()
        try:
            while True:
                item = out.get()
                if item is None:
                    return
                yield item
        finally:
            with self._cond:
                self.ended += 1
                self._cond.notify_all()

    def wait_ended(self, count: int, timeout: float = 15.0) -> None:
        deadline = time.monotonic() + timeout
        with self._cond:
            while self.ended < count:
                left = deadline - time.monotonic()
                if left <= 0:
                    raise TimeoutError("the stream did not end")
                self._cond.wait(left)

    def _send(self, out: queue.Queue[envelope_pb2.Envelope | None], **body: Any) -> None:
        with self._cond:
            self._seq += 1
            seq = self._seq
        out.put(envelope_pb2.Envelope(seq=seq, schema="humanagi.robot.v1", **body))

    def send_command(self, cmd: commands_pb2.Command) -> None:
        with self._cond:
            out = self._out
        assert out is not None, "no stream"
        self._send(out, command=cmd)

    def send_offer(self, offer: delivery_pb2.DeliveryOffer) -> None:
        """F-18a: a delivery offer on the config path (Envelope field 30)."""
        with self._cond:
            out = self._out
        assert out is not None, "no stream"
        self._send(out, delivery_offer=offer)

    def wait_for(
        self,
        predicate: Callable[[envelope_pb2.Envelope], bool],
        timeout: float = 15.0,
        start: int = 0,
    ) -> envelope_pb2.Envelope:
        """The first envelope from position `start` on that matches."""
        deadline = time.monotonic() + timeout
        seen = start
        with self._cond:
            while True:
                for env in self.received[seen:]:
                    if predicate(env):
                        return env
                seen = len(self.received)
                left = deadline - time.monotonic()
                if left <= 0:
                    raise TimeoutError("no matching envelope")
                self._cond.wait(left)


def now_timestamp() -> timestamp_pb2.Timestamp:
    ts = timestamp_pb2.Timestamp()
    ts.GetCurrentTime()
    return ts


def serve(certs: Path, port: int, server_dir: Path | None = None) -> tuple[grpc.Server, FakeLink]:
    """`server_dir` holds the server's cert.pem and key.pem; robot-link's by default."""
    server_dir = server_dir or certs / "servers" / "robot-link"
    link = FakeLink()
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=8))
    robot_link_pb2_grpc.add_RobotLinkServicer_to_server(link, server)
    # F-18a: Ingest.Fetch on the same server; the shim's INGEST_ADDR names this port.
    ingest_pb2_grpc.add_IngestServicer_to_server(link.ingest, server)
    creds = grpc.ssl_server_credentials(
        [
            (
                (server_dir / "key.pem").read_bytes(),
                (server_dir / "cert.pem").read_bytes(),
            )
        ],
        root_certificates=(certs / "root.pem").read_bytes(),
        require_client_auth=True,
    )
    server.add_secure_port(f"127.0.0.1:{port}", creds)
    server.start()
    return server, link
