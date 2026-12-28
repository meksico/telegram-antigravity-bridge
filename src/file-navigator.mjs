import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FILE_NAV_STAGING_DIR, FILE_NAV_STATE_FILE, STATE_DIR } from './config.mjs';
import { detectOutboundMimeType } from './outbound.mjs';
import {
  DEFAULT_SENSITIVE_FILE_PATTERNS,
  isPathInside,
  isProtectedTgSyncSecret,
  matchesSensitiveFile,
  resolveCanonical,
} from './policy.mjs';
import { escapeHtml } from './telegram.mjs';
import { formatBytesCompact } from './voice.mjs';

export const DEFAULT_FILES_PAGE_SIZE = 10;
export const DEFAULT_FILES_LARGE_CONFIRM_BYTES = 20 * 1024 * 1024; // 20 MiB
export const DEFAULT_FILES_UPLOAD_TTL_SECONDS = 300; // 5 minutes
export const DEFAULT_FILES_COMPRESSED_PHOTO_UPLOAD = 'confirm'; // confirm | reject | allow
export const DEFAULT_FILES_MAX_STATE_ENTRIES = 100;
export const DEFAULT_FILES_DELETE_SCAN_MAX_ENTRIES = 10_000;
export const DEFAULT_FILES_DELETE_SCAN_MAX_DEPTH = 64;
export const DEFAULT_FILES_MKDIR_MAX_DEPTH = 16;
export const PENDING_UPLOAD_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const TELEGRAM_MAX_CALLBACK_BYTES = 64;
export const TELEGRAM_MAX_COPY_TEXT_CHARS = 256;

const VALID_COMPRESSED_PHOTO_UPLOAD_POLICIES = new Set(['confirm', 'reject', 'allow']);
const MAX_BUTTON_LABEL_CHARS = 48;

/**
 * Normalizes the `/files` compressed Telegram photo upload policy (`confirm` default | `reject` | `allow`).
 */
export function normalizeCompressedPhotoUploadPolicy(raw) {
  const normalized = String(raw ?? '').trim().toLowerCase();
  return VALID_COMPRESSED_PHOTO_UPLOAD_POLICIES.has(normalized)
    ? normalized
    : DEFAULT_FILES_COMPRESSED_PHOTO_UPLOAD;
}

/**
 * Normalizes the per-session file-tap mode (`'download'` default | `'copy'`).
 */
export function normalizeTapMode(mode) {
  return mode === 'copy' ? 'copy' : 'download';
}

/**
 * Builds a native Telegram `CopyTextButton` when `copyText` fits within Telegram's
 * 256-character `copy_text.text` limit, falling back to `callback_data` for ultra-long paths.
 */
export function buildCopyTextOrFallbackButton({ text, copyText, fallbackCallbackData }) {
  const value = String(copyText ?? '');
  if (value.length >= 1 && value.length <= TELEGRAM_MAX_COPY_TEXT_CHARS) {
    return { text, copy_text: { text: value } };
  }
  return { text, callback_data: fallbackCallbackData };
}

function expandHome(rawPath) {
  const s = String(rawPath ?? '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  return s;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function truncateButtonName(name, maxChars = 34) {
  const s = String(name ?? '');
  if (s.length <= maxChars) return s;
  if (maxChars <= 4) return s.slice(0, maxChars);
  const dotIdx = s.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx > s.length - 8 && s.length - dotIdx < maxChars - 6) {
    const ext = s.slice(dotIdx);
    const keep = maxChars - ext.length - 1;
    return `${s.slice(0, Math.max(1, keep))}…${ext}`;
  }
  return `${s.slice(0, maxChars - 1)}…`;
}

function buildSensitivePatterns(config = {}) {
  return Array.from(
    new Set([
      ...DEFAULT_SENSITIVE_FILE_PATTERNS,
      ...(Array.isArray(config?.sensitiveFilePatterns) ? config.sensitiveFilePatterns : []),
    ])
  );
}

/**
 * Resolves configured `files.allowedRoots` (falling back to `[acp.projectsRoot]` if unset)
 * into deduplicated canonical directory roots with clean display labels (`REQ-ACP-022`).
 */
export function resolveConfiguredFileRoots(config = {}) {
  const configured = Array.isArray(config?.files?.allowedRoots)
    ? config.files.allowedRoots.map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];

  let rawRoots = configured;
  let source = 'allowedRoots';
  if (rawRoots.length === 0) {
    const fallbackProjectsRoot = String(config?.acp?.projectsRoot ?? '').trim();
    if (fallbackProjectsRoot) {
      rawRoots = [fallbackProjectsRoot];
      source = 'projectsRoot';
    } else {
      return { roots: [], source: 'none', invalidRoots: [] };
    }
  }

  const seenCanonical = new Set();
  const roots = [];
  const invalidRoots = [];

  for (const raw of rawRoots) {
    const expanded = expandHome(raw);
    if (!expanded) continue;
    const resolved = path.resolve(expanded);
    let canonical = '';
    try {
      canonical = fs.realpathSync(resolved);
      const st = fs.statSync(canonical);
      if (!st.isDirectory()) {
        invalidRoots.push({ rawPath: raw, reason: 'not_directory' });
        continue;
      }
    } catch {
      invalidRoots.push({ rawPath: raw, reason: 'not_found' });
      continue;
    }

    if (seenCanonical.has(canonical)) continue;
    seenCanonical.add(canonical);

    roots.push({
      index: roots.length,
      rawPath: raw,
      canonicalPath: canonical,
      label: path.basename(canonical) || canonical,
    });
  }

  // Disambiguate duplicate basenames by prefixing parent folder name
  const labelCounts = new Map();
  for (const r of roots) {
    const key = r.label.toLowerCase();
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }
  for (const r of roots) {
    if ((labelCounts.get(r.label.toLowerCase()) ?? 0) > 1) {
      const parentName = path.basename(path.dirname(r.canonicalPath));
      if (parentName) {
        r.label = `${parentName}/${r.label}`;
      }
    }
  }

  return { roots, source, invalidRoots };
}

/**
 * Fail-closed check for TgSync secrets/state and sensitive files (`.env*`, keys,
 * `.state/`, `config.local.json`, `~/.gemini/config/profiles/*`, etc.).
 */
export function isSensitiveOrProtectedNavPath(rawPath, canonicalPath, config = {}) {
  const rootDir = config?.rootDir;
  if (
    (rawPath && isProtectedTgSyncSecret(rawPath, rootDir)) ||
    (canonicalPath && isProtectedTgSyncSecret(canonicalPath, rootDir))
  ) {
    return { blocked: true, reason: 'tgsync_secret' };
  }

  const patterns = buildSensitivePatterns(config);
  if (
    (rawPath && matchesSensitiveFile(rawPath, patterns)) ||
    (canonicalPath && matchesSensitiveFile(canonicalPath, patterns))
  ) {
    return { blocked: true, reason: 'sensitive_file' };
  }

  return { blocked: false, reason: null };
}

/**
 * Finds the most specific configured root containing `canonicalPath`.
 */
export function matchAllowedRoot(canonicalPath, roots = []) {
  if (!canonicalPath || !Array.isArray(roots) || roots.length === 0) return null;
  let best = null;
  for (const root of roots) {
    if (!root?.canonicalPath) continue;
    if (isPathInside(canonicalPath, root.canonicalPath)) {
      if (!best || root.canonicalPath.length > best.canonicalPath.length) {
        best = root;
      }
    }
  }
  return best;
}

/**
 * Formats a canonical directory/file path cleanly relative to its matched allowed root.
 */
export function formatDisplayBreadcrumb(canonicalPath, roots = []) {
  const matched = matchAllowedRoot(canonicalPath, roots);
  if (!matched) return path.basename(canonicalPath) || canonicalPath;
  const rel = path.relative(matched.canonicalPath, canonicalPath);
  if (!rel) return matched.label;
  return `${matched.label}/${rel.split(path.sep).join('/')}`;
}

/**
 * Validates that a directory path exists, resolves inside `roots` (strict `realpath` jail),
 * and is not a sensitive/protected directory.
 */
export function validateNavDirectory(rawDirPath, roots = [], config = {}) {
  const expanded = expandHome(rawDirPath);
  if (!expanded) {
    return { ok: false, reason: 'missing_path', message: 'Directory path is empty.' };
  }
  const rawAbs = path.resolve(expanded);
  let canonical;
  let stat;
  try {
    canonical = fs.realpathSync(rawAbs);
    stat = fs.statSync(canonical);
  } catch (err) {
    const code = err?.code === 'EACCES' ? 'permission_denied' : 'not_found';
    return {
      ok: false,
      reason: code,
      message: code === 'permission_denied'
        ? 'Permission denied reading directory.'
        : 'Directory not found.',
    };
  }

  const root = matchAllowedRoot(canonical, roots);
  if (!root) {
    return {
      ok: false,
      reason: 'outside_roots',
      canonicalPath: canonical,
      message: 'Blocked: path escapes configured allowedRoots.',
    };
  }

  const sec = isSensitiveOrProtectedNavPath(rawAbs, canonical, config);
  if (sec.blocked) {
    return {
      ok: false,
      reason: sec.reason,
      canonicalPath: canonical,
      message: 'Blocked by security policy (protected/sensitive directory).',
    };
  }

  if (!stat.isDirectory()) {
    return {
      ok: false,
      reason: 'not_directory',
      canonicalPath: canonical,
      message: 'Target path is not a directory.',
    };
  }

  return { ok: true, canonicalPath: canonical, root, stat };
}

/**
 * Fail-closed validator for downloading a VPS file to Telegram as an uncompressed Document.
 */
export function validateNavFileForDownload(rawFilePath, roots = [], config = {}) {
  const expanded = expandHome(rawFilePath);
  if (!expanded) {
    return { ok: false, reason: 'missing_path', message: 'File path is empty.' };
  }
  const rawAbs = path.resolve(expanded);
  let canonical;
  let stat;
  try {
    canonical = fs.realpathSync(rawAbs);
    stat = fs.statSync(canonical);
  } catch (err) {
    const code = err?.code === 'EACCES' ? 'permission_denied' : 'not_found';
    return {
      ok: false,
      reason: code,
      message: code === 'permission_denied'
        ? 'Permission denied accessing file.'
        : 'File no longer exists on disk.',
    };
  }

  const root = matchAllowedRoot(canonical, roots);
  if (!root) {
    return {
      ok: false,
      reason: 'outside_roots',
      canonicalPath: canonical,
      message: 'Blocked: file or symlink target escapes configured allowedRoots.',
    };
  }

  const sec = isSensitiveOrProtectedNavPath(rawAbs, canonical, config);
  if (sec.blocked) {
    return {
      ok: false,
      reason: sec.reason,
      canonicalPath: canonical,
      message: `Blocked by security policy: cannot download sensitive file (${path.basename(canonical)}).`,
    };
  }

  if (!stat.isFile()) {
    return {
      ok: false,
      reason: 'not_regular_file',
      canonicalPath: canonical,
      message: 'Target is not a regular file.',
    };
  }

  if (stat.size <= 0) {
    return {
      ok: false,
      reason: 'empty_file',
      canonicalPath: canonical,
      sizeBytes: 0,
      message: `Empty file (0 B) — Telegram cannot send 0-byte files (${path.basename(canonical)}).`,
    };
  }

  const maxDownloadBytes = Number(config?.files?.maxDownloadBytes) || 50 * 1024 * 1024;
  if (stat.size > maxDownloadBytes) {
    return {
      ok: false,
      reason: 'too_large',
      canonicalPath: canonical,
      sizeBytes: stat.size,
      maxDownloadBytes,
      message:
        `File exceeds Telegram upload limit (${formatBytesCompact(stat.size)} > ` +
        `${formatBytesCompact(maxDownloadBytes)}).`,
    };
  }

  try {
    fs.accessSync(canonical, fs.constants.R_OK);
  } catch {
    return {
      ok: false,
      reason: 'permission_denied',
      canonicalPath: canonical,
      message: `Permission denied reading ${path.basename(canonical)}.`,
    };
  }

  const largeConfirmThreshold = Number.isFinite(Number(config?.files?.largeFileConfirmBytes))
    ? Number(config.files.largeFileConfirmBytes)
    : DEFAULT_FILES_LARGE_CONFIRM_BYTES;

  return {
    ok: true,
    canonicalPath: canonical,
    fileName: path.basename(canonical),
    mimeType: detectOutboundMimeType(canonical),
    sizeBytes: stat.size,
    maxDownloadBytes,
    needsConfirm: largeConfirmThreshold > 0 && stat.size > largeConfirmThreshold,
    root,
  };
}

/**
 * Fail-closed validator for copying a VPS file's full canonical path (`REQ-ACP-022`).
 * Enforces the same `allowedRoots` `realpath` jail and sensitive/protected file blocks
 * as downloads, while permitting 0-byte and oversized files (since no file transfer occurs).
 */
export function validateNavFileForPathCopy(rawFilePath, roots = [], config = {}) {
  const expanded = expandHome(rawFilePath);
  if (!expanded) {
    return { ok: false, reason: 'missing_path', message: 'File path is empty.' };
  }
  const rawAbs = path.resolve(expanded);
  let canonical;
  let stat;
  try {
    canonical = fs.realpathSync(rawAbs);
    stat = fs.statSync(canonical);
  } catch (err) {
    const code = err?.code === 'EACCES' ? 'permission_denied' : 'not_found';
    return {
      ok: false,
      reason: code,
      message: code === 'permission_denied'
        ? 'Permission denied accessing file.'
        : 'File no longer exists on disk.',
    };
  }

  const root = matchAllowedRoot(canonical, roots);
  if (!root) {
    return {
      ok: false,
      reason: 'outside_roots',
      canonicalPath: canonical,
      message: 'Blocked: file or symlink target escapes configured allowedRoots.',
    };
  }

  const sec = isSensitiveOrProtectedNavPath(rawAbs, canonical, config);
  if (sec.blocked) {
    return {
      ok: false,
      reason: sec.reason,
      canonicalPath: canonical,
      message: `Blocked by security policy: cannot expose sensitive file (${path.basename(canonical)}).`,
    };
  }

  if (!stat.isFile()) {
    return {
      ok: false,
      reason: 'not_regular_file',
      canonicalPath: canonical,
      message: 'Target is not a regular file.',
    };
  }

  return {
    ok: true,
    canonicalPath: canonical,
    fileName: path.basename(canonical),
    sizeBytes: stat.size,
    root,
  };
}

/**
 * Resolves a `/files [subpath]` argument against configured allowed roots (`REQ-ACP-022`).
 */
export function resolveNavigatorShortcut(rawArg = '', roots = [], config = {}) {
  if (!Array.isArray(roots) || roots.length === 0) {
    return {
      ok: false,
      reason: 'no_roots',
      message:
        'No allowed roots configured. Set files.allowedRoots in config.local.json ' +
        '(or TGSYNC_FILES_ALLOWED_ROOTS / TGSYNC_PROJECTS_ROOT in .env).',
    };
  }

  const cleaned = String(rawArg ?? '').trim();
  if (!cleaned) {
    if (roots.length === 1) {
      return { ok: true, kind: 'dir', dirPath: roots[0].canonicalPath, root: roots[0] };
    }
    return { ok: true, kind: 'home' };
  }

  const candidates = [];
  const expanded = expandHome(cleaned);
  if (path.isAbsolute(expanded)) {
    candidates.push(expanded);
  } else {
    const normalizedRel = cleaned.replace(/^\/+/, '');
    const segments = normalizedRel.split('/').filter(Boolean);
    if (segments.length > 0) {
      const firstSegLower = segments[0].toLowerCase();
      // Match root label prefix (e.g. "projects/my-app/src" or "Downloads/file.pdf")
      for (const root of roots) {
        const labelLower = root.label.toLowerCase();
        if (labelLower === firstSegLower) {
          candidates.push(path.join(root.canonicalPath, ...segments.slice(1)));
        } else if (normalizedRel.toLowerCase() === labelLower) {
          candidates.push(root.canonicalPath);
        } else if (normalizedRel.toLowerCase().startsWith(`${labelLower}/`)) {
          candidates.push(path.join(root.canonicalPath, normalizedRel.slice(root.label.length + 1)));
        }
      }
    }
    // Also try relative to each root in configured order
    for (const root of roots) {
      candidates.push(path.join(root.canonicalPath, normalizedRel));
    }
  }

  let firstSecurityError = null;
  const seen = new Set();

  for (const cand of candidates) {
    const resolvedCand = path.resolve(cand);
    if (seen.has(resolvedCand)) continue;
    seen.add(resolvedCand);

    // Check canonical containment even before stat so traversal/escape errors report clearly
    const canonicalProbe = resolveCanonical(resolvedCand);
    const secProbe = isSensitiveOrProtectedNavPath(resolvedCand, canonicalProbe, config);
    if (secProbe.blocked) {
      if (!firstSecurityError) {
        firstSecurityError = {
          ok: false,
          reason: secProbe.reason,
          message: `Blocked by security policy (${path.basename(resolvedCand)}).`,
        };
      }
      continue;
    }

    if (!fs.existsSync(resolvedCand)) {
      // If user explicitly passed an absolute path outside roots, report outside_roots cleanly
      if (path.isAbsolute(expanded) && !matchAllowedRoot(canonicalProbe, roots)) {
        return {
          ok: false,
          reason: 'outside_roots',
          message: 'Blocked: path is outside configured allowedRoots.',
        };
      }
      continue;
    }

    let canonical;
    let stat;
    try {
      canonical = fs.realpathSync(resolvedCand);
      stat = fs.statSync(canonical);
    } catch {
      continue;
    }

    const root = matchAllowedRoot(canonical, roots);
    if (!root) {
      if (!firstSecurityError) {
        firstSecurityError = {
          ok: false,
          reason: 'outside_roots',
          message: 'Blocked: path or symlink escapes configured allowedRoots.',
        };
      }
      continue;
    }

    const sec = isSensitiveOrProtectedNavPath(resolvedCand, canonical, config);
    if (sec.blocked) {
      if (!firstSecurityError) {
        firstSecurityError = {
          ok: false,
          reason: sec.reason,
          message: `Blocked by security policy (${path.basename(canonical)}).`,
        };
      }
      continue;
    }

    if (stat.isDirectory()) {
      return { ok: true, kind: 'dir', dirPath: canonical, root };
    }
    if (stat.isFile()) {
      return {
        ok: true,
        kind: 'file',
        filePath: canonical,
        dirPath: path.dirname(canonical),
        root,
        stat,
      };
    }
  }

  if (firstSecurityError) return firstSecurityError;
  return {
    ok: false,
    reason: 'not_found',
    message: `Path not found inside allowed roots: ${cleaned}`,
  };
}

/**
 * Returns true if any normalized path segment equals `.git` (case-insensitive).
 */
export function hasGitPathSegment(targetPath) {
  const normalized = String(targetPath ?? '').replace(/\\/g, '/');
  return normalized.split('/').some((seg) => seg.toLowerCase() === '.git');
}

/**
 * Sanitizes and validates a relative folder path for zero-LLM folder creation (`REQ-ACP-022`).
 * Supports nested relative paths like `docs/2026/drafts` while rejecting traversal, absolute
 * paths, backslashes, control characters, excessive depth, and `.git` segments.
 */
export function sanitizeFolderRelativePath(rawInput) {
  const raw = String(rawInput ?? '').trim();
  if (!raw) {
    return { ok: false, reason: 'invalid_folder_name', message: 'Folder name cannot be empty.' };
  }
  if (raw.length > 512) {
    return { ok: false, reason: 'invalid_folder_name', message: 'Folder path is too long (max 512 chars).' };
  }
  if (raw.includes('\0') || /[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, reason: 'invalid_folder_name', message: 'Folder name contains invalid control characters.' };
  }
  if (raw.includes('\\')) {
    return { ok: false, reason: 'invalid_folder_name', message: 'Backslashes are not allowed in folder names.' };
  }
  if (raw.startsWith('/')) {
    return { ok: false, reason: 'invalid_folder_name', message: 'Use a relative folder name (no leading "/").' };
  }

  const stripped = raw.replace(/\/+$/, '');
  if (!stripped) {
    return { ok: false, reason: 'invalid_folder_name', message: 'Folder name cannot be empty.' };
  }

  const segments = stripped.split('/');
  if (segments.length > DEFAULT_FILES_MKDIR_MAX_DEPTH) {
    return {
      ok: false,
      reason: 'invalid_folder_name',
      message: `Folder nesting exceeds max depth (${DEFAULT_FILES_MKDIR_MAX_DEPTH}).`,
    };
  }

  for (const seg of segments) {
    if (!seg) {
      return { ok: false, reason: 'invalid_folder_name', message: 'Folder path contains empty segments ("//").' };
    }
    if (seg === '.' || seg === '..') {
      return { ok: false, reason: 'invalid_folder_name', message: 'Relative traversal segments ("." / "..") are not allowed.' };
    }
    if (seg.length > 200) {
      return { ok: false, reason: 'invalid_folder_name', message: `Folder segment too long (max 200 chars): ${seg.slice(0, 32)}…` };
    }
    if (seg.toLowerCase() === '.git') {
      return { ok: false, reason: 'protected_git_dir', message: 'Blocked by security policy: cannot create .git directories.' };
    }
  }

  return { ok: true, segments, normalizedRel: segments.join('/') };
}

/**
 * Parses `/files [subpath|mkdir <path>|rmdir <path>]` arguments cleanly.
 */
export function parseFilesCommandArgs(rawArg = '') {
  const cleaned = String(rawArg ?? '').trim();
  const mkdirMatch = cleaned.match(/^mkdir(?:\s+([\s\S]*))?$/i);
  if (mkdirMatch) {
    return { action: 'mkdir', targetArg: String(mkdirMatch[1] ?? '').trim(), rawArg: cleaned };
  }
  const rmdirMatch = cleaned.match(/^rmdir(?:\s+([\s\S]*))?$/i);
  if (rmdirMatch) {
    return { action: 'rmdir', targetArg: String(rmdirMatch[1] ?? '').trim(), rawArg: cleaned };
  }
  return { action: 'browse', targetArg: cleaned, rawArg: cleaned };
}

/**
 * Fail-closed validator for creating a folder (optionally nested) inside `parentDir` (`REQ-ACP-022`).
 */
export function validateCreateFolderTarget({ parentDir, rawName, roots = [], config = {} }) {
  if (config?.files?.allowFolderOps === false) {
    return {
      ok: false,
      reason: 'folder_ops_disabled',
      message: 'Folder creation/deletion is disabled (files.allowFolderOps=false).',
    };
  }

  const dirCheck = validateNavDirectory(parentDir, roots, config);
  if (!dirCheck.ok) {
    return { ok: false, reason: dirCheck.reason, message: dirCheck.message };
  }

  if (hasGitPathSegment(dirCheck.canonicalPath)) {
    return {
      ok: false,
      reason: 'protected_git_dir',
      message: 'Blocked by security policy: cannot create folders inside a .git directory.',
    };
  }

  const clean = sanitizeFolderRelativePath(rawName);
  if (!clean.ok) return clean;

  let deepestExisting = dirCheck.canonicalPath;
  for (let i = 0; i < clean.segments.length; i += 1) {
    const seg = clean.segments[i];
    const stepRaw = path.join(dirCheck.canonicalPath, ...clean.segments.slice(0, i + 1));
    const canonicalStep = resolveCanonical(stepRaw);
    if (!matchAllowedRoot(canonicalStep, roots)) {
      return {
        ok: false,
        reason: 'outside_roots',
        message: 'Blocked: folder destination escapes configured allowedRoots.',
      };
    }

    const sec = isSensitiveOrProtectedNavPath(stepRaw, canonicalStep, config);
    if (sec.blocked) {
      return {
        ok: false,
        reason: sec.reason,
        message: `Blocked by security policy: cannot create protected/sensitive path (${seg}).`,
      };
    }

    let st = null;
    try {
      st = fs.lstatSync(stepRaw);
    } catch {
      st = null;
    }

    if (st) {
      if (st.isSymbolicLink()) {
        return {
          ok: false,
          reason: 'target_is_symlink',
          message: `Blocked: path traverses or targets a symlink (${seg}).`,
        };
      }
      if (!st.isDirectory()) {
        return {
          ok: false,
          reason: 'target_exists_as_file',
          message: `Cannot create folder: "${seg}" already exists as a file.`,
        };
      }
      if (i === clean.segments.length - 1) {
        return {
          ok: false,
          reason: 'already_exists',
          message: `Folder already exists: ${clean.normalizedRel}`,
        };
      }
      deepestExisting = stepRaw;
    }
  }

  try {
    fs.accessSync(deepestExisting, fs.constants.W_OK);
  } catch {
    return {
      ok: false,
      reason: 'permission_denied',
      message: `Permission denied creating folder inside ${path.basename(deepestExisting)}.`,
    };
  }

  const targetPath = path.join(dirCheck.canonicalPath, ...clean.segments);
  const canonicalTarget = resolveCanonical(targetPath);

  return {
    ok: true,
    parentDir: dirCheck.canonicalPath,
    targetPath,
    canonicalTarget,
    normalizedRel: clean.normalizedRel,
    folderName: clean.segments[clean.segments.length - 1],
    segments: clean.segments,
    root: dirCheck.root,
  };
}

/**
 * Resolves a `/files mkdir <path>` shortcut against configured roots without creating anything yet.
 */
export function resolveMkdirShortcut(rawArg = '', roots = [], config = {}) {
  if (config?.files?.allowFolderOps === false) {
    return {
      ok: false,
      reason: 'folder_ops_disabled',
      message: 'Folder creation/deletion is disabled (files.allowFolderOps=false).',
    };
  }
  if (!Array.isArray(roots) || roots.length === 0) {
    return {
      ok: false,
      reason: 'no_roots',
      message:
        'No allowed roots configured. Set files.allowedRoots in config.local.json ' +
        '(or TGSYNC_FILES_ALLOWED_ROOTS / TGSYNC_PROJECTS_ROOT in .env).',
    };
  }

  const cleaned = String(rawArg ?? '').trim();
  if (!cleaned) {
    return { ok: false, reason: 'missing_path', message: 'Usage: /files mkdir <folder-path>' };
  }
  if (cleaned.includes('\0') || /[\x00-\x1f\x7f]/.test(cleaned)) {
    return { ok: false, reason: 'invalid_folder_name', message: 'Folder path contains invalid control characters.' };
  }
  if (cleaned.includes('\\')) {
    return { ok: false, reason: 'invalid_folder_name', message: 'Backslashes are not allowed in folder paths.' };
  }

  const expanded = expandHome(cleaned);
  if (path.isAbsolute(expanded)) {
    const rawSegs = expanded.replace(/\/+$/, '').split('/').filter(Boolean);
    if (rawSegs.some((seg) => seg === '.' || seg === '..')) {
      return {
        ok: false,
        reason: 'invalid_folder_name',
        message: 'Relative traversal segments ("." / "..") are not allowed.',
      };
    }
    const canonicalProbe = resolveCanonical(expanded);
    const root = matchAllowedRoot(canonicalProbe, roots);
    if (!root) {
      return {
        ok: false,
        reason: 'outside_roots',
        message: 'Blocked: folder path is outside configured allowedRoots.',
      };
    }
    const rel = path.relative(root.canonicalPath, canonicalProbe);
    if (!rel) {
      return {
        ok: false,
        reason: 'already_exists',
        message: 'Target path is an existing allowed root directory.',
      };
    }
    return validateCreateFolderTarget({
      parentDir: root.canonicalPath,
      rawName: rel.split(path.sep).join('/'),
      roots,
      config,
    });
  }

  const stripped = cleaned.replace(/\/+$/, '');
  if (!stripped) {
    return { ok: false, reason: 'invalid_folder_name', message: 'Folder name cannot be empty.' };
  }
  const relCheck = sanitizeFolderRelativePath(stripped);
  if (!relCheck.ok) return relCheck;

  const normalizedRel = relCheck.normalizedRel;
  const relLower = normalizedRel.toLowerCase();

  // Match root-label prefixes (longest first so disambiguated `parent/label` wins over `label`)
  const sortedRoots = [...roots].sort((a, b) => b.label.length - a.label.length);
  for (const root of sortedRoots) {
    const labelLower = root.label.toLowerCase();
    if (relLower === labelLower) {
      return {
        ok: false,
        reason: 'already_exists',
        message: 'Target is an existing allowed root. Specify a subfolder name (e.g. /files mkdir <root>/new-folder).',
      };
    }
    if (relLower.startsWith(`${labelLower}/`)) {
      const remainder = normalizedRel.slice(root.label.length + 1);
      return validateCreateFolderTarget({
        parentDir: root.canonicalPath,
        rawName: remainder,
        roots,
        config,
      });
    }
  }

  if (roots.length === 1) {
    return validateCreateFolderTarget({
      parentDir: roots[0].canonicalPath,
      rawName: normalizedRel,
      roots,
      config,
    });
  }

  return {
    ok: false,
    reason: 'ambiguous_root',
    message:
      `Multiple roots configured — prefix with a root name (e.g. /files mkdir ${roots[0].label}/new-folder). ` +
      `Available roots: ${roots.map((r) => r.label).join(', ')}`,
  };
}

/**
 * Validates and creates a folder (optionally nested) inside `parentDir` (`REQ-ACP-022`).
 */
export function createNavFolder({ parentDir, rawName, roots = [], config = {} }) {
  const check = validateCreateFolderTarget({ parentDir, rawName, roots, config });
  if (!check.ok) return check;

  try {
    fs.mkdirSync(check.targetPath, { recursive: true, mode: 0o755 });
  } catch (err) {
    return {
      ok: false,
      reason: err?.code === 'EACCES' || err?.code === 'EPERM' ? 'permission_denied' : 'mkdir_error',
      message: `Failed to create folder: ${err?.message || err}`,
    };
  }

  let canonicalCreated = '';
  try {
    canonicalCreated = fs.realpathSync(check.targetPath);
  } catch (err) {
    return {
      ok: false,
      reason: 'mkdir_error',
      message: `Created folder could not be verified: ${err?.message || err}`,
    };
  }

  if (!matchAllowedRoot(canonicalCreated, roots)) {
    return {
      ok: false,
      reason: 'outside_roots',
      message: 'Blocked: created folder resolved outside configured allowedRoots.',
    };
  }

  return {
    ok: true,
    createdPath: canonicalCreated,
    parentDir: check.parentDir,
    folderName: check.folderName,
    normalizedRel: check.normalizedRel,
    root: check.root,
  };
}

/**
 * BFS safety & summary scanner for folder deletion (`REQ-ACP-022`).
 * Never follows symlinks, fails closed on unreadable subdirectories, and blocks immediately if
 * any descendant is `.git`, a configured root, the TgSync repo root, or a sensitive/protected file.
 */
export function inspectDirectoryForDelete(
  canonicalTarget,
  {
    roots = [],
    config = {},
    maxEntries = DEFAULT_FILES_DELETE_SCAN_MAX_ENTRIES,
    maxDepth = DEFAULT_FILES_DELETE_SCAN_MAX_DEPTH,
  } = {}
) {
  const queue = [{ dir: canonicalTarget, depth: 0 }];
  let head = 0;
  const configRootCanonical = config?.rootDir ? resolveCanonical(config.rootDir) : '';
  const rootSet = new Set(roots.map((r) => r?.canonicalPath).filter(Boolean));

  let fileCount = 0;
  let dirCount = 0;
  let symlinkCount = 0;
  let totalItems = 0;
  let totalBytes = 0;
  let truncated = false;

  while (head < queue.length) {
    const { dir, depth } = queue[head];
    head += 1;

    let dirents;
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      const code = err?.code === 'EACCES' || err?.code === 'EPERM' ? 'permission_denied' : 'read_error';
      return {
        ok: false,
        reason: code,
        message:
          code === 'permission_denied'
            ? 'Blocked: permission denied inspecting a subfolder (cannot verify contents are safe).'
            : `Cannot inspect folder contents: ${err?.message || err}`,
      };
    }

    for (const dirent of dirents) {
      const entryPath = path.join(dir, dirent.name);
      const relPath = path.relative(canonicalTarget, entryPath).split(path.sep).join('/');

      if (dirent.name.toLowerCase() === '.git') {
        return {
          ok: false,
          reason: 'contains_git_repo',
          offendingPath: relPath,
          message: `Blocked: folder contains a .git repository (${relPath}).`,
        };
      }

      if (rootSet.has(entryPath)) {
        return {
          ok: false,
          reason: 'contains_allowed_root',
          offendingPath: relPath,
          message: `Blocked: folder contains a configured allowedRoot (${relPath}).`,
        };
      }

      if (configRootCanonical && entryPath === configRootCanonical) {
        return {
          ok: false,
          reason: 'protected_tgsync_dir',
          offendingPath: relPath,
          message: 'Blocked: folder contains the TgSync installation directory.',
        };
      }

      const sec = isSensitiveOrProtectedNavPath(entryPath, entryPath, config);
      if (sec.blocked) {
        return {
          ok: false,
          reason: sec.reason === 'tgsync_secret' ? 'contains_tgsync_secret' : 'contains_sensitive_file',
          offendingPath: relPath,
          message: `Blocked by security policy: folder contains protected/sensitive file (${relPath}).`,
        };
      }

      totalItems += 1;
      if (dirent.isSymbolicLink()) {
        symlinkCount += 1;
      } else if (dirent.isDirectory()) {
        dirCount += 1;
        if (depth + 1 <= maxDepth) {
          queue.push({ dir: entryPath, depth: depth + 1 });
        } else {
          truncated = true;
        }
      } else {
        fileCount += 1;
        try {
          const st = fs.lstatSync(entryPath);
          totalBytes += st.size || 0;
        } catch {
          // Best-effort byte counting
        }
      }

      if (totalItems >= maxEntries) {
        truncated = true;
        return {
          ok: true,
          isEmpty: false,
          fileCount,
          dirCount,
          symlinkCount,
          totalItems,
          totalBytes,
          truncated: true,
        };
      }
    }
  }

  return {
    ok: true,
    isEmpty: totalItems === 0,
    fileCount,
    dirCount,
    symlinkCount,
    totalItems,
    totalBytes,
    truncated,
  };
}

/**
 * Formats a folder-delete scan summary concisely for confirmation cards and audit messages.
 */
export function formatDeleteSummaryCompact(summary) {
  if (!summary || summary.isEmpty) return 'empty folder';
  const parts = [];
  if (summary.fileCount > 0) {
    parts.push(`${summary.fileCount} ${summary.fileCount === 1 ? 'file' : 'files'}`);
  }
  if (summary.dirCount > 0) {
    parts.push(`${summary.dirCount} ${summary.dirCount === 1 ? 'folder' : 'folders'}`);
  }
  if (summary.symlinkCount > 0) {
    parts.push(`${summary.symlinkCount} ${summary.symlinkCount === 1 ? 'symlink' : 'symlinks'}`);
  }
  const sizePrefix = summary.truncated ? '≥ ' : '';
  const sizeLabel = `${sizePrefix}${formatBytesCompact(summary.totalBytes || 0)}`;
  if (parts.length === 0) return sizeLabel;
  parts.push(summary.truncated ? `${sizeLabel} (scan capped)` : sizeLabel);
  return parts.join(' · ');
}

/**
 * Lightweight non-recursive check controlling whether the `🗑 Delete this folder` button
 * should be offered for the currently viewed directory.
 */
export function canOfferDeleteCurrentDir(dirPath, roots = [], config = {}) {
  if (config?.files?.allowFolderOps === false || !dirPath) return false;
  const expanded = expandHome(dirPath);
  if (!expanded) return false;
  const rawAbs = path.resolve(expanded);
  let canonical;
  try {
    const lstat = fs.lstatSync(rawAbs);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return false;
    canonical = fs.realpathSync(rawAbs);
  } catch {
    return false;
  }
  if (canonical === path.parse(canonical).root) return false;
  if (canonical === resolveCanonical(os.homedir())) return false;
  if (!matchAllowedRoot(canonical, roots)) return false;
  if (roots.some((r) => r?.canonicalPath && (r.canonicalPath === canonical || isPathInside(r.canonicalPath, canonical)))) {
    return false;
  }
  if (config?.rootDir) {
    const tgRoot = resolveCanonical(config.rootDir);
    if (tgRoot && (canonical === tgRoot || isPathInside(tgRoot, canonical))) return false;
  }
  if (hasGitPathSegment(canonical)) return false;
  if (isSensitiveOrProtectedNavPath(rawAbs, canonical, config).blocked) return false;
  return true;
}

/**
 * Fail-closed validator for deleting a folder inside configured `allowedRoots` (`REQ-ACP-022`).
 * Blocks roots (and ancestors), `/` and `~`, symlinks, TgSync repo/state, `.git` directories,
 * and any subtree containing `.git`, secrets, sensitive files, or unreadable subdirectories.
 */
export function validateDeleteFolderTarget(rawDirPath, roots = [], config = {}) {
  if (config?.files?.allowFolderOps === false) {
    return {
      ok: false,
      reason: 'folder_ops_disabled',
      message: 'Folder creation/deletion is disabled (files.allowFolderOps=false).',
    };
  }

  const expanded = expandHome(rawDirPath);
  if (!expanded) {
    return { ok: false, reason: 'missing_path', message: 'Directory path is empty.' };
  }

  const rawAbs = path.resolve(expanded);
  if (path.dirname(rawAbs) === rawAbs) {
    return { ok: false, reason: 'protected_system_dir', message: 'Blocked: cannot delete filesystem root.' };
  }

  let lstat;
  try {
    lstat = fs.lstatSync(rawAbs);
  } catch (err) {
    const code = err?.code === 'EACCES' || err?.code === 'EPERM' ? 'permission_denied' : 'not_found';
    return {
      ok: false,
      reason: code,
      message: code === 'permission_denied' ? 'Permission denied accessing folder.' : 'Folder not found.',
    };
  }

  if (lstat.isSymbolicLink()) {
    return {
      ok: false,
      reason: 'target_is_symlink',
      message: `Blocked: refusing to delete symlink (${path.basename(rawAbs)}).`,
    };
  }
  if (!lstat.isDirectory()) {
    return { ok: false, reason: 'not_directory', message: 'Target is not a directory.' };
  }

  let canonical;
  let canonicalParent;
  try {
    canonical = fs.realpathSync(rawAbs);
    canonicalParent = fs.realpathSync(path.dirname(rawAbs));
  } catch (err) {
    const code = err?.code === 'EACCES' || err?.code === 'EPERM' ? 'permission_denied' : 'not_found';
    return {
      ok: false,
      reason: code,
      message: code === 'permission_denied' ? 'Permission denied resolving folder.' : 'Folder not found.',
    };
  }

  if (path.join(canonicalParent, path.basename(rawAbs)) !== canonical) {
    return {
      ok: false,
      reason: 'target_is_symlink',
      message: 'Blocked: target path traverses a symlink.',
    };
  }

  if (canonical === path.parse(canonical).root || canonical === resolveCanonical(os.homedir())) {
    return {
      ok: false,
      reason: 'protected_system_dir',
      message: 'Blocked: cannot delete filesystem root or home directory.',
    };
  }

  const root = matchAllowedRoot(canonical, roots);
  if (!root) {
    return {
      ok: false,
      reason: 'outside_roots',
      canonicalPath: canonical,
      message: 'Blocked: folder escapes configured allowedRoots.',
    };
  }

  if (roots.some((r) => r?.canonicalPath && (r.canonicalPath === canonical || isPathInside(r.canonicalPath, canonical)))) {
    return {
      ok: false,
      reason: 'protected_root',
      canonicalPath: canonical,
      message: 'Blocked: cannot delete a configured allowedRoot or an ancestor of one.',
    };
  }

  if (config?.rootDir) {
    const tgRoot = resolveCanonical(config.rootDir);
    if (tgRoot && (canonical === tgRoot || isPathInside(tgRoot, canonical))) {
      return {
        ok: false,
        reason: 'protected_tgsync_dir',
        canonicalPath: canonical,
        message: 'Blocked: cannot delete the TgSync installation directory.',
      };
    }
  }

  if (hasGitPathSegment(canonical)) {
    return {
      ok: false,
      reason: 'protected_git_dir',
      canonicalPath: canonical,
      message: 'Blocked by security policy: cannot delete .git directory.',
    };
  }

  const sec = isSensitiveOrProtectedNavPath(rawAbs, canonical, config);
  if (sec.blocked) {
    return {
      ok: false,
      reason: sec.reason,
      canonicalPath: canonical,
      message: 'Blocked by security policy: cannot delete protected/sensitive directory.',
    };
  }

  try {
    fs.accessSync(path.dirname(canonical), fs.constants.W_OK);
  } catch {
    return {
      ok: false,
      reason: 'permission_denied',
      canonicalPath: canonical,
      message: `Permission denied deleting folder inside ${path.basename(path.dirname(canonical))}.`,
    };
  }

  const scan = inspectDirectoryForDelete(canonical, { roots, config });
  if (!scan.ok) return scan;

  return {
    ok: true,
    canonicalPath: canonical,
    parentDir: path.dirname(canonical),
    folderName: path.basename(canonical),
    root,
    summary: scan,
  };
}

/**
 * Re-validates (TOCTOU guard) and deletes a directory inside configured `allowedRoots` (`REQ-ACP-022`).
 */
export function deleteNavFolder({ targetDir, roots = [], config = {}, expectedCanonicalPath = '' }) {
  const check = validateDeleteFolderTarget(targetDir, roots, config);
  if (!check.ok) return check;

  if (expectedCanonicalPath && check.canonicalPath !== expectedCanonicalPath) {
    return {
      ok: false,
      reason: 'stale_target',
      message: 'Target directory changed before deletion — please retry.',
    };
  }

  try {
    if (check.summary.isEmpty) {
      fs.rmdirSync(check.canonicalPath);
    } else {
      fs.rmSync(check.canonicalPath, { recursive: true, force: false });
    }
  } catch (err) {
    return {
      ok: false,
      reason: err?.code === 'EACCES' || err?.code === 'EPERM' ? 'permission_denied' : 'delete_error',
      message: `Failed to delete folder: ${err?.message || err}`,
    };
  }

  return {
    ok: true,
    deletedPath: check.canonicalPath,
    parentDir: check.parentDir,
    folderName: check.folderName,
    root: check.root,
    summary: check.summary,
  };
}

/**
 * Reads, classifies, sorts (folders first), and paginates a directory listing with
 * strict `realpath` symlink-escape detection and locked sensitive-file markers.
 */
export function readDirectoryPage(
  dirPath,
  roots = [],
  config = {},
  { showHidden = false, sortBy = 'name', page = 0, pageSize = DEFAULT_FILES_PAGE_SIZE } = {}
) {
  const dirCheck = validateNavDirectory(dirPath, roots, config);
  if (!dirCheck.ok) return dirCheck;

  let dirents;
  try {
    dirents = fs.readdirSync(dirCheck.canonicalPath, { withFileTypes: true });
  } catch (err) {
    return {
      ok: false,
      reason: err?.code === 'EACCES' ? 'permission_denied' : 'read_error',
      message: `Cannot read directory: ${err?.message || err}`,
    };
  }

  const dirs = [];
  const files = [];

  for (const dirent of dirents) {
    const name = dirent.name;
    if (!showHidden && name.startsWith('.')) continue;

    const rawEntryPath = path.join(dirCheck.canonicalPath, name);
    let canonicalTarget = '';
    let stat = null;
    let locked = false;
    let lockReason = null;
    let kind = dirent.isDirectory() ? 'dir' : 'file';

    try {
      canonicalTarget = fs.realpathSync(rawEntryPath);
      stat = fs.statSync(canonicalTarget);
      kind = stat.isDirectory() ? 'dir' : 'file';
    } catch (err) {
      locked = true;
      lockReason = dirent.isSymbolicLink() ? 'broken_symlink' : 'unreadable';
    }

    if (!locked) {
      if (!matchAllowedRoot(canonicalTarget, roots)) {
        locked = true;
        lockReason = 'outside_roots';
      } else {
        const sec = isSensitiveOrProtectedNavPath(rawEntryPath, canonicalTarget, config);
        if (sec.blocked) {
          locked = true;
          lockReason = sec.reason;
        }
      }
    }

    const item = {
      name,
      kind,
      isSymlink: dirent.isSymbolicLink(),
      locked,
      lockReason,
      canonicalPath: locked ? '' : canonicalTarget,
      size: kind === 'file' && stat ? stat.size : 0,
      mtimeMs: stat ? stat.mtimeMs : 0,
    };

    if (kind === 'dir') dirs.push(item);
    else files.push(item);
  }

  const cmp = sortBy === 'mtime'
    ? (a, b) => (b.mtimeMs - a.mtimeMs) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    : (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

  dirs.sort(cmp);
  files.sort(cmp);

  const allEntries = [...dirs, ...files];
  const effectivePageSize = Math.max(4, Math.min(25, Number(pageSize) || DEFAULT_FILES_PAGE_SIZE));
  const totalPages = Math.max(1, Math.ceil(allEntries.length / effectivePageSize));
  const safePage = Math.max(0, Math.min(totalPages - 1, Number(page) || 0));
  const start = safePage * effectivePageSize;
  const pageEntries = allEntries.slice(start, start + effectivePageSize);

  return {
    ok: true,
    dirPath: dirCheck.canonicalPath,
    root: dirCheck.root,
    totalEntries: allEntries.length,
    totalDirs: dirs.length,
    totalFiles: files.length,
    page: safePage,
    totalPages,
    pageEntries,
  };
}

/**
 * Computes parent directory within allowed roots, or returns `{ view: 'home' }` at root top
 * when multiple roots exist.
 */
export function resolveParentNavigation(currentDir, roots = []) {
  const matched = matchAllowedRoot(currentDir, roots);
  if (!matched) {
    return roots.length > 1
      ? { kind: 'home' }
      : roots.length === 1
        ? { kind: 'dir', dirPath: roots[0].canonicalPath }
        : { kind: 'none' };
  }

  if (currentDir === matched.canonicalPath) {
    return roots.length > 1 ? { kind: 'home' } : { kind: 'at_root' };
  }

  const parent = path.dirname(currentDir);
  if (matchAllowedRoot(parent, roots)) {
    return { kind: 'dir', dirPath: parent };
  }
  return roots.length > 1 ? { kind: 'home' } : { kind: 'at_root' };
}

/**
 * Renders the multi-root Roots Home card (`HTML` + inline keyboard).
 */
export function buildRootsHomeView({ navId, roots = [] }) {
  const lines = [
    '🗂 <b>VPS File Navigator</b>',
    `<i>Choose an allowed root directory (${roots.length} configured · zero LLM calls):</i>`,
  ];

  const rows = [];
  for (let i = 0; i < roots.length; i += 1) {
    const r = roots[i];
    const label = truncateButtonName(r.label, MAX_BUTTON_LABEL_CHARS - 4);
    rows.push([{ text: `📁 ${label}`, callback_data: `ac:fs:${navId}:root:${i}` }]);
  }

  return {
    html: lines.join('\n'),
    replyMarkup: { inline_keyboard: rows },
    pageEntries: [],
  };
}

/**
 * Renders a directory browser page (`HTML` + compact inline keyboard with all callback_data <= 64 bytes).
 */
export function buildDirectoryView({
  navId,
  listing,
  roots = [],
  showHidden = false,
  sortBy = 'name',
  tapMode = 'download',
  armedUpload = null,
  allowFolderOps = true,
  deleteMode = false,
  armedMkdir = null,
  canDeleteCurrent = false,
}) {
  const breadcrumb = formatDisplayBreadcrumb(listing.dirPath, roots);
  const sortLabel = sortBy === 'mtime' ? 'Newest' : 'A-Z';
  const hiddenLabel = showHidden ? 'On' : 'Off';
  const mode = normalizeTapMode(tapMode);
  const isCopyMode = mode === 'copy';
  const tapLabel = isCopyMode ? 'Copy path' : 'Download';
  const isDeleteMode = Boolean(allowFolderOps && deleteMode);
  const isMkdirArmedHere = Boolean(allowFolderOps && armedMkdir && armedMkdir.expiresAt > Date.now());

  const lines = [
    `🗂 <b>${escapeHtml(breadcrumb)}</b>`,
    `<i>${listing.totalDirs} folders · ${listing.totalFiles} files · Page ${listing.page + 1}/${listing.totalPages} · Tap: ${tapLabel} · Sort: ${sortLabel} · Hidden: ${hiddenLabel}</i>`,
  ];

  const isArmedHere = Boolean(armedUpload && armedUpload.expiresAt > Date.now());
  if (isArmedHere) {
    const minsLeft = Math.max(1, Math.ceil((armedUpload.expiresAt - Date.now()) / 60_000));
    lines.push(
      `📤 <b>Upload Mode Active</b> — send files via <b>📎 → File</b> (uncompressed) to preserve raw PNG transparency &amp; exact names (zero LLM · ~${minsLeft}m left).`
    );
  }
  if (isMkdirArmedHere) {
    const minsLeft = Math.max(1, Math.ceil((armedMkdir.expiresAt - Date.now()) / 60_000));
    lines.push(
      `📁 <b>New Folder Mode Active</b> — send the folder name (supports nested <code>a/b</code>) as your next message here (zero LLM · ~${minsLeft}m left).`
    );
  }
  if (isDeleteMode) {
    lines.push(
      `🗑 <b>Delete Folder Mode Active</b> — tap a 🗑 subfolder above to delete it${
        canDeleteCurrent ? ', or tap <b>Delete this folder</b>' : ''
      } (confirmation required · zero LLM).`
    );
  }
  if (isCopyMode) {
    lines.push(
      '📋 <b>Copy Path Mode Active</b> — tap any file to copy its full VPS path to your clipboard (zero LLM).'
    );
  }
  if (!isArmedHere && !isCopyMode && !isMkdirArmedHere && !isDeleteMode) {
    lines.push(
      '<i>Tap a folder to open, tap a file to download, switch to Copy mode for full paths, or reply with a file to upload here.</i>'
    );
  }

  if (listing.pageEntries.length === 0) {
    lines.push('', '<i>(Empty directory)</i>');
  }

  const rows = [];
  for (let i = 0; i < listing.pageEntries.length; i += 1) {
    const entry = listing.pageEntries[i];
    if (entry.locked) {
      const display = truncateButtonName(entry.name, MAX_BUTTON_LABEL_CHARS - 6);
      rows.push([{ text: `🔒 ${display}`, callback_data: `ac:fs:${navId}:lk:${i}` }]);
    } else if (entry.kind === 'dir') {
      const display = truncateButtonName(entry.name, MAX_BUTTON_LABEL_CHARS - 6);
      if (isDeleteMode) {
        const icon = entry.isSymlink ? '🔗' : '🗑';
        rows.push([{ text: `${icon} ${display}/`, callback_data: `ac:fs:${navId}:rd:${i}` }]);
      } else {
        rows.push([{ text: `📁 ${display}/`, callback_data: `ac:fs:${navId}:d:${i}` }]);
      }
    } else {
      const sizeStr = formatBytesCompact(entry.size);
      const maxNameChars = Math.max(14, MAX_BUTTON_LABEL_CHARS - sizeStr.length - 7);
      const display = truncateButtonName(entry.name, maxNameChars);
      if (isCopyMode) {
        const fullPath = entry.canonicalPath || path.join(listing.dirPath, entry.name);
        rows.push([
          buildCopyTextOrFallbackButton({
            text: `📋 ${display} · ${sizeStr}`,
            copyText: fullPath,
            fallbackCallbackData: `ac:fs:${navId}:cp:${i}`,
          }),
        ]);
      } else {
        rows.push([{ text: `📄 ${display} · ${sizeStr}`, callback_data: `ac:fs:${navId}:f:${i}` }]);
      }
    }
  }

  // Pagination row (when >1 page)
  if (listing.totalPages > 1) {
    const pageRow = [];
    if (listing.page > 0) {
      pageRow.push({ text: '◀ Prev', callback_data: `ac:fs:${navId}:p:${listing.page - 1}` });
    }
    pageRow.push({
      text: `${listing.page + 1} / ${listing.totalPages}`,
      callback_data: `ac:fs:${navId}:r`,
    });
    if (listing.page < listing.totalPages - 1) {
      pageRow.push({ text: 'Next ▶', callback_data: `ac:fs:${navId}:p:${listing.page + 1}` });
    }
    rows.push(pageRow);
  }

  // Primary navigation row: Up / Roots + Upload toggle + Refresh
  const navRow = [];
  const parentAction = resolveParentNavigation(listing.dirPath, roots);
  if (parentAction.kind === 'dir') {
    navRow.push({ text: '⬆️ Up', callback_data: `ac:fs:${navId}:u` });
  } else if (parentAction.kind === 'home') {
    navRow.push({ text: '🏠 Roots', callback_data: `ac:fs:${navId}:home` });
  }
  navRow.push({
    text: isArmedHere ? '✅ Done uploading' : '📤 Upload here',
    callback_data: `ac:fs:${navId}:up`,
  });
  navRow.push({ text: '🔄 Refresh', callback_data: `ac:fs:${navId}:r` });
  rows.push(navRow);

  // Folder actions row (only when allowFolderOps is enabled)
  if (allowFolderOps) {
    if (isDeleteMode) {
      const delRow = [];
      if (canDeleteCurrent) {
        delRow.push({ text: '🗑 Delete this folder', callback_data: `ac:fs:${navId}:rdc` });
      }
      delRow.push({ text: '✅ Done deleting', callback_data: `ac:fs:${navId}:dm` });
      rows.push(delRow);
    } else {
      rows.push([
        {
          text: isMkdirArmedHere ? '❌ Cancel new folder' : '➕ New folder',
          callback_data: `ac:fs:${navId}:mk`,
        },
        { text: '🗑 Delete folder', callback_data: `ac:fs:${navId}:dm` },
      ]);
    }
  }

  // Tap mode + Copy current folder path row
  rows.push([
    {
      text: isCopyMode ? '📋 Tap: Copy' : '⬇️ Tap: Download',
      callback_data: `ac:fs:${navId}:m`,
    },
    buildCopyTextOrFallbackButton({
      text: '📋 Copy folder',
      copyText: listing.dirPath,
      fallbackCallbackData: `ac:fs:${navId}:cpd`,
    }),
  ]);

  // Filter / Sort toolbar row
  const ctrlRow = [
    { text: `👁 Hidden: ${hiddenLabel}`, callback_data: `ac:fs:${navId}:h` },
    { text: `↕️ Sort: ${sortLabel}`, callback_data: `ac:fs:${navId}:s` },
  ];
  if (roots.length > 1 && parentAction.kind === 'dir') {
    ctrlRow.push({ text: '🏠 Roots', callback_data: `ac:fs:${navId}:home` });
  }
  rows.push(ctrlRow);

  return {
    html: lines.join('\n'),
    replyMarkup: { inline_keyboard: rows },
    pageEntries: listing.pageEntries,
  };
}

/**
 * Renders the 1-tap confirmation card for files exceeding `files.largeFileConfirmBytes`.
 */
export function buildLargeFileConfirmView({ navId, entryIdx, fileName, canonicalPath, sizeBytes, roots = [] }) {
  const sizeStr = formatBytesCompact(sizeBytes);
  const html = [
    '📦 <b>Confirm Large File Download</b>',
    '',
    `<b>File:</b> <code>${escapeHtml(fileName)}</code>`,
    `<b>Path:</b> <code>${escapeHtml(canonicalPath)}</code>`,
    `<b>Size:</b> <code>${escapeHtml(sizeStr)}</code> (uncompressed Document)`,
    '',
    '<i>Tap Download to send this file, Copy path to copy its full VPS path, or Back to return to the folder.</i>',
  ].join('\n');

  return {
    html,
    replyMarkup: {
      inline_keyboard: [
        [
          { text: `⬇️ Download (${sizeStr})`, callback_data: `ac:fs:${navId}:cf:${entryIdx}` },
          buildCopyTextOrFallbackButton({
            text: '📋 Copy path',
            copyText: canonicalPath,
            fallbackCallbackData: `ac:fs:${navId}:cp:${entryIdx}`,
          }),
        ],
        [{ text: '⬅️ Back', callback_data: `ac:fs:${navId}:cx` }],
      ],
    },
  };
}

/**
 * Renders the 2-step confirmation card for deleting an empty or non-empty folder (`REQ-ACP-022`).
 */
export function buildDeleteFolderConfirmView({ navId, folderName, displayPath, canonicalPath, summary }) {
  const isEmpty = Boolean(!summary || summary.isEmpty);
  const header = isEmpty
    ? '🗑 <b>Confirm Delete Folder</b>'
    : '⚠️ <b>Confirm Delete Non-Empty Folder</b>';
  const lines = [
    header,
    '',
    `<b>Folder:</b> <code>${escapeHtml(folderName)}</code>`,
    `<b>Path:</b> <code>${escapeHtml(displayPath)}</code>`,
    `<b>Full path:</b> <code>${escapeHtml(canonicalPath)}</code>`,
    `<b>Contents:</b> <code>${escapeHtml(formatDeleteSummaryCompact(summary))}</code>`,
  ];
  if (!isEmpty) {
    lines.push('', '⚠️ <b>This permanently deletes the folder and all contents inside it.</b>');
  }
  lines.push(
    '',
    '<i>Tap Confirm Delete to permanently remove this folder (zero LLM), or Cancel to keep it.</i>'
  );

  return {
    html: lines.join('\n'),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: '🗑 Confirm Delete', callback_data: `ac:fs:${navId}:rdk` },
          { text: '⬅️ Cancel', callback_data: `ac:fs:${navId}:rdx` },
        ],
      ],
    },
  };
}

/**
 * Renders a stateless fallback card when an old navigator message was pruned from the LRU store.
 */
export function buildExpiredNavigatorView() {
  return {
    html: '⌛ <b>File Navigator session expired.</b>\n<i>Tap below to reopen a fresh VPS File Navigator.</i>',
    replyMarkup: {
      inline_keyboard: [[{ text: '🏠 Reopen /files', callback_data: 'ac:fs:reopen' }]],
    },
  };
}

/**
 * Renders the Overwrite / Rename / Cancel collision prompt for zero-LLM file uploads.
 */
export function buildUploadCollisionView({ stageId, fileName, altFileName, bytes, displayDir }) {
  const sizeStr = formatBytesCompact(bytes);
  const shortAlt = truncateButtonName(altFileName, 24);
  const html = [
    '⚠️ <b>File Already Exists</b>',
    '',
    `<b>Folder:</b> <code>${escapeHtml(displayDir)}</code>`,
    `<b>Incoming:</b> <code>${escapeHtml(fileName)}</code> (<code>${escapeHtml(sizeStr)}</code>)`,
    '',
    '<i>Choose how to save this upload (zero LLM calls):</i>',
  ].join('\n');

  return {
    html,
    replyMarkup: {
      inline_keyboard: [
        [
          { text: '⚠️ Overwrite', callback_data: `ac:fs:ov:${stageId}` },
          { text: `📝 ${shortAlt}`, callback_data: `ac:fs:rn:${stageId}` },
        ],
        [{ text: '❌ Cancel', callback_data: `ac:fs:ca:${stageId}` }],
      ],
    },
  };
}

/**
 * Renders the confirmation card shown when a user uploads a compressed Telegram photo (`msg.photo`)
 * in `/files` under `compressedPhotoUpload: "confirm"` (`REQ-ACP-022`).
 */
export function buildCompressedPhotoWarningView({ stageId, fileName, bytes, displayDir }) {
  const sizeStr = formatBytesCompact(bytes);
  const html = [
    '⚠️ <b>Compressed Photo Detected</b>',
    '',
    'Telegram already converted this image to a compressed JPEG before delivering it to the bot — PNG transparency and the original filename were stripped.',
    '',
    `<b>Folder:</b> <code>${escapeHtml(displayDir)}</code>`,
    `<b>Staged JPG:</b> <code>${escapeHtml(fileName)}</code> (<code>${escapeHtml(sizeStr)}</code>)`,
    '',
    'To keep raw PNG bytes &amp; transparency, resend via <b>📎 → File</b> (or uncheck <i>Compress images</i> on Desktop).',
  ].join('\n');

  return {
    html,
    replyMarkup: {
      inline_keyboard: [
        [{ text: '💾 Save compressed JPG anyway', callback_data: `ac:fs:sv:${stageId}` }],
        [{ text: '❌ Discard (resend as File)', callback_data: `ac:fs:ca:${stageId}` }],
      ],
    },
  };
}

/**
 * Renders the rejection notice shown when a user uploads a compressed Telegram photo (`msg.photo`)
 * in `/files` under `compressedPhotoUpload: "reject"` (`REQ-ACP-022`).
 */
export function buildCompressedPhotoRejectedView({ displayDir }) {
  const html = [
    '⛔ <b>Compressed Photo Upload Rejected</b>',
    '',
    'Telegram already converted this image to JPEG and stripped transparency before delivering it to the bot.',
    '',
    `<b>Folder:</b> <code>${escapeHtml(displayDir)}</code>`,
    '',
    'Resend the image as an uncompressed file: <b>📎 → File</b> (on Desktop, uncheck <i>Compress images</i>).',
  ].join('\n');

  return { html };
}

function formatUploadTimestamp(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}_` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

/**
 * Extracts ANY downloadable file/media attachment from a Telegram message for zero-LLM upload
 * into the currently browsed VPS directory (`REQ-ACP-022`).
 */
export function extractTelegramUploadAttachment(msg, nowMs = Date.now()) {
  if (!msg || typeof msg !== 'object') return null;
  const ts = formatUploadTimestamp(nowMs);
  const msgSuffix =
    msg.message_id != null && String(msg.message_id).trim() !== ''
      ? `_${String(msg.message_id).trim()}`
      : '';

  if (msg.document?.file_id) {
    return {
      kind: 'document',
      fileId: String(msg.document.file_id),
      fileName: String(msg.document.file_name || `document_${ts}${msgSuffix}`),
      mimeType: String(msg.document.mime_type || 'application/octet-stream'),
      fileSize: Number(msg.document.file_size ?? 0) || 0,
    };
  }

  if (msg.video?.file_id) {
    return {
      kind: 'video',
      fileId: String(msg.video.file_id),
      fileName: String(msg.video.file_name || `video_${ts}${msgSuffix}.mp4`),
      mimeType: String(msg.video.mime_type || 'video/mp4'),
      fileSize: Number(msg.video.file_size ?? 0) || 0,
    };
  }

  if (msg.video_note?.file_id) {
    return {
      kind: 'video_note',
      fileId: String(msg.video_note.file_id),
      fileName: `video_note_${ts}${msgSuffix}.mp4`,
      mimeType: 'video/mp4',
      fileSize: Number(msg.video_note.file_size ?? 0) || 0,
    };
  }

  if (msg.animation?.file_id) {
    return {
      kind: 'animation',
      fileId: String(msg.animation.file_id),
      fileName: String(msg.animation.file_name || `animation_${ts}${msgSuffix}.mp4`),
      mimeType: String(msg.animation.mime_type || 'video/mp4'),
      fileSize: Number(msg.animation.file_size ?? 0) || 0,
    };
  }

  if (msg.audio?.file_id) {
    return {
      kind: 'audio',
      fileId: String(msg.audio.file_id),
      fileName: String(msg.audio.file_name || `audio_${ts}${msgSuffix}.mp3`),
      mimeType: String(msg.audio.mime_type || 'audio/mpeg'),
      fileSize: Number(msg.audio.file_size ?? 0) || 0,
    };
  }

  if (msg.voice?.file_id) {
    return {
      kind: 'voice',
      fileId: String(msg.voice.file_id),
      fileName: `voice_${ts}${msgSuffix}.ogg`,
      mimeType: String(msg.voice.mime_type || 'audio/ogg'),
      fileSize: Number(msg.voice.file_size ?? 0) || 0,
    };
  }

  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const best = msg.photo[msg.photo.length - 1];
    if (best?.file_id) {
      return {
        kind: 'photo',
        fileId: String(best.file_id),
        fileName: `photo_${ts}${msgSuffix}.jpg`,
        mimeType: 'image/jpeg',
        fileSize: Number(best.file_size ?? 0) || 0,
      };
    }
  }

  return null;
}

/**
 * Sanitizes an uploaded filename to prevent path traversal, null bytes, or control characters.
 */
export function sanitizeUploadFileName(rawName) {
  const raw = String(rawName ?? '')
    .replace(/\0/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\\/]+/g, '_')
    .trim();
  const base = path.basename(raw).trim();
  if (!base || base === '.' || base === '..') return '';
  return base.slice(0, 200);
}

/**
 * Fail-closed validator for uploading a Telegram file into a target VPS directory.
 */
export function validateUploadTarget({ targetDir, rawFileName, fileSize = 0, roots = [], config = {} }) {
  const dirCheck = validateNavDirectory(targetDir, roots, config);
  if (!dirCheck.ok) {
    return { ok: false, reason: dirCheck.reason, message: dirCheck.message };
  }

  const fileName = sanitizeUploadFileName(rawFileName);
  if (!fileName) {
    return { ok: false, reason: 'invalid_filename', message: 'Invalid upload filename.' };
  }

  const destPath = path.join(dirCheck.canonicalPath, fileName);
  const canonicalDest = resolveCanonical(destPath);
  if (!matchAllowedRoot(canonicalDest, roots)) {
    return {
      ok: false,
      reason: 'outside_roots',
      message: 'Blocked: upload destination escapes configured allowedRoots.',
    };
  }

  const sec = isSensitiveOrProtectedNavPath(destPath, canonicalDest, config);
  if (sec.blocked) {
    return {
      ok: false,
      reason: sec.reason,
      message: `Blocked by security policy: cannot upload sensitive/protected file (${fileName}).`,
    };
  }

  const maxUploadBytes = Number(config?.files?.maxUploadBytes) || 20 * 1024 * 1024;
  if (Number(fileSize) > maxUploadBytes) {
    return {
      ok: false,
      reason: 'too_large',
      maxUploadBytes,
      message:
        `Upload exceeds max allowed size (${formatBytesCompact(fileSize)} > ` +
        `${formatBytesCompact(maxUploadBytes)}).`,
    };
  }

  // Check if destination already exists and is a directory (never overwrite a folder with a file)
  let exists = false;
  try {
    const existingStat = fs.lstatSync(destPath);
    if (existingStat.isDirectory()) {
      return {
        ok: false,
        reason: 'target_is_directory',
        message: `Cannot overwrite directory with file: ${fileName}`,
      };
    }
    if (existingStat.isSymbolicLink()) {
      return {
        ok: false,
        reason: 'target_is_symlink',
        message: `Blocked: refusing to overwrite symlink (${fileName}).`,
      };
    }
    exists = true;
  } catch {
    exists = false;
  }

  return {
    ok: true,
    targetDir: dirCheck.canonicalPath,
    fileName,
    destPath,
    exists,
    maxUploadBytes,
    root: dirCheck.root,
  };
}

/**
 * Computes a collision-free filename in `targetDir` (`report.pdf` -> `report (1).pdf`).
 */
export function computeUniqueFileName(targetDir, fileName) {
  const safeName = sanitizeUploadFileName(fileName) || 'upload.bin';
  if (!fs.existsSync(path.join(targetDir, safeName))) return safeName;

  const dotIdx = safeName.lastIndexOf('.');
  const hasExt = dotIdx > 0 && dotIdx < safeName.length - 1;
  const stem = hasExt ? safeName.slice(0, dotIdx) : safeName;
  const ext = hasExt ? safeName.slice(dotIdx) : '';

  for (let n = 1; n <= 9999; n += 1) {
    const candidate = `${stem} (${n})${ext}`;
    if (!fs.existsSync(path.join(targetDir, candidate))) {
      return candidate;
    }
  }
  return `${stem}_${crypto.randomBytes(3).toString('hex')}${ext}`;
}

/**
 * Moves a staged file to `destPath` atomically (`renameSync`, with cross-device `EXDEV` fallback).
 */
export function moveStagedFileToDest(stagedPath, destPath) {
  try {
    fs.chmodSync(stagedPath, 0o644);
  } catch {
    // Best-effort permission normalization
  }
  try {
    fs.renameSync(stagedPath, destPath);
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    fs.copyFileSync(stagedPath, destPath);
    fs.chmodSync(destPath, 0o644);
    try {
      fs.unlinkSync(stagedPath);
    } catch {
      // Best-effort temp cleanup
    }
  }
}

/**
 * Creates a persistent LRU store backed by `.state/file_nav.json` (`0o600`) +
 * `.state/file_nav_staging/` (`0o700`) so navigator buttons survive daemon restarts
 * and abandoned upload staging files are pruned automatically (`REQ-ACP-022`).
 */
export function createFileNavigatorStore({
  stateDir = STATE_DIR,
  maxEntries = DEFAULT_FILES_MAX_STATE_ENTRIES,
} = {}) {
  const stateFile = stateDir === STATE_DIR ? FILE_NAV_STATE_FILE : path.join(stateDir, 'file_nav.json');
  const stagingDir = stateDir === STATE_DIR ? FILE_NAV_STAGING_DIR : path.join(stateDir, 'file_nav_staging');
  const cap = Math.max(10, Math.min(500, Number(maxEntries) || DEFAULT_FILES_MAX_STATE_ENTRIES));

  function loadRaw() {
    const raw = readJsonSafe(stateFile, null);
    return {
      navs: raw?.navs && typeof raw.navs === 'object' ? raw.navs : {},
      armedUploads: raw?.armedUploads && typeof raw.armedUploads === 'object' ? raw.armedUploads : {},
      armedMkdirs: raw?.armedMkdirs && typeof raw.armedMkdirs === 'object' ? raw.armedMkdirs : {},
      pendingUploads: raw?.pendingUploads && typeof raw.pendingUploads === 'object' ? raw.pendingUploads : {},
    };
  }

  function pruneInPlace(data, now = Date.now()) {
    // 1. Prune expired armed upload dropzones
    for (const [key, armed] of Object.entries(data.armedUploads)) {
      if (!armed || Number(armed.expiresAt ?? 0) <= now) {
        delete data.armedUploads[key];
      }
    }

    // 1b. Prune expired armed new-folder inputs
    for (const [key, armed] of Object.entries(data.armedMkdirs)) {
      if (!armed || Number(armed.expiresAt ?? 0) <= now) {
        delete data.armedMkdirs[key];
      }
    }

    // 2. Prune stale pending upload collisions & delete orphaned temp files
    for (const [stageId, rec] of Object.entries(data.pendingUploads)) {
      const createdAt = Number(rec?.createdAt ?? 0);
      const expired = !rec || now - createdAt > PENDING_UPLOAD_TTL_MS;
      const missingFile = rec?.stagedPath && !fs.existsSync(rec.stagedPath);
      if (expired || missingFile) {
        if (rec?.stagedPath) {
          try {
            fs.rmSync(rec.stagedPath, { force: true });
          } catch {
            // Best-effort cleanup
          }
        }
        delete data.pendingUploads[stageId];
      }
    }

    // 3. Enforce LRU cap on nav sessions
    const entries = Object.entries(data.navs);
    if (entries.length > cap) {
      entries.sort((a, b) => Number(b[1]?.updatedAt ?? 0) - Number(a[1]?.updatedAt ?? 0));
      const trimmed = {};
      for (const [k, v] of entries.slice(0, cap)) {
        trimmed[k] = v;
      }
      data.navs = trimmed;
    }

    return data;
  }

  function save(data, now = Date.now()) {
    pruneInPlace(data, now);
    writeJsonAtomic(stateFile, data);
    return data;
  }

  function createNav({
    chatId,
    messageThreadId = null,
    messageId = null,
    view = 'dir',
    currentDir = '',
    page = 0,
    showHidden = false,
    sortBy = 'name',
    tapMode = 'download',
    deleteMode = false,
    pendingDeletePath = '',
    deleteConfirmOrigin = '',
    pageEntries = [],
  }) {
    const data = loadRaw();
    const navId = crypto.randomBytes(4).toString('hex');
    const record = {
      navId,
      chatId: String(chatId),
      messageThreadId: messageThreadId != null ? Number(messageThreadId) : null,
      messageId: messageId != null ? Number(messageId) : null,
      view,
      currentDir,
      page,
      showHidden: Boolean(showHidden),
      sortBy: sortBy === 'mtime' ? 'mtime' : 'name',
      tapMode: normalizeTapMode(tapMode),
      deleteMode: Boolean(deleteMode),
      pendingDeletePath: String(pendingDeletePath || ''),
      deleteConfirmOrigin: String(deleteConfirmOrigin || ''),
      pageEntries: Array.isArray(pageEntries) ? pageEntries : [],
      updatedAt: Date.now(),
    };
    data.navs[navId] = record;
    save(data);
    return record;
  }

  function getNav(navId) {
    if (!navId) return null;
    const data = loadRaw();
    return data.navs[navId] ?? null;
  }

  function updateNav(navId, patch = {}) {
    const data = loadRaw();
    const existing = data.navs[navId];
    if (!existing) return null;
    const updated = {
      ...existing,
      ...patch,
      navId,
      updatedAt: Date.now(),
    };
    data.navs[navId] = updated;
    save(data);
    return updated;
  }

  function findNavByMessage(chatId, messageId) {
    if (!chatId || messageId == null) return null;
    const targetChat = String(chatId);
    const targetMsg = Number(messageId);
    const data = loadRaw();
    let best = null;
    for (const nav of Object.values(data.navs)) {
      if (String(nav?.chatId) === targetChat && Number(nav?.messageId) === targetMsg) {
        if (!best || Number(nav.updatedAt ?? 0) > Number(best.updatedAt ?? 0)) {
          best = nav;
        }
      }
    }
    return best;
  }

  function armUpload(topicKey, { navId, targetDir, chatId, messageThreadId = null, messageId = null, ttlMs }) {
    const data = loadRaw();
    const now = Date.now();
    const record = {
      navId,
      targetDir,
      chatId: String(chatId),
      messageThreadId: messageThreadId != null ? Number(messageThreadId) : null,
      messageId: messageId != null ? Number(messageId) : null,
      armedAt: now,
      expiresAt: now + Math.max(30_000, Number(ttlMs) || DEFAULT_FILES_UPLOAD_TTL_SECONDS * 1000),
    };
    data.armedUploads[topicKey] = record;
    save(data, now);
    return record;
  }

  function getArmedUpload(topicKey, now = Date.now()) {
    if (!topicKey) return null;
    const data = loadRaw();
    const rec = data.armedUploads[topicKey];
    if (!rec) return null;
    if (Number(rec.expiresAt ?? 0) <= now) {
      delete data.armedUploads[topicKey];
      save(data, now);
      return null;
    }
    return rec;
  }

  function disarmUpload(topicKey) {
    if (!topicKey) return false;
    const data = loadRaw();
    if (!data.armedUploads[topicKey]) return false;
    delete data.armedUploads[topicKey];
    save(data);
    return true;
  }

  function armMkdir(topicKey, { navId, targetDir, chatId, messageThreadId = null, messageId = null, ttlMs }) {
    const data = loadRaw();
    const now = Date.now();
    const record = {
      navId,
      targetDir,
      chatId: String(chatId),
      messageThreadId: messageThreadId != null ? Number(messageThreadId) : null,
      messageId: messageId != null ? Number(messageId) : null,
      armedAt: now,
      expiresAt: now + Math.max(30_000, Number(ttlMs) || DEFAULT_FILES_UPLOAD_TTL_SECONDS * 1000),
    };
    data.armedMkdirs[topicKey] = record;
    save(data, now);
    return record;
  }

  function getArmedMkdir(topicKey, now = Date.now()) {
    if (!topicKey) return null;
    const data = loadRaw();
    const rec = data.armedMkdirs[topicKey];
    if (!rec) return null;
    if (Number(rec.expiresAt ?? 0) <= now) {
      delete data.armedMkdirs[topicKey];
      save(data, now);
      return null;
    }
    return rec;
  }

  function disarmMkdir(topicKey) {
    if (!topicKey) return false;
    const data = loadRaw();
    if (!data.armedMkdirs[topicKey]) return false;
    delete data.armedMkdirs[topicKey];
    save(data);
    return true;
  }

  function disarmTargetsInsidePath(deletedCanonicalPath) {
    if (!deletedCanonicalPath) return { disarmedUploads: 0, disarmedMkdirs: 0 };
    const data = loadRaw();
    let disarmedUploads = 0;
    let disarmedMkdirs = 0;
    for (const [key, rec] of Object.entries(data.armedUploads)) {
      if (rec?.targetDir && isPathInside(rec.targetDir, deletedCanonicalPath)) {
        delete data.armedUploads[key];
        disarmedUploads += 1;
      }
    }
    for (const [key, rec] of Object.entries(data.armedMkdirs)) {
      if (rec?.targetDir && isPathInside(rec.targetDir, deletedCanonicalPath)) {
        delete data.armedMkdirs[key];
        disarmedMkdirs += 1;
      }
    }
    if (disarmedUploads > 0 || disarmedMkdirs > 0) {
      save(data);
    }
    return { disarmedUploads, disarmedMkdirs };
  }

  function createStagePath() {
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    const stageId = crypto.randomBytes(4).toString('hex');
    const stagedPath = path.join(stagingDir, `${stageId}.part`);
    return { stageId, stagedPath };
  }

  function savePendingUpload(record) {
    const data = loadRaw();
    data.pendingUploads[record.stageId] = {
      ...record,
      createdAt: record.createdAt ?? Date.now(),
    };
    save(data);
    return data.pendingUploads[record.stageId];
  }

  function getPendingUpload(stageId) {
    if (!stageId) return null;
    const data = loadRaw();
    const rec = data.pendingUploads[stageId];
    if (!rec) return null;
    if (Date.now() - Number(rec.createdAt ?? 0) > PENDING_UPLOAD_TTL_MS || !fs.existsSync(rec.stagedPath)) {
      if (rec.stagedPath) {
        try {
          fs.rmSync(rec.stagedPath, { force: true });
        } catch {
          // Best-effort cleanup
        }
      }
      delete data.pendingUploads[stageId];
      save(data);
      return null;
    }
    return rec;
  }

  function deletePendingUpload(stageId, { removeFile = false } = {}) {
    const data = loadRaw();
    const rec = data.pendingUploads[stageId];
    if (removeFile && rec?.stagedPath) {
      try {
        fs.rmSync(rec.stagedPath, { force: true });
      } catch {
        // Best-effort cleanup
      }
    }
    delete data.pendingUploads[stageId];
    save(data);
    return Boolean(rec);
  }

  function pruneAll(now = Date.now()) {
    const data = loadRaw();
    save(data, now);
  }

  return {
    stateFile,
    stagingDir,
    createNav,
    getNav,
    updateNav,
    findNavByMessage,
    armUpload,
    getArmedUpload,
    disarmUpload,
    armMkdir,
    getArmedMkdir,
    disarmMkdir,
    disarmTargetsInsidePath,
    createStagePath,
    savePendingUpload,
    getPendingUpload,
    deletePendingUpload,
    pruneAll,
  };
}
