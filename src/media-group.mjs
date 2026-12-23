import { classifyDocumentType, extractTelegramDocument } from './document.mjs';
import { extractTelegramVideo } from './video.mjs';
import { extractTelegramAudio, formatBytesCompact, formatDurationCompact } from './voice.mjs';

export const DEFAULT_MEDIA_GROUP_DEBOUNCE_MS = 800;
export const DEFAULT_MEDIA_GROUP_MAX_WAIT_MS = 4000;
export const DEFAULT_MEDIA_GROUP_MAX_ITEMS = 10;

/**
 * Extracts a normalized Telegram `media_group_id` string from a Message object.
 * Returns an empty string when the message is not part of an album.
 */
export function extractMediaGroupId(msg) {
  if (!msg || typeof msg !== 'object') return '';
  return String(msg.media_group_id ?? '').trim();
}

/**
 * Extracts metadata for the largest resolution variant of a Telegram compressed photo array.
 */
export function extractTelegramPhoto(msg) {
  if (!msg || !Array.isArray(msg.photo) || msg.photo.length === 0) return null;
  const largest = msg.photo[msg.photo.length - 1];
  if (!largest?.file_id) return null;
  return {
    fileId: String(largest.file_id),
    fileSize: Number(largest.file_size ?? 0) || 0,
    width: Number(largest.width ?? 0) || 0,
    height: Number(largest.height ?? 0) || 0,
  };
}

/**
 * Classifies a Telegram message inside a media group using the same precedence as `handleMessage`:
 * audio -> video -> document -> photo -> unsupported.
 */
export function classifyMediaGroupMessage(msg) {
  const messageId = msg?.message_id != null && Number.isFinite(Number(msg.message_id))
    ? Number(msg.message_id)
    : null;
  const caption = String(msg?.caption ?? msg?.text ?? '').trim();

  const audioMeta = extractTelegramAudio(msg);
  if (audioMeta) {
    return { kind: 'audio', meta: audioMeta, messageId, caption };
  }

  const videoMeta = extractTelegramVideo(msg);
  if (videoMeta) {
    return { kind: 'video', meta: videoMeta, messageId, caption };
  }

  const docMeta = extractTelegramDocument(msg);
  if (docMeta) {
    return { kind: 'document', meta: docMeta, messageId, caption };
  }

  const photoMeta = extractTelegramPhoto(msg);
  if (photoMeta) {
    return { kind: 'photo', meta: photoMeta, messageId, caption };
  }

  return { kind: 'unsupported', meta: null, messageId, caption };
}

/**
 * Returns a new array of messages sorted stably by numeric `message_id` ascending.
 * Items missing a finite `message_id` preserve relative arrival order after numeric IDs.
 */
export function sortMediaGroupMessages(messages = []) {
  if (!Array.isArray(messages)) return [];
  return messages
    .map((msg, idx) => {
      const rawId = msg?.message_id;
      const numId = rawId != null && rawId !== '' ? Number(rawId) : Number.NaN;
      return {
        msg,
        idx,
        hasId: Number.isFinite(numId),
        numId,
      };
    })
    .sort((a, b) => {
      if (a.hasId && b.hasId) {
        if (a.numId !== b.numId) return a.numId - b.numId;
        return a.idx - b.idx;
      }
      if (a.hasId) return -1;
      if (b.hasId) return 1;
      return a.idx - b.idx;
    })
    .map((entry) => entry.msg);
}

/**
 * Combines captions across sorted album messages:
 * - 0 captions -> ''
 * - 1 caption -> exact string verbatim
 * - 2+ captions -> numbered `[Item N]: <caption>` lines
 */
export function combineMediaGroupCaptions(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const captions = [];
  for (let i = 0; i < messages.length; i += 1) {
    const raw = String(messages[i]?.caption ?? messages[i]?.text ?? '').trim();
    if (raw) {
      captions.push({ itemNumber: i + 1, text: raw });
    }
  }
  if (captions.length === 0) return '';
  if (captions.length === 1) return captions[0].text;
  return captions.map((c) => `[Item ${c.itemNumber}]: ${c.text}`).join('\n');
}

function formatStagedItemLine(item, idx) {
  const details = [];
  let kindLabel = 'Telegram file';
  const byteSize = item.bytes || 0;

  if (item.kind === 'video') {
    const videoMeta = item.videoMeta ?? {};
    kindLabel =
      videoMeta.kind === 'video_note'
        ? 'Telegram round video note'
        : videoMeta.kind === 'animation'
          ? 'Telegram animation/GIF video'
          : videoMeta.kind === 'video_document'
            ? 'Telegram video file (document)'
            : 'Telegram video';
    if (videoMeta.fileName) details.push(videoMeta.fileName);
    if (videoMeta.mimeType) details.push(videoMeta.mimeType);
    if (videoMeta.duration > 0) details.push(formatDurationCompact(videoMeta.duration));
    if (videoMeta.width > 0 && videoMeta.height > 0) {
      details.push(`${videoMeta.width}x${videoMeta.height}`);
    }
  } else if (item.kind === 'audio') {
    const audioMeta = item.audioMeta ?? {};
    kindLabel = 'Telegram audio file';
    if (audioMeta.fileName) details.push(audioMeta.fileName);
    if (audioMeta.mimeType) details.push(audioMeta.mimeType);
    if (audioMeta.duration > 0) details.push(formatDurationCompact(audioMeta.duration));
  } else {
    const docMeta = item.docMeta ?? {};
    const cls =
      item.classification ??
      classifyDocumentType({
        mimeType: docMeta.mimeType,
        fileName: docMeta.fileName,
      });
    kindLabel =
      cls.category === 'pdf'
        ? 'Telegram PDF document'
        : cls.category === 'image'
          ? 'Telegram uncompressed image document'
          : cls.category === 'audio'
            ? 'Telegram audio document'
            : cls.category === 'text'
              ? 'Telegram text/code document'
              : 'Telegram binary document';
    if (docMeta.fileName) details.push(docMeta.fileName);
    if (docMeta.mimeType) details.push(docMeta.mimeType);
    details.push(`type: ${cls.category}`);
  }

  if (byteSize > 0) details.push(formatBytesCompact(byteSize));
  const metaSuffix = details.length > 0 ? ` (${details.join(', ')})` : '';
  const stagedPath = item.staged?.canonicalPath || item.stagedPath || '';
  return `${idx + 1}. ${kindLabel}${metaSuffix}\n   Staged local path: ${stagedPath}`;
}

function formatSkippedNote(skippedItems = []) {
  if (!Array.isArray(skippedItems) || skippedItems.length === 0) return '';
  const summary = skippedItems
    .map((s) => `${s.label || `item #${(s.index ?? 0) + 1}`}: ${s.message || s.reason || 'unavailable'}`)
    .join('; ');
  return `Note: ${skippedItems.length} item(s) from this Telegram album could not be included: ${summary}`;
}

/**
 * Builds ACP prompt blocks for a coalesced Telegram media group (`REQ-ACP-031`).
 * Emits ordered inline `{ type: 'image' }` blocks followed by a single `{ type: 'text' }` block.
 */
export function buildMediaGroupPromptBlocks({
  inlineImages = [],
  stagedItems = [],
  caption = '',
  skippedItems = [],
  echoTranscript = true,
} = {}) {
  const blocks = [];
  const images = Array.isArray(inlineImages) ? inlineImages : [];
  const staged = Array.isArray(stagedItems) ? stagedItems : [];
  const cleanCaption = String(caption ?? '').trim();
  const skippedNote = formatSkippedNote(skippedItems);

  for (const img of images) {
    blocks.push({
      type: 'image',
      mimeType: img.mimeType || 'image/jpeg',
      data: img.base64,
    });
  }

  if (staged.length === 0) {
    const baseText =
      cleanCaption ||
      (images.length === 1
        ? 'Analyze this image and help me with it.'
        : `Analyze these ${images.length} images and help me with them.`);
    blocks.push({
      type: 'text',
      text: skippedNote ? `${baseText}\n\n${skippedNote}` : baseText,
    });
    return blocks;
  }

  const lines = [];
  if (images.length > 0) {
    lines.push(
      `The user sent a Telegram album containing ${images.length} inline image(s) and ${staged.length} staged file(s):`
    );
  } else {
    lines.push(`The user sent a Telegram album containing ${staged.length} files:`);
  }

  for (let i = 0; i < staged.length; i += 1) {
    lines.push(formatStagedItemLine(staged[i], i));
  }

  lines.push(
    '',
    'Inspect these staged files directly using the read_file tool on the exact staged paths above before responding. They are staged in ephemeral temporary directories that will be removed after this turn.'
  );

  if (echoTranscript && staged.some((item) => item.kind === 'video')) {
    lines.push(
      'If any video contains spoken speech, briefly include what was said (e.g., prefixed with "🎙️ **Transcript:**" / localized equivalent) alongside your visual/video analysis or requested action.'
    );
  }

  if (skippedNote) {
    lines.push('', skippedNote);
  }

  if (cleanCaption) {
    lines.push('', 'User caption / instructions:', cleanCaption);
  } else {
    lines.push('', 'Analyze these items and help the user with their contents or implicit request.');
  }

  blocks.push({ type: 'text', text: lines.join('\n') });
  return blocks;
}
