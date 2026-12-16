"""
queue_monitor.py — Watches pending/ for sensor files and uploads them on idle trigger.

Upload is triggered by:
  - An idle_event being set (fired by StatusBridge when the nav stack enters IDLE state)
  - Once at startup, so any files already in pending/ are uploaded immediately
  - A periodic fallback timer (cfg.fallback_scan_interval_s), so the queue still
    drains if the IDLE trigger never arrives. Set the interval to 0 to disable it.

The fallback is gated on nav state (gate_fn). It fires only when the robot is
actually IDLE, or when nav status is missing/stale — i.e. the case it was written
for. Ungated, it fired mid-mission on every mission longer than the interval, and
the resulting doomed uploads burned the retry budget of files that were fine.

Queue directories:
  pending/    awaiting upload — the only directory scanned for work
  uploading/  in flight; recovered to pending/ on startup
  done/       uploaded, retained for done_retention_days
  failed/     transport-failed; requeued to pending/ at the start of every scan
  rejected/   permanently unuploadable (bad sidecar); terminal, never rescanned

failed/ is a holding area, not a grave: a file that captured successfully must
never be discarded because the gateway happened to be unreachable.

Crash recovery: files left in uploading/ are moved back to pending/ on startup.

Note: the nav stack still writes MISSION_COMPLETE__{run_id} sentinel files to
pending/. They are harmless here — the *.meta.json glob does not match them.
The nav stack team can stop writing them at any time.
"""
from __future__ import annotations

import logging
import shutil
import time
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterator, Optional, Tuple

from agent.config import Config

log = logging.getLogger(__name__)

POLL_INTERVAL_S = 2.0
_CLEANUP_INTERVAL_S = 3600.0  # run done/ cleanup at most once per hour


@dataclass
class UploadTask:
    run_id: str
    data_file: Path
    meta_file: Path
    file_key: str  # "{sensor_type}:{timestamp_ms}" — matches state_db key


class QueueMonitor:
    def __init__(
        self,
        cfg: Config,
        idle_event: Optional[threading.Event] = None,
        gate_fn: Optional[Callable[[], Tuple[bool, str]]] = None,
    ) -> None:
        self._cfg = cfg
        self._pending   = Path(cfg.pending_dir)
        self._uploading = Path(cfg.uploading_dir)
        self._done      = Path(cfg.done_dir)
        self._failed    = Path(cfg.failed_dir)
        self._rejected  = Path(cfg.rejected_dir)
        self._done_retention_days = cfg.done_retention_days
        self._last_cleanup_at = 0.0
        self._idle_event = idle_event
        self._fallback_interval_s = cfg.fallback_scan_interval_s
        self._last_scan_at = 0.0
        # Returns (may_scan, human-readable reason). None = always allow.
        self._gate_fn = gate_fn
        # Set by abort_batch() to stop yielding the current snapshot.
        self._abort_reason: Optional[str] = None

    # ------------------------------------------------------------------
    # Startup recovery
    # ------------------------------------------------------------------

    def recover_interrupted(self) -> None:
        """Move any files left in uploading/ back to pending/ before the main loop."""
        count = 0
        for path in self._uploading.iterdir():
            dest = self._pending / path.name
            log.warning("Recovering interrupted file: %s → pending/", path.name)
            shutil.move(str(path), str(dest))
            count += 1
        if count:
            log.info("Recovered %d interrupted file(s) to pending/", count)

    # ------------------------------------------------------------------
    # Main iteration
    # ------------------------------------------------------------------

    def iter_ready_tasks(self, stop_event: threading.Event) -> Iterator[UploadTask]:
        """
        Yield UploadTask objects when an idle trigger fires.
        Blocks between polls; respects stop_event for clean shutdown.
        """
        while not stop_event.is_set():
            source: Optional[str] = None
            reason = ""
            if self._idle_event is not None and self._idle_event.is_set():
                self._idle_event.clear()
                source = "idle"
            elif (
                self._fallback_interval_s > 0
                and time.time() - self._last_scan_at >= self._fallback_interval_s
            ):
                # Reset the timer whether or not the gate opens, so a suppressed
                # check re-evaluates on the next interval rather than on every poll.
                self._last_scan_at = time.time()
                allowed, reason = self._check_gate()
                if allowed:
                    source = "fallback"
                else:
                    log.info("Fallback scan suppressed — %s", reason)

            if source is not None:
                # Reset the fallback timer on any scan (idle or fallback) so an
                # idle-driven scan doesn't immediately re-fire the fallback.
                self._last_scan_at = time.time()
                self._abort_reason = None
                yield from self._collect_all_pending_tasks(source, reason)
                continue

            now = time.time()
            if now - self._last_cleanup_at >= _CLEANUP_INTERVAL_S:
                self.cleanup_done_dir()
                self._last_cleanup_at = now
            stop_event.wait(timeout=POLL_INTERVAL_S)

    def _collect_all_pending_tasks(
        self, source: str = "idle", reason: str = ""
    ) -> Iterator[UploadTask]:
        """Yield UploadTask for every valid data+meta pair currently in pending/.

        `source` ("idle" | "fallback") is the trigger that fired this scan; `reason`
        is the gate's observation of nav state, reported verbatim so the log states
        what was measured rather than guessing at a cause.

        Previously-failed files are requeued first, so every scan is also a recovery
        pass. Yielding stops early if the batch is aborted (link down) or the nav
        stack returns to IDLE — the unyielded remainder never left pending/.
        """
        requeued = self.requeue_failed()
        if requeued:
            log.info("Requeued %d previously-failed file(s): failed/ → pending/", requeued)

        meta_files = sorted(
            self._pending.glob("*.meta.json"),
            key=lambda p: p.stat().st_mtime,
        )

        if not meta_files:
            log.debug("%s trigger: no pending files to upload", source)
            return

        if source == "fallback":
            log.warning(
                "Fallback trigger: found %d pending meta file(s) to upload — %s",
                len(meta_files), reason or "nav state unknown",
            )
        else:
            log.info("Idle trigger: found %d pending meta file(s) to upload", len(meta_files))

        for index, meta_file in enumerate(meta_files):
            if self._abort_reason is not None:
                log.warning(
                    "Batch aborted after %d/%d file(s) — %s; remainder stays in pending/",
                    index, len(meta_files), self._abort_reason,
                )
                return
            if self._idle_event is not None and self._idle_event.is_set():
                log.info(
                    "Batch preempted after %d/%d file(s) — nav returned to IDLE; rescanning",
                    index, len(meta_files),
                )
                return

            stem = meta_file.name[: -len(".meta.json")]  # "{run_id}__{sensor}__{ts}"
            parts = stem.split("__")
            if len(parts) != 3:
                log.error("Unexpected meta filename format: %s — skipping", meta_file.name)
                continue

            run_id, sensor_type, timestamp_ms = parts

            data_files = [
                f for f in self._pending.glob(f"{stem}.*")
                if not f.name.endswith(".meta.json")
            ]

            if not data_files:
                log.error("No data file found for meta %s — skipping", meta_file.name)
                continue
            if len(data_files) > 1:
                log.warning(
                    "Multiple data files for %s; using first: %s", stem, data_files[0].name
                )

            yield UploadTask(
                run_id=run_id,
                data_file=data_files[0],
                meta_file=meta_file,
                file_key=f"{sensor_type}:{timestamp_ms}",
            )

    # ------------------------------------------------------------------
    # Batch control and failed/ recovery
    # ------------------------------------------------------------------

    def abort_batch(self, reason: str) -> None:
        """Stop yielding from the current batch snapshot.

        Called when the gateway proves unreachable: every remaining file in the
        batch faces the same dead link, so attempting them costs the retry budget
        of ~5 minutes each and gains nothing. The untouched remainder stays in
        pending/ and is picked up by the next scan.
        """
        self._abort_reason = reason

    def requeue_failed(self) -> int:
        """Move everything in failed/ back to pending/. Returns the data-file count.

        This is what stops failed/ being terminal. Called at the start of every
        scan, so recovery needs no separate trigger: the next scan after the link
        returns picks these up, and if the link is still down the batch aborts
        before they can be re-failed.
        """
        count = 0
        for path in self._failed.iterdir():
            try:
                shutil.move(str(path), str(self._pending / path.name))
                if not path.name.endswith(".meta.json"):
                    count += 1
            except OSError as exc:
                log.warning("requeue_failed: could not requeue %s: %s", path.name, exc)
        return count

    def _check_gate(self) -> Tuple[bool, str]:
        """Ask the nav-state gate whether a fallback scan may run."""
        if self._gate_fn is None:
            return True, "no nav gate configured"
        try:
            return self._gate_fn()
        except Exception:
            # Never let a gate failure stop the queue draining.
            log.exception("QueueMonitor: gate_fn raised — allowing scan")
            return True, "nav gate error"

    # ------------------------------------------------------------------
    # Done-directory cleanup
    # ------------------------------------------------------------------

    def cleanup_done_dir(self) -> None:
        """Delete files in done/ whose mtime exceeds done_retention_days. No-op if retention is 0."""
        if self._done_retention_days <= 0:
            return
        cutoff = time.time() - self._done_retention_days * 86400
        deleted = 0
        for path in self._done.iterdir():
            try:
                if path.stat().st_mtime < cutoff:
                    path.unlink()
                    deleted += 1
            except OSError as exc:
                log.warning("cleanup_done_dir: could not delete %s: %s", path.name, exc)
        if deleted:
            log.info(
                "Cleaned up %d expired file(s) from done/ (retention=%dd)",
                deleted,
                self._done_retention_days,
            )

    # ------------------------------------------------------------------
    # File state transitions (called by main.py after upload result)
    # ------------------------------------------------------------------

    def move_to_uploading(self, task: UploadTask) -> UploadTask:
        """Atomically move data+meta to uploading/. Returns updated task with new paths."""
        new_data = self._uploading / task.data_file.name
        new_meta = self._uploading / task.meta_file.name
        shutil.move(str(task.data_file), str(new_data))
        shutil.move(str(task.meta_file), str(new_meta))
        return UploadTask(
            run_id=task.run_id,
            data_file=new_data,
            meta_file=new_meta,
            file_key=task.file_key,
        )

    def move_to_done(self, task: UploadTask) -> None:
        _safe_move(task.data_file, self._done / task.data_file.name)
        _safe_move(task.meta_file, self._done / task.meta_file.name)
        log.info("Upload done: %s → done/", task.data_file.name)

    def move_to_pending(self, task: UploadTask) -> None:
        """Return an in-flight file to the queue — no attempt was charged against it."""
        _safe_move(task.data_file, self._pending / task.data_file.name)
        _safe_move(task.meta_file, self._pending / task.meta_file.name)
        log.info("Upload deferred: %s → pending/", task.data_file.name)

    def move_to_failed(self, task: UploadTask) -> None:
        """Park a file that failed for a per-file reason. Requeued on the next scan."""
        _safe_move(task.data_file, self._failed / task.data_file.name)
        _safe_move(task.meta_file, self._failed / task.meta_file.name)
        log.warning("Upload failed: %s → failed/ (will be retried)", task.data_file.name)

    def move_to_rejected(self, task: UploadTask) -> None:
        """Retire a file the gateway can never accept. Terminal — never rescanned."""
        _safe_move(task.data_file, self._rejected / task.data_file.name)
        _safe_move(task.meta_file, self._rejected / task.meta_file.name)
        log.error("Upload rejected (unrecoverable): %s → rejected/", task.data_file.name)


def _safe_move(src: Path, dst: Path) -> None:
    try:
        shutil.move(str(src), str(dst))
    except FileNotFoundError:
        log.debug("move_safe: source not found (already moved?): %s", src)
