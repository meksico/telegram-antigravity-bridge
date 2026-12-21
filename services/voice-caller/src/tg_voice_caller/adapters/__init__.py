"""Infrastructure adapters implementing the hexagonal ports (`#56`, `REQ-CALL-001/002`)."""

from tg_voice_caller.adapters.dry_run_transport import DryRunCallTransport
from tg_voice_caller.adapters.edge_tts import EdgeTtsAdapter
from tg_voice_caller.adapters.sqlite_store import SqliteReminderStore
from tg_voice_caller.adapters.telegram_fallback import (
    NoOpFallbackAdapter,
    TelegramBotFallbackAdapter,
)

__all__ = [
    "DryRunCallTransport",
    "EdgeTtsAdapter",
    "NoOpFallbackAdapter",
    "SqliteReminderStore",
    "TelegramBotFallbackAdapter",
]
