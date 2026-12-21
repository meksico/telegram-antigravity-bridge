"""Unit tests for EdgeTtsAdapter, TelegramBotFallbackAdapter, and ReminderScheduler (#56)."""

from __future__ import annotations

import stat
import wave
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from tg_voice_caller.adapters import (
    DryRunCallTransport,
    EdgeTtsAdapter,
    SqliteReminderStore,
    TelegramBotFallbackAdapter,
)
from tg_voice_caller.application import ReminderScheduler
from tg_voice_caller.audio import DEFAULT_CHANNELS, DEFAULT_SAMPLE_RATE, PcmAudio
from tg_voice_caller.domain import (
    CallOutcome,
    CallResult,
    DispatchAction,
    FallbackResult,
    FloodWaitError,
    RateLimitConfig,
    RateLimitPolicy,
    Reminder,
    ReminderLang,
    ReminderStatus,
    SynthesizedAudio,
)

BASE_NOW: datetime = datetime(2026, 12, 21, 10, 0, 0, tzinfo=UTC)


async def _fake_synth_fn(text: str, lang: str, voice: str | None) -> PcmAudio:
    """Deterministic offline 0.25s PCM generator for fast unit tests."""
    assert text.strip()
    assert lang in ("ru", "uk")
    assert voice is not None
    sample_count = DEFAULT_SAMPLE_RATE // 4
    return PcmAudio(
        data=b"\x01\x00" * sample_count,
        sample_rate=DEFAULT_SAMPLE_RATE,
        channels=DEFAULT_CHANNELS,
    )


class RecordingFallback:
    """In-memory `FallbackNotifier` spy for scheduler tests."""

    def __init__(self) -> None:
        self.sent: list[tuple[int, str, str]] = []

    async def send_alert(
        self,
        target_user_id: int,
        reminder: Reminder,
        *,
        reason: str,
    ) -> FallbackResult:
        self.sent.append((target_user_id, reminder.id, reason))
        return FallbackResult(delivered=True, message_id=len(self.sent), detail="ok")


class ScriptedTransport:
    """Deterministic `CallTransport` double returning scripted outcomes or raising errors."""

    def __init__(self, script: list[CallResult | Exception]) -> None:
        self._script: list[CallResult | Exception] = list(script)
        self.calls: list[tuple[int, Path]] = []

    async def place_call(
        self,
        target_user_id: int,
        audio: SynthesizedAudio,
        *,
        ring_timeout_seconds: int = 35,
    ) -> CallResult:
        assert audio.path.exists()
        assert audio.path.stat().st_size > 0
        self.calls.append((target_user_id, audio.path))
        nxt = self._script.pop(0)
        if isinstance(nxt, Exception):
            raise nxt
        return nxt


async def test_edge_tts_adapter_pcm_wav_and_cleanup(tmp_path: Path) -> None:
    """Verify EdgeTtsAdapter resolves RU/UK voices, sets `0o600`, and cleans up (#56)."""
    pcm_adapter = EdgeTtsAdapter(temp_dir=tmp_path / "tts-pcm", synth_fn=_fake_synth_fn)
    audio_ru = await pcm_adapter.synthesize_to_file("Проверь воду", lang=ReminderLang.RU)
    assert audio_ru.voice == "ru-RU-SvetlanaNeural"
    assert audio_ru.path.suffix == ".pcm"
    assert audio_ru.path.exists()
    assert stat.S_IMODE(audio_ru.path.stat().st_mode) == 0o600
    assert audio_ru.duration_seconds >= 1.9  # 0.25s * 2 + 1.5s pause
    audio_ru.cleanup()
    assert not audio_ru.path.exists()

    wav_adapter = EdgeTtsAdapter(
        temp_dir=tmp_path / "tts-wav",
        output_format="wav",
        synth_fn=_fake_synth_fn,
    )
    audio_uk = await wav_adapter.synthesize_to_file("Перевір воду", lang=ReminderLang.UK)
    assert audio_uk.voice == "uk-UA-PolinaNeural"
    assert audio_uk.path.suffix == ".wav"
    with wave.open(str(audio_uk.path), "rb") as wf:
        assert wf.getframerate() == DEFAULT_SAMPLE_RATE
        assert wf.getnchannels() == DEFAULT_CHANNELS
    audio_uk.cleanup()
    assert not audio_uk.path.exists()


async def test_edge_tts_adapter_one_time_greeting_and_prefix_dedup(tmp_path: Path) -> None:
    """Verify greeting speaks once, body repeats, and manual greeting/prefix do not duplicate."""
    from tg_voice_caller.adapters.edge_tts import compose_spoken_parts

    assert compose_spoken_parts(
        "Перевірити воду",
        greeting="Євген, бажаю міцного.",
        body_prefix="Маю вам нагадати:",
    ) == ("Євген, бажаю міцного.", "Маю вам нагадати: Перевірити воду")

    assert compose_spoken_parts(
        "Маю вам нагадати, що за 5 хвилин вас чекає зустріч.",
        greeting="Євген, бажаю міцного.",
        body_prefix="Маю вам нагадати:",
    ) == ("Євген, бажаю міцного.", "Маю вам нагадати, що за 5 хвилин вас чекає зустріч.")

    assert compose_spoken_parts(
        "Євген, бажаю міцного! Маю вам нагадати, що зараз починається подія.",
        greeting="Євген, бажаю міцного.",
        body_prefix="Маю вам нагадати:",
    ) == ("Євген, бажаю міцного.", "Маю вам нагадати, що зараз починається подія.")

    synthesized_inputs: list[tuple[str, str, str | None]] = []

    async def recording_synth(text: str, lang: str, voice: str | None) -> PcmAudio:
        synthesized_inputs.append((text, lang, voice))
        return await _fake_synth_fn(text, lang, voice)

    adapter = EdgeTtsAdapter(
        temp_dir=tmp_path / "tts-greet",
        greetings={"uk": "Євген, бажаю міцного."},
        body_prefixes={"uk": "Маю вам нагадати:"},
        greeting_pause_seconds=0.5,
        synth_fn=recording_synth,
    )
    audio = await adapter.synthesize_to_file(
        "Перевірка календаря",
        lang=ReminderLang.UK,
        repeat_count=2,
        pause_seconds=1.5,
    )
    assert synthesized_inputs == [
        ("Євген, бажаю міцного.", "uk", "uk-UA-PolinaNeural"),
        ("Маю вам нагадати: Перевірка календаря", "uk", "uk-UA-PolinaNeural"),
    ]
    # 0.25s greeting + 0.5s pause + 0.25s body + 1.5s pause + 0.25s body = 2.75s
    assert 2.70 <= audio.duration_seconds <= 2.80
    audio.cleanup()


async def test_telegram_bot_fallback_adapter_payload_and_token_redaction() -> None:
    """Verify Bot API HTML fallback formatting, error handling, and token redaction (#56)."""
    captured: list[tuple[str, dict[str, Any], float]] = []

    def fake_post(url: str, payload: dict[str, Any], timeout: float) -> dict[str, Any]:
        captured.append((url, payload, timeout))
        return {"ok": True, "result": {"message_id": 42}}

    adapter = TelegramBotFallbackAdapter(
        bot_token="123456:SECRET_TOKEN",
        api_base_url="http://127.0.0.1:8081/",
        post_fn=fake_post,
    )
    assert "SECRET_TOKEN" not in repr(adapter)

    reminder = Reminder.create(
        target_user_id=999,
        fire_at_utc=BASE_NOW,
        text="Check <water> & gas",
        lang=ReminderLang.UK,
        now_utc=BASE_NOW,
        reminder_id="abc123",
    )
    res = await adapter.send_alert(999, reminder, reason="FloodWait (30s)")
    assert res.delivered is True
    assert res.message_id == 42
    assert len(captured) == 1
    url, payload, _ = captured[0]
    assert url == "http://127.0.0.1:8081/bot123456:SECRET_TOKEN/sendMessage"
    assert payload["chat_id"] == 999
    assert payload["parse_mode"] == "HTML"
    assert "Check &lt;water&gt; &amp; gas" in payload["text"]
    assert "FloodWait (30s)" in payload["text"]

    # Network failure returns delivered=False gracefully without raising.
    def failing_post(url: str, payload: dict[str, Any], timeout: float) -> dict[str, Any]:
        raise RuntimeError("connection refused")

    failing_adapter = TelegramBotFallbackAdapter(bot_token="tok", post_fn=failing_post)
    fail_res = await failing_adapter.send_alert(999, reminder, reason="err")
    assert fail_res.delivered is False
    assert "connection refused" in fail_res.detail


async def test_scheduler_coalescing_cooldown_and_cleanup(tmp_path: Path) -> None:
    """Verify colliding due reminders coalesce into 1 call, clean up PCM, and enforce cooldown."""
    current = BASE_NOW
    store = SqliteReminderStore(tmp_path / "reminders.db")
    tts_dir = tmp_path / "tts"
    tts = EdgeTtsAdapter(temp_dir=tts_dir, synth_fn=_fake_synth_fn)
    transport = ScriptedTransport(
        [
            CallResult(outcome=CallOutcome.ANSWERED, duration_seconds=2.0),
            CallResult(outcome=CallOutcome.ANSWERED, duration_seconds=2.0),
        ]
    )
    fallback = RecordingFallback()
    policy = RateLimitPolicy(RateLimitConfig(target_user_id=500, cooldown_seconds=120))
    scheduler = ReminderScheduler(
        store=store,
        policy=policy,
        tts=tts,
        transport=transport,
        fallback=fallback,
        clock=lambda: current,
    )
    try:
        r1 = scheduler.schedule_reminder(text="Перевір воду", fire_at_utc=BASE_NOW, lang="uk")
        r2 = scheduler.schedule_reminder(text="Вимкни плиту", fire_at_utc=BASE_NOW, lang="uk")

        results = await scheduler.process_due(BASE_NOW)
        assert len(results) == 1
        assert results[0].action == DispatchAction.COMPLETED
        assert set(results[0].reminder_ids) == {r1.id, r2.id}
        assert len(transport.calls) == 1
        # Verify ephemeral PCM artifact was deleted after call.
        assert list(tts_dir.glob("*")) == []
        assert fallback.sent == []

        # Schedule a 3rd reminder 30s later -> must defer until BASE_NOW + 120s.
        current = BASE_NOW + timedelta(seconds=30)
        r3 = scheduler.schedule_reminder(text="Забери пошту", fire_at_utc=current, lang="uk")
        defer_results = await scheduler.process_due(current)
        assert len(defer_results) == 1
        assert defer_results[0].action == DispatchAction.DEFERRED_COOLDOWN
        assert defer_results[0].defer_until_utc == BASE_NOW + timedelta(seconds=120)
        assert len(transport.calls) == 1  # No burst call placed.

        # At BASE_NOW + 120s, deferred reminder fires cleanly.
        current = BASE_NOW + timedelta(seconds=120)
        fired = await scheduler.process_due(current)
        assert len(fired) == 1
        assert fired[0].action == DispatchAction.COMPLETED
        assert fired[0].reminder_ids == (r3.id,)
        assert len(transport.calls) == 2
        assert list(tts_dir.glob("*")) == []
    finally:
        store.close()


async def test_scheduler_missed_call_retry_then_fallback(tmp_path: Path) -> None:
    """Verify max 1 retry after 120s on missed call, then terminal failure + fallback alert."""
    current = BASE_NOW
    store = SqliteReminderStore(tmp_path / "reminders.db")
    tts = EdgeTtsAdapter(temp_dir=tmp_path / "tts", synth_fn=_fake_synth_fn)
    transport = ScriptedTransport(
        [
            CallResult(outcome=CallOutcome.NO_ANSWER),
            CallResult(outcome=CallOutcome.NO_ANSWER),
        ]
    )
    fallback = RecordingFallback()
    policy = RateLimitPolicy(
        RateLimitConfig(target_user_id=500, max_retries=1, retry_delay_seconds=120)
    )
    scheduler = ReminderScheduler(
        store=store,
        policy=policy,
        tts=tts,
        transport=transport,
        fallback=fallback,
        clock=lambda: current,
    )
    try:
        rem = scheduler.schedule_reminder(text="Дзвінок клієнту", fire_at_utc=BASE_NOW, lang="uk")

        # Attempt 1 -> missed -> retried at +120s without fallback yet.
        first = await scheduler.process_due(BASE_NOW)
        assert first[0].action == DispatchAction.RETRIED
        assert first[0].defer_until_utc == BASE_NOW + timedelta(seconds=120)
        assert fallback.sent == []

        # Attempt 2 at +120s -> missed again -> retries exhausted -> failed + fallback sent.
        current = BASE_NOW + timedelta(seconds=120)
        second = await scheduler.process_due(current)
        assert second[0].action == DispatchAction.FAILED_ERROR
        assert second[0].fallback_sent is True
        assert len(fallback.sent) == 1
        assert fallback.sent[0][1] == rem.id

        stored = store.get(rem.id)
        assert stored is not None
        assert stored.status == ReminderStatus.FAILED
        assert stored.retry_count == 1
    finally:
        store.close()


async def test_scheduler_flood_wait_pause_and_daily_cap_fallback(tmp_path: Path) -> None:
    """Verify FloodWaitError pauses calling (`seconds + buffer`) and immediately alerts via bot."""
    store = SqliteReminderStore(tmp_path / "reminders.db")
    tts = EdgeTtsAdapter(temp_dir=tmp_path / "tts", synth_fn=_fake_synth_fn)
    transport = ScriptedTransport([FloodWaitError(45)])
    fallback = RecordingFallback()
    policy = RateLimitPolicy(
        RateLimitConfig(target_user_id=500, daily_cap=1, flood_wait_buffer_seconds=15)
    )
    scheduler = ReminderScheduler(
        store=store,
        policy=policy,
        tts=tts,
        transport=transport,
        fallback=fallback,
        clock=lambda: BASE_NOW,
    )
    try:
        rem = scheduler.schedule_reminder(text="Випий ліки", fire_at_utc=BASE_NOW, lang="uk")
        res = await scheduler.process_due(BASE_NOW)
        assert res[0].action == DispatchAction.DEFERRED_FLOOD_WAIT
        assert res[0].defer_until_utc == BASE_NOW + timedelta(seconds=60)
        assert res[0].fallback_sent is True
        assert len(fallback.sent) == 1
        assert store.get_flood_wait_until() == BASE_NOW + timedelta(seconds=60)

        # Even if another reminder is due during active pause, transport is NOT called.
        rem2 = scheduler.schedule_reminder(
            text="Другий таймер",
            fire_at_utc=BASE_NOW + timedelta(seconds=20),
            lang="uk",
        )
        res2 = await scheduler.process_due(BASE_NOW + timedelta(seconds=20))
        assert res2[0].action == DispatchAction.DEFERRED_FLOOD_WAIT
        assert len(transport.calls) == 1
        assert any(item[1] == rem2.id for item in fallback.sent)

        # Daily cap check after FloodWait expires.
        store.record_call_attempt(
            reminder_id=rem.id,
            target_user_id=500,
            attempted_at_utc=BASE_NOW + timedelta(seconds=65),
            outcome=CallOutcome.ANSWERED,
        )
        res3 = await scheduler.process_due(BASE_NOW + timedelta(seconds=200))
        assert res3[0].action == DispatchAction.FAILED_DAILY_CAP
    finally:
        store.close()


async def test_scheduler_dry_run_cleans_ephemeral_file(tmp_path: Path) -> None:
    """Verify `dry_run` synthesizes, invokes DryRunCallTransport, and deletes PCM cleanly."""
    store = SqliteReminderStore(tmp_path / "reminders.db")
    tts_dir = tmp_path / "tts"
    tts = EdgeTtsAdapter(temp_dir=tts_dir, synth_fn=_fake_synth_fn)
    scheduler = ReminderScheduler(
        store=store,
        policy=RateLimitPolicy(RateLimitConfig(target_user_id=500)),
        tts=tts,
        transport=DryRunCallTransport(),
        fallback=RecordingFallback(),
        clock=lambda: BASE_NOW,
    )
    try:
        report = await scheduler.dry_run(text="Тест", lang="uk", synthesize=True)
        assert report.tts_synthesized is True
        assert report.voice == "uk-UA-PolinaNeural"
        assert report.ephemeral_cleaned_up is True
        assert report.call_outcome == CallOutcome.ANSWERED
        assert list(tts_dir.glob("*")) == []
        assert store.list_reminders(include_terminal=True) == []
    finally:
        store.close()
