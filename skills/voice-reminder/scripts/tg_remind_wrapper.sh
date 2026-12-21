#!/usr/bin/env bash
# Portable wrapper locating the isolated `tg-remind` CLI without hardcoded OS paths (REQ-CALL-004).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

resolve_bin() {
  if [[ -n "${TGSYNC_REMIND_BIN:-}" && -x "${TGSYNC_REMIND_BIN}" ]]; then
    printf '%s\n' "${TGSYNC_REMIND_BIN}"
    return 0
  fi

  if [[ -n "${TGSYNC_VOICE_CALLER_DIR:-}" && -x "${TGSYNC_VOICE_CALLER_DIR}/.venv/bin/tg-remind" ]]; then
    printf '%s\n' "${TGSYNC_VOICE_CALLER_DIR}/.venv/bin/tg-remind"
    return 0
  fi

  local repo_candidate="${SCRIPT_DIR}/../../../services/voice-caller/.venv/bin/tg-remind"
  if [[ -x "${repo_candidate}" ]]; then
    printf '%s\n' "${repo_candidate}"
    return 0
  fi

  local home_candidate="${HOME}/projects/telegram-antigravity-bridge/services/voice-caller/.venv/bin/tg-remind"
  if [[ -x "${home_candidate}" ]]; then
    printf '%s\n' "${home_candidate}"
    return 0
  fi

  if command -v tg-remind >/dev/null 2>&1; then
    command -v tg-remind
    return 0
  fi

  return 1
}

if ! BIN_PATH="$(resolve_bin)"; then
  echo "Error: tg-remind CLI not found. Set TGSYNC_REMIND_BIN or install services/voice-caller/.venv." >&2
  exit 127
fi

exec "${BIN_PATH}" "$@"
