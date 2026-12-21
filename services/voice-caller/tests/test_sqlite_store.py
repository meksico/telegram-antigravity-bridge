"""Unit tests for `SqliteReminderStore` WAL mode, `0o600` perms, and restarts (`#56`)."""

from __future__ import annotations

import sqlite3
import stat
from datetime import UTC, datetime, timedelta
from pathlib import Path

from tg_voice_caller.adapters import SqliteReminderStore
from tg_voice_caller.domain import CallOutcome, Reminder, ReminderLang, ReminderStatus

BASE_NOW: datetime = datetime(2026, 12, 21, 10, 0, 0, tzinfo=UTC)


def test_sqlite_wal_mode_permissions_and_restart_persistence(tmp_path: Path) -> None:
    """Verify WAL mode, `0o600` DB file permissions, and restart durability (#56, REQ-CALL-001)."""
    db_path = tmp_path / ".state" / "reminders.db"
    store = SqliteReminderStore(db_path)

    # Confirm WAL mode and strict file/dir permissions.
    conn = sqlite3.connect(str(db_path))
    try:
        journal_mode = conn.execute("PRAGMA journal_mode;").fetchone()[0]
    finally:
        conn.close()
    assert str(journal_mode).lower() == "wal"
    assert stat.S_IMODE(db_path.parent.stat().st_mode) == 0o700
    assert stat.S_IMODE(db_path.stat().st_mode) == 0o600

    rem = Reminder.create(
        target_user_id=101,
        fire_at_utc=BASE_NOW + timedelta(minutes=5),
        text="Перевірити воду",
        lang=ReminderLang.UK,
        now_utc=BASE_NOW,
        reminder_id="rem-001",
    )
    store.add(rem)
    store.set_flood_wait_until(BASE_NOW + timedelta(seconds=90), now_utc=BASE_NOW)
    store.record_call_attempt(
        reminder_id="rem-000",
        target_user_id=101,
        attempted_at_utc=BASE_NOW - timedelta(minutes=1),
        outcome=CallOutcome.ANSWERED,
    )
    store.close()

    # Reopen store to simulate daemon/host restart.
    reopened = SqliteReminderStore(db_path)
    try:
        loaded = reopened.get("rem-001")
        assert loaded is not None
        assert loaded.text == "Перевірити воду"
        assert loaded.status == ReminderStatus.SCHEDULED
        assert reopened.get_flood_wait_until() == BASE_NOW + timedelta(seconds=90)
        assert reopened.count_calls_for_day(day_utc=BASE_NOW) == 1
        assert reopened.get_last_call_at() == BASE_NOW - timedelta(minutes=1)
    finally:
        reopened.close()


def test_sqlite_full_lifecycle_transitions_and_stale_recovery(tmp_path: Path) -> None:
    """Verify scheduled/firing/retried/completed/failed/cancelled transitions & crash recovery."""
    store = SqliteReminderStore(tmp_path / "reminders.db")
    try:
        r_ok = Reminder.create(
            target_user_id=101,
            fire_at_utc=BASE_NOW,
            text="First",
            now_utc=BASE_NOW,
            reminder_id="r-ok",
        )
        r_cancel = Reminder.create(
            target_user_id=101,
            fire_at_utc=BASE_NOW + timedelta(minutes=10),
            text="Cancel me",
            now_utc=BASE_NOW,
            reminder_id="r-cancel",
        )
        r_stale = Reminder.create(
            target_user_id=101,
            fire_at_utc=BASE_NOW - timedelta(minutes=10),
            text="Stale crash",
            now_utc=BASE_NOW - timedelta(minutes=10),
            reminder_id="r-stale",
        )
        store.add(r_ok)
        store.add(r_cancel)
        store.add(r_stale)

        # Cancel active reminder succeeds once, second cancel returns False.
        assert store.cancel("r-cancel", now_utc=BASE_NOW) is True
        assert store.cancel("r-cancel", now_utc=BASE_NOW) is False
        cancelled = store.get("r-cancel")
        assert cancelled is not None and cancelled.status == ReminderStatus.CANCELLED

        # Claim due returns r-stale and r-ok in firing state; second claim is empty.
        claimed = store.claim_due(now_utc=BASE_NOW)
        assert [item.id for item in claimed] == ["r-stale", "r-ok"]
        assert all(item.status == ReminderStatus.FIRING for item in claimed)
        assert store.claim_due(now_utc=BASE_NOW) == []

        # Retry then complete r-ok.
        store.mark_retried(
            ["r-ok"],
            next_fire_at_utc=BASE_NOW + timedelta(seconds=120),
            now_utc=BASE_NOW,
            reason="No answer",
            increment_retry=True,
        )
        retried = store.get("r-ok")
        assert retried is not None
        assert retried.status == ReminderStatus.RETRIED
        assert retried.retry_count == 1

        reclaimed = store.claim_due(now_utc=BASE_NOW + timedelta(seconds=120))
        assert [item.id for item in reclaimed] == ["r-ok"]
        store.mark_completed(["r-ok"], now_utc=BASE_NOW + timedelta(seconds=125))
        completed = store.get("r-ok")
        assert completed is not None and completed.status == ReminderStatus.COMPLETED

        # Recover r-stale stuck in `firing` after 6 minutes.
        recovered = store.recover_stale_firing(
            now_utc=BASE_NOW + timedelta(minutes=6),
            stale_after_seconds=300,
        )
        assert recovered == 1
        recovered_row = store.get("r-stale")
        assert recovered_row is not None and recovered_row.status == ReminderStatus.RETRIED

        # Mark r-stale terminally failed.
        store.mark_failed(
            ["r-stale"],
            now_utc=BASE_NOW + timedelta(minutes=7),
            reason="Permanent error",
            fallback_sent=True,
        )
        failed_row = store.get("r-stale")
        assert failed_row is not None
        assert failed_row.status == ReminderStatus.FAILED
        assert failed_row.fallback_sent is True
        assert store.list_reminders(include_terminal=False) == []
        assert len(store.list_reminders(include_terminal=True)) == 3
    finally:
        store.close()
