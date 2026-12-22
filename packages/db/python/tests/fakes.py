"""A fake pool and connection for the unit tests: they record statements, no database."""

from __future__ import annotations

from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any

import psycopg

from humanagi_db import tenant


@dataclass
class Statement:
    sql: str
    params: tuple[Any, ...] | None
    prepare: bool | None


Responder = Callable[[str, tuple[Any, ...] | None], list[dict[str, Any]] | None]


class FakeCursor:
    def __init__(self, conn: FakeConnection) -> None:
        self._conn = conn
        self._rows: list[dict[str, Any]] | None = None

    def __enter__(self) -> FakeCursor:
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def execute(
        self, sql: str, params: Sequence[Any] | None = None, *, prepare: bool | None = None
    ) -> None:
        args = None if params is None else tuple(params)
        self._conn.statements.append(Statement(sql, args, prepare))
        self._rows = self._conn.respond(sql, args)

    @property
    def description(self) -> object:
        return None if self._rows is None else ()

    def fetchall(self) -> list[dict[str, Any]]:
        return list(self._rows or [])


@dataclass
class FakeConnection:
    """Answers the entry point's own statements; `responder` answers the rest."""

    wrote: bool = False
    heads: list[int] = field(default_factory=lambda: [0, 0])
    responder: Responder | None = None
    fail_on: str | None = None
    fail_with: BaseException | None = None
    statements: list[Statement] = field(default_factory=list)
    closed: bool = False
    broken: bool = False
    cancelled: int = 0

    def cursor(self, row_factory: object = None) -> FakeCursor:
        return FakeCursor(self)

    def close(self) -> None:
        self.closed = True

    def cancel_safe(self) -> None:
        self.cancelled += 1

    def respond(self, sql: str, params: tuple[Any, ...] | None) -> list[dict[str, Any]] | None:
        if self.fail_on is not None and sql.startswith(self.fail_on):
            raise self.fail_with or psycopg.DatabaseError("refused")
        if sql == tenant.HEAD_SEQ:
            head = self.heads.pop(0) if len(self.heads) > 1 else self.heads[0]
            return [{"seq": str(head)}]
        if sql == tenant.WROTE:
            return [{"wrote": self.wrote}]
        if sql == tenant.APPEND:
            return [{"seq": "1"}]
        if self.responder is not None:
            rows = self.responder(sql, params)
            if rows is not None:
                return rows
        if sql.startswith("SELECT"):
            return []
        return None

    def sql(self) -> list[str]:
        return [s.sql for s in self.statements]


class FakePool:
    def __init__(self, conn: FakeConnection | None = None) -> None:
        self.conn = conn or FakeConnection()
        self.out = 0

    def getconn(self) -> FakeConnection:
        self.out += 1
        return self.conn

    def putconn(self, conn: FakeConnection) -> None:
        self.out -= 1

    @contextmanager
    def connection(self) -> Iterator[FakeConnection]:
        conn = self.getconn()
        try:
            yield conn
        finally:
            self.putconn(conn)


class FakePgError(psycopg.Error):
    """A psycopg error with a chosen SQLSTATE and hint."""

    def __init__(self, sqlstate: str, hint: str | None = None) -> None:
        self._fake_sqlstate = sqlstate
        self._fake_hint = hint
        super().__init__(f"{sqlstate} {hint}")

    @property  # type: ignore[override]
    def sqlstate(self) -> str:
        return self._fake_sqlstate

    @property
    def diag(self) -> Any:  # type: ignore[override]
        return SimpleNamespace(message_hint=self._fake_hint)
