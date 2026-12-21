"""Unit tests for domain entities and anti-spam `RateLimitPolicy` (`#56`, `REQ-CALL-001/002`)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from tg_voice_caller.domain import (
    PolicyAction,
    RateLimitConfig,
    RateLimitPolicy,
    Reminder,
    ReminderLang,
    ReminderStatus,
    ReminderValidationError,
    TargetNotWhitelistedError,
    coalesce_reminder_texts,
)

BASE_NOW: datetime = datetime(2026, 12, 21, 10, 0, 0, tzinfo=UTC)


def test_reminder_validation_and_lang_parsing() -> None:
    """Verify `Reminder.create` enforces UTC timestamps, non-empty text, and RU/UK langs (#56)."""
    reminder = Reminder.create(
        target_user_id=123456,
        fire_at_utc=BASE_NOW + timedelta(minutes=5),
        text="  Перевір   воду  ",
        lang="ua",
        now_utc=BASE_NOW,
    )
    assert reminder.text == "Перевір воду"
    assert reminder.lang == ReminderLang.UK
    assert reminder.status == ReminderStatus.SCHEDULED
    assert reminder.status.is_active is True
    assert reminder.status.is_terminal is False

    assert ReminderLang.parse("ru-RU") == ReminderLang.RU
    assert ReminderLang.parse("uk") == ReminderLang.UK

    with pytest.raises(ReminderValidationError, match="must not be empty"):
        Reminder.create(target_user_id=123, fire_at_utc=BASE_NOW, text="   ")

    with pytest.raises(ReminderValidationError, match="timezone-aware"):
        Reminder.create(
            target_user_id=123,
            fire_at_utc=datetime(2026, 12, 21, 10, 5, 0),
            text="Test",
        )

    with pytest.raises(ReminderValidationError, match="Unsupported reminder language"):
        ReminderLang.parse("fr")


def test_rate_limit_config_invariants() -> None:
    """Verify `RateLimitConfig` fails closed on unsafe cooldown, retry, or target IDs (#56)."""
    with pytest.raises(ValueError, match="target_user_id"):
        RateLimitConfig(target_user_id=0)
    with pytest.raises(ValueError, match="cooldown_seconds"):
        RateLimitConfig(target_user_id=100, cooldown_seconds=60)
    with pytest.raises(ValueError, match="max_retries"):
        RateLimitConfig(target_user_id=100, max_retries=2)
    with pytest.raises(ValueError, match="retry_delay_seconds"):
        RateLimitConfig(target_user_id=100, retry_delay_seconds=30)


def test_policy_single_target_whitelist() -> None:
    """Verify single-target `TARGET_USER_ID` whitelist rejects any foreign recipient (#56)."""
    policy = RateLimitPolicy(RateLimitConfig(target_user_id=777))
    policy.assert_target_allowed(777)

    with pytest.raises(TargetNotWhitelistedError):
        policy.assert_target_allowed(888)

    decision = policy.evaluate_call(
        target_user_id=888,
        now_utc=BASE_NOW,
        calls_today=0,
        last_call_at_utc=None,
        flood_wait_until_utc=None,
    )
    assert decision.allowed is False
    assert decision.action == PolicyAction.REJECT_WHITELIST


def test_policy_cooldown_daily_cap_and_flood_wait() -> None:
    """Verify 120s cooldown, daily cap (default 30), and FloodWait + buffer pause (#56)."""
    policy = RateLimitPolicy(
        RateLimitConfig(
            target_user_id=777,
            cooldown_seconds=120,
            daily_cap=30,
            flood_wait_buffer_seconds=15,
        )
    )

    # Active FloodWait takes precedence over everything except whitelist.
    pause_until = policy.compute_flood_wait_until(BASE_NOW, flood_seconds=45)
    assert pause_until == BASE_NOW + timedelta(seconds=60)
    fw_decision = policy.evaluate_call(
        target_user_id=777,
        now_utc=BASE_NOW + timedelta(seconds=10),
        calls_today=0,
        last_call_at_utc=None,
        flood_wait_until_utc=pause_until,
    )
    assert fw_decision.action == PolicyAction.PAUSE_FLOOD_WAIT
    assert fw_decision.defer_until_utc == pause_until

    # Daily cap reached blocks calls.
    cap_decision = policy.evaluate_call(
        target_user_id=777,
        now_utc=BASE_NOW,
        calls_today=30,
        last_call_at_utc=None,
        flood_wait_until_utc=None,
    )
    assert cap_decision.action == PolicyAction.REJECT_DAILY_CAP

    # Cooldown defers calls within 120s of the last call.
    last_call = BASE_NOW - timedelta(seconds=50)
    cd_decision = policy.evaluate_call(
        target_user_id=777,
        now_utc=BASE_NOW,
        calls_today=5,
        last_call_at_utc=last_call,
        flood_wait_until_utc=None,
    )
    assert cd_decision.action == PolicyAction.DEFER_COOLDOWN
    assert cd_decision.defer_until_utc == last_call + timedelta(seconds=120)

    # At exactly >= 120s elapsed, call is allowed.
    ok_decision = policy.evaluate_call(
        target_user_id=777,
        now_utc=last_call + timedelta(seconds=120),
        calls_today=5,
        last_call_at_utc=last_call,
        flood_wait_until_utc=None,
    )
    assert ok_decision.allowed is True
    assert ok_decision.action == PolicyAction.ALLOW


def test_coalesce_reminder_texts_ru_and_uk() -> None:
    """Verify colliding due reminders coalesce cleanly in both RU and UK (#56)."""
    r1 = Reminder.create(
        target_user_id=1,
        fire_at_utc=BASE_NOW,
        text="Перевір воду",
        lang=ReminderLang.UK,
        now_utc=BASE_NOW,
    )
    r2 = Reminder.create(
        target_user_id=1,
        fire_at_utc=BASE_NOW,
        text="Вимкни духовку!",
        lang=ReminderLang.UK,
        now_utc=BASE_NOW,
    )
    text_uk, lang_uk = coalesce_reminder_texts([r1, r2])
    assert lang_uk == ReminderLang.UK
    assert "У вас кілька нагадувань." in text_uk
    assert "1: Перевір воду." in text_uk
    assert "2: Вимкни духовку." in text_uk

    r_ru = Reminder.create(
        target_user_id=1,
        fire_at_utc=BASE_NOW,
        text="Проверь чайник",
        lang=ReminderLang.RU,
        now_utc=BASE_NOW,
    )
    text_ru, lang_ru = coalesce_reminder_texts([r_ru, r2])
    assert lang_ru == ReminderLang.RU
    assert "У вас несколько напоминаний." in text_ru
