"""
state_db.py — SQLite-backed resume-state tracker for chunk uploads.

One row per file; keyed by file_key = "{sensor_type}:{timestamp_ms}".
WAL mode is enabled for robustness against process kills.
"""
from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from typing import Optional, Tuple


_CREATE_TABLE = """
CREATE TABLE IF NOT EXISTS upload_state (
    file_key         TEXT PRIMARY KEY,
    last_acked_chunk INTEGER NOT NULL DEFAULT -1,
    status           TEXT NOT NULL DEFAULT 'pending',
    retry_count      INTEGER NOT NULL DEFAULT 0,
    updated_at       TEXT NOT NULL
);
"""

# status values
STATUS_PENDING   = "pending"
STATUS_UPLOADING = "uploading"
STATUS_DONE      = "done"
STATUS_FAILED    = "failed"


class UploadStateDb:
    def __init__(self, db_path: str) -> None:
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=NORMAL")
        self._conn.executescript(_CREATE_TABLE)
        self._conn.commit()

    # ------------------------------------------------------------------
    # Reads
    # ------------------------------------------------------------------

    def get(self, file_key: str) -> Optional[Tuple[int, str, int]]:
        """Return (last_acked_chunk, status, retry_count) or None if not found."""
        row = self._conn.execute(
            "SELECT last_acked_chunk, status, retry_count FROM upload_state WHERE file_key = ?",
            (file_key,),
        ).fetchone()
        return row  # type: ignore[return-value]

    # ------------------------------------------------------------------
    # Writes
    # ------------------------------------------------------------------

    def update_ack(self, file_key: str, chunk_index: int) -> None:
        """Upsert a successful ACK. Called after every server acknowledgement."""
        now = _now()
        self._conn.execute(
            """
            INSERT INTO upload_state (file_key, last_acked_chunk, status, retry_count, updated_at)
            VALUES (?, ?, 'uploading', 0, ?)
            ON CONFLICT(file_key) DO UPDATE SET
                last_acked_chunk = excluded.last_acked_chunk,
                status           = 'uploading',
                updated_at       = excluded.updated_at
            """,
            (file_key, chunk_index, now),
        )
        self._conn.commit()

    def mark_done(self, file_key: str) -> None:
        self._upsert_status(file_key, STATUS_DONE)

    def mark_failed(self, file_key: str, retry_count: int) -> None:
        now = _now()
        self._conn.execute(
            """
            INSERT INTO upload_state (file_key, last_acked_chunk, status, retry_count, updated_at)
            VALUES (?, -1, 'failed', ?, ?)
            ON CONFLICT(file_key) DO UPDATE SET
                status      = 'failed',
                retry_count = excluded.retry_count,
                updated_at  = excluded.updated_at
            """,
            (file_key, retry_count, now),
        )
        self._conn.commit()

    def increment_retry(self, file_key: str) -> int:
        """Increment retry_count and return the new value."""
        now = _now()
        self._conn.execute(
            """
            INSERT INTO upload_state (file_key, last_acked_chunk, status, retry_count, updated_at)
            VALUES (?, -1, 'pending', 1, ?)
            ON CONFLICT(file_key) DO UPDATE SET
                retry_count = retry_count + 1,
                updated_at  = excluded.updated_at
            """,
            (file_key, now),
        )
        self._conn.commit()
        row = self._conn.execute(
            "SELECT retry_count FROM upload_state WHERE file_key = ?", (file_key,)
        ).fetchone()
        return int(row[0])

    def close(self) -> None:
        self._conn.close()

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _upsert_status(self, file_key: str, status: str) -> None:
        now = _now()
        self._conn.execute(
            """
            INSERT INTO upload_state (file_key, last_acked_chunk, status, retry_count, updated_at)
            VALUES (?, -1, ?, 0, ?)
            ON CONFLICT(file_key) DO UPDATE SET
                status     = excluded.status,
                updated_at = excluded.updated_at
            """,
            (file_key, status, now),
        )
        self._conn.commit()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()
