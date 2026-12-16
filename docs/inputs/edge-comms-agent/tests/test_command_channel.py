import threading
import time
from concurrent import futures
from types import SimpleNamespace

import grpc
import pytest

import mission_sync_pb2 as sync_pb2
import navigation_service_pb2 as ns
import navigation_service_pb2_grpc as ns_grpc

from agent import command_channel as cc
from conftest import make_config


class FakeExecutor:
    def __init__(self, fail_with=None):
        self.calls = []
        self.fail_with = fail_with

    def _do(self, *call, **resp):
        self.calls.append(call)
        if self.fail_with:
            raise self.fail_with
        return SimpleNamespace(success=True, error_message="", **resp)

    def start_mission(self, f):
        return self._do("start", f, run_id="run-1")

    def cancel_mission(self):
        return self._do("cancel")

    def emergency_stop(self, reason):
        self.calls.append(("estop", reason))
        return SimpleNamespace(success=True, previous_state=2)  # no error_message field

    def clear_error(self, ack):
        self.calls.append(("clear", ack))
        return SimpleNamespace(success=False, error_message="not in error")


class NavRpcError(grpc.RpcError):
    def code(self):
        return grpc.StatusCode.UNAVAILABLE

    def details(self):
        return "nav down"


def handler(tmp_path, executor):
    return cc.CommandHandler(executor, make_config(tmp_path), ns, sync_pb2)


def run(h, cmd):
    out = []
    h.handle(cmd, out.append)
    return out


def test_start_mission_answers_with_run_id(tmp_path):
    ex = FakeExecutor()
    [msg] = run(handler(tmp_path, ex), ns.PlatformCommand(
        request_id="r1", start_mission=ns.StartMissionCmd(mission_file="lab.json")))
    assert ex.calls == [("start", "lab.json")]
    assert msg.command_result.request_id == "r1"
    assert msg.command_result.success
    assert msg.command_result.run_id == "run-1"


def test_estop_without_error_message_field_is_success(tmp_path):
    ex = FakeExecutor()
    [msg] = run(handler(tmp_path, ex), ns.PlatformCommand(
        request_id="r2", emergency_stop=ns.EmergencyStopCmd(reason="operator")))
    assert ex.calls == [("estop", "operator")]
    assert msg.command_result.success


def test_refusal_is_passed_through(tmp_path):
    [msg] = run(handler(tmp_path, FakeExecutor()), ns.PlatformCommand(
        request_id="r3", clear_error=ns.ClearErrorCmd(safety_acknowledged=True)))
    assert not msg.command_result.success
    assert msg.command_result.error_message == "not in error"


def test_nav_error_becomes_a_failed_result_not_silence(tmp_path):
    [msg] = run(handler(tmp_path, FakeExecutor(fail_with=NavRpcError())), ns.PlatformCommand(
        request_id="r4", cancel_mission=ns.CancelMissionCmd()))
    assert not msg.command_result.success
    assert "UNAVAILABLE" in msg.command_result.error_message


def test_sync_streams_missions_then_poses_then_done(tmp_path):
    (tmp_path / "missions").mkdir()
    (tmp_path / "poses").mkdir()
    (tmp_path / "missions" / "lab.json").write_text("{}")
    (tmp_path / "missions" / "index.json").write_text("[]")
    (tmp_path / "poses" / "lab.json").write_text('{"graph": []}')
    msgs = run(handler(tmp_path, FakeExecutor()), ns.PlatformCommand(
        request_id="s1", sync_missions=ns.SyncMissionsCmd()))
    files = [(m.sync_file.file.kind, m.sync_file.file.name) for m in msgs[:-1]]
    assert files == [(sync_pb2.MISSION, "lab.json"), (sync_pb2.POSE_GRAPH, "lab.json")]
    assert all(m.sync_file.request_id == "s1" for m in msgs[:-1])
    assert msgs[-1].sync_done.file_count == 2
    assert msgs[-1].sync_done.error_message == ""


def test_sync_failure_reports_error(tmp_path, monkeypatch):
    def boom(*_):
        raise RuntimeError("disk gone")
        yield  # pragma: no cover
    monkeypatch.setattr(cc, "iter_sync_files", boom)
    [done] = run(handler(tmp_path, FakeExecutor()), ns.PlatformCommand(
        request_id="s2", sync_missions=ns.SyncMissionsCmd()))
    assert done.sync_done.error_message == "disk gone"


def test_backoff_caps_at_30s():
    d = 1.0
    seen = []
    for _ in range(8):
        seen.append(d)
        d = cc.next_backoff(d)
    assert seen[:6] == [1, 2, 4, 8, 16, 30]
    assert all(0.1 <= cc.jittered(30) <= 45 for _ in range(100))


# ---------------------------------------------------------------------------
# In-process gateway: real gRPC stream, hello → command → answer → reconnect.
# ---------------------------------------------------------------------------

class FakeGateway(ns_grpc.NavigationServiceServicer):
    def __init__(self):
        self.hellos = []
        self.answers = []
        self.metadata = []
        self.sessions = 0
        self.drop_first = threading.Event()

    def CommandChannel(self, request_iterator, context):
        self.sessions += 1
        self.metadata.append(dict(context.invocation_metadata()))
        hello = next(request_iterator)
        self.hellos.append(hello.hello)
        context.send_initial_metadata(())
        if self.sessions == 1:
            # First session: drop right away to force a reconnect.
            return
        yield ns.PlatformCommand(request_id="r1", start_mission=ns.StartMissionCmd(mission_file="lab.json"))
        for msg in request_iterator:
            self.answers.append(msg)
            break
        while context.is_active():
            time.sleep(0.05)


@pytest.fixture
def gateway():
    gw = FakeGateway()
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=8))
    ns_grpc.add_NavigationServiceServicer_to_server(gw, server)
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    yield gw, port
    server.stop(0)


def test_round_trip_and_reconnect(tmp_path, gateway, monkeypatch):
    gw, port = gateway
    monkeypatch.setattr(cc, "_INITIAL_BACKOFF_S", 0.1)
    cfg = make_config(tmp_path, api_gateway_addr=f"127.0.0.1:{port}")
    ex = FakeExecutor()
    chan = cc.CommandChannel(ex, cfg, channel_factory=lambda: grpc.insecure_channel(cfg.api_gateway_addr, options=cc.CHANNEL_OPTIONS))
    stop = threading.Event()
    t = threading.Thread(target=chan.run, args=(stop,), daemon=True)
    t.start()

    deadline = time.time() + 10
    while not gw.answers and time.time() < deadline:
        time.sleep(0.05)
    stop.set()
    t.join(timeout=5)

    assert not t.is_alive()
    assert gw.sessions >= 2
    assert [h.robot_id for h in gw.hellos][:2] == ["TEST-ROBOT", "TEST-ROBOT"]
    assert gw.metadata[0]["x-api-key"] == "gw-key"
    assert gw.metadata[0]["x-robot-id"] == "TEST-ROBOT"
    assert gw.metadata[0]["x-robot-secret"] == "s" * 64
    assert ex.calls == [("start", "lab.json")]
    assert gw.answers[0].command_result.request_id == "r1"
    assert gw.answers[0].command_result.run_id == "run-1"


# ---------------------------------------------------------------------------
# Never execute late (CommandClock + refuse_if_late)
# ---------------------------------------------------------------------------

class FakeTime:
    def __init__(self, t=1_000.0):
        self.t = t

    def __call__(self):
        return self.t


def test_clock_ignores_clock_offset_and_measures_only_extra_delay():
    now = FakeTime()
    clock = cc.CommandClock(now_ms=now)
    server = 5_000_000.0  # gateway wall clock, wildly different from our monotonic clock
    clock.observe(int(server))              # a tick, ~0 delay
    now.t += 3_000; server += 3_000
    clock.observe(int(server - 50))         # a command issued 50 ms ago (normal transit)
    assert clock.lateness_ms(int(server - 50)) == pytest.approx(50, abs=1)


def test_clock_flags_bytes_that_arrive_after_a_link_drop():
    now = FakeTime()
    clock = cc.CommandClock(now_ms=now)
    server = 2_000_000.0
    clock.observe(int(server))              # healthy tick
    issued = server + 1_000                 # command sent 1 s later...
    now.t += 1_000 + 25_000                 # ...but only arrives 25 s after that
    clock.observe(int(issued))              # the stale sample must not move the estimate
    assert clock.lateness_ms(int(issued)) == pytest.approx(25_000, rel=0.01)


def test_clock_drift_allowance_only_ever_relaxes_the_guard():
    now = FakeTime()
    clock = cc.CommandClock(now_ms=now)
    clock.observe(10_000)
    now.t += 3_600_000                      # one hour, no samples
    # Same transit as the baseline: lateness stays ~0 (drift allowance ≤ 0.36 s).
    assert clock.lateness_ms(10_000 + 3_600_000) == 0


def test_no_timestamp_cannot_be_judged():
    assert cc.CommandClock().lateness_ms(0) is None


def _cmd(**kw):
    return ns.PlatformCommand(request_id="r", ttl_ms=8_000, issued_at_ms=1, **kw)


def test_late_command_is_refused_not_executed(tmp_path):
    ex = FakeExecutor()
    h = handler(tmp_path, ex)
    out = []
    cmd = _cmd(start_mission=ns.StartMissionCmd(mission_file="lab.json"))
    assert h.refuse_if_late(cmd, 25_000, out.append) is True
    assert ex.calls == []
    assert not out[0].command_result.success
    assert "expired" in out[0].command_result.error_message


def test_on_time_command_and_late_estop_are_executed(tmp_path):
    h = handler(tmp_path, FakeExecutor())
    out = []
    assert h.refuse_if_late(_cmd(cancel_mission=ns.CancelMissionCmd()), 500, out.append) is False
    assert h.refuse_if_late(_cmd(emergency_stop=ns.EmergencyStopCmd()), 99_000, out.append) is False
    assert h.refuse_if_late(ns.PlatformCommand(request_id="s", ttl_ms=0, sync_missions=ns.SyncMissionsCmd()),
                            99_000, out.append) is False
    assert out == []
