"""
commands.py — Mission commands, shared by both platform-facing paths.

The platform reaches this robot two ways (MULTI_ROBOT_PLAN.md §5.4):
  - inbound:  PlatformServer (the gateway dials this robot; legacy, phase 1 keeps it)
  - outbound: CommandChannel (this agent dials the gateway and keeps the stream open)

Both call these functions, so a command behaves identically whichever path it
arrived on. Each returns the nav stack's own response message and lets
grpc.RpcError from the nav stack propagate; the caller decides how to report it.
"""
from __future__ import annotations

import logging
import os
from typing import Optional

from agent.mission_store import MissionStore
from agent.nav_client import NavClient

log = logging.getLogger(__name__)


class CommandExecutor:
    """Translates platform commands into nav-stack RPCs."""

    def __init__(self, nav_client: NavClient, mission_store: MissionStore) -> None:
        self._nav = nav_client
        self._store = mission_store

    def resolve_mission_file(self, mission_file: str, mission_json: Optional[str] = None) -> str:
        """Return the absolute path the nav stack should load.

        If the platform transmitted the mission JSON, write it to disk first
        (mission_file is then treated as the mission id). Otherwise mission_file
        is a pre-deployed file: absolute paths pass through, anything else is
        resolved inside the agent's missions dir.
        """
        if mission_json:
            return self._store.write(mission_file or "mission", mission_json)
        if os.path.isabs(mission_file):
            return mission_file
        return self._store.resolve(mission_file)

    def start_mission(self, mission_file: str, mission_json: Optional[str] = None):
        path = self.resolve_mission_file(mission_file, mission_json)
        log.info("StartMission: mission_file=%s", path)
        return self._nav.start_mission(path)

    def cancel_mission(self):
        log.info("CancelMission")
        return self._nav.cancel_mission()

    def emergency_stop(self, reason: str):
        log.warning("EmergencyStop (reason=%r)", reason)
        return self._nav.emergency_stop(reason)

    def clear_error(self, safety_acknowledged: bool):
        log.info("ClearError (safety_acknowledged=%s)", safety_acknowledged)
        return self._nav.clear_error(safety_acknowledged)
