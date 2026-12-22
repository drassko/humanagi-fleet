"""Fakes for the map job tests: an in-memory object store and a recording database.

Synthetic test data (CLAUDE.md §5.2): IDs, keys and hashes; the point clouds
and graphs are the real reduced fixtures.
"""

from __future__ import annotations

import io
import re
from collections.abc import Callable
from typing import Any

from minio.error import S3Error


def s3_error(code: str) -> S3Error:
    return S3Error(None, code, code, "resource", "request-id", "host-id")  # type: ignore[arg-type]


class Stream(io.BytesIO):
    def release_conn(self) -> None:
        return None


class MemoryStore:
    """The ObjectStore methods the map jobs use, over a dict."""

    def __init__(self, objects: dict[str, bytes] | None = None) -> None:
        self.objects = dict(objects or {})
        self.calls: list[tuple[str, str]] = []
        self.fail_delete: set[str] = set()

    def copy(self, src: str, dst: str) -> None:
        self.calls.append(("copy", dst))
        if src not in self.objects:
            raise s3_error("NoSuchKey")
        self.objects[dst] = self.objects[src]

    def get_stream(self, key: str) -> Stream:
        self.calls.append(("get", key))
        if key not in self.objects:
            raise s3_error("NoSuchKey")
        return Stream(self.objects[key])

    def put(self, key: str, stream: Any, size: int, content_type: str = "") -> None:
        self.calls.append(("put", key))
        data = stream.read()
        assert len(data) == size
        self.objects[key] = data

    def delete(self, key: str) -> None:
        self.calls.append(("delete", key))
        if key in self.fail_delete:
            raise s3_error("InternalError")
        self.objects.pop(key, None)


Responder = Callable[[str, tuple[Any, ...]], list[dict[str, Any]] | None]


class RecordingQ:
    def __init__(self, db: RecordingDb) -> None:
        self._db = db

    def query(self, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        self._db.calls.append((_name(sql), params))
        rows = self._db.responder(sql, params)
        return rows or []

    def enqueue(self, queue: str, data: dict[str, Any], **options: Any) -> str:
        self._db.calls.append(("enqueue", (queue, data, options)))
        return "9b000000-0000-4000-8000-000000000001"


class RecordingDb:
    """TenantDb.tx over a responder; records each statement's first words and each tx's options."""

    def __init__(self, responder: Responder) -> None:
        self.responder = responder
        self.calls: list[tuple[str, Any]] = []
        self.txs: list[dict[str, Any]] = []

    def tx(self, ctx: Any, fn: Callable[[RecordingQ], Any], **kwargs: Any) -> Any:
        self.txs.append(kwargs)
        self.calls.append(("BEGIN", kwargs.get("read_only", False)))
        value = fn(RecordingQ(self))
        self.calls.append(("COMMIT", None))
        return value

    def names(self) -> list[str]:
        return [c[0] for c in self.calls]


class RecordingJobs:
    def __init__(self, db: RecordingDb) -> None:
        self._db = db

    def complete(self, q: RecordingQ, job: Any) -> None:
        self._db.calls.append(("job_complete", None))

    def payload(self, q: RecordingQ, job: Any) -> dict[str, Any]:
        return {}


def _name(sql: str) -> str:
    """A short name for a statement: the function it calls, or its first words."""
    m = re.search(r"app\.([a-z_]+)\(", sql)
    if m:
        return m.group(1)
    return " ".join(sql.split()[:3])
