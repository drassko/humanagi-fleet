# Synthetic test data (CLAUDE.md §5.2).
"""The shim's v1 and translation modules, one by one (F-41, Technical Plan §11)."""

from __future__ import annotations

import ast
import io
import json
import math
from pathlib import Path

import pytest
from humanagi.robot.v1 import commands_pb2, events_pb2, state_pb2

from humanagi_shim import clock as clockmod
from humanagi_shim import gate, mapper
from humanagi_shim._gen import navigation_service_pb2 as nav
from humanagi_shim.config import ConfigError, load, parse_env_file
from humanagi_shim.events import AGENT_AGE_CLAMP_MS, EventBuffer, event_id
from humanagi_shim.health import DiskWatch
from humanagi_shim.inventory import INVENTORY_LIMIT, Inventory
from humanagi_shim.logs import EventLog, create_logger
from humanagi_shim.store import Store

from .conftest import ROBOT, command, status

SRC = Path(__file__).resolve().parents[2] / "src" / "humanagi_shim"
R = commands_pb2


# --- the clock (packages/proto/README.md, "Time") ------------------------------


def test_the_readmes_worked_example() -> None:
    now = [1_000.0]
    c = clockmod.ClockEstimator(lambda: now[0])
    assert c.probe() == 1_000
    now[0] = 1_200.0
    assert c.on_sample(1_000, 50_000)
    now[0] = 2_000.0
    # A stop request issued at 10,000 is 40,800 ms old: expired.
    assert c.age_ms(2_000, 10_000) == pytest.approx(40_800)


def test_no_estimate_is_clock_unknown_and_probing_speeds_up() -> None:
    now = [0.0]
    c = clockmod.ClockEstimator(lambda: now[0])
    assert c.age_ms(0, 0) is None
    for _ in range(clockmod.FAST_PROBE_TRIES):
        c.probe()
    assert c.next_probe_delay_ms() == clockmod.SLOW_PROBE_MS
    t0 = c.probe()
    now[0] = 100.0
    c.on_sample(t0, 1_000)
    assert c.next_probe_delay_ms() == clockmod.STEADY_PROBE_MS
    now[0] += clockmod.WINDOW_MS + 1
    assert c.age_ms(now[0], 0) is None
    assert c.next_probe_delay_ms() == clockmod.FAST_PROBE_MS


def test_a_sample_with_half_the_round_trip_over_10_s_is_refused() -> None:
    now = [0.0]
    c = clockmod.ClockEstimator(lambda: now[0])
    t0 = c.probe()
    now[0] = 20_000.0
    assert not c.on_sample(t0, 5)


# --- the gate (R1) -------------------------------------------------------------


def accepted_clock() -> clockmod.ClockEstimator:
    now = [0.0]
    c = clockmod.ClockEstimator(lambda: now[0])
    t0 = c.probe()
    c.on_sample(t0, 0)
    return c


IDLE = gate.GateState(idle=True, running=False, latched=False, run_id="", error_id=None)


def test_r1_order_invalid_before_unsupported_before_expiry(tmp_path: Path) -> None:
    inv = Inventory(tmp_path)
    c = accepted_clock()
    late_path = command("a", "dispatch", -60_000, mission="/abs/x.json", run_id="r")
    rej = gate.check(late_path, clock=c, received_at=0, state=IDLE, inventory=inv)
    assert rej is not None and rej.reason == R.REJECT_REASON_INVALID
    late_pause = command("b", "pause", -60_000)
    rej = gate.check(late_pause, clock=c, received_at=0, state=IDLE, inventory=inv)
    assert rej is not None and rej.reason == R.REJECT_REASON_UNSUPPORTED
    late_stop = command("c", "stop_request", -60_000)
    rej = gate.check(late_stop, clock=c, received_at=0, state=IDLE, inventory=inv)
    assert rej is not None and rej.reason == R.REJECT_REASON_EXPIRED


def test_r1_state_then_inventory_then_revision(tmp_path: Path) -> None:
    (tmp_path / "a.json").write_text("{}")
    inv = Inventory(tmp_path)
    inv.scan()
    c = accepted_clock()
    running = gate.GateState(idle=False, running=True, latched=False, run_id="run", error_id=None)
    d = command("d", "dispatch", 0, mission="a.json", run_id="r", revision="00")
    assert gate.check(d, clock=c, received_at=0, state=running, inventory=inv).reason == (  # type: ignore[union-attr]
        R.REJECT_REASON_NOT_ALLOWED_IN_STATE
    )
    unknown = command("e", "dispatch", 0, mission="b.json", run_id="r", revision="00")
    assert gate.check(unknown, clock=c, received_at=0, state=IDLE, inventory=inv).reason == (  # type: ignore[union-attr]
        R.REJECT_REASON_UNKNOWN_MISSION
    )
    assert gate.check(d, clock=c, received_at=0, state=IDLE, inventory=inv).reason == (  # type: ignore[union-attr]
        R.REJECT_REASON_REVISION_MISMATCH
    )
    good = command(
        "f", "dispatch", 0, mission="a.json", run_id="r", revision=inv.files[0].sha256_hex
    )
    assert gate.check(good, clock=c, received_at=0, state=IDLE, inventory=inv) is None


def test_an_edited_file_is_a_revision_mismatch_at_dispatch(tmp_path: Path) -> None:
    (tmp_path / "a.json").write_text("{}")
    inv = Inventory(tmp_path)
    inv.scan()
    seen = inv.files[0].sha256_hex
    (tmp_path / "a.json").write_text('{"edited": true}')
    d = command("g", "dispatch", 0, mission="a.json", run_id="r", revision=seen)
    rej = gate.check(d, clock=accepted_clock(), received_at=0, state=IDLE, inventory=inv)
    assert rej is not None and rej.reason == R.REJECT_REASON_REVISION_MISMATCH


def test_reset_needs_its_confirmation_and_the_current_error() -> None:
    latched = gate.GateState(idle=False, running=False, latched=True, run_id="", error_id="e1")
    unconfirmed = command("h", "reset", 0, revision="e1")
    rej = gate.check(
        unconfirmed,
        clock=accepted_clock(),
        received_at=0,
        state=latched,
        inventory=Inventory(Path("/nonexistent")),
    )
    assert rej is not None and rej.reason == R.REJECT_REASON_INVALID
    ok = command("i", "reset", 0, revision="e1", person="p")
    assert (
        gate.check(
            ok,
            clock=accepted_clock(),
            received_at=0,
            state=latched,
            inventory=Inventory(Path("/nonexistent")),
        )
        is None
    )


# --- the inventory -------------------------------------------------------------


def test_the_inventory_lists_200_by_name_without_index_json(tmp_path: Path) -> None:
    for i in range(INVENTORY_LIMIT + 1):
        (tmp_path / f"m{INVENTORY_LIMIT - i:03d}.json").write_text("{}")
    (tmp_path / "index.json").write_text("{}")
    (tmp_path / "notes.txt").write_text("x")
    inv = Inventory(tmp_path)
    assert inv.scan() is True
    names = [f.name for f in inv.files]
    assert len(names) == INVENTORY_LIMIT and inv.truncated
    assert names[0] == "m000.json" and names[-1] == "m199.json"
    assert inv.scan() is False


# --- the mapper ----------------------------------------------------------------


def test_activity_mapping() -> None:
    S = nav.State
    assert mapper.activity(status(state=S.IDLE)) == state_pb2.ACTIVITY_IDLE
    assert mapper.activity(status(state=S.IDLE, is_charging=True)) == state_pb2.ACTIVITY_CHARGING
    for s in (S.PREPARING, S.RELOCALIZING, S.NAVIGATING, S.FINISHING):
        assert mapper.activity(status(state=s)) == state_pb2.ACTIVITY_NAVIGATING
    assert mapper.activity(status(state=S.MEASURING)) == state_pb2.ACTIVITY_INSPECTING
    assert mapper.activity(status(state=S.ERROR)) == state_pb2.ACTIVITY_ERROR
    assert mapper.activity(status(state=S.EMERGENCY_STOP)) == state_pb2.ACTIVITY_ERROR


def test_yaw_from_the_quaternion() -> None:
    half = math.pi / 4
    assert mapper.yaw(0, 0, math.sin(half), math.cos(half)) == pytest.approx(math.pi / 2)
    assert mapper.yaw(0, 0, 0, 1) == pytest.approx(0.0)


def test_the_snapshot_reports_what_the_agent_does_not_carry_as_empty() -> None:
    ns = status(state=nav.State.EMERGENCY_STOP, error_message="x" * 600, battery_current_ma=-500)
    snap = mapper.snapshot(ns, run_id="", mission=None, mission_result=0, error_id="e1")
    assert snap.error.reason == state_pb2.ERROR_REASON_STOP_REQUEST
    assert len(snap.error.message.encode()) == 512
    assert not snap.paused and not snap.manual_run and not snap.maintenance_active
    assert snap.progress.graph_id == "" and snap.pose.HasField("unknown")
    assert list(snap.allowed_commands) == mapper.allowed_verbs(ns)


def test_the_snapshot_reports_the_nav_stack_step_counts_as_steps() -> None:
    """F-18b: mission_completed_nodes counts mission steps, so it goes in the step fields."""
    ns = status(state=nav.State.NAVIGATING, mission_completed_nodes=12, mission_total_nodes=60)
    snap = mapper.snapshot(ns, run_id="r", mission=None, mission_result=0, error_id="")
    assert snap.progress.reached_waypoints == 0 and snap.progress.total_waypoints == 0
    assert snap.progress.HasField("completed_steps") and snap.progress.completed_steps == 12
    assert snap.progress.total_steps == 60


def test_the_snapshot_reports_the_reason_the_core_decided() -> None:
    ns = status(state=nav.State.EMERGENCY_STOP)
    snap = mapper.snapshot(
        ns,
        run_id="",
        mission=None,
        mission_result=0,
        error_id="e1",
        error_reason=state_pb2.ERROR_REASON_OTHER,
    )
    assert snap.error.reason == state_pb2.ERROR_REASON_OTHER


# --- events --------------------------------------------------------------------


def test_event_ids_are_stable_for_a_repeat_and_distinct_otherwise() -> None:
    a = event_id(ROBOT, 5, 1000)
    assert a == event_id(ROBOT, 5, 1000)
    assert a != event_id(ROBOT, 5, 1001)
    assert event_id(ROBOT, 6, 1000, "e1") != event_id(ROBOT, 6, 1000, "e2")


def test_an_event_from_before_the_boot_is_sent_with_age_0(tmp_path: Path) -> None:
    store = Store(tmp_path / "s.db", "boot", mono=lambda: 100_000, wall=lambda: 10**12)
    buf = EventBuffer(store, lambda: 100_000, lambda: 50_000)
    old = events_pb2.Event(event_id="x1", type=events_pb2.EVENT_TYPE_MISSION_STARTED)
    recent = events_pb2.Event(event_id="x2", type=events_pb2.EVENT_TYPE_MISSION_FINISHED)
    assert buf.add(old, 60_000)  # older than the uptime
    assert buf.add(recent, 2_000)
    assert not buf.add(recent, 2_000)
    clamped = events_pb2.Event(event_id="x3", type=events_pb2.EVENT_TYPE_ERROR_RAISED)
    buf.add(clamped, AGENT_AGE_CLAMP_MS)
    out = {eid: e for eid, e in buf.pending()}
    assert out["x1"].from_previous_boot and out["x1"].age_ms == 0
    assert not out["x2"].from_previous_boot and out["x2"].age_ms == 2_000
    assert out["x3"].from_previous_boot


# --- configuration -------------------------------------------------------------


def test_configuration(tmp_path: Path) -> None:
    env = {
        "HUMANAGI_SHIM_CONFIG": str(tmp_path / "none.env"),
        "ROBOT_LINK_ADDR": "robot-link:7443",
        "ROBOT_MODEL_CODE": "A2-W",
        "ROBOT_CERT_DIR": str(tmp_path),
    }
    cfg = load(env)
    assert cfg.robot_link_server_name == "robot-link" and cfg.loopback_addr == "127.0.0.1:50060"
    with pytest.raises(ConfigError, match="127.0.0.1"):
        load({**env, "LOOPBACK_ADDR": "0.0.0.0:50060"})
    with pytest.raises(ConfigError, match="ROBOT_MODEL_CODE"):
        load({**env, "ROBOT_MODEL_CODE": "X"})
    prod = {k: v for k, v in env.items() if k != "ROBOT_CERT_DIR"}
    with pytest.raises(ConfigError, match="tests only"):
        load({**prod, "HUMANAGI_SHIM_BOOT_ID": "b"})
    assert parse_env_file("# c\nA=1\nB='two'\n") == {"A": "1", "B": "two"}


# --- free space ----------------------------------------------------------------


def test_disk_low_is_logged_once_an_hour(tmp_path: Path) -> None:
    (tmp_path / "pending").mkdir()
    (tmp_path / "pending" / "c.bin").write_bytes(b"x" * 10)
    warnings: list[tuple[int, int]] = []
    now = [0.0]
    watch = DiskWatch(
        tmp_path, 1_000, lambda f, p: warnings.append((f, p)), lambda: now[0], free=lambda _p: 500
    )
    assert watch.check() and watch.check()
    now[0] = 3_600.0
    watch.check()
    assert warnings == [(500, 10), (500, 10)]


# --- logs ----------------------------------------------------------------------


def test_logs_carry_only_catalogue_fields_and_never_a_secret() -> None:
    stream = io.StringIO()
    log = EventLog(create_logger(stream), ROBOT)
    log.event("command.answered", command_id="c1", secret="s3cr3t-value", state="ACCEPTED")
    log.event("link.dropped", reason="x", api_key="k-123")
    out = stream.getvalue()
    assert "s3cr3t-value" not in out and "k-123" not in out
    line = json.loads(out.splitlines()[0])
    assert line["event"] == "command.answered" and line["robot_id"] == ROBOT
    with pytest.raises(ValueError):
        log.event("not.in.catalogue")


# --- the v1 modules know nothing of navigation.v1 ------------------------------


@pytest.mark.parametrize(
    "module", ["clock", "store", "inventory", "link", "events", "gate", "health", "identity"]
)
def test_v1_modules_import_no_navigation_v1_types(module: str) -> None:
    tree = ast.parse((SRC / f"{module}.py").read_text())
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            imported.add(node.module or "")
            imported.update(a.name for a in node.names)
        elif isinstance(node, ast.Import):
            imported.update(a.name for a in node.names)
    assert not any("_gen" in name or "navigation_service" in name for name in imported)
