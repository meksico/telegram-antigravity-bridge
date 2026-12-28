import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { escapeHtml, formatRichTelegramChunks } from './markdown.mjs';

export { escapeHtml };

export const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org';
export const TELEGRAM_CLOUD_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024; // Cloud Telegram Bot API 20 MiB download cap
export const TELEGRAM_CLOUD_MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // Cloud Telegram Bot API 50 MiB upload cap
export const TELEGRAM_LOCAL_DEFAULT_DOWNLOAD_BYTES = 2000 * 1024 * 1024; // Local Bot API Server 2000 MiB default inbound cap
export const TELEGRAM_LOCAL_DEFAULT_VOICE_BYTES = 500 * 1024 * 1024; // Local Bot API Server 500 MiB default voice cap
export const TELEGRAM_LOCAL_MAX_DOWNLOAD_BYTES = 4000 * 1024 * 1024; // Local Bot API Server 4000 MiB inbound ceiling (Premium)
export const TELEGRAM_LOCAL_MAX_UPLOAD_BYTES = 2000 * 1024 * 1024; // Local Bot API Server 2000 MiB upload cap
export const TELEGRAM_MAX_UPLOAD_BYTES = TELEGRAM_CLOUD_MAX_UPLOAD_BYTES; // Backward-compatible alias
export const TELEGRAM_MAX_PHOTO_BYTES = 10 * 1024 * 1024; // Telegram Bot API 10 MiB sendPhoto cap
export const TELEGRAM_MAX_CAPTION_CHARS = 1024;
export const DEFAULT_CLOUD_DOWNLOAD_TIMEOUT_MS = 20_000;
export const DEFAULT_LOCAL_DOWNLOAD_TIMEOUT_MS = 300_000;
export const DEFAULT_CLOUD_UPLOAD_TIMEOUT_MS = 60_000;
export const DEFAULT_LOCAL_UPLOAD_TIMEOUT_MS = 300_000;

const LOCAL_FILE_SENSITIVE_PATTERNS = [
  /(?:^|\/)\.env(?:\.(?!example$|sample$|template$)[^/]+)?$/i,
  /\.(?:pem|key|p12|pfx|keystore)$/i,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /(?:^|\/)(?:\.npmrc|\.pypirc|\.netrc|credentials\.json|service-account[^/]*\.json)$/i,
  /(?:^|\/)\.git\/config$/i,
  /(?:^|\/)hooks\.json$/i,
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)\.aws(?:\/|$)/i,
  /(?:^|\/)\.gemini\/antigravity-cli\/(?:settings\.json|antigravity-oauth-token)$/i,
  /(?:^|\/)\.gemini\/config\/config\.json$/i,
  /(?:^|\/)config\.local\.json$/i,
];

export function isLoopbackHostname(hostname = '') {
  const host = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') {
    return true;
  }
  return /^127(?:\.\d{1,3}){3}$/.test(host);
}

/**
 * Validates and normalizes `TELEGRAM_API_BASE` fail-closed (`REQ-ACP-015`).
 * Permits cloud `https://api.telegram.org`, loopback `http://`/`https://`
 * (`127.0.0.1`, `localhost`, `::1`), and non-loopback `https://` only.
 */
export function validateTelegramApiBase(rawBase = '') {
  const trimmed = String(rawBase ?? '').trim();
  if (!trimmed) {
    return {
      ok: true,
      apiBase: DEFAULT_TELEGRAM_API_BASE,
      isCloud: true,
      isCustomApiBase: false,
      isLoopback: false,
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      reason: 'invalid_url',
      message: `Invalid TELEGRAM_API_BASE URL: "${trimmed}"`,
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: 'unsupported_protocol',
      message: `Unsupported TELEGRAM_API_BASE protocol "${parsed.protocol}" (only http:// on loopback or https:// is allowed).`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: 'embedded_credentials',
      message: 'TELEGRAM_API_BASE must not contain embedded URL credentials.',
    };
  }

  if (parsed.search || parsed.hash) {
    return {
      ok: false,
      reason: 'unexpected_query_or_hash',
      message: 'TELEGRAM_API_BASE must not contain query parameters or URL fragments.',
    };
  }

  const loopback = isLoopbackHostname(parsed.hostname);
  if (parsed.protocol === 'http:' && !loopback) {
    return {
      ok: false,
      reason: 'insecure_non_loopback_http',
      message:
        `Refusing plaintext http:// TELEGRAM_API_BASE for non-loopback host "${parsed.hostname}". ` +
        'Use loopback (http://127.0.0.1:8081) or https:// to protect your bot token.',
    };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const normalized = `${parsed.origin}${cleanPath === '/' ? '' : cleanPath}`;
  const isCloud = normalized.toLowerCase() === DEFAULT_TELEGRAM_API_BASE;

  return {
    ok: true,
    apiBase: isCloud ? DEFAULT_TELEGRAM_API_BASE : normalized,
    isCloud,
    isCustomApiBase: !isCloud,
    isLoopback: loopback,
  };
}

function resolveCanonicalPath(targetPath) {
  const abs = path.resolve(String(targetPath ?? ''));
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function isPathWithinRoot(canonicalTarget, canonicalRoot) {
  const rel = path.relative(canonicalRoot, canonicalTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Fail-closed validator for absolute local paths returned by `telegram-bot-api --local` (`REQ-ACP-015`).
 * Blocks sensitive files, TgSync secret/state files, non-regular files, and paths outside
 * configured `localFileRoots` (when specified).
 */
export function validateLocalTelegramFilePath(filePath, { localFileRoots = [], rootDir = '' } = {}) {
  const raw = String(filePath ?? '').trim();
  if (!raw || !path.isAbsolute(raw)) {
    return {
      ok: false,
      reason: 'not_absolute',
      message: 'Local Telegram file path must be an absolute path.',
    };
  }

  if (!fs.existsSync(raw)) {
    return {
      ok: false,
      reason: 'not_found',
      message: `Local Telegram file not found: ${raw}`,
    };
  }

  const canonical = resolveCanonicalPath(raw);
  const normalizedPosix = canonical.replace(/\\/g, '/');

  if (rootDir) {
    const canonicalRoot = resolveCanonicalPath(rootDir);
    const protectedTargets = [
      path.join(canonicalRoot, '.env'),
      path.join(canonicalRoot, '.state'),
      path.join(canonicalRoot, 'config.local.json'),
    ];
    for (const protectedPath of protectedTargets) {
      if (isPathWithinRoot(canonical, resolveCanonicalPath(protectedPath))) {
        return {
          ok: false,
          reason: 'protected_tgsync_secret',
          message: `Blocked reading protected TgSync file via local Telegram file_path (${path.basename(canonical)}).`,
        };
      }
    }
  }

  for (const re of LOCAL_FILE_SENSITIVE_PATTERNS) {
    if (re.test(normalizedPosix) || re.test(raw.replace(/\\/g, '/'))) {
      return {
        ok: false,
        reason: 'sensitive_file',
        message: `Blocked reading sensitive local file via Telegram file_path (${path.basename(canonical)}).`,
      };
    }
  }

  const roots = Array.isArray(localFileRoots)
    ? localFileRoots.map((r) => String(r ?? '').trim()).filter(Boolean)
    : [];
  if (roots.length > 0) {
    const insideAllowed = roots.some((root) => isPathWithinRoot(canonical, resolveCanonicalPath(root)));
    if (!insideAllowed) {
      return {
        ok: false,
        reason: 'outside_local_roots',
        message: `Blocked local Telegram file outside configured TELEGRAM_API_LOCAL_FILE_ROOTS (${canonical}).`,
      };
    }
  }

  let stat;
  try {
    stat = fs.statSync(canonical);
  } catch (err) {
    return {
      ok: false,
      reason: 'stat_error',
      message: `Cannot inspect local Telegram file: ${err?.message || err}`,
    };
  }

  if (!stat.isFile()) {
    return {
      ok: false,
      reason: 'not_a_file',
      message: `Local Telegram file_path is not a regular file: ${canonical}`,
    };
  }

  return {
    ok: true,
    canonicalPath: canonical,
    sizeBytes: stat.size,
  };
}

function truncateText(str, maxChars) {
  const text = String(str ?? '');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n… (truncated, ${text.length - maxChars} more chars)`;
}

function stripHtmlTags(html) {
  return String(html ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function formatWorkspaceTag(workspaceLabel) {
  const label = String(workspaceLabel ?? '').trim();
  return label ? ` <code>[${escapeHtml(label)}]</code>` : '';
}

export function formatConfirmationHtml(evaluation, resolution = null) {
  const { reasons = [], details = {} } = evaluation;
  const workspaces = (details.workspacePaths ?? [])
    .map((p) => path.basename(p) || p)
    .join(', ') || 'global';

  const lines = [
    '🛡 <b>Antigravity Confirmation Request</b>',
    '',
    `<b>Workspace:</b> <code>${escapeHtml(workspaces)}</code>`,
    `<b>Tool:</b> <code>${escapeHtml(details.toolName || 'unknown')}</code>`,
  ];

  if (reasons.length === 1) {
    lines.push(`<b>Reason:</b> ${escapeHtml(reasons[0].label)}`);
  } else if (reasons.length > 1) {
    lines.push('<b>Reasons:</b>');
    for (const r of reasons) {
      lines.push(`  • ${escapeHtml(r.label)}`);
    }
  }

  if (details.summary) {
    lines.push(`<b>Summary:</b> ${escapeHtml(details.summary)}`);
  }

  if (details.kind === 'command') {
    const cmdText = truncateText(details.commandLine || '(empty command)', 2200);
    lines.push('', `<pre>${escapeHtml(cmdText)}</pre>`);
  } else if (details.kind === 'file') {
    lines.push(`<b>Path:</b> <code>${escapeHtml(details.targetPath || '')}</code>`);
    if (details.preview) {
      const previewText = truncateText(details.preview, 1500);
      lines.push('', `<pre>${escapeHtml(previewText)}</pre>`);
    }
  }

  lines.push('');
  if (!resolution) {
    lines.push(
      '<i>Tap a button below, or reply to this message with instructions to reject &amp; guide the agent.</i>'
    );
  } else {
    lines.push(formatResolutionFooter(resolution));
  }

  return lines.join('\n');
}

function formatResolutionFooter(resolution) {
  const timeStr = new Date().toLocaleTimeString('en-GB', { hour12: false });
  switch (resolution.outcome) {
    case 'approve':
      if (resolution.via === 'session_grant' && resolution.grant?.value) {
        return `🔓 <b>Approved for session</b> (<code>${escapeHtml(resolution.grant.value)}</code>) at ${timeStr}`;
      }
      return `✅ <b>Approved via Telegram</b> at ${timeStr}`;
    case 'deny':
      if (resolution.customReason) {
        return `❌ <b>Denied via Telegram</b> at ${timeStr}\n<b>Feedback:</b> <i>${escapeHtml(truncateText(resolution.customReason, 300))}</i>`;
      }
      return `❌ <b>Denied via Telegram</b> at ${timeStr}`;
    case 'ide':
      return `🖥 <b>Deferred to Antigravity IDE</b> at ${timeStr}`;
    case 'timeout':
      return resolution.fallback === 'deny'
        ? `⏳ <b>Timed out</b> — blocked automatically at ${timeStr}`
        : `⏳ <b>Timed out</b> — deferred to Antigravity IDE at ${timeStr}`;
    default:
      return `ℹ️ <b>Resolved</b> at ${timeStr}`;
  }
}

export function formatSessionStartHtml({ workspaceLabel, conversationId, modelName }) {
  const shortId = conversationId ? conversationId.slice(0, 8) : 'unknown';
  const lines = [
    `🚀 <b>New Antigravity Session</b>${formatWorkspaceTag(workspaceLabel)}`,
    `<b>Session:</b> <code>${escapeHtml(shortId)}</code>`,
  ];
  if (modelName) {
    lines.push(`<b>Model:</b> <code>${escapeHtml(modelName)}</code>`);
  }
  return lines.join('\n');
}

export function formatUserMessageChunks({ workspaceLabel, text }) {
  const header = `👤 <b>You</b>${formatWorkspaceTag(workspaceLabel)}`;
  return formatRichTelegramChunks(header, text);
}

export function formatAgentMessageChunks({ workspaceLabel, text }) {
  const header = `🤖 <b>Antigravity</b>${formatWorkspaceTag(workspaceLabel)}`;
  return formatRichTelegramChunks(header, text);
}

export function formatThinkingChunks({ workspaceLabel, text }) {
  const header = `💭 <b>Thinking</b>${formatWorkspaceTag(workspaceLabel)}`;
  return formatRichTelegramChunks(header, text);
}

export function formatQuestionHtml({ workspaceLabel, questions }) {
  const list = Array.isArray(questions) ? questions : [];
  const lines = [`❓ <b>Antigravity Question</b>${formatWorkspaceTag(workspaceLabel)}`];
  list.forEach((q, idx) => {
    const qText = String(q?.question ?? '').trim();
    if (!qText) return;
    lines.push('', `<b>${idx + 1}. ${escapeHtml(qText)}</b>`);
    const options = Array.isArray(q?.options) ? q.options : [];
    for (const opt of options) {
      lines.push(`  • ${escapeHtml(String(opt))}`);
    }
  });
  lines.push('', '<i>Answer in the Antigravity IDE UI.</i>');
  return truncateText(lines.join('\n'), 4000);
}

export function formatAnswerHtml({ workspaceLabel, answerText }) {
  const header = `💬 <b>Your Answer</b>${formatWorkspaceTag(workspaceLabel)}`;
  const body = truncateText(String(answerText ?? '').trim(), 3400);
  return `${header}\n\n<pre>${escapeHtml(body)}</pre>`;
}

export function formatToolUpdateHtml({ workspaceLabel, toolName, args = {}, error = '' }) {
  const tag = formatWorkspaceTag(workspaceLabel);
  const name = String(toolName || 'tool');
  let detail = '';

  if (args.CommandLine || args.command || args.cmd) {
    detail = truncateText(String(args.CommandLine ?? args.command ?? args.cmd).trim(), 140);
  } else if (args.Path || args.TargetFile || args.AbsolutePath || args.file_path) {
    detail = String(args.Path ?? args.TargetFile ?? args.AbsolutePath ?? args.file_path).trim();
  } else if (args.query) {
    detail = truncateText(String(args.query).trim(), 120);
  } else if (args.Role || args.TypeName) {
    detail = [args.TypeName, args.Role].filter(Boolean).join(': ');
  } else if (args.Description) {
    detail = truncateText(String(args.Description).trim(), 120);
  }

  const icon = error ? '⚠️' : '🔧';
  const statusSuffix = error ? ` — <b>Error:</b> <code>${escapeHtml(truncateText(error, 180))}</code>` : '';
  const detailPart = detail ? `: <code>${escapeHtml(detail)}</code>` : '';
  return `${icon} <code>${escapeHtml(name)}</code>${tag}${detailPart}${statusSuffix}`;
}

export function formatStopErrorHtml({ workspaceLabel, terminationReason, error }) {
  const tag = formatWorkspaceTag(workspaceLabel);
  const reason = escapeHtml(terminationReason || 'ERROR');
  const errDetail = error ? `\n<pre>${escapeHtml(truncateText(error, 1800))}</pre>` : '';
  return `🛑 <b>Agent Stopped (${reason})</b>${tag}${errDetail}`;
}

export function buildInlineKeyboard(requestId, grantSuggestion = null) {
  const row1 = [
    { text: '✅ Approve', callback_data: `ag:${requestId}:approve` },
    { text: '❌ Deny', callback_data: `ag:${requestId}:deny` },
  ];

  const row2 = [];
  if (grantSuggestion?.buttonLabel) {
    const label = grantSuggestion.buttonLabel.length > 38
      ? `${grantSuggestion.buttonLabel.slice(0, 35)}…`
      : grantSuggestion.buttonLabel;
    row2.push({ text: label, callback_data: `ag:${requestId}:session` });
  }
  row2.push({ text: '🖥 Ask in IDE', callback_data: `ag:${requestId}:ide` });

  return { inline_keyboard: [row1, row2] };
}

function iconForPermissionKind(kind = '', optionId = '') {
  const k = String(kind || optionId).toLowerCase();
  if (k.includes('allow_always') || k.includes('always')) return '🔓';
  if (k.includes('allow') || k.includes('approve')) return '✅';
  if (k.includes('reject') || k.includes('deny') || k.includes('cancel')) return '❌';
  return '🔘';
}

export function formatAcpPermissionHtml({ workspaceLabel, toolCall = {}, resolution = null }) {
  const toolName = String(toolCall.name || toolCall.kind || 'tool');
  const title = String(toolCall.title || '').trim();
  const args = toolCall.args ?? toolCall.rawInput ?? {};

  const lines = [
    `🛡 <b>Permission Required</b>${formatWorkspaceTag(workspaceLabel)}`,
    `<b>Tool:</b> <code>${escapeHtml(toolName)}</code>`,
  ];

  const summary = String(args.toolSummary ?? args.description ?? '').trim();
  if (summary) {
    lines.push(`<b>Summary:</b> ${escapeHtml(summary)}`);
  }

  const cmd = String(args.CommandLine ?? args.command ?? args.cmd ?? '').trim();
  const filePath = String(
    args.Path ?? args.TargetFile ?? args.AbsolutePath ?? args.file_path ?? ''
  ).trim();
  const preview = String(args.Replacement ?? args.Content ?? '').trim();

  if (cmd) {
    lines.push('', `<pre>${escapeHtml(truncateText(cmd, 2200))}</pre>`);
  } else if (filePath) {
    lines.push(`<b>Path:</b> <code>${escapeHtml(filePath)}</code>`);
    if (preview) {
      lines.push('', `<pre>${escapeHtml(truncateText(preview, 1200))}</pre>`);
    }
  } else if (title && title !== toolName) {
    lines.push('', `<pre>${escapeHtml(truncateText(title, 1800))}</pre>`);
  } else if (args && typeof args === 'object' && Object.keys(args).length > 0) {
    lines.push('', `<pre>${escapeHtml(truncateText(JSON.stringify(args, null, 2), 1400))}</pre>`);
  }

  lines.push('');
  if (!resolution) {
    lines.push('<i>Tap a button below, or reply to this message with instructions to deny &amp; guide the agent.</i>');
  } else {
    const timeStr = new Date().toLocaleTimeString('en-GB', { hour12: false });
    if (resolution.cancelled) {
      lines.push(`🚫 <b>Cancelled</b> at ${timeStr}`);
    } else if (resolution.feedback) {
      lines.push(
        `❌ <b>${escapeHtml(resolution.optionName || 'Denied')}</b> at ${timeStr}\n` +
        `<b>Feedback:</b> <i>${escapeHtml(truncateText(resolution.feedback, 300))}</i>`
      );
    } else if (resolution.sessionEditGrant) {
      lines.push(
        `🔓 <b>${escapeHtml(resolution.optionName || 'Allowed all workspace edits (this session)')}</b> at ${timeStr}\n` +
        '<i>Future in-workspace edits in this session will auto-approve. Commands, deletions, sensitive &amp; external files still prompt. Run /mode default to re-lock.</i>'
      );
    } else if (resolution.sessionZoneAGrant) {
      lines.push(
        `⚡ <b>${escapeHtml(resolution.optionName || 'Allowed Zone A commands (this session)')}</b> at ${timeStr}\n` +
        '<i>Future non-destructive Zone A/B commands in this session will auto-approve. Zone C (sudo, rm -rf, force/main push, sensitive files) still prompts. Run /mode default or /autonomy prompt to re-lock.</i>'
      );
    } else {
      const icon = iconForPermissionKind(resolution.optionKind, resolution.optionId);
      lines.push(`${icon} <b>${escapeHtml(resolution.optionName || resolution.optionId || 'Resolved')}</b> at ${timeStr}`);
    }
  }

  return lines.join('\n');
}

export function buildAcpPermissionKeyboard(
  requestId,
  options = [],
  { allowSessionEdits = false, allowSessionZoneA = false } = {}
) {
  const list = Array.isArray(options) ? options : [];
  if (list.length === 0) return null;

  const buttons = list.map((opt, idx) => {
    const icon = iconForPermissionKind(opt.kind, opt.optionId);
    const rawLabel = `${icon} ${String(opt.name || opt.optionId || `Option ${idx + 1}`)}`;
    const text = rawLabel.length > 36 ? `${rawLabel.slice(0, 33)}…` : rawLabel;
    return {
      text,
      callback_data: `ap:${requestId}:${idx}`,
    };
  });

  // Layout 2 buttons per row when compact, or 1 per row for longer labels
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) {
    const pair = buttons.slice(i, i + 2);
    if (pair.length === 2 && pair[0].text.length <= 22 && pair[1].text.length <= 22) {
      rows.push(pair);
    } else {
      for (const b of pair) rows.push([b]);
    }
  }

  if (allowSessionEdits) {
    rows.push([
      {
        text: '🔓 Allow All Edits (This Session)',
        callback_data: `ap:${requestId}:session_edits`,
      },
    ]);
  }

  if (allowSessionZoneA) {
    rows.push([
      {
        text: '⚡ Allow Zone A Commands (This Session)',
        callback_data: `ap:${requestId}:session_zone_a`,
      },
    ]);
  }

  return { inline_keyboard: rows };
}

export function formatAcpQuestionHtml({
  workspaceLabel,
  question,
  questionIndex = 0,
  totalQuestions = 1,
  selectedIndices = [],
  resolvedAnswer = null,
}) {
  const qText = String(question?.question ?? '').trim();
  const options = Array.isArray(question?.options) ? question.options : [];
  const isMulti = Boolean(question?.is_multi_select);
  const progress = totalQuestions > 1 ? ` (${questionIndex + 1}/${totalQuestions})` : '';
  const selectedSet = new Set(selectedIndices);

  const lines = [
    `❓ <b>Next Action / Question${progress}</b>${formatWorkspaceTag(workspaceLabel)}`,
    '',
    `<b>${escapeHtml(qText || 'Choose an option:')}</b>`,
  ];

  options.forEach((opt, idx) => {
    const marker = isMulti
      ? (selectedSet.has(idx) ? '☑️' : '⬜')
      : `${idx + 1}.`;
    lines.push(`${marker} ${escapeHtml(String(opt))}`);
  });

  lines.push('');
  if (resolvedAnswer != null) {
    lines.push(`✅ <b>Selected:</b> <code>${escapeHtml(truncateText(String(resolvedAnswer), 300))}</code>`);
  } else if (isMulti) {
    lines.push('<i>Toggle options below, then tap Submit — or reply with custom text.</i>');
  } else {
    lines.push('<i>Tap an option below, or reply with your own custom text.</i>');
  }

  return truncateText(lines.join('\n'), 4000);
}

export function buildAcpQuestionKeyboard(questionId, question, selectedIndices = []) {
  const options = Array.isArray(question?.options) ? question.options : [];
  const isMulti = Boolean(question?.is_multi_select);
  const selectedSet = new Set(selectedIndices);
  const rows = [];

  options.forEach((opt, idx) => {
    const raw = String(opt).trim();
    const prefix = isMulti
      ? (selectedSet.has(idx) ? '☑️ ' : '⬜ ')
      : `${idx + 1}. `;
    const maxLen = 58 - prefix.length;
    const clipped = raw.length > maxLen ? `${raw.slice(0, maxLen - 1)}…` : raw;
    rows.push([
      {
        text: `${prefix}${clipped}`,
        callback_data: `aq:${questionId}:${idx}`,
      },
    ]);
  });

  if (isMulti) {
    rows.push([
      {
        text: `✅ Submit (${selectedSet.size} selected)`,
        callback_data: `aq:${questionId}:submit`,
      },
    ]);
  }

  return { inline_keyboard: rows };
}

export function formatAcpWorkingHtml({
  workspaceLabel,
  currentTool = '',
  counts = {},
  failedCount = 0,
  elapsedSec = 0,
}) {
  const tag = formatWorkspaceTag(workspaceLabel);
  const parts = [];
  if (counts.read) parts.push(`${counts.read} read${counts.read === 1 ? '' : 's'}`);
  if (counts.edit) parts.push(`${counts.edit} edit${counts.edit === 1 ? '' : 's'}`);
  if (counts.execute) parts.push(`${counts.execute} cmd${counts.execute === 1 ? '' : 's'}`);
  if (counts.other) parts.push(`${counts.other} other`);
  if (failedCount) parts.push(`⚠️ ${failedCount} error${failedCount === 1 ? '' : 's'}`);

  const lines = [`⏳ <b>Working…</b>${tag}${elapsedSec >= 5 ? ` <i>(${elapsedSec}s)</i>` : ''}`];
  if (currentTool) {
    lines.push(`🔧 <code>${escapeHtml(truncateText(currentTool, 140))}</code>`);
  }
  if (parts.length > 0) {
    lines.push(`📊 ${escapeHtml(parts.join(' · '))}`);
  }
  return lines.join('\n');
}

export function formatVoiceTranscriptHtml({
  workspaceLabel = '',
  transcript = '',
  duration = 0,
  engine = '',
} = {}) {
  const tag = formatWorkspaceTag(workspaceLabel);
  const metaParts = [];
  if (duration > 0) {
    const total = Math.round(duration);
    metaParts.push(total >= 60 ? `${Math.floor(total / 60)}m ${total % 60}s` : `${total}s`);
  }
  if (engine) {
    metaParts.push(engine);
  }
  const metaSuffix = metaParts.length > 0 ? ` <i>(${escapeHtml(metaParts.join(' · '))})</i>` : '';
  const body = truncateText(String(transcript ?? '').trim(), 3400);
  return `🎙️ <b>Transcript</b>${tag}${metaSuffix}\n<i>${escapeHtml(body)}</i>`;
}

function isLocalUriFallbackError(err) {
  if (!err || err.statusCode !== 400) return false;
  const msg = String(err.message || '');
  return /failed to get HTTP URL content|wrong file identifier|wrong remote file identifier|file not found|can't open|can't find real file path|can't find file|wrong file path|failed to get local file|no such file|invalid file/i.test(
    msg
  );
}

/**
 * Best-effort local video metadata probe (`width`, `height`, `duration`) via `ffprobe`
 * so Telegram Bot API `sendVideo` preserves native vertical (`9:16`) / horizontal aspect ratios
 * instead of collapsing vertical clips into a square `1:1` preview box (`REQ-ACP-014`).
 */
export function probeVideoMetadata(filePath = '') {
  if (!filePath) return {};
  const candidates = ['ffprobe', path.join(os.homedir(), '.local', 'bin', 'ffprobe')];
  for (const bin of candidates) {
    try {
      const raw = execFileSync(
        bin,
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=width,height:stream_tags=rotate:stream_side_data=rotation:format=duration',
          '-of',
          'json',
          filePath,
        ],
        { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      const parsed = JSON.parse(raw || '{}');
      const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : null;
      let width = Number(stream?.width || 0);
      let height = Number(stream?.height || 0);
      const rotTag = Number(stream?.tags?.rotate ?? 0);
      const rotSide = Array.isArray(stream?.side_data_list)
        ? Number(stream.side_data_list.find((d) => d?.rotation != null)?.rotation ?? 0)
        : 0;
      const rotation = Math.abs(rotTag || rotSide) % 360;
      if ((rotation === 90 || rotation === 270) && width > 0 && height > 0) {
        [width, height] = [height, width];
      }
      const duration = Math.round(Number(parsed?.format?.duration || 0));
      const out = {};
      if (Number.isFinite(width) && width > 0) out.width = width;
      if (Number.isFinite(height) && height > 0) out.height = height;
      if (Number.isFinite(duration) && duration > 0) out.duration = duration;
      return out;
    } catch {
      // Try next candidate or fail-soft when ffprobe is unavailable / mock file
    }
  }
  return {};
}

export function createTelegramClient(
  botToken,
  {
    fetchImpl = globalThis.fetch,
    apiBase = DEFAULT_TELEGRAM_API_BASE,
    localMode = false,
    localFileRoots = [],
    maxUploadBytes = null,
    downloadTimeoutMs = null,
    uploadTimeoutMs = null,
    rootDir = '',
  } = {}
) {
  if (!botToken) {
    throw new Error('TELEGRAM_BOT_TOKEN is missing');
  }

  const baseCheck = validateTelegramApiBase(apiBase);
  if (!baseCheck.ok) {
    const err = new Error(baseCheck.message);
    err.code = baseCheck.reason;
    throw err;
  }

  const resolvedApiBase = baseCheck.apiBase;
  const isCloud = baseCheck.isCloud;
  const isCustomApiBase = baseCheck.isCustomApiBase;
  const isLoopback = baseCheck.isLoopback;
  const useLocalMode = Boolean(localMode) && isCustomApiBase;
  const normalizedLocalRoots = Array.isArray(localFileRoots)
    ? localFileRoots.map((r) => String(r ?? '').trim()).filter(Boolean)
    : [];

  const uploadCeiling = isCustomApiBase
    ? TELEGRAM_LOCAL_MAX_UPLOAD_BYTES
    : TELEGRAM_CLOUD_MAX_UPLOAD_BYTES;
  const parsedMaxUpload = Number(maxUploadBytes);
  const clientMaxUploadBytes =
    Number.isFinite(parsedMaxUpload) && parsedMaxUpload > 0
      ? Math.min(uploadCeiling, Math.floor(parsedMaxUpload))
      : uploadCeiling;

  const parsedDownloadTimeout = Number(downloadTimeoutMs);
  const defaultDownloadTimeoutMs =
    Number.isFinite(parsedDownloadTimeout) && parsedDownloadTimeout > 0
      ? Math.floor(parsedDownloadTimeout)
      : isCustomApiBase
        ? DEFAULT_LOCAL_DOWNLOAD_TIMEOUT_MS
        : DEFAULT_CLOUD_DOWNLOAD_TIMEOUT_MS;

  const parsedUploadTimeout = Number(uploadTimeoutMs);
  const defaultUploadTimeoutMs =
    Number.isFinite(parsedUploadTimeout) && parsedUploadTimeout > 0
      ? Math.floor(parsedUploadTimeout)
      : isCustomApiBase
        ? DEFAULT_LOCAL_UPLOAD_TIMEOUT_MS
        : DEFAULT_CLOUD_UPLOAD_TIMEOUT_MS;

  async function callApi(method, body = {}, timeoutMs = 10_000, attempt = 0) {
    const url = `${resolvedApiBase}/bot${botToken}/${method}`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    let payload;
    try {
      payload = await res.json();
    } catch {
      throw new Error(`Telegram ${method} returned non-JSON response (HTTP ${res.status})`);
    }

    if ((res.status === 429 || payload?.error_code === 429) && attempt < 2) {
      const retryAfterSec = Math.min(Number(payload?.parameters?.retry_after ?? 1), 5);
      await sleep(Math.max(0.2, retryAfterSec) * 1000);
      return callApi(method, body, timeoutMs, attempt + 1);
    }

    if (!res.ok || !payload?.ok) {
      const err = new Error(payload?.description || `Telegram ${method} failed (HTTP ${res.status})`);
      err.statusCode = res.status;
      err.errorCode = payload?.error_code;
      throw err;
    }

    return payload.result;
  }

  function resolveUploadSource({ filePath, buffer, fileName, maxBytes = clientMaxUploadBytes }) {
    let sizeBytes = 0;
    let fileBuffer = null;
    let canonicalPath = '';

    if (buffer != null) {
      fileBuffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      sizeBytes = fileBuffer.length;
    } else if (filePath) {
      canonicalPath = resolveCanonicalPath(filePath);
      const stat = fs.statSync(canonicalPath);
      if (!stat.isFile()) {
        throw new Error(`Upload path is not a regular file: ${filePath}`);
      }
      sizeBytes = stat.size;
    } else {
      throw new Error('Missing filePath or buffer for Telegram upload');
    }

    if (sizeBytes === 0) {
      const err = new Error('Cannot upload empty file (0 bytes) to Telegram');
      err.code = 'EMPTY_FILE';
      throw err;
    }

    const effectiveMax = Math.min(clientMaxUploadBytes, Number(maxBytes) || clientMaxUploadBytes);
    if (sizeBytes > effectiveMax) {
      const mbActual = (sizeBytes / (1024 * 1024)).toFixed(1);
      const mbLimit = (effectiveMax / (1024 * 1024)).toFixed(1);
      const err = new Error(
        `File exceeds Telegram upload limit (${mbActual} MiB > ${mbLimit} MiB)`
      );
      err.code = 'FILE_TOO_LARGE';
      throw err;
    }

    const resolvedName = String(fileName || (filePath ? path.basename(filePath) : 'file')).trim() || 'file';
    return { fileBuffer, canonicalPath, sizeBytes, fileName: resolvedName };
  }

  async function createUploadBlob({ fileBuffer, canonicalPath, mimeType }) {
    const type = mimeType || 'application/octet-stream';
    if (fileBuffer != null) {
      return new Blob([fileBuffer], { type });
    }
    if (typeof fs.openAsBlob === 'function') {
      return fs.openAsBlob(canonicalPath, { type });
    }
    return new Blob([fs.readFileSync(canonicalPath)], { type });
  }

  async function callMultipartApi(
    method,
    {
      fileField,
      fileBuffer = null,
      canonicalPath = '',
      fileName,
      mimeType = 'application/octet-stream',
      fields = {},
      timeoutMs = defaultUploadTimeoutMs,
    },
    attempt = 0
  ) {
    const url = `${resolvedApiBase}/bot${botToken}/${method}`;
    const form = new FormData();
    for (const [key, val] of Object.entries(fields)) {
      if (val !== undefined && val !== null) {
        form.append(key, String(val));
      }
    }
    const blob = await createUploadBlob({ fileBuffer, canonicalPath, mimeType });
    form.append(fileField, blob, fileName || 'file');

    const res = await fetchImpl(url, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });

    let payload;
    try {
      payload = await res.json();
    } catch {
      throw new Error(`Telegram ${method} returned non-JSON response (HTTP ${res.status})`);
    }

    if ((res.status === 429 || payload?.error_code === 429) && attempt < 2) {
      const retryAfterSec = Math.min(Number(payload?.parameters?.retry_after ?? 1), 5);
      await sleep(Math.max(0.2, retryAfterSec) * 1000);
      return callMultipartApi(
        method,
        { fileField, fileBuffer, canonicalPath, fileName, mimeType, fields, timeoutMs },
        attempt + 1
      );
    }

    if (!res.ok || !payload?.ok) {
      const err = new Error(payload?.description || `Telegram ${method} failed (HTTP ${res.status})`);
      err.statusCode = res.status;
      err.errorCode = payload?.error_code;
      throw err;
    }

    return payload.result;
  }

  async function callLocalUriMediaApi(method, { fileField, canonicalPath, fields = {}, timeoutMs }) {
    const body = {
      ...fields,
      [fileField]: pathToFileURL(canonicalPath).href,
    };
    if (body.message_thread_id != null) {
      body.message_thread_id = Number(body.message_thread_id);
    }
    if (body.disable_notification === 'true') {
      body.disable_notification = true;
    }
    if (body.supports_streaming === 'true') {
      body.supports_streaming = true;
    }
    if (body.disable_content_type_detection === 'true') {
      body.disable_content_type_detection = true;
    }
    return callApi(method, body, timeoutMs);
  }

  async function sendMultipartMedia(
    method,
    fileField,
    {
      chatId,
      messageThreadId = null,
      filePath = '',
      buffer = null,
      fileName = '',
      mimeType = 'application/octet-stream',
      caption = '',
      parseMode = 'HTML',
      disableNotification = false,
      extraFields = {},
      timeoutMs = null,
      maxBytes = clientMaxUploadBytes,
    } = {}
  ) {
    const {
      fileBuffer,
      canonicalPath,
      fileName: resolvedFileName,
    } = resolveUploadSource({
      filePath,
      buffer,
      fileName,
      maxBytes,
    });
    const effectiveTimeout =
      Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Math.max(Number(timeoutMs), defaultUploadTimeoutMs)
        : defaultUploadTimeoutMs;
    const captionText = String(caption ?? '').trim();
    const baseFields = {
      chat_id: String(chatId),
      ...(messageThreadId != null ? { message_thread_id: String(Number(messageThreadId)) } : {}),
      ...(disableNotification ? { disable_notification: 'true' } : {}),
      ...extraFields,
    };
    const fields = {
      ...baseFields,
      ...(captionText
        ? {
            caption: truncateText(captionText, TELEGRAM_MAX_CAPTION_CHARS),
            ...(parseMode ? { parse_mode: parseMode } : {}),
          }
        : {}),
    };

    const dispatch = async (activeFields) => {
      if (useLocalMode && canonicalPath && fileBuffer == null) {
        try {
          return await callLocalUriMediaApi(method, {
            fileField,
            canonicalPath,
            fields: activeFields,
            timeoutMs: effectiveTimeout,
          });
        } catch (err) {
          if (!isLocalUriFallbackError(err)) {
            throw err;
          }
          // Local Bot API Server could not read host path (e.g. isolated container) -> stream via multipart
        }
      }

      return callMultipartApi(method, {
        fileField,
        fileBuffer,
        canonicalPath,
        fileName: resolvedFileName,
        mimeType,
        fields: activeFields,
        timeoutMs: effectiveTimeout,
      });
    };

    try {
      return await dispatch(fields);
    } catch (err) {
      if (
        captionText &&
        parseMode &&
        err?.statusCode === 400 &&
        /can't parse entities/i.test(err.message)
      ) {
        return dispatch({
          ...baseFields,
          caption: truncateText(stripHtmlTags(captionText), TELEGRAM_MAX_CAPTION_CHARS),
        });
      }
      throw err;
    }
  }

  return {
    meta: {
      apiBase: resolvedApiBase,
      isCloud,
      isCustomApiBase,
      isLoopback,
      localMode: useLocalMode,
      localFileRoots: normalizedLocalRoots,
      maxUploadBytes: clientMaxUploadBytes,
      downloadTimeoutMs: defaultDownloadTimeoutMs,
      uploadTimeoutMs: defaultUploadTimeoutMs,
    },

    getMe() {
      return callApi('getMe', {}, 8_000);
    },

    logOut() {
      return callApi('logOut', {}, 15_000);
    },

    close() {
      return callApi('close', {}, 15_000);
    },

    getChat({ chatId }) {
      return callApi('getChat', { chat_id: chatId }, 8_000);
    },

    createForumTopic({ chatId, name, iconColor, iconCustomEmojiId }) {
      const cleanEmojiId = String(iconCustomEmojiId ?? '').trim();
      return callApi('createForumTopic', {
        chat_id: chatId,
        name: String(name ?? 'Project').slice(0, 128),
        ...(iconColor != null ? { icon_color: Number(iconColor) } : {}),
        ...(cleanEmojiId ? { icon_custom_emoji_id: cleanEmojiId } : {}),
      }, 10_000);
    },

    async sendMessage({
      chatId,
      messageThreadId = null,
      html,
      replyMarkup,
      replyToMessageId = null,
      disableNotification = false,
    }) {
      const threadField = messageThreadId != null ? { message_thread_id: Number(messageThreadId) } : {};
      const replyField =
        replyToMessageId != null && Number.isFinite(Number(replyToMessageId))
          ? {
              reply_to_message_id: Number(replyToMessageId),
              allow_sending_without_reply: true,
            }
          : {};
      const baseBody = {
        chat_id: chatId,
        ...threadField,
        ...replyField,
        text: html,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(disableNotification ? { disable_notification: true } : {}),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      };

      try {
        return await callApi('sendMessage', baseBody, 10_000);
      } catch (err) {
        if (err?.statusCode === 400 && /can't parse entities/i.test(err.message)) {
          return callApi('sendMessage', {
            chat_id: chatId,
            ...threadField,
            ...replyField,
            text: truncateText(stripHtmlTags(html), 4090),
            disable_web_page_preview: true,
            ...(disableNotification ? { disable_notification: true } : {}),
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          }, 10_000);
        }
        throw err;
      }
    },

    async editMessageText({ chatId, messageId, html, replyMarkup }) {
      const body = {
        chat_id: chatId,
        message_id: messageId,
        text: html,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
      };
      try {
        return await callApi('editMessageText', body, 8_000);
      } catch (err) {
        if (err?.statusCode === 400 && /message is not modified/i.test(err.message)) {
          return { message_id: messageId };
        }
        if (err?.statusCode === 400 && /can't parse entities/i.test(err.message)) {
          return callApi('editMessageText', {
            chat_id: chatId,
            message_id: messageId,
            text: truncateText(stripHtmlTags(html), 4090),
            disable_web_page_preview: true,
            ...(replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
          }, 8_000);
        }
        throw err;
      }
    },

    deleteMessage({ chatId, messageId }) {
      return callApi('deleteMessage', {
        chat_id: chatId,
        message_id: messageId,
      }, 6_000);
    },

    async sendMessageDraft({ chatId, messageThreadId = null, draftId, html }) {
      const threadField = messageThreadId != null ? { message_thread_id: Number(messageThreadId) } : {};
      const numericDraftId = Number(draftId);
      const safeDraftId =
        Number.isInteger(numericDraftId) && numericDraftId !== 0 ? numericDraftId : 1;
      const body = {
        chat_id: chatId,
        ...threadField,
        draft_id: safeDraftId,
        text: html,
        parse_mode: 'HTML',
      };
      try {
        return await callApi('sendMessageDraft', body, 6_000);
      } catch (err) {
        if (err?.statusCode === 400 && /can't parse entities/i.test(err.message)) {
          return callApi('sendMessageDraft', {
            chat_id: chatId,
            ...threadField,
            draft_id: safeDraftId,
            text: truncateText(stripHtmlTags(html), 4090),
          }, 6_000);
        }
        throw err;
      }
    },

    sendChatAction({ chatId, messageThreadId = null, action = 'typing' }) {
      const threadField = messageThreadId != null ? { message_thread_id: Number(messageThreadId) } : {};
      return callApi('sendChatAction', {
        chat_id: chatId,
        ...threadField,
        action,
      }, 6_000);
    },

    setMyCommands({ commands }) {
      return callApi('setMyCommands', { commands }, 8_000);
    },

    sendDocument({
      chatId,
      messageThreadId = null,
      filePath = '',
      buffer = null,
      fileName = '',
      mimeType = 'application/octet-stream',
      caption = '',
      parseMode = 'HTML',
      disableNotification = false,
      disableContentTypeDetection = false,
      timeoutMs = null,
      maxBytes = clientMaxUploadBytes,
    }) {
      return sendMultipartMedia('sendDocument', 'document', {
        chatId,
        messageThreadId,
        filePath,
        buffer,
        fileName,
        mimeType,
        caption,
        parseMode,
        disableNotification,
        extraFields: disableContentTypeDetection
          ? { disable_content_type_detection: 'true' }
          : {},
        timeoutMs,
        maxBytes,
      });
    },

    sendPhoto({
      chatId,
      messageThreadId = null,
      filePath = '',
      buffer = null,
      fileName = '',
      mimeType = 'image/jpeg',
      caption = '',
      parseMode = 'HTML',
      disableNotification = false,
      timeoutMs = null,
      maxBytes = TELEGRAM_MAX_PHOTO_BYTES,
    }) {
      return sendMultipartMedia('sendPhoto', 'photo', {
        chatId,
        messageThreadId,
        filePath,
        buffer,
        fileName,
        mimeType,
        caption,
        parseMode,
        disableNotification,
        timeoutMs,
        maxBytes,
      });
    },

    sendVideo({
      chatId,
      messageThreadId = null,
      filePath = '',
      buffer = null,
      fileName = '',
      mimeType = 'video/mp4',
      caption = '',
      parseMode = 'HTML',
      width = null,
      height = null,
      duration = null,
      supportsStreaming = true,
      disableNotification = false,
      timeoutMs = 120_000,
      maxBytes = clientMaxUploadBytes,
    }) {
      const probed =
        filePath && (width == null || height == null || duration == null)
          ? probeVideoMetadata(filePath)
          : {};
      const finalWidth = Number(width ?? probed.width ?? 0);
      const finalHeight = Number(height ?? probed.height ?? 0);
      const finalDuration = Math.round(Number(duration ?? probed.duration ?? 0));
      const extraFields = {
        ...(supportsStreaming ? { supports_streaming: 'true' } : {}),
        ...(Number.isFinite(finalWidth) && finalWidth > 0 ? { width: String(finalWidth) } : {}),
        ...(Number.isFinite(finalHeight) && finalHeight > 0 ? { height: String(finalHeight) } : {}),
        ...(Number.isFinite(finalDuration) && finalDuration > 0
          ? { duration: String(finalDuration) }
          : {}),
      };
      return sendMultipartMedia('sendVideo', 'video', {
        chatId,
        messageThreadId,
        filePath,
        buffer,
        fileName,
        mimeType,
        caption,
        parseMode,
        disableNotification,
        extraFields,
        timeoutMs,
        maxBytes,
      });
    },

    sendAudio({
      chatId,
      messageThreadId = null,
      filePath = '',
      buffer = null,
      fileName = '',
      mimeType = 'audio/mpeg',
      caption = '',
      parseMode = 'HTML',
      title = '',
      performer = '',
      disableNotification = false,
      timeoutMs = 90_000,
      maxBytes = clientMaxUploadBytes,
    }) {
      const extraFields = {};
      if (title) extraFields.title = String(title);
      if (performer) extraFields.performer = String(performer);
      return sendMultipartMedia('sendAudio', 'audio', {
        chatId,
        messageThreadId,
        filePath,
        buffer,
        fileName,
        mimeType,
        caption,
        parseMode,
        disableNotification,
        extraFields,
        timeoutMs,
        maxBytes,
      });
    },

    getFile({ fileId }) {
      const timeoutMs = isCustomApiBase ? Math.max(30_000, defaultDownloadTimeoutMs) : 10_000;
      return callApi('getFile', { file_id: fileId }, timeoutMs);
    },

    async downloadFileToPath({
      filePath,
      destPath,
      maxBytes = null,
      timeoutMs = defaultDownloadTimeoutMs,
    }) {
      const rawPath = String(filePath ?? '').trim();
      if (!rawPath) {
        throw new Error('Telegram filePath is empty');
      }
      if (!destPath) {
        throw new Error('Destination path is required for downloadFileToPath');
      }

      const cap = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : 0;

      // Local Bot API Server `--local` mode returns an absolute path on disk
      if ((useLocalMode || isCustomApiBase) && path.isAbsolute(rawPath)) {
        const check = validateLocalTelegramFilePath(rawPath, {
          localFileRoots: normalizedLocalRoots,
          rootDir,
        });
        if (!check.ok) {
          const err = new Error(check.message);
          err.code = 'LOCAL_FILE_BLOCKED';
          err.reason = check.reason;
          throw err;
        }
        if (cap > 0 && check.sizeBytes > cap) {
          const err = new Error(
            `File exceeds download limit (${(check.sizeBytes / (1024 * 1024)).toFixed(1)} MiB > ${(cap / (1024 * 1024)).toFixed(1)} MiB)`
          );
          err.code = 'FILE_TOO_LARGE';
          err.bytes = check.sizeBytes;
          throw err;
        }

        await pipeline(
          fs.createReadStream(check.canonicalPath),
          fs.createWriteStream(destPath, { mode: 0o600 })
        );
        return { filePath: destPath, bytes: check.sizeBytes, via: 'local_copy' };
      }

      const cleanRel = rawPath.replace(/^\/+/, '');
      const url = `${resolvedApiBase}/file/bot${botToken}/${cleanRel}`;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        throw new Error(`Telegram file download failed (HTTP ${res.status})`);
      }

      const contentLength = Number(res.headers?.get?.('content-length') ?? 0);
      if (cap > 0 && Number.isFinite(contentLength) && contentLength > cap) {
        try {
          await res.body?.cancel?.();
        } catch {
          // Ignore stream cancel error
        }
        const err = new Error(
          `File exceeds download limit (${(contentLength / (1024 * 1024)).toFixed(1)} MiB > ${(cap / (1024 * 1024)).toFixed(1)} MiB)`
        );
        err.code = 'FILE_TOO_LARGE';
        err.bytes = contentLength;
        throw err;
      }

      if (res.body && typeof res.body.getReader === 'function') {
        let downloaded = 0;
        const limiter = new Transform({
          transform(chunk, _encoding, callback) {
            downloaded += chunk.length;
            if (cap > 0 && downloaded > cap) {
              const err = new Error(
                `File exceeds download limit (${(downloaded / (1024 * 1024)).toFixed(1)} MiB > ${(cap / (1024 * 1024)).toFixed(1)} MiB)`
              );
              err.code = 'FILE_TOO_LARGE';
              err.bytes = downloaded;
              callback(err);
              return;
            }
            callback(null, chunk);
          },
        });

        try {
          await pipeline(
            Readable.fromWeb(res.body),
            limiter,
            fs.createWriteStream(destPath, { mode: 0o600 })
          );
          return { filePath: destPath, bytes: downloaded, via: 'http_stream' };
        } catch (err) {
          try {
            fs.rmSync(destPath, { force: true });
          } catch {
            // Ignore partial cleanup error
          }
          throw err;
        }
      }

      const buf = Buffer.from(await res.arrayBuffer());
      if (cap > 0 && buf.length > cap) {
        const err = new Error(
          `File exceeds download limit (${(buf.length / (1024 * 1024)).toFixed(1)} MiB > ${(cap / (1024 * 1024)).toFixed(1)} MiB)`
        );
        err.code = 'FILE_TOO_LARGE';
        err.bytes = buf.length;
        throw err;
      }
      fs.writeFileSync(destPath, buf, { mode: 0o600 });
      return { filePath: destPath, bytes: buf.length, via: 'http_buffer' };
    },

    async downloadFileBuffer({
      filePath,
      maxBytes = null,
      timeoutMs = defaultDownloadTimeoutMs,
    }) {
      const rawPath = String(filePath ?? '').trim();
      const cap = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : 0;

      if ((useLocalMode || isCustomApiBase) && path.isAbsolute(rawPath)) {
        const check = validateLocalTelegramFilePath(rawPath, {
          localFileRoots: normalizedLocalRoots,
          rootDir,
        });
        if (!check.ok) {
          const err = new Error(check.message);
          err.code = 'LOCAL_FILE_BLOCKED';
          err.reason = check.reason;
          throw err;
        }
        if (cap > 0 && check.sizeBytes > cap) {
          const err = new Error(
            `File exceeds download limit (${(check.sizeBytes / (1024 * 1024)).toFixed(1)} MiB > ${(cap / (1024 * 1024)).toFixed(1)} MiB)`
          );
          err.code = 'FILE_TOO_LARGE';
          err.bytes = check.sizeBytes;
          throw err;
        }
        return fs.promises.readFile(check.canonicalPath);
      }

      const cleanRel = rawPath.replace(/^\/+/, '');
      const url = `${resolvedApiBase}/file/bot${botToken}/${cleanRel}`;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        throw new Error(`Telegram file download failed (HTTP ${res.status})`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (cap > 0 && buf.length > cap) {
        const err = new Error(
          `File exceeds download limit (${(buf.length / (1024 * 1024)).toFixed(1)} MiB > ${(cap / (1024 * 1024)).toFixed(1)} MiB)`
        );
        err.code = 'FILE_TOO_LARGE';
        err.bytes = buf.length;
        throw err;
      }
      return buf;
    },

    answerCallbackQuery({ callbackQueryId, text, showAlert = false }) {
      return callApi('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        text,
        show_alert: showAlert,
      }, 6_000);
    },

    getUpdates({
      offset,
      timeoutSeconds = 4,
      allowedUpdates = ['callback_query', 'message', 'my_chat_member'],
    }) {
      return callApi('getUpdates', {
        ...(offset != null ? { offset } : {}),
        timeout: timeoutSeconds,
        allowed_updates: allowedUpdates,
      }, (timeoutSeconds + 8) * 1000);
    },
  };
}

/**
 * Constructs a Telegram Bot API client honoring `config.telegram` (`apiBase`, `localMode`,
 * `localFileRoots`, timeouts, and active upload ceiling) (`REQ-ACP-015`).
 */
export function createTelegramClientFromConfig(config = {}, overrides = {}) {
  const tg = config.telegram ?? {};
  return createTelegramClient(overrides.botToken ?? config.botToken, {
    fetchImpl: overrides.fetchImpl ?? globalThis.fetch,
    apiBase: overrides.apiBase ?? tg.apiBase ?? DEFAULT_TELEGRAM_API_BASE,
    localMode: overrides.localMode ?? Boolean(tg.localMode),
    localFileRoots: overrides.localFileRoots ?? tg.localFileRoots ?? [],
    maxUploadBytes: overrides.maxUploadBytes ?? tg.maxUploadBytes ?? config.outbound?.maxBytes ?? null,
    downloadTimeoutMs: overrides.downloadTimeoutMs ?? tg.downloadTimeoutMs ?? null,
    uploadTimeoutMs: overrides.uploadTimeoutMs ?? tg.uploadTimeoutMs ?? null,
    rootDir: overrides.rootDir ?? config.rootDir ?? '',
  });
}
