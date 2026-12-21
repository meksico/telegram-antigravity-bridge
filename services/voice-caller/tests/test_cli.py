"""Unit tests for `tg-remind` CLI (`add`, `list`, `cancel`, `dry-run`) (`#56`, `REQ-CALL-001`)."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from tg_voice_caller import __version__
from tg_voice_caller.cli import main, parse_at_spec, parse_duration_spec
from tg_voice_caller.domain import ReminderValidationError

BASE_NOW: datetime = datetime(2026, 12, 21, 10, 0, 0, tzinfo=UTC)


def test_parse_duration_spec_valid_and_invalid() -> None:
    """Verify `--in` duration parsing (`5m`, `1h30m`, `45s`) and fail-closed errors (#56)."""
    assert parse_duration_spec("5m") == timedelta(minutes=5)
    assert parse_duration_spec("1h30m") == timedelta(hours=1, minutes=30)
    assert parse_duration_spec("45s") == timedelta(seconds=45)
    assert parse_duration_spec("1d2h") == timedelta(days=1, hours=2)

    for bad in ("", "0m", "abc", "5x", "-5m", "5m foo"):
        with pytest.raises(ReminderValidationError):
            parse_duration_spec(bad)


def test_parse_at_spec_wall_clock_rollover_and_iso() -> None:
    """Verify `--at HH:MM` respects timezone, rolls over past times to tomorrow, and parses ISO."""
    # BASE_NOW is 10:00 UTC = 12:00 Europe/Kyiv (UTC+2 in December).
    same_day = parse_at_spec("14:30", now_utc=BASE_NOW, tz_name="Europe/Kyiv")
    assert same_day == datetime(2026, 12, 21, 12, 30, 0, tzinfo=UTC)

    next_day = parse_at_spec("11:00", now_utc=BASE_NOW, tz_name="Europe/Kyiv")
    assert next_day == datetime(2026, 12, 22, 9, 0, 0, tzinfo=UTC)

    iso = parse_at_spec("2026-12-21T15:00:00+02:00", now_utc=BASE_NOW, tz_name="UTC")
    assert iso == datetime(2026, 12, 21, 13, 0, 0, tzinfo=UTC)

    with pytest.raises(ReminderValidationError):
        parse_at_spec("25:99", now_utc=BASE_NOW, tz_name="UTC")


def test_cli_add_list_cancel_and_dry_run(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Verify end-to-end `tg-remind` CLI subcommands (`add`, `list`, `cancel`, `dry-run`)."""
    db_path = tmp_path / ".state" / "reminders.db"
    env_file = tmp_path / "empty.env"
    common = ["--db", str(db_path), "--target-user-id", "12345", "--env-file", str(env_file)]

    # 1. Add via --in 5m (UK).
    rc = main(
        [*common, "add", "--in", "5m", "--text", "Перевір воду", "--lang", "uk", "--json"],
        now_utc=BASE_NOW,
    )
    assert rc == 0
    created_in = json.loads(capsys.readouterr().out)
    assert created_in["lang"] == "uk"
    assert created_in["fire_at_utc"] == (BASE_NOW + timedelta(minutes=5)).isoformat()
    assert created_in["status"] == "scheduled"

    # 2. Add via --at 15:00 (RU).
    rc = main(
        [
            *common,
            "add",
            "--at",
            "15:00",
            "--tz",
            "UTC",
            "--text",
            "Позвони маме",
            "--lang",
            "ru",
            "--json",
        ],
        now_utc=BASE_NOW,
    )
    assert rc == 0
    created_at = json.loads(capsys.readouterr().out)
    assert created_at["lang"] == "ru"
    assert created_at["fire_at_utc"] == datetime(2026, 12, 21, 15, 0, 0, tzinfo=UTC).isoformat()

    # 3. List active reminders.
    rc = main([*common, "list", "--json"], now_utc=BASE_NOW)
    assert rc == 0
    listed = json.loads(capsys.readouterr().out)
    assert [item["id"] for item in listed] == [created_in["id"], created_at["id"]]

    # 4. Cancel first reminder and verify list filters it out unless --all is passed.
    rc = main([*common, "cancel", created_in["id"], "--json"], now_utc=BASE_NOW)
    assert rc == 0
    cancel_res = json.loads(capsys.readouterr().out)
    assert cancel_res == {"id": created_in["id"], "cancelled": True}

    rc = main([*common, "list", "--json"], now_utc=BASE_NOW)
    assert rc == 0
    active = json.loads(capsys.readouterr().out)
    assert [item["id"] for item in active] == [created_at["id"]]

    rc = main([*common, "list", "--all", "--json"], now_utc=BASE_NOW)
    assert rc == 0
    all_items = json.loads(capsys.readouterr().out)
    assert len(all_items) == 2

    # Cancelling an already-cancelled reminder returns exit code 1.
    rc = main([*common, "cancel", created_in["id"]], now_utc=BASE_NOW)
    assert rc == 1
    capsys.readouterr()

    # 5. Offline dry-run verifies policy without mutating scheduled reminders.
    rc = main(
        [*common, "dry-run", "--text", "Тест", "--lang", "uk", "--no-tts", "--json"],
        now_utc=BASE_NOW,
    )
    assert rc == 0
    dry_report = json.loads(capsys.readouterr().out)
    assert dry_report["policy_action"] == "allow"
    assert dry_report["tts_synthesized"] is False
    assert dry_report["ephemeral_cleaned_up"] is True


def test_cli_version_flag(capsys: pytest.CaptureFixture[str]) -> None:
    """Verify `tg-remind --version` matches SemVer single source (`__version__`)."""
    with pytest.raises(SystemExit) as exc_info:
        main(["--version"])
    assert exc_info.value.code == 0
    assert __version__ in capsys.readouterr().out


def test_cli_respects_custom_voice_env_overrides(tmp_path: Path) -> None:
    """Verify `TG_CALLER_VOICE_UK` / `TG_CALLER_VOICE_RU` override default EdgeTTS voices."""
    from tg_voice_caller.adapters import EdgeTtsAdapter
    from tg_voice_caller.config import VoiceCallerConfig
    from tg_voice_caller.domain import ReminderLang

    env_file = tmp_path / "caller.env"
    env_file.write_text(
        "\n".join(
            [
                "TARGET_USER_ID=555",
                "TG_CALLER_VOICE_UK=uk-UA-OstapNeural",
                "TG_CALLER_VOICE_RU=ru-RU-DmitryNeural",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    cfg = VoiceCallerConfig.from_env(env_file=env_file, environ={})
    assert cfg.voice_uk == "uk-UA-OstapNeural"
    assert cfg.voice_ru == "ru-RU-DmitryNeural"
    adapter = EdgeTtsAdapter(voices=cfg.voice_overrides())
    assert adapter.resolve_voice(ReminderLang.UK) == "uk-UA-OstapNeural"
    assert adapter.resolve_voice(ReminderLang.RU) == "ru-RU-DmitryNeural"


def test_cli_respects_greeting_and_prefix_env_overrides(tmp_path: Path) -> None:
    """Verify `TG_CALLER_GREETING_*` and `TG_CALLER_PREFIX_*` load into EdgeTtsAdapter."""
    from tg_voice_caller.adapters import EdgeTtsAdapter
    from tg_voice_caller.config import VoiceCallerConfig
    from tg_voice_caller.domain import ReminderLang

    env_file = tmp_path / "caller.env"
    env_file.write_text(
        "\n".join(
            [
                "TARGET_USER_ID=555",
                'TG_CALLER_GREETING_UK="Євген, бажаю міцного."',
                'TG_CALLER_PREFIX_UK="Маю вам нагадати:"',
                'TG_CALLER_GREETING_RU="Евгений, добрый день."',
                'TG_CALLER_PREFIX_RU="Напоминаю:"',
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    cfg = VoiceCallerConfig.from_env(env_file=env_file, environ={})
    assert cfg.greeting_uk == "Євген, бажаю міцного."
    assert cfg.body_prefix_uk == "Маю вам нагадати:"
    assert cfg.greeting_ru == "Евгений, добрый день."
    assert cfg.body_prefix_ru == "Напоминаю:"

    adapter = EdgeTtsAdapter(
        greetings=cfg.greeting_overrides(),
        body_prefixes=cfg.body_prefix_overrides(),
    )
    assert adapter.resolve_greeting(ReminderLang.UK) == "Євген, бажаю міцного."
    assert adapter.resolve_body_prefix(ReminderLang.UK) == "Маю вам нагадати:"
    assert adapter.resolve_greeting(ReminderLang.RU) == "Евгений, добрый день."
    assert adapter.resolve_body_prefix(ReminderLang.RU) == "Напоминаю:"
