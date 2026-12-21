"""Telegram Bot API fallback notifier (`#56`, `REQ-CALL-002`)."""

from __future__ import annotations

import asyncio
import html
import json
import urllib.error
import urllib.request
from collections.abc import Callable
from typing import Any

from tg_voice_caller.domain.models import FallbackResult, Reminder, ReminderLang

JsonPostFn = Callable[[str, dict[str, Any], float], dict[str, Any]]


def _default_json_post(url: str, payload: dict[str, Any], timeout: float) -> dict[str, Any]:
    """Perform a JSON POST to Telegram Bot API without leaking bot tokens on failure."""
    body = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        url=url,
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8")
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise RuntimeError("Telegram Bot API returned non-object JSON")
            return parsed
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")[:300]
        raise RuntimeError(f"Telegram Bot API HTTP {exc.code}: {err_body}") from None
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Telegram Bot API network error: {exc.reason}") from None


def format_fallback_html(reminder: Reminder, *, reason: str) -> str:
    """Format an escaped Telegram HTML fallback alert message."""
    header = (
        "📞 <b>Голосовое напоминание (текстовый fallback)</b>"
        if reminder.lang == ReminderLang.RU
        else "📞 <b>Голосове нагадування (текстовий fallback)</b>"
    )
    reason_label = "Причина" if reminder.lang == ReminderLang.RU else "Причина"
    safe_text = html.escape(reminder.text)
    safe_reason = html.escape(reason)
    return (
        f"{header}\n\n"
        f"🔔 {safe_text}\n\n"
        f"<i>{reason_label}: {safe_reason}</i>\n"
        f"<code>id={html.escape(reminder.id)}</code>"
    )


class TelegramBotFallbackAdapter:
    """`FallbackNotifier` sending text alerts via Telegram Bot API (`sendMessage`)."""

    def __init__(
        self,
        *,
        bot_token: str,
        api_base_url: str = "https://api.telegram.org",
        timeout_seconds: float = 10.0,
        post_fn: JsonPostFn | None = None,
    ) -> None:
        cleaned_token = bot_token.strip()
        if not cleaned_token:
            raise ValueError("bot_token must not be empty")
        self._bot_token: str = cleaned_token
        self._api_base_url: str = api_base_url.rstrip("/")
        self._timeout_seconds: float = timeout_seconds
        self._post_fn: JsonPostFn = post_fn or _default_json_post

    def __repr__(self) -> str:
        """Redact bot token in logs and tracebacks (`RULE-SEC`)."""
        return (
            f"TelegramBotFallbackAdapter(api_base_url={self._api_base_url!r}, "
            f"bot_token='***REDACTED***')"
        )

    async def send_alert(
        self,
        target_user_id: int,
        reminder: Reminder,
        *,
        reason: str,
    ) -> FallbackResult:
        """Send an HTML text alert to `target_user_id` via Bot API."""
        url = f"{self._api_base_url}/bot{self._bot_token}/sendMessage"
        payload: dict[str, Any] = {
            "chat_id": target_user_id,
            "text": format_fallback_html(reminder, reason=reason),
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        }
        try:
            response = await asyncio.to_thread(
                self._post_fn,
                url,
                payload,
                self._timeout_seconds,
            )
        except Exception as exc:
            return FallbackResult(delivered=False, detail=str(exc))

        if not response.get("ok"):
            description = str(response.get("description") or "Telegram API returned ok=false")
            return FallbackResult(delivered=False, detail=description)

        result_obj = response.get("result")
        message_id: int | None = None
        if isinstance(result_obj, dict) and isinstance(result_obj.get("message_id"), int):
            message_id = result_obj["message_id"]

        return FallbackResult(delivered=True, message_id=message_id, detail="Sent via Bot API.")


class NoOpFallbackAdapter:
    """In-memory fallback adapter used for local CLI `dry-run` when no Bot token is configured."""

    def __init__(self) -> None:
        self.alerts: list[tuple[int, str, str]] = []

    async def send_alert(
        self,
        target_user_id: int,
        reminder: Reminder,
        *,
        reason: str,
    ) -> FallbackResult:
        """Record the fallback alert locally without making network requests."""
        self.alerts.append((target_user_id, reminder.id, reason))
        return FallbackResult(delivered=True, message_id=None, detail="Recorded (dry-run no-op).")
