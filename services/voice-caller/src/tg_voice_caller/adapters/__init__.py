"""Infrastructure adapters implementing the hexagonal ports (`#56`, `#58`, `REQ-CALL-001..003`)."""

from tg_voice_caller.adapters.dry_run_transport import DryRunCallTransport
from tg_voice_caller.adapters.edge_tts import EdgeTtsAdapter
from tg_voice_caller.adapters.sqlite_store import SqliteReminderStore
from tg_voice_caller.adapters.telegram_fallback import (
    NoOpFallbackAdapter,
    TelegramBotFallbackAdapter,
)
from tg_voice_caller.adapters.telegram_p2p_call import (
    AuthSessionInfo,
    P2PCallBackend,
    PlaybackEndReason,
    PyTgCallsBackend,
    SessionStatus,
    TelegramP2PCallAdapter,
    authenticate_mtproto_session,
    enforce_session_permissions,
    inspect_session_file,
)

__all__ = [
    "AuthSessionInfo",
    "DryRunCallTransport",
    "EdgeTtsAdapter",
    "NoOpFallbackAdapter",
    "P2PCallBackend",
    "PlaybackEndReason",
    "PyTgCallsBackend",
    "SessionStatus",
    "SqliteReminderStore",
    "TelegramBotFallbackAdapter",
    "TelegramP2PCallAdapter",
    "authenticate_mtproto_session",
    "enforce_session_permissions",
    "inspect_session_file",
]
