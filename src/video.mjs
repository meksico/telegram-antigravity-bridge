import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatBytesCompact, formatDurationCompact } from './voice.mjs';

export const DEFAULT_VIDEO_MAX_BYTES = 20 * 1024 * 1024; // Standard Telegram Bot API 20 MiB download cap
export const DEFAULT_VIDEO_MAX_DURATION_SECONDS = 300; // 5 minutes

const VIDEO_MIME_TO_EXT = {
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'video/matroska': '.mkv',
  'video/x-m4v': '.m4v',
  'video/x-msvideo': '.avi',
  'video/mpeg': '.mpeg',
  'video/3gpp': '.3gp',
  'video/ogg': '.ogv',
};

const VIDEO_EXT_TO_MIME = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.m4v': 'video/mp4',
  '.avi': 'video/x-msvideo',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
  '.3gp': 'video/3gpp',
  '.ogv': 'video/ogg',
};

export function normalizeVideoMimeType(mimeType = '', fileName = '') {
  const base = String(mimeType ?? '').split(';')[0].trim().toLowerCase();
  if (base && base.startsWith('video/')) {
    return base;
  }
  const ext = path.extname(String(fileName ?? '').trim().toLowerCase());
  if (ext && VIDEO_EXT_TO_MIME[ext]) {
    return VIDEO_EXT_TO_MIME[ext];
  }
  return 'video/mp4';
}

export function extensionForVideoMimeType(mimeType = '', fileName = '') {
  const normalized = normalizeVideoMimeType(mimeType, fileName);
  if (VIDEO_MIME_TO_EXT[normalized]) {
    return VIDEO_MIME_TO_EXT[normalized];
  }
  const ext = path.extname(String(fileName ?? '').trim().toLowerCase());
  if (ext && VIDEO_EXT_TO_MIME[ext]) {
    return ext;
  }
  return '.mp4';
}

export function isVideoDocument(doc) {
  if (!doc || typeof doc !== 'object' || !doc.file_id) return false;
  const baseMime = String(doc.mime_type ?? '').split(';')[0].trim().toLowerCase();
  if (baseMime.startsWith('video/')) return true;
  const ext = path.extname(String(doc.file_name ?? '').trim().toLowerCase());
  return Boolean(ext && VIDEO_EXT_TO_MIME[ext]);
}

/**
 * Extracts normalized Telegram video, video_note (round video), animation, or video document
 * metadata from a Telegram Message object. Returns null if no video payload is present.
 */
export function extractTelegramVideo(msg) {
  if (!msg || typeof msg !== 'object') return null;

  if (msg.video && typeof msg.video === 'object' && msg.video.file_id) {
    const fileName = String(msg.video.file_name ?? '').trim();
    return {
      kind: 'video',
      fileId: String(msg.video.file_id),
      mimeType: normalizeVideoMimeType(msg.video.mime_type, fileName),
      duration: Number.isFinite(Number(msg.video.duration)) ? Math.max(0, Number(msg.video.duration)) : 0,
      fileSize: Number.isFinite(Number(msg.video.file_size)) ? Math.max(0, Number(msg.video.file_size)) : 0,
      width: Number.isFinite(Number(msg.video.width)) ? Math.max(0, Number(msg.video.width)) : 0,
      height: Number.isFinite(Number(msg.video.height)) ? Math.max(0, Number(msg.video.height)) : 0,
      fileName,
    };
  }

  if (msg.video_note && typeof msg.video_note === 'object' && msg.video_note.file_id) {
    const dim = Number.isFinite(Number(msg.video_note.length)) ? Math.max(0, Number(msg.video_note.length)) : 0;
    return {
      kind: 'video_note',
      fileId: String(msg.video_note.file_id),
      mimeType: 'video/mp4',
      duration: Number.isFinite(Number(msg.video_note.duration)) ? Math.max(0, Number(msg.video_note.duration)) : 0,
      fileSize: Number.isFinite(Number(msg.video_note.file_size)) ? Math.max(0, Number(msg.video_note.file_size)) : 0,
      width: dim,
      height: dim,
      fileName: 'video_note.mp4',
    };
  }

  if (msg.animation && typeof msg.animation === 'object' && msg.animation.file_id) {
    const fileName = String(msg.animation.file_name ?? '').trim();
    return {
      kind: 'animation',
      fileId: String(msg.animation.file_id),
      mimeType: normalizeVideoMimeType(msg.animation.mime_type, fileName),
      duration: Number.isFinite(Number(msg.animation.duration)) ? Math.max(0, Number(msg.animation.duration)) : 0,
      fileSize: Number.isFinite(Number(msg.animation.file_size)) ? Math.max(0, Number(msg.animation.file_size)) : 0,
      width: Number.isFinite(Number(msg.animation.width)) ? Math.max(0, Number(msg.animation.width)) : 0,
      height: Number.isFinite(Number(msg.animation.height)) ? Math.max(0, Number(msg.animation.height)) : 0,
      fileName,
    };
  }

  if (isVideoDocument(msg.document)) {
    const doc = msg.document;
    const fileName = String(doc.file_name ?? '').trim();
    return {
      kind: 'video_document',
      fileId: String(doc.file_id),
      mimeType: normalizeVideoMimeType(doc.mime_type, fileName),
      duration: 0,
      fileSize: Number.isFinite(Number(doc.file_size)) ? Math.max(0, Number(doc.file_size)) : 0,
      width: 0,
      height: 0,
      fileName,
    };
  }

  return null;
}

/**
 * Validates incoming Telegram video metadata against enablement, size, and duration guardrails.
 */
export function validateTelegramVideo(videoMeta, videoConfig = {}) {
  if (!videoMeta || !videoMeta.fileId) {
    return { ok: false, reason: 'missing_video', userMessage: 'No video attachment found.' };
  }

  if (videoConfig.enabled === false) {
    return {
      ok: false,
      reason: 'video_disabled',
      userMessage: 'Video processing is disabled in TgSync configuration (TGSYNC_VIDEO_ENABLED=false).',
    };
  }

  const maxBytes =
    Number.isFinite(Number(videoConfig.maxBytes)) && Number(videoConfig.maxBytes) > 0
      ? Number(videoConfig.maxBytes)
      : DEFAULT_VIDEO_MAX_BYTES;
  if (videoMeta.fileSize > 0 && videoMeta.fileSize > maxBytes) {
    const hint =
      maxBytes <= DEFAULT_VIDEO_MAX_BYTES
        ? 'Telegram Bot API limits bot downloads to 20 MB — try compressing/trimming the video or configure a Local Telegram Bot API Server (TELEGRAM_API_BASE).'
        : 'Try trimming/compressing the video or raising TGSYNC_VIDEO_MAX_BYTES.';
    return {
      ok: false,
      reason: 'video_too_large',
      userMessage:
        `Video file is too large (${formatBytesCompact(videoMeta.fileSize)}; max ${formatBytesCompact(maxBytes)}). ` +
        hint,
    };
  }

  const maxDurationSeconds =
    Number.isFinite(Number(videoConfig.maxDurationSeconds)) && Number(videoConfig.maxDurationSeconds) > 0
      ? Number(videoConfig.maxDurationSeconds)
      : DEFAULT_VIDEO_MAX_DURATION_SECONDS;
  if (videoMeta.duration > 0 && videoMeta.duration > maxDurationSeconds) {
    return {
      ok: false,
      reason: 'video_too_long',
      userMessage: `Video is too long (${formatDurationCompact(videoMeta.duration)}; max ${formatDurationCompact(maxDurationSeconds)}).`,
    };
  }

  return { ok: true };
}

function sanitizeVideoFilename(fileName = '', mimeType = 'video/mp4', kind = 'video') {
  const ext = extensionForVideoMimeType(mimeType, fileName);
  const rawBase = path.basename(String(fileName ?? '').trim(), path.extname(String(fileName ?? '').trim()));
  const safeStem = rawBase
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 48);
  const stem = safeStem || (kind === 'video_note' ? 'video_note' : 'video');
  return `${stem}${ext}`;
}

function resolveCanonicalSafe(targetPath) {
  const abs = path.resolve(String(targetPath ?? ''));
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Prepares an ephemeral private temp directory (`0o700`) and sanitized target file path so
 * `tgClient.downloadFileToPath` can stream or local-copy large videos without RAM buffering
 * (`REQ-ACP-015`).
 */
export function prepareVideoStagingTarget({
  mimeType = 'video/mp4',
  fileName = '',
  kind = 'video',
  tempRoot = os.tmpdir(),
} = {}) {
  const dirPath = fs.mkdtempSync(path.join(tempRoot, 'tgsync-media-'));
  fs.chmodSync(dirPath, 0o700);
  const safeName = sanitizeVideoFilename(fileName, mimeType, kind);
  const filePath = path.join(dirPath, safeName);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  };

  const finalize = (knownBytes = null) => {
    const stat = fs.statSync(filePath);
    fs.chmodSync(filePath, 0o600);
    const canonicalPath = resolveCanonicalSafe(filePath);
    return {
      dirPath,
      filePath,
      canonicalPath,
      bytes: Number.isFinite(Number(knownBytes)) && Number(knownBytes) > 0 ? Number(knownBytes) : stat.size,
      cleanup,
    };
  };

  return { dirPath, filePath, safeName, finalize, cleanup };
}

/**
 * Stages a downloaded video buffer into an ephemeral private directory inside tempRoot (/tmp)
 * with 0o700/0o600 permissions and returns a deterministic cleanup handle.
 */
export function stageTelegramVideoFile({
  videoBuffer,
  mimeType = 'video/mp4',
  fileName = '',
  kind = 'video',
  tempRoot = os.tmpdir(),
} = {}) {
  const target = prepareVideoStagingTarget({ mimeType, fileName, kind, tempRoot });
  try {
    const buf = Buffer.isBuffer(videoBuffer) ? videoBuffer : Buffer.from(videoBuffer);
    fs.writeFileSync(target.filePath, buf, { mode: 0o600 });
    return target.finalize(buf.length);
  } catch (err) {
    target.cleanup();
    throw err;
  }
}

/**
 * Builds the ACP prompt text block referencing the staged video file so Antigravity inspects it
 * natively via its multimodal `read_file` tool.
 */
export function buildVideoPromptBlocks({
  stagedPath,
  videoMeta = {},
  caption = '',
  bytes = 0,
  echoTranscript = true,
} = {}) {
  const cleanCaption = String(caption ?? '').trim();
  const kindLabel =
    videoMeta.kind === 'video_note'
      ? 'Telegram round video note'
      : videoMeta.kind === 'animation'
        ? 'Telegram animation/GIF video'
        : videoMeta.kind === 'video_document'
          ? 'Telegram video file (document)'
          : 'Telegram video';

  const details = [];
  if (videoMeta.mimeType) details.push(videoMeta.mimeType);
  if (videoMeta.duration > 0) details.push(formatDurationCompact(videoMeta.duration));
  if (videoMeta.width > 0 && videoMeta.height > 0) details.push(`${videoMeta.width}x${videoMeta.height}`);
  const byteSize = bytes || videoMeta.fileSize || 0;
  if (byteSize > 0) details.push(formatBytesCompact(byteSize));
  const metaSuffix = details.length > 0 ? ` (${details.join(', ')})` : '';

  const lines = [
    `The user sent a ${kindLabel}${metaSuffix}.`,
    `Staged local video path: ${stagedPath}`,
    '',
    'Inspect this video directly using the read_file tool on the exact staged path above before responding.',
  ];

  if (echoTranscript) {
    lines.push(
      'If the video contains spoken speech, briefly include what was said (e.g., prefixed with "🎙️ **Transcript:**" / localized equivalent) alongside your visual/video analysis or requested action.'
    );
  }

  if (cleanCaption) {
    lines.push('', 'User caption / instructions:', cleanCaption);
  } else {
    lines.push('', 'Analyze the video and help the user with whatever it shows or asks.');
  }

  return [{ type: 'text', text: lines.join('\n') }];
}

/**
 * Fail-closed check determining whether an ACP permission request is strictly a read-only
 * `read_file` on a canonical path staged by TgSync for the currently active turn.
 */
export function isStagedMediaReadPermission(toolCall = {}, stagedMediaPaths = null) {
  if (!stagedMediaPaths || typeof stagedMediaPaths.has !== 'function' || stagedMediaPaths.size === 0) {
    return false;
  }

  const name = String(toolCall?.name ?? '').trim().toLowerCase();
  const kind = String(toolCall?.kind ?? '').trim().toLowerCase();
  const isReadTool = kind === 'read' || name === 'read_file' || name === 'view_file';
  if (!isReadTool) return false;

  // Reject any write/edit/delete/execute tool even if mislabeled
  if (/(write|edit|delete|remove|move|run_command|bash|shell|exec)/i.test(name)) {
    return false;
  }

  const args = toolCall?.args ?? toolCall?.rawInput ?? {};
  const rawPath = String(
    args.Path ?? args.AbsolutePath ?? args.TargetFile ?? args.file_path ?? args.path ?? ''
  ).trim();
  if (!rawPath) return false;

  const canonical = resolveCanonicalSafe(rawPath);
  return stagedMediaPaths.has(canonical);
}
