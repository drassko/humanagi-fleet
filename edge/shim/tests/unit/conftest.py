# Synthetic test data (CLAUDE.md §5.2): robot and tenant IDs, mission files,
# statuses and commands are made up; nothing here describes a real robot.
"""Shared fixtures for the shim's unit tests."""

from __future__ import annotations

import io
import json
import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pytest
from google.protobuf import timestamp_pb2
from humanagi.robot.v1 import commands_pb2

from humanagi_shim._gen import navigation_service_pb2 as nav
from humanagi_shim.clock import ClockEstimator
from humanagi_shim.core import Core
from humanagi_shim.events import EventBuffer
from humanagi_shim.inventory import Inventory
from humanagi_shim.logs import EventLog, create_logger
from humanagi_shim.store import Store

ROBOT = "0b000000-0000-4000-8000-0000000000b1"
TENANT = "7e000000-0000-4000-8000-000000000001"
RUN = "11111111-1111-4111-8111-111111111111"
MISSION = json.dumps({"mission_id": "m-1", "steps": [{"action": "navigate", "node": 1}]})


@dataclass
class Clocks:
    mono: float = 1_000_000.0
    wall: int = 1_800_000_000_000

    def tick(self, ms: float) -> None:
        self.mono += ms
        self.wall += int(ms)


@dataclass
class Harness:
    core: Core
    store: Store
    clocks: Clocks
    inventory: Inventory
    log_stream: io.StringIO
    missions: Path
    db: Path
    sent: list[tuple[str, Any]] = field(default_factory=list)

    def drain(self) -> list[tuple[str, Any]]:
        items = self.core.take_outbox(0)
        for kind, payload in items:
            if kind == "event":
                assert isinstance(payload, tuple)
                self.core.event_sent(payload[0])
        self.sent.extend(items)
        return items

    def logs(self) -> list[dict[str, Any]]:
        return [json.loads(line) for line in self.log_stream.getvalue().splitlines()]


def make_harness(tmp_path: Path, boot_id: str = "boot-1", clocks: Clocks | None = None) -> Harness:
    clocks = clocks or Clocks()
    missions = tmp_path / "missions"
    missions.mkdir(exist_ok=True)
    (missions / "inspection-a.json").write_text(MISSION)
    db = tmp_path / "state.db"
    store = Store(db, boot_id, mono=lambda: int(clocks.mono), wall=lambda: clocks.wall)
    inventory = Inventory(missions)
    clock = ClockEstimator(lambda: clocks.mono)
    events = EventBuffer(store, lambda: int(clocks.mono), lambda: 10**9)
    stream = io.StringIO()
    log = EventLog(create_logger(stream), ROBOT)
    core = Core(
        robot_id=ROBOT,
        store=store,
        inventory=inventory,
        clock=clock,
        events=events,
        log=log,
        mono=lambda: clocks.mono,
    )
    core.start_up()
    return Harness(core, store, clocks, inventory, stream, missions, db)


@pytest.fixture
def h(tmp_path: Path) -> Harness:
    return make_harness(tmp_path)


def status(**kw: Any) -> nav.NavigationStatus:
    """A NavigationStatus with defaults for an idle robot."""
    s = nav.NavigationStatus(robot_id="HGI-TEST", timestamp=kw.pop("timestamp", 1), battery_soc=80)
    for key, value in kw.items():
        setattr(s, key, value)
    return s


def accept_clock(h: Harness, platform_ms: float | None = None) -> None:
    """Gives the core an accepted clock sample: platform time = wall time."""
    t0 = h.core.probe()
    h.clocks.tick(10)
    h.core.on_clock_sample(t0, float(h.clocks.wall) if platform_ms is None else platform_ms)


def command(
    cid: str, verb: str, issued_ms: float, ttl_ms: int = 10_000, **fields: Any
) -> commands_pb2.Command:
    """A v1 command issued at `issued_ms`, platform time."""
    cmd = commands_pb2.Command(command_id=cid, ttl_ms=ttl_ms, revision=fields.pop("revision", ""))
    ts = timestamp_pb2.Timestamp()
    ts.FromMilliseconds(int(issued_ms))
    cmd.issued_at.CopyFrom(ts)
    getattr(cmd, verb).SetInParent()
    for key, value in fields.items():
        if key == "mission":
            cmd.dispatch.robot_mission_name = value
        elif key == "run_id":
            cmd.dispatch.run_id = value
        elif key == "person":
            cmd.reset.confirmed_by_person_id = value
            cmd.reset.confirmed_at.FromMilliseconds(1)
    return cmd


def silent_logger() -> logging.Logger:
    return create_logger(io.StringIO())
