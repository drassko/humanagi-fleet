"""The shim's state behind one lock (F-41, Technical Plan §1, §5, §6, §8).

Every state change goes through a Core method. The link thread drains
`take_outbox()` in order, which keeps the order event, ack, then state. The
loopback writer drains `take_for_agent()`.

The Core joins the two layers: it reads the agent's NavigationStatus through
mapper.py, and runs the v1 modules (gate, clock, store, events, inventory).
"""

from __future__ import annotations

import collections
import threading
import uuid
from dataclasses import dataclass, field
from typing import Callable, cast

from humanagi.robot.v1 import (
    commands_pb2,
    common_pb2,
    events_pb2,
    missions_pb2,
    state_pb2,
)

from . import gate as gatemod
from . import mapper
from ._gen import navigation_service_pb2 as nav
from .clock import ClockEstimator
from .events import EventBuffer, event_id
from .inventory import Inventory
from .logs import EventLog
from .store import Store, wall_ms

R = commands_pb2
V = common_pb2
E = events_pb2
LIVE_MS = 10_000
AGENT_TIMEOUT_EXPIRED_PREFIX = "expired:"


@dataclass
class Pending:
    """A command handed to the agent, waiting for its CommandResult.

    answered: a dispatch already answered ACCEPTED because a status showed its
    run before the CommandResult arrived (see _platform_run).
    """

    cmd: commands_pb2.Command
    verb: int
    run_id: str = ""
    answered: bool = False


@dataclass
class Awaiting:
    """An accepted command waiting for its effect (COMPLETED)."""

    cmd: commands_pb2.Command
    verb: int
    run_id: str = ""


@dataclass
class _Queues:
    outbox: collections.deque[tuple[str, object]] = field(default_factory=collections.deque)
    agent: collections.deque[nav.PlatformCommand] = field(default_factory=collections.deque)


# F-10 (Technical Plan §12): an EMERGENCY_STOP latch is the platform's stop
# when the shim handed the agent a stop request within this long before it.
STOP_REASON_WINDOW_MS = 30_000


class Core:
    def __init__(
        self,
        *,
        robot_id: str,
        store: Store,
        inventory: Inventory,
        clock: ClockEstimator,
        events: EventBuffer,
        log: EventLog,
        mono: Callable[[], float],
    ) -> None:
        self.robot_id = robot_id
        self._store = store
        self._inventory = inventory
        self.clock = clock
        self._events = events
        self._log = log
        self._mono = mono
        self._lock = threading.Condition()
        self._q = _Queues()
        self._in_outbox: set[str] = set()
        self.agent_connected = False
        self.agent_version = ""
        self.link_up = False
        self._live: nav.NavigationStatus | None = None
        self._live_wall = 0
        self._prev: nav.NavigationStatus | None = None
        self._error_id: str | None = None
        # The latched error's v1 reason, decided once per latch (F-10 §12).
        self._error_reason: state_pb2.ErrorReason.ValueType | None = None
        # Monotonic time (ms) of the last stop request handed to the agent.
        self._last_stop_ms: float | None = None
        self._gap = True
        self._pending: dict[str, Pending] = {}
        self._slot: str | None = None
        self._queued: collections.deque[tuple[commands_pb2.Command, float]] = collections.deque()
        self._awaiting: dict[str, Awaiting] = {}
        self._dispatch: Pending | None = None
        self._last_state: bytes | None = None

    # --- start-up -------------------------------------------------------------

    def start_up(self) -> None:
        with self._lock:
            self._store.start_up()
            self._events.start_up()
            last = self._store.get_meta("last_status")
            if last is not None:
                self._prev = nav.NavigationStatus.FromString(last)
            live = self._store.get_meta("live_status")
            live_at = self._store.get_meta("live_status_at")
            if live is not None and live_at is not None:
                self._live = nav.NavigationStatus.FromString(live)
                self._live_wall = int(live_at.decode())
            old = self._store.get_meta("error_id")
            self._error_id = old.decode() if old else None
            reason = self._store.get_meta("error_reason")
            self._error_reason = (
                cast("state_pb2.ErrorReason.ValueType", int(reason.decode())) if reason else None
            )
            self._inventory.scan()

    # --- queues ---------------------------------------------------------------

    def _push(self, kind: str, payload: object) -> None:
        if self.link_up:
            self._q.outbox.append((kind, payload))
            self._lock.notify_all()

    def take_outbox(self, timeout: float) -> list[tuple[str, object]]:
        with self._lock:
            if not self._q.outbox:
                self._lock.wait(timeout)
            items = list(self._q.outbox)
            self._q.outbox.clear()
            return items

    def take_for_agent(self, timeout: float) -> list[nav.PlatformCommand]:
        with self._lock:
            if not self._q.agent:
                self._lock.wait(timeout)
            items = list(self._q.agent)
            self._q.agent.clear()
            return items

    def wake(self) -> None:
        with self._lock:
            self._lock.notify_all()

    def tick(self) -> nav.PlatformCommand:
        return nav.PlatformCommand(issued_at_ms=int(self._mono()), tick=nav.Tick())

    # --- the agent --------------------------------------------------------------

    def on_agent(self, connected: bool, agent_version: str = "") -> None:
        with self._lock:
            self.agent_connected = connected
            if connected:
                self.agent_version = agent_version
                return
            self._gap = True
            for cid, p in list(self._pending.items()):
                self._answer(
                    p.cmd,
                    R.ACK_STATE_REJECTED,
                    R.REJECT_REASON_ROBOT_ERROR,
                    "agent disconnected; effect unknown",
                )
            self._pending.clear()
            while self._queued:
                cmd, _ = self._queued.popleft()
                self._answer(
                    cmd, R.ACK_STATE_REJECTED, R.REJECT_REASON_ROBOT_ERROR, "agent disconnected"
                )
            self._slot = None
            self._q.agent.clear()
            self._lock.notify_all()

    def ready_to_link(self) -> bool:
        """The start condition of Technical Plan §4."""
        with self._lock:
            return (
                self.agent_connected
                and self._live is not None
                and wall_ms() - self._live_wall < LIVE_MS
            )

    # --- the link ---------------------------------------------------------------

    def on_link(self, up: bool) -> None:
        with self._lock:
            self.link_up = up
            self._q.outbox.clear()
            self._in_outbox.clear()
            self._last_state = None
            if not up:
                self._events.link_dropped()
            self._lock.notify_all()

    def opening(self) -> tuple[state_pb2.StateSnapshot, missions_pb2.MissionInventory]:
        """The StateSnapshot and MissionInventory that follow Hello and ClockProbe (R2)."""
        with self._lock:
            self._settle_gap()
            self._inventory.scan()
            snap = self._snapshot()
            self._last_state = mapper.without_pose(snap)
            return snap, self._inventory_msg()

    def link_ready(self) -> None:
        """After the opening: the unsent events are replayed (R9), ahead of
        anything queued since the link came up."""
        with self._lock:
            queued = list(self._q.outbox)
            self._q.outbox.clear()
            self._flush_events()
            self._q.outbox.extend(queued)

    def event_sent(self, eid: str) -> None:
        with self._lock:
            self._events.mark_sent(eid)
            self._in_outbox.discard(eid)

    def rescan(self) -> None:
        with self._lock:
            if self._inventory.scan():
                self._push("inventory", self._inventory_msg())

    # --- the clock (Time rules) --------------------------------------------------

    def probe(self) -> int:
        with self._lock:
            return self.clock.probe()

    def next_probe_delay_ms(self) -> int:
        with self._lock:
            return self.clock.next_probe_delay_ms()

    def on_clock_sample(self, t0: int, platform_ms: float) -> bool:
        with self._lock:
            return self.clock.on_sample(t0, platform_ms)

    def reset_clock(self) -> None:
        with self._lock:
            self.clock.reset()

    # --- commands ---------------------------------------------------------------

    def on_command(self, cmd: commands_pb2.Command, received_at: float) -> None:
        with self._lock:
            if cmd.command_id:
                stored = self._store.remembered(cmd.command_id)
                if stored is not None:
                    self._push("ack", commands_pb2.CommandAck.FromString(stored))
                    return
            verb = gatemod.verb_of(cmd)
            if verb == V.COMMAND_VERB_DISPATCH and self._inventory.scan():
                self._push("inventory", self._inventory_msg())
            rejection = gatemod.check(
                cmd,
                clock=self.clock,
                received_at=received_at,
                state=self._gate_state(),
                inventory=self._inventory,
            )
            if rejection is not None:
                self._answer(cmd, R.ACK_STATE_REJECTED, rejection.reason, rejection.detail)
                return
            if not self.agent_connected:
                self._answer(
                    cmd, R.ACK_STATE_REJECTED, R.REJECT_REASON_ROBOT_ERROR, "agent not connected"
                )
                return
            if verb == V.COMMAND_VERB_STOP_REQUEST or self._slot is None:
                self._hand_off(cmd, verb)
            else:
                self._queued.append((cmd, received_at))

    def _hand_off(self, cmd: commands_pb2.Command, verb: int) -> None:
        left = gatemod.time_left_ms(cmd, self.clock, self._mono())
        if left is None:
            self._answer(
                cmd, R.ACK_STATE_REJECTED, R.REJECT_REASON_CLOCK_UNKNOWN, "clock estimate lost"
            )
            return self._next()
        if left <= 0:
            self._answer(
                cmd,
                R.ACK_STATE_REJECTED,
                R.REJECT_REASON_EXPIRED,
                "expired before reaching the agent",
            )
            return self._next()
        pc = nav.PlatformCommand(
            request_id=cmd.command_id, issued_at_ms=int(self._mono()), ttl_ms=max(1, int(left))
        )
        pending = Pending(cmd=cmd, verb=verb)
        if verb == V.COMMAND_VERB_DISPATCH:
            name = cmd.dispatch.robot_mission_name
            pc.start_mission.mission_file = self._inventory.path_of(name)
            pending.run_id = cmd.dispatch.run_id
            self._dispatch = pending
        elif verb == V.COMMAND_VERB_END_MISSION:
            pc.cancel_mission.SetInParent()
            pending.run_id = self._current_run_id()
        elif verb == V.COMMAND_VERB_STOP_REQUEST:
            pc.emergency_stop.reason = cmd.stop_request.reason
            self._last_stop_ms = self._mono()
        else:
            pc.clear_error.safety_acknowledged = True
        self._pending[cmd.command_id] = pending
        if verb != V.COMMAND_VERB_STOP_REQUEST:
            self._slot = cmd.command_id
        self._q.agent.append(pc)
        self._lock.notify_all()
        return None

    def _next(self) -> None:
        if self._slot is None and self._queued and self.agent_connected:
            cmd, _ = self._queued.popleft()
            self._hand_off(cmd, gatemod.verb_of(cmd))

    def on_command_result(self, res: nav.CommandResult) -> None:
        with self._lock:
            p = self._pending.pop(res.request_id, None)
            if p is None:
                return
            if self._slot == res.request_id:
                self._slot = None
            if res.success:
                if p.verb == V.COMMAND_VERB_DISPATCH and res.run_id:
                    self._bind_run(res.run_id, p)
                    if self._dispatch is p:
                        self._dispatch = None
                if not p.answered:
                    self._answer(p.cmd, R.ACK_STATE_ACCEPTED, run_id=p.run_id)
                if p.verb != V.COMMAND_VERB_DISPATCH:
                    self._awaiting[p.cmd.command_id] = Awaiting(p.cmd, p.verb, p.run_id)
                self._complete_by_state()
                if self.link_up and self._live is not None:
                    self._send_state(force=True)
            elif p.answered:
                # The run already started and was answered ACCEPTED; its outcome
                # comes from the statuses (MISSION_FINISHED, then COMPLETED).
                pass
            else:
                if p is self._dispatch:
                    self._dispatch = None
                message = res.error_message or "the agent refused the command"
                if message.startswith(AGENT_TIMEOUT_EXPIRED_PREFIX):
                    self._answer(p.cmd, R.ACK_STATE_REJECTED, R.REJECT_REASON_EXPIRED, message)
                else:
                    self._answer(p.cmd, R.ACK_STATE_REJECTED, R.REJECT_REASON_ROBOT_ERROR, message)
            self._next()

    # --- statuses ---------------------------------------------------------------

    def on_status(self, ns: nav.NavigationStatus) -> None:
        with self._lock:
            age = max(0, int(ns.age_ms))
            live = age < LIVE_MS
            prev = self._prev
            new_events: list[events_pb2.Event] = []

            def ev(kind: int, run_id: str = "", node: int = 0, reason: str = "") -> None:
                is_error = kind in (E.EVENT_TYPE_ERROR_RAISED, E.EVENT_TYPE_ERROR_CLEARED)
                error_part = (self._error_id or "") if is_error else ""
                eid = event_id(self.robot_id, kind, int(ns.timestamp), error_part)
                new_events.append(
                    events_pb2.Event(
                        event_id=eid,
                        type=kind,  # type: ignore[arg-type]
                        run_id=run_id,
                        node_id=node,
                        reason=reason,
                    )
                )

            # Errors (Technical Plan §6, error_id).
            latched_now = mapper.is_latched(ns)
            latched_before = prev is not None and mapper.is_latched(prev)
            if self._gap:
                self._gap = False
                carried = self._carried_reason(ns, latched_before)
                if self._error_id and (latched_now or latched_before):
                    ev(E.EVENT_TYPE_ERROR_CLEARED)
                    self._set_error(None)
                if latched_now:
                    self._latch(ns, carried)
                    ev(E.EVENT_TYPE_ERROR_RAISED, reason=mapper.cut(ns.error_message))
            elif latched_now and not latched_before:
                self._latch(ns, None)
                ev(E.EVENT_TYPE_ERROR_RAISED, reason=mapper.cut(ns.error_message))
            elif not latched_now and latched_before:
                ev(E.EVENT_TYPE_ERROR_CLEARED)
                self._set_error(None)

            # Runs.
            finished_run: str | None = None
            if ns.run_id and (prev is None or prev.run_id != ns.run_id):
                ev(E.EVENT_TYPE_MISSION_STARTED, run_id=self._platform_run(ns.run_id))
            elif (
                prev is not None
                and ns.run_id
                and prev.run_id == ns.run_id
                and ns.mission_completed_nodes > prev.mission_completed_nodes
            ):
                ev(
                    E.EVENT_TYPE_WAYPOINT_REACHED,
                    run_id=self._platform_run(ns.run_id),
                    node=ns.current_node,
                )
            if (
                prev is not None
                and prev.mission_result == mapper.UNSPECIFIED_RESULT
                and ns.mission_result != mapper.UNSPECIFIED_RESULT
            ):
                run = (
                    self._store.run(ns.run_id) if ns.run_id else None
                ) or self._store.newest_run()
                finished_run = run.nav_run_id if run else None
                ev(
                    E.EVENT_TYPE_MISSION_FINISHED,
                    run_id=run.run_id if run else "",
                    reason=nav.MissionResult.Name(ns.mission_result),
                )

            # Event, then ack, then state.
            for event in new_events:
                self._events.add(event, age)
            self._flush_events()
            if finished_run is not None:
                self._complete_dispatch(finished_run, ns.mission_result)
            self._prev = ns
            self._store.set_meta("last_status", ns.SerializeToString())
            if live:
                self._live = ns
                self._live_wall = wall_ms()
                self._store.set_meta("live_status", ns.SerializeToString())
                self._store.set_meta("live_status_at", str(self._live_wall).encode())
                self._complete_by_state()
                if self.link_up:
                    self._send_state()
                    self._push("pose", mapper.pose(ns))

    # --- helpers (called with the lock held) ---------------------------------

    def _settle_gap(self) -> None:
        """A gap not yet settled by a fresh status is settled on the stored one.

        The link may open on the stored live status (under 10 s old). The
        error_id from before the gap is never reported or accepted: if the robot
        was latched, the old error is cleared and a new one raised before the
        StateSnapshot, as the next status would do (Technical Plan §6). The
        events are replayed after the opening (R9).
        """
        if not self._gap or self._live is None:
            return
        self._gap = False
        ns = self._live
        latched_now = mapper.is_latched(ns)
        latched_before = self._prev is not None and mapper.is_latched(self._prev)
        carried = self._carried_reason(ns, latched_before)
        if self._error_id and (latched_now or latched_before):
            self._store_error_event(E.EVENT_TYPE_ERROR_CLEARED, ns)
            self._set_error(None)
        if latched_now:
            self._latch(ns, carried)
            self._store_error_event(E.EVENT_TYPE_ERROR_RAISED, ns, mapper.cut(ns.error_message))

    def _store_error_event(self, kind: int, ns: nav.NavigationStatus, reason: str = "") -> None:
        eid = event_id(self.robot_id, kind, int(ns.timestamp), self._error_id or "")
        self._events.add(
            events_pb2.Event(event_id=eid, type=kind, reason=reason),  # type: ignore[arg-type]
            0,
        )

    def _set_error(self, error_id: str | None) -> None:
        self._error_id = error_id
        if error_id:
            self._store.set_meta("error_id", error_id.encode())
        else:
            self._store.delete_meta("error_id")
            self._error_reason = None
            self._store.delete_meta("error_reason")

    def _carried_reason(
        self, ns: nav.NavigationStatus, latched_before: bool
    ) -> state_pb2.ErrorReason.ValueType | None:
        """The stored reason, when the same EMERGENCY_STOP latch spans a gap.

        After a gap (start-up or an agent reconnect) the latch gets a new
        error_id, but its reason is not decided again (F-10 Technical Plan §12).
        """
        if (
            latched_before
            and ns.state == mapper.EMERGENCY_STOP
            and self._prev is not None
            and self._prev.state == mapper.EMERGENCY_STOP
        ):
            return self._error_reason
        return None

    def _latch(
        self, ns: nav.NavigationStatus, carried: state_pb2.ErrorReason.ValueType | None
    ) -> None:
        """A new error_id for a latch, with its reason decided once and stored.

        EMERGENCY_STOP is the platform's stop request when the shim handed the
        agent one within STOP_REASON_WINDOW_MS before the latch; any other latch,
        or an EMERGENCY_STOP with no recent hand-off, is OTHER.
        """
        self._set_error(str(uuid.uuid4()))
        if carried is not None:
            reason = carried
        elif (
            ns.state == mapper.EMERGENCY_STOP
            and self._last_stop_ms is not None
            and self._mono() - self._last_stop_ms <= STOP_REASON_WINDOW_MS
        ):
            reason = state_pb2.ERROR_REASON_STOP_REQUEST
        else:
            reason = state_pb2.ERROR_REASON_OTHER
        self._error_reason = reason
        self._store.set_meta("error_reason", str(reason).encode())

    def _bind_run(self, nav_run_id: str, p: Pending) -> None:
        if self._store.run(nav_run_id) is None:
            self._store.add_run(
                nav_run_id,
                p.run_id,
                p.cmd.dispatch.robot_mission_name,
                p.cmd.command_id,
                p.cmd.ttl_ms,
            )

    def _platform_run(self, nav_run_id: str) -> str:
        run = self._store.run(nav_run_id)
        if run is not None:
            return run.run_id
        if self._dispatch is not None:
            # A status shows the dispatched run before the agent's CommandResult.
            # The run has started, so the dispatch is answered ACCEPTED now: the
            # ack goes out before the run's MISSION_STARTED, as when the result
            # comes first. The late CommandResult then sends nothing.
            p, self._dispatch = self._dispatch, None
            self._bind_run(nav_run_id, p)
            if not p.answered:
                p.answered = True
                self._answer(p.cmd, R.ACK_STATE_ACCEPTED, run_id=p.run_id)
            return p.run_id
        new = str(uuid.uuid4())
        self._store.add_run(nav_run_id, new, None, None)
        return new

    def _current_run_id(self) -> str:
        if self._live is None or not self._live.run_id:
            return ""
        run = self._store.run(self._live.run_id)
        return run.run_id if run else ""

    def _complete_dispatch(self, nav_run_id: str, result: int) -> None:
        run = self._store.run(nav_run_id)
        if run is None or not run.command_id:
            return
        stored = self._store.remembered(run.command_id)
        ttl = run.ttl_ms
        if stored is not None:
            previous = commands_pb2.CommandAck.FromString(stored)
            if previous.state == R.ACK_STATE_COMPLETED:
                return
        ack = commands_pb2.CommandAck(
            command_id=run.command_id,
            state=R.ACK_STATE_COMPLETED,
            run_id=run.run_id,
            mission_result=result,  # type: ignore[arg-type]
        )
        self._store.remember(run.command_id, ack.SerializeToString(), ttl)
        self._store.close_dispatch(nav_run_id)
        self._push("ack", ack)
        self._log.event(
            "command.answered",
            command_id=run.command_id,
            verb="dispatch",
            state="COMPLETED",
            run_id=run.run_id,
        )

    def _complete_by_state(self) -> None:
        ns = self._live
        if ns is None:
            return
        for cid, a in list(self._awaiting.items()):
            done = (
                (a.verb == V.COMMAND_VERB_END_MISSION and mapper.is_idle(ns))
                or (a.verb == V.COMMAND_VERB_STOP_REQUEST and mapper.is_latched(ns))
                or (a.verb == V.COMMAND_VERB_RESET and not mapper.is_latched(ns))
            )
            if done:
                del self._awaiting[cid]
                self._answer(a.cmd, R.ACK_STATE_COMPLETED, run_id=a.run_id)

    def _gate_state(self) -> gatemod.GateState:
        ns = self._live
        return gatemod.GateState(
            idle=ns is not None and mapper.is_idle(ns),
            running=ns is not None and mapper.is_running(ns),
            latched=ns is not None and mapper.is_latched(ns),
            run_id=self._current_run_id(),
            error_id=self._error_id,
        )

    def _answer(
        self,
        cmd: commands_pb2.Command,
        state: int,
        reason: int = R.REJECT_REASON_UNSPECIFIED,
        detail: str = "",
        run_id: str = "",
    ) -> None:
        ack = commands_pb2.CommandAck(
            command_id=cmd.command_id,
            state=state,  # type: ignore[arg-type]
            reject_reason=reason,  # type: ignore[arg-type]
            detail=mapper.cut(detail),
            run_id=run_id,
        )
        final = not (state == R.ACK_STATE_REJECTED and reason == R.REJECT_REASON_CLOCK_UNKNOWN)
        if cmd.command_id and final:
            self._store.remember(cmd.command_id, ack.SerializeToString(), cmd.ttl_ms)
        self._push("ack", ack)
        self._log.event(
            "command.answered",
            command_id=cmd.command_id,
            verb=common_pb2.CommandVerb.Name(gatemod.verb_of(cmd)),
            state=commands_pb2.AckState.Name(state),  # type: ignore[arg-type]
            reject_reason=(
                commands_pb2.RejectReason.Name(reason) if reason else None  # type: ignore[arg-type]
            ),
            run_id=run_id or None,
        )

    def _snapshot(self) -> state_pb2.StateSnapshot:
        ns = self._live if self._live is not None else nav.NavigationStatus()
        if ns.run_id:
            run = self._store.run(ns.run_id)
        elif ns.mission_result:
            # Idle with a result: the result belongs to the newest run.
            run = self._store.newest_run()
        else:
            run = None
        mission: missions_pb2.RobotMissionFile | None = None
        if run is not None and run.file_name:
            listed = self._inventory.listed(run.file_name)
            mission = missions_pb2.RobotMissionFile(name=run.file_name)
            if listed is not None:
                mission.size_bytes = listed.size_bytes
                mission.sha256 = listed.sha256
        return mapper.snapshot(
            ns,
            run_id=run.run_id if run else "",
            mission=mission,
            mission_result=ns.mission_result,
            error_id=self._error_id,
            error_reason=self._error_reason,
        )

    def _send_state(self, force: bool = False) -> None:
        snap = self._snapshot()
        key = mapper.without_pose(snap)
        if force or key != self._last_state:
            self._last_state = key
            self._push("state", snap)

    def _inventory_msg(self) -> missions_pb2.MissionInventory:
        return missions_pb2.MissionInventory(
            files=[
                missions_pb2.RobotMissionFile(name=f.name, size_bytes=f.size_bytes, sha256=f.sha256)
                for f in self._inventory.files
            ],
            truncated=self._inventory.truncated,
        )

    def _flush_events(self) -> None:
        if not self.link_up:
            return
        for eid, event in self._events.pending():
            if eid not in self._in_outbox:
                self._in_outbox.add(eid)
                self._push("event", (eid, event))
