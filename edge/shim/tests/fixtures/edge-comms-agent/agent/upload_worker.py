"""
upload_worker.py — Chunks a sensor data file and streams it via bidirectional gRPC.

Entry point: upload(task, cfg, state_db) → bool
"""
from __future__ import annotations

import hashlib
import json
import logging
import math
import threading
import time
from enum import Enum
from pathlib import Path
from typing import Any, Dict, Iterator, Optional

import grpc

from agent.config import Config
from agent.queue_monitor import UploadTask
from agent.state_db import UploadStateDb

log = logging.getLogger(__name__)

# Exponential backoff parameters
_BACKOFF_BASE_S  = 1.0
_BACKOFF_CAP_S   = 60.0
_BACKOFF_JITTER  = 0.5  # ± fraction

# Consecutive UNAVAILABLE responses before declaring the link down and giving up on
# the whole batch. The robot is out of Wi-Fi range for most of a mission, so this is
# the common case, not an anomaly — two quick probes distinguish a genuine outage
# from a momentary blip without burning the file's retry budget on a dead link.
_LINK_PROBES = 2


class UploadOutcome(Enum):
    """Why an upload() call ended — determines where the caller files the data.

    The distinction that matters is *whose fault* the failure was. Transport
    failures are the link's fault and must never cost the operator their data;
    only a file the gateway can never accept is terminal.
    """

    SUCCESS   = "success"     # → done/
    LINK_DOWN = "link_down"   # gateway unreachable — batch is doomed, file stays queued
    PREEMPTED = "preempted"   # nav returned to IDLE (or shutdown) mid-retry — requeue
    REJECTED  = "rejected"    # permanently unuploadable — → rejected/, never rescanned
    EXHAUSTED = "exhausted"   # real per-file error, retries spent — → failed/, requeued later


def upload(
    task: UploadTask,
    cfg: Config,
    state_db: UploadStateDb,
    stop_event: threading.Event,
    preempt_event: Optional[threading.Event] = None,
) -> UploadOutcome:
    """
    Upload a single sensor data file to the ingest-worker.

    Returns an UploadOutcome telling the caller where to file the data. A file is
    only ever reported REJECTED when the gateway could never accept it; every
    transport-level failure leaves the data recoverable.

    preempt_event (the nav IDLE trigger) cuts a retry loop short so a doomed
    upload cannot hold the queue while the robot sits on the gateway.
    """
    # --- 1. Read and validate meta sidecar ---
    # Both checks below are permanent: no amount of retrying fixes a sidecar that
    # is absent or malformed, so these must not re-enter the requeue cycle.
    meta = _load_meta(task.meta_file)
    if meta is None:
        return UploadOutcome.REJECTED

    required = ("run_id", "robot_id", "mission_id", "node_id",
                "sensor_type", "timestamp_ms", "file_extension")
    missing = [k for k in required if k not in meta]
    if missing:
        log.error("Meta sidecar missing fields %s: %s", missing, task.meta_file)
        return UploadOutcome.REJECTED

    # --- 2. Compute whole-file SHA-256 once ---
    run_checksum = _sha256_file(task.data_file)
    file_size    = task.data_file.stat().st_size
    chunk_size   = cfg.chunk_size_bytes
    total_chunks = max(1, math.ceil(file_size / chunk_size))

    log.debug(
        "file=%s size=%d total_chunks=%d run_checksum=%s",
        task.data_file.name, file_size, total_chunks, run_checksum,
    )

    # --- 3. Retry loop ---
    link_failures = 0  # consecutive UNAVAILABLE responses — see _LINK_PROBES

    for attempt in range(1, cfg.max_upload_retries + 1):
        if stop_event.is_set():
            log.info("Stop requested — aborting upload of %s", task.file_key)
            return UploadOutcome.PREEMPTED

        if preempt_event is not None and preempt_event.is_set():
            log.info(
                "Nav returned to IDLE — preempting upload of %s, requeueing", task.file_key
            )
            return UploadOutcome.PREEMPTED

        # Check resume state
        row = state_db.get(task.file_key)
        last_acked = row[0] if row else -1

        if last_acked >= total_chunks - 1:
            log.info("File already fully uploaded: %s", task.file_key)
            state_db.mark_done(task.file_key)
            return UploadOutcome.SUCCESS

        log.info(
            "Attempt %d/%d for %s (resuming from chunk %d)",
            attempt, cfg.max_upload_retries, task.file_key, last_acked + 1,
        )

        try:
            success = _do_stream(
                task=task,
                meta=meta,
                cfg=cfg,
                state_db=state_db,
                last_acked=last_acked,
                total_chunks=total_chunks,
                run_checksum=run_checksum,
                chunk_size=chunk_size,
            )
            if success:
                state_db.mark_done(task.file_key)
                log.info("Upload complete: %s", task.file_key)
                return UploadOutcome.SUCCESS
            link_failures = 0  # reached the server — the link is fine, the file is not
            # NACK received — retry
        except grpc.RpcError as exc:
            if exc.code() == grpc.StatusCode.UNAVAILABLE:
                # The robot is off the gateway's network (mid-mission, or the gateway
                # is down). This says nothing about the file, so it must not count
                # against its budget — and every other file in the batch faces the
                # same dead link, so the caller aborts the batch on LINK_DOWN.
                link_failures += 1
                if link_failures >= _LINK_PROBES:
                    log.warning(
                        "Gateway unreachable after %d probe(s) (%s) — leaving %s queued",
                        link_failures, exc.code(), task.file_key,
                    )
                    return UploadOutcome.LINK_DOWN
                log.info(
                    "Gateway unreachable (probe %d/%d) for %s",
                    link_failures, _LINK_PROBES, task.file_key,
                )
            else:
                link_failures = 0
                log.warning("gRPC error on attempt %d: %s", attempt, exc)
        except Exception as exc:  # noqa: BLE001
            link_failures = 0
            log.error("Unexpected error on attempt %d: %s", attempt, exc, exc_info=True)

        retry_count = state_db.increment_retry(task.file_key)
        backoff = _backoff(attempt)
        log.info("Backing off %.1fs before retry (total retries: %d)", backoff, retry_count)
        _wait_any(backoff, stop_event, preempt_event)

    log.error("Exhausted retries for %s", task.file_key)
    state_db.mark_failed(task.file_key, cfg.max_upload_retries)
    return UploadOutcome.EXHAUSTED


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def _do_stream(
    task: UploadTask,
    meta: Dict[str, Any],
    cfg: Config,
    state_db: UploadStateDb,
    last_acked: int,
    total_chunks: int,
    run_checksum: str,
    chunk_size: int,
) -> bool:
    """Open a gRPC bidirectional stream and send all pending chunks. Return True on full success."""
    # Import generated stubs (path inserted by main.py)
    from ingest_pb2 import SensorDataChunk, Pose  # type: ignore[import]
    import ingest_pb2_grpc  # type: ignore[import]

    channel = _make_channel(cfg)
    try:
        stub = ingest_pb2_grpc.DataUploadServiceStub(channel)
        call_metadata = cfg.auth_metadata(cfg.robot_api_key)

        def chunk_generator() -> Iterator[SensorDataChunk]:
            start_byte = (last_acked + 1) * chunk_size
            with open(task.data_file, "rb") as fh:
                fh.seek(start_byte)
                chunk_idx = last_acked + 1
                while chunk_idx < total_chunks:
                    data = fh.read(chunk_size)
                    if not data:
                        break
                    is_final = chunk_idx == total_chunks - 1
                    chunk_sha = hashlib.sha256(data).hexdigest()

                    pose_proto = Pose(
                        x=meta.get("pose", {}).get("x", 0.0),
                        y=meta.get("pose", {}).get("y", 0.0),
                        z=meta.get("pose", {}).get("z", 0.0),
                        qx=meta.get("pose", {}).get("qx", 0.0),
                        qy=meta.get("pose", {}).get("qy", 0.0),
                        qz=meta.get("pose", {}).get("qz", 0.0),
                        qw=meta.get("pose", {}).get("qw", 1.0),
                    )

                    msg = SensorDataChunk(
                        run_id=meta["run_id"],
                        robot_id=cfg.robot_id,   # canonical platform identity, not nav-stack UUID
                        mission_id=meta["mission_id"],
                        # Optional sidecar key — deliberately absent from the
                        # `required` tuple above so sidecars written before the
                        # nav stack added it still upload. Empty means "no
                        # opinion" and leaves any known name intact.
                        mission_name=meta.get("mission_name", ""),
                        # Graph/map identity, same optional-by-design contract as
                        # mission_name above (EDGE_CHANGES_GRAPH.md §3.4): also kept
                        # out of `required` so a sidecar written before the nav
                        # stack added these keys still uploads. Empty means "no
                        # opinion" — the ingest side stores it as NULL.
                        map_id=meta.get("map_id", ""),
                        graph_id=meta.get("graph_id", ""),
                        node_name=meta.get("node_name", ""),
                        node_id=int(meta["node_id"]),
                        pose=pose_proto,
                        timestamp_ms=int(meta["timestamp_ms"]),
                        sensor_type=meta["sensor_type"],
                        file_extension=meta["file_extension"],
                        # SensorDataChunk.metadata is a proto map<string,string>. Sidecar
                        # metadata carries typed values (ints/floats/null — e.g. the thermal
                        # camera's stats block), which the string-map setter rejects, so every
                        # value is stringified. See ingest.proto:25.
                        #
                        # Nulls are KEPT, as the string "null". The thermal camera reports
                        # ambient_temp_C as a genuine null when its internal sentinel fires;
                        # dropping the key collapsed "measured, unavailable" into "never
                        # measured". Consumers already treat "null" as absent for numeric
                        # purposes (thermal.py::_to_float), so only the record changes.
                        metadata={str(k): _to_str(v)
                                  for k, v in (meta.get("metadata") or {}).items()},
                        chunk_data=data,
                        chunk_index=chunk_idx,
                        chunk_checksum=chunk_sha,
                        is_final=is_final,
                        run_checksum=run_checksum if is_final else "",
                    )
                    yield msg
                    chunk_idx += 1

        response_stream = stub.UploadSensorDataStream(
            chunk_generator(), metadata=call_metadata
        )

        for ack in response_stream:
            if not ack.success:
                log.warning(
                    "NACK for chunk %d: %s", ack.chunk_index, ack.error_message
                )
                return False
            state_db.update_ack(task.file_key, ack.chunk_index)
            log.debug("ACK chunk %d", ack.chunk_index)

        return True
    finally:
        channel.close()


def _make_channel(cfg: Config) -> grpc.Channel:
    # 10 MiB send limit — accommodates 5 MiB chunks + proto envelope overhead
    options = [("grpc.max_send_message_length", 10 * 1024 * 1024)]
    if cfg.tls_enabled:
        if cfg.tls_ca_cert:
            with open(cfg.tls_ca_cert, "rb") as f:
                root_certs = f.read()
            creds = grpc.ssl_channel_credentials(root_certificates=root_certs)
        else:
            creds = grpc.ssl_channel_credentials()
        return grpc.secure_channel(cfg.ingest_grpc_addr, creds, options=options)
    return grpc.insecure_channel(cfg.ingest_grpc_addr, options=options)


def _to_str(v: Any) -> str:
    """Coerce a sidecar metadata value into the proto map<string,string>.

    Strings pass through untouched; scalars (bool/int/float) via str(); nested
    dict/list via json.dumps() so any structured value is still transmissible.
    None serialises via json.dumps to the string "null", preserving the difference
    between a key that was measured-but-unavailable and one that was never sent.
    """
    if isinstance(v, str):
        return v
    if isinstance(v, (bool, int, float)):
        return str(v)
    return json.dumps(v)


def _load_meta(meta_file: Path) -> Dict[str, Any] | None:
    try:
        with open(meta_file, "r", encoding="utf-8") as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError) as exc:
        log.error("Failed to read meta sidecar %s: %s", meta_file, exc)
        return None


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(65536), b""):
            h.update(block)
    return h.hexdigest()


def _wait_any(timeout: float, *events: Optional[threading.Event]) -> bool:
    """Sleep up to `timeout`, returning True as soon as any event is set.

    threading has no wait-for-any primitive, so the wait is sliced. This is what
    lets an IDLE trigger cut short a backoff instead of the queue sitting idle
    for up to a minute while the robot is parked on the gateway.
    """
    live = [e for e in events if e is not None]
    deadline = time.monotonic() + timeout
    while True:
        if any(e.is_set() for e in live):
            return True
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        time.sleep(min(0.5, remaining))


def _backoff(attempt: int) -> float:
    """Exponential backoff with ±JITTER fraction."""
    import random
    raw = min(_BACKOFF_BASE_S * (2 ** (attempt - 1)), _BACKOFF_CAP_S)
    jitter = raw * _BACKOFF_JITTER * (random.random() * 2 - 1)
    return max(0.1, raw + jitter)
