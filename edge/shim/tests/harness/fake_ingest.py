# Synthetic test data (CLAUDE.md §5.2).
"""A Python stand-in for ingest's Fetch, for the shim's integration tests (F-18a, §9).

Serves the files of offered deliveries in chunks of up to 1 MiB, as the real
Ingest.Fetch does; anything not offered is NOT_FOUND. It shares FakeLink's
gRPC server (and so its port and certificate): the shim is pointed at it with
INGEST_ADDR.
"""

from __future__ import annotations

import hashlib
import threading
from collections.abc import Iterator
from typing import Any

import grpc
from humanagi.robot.v1 import ingest_pb2, ingest_pb2_grpc

CHUNK = 1024 * 1024


class FakeIngest(ingest_pb2_grpc.IngestServicer):
    def __init__(self) -> None:
        self._files: dict[tuple[str, bytes], bytes] = {}
        self._lock = threading.Lock()
        self.fetches: list[tuple[str, str]] = []

    def offer(self, delivery_id: str, files: list[bytes]) -> None:
        with self._lock:
            for data in files:
                self._files[(delivery_id, hashlib.sha256(data).digest())] = data

    def Upload(self, request_iterator: Iterator[Any], context: Any) -> Iterator[Any]:
        context.abort(grpc.StatusCode.UNIMPLEMENTED, "uploads are not faked here")
        return iter(())

    def Fetch(
        self, request: ingest_pb2.FetchRequest, context: Any
    ) -> Iterator[ingest_pb2.FetchChunk]:
        with self._lock:
            self.fetches.append((request.delivery_id, request.sha256.hex()))
            data = self._files.get((request.delivery_id, bytes(request.sha256)))
        if data is None:
            context.abort(grpc.StatusCode.NOT_FOUND, "not_offered")
        assert data is not None
        count = max(1, -(-len(data) // CHUNK))
        for index in range(request.from_index, count):
            part = data[index * CHUNK : (index + 1) * CHUNK]
            yield ingest_pb2.FetchChunk(
                index=index,
                data=part,
                sha256=hashlib.sha256(part).digest(),
                last=index == count - 1,
            )
