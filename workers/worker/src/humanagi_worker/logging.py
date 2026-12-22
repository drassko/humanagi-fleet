"""Structured JSON logging shared by the Python workers (CLAUDE.md §5.3).

Field names match the TypeScript services: service, request_id, correlation_id,
tenant_id, robot_id. Secret values are never written (rule 15).
"""

from __future__ import annotations

import dataclasses
import json
import logging
import sys
import uuid
from collections.abc import Mapping, MutableMapping
from datetime import UTC, datetime
from enum import Enum
from typing import TYPE_CHECKING, Any, TextIO

if TYPE_CHECKING:
    from humanagi_db import ClaimedJob

# A key is redacted when its lower-cased name contains any of these fragments,
# so "Authorization", "access_token", "client_secret" and "x-api-key" are covered.
# packages/shared (TypeScript) uses the same list and rule.
SECRET_KEY_PARTS = (
    "authorization",
    "password",
    "secret",
    "token",
    "cookie",
    "api_key",
    "api-key",
    "apikey",
)
# job_id, queue, attempt and loop: the worker's jobs and loops (F-20a).
CONTEXT_KEYS = (
    "request_id",
    "correlation_id",
    "tenant_id",
    "robot_id",
    "job_id",
    "queue",
    "attempt",
    "loop",
)
# Keys the formatter writes itself; a payload field with one of these names is
# written as "field_<name>" so it cannot replace them.
RESERVED_KEYS = frozenset({"time", "level", "service", "message", "exception", *CONTEXT_KEYS})
REDACTED = "[redacted]"


def is_secret_key(key: object) -> bool:
    k = str(key).lower()
    return any(part in k for part in SECRET_KEY_PARTS)


def redact(value: Any) -> Any:
    """Return a copy with every secret key replaced, at any depth.

    Walks mappings, lists and tuples, dataclass instances (their fields), and
    other objects with a ``__dict__`` (their attributes, e.g. an exception
    carrying request headers). Enums, primitives and slotted types such as
    datetime or UUID are kept and written with ``str()``.
    """
    return _redact(value, set())


def _redact(value: Any, seen: set[int]) -> Any:
    if value is None or isinstance(value, str | int | float | bool | Enum):
        return value
    if id(value) in seen:
        return "[circular]"
    if isinstance(value, Mapping):
        seen.add(id(value))
        return {k: (REDACTED if is_secret_key(k) else _redact(v, seen)) for k, v in value.items()}
    if isinstance(value, list | tuple):
        seen.add(id(value))
        return [_redact(v, seen) for v in value]
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        seen.add(id(value))
        return {
            f.name: (REDACTED if is_secret_key(f.name) else _redact(getattr(value, f.name), seen))
            for f in dataclasses.fields(value)
        }
    if not isinstance(value, type) and hasattr(value, "__dict__"):
        seen.add(id(value))
        attrs = _redact(vars(value), seen)
        if isinstance(value, BaseException):
            return {"type": type(value).__name__, "message": str(value), **attrs}
        return attrs
    return value


class JsonFormatter(logging.Formatter):
    def __init__(self, service: str) -> None:
        super().__init__()
        self.service = service

    def format(self, record: logging.LogRecord) -> str:
        line: dict[str, Any] = {
            "time": datetime.fromtimestamp(record.created, UTC).isoformat(),
            "level": record.levelname.lower(),
            "service": self.service,
            "message": record.getMessage(),
        }
        for key in CONTEXT_KEYS:
            value = getattr(record, key, None)
            if value is not None:
                line[key] = redact(value)
        if record.exc_info:
            line["exception"] = self.formatException(record.exc_info)
        elif record.stack_info:
            line["exception"] = self.formatStack(record.stack_info)
        fields = getattr(record, "fields", None)
        if isinstance(fields, Mapping):
            for key, value in redact(fields).items():
                line[f"field_{key}" if key in RESERVED_KEYS else key] = value
        return json.dumps(line, default=str)


def create_logger(
    service: str, stream: TextIO | None = None, level: str = "info"
) -> logging.Logger:
    logger = logging.getLogger(f"humanagi.{service}")
    logger.handlers.clear()
    handler = logging.StreamHandler(stream or sys.stdout)
    handler.setFormatter(JsonFormatter(service))
    logger.addHandler(handler)
    logger.setLevel(level.upper())
    logger.propagate = False
    return logger


def correlation_id(incoming: str | None = None) -> str:
    """Keep an incoming correlation ID, or create one when there is none."""
    return incoming if incoming and incoming.strip() else str(uuid.uuid4())


class JobLogger(logging.LoggerAdapter[logging.Logger]):
    """Adds the job context to every call and keeps the call's own `extra`.

    The standard LoggerAdapter replaces a call's `extra` (Python < 3.13), which
    would drop `fields`. The job context wins over a call's context keys.
    """

    def process(
        self, msg: Any, kwargs: MutableMapping[str, Any]
    ) -> tuple[Any, MutableMapping[str, Any]]:
        kwargs["extra"] = {**kwargs.get("extra", {}), **(self.extra or {})}
        return msg, kwargs


def bind_job(logger: logging.Logger, job: ClaimedJob) -> JobLogger:
    """A logger that carries the claimed job's context on every line (F-20a §11).

    The correlation ID comes from the claim, never from the payload, and the
    payload itself is never logged.
    """
    return JobLogger(
        logger,
        {
            "job_id": job.job_id,
            "queue": job.queue,
            "attempt": job.attempt,
            "tenant_id": job.tenant_id,
            "correlation_id": job.correlation_id,
        },
    )


def bind_loop(logger: logging.Logger, loop: str) -> JobLogger:
    """A logger that carries a loop's name on every line."""
    return JobLogger(logger, {"loop": loop})


def event(
    log: logging.Logger | JobLogger, name: str, level: int = logging.INFO, **fields: Any
) -> None:
    """One event line: the message and the `event` field are both `name`.

    Fields named like a context key (job_id, tenant_id, queue, …) are written
    as those keys; a bound logger's own context wins over them.
    """
    context = {key: fields.pop(key) for key in list(fields) if key in CONTEXT_KEYS}
    log.log(level, name, extra={**context, "fields": {"event": name, **fields}})
