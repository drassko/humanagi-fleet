"""
status_journal.py — On-disk FIFO of status updates waiting for the API Gateway.

StatusBridge appends every significant status change here and the sender
removes an entry only once the gateway has accepted it. While the gateway is
unreachable (the robot is out of Wi-Fi range on a mission) the entries simply
accumulate; on reconnect they are sent in order, so the platform learns about
every run the robot started and finished while away. Being on disk, the backlog
also survives an agent restart or a reboot at the dock.

Each entry records when it was captured, so the sender can report how long it
waited (NavigationStatus.age_ms). The gateway dates the status as
(time received − age), which needs no agreement between the two clocks:
  - same boot: the age is measured on the monotonic clock, immune to the wall
    clock being stepped (e.g. NTP syncing on reconnect);
  - across a reboot the monotonic clock restarts, so the age falls back to the
    difference of two robot wall-clock readings — still robot-only, so a robot
    clock that is merely *offset* does not matter.

The journal is bounded (max_rows). When full, the oldest entry that is not a
run boundary (state / run / outcome change) is dropped first, so a long outage
loses battery and progress ticks long before it loses a run's start or end.
"""
from __future__ import annotations

import logging
import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Optional

log = logging.getLogger(__name__)

_CREATE_TABLE = """
CREATE TABLE IF NOT EXISTS status_journal (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    payload     BLOB    NOT NULL,
    boundary    INTEGER NOT NULL,
    wall_ms     INTEGER NOT NULL,
    mono_ms     INTEGER NOT NULL,
    boot_id     TEXT    NOT NULL
);
"""

# An age beyond this is clamped: a robot clock that jumped backwards across a
# reboot must not produce a negative or absurd age. Matches the gateway's clamp.
MAX_AGE_MS = 7 * 24 * 3600 * 1000


def _read_boot_id() -> str:
    """Kernel boot id — changes on every reboot, stable across process restarts."""
    try:
        with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as f:
            return f.read().strip()
    except OSError:
        # No /proc (tests on another OS): a per-process id. Ages across an agent
        # restart then use the wall-clock path, which is merely less precise.
        return f"proc-{uuid.uuid4()}"


@dataclass(frozen=True)
class JournalEntry:
    id: int
    payload: bytes
    wall_ms: int
    mono_ms: int
    boot_id: str


class StatusJournal:
    def __init__(
        self,
        db_path: str,
        max_rows: int = 10_000,
        boot_id: Optional[str] = None,
        clock=time,
    ) -> None:
        self._max_rows = max_rows
        self._boot_id = boot_id or _read_boot_id()
        self._clock = clock
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=NORMAL")
        self._conn.executescript(_CREATE_TABLE)
        self._conn.commit()
        backlog = self.size()
        if backlog:
            log.info("StatusJournal: %d unsent status update(s) carried over from a previous run", backlog)

    def _now_ms(self) -> tuple[int, int]:
        return int(self._clock.time() * 1000), int(self._clock.monotonic() * 1000)

    def append(self, payload: bytes, boundary: bool) -> None:
        wall_ms, mono_ms = self._now_ms()
        with self._lock:
            self._conn.execute(
                "INSERT INTO status_journal (payload, boundary, wall_ms, mono_ms, boot_id) "
                "VALUES (?, ?, ?, ?, ?)",
                (payload, 1 if boundary else 0, wall_ms, mono_ms, self._boot_id),
            )
            self._trim_locked()
            self._conn.commit()

    def _trim_locked(self) -> None:
        (count,) = self._conn.execute("SELECT COUNT(*) FROM status_journal").fetchone()
        excess = count - self._max_rows
        if excess <= 0:
            return
        # Oldest non-boundary rows first; boundaries only if nothing else is left.
        dropped = self._conn.execute(
            "DELETE FROM status_journal WHERE id IN ("
            "  SELECT id FROM status_journal ORDER BY boundary ASC, id ASC LIMIT ?)",
            (excess,),
        ).rowcount
        log.warning("StatusJournal: full (%d rows) — dropped %d oldest update(s)", self._max_rows, dropped)

    def peek(self) -> Optional[JournalEntry]:
        """Oldest unsent entry, or None."""
        with self._lock:
            row = self._conn.execute(
                "SELECT id, payload, wall_ms, mono_ms, boot_id FROM status_journal "
                "ORDER BY id ASC LIMIT 1"
            ).fetchone()
        return JournalEntry(*row) if row else None

    def remove(self, entry_id: int) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM status_journal WHERE id = ?", (entry_id,))
            self._conn.commit()

    def size(self) -> int:
        with self._lock:
            (count,) = self._conn.execute("SELECT COUNT(*) FROM status_journal").fetchone()
        return count

    def age_ms(self, entry: JournalEntry) -> int:
        """How long the entry has waited, measured on this robot's clocks only."""
        wall_ms, mono_ms = self._now_ms()
        if entry.boot_id == self._boot_id:
            age = mono_ms - entry.mono_ms
        else:
            age = wall_ms - entry.wall_ms
        return max(0, min(age, MAX_AGE_MS))

    def close(self) -> None:
        with self._lock:
            self._conn.close()
