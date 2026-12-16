import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_VOICE_MAX_BYTES = 20 * 1024 * 1024; // Telegram Bot API 20 MiB download cap
export const DEFAULT_VOICE_MAX_DURATION_SECONDS = 600; // 10 minutes
export const DEFAULT_VOICE_STT_TIMEOUT_SECONDS = 120;
export const VALID_VOICE_PROVIDERS = new Set(['auto', 'acp', 'stt', 'whisper']);

const MIME_TO_EXT = {
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/flac': '.flac',
  'audio/webm': '.webm',
};

const EXT_TO_MIME = {
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
};

export function normalizeVoiceProvider(raw, fallback = 'auto') {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'whisper') return 'stt';
  if (val === 'auto' || val === 'acp' || val === 'stt') return val;
  return fallback;
}

export function normalizeAudioMimeType(mimeType = '', fileName = '', kind = 'voice') {
  const base = String(mimeType ?? '').split(';')[0].trim().toLowerCase();
  if (base && base.startsWith('audio/')) {
    if (base === 'audio/mp3') return 'audio/mpeg';
    if (base === 'audio/x-wav') return 'audio/wav';
    if (base === 'audio/x-m4a') return 'audio/mp4';
    return base;
  }
  const ext = path.extname(String(fileName ?? '').trim().toLowerCase());
  if (ext && EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  return kind === 'audio' ? 'audio/mpeg' : 'audio/ogg';
}

export function extensionForAudioMimeType(mimeType = '', fileName = '') {
  const normalized = normalizeAudioMimeType(mimeType, fileName);
  if (MIME_TO_EXT[normalized]) return MIME_TO_EXT[normalized];
  const ext = path.extname(String(fileName ?? '').trim().toLowerCase());
  if (ext && EXT_TO_MIME[ext]) return ext;
  return '.ogg';
}

/**
 * Extracts normalized Telegram voice note or audio attachment metadata from a Message object.
 * Returns null if the message has no voice/audio payload.
 */
export function extractTelegramAudio(msg) {
  if (!msg || typeof msg !== 'object') return null;

  if (msg.voice && typeof msg.voice === 'object' && msg.voice.file_id) {
    return {
      kind: 'voice',
      fileId: String(msg.voice.file_id),
      mimeType: normalizeAudioMimeType(msg.voice.mime_type, '', 'voice'),
      duration: Number.isFinite(Number(msg.voice.duration)) ? Math.max(0, Number(msg.voice.duration)) : 0,
      fileSize: Number.isFinite(Number(msg.voice.file_size)) ? Math.max(0, Number(msg.voice.file_size)) : 0,
      fileName: '',
    };
  }

  if (msg.audio && typeof msg.audio === 'object' && msg.audio.file_id) {
    const fileName = String(msg.audio.file_name ?? '').trim();
    return {
      kind: 'audio',
      fileId: String(msg.audio.file_id),
      mimeType: normalizeAudioMimeType(msg.audio.mime_type, fileName, 'audio'),
      duration: Number.isFinite(Number(msg.audio.duration)) ? Math.max(0, Number(msg.audio.duration)) : 0,
      fileSize: Number.isFinite(Number(msg.audio.file_size)) ? Math.max(0, Number(msg.audio.file_size)) : 0,
      fileName,
    };
  }

  return null;
}

export function formatDurationCompact(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return `${total}s`;
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatBytesCompact(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

/**
 * Validates voice/audio payload against configured enablement, size, and duration limits.
 */
export function validateTelegramAudio(audioMeta, voiceConfig = {}) {
  if (!audioMeta || !audioMeta.fileId) {
    return { ok: false, reason: 'missing_audio', userMessage: 'No voice or audio attachment found.' };
  }

  if (voiceConfig.enabled === false) {
    return {
      ok: false,
      reason: 'voice_disabled',
      userMessage: 'Voice note handling is disabled in TgSync configuration (TGSYNC_VOICE_ENABLED=false).',
    };
  }

  const maxBytes =
    Number.isFinite(Number(voiceConfig.maxBytes)) && Number(voiceConfig.maxBytes) > 0
      ? Number(voiceConfig.maxBytes)
      : DEFAULT_VOICE_MAX_BYTES;
  if (audioMeta.fileSize > 0 && audioMeta.fileSize > maxBytes) {
    return {
      ok: false,
      reason: 'voice_too_large',
      userMessage: `Audio file is too large (${formatBytesCompact(audioMeta.fileSize)}; max ${formatBytesCompact(maxBytes)}).`,
    };
  }

  const maxDurationSeconds =
    Number.isFinite(Number(voiceConfig.maxDurationSeconds)) && Number(voiceConfig.maxDurationSeconds) > 0
      ? Number(voiceConfig.maxDurationSeconds)
      : DEFAULT_VOICE_MAX_DURATION_SECONDS;
  if (audioMeta.duration > 0 && audioMeta.duration > maxDurationSeconds) {
    return {
      ok: false,
      reason: 'voice_too_long',
      userMessage: `Voice message is too long (${formatDurationCompact(audioMeta.duration)}; max ${formatDurationCompact(maxDurationSeconds)}).`,
    };
  }

  return { ok: true };
}

/**
 * Tokenizes a CLI command template into executable + argv without invoking a shell.
 * Supports single quotes, double quotes, and backslash escapes.
 */
export function parseCommandArgs(commandString) {
  const input = String(commandString ?? '').trim();
  if (!input) return [];

  const tokens = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let tokenStarted = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];

    if (escaped) {
      current += ch;
      escaped = false;
      tokenStarted = true;
      continue;
    }

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === '\\' && i + 1 < input.length && /["\\$`]/.test(input[i + 1])) {
        escaped = true;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '\\') {
      escaped = true;
      tokenStarted = true;
    } else if (ch === "'") {
      inSingle = true;
      tokenStarted = true;
    } else if (ch === '"') {
      inDouble = true;
      tokenStarted = true;
    } else if (/\s/.test(ch)) {
      if (tokenStarted) {
        tokens.push(current);
        current = '';
        tokenStarted = false;
      }
    } else {
      current += ch;
      tokenStarted = true;
    }
  }

  if (escaped || inSingle || inDouble) {
    throw new Error('Invalid voice.sttCommand: unterminated quote or escape sequence.');
  }
  if (tokenStarted) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Resolves whether a voice note should run via native ACP multimodal audio or local STT.
 * REQ-ACP-011 hybrid precedence:
 * - `provider = "stt"` (or `"whisper"`): requires local STT command or detected Whisper binary.
 * - `provider = "acp"`: uses native ACP audio block (`promptCapabilities.audio`).
 * - `provider = "auto"` (default): uses local STT when `sttCommand` is explicitly configured;
 *   otherwise uses native ACP audio when supported, falling back to detected local Whisper if not.
 */
export function resolveVoiceExecutionMode({
  voiceConfig = {},
  topicBinding = null,
  agentCapabilities = null,
  hasDetectedStt = false,
} = {}) {
  const configuredProvider = normalizeVoiceProvider(voiceConfig.provider, 'auto');
  const provider = topicBinding?.voiceProvider
    ? normalizeVoiceProvider(topicBinding.voiceProvider, configuredProvider)
    : configuredProvider;

  const echoTranscript =
    typeof topicBinding?.voiceEchoTranscript === 'boolean'
      ? topicBinding.voiceEchoTranscript
      : voiceConfig.echoTranscript !== false;

  const hasConfiguredStt = Boolean(String(voiceConfig.sttCommand ?? '').trim());
  const acpAudioCapable = agentCapabilities?.promptCapabilities?.audio !== false;

  if (provider === 'stt') {
    if (hasConfiguredStt || hasDetectedStt) {
      return { mode: 'stt', provider, echoTranscript, reason: hasConfiguredStt ? 'configured_stt' : 'detected_stt' };
    }
    return {
      mode: 'unavailable',
      provider,
      echoTranscript,
      reason: 'stt_not_configured',
      userMessage:
        'Local STT mode is selected, but no local Whisper/STT command is configured. ' +
        'Set TGSYNC_VOICE_STT_COMMAND in .env or switch with /voice acp (or /voice auto).',
    };
  }

  if (provider === 'acp') {
    if (acpAudioCapable) {
      return { mode: 'acp', provider, echoTranscript, reason: 'acp_native_audio' };
    }
    return {
      mode: 'unavailable',
      provider,
      echoTranscript,
      reason: 'acp_audio_unsupported',
      userMessage:
        'The active ACP server does not advertise native audio support. ' +
        'Configure TGSYNC_VOICE_STT_COMMAND and switch with /voice stt.',
    };
  }

  // Hybrid "auto" mode
  if (hasConfiguredStt) {
    return { mode: 'stt', provider, echoTranscript, reason: 'auto_configured_stt' };
  }
  if (acpAudioCapable) {
    return { mode: 'acp', provider, echoTranscript, reason: 'auto_acp_native_audio' };
  }
  if (hasDetectedStt) {
    return { mode: 'stt', provider, echoTranscript, reason: 'auto_detected_stt' };
  }
  return {
    mode: 'unavailable',
    provider,
    echoTranscript,
    reason: 'no_voice_backend',
    userMessage:
      'Voice notes are unavailable: ACP audio is unsupported and no local STT command is configured.',
  };
}

/**
 * Builds ACP `session/prompt` content blocks for native multimodal audio execution.
 */
export function buildAcpAudioPromptBlocks({
  audioBuffer,
  mimeType = 'audio/ogg',
  caption = '',
  duration = 0,
  echoTranscript = true,
  language = '',
} = {}) {
  const normalizedMime = normalizeAudioMimeType(mimeType);
  const cleanCaption = String(caption ?? '').trim();
  const cleanLang = String(language ?? '').trim();
  const durationNote = duration > 0 ? ` (${formatDurationCompact(duration)})` : '';

  const instructions = [];
  if (echoTranscript) {
    instructions.push(
      `The user sent a Telegram voice message${durationNote}.`,
      'Start your reply with a concise verbatim transcript in the speaker\'s original language on its own line prefixed with "🎙️ **Transcript:**" (or localized equivalent, e.g. "🎙️ **Розшифровка:**" for Ukrainian), followed by a blank line, then directly answer or execute the request.'
    );
  } else {
    instructions.push(
      `The user sent a Telegram voice message${durationNote}. Listen to the audio and respond or execute the request directly in the speaker's language.`
    );
  }

  if (cleanLang) {
    instructions.push(`Spoken language hint: ${cleanLang}.`);
  }
  if (cleanCaption) {
    instructions.push('', 'Additional text caption from the user:', cleanCaption);
  }

  return [
    {
      type: 'audio',
      mimeType: normalizedMime,
      data: Buffer.isBuffer(audioBuffer) ? audioBuffer.toString('base64') : Buffer.from(audioBuffer).toString('base64'),
    },
    {
      type: 'text',
      text: instructions.join('\n'),
    },
  ];
}

/**
 * Strips common Whisper timestamp prefixes and normalizes transcript whitespace.
 */
export function cleanTranscriptOutput(rawText) {
  const lines = String(rawText ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^\s*\[\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\s*-->\s*\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\]\s*/g, '').trim())
    .filter(Boolean);

  return lines.join('\n').trim();
}

export function detectLocalWhisperBinary({ pathEnv = process.env.PATH || '' } = {}) {
  const dirs = String(pathEnv)
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);

  for (const candidate of ['whisper', 'faster-whisper', 'whisper-cli']) {
    for (const dir of dirs) {
      const fullPath = path.join(dir, candidate);
      try {
        fs.accessSync(fullPath, fs.constants.X_OK);
        return candidate;
      } catch {
        // Continue searching PATH
      }
    }
  }
  return '';
}

function buildSttInvocation({ voiceConfig = {}, inputPath, outputDir, detectedBinary = '' }) {
  const rawTemplate = String(voiceConfig.sttCommand ?? '').trim();
  const lang = String(voiceConfig.language ?? '').trim();

  if (rawTemplate) {
    const tokens = parseCommandArgs(rawTemplate);
    if (tokens.length === 0) {
      throw new Error('Configured voice.sttCommand is empty.');
    }
    const [bin, ...rawArgs] = tokens;
    let sawInput = false;
    const args = [];
    for (const arg of rawArgs) {
      if (arg.includes('{input}')) sawInput = true;
      if (arg === '{lang}' && !lang) continue;
      const replaced = arg
        .replaceAll('{input}', inputPath)
        .replaceAll('{output_dir}', outputDir)
        .replaceAll('{lang}', lang);
      args.push(replaced);
    }
    if (!sawInput) {
      args.push(inputPath);
    }
    return { bin, args };
  }

  if (detectedBinary === 'whisper') {
    const args = [inputPath, '--output_format', 'txt', '--output_dir', outputDir];
    if (lang) args.push('--language', lang);
    return { bin: 'whisper', args };
  }

  if (detectedBinary === 'faster-whisper') {
    const args = [inputPath, '--output_format', 'txt', '--output_dir', outputDir];
    if (lang) args.push('--language', lang);
    return { bin: 'faster-whisper', args };
  }

  if (detectedBinary === 'whisper-cli') {
    const args = ['-f', inputPath, '--no-timestamps'];
    if (lang) args.push('-l', lang);
    return { bin: 'whisper-cli', args };
  }

  throw new Error(
    'No local STT command configured (set TGSYNC_VOICE_STT_COMMAND in .env or install whisper).'
  );
}

/**
 * Runs a local STT / Whisper CLI against an audio buffer using an ephemeral private temp directory
 * (0o700/0o600) and guarantees zero audio files remain on disk after execution.
 */
export async function transcribeWithLocalStt({
  audioBuffer = null,
  audioFilePath = '',
  mimeType = 'audio/ogg',
  fileName = '',
  voiceConfig = {},
  execFileImpl = execFileAsync,
  tempRoot = os.tmpdir(),
  detectedBinary = '',
} = {}) {
  const startedAt = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(tempRoot, 'tgsync-voice-'));
  try {
    fs.chmodSync(tmpDir, 0o700);
    const ext = extensionForAudioMimeType(mimeType, fileName);
    let inputPath = '';
    if (audioFilePath && fs.existsSync(audioFilePath)) {
      inputPath = audioFilePath;
    } else if (audioBuffer != null) {
      inputPath = path.join(tmpDir, `voice${ext}`);
      fs.writeFileSync(inputPath, Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer), {
        mode: 0o600,
      });
    } else {
      throw new Error('Missing audioBuffer or audioFilePath for local STT');
    }

    const resolvedBinary = detectedBinary || (!voiceConfig.sttCommand ? detectLocalWhisperBinary() : '');
    const { bin, args } = buildSttInvocation({
      voiceConfig,
      inputPath,
      outputDir: tmpDir,
      detectedBinary: resolvedBinary,
    });

    const timeoutSeconds =
      Number.isFinite(Number(voiceConfig.sttTimeoutSeconds)) && Number(voiceConfig.sttTimeoutSeconds) > 0
        ? Number(voiceConfig.sttTimeoutSeconds)
        : DEFAULT_VOICE_STT_TIMEOUT_SECONDS;

    const result = await execFileImpl(bin, args, {
      timeout: timeoutSeconds * 1000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });

    let rawText = String(result?.stdout ?? '').trim();

    // Standard OpenAI `whisper` CLI writes `<stem>.txt` inside `--output_dir`
    if (!rawText) {
      const txtCandidate = path.join(tmpDir, 'voice.txt');
      if (fs.existsSync(txtCandidate)) {
        rawText = fs.readFileSync(txtCandidate, 'utf8');
      } else {
        const entries = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.txt'));
        if (entries.length > 0) {
          rawText = fs.readFileSync(path.join(tmpDir, entries[0]), 'utf8');
        }
      }
    }

    const text = cleanTranscriptOutput(rawText);
    return {
      text,
      engine: path.basename(bin),
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    const stderr = String(err?.stderr ?? '').trim();
    const detail = stderr ? `${err.message || err} (${stderr.slice(0, 300)})` : String(err?.message || err);
    throw new Error(`Local STT failed: ${detail}`);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}
