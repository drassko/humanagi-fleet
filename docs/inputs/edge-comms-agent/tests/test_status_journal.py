"""StatusJournal (on-disk status backlog) and the StatusBridge sender that drains it."""
import threading
from types import SimpleNamespace

import grpc
import pytest

from agent.status_journal import MAX_AGE_MS, StatusJournal
from conftest import make_config


class FakeClock:
    def __init__(self, wall=1_000_000.0, mono=500.0):
        self.wall = wall
        self.mono = mono

    def time(self):
        return self.wall

    def monotonic(self):
        return self.mono

    def advance(self, seconds):
        self.wall += seconds
        self.mono += seconds


def _journal(tmp_path, **kw):
    return StatusJournal(str(tmp_path / "j.db"), **kw)


# --- StatusJournal ----------------------------------------------------------

def test_fifo_order_and_remove(tmp_path):
    j = _journal(tmp_path, boot_id="b1")
    for p in (b"a", b"b", b"c"):
        j.append(p, boundary=False)
    seen = []
    while (e := j.peek()) is not None:
        seen.append(e.payload)
        j.remove(e.id)
    assert seen == [b"a", b"b", b"c"]
    assert j.size() == 0


def test_backlog_survives_reopen(tmp_path):
    j = _journal(tmp_path, boot_id="b1")
    j.append(b"run-start", boundary=True)
    j.close()
    j2 = _journal(tmp_path, boot_id="b1")
    assert j2.size() == 1
    assert j2.peek().payload == b"run-start"


def test_age_same_boot_uses_monotonic_and_ignores_wall_clock_steps(tmp_path):
    clock = FakeClock()
    j = _journal(tmp_path, boot_id="b1", clock=clock)
    j.append(b"x", boundary=True)
    clock.advance(3600)          # an hour out of range
    clock.wall -= 7200           # then NTP steps the wall clock back two hours
    assert j.age_ms(j.peek()) == 3600 * 1000


def test_age_across_reboot_uses_wall_clock(tmp_path):
    clock = FakeClock()
    j = _journal(tmp_path, boot_id="boot-before", clock=clock)
    j.append(b"x", boundary=True)
    j.close()
    clock.wall += 1800
    clock.mono = 12.0            # monotonic restarted with the reboot
    j2 = _journal(tmp_path, boot_id="boot-after", clock=clock)
    assert j2.age_ms(j2.peek()) == 1800 * 1000


def test_age_is_clamped(tmp_path):
    clock = FakeClock()
    j = _journal(tmp_path, boot_id="boot-before", clock=clock)
    j.append(b"x", boundary=True)
    j.close()
    clock.wall -= 100            # robot clock went backwards across the reboot
    j2 = _journal(tmp_path, boot_id="boot-after", clock=clock)
    assert j2.age_ms(j2.peek()) == 0
    clock.wall += 30 * 24 * 3600
    assert j2.age_ms(j2.peek()) == MAX_AGE_MS


def test_full_journal_drops_oldest_non_boundary_first(tmp_path):
    j = _journal(tmp_path, max_rows=3, boot_id="b1")
    j.append(b"start", boundary=True)
    j.append(b"battery-1", boundary=False)
    j.append(b"battery-2", boundary=False)
    j.append(b"end", boundary=True)          # 4 > 3: battery-1 goes
    payloads = []
    while (e := j.peek()) is not None:
        payloads.append(e.payload)
        j.remove(e.id)
    assert payloads == [b"start", b"battery-2", b"end"]


# --- StatusBridge sender ----------------------------------------------------

def _stubs():
    import navigation_service_pb2 as ns_pb2
    return ns_pb2


class FakeRpcError(grpc.RpcError):
    def code(self):
        return grpc.StatusCode.UNAVAILABLE

    def details(self):
        return "down"


def _run_sender(tmp_path, journal, stub, stop_event, on_link_up=None):
    from agent.status_bridge import StatusBridge

    ns_pb2 = _stubs()
    cfg = make_config(tmp_path)
    bridge = StatusBridge(nav_client=None, cfg=cfg, journal=journal, on_link_up=on_link_up)
    fake_grpc = SimpleNamespace(NavigationServiceStub=lambda _ch: stub)
    t = threading.Thread(target=bridge._sender_loop, args=(stop_event, ns_pb2, fake_grpc), daemon=True)
    t.start()
    t.join(timeout=10)
    assert not t.is_alive(), "sender did not stop"


def test_sender_replays_backlog_in_order_with_age_then_signals_link_up(tmp_path):
    ns_pb2 = _stubs()
    clock = FakeClock()
    journal = _journal(tmp_path, boot_id="b1", clock=clock)
    for run_id, state in (("run-a", 1), ("", 0), ("run-b", 1)):
        journal.append(ns_pb2.NavigationStatus(run_id=run_id, state=state).SerializeToString(), True)
    clock.advance(600)  # ten minutes before the robot is back in range

    stop = threading.Event()
    sent, link_ups = [], []

    class Stub:
        def UpdateStatus(self, ns, metadata=None, timeout=None):
            sent.append((ns.run_id, ns.age_ms))
            if len(sent) == 3:
                stop.set()

    _run_sender(tmp_path, journal, Stub(), stop, on_link_up=lambda: link_ups.append(1))

    assert sent == [("run-a", 600_000), ("", 600_000), ("run-b", 600_000)]
    assert journal.size() == 0
    assert link_ups == [1]  # once, on first contact — not per message


def test_sender_keeps_entry_until_accepted(tmp_path):
    ns_pb2 = _stubs()
    journal = _journal(tmp_path, boot_id="b1")
    journal.append(ns_pb2.NavigationStatus(run_id="run-a", state=1).SerializeToString(), True)

    stop = threading.Event()
    calls, link_ups = [], []

    class Stub:
        def UpdateStatus(self, ns, metadata=None, timeout=None):
            calls.append(ns.run_id)
            if len(calls) == 1:
                raise FakeRpcError()   # out of range
            stop.set()

    _run_sender(tmp_path, journal, Stub(), stop, on_link_up=lambda: link_ups.append(1))

    assert calls == ["run-a", "run-a"]  # retried, not lost
    assert journal.size() == 0
    assert link_ups == [1]


def test_battery_ticks_are_journaled_but_not_run_boundaries():
    from agent.status_bridge import _has_significant_change, _is_run_boundary

    ns_pb2 = _stubs()
    a = ns_pb2.NavigationStatus(state=1, run_id="r", battery_soc=80)
    b = ns_pb2.NavigationStatus(state=1, run_id="r", battery_soc=79)
    c = ns_pb2.NavigationStatus(state=0, run_id="", battery_soc=79)
    assert _has_significant_change(a, b) and not _is_run_boundary(a, b)
    assert _is_run_boundary(b, c)
    assert _is_run_boundary(None, a)


def test_full_bridge_journals_significant_changes_and_sends_them(tmp_path, monkeypatch):
    """Nav ticks in → only significant changes journaled → sent in order with age."""
    import agent.status_bridge as sb
    import robot_navigator_pb2 as nav_pb2
    from agent.status_bridge import StatusBridge

    ns_pb2 = _stubs()
    stop = threading.Event()
    sent = []

    class Stub:
        def UpdateStatus(self, ns, metadata=None, timeout=None):
            sent.append((ns.state, ns.run_id, ns.battery_soc))
            if len(sent) >= 3:
                stop.set()

    monkeypatch.setattr(sb, "_import_stubs",
                        lambda: (ns_pb2, SimpleNamespace(NavigationServiceStub=lambda _ch: Stub())))

    ticks = [
        nav_pb2.RobotStatus(top_state=2, mission_phase=3, run_id="run-a", battery_soc=80),
        nav_pb2.RobotStatus(top_state=2, mission_phase=3, run_id="run-a", battery_soc=80),  # pose-only tick
        nav_pb2.RobotStatus(top_state=2, mission_phase=3, run_id="run-a", battery_soc=79),
        nav_pb2.RobotStatus(top_state=1, run_id="", battery_soc=79),
    ]

    class Nav:
        def subscribe_status_stream(self, cb, stop_event):
            for t in ticks:
                cb(t)
            stop_event.wait(10)

    journal = _journal(tmp_path, boot_id="b1")
    bridge = StatusBridge(Nav(), make_config(tmp_path), journal=journal)
    t = threading.Thread(target=bridge.run, args=(stop,), daemon=True)
    t.start()
    t.join(timeout=15)
    assert not t.is_alive()
    # NAVIGATING=3, IDLE=0; the duplicate tick was coalesced away.
    assert sent[:3] == [(3, "run-a", 80), (3, "run-a", 79), (0, "", 79)]
