"""SQLite WAL persistence adapter for reminders and anti-spam state (`#56`, `REQ-CALL-001`)."""

from __future__ import annotations

import os
import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path

from tg_voice_caller.domain.models import (
    CallOutcome,
    Reminder,
    ReminderLang,
    ReminderStatus,
    ensure_utc,
)

_SCHEMA_SQL: str = """
CREATE TABLE IF NOT EXISTS reminders (
    id TEXT PRIMARY KEY,
    target_user_id INTEGER NOT NULL,
    fire_at_utc TEXT NOT NULL,
    text TEXT NOT NULL,
    lang TEXT NOT NULL,
    status TEXT NOT NULL,
    retry_count INTEGER NOT NULL DEFAULT 0,
    created_at_utc TEXT NOT NULL,
    updated_at_utc TEXT NOT NULL,
    fired_at_utc TEXT,
    last_error TEXT,
    fallback_sent INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_reminders_status_fire
    ON reminders (status, fire_at_utc);

CREATE TABLE IF NOT EXISTS call_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    reminder_id TEXT NOT NULL,
    target_user_id INTEGER NOT NULL,
    attempted_at_utc TEXT NOT NULL,
    outcome TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_call_attempts_time
    ON call_attempts (attempted_at_utc);

CREATE TABLE IF NOT EXISTS runtime_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at_utc TEXT NOT NULL
);
"""

_FLOOD_WAIT_STATE_KEY: str = "flood_wait_until_utc"


def _format_utc(dt: datetime) -> str:
    """Serialize a UTC datetime in sortable ISO-8601 format (`YYYY-MM-DDTHH:MM:SS.ffffffZ`)."""
    return ensure_utc(dt).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _parse_utc(raw: str) -> datetime:
    """Deserialize an ISO-8601 UTC timestamp string."""
    normalized = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
    return ensure_utc(datetime.fromisoformat(normalized))


def _row_to_reminder(row: sqlite3.Row) -> Reminder:
    """Convert a SQLite row into an immutable `Reminder` domain entity."""
    fired_raw = row["fired_at_utc"]
    return Reminder(
        id=str(row["id"]),
        target_user_id=int(row["target_user_id"]),
        fire_at_utc=_parse_utc(str(row["fire_at_utc"])),
        text=str(row["text"]),
        lang=ReminderLang.parse(str(row["lang"])),
        status=ReminderStatus(str(row["status"])),
        retry_count=int(row["retry_count"]),
        created_at_utc=_parse_utc(str(row["created_at_utc"])),
        updated_at_utc=_parse_utc(str(row["updated_at_utc"])),
        fired_at_utc=_parse_utc(str(fired_raw)) if fired_raw else None,
        last_error=str(row["last_error"]) if row["last_error"] is not None else None,
        fallback_sent=bool(row["fallback_sent"]),
    )


class SqliteReminderStore:
    """Persistent WAL-mode SQLite implementation of `ReminderStore` (`0o600` permissions)."""

    def __init__(self, db_path: Path | str) -> None:
        self._db_path: Path = Path(db_path)
        self._ensure_secure_parent()
        # isolation_level=None lets us manage explicit BEGIN IMMEDIATE transactions cleanly.
        self._conn: sqlite3.Connection = sqlite3.connect(
            str(self._db_path),
            timeout=5.0,
            isolation_level=None,
        )
        self._conn.row_factory = sqlite3.Row
        self._initialize()

    @property
    def db_path(self) -> Path:
        """Return the resolved path to the SQLite database file."""
        return self._db_path

    def _ensure_secure_parent(self) -> None:
        parent = self._db_path.parent
        parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(parent, 0o700)
        except OSError:
            pass

    def _enforce_file_permissions(self) -> None:
        for suffix in ("", "-wal", "-shm"):
            candidate = Path(f"{self._db_path}{suffix}")
            if candidate.exists():
                try:
                    os.chmod(candidate, 0o600)
                except OSError:
                    pass

    def _initialize(self) -> None:
        self._conn.execute("PRAGMA journal_mode=WAL;")
        self._conn.execute("PRAGMA synchronous=NORMAL;")
        self._conn.execute("PRAGMA busy_timeout=5000;")
        self._conn.execute("PRAGMA foreign_keys=ON;")
        self._conn.executescript(_SCHEMA_SQL)
        self._enforce_file_permissions()

    def add(self, reminder: Reminder) -> Reminder:
        """Insert a new reminder row durably."""
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO reminders (
                    id, target_user_id, fire_at_utc, text, lang, status,
                    retry_count, created_at_utc, updated_at_utc,
                    fired_at_utc, last_error, fallback_sent
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    reminder.id,
                    reminder.target_user_id,
                    _format_utc(reminder.fire_at_utc),
                    reminder.text,
                    reminder.lang.value,
                    reminder.status.value,
                    reminder.retry_count,
                    _format_utc(reminder.created_at_utc),
                    _format_utc(reminder.updated_at_utc),
                    _format_utc(reminder.fired_at_utc) if reminder.fired_at_utc else None,
                    reminder.last_error,
                    1 if reminder.fallback_sent else 0,
                ),
            )
        self._enforce_file_permissions()
        return reminder

    def get(self, reminder_id: str) -> Reminder | None:
        """Fetch a single reminder by ID."""
        row = self._conn.execute(
            "SELECT * FROM reminders WHERE id = ?",
            (reminder_id,),
        ).fetchone()
        return _row_to_reminder(row) if row is not None else None

    def list_reminders(self, *, include_terminal: bool = False) -> list[Reminder]:
        """List reminders ordered by scheduled fire time."""
        if include_terminal:
            rows = self._conn.execute(
                "SELECT * FROM reminders ORDER BY fire_at_utc ASC, created_at_utc ASC"
            ).fetchall()
        else:
            rows = self._conn.execute(
                """
                SELECT * FROM reminders
                WHERE status IN (?, ?, ?)
                ORDER BY fire_at_utc ASC, created_at_utc ASC
                """,
                (
                    ReminderStatus.SCHEDULED.value,
                    ReminderStatus.RETRIED.value,
                    ReminderStatus.FIRING.value,
                ),
            ).fetchall()
        return [_row_to_reminder(row) for row in rows]

    def cancel(self, reminder_id: str, *, now_utc: datetime) -> bool:
        """Cancel an active (`scheduled` or `retried`) reminder."""
        now_iso = _format_utc(now_utc)
        self._conn.execute("BEGIN IMMEDIATE")
        try:
            cursor = self._conn.execute(
                """
                UPDATE reminders
                SET status = ?, updated_at_utc = ?
                WHERE id = ? AND status IN (?, ?)
                """,
                (
                    ReminderStatus.CANCELLED.value,
                    now_iso,
                    reminder_id,
                    ReminderStatus.SCHEDULED.value,
                    ReminderStatus.RETRIED.value,
                ),
            )
            self._conn.execute("COMMIT")
            return cursor.rowcount > 0
        except Exception:
            self._conn.execute("ROLLBACK")
            raise

    def claim_due(self, *, now_utc: datetime, limit: int = 10) -> list[Reminder]:
        """Atomically transition due `scheduled`/`retried` reminders into `firing`."""
        now_iso = _format_utc(now_utc)
        self._conn.execute("BEGIN IMMEDIATE")
        try:
            rows = self._conn.execute(
                """
                SELECT * FROM reminders
                WHERE status IN (?, ?) AND fire_at_utc <= ?
                ORDER BY fire_at_utc ASC, created_at_utc ASC
                LIMIT ?
                """,
                (
                    ReminderStatus.SCHEDULED.value,
                    ReminderStatus.RETRIED.value,
                    now_iso,
                    limit,
                ),
            ).fetchall()
            if not rows:
                self._conn.execute("COMMIT")
                return []

            ids = [str(row["id"]) for row in rows]
            placeholders = ",".join("?" for _ in ids)
            self._conn.execute(
                f"""
                UPDATE reminders
                SET status = ?, updated_at_utc = ?
                WHERE id IN ({placeholders})
                """,
                [ReminderStatus.FIRING.value, now_iso, *ids],
            )
            claimed_rows = self._conn.execute(
                f"""
                SELECT * FROM reminders
                WHERE id IN ({placeholders})
                ORDER BY fire_at_utc ASC, created_at_utc ASC
                """,
                ids,
            ).fetchall()
            self._conn.execute("COMMIT")
            return [_row_to_reminder(row) for row in claimed_rows]
        except Exception:
            self._conn.execute("ROLLBACK")
            raise

    def mark_completed(self, reminder_ids: list[str], *, now_utc: datetime) -> None:
        """Transition reminders to terminal `completed` state."""
        if not reminder_ids:
            return
        now_iso = _format_utc(now_utc)
        placeholders = ",".join("?" for _ in reminder_ids)
        self._conn.execute("BEGIN IMMEDIATE")
        try:
            self._conn.execute(
                f"""
                UPDATE reminders
                SET status = ?, updated_at_utc = ?, fired_at_utc = ?, last_error = NULL
                WHERE id IN ({placeholders})
                """,
                [ReminderStatus.COMPLETED.value, now_iso, now_iso, *reminder_ids],
            )
            self._conn.execute("COMMIT")
        except Exception:
            self._conn.execute("ROLLBACK")
            raise

    def mark_retried(
        self,
        reminder_ids: list[str],
        *,
        next_fire_at_utc: datetime,
        now_utc: datetime,
        reason: str,
        increment_retry: bool = True,
        fallback_sent: bool = False,
    ) -> None:
        """Transition reminders to `retried` with a rescheduled `fire_at_utc`."""
        if not reminder_ids:
            return
        now_iso = _format_utc(now_utc)
        next_iso = _format_utc(next_fire_at_utc)
        placeholders = ",".join("?" for _ in reminder_ids)
        retry_increment = 1 if increment_retry else 0
        fallback_flag = 1 if fallback_sent else 0
        self._conn.execute("BEGIN IMMEDIATE")
        try:
            self._conn.execute(
                f"""
                UPDATE reminders
                SET status = ?,
                    fire_at_utc = ?,
                    retry_count = retry_count + ?,
                    updated_at_utc = ?,
                    last_error = ?,
                    fallback_sent = CASE WHEN fallback_sent = 1 OR ? = 1 THEN 1 ELSE 0 END
                WHERE id IN ({placeholders})
                """,
                [
                    ReminderStatus.RETRIED.value,
                    next_iso,
                    retry_increment,
                    now_iso,
                    reason,
                    fallback_flag,
                    *reminder_ids,
                ],
            )
            self._conn.execute("COMMIT")
        except Exception:
            self._conn.execute("ROLLBACK")
            raise

    def mark_failed(
        self,
        reminder_ids: list[str],
        *,
        now_utc: datetime,
        reason: str,
        fallback_sent: bool = False,
    ) -> None:
        """Transition reminders to terminal `failed` state."""
        if not reminder_ids:
            return
        now_iso = _format_utc(now_utc)
        placeholders = ",".join("?" for _ in reminder_ids)
        fallback_flag = 1 if fallback_sent else 0
        self._conn.execute("BEGIN IMMEDIATE")
        try:
            self._conn.execute(
                f"""
                UPDATE reminders
                SET status = ?,
                    updated_at_utc = ?,
                    last_error = ?,
                    fallback_sent = CASE WHEN fallback_sent = 1 OR ? = 1 THEN 1 ELSE 0 END
                WHERE id IN ({placeholders})
                """,
                [ReminderStatus.FAILED.value, now_iso, reason, fallback_flag, *reminder_ids],
            )
            self._conn.execute("COMMIT")
        except Exception:
            self._conn.execute("ROLLBACK")
            raise

    def record_call_attempt(
        self,
        *,
        reminder_id: str,
        target_user_id: int,
        attempted_at_utc: datetime,
        outcome: CallOutcome,
        detail: str = "",
    ) -> None:
        """Persist an outbound call attempt for cooldown and daily cap enforcement."""
        self._conn.execute("BEGIN IMMEDIATE")
        try:
            self._conn.execute(
                """
                INSERT INTO call_attempts (
                    reminder_id, target_user_id, attempted_at_utc, outcome, detail
                ) VALUES (?, ?, ?, ?, ?)
                """,
                (
                    reminder_id,
                    target_user_id,
                    _format_utc(attempted_at_utc),
                    outcome.value,
                    detail,
                ),
            )
            self._conn.execute("COMMIT")
        except Exception:
            self._conn.execute("ROLLBACK")
            raise

    def count_calls_for_day(self, *, day_utc: datetime) -> int:
        """Count call attempts recorded during the UTC calendar day containing `day_utc`."""
        utc_day = ensure_utc(day_utc)
        start = datetime(utc_day.year, utc_day.month, utc_day.day, tzinfo=UTC)
        end = start + timedelta(days=1)
        row = self._conn.execute(
            """
            SELECT COUNT(*) AS total
            FROM call_attempts
            WHERE attempted_at_utc >= ? AND attempted_at_utc < ?
            """,
            (_format_utc(start), _format_utc(end)),
        ).fetchone()
        return int(row["total"]) if row is not None else 0

    def get_last_call_at(self) -> datetime | None:
        """Return the UTC timestamp of the most recent outbound call attempt."""
        row = self._conn.execute(
            """
            SELECT attempted_at_utc
            FROM call_attempts
            ORDER BY attempted_at_utc DESC, id DESC
            LIMIT 1
            """
        ).fetchone()
        if row is None:
            return None
        return _parse_utc(str(row["attempted_at_utc"]))

    def get_flood_wait_until(self) -> datetime | None:
        """Return persisted UTC FloodWait pause expiry timestamp, if any."""
        row = self._conn.execute(
            "SELECT value FROM runtime_state WHERE key = ?",
            (_FLOOD_WAIT_STATE_KEY,),
        ).fetchone()
        if row is None:
            return None
        return _parse_utc(str(row["value"]))

    def set_flood_wait_until(self, until_utc: datetime, *, now_utc: datetime) -> None:
        """Persist a FloodWait pause expiry timestamp across restarts."""
        self._conn.execute("BEGIN IMMEDIATE")
        try:
            self._conn.execute(
                """
                INSERT INTO runtime_state (key, value, updated_at_utc)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET
                    value = excluded.value,
                    updated_at_utc = excluded.updated_at_utc
                """,
                (_FLOOD_WAIT_STATE_KEY, _format_utc(until_utc), _format_utc(now_utc)),
            )
            self._conn.execute("COMMIT")
        except Exception:
            self._conn.execute("ROLLBACK")
            raise

    def recover_stale_firing(self, *, now_utc: datetime, stale_after_seconds: int = 300) -> int:
        """Reset `firing` rows older than `stale_after_seconds` back to `retried` on startup."""
        cutoff = ensure_utc(now_utc) - timedelta(seconds=stale_after_seconds)
        now_iso = _format_utc(now_utc)
        self._conn.execute("BEGIN IMMEDIATE")
        try:
            cursor = self._conn.execute(
                """
                UPDATE reminders
                SET status = ?,
                    updated_at_utc = ?,
                    last_error = 'Recovered stale firing reminder after restart.'
                WHERE status = ? AND updated_at_utc <= ?
                """,
                (
                    ReminderStatus.RETRIED.value,
                    now_iso,
                    ReminderStatus.FIRING.value,
                    _format_utc(cutoff),
                ),
            )
            self._conn.execute("COMMIT")
            return cursor.rowcount
        except Exception:
            self._conn.execute("ROLLBACK")
            raise

    def close(self) -> None:
        """Close the SQLite connection."""
        self._conn.close()
