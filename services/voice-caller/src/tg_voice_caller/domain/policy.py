"""Fail-closed anti-spam policy and collision coalescing (`#56`, `REQ-CALL-002`).

Invariants enforced structurally before any outbound call:
1. Single-target hard whitelist (`target_user_id == config.target_user_id`).
2. Immediate pause on Telegram `FloodWaitError` (`seconds + flood_wait_buffer_seconds`).
3. Configurable daily call cap (default `30/day`).
4. Minimum `120s` cooldown between calls (deferring or coalescing collisions).
5. Maximum `1` automatic retry (`120s` delay) on missed/unanswered calls.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from enum import StrEnum

from tg_voice_caller.domain.errors import TargetNotWhitelistedError
from tg_voice_caller.domain.models import Reminder, ReminderLang, ensure_utc


class PolicyAction(StrEnum):
    """Decision returned by `RateLimitPolicy.evaluate_call`."""

    ALLOW = "allow"
    REJECT_WHITELIST = "reject_whitelist"
    PAUSE_FLOOD_WAIT = "pause_flood_wait"
    REJECT_DAILY_CAP = "reject_daily_cap"
    DEFER_COOLDOWN = "defer_cooldown"


@dataclass(frozen=True)
class RateLimitConfig:
    """Anti-spam guardrail parameters (`REQ-CALL-002`)."""

    target_user_id: int
    cooldown_seconds: int = 120
    daily_cap: int = 30
    max_retries: int = 1
    retry_delay_seconds: int = 120
    flood_wait_buffer_seconds: int = 15
    ring_timeout_seconds: int = 35
    coalesce_window_seconds: int = 120

    def __post_init__(self) -> None:
        if self.target_user_id <= 0:
            raise ValueError("target_user_id must be a positive Telegram user ID")
        if self.cooldown_seconds < 120:
            raise ValueError("cooldown_seconds must be >= 120s per REQ-CALL-002")
        if self.daily_cap < 1:
            raise ValueError("daily_cap must be >= 1")
        if self.max_retries < 0 or self.max_retries > 1:
            raise ValueError("max_retries must be 0 or 1 per REQ-CALL-002")
        if self.retry_delay_seconds < 120:
            raise ValueError("retry_delay_seconds must be >= 120s per REQ-CALL-002")
        if self.flood_wait_buffer_seconds < 0:
            raise ValueError("flood_wait_buffer_seconds must be >= 0")
        if self.ring_timeout_seconds < 5:
            raise ValueError("ring_timeout_seconds must be >= 5")
        if self.coalesce_window_seconds < 0:
            raise ValueError("coalesce_window_seconds must be >= 0")


@dataclass(frozen=True)
class PolicyDecision:
    """Result of evaluating a candidate outbound call against `RateLimitPolicy`."""

    action: PolicyAction
    reason: str
    defer_until_utc: datetime | None = None

    @property
    def allowed(self) -> bool:
        """Return True if the call is allowed to proceed immediately."""
        return self.action == PolicyAction.ALLOW


class RateLimitPolicy:
    """Enforces single-target whitelist, cooldown, daily cap, retries, and FloodWait pauses."""

    def __init__(self, config: RateLimitConfig) -> None:
        self._config: RateLimitConfig = config

    @property
    def config(self) -> RateLimitConfig:
        """Return immutable rate-limit configuration."""
        return self._config

    def assert_target_allowed(self, target_user_id: int) -> None:
        """Fail closed if `target_user_id` does not match the sole whitelisted user."""
        if target_user_id != self._config.target_user_id:
            raise TargetNotWhitelistedError(
                f"Target user {target_user_id} is blocked by single-target whitelist "
                f"(allowed: {self._config.target_user_id})."
            )

    def evaluate_call(
        self,
        *,
        target_user_id: int,
        now_utc: datetime,
        calls_today: int,
        last_call_at_utc: datetime | None,
        flood_wait_until_utc: datetime | None,
    ) -> PolicyDecision:
        """Evaluate whether an outbound call may proceed now, must defer, or is blocked."""
        now = ensure_utc(now_utc)

        if target_user_id != self._config.target_user_id:
            return PolicyDecision(
                action=PolicyAction.REJECT_WHITELIST,
                reason=(
                    f"Target user {target_user_id} does not match whitelisted "
                    f"TARGET_USER_ID ({self._config.target_user_id})."
                ),
            )

        if flood_wait_until_utc is not None:
            pause_until = ensure_utc(flood_wait_until_utc)
            if pause_until > now:
                remaining = int((pause_until - now).total_seconds())
                return PolicyDecision(
                    action=PolicyAction.PAUSE_FLOOD_WAIT,
                    reason=f"FloodWait pause active ({remaining}s remaining).",
                    defer_until_utc=pause_until,
                )

        if calls_today >= self._config.daily_cap:
            return PolicyDecision(
                action=PolicyAction.REJECT_DAILY_CAP,
                reason=(
                    f"Daily call cap reached ({calls_today}/{self._config.daily_cap} calls today)."
                ),
            )

        if last_call_at_utc is not None:
            last_call = ensure_utc(last_call_at_utc)
            cooldown_until = last_call + timedelta(seconds=self._config.cooldown_seconds)
            if cooldown_until > now:
                remaining = int((cooldown_until - now).total_seconds())
                return PolicyDecision(
                    action=PolicyAction.DEFER_COOLDOWN,
                    reason=(
                        f"Minimum {self._config.cooldown_seconds}s cooldown active "
                        f"({remaining}s remaining)."
                    ),
                    defer_until_utc=cooldown_until,
                )

        return PolicyDecision(action=PolicyAction.ALLOW, reason="Policy checks passed.")

    def compute_flood_wait_until(self, now_utc: datetime, flood_seconds: int) -> datetime:
        """Compute pause expiry timestamp (`now + flood_seconds + buffer`)."""
        if flood_seconds < 0:
            raise ValueError("flood_seconds must be >= 0")
        now = ensure_utc(now_utc)
        total_delay = flood_seconds + self._config.flood_wait_buffer_seconds
        return now + timedelta(seconds=total_delay)

    def can_retry(self, reminder: Reminder) -> bool:
        """Return True if the reminder has remaining automatic retry budget."""
        return reminder.retry_count < self._config.max_retries

    def compute_retry_at(self, now_utc: datetime) -> datetime:
        """Compute next retry timestamp (`now + retry_delay_seconds`)."""
        now = ensure_utc(now_utc)
        return now + timedelta(seconds=self._config.retry_delay_seconds)


def coalesce_reminder_texts(reminders: Sequence[Reminder]) -> tuple[str, ReminderLang]:
    """Merge one or more simultaneously due reminders into a single natural spoken prompt.

    Why coalescing exists (`REQ-CALL-002`): When two reminders collide within the same firing
    window, combining them into one call avoids burst-dialing and satisfies the 120s cooldown
    without forcing the user to wait 2 minutes for the second reminder.
    """
    if not reminders:
        raise ValueError("reminders must not be empty")

    primary_lang = reminders[0].lang
    if len(reminders) == 1:
        return reminders[0].text, primary_lang

    intro = (
        "У вас несколько напоминаний. "
        if primary_lang == ReminderLang.RU
        else "У вас кілька нагадувань. "
    )
    parts: list[str] = []
    for index, item in enumerate(reminders, start=1):
        snippet = item.text.rstrip(".!?")
        parts.append(f"{index}: {snippet}.")
    return intro + " ".join(parts), primary_lang
