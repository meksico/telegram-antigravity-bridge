"""Background polling daemon with TTS pre-synthesis and clean shutdown (`#58`, `REQ-CALL-003`)."""

from __future__ import annotations

import asyncio
import logging
import signal
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from tg_voice_caller.application import ReminderScheduler
from tg_voice_caller.daemon.presynth import PreSynthesizingTtsCache
from tg_voice_caller.domain.models import (
    DispatchResult,
    Reminder,
    ReminderStatus,
    ensure_utc,
)
from tg_voice_caller.domain.policy import (
    PolicyAction,
    RateLimitPolicy,
    coalesce_reminder_texts,
)
from tg_voice_caller.ports import CallTransport, FallbackNotifier, ReminderStore, TtsSynthesizer

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class DaemonTickReport:
    """Structured telemetry emitted by a single `VoiceCallerDaemon.run_tick` iteration."""

    tick_utc: datetime
    dispatched: tuple[DispatchResult, ...]
    presynthesized_count: int
    evicted_count: int


class VoiceCallerDaemon:
    """Long-running background worker polling SQLite reminders and pre-synthesizing TTS ahead."""

    def __init__(
        self,
        *,
        store: ReminderStore,
        policy: RateLimitPolicy,
        tts: TtsSynthesizer,
        transport: CallTransport,
        fallback: FallbackNotifier,
        poll_interval_seconds: float = 2.0,
        presynth_lead_seconds: int = 25,
        stale_firing_seconds: int = 300,
        repeat_count: int = 2,
        repeat_pause_seconds: float = 1.5,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        if poll_interval_seconds <= 0:
            raise ValueError("poll_interval_seconds must be > 0")
        if presynth_lead_seconds < 0:
            raise ValueError("presynth_lead_seconds must be >= 0")

        self._store: ReminderStore = store
        self._policy: RateLimitPolicy = policy
        self._transport: CallTransport = transport
        self._poll_interval_seconds: float = poll_interval_seconds
        self._presynth_lead_seconds: int = presynth_lead_seconds
        self._stale_firing_seconds: int = stale_firing_seconds
        self._repeat_count: int = repeat_count
        self._repeat_pause_seconds: float = repeat_pause_seconds
        self._clock: Callable[[], datetime] = clock or (lambda: datetime.now(UTC))

        cache_ttl = max(presynth_lead_seconds * 3, 120)
        self._tts_cache: PreSynthesizingTtsCache = PreSynthesizingTtsCache(
            tts,
            ttl_seconds=cache_ttl,
            clock=self._clock,
        )
        self._scheduler: ReminderScheduler = ReminderScheduler(
            store=store,
            policy=policy,
            tts=self._tts_cache,
            transport=transport,
            fallback=fallback,
            clock=self._clock,
            repeat_count=repeat_count,
            repeat_pause_seconds=repeat_pause_seconds,
        )

    @property
    def tts_cache(self) -> PreSynthesizingTtsCache:
        """Expose the pre-synthesis cache for observability and testing."""
        return self._tts_cache

    @property
    def scheduler(self) -> ReminderScheduler:
        """Expose the underlying `ReminderScheduler`."""
        return self._scheduler

    def _now(self) -> datetime:
        return ensure_utc(self._clock())

    def recover_on_startup(self, *, now_utc: datetime | None = None) -> int:
        """Recover any reminders stuck in `firing` after an unclean shutdown."""
        now = ensure_utc(now_utc) if now_utc is not None else self._now()
        recovered = self._store.recover_stale_firing(
            now_utc=now,
            stale_after_seconds=self._stale_firing_seconds,
        )
        if recovered > 0:
            logger.warning("Recovered %d stale firing reminder(s) back to retried.", recovered)
        return recovered

    def _upcoming_batches(self, *, now: datetime) -> list[list[Reminder]]:
        """Return upcoming reminders due within `presynth_lead_seconds`, grouped by fire window."""
        if self._presynth_lead_seconds <= 0:
            return []

        horizon = now + timedelta(seconds=self._presynth_lead_seconds)
        target_id = self._policy.config.target_user_id
        upcoming = [
            item
            for item in self._store.list_reminders(include_terminal=False)
            if item.status in (ReminderStatus.SCHEDULED, ReminderStatus.RETRIED)
            and item.target_user_id == target_id
            and now < item.fire_at_utc <= horizon
        ]
        if not upcoming:
            return []

        # Group reminders firing within 2 seconds into one coalesced batch (mirrors dispatch).
        batches: list[list[Reminder]] = []
        current: list[Reminder] = [upcoming[0]]
        for item in upcoming[1:]:
            if (item.fire_at_utc - current[-1].fire_at_utc).total_seconds() <= 2.0:
                current.append(item)
            else:
                batches.append(current)
                current = [item]
        batches.append(current)
        return batches

    async def _presynthesize_upcoming(self, *, now: datetime) -> int:
        """Pre-synthesize TTS 15–30s ahead unless paused by FloodWait or daily cap."""
        batches = self._upcoming_batches(now=now)
        if not batches:
            return 0

        decision = self._policy.evaluate_call(
            target_user_id=self._policy.config.target_user_id,
            now_utc=now,
            calls_today=self._store.count_calls_for_day(day_utc=now),
            last_call_at_utc=self._store.get_last_call_at(),
            flood_wait_until_utc=self._store.get_flood_wait_until(),
        )
        if decision.action in (PolicyAction.PAUSE_FLOOD_WAIT, PolicyAction.REJECT_DAILY_CAP):
            return 0

        synthesized = 0
        for batch in batches:
            spoken_text, spoken_lang = coalesce_reminder_texts(batch)
            try:
                created = await self._tts_cache.prewarm(
                    spoken_text,
                    lang=spoken_lang,
                    repeat_count=self._repeat_count,
                    pause_seconds=self._repeat_pause_seconds,
                    now_utc=now,
                )
                if created:
                    synthesized += 1
                    logger.info(
                        "Pre-synthesized TTS for %d upcoming reminder(s) [%s] firing at %s.",
                        len(batch),
                        spoken_lang.value,
                        batch[0].fire_at_utc.isoformat(),
                    )
            except Exception as exc:
                logger.warning("TTS pre-synthesis failed (will retry at due time): %s", exc)
        return synthesized

    async def run_tick(self, *, now_utc: datetime | None = None) -> DaemonTickReport:
        """Execute one polling cycle: evict stale cache, dispatch due calls, prewarm upcoming."""
        now = ensure_utc(now_utc) if now_utc is not None else self._now()
        evicted = self._tts_cache.evict_expired(now_utc=now)
        dispatched = await self._scheduler.process_due(now_utc=now)

        for res in dispatched:
            logger.info(
                "Dispatch ids=%s action=%s outcome=%s fallback=%s defer=%s detail=%s",
                ",".join(res.reminder_ids),
                res.action.value,
                res.call_outcome.value if res.call_outcome else "none",
                res.fallback_sent,
                res.defer_until_utc.isoformat() if res.defer_until_utc else "none",
                res.detail,
            )

        presynthesized = await self._presynthesize_upcoming(now=now)
        return DaemonTickReport(
            tick_utc=now,
            dispatched=tuple(dispatched),
            presynthesized_count=presynthesized,
            evicted_count=evicted,
        )

    async def _start_transport(self) -> None:
        start_fn = getattr(self._transport, "start", None)
        if callable(start_fn):
            await start_fn()

    async def _stop_transport(self) -> None:
        stop_fn = getattr(self._transport, "stop", None)
        if callable(stop_fn):
            await stop_fn()

    async def run_forever(
        self,
        *,
        stop_event: asyncio.Event | None = None,
        max_ticks: int | None = None,
        install_signal_handlers: bool = True,
    ) -> int:
        """Run the background polling daemon until signaled or `max_ticks` completes."""
        event = stop_event or asyncio.Event()
        loop = asyncio.get_running_loop()
        installed_signals: list[signal.Signals] = []

        if install_signal_handlers:
            for sig in (signal.SIGINT, signal.SIGTERM):
                try:
                    loop.add_signal_handler(sig, event.set)
                    installed_signals.append(sig)
                except (NotImplementedError, RuntimeError):
                    pass

        self.recover_on_startup()
        await self._start_transport()
        ticks_completed = 0
        logger.info(
            "VoiceCallerDaemon started (poll=%.1fs, presynth_lead=%ds, target=%d).",
            self._poll_interval_seconds,
            self._presynth_lead_seconds,
            self._policy.config.target_user_id,
        )

        try:
            while not event.is_set():
                try:
                    await self.run_tick()
                except Exception:
                    logger.exception("Unhandled error in VoiceCallerDaemon tick; continuing.")
                ticks_completed += 1
                if max_ticks is not None and ticks_completed >= max_ticks:
                    break
                try:
                    await asyncio.wait_for(event.wait(), timeout=self._poll_interval_seconds)
                except TimeoutError:
                    continue
        finally:
            for sig in installed_signals:
                try:
                    loop.remove_signal_handler(sig)
                except (NotImplementedError, RuntimeError):
                    pass
            cleaned = self._tts_cache.cleanup_all()
            if cleaned > 0:
                logger.info("Cleaned up %d cached ephemeral TTS file(s) on shutdown.", cleaned)
            try:
                await self._stop_transport()
            finally:
                logger.info("VoiceCallerDaemon stopped after %d tick(s).", ticks_completed)

        return ticks_completed
