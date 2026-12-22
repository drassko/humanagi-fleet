"""The PCD reader on the real fixtures and every refusal of §3 (F-13 plan P4)."""

from __future__ import annotations

import hashlib
import io
import struct
from pathlib import Path

import numpy as np
import pytest

from humanagi_worker.maps.pcd import PcdRefused, read_pcd


def header(points: int, **over: str) -> bytes:
    fields = {
        "VERSION": "0.7",
        "FIELDS": "x y z",
        "SIZE": "4 4 4",
        "TYPE": "F F F",
        "COUNT": "1 1 1",
        "WIDTH": str(points),
        "HEIGHT": "1",
        "VIEWPOINT": "0 0 0 1 0 0 0",
        "POINTS": str(points),
        "DATA": "binary",
        **over,
    }
    lines = ["# .PCD v0.7 - synthetic test file"] + [f"{k} {v}" for k, v in fields.items()]
    return ("\n".join(lines) + "\n").encode("latin-1")


def synthetic(points: int = 10_000, **over: str) -> bytes:
    """A synthetic cloud (CLAUDE.md §5.2: no physics is asserted on it)."""
    rng = np.random.default_rng(7)
    xyz = rng.uniform(-5, 5, size=(points, 3)).astype("<f4")
    return header(points, **over) + xyz.tobytes()


@pytest.mark.parametrize(("site", "points"), [("site-a", 320_333), ("site-c", 138_882)])
def test_reads_the_fixtures(map_fixtures: Path, site: str, points: int) -> None:
    data = (map_fixtures / site / "cloud.pcd").read_bytes()
    cloud = read_pcd(io.BytesIO(data))
    assert cloud.count == points
    assert cloud.size == len(data)
    assert cloud.sha256 == hashlib.sha256(data).hexdigest()
    assert cloud.header["DATA"] == "binary"
    b = cloud.bounds()
    assert b["min_x"] < b["max_x"] and b["min_z"] < b["max_z"]


def test_reads_in_blocks_smaller_than_the_file() -> None:
    data = synthetic(20_000)

    class Trickle(io.BytesIO):
        def read(self, n: int | None = -1) -> bytes:
            return super().read(min(n if n and n > 0 else 1 << 20, 1000))

    assert read_pcd(Trickle(data)).count == 20_000


@pytest.mark.parametrize(
    ("data", "fragment"),
    [
        (synthetic(DATA="ascii"), "DATA is ascii"),
        (synthetic(DATA="binary_compressed"), "DATA is binary_compressed"),
        (synthetic(FIELDS="x y z intensity"), "FIELDS"),
        (synthetic(SIZE="8 8 8"), "SIZE"),
        (synthetic(TYPE="I I I"), "TYPE"),
        (synthetic(COUNT="1 1 2"), "COUNT"),
        (synthetic(VERSION=".7"), "VERSION"),
        (synthetic(WIDTH="100"), "WIDTH × HEIGHT"),
        (synthetic(POINTS="ten"), "not an integer"),
        (synthetic()[:-12], "data bytes"),
        (synthetic() + b"\x00" * 12, "more bytes"),
        (synthetic(9_999), "at least 10000"),
        (b"VERSION 0.7\n" * 400, "no DATA line"),
    ],
)
def test_refuses_what_the_platform_does_not_accept(data: bytes, fragment: str) -> None:
    with pytest.raises(PcdRefused) as caught:
        read_pcd(io.BytesIO(data))
    assert caught.value.reason == "pcd_invalid"
    assert fragment in caught.value.detail


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf")])
def test_refuses_nan_and_infinite_coordinates(bad: float) -> None:
    data = bytearray(synthetic())
    offset = len(data) - 12
    data[offset : offset + 4] = struct.pack("<f", bad)
    with pytest.raises(PcdRefused, match="NaN or infinite"):
        read_pcd(io.BytesIO(bytes(data)))
