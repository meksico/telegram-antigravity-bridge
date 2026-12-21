"""`tg-remind` CLI entrypoint (`add`, `list`, `cancel`, `dry-run`, `auth`, `test-call`, `daemon`,
`service`) (`#56`, `#58`, `REQ-CALL-001..003`).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import re
import sys
from collections.abc import Sequence
from datetime import UTC, datetime, time, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from tg_voice_caller import __version__
from tg_voice_caller.adapters import (
    DryRunCallTransport,
    EdgeTtsAdapter,
    NoOpFallbackAdapter,
    SqliteReminderStore,
    TelegramBotFallbackAdapter,
    TelegramP2PCallAdapter,
    authenticate_mtproto_session,
    inspect_session_file,
)
from tg_voice_caller.application import DryRunReport, ReminderScheduler
from tg_voice_caller.config import VoiceCallerConfig
from tg_voice_caller.daemon import VoiceCallerDaemon
from tg_voice_caller.domain import (
    CallOutcome,
    RateLimitPolicy,
    Reminder,
    ReminderLang,
    ReminderValidationError,
    VoiceCallerError,
)
from tg_voice_caller.domain.models import ensure_utc
from tg_voice_caller.ports import CallTransport, FallbackNotifier
from tg_voice_caller.systemd import (
    CALLER_SERVICE_NAME,
    generate_systemd_unit,
    inspect_systemd_service,
    install_systemd_service,
    uninstall_systemd_service,
)

_DURATION_TOKEN_RE: re.Pattern[str] = re.compile(r"(\d+)\s*([smhd])", re.IGNORECASE)
_CLOCK_TIME_RE: re.Pattern[str] = re.compile(r"^(\d{1,2}):(\d{2})(?::(\d{2}))?$")

_DRY_RUN_DEFAULT_TEXT: dict[ReminderLang, str] = {
    ReminderLang.UK: "Тестове голосове нагадування.",
    ReminderLang.RU: "Тестовое голосовое напоминание.",
}


def parse_duration_spec(spec: str) -> timedelta:
    """Parse human duration strings such as `5m`, `30s`, `1h30m`, `2m15s`."""
    cleaned = spec.strip()
    if not cleaned:
        raise ReminderValidationError("Duration specification must not be empty")

    pos = 0
    total_seconds = 0
    unit_multipliers = {"s": 1, "m": 60, "h": 3600, "d": 86400}

    for match in _DURATION_TOKEN_RE.finditer(cleaned):
        if match.start() != pos and cleaned[pos : match.start()].strip():
            raise ReminderValidationError(
                f"Invalid duration '{spec}'. Examples: 30s, 5m, 1h30m."
            )
        amount = int(match.group(1))
        unit = match.group(2).lower()
        total_seconds += amount * unit_multipliers[unit]
        pos = match.end()

    if pos == 0 or cleaned[pos:].strip():
        raise ReminderValidationError(
            f"Invalid duration '{spec}'. Examples: 30s, 5m, 1h30m."
        )
    if total_seconds <= 0:
        raise ReminderValidationError("Duration must be greater than 0 seconds")

    return timedelta(seconds=total_seconds)


def _resolve_timezone(tz_name: str) -> ZoneInfo:
    try:
        return ZoneInfo(tz_name)
    except ZoneInfoNotFoundError as exc:
        raise ReminderValidationError(f"Unknown timezone '{tz_name}'") from exc


def parse_at_spec(
    spec: str,
    *,
    now_utc: datetime,
    tz_name: str = "UTC",
) -> datetime:
    """Parse `--at` wall-clock (`HH:MM` / `HH:MM:SS`) or ISO-8601 datetime into UTC."""
    cleaned = spec.strip()
    if not cleaned:
        raise ReminderValidationError("--at time specification must not be empty")

    tz = _resolve_timezone(tz_name)
    now_norm = ensure_utc(now_utc)
    now_local = now_norm.astimezone(tz)

    clock_match = _CLOCK_TIME_RE.match(cleaned)
    if clock_match:
        hour = int(clock_match.group(1))
        minute = int(clock_match.group(2))
        second = int(clock_match.group(3) or 0)
        try:
            wall = time(hour=hour, minute=minute, second=second)
        except ValueError as exc:
            raise ReminderValidationError(f"Invalid wall-clock time '{spec}'") from exc

        candidate = datetime.combine(now_local.date(), wall, tzinfo=tz)
        if candidate <= now_local:
            candidate = candidate + timedelta(days=1)
        return candidate.astimezone(UTC)

    normalized_iso = cleaned[:-1] + "+00:00" if cleaned.endswith("Z") else cleaned
    try:
        parsed = datetime.fromisoformat(normalized_iso)
    except ValueError as exc:
        raise ReminderValidationError(
            f"Invalid --at value '{spec}'. Use HH:MM, HH:MM:SS, or ISO-8601 datetime."
        ) from exc

    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=tz)
    return parsed.astimezone(UTC)


def _reminder_to_dict(reminder: Reminder) -> dict[str, Any]:
    return {
        "id": reminder.id,
        "target_user_id": reminder.target_user_id,
        "fire_at_utc": reminder.fire_at_utc.isoformat(),
        "text": reminder.text,
        "lang": reminder.lang.value,
        "status": reminder.status.value,
        "retry_count": reminder.retry_count,
        "fallback_sent": reminder.fallback_sent,
        "last_error": reminder.last_error,
    }


def _report_to_dict(report: DryRunReport) -> dict[str, Any]:
    return {
        "target_user_id": report.target_user_id,
        "lang": report.lang.value,
        "text": report.text,
        "policy_action": report.policy_action.value,
        "policy_reason": report.policy_reason,
        "tts_synthesized": report.tts_synthesized,
        "voice": report.voice,
        "audio_duration_seconds": round(report.audio_duration_seconds, 3),
        "ephemeral_cleaned_up": report.ephemeral_cleaned_up,
        "call_outcome": report.call_outcome.value if report.call_outcome else None,
        "fallback_sent": report.fallback_sent,
        "detail": report.detail,
    }


def _build_dry_run_transport(outcome_flag: str) -> DryRunCallTransport:
    if outcome_flag == "answered":
        return DryRunCallTransport(simulated_outcome=CallOutcome.ANSWERED)
    if outcome_flag == "no-answer":
        return DryRunCallTransport(simulated_outcome=CallOutcome.NO_ANSWER)
    if outcome_flag == "flood-wait":
        return DryRunCallTransport(flood_wait_seconds=60)
    if outcome_flag == "error":
        return DryRunCallTransport(fail_with_error="Simulated VoIP transport error")
    raise ReminderValidationError(f"Unsupported --simulate-outcome value: {outcome_flag}")


def _build_fallback_notifier(
    config: VoiceCallerConfig,
    *,
    allow_live: bool,
) -> FallbackNotifier:
    if allow_live and config.fallback_bot_token:
        return TelegramBotFallbackAdapter(
            bot_token=config.fallback_bot_token,
            api_base_url=config.telegram_api_base_url,
        )
    return NoOpFallbackAdapter()


def _build_live_p2p_transport(config: VoiceCallerConfig) -> TelegramP2PCallAdapter:
    api_id, api_hash = config.require_mtproto_credentials()
    return TelegramP2PCallAdapter(
        allowed_target_user_id=config.rate_limit.target_user_id,
        session_path=config.session_path,
        api_id=api_id,
        api_hash=api_hash,
    )


def build_parser() -> argparse.ArgumentParser:
    """Build the `tg-remind` CLI argument parser."""
    parser = argparse.ArgumentParser(
        prog="tg-remind",
        description=(
            "Schedule, list, cancel, authenticate, test-call, and run the "
            "Telegram voice reminder caller daemon."
        ),
    )
    parser.add_argument(
        "--version",
        action="version",
        version=f"%(prog)s {__version__}",
    )
    parser.add_argument(
        "--db",
        type=Path,
        default=None,
        help="Override SQLite reminders DB path (default: .state/reminders.db).",
    )
    parser.add_argument(
        "--session",
        type=Path,
        default=None,
        help="Override MTProto .session path (default: .state/voice_caller.session).",
    )
    parser.add_argument(
        "--target-user-id",
        type=int,
        default=None,
        help="Override whitelisted TARGET_USER_ID.",
    )
    parser.add_argument(
        "--env-file",
        type=Path,
        default=None,
        help="Optional .env file path (defaults to services/voice-caller/.env if present).",
    )

    subparsers = parser.add_subparsers(dest="command", required=True)

    add_parser = subparsers.add_parser("add", help="Schedule a new voice reminder.")
    timing = add_parser.add_mutually_exclusive_group(required=True)
    timing.add_argument(
        "--in",
        dest="in_duration",
        type=str,
        help="Relative delay (e.g. 5m, 30s, 1h30m).",
    )
    timing.add_argument(
        "--at",
        dest="at_time",
        type=str,
        help="Absolute time (HH:MM, HH:MM:SS, or ISO-8601 datetime).",
    )
    add_parser.add_argument(
        "--text",
        required=True,
        type=str,
        help="Reminder message spoken aloud on call pickup.",
    )
    add_parser.add_argument(
        "--lang",
        type=str,
        default=None,
        choices=["ru", "uk"],
        help="TTS speech language (ru or uk).",
    )
    add_parser.add_argument(
        "--tz",
        type=str,
        default=None,
        help="IANA timezone for --at HH:MM parsing (e.g. Europe/Kyiv).",
    )
    add_parser.add_argument("--json", action="store_true", help="Emit JSON output.")

    list_parser = subparsers.add_parser("list", help="List scheduled voice reminders.")
    list_parser.add_argument(
        "--all",
        action="store_true",
        dest="include_terminal",
        help="Include completed, failed, and cancelled reminders.",
    )
    list_parser.add_argument("--json", action="store_true", help="Emit JSON output.")

    cancel_parser = subparsers.add_parser("cancel", help="Cancel an active reminder by ID.")
    cancel_parser.add_argument("reminder_id", type=str, help="Reminder ID to cancel.")
    cancel_parser.add_argument("--json", action="store_true", help="Emit JSON output.")

    dry_parser = subparsers.add_parser(
        "dry-run",
        help="Verify policy, EdgeTTS synthesis/cleanup, and fallback without placing a live call.",
    )
    dry_parser.add_argument(
        "--text",
        type=str,
        default=None,
        help="Sample reminder text to validate/synthesize.",
    )
    dry_parser.add_argument(
        "--lang",
        type=str,
        default=None,
        choices=["ru", "uk"],
        help="TTS language (ru or uk).",
    )
    dry_parser.add_argument(
        "--no-tts",
        action="store_true",
        help="Skip live EdgeTTS network synthesis (offline policy check only).",
    )
    dry_parser.add_argument(
        "--simulate-outcome",
        type=str,
        default="answered",
        choices=["answered", "no-answer", "flood-wait", "error"],
        help="Simulated transport outcome during dry-run.",
    )
    dry_parser.add_argument(
        "--send-live-fallback",
        action="store_true",
        help="Use configured FALLBACK_BOT_TOKEN instead of no-op fallback during dry-run.",
    )
    dry_parser.add_argument("--json", action="store_true", help="Emit JSON output.")

    auth_parser = subparsers.add_parser(
        "auth",
        help="Interactive one-time MTProto login creating a chmod 600 .session file.",
    )
    auth_parser.add_argument(
        "--status",
        action="store_true",
        help="Inspect local .session file existence and 0600 permissions without connecting.",
    )
    auth_parser.add_argument("--json", action="store_true", help="Emit JSON output.")

    test_call_parser = subparsers.add_parser(
        "test-call",
        help="Place a live 1-on-1 P2P voice test call to whitelisted TARGET_USER_ID.",
    )
    test_call_parser.add_argument(
        "--text",
        type=str,
        default=None,
        help="Spoken reminder text for the test call.",
    )
    test_call_parser.add_argument(
        "--lang",
        type=str,
        default=None,
        choices=["ru", "uk"],
        help="TTS speech language (ru or uk).",
    )
    test_call_parser.add_argument("--json", action="store_true", help="Emit JSON output.")

    daemon_parser = subparsers.add_parser(
        "daemon",
        help="Run the background reminder polling daemon with TTS pre-synthesis and retry.",
    )
    daemon_parser.add_argument(
        "--poll-interval",
        type=float,
        default=None,
        help="Polling interval in seconds (overrides TG_CALLER_POLL_INTERVAL_SECONDS).",
    )
    daemon_parser.add_argument(
        "--presynth-lead",
        type=int,
        default=None,
        help="TTS pre-synthesis lead seconds (overrides TG_CALLER_PRESYNTH_LEAD_SECONDS).",
    )
    daemon_parser.add_argument(
        "--once",
        action="store_true",
        help="Execute a single poll tick and exit cleanly.",
    )
    daemon_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Use DryRunCallTransport instead of live MTProto P2P calling.",
    )
    daemon_parser.add_argument(
        "--log-level",
        type=str,
        default="INFO",
        choices=["DEBUG", "INFO", "WARNING", "ERROR"],
        help="Daemon log verbosity.",
    )

    service_parser = subparsers.add_parser(
        "service",
        help="Manage the isolated systemd --user service (tgsync-caller.service).",
    )
    service_parser.add_argument(
        "service_action",
        choices=["install", "uninstall", "status", "render"],
        help="Service management action.",
    )
    service_parser.add_argument(
        "--no-enable",
        action="store_true",
        help="Write unit file without calling systemctl --user enable --now.",
    )
    service_parser.add_argument("--json", action="store_true", help="Emit JSON output.")

    return parser


def _format_table(reminders: list[Reminder], *, tz_name: str) -> str:
    if not reminders:
        return "No reminders found."
    tz = _resolve_timezone(tz_name)
    lines = ["ID           | STATUS     | LANG | FIRE AT (LOCAL)          | TEXT"]
    lines.append("-" * 78)
    for item in reminders:
        local_dt = item.fire_at_utc.astimezone(tz).strftime("%Y-%m-%d %H:%M:%S %Z")
        lines.append(
            f"{item.id:<12} | {item.status.value:<10} | {item.lang.value:<4} | "
            f"{local_dt:<24} | {item.text}"
        )
    return "\n".join(lines)


def _execute_service_command(args: argparse.Namespace) -> int:
    action = args.service_action
    if action == "render":
        unit = generate_systemd_unit(env_file=args.env_file)
        if args.json:
            print(json.dumps({"service": CALLER_SERVICE_NAME, "unit": unit}, ensure_ascii=False))
        else:
            print(unit, end="")
        return 0

    if action == "install":
        res = install_systemd_service(
            env_file=args.env_file,
            enable_now=not args.no_enable,
        )
        payload = {
            "service": CALLER_SERVICE_NAME,
            "unit_path": str(res.unit_path),
            "service_root": str(res.service_root),
            "exec_path": str(res.exec_path),
            "systemctl_active": res.systemctl_active,
            "systemctl_error": res.systemctl_error,
        }
        if args.json:
            print(json.dumps(payload, ensure_ascii=False))
        else:
            print(f"Wrote systemd user service: {res.unit_path}")
            if res.systemctl_active:
                print(f"Enabled and started {CALLER_SERVICE_NAME} via systemctl --user")
            elif args.no_enable:
                print("Skipped systemctl --user enable (--no-enable).")
            else:
                print(
                    f"Unit written, but systemctl failed: {res.systemctl_error}\n"
                    f"Try: systemctl --user daemon-reload && "
                    f"systemctl --user enable --now {CALLER_SERVICE_NAME}"
                )
        return 0

    if action == "uninstall":
        res = uninstall_systemd_service()
        if args.json:
            print(
                json.dumps(
                    {
                        "service": CALLER_SERVICE_NAME,
                        "unit_path": str(res.unit_path),
                        "removed": res.removed,
                    },
                    ensure_ascii=False,
                )
            )
        elif res.removed:
            print(f"Stopped and removed {CALLER_SERVICE_NAME} ({res.unit_path})")
        else:
            print(f"{CALLER_SERVICE_NAME} was not installed ({res.unit_path})")
        return 0

    status = inspect_systemd_service()
    if args.json:
        print(
            json.dumps(
                {
                    "service": CALLER_SERVICE_NAME,
                    "installed": status.installed,
                    "active": status.active,
                    "state": status.state,
                    "unit_path": str(status.unit_path),
                },
                ensure_ascii=False,
            )
        )
    else:
        print(
            f"{CALLER_SERVICE_NAME}: installed={status.installed} "
            f"active={status.active} state={status.state} unit={status.unit_path}"
        )
    return 0


def _execute_auth_command(args: argparse.Namespace, config: VoiceCallerConfig) -> int:
    if args.status:
        status = inspect_session_file(config.session_path)
        payload = {
            "session_path": str(status.session_path),
            "exists": status.exists,
            "size_bytes": status.size_bytes,
            "mode_octal": status.mode_octal,
            "secure_permissions": status.secure_permissions,
            "mtproto_configured": bool(config.tg_api_id and config.tg_api_hash),
            "target_user_id": config.rate_limit.target_user_id,
        }
        if args.json:
            print(json.dumps(payload, ensure_ascii=False))
        else:
            print(
                f"Session: {status.session_path} exists={status.exists} "
                f"mode={status.mode_octal or 'n/a'} secure={status.secure_permissions} "
                f"mtproto_configured={payload['mtproto_configured']} "
                f"target={config.rate_limit.target_user_id}"
            )
        return 0 if status.exists and status.secure_permissions else 1

    api_id, api_hash = config.require_mtproto_credentials()
    info = asyncio.run(
        authenticate_mtproto_session(
            session_path=config.session_path,
            api_id=api_id,
            api_hash=api_hash,
            target_user_id=config.rate_limit.target_user_id,
        )
    )
    payload = {
        "session_path": str(info.session_path),
        "user_id": info.user_id,
        "username": info.username,
        "phone_masked": info.phone_masked,
        "target_user_id": info.target_user_id,
        "target_resolvable": info.target_resolvable,
        "mode_octal": info.mode_octal,
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False))
    else:
        print(
            f"Authenticated MTProto session at {info.session_path} (mode {info.mode_octal}): "
            f"account_id={info.user_id} phone={info.phone_masked} "
            f"target_resolvable={info.target_resolvable}"
        )
        if not info.target_resolvable:
            print(
                f"Warning: TARGET_USER_ID ({info.target_user_id}) was not found in recent "
                "dialogs. Ensure both accounts are mutual contacts and exchanged messages."
            )
    return 0


def _execute_command(args: argparse.Namespace, *, now_utc: datetime | None = None) -> int:
    if args.command == "service":
        return _execute_service_command(args)

    now = ensure_utc(now_utc) if now_utc is not None else datetime.now(UTC)
    env_kwargs: dict[str, Any] = {
        "db_path_override": args.db,
        "target_user_id_override": args.target_user_id,
        "session_path_override": args.session,
    }
    if args.env_file is not None:
        env_kwargs["env_file"] = args.env_file

    config = VoiceCallerConfig.from_env(**env_kwargs)

    if args.command == "auth":
        return _execute_auth_command(args, config)

    store = SqliteReminderStore(config.db_path)
    try:
        policy = RateLimitPolicy(config.rate_limit)
        tts = EdgeTtsAdapter(
            voices=config.voice_overrides(),
            greetings=config.greeting_overrides(),
            body_prefixes=config.body_prefix_overrides(),
        )

        if args.command == "daemon":
            logging.basicConfig(
                level=getattr(logging, args.log_level, logging.INFO),
                format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
            )
            daemon_transport: CallTransport = (
                DryRunCallTransport()
                if args.dry_run
                else _build_live_p2p_transport(config)
            )
            daemon_fallback = _build_fallback_notifier(
                config,
                allow_live=not args.dry_run,
            )
            daemon = VoiceCallerDaemon(
                store=store,
                policy=policy,
                tts=tts,
                transport=daemon_transport,
                fallback=daemon_fallback,
                poll_interval_seconds=(
                    args.poll_interval
                    if args.poll_interval is not None
                    else config.poll_interval_seconds
                ),
                presynth_lead_seconds=(
                    args.presynth_lead
                    if args.presynth_lead is not None
                    else config.presynth_lead_seconds
                ),
                stale_firing_seconds=config.stale_firing_seconds,
                clock=(lambda: now) if now_utc is not None else None,
            )
            asyncio.run(
                daemon.run_forever(
                    max_ticks=1 if args.once else None,
                    install_signal_handlers=not args.once,
                )
            )
            return 0

        if args.command == "test-call":
            lang = ReminderLang.parse(args.lang) if args.lang else config.default_lang
            sample_text = args.text or _DRY_RUN_DEFAULT_TEXT[lang]
            live_transport = _build_live_p2p_transport(config)
            live_fallback = _build_fallback_notifier(config, allow_live=True)
            scheduler = ReminderScheduler(
                store=store,
                policy=policy,
                tts=tts,
                transport=live_transport,
                fallback=live_fallback,
                clock=lambda: now,
            )

            async def _run_test_call() -> DryRunReport:
                async with live_transport:
                    return await scheduler.test_call(text=sample_text, lang=lang)

            report = asyncio.run(_run_test_call())
            payload = _report_to_dict(report)
            if args.json:
                print(json.dumps(payload, ensure_ascii=False))
            else:
                outcome_text = report.call_outcome.value if report.call_outcome else "blocked"
                print(
                    f"Test-call [{report.policy_action.value}] outcome={outcome_text} "
                    f"target={report.target_user_id} lang={report.lang.value} "
                    f"duration={report.audio_duration_seconds:.2f}s "
                    f"cleaned={report.ephemeral_cleaned_up} fallback={report.fallback_sent}\n"
                    f"Detail: {report.detail}"
                )
            return 0 if report.call_outcome == CallOutcome.ANSWERED else 1

        transport: CallTransport = DryRunCallTransport()
        fallback = _build_fallback_notifier(
            config,
            allow_live=bool(getattr(args, "send_live_fallback", False)),
        )
        if args.command == "dry-run":
            transport = _build_dry_run_transport(args.simulate_outcome)

        scheduler = ReminderScheduler(
            store=store,
            policy=policy,
            tts=tts,
            transport=transport,
            fallback=fallback,
            clock=lambda: now,
        )

        if args.command == "add":
            lang = ReminderLang.parse(args.lang) if args.lang else config.default_lang
            tz_name = args.tz or config.timezone_name
            if args.in_duration is not None:
                fire_at_utc = now + parse_duration_spec(args.in_duration)
            else:
                fire_at_utc = parse_at_spec(args.at_time, now_utc=now, tz_name=tz_name)

            created = scheduler.schedule_reminder(
                text=args.text,
                fire_at_utc=fire_at_utc,
                lang=lang,
            )
            if args.json:
                print(json.dumps(_reminder_to_dict(created), ensure_ascii=False))
            else:
                local_dt = created.fire_at_utc.astimezone(_resolve_timezone(tz_name))
                print(
                    f"Scheduled reminder {created.id} for {local_dt.isoformat()} "
                    f"[{created.lang.value}]: {created.text}"
                )
            return 0

        if args.command == "list":
            reminders = scheduler.list_reminders(include_terminal=args.include_terminal)
            if args.json:
                print(
                    json.dumps(
                        [_reminder_to_dict(item) for item in reminders],
                        ensure_ascii=False,
                    )
                )
            else:
                print(_format_table(reminders, tz_name=config.timezone_name))
            return 0

        if args.command == "cancel":
            cancelled = scheduler.cancel_reminder(args.reminder_id)
            if args.json:
                print(
                    json.dumps(
                        {"id": args.reminder_id, "cancelled": cancelled},
                        ensure_ascii=False,
                    )
                )
            elif cancelled:
                print(f"Cancelled reminder {args.reminder_id}.")
            else:
                print(
                    f"Reminder {args.reminder_id} not found or already inactive.",
                    file=sys.stderr,
                )
            return 0 if cancelled else 1

        if args.command == "dry-run":
            lang = ReminderLang.parse(args.lang) if args.lang else config.default_lang
            sample_text = args.text or _DRY_RUN_DEFAULT_TEXT[lang]
            report = asyncio.run(
                scheduler.dry_run(
                    text=sample_text,
                    lang=lang,
                    synthesize=not args.no_tts,
                )
            )
            payload = _report_to_dict(report)
            if args.json:
                print(json.dumps(payload, ensure_ascii=False))
            else:
                print(
                    f"Dry-run [{report.policy_action.value}] target={report.target_user_id} "
                    f"lang={report.lang.value} tts={report.tts_synthesized} "
                    f"duration={report.audio_duration_seconds:.2f}s "
                    f"cleaned={report.ephemeral_cleaned_up} fallback={report.fallback_sent}\n"
                    f"Detail: {report.detail}"
                )
            return 0

        raise ReminderValidationError(f"Unknown command: {args.command}")
    finally:
        store.close()


def main(argv: Sequence[str] | None = None, *, now_utc: datetime | None = None) -> int:
    """CLI entrypoint returning a POSIX exit code."""
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return _execute_command(args, now_utc=now_utc)
    except (VoiceCallerError, ValueError, RuntimeError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
