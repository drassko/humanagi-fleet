"""
mission_store.py — Mission file management.

The platform sends mission JSON content to the Edge Comms Agent.
This module writes it to disk so the nav stack can load it by path.
"""
from __future__ import annotations

import logging
import os

log = logging.getLogger(__name__)


class MissionStore:
    """Manages mission JSON files on disk."""

    def __init__(self, missions_dir: str) -> None:
        self._dir = missions_dir
        os.makedirs(missions_dir, exist_ok=True)
        log.info("MissionStore initialised (dir=%s)", missions_dir)

    def write(self, mission_id: str, mission_json: str) -> str:
        """
        Write mission JSON to disk.

        Returns the absolute file path that can be passed directly to
        the nav stack's StartMission RPC.
        """
        path = self._path_for(mission_id)
        with open(path, "w", encoding="utf-8") as f:
            f.write(mission_json)
        log.info("MissionStore: wrote mission file %s (%d bytes)", path, len(mission_json))
        return path

    def resolve(self, mission_id: str) -> str:
        """
        Return the absolute path for a mission ID.

        Used when the mission file was pre-deployed to the robot rather
        than transmitted at StartMission time.
        """
        return self._path_for(mission_id)

    def _path_for(self, mission_id: str) -> str:
        # Sanitise: strip path separators so platform can't escape the dir.
        safe_id = os.path.basename(mission_id)
        return os.path.join(self._dir, f"{safe_id}.json")
