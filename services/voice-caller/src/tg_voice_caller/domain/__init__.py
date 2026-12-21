"""Domain models, exceptions, and anti-spam rate-limit policy (`#56`, `REQ-CALL-001/002`)."""

from tg_voice_caller.domain.errors import (
    CallTransportError,
    FloodWaitError,
    PrivacyRestrictedError,
    ReminderNotFoundError,
    ReminderValidationError,
    SessionAuthError,
    TargetNotWhitelistedError,
    VoiceCallerError,
)
from tg_voice_caller.domain.models import (
    CallOutcome,
    CallResult,
    DispatchAction,
    DispatchResult,
    FallbackResult,
    Reminder,
    ReminderLang,
    ReminderStatus,
    SynthesizedAudio,
)
from tg_voice_caller.domain.policy import (
    PolicyAction,
    PolicyDecision,
    RateLimitConfig,
    RateLimitPolicy,
    coalesce_reminder_texts,
)

__all__ = [
    "CallOutcome",
    "CallResult",
    "CallTransportError",
    "DispatchAction",
    "DispatchResult",
    "FallbackResult",
    "FloodWaitError",
    "PolicyAction",
    "PolicyDecision",
    "PrivacyRestrictedError",
    "RateLimitConfig",
    "RateLimitPolicy",
    "Reminder",
    "ReminderLang",
    "ReminderNotFoundError",
    "ReminderStatus",
    "ReminderValidationError",
    "SessionAuthError",
    "SynthesizedAudio",
    "TargetNotWhitelistedError",
    "VoiceCallerError",
    "coalesce_reminder_texts",
]
