"""
mission_sync_server.py — Mission/pose-graph file sync (platform pull).

Implements the MissionSync gRPC service. The platform (API Gateway) calls
SyncMissions to discover the mission and pose-graph JSON files authored on the
robot. These are plain filesystem reads — read-only and local to the agent;
they are NOT delegated to the nav stack.

Source dirs come from config (SYNC_MISSIONS_DIR / SYNC_POSES_DIR), matching the
layout the legacy sync_missions.sh rsync'd from (/home/unitree/missions, /poses).
"""
from __future__ import annotations

import logging

from agent.config import Config
from agent.mission_files import iter_sync_files

log = logging.getLogger(__name__)


def _import_stubs():
    import mission_sync_pb2 as sync_pb2  # type: ignore[import]
    import mission_sync_pb2_grpc as sync_grpc  # type: ignore[import]
    return sync_pb2, sync_grpc


class MissionSyncServicer:
    """Implements MissionSyncServicer — streams mission + pose JSON files."""

    def __init__(self, cfg: Config) -> None:
        self._cfg = cfg
        self._sync_pb2, _ = _import_stubs()

    def SyncMissions(self, request, context):
        # Same reader the CommandChannel sync_missions command uses.
        for f in iter_sync_files(self._cfg.sync_missions_dir, self._cfg.sync_poses_dir):
            yield self._sync_pb2.SyncedFile(kind=f.kind, name=f.name, content=f.content)
