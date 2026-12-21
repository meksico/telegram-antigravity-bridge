"""TTL-bounded TTS pre-synthesis cache for 15–30s lookahead (`#58`, `REQ-CALL-003`)."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from tg_voice_caller.domain.models import ReminderLang, SynthesizedAudio, ensure_utc
from tg_voice_caller.ports import TtsSynthesizer

CacheKey = tuple[str, ReminderLang, int, float]


@dataclass
class _CachedAudioEntry:
    audio: SynthesizedAudio
    created_at_utc: datetime


class PreSynthesizingTtsCache:
    """`TtsSynthesizer` wrapper serving pre-synthesized ephemeral audio with 0ms dispatch lag."""

    def __init__(
        self,
        inner: TtsSynthesizer,
        *,
        ttl_seconds: int = 120,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        if ttl_seconds <= 0:
            raise ValueError("ttl_seconds must be > 0")
        self._inner: TtsSynthesizer = inner
        self._ttl_seconds: int = ttl_seconds
        self._clock: Callable[[], datetime] = clock or (lambda: datetime.now(UTC))
        self._entries: dict[CacheKey, _CachedAudioEntry] = {}

    def _now(self) -> datetime:
        return ensure_utc(self._clock())

    @property
    def cached_count(self) -> int:
        """Return the number of currently cached pre-synthesized audio entries."""
        return len(self._entries)

    def has_cached(
        self,
        text: str,
        *,
        lang: ReminderLang,
        repeat_count: int = 2,
        pause_seconds: float = 1.5,
    ) -> bool:
        """Return True if a live audio artifact is already cached for the given parameters."""
        key: CacheKey = (text, lang, repeat_count, round(pause_seconds, 3))
        entry = self._entries.get(key)
        return entry is not None and entry.audio.path.is_file()

    async def prewarm(
        self,
        text: str,
        *,
        lang: ReminderLang,
        repeat_count: int = 2,
        pause_seconds: float = 1.5,
        now_utc: datetime | None = None,
    ) -> bool:
        """Pre-synthesize audio into the cache if not already warm. Returns True if synthesized."""
        key: CacheKey = (text, lang, repeat_count, round(pause_seconds, 3))
        existing = self._entries.get(key)
        if existing is not None and existing.audio.path.is_file():
            return False

        audio = await self._inner.synthesize_to_file(
            text,
            lang=lang,
            repeat_count=repeat_count,
            pause_seconds=pause_seconds,
        )
        now = ensure_utc(now_utc) if now_utc is not None else self._now()
        old = self._entries.pop(key, None)
        if old is not None:
            old.audio.cleanup()
        self._entries[key] = _CachedAudioEntry(audio=audio, created_at_utc=now)
        return True

    async def synthesize_to_file(
        self,
        text: str,
        *,
        lang: ReminderLang,
        repeat_count: int = 2,
        pause_seconds: float = 1.5,
    ) -> SynthesizedAudio:
        """Pop and return pre-synthesized audio when cached, else synthesize on demand."""
        key: CacheKey = (text, lang, repeat_count, round(pause_seconds, 3))
        entry = self._entries.pop(key, None)
        if entry is not None and entry.audio.path.is_file():
            return entry.audio
        return await self._inner.synthesize_to_file(
            text,
            lang=lang,
            repeat_count=repeat_count,
            pause_seconds=pause_seconds,
        )

    def evict_expired(self, *, now_utc: datetime | None = None) -> int:
        """Delete expired pre-synthesized audio files from cache and disk."""
        now = ensure_utc(now_utc) if now_utc is not None else self._now()
        cutoff = now - timedelta(seconds=self._ttl_seconds)
        expired_keys = [
            key
            for key, entry in self._entries.items()
            if entry.created_at_utc <= cutoff or not entry.audio.path.is_file()
        ]
        for key in expired_keys:
            entry = self._entries.pop(key)
            entry.audio.cleanup()
        return len(expired_keys)

    def cleanup_all(self) -> int:
        """Delete all remaining cached ephemeral audio files (called on daemon shutdown)."""
        count = len(self._entries)
        for entry in self._entries.values():
            entry.audio.cleanup()
        self._entries.clear()
        return count
