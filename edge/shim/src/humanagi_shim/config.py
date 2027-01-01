"""The shim's configuration (F-41, Detailed Implementation Plan target 12).

`KEY=VALUE` lines from the file named by HUMANAGI_SHIM_CONFIG (default
/etc/humanagi-shim/shim.env), with environment variables overriding them.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

DEFAULT_CONFIG_FILE = "/etc/humanagi-shim/shim.env"
DEFAULT_ROBOT_CERT_DIR = "/etc/humanagi-shim/robot"
MODEL_CODES = ("GO2-W", "A2-W")


class ConfigError(Exception):
    """The configuration is unusable; the service exits with this message."""


@dataclass(frozen=True)
class Config:
    robot_link_addr: str
    robot_link_server_name: str
    robot_cert_dir: Path
    robot_model_code: str
    loopback_host: str
    loopback_port: int
    loopback_cert_dir: Path
    missions_dir: Path
    queue_dir: Path
    disk_floor_bytes: int
    state_db: Path
    log_level: str
    hooks_file: Path | None
    boot_id: str | None
    # F-18a: deliveries and the map registry.
    ingest_addr: str = ""
    graphs_dir: Path = Path("/var/lib/humanagi-graphs")
    keep_missions: int = 20
    map_registry: Path = Path("/home/unitree/map_registry/maps.json")

    @property
    def loopback_addr(self) -> str:
        return f"{self.loopback_host}:{self.loopback_port}"


def parse_env_file(text: str) -> dict[str, str]:
    values: dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        key, sep, value = line.partition("=")
        if not sep:
            raise ConfigError(f"not KEY=VALUE: {line!r}")
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        values[key.strip()] = value
    return values


def _split_host_port(addr: str, key: str) -> tuple[str, int]:
    host, sep, port = addr.rpartition(":")
    if not sep or not host or not port.isdigit():
        raise ConfigError(f"{key} must be host:port, got {addr!r}")
    return host, int(port)


def load(environ: Mapping[str, str] | None = None) -> Config:
    env = dict(os.environ if environ is None else environ)
    path = Path(env.get("HUMANAGI_SHIM_CONFIG", DEFAULT_CONFIG_FILE))
    values: dict[str, str] = {}
    if path.is_file():
        values.update(parse_env_file(path.read_text(encoding="utf-8")))
    values.update({k: v for k, v in env.items() if k.startswith(("ROBOT_", "LOOPBACK_"))})
    for key in (
        "MISSIONS_DIR",
        "QUEUE_DIR",
        "DISK_FLOOR_BYTES",
        "STATE_DB",
        "LOG_LEVEL",
        "HUMANAGI_SHIM_HOOKS_FILE",
        "HUMANAGI_SHIM_BOOT_ID",
        "INGEST_ADDR",
        "GRAPHS_DIR",
        "SHIM_KEEP_MISSIONS",
        "MAP_REGISTRY",
    ):
        if key in env:
            values[key] = env[key]

    def required(key: str) -> str:
        value = values.get(key, "")
        if not value:
            raise ConfigError(f"{key} is required")
        return value

    link_addr = required("ROBOT_LINK_ADDR")
    link_host, _ = _split_host_port(link_addr, "ROBOT_LINK_ADDR")
    model = required("ROBOT_MODEL_CODE")
    if model not in MODEL_CODES:
        raise ConfigError(f"ROBOT_MODEL_CODE must be one of {', '.join(MODEL_CODES)}")
    loop_host, loop_port = _split_host_port(
        values.get("LOOPBACK_ADDR", "127.0.0.1:50060"), "LOOPBACK_ADDR"
    )
    if loop_host != "127.0.0.1":
        raise ConfigError("LOOPBACK_ADDR must be on 127.0.0.1: nothing off the robot may reach it")
    cert_dir = values.get("ROBOT_CERT_DIR", DEFAULT_ROBOT_CERT_DIR)
    hooks = values.get("HUMANAGI_SHIM_HOOKS_FILE") or None
    boot_id = values.get("HUMANAGI_SHIM_BOOT_ID") or None
    if (hooks or boot_id) and Path(cert_dir) == Path(DEFAULT_ROBOT_CERT_DIR):
        raise ConfigError(
            "HUMANAGI_SHIM_HOOKS_FILE and HUMANAGI_SHIM_BOOT_ID are for tests only, "
            "and are refused with the production ROBOT_CERT_DIR"
        )
    try:
        floor = int(values.get("DISK_FLOOR_BYTES", str(5 * 1024**3)))
    except ValueError as err:
        raise ConfigError("DISK_FLOOR_BYTES must be a whole number of bytes") from err
    try:
        keep = int(values.get("SHIM_KEEP_MISSIONS", "20"))
    except ValueError as err:
        raise ConfigError("SHIM_KEEP_MISSIONS must be a whole number") from err
    if keep < 1:
        raise ConfigError("SHIM_KEEP_MISSIONS must be at least 1")
    # F-18a: ingest on the robot hostname's port 8444 unless set.
    ingest = values.get("INGEST_ADDR") or f"{link_host}:8444"
    _split_host_port(ingest, "INGEST_ADDR")
    return Config(
        robot_link_addr=link_addr,
        robot_link_server_name=values.get("ROBOT_LINK_SERVER_NAME") or link_host,
        robot_cert_dir=Path(cert_dir),
        robot_model_code=model,
        loopback_host=loop_host,
        loopback_port=loop_port,
        loopback_cert_dir=Path(values.get("LOOPBACK_CERT_DIR", "/etc/humanagi-shim")),
        missions_dir=Path(values.get("MISSIONS_DIR", "/home/unitree/missions")),
        queue_dir=Path(values.get("QUEUE_DIR", "/var/edge-comms/queue")),
        disk_floor_bytes=floor,
        state_db=Path(values.get("STATE_DB", "/var/lib/humanagi-shim/state.db")),
        log_level=values.get("LOG_LEVEL", "INFO").upper(),
        hooks_file=Path(hooks) if hooks else None,
        boot_id=boot_id,
        ingest_addr=ingest,
        graphs_dir=Path(values.get("GRAPHS_DIR", "/var/lib/humanagi-graphs")),
        keep_missions=keep,
        map_registry=Path(values.get("MAP_REGISTRY", "/home/unitree/map_registry/maps.json")),
    )
