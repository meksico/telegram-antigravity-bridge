import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { escapeHtml } from './telegram.mjs';

export const DEFAULT_REMIND_TIMEOUT_MS = 10_000;
export const DEFAULT_REMIND_HEALTH_TIMEOUT_MS = 3_500;
export const DEFAULT_REMIND_TIMEZONE = 'Europe/Kyiv';
export const VALID_REMIND_LANGS = new Set(['uk', 'ru']);

const REMINDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,47}$/;
const CLOCK_TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?$/i;

// Maps English, Ukrainian, and Russian duration units to canonical tg-remind units.
const UNIT_MAP = new Map([
  ['s', 's'],
  ['sec', 's'],
  ['secs', 's'],
  ['second', 's'],
  ['seconds', 's'],
  ['с', 's'],
  ['сек', 's'],
  ['секунд', 's'],
  ['секунда', 's'],
  ['секунду', 's'],
  ['секунди', 's'],
  ['секунды', 's'],
  ['m', 'm'],
  ['min', 'm'],
  ['mins', 'm'],
  ['minute', 'm'],
  ['minutes', 'm'],
  ['м', 'm'],
  ['мин', 'm'],
  ['минут', 'm'],
  ['минута', 'm'],
  ['минуту', 'm'],
  ['минуты', 'm'],
  ['хв', 'm'],
  ['хвилин', 'm'],
  ['хвилина', 'm'],
  ['хвилину', 'm'],
  ['хвилини', 'm'],
  ['h', 'h'],
  ['hr', 'h'],
  ['hrs', 'h'],
  ['hour', 'h'],
  ['hours', 'h'],
  ['ч', 'h'],
  ['час', 'h'],
  ['часа', 'h'],
  ['часов', 'h'],
  ['г', 'h'],
  ['год', 'h'],
  ['годин', 'h'],
  ['година', 'h'],
  ['годину', 'h'],
  ['години', 'h'],
  ['d', 'd'],
  ['day', 'd'],
  ['days', 'd'],
  ['д', 'd'],
  ['дн', 'd'],
  ['дней', 'd'],
  ['днів', 'd'],
  ['день', 'd'],
  ['дня', 'd'],
  ['дні', 'd'],
]);

const DURATION_SEGMENT_RE = /(\d+)\s*([A-Za-zА-Яа-яЁёІіЇїЄєҐґ]+)/g;
const UK_SPECIFIC_RE = /[іїєґІЇЄҐ]/;
const RU_SPECIFIC_RE = /[ыэъёЫЭЪЁ]/;
const ACTIVE_REMINDER_STATUSES = new Set(['scheduled', 'retried', 'firing', 'pending']);
const UK_UNIT_HINT_RE = /(?:^|\s|\d)(?:хв|хвилин[аиу]?|год|годин[аиу]?|днів)(?=$|\s)/i;
const RU_UNIT_HINT_RE = /(?:^|\s|\d)(?:мин|минут[аыу]?|час(?:а|ов)?|дней)(?=$|\s)/i;

/**
 * Resolves the local `tg-remind` CLI binary path.
 * Prefers explicit config override, then `<rootDir>/services/voice-caller/.venv/bin/tg-remind`,
 * then `tg-remind` from PATH.
 */
export function resolveTgRemindBin({ bin = '', rootDir = process.cwd() } = {}) {
  const explicit = String(bin ?? '').trim();
  if (explicit) return explicit;
  if (rootDir) {
    const venvBin = path.join(rootDir, 'services', 'voice-caller', '.venv', 'bin', 'tg-remind');
    if (fs.existsSync(venvBin)) return venvBin;
  }
  return 'tg-remind';
}

/**
 * Validates a reminder ID strictly so CLI flags can never be injected.
 */
export function isValidReminderId(id) {
  return REMINDER_ID_RE.test(String(id ?? '').trim());
}

/**
 * Normalizes a human duration spec (e.g. `5m`, `1h30m`, `10хв`, `2ч`, `45сек`)
 * into canonical `tg-remind add --in` format (`5m`, `1h30m`, `10m`, `2h`, `45s`).
 * Returns `null` if invalid or <= 0.
 */
export function normalizeDurationSpec(raw) {
  const cleaned = String(raw ?? '').trim();
  if (!cleaned) return null;

  let pos = 0;
  let totalSeconds = 0;
  const parts = [];
  const multipliers = { s: 1, m: 60, h: 3600, d: 86400 };

  DURATION_SEGMENT_RE.lastIndex = 0;
  let match;
  while ((match = DURATION_SEGMENT_RE.exec(cleaned)) !== null) {
    if (match.index !== pos && cleaned.slice(pos, match.index).trim()) {
      return null;
    }
    const amount = Number.parseInt(match[1], 10);
    const rawUnit = match[2].toLowerCase();
    const unit = UNIT_MAP.get(rawUnit);
    if (!unit || !Number.isInteger(amount) || amount <= 0) {
      return null;
    }
    totalSeconds += amount * multipliers[unit];
    parts.push(`${amount}${unit}`);
    pos = match.index + match[0].length;
  }

  if (parts.length === 0 || cleaned.slice(pos).trim() || totalSeconds <= 0) {
    return null;
  }
  return parts.join('');
}

/**
 * Checks whether a token is a valid wall-clock (`HH:MM` / `HH:MM:SS`) or ISO-8601 timestamp.
 */
export function normalizeAtSpec(raw) {
  const cleaned = String(raw ?? '').trim();
  if (!cleaned) return null;
  if (CLOCK_TIME_RE.test(cleaned)) {
    const [, h, m, s] = cleaned.match(CLOCK_TIME_RE);
    const hh = String(Number.parseInt(h, 10)).padStart(2, '0');
    return s != null ? `${hh}:${m}:${s}` : `${hh}:${m}`;
  }
  if (ISO_DATETIME_RE.test(cleaned)) {
    return cleaned.replace(' ', 'T');
  }
  return null;
}

/**
 * Infers TTS language (`uk` or `ru`) from Cyrillic script cues, falling back to `defaultLang`.
 */
export function detectReminderLanguage(text, defaultLang = '') {
  const sample = String(text ?? '');
  if (UK_SPECIFIC_RE.test(sample)) return 'uk';
  if (RU_SPECIFIC_RE.test(sample)) return 'ru';
  const normalizedDefault = String(defaultLang ?? '').trim().toLowerCase();
  return VALID_REMIND_LANGS.has(normalizedDefault) ? normalizedDefault : '';
}

function stripOptionalFlags(rawArgs) {
  let lang = '';
  let text = String(rawArgs ?? '').trim();
  // Match `--lang uk`, `--lang=ru`, or `-l uk` as standalone tokens.
  const flagRe = /(?:^|\s)(?:--lang(?:=|\s+)|-l\s+)([a-zA-Z]+)(?=$|\s)/gi;
  let invalidLang = '';
  text = text
    .replace(flagRe, (_full, value) => {
      const lower = String(value ?? '').trim().toLowerCase();
      if (VALID_REMIND_LANGS.has(lower)) {
        lang = lower;
      } else {
        invalidLang = lower;
      }
      return ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
  return { cleaned: text, lang, invalidLang };
}

/**
 * Parses zero-LLM Telegram `/remind ...` arguments into a structured command object.
 *
 * Supported forms:
 * - `/remind` | `/remind help`
 * - `/remind list [all]` | `/remind ls [all]`
 * - `/remind cancel <id>` | `/remind rm <id>`
 * - `/remind status`
 * - `/remind [add] [in|через] 5m <text>` | `/remind 5 хв <text>`
 * - `/remind [add] [at|о|в] 18:30 <text>` | `/remind 2026-12-22T09:00 <text>`
 */
export function parseRemindCommandArgs(rawArgs = '', { defaultLang = '' } = {}) {
  const trimmed = String(rawArgs ?? '').trim();
  if (!trimmed) return { action: 'help' };

  const { cleaned, lang: explicitLang, invalidLang } = stripOptionalFlags(trimmed);
  if (invalidLang) {
    return {
      action: 'error',
      message: `Unsupported language <code>${escapeHtml(invalidLang)}</code>. Use <code>uk</code> or <code>ru</code>.`,
    };
  }
  if (!cleaned) return { action: 'help' };

  const tokens = cleaned.split(/\s+/);
  const head = tokens[0].toLowerCase();

  if (head === 'help' || head === '-h' || head === '--help') {
    return { action: 'help' };
  }

  if (head === 'status' || head === 'health') {
    return { action: 'status' };
  }

  if (head === 'list' || head === 'ls') {
    const rest = tokens.slice(1).map((t) => t.toLowerCase());
    const includeAll = rest.includes('all') || rest.includes('--all') || rest.includes('-a');
    return { action: 'list', includeAll };
  }

  if (head === 'cancel' || head === 'rm' || head === 'del' || head === 'delete') {
    const reminderId = String(tokens[1] ?? '').trim();
    if (!reminderId) {
      return {
        action: 'error',
        message: 'Usage: <code>/remind cancel &lt;id&gt;</code>',
      };
    }
    if (!isValidReminderId(reminderId)) {
      return {
        action: 'error',
        message: `Invalid reminder ID <code>${escapeHtml(reminderId)}</code>.`,
      };
    }
    return { action: 'cancel', reminderId };
  }

  // Scheduling flow: allow optional leading `add` and optional `in|через|at|о|в`.
  let idx = 0;
  let forcedMode = '';
  if (head === 'add') idx += 1;

  const prep = String(tokens[idx] ?? '').toLowerCase();
  if (prep === 'in' || prep === 'через') {
    forcedMode = 'in';
    idx += 1;
  } else if (prep === 'at' || prep === 'о' || prep === 'в') {
    forcedMode = 'at';
    idx += 1;
  }

  if (idx >= tokens.length) {
    return {
      action: 'error',
      message:
        'Missing reminder time and text. Example: <code>/remind 5m Перевірити воду</code> or <code>/remind 18:30 Забрати дитину</code>.',
    };
  }

  let mode = '';
  let timingSpec = '';
  let consumed = 0;

  // 1. Check separated duration `<number> <unit>` (e.g. `5 хв`, `10 min`, `2 часа`)
  if (
    forcedMode !== 'at' &&
    idx + 1 < tokens.length &&
    /^\d+$/.test(tokens[idx]) &&
    UNIT_MAP.has(tokens[idx + 1].toLowerCase())
  ) {
    const combined = `${tokens[idx]}${tokens[idx + 1]}`;
    const norm = normalizeDurationSpec(combined);
    if (norm) {
      mode = 'in';
      timingSpec = norm;
      consumed = 2;
      // Support optional second pair like `1 h 30 m`
      if (
        idx + 3 < tokens.length &&
        /^\d+$/.test(tokens[idx + 2]) &&
        UNIT_MAP.has(tokens[idx + 3].toLowerCase())
      ) {
        const extra = normalizeDurationSpec(`${tokens[idx + 2]}${tokens[idx + 3]}`);
        if (extra) {
          timingSpec = `${timingSpec}${extra}`;
          consumed = 4;
        }
      }
    }
  }

  // 2. Check single-token duration (`5m`, `1h30m`, `15хв`, `30с`)
  if (!timingSpec && forcedMode !== 'at') {
    const norm = normalizeDurationSpec(tokens[idx]);
    if (norm) {
      mode = 'in';
      timingSpec = norm;
      consumed = 1;
    }
  }

  // 3. Check absolute wall-clock (`18:30`, `09:00:00`) or ISO datetime (`2026-12-22T09:00`)
  if (!timingSpec && forcedMode !== 'in') {
    const atNorm = normalizeAtSpec(tokens[idx]);
    if (atNorm) {
      mode = 'at';
      timingSpec = atNorm;
      consumed = 1;
    }
  }

  if (!timingSpec) {
    return {
      action: 'error',
      message:
        `Could not parse time <code>${escapeHtml(tokens[idx])}</code>. ` +
        'Use a duration like <code>5m</code> / <code>1h30m</code> / <code>10хв</code> or wall-clock time like <code>18:30</code>.',
    };
  }

  const reminderText = tokens.slice(idx + consumed).join(' ').trim();
  if (!reminderText) {
    return {
      action: 'error',
      message: 'Missing reminder text. Example: <code>/remind 5m Перевірити воду</code>.',
    };
  }
  if (reminderText.length > 500) {
    return {
      action: 'error',
      message: 'Reminder text must be 500 characters or fewer.',
    };
  }

  const resolvedLang =
    explicitLang ||
    detectReminderLanguage(reminderText, '') ||
    (UK_UNIT_HINT_RE.test(cleaned) ? 'uk' : RU_UNIT_HINT_RE.test(cleaned) ? 'ru' : '') ||
    detectReminderLanguage('', defaultLang);
  return {
    action: 'add',
    mode,
    timingSpec,
    text: reminderText,
    lang: resolvedLang,
  };
}

/**
 * Formats an ISO UTC timestamp in the requested IANA timezone (with safe UTC fallback).
 */
export function formatLocalTriggerTime(isoUtc, tzName = DEFAULT_REMIND_TIMEZONE) {
  const dt = new Date(isoUtc);
  if (Number.isNaN(dt.getTime())) return String(isoUtc ?? 'unknown');

  const tz = String(tzName || DEFAULT_REMIND_TIMEZONE).trim() || DEFAULT_REMIND_TIMEZONE;
  const formatWithTz = (zone) => {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZoneName: 'short',
    }).formatToParts(dt);
    const get = (type) => parts.find((p) => p.type === type)?.value ?? '';
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')} ${get('timeZoneName')}`.trim();
  };

  try {
    return formatWithTz(tz);
  } catch {
    return formatWithTz('UTC');
  }
}

/**
 * Formats a concise human countdown until `isoUtc`.
 */
export function formatRelativeCountdown(isoUtc, nowMs = Date.now()) {
  const targetMs = Date.parse(String(isoUtc ?? ''));
  if (!Number.isFinite(targetMs)) return '';
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return 'due now';
  if (diffSec < 60) return `in ${diffSec}s`;
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  const segments = [];
  if (days > 0) segments.push(`${days}d`);
  if (hours > 0) segments.push(`${hours}h`);
  if (mins > 0) segments.push(`${mins}m`);
  if (days === 0 && hours === 0 && mins < 5 && secs > 0) segments.push(`${secs}s`);
  return `in ${segments.join(' ')}`;
}

function defaultExecFilePromise(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      return resolve({ stdout, stderr });
    });
  });
}

function parseJsonOutput(stdout, contextLabel) {
  const raw = String(stdout ?? '').trim();
  if (!raw) {
    throw new Error(`tg-remind ${contextLabel} returned empty output`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`tg-remind ${contextLabel} returned non-JSON output: ${raw.slice(0, 160)}`);
  }
}

function normalizeExecError(err, binPath) {
  if (err?.code === 'ENOENT') {
    return new Error(
      `tg-remind CLI not found (${binPath}). Install the voice-caller sidecar under services/voice-caller/.venv or set TGSYNC_REMIND_BIN.`
    );
  }
  if (err?.killed || err?.code === 'ETIMEDOUT') {
    return new Error('tg-remind timed out while executing.');
  }
  const stderr = String(err?.stderr ?? '').trim();
  const cleanedStderr = stderr.replace(/^Error:\s*/i, '').trim();
  if (cleanedStderr) {
    return new Error(cleanedStderr);
  }
  return new Error(err?.message || String(err));
}

/**
 * Local zero-shell client invoking the isolated `tg-remind` sidecar CLI (`REQ-CALL-004`).
 * Never uses shell interpolation; all parameters pass via `execFile` argv arrays.
 */
export function createRemindClient({
  config = {},
  execFileImpl = defaultExecFilePromise,
} = {}) {
  const remindCfg = config.remind ?? {};
  const rootDir = config.rootDir || process.cwd();
  const binPath = resolveTgRemindBin({ bin: remindCfg.bin, rootDir });
  const timeoutMs =
    Number.isInteger(remindCfg.timeoutMs) && remindCfg.timeoutMs >= 2000
      ? remindCfg.timeoutMs
      : DEFAULT_REMIND_TIMEOUT_MS;
  const defaultTimezone = String(remindCfg.timezone || DEFAULT_REMIND_TIMEZONE).trim();

  function buildGlobalArgs() {
    const args = [];
    if (remindCfg.envFile) {
      args.push(`--env-file=${remindCfg.envFile}`);
    }
    if (remindCfg.dbPath) {
      args.push(`--db=${remindCfg.dbPath}`);
    }
    if (remindCfg.targetUserId) {
      args.push(`--target-user-id=${remindCfg.targetUserId}`);
    }
    return args;
  }

  async function invokeJson(subArgs, { label, customTimeoutMs = timeoutMs, allowNonZeroJson = false } = {}) {
    const argv = [...buildGlobalArgs(), ...subArgs];
    try {
      const { stdout } = await execFileImpl(binPath, argv, {
        timeout: customTimeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
      return { ok: true, exitCode: 0, data: parseJsonOutput(stdout, label) };
    } catch (err) {
      if (allowNonZeroJson && err?.stdout) {
        try {
          const parsed = JSON.parse(String(err.stdout).trim());
          return { ok: false, exitCode: Number(err.code) || 1, data: parsed };
        } catch {
          // Fall through to structured error
        }
      }
      throw normalizeExecError(err, binPath);
    }
  }

  return {
    binPath,
    defaultTimezone,

    async add({ mode, timingSpec, text, lang = '', tz = '' }) {
      const subArgs = ['add'];
      if (mode === 'in') {
        subArgs.push(`--in=${timingSpec}`);
      } else if (mode === 'at') {
        subArgs.push(`--at=${timingSpec}`);
      } else {
        throw new Error(`Unsupported reminder timing mode: ${mode}`);
      }
      subArgs.push(`--text=${text}`);
      if (lang && VALID_REMIND_LANGS.has(lang)) {
        subArgs.push(`--lang=${lang}`);
      }
      const effectiveTz = String(tz || defaultTimezone).trim();
      if (effectiveTz) {
        subArgs.push(`--tz=${effectiveTz}`);
      }
      subArgs.push('--json');
      const res = await invokeJson(subArgs, { label: 'add' });
      return res.data;
    },

    async list({ includeAll = false } = {}) {
      const subArgs = ['list'];
      if (includeAll) subArgs.push('--all');
      subArgs.push('--json');
      const res = await invokeJson(subArgs, { label: 'list' });
      return Array.isArray(res.data) ? res.data : [];
    },

    async cancel(reminderId) {
      const cleanedId = String(reminderId ?? '').trim();
      if (!isValidReminderId(cleanedId)) {
        throw new Error(`Invalid reminder ID: ${cleanedId}`);
      }
      const res = await invokeJson(['cancel', cleanedId, '--json'], {
        label: 'cancel',
        allowNonZeroJson: true,
      });
      return {
        id: res.data?.id ?? cleanedId,
        cancelled: Boolean(res.data?.cancelled),
      };
    },

    async serviceStatus() {
      try {
        const res = await invokeJson(['service', 'status', '--json'], {
          label: 'service status',
          customTimeoutMs: Math.min(timeoutMs, DEFAULT_REMIND_HEALTH_TIMEOUT_MS),
        });
        return {
          ok: true,
          service: String(res.data?.service || 'tgsync-caller.service'),
          installed: Boolean(res.data?.installed),
          active: Boolean(res.data?.active),
          state: String(res.data?.state || 'unknown'),
          unitPath: String(res.data?.unit_path || ''),
          error: '',
        };
      } catch (err) {
        return {
          ok: false,
          service: 'tgsync-caller.service',
          installed: false,
          active: false,
          state: 'unavailable',
          unitPath: '',
          error: err?.message || String(err),
        };
      }
    },

    async authStatus() {
      try {
        const res = await invokeJson(['auth', '--status', '--json'], {
          label: 'auth status',
          customTimeoutMs: Math.min(timeoutMs, DEFAULT_REMIND_HEALTH_TIMEOUT_MS),
          allowNonZeroJson: true,
        });
        return {
          ok: true,
          exists: Boolean(res.data?.exists),
          securePermissions: Boolean(res.data?.secure_permissions),
          mtprotoConfigured: Boolean(res.data?.mtproto_configured),
          targetUserId: res.data?.target_user_id ?? null,
          sessionPath: String(res.data?.session_path || ''),
          error: '',
        };
      } catch (err) {
        return {
          ok: false,
          exists: false,
          securePermissions: false,
          mtprotoConfigured: false,
          targetUserId: null,
          sessionPath: '',
          error: err?.message || String(err),
        };
      }
    },
  };
}

function formatDaemonWarningBlock(serviceStatus) {
  if (!serviceStatus) return '';
  if (serviceStatus.ok && serviceStatus.active) return '';
  const stateLabel = serviceStatus.ok
    ? `${serviceStatus.state}${serviceStatus.installed ? '' : ', not installed'}`
    : 'status unavailable';
  return (
    `\n\n⚠️ <b>Caller daemon is stopped</b> (<code>${escapeHtml(serviceStatus.service || 'tgsync-caller.service')}</code>: ` +
    `<code>${escapeHtml(stateLabel)}</code>). Reminder is saved in SQLite — start the daemon before trigger time so the voice call can fire.`
  );
}

export function formatRemindHelpHtml() {
  return [
    '📞 <b>Voice Reminder Caller (<code>/remind</code> — zero LLM)</b>',
    '',
    'Schedule a Telegram 1-on-1 P2P voice reminder call directly via local <code>tg-remind</code>:',
    '• <code>/remind 5m Перевірити воду</code> — relative delay (<code>s/m/h/d</code>, <code>с/хв/мин/ч/год/д</code>)',
    '• <code>/remind 1h30m Вимкнути духовку</code> — compound duration',
    '• <code>/remind 18:30 Забрати дитину</code> — local wall-clock time (next occurrence)',
    '• <code>/remind --lang ru 10m Проверить почту</code> — explicit TTS language (<code>uk</code> / <code>ru</code>)',
    '• <code>/remind list [all]</code> — show scheduled reminders with Cancel buttons',
    '• <code>/remind cancel &lt;id&gt;</code> — cancel an active reminder',
    '• <code>/remind status</code> — check <code>tgsync-caller.service</code> &amp; MTProto session health',
  ].join('\n');
}

export function formatRemindCreatedHtml({
  reminder,
  serviceStatus = null,
  timezone = DEFAULT_REMIND_TIMEZONE,
  nowMs = Date.now(),
}) {
  const localWhen = formatLocalTriggerTime(reminder.fire_at_utc, timezone);
  const countdown = formatRelativeCountdown(reminder.fire_at_utc, nowMs);
  const whenSuffix = countdown ? ` (<i>${escapeHtml(countdown)}</i>)` : '';
  const lines = [
    '📞 <b>Voice Reminder Scheduled</b>',
    '',
    `<b>When:</b> <code>${escapeHtml(localWhen)}</code>${whenSuffix}`,
    `<b>Text:</b> ${escapeHtml(reminder.text)}`,
    `<b>ID:</b> <code>${escapeHtml(reminder.id)}</code> · <b>Lang:</b> <code>${escapeHtml(reminder.lang || 'uk')}</code>`,
  ];
  return `${lines.join('\n')}${formatDaemonWarningBlock(serviceStatus)}`;
}

export function buildRemindCreatedKeyboard(reminderId) {
  return {
    inline_keyboard: [
      [
        {
          text: '❌ Cancel Reminder',
          callback_data: `ac:rem:cancel:${reminderId}`,
        },
        {
          text: '📋 Active Reminders',
          callback_data: 'ac:rem:list',
        },
      ],
    ],
  };
}

export function formatRemindCancelledHtml({ reminderId, cancelled, previousText = '' }) {
  if (cancelled) {
    const textLine = previousText
      ? `\n<b>Text:</b> <s>${escapeHtml(previousText)}</s>`
      : '';
    return (
      `🗑 <b>Voice Reminder Cancelled</b>\n\n` +
      `<b>ID:</b> <code>${escapeHtml(reminderId)}</code>${textLine}`
    );
  }
  return (
    `⚠️ <b>Reminder not found or already inactive</b>\n\n` +
    `<b>ID:</b> <code>${escapeHtml(reminderId)}</code>`
  );
}

export function buildRemindPostCancelKeyboard() {
  return {
    inline_keyboard: [
      [
        {
          text: '📋 Active Reminders',
          callback_data: 'ac:rem:list',
        },
      ],
    ],
  };
}

export function formatRemindListHtml({
  reminders = [],
  includeAll = false,
  serviceStatus = null,
  timezone = DEFAULT_REMIND_TIMEZONE,
  nowMs = Date.now(),
}) {
  const heading = includeAll
    ? `📋 <b>All Voice Reminders (${reminders.length})</b>`
    : `📋 <b>Active Voice Reminders (${reminders.length})</b>`;

  if (reminders.length === 0) {
    return (
      `${heading}\n\n` +
      `<i>No ${includeAll ? '' : 'active '}reminders scheduled.</i>\n` +
      `Use <code>/remind 5m Перевірити воду</code> to schedule one.` +
      formatDaemonWarningBlock(serviceStatus)
    );
  }

  const lines = [heading, ''];
  for (const item of reminders.slice(0, 15)) {
    const localWhen = formatLocalTriggerTime(item.fire_at_utc, timezone);
    const isActive = ACTIVE_REMINDER_STATUSES.has(item.status);
    const countdown = isActive ? formatRelativeCountdown(item.fire_at_utc, nowMs) : item.status;
    const badge =
      item.status === 'scheduled' || item.status === 'pending'
        ? '⏰'
        : item.status === 'retried'
          ? '🔁'
          : item.status === 'firing'
            ? '📞'
            : item.status === 'completed'
              ? '✅'
              : item.status === 'cancelled'
                ? '🗑'
                : '⚠️';
    const snippet =
      String(item.text ?? '').length > 80
        ? `${String(item.text).slice(0, 77)}…`
        : String(item.text ?? '');
    lines.push(
      `${badge} <code>${escapeHtml(item.id)}</code> · <code>${escapeHtml(localWhen)}</code>` +
        `${countdown ? ` (<i>${escapeHtml(countdown)}</i>)` : ''}\n` +
        `   ${escapeHtml(snippet)} <code>[${escapeHtml(item.lang || 'uk')}]</code>`
    );
  }
  if (reminders.length > 15) {
    lines.push(`<i>…and ${reminders.length - 15} more</i>`);
  }

  return `${lines.join('\n')}${formatDaemonWarningBlock(serviceStatus)}`;
}

export function buildRemindListKeyboard(reminders = []) {
  const active = reminders.filter((r) => r && ACTIVE_REMINDER_STATUSES.has(r.status));
  const rows = [];
  for (const item of active.slice(0, 8)) {
    const preview =
      String(item.text ?? '').length > 26
        ? `${String(item.text).slice(0, 23)}…`
        : String(item.text ?? item.id);
    rows.push([
      {
        text: `❌ Cancel: ${preview}`,
        callback_data: `ac:rem:cancel:${item.id}`,
      },
    ]);
  }
  rows.push([
    {
      text: '🔄 Refresh',
      callback_data: 'ac:rem:list',
    },
  ]);
  return { inline_keyboard: rows };
}

export function formatRemindStatusHtml({
  serviceStatus,
  authStatus,
  binPath,
  timezone = DEFAULT_REMIND_TIMEZONE,
}) {
  const svcBadge = serviceStatus?.active
    ? '✅ Active'
    : serviceStatus?.installed
      ? `⏸ Stopped (${escapeHtml(serviceStatus.state)})`
      : serviceStatus?.ok
        ? '⏸ Not installed'
        : '⚠️ Unavailable';

  const authBadge = authStatus?.ok
    ? authStatus.exists && authStatus.securePermissions
      ? `✅ Ready (<code>0600</code>, target <code>${escapeHtml(String(authStatus.targetUserId ?? 'n/a'))}</code>)`
      : authStatus.exists
        ? '⚠️ Session permissions insecure (run <code>chmod 600</code>)'
        : '⏸ Not authenticated (run <code>tg-remind auth</code>)'
    : `⚠️ ${escapeHtml(authStatus?.error || 'Unavailable')}`;

  const lines = [
    '📞 <b>Voice Caller Status</b>',
    '',
    `<b>Service:</b> ${svcBadge} (<code>${escapeHtml(serviceStatus?.service || 'tgsync-caller.service')}</code>)`,
    `<b>MTProto Session:</b> ${authBadge}`,
    `<b>CLI:</b> <code>${escapeHtml(binPath)}</code>`,
    `<b>Timezone:</b> <code>${escapeHtml(timezone)}</code>`,
  ];
  if (serviceStatus && !serviceStatus.ok && serviceStatus.error) {
    lines.push(`<b>Detail:</b> <code>${escapeHtml(serviceStatus.error)}</code>`);
  }
  return lines.join('\n');
}

export function formatRemindConfigSummary(remindCfg = {}, rootDir = process.cwd()) {
  if (remindCfg.enabled === false) return 'disabled';
  const binPath = resolveTgRemindBin({ bin: remindCfg.bin, rootDir });
  const detected = binPath.includes(path.sep) ? fs.existsSync(binPath) : true;
  const tz = remindCfg.timezone || DEFAULT_REMIND_TIMEZONE;
  return `enabled · tz ${tz}${detected ? '' : ' · cli missing'}`;
}
