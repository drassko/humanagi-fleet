"""The ground index, read back (F-15a design §4; plan items 2 and 24).

The publish job checks every node placed on the platform with the rule the
editor uses (`packages/shared/src/maps/editor/ground.ts`): a node is on
ground when its 0.5 m cell, or one of the 8 around it, has a level within
0.3 m of its z minus the robot's height. The layout is `grid.py`'s.
"""

from __future__ import annotations

import math
import struct
from dataclasses import dataclass

from humanagi_worker.maps.grid import GROUND_HEADER, GROUND_MAGIC

ON_GROUND_M = 0.3


@dataclass(frozen=True)
class GroundIndex:
    data: bytes
    origin_x: float
    origin_y: float
    cell_m: float
    sensor_height_m: float
    width: int
    height: int

    def levels(self, col: int, row: int) -> list[float]:
        if not (0 <= col < self.width and 0 <= row < self.height):
            return []
        (offset,) = struct.unpack_from(
            "<I", self.data, GROUND_HEADER.size + 4 * (row * self.width + col)
        )
        if offset == 0:
            return []
        (count,) = struct.unpack_from("<B", self.data, offset)
        return list(struct.unpack_from(f"<{count}f", self.data, offset + 1))

    def on_ground(self, x: float, y: float, z: float) -> bool:
        ground = z - self.sensor_height_m
        col = math.floor((x - self.origin_x) / self.cell_m)
        row = math.floor((y - self.origin_y) / self.cell_m)
        return any(
            abs(level - ground) <= ON_GROUND_M
            for dc in (-1, 0, 1)
            for dr in (-1, 0, 1)
            for level in self.levels(col + dc, row + dr)
        )


class GroundIndexError(ValueError):
    """The bytes are not a ground index of format 1."""


def read_ground_index(data: bytes) -> GroundIndex:
    if len(data) < GROUND_HEADER.size:
        raise GroundIndexError("shorter than its header")
    magic, fmt, _algo, ox, oy, cell, sensor, width, height = GROUND_HEADER.unpack_from(data)
    if magic != GROUND_MAGIC or fmt != 1:
        raise GroundIndexError("not a ground index (format 1)")
    if len(data) < GROUND_HEADER.size + 4 * width * height:
        raise GroundIndexError("cut short")
    return GroundIndex(data, ox, oy, cell, sensor, width, height)
