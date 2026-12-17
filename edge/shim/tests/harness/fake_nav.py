# Synthetic test data (CLAUDE.md §5.2): a made-up nav stack for tests.
"""A fake nav stack for the shim's tests (F-41, Technical Plan §11).

Serves robot.navigator.v1.RobotNavigator from the agent fixture's own
robot_navigator.proto (the agent's copy, older than the nav stack's copy in
docs/inputs/edge-navigation/), on a loopback port, so today's agent can run
against it. It follows a mission file's `navigate` steps with SimRobot's
timings: 200 ms per waypoint, 100 ms measuring at each node, 500 ms to finish
after a cancel. Like the real nav stack, it clears run_id as it sets
mission_result.

Usage: python fake_nav.py <port>
Control: JSON lines on stdin, for example {"op": "set", "state": "CRITICAL_ERROR"}.
"""

from __future__ import annotations

import json
import sys
import threading
import time
import uuid
from concurrent import futures
from pathlib import Path
from typing import Any, Iterator

import grpc

GENERATED = Path(__file__).resolve().parents[1] / "fixtures" / "edge-comms-agent" / "generated"
sys.path.insert(0, str(GENERATED))

import robot_navigator_pb2 as rn
import robot_navigator_pb2_grpc as rn_grpc

WAYPOINT_S = 0.2
MEASURE_S = 0.1
CANCEL_S = 0.5
HEARTBEAT_S = 1.0


class Nav:
    """The nav stack's state; every change bumps the version and wakes streams."""

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self.version = 0
        self.status = rn.RobotStatus(
            top_state=rn.TOP_STATE_IDLE, battery_soc=80, pose_valid=True, protocol_version="fake"
        )
        self.status.current_pose.CopyFrom(rn.Pose(q_w=1.0))
        self._mission: threading.Thread | None = None
        self._cancel = threading.Event()
        with self._cond:
            self._touch()

    def _touch(self) -> None:
        self.status.timestamp_ms = int(time.time() * 1000)
        self.version += 1
        self._cond.notify_all()

    def update(self, **fields: Any) -> None:
        with self._cond:
            for key, value in fields.items():
                setattr(self.status, key, value)
            self._touch()

    def snapshot(self) -> rn.RobotStatus:
        with self._cond:
            copy = rn.RobotStatus()
            copy.CopyFrom(self.status)
            return copy

    def wait_change(self, version: int, timeout: float) -> int:
        with self._cond:
            if self.version == version:
                self._cond.wait(timeout)
            return self.version

    # --- commands -----------------------------------------------------------------

    def start(self, mission_file: str) -> rn.StartMissionResponse:
        with self._cond:
            if self.status.top_state != rn.TOP_STATE_IDLE:
                return rn.StartMissionResponse(success=False, error_message="not idle")
        try:
            steps = json.loads(Path(mission_file).read_text()).get("steps", [])
        except (OSError, ValueError) as err:
            return rn.StartMissionResponse(success=False, error_message=f"cannot load: {err}")
        nodes: list[int] = [s["node"] for s in steps if s.get("action") == "navigate"]
        run_id = str(uuid.uuid4())
        self._cancel.clear()
        self.update(
            top_state=rn.TOP_STATE_MISSION,
            mission_phase=rn.MISSION_PHASE_PREPARE,
            run_id=run_id,
            mission_id=run_id,
            mission_result=rn.MISSION_RESULT_UNSPECIFIED,
            mission_completed_nodes=0,
            mission_total_nodes=len(nodes),
        )
        self._mission = threading.Thread(target=self._run, args=(nodes,), daemon=True)
        self._mission.start()
        return rn.StartMissionResponse(success=True, run_id=run_id)

    def _run(self, nodes: list[int]) -> None:
        for i, node in enumerate(nodes):
            self.update(mission_phase=rn.MISSION_PHASE_NAVIGATING, target_node_id=node)
            if self._cancel.wait(WAYPOINT_S):
                return
            pose = rn.Pose(x=float(node), q_w=1.0)
            with self._cond:
                self.status.current_pose.CopyFrom(pose)
            self.update(
                mission_phase=rn.MISSION_PHASE_MEASURING,
                current_node_id=node,
                mission_completed_nodes=i + 1,
            )
            if self._cancel.wait(MEASURE_S):
                return
        self._finish(rn.MISSION_RESULT_DONE)

    def _finish(self, result: int) -> None:
        self.update(
            top_state=rn.TOP_STATE_IDLE,
            mission_phase=rn.MISSION_PHASE_UNSPECIFIED,
            mission_result=result,
            run_id="",
            mission_id="",
        )

    def cancel(self) -> rn.CancelMissionResponse:
        with self._cond:
            if self.status.top_state != rn.TOP_STATE_MISSION:
                return rn.CancelMissionResponse(success=False, error_message="no mission")
        self._cancel.set()
        self.update(mission_phase=rn.MISSION_PHASE_FINISH)
        threading.Timer(CANCEL_S, self._finish, args=(rn.MISSION_RESULT_CANCELLED,)).start()
        return rn.CancelMissionResponse(success=True)

    def emergency_stop(self) -> rn.EmergencyStopResponse:
        previous = self.status.top_state
        self._cancel.set()
        self.update(
            top_state=rn.TOP_STATE_CRITICAL_ERROR,
            error_reason=rn.ERROR_REASON_EMERGENCY_STOP,
            error_message="Emergency stop",
            run_id="",
            mission_id="",
        )
        return rn.EmergencyStopResponse(success=True, previous_state=previous)

    def clear_error(self) -> rn.ClearErrorResponse:
        with self._cond:
            if self.status.top_state != rn.TOP_STATE_CRITICAL_ERROR:
                return rn.ClearErrorResponse(success=False, error_message="no error")
        self.update(
            top_state=rn.TOP_STATE_IDLE, error_reason=rn.ERROR_REASON_UNSPECIFIED, error_message=""
        )
        return rn.ClearErrorResponse(success=True)


class Servicer(rn_grpc.RobotNavigatorServicer):  # type: ignore[misc]
    def __init__(self, nav: Nav) -> None:
        self._nav = nav

    def StartMission(self, request: Any, context: Any) -> Any:
        return self._nav.start(request.mission_file)

    def CancelMission(self, request: Any, context: Any) -> Any:
        return self._nav.cancel()

    def EmergencyStop(self, request: Any, context: Any) -> Any:
        return self._nav.emergency_stop()

    def ClearError(self, request: Any, context: Any) -> Any:
        return self._nav.clear_error()

    def GetStatus(self, request: Any, context: Any) -> Any:
        return self._nav.snapshot()

    def StatusStream(self, request: Any, context: Any) -> Iterator[Any]:
        version = -1
        while context.is_active():
            current = self._nav.wait_change(version, HEARTBEAT_S)
            version = current
            yield self._nav.snapshot()


def main() -> int:
    port = int(sys.argv[1])
    nav = Nav()
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=8))
    rn_grpc.add_RobotNavigatorServicer_to_server(Servicer(nav), server)
    server.add_insecure_port(f"127.0.0.1:{port}")
    server.start()
    print(json.dumps({"event": "fake_nav.ready", "port": port}), flush=True)
    for line in sys.stdin:
        if not line.strip():
            continue
        op = json.loads(line)
        if op.get("op") == "set" and op.get("state") == "CRITICAL_ERROR":
            nav.emergency_stop()
        elif op.get("op") == "stop":
            break
    server.stop(0)
    return 0


if __name__ == "__main__":
    sys.exit(main())
