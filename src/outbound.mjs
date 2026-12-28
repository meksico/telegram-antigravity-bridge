import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SENSITIVE_FILE_PATTERNS,
  getAllowedRoots,
  isPathInside,
  isProtectedTgSyncSecret,
  matchesSensitiveFile,
  resolveCanonical,
} from './policy.mjs';
import {
  TELEGRAM_LOCAL_MAX_UPLOAD_BYTES,
  TELEGRAM_MAX_PHOTO_BYTES,
  TELEGRAM_MAX_UPLOAD_BYTES,
  escapeHtml,
} from './telegram.mjs';
import { formatBytesCompact } from './voice.mjs';

export const DEFAULT_OUTBOUND_MAX_BYTES = TELEGRAM_MAX_UPLOAD_BYTES; // 50 MiB Telegram Bot API upload cap
export const DEFAULT_OUTBOUND_MAX_FILES_PER_TURN = 5;
export const OUTBOUND_MAX_FILES_CEILING = 20;

export const VALID_OUTBOUND_TYPES = new Set(['auto', 'document', 'photo', 'video', 'audio']);

const PHOTO_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.m4v']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.aac', '.ogg', '.opus', '.wav', '.flac']);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_HEADER_CHUNKS = 128;

/**
 * Inspects a PNG byte buffer for alpha transparency (`IHDR` colorType 4/6 or `tRNS` chunk)
 * without external dependencies (`REQ-ACP-014`).
 */
export function pngBufferHasAlpha(buf) {
  if (!buf || buf.length < 33) return false;
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  const ihdrLen = buf.readUInt32BE(8);
  const ihdrType = buf.toString('ascii', 12, 16);
  if (ihdrLen !== 13 || ihdrType !== 'IHDR') return false;
  const colorType = buf[25];
  if (colorType === 4 || colorType === 6) return true;
  if (colorType !== 0 && colorType !== 2 && colorType !== 3) return false;

  let offset = 33;
  for (let i = 0; i < MAX_PNG_HEADER_CHUNKS; i += 1) {
    if (offset + 8 > buf.length) return false;
    const chunkLen = buf.readUInt32BE(offset);
    const chunkType = buf.toString('ascii', offset + 4, offset + 8);
    if (chunkType === 'tRNS') return true;
    if (chunkType === 'IDAT' || chunkType === 'IEND') return false;
    const nextOffset = offset + 12 + chunkLen;
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset || nextOffset > buf.length) {
      return false;
    }
    offset = nextOffset;
  }
  return false;
}

/**
 * Fail-soft header-only alpha inspection for a PNG file on disk (never reads full image into RAM).
 */
export function pngFileHasAlpha(filePath) {
  if (!filePath) return false;
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize < 33) return false;

    const header = Buffer.alloc(33);
    if (fs.readSync(fd, header, 0, 33, 0) < 33) return false;
    if (!header.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
    const ihdrLen = header.readUInt32BE(8);
    const ihdrType = header.toString('ascii', 12, 16);
    if (ihdrLen !== 13 || ihdrType !== 'IHDR') return false;
    const colorType = header[25];
    if (colorType === 4 || colorType === 6) return true;
    if (colorType !== 0 && colorType !== 2 && colorType !== 3) return false;

    const chunkHeader = Buffer.alloc(8);
    let offset = 33;
    for (let i = 0; i < MAX_PNG_HEADER_CHUNKS; i += 1) {
      if (offset + 8 > fileSize) return false;
      if (fs.readSync(fd, chunkHeader, 0, 8, offset) < 8) return false;
      const chunkLen = chunkHeader.readUInt32BE(0);
      const chunkType = chunkHeader.toString('ascii', 4, 8);
      if (chunkType === 'tRNS') return true;
      if (chunkType === 'IDAT' || chunkType === 'IEND') return false;
      const nextOffset = offset + 12 + chunkLen;
      if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset || nextOffset > fileSize) {
        return false;
      }
      offset = nextOffset;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close
      }
    }
  }
}

/**
 * Inspects a WebP byte buffer for alpha transparency (`VP8X` alpha flag or `VP8L` alpha bit)
 * without external dependencies (`REQ-ACP-014`).
 */
export function webpBufferHasAlpha(buf) {
  if (!buf || buf.length < 16) return false;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    return false;
  }
  const chunkType = buf.toString('ascii', 12, 16);
  if (chunkType === 'VP8X') {
    return buf.length >= 21 && (buf[20] & 0x10) !== 0;
  }
  if (chunkType === 'VP8L') {
    return buf.length >= 25 && buf[20] === 0x2f && (buf[24] & 0x10) !== 0;
  }
  return false;
}

/**
 * Fail-soft header-only alpha inspection for a WebP file on disk.
 */
export function webpFileHasAlpha(filePath) {
  if (!filePath) return false;
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(32);
    const bytesRead = fs.readSync(fd, header, 0, 32, 0);
    return webpBufferHasAlpha(header.subarray(0, bytesRead));
  } catch {
    return false;
  } finally {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close
      }
    }
  }
}

/**
 * Detects whether a local `.png` or `.webp` image contains an alpha channel (fail-soft).
 */
export function imageHasAlphaChannel(filePath = '') {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.png') return pngFileHasAlpha(filePath);
  if (ext === '.webp') return webpFileHasAlpha(filePath);
  return false;
}

const OUTBOUND_EXT_TO_MIME = {
  // Images
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  // Video
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  // Audio
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  // Documents & data
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const DIRECTIVE_KIND_TO_TYPE = {
  'send-file': 'auto',
  send: 'auto',
  'send-document': 'document',
  'send-photo': 'photo',
  'send-video': 'video',
  'send-audio': 'audio',
};

export function detectOutboundMimeType(filePath = '') {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return OUTBOUND_EXT_TO_MIME[ext] || 'application/octet-stream';
}

export function normalizeOutboundType(rawType = 'auto') {
  const normalized = String(rawType || 'auto').trim().toLowerCase();
  if (normalized === 'file' || normalized === 'doc' || normalized === 'uncompressed') {
    return 'document';
  }
  if (normalized === 'image' || normalized === 'img') {
    return 'photo';
  }
  return VALID_OUTBOUND_TYPES.has(normalized) ? normalized : 'auto';
}

/**
 * Picks the optimal Telegram Bot API upload method for an outbound file (`REQ-ACP-014`):
 * - `sendVideo` for `.mp4`/`.mov`/`.webm`/`.m4v`
 * - `sendDocument` for alpha-transparent `.png`/`.webp` (preserving transparency)
 * - `sendPhoto` for opaque standard images (`.jpg`/`.jpeg`/`.png`/`.webp`) under 10 MiB
 * - `sendAudio` for audio files
 * - `sendDocument` fallback or when uncompressed delivery (`as=document`) is requested
 */
export function selectTelegramMediaMethod({
  filePath = '',
  mimeType = '',
  sizeBytes = 0,
  requestedType = 'auto',
  hasAlpha = null,
} = {}) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const effectiveMime = String(mimeType || detectOutboundMimeType(filePath)).toLowerCase();
  const type = normalizeOutboundType(requestedType);
  const bytes = Number(sizeBytes) || 0;

  if (type === 'document') {
    return {
      method: 'sendDocument',
      chatAction: 'upload_document',
      mimeType: effectiveMime,
      downgradedFromPhoto: false,
    };
  }

  if (type === 'video') {
    return {
      method: 'sendVideo',
      chatAction: 'upload_video',
      mimeType: effectiveMime.startsWith('video/') ? effectiveMime : 'video/mp4',
      downgradedFromPhoto: false,
    };
  }

  if (type === 'audio') {
    return {
      method: 'sendAudio',
      chatAction: 'upload_voice',
      mimeType: effectiveMime.startsWith('audio/') ? effectiveMime : 'audio/mpeg',
      downgradedFromPhoto: false,
    };
  }

  if (type === 'photo') {
    if (bytes > TELEGRAM_MAX_PHOTO_BYTES) {
      return {
        method: 'sendDocument',
        chatAction: 'upload_document',
        mimeType: effectiveMime,
        downgradedFromPhoto: true,
      };
    }
    return {
      method: 'sendPhoto',
      chatAction: 'upload_photo',
      mimeType: effectiveMime.startsWith('image/') ? effectiveMime : 'image/jpeg',
      downgradedFromPhoto: false,
    };
  }

  // Automatic selection by extension / MIME
  if (
    VIDEO_EXTENSIONS.has(ext) ||
    effectiveMime === 'video/mp4' ||
    effectiveMime === 'video/quicktime' ||
    effectiveMime === 'video/webm'
  ) {
    return {
      method: 'sendVideo',
      chatAction: 'upload_video',
      mimeType: effectiveMime.startsWith('video/') ? effectiveMime : 'video/mp4',
      downgradedFromPhoto: false,
    };
  }

  if (
    PHOTO_EXTENSIONS.has(ext) ||
    effectiveMime === 'image/jpeg' ||
    effectiveMime === 'image/png' ||
    effectiveMime === 'image/webp'
  ) {
    if (bytes > TELEGRAM_MAX_PHOTO_BYTES) {
      return {
        method: 'sendDocument',
        chatAction: 'upload_document',
        mimeType: effectiveMime,
        downgradedFromPhoto: true,
      };
    }
    if (
      ext === '.png' ||
      ext === '.webp' ||
      effectiveMime === 'image/png' ||
      effectiveMime === 'image/webp'
    ) {
      const alphaDetected = typeof hasAlpha === 'boolean' ? hasAlpha : imageHasAlphaChannel(filePath);
      if (alphaDetected) {
        return {
          method: 'sendDocument',
          chatAction: 'upload_document',
          mimeType: effectiveMime,
          downgradedFromPhoto: true,
          preservedTransparency: true,
        };
      }
    }
    return {
      method: 'sendPhoto',
      chatAction: 'upload_photo',
      mimeType: effectiveMime.startsWith('image/') ? effectiveMime : 'image/jpeg',
      downgradedFromPhoto: false,
    };
  }

  if (AUDIO_EXTENSIONS.has(ext) || effectiveMime.startsWith('audio/')) {
    return {
      method: 'sendAudio',
      chatAction: 'upload_voice',
      mimeType: effectiveMime.startsWith('audio/') ? effectiveMime : 'audio/mpeg',
      downgradedFromPhoto: false,
    };
  }

  return {
    method: 'sendDocument',
    chatAction: 'upload_document',
    mimeType: effectiveMime,
    downgradedFromPhoto: false,
  };
}

function normalizeTargetPathInput(rawPath) {
  let s = String(rawPath ?? '').trim();
  if (s.startsWith('file://')) {
    try {
      s = decodeURIComponent(s.slice('file://'.length));
    } catch {
      s = s.slice('file://'.length);
    }
  }
  return s;
}

function resolveRawAbsolute(targetPath, baseDir) {
  const expanded =
    targetPath.startsWith('~/') || targetPath === '~'
      ? path.join(os.homedir(), targetPath.slice(1))
      : targetPath;
  return path.resolve(baseDir, expanded);
}

/**
 * Fail-closed security & size validator for outbound Telegram uploads (`REQ-ACP-014`).
 *
 * Strictly blocks:
 * - TgSync secrets/state (`.env`, `.state/*`, `config.local.json`)
 * - Sensitive files (`.env*`, `.pem`, `.key`, `id_rsa`, `id_ed25519`, `.git/config`,
 *   `hooks.json`, `~/.gemini/antigravity-cli/settings.json`, OAuth tokens, `.ssh`, `.aws`)
 * - Paths resolving outside allowed roots (active workspace, `/tmp`, Antigravity artifact brain)
 *   including symlinks pointing outside allowed roots or to protected targets
 * - Missing, non-regular, empty (0 B), or oversized (`> outbound.maxBytes` / `50 MiB`) files
 */
export function validateOutboundFile(
  rawTargetPath,
  {
    workspaceCwd = '',
    workspacePaths = [],
    artifactDirectoryPath = '',
    config = {},
    outboundConfig = {},
  } = {}
) {
  const effectiveOutbound = {
    enabled: true,
    maxBytes: DEFAULT_OUTBOUND_MAX_BYTES,
    maxFilesPerTurn: DEFAULT_OUTBOUND_MAX_FILES_PER_TURN,
    ...(config?.outbound ?? {}),
    ...(outboundConfig ?? {}),
  };

  if (effectiveOutbound.enabled === false) {
    return {
      ok: false,
      reason: 'disabled',
      message: 'Outbound Telegram file delivery is disabled (TGSYNC_OUTBOUND_ENABLED=false).',
    };
  }

  const normalizedInput = normalizeTargetPathInput(rawTargetPath);
  if (!normalizedInput) {
    return {
      ok: false,
      reason: 'missing_path',
      message: 'Outbound file path is empty.',
    };
  }

  const effectiveWorkspacePaths = [];
  if (workspaceCwd) effectiveWorkspacePaths.push(workspaceCwd);
  if (Array.isArray(workspacePaths)) {
    for (const wp of workspacePaths) {
      if (wp && !effectiveWorkspacePaths.includes(wp)) effectiveWorkspacePaths.push(wp);
    }
  }
  const baseDir = effectiveWorkspacePaths[0] || process.cwd();
  const rawResolved = resolveRawAbsolute(normalizedInput, baseDir);
  const canonicalPath = resolveCanonical(normalizedInput, baseDir);

  // 1. Fail-closed: TgSync credentials / state directory
  if (
    isProtectedTgSyncSecret(rawResolved, config?.rootDir) ||
    isProtectedTgSyncSecret(canonicalPath, config?.rootDir)
  ) {
    return {
      ok: false,
      reason: 'tgsync_secret',
      canonicalPath,
      message: `Blocked outbound upload of protected TgSync secret/state file (${path.basename(canonicalPath)}).`,
    };
  }

  // 2. Fail-closed: Sensitive file patterns (checked against input, resolved & symlink target)
  const sensitivePatterns = Array.from(
    new Set([
      ...DEFAULT_SENSITIVE_FILE_PATTERNS,
      ...(Array.isArray(config?.sensitiveFilePatterns) ? config.sensitiveFilePatterns : []),
    ])
  );
  if (
    matchesSensitiveFile(normalizedInput, sensitivePatterns) ||
    matchesSensitiveFile(rawResolved, sensitivePatterns) ||
    matchesSensitiveFile(canonicalPath, sensitivePatterns)
  ) {
    return {
      ok: false,
      reason: 'sensitive_file',
      canonicalPath,
      message: `Blocked outbound upload of sensitive/protected file (${path.basename(canonicalPath)}).`,
    };
  }

  // 3. Fail-closed: Allowed roots (active workspace, /tmp, Antigravity artifact brain)
  const allowedRoots = getAllowedRoots({
    workspacePaths: effectiveWorkspacePaths,
    artifactDirectoryPath,
  });
  const insideAllowedRoot = allowedRoots.some((root) =>
    isPathInside(canonicalPath, root, baseDir)
  );
  if (!insideAllowedRoot) {
    return {
      ok: false,
      reason: 'outside_workspace',
      canonicalPath,
      message: `Blocked outbound upload outside allowed workspace/tmp/artifact roots (${normalizedInput}).`,
    };
  }

  // 4. Existence, regular file & size checks
  if (!fs.existsSync(canonicalPath)) {
    return {
      ok: false,
      reason: 'not_found',
      canonicalPath,
      message: `Outbound file not found: ${normalizedInput}`,
    };
  }

  let stat;
  try {
    stat = fs.statSync(canonicalPath);
  } catch (err) {
    return {
      ok: false,
      reason: 'stat_error',
      canonicalPath,
      message: `Cannot inspect outbound file (${normalizedInput}): ${err?.message || err}`,
    };
  }

  if (!stat.isFile()) {
    return {
      ok: false,
      reason: 'not_a_file',
      canonicalPath,
      message: `Outbound path is not a regular file: ${normalizedInput}`,
    };
  }

  if (stat.size <= 0) {
    return {
      ok: false,
      reason: 'empty_file',
      canonicalPath,
      sizeBytes: 0,
      message: `Cannot send empty file (0 B): ${path.basename(canonicalPath)}`,
    };
  }

  const isCustomApi = Boolean(config?.telegram?.isCustomApiBase);
  const uploadCeiling = isCustomApi
    ? TELEGRAM_LOCAL_MAX_UPLOAD_BYTES
    : DEFAULT_OUTBOUND_MAX_BYTES;
  const defaultCap = isCustomApi ? TELEGRAM_LOCAL_MAX_UPLOAD_BYTES : DEFAULT_OUTBOUND_MAX_BYTES;

  const parsedMax = Number(effectiveOutbound.maxBytes);
  const maxBytes =
    Number.isFinite(parsedMax) && parsedMax > 0
      ? Math.min(uploadCeiling, Math.floor(parsedMax))
      : defaultCap;

  if (stat.size > maxBytes) {
    return {
      ok: false,
      reason: 'too_large',
      canonicalPath,
      sizeBytes: stat.size,
      maxBytes,
      message: `Outbound file is too large (${formatBytesCompact(stat.size)}; max ${formatBytesCompact(maxBytes)}): ${path.basename(canonicalPath)}`,
    };
  }

  const fileName = path.basename(canonicalPath);
  return {
    ok: true,
    reason: 'allowed',
    canonicalPath,
    fileName,
    sizeBytes: stat.size,
    maxBytes,
    mimeType: detectOutboundMimeType(canonicalPath),
  };
}

/**
 * Parses a directive argument body like:
 *   `/abs/path/report.pdf`
 *   `"/path/with spaces/chart.png" as=document caption="Full res"`
 *   `/abs/path/demo.mp4 | caption: Walkthrough demo`
 *   `/abs/path/demo.mp4 | Walkthrough demo`
 */
function parseDirectiveBody(rawBody, defaultType = 'auto') {
  let body = String(rawBody ?? '').trim();
  if (!body) return null;

  let pipeCaption = '';
  // Support `path | caption: ...` or `path | ...` when pipe is outside quotes
  let inQuote = null;
  let pipeIndex = -1;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (inQuote) {
      if (ch === '\\' && i + 1 < body.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '|') {
      pipeIndex = i;
      break;
    }
  }

  if (pipeIndex !== -1) {
    pipeCaption = body.slice(pipeIndex + 1).trim();
    pipeCaption = pipeCaption.replace(/^caption\s*[:=]\s*/i, '').trim();
    if (
      (pipeCaption.startsWith('"') && pipeCaption.endsWith('"')) ||
      (pipeCaption.startsWith("'") && pipeCaption.endsWith("'"))
    ) {
      pipeCaption = pipeCaption.slice(1, -1);
    }
    body = body.slice(0, pipeIndex).trim();
  }

  // Tokenize respecting single/double quotes (including key="value with spaces")
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\' && i + 1 < body.length) {
        cur += body[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  if (tokens.length === 0) return null;

  let filePath = '';
  let caption = pipeCaption;
  let requestedType = defaultType;

  for (const tok of tokens) {
    const eqIdx = tok.indexOf('=');
    if (eqIdx > 0) {
      const key = tok.slice(0, eqIdx).trim().toLowerCase();
      const val = tok.slice(eqIdx + 1).trim();
      if (key === 'path' || key === 'file') {
        filePath = val;
        continue;
      }
      if (key === 'caption' || key === 'title') {
        caption = val;
        continue;
      }
      if (key === 'as' || key === 'type' || key === 'method') {
        requestedType = normalizeOutboundType(val);
        continue;
      }
    }
    if (!filePath) {
      filePath = tok;
    } else if (!caption) {
      caption = tok;
    } else {
      caption = `${caption} ${tok}`;
    }
  }

  if (!filePath) return null;
  return {
    path: filePath,
    caption: String(caption ?? '').trim(),
    requestedType: normalizeOutboundType(requestedType),
  };
}

function parseFencedDirectiveBlock(content, defaultType = 'auto') {
  const trimmed = String(content ?? '').trim();
  if (!trimmed) return [];

  // Try JSON object or array first
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const out = [];
      for (const item of list) {
        if (typeof item === 'string') {
          const d = parseDirectiveBody(item, defaultType);
          if (d) out.push(d);
        } else if (item && typeof item === 'object') {
          const p = String(item.path ?? item.file ?? item.filePath ?? '').trim();
          if (!p) continue;
          out.push({
            path: p,
            caption: String(item.caption ?? item.title ?? '').trim(),
            requestedType: normalizeOutboundType(item.as ?? item.type ?? defaultType),
          });
        }
      }
      return out;
    } catch {
      // Fall through to line-by-line parsing
    }
  }

  // Line-by-line plain directive entries inside ```tgsync:send-file fence
  const out = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const stripped = line.trim();
    if (!stripped || stripped.startsWith('#')) continue;
    const d = parseDirectiveBody(stripped, defaultType);
    if (d) out.push(d);
  }
  return out;
}

const INLINE_DIRECTIVE_RE =
  /\[tgsync:(send-file|send-document|send-photo|send-video|send-audio|send)\s+([^\]]+)\]/gi;

function extractInlineDirectivesFromProse(proseLine, directives) {
  // Split by inline code spans (`...`) so documented examples inside backticks are untouched
  const parts = proseLine.split(/(`[^`\n]+`)/g);
  const rebuilt = parts.map((segment) => {
    if (segment.startsWith('`') && segment.endsWith('`')) {
      return segment;
    }
    return segment.replace(INLINE_DIRECTIVE_RE, (full, kind, body) => {
      const defaultType = DIRECTIVE_KIND_TO_TYPE[String(kind).toLowerCase()] || 'auto';
      const parsed = parseDirectiveBody(body, defaultType);
      if (!parsed) return full;
      directives.push({ ...parsed, raw: full });
      return '';
    });
  });
  return rebuilt.join('');
}

/**
 * Extracts structured outbound file directives from an agent response and returns
 * the cleaned text ready for Markdown -> Telegram HTML rendering (`REQ-ACP-014`).
 *
 * Ignores `[tgsync:send-file ...]` inside normal fenced code blocks and inline backticks,
 * while supporting both standalone/inline `[tgsync:send-file ...]` markers and dedicated
 * ```` ```tgsync:send-file ```` fenced blocks.
 */
export function extractOutboundDirectives(rawText = '') {
  const text = String(rawText ?? '');
  if (!text || !/tgsync:send/i.test(text)) {
    return { cleanedText: text.trim(), directives: [] };
  }

  const lines = text.split(/\r?\n/);
  const outputLines = [];
  const directives = [];

  let inNormalFence = false;
  let normalFenceChar = '';
  let normalFenceLen = 0;

  let inDirectiveFence = false;
  let directiveFenceChar = '';
  let directiveFenceLen = 0;
  let directiveFenceDefaultType = 'auto';
  let directiveFenceBuffer = [];

  for (const line of lines) {
    if (inDirectiveFence) {
      const closeRe = new RegExp(`^\\s*${directiveFenceChar}{${directiveFenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        const parsedList = parseFencedDirectiveBlock(
          directiveFenceBuffer.join('\n'),
          directiveFenceDefaultType
        );
        for (const d of parsedList) {
          directives.push({ ...d, raw: `\`\`\`tgsync:send-file\n${d.path}\n\`\`\`` });
        }
        inDirectiveFence = false;
        directiveFenceBuffer = [];
      } else {
        directiveFenceBuffer.push(line);
      }
      continue;
    }

    if (inNormalFence) {
      outputLines.push(line);
      const closeRe = new RegExp(`^\\s*${normalFenceChar}{${normalFenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        inNormalFence = false;
      }
      continue;
    }

    // Check for fenced code block start
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*([^\s]*)\s*$/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const info = String(fenceMatch[2] || '').trim().toLowerCase();
      const dirMatch = info.match(/^tgsync:(send-file|send-document|send-photo|send-video|send-audio|send)$/);
      if (dirMatch) {
        inDirectiveFence = true;
        directiveFenceChar = marker[0];
        directiveFenceLen = marker.length;
        directiveFenceDefaultType = DIRECTIVE_KIND_TO_TYPE[dirMatch[1]] || 'auto';
        directiveFenceBuffer = [];
        continue;
      }
      inNormalFence = true;
      normalFenceChar = marker[0];
      normalFenceLen = marker.length;
      outputLines.push(line);
      continue;
    }

    const beforeCount = directives.length;
    const processed = extractInlineDirectivesFromProse(line, directives);
    const removedDirectiveOnLine = directives.length > beforeCount;
    if (removedDirectiveOnLine && processed.trim() === '') {
      // Omit blank line that held only a stripped directive
      continue;
    }
    outputLines.push(removedDirectiveOnLine ? processed.replace(/[ \t]{2,}/g, ' ').trimEnd() : processed);
  }

  // If a directive fence was never closed, preserve lines safely without dropping user text
  if (inDirectiveFence && directiveFenceBuffer.length > 0) {
    outputLines.push(...directiveFenceBuffer);
  }

  const cleanedText = outputLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanedText, directives };
}

export function formatOutboundCaptionHtml(caption = '') {
  const trimmed = String(caption ?? '').trim();
  return trimmed ? escapeHtml(trimmed) : '';
}

function isPhotoDimensionOrFormatError(err) {
  if (!err || err.statusCode !== 400) return false;
  const msg = String(err.message || '');
  return /PHOTO_INVALID_DIMENSIONS|IMAGE_PROCESS_FAILED|PHOTO_SAVE_FILE_INVALID|PHOTO_EXT_INVALID/i.test(
    msg
  );
}

/**
 * Validates and delivers a single outbound file to Telegram using the best media method
 * (`sendPhoto`, `sendVideo`, `sendAudio`, or `sendDocument`), enforcing all fail-closed
 * security and size guardrails (`REQ-ACP-014`).
 */
export async function sendValidatedOutboundFile({
  filePath,
  caption = '',
  requestedType = 'auto',
  tgClient,
  chatId,
  messageThreadId = null,
  workspaceCwd = '',
  workspacePaths = [],
  artifactDirectoryPath = '',
  config = {},
  outboundConfig = {},
  disableNotification = false,
}) {
  const validation = validateOutboundFile(filePath, {
    workspaceCwd,
    workspacePaths,
    artifactDirectoryPath,
    config,
    outboundConfig,
  });

  if (!validation.ok) {
    return {
      ok: false,
      blocked: ['tgsync_secret', 'sensitive_file', 'outside_workspace', 'disabled'].includes(
        validation.reason
      ),
      reason: validation.reason,
      message: validation.message,
      filePath,
    };
  }

  const selection = selectTelegramMediaMethod({
    filePath: validation.canonicalPath,
    mimeType: validation.mimeType,
    sizeBytes: validation.sizeBytes,
    requestedType,
  });

  if (typeof tgClient.sendChatAction === 'function') {
    tgClient
      .sendChatAction({
        chatId,
        messageThreadId,
        action: selection.chatAction,
      })
      .catch(() => {});
  }

  const captionHtml = formatOutboundCaptionHtml(caption);
  const uploadArgs = {
    chatId,
    messageThreadId,
    filePath: validation.canonicalPath,
    fileName: validation.fileName,
    mimeType: selection.mimeType,
    caption: captionHtml,
    parseMode: 'HTML',
    disableNotification,
    ...(selection.method === 'sendDocument' ? { disableContentTypeDetection: true } : {}),
    ...(selection.method === 'sendPhoto' ? {} : { maxBytes: validation.maxBytes }),
  };

  let methodToUse = selection.method;
  if (typeof tgClient[methodToUse] !== 'function') {
    if (typeof tgClient.sendDocument === 'function') {
      methodToUse = 'sendDocument';
    } else {
      return {
        ok: false,
        blocked: false,
        reason: 'upload_unsupported',
        message: `Telegram client does not support ${selection.method} or sendDocument.`,
        filePath: validation.canonicalPath,
      };
    }
  }

  try {
    const result = await tgClient[methodToUse](uploadArgs);
    return {
      ok: true,
      method: methodToUse,
      canonicalPath: validation.canonicalPath,
      fileName: validation.fileName,
      sizeBytes: validation.sizeBytes,
      mimeType: selection.mimeType,
      downgradedFromPhoto: selection.downgradedFromPhoto,
      preservedTransparency: Boolean(selection.preservedTransparency),
      messageId: result?.message_id ?? null,
    };
  } catch (err) {
    // Graceful fallback: Telegram rejects ultra-wide/tall screenshots in sendPhoto -> retry as sendDocument
    if (
      methodToUse === 'sendPhoto' &&
      isPhotoDimensionOrFormatError(err) &&
      typeof tgClient.sendDocument === 'function'
    ) {
      try {
        const fallbackRes = await tgClient.sendDocument({
          ...uploadArgs,
          disableContentTypeDetection: true,
        });
        return {
          ok: true,
          method: 'sendDocument',
          canonicalPath: validation.canonicalPath,
          fileName: validation.fileName,
          sizeBytes: validation.sizeBytes,
          mimeType: selection.mimeType,
          downgradedFromPhoto: true,
          preservedTransparency: Boolean(selection.preservedTransparency),
          messageId: fallbackRes?.message_id ?? null,
        };
      } catch (fallbackErr) {
        return {
          ok: false,
          blocked: false,
          reason: 'upload_error',
          message: `Failed sending ${validation.fileName}: ${fallbackErr?.message || fallbackErr}`,
          filePath: validation.canonicalPath,
        };
      }
    }

    return {
      ok: false,
      blocked: false,
      reason: 'upload_error',
      message: `Failed sending ${validation.fileName}: ${err?.message || err}`,
      filePath: validation.canonicalPath,
    };
  }
}

/**
 * Processes all extracted outbound directives for an agent turn, enforcing
 * `outbound.maxFilesPerTurn`, security guardrails, and clear user-facing warnings.
 */
export async function deliverOutboundFiles({
  directives = [],
  tgClient,
  chatId,
  messageThreadId = null,
  workspaceCwd = '',
  workspacePaths = [],
  artifactDirectoryPath = '',
  workspaceLabel = '',
  config = {},
  outboundConfig = {},
  disableNotification = false,
} = {}) {
  const list = Array.isArray(directives) ? directives : [];
  if (list.length === 0) {
    return { sent: [], blocked: [], failed: [], skippedCount: 0 };
  }

  const effectiveOutbound = {
    enabled: true,
    maxBytes: DEFAULT_OUTBOUND_MAX_BYTES,
    maxFilesPerTurn: DEFAULT_OUTBOUND_MAX_FILES_PER_TURN,
    ...(config?.outbound ?? {}),
    ...(outboundConfig ?? {}),
  };

  const parsedLimit = Number(effectiveOutbound.maxFilesPerTurn);
  const maxFilesPerTurn =
    Number.isInteger(parsedLimit) && parsedLimit > 0
      ? Math.min(OUTBOUND_MAX_FILES_CEILING, parsedLimit)
      : DEFAULT_OUTBOUND_MAX_FILES_PER_TURN;

  const toProcess = list.slice(0, maxFilesPerTurn);
  const skippedCount = Math.max(0, list.length - maxFilesPerTurn);
  const tag = workspaceLabel ? ` <code>[${escapeHtml(workspaceLabel)}]</code>` : '';

  const sent = [];
  const blocked = [];
  const failed = [];

  for (const directive of toProcess) {
    const res = await sendValidatedOutboundFile({
      filePath: directive.path,
      caption: directive.caption,
      requestedType: directive.requestedType,
      tgClient,
      chatId,
      messageThreadId,
      workspaceCwd,
      workspacePaths,
      artifactDirectoryPath,
      config,
      outboundConfig: effectiveOutbound,
      disableNotification,
    });

    if (res.ok) {
      sent.push(res);
    } else if (res.blocked) {
      blocked.push(res);
      if (typeof tgClient.sendMessage === 'function') {
        await tgClient
          .sendMessage({
            chatId,
            messageThreadId,
            html: `🛡 <b>Blocked outbound file</b>${tag}\n<code>${escapeHtml(res.message)}</code>`,
            disableNotification: true,
          })
          .catch(() => {});
      }
    } else {
      failed.push(res);
      if (typeof tgClient.sendMessage === 'function') {
        await tgClient
          .sendMessage({
            chatId,
            messageThreadId,
            html: `⚠️ <b>Could not send file</b>${tag}\n<code>${escapeHtml(res.message)}</code>`,
            disableNotification: true,
          })
          .catch(() => {});
      }
    }
  }

  if (skippedCount > 0 && typeof tgClient.sendMessage === 'function') {
    await tgClient
      .sendMessage({
        chatId,
        messageThreadId,
        html:
          `⚠️ <b>Outbound file limit reached</b>${tag}: processed ${maxFilesPerTurn} file(s) this turn; ` +
          `skipped ${skippedCount} extra file(s) (<code>maxFilesPerTurn=${maxFilesPerTurn}</code>).`,
        disableNotification: true,
      })
      .catch(() => {});
  }

  return { sent, blocked, failed, skippedCount };
}
