"""The command gate: R1's checks in order (F-41, Technical Plan §5).

Pure functions of the command, the clock, the current state and the
inventory. The Core runs check 1 (a remembered answer) itself, against the
store, then calls `check()` for checks 2 to 7. A v1 module: it imports no
navigation.v1 types; the current state comes in as plain values.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from humanagi.robot.v1 import commands_pb2, common_pb2

from .clock import ClockEstimator
from .inventory import Inventory

R = commands_pb2
V = common_pb2
SUPPORTED = frozenset(
    {
        V.COMMAND_VERB_DISPATCH,
        V.COMMAND_VERB_END_MISSION,
        V.COMMAND_VERB_STOP_REQUEST,
        V.COMMAND_VERB_RESET,
    }
)
PATH_SEPARATOR = re.compile(r"[/\\]")


@dataclass(frozen=True)
class Rejection:
    reason: commands_pb2.RejectReason.ValueType
    detail: str


@dataclass(frozen=True)
class GateState:
    """The current state the gate judges by, from the live status."""

    idle: bool
    running: bool
    latched: bool
    run_id: str
    error_id: str | None


def verb_of(cmd: commands_pb2.Command) -> common_pb2.CommandVerb.ValueType:
    which = cmd.WhichOneof("verb")
    return {
        "dispatch": V.COMMAND_VERB_DISPATCH,
        "pause": V.COMMAND_VERB_PAUSE,
        "resume": V.COMMAND_VERB_RESUME,
        "skip_poi": V.COMMAND_VERB_SKIP_POI,
        "end_mission": V.COMMAND_VERB_END_MISSION,
        "stop_request": V.COMMAND_VERB_STOP_REQUEST,
        "reset": V.COMMAND_VERB_RESET,
    }.get(which or "", V.COMMAND_VERB_UNSPECIFIED)


def form_error(cmd: commands_pb2.Command) -> str | None:
    """Check 2 (INVALID), as SimRobot's formError."""
    if not cmd.command_id:
        return "command_id is empty"
    if not cmd.HasField("issued_at"):
        return "issued_at is missing"
    if cmd.ttl_ms <= 0:
        return "ttl_ms is 0"
    if cmd.HasField("dispatch"):
        target = cmd.dispatch.WhichOneof("target")
        name = cmd.dispatch.robot_mission_name
        if target == "robot_mission_name" and (name == "" or PATH_SEPARATOR.search(name)):
            return "a mission name is a basename, without a path"
        if target is None:
            return "dispatch has no target"
    if cmd.HasField("reset") and (
        not cmd.reset.confirmed_by_person_id or not cmd.reset.HasField("confirmed_at")
    ):
        return "reset needs confirmed_by_person_id and confirmed_at"
    return None


def issued_at_ms(cmd: commands_pb2.Command) -> float:
    return cmd.issued_at.seconds * 1000 + cmd.issued_at.nanos / 1e6


def expiry(
    cmd: commands_pb2.Command, clock: ClockEstimator, received_at: float
) -> Rejection | None:
    """Check 4. Also used again at hand-off."""
    age = clock.age_ms(received_at, issued_at_ms(cmd))
    if age is None:
        return Rejection(R.REJECT_REASON_CLOCK_UNKNOWN, "no clock estimate on this connection yet")
    if age > cmd.ttl_ms:
        return Rejection(
            R.REJECT_REASON_EXPIRED, f"age {round(age)} ms exceeds ttl {cmd.ttl_ms} ms"
        )
    return None


def time_left_ms(cmd: commands_pb2.Command, clock: ClockEstimator, now: float) -> float | None:
    age = clock.age_ms(now, issued_at_ms(cmd))
    return None if age is None else cmd.ttl_ms - age


def check(
    cmd: commands_pb2.Command,
    *,
    clock: ClockEstimator,
    received_at: float,
    state: GateState,
    inventory: Inventory,
) -> Rejection | None:
    """Checks 2 to 7 of R1, in order; None when the command may go on."""
    invalid = form_error(cmd)
    if invalid:
        return Rejection(R.REJECT_REASON_INVALID, invalid)
    verb = verb_of(cmd)
    if verb not in SUPPORTED:
        return Rejection(R.REJECT_REASON_UNSUPPORTED, "unset or unsupported verb on this robot")
    if (
        verb == V.COMMAND_VERB_DISPATCH
        and cmd.dispatch.WhichOneof("target") != "robot_mission_name"
    ):
        return Rejection(R.REJECT_REASON_UNSUPPORTED, "only robot mission files can be dispatched")
    late = expiry(cmd, clock, received_at)
    if late is not None:
        return late
    # 5. State.
    allowed = (
        (verb == V.COMMAND_VERB_DISPATCH and state.idle)
        or (verb == V.COMMAND_VERB_END_MISSION and state.running)
        or verb == V.COMMAND_VERB_STOP_REQUEST
        or (verb == V.COMMAND_VERB_RESET and state.latched)
    )
    if not allowed:
        return Rejection(R.REJECT_REASON_NOT_ALLOWED_IN_STATE, "not allowed in the current state")
    # 6. Inventory, and 7. revision.
    if verb == V.COMMAND_VERB_DISPATCH:
        name = cmd.dispatch.robot_mission_name
        if inventory.listed(name) is None:
            return Rejection(R.REJECT_REASON_UNKNOWN_MISSION, f"no mission file {name}")
        now = inventory.hash_now(name)
        if now is None:
            return Rejection(R.REJECT_REASON_UNKNOWN_MISSION, f"cannot read mission file {name}")
        if cmd.revision != now.sha256_hex:
            return Rejection(
                R.REJECT_REASON_REVISION_MISMATCH, f"mission file is now {now.sha256_hex}"
            )
    elif verb == V.COMMAND_VERB_END_MISSION and cmd.revision != state.run_id:
        return Rejection(R.REJECT_REASON_REVISION_MISMATCH, f"the current run is {state.run_id}")
    elif verb == V.COMMAND_VERB_RESET and cmd.revision != (state.error_id or ""):
        return Rejection(R.REJECT_REASON_REVISION_MISMATCH, "a different error is latched")
    return None
