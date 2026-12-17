"""
config.py — Load all Edge Comms Agent configuration from environment variables.
All fields are frozen after construction; validate at startup to fail fast.
"""
from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Config:
    robot_id: str
    robot_api_key: str
    ingest_grpc_addr: str
    upload_queue_dir: str
    chunk_size_bytes: int
    max_upload_retries: int
    tls_enabled: bool
    tls_ca_cert: str | None
    log_level: str
    # Phase 2: control channel
    nav_grpc_addr: str
    api_gateway_addr: str
    platform_grpc_addr: str
    missions_dir: str
    # Source dirs the platform pulls from during a mission sync (operator-authored
    # files, distinct from missions_dir which is the platform-write dir).
    sync_missions_dir: str
    sync_poses_dir: str
    platform_tls_cert: str | None
    platform_tls_key: str | None
    gateway_api_key: str
    done_retention_days: int
    # Safety-net upload scan: drains pending/ on a timer even when the nav-stack
    # IDLE trigger never arrives (e.g. StatusStream unavailable). 0 disables it.
    fallback_scan_interval_s: int
    # Outbound command channel (multi-robot): the agent dials the API Gateway
    # and receives commands over that stream, so the platform needs no robot IP.
    command_channel_enabled: bool = True
    # Legacy inbound server (the platform dials the robot on PLATFORM_GRPC_ADDR).
    # Off by default since phase 2: current platforms only use the command
    # channel. Turn on ONLY to roll the platform back to a pre-multi-robot image.
    platform_server_enabled: bool = False
    # This robot's identity secret (MULTI_ROBOT_PLAN.md §6.1), read from
    # ROBOT_SECRET_FILE. Sent as x-robot-secret on every platform call.
    robot_secret: str = ""

    def auth_metadata(self, api_key: str) -> list[tuple[str, str]]:
        """gRPC metadata for every call to the platform: shared key + identity."""
        return [
            ("x-api-key", api_key),
            ("x-robot-id", self.robot_id),
            ("x-robot-secret", self.robot_secret),
        ]

    @property
    def pending_dir(self) -> str:
        return os.path.join(self.upload_queue_dir, "pending")

    @property
    def uploading_dir(self) -> str:
        return os.path.join(self.upload_queue_dir, "uploading")

    @property
    def done_dir(self) -> str:
        return os.path.join(self.upload_queue_dir, "done")

    @property
    def failed_dir(self) -> str:
        """Transport-failed files awaiting requeue. A holding area, never a grave."""
        return os.path.join(self.upload_queue_dir, "failed")

    @property
    def rejected_dir(self) -> str:
        """Permanently unuploadable files (malformed/missing sidecar). Never rescanned."""
        return os.path.join(self.upload_queue_dir, "rejected")

    @property
    def state_dir(self) -> str:
        return os.path.join(self.upload_queue_dir, ".state")

    @property
    def state_db_path(self) -> str:
        return os.path.join(self.state_dir, "upload_state.db")

    @property
    def status_journal_path(self) -> str:
        """Unsent status updates (StatusJournal) — survives restarts and reboots."""
        return os.path.join(self.state_dir, "status_journal.db")


def load_config() -> Config:
    """Load and validate config from environment variables."""
    robot_id = _require("ROBOT_ID")
    robot_api_key = _require("ROBOT_API_KEY")

    tls_enabled_raw = os.environ.get("TLS_ENABLED", "true").lower()
    tls_enabled = tls_enabled_raw not in ("false", "0", "no")

    tls_ca_cert = os.environ.get("TLS_CA_CERT") or None
    if tls_enabled and tls_ca_cert and not os.path.isfile(tls_ca_cert):
        raise ValueError(f"TLS_CA_CERT path does not exist: {tls_ca_cert}")

    platform_tls_cert = os.environ.get("PLATFORM_TLS_CERT") or None
    platform_tls_key = os.environ.get("PLATFORM_TLS_KEY") or None
    if platform_tls_cert and not platform_tls_key:
        raise ValueError("PLATFORM_TLS_CERT is set but PLATFORM_TLS_KEY is missing")
    if platform_tls_key and not platform_tls_cert:
        raise ValueError("PLATFORM_TLS_KEY is set but PLATFORM_TLS_CERT is missing")
    if platform_tls_cert and not os.path.isfile(platform_tls_cert):
        raise ValueError(f"PLATFORM_TLS_CERT path does not exist: {platform_tls_cert}")
    if platform_tls_key and not os.path.isfile(platform_tls_key):
        raise ValueError(f"PLATFORM_TLS_KEY path does not exist: {platform_tls_key}")

    return Config(
        robot_id=robot_id,
        robot_api_key=robot_api_key,
        ingest_grpc_addr=os.environ.get("INGEST_GRPC_ADDR", "localhost:50051"),
        upload_queue_dir=os.environ.get("UPLOAD_QUEUE_DIR", "/var/edge-comms/queue"),
        chunk_size_bytes=int(os.environ.get("CHUNK_SIZE_BYTES", "5242880")),
        max_upload_retries=int(os.environ.get("MAX_UPLOAD_RETRIES", "10")),
        tls_enabled=tls_enabled,
        tls_ca_cert=tls_ca_cert,
        log_level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        nav_grpc_addr=os.environ.get("NAV_GRPC_ADDR", "127.0.0.1:50052"),
        api_gateway_addr=os.environ.get("API_GATEWAY_ADDR", "localhost:50060"),
        platform_grpc_addr=os.environ.get("PLATFORM_GRPC_ADDR", "0.0.0.0:50051"),
        missions_dir=os.environ.get("MISSIONS_DIR", "/var/edge-comms/missions"),
        sync_missions_dir=os.environ.get("SYNC_MISSIONS_DIR", "/home/unitree/missions"),
        sync_poses_dir=os.environ.get("SYNC_POSES_DIR", "/home/unitree/poses"),
        platform_tls_cert=platform_tls_cert,
        platform_tls_key=platform_tls_key,
        gateway_api_key=_require('GATEWAY_API_KEY'),
        done_retention_days=int(os.environ.get("DONE_RETENTION_DAYS", "7")),
        fallback_scan_interval_s=int(os.environ.get("FALLBACK_SCAN_INTERVAL_S", "900")),
        command_channel_enabled=_flag("COMMAND_CHANNEL_ENABLED", True),
        platform_server_enabled=_flag("PLATFORM_SERVER_ENABLED", False),
        robot_secret=_load_robot_secret(
            os.environ.get("ROBOT_SECRET_FILE", "/etc/edge-comms/robot_secret")
        ),
    )


MIN_SECRET_LENGTH = 32


def _load_robot_secret(path: str) -> str:
    """Read the robot secret; refuse to start without a usable one (D3)."""
    try:
        with open(path, encoding="ascii") as f:
            secret = f.read().strip()
    except OSError as exc:
        raise ValueError(
            f"Robot secret not readable at {path} ({exc.strerror}). "
            "Run install.sh (it creates the secret if absent) or set ROBOT_SECRET_FILE. "
            "The platform refuses agents without one."
        ) from exc
    if len(secret) < MIN_SECRET_LENGTH:
        raise ValueError(
            f"Robot secret at {path} is {len(secret)} chars; at least {MIN_SECRET_LENGTH} required. "
            "Delete it and re-run install.sh to generate a new one (then Reset identity on the platform)."
        )
    return secret


def _flag(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    return raw.strip().lower() not in ("false", "0", "no", "off")


def _require(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise ValueError(f"Required environment variable {name!r} is not set")
    return value
