"""What survives a restart (F-41, Technical Plan §8).

One SQLite file, WAL mode with synchronous=FULL:

- commands: remembered final answers (R5), shaped like
  packages/robot-sim/src/dedup.ts CommandMemory;
- runs: nav run → platform run_id, with the dispatched file and command_id;
- events: the 24-hour event buffer (R9), see events.py;
- meta: the pinned secret's SHA-256, the last error_id, the newest live status;
- signing_keys (F-18a): the platform signing keys from enrollment (raw 32-byte
  Ed25519 public keys by key ID), at most two;
- deliveries (F-18a): each delivery's answer, so a repeated offer gets the
  same one (R12).

The connection is shared between threads (check_same_thread=False); every
statement runs under the store's own lock.
"""

from __future__ import annotations

import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterator, Sequence

RETENTION_EXTRA_MS = 60_000
BACKSTOP_MS = 7 * 24 * 3600 * 1000
BOOT_ID_FILE = Path("/proc/sys/kernel/random/boot_id")
# The boot ID of an event known to come from before the current boot.
PREVIOUS_BOOT = "previous"

SCHEMA = """
CREATE TABLE IF NOT EXISTS commands (
  command_id TEXT PRIMARY KEY,
  ttl_ms INTEGER NOT NULL,
  answer BLOB NOT NULL,
  boot_id TEXT NOT NULL,
  received_mono_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  nav_run_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  file_name TEXT,
  command_id TEXT,
  ttl_ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  body BLOB NOT NULL,
  boot_id TEXT NOT NULL,
  mono_ms INTEGER NOT NULL,
  sent INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS signing_keys (
  key_id TEXT PRIMARY KEY,
  public_key BLOB NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries (
  delivery_id TEXT PRIMARY KEY,
  answer BLOB NOT NULL,
  created_at INTEGER NOT NULL
);
"""


def read_boot_id(override: str | None = None) -> str:
    """The kernel's boot ID, or the test override (HUMANAGI_SHIM_BOOT_ID)."""
    if override:
        return override
    try:
        return BOOT_ID_FILE.read_text(encoding="ascii").strip()
    except OSError as err:
        raise RuntimeError(
            "no /proc/sys/kernel/random/boot_id; set HUMANAGI_SHIM_BOOT_ID for tests"
        ) from err


def mono_ms() -> int:
    return time.monotonic_ns() // 1_000_000


def wall_ms() -> int:
    return int(time.time() * 1000)


@dataclass(frozen=True)
class Run:
    nav_run_id: str
    run_id: str
    file_name: str | None
    command_id: str | None
    ttl_ms: int = 0


@dataclass(frozen=True)
class StoredEvent:
    event_id: str
    body: bytes
    boot_id: str
    mono_ms: int
    sent: int | None
    created_at: int


class Store:
    def __init__(
        self,
        path: Path,
        boot_id: str,
        mono: Callable[[], int] = mono_ms,
        wall: Callable[[], int] = wall_ms,
    ) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA synchronous=FULL")
        self._db.executescript(SCHEMA)
        self.boot_id = boot_id
        self._lock = threading.RLock()
        self._mono = mono
        self._wall = wall

    def close(self) -> None:
        with self._lock:
            self._db.close()

    def _x(self, sql: str, params: Sequence[Any] = ()) -> sqlite3.Cursor:
        with self._lock:
            return self._db.execute(sql, params)

    def _one(self, sql: str, params: Sequence[Any] = ()) -> Any:
        with self._lock:
            return self._db.execute(sql, params).fetchone()

    def _all(self, sql: str, params: Sequence[Any] = ()) -> list[Any]:
        with self._lock:
            return self._db.execute(sql, params).fetchall()

    # --- start-up -----------------------------------------------------------

    def start_up(self) -> None:
        """Rows from an earlier boot start a full R5 period again; old rows go."""
        now_wall = self._wall()
        self._x("DELETE FROM commands WHERE created_at < ?", (now_wall - BACKSTOP_MS,))
        self._x("DELETE FROM runs WHERE created_at < ?", (now_wall - BACKSTOP_MS,))
        self._x("DELETE FROM events WHERE created_at < ?", (now_wall - BACKSTOP_MS,))
        self._x(
            "UPDATE commands SET boot_id = ?, received_mono_ms = ? WHERE boot_id <> ?",
            (self.boot_id, self._mono(), self.boot_id),
        )

    # --- R5 command memory --------------------------------------------------

    def remembered(self, command_id: str) -> bytes | None:
        row = self._one(
            "SELECT answer, ttl_ms, boot_id, received_mono_ms FROM commands WHERE command_id = ?",
            (command_id,),
        )
        if row is None:
            return None
        answer, ttl_ms, boot_id, received = row
        if boot_id == self.boot_id and received + ttl_ms + RETENTION_EXTRA_MS < self._mono():
            self._x("DELETE FROM commands WHERE command_id = ?", (command_id,))
            return None
        return bytes(answer)

    def remember(self, command_id: str, answer: bytes, ttl_ms: int) -> None:
        """Stores a final answer, or replaces it with a later one (COMPLETED)."""
        self._x(
            """INSERT INTO commands (command_id, ttl_ms, answer, boot_id, received_mono_ms, created_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(command_id) DO UPDATE SET answer = excluded.answer""",
            (command_id, ttl_ms, answer, self.boot_id, self._mono(), self._wall()),
        )

    # --- runs ---------------------------------------------------------------

    def add_run(
        self,
        nav_run_id: str,
        run_id: str,
        file_name: str | None,
        command_id: str | None,
        ttl_ms: int = 0,
    ) -> None:
        """`ttl_ms` is the dispatch's own time-to-live, kept for its COMPLETED answer (R5)."""
        self._x(
            """INSERT OR REPLACE INTO runs
                 (nav_run_id, run_id, file_name, command_id, ttl_ms, created_at)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (nav_run_id, run_id, file_name, command_id, ttl_ms, self._wall()),
        )

    def run(self, nav_run_id: str) -> Run | None:
        row = self._one(
            "SELECT nav_run_id, run_id, file_name, command_id, ttl_ms FROM runs WHERE nav_run_id = ?",
            (nav_run_id,),
        )
        return Run(*row) if row else None

    def newest_run(self) -> Run | None:
        row = self._one(
            "SELECT nav_run_id, run_id, file_name, command_id, ttl_ms FROM runs "
            "ORDER BY created_at DESC, rowid DESC LIMIT 1"
        )
        return Run(*row) if row else None

    def close_dispatch(self, nav_run_id: str) -> None:
        """The run's dispatch was answered COMPLETED: it is no longer open."""
        self._x("UPDATE runs SET command_id = NULL WHERE nav_run_id = ?", (nav_run_id,))

    # --- events -------------------------------------------------------------

    def add_event(self, event_id: str, body: bytes, mono: int) -> bool:
        """Adds an event; False when one with that ID is already stored."""
        cur = self._x(
            """INSERT OR IGNORE INTO events (event_id, body, boot_id, mono_ms, sent, created_at)
               VALUES (?, ?, ?, ?, NULL, ?)""",
            (event_id, body, self.boot_id, mono, self._wall()),
        )
        return cur.rowcount == 1

    def mark_previous_boot(self, event_id: str) -> None:
        """Marks an event as from before the current boot (sent with age 0)."""
        self._x("UPDATE events SET boot_id = ? WHERE event_id = ?", (PREVIOUS_BOOT, event_id))

    def mark_sent(self, event_id: str) -> None:
        self._x("UPDATE events SET sent = ? WHERE event_id = ?", (self._wall(), event_id))

    def unmark_recent(self, window_ms: int) -> None:
        self._x(
            "UPDATE events SET sent = NULL WHERE sent IS NOT NULL AND sent >= ?",
            (self._wall() - window_ms,),
        )

    def unsent_events(self, retention_ms: int) -> list[StoredEvent]:
        self._x("DELETE FROM events WHERE created_at < ?", (self._wall() - retention_ms,))
        rows = self._all(
            "SELECT event_id, body, boot_id, mono_ms, sent, created_at FROM events "
            "WHERE sent IS NULL ORDER BY created_at, rowid"
        )
        return [StoredEvent(r[0], bytes(r[1]), r[2], r[3], r[4], r[5]) for r in rows]

    # --- meta ---------------------------------------------------------------

    def get_meta(self, key: str) -> bytes | None:
        row = self._one("SELECT value FROM meta WHERE key = ?", (key,))
        return bytes(row[0]) if row else None

    def set_meta(self, key: str, value: bytes) -> None:
        self._x("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", (key, value))

    def delete_meta(self, key: str) -> None:
        self._x("DELETE FROM meta WHERE key = ?", (key,))

    def rows(self, table: str) -> Iterator[tuple[object, ...]]:
        """For tests only."""
        assert table in ("commands", "runs", "events", "meta")
        yield from self._x(f"SELECT * FROM {table}")

    # --- F-18a: signing keys and delivery answers ------------------------------------

    def put_signing_key(self, key_id: str, public_key: bytes) -> None:
        """Stores a key from enrollment (or the dev seed); keeps the two newest."""
        with self._lock:
            self._x(
                "INSERT OR REPLACE INTO signing_keys (key_id, public_key, created_at) VALUES (?, ?, ?)",
                (key_id, public_key, self._wall()),
            )
            self._x(
                "DELETE FROM signing_keys WHERE key_id NOT IN "
                "(SELECT key_id FROM signing_keys ORDER BY created_at DESC LIMIT 2)"
            )

    def signing_keys(self) -> dict[str, bytes]:
        rows = self._x("SELECT key_id, public_key FROM signing_keys ORDER BY key_id").fetchall()
        return {str(r[0]): bytes(r[1]) for r in rows}

    def delivery_answer(self, delivery_id: str) -> bytes | None:
        row = self._x(
            "SELECT answer FROM deliveries WHERE delivery_id = ?", (delivery_id,)
        ).fetchone()
        return None if row is None else bytes(row[0])

    def remember_delivery(self, delivery_id: str, answer: bytes) -> None:
        self._x(
            "INSERT OR IGNORE INTO deliveries (delivery_id, answer, created_at) VALUES (?, ?, ?)",
            (delivery_id, answer, self._wall()),
        )
