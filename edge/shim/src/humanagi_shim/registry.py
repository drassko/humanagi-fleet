"""The robot's map registry as a MapRegistry (F-18a design §2; assumption A8).

Reads /home/unitree/map_registry/maps.json read-only; it does not take the
navigation stack's maps.json.lock (a reader never blocks the writer, and the
writer lands the file by rename, so a read sees a whole file). The file's
exact shape is unconfirmed (A8): a list of entries, or an object with a
"maps" list; each entry's `map_id`, its .pcd name (`pcd_file`, `file` or
`pcd`) and its folder (`pcd_dir` or `dir`; the robot's map folder when absent).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from humanagi.robot.v1 import delivery_pb2

REGISTRY_LIMIT = 64
FIELD_LIMIT = 256
DEFAULT_PCD_DIR = "/home/unitree/map"


def _entries(data: Any) -> list[dict[str, Any]]:
    if isinstance(data, dict):
        data = data.get("maps", [])
    return [e for e in data if isinstance(e, dict)] if isinstance(data, list) else []


def _text(entry: dict[str, Any], *keys: str) -> str:
    for key in keys:
        value = entry.get(key)
        if isinstance(value, str) and value:
            return value
    return ""


def read_registry(path: Path) -> delivery_pb2.MapRegistry | None:
    """The registry message, or None when the file is missing or unreadable."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    out: list[delivery_pb2.MapRegistryEntry] = []
    for e in _entries(data):
        map_id = _text(e, "map_id")
        pcd = _text(e, "pcd_file", "file", "pcd")
        if not map_id or not pcd:
            continue
        folder = _text(e, "pcd_dir", "dir")
        if not folder:
            folder = str(Path(pcd).parent) if "/" in pcd else DEFAULT_PCD_DIR
        out.append(
            delivery_pb2.MapRegistryEntry(
                map_id=map_id[:FIELD_LIMIT],
                pcd_file=Path(pcd).name[:FIELD_LIMIT],
                pcd_dir=folder[:FIELD_LIMIT],
            )
        )
    return delivery_pb2.MapRegistry(
        entries=out[:REGISTRY_LIMIT], truncated=len(out) > REGISTRY_LIMIT
    )


def registry_mtime(path: Path) -> float | None:
    try:
        return path.stat().st_mtime
    except OSError:
        return None
