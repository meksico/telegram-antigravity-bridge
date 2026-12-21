"""Live Telegram MTProto + `ntgcalls`/`py-tgcalls` 1-on-1 P2P VoIP adapter (`#58`, `REQ-CALL-003`).

Uses a single persisted `0o600` MTProto `.session` file for a dedicated warmed-up secondary eSIM
account and feeds pre-decoded 48kHz mono s16le PCM via `Stream(MediaSource.FILE)` so zero OS
`ffmpeg`/`ffprobe` binaries are needed.
"""

from __future__ import annotations

import asyncio
import getpass
import logging
import os
import stat
import time
from collections.abc import Callable
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

import ntgcalls
from pytgcalls import PyTgCalls
from pytgcalls.exceptions import (
    CallBusy,
    CallDeclined,
    CallDiscarded,
    NotInCallError,
    TimedOutAnswer,
)
from pytgcalls.types import CallConfig, ChatUpdate, StreamEnded, Update
from pytgcalls.types.raw import AudioParameters, AudioStream, Stream
from telethon import TelegramClient
from telethon.errors import (
    FloodWaitError as TelethonFloodWaitError,
)
from telethon.errors import (
    SessionPasswordNeededError,
    UserPrivacyRestrictedError,
)

from tg_voice_caller.domain.errors import (
    CallTransportError,
    FloodWaitError,
    PrivacyRestrictedError,
    SessionAuthError,
    TargetNotWhitelistedError,
)
from tg_voice_caller.domain.models import CallOutcome, CallResult, SynthesizedAudio

logger = logging.getLogger(__name__)


class PlaybackEndReason(StrEnum):
    """Reason why active P2P call audio playback concluded."""

    STREAM_ENDED = "stream_ended"
    REMOTE_HANGUP = "remote_hangup"
    SAFETY_TIMEOUT = "safety_timeout"


@dataclass(frozen=True)
class SessionStatus:
    """Read-only inspection report for a persisted MTProto `.session` file."""

    session_path: Path
    exists: bool
    size_bytes: int
    mode_octal: str | None
    secure_permissions: bool


@dataclass(frozen=True)
class AuthSessionInfo:
    """Sanitized result of interactive `tg-remind auth` session login (no secrets)."""

    session_path: Path
    user_id: int
    username: str | None
    phone_masked: str
    target_user_id: int
    target_resolvable: bool
    mode_octal: str | None


def normalize_session_file(session_path: Path | str) -> Path:
    """Return the canonical `.session` file path for Telethon SQLite sessions."""
    path = Path(session_path).expanduser()
    if path.suffix == ".session":
        return path
    return Path(f"{path}.session")


def telethon_session_base(session_file: Path) -> str:
    """Return the path stem passed to `TelegramClient` so it writes `session_file`."""
    raw = str(session_file)
    return raw[:-8] if raw.endswith(".session") else raw


def enforce_session_permissions(session_file: Path) -> None:
    """Enforce `0o700` on parent state dir and `0o600` on the `.session` file and sidecars."""
    parent = session_file.parent
    parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(parent, 0o700)
    except OSError:
        pass
    for suffix in ("", "-journal", "-wal", "-shm"):
        candidate = Path(f"{session_file}{suffix}")
        if candidate.exists():
            try:
                os.chmod(candidate, 0o600)
            except OSError:
                pass


def inspect_session_file(session_path: Path | str) -> SessionStatus:
    """Inspect whether the persisted MTProto `.session` exists and has `0o600` permissions."""
    session_file = normalize_session_file(session_path)
    if not session_file.is_file():
        return SessionStatus(
            session_path=session_file,
            exists=False,
            size_bytes=0,
            mode_octal=None,
            secure_permissions=False,
        )
    st = session_file.stat()
    mode_bits = stat.S_IMODE(st.st_mode)
    return SessionStatus(
        session_path=session_file,
        exists=True,
        size_bytes=st.st_size,
        mode_octal=f"{mode_bits:04o}",
        secure_permissions=(mode_bits & 0o077) == 0,
    )


def mask_phone(phone: str | None) -> str:
    """Redact middle digits of a phone number for safe logging."""
    if not phone:
        return "unknown"
    digits = phone.strip()
    if len(digits) <= 4:
        return "****"
    prefix = digits[:4] if digits.startswith("+") else digits[:2]
    return f"{prefix}{'*' * max(2, len(digits) - len(prefix) - 2)}{digits[-2:]}"


def build_raw_pcm_stream(audio: SynthesizedAudio) -> Stream:
    """Build a zero-FFmpeg `pytgcalls.types.raw.Stream(MediaSource.FILE)` from PCM audio."""
    return Stream(
        microphone=AudioStream(
            ntgcalls.MediaSource.FILE,
            str(audio.path),
            AudioParameters(
                bitrate=audio.sample_rate,
                channels=audio.channels,
            ),
        ),
    )


@runtime_checkable
class P2PCallBackend(Protocol):
    """Low-level injectable backend wrapping MTProto + `PyTgCalls` for unit testability."""

    @property
    def is_started(self) -> bool:
        """Return True when the MTProto client and PyTgCalls runtime are connected."""
        ...

    async def start(self, *, target_user_id: int) -> None:
        """Connect the persisted MTProto session and start PyTgCalls."""
        ...

    async def stop(self) -> None:
        """Disconnect cleanly without leaving orphan tasks or open sockets."""
        ...

    async def play(
        self,
        target_user_id: int,
        audio: SynthesizedAudio,
        *,
        ring_timeout_seconds: int,
    ) -> None:
        """Initiate a 1-on-1 P2P call and start streaming `audio` on pickup."""
        ...

    async def wait_playback_done(
        self,
        target_user_id: int,
        *,
        timeout_seconds: float,
    ) -> PlaybackEndReason:
        """Await `StreamEnded` or remote hangup up to `timeout_seconds`."""
        ...

    async def leave_call(self, target_user_id: int) -> None:
        """Hang up and clean up native call resources (idempotent)."""
        ...


class PyTgCallsBackend:
    """Production `P2PCallBackend` backed by `telethon.TelegramClient` + `pytgcalls.PyTgCalls`."""

    def __init__(
        self,
        *,
        session_path: Path | str,
        api_id: int,
        api_hash: str,
    ) -> None:
        self._session_file: Path = normalize_session_file(session_path)
        self._api_id: int = api_id
        self._api_hash: str = api_hash
        self._client: TelegramClient | None = None
        self._calls: PyTgCalls | None = None
        self._started: bool = False
        self._active_events: dict[int, tuple[asyncio.Event, list[PlaybackEndReason]]] = {}

    @property
    def is_started(self) -> bool:
        """Return True if Telethon and PyTgCalls are currently started."""
        return self._started

    async def _on_update(self, _client: PyTgCalls, update: Update) -> None:
        chat_id = getattr(update, "chat_id", None)
        if not isinstance(chat_id, int) or chat_id not in self._active_events:
            return
        event, reasons = self._active_events[chat_id]
        if isinstance(update, StreamEnded) and update.stream_type == StreamEnded.Type.AUDIO:
            reasons.append(PlaybackEndReason.STREAM_ENDED)
            event.set()
            return
        if isinstance(update, ChatUpdate) and (
            update.status
            & (ChatUpdate.Status.DISCARDED_CALL | ChatUpdate.Status.BUSY_CALL)
        ):
            reasons.append(PlaybackEndReason.REMOTE_HANGUP)
            event.set()

    async def start(self, *, target_user_id: int) -> None:
        """Connect the existing `.session` file (fail-closed if missing/unauthorized)."""
        if self._started:
            return
        if not self._session_file.is_file():
            raise SessionAuthError(
                f"MTProto session not found at {self._session_file}. "
                "Run `tg-remind auth` once with the warmed-up secondary eSIM account first."
            )
        enforce_session_permissions(self._session_file)
        client = TelegramClient(
            telethon_session_base(self._session_file),
            self._api_id,
            self._api_hash,
        )
        await client.connect()
        try:
            if not await client.is_user_authorized():
                raise SessionAuthError(
                    f"MTProto session at {self._session_file} is not authorized. "
                    "Re-run `tg-remind auth` to sign in."
                )
            # Warm Telethon's entity cache once so positive `target_user_id` resolves cleanly.
            try:
                await client.get_input_entity(target_user_id)
            except Exception:
                await client.get_dialogs(limit=100)

            calls = PyTgCalls(client)
            calls.on_update()(self._on_update)
            await calls.start()
        except Exception:
            await client.disconnect()
            raise

        self._client = client
        self._calls = calls
        self._started = True
        enforce_session_permissions(self._session_file)

    async def stop(self) -> None:
        """Disconnect Telethon cleanly and enforce `.session` file permissions."""
        client = self._client
        self._calls = None
        self._client = None
        self._started = False
        self._active_events.clear()
        if client is not None:
            await client.disconnect()
        if self._session_file.exists():
            enforce_session_permissions(self._session_file)

    async def play(
        self,
        target_user_id: int,
        audio: SynthesizedAudio,
        *,
        ring_timeout_seconds: int,
    ) -> None:
        """Start an outgoing 1-on-1 P2P call and stream raw PCM via `MediaSource.FILE`."""
        if not self._started or self._calls is None:
            raise SessionAuthError("PyTgCallsBackend is not started")

        event = asyncio.Event()
        self._active_events[target_user_id] = (event, [])
        raw_stream = build_raw_pcm_stream(audio)
        config = CallConfig(timeout=ring_timeout_seconds)
        try:
            await self._calls.play(target_user_id, raw_stream, config=config)
        except Exception:
            self._active_events.pop(target_user_id, None)
            raise

    async def wait_playback_done(
        self,
        target_user_id: int,
        *,
        timeout_seconds: float,
    ) -> PlaybackEndReason:
        """Wait until `StreamEnded` / remote hangup fires or `timeout_seconds` elapses."""
        entry = self._active_events.get(target_user_id)
        if entry is None:
            return PlaybackEndReason.STREAM_ENDED
        event, reasons = entry
        try:
            await asyncio.wait_for(event.wait(), timeout=timeout_seconds)
            return reasons[0] if reasons else PlaybackEndReason.STREAM_ENDED
        except TimeoutError:
            return PlaybackEndReason.SAFETY_TIMEOUT
        finally:
            self._active_events.pop(target_user_id, None)

    async def leave_call(self, target_user_id: int) -> None:
        """Leave the active P2P call cleanly, ignoring `NotInCallError`."""
        self._active_events.pop(target_user_id, None)
        if self._calls is None:
            return
        try:
            await self._calls.leave_call(target_user_id)
        except NotInCallError:
            return


class TelegramP2PCallAdapter:
    """`CallTransport` adapter placing 1-on-1 Telegram P2P VoIP calls (`REQ-CALL-003`).

    Enforces defense-in-depth single-target whitelisting (`TARGET_USER_ID`), clean hangup on
    completion or timeout, and strict exception mapping for `FloodWaitError` and
    `USER_PRIVACY_RESTRICTED`.
    """

    def __init__(
        self,
        *,
        allowed_target_user_id: int,
        session_path: Path | str | None = None,
        api_id: int | None = None,
        api_hash: str | None = None,
        backend: P2PCallBackend | None = None,
        playback_grace_seconds: float = 12.0,
        min_playback_timeout_seconds: float = 10.0,
    ) -> None:
        if allowed_target_user_id <= 0:
            raise ValueError("allowed_target_user_id must be a positive integer")
        if backend is None:
            if session_path is None or api_id is None or api_id <= 0 or not api_hash:
                raise SessionAuthError(
                    "TelegramP2PCallAdapter requires session_path, TG_API_ID, and TG_API_HASH "
                    "(or an injected backend)."
                )
            backend = PyTgCallsBackend(
                session_path=session_path,
                api_id=api_id,
                api_hash=api_hash,
            )

        self._allowed_target_user_id: int = allowed_target_user_id
        self._backend: P2PCallBackend = backend
        self._playback_grace_seconds: float = playback_grace_seconds
        self._min_playback_timeout_seconds: float = min_playback_timeout_seconds
        self._call_lock: asyncio.Lock = asyncio.Lock()

    async def start(self) -> None:
        """Connect the underlying single persisted MTProto session."""
        await self._backend.start(target_user_id=self._allowed_target_user_id)

    async def stop(self) -> None:
        """Disconnect the underlying MTProto session cleanly."""
        await self._backend.stop()

    async def __aenter__(self) -> TelegramP2PCallAdapter:
        await self.start()
        return self

    async def __aexit__(self, *_exc: object) -> None:
        await self.stop()

    async def place_call(
        self,
        target_user_id: int,
        audio: SynthesizedAudio,
        *,
        ring_timeout_seconds: int = 35,
    ) -> CallResult:
        """Place a 1-on-1 P2P call strictly to `allowed_target_user_id` and stream `audio`."""
        # Defense-in-depth whitelist check inside transport layer (REQ-CALL-002 / REQ-CALL-003).
        if target_user_id != self._allowed_target_user_id:
            raise TargetNotWhitelistedError(
                f"Blocked P2P call to user {target_user_id}: only whitelisted "
                f"TARGET_USER_ID ({self._allowed_target_user_id}) may be called."
            )

        if not audio.path.is_file():
            raise CallTransportError(f"Synthesized audio file does not exist: {audio.path}")

        async with self._call_lock:
            if not self._backend.is_started:
                await self._backend.start(target_user_id=target_user_id)

            started_monotonic = time.monotonic()
            connected = False
            try:
                await self._backend.play(
                    target_user_id,
                    audio,
                    ring_timeout_seconds=ring_timeout_seconds,
                )
                connected = True
            except TimedOutAnswer:
                return CallResult(
                    outcome=CallOutcome.TIMED_OUT,
                    duration_seconds=round(time.monotonic() - started_monotonic, 2),
                    detail=f"No answer within {ring_timeout_seconds}s ring timeout.",
                )
            except CallDeclined:
                return CallResult(
                    outcome=CallOutcome.DECLINED,
                    duration_seconds=round(time.monotonic() - started_monotonic, 2),
                    detail="Call declined by recipient.",
                )
            except CallBusy:
                return CallResult(
                    outcome=CallOutcome.BUSY,
                    duration_seconds=round(time.monotonic() - started_monotonic, 2),
                    detail="Recipient line busy.",
                )
            except CallDiscarded:
                return CallResult(
                    outcome=CallOutcome.NO_ANSWER,
                    duration_seconds=round(time.monotonic() - started_monotonic, 2),
                    detail="Call discarded before playback started.",
                )
            except FloodWaitError:
                raise
            except TelethonFloodWaitError as exc:
                wait_seconds = max(0, int(getattr(exc, "seconds", 60)))
                raise FloodWaitError(
                    wait_seconds,
                    f"Telegram FloodWaitError on P2P call ({wait_seconds}s).",
                ) from exc
            except UserPrivacyRestrictedError as exc:
                raise PrivacyRestrictedError(
                    "Telegram USER_PRIVACY_RESTRICTED: allow voice calls from the secondary "
                    "assistant account (mutual contact + Telegram Calls privacy setting)."
                ) from exc
            except (SessionAuthError, CallTransportError):
                raise
            except Exception as exc:
                raise CallTransportError(f"Telegram P2P call failed: {exc}") from exc

            try:
                wait_timeout = max(
                    audio.duration_seconds + self._playback_grace_seconds,
                    self._min_playback_timeout_seconds,
                )
                end_reason = await self._backend.wait_playback_done(
                    target_user_id,
                    timeout_seconds=wait_timeout,
                )
                elapsed = round(time.monotonic() - started_monotonic, 2)
                if end_reason == PlaybackEndReason.REMOTE_HANGUP:
                    detail = "Call answered; recipient hung up during playback."
                elif end_reason == PlaybackEndReason.SAFETY_TIMEOUT:
                    detail = (
                        f"Call answered; playback safety timeout reached ({wait_timeout:.1f}s)."
                    )
                else:
                    detail = (
                        f"Call answered; played {audio.duration_seconds:.1f}s audio "
                        f"({audio.voice}) cleanly."
                    )
                return CallResult(
                    outcome=CallOutcome.ANSWERED,
                    duration_seconds=elapsed,
                    detail=detail,
                )
            finally:
                if connected:
                    try:
                        await self._backend.leave_call(target_user_id)
                    except Exception as hangup_exc:
                        logger.warning(
                            "Error hanging up P2P call for target %s: %s",
                            target_user_id,
                            hangup_exc,
                        )


ClientFactory = Callable[[str, int, str], Any]


async def authenticate_mtproto_session(
    *,
    session_path: Path | str,
    api_id: int,
    api_hash: str,
    target_user_id: int,
    input_fn: Callable[[str], str] = input,
    password_fn: Callable[[str], str] = getpass.getpass,
    client_factory: ClientFactory | None = None,
) -> AuthSessionInfo:
    """Run one-time interactive MTProto login and persist a `0o600` `.session` file (`#58`)."""
    if api_id <= 0 or not api_hash.strip():
        raise SessionAuthError("TG_API_ID and TG_API_HASH must be non-empty.")

    session_file = normalize_session_file(session_path)
    enforce_session_permissions(session_file)
    factory: ClientFactory = client_factory or TelegramClient
    client = factory(telethon_session_base(session_file), api_id, api_hash)

    await client.connect()
    try:
        if not await client.is_user_authorized():
            phone = input_fn("Secondary eSIM phone number (international format, e.g. +380...): ")
            phone = phone.strip()
            if not phone:
                raise SessionAuthError("Phone number must not be empty.")
            sent = await client.send_code_request(phone)
            code = input_fn("Telegram login code: ").strip()
            if not code:
                raise SessionAuthError("Telegram login code must not be empty.")
            phone_code_hash = getattr(sent, "phone_code_hash", None)
            try:
                await client.sign_in(phone=phone, code=code, phone_code_hash=phone_code_hash)
            except SessionPasswordNeededError:
                password = password_fn("Telegram 2FA password: ")
                await client.sign_in(password=password)

        me = await client.get_me()
        if me is None:
            raise SessionAuthError("MTProto login succeeded but get_me() returned None.")

        # Warm dialogs and check whether TARGET_USER_ID is resolvable (mutual contact warmup).
        target_resolvable = False
        try:
            await client.get_input_entity(target_user_id)
            target_resolvable = True
        except Exception:
            try:
                await client.get_dialogs(limit=100)
                await client.get_input_entity(target_user_id)
                target_resolvable = True
            except Exception:
                target_resolvable = False
    except TelethonFloodWaitError as exc:
        wait_seconds = max(0, int(getattr(exc, "seconds", 60)))
        raise FloodWaitError(
            wait_seconds,
            f"Telegram FloodWait during auth ({wait_seconds}s).",
        ) from exc
    finally:
        await client.disconnect()

    enforce_session_permissions(session_file)
    status = inspect_session_file(session_file)
    return AuthSessionInfo(
        session_path=session_file,
        user_id=int(getattr(me, "id", 0)),
        username=getattr(me, "username", None),
        phone_masked=mask_phone(getattr(me, "phone", None)),
        target_user_id=target_user_id,
        target_resolvable=target_resolvable,
        mode_octal=status.mode_octal,
    )
