"""Core domain entities and value objects (`#56`, `REQ-CALL-001`, `REQ-CALL-002`)."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, datetime
from enum import StrEnum
from pathlib import Path
from uuid import uuid4

from tg_voice_caller.domain.errors import ReminderValidationError

MAX_REMINDER_TEXT_LENGTH: int = 500


class ReminderStatus(StrEnum):
    """Lifecycle states of a persisted voice reminder (`REQ-CALL-001`)."""

    SCHEDULED = "scheduled"
    FIRING = "firing"
    COMPLETED = "completed"
    RETRIED = "retried"
    FAILED = "failed"
    CANCELLED = "cancelled"

    @property
    def is_terminal(self) -> bool:
        """Return True if the reminder will never be fired again."""
        return self in (
            ReminderStatus.COMPLETED,
            ReminderStatus.FAILED,
            ReminderStatus.CANCELLED,
        )

    @property
    def is_active(self) -> bool:
        """Return True if the reminder is still pending execution."""
        return self in (ReminderStatus.SCHEDULED, ReminderStatus.RETRIED)


class ReminderLang(StrEnum):
    """Supported neural TTS reminder languages (`REQ-CALL-002`)."""

    RU = "ru"
    UK = "uk"

    @classmethod
    def parse(cls, value: str) -> ReminderLang:
        """Parse and normalize a language tag (`ru`, `uk`, `ua`)."""
        normalized = value.strip().lower()
        if normalized in ("uk", "ua", "uk-ua"):
            return cls.UK
        if normalized in ("ru", "ru-ru"):
            return cls.RU
        raise ReminderValidationError(
            f"Unsupported reminder language '{value}'. Supported values: ru, uk."
        )


class CallOutcome(StrEnum):
    """Outcome of a single outbound call attempt."""

    ANSWERED = "answered"
    NO_ANSWER = "no_answer"
    DECLINED = "declined"
    BUSY = "busy"
    TIMED_OUT = "timed_out"
    ERROR = "error"

    @property
    def is_retryable_miss(self) -> bool:
        """Return True if this outcome represents an unanswered/missed call eligible for retry."""
        return self in (
            CallOutcome.NO_ANSWER,
            CallOutcome.DECLINED,
            CallOutcome.BUSY,
            CallOutcome.TIMED_OUT,
        )


class DispatchAction(StrEnum):
    """High-level outcome emitted by the scheduler for each processed batch."""

    COMPLETED = "completed"
    RETRIED = "retried"
    DEFERRED_COOLDOWN = "deferred_cooldown"
    DEFERRED_FLOOD_WAIT = "deferred_flood_wait"
    FAILED_DAILY_CAP = "failed_daily_cap"
    FAILED_WHITELIST = "failed_whitelist"
    FAILED_ERROR = "failed_error"


def ensure_utc(dt: datetime) -> datetime:
    """Normalize a timezone-aware datetime to UTC (rejects naive datetimes fail-closed)."""
    if dt.tzinfo is None or dt.utcoffset() is None:
        raise ReminderValidationError("Datetime must be timezone-aware (UTC)")
    return dt.astimezone(UTC)


def normalize_reminder_text(text: str) -> str:
    """Validate and normalize reminder text."""
    cleaned = " ".join(text.strip().split())
    if not cleaned:
        raise ReminderValidationError("Reminder text must not be empty")
    if len(cleaned) > MAX_REMINDER_TEXT_LENGTH:
        raise ReminderValidationError(
            f"Reminder text exceeds {MAX_REMINDER_TEXT_LENGTH} characters"
        )
    return cleaned


@dataclass(frozen=True)
class Reminder:
    """Immutable voice reminder entity persisted in SQLite (`REQ-CALL-001`)."""

    id: str
    target_user_id: int
    fire_at_utc: datetime
    text: str
    lang: ReminderLang
    status: ReminderStatus = ReminderStatus.SCHEDULED
    retry_count: int = 0
    created_at_utc: datetime = field(default_factory=lambda: datetime.now(UTC))
    updated_at_utc: datetime = field(default_factory=lambda: datetime.now(UTC))
    fired_at_utc: datetime | None = None
    last_error: str | None = None
    fallback_sent: bool = False

    def __post_init__(self) -> None:
        if not self.id.strip():
            raise ReminderValidationError("Reminder id must not be empty")
        if self.target_user_id <= 0:
            raise ReminderValidationError("target_user_id must be a positive integer")
        if self.retry_count < 0:
            raise ReminderValidationError("retry_count must be >= 0")
        object.__setattr__(self, "fire_at_utc", ensure_utc(self.fire_at_utc))
        object.__setattr__(self, "created_at_utc", ensure_utc(self.created_at_utc))
        object.__setattr__(self, "updated_at_utc", ensure_utc(self.updated_at_utc))
        if self.fired_at_utc is not None:
            object.__setattr__(self, "fired_at_utc", ensure_utc(self.fired_at_utc))
        object.__setattr__(self, "text", normalize_reminder_text(self.text))

    @classmethod
    def create(
        cls,
        *,
        target_user_id: int,
        fire_at_utc: datetime,
        text: str,
        lang: ReminderLang | str = ReminderLang.UK,
        now_utc: datetime | None = None,
        reminder_id: str | None = None,
    ) -> Reminder:
        """Create a new validated `SCHEDULED` reminder entity."""
        timestamp = ensure_utc(now_utc) if now_utc is not None else datetime.now(UTC)
        parsed_lang = lang if isinstance(lang, ReminderLang) else ReminderLang.parse(lang)
        return cls(
            id=reminder_id or uuid4().hex[:12],
            target_user_id=target_user_id,
            fire_at_utc=ensure_utc(fire_at_utc),
            text=normalize_reminder_text(text),
            lang=parsed_lang,
            status=ReminderStatus.SCHEDULED,
            retry_count=0,
            created_at_utc=timestamp,
            updated_at_utc=timestamp,
        )


@dataclass(frozen=True)
class SynthesizedAudio:
    """Ephemeral synthesized PCM/WAV artifact on disk with explicit cleanup (`REQ-CALL-002`)."""

    path: Path
    voice: str
    lang: ReminderLang
    sample_rate: int
    channels: int
    duration_seconds: float
    audio_format: str = "pcm_s16le"

    def cleanup(self) -> None:
        """Delete the ephemeral audio file if it exists (idempotent)."""
        try:
            self.path.unlink(missing_ok=True)
        except OSError:
            pass


@dataclass(frozen=True)
class CallResult:
    """Result returned by a `CallTransport` adapter after attempting a call."""

    outcome: CallOutcome
    duration_seconds: float = 0.0
    detail: str = ""


@dataclass(frozen=True)
class FallbackResult:
    """Result returned by a `FallbackNotifier` adapter."""

    delivered: bool
    message_id: int | None = None
    detail: str = ""


@dataclass(frozen=True)
class DispatchResult:
    """Summary of how the scheduler processed one reminder (or a coalesced batch)."""

    reminder_ids: tuple[str, ...]
    action: DispatchAction
    detail: str
    spoken_text: str | None = None
    defer_until_utc: datetime | None = None
    fallback_sent: bool = False
    call_outcome: CallOutcome | None = None
