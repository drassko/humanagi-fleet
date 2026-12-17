"""
main.py — Edge Comms Agent entry point.

Orchestrates two concurrent pipelines:

Phase 1 — Upload pipeline (main thread, sequential):
  QueueMonitor (uploads pending files on IDLE trigger or startup)
    → UploadWorker (chunks + streams each file via gRPC to Ingest Worker)
    → UploadStateDb (SQLite resume tracking)

Phase 2 — Control channel (background threads):
  CommandChannel: dials the API Gateway and keeps one stream open; the gateway
    sends StartMission / CancelMission / EmergencyStop / ClearError / mission
    sync for this robot down it (multi-robot — the platform needs no robot IP).
    COMMAND_CHANNEL_ENABLED=false turns it off.
  PlatformServer: gRPC server on wlan0 — the legacy inbound path (the gateway
    dials the robot). OFF by default (PLATFORM_SERVER_ENABLED=false); enable it
    only when the platform is rolled back to a pre-multi-robot image.
  StatusBridge: subscribes to nav stack StatusStream, translates RobotStatus →
    NavigationStatus, and pushes UpdateStatus() to the API Gateway. Updates
    wait in an on-disk journal (StatusJournal) while the gateway is out of
    reach and are replayed, dated, on reconnect; the reconnect also starts an
    upload scan.

Clean shutdown: SIGTERM/SIGINT sets stop_event, upload loop completes current
upload, background threads drain, then the process exits.
"""
from __future__ import annotations

import logging
import os
import signal
import sys
import threading

# Ensure generated/ stubs are importable before any agent imports
_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(_HERE, "generated"))

from agent.command_channel import CommandChannel
from agent.commands import CommandExecutor
from agent.config import load_config
from agent.mission_store import MissionStore
from agent.nav_client import NavClient
from agent.platform_server import PlatformServer
from agent.queue_monitor import QueueMonitor
from agent.state_db import UploadStateDb
from agent.status_bridge import STATE_NAMES, StatusBridge
import agent.upload_worker as upload_worker
from agent.upload_worker import UploadOutcome

# Nav pushes status at 1 Hz on loopback; no tick for this long means the stream is
# genuinely gone, not that the robot is merely holding still.
_STALE_AFTER_S = 60.0


def _setup_logging(level: str) -> None:
    logging.basicConfig(
        level=getattr(logging, level, logging.INFO),
        format="%(asctime)s %(levelname)-8s %(name)s — %(message)s",
        datefmt="%Y-%m-%dT%H:%M:%S",
    )


def main() -> None:
    cfg = load_config()
    _setup_logging(cfg.log_level)

    log = logging.getLogger("edge-comms-agent")
    log.info(
        "Edge Comms Agent starting (robot_id=%s, ingest=%s, nav=%s, platform=%s)",
        cfg.robot_id,
        cfg.ingest_grpc_addr,
        cfg.nav_grpc_addr,
        cfg.platform_grpc_addr,
    )

    # Ensure queue and missions directories exist
    for d in (cfg.pending_dir, cfg.uploading_dir, cfg.done_dir, cfg.failed_dir,
              cfg.rejected_dir, cfg.state_dir):
        os.makedirs(d, exist_ok=True)
    os.makedirs(cfg.missions_dir, exist_ok=True)

    state_db   = UploadStateDb(cfg.state_db_path)
    idle_event = threading.Event()

    # --- Phase 2: control channel setup ---
    mission_store = MissionStore(cfg.missions_dir)
    nav_client    = NavClient(cfg.nav_grpc_addr)
    platform_srv  = (
        PlatformServer(nav_client, mission_store, cfg) if cfg.platform_server_enabled else None
    )
    command_chan  = (
        CommandChannel(CommandExecutor(nav_client, mission_store), cfg)
        if cfg.command_channel_enabled else None
    )

    # Track previous nav state to detect non-IDLE → IDLE transitions.
    _prev_state: list[int | None] = [None]
    _IDLE_STATE = 0

    def _on_state_change(state: int) -> None:
        prev = _prev_state[0]
        _prev_state[0] = state
        if state == _IDLE_STATE and prev not in (None, _IDLE_STATE):
            log.info("Nav stack entered IDLE — triggering pending upload scan")
            idle_event.set()

    def _on_gateway_link_up() -> None:
        """Gateway reachable again — upload what piled up instead of waiting.

        A robot that finished its missions out of range is already IDLE when it
        comes back, so no IDLE transition will fire; without this the backlog
        would sit until the fallback timer (FALLBACK_SCAN_INTERVAL_S). Gated like
        the fallback, so a brief reconnect mid-mission does not start uploading.
        """
        allowed, reason = _upload_gate()
        if allowed:
            log.info("Gateway link up — triggering pending upload scan (%s)", reason)
            idle_event.set()
        else:
            log.info("Gateway link up — upload scan deferred: %s", reason)

    bridge = StatusBridge(
        nav_client, cfg, state_callback=_on_state_change, on_link_up=_on_gateway_link_up,
    )

    def _upload_gate() -> tuple[bool, str]:
        """Decide whether a fallback scan may run, and say why.

        Uploads only reach the gateway when the robot is home — mid-mission it is
        out of Wi-Fi range by definition, so scanning then produces nothing but
        failed attempts. Unknown or stale nav status opens the gate anyway: that is
        the StatusStream-down case the fallback exists to cover.

        The returned reason is logged verbatim, so the warning reports what was
        actually observed instead of asserting a cause.
        """
        state, age = bridge.last_nav_state()
        if state is None:
            return True, "no nav status received yet"
        if age > _STALE_AFTER_S:
            return True, f"nav status stale ({age:.0f}s old, last state {STATE_NAMES.get(state, 'UNKNOWN')})"
        if state == _IDLE_STATE:
            return True, "nav state IDLE"
        return False, f"mission active (nav state {STATE_NAMES.get(state, 'UNKNOWN')})"

    monitor = QueueMonitor(cfg, idle_event=idle_event, gate_fn=_upload_gate)

    # --- Signal handling ---
    stop_event = threading.Event()

    def _handle_signal(signum: int, _frame: object) -> None:
        log.info("Received signal %d — shutting down after current upload", signum)
        stop_event.set()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT,  _handle_signal)

    # --- Start Phase 2 background threads ---
    if platform_srv is not None:
        log.warning("PLATFORM_SERVER_ENABLED=true — legacy inbound command server on %s", cfg.platform_grpc_addr)
        platform_srv.start()

    bridge_thread = threading.Thread(
        target=bridge.run,
        args=(stop_event,),
        name="status-bridge",
        daemon=True,
    )
    bridge_thread.start()

    command_thread = None
    if command_chan is not None:
        command_thread = threading.Thread(
            target=command_chan.run,
            args=(stop_event,),
            name="command-channel",
            daemon=True,
        )
        command_thread.start()
    else:
        log.warning("COMMAND_CHANNEL_ENABLED=false — commands only via the inbound PlatformServer")

    # --- Startup recovery: move uploading/ files back to pending/ ---
    monitor.recover_interrupted()

    # Trigger an initial scan so files already in pending/ are uploaded
    # without waiting for the next IDLE transition.
    idle_event.set()

    # --- Phase 1: upload loop (main thread) ---
    log.info("Upload loop started — watching %s for idle triggers", cfg.pending_dir)
    try:
        for task in monitor.iter_ready_tasks(stop_event):
            if stop_event.is_set():
                break

            log.info("Starting upload: %s (run_id=%s)", task.file_key, task.run_id)
            in_progress = monitor.move_to_uploading(task)

            outcome = upload_worker.upload(
                in_progress, cfg, state_db, stop_event, preempt_event=idle_event
            )

            if stop_event.is_set():
                # Clean shutdown — leave in uploading/ for recover_interrupted() on restart.
                break
            if outcome is UploadOutcome.SUCCESS:
                monitor.move_to_done(in_progress)
            elif outcome is UploadOutcome.REJECTED:
                monitor.move_to_rejected(in_progress)
            elif outcome is UploadOutcome.LINK_DOWN:
                # The link, not the file, is the problem — and every remaining file in
                # this batch faces the same dead link. Requeue and abandon the batch.
                monitor.move_to_pending(in_progress)
                monitor.abort_batch("gateway unreachable")
            elif outcome is UploadOutcome.PREEMPTED:
                monitor.move_to_pending(in_progress)
            else:  # EXHAUSTED — a real per-file failure; retried on the next scan
                monitor.move_to_failed(in_progress)
    finally:
        state_db.close()

        # Shut down Phase 2 components
        if platform_srv is not None:
            platform_srv.stop()
        bridge_thread.join(timeout=10)
        if command_thread is not None:
            command_thread.join(timeout=5)
        nav_client.close()

        log.info("Edge Comms Agent stopped")


if __name__ == "__main__":
    main()
