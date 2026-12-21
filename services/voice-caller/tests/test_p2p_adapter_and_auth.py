"""Unit tests for `TelegramP2PCallAdapter`, MTProto auth, and exception mapping (`#58`)."""

from __future__ import annotations

import os
import stat
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from pytgcalls.exceptions import (
    CallBusy,
    CallDeclined,
    CallDiscarded,
    TimedOutAnswer,
)
from telethon.errors import (
    FloodWaitError as TelethonFloodWaitError,
)
from telethon.errors import (
    SessionPasswordNeededError,
    UserPrivacyRestrictedError,
)

from tg_voice_caller.adapters import (
    PlaybackEndReason,
    PyTgCallsBackend,
    SqliteReminderStore,
    TelegramP2PCallAdapter,
    authenticate_mtproto_session,
    inspect_session_file,
)
from tg_voice_caller.application import ReminderScheduler
from tg_voice_caller.domain import (
    CallOutcome,
    CallTransportError,
    DispatchAction,
    FallbackResult,
    FloodWaitError,
    PrivacyRestrictedError,
    RateLimitConfig,
    RateLimitPolicy,
    Reminder,
    ReminderLang,
    ReminderStatus,
    SessionAuthError,
    SynthesizedAudio,
    TargetNotWhitelistedError,
)


class _FakeP2PBackend:
    """Deterministic in-memory `P2PCallBackend` for testing `TelegramP2PCallAdapter`."""

    def __init__(
        self,
        *,
        play_exc: Exception | None = None,
        end_reason: PlaybackEndReason = PlaybackEndReason.STREAM_ENDED,
    ) -> None:
        self._started: bool = False
        self.play_exc: Exception | None = play_exc
        self.end_reason: PlaybackEndReason = end_reason
        self.start_calls: list[int] = []
        self.stop_calls: int = 0
        self.play_calls: list[tuple[int, Path, int]] = []
        self.leave_calls: list[int] = []
        self.wait_timeouts: list[float] = []

    @property
    def is_started(self) -> bool:
        return self._started

    async def start(self, *, target_user_id: int) -> None:
        self._started = True
        self.start_calls.append(target_user_id)

    async def stop(self) -> None:
        self._started = False
        self.stop_calls += 1

    async def play(
        self,
        target_user_id: int,
        audio: SynthesizedAudio,
        *,
        ring_timeout_seconds: int,
    ) -> None:
        self.play_calls.append((target_user_id, audio.path, ring_timeout_seconds))
        if self.play_exc is not None:
            raise self.play_exc

    async def wait_playback_done(
        self,
        target_user_id: int,
        *,
        timeout_seconds: float,
    ) -> PlaybackEndReason:
        self.wait_timeouts.append(timeout_seconds)
        return self.end_reason

    async def leave_call(self, target_user_id: int) -> None:
        self.leave_calls.append(target_user_id)


class _FakeTts:
    """Offline fake `TtsSynthesizer` writing ephemeral PCM files in `tmp_path`."""

    def __init__(self, tmp_dir: Path) -> None:
        self._dir: Path = tmp_dir
        self.calls: list[tuple[str, ReminderLang]] = []

    async def synthesize_to_file(
        self,
        text: str,
        *,
        lang: ReminderLang,
        repeat_count: int = 2,
        pause_seconds: float = 1.5,
    ) -> SynthesizedAudio:
        idx = len(self.calls) + 1
        self.calls.append((text, lang))
        pcm_path = self._dir / f"fake-{idx}.pcm"
        pcm_path.write_bytes(b"\x01\x02" * 48_000)
        return SynthesizedAudio(
            path=pcm_path,
            voice="uk-UA-PolinaNeural" if lang == ReminderLang.UK else "ru-RU-SvetlanaNeural",
            lang=lang,
            sample_rate=48_000,
            channels=1,
            duration_seconds=2.0,
        )


class _RecordingFallback:
    """In-memory `FallbackNotifier` recording delivered alerts."""

    def __init__(self) -> None:
        self.alerts: list[tuple[int, str, str]] = []

    async def send_alert(
        self,
        target_user_id: int,
        reminder: Reminder,
        *,
        reason: str,
    ) -> FallbackResult:
        self.alerts.append((target_user_id, reminder.text, reason))
        return FallbackResult(delivered=True, message_id=len(self.alerts))


def _make_audio(tmp_path: Path) -> SynthesizedAudio:
    pcm = tmp_path / "clip.pcm"
    pcm.write_bytes(b"\x00\x01" * 48_000)
    return SynthesizedAudio(
        path=pcm,
        voice="uk-UA-PolinaNeural",
        lang=ReminderLang.UK,
        sample_rate=48_000,
        channels=1,
        duration_seconds=4.5,
    )


async def test_p2p_adapter_blocks_non_whitelisted_target_before_backend(tmp_path: Path) -> None:
    """Verify defense-in-depth single-target whitelist inside `TelegramP2PCallAdapter` (#58)."""
    backend = _FakeP2PBackend()
    adapter = TelegramP2PCallAdapter(allowed_target_user_id=777, backend=backend)
    audio = _make_audio(tmp_path)

    with pytest.raises(TargetNotWhitelistedError):
        await adapter.place_call(999, audio)

    assert backend.start_calls == []
    assert backend.play_calls == []


async def test_p2p_adapter_answered_call_streams_and_hangs_up_cleanly(tmp_path: Path) -> None:
    """Verify answered P2P call starts session, plays PCM, waits, and hangs up cleanly (#58)."""
    backend = _FakeP2PBackend(end_reason=PlaybackEndReason.STREAM_ENDED)
    adapter = TelegramP2PCallAdapter(allowed_target_user_id=777, backend=backend)
    audio = _make_audio(tmp_path)

    async with adapter:
        result = await adapter.place_call(777, audio, ring_timeout_seconds=35)

    assert result.outcome == CallOutcome.ANSWERED
    assert backend.start_calls == [777]
    assert backend.play_calls == [(777, audio.path, 35)]
    assert backend.leave_calls == [777]
    assert backend.stop_calls == 1
    assert backend.wait_timeouts[0] >= 16.5


@pytest.mark.parametrize(
    ("exc", "expected_outcome"),
    [
        (TimedOutAnswer(), CallOutcome.TIMED_OUT),
        (CallDeclined(777), CallOutcome.DECLINED),
        (CallBusy(777), CallOutcome.BUSY),
        (CallDiscarded(777), CallOutcome.NO_ANSWER),
    ],
)
async def test_p2p_adapter_maps_missed_call_exceptions(
    tmp_path: Path,
    exc: Exception,
    expected_outcome: CallOutcome,
) -> None:
    """Verify ring timeout / decline / busy / discard map cleanly to `CallOutcome` (#58)."""
    backend = _FakeP2PBackend(play_exc=exc)
    adapter = TelegramP2PCallAdapter(allowed_target_user_id=777, backend=backend)
    audio = _make_audio(tmp_path)

    result = await adapter.place_call(777, audio, ring_timeout_seconds=35)
    assert result.outcome == expected_outcome
    assert backend.leave_calls == []


async def test_p2p_adapter_maps_flood_wait_to_policy_and_fallback(tmp_path: Path) -> None:
    """Verify Telethon `FloodWaitError` maps to `RateLimitPolicy` pause + `FallbackNotifier`."""
    tg_flood = TelethonFloodWaitError(request=None, capture=45)
    backend = _FakeP2PBackend(play_exc=tg_flood)
    adapter = TelegramP2PCallAdapter(allowed_target_user_id=777, backend=backend)

    with pytest.raises(FloodWaitError) as exc_info:
        await adapter.place_call(777, _make_audio(tmp_path))
    assert exc_info.value.seconds == 45

    store = SqliteReminderStore(tmp_path / "reminders.db")
    fallback = _RecordingFallback()
    tts = _FakeTts(tmp_path)
    now = datetime(2026, 12, 21, 10, 0, 0, tzinfo=UTC)
    policy = RateLimitPolicy(RateLimitConfig(target_user_id=777, flood_wait_buffer_seconds=15))
    scheduler = ReminderScheduler(
        store=store,
        policy=policy,
        tts=tts,
        transport=adapter,
        fallback=fallback,
        clock=lambda: now,
    )
    try:
        rem = scheduler.schedule_reminder(text="Перевір воду", fire_at_utc=now, lang="uk")
        results = await scheduler.process_due(now_utc=now)
        assert len(results) == 1
        assert results[0].action == DispatchAction.DEFERRED_FLOOD_WAIT
        assert results[0].fallback_sent is True
        assert store.get_flood_wait_until() == now + timedelta(seconds=60)
        assert len(fallback.alerts) == 1
        stored = store.get(rem.id)
        assert stored is not None
        assert stored.status == ReminderStatus.RETRIED
    finally:
        store.close()


async def test_p2p_adapter_maps_privacy_restricted_to_fallback_without_retry(
    tmp_path: Path,
) -> None:
    """Verify `USER_PRIVACY_RESTRICTED` maps to `PrivacyRestrictedError` + `FallbackNotifier`."""
    tg_privacy = UserPrivacyRestrictedError(request=None)
    backend = _FakeP2PBackend(play_exc=tg_privacy)
    adapter = TelegramP2PCallAdapter(allowed_target_user_id=777, backend=backend)

    with pytest.raises(PrivacyRestrictedError, match="USER_PRIVACY_RESTRICTED"):
        await adapter.place_call(777, _make_audio(tmp_path))

    store = SqliteReminderStore(tmp_path / "reminders.db")
    fallback = _RecordingFallback()
    tts = _FakeTts(tmp_path)
    now = datetime(2026, 12, 21, 10, 0, 0, tzinfo=UTC)
    scheduler = ReminderScheduler(
        store=store,
        policy=RateLimitPolicy(RateLimitConfig(target_user_id=777)),
        tts=tts,
        transport=adapter,
        fallback=fallback,
        clock=lambda: now,
    )
    try:
        rem = scheduler.schedule_reminder(text="Позвони маме", fire_at_utc=now, lang="ru")
        results = await scheduler.process_due(now_utc=now)
        assert results[0].action == DispatchAction.FAILED_ERROR
        assert results[0].fallback_sent is True
        assert "USER_PRIVACY_RESTRICTED" in results[0].detail
        assert len(fallback.alerts) == 1
        stored = store.get(rem.id)
        assert stored is not None
        assert stored.status == ReminderStatus.FAILED
    finally:
        store.close()


async def test_p2p_adapter_rejects_missing_audio_and_missing_session(tmp_path: Path) -> None:
    """Verify fail-closed errors when audio file or persisted `.session` is missing (#58)."""
    backend = _FakeP2PBackend()
    adapter = TelegramP2PCallAdapter(allowed_target_user_id=777, backend=backend)
    missing_audio = SynthesizedAudio(
        path=tmp_path / "missing.pcm",
        voice="uk-UA-PolinaNeural",
        lang=ReminderLang.UK,
        sample_rate=48_000,
        channels=1,
        duration_seconds=1.0,
    )
    with pytest.raises(CallTransportError, match="does not exist"):
        await adapter.place_call(777, missing_audio)

    real_backend = PyTgCallsBackend(
        session_path=tmp_path / ".state" / "voice_caller.session",
        api_id=12345,
        api_hash="0123456789abcdef",
    )
    with pytest.raises(SessionAuthError, match="tg-remind auth"):
        await real_backend.start(target_user_id=777)


@dataclass
class _FakeMe:
    id: int
    username: str | None
    phone: str


class _FakeTelethonClient:
    """Fake Telethon client simulating interactive login + 2FA + `.session` persistence."""

    def __init__(
        self,
        session_base: str,
        api_id: int,
        api_hash: str,
        *,
        already_authorized: bool = False,
        require_2fa: bool = True,
        target_resolvable: bool = True,
    ) -> None:
        self.session_file: Path = Path(f"{session_base}.session")
        self.api_id: int = api_id
        self.api_hash: str = api_hash
        self._authorized: bool = already_authorized
        self._require_2fa: bool = require_2fa
        self._target_resolvable: bool = target_resolvable
        self.sign_in_calls: list[dict[str, Any]] = []
        self.disconnected: bool = False

    async def connect(self) -> None:
        self.session_file.parent.mkdir(parents=True, exist_ok=True)
        self.session_file.write_bytes(b"sqlite-session-stub")
        os.chmod(self.session_file, 0o644)

    async def disconnect(self) -> None:
        self.disconnected = True

    async def is_user_authorized(self) -> bool:
        return self._authorized

    async def send_code_request(self, phone: str) -> Any:
        return type("SentCode", (), {"phone_code_hash": "hash123"})()

    async def sign_in(
        self,
        *,
        phone: str | None = None,
        code: str | None = None,
        phone_code_hash: str | None = None,
        password: str | None = None,
    ) -> None:
        self.sign_in_calls.append(
            {
                "phone": phone,
                "code": code,
                "phone_code_hash": phone_code_hash,
                "has_password": password is not None,
            }
        )
        if password is None and self._require_2fa:
            raise SessionPasswordNeededError(request=None)
        self._authorized = True

    async def get_me(self) -> _FakeMe:
        return _FakeMe(id=9001, username="ai_caller_bot", phone="+380991234567")

    async def get_input_entity(self, target_user_id: int) -> object:
        if not self._target_resolvable:
            raise ValueError("Entity not in cache")
        return object()

    async def get_dialogs(self, limit: int = 100) -> list[object]:
        return []


async def test_authenticate_mtproto_session_2fa_and_chmod_600(tmp_path: Path) -> None:
    """Verify interactive `tg-remind auth` handles 2FA and enforces `0o600`/`0o700` (#58)."""
    session_path = tmp_path / ".state" / "voice_caller.session"
    created_clients: list[_FakeTelethonClient] = []

    def _factory(session_base: str, api_id: int, api_hash: str) -> _FakeTelethonClient:
        client = _FakeTelethonClient(
            session_base,
            api_id,
            api_hash,
            already_authorized=False,
            require_2fa=True,
            target_resolvable=True,
        )
        created_clients.append(client)
        return client

    answers = iter(["+380991234567", "54321"])
    info = await authenticate_mtproto_session(
        session_path=session_path,
        api_id=12345,
        api_hash="secret-hash",
        target_user_id=777,
        input_fn=lambda _prompt: next(answers),
        password_fn=lambda _prompt: "my-2fa-pass",
        client_factory=_factory,
    )

    assert info.session_path == session_path
    assert info.user_id == 9001
    assert info.phone_masked.startswith("+380")
    assert "9912345" not in info.phone_masked
    assert info.target_resolvable is True
    assert info.mode_octal == "0600"
    assert stat.S_IMODE(session_path.stat().st_mode) == 0o600
    assert stat.S_IMODE(session_path.parent.stat().st_mode) == 0o700
    assert created_clients[0].disconnected is True
    assert len(created_clients[0].sign_in_calls) == 2

    status = inspect_session_file(session_path)
    assert status.exists is True
    assert status.secure_permissions is True


async def test_scheduler_test_call_records_attempt_and_cleans_audio(tmp_path: Path) -> None:
    """Verify `ReminderScheduler.test_call` dials, logs attempt, and deletes ephemeral PCM."""
    backend = _FakeP2PBackend(end_reason=PlaybackEndReason.STREAM_ENDED)
    adapter = TelegramP2PCallAdapter(allowed_target_user_id=777, backend=backend)
    store = SqliteReminderStore(tmp_path / "reminders.db")
    tts = _FakeTts(tmp_path)
    fallback = _RecordingFallback()
    now = datetime(2026, 12, 21, 10, 0, 0, tzinfo=UTC)
    scheduler = ReminderScheduler(
        store=store,
        policy=RateLimitPolicy(RateLimitConfig(target_user_id=777)),
        tts=tts,
        transport=adapter,
        fallback=fallback,
        clock=lambda: now,
    )
    try:
        report = await scheduler.test_call(text="Тестовий дзвінок", lang="uk")
        assert report.call_outcome == CallOutcome.ANSWERED
        assert report.tts_synthesized is True
        assert report.ephemeral_cleaned_up is True
        assert report.fallback_sent is False
        assert store.count_calls_for_day(day_utc=now) == 1
        assert list(tmp_path.glob("fake-*.pcm")) == []
    finally:
        store.close()
