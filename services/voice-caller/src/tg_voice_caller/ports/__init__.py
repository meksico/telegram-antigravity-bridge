"""Hexagonal port interfaces (`#56`, `REQ-CALL-001`, `REQ-CALL-002`)."""

from __future__ import annotations

from datetime import datetime
from typing import Protocol, runtime_checkable

from tg_voice_caller.domain.models import (
    CallOutcome,
    CallResult,
    FallbackResult,
    Reminder,
    ReminderLang,
    SynthesizedAudio,
)


@runtime_checkable
class ReminderStore(Protocol):
    """Persistence port for reminders, call audit history, and FloodWait pause state."""

    def add(self, reminder: Reminder) -> Reminder:
        """Persist a new reminder."""
        ...

    def get(self, reminder_id: str) -> Reminder | None:
        """Fetch a reminder by ID, or None if not found."""
        ...

    def list_reminders(self, *, include_terminal: bool = False) -> list[Reminder]:
        """List reminders ordered by `fire_at_utc` ascending."""
        ...

    def cancel(self, reminder_id: str, *, now_utc: datetime) -> bool:
        """Cancel an active reminder. Returns True if cancelled, False if not active/missing."""
        ...

    def claim_due(self, *, now_utc: datetime, limit: int = 10) -> list[Reminder]:
        """Atomically claim due `scheduled`/`retried` reminders into `firing`."""
        ...

    def mark_completed(
        self,
        reminder_ids: list[str],
        *,
        now_utc: datetime,
    ) -> None:
        """Mark claimed reminders as `completed`."""
        ...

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
        """Reschedule claimed reminders as `retried` for a future timestamp."""
        ...

    def mark_failed(
        self,
        reminder_ids: list[str],
        *,
        now_utc: datetime,
        reason: str,
        fallback_sent: bool = False,
    ) -> None:
        """Mark claimed reminders as terminally `failed`."""
        ...

    def record_call_attempt(
        self,
        *,
        reminder_id: str,
        target_user_id: int,
        attempted_at_utc: datetime,
        outcome: CallOutcome,
        detail: str = "",
    ) -> None:
        """Record an outbound call attempt for cooldown and daily cap tracking."""
        ...

    def count_calls_for_day(self, *, day_utc: datetime) -> int:
        """Return total outbound call attempts recorded on the UTC calendar day of `day_utc`."""
        ...

    def get_last_call_at(self) -> datetime | None:
        """Return UTC timestamp of the most recent outbound call attempt, or None."""
        ...

    def get_flood_wait_until(self) -> datetime | None:
        """Return persisted UTC expiry of an active Telegram FloodWait pause, or None."""
        ...

    def set_flood_wait_until(self, until_utc: datetime, *, now_utc: datetime) -> None:
        """Persist the UTC expiry timestamp of a Telegram FloodWait pause."""
        ...

    def recover_stale_firing(self, *, now_utc: datetime, stale_after_seconds: int = 300) -> int:
        """Recover reminders stuck in `firing` after a crash back to `retried`."""
        ...

    def close(self) -> None:
        """Release underlying storage handles cleanly."""
        ...


@runtime_checkable
class TtsSynthesizer(Protocol):
    """Port for synthesizing reminder text into an ephemeral PCM/WAV audio file."""

    async def synthesize_to_file(
        self,
        text: str,
        *,
        lang: ReminderLang,
        repeat_count: int = 2,
        pause_seconds: float = 1.5,
    ) -> SynthesizedAudio:
        """Synthesize spoken audio into a temporary file owned by the caller for cleanup."""
        ...


@runtime_checkable
class CallTransport(Protocol):
    """Swappable outbound calling transport port (Telegram P2P VoIP, SIP, Pushover, DryRun)."""

    async def place_call(
        self,
        target_user_id: int,
        audio: SynthesizedAudio,
        *,
        ring_timeout_seconds: int = 35,
    ) -> CallResult:
        """Place an outbound voice call and play `audio` to `target_user_id`."""
        ...


@runtime_checkable
class FallbackNotifier(Protocol):
    """Port for delivering fallback text alerts when voice calls fail or hit FloodWait."""

    async def send_alert(
        self,
        target_user_id: int,
        reminder: Reminder,
        *,
        reason: str,
    ) -> FallbackResult:
        """Send a fallback text alert so the user never misses a reminder."""
        ...


__all__ = [
    "CallTransport",
    "FallbackNotifier",
    "ReminderStore",
    "TtsSynthesizer",
]
