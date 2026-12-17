"""Free space below the agent's upload queue (F-41, Technical Plan §9).

Captures are not uploaded until the robot software rework, so they pile up
on the robot. Every 60 s the shim reads the free space of the filesystem
holding QUEUE_DIR and the size of QUEUE_DIR/pending; below the floor it logs
shim.disk_low, at most once an hour while space stays low. A v1 module.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Callable

CHECK_S = 60.0
REPEAT_S = 3600.0


def free_bytes(path: Path) -> int:
    stats = os.statvfs(str(path))
    return stats.f_bavail * stats.f_frsize


def tree_bytes(path: Path) -> int:
    total = 0
    if not path.is_dir():
        return 0
    for root, _dirs, files in os.walk(str(path)):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                continue
    return total


class DiskWatch:
    def __init__(
        self,
        queue_dir: Path,
        floor_bytes: int,
        warn: Callable[[int, int], None],
        now: Callable[[], float],
        free: Callable[[Path], int] = free_bytes,
    ) -> None:
        self._queue_dir = queue_dir
        self._floor = floor_bytes
        self._warn = warn
        self._now = now
        self._free = free
        self._last_warned: float | None = None

    def check(self) -> bool:
        """One check; returns whether space is below the floor."""
        target = self._queue_dir if self._queue_dir.exists() else self._queue_dir.parent
        try:
            free = self._free(target)
        except OSError:
            return False
        if free >= self._floor:
            self._last_warned = None
            return False
        now = self._now()
        if self._last_warned is None or now - self._last_warned >= REPEAT_S:
            self._last_warned = now
            self._warn(free, tree_bytes(self._queue_dir / "pending"))
        return True
