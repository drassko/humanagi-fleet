"""The container's health check: `python -m humanagi_worker.health` (F-20a §2).

Exits 0 when the supervisor's heartbeat file is younger than 15 s, otherwise 1.
"""

from __future__ import annotations

import sys
import time
from pathlib import Path

from humanagi_worker.supervisor import HEALTHY_WITHIN_S, HEARTBEAT_PATH


def check(path: Path = HEARTBEAT_PATH, now: float | None = None) -> bool:
    try:
        written = float(path.read_text().strip())
    except (OSError, ValueError):
        return False
    now = time.time() if now is None else now
    return 0 <= now - written <= HEALTHY_WITHIN_S


if __name__ == "__main__":
    sys.exit(0 if check() else 1)
