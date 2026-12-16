import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isVideoDocument } from './video.mjs';
import { formatBytesCompact } from './voice.mjs';

export const DEFAULT_DOCUMENT_MAX_BYTES = 20 * 1024 * 1024; // Standard Telegram Bot API 20 MiB download cap

export const DEFAULT_BLOCKED_DOCUMENT_EXTENSIONS = [
  '.exe',
  '.dll',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.msp',
  '.scr',
  '.pif',
  '.vbs',
  '.vbe',
  '.jse',
  '.wsf',
  '.wsh',
  '.hta',
  '.cpl',
  '.dmg',
  '.pkg',
  '.deb',
  '.rpm',
  '.appimage',
  '.apk',
  '.jar',
  '.lnk',
];

const BLOCKED_EXECUTABLE_MIMES = new Set([
  'application/x-msdownload',
  'application/x-dosexec',
  'application/x-msdos-program',
  'application/vnd.microsoft.portable-executable',
  'application/x-msi',
  'application/x-executable',
  'application/x-mach-binary',
  'application/x-sharedlib',
  'application/x-elf',
  'application/vnd.android.package-archive',
  'application/java-archive',
  'application/x-apple-diskimage',
  'application/x-debian-package',
  'application/x-rpm',
]);

const EXT_TO_MIME = {
  // Multimodal documents & images
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  // Text, docs, data & code
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.rst': 'text/x-rst',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.ndjson': 'application/x-ndjson',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.ini': 'text/plain',
  '.cfg': 'text/plain',
  '.conf': 'text/plain',
  '.env': 'text/plain',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.scss': 'text/x-scss',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.jsx': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.py': 'text/x-python',
  '.rb': 'text/x-ruby',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.java': 'text/x-java-source',
  '.kt': 'text/x-kotlin',
  '.c': 'text/x-c',
  '.h': 'text/x-c',
  '.cpp': 'text/x-c++',
  '.hpp': 'text/x-c++',
  '.cs': 'text/x-csharp',
  '.php': 'text/x-php',
  '.swift': 'text/x-swift',
  '.sh': 'text/x-shellscript',
  '.bash': 'text/x-shellscript',
  '.zsh': 'text/x-shellscript',
  '.sql': 'application/sql',
  '.diff': 'text/x-diff',
  '.patch': 'text/x-diff',
  '.dockerfile': 'text/plain',
  '.gitignore': 'text/plain',
  // Office & structured binaries
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.rtf': 'application/rtf',
  '.epub': 'application/epub+zip',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  // Audio sent as document
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
};

const MIME_TO_EXT = {
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/svg+xml': '.svg',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'text/tab-separated-values': '.tsv',
  'application/json': '.json',
  'application/x-ndjson': '.jsonl',
  'application/yaml': '.yaml',
  'application/x-yaml': '.yaml',
  'text/yaml': '.yaml',
  'application/toml': '.toml',
  'application/xml': '.xml',
  'text/xml': '.xml',
  'text/html': '.html',
  'text/css': '.css',
  'text/javascript': '.js',
  'application/javascript': '.js',
  'text/typescript': '.ts',
  'application/sql': '.sql',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/zip': '.zip',
  'application/gzip': '.gz',
  'application/x-tar': '.tar',
};

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.log',
  '.md',
  '.markdown',
  '.rst',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.ndjson',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.env',
  '.xml',
  '.svg',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.cs',
  '.php',
  '.swift',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.sql',
  '.diff',
  '.patch',
  '.dockerfile',
  '.gitignore',
  '.editorconfig',
  '.properties',
  '.graphql',
  '.gql',
  '.proto',
  '.tf',
  '.tfvars',
  '.hcl',
  '.makefile',
]);

const TEXT_FILENAMES = new Set([
  'dockerfile',
  'makefile',
  'readme',
  'license',
  'changelog',
  'gemfile',
  'procfile',
  'vagrantfile',
  '.gitignore',
  '.dockerignore',
  '.editorconfig',
]);

const TEXT_MIMES = new Set([
  'application/json',
  'application/ld+json',
  'application/x-ndjson',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/xml',
  'application/javascript',
  'application/ecmascript',
  'application/typescript',
  'application/sql',
  'application/x-sh',
  'application/x-shellscript',
  'application/x-httpd-php',
  'application/x-python-code',
  'image/svg+xml',
]);

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.tif',
  '.tiff',
  '.avif',
  '.heic',
  '.heif',
]);

export function normalizeExtension(raw = '') {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return '';
  const cleaned = s.startsWith('.') ? s : `.${s}`;
  return /^\.[a-z0-9]{1,16}$/.test(cleaned) ? cleaned : '';
}

export function normalizeExtensionList(list) {
  if (typeof list === 'string') {
    return Array.from(
      new Set(
        list
          .split(',')
          .map((item) => normalizeExtension(item))
          .filter(Boolean)
      )
    );
  }
  if (!Array.isArray(list)) return [];
  return Array.from(new Set(list.map((item) => normalizeExtension(item)).filter(Boolean)));
}

export function extractDocumentExtension(fileName = '') {
  const base = path.basename(String(fileName ?? '').trim());
  if (!base) return '';
  const ext = path.extname(base).toLowerCase();
  return normalizeExtension(ext);
}

export function normalizeDocumentMimeType(mimeType = '', fileName = '') {
  const base = String(mimeType ?? '').split(';')[0].trim().toLowerCase();
  const ext = extractDocumentExtension(fileName);
  if (base && base !== 'application/octet-stream' && base !== 'binary/octet-stream') {
    return base;
  }
  if (ext && EXT_TO_MIME[ext]) {
    return EXT_TO_MIME[ext];
  }
  const baseNameLower = path.basename(String(fileName ?? '').trim()).toLowerCase();
  if (TEXT_FILENAMES.has(baseNameLower)) {
    return 'text/plain';
  }
  return base || 'application/octet-stream';
}

export function extensionForDocument(mimeType = '', fileName = '') {
  const ext = extractDocumentExtension(fileName);
  if (ext) return ext;
  const normalized = normalizeDocumentMimeType(mimeType, fileName);
  if (MIME_TO_EXT[normalized]) return MIME_TO_EXT[normalized];
  if (normalized.startsWith('text/')) return '.txt';
  return '.bin';
}

/**
 * Heuristic UTF-8 text detection for opaque buffers (e.g. application/octet-stream).
 */
export function isLikelyTextBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  const sampleLen = Math.min(buffer.length, 4096);
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const b = buffer[i];
    if (b === 0) return false; // NUL byte -> binary
    if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) {
      controlCount += 1;
    }
  }
  return controlCount / sampleLen < 0.05;
}

/**
 * Classifies a Telegram document into a high-level processing category:
 * - 'pdf'    (multimodal PDF document — native read_file)
 * - 'image'  (uncompressed image document — native read_file)
 * - 'audio'  (audio document — native read_file)
 * - 'text'   (UTF-8 text, source code, config, logs, CSV, JSON, YAML, Markdown)
 * - 'binary' (Office docs, archives, or other opaque binary files)
 */
export function classifyDocumentType({ mimeType = '', fileName = '', buffer = null } = {}) {
  const normalizedMime = normalizeDocumentMimeType(mimeType, fileName);
  const ext = extractDocumentExtension(fileName);
  const baseNameLower = path.basename(String(fileName ?? '').trim()).toLowerCase();

  if (normalizedMime === 'application/pdf' || ext === '.pdf') {
    return { category: 'pdf', multimodal: true, isText: false };
  }
  if (
    (normalizedMime.startsWith('image/') && normalizedMime !== 'image/svg+xml') ||
    IMAGE_EXTENSIONS.has(ext)
  ) {
    return { category: 'image', multimodal: true, isText: false };
  }
  if (normalizedMime.startsWith('audio/')) {
    return { category: 'audio', multimodal: true, isText: false };
  }
  if (
    normalizedMime.startsWith('text/') ||
    TEXT_MIMES.has(normalizedMime) ||
    TEXT_EXTENSIONS.has(ext) ||
    TEXT_FILENAMES.has(baseNameLower)
  ) {
    return { category: 'text', multimodal: false, isText: true };
  }
  if (Buffer.isBuffer(buffer) && buffer.length > 0 && isLikelyTextBuffer(buffer)) {
    return { category: 'text', multimodal: false, isText: true };
  }
  return { category: 'binary', multimodal: false, isText: false };
}

/**
 * Classifies a staged document on disk without reading the whole file into RAM (`REQ-ACP-015`).
 * Samples at most 4096 bytes for the UTF-8 text heuristic when MIME/extension are opaque.
 */
export function classifyDocumentTypeFromFile({ filePath = '', mimeType = '', fileName = '' } = {}) {
  const initial = classifyDocumentType({ mimeType, fileName });
  if (initial.category !== 'binary' || !filePath) {
    return initial;
  }
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const sample = Buffer.allocUnsafe(4096);
    const bytesRead = fs.readSync(fd, sample, 0, 4096, 0);
    if (bytesRead > 0) {
      return classifyDocumentType({ mimeType, fileName, buffer: sample.subarray(0, bytesRead) });
    }
  } catch {
    // Fall back to initial classification
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
  return initial;
}

/**
 * Extracts normalized Telegram document metadata from a Telegram Message object.
 * Video documents (handled by src/video.mjs) are ignored so video.mjs retains priority.
 */
export function extractTelegramDocument(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const doc = msg.document;
  if (!doc || typeof doc !== 'object' || !doc.file_id) return null;
  if (isVideoDocument(doc)) return null;

  const fileName = String(doc.file_name ?? '').trim();
  const rawMime = String(doc.mime_type ?? '').split(';')[0].trim().toLowerCase();
  const mimeType = normalizeDocumentMimeType(rawMime, fileName);
  const extension = extractDocumentExtension(fileName);
  const classification = classifyDocumentType({ mimeType, fileName });

  return {
    kind: 'document',
    fileId: String(doc.file_id),
    fileName,
    extension,
    rawMimeType: rawMime,
    mimeType,
    category: classification.category,
    multimodal: classification.multimodal,
    isText: classification.isText,
    fileSize: Number.isFinite(Number(doc.file_size)) ? Math.max(0, Number(doc.file_size)) : 0,
  };
}

/**
 * Validates incoming Telegram document metadata against enablement, size cap,
 * executable MIME guardrails, and allow/block extension policies (fail-closed).
 */
export function validateTelegramDocument(docMeta, docConfig = {}) {
  if (!docMeta || !docMeta.fileId) {
    return { ok: false, reason: 'missing_document', userMessage: 'No document attachment found.' };
  }

  if (docConfig.enabled === false) {
    return {
      ok: false,
      reason: 'document_disabled',
      userMessage:
        'Document processing is disabled in TgSync configuration (TGSYNC_DOCUMENT_ENABLED=false).',
    };
  }

  const maxBytes =
    Number.isFinite(Number(docConfig.maxBytes)) && Number(docConfig.maxBytes) > 0
      ? Number(docConfig.maxBytes)
      : DEFAULT_DOCUMENT_MAX_BYTES;
  if (docMeta.fileSize > 0 && docMeta.fileSize > maxBytes) {
    const hint =
      maxBytes <= DEFAULT_DOCUMENT_MAX_BYTES
        ? 'Telegram Bot API limits bot downloads to 20 MB (configure TELEGRAM_API_BASE with a Local Bot API Server for files up to 2 GiB).'
        : 'Raise TGSYNC_DOCUMENT_MAX_BYTES to allow larger documents.';
    return {
      ok: false,
      reason: 'document_too_large',
      userMessage:
        `Document is too large (${formatBytesCompact(docMeta.fileSize)}; max ${formatBytesCompact(maxBytes)}). ` +
        hint,
    };
  }

  const ext = normalizeExtension(docMeta.extension || extractDocumentExtension(docMeta.fileName));
  const rawMime = String(docMeta.rawMimeType || docMeta.mimeType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();

  const blockedExts = new Set(
    Array.isArray(docConfig.blockedExtensions)
      ? normalizeExtensionList(docConfig.blockedExtensions)
      : DEFAULT_BLOCKED_DOCUMENT_EXTENSIONS
  );
  if (ext && blockedExts.has(ext)) {
    return {
      ok: false,
      reason: 'document_extension_blocked',
      userMessage: `File type ${ext} is blocked by TgSync security policy.`,
    };
  }

  if (rawMime && BLOCKED_EXECUTABLE_MIMES.has(rawMime)) {
    return {
      ok: false,
      reason: 'document_mime_blocked',
      userMessage: `Executable MIME type (${rawMime}) is blocked by TgSync security policy.`,
    };
  }

  const allowedExts = normalizeExtensionList(docConfig.allowedExtensions ?? []);
  if (allowedExts.length > 0) {
    const allowedSet = new Set(allowedExts);
    if (!ext || !allowedSet.has(ext)) {
      return {
        ok: false,
        reason: 'document_extension_not_allowed',
        userMessage: ext
          ? `File extension ${ext} is not in the configured document allowlist (${allowedExts.join(', ')}).`
          : `Files without an extension are not permitted when a document allowlist is configured (${allowedExts.join(', ')}).`,
      };
    }
  }

  return { ok: true };
}

export function sanitizeDocumentFilename(fileName = '', mimeType = 'application/octet-stream') {
  const trimmed = String(fileName ?? '').trim();
  const baseName = trimmed ? path.basename(trimmed) : '';
  const ext = extensionForDocument(mimeType, baseName);
  const rawExt = path.extname(baseName);
  const rawStem = rawExt ? baseName.slice(0, -rawExt.length) : baseName;
  const safeStem = rawStem
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 64);
  const stem = safeStem || 'document';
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
 * `tgClient.downloadFileToPath` can stream or local-copy large documents without RAM buffering
 * (`REQ-ACP-015`).
 */
export function prepareDocumentStagingTarget({
  mimeType = 'application/octet-stream',
  fileName = '',
  tempRoot = os.tmpdir(),
} = {}) {
  const dirPath = fs.mkdtempSync(path.join(tempRoot, 'tgsync-media-'));
  fs.chmodSync(dirPath, 0o700);
  const safeName = sanitizeDocumentFilename(fileName, mimeType);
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
      safeName,
      bytes: Number.isFinite(Number(knownBytes)) && Number(knownBytes) > 0 ? Number(knownBytes) : stat.size,
      cleanup,
    };
  };

  return { dirPath, filePath, safeName, finalize, cleanup };
}

/**
 * Stages a downloaded document buffer into an ephemeral private directory inside tempRoot (/tmp)
 * with 0o700/0o600 permissions and returns a deterministic cleanup handle.
 */
export function stageTelegramDocumentFile({
  documentBuffer,
  mimeType = 'application/octet-stream',
  fileName = '',
  tempRoot = os.tmpdir(),
} = {}) {
  const target = prepareDocumentStagingTarget({ mimeType, fileName, tempRoot });
  try {
    const buf = Buffer.isBuffer(documentBuffer) ? documentBuffer : Buffer.from(documentBuffer);
    fs.writeFileSync(target.filePath, buf, { mode: 0o600 });
    return target.finalize(buf.length);
  } catch (err) {
    target.cleanup();
    throw err;
  }
}

/**
 * Builds the ACP prompt text block referencing the staged document file so Antigravity inspects
 * it via `read_file` with exact-path read auto-approval.
 */
export function buildDocumentPromptBlocks({
  stagedPath,
  docMeta = {},
  caption = '',
  bytes = 0,
  classification = null,
} = {}) {
  const cleanCaption = String(caption ?? '').trim();
  const cls =
    classification ??
    classifyDocumentType({
      mimeType: docMeta.mimeType,
      fileName: docMeta.fileName,
    });

  const kindLabel =
    cls.category === 'pdf'
      ? 'Telegram PDF document'
      : cls.category === 'image'
        ? 'Telegram uncompressed image document'
        : cls.category === 'audio'
          ? 'Telegram audio document'
          : cls.category === 'text'
            ? 'Telegram text/code document'
            : 'Telegram binary document';

  const details = [];
  if (docMeta.fileName) details.push(docMeta.fileName);
  if (docMeta.mimeType) details.push(docMeta.mimeType);
  details.push(`type: ${cls.category}`);
  const byteSize = bytes || docMeta.fileSize || 0;
  if (byteSize > 0) details.push(formatBytesCompact(byteSize));
  const metaSuffix = details.length > 0 ? ` (${details.join(', ')})` : '';

  const lines = [
    `The user sent a ${kindLabel}${metaSuffix}.`,
    `Staged local document path: ${stagedPath}`,
    '',
  ];

  if (cls.category === 'binary') {
    lines.push(
      'This file is staged locally in an ephemeral temporary directory that will be removed after this turn.',
      'Inspect it directly via read_file if supported, or explain/extract its contents using safe read-only inspection tools before responding.'
    );
  } else {
    lines.push(
      'Inspect this file directly using the read_file tool on the exact staged path above before responding.'
    );
  }

  if (cleanCaption) {
    lines.push('', 'User caption / instructions:', cleanCaption);
  } else {
    lines.push('', 'Analyze the document and help the user with its contents or implicit request.');
  }

  return [{ type: 'text', text: lines.join('\n') }];
}
