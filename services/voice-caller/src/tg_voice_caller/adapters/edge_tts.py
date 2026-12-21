"""Edge TTS adapter writing ephemeral 48kHz PCM/WAV files (`#56`, `REQ-CALL-002`)."""

from __future__ import annotations

import os
import tempfile
import wave
from collections.abc import Awaitable, Callable
from pathlib import Path

from tg_voice_caller.audio import (
    DEFAULT_CHANNELS,
    DEFAULT_SAMPLE_RATE,
    DEFAULT_VOICES,
    SAMPLE_WIDTH_BYTES,
    PcmAudio,
    build_repeated_pcm,
    synthesize_edge_tts_to_pcm,
)
from tg_voice_caller.domain.models import ReminderLang, SynthesizedAudio

SynthCallable = Callable[[str, str, str | None], Awaitable[PcmAudio]]


async def _default_synth_fn(text: str, lang: str, voice: str | None) -> PcmAudio:
    return await synthesize_edge_tts_to_pcm(text, lang=lang, voice=voice)


class EdgeTtsAdapter:
    """`TtsSynthesizer` adapter backed by `edge-tts` + PyAV with ephemeral file cleanup."""

    def __init__(
        self,
        *,
        temp_dir: Path | str | None = None,
        voices: dict[str, str] | None = None,
        output_format: str = "pcm",
        synth_fn: SynthCallable | None = None,
    ) -> None:
        if output_format not in ("pcm", "wav"):
            raise ValueError(
                f"Unsupported output_format '{output_format}' (expected 'pcm' or 'wav')"
            )
        self._temp_dir: Path | None = Path(temp_dir) if temp_dir is not None else None
        self._voices: dict[str, str] = dict(DEFAULT_VOICES)
        if voices:
            self._voices.update(voices)
        self._output_format: str = output_format
        self._synth_fn: SynthCallable = synth_fn or _default_synth_fn

    def resolve_voice(self, lang: ReminderLang) -> str:
        """Return the configured Edge Neural voice name for `lang`."""
        return self._voices.get(lang.value, DEFAULT_VOICES[ReminderLang.UK.value])

    async def synthesize_to_file(
        self,
        text: str,
        *,
        lang: ReminderLang,
        repeat_count: int = 2,
        pause_seconds: float = 1.5,
    ) -> SynthesizedAudio:
        """Synthesize reminder text into a `0o600` ephemeral `.pcm` or `.wav` file."""
        voice = self.resolve_voice(lang)
        base_pcm = await self._synth_fn(text, lang.value, voice)
        final_pcm = build_repeated_pcm(
            base_pcm,
            repeat_count=repeat_count,
            pause_seconds=pause_seconds,
        )

        target_dir = self._temp_dir or Path(tempfile.gettempdir()) / "tg-voice-caller-tts"
        target_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(target_dir, 0o700)
        except OSError:
            pass

        suffix = ".wav" if self._output_format == "wav" else ".pcm"
        fd, raw_path = tempfile.mkstemp(prefix="reminder-", suffix=suffix, dir=str(target_dir))
        os.close(fd)
        artifact_path = Path(raw_path)

        try:
            if self._output_format == "wav":
                with wave.open(str(artifact_path), "wb") as wav_file:
                    wav_file.setnchannels(final_pcm.channels)
                    wav_file.setsampwidth(SAMPLE_WIDTH_BYTES)
                    wav_file.setframerate(final_pcm.sample_rate)
                    wav_file.writeframes(final_pcm.data)
                audio_format = "wav_pcm_s16le"
            else:
                artifact_path.write_bytes(final_pcm.data)
                audio_format = "pcm_s16le"

            try:
                os.chmod(artifact_path, 0o600)
            except OSError:
                pass
        except Exception:
            artifact_path.unlink(missing_ok=True)
            raise

        return SynthesizedAudio(
            path=artifact_path,
            voice=voice,
            lang=lang,
            sample_rate=final_pcm.sample_rate or DEFAULT_SAMPLE_RATE,
            channels=final_pcm.channels or DEFAULT_CHANNELS,
            duration_seconds=final_pcm.duration_seconds,
            audio_format=audio_format,
        )
