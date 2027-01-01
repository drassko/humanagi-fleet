"""The mission inventory (F-41, Technical Plan §7).

Lists MISSIONS_DIR/*.json except index.json, sorted by name, with each
file's size and SHA-256; at most 200 entries, `truncated` when there are more
(F-06 §2). F-18a: the shim's own `humanagi-` files come first, so the robot's
files never push a delivered mission out of the list. The gate rejects a name with a path separator as INVALID before it
reaches this module.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from pathlib import Path

INVENTORY_LIMIT = 200


@dataclass(frozen=True)
class MissionFile:
    name: str
    size_bytes: int
    sha256: bytes

    @property
    def sha256_hex(self) -> str:
        return self.sha256.hex()


def _hash(path: Path) -> tuple[int, bytes]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            digest.update(chunk)
            size += len(chunk)
    return size, digest.digest()


class Inventory:
    def __init__(self, missions_dir: Path) -> None:
        self.missions_dir = missions_dir
        self._files: list[MissionFile] = []
        self._truncated = False

    @property
    def files(self) -> list[MissionFile]:
        return list(self._files)

    @property
    def truncated(self) -> bool:
        return self._truncated

    def scan(self) -> bool:
        """Rescans the folder; returns whether the listed files changed."""
        names: list[str] = []
        if self.missions_dir.is_dir():
            names = sorted(
                (
                    p.name
                    for p in self.missions_dir.iterdir()
                    if p.is_file() and p.suffix == ".json" and p.name != "index.json"
                ),
                key=lambda n: (not n.startswith("humanagi-"), n),
            )
        files: list[MissionFile] = []
        for name in names[:INVENTORY_LIMIT]:
            try:
                size, digest = _hash(self.missions_dir / name)
            except OSError:
                continue
            files.append(MissionFile(name, size, digest))
        truncated = len(names) > INVENTORY_LIMIT
        changed = files != self._files or truncated != self._truncated
        self._files, self._truncated = files, truncated
        return changed

    def listed(self, name: str) -> MissionFile | None:
        for f in self._files:
            if f.name == name:
                return f
        return None

    def hash_now(self, name: str) -> MissionFile | None:
        """Hashes one file at dispatch time; None if it cannot be read."""
        try:
            size, digest = _hash(self.missions_dir / name)
        except OSError:
            return None
        return MissionFile(name, size, digest)

    def path_of(self, name: str) -> str:
        return str((self.missions_dir / name).resolve())
