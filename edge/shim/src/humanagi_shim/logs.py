"""Structured JSON logs (F-41, Technical Plan §9).

A Python 3.8 port of workers/worker/src/humanagi_worker/logging.py: the same
field names (service, request_id, correlation_id, tenant_id, robot_id), the
same rule for secret keys, and the same redaction (ADR-0025, rule 15).

Every line is one event from the catalogue below, logged through `event()`.
The shim never passes the robot secret, a private key or the agent's API key
to a log call; redaction is a second guard.
"""

from __future__ import annotations

import dataclasses
import json
import logging
import sys
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Mapping, TextIO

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
CONTEXT_KEYS = ("request_id", "correlation_id", "tenant_id", "robot_id")
RESERVED_KEYS = frozenset({"time", "level", "service", "message", "exception", *CONTEXT_KEYS})
REDACTED = "[redacted]"
SERVICE = "shim"

# The log events and the fields each may carry, beyond service and robot_id.
EVENTS: dict[str, list[str]] = {
    "shim.started": ["version", "boot_id"],
    "shim.stopping": [],
    "shim.pin_set": [],
    "shim.pin_mismatch": [],
    "agent.connected": ["agent_version"],
    "agent.disconnected": ["agent_version"],
    "link.connected": ["reason"],
    "link.dropped": ["reason"],
    "link.unknown_body": ["field"],
    "command.answered": ["command_id", "verb", "state", "reject_reason", "run_id"],
    # F-18a: a delivery offer answered (WRITTEN or REJECTED with its reason).
    "delivery.answered": ["delivery_id", "state", "reason"],
    "agent.sync_ignored": ["kind"],
    "shim.disk_low": ["free_bytes", "pending_bytes"],
    "shim.error": ["where", "error"],
}


def is_secret_key(key: object) -> bool:
    k = str(key).lower()
    return any(part in k for part in SECRET_KEY_PARTS)


def redact(value: Any) -> Any:
    """Returns a copy with every secret key replaced, at any depth."""
    return _redact(value, set())


def _redact(value: Any, seen: set[int]) -> Any:
    if value is None or isinstance(value, (str, int, float, bool, Enum)):
        return value
    if id(value) in seen:
        return "[circular]"
    if isinstance(value, Mapping):
        seen.add(id(value))
        return {k: (REDACTED if is_secret_key(k) else _redact(v, seen)) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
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
            "time": datetime.fromtimestamp(record.created, timezone.utc).isoformat(),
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
        fields = getattr(record, "fields", None)
        if isinstance(fields, Mapping):
            for key, value in redact(fields).items():
                line[f"field_{key}" if key in RESERVED_KEYS else key] = value
        return json.dumps(line, default=str)


def create_logger(stream: TextIO | None = None, level: str = "INFO") -> logging.Logger:
    logger = logging.getLogger(f"humanagi.{SERVICE}")
    logger.handlers.clear()
    handler = logging.StreamHandler(stream or sys.stdout)
    handler.setFormatter(JsonFormatter(SERVICE))
    logger.addHandler(handler)
    logger.setLevel(level)
    logger.propagate = False
    return logger


class EventLog:
    """Logs catalogue events only, with only the fields the catalogue lists."""

    def __init__(self, logger: logging.Logger, robot_id: str = "") -> None:
        self._logger = logger
        self.robot_id = robot_id

    def event(self, name: str, level: int = logging.INFO, **fields: Any) -> None:
        allowed = EVENTS.get(name)
        if allowed is None:
            raise ValueError(f"unknown log event {name}")
        kept = {k: v for k, v in fields.items() if k in allowed and v is not None}
        extra: dict[str, Any] = {"fields": {"event": name, **kept}}
        if self.robot_id:
            extra["robot_id"] = self.robot_id
        self._logger.log(level, name, extra=extra)
