"""The agent's NavigationStatus as v1 state and pose (F-41, Technical Plan §6).

Pure functions: the mapping table, the yaw from the pose's quaternion, and the
commands each state allows. The translation layer: it knows navigation.v1.
"""

from __future__ import annotations

import math

from humanagi.robot.v1 import common_pb2, missions_pb2, pose_pb2, state_pb2

from ._gen import navigation_service_pb2 as nav

# The agent's NavigationStatus.State values (navigation_service.proto).
IDLE = nav.State.IDLE
PREPARING = nav.State.PREPARING
RELOCALIZING = nav.State.RELOCALIZING
NAVIGATING = nav.State.NAVIGATING
MEASURING = nav.State.MEASURING
FINISHING = nav.State.FINISHING
ERROR = nav.State.ERROR
EMERGENCY_STOP = nav.State.EMERGENCY_STOP

LATCHED = (ERROR, EMERGENCY_STOP)
RUNNING = (PREPARING, RELOCALIZING, NAVIGATING, MEASURING, FINISHING)
UNSPECIFIED_RESULT = 0
MESSAGE_LIMIT = 512

V = common_pb2


def is_latched(ns: nav.NavigationStatus) -> bool:
    return bool(ns.state in LATCHED)


def is_running(ns: nav.NavigationStatus) -> bool:
    return bool(ns.state in RUNNING)


def is_idle(ns: nav.NavigationStatus) -> bool:
    return bool(ns.state == IDLE)


def activity(ns: nav.NavigationStatus) -> state_pb2.Activity.ValueType:
    if ns.state == IDLE:
        return state_pb2.ACTIVITY_CHARGING if ns.is_charging else state_pb2.ACTIVITY_IDLE
    if ns.state == MEASURING:
        return state_pb2.ACTIVITY_INSPECTING
    if ns.state in RUNNING:
        return state_pb2.ACTIVITY_NAVIGATING
    return state_pb2.ACTIVITY_ERROR


def allowed_verbs(ns: nav.NavigationStatus | None) -> list[common_pb2.CommandVerb.ValueType]:
    """The gate's state rules (Technical Plan §5), never the agent's allowed_actions."""
    verbs: list[common_pb2.CommandVerb.ValueType] = [V.COMMAND_VERB_STOP_REQUEST]
    if ns is None:
        return verbs
    if is_idle(ns):
        verbs.insert(0, V.COMMAND_VERB_DISPATCH)
    if is_running(ns):
        verbs.insert(0, V.COMMAND_VERB_END_MISSION)
    if is_latched(ns):
        verbs.append(V.COMMAND_VERB_RESET)
    return verbs


def yaw(qx: float, qy: float, qz: float, qw: float) -> float:
    """The heading in radians from a quaternion (rotation about z)."""
    return math.atan2(2.0 * (qw * qz + qx * qy), 1.0 - 2.0 * (qy * qy + qz * qz))


def pose(ns: nav.NavigationStatus) -> pose_pb2.Pose:
    out = pose_pb2.Pose(age_ms=max(0, int(ns.age_ms)))
    if ns.HasField("current_pose"):
        p = ns.current_pose
        out.map_frame.CopyFrom(
            pose_pb2.MapFramePosition(
                x_m=p.x,
                y_m=p.y,
                heading_rad=yaw(p.qx, p.qy, p.qz, p.qw),
                map_version=0,
                confidence=0.0,
            )
        )
    else:
        out.unknown.SetInParent()
    return out


def cut(text: str, limit: int = MESSAGE_LIMIT) -> str:
    data = text.encode("utf-8")[:limit]
    return data.decode("utf-8", errors="ignore")


def snapshot(
    ns: nav.NavigationStatus,
    *,
    run_id: str,
    mission: missions_pb2.RobotMissionFile | None,
    mission_result: int,
    error_id: str | None,
    error_reason: state_pb2.ErrorReason.ValueType | None = None,
) -> state_pb2.StateSnapshot:
    """The StateSnapshot for a live status (Technical Plan §6, mapping table).

    `error_reason` is the reason the core decided when the latch got its
    error_id (F-10 Technical Plan §12); without one, EMERGENCY_STOP reads as a
    stop request and any other latch as OTHER.
    """
    s = state_pb2.StateSnapshot(
        activity=activity(ns),
        run_id=run_id,
        mission_result=mission_result,  # type: ignore[arg-type]
        allowed_commands=allowed_verbs(ns),
        paused=False,
        maintenance_active=False,
        maintenance_reason="",
        manual_run=False,
        age_ms=max(0, int(ns.age_ms)),
    )
    if mission is not None:
        s.mission.robot_mission.CopyFrom(mission)
    s.progress.CopyFrom(
        state_pb2.MissionProgress(
            # F-18b: the nav stack counts mission steps, not waypoints reached
            # (robot_navigator.proto, mission_completed_nodes), so the counts go
            # in the step fields and the waypoint fields stay 0.
            reached_waypoints=0,
            total_waypoints=0,
            completed_steps=max(0, ns.mission_completed_nodes),
            total_steps=max(0, ns.mission_total_nodes),
            current_node=ns.current_node,
            target_node=ns.target_node,
            graph_id="",
            map_version=0,
        )
    )
    if is_latched(ns) and error_id:
        s.error.CopyFrom(
            state_pb2.ErrorInfo(
                error_id=error_id,
                reason=(
                    error_reason
                    if error_reason is not None
                    else (
                        state_pb2.ERROR_REASON_STOP_REQUEST
                        if ns.state == EMERGENCY_STOP
                        else state_pb2.ERROR_REASON_OTHER
                    )
                ),
                message=cut(ns.error_message),
                reset_required=True,
            )
        )
    s.battery.CopyFrom(
        state_pb2.Battery(
            soc_percent=max(0, ns.battery_soc),
            charging=ns.is_charging,
            current_ma=ns.battery_current_ma,
        )
    )
    s.pose.CopyFrom(pose(ns))
    return s


def without_pose(s: state_pb2.StateSnapshot) -> bytes:
    """The snapshot's bytes without pose and age, to tell a real change."""
    copy = state_pb2.StateSnapshot()
    copy.CopyFrom(s)
    copy.ClearField("pose")
    copy.ClearField("age_ms")
    return copy.SerializeToString(deterministic=True)
