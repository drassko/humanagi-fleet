"""
nav_client.py — gRPC client to the nav stack's RobotNavigator service.

Connects to 127.0.0.1:50052 (loopback only — nav stack never exposed externally).
All command RPCs are synchronous unary calls.
subscribe_status_stream() runs a reconnect loop in the caller's thread.
"""
from __future__ import annotations

import logging
import random
import time
import threading
from typing import Callable

import grpc

log = logging.getLogger(__name__)

# Late import: stubs are generated into generated/ at install time.
# Imported here (not at module level) so that import errors surface early
# without requiring the caller to manipulate sys.path.
def _import_stubs():
    from robot_navigator_pb2 import (  # type: ignore[import]
        StartMissionRequest,
        CancelMissionRequest,
        EmergencyStopRequest,
        ClearErrorRequest,
        GetStatusRequest,
        StatusStreamRequest,
    )
    import robot_navigator_pb2_grpc as nav_grpc  # type: ignore[import]
    return (
        StartMissionRequest,
        CancelMissionRequest,
        EmergencyStopRequest,
        ClearErrorRequest,
        GetStatusRequest,
        StatusStreamRequest,
        nav_grpc,
    )


class NavClient:
    """gRPC client that wraps the nav stack's RobotNavigator service."""

    def __init__(self, nav_grpc_addr: str) -> None:
        self._addr = nav_grpc_addr
        (
            self._StartMissionRequest,
            self._CancelMissionRequest,
            self._EmergencyStopRequest,
            self._ClearErrorRequest,
            self._GetStatusRequest,
            self._StatusStreamRequest,
            self._nav_grpc,
        ) = _import_stubs()
        self._channel = grpc.insecure_channel(nav_grpc_addr)
        self._stub = self._nav_grpc.RobotNavigatorStub(self._channel)
        log.info("NavClient created (addr=%s)", nav_grpc_addr)

    # ------------------------------------------------------------------
    # Command RPCs (unary)
    # ------------------------------------------------------------------

    def start_mission(self, mission_file: str):
        """Start a mission. mission_file is an absolute path on the robot."""
        req = self._StartMissionRequest(mission_file=mission_file)
        return self._stub.StartMission(req)

    def cancel_mission(self):
        """Cancel the active mission."""
        return self._stub.CancelMission(self._CancelMissionRequest())

    def emergency_stop(self, reason: str = ""):
        """Trigger emergency stop."""
        req = self._EmergencyStopRequest(reason=reason)
        return self._stub.EmergencyStop(req)

    def clear_error(self, safety_acknowledged: bool = True):
        """Clear CRITICAL_ERROR state after manual recovery."""
        req = self._ClearErrorRequest(safety_acknowledged=safety_acknowledged)
        return self._stub.ClearError(req)

    def get_status(self):
        """Return a single RobotStatus snapshot."""
        return self._stub.GetStatus(self._GetStatusRequest())

    # ------------------------------------------------------------------
    # Status streaming (server-push)
    # ------------------------------------------------------------------

    def subscribe_status_stream(
        self,
        callback: Callable,
        stop_event: threading.Event,
        min_interval_ms: int = 1000,
    ) -> None:
        """
        Subscribe to the nav stack's StatusStream.

        Runs a reconnect loop in the caller's thread. On each received
        RobotStatus, calls callback(status). Reconnects with exponential
        backoff (1 s → 60 s ± 50 % jitter) on any gRPC error.
        Returns when stop_event is set.
        """
        backoff = 1.0
        max_backoff = 60.0

        req = self._StatusStreamRequest(
            min_interval_ms=min_interval_ms,
            include_pose=True,
            include_battery=True,
        )

        while not stop_event.is_set():
            try:
                log.info("NavClient: connecting to StatusStream on %s", self._addr)
                for status in self._stub.StatusStream(req):
                    if stop_event.is_set():
                        return
                    callback(status)
                    backoff = 1.0  # reset on successful message
            except grpc.RpcError as exc:
                if stop_event.is_set():
                    return
                log.warning(
                    "NavClient: StatusStream error (%s %s) — reconnecting in %.1fs",
                    exc.code(),
                    exc.details(),
                    backoff,
                )
            except Exception:
                if stop_event.is_set():
                    return
                log.exception("NavClient: unexpected error in StatusStream loop — reconnecting in %.1fs", backoff)

            # Exponential backoff with ±50 % jitter
            jitter = backoff * 0.5 * (2 * random.random() - 1)
            sleep_time = max(0.1, backoff + jitter)
            stop_event.wait(timeout=sleep_time)
            backoff = min(backoff * 2, max_backoff)

    def close(self) -> None:
        self._channel.close()
