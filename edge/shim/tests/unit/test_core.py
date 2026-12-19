# Synthetic test data (CLAUDE.md §5.2).
"""The Core: commands, statuses, events and their order (F-41, Technical Plan §5–§8)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from humanagi.robot.v1 import commands_pb2, common_pb2, events_pb2, state_pb2

from humanagi_shim._gen import navigation_service_pb2 as nav

from .conftest import RUN, Harness, accept_clock, command, make_harness, status

R = commands_pb2
E = events_pb2
S = nav.State


def online(h: Harness) -> None:
    h.core.on_agent(True, "agent-1.0")
    h.core.on_status(status(state=S.IDLE, timestamp=1))
    h.core.on_link(True)
    h.core.opening()
    h.core.link_ready()
    accept_clock(h)
    h.drain()


def kinds(items: list[tuple[str, Any]]) -> list[str]:
    out = []
    for kind, payload in items:
        if kind == "event":
            out.append(f"event:{E.EventType.Name(payload[1].type)}")
        elif kind == "ack":
            out.append(f"ack:{R.AckState.Name(payload.state)}")
        else:
            out.append(kind)
    return out


def acks(items: list[tuple[str, Any]]) -> list[commands_pb2.CommandAck]:
    return [p for k, p in items if k == "ack"]


def mission_hash(h: Harness) -> str:
    listed = h.inventory.listed("inspection-a.json")
    assert listed is not None
    return listed.sha256_hex


def dispatch(h: Harness, cid: str = "c1") -> commands_pb2.Command:
    cmd = command(
        cid,
        "dispatch",
        float(h.clocks.wall),
        ttl_ms=30_000,
        mission="inspection-a.json",
        run_id=RUN,
        revision=mission_hash(h),
    )
    h.core.on_command(cmd, h.clocks.mono)
    return cmd


def test_a_dispatched_mission_runs_to_the_end_in_order(h: Harness) -> None:
    online(h)
    dispatch(h)
    to_agent = h.core.take_for_agent(0)
    assert to_agent[0].request_id == "c1"
    assert to_agent[0].start_mission.mission_file.endswith("missions/inspection-a.json")
    assert to_agent[0].ttl_ms > 0
    h.core.on_command_result(nav.CommandResult(request_id="c1", success=True, run_id="nav-1"))
    first = h.drain()
    assert [a.state for a in acks(first)] == [R.ACK_STATE_ACCEPTED]
    assert acks(first)[0].run_id == RUN

    h.core.on_status(status(state=S.NAVIGATING, run_id="nav-1", mission_total_nodes=3, timestamp=2))
    h.core.on_status(
        status(
            state=S.NAVIGATING,
            run_id="nav-1",
            mission_completed_nodes=1,
            current_node=1,
            mission_total_nodes=3,
            timestamp=3,
        )
    )
    started = h.drain()
    events = [p[1] for k, p in started if k == "event"]
    assert [e.type for e in events] == [E.EVENT_TYPE_MISSION_STARTED, E.EVENT_TYPE_WAYPOINT_REACHED]
    assert all(e.run_id == RUN for e in events)
    assert events[1].node_id == 1

    # The nav stack clears run_id as it sets the result (navigation_service.proto).
    h.core.on_status(status(state=S.IDLE, mission_result=nav.MISSION_RESULT_DONE, timestamp=4))
    end = h.drain()
    assert kinds(end)[:3] == [
        "event:EVENT_TYPE_MISSION_FINISHED",
        "ack:ACK_STATE_COMPLETED",
        "state",
    ]
    done = acks(end)[0]
    assert done.run_id == RUN and done.mission_result == common_pb2.MISSION_RESULT_DONE
    state = next(p for k, p in end if k == "state")
    assert state.activity == state_pb2.ACTIVITY_IDLE
    assert state.mission_result == common_pb2.MISSION_RESULT_DONE
    # Idle with a result: the state names the run the result belongs to.
    assert state.run_id == RUN and state.mission.robot_mission.name == "inspection-a.json"


def test_a_run_seen_before_its_command_result_is_answered_accepted_first(h: Harness) -> None:
    # The agent's status stream and its CommandResult race: the status that
    # shows the new run can arrive first. ACCEPTED still precedes MISSION_STARTED,
    # and the late CommandResult sends nothing more.
    online(h)
    dispatch(h)
    h.core.take_for_agent(0)
    h.core.on_status(status(state=S.NAVIGATING, run_id="nav-1", mission_total_nodes=3, timestamp=2))
    early = h.drain()
    assert kinds(early)[:2] == ["ack:ACK_STATE_ACCEPTED", "event:EVENT_TYPE_MISSION_STARTED"]
    assert acks(early)[0].run_id == RUN
    started = next(p[1] for k, p in early if k == "event")
    assert started.run_id == RUN

    h.core.on_command_result(nav.CommandResult(request_id="c1", success=True, run_id="nav-1"))
    assert acks(h.drain()) == []

    h.core.on_status(status(state=S.IDLE, mission_result=nav.MISSION_RESULT_DONE, timestamp=3))
    done = acks(h.drain())
    assert [a.state for a in done] == [R.ACK_STATE_COMPLETED]
    assert done[0].run_id == RUN


def test_a_result_held_over_from_an_earlier_run_is_not_reported_again(h: Harness) -> None:
    online(h)
    h.core.on_status(status(state=S.IDLE, mission_result=nav.MISSION_RESULT_DONE, timestamp=5))
    h.core.on_status(status(state=S.IDLE, mission_result=nav.MISSION_RESULT_DONE, timestamp=6))
    finished = [p for k, p in h.drain() if k == "event"]
    assert [e[1].type for e in finished] == [E.EVENT_TYPE_MISSION_FINISHED]


def test_a_repeated_command_gets_the_stored_answer_and_is_not_run_again(h: Harness) -> None:
    online(h)
    cmd = dispatch(h)
    h.core.take_for_agent(0)
    h.core.on_command_result(nav.CommandResult(request_id="c1", success=True, run_id="nav-1"))
    h.drain()
    h.core.on_command(cmd, h.clocks.mono)
    again = h.drain()
    assert [a.state for a in acks(again)] == [R.ACK_STATE_ACCEPTED]
    assert h.core.take_for_agent(0) == []


def test_the_answer_is_remembered_across_a_restart(tmp_path: Path) -> None:
    first = make_harness(tmp_path)
    online(first)
    cmd = dispatch(first)
    first.core.take_for_agent(0)
    first.core.on_command_result(nav.CommandResult(request_id="c1", success=True, run_id="nav-1"))
    first.store.close()
    second = make_harness(tmp_path, boot_id="boot-1", clocks=first.clocks)
    online(second)
    second.core.on_command(cmd, second.clocks.mono)
    assert [a.state for a in acks(second.drain())] == [R.ACK_STATE_ACCEPTED]


def test_stop_then_reset_follow_the_latch_with_event_ack_state(h: Harness) -> None:
    online(h)
    stop = command("s1", "stop_request", float(h.clocks.wall))
    stop.stop_request.reason = "Operator request"
    h.core.on_command(stop, h.clocks.mono)
    sent = h.core.take_for_agent(0)
    assert sent[0].HasField("emergency_stop")
    h.core.on_command_result(nav.CommandResult(request_id="s1", success=True))
    h.core.on_status(status(state=S.EMERGENCY_STOP, error_message="stopped", timestamp=7))
    latched = h.drain()
    assert kinds(latched) == [
        "ack:ACK_STATE_ACCEPTED",
        "state",
        "event:EVENT_TYPE_ERROR_RAISED",
        "ack:ACK_STATE_COMPLETED",
        "state",
        "pose",
    ]
    snap = [p for k, p in latched if k == "state"][-1]
    assert snap.error.reason == state_pb2.ERROR_REASON_STOP_REQUEST and snap.error.reset_required
    error_id = snap.error.error_id

    wrong = command("r0", "reset", float(h.clocks.wall), revision="other", person="p")
    h.core.on_command(wrong, h.clocks.mono)
    assert acks(h.drain())[0].reject_reason == R.REJECT_REASON_REVISION_MISMATCH

    reset = command("r1", "reset", float(h.clocks.wall), revision=error_id, person="p")
    h.core.on_command(reset, h.clocks.mono)
    to_agent = h.core.take_for_agent(0)
    assert to_agent[0].clear_error.safety_acknowledged is True
    h.core.on_command_result(nav.CommandResult(request_id="r1", success=True))
    h.core.on_status(status(state=S.IDLE, timestamp=8))
    cleared = h.drain()
    assert "event:EVENT_TYPE_ERROR_CLEARED" in kinds(cleared)
    assert kinds(cleared).index("event:EVENT_TYPE_ERROR_CLEARED") < kinds(cleared).index(
        "ack:ACK_STATE_COMPLETED"
    )


def test_a_restart_while_latched_clears_the_old_error_and_raises_a_new_one(tmp_path: Path) -> None:
    first = make_harness(tmp_path)
    online(first)
    first.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=9))
    old = [p for k, p in first.drain() if k == "state"][-1].error.error_id
    first.store.close()
    second = make_harness(tmp_path, boot_id="boot-2", clocks=first.clocks)
    second.core.on_agent(True)
    second.core.on_link(True)
    second.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=10))
    items = second.drain()
    # The first ERROR_RAISED, sent within 30 s of the restart, is offered again (R9);
    # then the old error is cleared and a new one raised.
    order = kinds(items)
    cleared = order.index("event:EVENT_TYPE_ERROR_CLEARED")
    assert order[cleared + 1] == "event:EVENT_TYPE_ERROR_RAISED"
    new = [p for k, p in items if k == "state"][-1].error.error_id
    assert new and new != old
    accept_clock(second)
    stale = command("r2", "reset", float(second.clocks.wall), revision=old, person="p")
    second.core.on_command(stale, second.clocks.mono)
    assert acks(second.drain())[0].reject_reason == R.REJECT_REASON_REVISION_MISMATCH


def latest_error(h: Harness) -> state_pb2.ErrorInfo:
    snap: state_pb2.StateSnapshot = [p for k, p in h.drain() if k == "state"][-1]
    return snap.error


def send_stop(h: Harness, cid: str = "s1") -> None:
    stop = command(cid, "stop_request", float(h.clocks.wall))
    h.core.on_command(stop, h.clocks.mono)
    assert h.core.take_for_agent(0)[0].HasField("emergency_stop")
    h.core.on_command_result(nav.CommandResult(request_id=cid, success=True))


# F-10 (Technical Plan §12): the reason of an EMERGENCY_STOP latch is decided once.


def test_a_stop_latch_reads_as_a_stop_request_after_a_stop_hand_off_within_30_s(
    h: Harness,
) -> None:
    online(h)
    send_stop(h)
    h.clocks.tick(29_000)
    h.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=30))
    assert latest_error(h).reason == state_pb2.ERROR_REASON_STOP_REQUEST


def test_a_stop_latch_reads_as_other_without_a_recent_stop_hand_off(h: Harness) -> None:
    online(h)
    send_stop(h)
    h.clocks.tick(31_000)
    h.core.on_status(status(state=S.EMERGENCY_STOP, error_message="e-stop", timestamp=31))
    error = latest_error(h)
    assert error.reason == state_pb2.ERROR_REASON_OTHER and error.message == "e-stop"


def test_the_stop_reason_stays_a_stop_request_more_than_30_s_after_the_latch(h: Harness) -> None:
    online(h)
    send_stop(h)
    h.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=32))
    first = latest_error(h)
    h.clocks.tick(120_000)
    h.core.on_status(status(state=S.EMERGENCY_STOP, battery_soc=70, timestamp=33))
    later = latest_error(h)
    assert later.error_id == first.error_id
    assert later.reason == state_pb2.ERROR_REASON_STOP_REQUEST


def test_the_stop_reason_is_carried_across_a_shim_restart(tmp_path: Path) -> None:
    first = make_harness(tmp_path)
    online(first)
    send_stop(first)
    first.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=34))
    old = latest_error(first)
    assert old.reason == state_pb2.ERROR_REASON_STOP_REQUEST
    first.store.close()
    first.clocks.tick(300_000)
    second = make_harness(tmp_path, boot_id="boot-2", clocks=first.clocks)
    second.core.on_agent(True)
    second.core.on_link(True)
    second.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=35))
    new = latest_error(second)
    assert new.error_id and new.error_id != old.error_id
    assert new.reason == state_pb2.ERROR_REASON_STOP_REQUEST


def test_the_stop_reason_is_carried_across_an_agent_reconnect(h: Harness) -> None:
    online(h)
    send_stop(h)
    h.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=36))
    first = latest_error(h)
    h.clocks.tick(300_000)
    h.core.on_agent(False)
    h.core.on_agent(True)
    h.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=37))
    snap = h.core.opening()[0]
    assert snap.error.error_id != first.error_id
    assert snap.error.reason == state_pb2.ERROR_REASON_STOP_REQUEST


def test_an_other_latch_stays_other_across_an_agent_reconnect_after_a_later_stop(
    h: Harness,
) -> None:
    online(h)
    h.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=38))
    assert latest_error(h).reason == state_pb2.ERROR_REASON_OTHER
    send_stop(h)
    h.core.on_agent(False)
    h.core.on_agent(True)
    h.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=39))
    assert h.core.opening()[0].error.reason == state_pb2.ERROR_REASON_OTHER


def test_the_agent_dropping_is_a_gap_but_a_link_drop_is_not(h: Harness) -> None:
    online(h)
    h.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=11))
    first = [p for k, p in h.drain() if k == "state"][-1].error.error_id
    h.core.on_link(False)
    h.core.on_link(True)
    h.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=12))
    after_link = h.core.opening()[0].error.error_id
    assert after_link == first
    h.core.on_agent(False)
    h.core.on_agent(True)
    h.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=13))
    assert h.core.opening()[0].error.error_id != first


def test_a_pending_command_is_answered_robot_error_when_the_agent_drops(h: Harness) -> None:
    online(h)
    dispatch(h)
    h.core.take_for_agent(0)
    h.core.on_agent(False)
    answer = acks(h.drain())[0]
    assert answer.reject_reason == R.REJECT_REASON_ROBOT_ERROR
    assert answer.detail == "agent disconnected; effect unknown"
    # The run still appears: it is attributed to the dispatch, which completes.
    h.core.on_agent(True)
    h.core.on_status(status(state=S.NAVIGATING, run_id="nav-9", timestamp=14))
    h.core.on_status(status(state=S.IDLE, mission_result=nav.MISSION_RESULT_DONE, timestamp=15))
    completed = [a for a in acks(h.drain()) if a.state == R.ACK_STATE_COMPLETED]
    assert completed and completed[0].command_id == "c1" and completed[0].run_id == RUN


def test_one_command_at_a_time_but_a_stop_request_bypasses_the_slot(h: Harness) -> None:
    online(h)
    dispatch(h)
    end = command("e1", "end_mission", float(h.clocks.wall), revision="")
    h.core.on_command(end, h.clocks.mono)
    stop = command("s2", "stop_request", float(h.clocks.wall))
    h.core.on_command(stop, h.clocks.mono)
    sent = h.core.take_for_agent(0)
    assert [c.request_id for c in sent] == ["c1", "s2"]


def test_the_agents_own_lateness_refusal_is_expired(h: Harness) -> None:
    online(h)
    dispatch(h)
    h.core.take_for_agent(0)
    h.core.on_command_result(
        nav.CommandResult(request_id="c1", success=False, error_message="expired: arrived 12s late")
    )
    assert acks(h.drain())[0].reject_reason == R.REJECT_REASON_EXPIRED


def test_a_command_that_expires_while_queued_is_rejected_not_run(h: Harness) -> None:
    online(h)
    dispatch(h, "c1")  # holds the slot until its CommandResult
    queued = command(
        "c2",
        "dispatch",
        float(h.clocks.wall),
        ttl_ms=1_000,
        mission="inspection-a.json",
        run_id=RUN,
        revision=mission_hash(h),
    )
    h.core.on_command(queued, h.clocks.mono)
    assert [c.request_id for c in h.core.take_for_agent(0)] == ["c1"]
    h.clocks.tick(5_000)
    h.core.on_command_result(nav.CommandResult(request_id="c1", success=True, run_id="nav-1"))
    answers = {a.command_id: a for a in acks(h.drain())}
    assert answers["c2"].reject_reason == R.REJECT_REASON_EXPIRED
    assert h.core.take_for_agent(0) == []


def test_unsupported_and_invalid_commands(h: Harness) -> None:
    online(h)
    pause = command("p1", "pause", float(h.clocks.wall))
    h.core.on_command(pause, h.clocks.mono)
    bad = command(
        "d2", "dispatch", float(h.clocks.wall), mission="../x.json", run_id=RUN, revision="x"
    )
    h.core.on_command(bad, h.clocks.mono)
    reasons = [a.reject_reason for a in acks(h.drain())]
    assert reasons == [R.REJECT_REASON_UNSUPPORTED, R.REJECT_REASON_INVALID]


def test_a_command_with_the_agent_away_is_robot_error(h: Harness) -> None:
    online(h)
    h.core.on_agent(False)
    stop = command("s3", "stop_request", float(h.clocks.wall))
    h.core.on_command(stop, h.clocks.mono)
    answer = acks(h.drain())[0]
    assert answer.reject_reason == R.REJECT_REASON_ROBOT_ERROR
    assert answer.detail == "agent not connected"


def test_a_replayed_status_makes_events_but_never_current_state(h: Harness) -> None:
    online(h)
    h.core.on_status(status(state=S.NAVIGATING, run_id="nav-2", timestamp=20, age_ms=60_000))
    events = [p[1] for k, p in h.drain() if k == "event"]
    assert [e.type for e in events] == [E.EVENT_TYPE_MISSION_STARTED]
    assert h.core.opening()[0].activity == state_pb2.ACTIVITY_IDLE


def test_events_sent_shortly_before_a_link_drop_are_sent_again(h: Harness) -> None:
    online(h)
    h.core.on_status(status(state=S.NAVIGATING, run_id="nav-3", timestamp=21))
    assert any(k == "event" for k, _ in h.drain())
    h.core.on_link(False)
    h.core.on_link(True)
    h.core.link_ready()
    again = [p[1] for k, p in h.drain() if k == "event"]
    assert [e.type for e in again] == [E.EVENT_TYPE_MISSION_STARTED]


def test_a_link_opened_on_the_stored_status_never_carries_the_old_error_id(
    tmp_path: Path,
) -> None:
    first = make_harness(tmp_path)
    online(first)
    first.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=20))
    old = [p for k, p in first.drain() if k == "state"][-1].error.error_id
    first.store.close()
    second = make_harness(tmp_path, boot_id="boot-2", clocks=first.clocks)
    second.core.on_agent(True)
    # The link may open on the stored live status, before any fresh status.
    assert second.core.ready_to_link()
    second.core.on_link(True)
    snap, _ = second.core.opening()
    assert snap.error.error_id and snap.error.error_id != old
    second.core.link_ready()
    order = kinds(second.drain())
    cleared = order.index("event:EVENT_TYPE_ERROR_CLEARED")
    assert order[cleared + 1] == "event:EVENT_TYPE_ERROR_RAISED"
    accept_clock(second)
    stale = command("r1", "reset", float(second.clocks.wall), revision=old, person="p")
    second.core.on_command(stale, second.clocks.mono)
    assert acks(second.drain())[0].reject_reason == R.REJECT_REASON_REVISION_MISMATCH
    # The fresh status that follows does not rotate the error_id again.
    second.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=21))
    assert second.core.opening()[0].error.error_id == snap.error.error_id


def test_replayed_events_go_ahead_of_anything_queued_since_the_link_came_up(h: Harness) -> None:
    h.core.on_agent(True)
    h.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=30))
    h.core.on_link(True)
    h.core.opening()
    h.core.on_status(status(state=S.EMERGENCY_STOP, battery_soc=50, timestamp=31))
    h.core.link_ready()
    order = kinds(h.drain())
    assert order[0] == "event:EVENT_TYPE_ERROR_RAISED" and "state" in order[1:]


def test_the_dispatch_keeps_its_own_time_to_live_for_its_completed_answer(h: Harness) -> None:
    online(h)
    dispatch(h)
    h.core.take_for_agent(0)
    h.core.on_command_result(nav.CommandResult(request_id="c1", success=True, run_id="nav-1"))
    run = h.store.run("nav-1")
    assert run is not None and run.ttl_ms == 30_000


def test_the_seven_day_backstop_also_removes_old_events(tmp_path: Path) -> None:
    import sqlite3

    first = make_harness(tmp_path)
    online(first)
    first.core.on_status(status(state=S.EMERGENCY_STOP, timestamp=40))
    first.store.close()
    first.clocks.wall += 8 * 24 * 3600 * 1000
    second = make_harness(tmp_path, boot_id="boot-2", clocks=first.clocks)
    second.store.close()
    with sqlite3.connect(tmp_path / "state.db") as db:
        assert db.execute("SELECT count(*) FROM events").fetchone()[0] == 0
