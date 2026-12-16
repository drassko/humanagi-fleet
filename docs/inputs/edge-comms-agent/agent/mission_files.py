"""
mission_files.py — Reads the mission + pose-graph files the platform syncs.

Shared by MissionSync.SyncMissions (inbound, legacy) and the CommandChannel
sync_missions command (outbound), so both send exactly the same file set.
Plain, read-only filesystem reads — never delegated to the nav stack.
"""
from __future__ import annotations

import logging
import os
from typing import Iterator, NamedTuple

log = logging.getLogger(__name__)

# mission_sync.v1.FileKind values (mission_sync.proto).
KIND_MISSION = 1
KIND_POSE_GRAPH = 2


class SyncSource(NamedTuple):
    kind: int
    name: str
    content: bytes


def iter_sync_files(missions_dir: str, poses_dir: str) -> Iterator[SyncSource]:
    """Every *.json mission, then every *.json pose graph (index.json skipped)."""
    yield from _iter_dir(missions_dir, KIND_MISSION)
    yield from _iter_dir(poses_dir, KIND_POSE_GRAPH)


def _iter_dir(directory: str, kind: int) -> Iterator[SyncSource]:
    if not os.path.isdir(directory):
        log.warning("MissionSync: source dir missing, skipping: %s", directory)
        return

    count = 0
    for name in sorted(os.listdir(directory)):
        if not name.endswith(".json") or name == "index.json":
            continue
        path = os.path.join(directory, name)
        if not os.path.isfile(path):
            continue
        try:
            with open(path, "rb") as f:
                content = f.read()
        except OSError as exc:
            log.error("MissionSync: failed to read %s: %s", path, exc)
            continue
        count += 1
        yield SyncSource(kind, name, content)

    log.info("MissionSync: read %d file(s) from %s", count, directory)
