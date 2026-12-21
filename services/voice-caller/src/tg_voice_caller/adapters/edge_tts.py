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
    build_call_pcm,
    synthesize_edge_tts_to_pcm,
)
from tg_voice_caller.domain.models import ReminderLang, SynthesizedAudio

SynthCallable = Callable[[str, str, str | None], Awaitable[PcmAudio]]

_TRAILING_PUNCT = " \t\r\n.,!?:;—–-"
_LEADING_SEP = " \t\r\n.,!?:;—–-"


def _normalize_stem(value: str) -> str:
    return value.strip().rstrip(_TRAILING_PUNCT).casefold()


def compose_spoken_parts(
    text: str,
    *,
    greeting: str | None = None,
    body_prefix: str | None = None,
) -> tuple[str | None, str]:
    """Split/compose a one-time spoken greeting and repeatable reminder body without duplication."""
    cleaned = text.strip()
    if not cleaned:
        raise ValueError("Reminder text must not be empty")

    spoken_greeting: str | None = None
    body: str = cleaned

    greeting_clean = (greeting or "").strip()
    if greeting_clean:
        greeting_stem = _normalize_stem(greeting_clean)
        if greeting_stem and cleaned.casefold().startswith(greeting_stem):
            tail = cleaned[len(greeting_stem) :]
            if tail and tail[0] in _LEADING_SEP:
                remainder = tail.lstrip(_LEADING_SEP)
                if remainder:
                    spoken_greeting = greeting_clean
                    body = remainder
        else:
            spoken_greeting = greeting_clean

    prefix_clean = (body_prefix or "").strip()
    if prefix_clean:
        prefix_stem = _normalize_stem(prefix_clean)
        body_cf = body.casefold()
        already_prefixed = bool(prefix_stem) and (
            body_cf == prefix_stem
            or (
                body_cf.startswith(prefix_stem)
                and len(body_cf) > len(prefix_stem)
                and body_cf[len(prefix_stem)] in _LEADING_SEP
            )
        )
        if not already_prefixed:
            body = f"{prefix_clean} {body}"

    return spoken_greeting, body


async def _default_synth_fn(text: str, lang: str, voice: str | None) -> PcmAudio:
    return await synthesize_edge_tts_to_pcm(text, lang=lang, voice=voice)


class EdgeTtsAdapter:
    """`TtsSynthesizer` adapter backed by `edge-tts` + PyAV with ephemeral file cleanup."""

    def __init__(
        self,
        *,
        temp_dir: Path | str | None = None,
        voices: dict[str, str] | None = None,
        greetings: dict[str, str] | None = None,
        body_prefixes: dict[str, str] | None = None,
        greeting_pause_seconds: float = 0.5,
        output_format: str = "pcm",
        synth_fn: SynthCallable | None = None,
    ) -> None:
        if output_format not in ("pcm", "wav"):
            raise ValueError(
                f"Unsupported output_format '{output_format}' (expected 'pcm' or 'wav')"
            )
        if greeting_pause_seconds < 0:
            raise ValueError("greeting_pause_seconds must be >= 0")
        self._temp_dir: Path | None = Path(temp_dir) if temp_dir is not None else None
        self._voices: dict[str, str] = dict(DEFAULT_VOICES)
        if voices:
            self._voices.update(voices)
        self._greetings: dict[str, str] = {
            k.lower(): v.strip() for k, v in (greetings or {}).items() if v and v.strip()
        }
        self._body_prefixes: dict[str, str] = {
            k.lower(): v.strip() for k, v in (body_prefixes or {}).items() if v and v.strip()
        }
        self._greeting_pause_seconds: float = greeting_pause_seconds
        self._output_format: str = output_format
        self._synth_fn: SynthCallable = synth_fn or _default_synth_fn

    def resolve_voice(self, lang: ReminderLang) -> str:
        """Return the configured Edge Neural voice name for `lang`."""
        return self._voices.get(lang.value, DEFAULT_VOICES[ReminderLang.UK.value])

    def resolve_greeting(self, lang: ReminderLang) -> str | None:
        """Return the optional one-time spoken greeting for `lang`."""
        return self._greetings.get(lang.value)

    def resolve_body_prefix(self, lang: ReminderLang) -> str | None:
        """Return the optional reminder lead-in prefix for `lang`."""
        return self._body_prefixes.get(lang.value)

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
        spoken_greeting, spoken_body = compose_spoken_parts(
            text,
            greeting=self.resolve_greeting(lang),
            body_prefix=self.resolve_body_prefix(lang),
        )
        greeting_pcm = (
            await self._synth_fn(spoken_greeting, lang.value, voice)
            if spoken_greeting is not None
            else None
        )
        body_pcm = await self._synth_fn(spoken_body, lang.value, voice)
        final_pcm = build_call_pcm(
            body_pcm,
            greeting_pcm=greeting_pcm,
            repeat_count=repeat_count,
            greeting_pause_seconds=self._greeting_pause_seconds,
            repeat_pause_seconds=pause_seconds,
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
