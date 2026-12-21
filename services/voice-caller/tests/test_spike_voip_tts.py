"""Spike #55 smoke tests for Python 3.12 P2P VoIP bindings and TTS-to-PCM (`REQ-CALL-001/003`).

All tests run without live Telegram/eSIM credentials. Set `TG_CALLER_OFFLINE=1` to skip the
networked `edge-tts` synthesis test in air-gapped CI environments.
"""

from __future__ import annotations

import io
import math
import os
import struct
from pathlib import Path

import av
import edge_tts
import ntgcalls
import pytest
import pytgcalls
import telethon
from pytgcalls.methods.utilities.stream_params import StreamParams
from pytgcalls.types import CallConfig
from pytgcalls.types.raw import AudioParameters, AudioStream, Stream

from tg_voice_caller import __version__
from tg_voice_caller.audio import (
    DEFAULT_CHANNELS,
    DEFAULT_SAMPLE_RATE,
    SAMPLE_WIDTH_BYTES,
    PcmAudio,
    build_call_pcm,
    build_repeated_pcm,
    decode_audio_to_pcm_48k,
    synthesize_edge_tts_to_pcm,
)


def _encode_synthetic_mp3(duration_seconds: float = 0.5, freq_hz: float = 440.0) -> bytes:
    """Generate a valid in-memory MP3 sine wave using PyAV for offline decode verification."""
    sample_rate = 24_000
    total_samples = int(sample_rate * duration_seconds)
    samples = [
        int(12_000 * math.sin(2.0 * math.pi * freq_hz * idx / sample_rate))
        for idx in range(total_samples)
    ]
    pcm_raw = struct.pack(f"<{total_samples}h", *samples)

    out_buf = io.BytesIO()
    with av.open(out_buf, mode="w", format="mp3") as out_container:
        stream = out_container.add_stream("libmp3lame", rate=sample_rate, layout="mono")
        frame_size = 1152
        for offset in range(0, total_samples, frame_size):
            chunk_samples = min(frame_size, total_samples - offset)
            frame = av.AudioFrame(format="s16", layout="mono", samples=chunk_samples)
            frame.sample_rate = sample_rate
            frame.pts = offset
            start_byte = offset * SAMPLE_WIDTH_BYTES
            end_byte = (offset + chunk_samples) * SAMPLE_WIDTH_BYTES
            frame.planes[0].update(pcm_raw[start_byte:end_byte])
            for packet in stream.encode(frame):
                out_container.mux(packet)
        for packet in stream.encode(None):
            out_container.mux(packet)
    return out_buf.getvalue()


def test_voip_and_tts_stack_imports_and_protocol() -> None:
    """Verify pinned wheels load cleanly on Python 3.12 and NTgCalls initializes (#55)."""
    assert __version__ == "0.4.2"
    assert ntgcalls.__version__ == "3.0.7"
    assert pytgcalls.__version__ == "3.0.1"
    assert telethon.__version__ == "1.46.0"
    assert edge_tts.__version__ == "7.4.2"

    binding = ntgcalls.NTgCalls()
    protocol = binding.get_protocol()
    assert protocol.min_layer >= 92
    assert protocol.max_layer >= protocol.min_layer
    assert len(protocol.library_versions) > 0


async def test_raw_file_stream_params_bypass_ffmpeg(tmp_path: Path) -> None:
    """Verify `Stream(MediaSource.FILE)` builds `MediaDescription` without OS `ffmpeg` (#55)."""
    pcm_file = tmp_path / "reminder.pcm"
    pcm_file.write_bytes(b"\x00\x00" * DEFAULT_SAMPLE_RATE)  # 1s of 48kHz mono s16le

    raw_stream = Stream(
        microphone=AudioStream(
            ntgcalls.MediaSource.FILE,
            str(pcm_file),
            AudioParameters(bitrate=DEFAULT_SAMPLE_RATE, channels=DEFAULT_CHANNELS),
        ),
    )
    media_desc = await StreamParams.get_stream_params(raw_stream)
    config = CallConfig(timeout=35)

    assert config.timeout == 35
    assert media_desc.camera is None
    assert media_desc.microphone is not None
    assert media_desc.microphone.media_source == ntgcalls.MediaSource.FILE
    assert media_desc.microphone.sample_rate == DEFAULT_SAMPLE_RATE
    assert media_desc.microphone.channel_count == DEFAULT_CHANNELS
    assert media_desc.microphone.input == str(pcm_file)


def test_offline_mp3_to_pcm_48k_and_repetition() -> None:
    """Verify offline PyAV MP3->48kHz s16le PCM decoding and 2x pause builder (#55)."""
    mp3_bytes = _encode_synthetic_mp3(duration_seconds=0.5)
    pcm = decode_audio_to_pcm_48k(mp3_bytes)

    assert pcm.sample_rate == DEFAULT_SAMPLE_RATE
    assert pcm.channels == DEFAULT_CHANNELS
    assert len(pcm.data) % SAMPLE_WIDTH_BYTES == 0
    assert 0.45 <= pcm.duration_seconds <= 0.65

    samples = struct.unpack(f"<{len(pcm.data) // 2}h", pcm.data)
    peak = max(abs(sample) for sample in samples)
    assert peak > 1_000, "Decoded PCM signal should be non-silent"

    repeated = build_repeated_pcm(pcm, repeat_count=2, pause_seconds=1.5)
    expected_pause_bytes = int(round(DEFAULT_SAMPLE_RATE * 1.5)) * SAMPLE_WIDTH_BYTES
    assert len(repeated.data) == len(pcm.data) * 2 + expected_pause_bytes

    greeting_pcm = PcmAudio(
        data=b"\x02\x00" * (DEFAULT_SAMPLE_RATE // 4),
        sample_rate=DEFAULT_SAMPLE_RATE,
        channels=DEFAULT_CHANNELS,
    )
    call_pcm = build_call_pcm(
        pcm,
        greeting_pcm=greeting_pcm,
        repeat_count=2,
        greeting_pause_seconds=0.5,
        repeat_pause_seconds=1.5,
    )
    expected_greeting_pause = int(round(DEFAULT_SAMPLE_RATE * 0.5)) * SAMPLE_WIDTH_BYTES
    assert len(call_pcm.data) == (
        len(greeting_pcm.data) + expected_greeting_pause + len(repeated.data)
    )


def test_decode_rejects_empty_input() -> None:
    """Verify fail-closed validation on empty audio buffers (#55)."""
    with pytest.raises(ValueError, match="must not be empty"):
        decode_audio_to_pcm_48k(b"")


@pytest.mark.skipif(
    os.environ.get("TG_CALLER_OFFLINE") == "1",
    reason="Skipping live edge-tts network smoke test in offline mode",
)
@pytest.mark.parametrize(
    ("lang", "text"),
    [
        ("ru", "Напоминание: проверь воду."),
        ("uk", "Нагадування: перевір воду."),
    ],
)
async def test_live_edge_tts_to_pcm_48k(lang: str, text: str) -> None:
    """Smoke test live Russian & Ukrainian edge-tts synthesis -> 48kHz mono PCM (#55)."""
    pcm: PcmAudio = await synthesize_edge_tts_to_pcm(text, lang=lang)
    assert pcm.sample_rate == DEFAULT_SAMPLE_RATE
    assert pcm.channels == DEFAULT_CHANNELS
    assert pcm.duration_seconds >= 1.0
    assert len(pcm.data) % SAMPLE_WIDTH_BYTES == 0

    samples = struct.unpack(f"<{len(pcm.data) // 2}h", pcm.data)
    assert max(abs(sample) for sample in samples) > 500
