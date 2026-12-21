---
name: voice-reminder
description: >-
  Schedule, list, cancel, and inspect Telegram 1-on-1 P2P voice reminder calls
  via the isolated local `tg-remind` CLI (`telegram-antigravity-bridge`
  `services/voice-caller/`). Use when the user asks by voice or text to call
  them later ("Подзвони через 5 хвилин...", "Позвони в 18:30...", "Нагадай
  дзвінком...", "call me in 10 minutes"), check upcoming reminder calls, or
  cancel a scheduled call.
---

# Voice Reminder Caller (`/voice-reminder`)

Schedule, list, cancel, and inspect outbound Telegram 1-on-1 P2P voice reminder
calls backed by the isolated Python sidecar (`tg-remind`, `REQ-CALL-001..004`).

> [!IMPORTANT]
> **Voice-Message Confirm-First Harmony (`RULE-CONFIRM-FIRST`):**
> - If the user sends a **voice note**, keep the first reply strictly read-only:
>   confirm the verbatim transcript, parsed local trigger time, spoken reminder
>   text, and TTS language (`uk`/`ru`), and ask for 1-click confirmation before
>   running `add` or `cancel`.
> - If the user sends a **typed** request with clear intent or confirms a voice
>   proposal, execute the local CLI wrapper immediately.
> - Remind the user that zero-LLM `/remind 5m <text>` in Telegram skips the LLM
>   entirely and posts an instant confirmation card with an inline **Cancel** button.

---

## CLI Resolution (Portable, Zero Hardcoded Paths)

Prefer the bundled wrapper script, which resolves `$TGSYNC_REMIND_BIN` ->
`<repo>/services/voice-caller/.venv/bin/tg-remind` ->
`$HOME/projects/telegram-antigravity-bridge/services/voice-caller/.venv/bin/tg-remind`
-> `tg-remind` on `PATH`:

```bash
WRAPPER="${HOME}/.gemini/config/skills/voice-reminder/scripts/tg_remind_wrapper.sh"
# Or from inside telegram-antigravity-bridge:
# WRAPPER="./skills/voice-reminder/scripts/tg_remind_wrapper.sh"
```

Never interpolate raw user text inside an unquoted shell string; always pass
single-quoted or `--text=...` arguments and never touch `.env` or `.session`
secrets directly.

---

## Workflow

### 1. Parse User Intent
Extract:
- **Action:** `add` (schedule), `list` (show active/all), `cancel` (by ID), or `status` (daemon + session health).
- **Timing (for `add`):**
  - Relative delay -> `--in=<spec>` (e.g., `5m`, `30s`, `1h30m`, `2d`).
  - Wall-clock or ISO time -> `--at=<spec>` (e.g., `18:30`, `09:00`, `2026-12-22T09:00`).
- **Spoken text:** Natural, conversational phrase spoken aloud when the user picks up (<= 500 chars). Strip command filler (*"Подзвони через 5 хвилин і скажи..."*). For meetings/events, phrase naturally (e.g., *"Маю вам нагадати, що за 5 хвилин вас чекає зустріч «...»"* or *"Маю вам нагадати, що зараз починається подія «...»"*). If `TG_CALLER_GREETING_<LANG>` / `TG_CALLER_PREFIX_<LANG>` are configured in `services/voice-caller/.env`, the sidecar automatically speaks the greeting once at call start and deduplicates matching prefixes while repeating only the reminder body.
- **Language (`--lang`):** Match the user's message language (`uk` for Ukrainian, `ru` for Russian).

### 2. Execute Local CLI (`--json`)

**Schedule a reminder:**
```bash
"${WRAPPER}" add --in=5m --text="Перевірити воду" --lang=uk --json
# or wall-clock time:
"${WRAPPER}" add --at=18:30 --text="Забрати дитину" --lang=uk --tz=Europe/Kyiv --json
```

**Check daemon health (fail-soft, non-blocking):**
```bash
"${WRAPPER}" service status --json
```

**List active reminders (add `--all` for history):**
```bash
"${WRAPPER}" list --json
```

**Cancel an active reminder:**
```bash
"${WRAPPER}" cancel <reminder_id> --json
```

### 3. Reply Format (STE-Lite)
Return a crisp confirmation containing:
1. Exact **local trigger time** (converted from `fire_at_utc` into the user's timezone, default `Europe/Kyiv`) and relative countdown.
2. **Spoken reminder text**, **language** (`uk`/`ru`), and **ID**.
3. **Cancel shortcut:** `/remind cancel <id>` (zero-LLM in Telegram).
4. **Fail-soft warning** if `service status --json` reports `active: false`:
   state that the reminder is safely saved in SQLite WAL, and give the start command
   (`systemctl --user start tgsync-caller.service` or `tg-remind service install`).

### 4. Security & Anti-Spam Boundaries
- Calls are hard-whitelisted to `TARGET_USER_ID` in `services/voice-caller/.env` — never override `--target-user-id` to third-party numbers or IDs.
- Minimum `120s` cooldown and daily cap (`30/day` default) are enforced by `RateLimitPolicy`; report any policy refusal cleanly.
- Never print or read secrets from `services/voice-caller/.env` or `.state/voice_caller.session`.
