import crypto from 'node:crypto';

export const FORK_PREFIX = '🔥';
export const FORK_SHORT_ID_LENGTH = 5;
export const TELEGRAM_MAX_TOPIC_NAME_LENGTH = 128;

const BASE62_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const TRAILING_FORK_SUFFIX_RE = /^(.*?)(?:-[A-Za-z0-9]{5})(?:\s+·\s+.*)?$/;

/**
 * Generates a cryptographically uniform mixed-case alphanumeric short ID (e.g. `AS2Rs`).
 * Linked to REQ-ACP-021.
 */
export function generateForkShortId(length = FORK_SHORT_ID_LENGTH) {
  const n = Math.max(3, Math.min(16, Number(length) || FORK_SHORT_ID_LENGTH));
  let out = '';
  for (let i = 0; i < n; i += 1) {
    out += BASE62_ALPHABET[crypto.randomInt(0, BASE62_ALPHABET.length)];
  }
  return out;
}

/**
 * Strips prior fork prefix/suffix decorations (`🔥AL-AS2Rs` -> `AL`,
 * `🔥AL-AS2Rs · redis` -> `AL`) so nested `/fork` calls stay compact and never stack.
 * Regular project/topic names without the `🔥` fork prefix are never truncated.
 */
export function stripForkDecorations(rawName) {
  let text = String(rawName ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';

  let hadForkPrefix = false;
  while (text.startsWith(FORK_PREFIX)) {
    hadForkPrefix = true;
    text = text.slice(FORK_PREFIX.length).trim();
  }

  if (hadForkPrefix) {
    let guard = 0;
    while (guard < 4) {
      guard += 1;
      const match = TRAILING_FORK_SUFFIX_RE.exec(text);
      if (!match) break;
      const candidate = match[1].trim();
      if (!candidate) break;
      text = candidate;
    }
  }

  return text;
}

/**
 * Builds the compact Telegram Forum Topic name for a forked branch:
 * `🔥<Topic>-<ShortID>` (e.g. `🔥AL-AS2Rs`), or `🔥<Topic>-<ShortID> · <note>`.
 * Enforces Telegram's 128-character topic title limit while always preserving `🔥` and `-<ShortID>`.
 */
export function buildForkTopicName({
  baseName = '',
  shortId = '',
  note = '',
  maxLength = TELEGRAM_MAX_TOPIC_NAME_LENGTH,
} = {}) {
  const cap = Math.max(16, Math.min(TELEGRAM_MAX_TOPIC_NAME_LENGTH, Number(maxLength) || TELEGRAM_MAX_TOPIC_NAME_LENGTH));
  const cleanBase = stripForkDecorations(baseName) || 'Chat';
  const cleanId = String(shortId || generateForkShortId()).trim();
  const cleanNote = String(note ?? '').replace(/\s+/g, ' ').trim();

  const fixedCore = `${FORK_PREFIX}-${cleanId}`;
  const maxBaseLen = Math.max(1, cap - fixedCore.length);
  const clampedBase =
    cleanBase.length <= maxBaseLen
      ? cleanBase
      : cleanBase.slice(0, maxBaseLen).trimEnd() || cleanBase.slice(0, maxBaseLen);

  const coreTitle = `${FORK_PREFIX}${clampedBase}-${cleanId}`;
  if (!cleanNote) {
    return coreTitle;
  }

  const sep = ' · ';
  const remaining = cap - coreTitle.length - sep.length;
  if (remaining < 3) {
    return coreTitle;
  }

  if (cleanNote.length <= remaining) {
    return `${coreTitle}${sep}${cleanNote}`;
  }
  return `${coreTitle}${sep}${cleanNote.slice(0, remaining - 1).trimEnd()}…`;
}

const TELEGRAM_LINK_RE =
  /(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:c\/\d+(?:\/\d+){1,2}|[a-zA-Z0-9_]{3,64}\/\d+(?:\/\d+)?)(?:\?[^\s<>]+)?/i;

/**
 * Extracts a Telegram message deep-link URL (if present) from raw `/fork` args,
 * returning the normalized `https://` URL, trailing numeric `messageId` (if any),
 * and the remaining text with the URL cleanly removed.
 */
export function extractTelegramLinkFromText(rawText = '') {
  const input = String(rawText ?? '');
  const match = TELEGRAM_LINK_RE.exec(input);
  if (!match) {
    return { url: '', messageId: null, remainder: input.replace(/\s+/g, ' ').trim() };
  }

  const rawMatch = match[0];
  const cleaned = rawMatch.replace(/[),.;:!?]+$/, '');
  const normalizedUrl = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;

  const withoutQuery = normalizedUrl.split('?')[0].replace(/\/+$/, '');
  const segments = withoutQuery.split('/');
  const lastSeg = segments[segments.length - 1] ?? '';
  const messageId = /^\d+$/.test(lastSeg) ? Number(lastSeg) : null;

  const afterRaw = input.slice(match.index + rawMatch.length).replace(/^[),.;:!?]+(?=\s|$)/, '');
  const remainder = `${input.slice(0, match.index)} ${afterRaw}`
    .replace(/\s+/g, ' ')
    .trim();

  return { url: normalizedUrl, messageId, remainder };
}

/**
 * Parses arguments passed to `/fork` or `/branch`:
 * - `/fork` -> `{ mode: 'auto', note: '', anchorUrl: '', anchorMessageId: null }`
 * - `/fork here` or `/fork --here` -> `{ mode: 'inplace', note: '', ... }`
 * - `/fork https://t.me/c/123/2580/2666` -> `{ mode: 'auto', note: '', anchorUrl: '...', anchorMessageId: 2666 }`
 * - `/fork https://t.me/c/123/2580/2666 redis` -> `{ mode: 'auto', note: 'redis', anchorUrl: '...', anchorMessageId: 2666 }`
 */
export function parseForkCommandArgs(rawArgs = '') {
  const trimmed = String(rawArgs ?? '').trim();
  if (!trimmed) {
    return { mode: 'auto', note: '', anchorUrl: '', anchorMessageId: null };
  }

  let mode = 'auto';
  let rest = trimmed;
  const hereMatch = /^(?:(?:--?)?here|in-?place)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (hereMatch) {
    mode = 'inplace';
    rest = String(hereMatch[1] ?? '').trim();
  }

  const { url: anchorUrl, messageId: anchorMessageId, remainder } =
    extractTelegramLinkFromText(rest);

  return {
    mode,
    note: remainder,
    anchorUrl,
    anchorMessageId,
  };
}

/**
 * Extracts the live Telegram Forum Topic name from incoming message metadata
 * (`forum_topic_edited`, `forum_topic_created`, or `reply_to_message.forum_topic_created`).
 */
export function extractLiveTopicNameFromMessage(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const candidates = [
    msg.forum_topic_edited?.name,
    msg.forum_topic_created?.name,
    msg.reply_to_message?.forum_topic_created?.name,
    msg.reply_to_message?.forum_topic_edited?.name,
  ];
  for (const candidate of candidates) {
    const clean = String(candidate ?? '').replace(/\s+/g, ' ').trim();
    if (clean) return clean;
  }
  return '';
}

/**
 * Resolves the exact Telegram `message_id` in the parent topic that the branch's
 * jump-back deep link should target.
 *
 * Inside Forum Topics, Telegram automatically sets `reply_to_message` to the
 * `forum_topic_created` service message (where `message_id === message_thread_id`).
 * Those implicit topic replies are ignored so normal `/fork` commands anchor to the
 * `/fork` message itself, while explicit user replies anchor to the replied-to message.
 */
export function resolveForkAnchorMessageId(msg, messageThreadId = null) {
  const threadNum =
    messageThreadId != null && Number.isFinite(Number(messageThreadId))
      ? Number(messageThreadId)
      : null;

  const reply = msg?.reply_to_message;
  const replyId =
    reply?.message_id != null && Number.isFinite(Number(reply.message_id))
      ? Number(reply.message_id)
      : null;

  const isImplicitTopicRootReply =
    replyId != null &&
    (Boolean(reply?.forum_topic_created) || (threadNum != null && replyId === threadNum));

  if (replyId != null && replyId > 0 && !isImplicitTopicRootReply) {
    return { messageId: replyId, isExplicitReply: true };
  }

  const selfId =
    msg?.message_id != null && Number.isFinite(Number(msg.message_id))
      ? Number(msg.message_id)
      : null;
  return {
    messageId: selfId != null && selfId > 0 ? selfId : null,
    isExplicitReply: false,
  };
}

/**
 * Builds a Telegram deep-link URL jumping directly to a specific message inside a
 * Forum Topic (or General topic / supergroup root):
 * - Private supergroup (`-100<id>`): `https://t.me/c/<id>/<threadId>/<messageId>`
 * - Public supergroup (`@username`): `https://t.me/<username>/<threadId>/<messageId>`
 * - Returns `''` for 1-on-1 bot DMs where Telegram has no message deep-link scheme.
 */
export function buildTelegramMessageDeepLink({
  chatId,
  chatUsername = '',
  messageThreadId = null,
  messageId = null,
} = {}) {
  const cleanUsername = String(chatUsername ?? '').trim().replace(/^@+/, '');
  const chatStr = String(chatId ?? '').trim();
  const threadNum =
    messageThreadId != null && Number.isFinite(Number(messageThreadId)) && Number(messageThreadId) > 1
      ? Number(messageThreadId)
      : null;
  const msgNum =
    messageId != null && Number.isFinite(Number(messageId)) && Number(messageId) > 0
      ? Number(messageId)
      : null;

  let baseUrl = '';
  if (cleanUsername && /^[a-zA-Z0-9_]{3,64}$/.test(cleanUsername)) {
    baseUrl = `https://t.me/${cleanUsername}`;
  } else if (chatStr.startsWith('-100')) {
    const internalId = chatStr.slice(4);
    if (/^\d+$/.test(internalId)) {
      baseUrl = `https://t.me/c/${internalId}`;
    }
  }

  if (!baseUrl) return '';
  if (threadNum && msgNum) return `${baseUrl}/${threadNum}/${msgNum}`;
  if (msgNum) return `${baseUrl}/${msgNum}`;
  if (threadNum) return `${baseUrl}/${threadNum}`;
  return '';
}
