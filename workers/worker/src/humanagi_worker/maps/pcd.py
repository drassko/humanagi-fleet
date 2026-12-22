"""The worker's PCD reader (F-13 design §3, §7).

Reads a PCD v0.7 file with `FIELDS x y z`, float32 and `DATA binary` in one
streamed pass, computing its SHA-256 and size as it goes, and refuses
anything else with the reason `pcd_invalid`. The header rules match the
console's reader (`packages/shared/src/maps/pcd-header.ts`). ASCII and
`binary_compressed` files are refused: every sample is `DATA binary`.
"""

from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass, field
from typing import BinaryIO

import numpy as np
from numpy.typing import NDArray

HEADER_MAX_BYTES = 4096
"""How many leading bytes may hold the header (PCD_HEADER_MAX_BYTES in TypeScript)."""

MIN_POINTS = 10_000
POINT_BYTES = 12
READ_BLOCK_BYTES = 8 * 1024 * 1024

EXPECTED = {
    "VERSION": "0.7",
    "FIELDS": "x y z",
    "SIZE": "4 4 4",
    "TYPE": "F F F",
    "COUNT": "1 1 1",
    "DATA": "binary",
}


class PcdRefused(Exception):  # noqa: N818 - the import's failure, not a crash
    """The file is not a cloud the platform accepts; `reason` is the import's failure reason."""

    def __init__(self, reason: str, detail: str) -> None:
        super().__init__(f"{reason}: {detail}")
        self.reason = reason
        self.detail = detail


@dataclass(frozen=True)
class PointCloud:
    points: NDArray[np.float32] = field(repr=False)
    """(N, 3) x, y, z in the map frame, metres."""
    header: dict[str, str]
    size: int
    sha256: str
    """Hex digest of the whole file."""

    @property
    def count(self) -> int:
        return int(self.points.shape[0])

    def bounds(self) -> dict[str, float]:
        lo = self.points.min(axis=0)
        hi = self.points.max(axis=0)
        return {
            "min_x": float(lo[0]),
            "min_y": float(lo[1]),
            "min_z": float(lo[2]),
            "max_x": float(hi[0]),
            "max_y": float(hi[1]),
            "max_z": float(hi[2]),
        }


def parse_header(head: bytes) -> tuple[dict[str, str], int, int]:
    """The header's fields, the data offset and the point count; PcdRefused otherwise."""
    text = head[:HEADER_MAX_BYTES].decode("latin-1")
    fields: dict[str, str] = {}
    offset = 0
    while True:
        end = text.find("\n", offset)
        if end < 0:
            raise PcdRefused("pcd_invalid", "no DATA line in the first 4 KiB")
        line = text[offset:end].strip()
        offset = end + 1
        if line == "" or line.startswith("#"):
            continue
        key, _, value = line.partition(" ")
        fields[key] = value.strip()
        if key == "DATA":
            break
    for key, value in EXPECTED.items():
        got = fields.get(key)
        if got != value:
            raise PcdRefused("pcd_invalid", f"{key} is {got or 'missing'}, expected {value}")
    try:
        width = int(fields.get("WIDTH", ""))
        height = int(fields.get("HEIGHT", ""))
        points = int(fields.get("POINTS", ""))
    except ValueError:
        raise PcdRefused("pcd_invalid", "WIDTH, HEIGHT or POINTS is not an integer") from None
    if points < 1:
        raise PcdRefused("pcd_invalid", "POINTS is not a positive integer")
    if width * height != points:
        raise PcdRefused("pcd_invalid", "POINTS is not WIDTH × HEIGHT")
    return fields, offset, points


def read_pcd(stream: BinaryIO, *, min_points: int = MIN_POINTS) -> PointCloud:
    """Reads the whole stream once: header, points, SHA-256 and size."""
    digest = hashlib.sha256()
    head = _read_at_most(stream, HEADER_MAX_BYTES)
    digest.update(head)
    fields, offset, count = parse_header(head)
    expected = count * POINT_BYTES
    buffer = bytearray(head[offset:])
    total = len(head)
    if len(buffer) > expected:
        raise PcdRefused("pcd_invalid", "more bytes than POINTS promises")
    while True:
        block = stream.read(READ_BLOCK_BYTES)
        if not block:
            break
        digest.update(block)
        total += len(block)
        if len(buffer) + len(block) > expected:
            raise PcdRefused("pcd_invalid", "more bytes than POINTS promises")
        buffer.extend(block)
    if len(buffer) != expected:
        raise PcdRefused("pcd_invalid", f"{len(buffer)} data bytes, POINTS promises {expected}")
    # A view over the buffer, not a copy: the points are held once.
    points = np.frombuffer(buffer, dtype="<f4").reshape(count, 3)
    if not np.isfinite(points).all():
        raise PcdRefused("pcd_invalid", "NaN or infinite coordinates")
    if count < min_points:
        raise PcdRefused("pcd_invalid", f"{count} points, at least {min_points} are needed")
    return PointCloud(points, fields, total, digest.hexdigest())


def _read_at_most(stream: BinaryIO, limit: int) -> bytes:
    parts: list[bytes] = []
    got = 0
    while got < limit:
        chunk = stream.read(limit - got)
        if not chunk:
            break
        parts.append(chunk)
        got += len(chunk)
    return b"".join(parts)


def is_finite(value: float) -> bool:
    return math.isfinite(value)
