"""The worker's configuration, read from the environment (F-20a Technical Plan §2).

Every variable has a default except the secrets. A missing or invalid value
stops startup with a message that names the variable, never a secret's value.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

LOG_LEVELS = ("debug", "info", "warning", "error")


class ConfigError(Exception):
    """The environment is missing a value or holds an invalid one."""


@dataclass(frozen=True)
class Config:
    db_host: str
    db_port: int
    db_name: str
    db_user: str
    db_password: str = field(repr=False)
    tls_dir: Path
    s3_endpoint: str
    s3_region: str
    s3_bucket: str
    s3_access_key: str = field(repr=False)
    s3_secret_key: str = field(repr=False)
    concurrency: int
    stop_grace_s: float
    log_level: str
    test_hooks: bool
    map_sensor_height_m: float | None = None
    """The A2-W LiDAR's height, to cross-check each map's measured one (F-13 §8); optional."""
    plan_slots: int = 1
    """Slots that claim only plan.route, on their own connection (F-16 §9); 1 or 2."""

    @property
    def ca_file(self) -> Path:
        return self.tls_dir / "ca.pem"

    @property
    def s3_host_port(self) -> str:
        """The endpoint without its scheme, as minio's client takes it."""
        return self.s3_endpoint.removeprefix("https://").rstrip("/")


def _int(env: Mapping[str, str], name: str, default: int, low: int, high: int) -> int:
    raw = env.get(name, "")
    if raw == "":
        return default
    try:
        value = int(raw)
    except ValueError:
        raise ConfigError(f"{name} must be a whole number") from None
    if not low <= value <= high:
        raise ConfigError(f"{name} must be from {low} to {high}")
    return value


def _secret(env: Mapping[str, str], name: str) -> str:
    value = env.get(name, "")
    if value == "":
        raise ConfigError(f"{name} is required")
    return value


def load(env: Mapping[str, str] | None = None) -> Config:
    env = os.environ if env is None else env
    endpoint = env.get("S3_ENDPOINT", "") or "https://objectstore:9000"
    if not endpoint.startswith("https://") or endpoint == "https://":
        raise ConfigError("S3_ENDPOINT must be an https:// URL")
    log_level = (env.get("LOG_LEVEL", "") or "info").lower()
    if log_level not in LOG_LEVELS:
        raise ConfigError(f"LOG_LEVEL must be one of {', '.join(LOG_LEVELS)}")
    hooks = env.get("WORKER_TEST_HOOKS", "") or "0"
    if hooks not in ("0", "1"):
        raise ConfigError("WORKER_TEST_HOOKS must be 0 or 1")
    return Config(
        db_host=env.get("DB_HOST", "") or "postgres",
        db_port=_int(env, "DB_PORT", 5432, 1, 65535),
        db_name=env.get("DB_NAME", "") or "humanagi",
        db_user=env.get("DB_USER", "") or "humanagi_worker",
        db_password=_secret(env, "DB_PASSWORD"),
        tls_dir=Path(env.get("TLS_DIR", "") or "/etc/humanagi/tls"),
        s3_endpoint=endpoint,
        s3_region=env.get("S3_REGION", "") or "us-east-1",
        s3_bucket=env.get("S3_BUCKET", "") or "humanagi",
        s3_access_key=_secret(env, "S3_ACCESS_KEY"),
        s3_secret_key=_secret(env, "S3_SECRET_KEY"),
        concurrency=_int(env, "WORKER_CONCURRENCY", 2, 1, 4),
        stop_grace_s=float(_int(env, "WORKER_STOP_GRACE_S", 30, 1, 600)),
        log_level=log_level,
        test_hooks=hooks == "1",
        map_sensor_height_m=_height(env),
        plan_slots=_int(env, "WORKER_PLAN_SLOTS", 1, 1, 2),
    )


def _height(env: Mapping[str, str]) -> float | None:
    raw = env.get("MAP_SENSOR_HEIGHT_M", "")
    if raw == "":
        return None
    try:
        value = float(raw)
    except ValueError:
        raise ConfigError("MAP_SENSOR_HEIGHT_M must be a number of metres") from None
    if not 0.05 <= value <= 3.0:
        raise ConfigError("MAP_SENSOR_HEIGHT_M must be from 0.05 to 3.0")
    return value
