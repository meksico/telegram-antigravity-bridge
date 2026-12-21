"""Dry-run `CallTransport` adapter for local verification without eSIM credentials (`#56`)."""

from __future__ import annotations

from tg_voice_caller.domain.errors import CallTransportError, FloodWaitError
from tg_voice_caller.domain.models import CallOutcome, CallResult, SynthesizedAudio


class DryRunCallTransport:
    """Simulates outbound P2P voice calls while validating synthesized audio artifacts."""

    def __init__(
        self,
        *,
        simulated_outcome: CallOutcome = CallOutcome.ANSWERED,
        flood_wait_seconds: int | None = None,
        fail_with_error: str | None = None,
    ) -> None:
        self._simulated_outcome: CallOutcome = simulated_outcome
        self._flood_wait_seconds: int | None = flood_wait_seconds
        self._fail_with_error: str | None = fail_with_error

    async def place_call(
        self,
        target_user_id: int,
        audio: SynthesizedAudio,
        *,
        ring_timeout_seconds: int = 35,
    ) -> CallResult:
        """Validate the ephemeral PCM/WAV artifact and emit the simulated call outcome."""
        if not audio.path.exists() or audio.path.stat().st_size == 0:
            raise CallTransportError(f"Synthesized audio file missing or empty: {audio.path}")

        if self._flood_wait_seconds is not None:
            raise FloodWaitError(self._flood_wait_seconds)

        if self._fail_with_error is not None:
            raise CallTransportError(self._fail_with_error)

        return CallResult(
            outcome=self._simulated_outcome,
            duration_seconds=audio.duration_seconds,
            detail=(
                f"Dry-run call to {target_user_id} "
                f"(timeout={ring_timeout_seconds}s, duration={audio.duration_seconds:.2f}s, "
                f"voice={audio.voice})."
            ),
        )
