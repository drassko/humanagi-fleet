"""The link to robot-link (F-41, Technical Plan §4).

One RobotLink.Connect stream, opened only while the agent is connected and a
live status has arrived. Mutual TLS from ROBOT_CERT_DIR (cert.pem with the
intermediate, key.pem; trusting root.pem), with gRPC's hostname check against
ROBOT_LINK_SERVER_NAME. A v1 module: no navigation.v1 types.
"""

from __future__ import annotations

import json
import queue
import random
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Iterator, Protocol

import grpc
from google.protobuf import timestamp_pb2
from humanagi.robot.v1 import (
    commands_pb2,
    common_pb2,
    delivery_pb2,
    envelope_pb2,
    hello_pb2,
    robot_link_pb2_grpc,
)

from .dispatch import DispatchSide
from .identity import RobotIdentity
from .logs import EventLog

SCHEMA = "humanagi.robot.v1"
BACKOFF_MIN_S = 1.0
BACKOFF_MAX_S = 30.0
KEEPALIVE_MS = 10_000
HOOK_POLL_S = 0.1
V = common_pb2


class CoreLike(Protocol):
    """The Core methods the link uses (see core.py)."""

    agent_connected: bool
    link_up: bool

    def ready_to_link(self) -> bool: ...
    def on_link(self, up: bool) -> None: ...
    def opening(self) -> Any: ...
    def link_ready(self) -> None: ...
    def take_outbox(self, timeout: float) -> list[Any]: ...
    def event_sent(self, eid: str) -> None: ...
    def on_command(self, cmd: commands_pb2.Command, received_at: float) -> None: ...
    def probe(self) -> int: ...
    def next_probe_delay_ms(self) -> int: ...
    def on_clock_sample(self, t0: int, platform_ms: float) -> bool: ...
    def reset_clock(self) -> None: ...
    def rescan(self) -> None: ...


def capabilities() -> list[hello_pb2.CommandCapability]:
    return [
        hello_pb2.CommandCapability(
            verb=V.COMMAND_VERB_DISPATCH, effect=V.COMMAND_EFFECT_STARTS_RUN
        ),
        hello_pb2.CommandCapability(
            verb=V.COMMAND_VERB_END_MISSION, effect=V.COMMAND_EFFECT_RETURNS_TO_MISSION_HOME
        ),
        hello_pb2.CommandCapability(
            verb=V.COMMAND_VERB_STOP_REQUEST, effect=V.COMMAND_EFFECT_HALTS_AND_LATCHES_ERROR
        ),
        hello_pb2.CommandCapability(
            verb=V.COMMAND_VERB_RESET, effect=V.COMMAND_EFFECT_CLEARS_ERROR
        ),
    ]


def credentials(cert_dir: Path) -> grpc.ChannelCredentials:
    return grpc.ssl_channel_credentials(
        root_certificates=(cert_dir / "root.pem").read_bytes(),
        private_key=(cert_dir / "key.pem").read_bytes(),
        certificate_chain=(cert_dir / "cert.pem").read_bytes(),
    )


class Stream:
    """One RobotLink.Connect call, with seq counted from 1 in each direction."""

    def __init__(self, link: Link, send_hello: bool) -> None:
        self._link = link
        self._send_hello = send_hello
        self._out: queue.Queue[envelope_pb2.Envelope | None] = queue.Queue()
        self._seq = 0
        self.closed = threading.Event()
        self.call: Any = None

    def requests(self) -> Iterator[envelope_pb2.Envelope]:
        while True:
            item = self._out.get()
            if item is None:
                return
            yield item

    def send(self, **body: Any) -> None:
        self._seq += 1
        env = envelope_pb2.Envelope(
            message_id="" if "pose" in body else str(uuid.uuid4()),
            robot_id=self._link.identity.robot_id,
            tenant_id=self._link.identity.tenant_id,
            seq=self._seq,
            schema=SCHEMA,
            **body,
        )
        sent_at = timestamp_pb2.Timestamp()
        sent_at.GetCurrentTime()
        env.sent_at.CopyFrom(sent_at)
        self._out.put(env)

    def close(self) -> None:
        self._out.put(None)
        if self.call is not None:
            self.call.cancel()


class Link:
    def __init__(
        self,
        core: CoreLike,
        identity: RobotIdentity,
        *,
        address: str,
        server_name: str,
        cert_dir: Path,
        model_code: str,
        shim_version: str,
        agent_version: Callable[[], str],
        log: EventLog,
        mono: Callable[[], float],
        hooks_file: Path | None = None,
        dispatch: DispatchSide | None = None,
    ) -> None:
        self._core = core
        self._dispatch = dispatch
        self.identity = identity
        self._address = address
        self._server_name = server_name
        self._cert_dir = cert_dir
        self._model = model_code
        self._shim_version = shim_version
        self._agent_version = agent_version
        self._log = log
        self._mono = mono
        self._hooks_file = hooks_file
        self._hooks_offset = 0
        self._stop = threading.Event()
        self._withhold_next = False
        self._primary: Stream | None = None
        self._lock = threading.Lock()

    # --- lifecycle ------------------------------------------------------------

    def run(self) -> None:
        backoff = BACKOFF_MIN_S
        while not self._stop.is_set():
            if not self._core.ready_to_link():
                self._stop.wait(0.2)
                continue
            started = time.monotonic()
            self._connect_and_serve()
            if self._stop.is_set():
                break
            if time.monotonic() - started > BACKOFF_MAX_S:
                backoff = BACKOFF_MIN_S
            self._stop.wait(backoff * (0.5 + random.random()))
            backoff = min(backoff * 2, BACKOFF_MAX_S)

    def stop(self) -> None:
        self._stop.set()
        with self._lock:
            if self._primary is not None:
                self._primary.close()

    def _channel(self) -> grpc.Channel:
        return grpc.secure_channel(
            self._address,
            credentials(self._cert_dir),
            options=[
                ("grpc.ssl_target_name_override", self._server_name),
                ("grpc.default_authority", self._server_name),
                ("grpc.keepalive_time_ms", KEEPALIVE_MS),
                ("grpc.keepalive_timeout_ms", 5_000),
                ("grpc.keepalive_permit_without_calls", 1),
            ],
        )

    def _open(self, channel: grpc.Channel, send_hello: bool) -> Stream:
        stream = Stream(self, send_hello)
        stub = robot_link_pb2_grpc.RobotLinkStub(channel)
        stream.call = stub.Connect(stream.requests())
        threading.Thread(target=self._receive, args=(stream,), daemon=True).start()
        return stream

    def _connect_and_serve(self) -> None:
        channel = self._channel()
        send_hello = not self._withhold_next
        self._withhold_next = False
        stream = self._open(channel, send_hello)
        with self._lock:
            self._primary = stream
        self._core.reset_clock()
        self._core.on_link(True)
        self._log.event("link.connected", reason="agent ready")
        reason = "closed"
        try:
            self._opening(stream)
            next_probe = self._mono() + self._core.next_probe_delay_ms()
            next_scan = time.monotonic() + 10
            while not self._stop.is_set():
                current = self._primary
                if current is None or current.closed.is_set():
                    reason = "stream ended"
                    break
                if not self._core.agent_connected:
                    reason = "agent disconnected"
                    break
                self._poll_hooks(channel)
                for kind, payload in self._core.take_outbox(0.1):
                    self._write(current, kind, payload)
                if self._mono() >= next_probe:
                    current.send(
                        clock_probe=commands_pb2.ClockProbe(probe_t0_ms=self._core.probe())
                    )
                    next_probe = self._mono() + self._core.next_probe_delay_ms()
                if time.monotonic() >= next_scan:
                    self._core.rescan()
                    if self._dispatch is not None:
                        changed = self._dispatch.registry_if_changed()
                        if changed is not None:
                            current.send(map_registry=changed)
                    next_scan = time.monotonic() + 10
        finally:
            with self._lock:
                primary, self._primary = self._primary, None
            if primary is not None:
                primary.close()
            self._core.on_link(False)
            self._log.event("link.dropped", reason=reason)
            channel.close()

    def _opening(self, stream: Stream) -> None:
        """R2: Hello, ClockProbe, StateSnapshot, MissionInventory, then the unsent events."""
        if stream._send_hello:
            stream.send(
                hello=hello_pb2.Hello(
                    agent_version=f"shim/{self._shim_version} agent/{self._agent_version()}",
                    agent_kind=V.AGENT_KIND_SHIM,
                    nav_build="",
                    robot_model_code=self._model,
                    supported_commands=capabilities(),
                    # F-18a: the delivery feature and the signing keys held.
                    features=self._dispatch.features() if self._dispatch else [],
                    signing_key_ids=self._dispatch.key_ids() if self._dispatch else [],
                )
            )
        stream.send(clock_probe=commands_pb2.ClockProbe(probe_t0_ms=self._core.probe()))
        state, inventory = self._core.opening()
        stream.send(state=state)
        stream.send(inventory=inventory)
        # F-18a (R2): the map registry follows the inventory.
        if self._dispatch is not None:
            registry = self._dispatch.registry()
            if registry is not None:
                stream.send(map_registry=registry)
        self._core.link_ready()

    def _write(self, stream: Stream, kind: str, payload: Any) -> None:
        if kind == "event":
            eid, event = payload
            stream.send(event=event)
            self._core.event_sent(eid)
        else:
            stream.send(**{kind: payload})

    def _receive(self, stream: Stream) -> None:
        try:
            for env in stream.call:
                received = self._mono()
                body = env.WhichOneof("body")
                if body == "command":
                    self._core.on_command(env.command, received)
                elif body == "delivery_offer" and self._dispatch is not None:
                    # F-18a: fetched and written off this thread; answered on this stream.
                    self._dispatch.on_offer(env.delivery_offer, self._ack_sender(stream))
                elif body == "clock_sample":
                    sample = env.clock_sample
                    platform_ms = sample.issued_at.seconds * 1000 + sample.issued_at.nanos / 1e6
                    self._core.on_clock_sample(int(sample.echo_t0_ms), platform_ms)
                else:
                    # R11: an unknown or unexpected body is ignored and logged.
                    self._log.event("link.unknown_body", field=body or "unknown")
        except grpc.RpcError:
            pass
        finally:
            stream.closed.set()

    @staticmethod
    def _ack_sender(stream: Stream) -> Callable[[delivery_pb2.DeliveryAck], None]:
        def send(ack: delivery_pb2.DeliveryAck) -> None:
            stream.send(delivery_ack=ack)

        return send

    # --- test hooks (Technical Plan §4) -----------------------------------------

    def _poll_hooks(self, channel: grpc.Channel) -> None:
        if self._hooks_file is None or not self._hooks_file.exists():
            return
        with self._hooks_file.open(encoding="utf-8") as f:
            f.seek(self._hooks_offset)
            lines = f.readlines()
            self._hooks_offset = f.tell()
        for line in lines:
            if not line.strip():
                continue
            op = json.loads(line).get("op")
            if op == "withhold_hello":
                self._withhold_next = True
                with self._lock:
                    if self._primary is not None:
                        self._primary.close()
            elif op == "second_stream":
                second = self._open(channel, send_hello=True)
                with self._lock:
                    self._primary = second
                self._opening(second)
