"""Configuration loader for the isolated voice reminder caller sidecar (`#56`, `REQ-CALL-001`)."""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from tg_voice_caller.domain.errors import SessionAuthError
from tg_voice_caller.domain.models import ReminderLang
from tg_voice_caller.domain.policy import RateLimitConfig

_PACKAGE_ROOT: Path = Path(__file__).resolve().parents[2]
DEFAULT_STATE_DIR: Path = _PACKAGE_ROOT / ".state"
DEFAULT_DB_PATH: Path = DEFAULT_STATE_DIR / "reminders.db"
DEFAULT_SESSION_PATH: Path = DEFAULT_STATE_DIR / "voice_caller.session"
DEFAULT_ENV_PATH: Path = _PACKAGE_ROOT / ".env"


def parse_dotenv(env_path: Path) -> dict[str, str]:
    """Parse a simple `KEY=VALUE` `.env` file without mutating `os.environ`."""
    if not env_path.is_file():
        return {}
    values: dict[str, str] = {}
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, raw_val = line.split("=", 1)
        key = key.strip()
        val = raw_val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        if key:
            values[key] = val
    return values


def _get_int(env: Mapping[str, str], keys: tuple[str, ...], default: int) -> int:
    for key in keys:
        raw = env.get(key, "").strip()
        if raw:
            try:
                return int(raw)
            except ValueError as exc:
                raise ValueError(
                    f"Environment variable {key} must be an integer, got {raw!r}"
                ) from exc
    return default


def _get_float(env: Mapping[str, str], keys: tuple[str, ...], default: float) -> float:
    for key in keys:
        raw = env.get(key, "").strip()
        if raw:
            try:
                return float(raw)
            except ValueError as exc:
                raise ValueError(
                    f"Environment variable {key} must be a number, got {raw!r}"
                ) from exc
    return default


def _get_str(env: Mapping[str, str], keys: tuple[str, ...], default: str = "") -> str:
    for key in keys:
        raw = env.get(key, "").strip()
        if raw:
            return raw
    return default


def _resolve_path(raw: str) -> Path:
    path = Path(raw).expanduser()
    if not path.is_absolute():
        path = (_PACKAGE_ROOT / path).resolve()
    return path


@dataclass(frozen=True)
class VoiceCallerConfig:
    """Validated runtime configuration for `tg-remind` and the scheduler."""

    db_path: Path
    rate_limit: RateLimitConfig
    default_lang: ReminderLang = ReminderLang.UK
    timezone_name: str = "UTC"
    fallback_bot_token: str | None = None
    telegram_api_base_url: str = "https://api.telegram.org"
    tg_api_id: int | None = None
    tg_api_hash: str | None = None
    session_path: Path = DEFAULT_SESSION_PATH
    poll_interval_seconds: float = 2.0
    presynth_lead_seconds: int = 25
    stale_firing_seconds: int = 300
    voice_uk: str | None = None
    voice_ru: str | None = None
    greeting_uk: str | None = None
    greeting_ru: str | None = None
    body_prefix_uk: str | None = None
    body_prefix_ru: str | None = None

    def voice_overrides(self) -> dict[str, str]:
        """Return configured Edge Neural voice overrides keyed by language tag."""
        overrides: dict[str, str] = {}
        if self.voice_uk:
            overrides[ReminderLang.UK.value] = self.voice_uk
        if self.voice_ru:
            overrides[ReminderLang.RU.value] = self.voice_ru
        return overrides

    def greeting_overrides(self) -> dict[str, str]:
        """Return configured one-time call greetings keyed by language tag."""
        overrides: dict[str, str] = {}
        if self.greeting_uk:
            overrides[ReminderLang.UK.value] = self.greeting_uk
        if self.greeting_ru:
            overrides[ReminderLang.RU.value] = self.greeting_ru
        return overrides

    def body_prefix_overrides(self) -> dict[str, str]:
        """Return configured reminder lead-in prefixes keyed by language tag."""
        overrides: dict[str, str] = {}
        if self.body_prefix_uk:
            overrides[ReminderLang.UK.value] = self.body_prefix_uk
        if self.body_prefix_ru:
            overrides[ReminderLang.RU.value] = self.body_prefix_ru
        return overrides

    def require_mtproto_credentials(self) -> tuple[int, str]:
        """Return validated `(tg_api_id, tg_api_hash)` or raise `SessionAuthError`."""
        if self.tg_api_id is None or self.tg_api_id <= 0 or not self.tg_api_hash:
            raise SessionAuthError(
                "TG_API_ID and TG_API_HASH must be configured in services/voice-caller/.env "
                "(obtained from https://my.telegram.org for the dedicated secondary eSIM account)."
            )
        return self.tg_api_id, self.tg_api_hash

    @classmethod
    def from_env(
        cls,
        *,
        environ: Mapping[str, str] | None = None,
        env_file: Path | None = DEFAULT_ENV_PATH,
        db_path_override: Path | str | None = None,
        target_user_id_override: int | None = None,
        session_path_override: Path | str | None = None,
    ) -> VoiceCallerConfig:
        """Load config from `.env` (lowest precedence), environment, and explicit CLI overrides."""
        merged: dict[str, str] = {}
        if env_file is not None:
            merged.update(parse_dotenv(env_file))
        merged.update(os.environ if environ is None else environ)

        target_user_id = (
            target_user_id_override
            if target_user_id_override is not None
            else _get_int(merged, ("TARGET_USER_ID", "TG_CALLER_TARGET_USER_ID"), 0)
        )
        if target_user_id <= 0:
            raise ValueError(
                "TARGET_USER_ID (or --target-user-id) must be configured as a positive "
                "Telegram user ID per REQ-CALL-002 single-target whitelist."
            )

        raw_db_path = (
            str(db_path_override)
            if db_path_override is not None
            else _get_str(merged, ("TG_CALLER_DB_PATH",), str(DEFAULT_DB_PATH))
        )
        db_path = _resolve_path(raw_db_path)

        raw_session_path = (
            str(session_path_override)
            if session_path_override is not None
            else _get_str(merged, ("TG_CALLER_SESSION_PATH",), str(DEFAULT_SESSION_PATH))
        )
        session_path = _resolve_path(raw_session_path)

        rate_limit = RateLimitConfig(
            target_user_id=target_user_id,
            cooldown_seconds=_get_int(merged, ("TG_CALLER_COOLDOWN_SECONDS",), 120),
            daily_cap=_get_int(merged, ("TG_CALLER_DAILY_CAP",), 30),
            max_retries=_get_int(merged, ("TG_CALLER_MAX_RETRIES",), 1),
            retry_delay_seconds=_get_int(merged, ("TG_CALLER_RETRY_DELAY_SECONDS",), 120),
            flood_wait_buffer_seconds=_get_int(
                merged,
                ("TG_CALLER_FLOOD_WAIT_BUFFER_SECONDS",),
                15,
            ),
            ring_timeout_seconds=_get_int(merged, ("TG_CALLER_RING_TIMEOUT_SECONDS",), 35),
        )

        default_lang = ReminderLang.parse(_get_str(merged, ("TG_CALLER_DEFAULT_LANG",), "uk"))
        timezone_name = _get_str(merged, ("TG_CALLER_TIMEZONE", "TZ"), "UTC")
        fallback_bot_token = (
            _get_str(merged, ("FALLBACK_BOT_TOKEN", "TELEGRAM_BOT_TOKEN")) or None
        )
        api_base_url = _get_str(
            merged,
            ("TG_CALLER_TELEGRAM_API_BASE_URL", "TELEGRAM_API_BASE_URL"),
            "https://api.telegram.org",
        )
        raw_api_id = _get_int(merged, ("TG_API_ID",), 0)
        tg_api_id = raw_api_id if raw_api_id > 0 else None
        tg_api_hash = _get_str(merged, ("TG_API_HASH",)) or None

        poll_interval_seconds = _get_float(
            merged,
            ("TG_CALLER_POLL_INTERVAL_SECONDS",),
            2.0,
        )
        if poll_interval_seconds <= 0:
            raise ValueError("TG_CALLER_POLL_INTERVAL_SECONDS must be > 0")

        presynth_lead_seconds = _get_int(
            merged,
            ("TG_CALLER_PRESYNTH_LEAD_SECONDS",),
            25,
        )
        if presynth_lead_seconds < 0:
            raise ValueError("TG_CALLER_PRESYNTH_LEAD_SECONDS must be >= 0")

        stale_firing_seconds = _get_int(
            merged,
            ("TG_CALLER_STALE_FIRING_SECONDS",),
            300,
        )
        if stale_firing_seconds <= 0:
            raise ValueError("TG_CALLER_STALE_FIRING_SECONDS must be > 0")

        voice_uk = _get_str(merged, ("TG_CALLER_VOICE_UK",)) or None
        voice_ru = _get_str(merged, ("TG_CALLER_VOICE_RU",)) or None
        greeting_uk = _get_str(merged, ("TG_CALLER_GREETING_UK",)) or None
        greeting_ru = _get_str(merged, ("TG_CALLER_GREETING_RU",)) or None
        body_prefix_uk = _get_str(merged, ("TG_CALLER_PREFIX_UK",)) or None
        body_prefix_ru = _get_str(merged, ("TG_CALLER_PREFIX_RU",)) or None

        return cls(
            db_path=db_path,
            rate_limit=rate_limit,
            default_lang=default_lang,
            timezone_name=timezone_name,
            fallback_bot_token=fallback_bot_token,
            telegram_api_base_url=api_base_url,
            tg_api_id=tg_api_id,
            tg_api_hash=tg_api_hash,
            session_path=session_path,
            poll_interval_seconds=poll_interval_seconds,
            presynth_lead_seconds=presynth_lead_seconds,
            stale_firing_seconds=stale_firing_seconds,
            voice_uk=voice_uk,
            voice_ru=voice_ru,
            greeting_uk=greeting_uk,
            greeting_ru=greeting_ru,
            body_prefix_uk=body_prefix_uk,
            body_prefix_ru=body_prefix_ru,
        )
