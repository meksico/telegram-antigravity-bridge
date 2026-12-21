"""Unit tests for `VoiceCallerDaemon`, TTS pre-synthesis, systemd helper & CLI (`#58`)."""

from __future__ import annotations

import json
import subprocess
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from tg_voice_caller.adapters import DryRunCallTransport, SqliteReminderStore
from tg_voice_caller.cli.main import main
from tg_voice_caller.daemon import PreSynthesizingTtsCache, VoiceCallerDaemon
from tg_voice_caller.domain import (
    CallOutcome,
    CallResult,
    DispatchAction,
    FallbackResult,
    RateLimitConfig,
    RateLimitPolicy,
    Reminder,
    ReminderLang,
    ReminderStatus,
    SynthesizedAudio,
)
from tg_voice_caller.systemd import (
    CALLER_SERVICE_NAME,
    generate_systemd_unit,
    inspect_systemd_service,
    install_systemd_service,
    uninstall_systemd_service,
)


class _CountingFakeTts:
    """Offline `TtsSynthesizer` tracking synthesis count and writing ephemeral files."""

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
        pcm_path = self._dir / f"presynth-{idx}.pcm"
        pcm_path.write_bytes(b"\x01\x00" * 48_000)
        return SynthesizedAudio(
            path=pcm_path,
            voice="uk-UA-PolinaNeural" if lang == ReminderLang.UK else "ru-RU-SvetlanaNeural",
            lang=lang,
            sample_rate=48_000,
            channels=1,
            duration_seconds=2.0,
        )


class _ScriptedTransport:
    """Lifecycle-aware `CallTransport` returning a scripted sequence of `CallOutcome`s."""

    def __init__(self, outcomes: list[CallOutcome]) -> None:
        self._outcomes: list[CallOutcome] = list(outcomes)
        self.started: bool = False
        self.stopped: bool = False
        self.calls: list[int] = []

    async def start(self) -> None:
        self.started = True

    async def stop(self) -> None:
        self.stopped = True

    async def place_call(
        self,
        target_user_id: int,
        audio: SynthesizedAudio,
        *,
        ring_timeout_seconds: int = 35,
    ) -> CallResult:
        self.calls.append(target_user_id)
        outcome = self._outcomes.pop(0) if self._outcomes else CallOutcome.ANSWERED
        return CallResult(outcome=outcome, duration_seconds=1.5, detail=f"Outcome {outcome.value}")


class _RecordingFallback:
    """In-memory `FallbackNotifier` recording sent alerts."""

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


async def test_presynth_cache_serves_warm_audio_and_evicts_expired(tmp_path: Path) -> None:
    """Verify `PreSynthesizingTtsCache` avoids duplicate synthesis and cleans expired files."""
    current = datetime(2026, 12, 21, 10, 0, 0, tzinfo=UTC)
    inner = _CountingFakeTts(tmp_path)
    cache = PreSynthesizingTtsCache(inner, ttl_seconds=60, clock=lambda: current)

    assert await cache.prewarm("Перевір чайник", lang=ReminderLang.UK) is True
    assert await cache.prewarm("Перевір чайник", lang=ReminderLang.UK) is False
    assert len(inner.calls) == 1
    assert cache.cached_count == 1

    warm_audio = await cache.synthesize_to_file("Перевір чайник", lang=ReminderLang.UK)
    assert len(inner.calls) == 1
    assert warm_audio.path.is_file()
    warm_audio.cleanup()

    assert await cache.prewarm("Ще одне", lang=ReminderLang.UK) is True
    assert len(list(tmp_path.glob("presynth-*.pcm"))) == 1
    evicted = cache.evict_expired(now_utc=current + timedelta(seconds=65))
    assert evicted == 1
    assert cache.cached_count == 0
    assert list(tmp_path.glob("presynth-*.pcm")) == []


async def test_daemon_presynthesizes_ahead_and_retries_missed_call_once(tmp_path: Path) -> None:
    """Verify daemon pre-synthesizes 20s ahead, dispatches with 0 extra TTS, and retries once."""
    current = datetime(2026, 12, 21, 10, 0, 0, tzinfo=UTC)
    store = SqliteReminderStore(tmp_path / "reminders.db")
    tts = _CountingFakeTts(tmp_path)
    transport = _ScriptedTransport([CallOutcome.TIMED_OUT, CallOutcome.TIMED_OUT])
    fallback = _RecordingFallback()
    policy = RateLimitPolicy(
        RateLimitConfig(
            target_user_id=777,
            cooldown_seconds=120,
            max_retries=1,
            retry_delay_seconds=120,
        )
    )
    daemon = VoiceCallerDaemon(
        store=store,
        policy=policy,
        tts=tts,
        transport=transport,
        fallback=fallback,
        poll_interval_seconds=0.05,
        presynth_lead_seconds=25,
        clock=lambda: current,
    )

    try:
        # Schedule reminder 20s in the future (inside 25s pre-synthesis lead window).
        rem = daemon.scheduler.schedule_reminder(
            text="Перевір воду",
            fire_at_utc=current + timedelta(seconds=20),
            lang="uk",
        )

        # Tick 1 (T=0s): not due yet, but pre-synthesized ahead!
        tick1 = await daemon.run_tick(now_utc=current)
        assert tick1.dispatched == ()
        assert tick1.presynthesized_count == 1
        assert len(tts.calls) == 1
        assert daemon.tts_cache.cached_count == 1

        # Tick 2 (T=20s): reminder fires using pre-synthesized audio (still 1 TTS call!), misses.
        current = current + timedelta(seconds=20)
        tick2 = await daemon.run_tick(now_utc=current)
        assert len(tick2.dispatched) == 1
        assert tick2.dispatched[0].action == DispatchAction.RETRIED
        assert len(tts.calls) == 1  # Zero extra TTS synthesis at fire time!
        assert fallback.alerts == []

        # Tick 3 (T=140s): retry fires after 120s delay, misses again -> terminally failed + alert.
        current = current + timedelta(seconds=120)
        tick3 = await daemon.run_tick(now_utc=current)
        assert len(tick3.dispatched) == 1
        assert tick3.dispatched[0].action == DispatchAction.FAILED_ERROR
        assert tick3.dispatched[0].fallback_sent is True
        assert len(fallback.alerts) == 1
        stored = store.get(rem.id)
        assert stored is not None
        assert stored.status == ReminderStatus.FAILED
        assert stored.retry_count == 1
        assert list(tmp_path.glob("presynth-*.pcm")) == []
    finally:
        store.close()


async def test_daemon_run_forever_lifecycle_recovers_stale_and_cleans_up(tmp_path: Path) -> None:
    """Verify `run_forever` recovers stale firing rows, starts/stops transport, and cleans TTS."""
    current = datetime(2026, 12, 21, 10, 0, 0, tzinfo=UTC)
    store = SqliteReminderStore(tmp_path / "reminders.db")
    tts = _CountingFakeTts(tmp_path)
    transport = _ScriptedTransport([CallOutcome.ANSWERED])
    fallback = _RecordingFallback()

    # Create a reminder stuck in `firing` 10 minutes ago (simulated crash).
    stale_time = current - timedelta(minutes=10)
    stale_rem = Reminder(
        id="stale001",
        target_user_id=777,
        fire_at_utc=stale_time,
        text="Відновлене нагадування",
        lang=ReminderLang.UK,
        status=ReminderStatus.FIRING,
        created_at_utc=stale_time,
        updated_at_utc=stale_time,
    )
    store.add(stale_rem)

    daemon = VoiceCallerDaemon(
        store=store,
        policy=RateLimitPolicy(RateLimitConfig(target_user_id=777)),
        tts=tts,
        transport=transport,
        fallback=fallback,
        poll_interval_seconds=0.01,
        presynth_lead_seconds=25,
        clock=lambda: current,
    )
    try:
        ticks = await daemon.run_forever(max_ticks=1, install_signal_handlers=False)
        assert ticks == 1
        assert transport.started is True
        assert transport.stopped is True
        stored = store.get("stale001")
        assert stored is not None
        assert stored.status == ReminderStatus.COMPLETED
    finally:
        store.close()


def test_systemd_unit_generation_install_inspect_and_uninstall(tmp_path: Path) -> None:
    """Verify `tgsync-caller.service` unit has `Restart=on-failure` and full install lifecycle."""
    service_root = tmp_path / "services" / "voice-caller"
    exec_path = service_root / ".venv" / "bin" / "tg-remind"
    unit = generate_systemd_unit(service_root=service_root, exec_path=exec_path)

    assert "Restart=on-failure" in unit
    assert f"WorkingDirectory={service_root.resolve()}" in unit
    assert f"ExecStart={exec_path.resolve()} --env-file" in unit
    assert " daemon" in unit
    assert "OnFailure=tgsync-alert@%n.service" in unit
    assert "tgsync.service" not in unit

    recorded_cmds: list[list[str]] = []

    def _fake_exec(
        cmd: Sequence[str],
        *,
        env: Mapping[str, str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        recorded_cmds.append(list(cmd))
        stdout = "active\n" if "is-active" in cmd else ""
        return subprocess.CompletedProcess(list(cmd), 0, stdout=stdout, stderr="")

    install_res = install_systemd_service(
        service_root=service_root,
        exec_path=exec_path,
        home_dir=tmp_path,
        enable_now=True,
        platform_name="linux",
        exec_impl=_fake_exec,
    )
    assert install_res.unit_path == tmp_path / ".config" / "systemd" / "user" / CALLER_SERVICE_NAME
    assert install_res.unit_path.is_file()
    assert install_res.systemctl_active is True
    assert ["systemctl", "--user", "daemon-reload"] in recorded_cmds
    assert ["systemctl", "--user", "enable", "--now", CALLER_SERVICE_NAME] in recorded_cmds

    status = inspect_systemd_service(
        home_dir=tmp_path,
        platform_name="linux",
        exec_impl=_fake_exec,
    )
    assert status.installed is True
    assert status.active is True
    assert status.state == "active"

    uninstall_res = uninstall_systemd_service(
        home_dir=tmp_path,
        platform_name="linux",
        exec_impl=_fake_exec,
    )
    assert uninstall_res.removed is True
    assert not install_res.unit_path.exists()

    with pytest.raises(RuntimeError, match="supported on Linux"):
        install_systemd_service(
            service_root=service_root,
            exec_path=exec_path,
            home_dir=tmp_path,
            platform_name="darwin",
        )


def test_cli_auth_status_service_render_and_daemon_once(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Verify new `#58` CLI subcommands (`auth --status`, `service render`, `daemon --once`)."""
    db_path = tmp_path / "reminders.db"
    session_path = tmp_path / "voice_caller.session"
    empty_env = tmp_path / "empty.env"
    empty_env.write_text("", encoding="utf-8")

    # 1. `auth --status` reports missing session cleanly with exit code 1.
    rc = main(
        [
            "--env-file",
            str(empty_env),
            "--db",
            str(db_path),
            "--session",
            str(session_path),
            "--target-user-id",
            "777",
            "auth",
            "--status",
            "--json",
        ]
    )
    assert rc == 1
    auth_payload = json.loads(capsys.readouterr().out)
    assert auth_payload["exists"] is False
    assert auth_payload["secure_permissions"] is False

    # 2. `service render` works without requiring TARGET_USER_ID in .env.
    rc = main(["service", "render", "--json"])
    assert rc == 0
    service_payload = json.loads(capsys.readouterr().out)
    assert service_payload["service"] == CALLER_SERVICE_NAME
    assert "Restart=on-failure" in service_payload["unit"]

    # 3. `daemon --once --dry-run` executes 1 tick cleanly on an empty queue.
    rc = main(
        [
            "--env-file",
            str(empty_env),
            "--db",
            str(db_path),
            "--target-user-id",
            "777",
            "daemon",
            "--once",
            "--dry-run",
        ]
    )
    assert rc == 0
    capsys.readouterr()

    # 4. `test-call` fails closed with exit code 2 when TG_API_ID / TG_API_HASH are unset.
    rc = main(
        [
            "--env-file",
            str(empty_env),
            "--db",
            str(db_path),
            "--target-user-id",
            "777",
            "test-call",
        ]
    )
    assert rc == 2
    assert "TG_API_ID" in capsys.readouterr().err


def test_dry_run_transport_has_no_crash_in_daemon_loop(tmp_path: Path) -> None:
    """Verify `DryRunCallTransport` works seamlessly inside `VoiceCallerDaemon`."""
    store = SqliteReminderStore(tmp_path / "reminders.db")
    try:
        daemon = VoiceCallerDaemon(
            store=store,
            policy=RateLimitPolicy(RateLimitConfig(target_user_id=777)),
            tts=_CountingFakeTts(tmp_path),
            transport=DryRunCallTransport(),
            fallback=_RecordingFallback(),
        )
        assert daemon.tts_cache.cached_count == 0
    finally:
        store.close()
