# Synthetic test data (CLAUDE.md §5.2).
"""The rig for the shim's integration tests: the harness robot against FakeLink.

Needs robot-sim's development certificates in packages/robot-sim/.certs (CI
fills them by running robot-sim's global test setup) and the agent fixture's
generated/ code (generate_proto.sh).
"""

from __future__ import annotations

import base64
import json
import socket
import subprocess
import sys
import threading
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import grpc
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from google.protobuf import timestamp_pb2
from humanagi.robot.v1 import commands_pb2, envelope_pb2

from ..harness import fake_link

SHIM = Path(__file__).resolve().parents[2]
REPO = SHIM.parents[1]
CERTS = REPO / "packages" / "robot-sim" / ".certs"
MISSION_SOURCE = REPO / "packages" / "robot-sim" / "fixtures" / "synthetic" / "example-mission.json"
GENERATED = SHIM / "tests" / "fixtures" / "edge-comms-agent" / "generated"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@dataclass
class Rig:
    work: Path
    port: int
    proc: subprocess.Popen[str]
    server: grpc.Server
    link: fake_link.FakeLink
    # F-18a: the platform signing key the shim was seeded with.
    signing_key: Ed25519PrivateKey = field(default_factory=Ed25519PrivateKey.generate)
    events: list[dict[str, Any]] = field(default_factory=list)
    _ready: threading.Event = field(default_factory=threading.Event)
    _answers: list[dict[str, Any]] = field(default_factory=list)
    _cond: threading.Condition = field(default_factory=threading.Condition)

    def read(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            msg = json.loads(line)
            with self._cond:
                if msg.get("event") == "ready":
                    self._ready.set()
                else:
                    self._answers.append(msg)
                self._cond.notify_all()

    def op(self, **msg: Any) -> None:
        assert self.proc.stdin is not None
        with self._cond:
            count = len(self._answers)
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()
        with self._cond:
            if not self._cond.wait_for(lambda: len(self._answers) > count, 30):
                raise TimeoutError(f"no answer to {msg}")
            answer = self._answers[count]
        assert answer.get("ok"), answer

    def mark(self) -> int:
        """The position in the received messages, before an operation."""
        return len(self.link.received)

    def wait_ready(self, since: int = 0, timeout: float = 30) -> None:
        """The shim's link is up and its opening has arrived (after `since`)."""
        if not self._ready.wait(timeout):
            raise TimeoutError("the shim's link never came up; see " + str(self.work))
        self._ready.clear()
        self.link.wait_for(lambda e: e.WhichOneof("body") == "inventory", timeout, start=since)

    def command(self, cmd: commands_pb2.Command) -> None:
        self.link.send_command(cmd)

    def ack(self, cid: str, state: int, timeout: float = 15) -> commands_pb2.CommandAck:
        env = self.link.wait_for(
            lambda e: (
                e.WhichOneof("body") == "ack" and e.ack.command_id == cid and e.ack.state == state
            ),
            timeout,
        )
        return env.ack

    def state(self, predicate: Any, timeout: float = 15) -> envelope_pb2.Envelope:
        return self.link.wait_for(
            lambda e: e.WhichOneof("body") == "state" and predicate(e.state), timeout
        )

    def mission_hash(self) -> str:
        inv = self.link.wait_for(lambda e: e.WhichOneof("body") == "inventory")
        return inv.inventory.files[0].sha256.hex()


def new_command(cid: str, ttl_ms: int = 30_000) -> commands_pb2.Command:
    cmd = commands_pb2.Command(command_id=cid, ttl_ms=ttl_ms)
    ts = timestamp_pb2.Timestamp()
    ts.GetCurrentTime()
    cmd.issued_at.CopyFrom(ts)
    return cmd


@pytest.fixture
def rig(tmp_path: Path) -> Iterator[Rig]:
    if not (CERTS / "root.pem").exists():
        pytest.skip("run robot-sim's tests first: packages/robot-sim/.certs is missing")
    if not GENERATED.exists():
        pytest.skip("generate the agent fixture's code first (generate_proto.sh)")
    port = free_port()
    server, link = fake_link.serve(CERTS, port)
    proc = subprocess.Popen(
        [sys.executable, str(SHIM / "tests" / "harness" / "robot.py"), str(tmp_path)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    r = Rig(tmp_path, port, proc, server, link)
    threading.Thread(target=r.read, daemon=True).start()
    r.op(
        op="start",
        link_port=port,
        certs=str(CERTS),
        missions={"example-mission.json": MISSION_SOURCE.read_text()},
        signing_key=base64.b64encode(
            r.signing_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode(),
    )
    r.wait_ready()
    yield r
    try:
        r.op(op="stop")
    finally:
        proc.wait(15)
        server.stop(0)
