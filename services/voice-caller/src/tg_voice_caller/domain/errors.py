"""Domain exception hierarchy for the voice reminder caller (`#56`, `REQ-CALL-002`)."""

from __future__ import annotations


class VoiceCallerError(Exception):
    """Base exception for all voice reminder caller domain and adapter errors."""


class ReminderValidationError(VoiceCallerError):
    """Raised when reminder text, language, or schedule parameters are invalid."""


class ReminderNotFoundError(VoiceCallerError):
    """Raised when a requested reminder identifier does not exist."""


class TargetNotWhitelistedError(VoiceCallerError):
    """Raised when an operation targets a Telegram user other than `TARGET_USER_ID`."""


class CallTransportError(VoiceCallerError):
    """Raised when placing or streaming an outbound voice call fails."""


class PrivacyRestrictedError(CallTransportError):
    """Raised when Telegram rejects a P2P call due to `USER_PRIVACY_RESTRICTED` (`#58`)."""


class SessionAuthError(CallTransportError):
    """Raised when MTProto API credentials or persisted `.session` auth are missing/invalid."""


class FloodWaitError(CallTransportError):
    """Raised when Telegram enforces a temporary `FloodWait` cooldown in seconds."""

    def __init__(self, seconds: int, message: str | None = None) -> None:
        if seconds < 0:
            raise ValueError("FloodWait seconds must be >= 0")
        self.seconds: int = seconds
        super().__init__(message or f"Telegram FloodWait enforced for {seconds}s")
