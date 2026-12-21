"""Audio synthesis and 48kHz PCM decoding utilities for Telegram P2P VoIP (#55, REQ-CALL-001).

Uses PyAV (`av`) in-process decoding so `services/voice-caller/` requires zero OS-level
`ffmpeg`/`ffprobe` packages and feeds `ntgcalls.MediaSource.FILE` directly without subprocesses.
"""

from __future__ import annotations

import asyncio
import io
from dataclasses import dataclass

import av
import edge_tts
from aiohttp import ClientError
from edge_tts.exceptions import EdgeTTSException

DEFAULT_SAMPLE_RATE: int = 48_000
DEFAULT_CHANNELS: int = 1
SAMPLE_WIDTH_BYTES: int = 2  # signed 16-bit little-endian PCM (s16le)

DEFAULT_VOICES: dict[str, str] = {
    "ru": "ru-RU-SvetlanaNeural",
    "uk": "uk-UA-PolinaNeural",
}


@dataclass(frozen=True)
class PcmAudio:
    """Decoded raw signed 16-bit little-endian PCM buffer."""

    data: bytes
    sample_rate: int = DEFAULT_SAMPLE_RATE
    channels: int = DEFAULT_CHANNELS

    @property
    def duration_seconds(self) -> float:
        """Return audio duration in seconds."""
        bytes_per_second = self.sample_rate * self.channels * SAMPLE_WIDTH_BYTES
        if bytes_per_second <= 0:
            return 0.0
        return len(self.data) / bytes_per_second


def decode_audio_to_pcm_48k(
    audio_bytes: bytes,
    *,
    input_format: str | None = "mp3",
    sample_rate: int = DEFAULT_SAMPLE_RATE,
    channels: int = DEFAULT_CHANNELS,
) -> PcmAudio:
    """Decode compressed audio bytes (e.g. MP3 from edge-tts) into raw s16le PCM.

    Why exact plane slicing is required (#55): FFmpeg aligns decoded audio plane buffers in memory
    (16/32/64-byte boundaries), so `bytes(frame.planes[0])` can include trailing padding bytes.
    Slicing to `frame.samples * nb_channels * 2` guarantees bit-for-bit parity with `ffmpeg`
    and avoids audible clicks during P2P VoIP playback.
    """
    if not audio_bytes:
        raise ValueError("audio_bytes must not be empty")
    if channels not in (1, 2):
        raise ValueError(f"Unsupported channel count: {channels} (expected 1 or 2)")

    layout = "mono" if channels == 1 else "stereo"
    pcm_buffer = bytearray()

    open_kwargs: dict[str, str] = {}
    if input_format is not None:
        open_kwargs["format"] = input_format

    with av.open(io.BytesIO(audio_bytes), **open_kwargs) as container:
        resampler = av.AudioResampler(format="s16", layout=layout, rate=sample_rate)
        for frame in container.decode(audio=0):
            for resampled in resampler.resample(frame):
                valid_bytes = resampled.samples * resampled.layout.nb_channels * SAMPLE_WIDTH_BYTES
                pcm_buffer.extend(bytes(resampled.planes[0])[:valid_bytes])
        for resampled in resampler.resample(None):
            valid_bytes = resampled.samples * resampled.layout.nb_channels * SAMPLE_WIDTH_BYTES
            pcm_buffer.extend(bytes(resampled.planes[0])[:valid_bytes])

    return PcmAudio(data=bytes(pcm_buffer), sample_rate=sample_rate, channels=channels)


def build_repeated_pcm(
    pcm: PcmAudio,
    *,
    repeat_count: int = 2,
    pause_seconds: float = 1.5,
) -> PcmAudio:
    """Repeat a PCM clip with silence padding between repetitions for voice call clarity."""
    if repeat_count < 1:
        raise ValueError("repeat_count must be >= 1")
    if pause_seconds < 0:
        raise ValueError("pause_seconds must be >= 0")
    if repeat_count == 1:
        return pcm

    pause_frames = int(round(pcm.sample_rate * pause_seconds))
    silence = b"\x00" * (pause_frames * pcm.channels * SAMPLE_WIDTH_BYTES)
    repeated = silence.join([pcm.data] * repeat_count)
    return PcmAudio(data=repeated, sample_rate=pcm.sample_rate, channels=pcm.channels)


def build_call_pcm(
    body_pcm: PcmAudio,
    *,
    greeting_pcm: PcmAudio | None = None,
    repeat_count: int = 2,
    greeting_pause_seconds: float = 0.5,
    repeat_pause_seconds: float = 1.5,
) -> PcmAudio:
    """Assemble call PCM with an optional one-time greeting followed by repeated reminder body."""
    if greeting_pause_seconds < 0:
        raise ValueError("greeting_pause_seconds must be >= 0")

    repeated_body = build_repeated_pcm(
        body_pcm,
        repeat_count=repeat_count,
        pause_seconds=repeat_pause_seconds,
    )
    if greeting_pcm is None:
        return repeated_body

    if greeting_pcm.sample_rate != body_pcm.sample_rate:
        raise ValueError(
            f"Greeting sample_rate ({greeting_pcm.sample_rate}) must match "
            f"body sample_rate ({body_pcm.sample_rate})"
        )
    if greeting_pcm.channels != body_pcm.channels:
        raise ValueError(
            f"Greeting channels ({greeting_pcm.channels}) must match "
            f"body channels ({body_pcm.channels})"
        )

    greeting_pause_frames = int(round(body_pcm.sample_rate * greeting_pause_seconds))
    greeting_silence = b"\x00" * (greeting_pause_frames * body_pcm.channels * SAMPLE_WIDTH_BYTES)
    return PcmAudio(
        data=greeting_pcm.data + greeting_silence + repeated_body.data,
        sample_rate=body_pcm.sample_rate,
        channels=body_pcm.channels,
    )


async def synthesize_edge_tts_mp3(
    text: str,
    *,
    lang: str = "uk",
    voice: str | None = None,
    max_attempts: int = 3,
    retry_delay_seconds: float = 0.5,
) -> bytes:
    """Synthesize speech to MP3 bytes using free Microsoft Edge Neural TTS (`edge-tts`).

    Why bounded retry is built in (#55): Microsoft's free Edge TTS WebSocket occasionally closes
    with transient code 1006 (`ConnectionClosedBeforeAudio`) before audio frames arrive. Retrying
    up to `max_attempts` with linear backoff avoids flaky failures before falling back to text.
    """
    cleaned = text.strip()
    if not cleaned:
        raise ValueError("Reminder text must not be empty")
    if max_attempts < 1:
        raise ValueError("max_attempts must be >= 1")

    resolved_voice = voice or DEFAULT_VOICES.get(lang.lower(), DEFAULT_VOICES["uk"])
    last_error: Exception | None = None

    for attempt in range(1, max_attempts + 1):
        audio_chunks = bytearray()
        try:
            communicate = edge_tts.Communicate(cleaned, resolved_voice)
            async for chunk in communicate.stream():
                if chunk.get("type") == "audio":
                    audio_chunks.extend(chunk["data"])
            if audio_chunks:
                return bytes(audio_chunks)
            last_error = RuntimeError(
                f"edge-tts returned no audio bytes for voice {resolved_voice}"
            )
        except (EdgeTTSException, ClientError, TimeoutError, OSError) as exc:
            last_error = exc

        if attempt < max_attempts:
            await asyncio.sleep(retry_delay_seconds * attempt)

    assert last_error is not None
    raise last_error


async def synthesize_edge_tts_to_pcm(
    text: str,
    *,
    lang: str = "uk",
    voice: str | None = None,
    sample_rate: int = DEFAULT_SAMPLE_RATE,
    channels: int = DEFAULT_CHANNELS,
) -> PcmAudio:
    """Synthesize speech via `edge-tts` and decode directly into 48kHz s16le PCM."""
    mp3_bytes = await synthesize_edge_tts_mp3(text, lang=lang, voice=voice)
    return decode_audio_to_pcm_48k(
        mp3_bytes,
        input_format="mp3",
        sample_rate=sample_rate,
        channels=channels,
    )
