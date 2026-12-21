"""Application layer: reminder scheduling, dispatch, coalescing, and dry-run (`#56`)."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime

from tg_voice_caller.domain.errors import (
    CallTransportError,
    FloodWaitError,
)
from tg_voice_caller.domain.models import (
    CallOutcome,
    DispatchAction,
    DispatchResult,
    Reminder,
    ReminderLang,
    SynthesizedAudio,
    ensure_utc,
)
from tg_voice_caller.domain.policy import (
    PolicyAction,
    RateLimitPolicy,
    coalesce_reminder_texts,
)
from tg_voice_caller.ports import (
    CallTransport,
    FallbackNotifier,
    ReminderStore,
    TtsSynthesizer,
)


@dataclass(frozen=True)
class DryRunReport:
    """Structured result of `ReminderScheduler.dry_run` or `ReminderScheduler.test_call`."""

    target_user_id: int
    lang: ReminderLang
    text: str
    policy_action: PolicyAction
    policy_reason: str
    tts_synthesized: bool
    voice: str | None
    audio_duration_seconds: float
    ephemeral_cleaned_up: bool
    call_outcome: CallOutcome | None
    fallback_sent: bool
    detail: str


class ReminderScheduler:
    """Hexagonal application orchestrator connecting domain policy to storage, TTS, and calling."""

    def __init__(
        self,
        *,
        store: ReminderStore,
        policy: RateLimitPolicy,
        tts: TtsSynthesizer,
        transport: CallTransport,
        fallback: FallbackNotifier,
        clock: Callable[[], datetime] | None = None,
        repeat_count: int = 2,
        repeat_pause_seconds: float = 1.5,
    ) -> None:
        self._store: ReminderStore = store
        self._policy: RateLimitPolicy = policy
        self._tts: TtsSynthesizer = tts
        self._transport: CallTransport = transport
        self._fallback: FallbackNotifier = fallback
        self._clock: Callable[[], datetime] = clock or (lambda: datetime.now(UTC))
        self._repeat_count: int = repeat_count
        self._repeat_pause_seconds: float = repeat_pause_seconds

    def _now(self) -> datetime:
        return ensure_utc(self._clock())

    def schedule_reminder(
        self,
        *,
        text: str,
        fire_at_utc: datetime,
        lang: ReminderLang | str = ReminderLang.UK,
        target_user_id: int | None = None,
    ) -> Reminder:
        """Validate whitelist and persist a new scheduled reminder."""
        resolved_target = (
            self._policy.config.target_user_id if target_user_id is None else target_user_id
        )
        self._policy.assert_target_allowed(resolved_target)
        reminder = Reminder.create(
            target_user_id=resolved_target,
            fire_at_utc=fire_at_utc,
            text=text,
            lang=lang,
            now_utc=self._now(),
        )
        return self._store.add(reminder)

    def list_reminders(self, *, include_terminal: bool = False) -> list[Reminder]:
        """List stored reminders ordered by fire time."""
        return self._store.list_reminders(include_terminal=include_terminal)

    def cancel_reminder(self, reminder_id: str) -> bool:
        """Cancel an active reminder by ID."""
        return self._store.cancel(reminder_id, now_utc=self._now())

    async def _send_fallbacks(
        self,
        reminders: list[Reminder],
        *,
        reason: str,
    ) -> bool:
        """Deliver fallback text alerts for reminders that have not yet been alerted."""
        any_delivered = False
        for item in reminders:
            if item.fallback_sent:
                continue
            try:
                result = await self._fallback.send_alert(
                    item.target_user_id,
                    item,
                    reason=reason,
                )
                if result.delivered:
                    any_delivered = True
            except Exception:
                # Never crash scheduler dispatch loop if fallback API is unreachable.
                continue
        return any_delivered

    async def process_due(self, now_utc: datetime | None = None) -> list[DispatchResult]:
        """Claim and process all currently due reminders while honoring anti-spam invariants.

        Collisions (multiple due reminders for the whitelisted target) are coalesced into a
        single outbound call to avoid burst-dialing (`REQ-CALL-002`).
        """
        now = ensure_utc(now_utc) if now_utc is not None else self._now()
        due = self._store.claim_due(now_utc=now, limit=20)
        if not due:
            return []

        results: list[DispatchResult] = []
        allowed_batch: list[Reminder] = []

        # Fail closed on any persisted reminder with a non-whitelisted target.
        for item in due:
            if item.target_user_id != self._policy.config.target_user_id:
                reason = (
                    f"Blocked by single-target whitelist "
                    f"(got {item.target_user_id}, allowed {self._policy.config.target_user_id})."
                )
                self._store.mark_failed([item.id], now_utc=now, reason=reason, fallback_sent=False)
                results.append(
                    DispatchResult(
                        reminder_ids=(item.id,),
                        action=DispatchAction.FAILED_WHITELIST,
                        detail=reason,
                        fallback_sent=False,
                    )
                )
            else:
                allowed_batch.append(item)

        if not allowed_batch:
            return results

        batch_ids = [item.id for item in allowed_batch]
        target_user_id = self._policy.config.target_user_id
        decision = self._policy.evaluate_call(
            target_user_id=target_user_id,
            now_utc=now,
            calls_today=self._store.count_calls_for_day(day_utc=now),
            last_call_at_utc=self._store.get_last_call_at(),
            flood_wait_until_utc=self._store.get_flood_wait_until(),
        )

        if decision.action == PolicyAction.PAUSE_FLOOD_WAIT:
            assert decision.defer_until_utc is not None
            fallback_sent = await self._send_fallbacks(allowed_batch, reason=decision.reason)
            self._store.mark_retried(
                batch_ids,
                next_fire_at_utc=decision.defer_until_utc,
                now_utc=now,
                reason=decision.reason,
                increment_retry=False,
                fallback_sent=fallback_sent,
            )
            results.append(
                DispatchResult(
                    reminder_ids=tuple(batch_ids),
                    action=DispatchAction.DEFERRED_FLOOD_WAIT,
                    detail=decision.reason,
                    defer_until_utc=decision.defer_until_utc,
                    fallback_sent=fallback_sent,
                )
            )
            return results

        if decision.action == PolicyAction.REJECT_DAILY_CAP:
            fallback_sent = await self._send_fallbacks(allowed_batch, reason=decision.reason)
            self._store.mark_failed(
                batch_ids,
                now_utc=now,
                reason=decision.reason,
                fallback_sent=fallback_sent,
            )
            results.append(
                DispatchResult(
                    reminder_ids=tuple(batch_ids),
                    action=DispatchAction.FAILED_DAILY_CAP,
                    detail=decision.reason,
                    fallback_sent=fallback_sent,
                )
            )
            return results

        if decision.action == PolicyAction.DEFER_COOLDOWN:
            assert decision.defer_until_utc is not None
            self._store.mark_retried(
                batch_ids,
                next_fire_at_utc=decision.defer_until_utc,
                now_utc=now,
                reason=decision.reason,
                increment_retry=False,
                fallback_sent=False,
            )
            results.append(
                DispatchResult(
                    reminder_ids=tuple(batch_ids),
                    action=DispatchAction.DEFERRED_COOLDOWN,
                    detail=decision.reason,
                    defer_until_utc=decision.defer_until_utc,
                    fallback_sent=False,
                )
            )
            return results

        spoken_text, spoken_lang = coalesce_reminder_texts(allowed_batch)
        audio: SynthesizedAudio | None = None
        try:
            audio = await self._tts.synthesize_to_file(
                spoken_text,
                lang=spoken_lang,
                repeat_count=self._repeat_count,
                pause_seconds=self._repeat_pause_seconds,
            )
            call_result = await self._transport.place_call(
                target_user_id,
                audio,
                ring_timeout_seconds=self._policy.config.ring_timeout_seconds,
            )
        except FloodWaitError as exc:
            pause_until = self._policy.compute_flood_wait_until(now, exc.seconds)
            self._store.set_flood_wait_until(pause_until, now_utc=now)
            reason = (
                f"Telegram FloodWait ({exc.seconds}s + "
                f"{self._policy.config.flood_wait_buffer_seconds}s buffer)."
            )
            fallback_sent = await self._send_fallbacks(allowed_batch, reason=reason)
            self._store.mark_retried(
                batch_ids,
                next_fire_at_utc=pause_until,
                now_utc=now,
                reason=reason,
                increment_retry=False,
                fallback_sent=fallback_sent,
            )
            results.append(
                DispatchResult(
                    reminder_ids=tuple(batch_ids),
                    action=DispatchAction.DEFERRED_FLOOD_WAIT,
                    detail=reason,
                    spoken_text=spoken_text,
                    defer_until_utc=pause_until,
                    fallback_sent=fallback_sent,
                )
            )
            return results
        except (CallTransportError, Exception) as exc:
            reason = f"Voice reminder delivery error: {exc}"
            self._store.record_call_attempt(
                reminder_id=batch_ids[0],
                target_user_id=target_user_id,
                attempted_at_utc=now,
                outcome=CallOutcome.ERROR,
                detail=reason,
            )
            fallback_sent = await self._send_fallbacks(allowed_batch, reason=reason)
            self._store.mark_failed(
                batch_ids,
                now_utc=now,
                reason=reason,
                fallback_sent=fallback_sent,
            )
            results.append(
                DispatchResult(
                    reminder_ids=tuple(batch_ids),
                    action=DispatchAction.FAILED_ERROR,
                    detail=reason,
                    spoken_text=spoken_text,
                    fallback_sent=fallback_sent,
                    call_outcome=CallOutcome.ERROR,
                )
            )
            return results
        finally:
            if audio is not None:
                audio.cleanup()

        self._store.record_call_attempt(
            reminder_id=batch_ids[0],
            target_user_id=target_user_id,
            attempted_at_utc=now,
            outcome=call_result.outcome,
            detail=call_result.detail,
        )

        if call_result.outcome == CallOutcome.ANSWERED:
            self._store.mark_completed(batch_ids, now_utc=now)
            results.append(
                DispatchResult(
                    reminder_ids=tuple(batch_ids),
                    action=DispatchAction.COMPLETED,
                    detail=call_result.detail or "Call answered and reminder played.",
                    spoken_text=spoken_text,
                    fallback_sent=False,
                    call_outcome=call_result.outcome,
                )
            )
            return results

        if call_result.outcome.is_retryable_miss:
            retryable = [item for item in allowed_batch if self._policy.can_retry(item)]
            exhausted = [item for item in allowed_batch if not self._policy.can_retry(item)]

            if retryable:
                retry_at = self._policy.compute_retry_at(now)
                retry_reason = (
                    f"Call {call_result.outcome.value}; retrying in "
                    f"{self._policy.config.retry_delay_seconds}s."
                )
                retry_ids = [item.id for item in retryable]
                self._store.mark_retried(
                    retry_ids,
                    next_fire_at_utc=retry_at,
                    now_utc=now,
                    reason=retry_reason,
                    increment_retry=True,
                    fallback_sent=False,
                )
                results.append(
                    DispatchResult(
                        reminder_ids=tuple(retry_ids),
                        action=DispatchAction.RETRIED,
                        detail=retry_reason,
                        spoken_text=spoken_text,
                        defer_until_utc=retry_at,
                        fallback_sent=False,
                        call_outcome=call_result.outcome,
                    )
                )

            if exhausted:
                fail_reason = (
                    f"Call {call_result.outcome.value} after maximum retries "
                    f"({self._policy.config.max_retries})."
                )
                exhausted_ids = [item.id for item in exhausted]
                fallback_sent = await self._send_fallbacks(exhausted, reason=fail_reason)
                self._store.mark_failed(
                    exhausted_ids,
                    now_utc=now,
                    reason=fail_reason,
                    fallback_sent=fallback_sent,
                )
                results.append(
                    DispatchResult(
                        reminder_ids=tuple(exhausted_ids),
                        action=DispatchAction.FAILED_ERROR,
                        detail=fail_reason,
                        spoken_text=spoken_text,
                        fallback_sent=fallback_sent,
                        call_outcome=call_result.outcome,
                    )
                )
            return results

        fail_reason = call_result.detail or f"Call ended with outcome: {call_result.outcome.value}"
        fallback_sent = await self._send_fallbacks(allowed_batch, reason=fail_reason)
        self._store.mark_failed(
            batch_ids,
            now_utc=now,
            reason=fail_reason,
            fallback_sent=fallback_sent,
        )
        results.append(
            DispatchResult(
                reminder_ids=tuple(batch_ids),
                action=DispatchAction.FAILED_ERROR,
                detail=fail_reason,
                spoken_text=spoken_text,
                fallback_sent=fallback_sent,
                call_outcome=call_result.outcome,
            )
        )
        return results

    async def dry_run(
        self,
        *,
        text: str,
        lang: ReminderLang | str = ReminderLang.UK,
        synthesize: bool = True,
    ) -> DryRunReport:
        """Run an end-to-end policy + optional TTS + transport simulation without mutating queue."""
        now = self._now()
        parsed_lang = lang if isinstance(lang, ReminderLang) else ReminderLang.parse(lang)
        target_user_id = self._policy.config.target_user_id
        preview = Reminder.create(
            target_user_id=target_user_id,
            fire_at_utc=now,
            text=text,
            lang=parsed_lang,
            now_utc=now,
            reminder_id="dry-run",
        )
        decision = self._policy.evaluate_call(
            target_user_id=target_user_id,
            now_utc=now,
            calls_today=self._store.count_calls_for_day(day_utc=now),
            last_call_at_utc=self._store.get_last_call_at(),
            flood_wait_until_utc=self._store.get_flood_wait_until(),
        )
        if not decision.allowed:
            fallback_sent = False
            if decision.action in (PolicyAction.PAUSE_FLOOD_WAIT, PolicyAction.REJECT_DAILY_CAP):
                fb_res = await self._fallback.send_alert(
                    target_user_id,
                    preview,
                    reason=decision.reason,
                )
                fallback_sent = fb_res.delivered
            return DryRunReport(
                target_user_id=target_user_id,
                lang=parsed_lang,
                text=preview.text,
                policy_action=decision.action,
                policy_reason=decision.reason,
                tts_synthesized=False,
                voice=None,
                audio_duration_seconds=0.0,
                ephemeral_cleaned_up=True,
                call_outcome=None,
                fallback_sent=fallback_sent,
                detail=decision.reason,
            )

        audio: SynthesizedAudio | None = None
        ephemeral_cleaned_up = True
        call_outcome: CallOutcome | None = None
        fallback_sent = False
        detail = "Dry-run completed."
        voice: str | None = None
        audio_duration = 0.0
        tts_synthesized = False

        try:
            if synthesize:
                audio = await self._tts.synthesize_to_file(
                    preview.text,
                    lang=parsed_lang,
                    repeat_count=self._repeat_count,
                    pause_seconds=self._repeat_pause_seconds,
                )
                tts_synthesized = True
                voice = audio.voice
                audio_duration = audio.duration_seconds
                call_res = await self._transport.place_call(
                    target_user_id,
                    audio,
                    ring_timeout_seconds=self._policy.config.ring_timeout_seconds,
                )
                call_outcome = call_res.outcome
                detail = call_res.detail or f"Simulated call outcome: {call_res.outcome.value}"
            else:
                detail = "Policy verified (TTS synthesis skipped via --no-tts)."
        except FloodWaitError as exc:
            reason = f"Simulated FloodWait ({exc.seconds}s)."
            fb_res = await self._fallback.send_alert(target_user_id, preview, reason=reason)
            fallback_sent = fb_res.delivered
            detail = reason
        except Exception as exc:
            reason = f"Dry-run delivery error: {exc}"
            fb_res = await self._fallback.send_alert(target_user_id, preview, reason=reason)
            fallback_sent = fb_res.delivered
            call_outcome = CallOutcome.ERROR
            detail = reason
        finally:
            if audio is not None:
                audio_path = audio.path
                audio.cleanup()
                ephemeral_cleaned_up = not audio_path.exists()

        return DryRunReport(
            target_user_id=target_user_id,
            lang=parsed_lang,
            text=preview.text,
            policy_action=decision.action,
            policy_reason=decision.reason,
            tts_synthesized=tts_synthesized,
            voice=voice,
            audio_duration_seconds=audio_duration,
            ephemeral_cleaned_up=ephemeral_cleaned_up,
            call_outcome=call_outcome,
            fallback_sent=fallback_sent,
            detail=detail,
        )

    async def test_call(
        self,
        *,
        text: str,
        lang: ReminderLang | str = ReminderLang.UK,
    ) -> DryRunReport:
        """Place a live end-to-end test call to `TARGET_USER_ID` honoring all policy guardrails."""
        now = self._now()
        parsed_lang = lang if isinstance(lang, ReminderLang) else ReminderLang.parse(lang)
        target_user_id = self._policy.config.target_user_id
        preview = Reminder.create(
            target_user_id=target_user_id,
            fire_at_utc=now,
            text=text,
            lang=parsed_lang,
            now_utc=now,
            reminder_id="test-call",
        )
        decision = self._policy.evaluate_call(
            target_user_id=target_user_id,
            now_utc=now,
            calls_today=self._store.count_calls_for_day(day_utc=now),
            last_call_at_utc=self._store.get_last_call_at(),
            flood_wait_until_utc=self._store.get_flood_wait_until(),
        )
        if not decision.allowed:
            fallback_sent = False
            if decision.action in (PolicyAction.PAUSE_FLOOD_WAIT, PolicyAction.REJECT_DAILY_CAP):
                fb_res = await self._fallback.send_alert(
                    target_user_id,
                    preview,
                    reason=decision.reason,
                )
                fallback_sent = fb_res.delivered
            return DryRunReport(
                target_user_id=target_user_id,
                lang=parsed_lang,
                text=preview.text,
                policy_action=decision.action,
                policy_reason=decision.reason,
                tts_synthesized=False,
                voice=None,
                audio_duration_seconds=0.0,
                ephemeral_cleaned_up=True,
                call_outcome=None,
                fallback_sent=fallback_sent,
                detail=decision.reason,
            )

        audio: SynthesizedAudio | None = None
        ephemeral_cleaned_up = True
        call_outcome: CallOutcome | None = None
        fallback_sent = False
        detail = "Test call completed."
        voice: str | None = None
        audio_duration = 0.0
        tts_synthesized = False

        try:
            audio = await self._tts.synthesize_to_file(
                preview.text,
                lang=parsed_lang,
                repeat_count=self._repeat_count,
                pause_seconds=self._repeat_pause_seconds,
            )
            tts_synthesized = True
            voice = audio.voice
            audio_duration = audio.duration_seconds
            call_res = await self._transport.place_call(
                target_user_id,
                audio,
                ring_timeout_seconds=self._policy.config.ring_timeout_seconds,
            )
            call_outcome = call_res.outcome
            detail = call_res.detail or f"Call outcome: {call_res.outcome.value}"
            self._store.record_call_attempt(
                reminder_id=preview.id,
                target_user_id=target_user_id,
                attempted_at_utc=now,
                outcome=call_res.outcome,
                detail=detail,
            )
            if call_res.outcome != CallOutcome.ANSWERED:
                fb_res = await self._fallback.send_alert(
                    target_user_id,
                    preview,
                    reason=detail,
                )
                fallback_sent = fb_res.delivered
        except FloodWaitError as exc:
            pause_until = self._policy.compute_flood_wait_until(now, exc.seconds)
            self._store.set_flood_wait_until(pause_until, now_utc=now)
            reason = (
                f"Telegram FloodWait ({exc.seconds}s + "
                f"{self._policy.config.flood_wait_buffer_seconds}s buffer)."
            )
            fb_res = await self._fallback.send_alert(target_user_id, preview, reason=reason)
            fallback_sent = fb_res.delivered
            call_outcome = CallOutcome.ERROR
            detail = reason
        except (CallTransportError, Exception) as exc:
            reason = f"Live test call error: {exc}"
            self._store.record_call_attempt(
                reminder_id=preview.id,
                target_user_id=target_user_id,
                attempted_at_utc=now,
                outcome=CallOutcome.ERROR,
                detail=reason,
            )
            fb_res = await self._fallback.send_alert(target_user_id, preview, reason=reason)
            fallback_sent = fb_res.delivered
            call_outcome = CallOutcome.ERROR
            detail = reason
        finally:
            if audio is not None:
                audio_path = audio.path
                audio.cleanup()
                ephemeral_cleaned_up = not audio_path.exists()

        return DryRunReport(
            target_user_id=target_user_id,
            lang=parsed_lang,
            text=preview.text,
            policy_action=decision.action,
            policy_reason=decision.reason,
            tts_synthesized=tts_synthesized,
            voice=voice,
            audio_duration_seconds=audio_duration,
            ephemeral_cleaned_up=ephemeral_cleaned_up,
            call_outcome=call_outcome,
            fallback_sent=fallback_sent,
            detail=detail,
        )
