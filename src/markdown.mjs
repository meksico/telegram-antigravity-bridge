export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Splits Markdown text into chunks <= maxChunkChars while keeping fenced code
 * blocks balanced across chunk boundaries.
 */
export function splitMarkdownChunks(markdown, maxChunkChars = 3000) {
  const text = String(markdown ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return [];
  if (text.length <= maxChunkChars) return [text];

  const lines = text.split('\n');
  const chunks = [];
  let currentLines = [];
  let currentLen = 0;
  let openFence = null; // e.g., "```js"

  const fenceOverhead = () => (openFence ? 4 : 0); // "\n```"

  function flushChunk() {
    if (currentLines.length === 0) return;
    let body = currentLines.join('\n');
    if (openFence) {
      body += '\n```';
    }
    if (body.trim()) {
      chunks.push(body);
    }
    currentLines = [];
    currentLen = 0;
    if (openFence) {
      currentLines.push(openFence);
      currentLen = openFence.length;
    }
  }

  for (const line of lines) {
    const trimmedLine = line.trim();
    const fenceMatch = trimmedLine.match(/^```(.*)$/);

    // If a single line itself exceeds maxChunkChars, split it into pieces
    const maxLineCapacity = Math.max(200, maxChunkChars - fenceOverhead() - (openFence ? openFence.length + 1 : 0));
    if (line.length > maxLineCapacity) {
      if (currentLines.length > (openFence ? 1 : 0)) {
        flushChunk();
      }
      let offset = 0;
      while (offset < line.length) {
        const slice = line.slice(offset, offset + maxLineCapacity);
        currentLines.push(slice);
        currentLen += (currentLines.length > 1 ? 1 : 0) + slice.length;
        offset += maxLineCapacity;
        if (offset < line.length) {
          flushChunk();
        }
      }
      continue;
    }

    const addedLen = (currentLines.length > 0 ? 1 : 0) + line.length;
    if (currentLen + addedLen + fenceOverhead() > maxChunkChars && currentLines.length > (openFence ? 1 : 0)) {
      flushChunk();
    }

    currentLines.push(line);
    currentLen += (currentLines.length > 1 ? 1 : 0) + line.length;

    if (fenceMatch) {
      if (!openFence) {
        openFence = trimmedLine;
      } else if (trimmedLine === '```') {
        openFence = null;
      }
    }
  }

  if (currentLines.length > 0) {
    let body = currentLines.join('\n');
    if (openFence && body.trim() !== openFence) {
      body += '\n```';
    }
    if (body.trim() && body.trim() !== openFence) {
      chunks.push(body);
    }
  }

  return chunks;
}

/**
 * Converts common Markdown syntax to Telegram-safe HTML.
 */
export function markdownToTelegramHtml(markdown) {
  const input = String(markdown ?? '').replace(/\r\n/g, '\n');
  if (!input.trim()) return '';

  const codeBlocks = [];
  const inlineCodes = [];

  // 1. Extract fenced code blocks before escaping HTML
  let text = input.replace(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g, (_match, lang, code) => {
    const idx = codeBlocks.length;
    const cleanCode = code.replace(/\n$/, '');
    const safeCode = escapeHtml(cleanCode);
    const html = lang
      ? `<pre><code class="language-${escapeHtml(lang)}">${safeCode}</code></pre>`
      : `<pre>${safeCode}</pre>`;
    codeBlocks.push(html);
    return `\u0000TGSYNC_CB_${idx}\u0000`;
  });

  // 2. Extract inline code spans
  text = text.replace(/`([^`\n]+)`/g, (_match, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000TGSYNC_IC_${idx}\u0000`;
  });

  // 3. Extract markdown links so URLs & labels can be safely escaped
  const links = [];
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label, url) => {
    const idx = links.length;
    const safeLabel = escapeHtml(label);
    if (/^(?:https?|tg):\/\//i.test(url)) {
      links.push(`<a href="${escapeHtml(url)}">${safeLabel}</a>`);
    } else {
      // Telegram rejects file:// and relative links in <a href>
      links.push(`<code>${safeLabel}</code>`);
    }
    return `\u0000TGSYNC_LK_${idx}\u0000`;
  });

  // 4. Escape remaining HTML characters
  text = escapeHtml(text);

  // 5. Headings (# Title -> <b>Title</b>)
  text = text.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');

  // 6. Bold (**text** or __text__)
  text = text.replace(/\*\*([^\n*]+(?:\*(?!\*)[^\n*]*)*)\*\*/g, '<b>$1</b>');
  text = text.replace(/__([^\n_]+(?:_(?!_)[^\n_]*)*)__/g, '<b>$1</b>');

  // 7. Strikethrough (~~text~~)
  text = text.replace(/~~([^\n~]+)~~/g, '<s>$1</s>');

  // 8. Italic (*text* — avoiding list bullets at start of line)
  text = text.replace(/(?<!\*)\*(?!\s|\*)([^\n*]+?)(?<!\s)\*(?!\*)/g, '<i>$1</i>');

  // 9. Restore placeholders
  text = text.replace(/\u0000TGSYNC_LK_(\d+)\u0000/g, (_m, i) => links[Number(i)] ?? '');
  text = text.replace(/\u0000TGSYNC_IC_(\d+)\u0000/g, (_m, i) => inlineCodes[Number(i)] ?? '');
  text = text.replace(/\u0000TGSYNC_CB_(\d+)\u0000/g, (_m, i) => codeBlocks[Number(i)] ?? '');

  return text;
}

/**
 * Formats a header + Markdown body into one or more Telegram HTML messages
 * guaranteed to fit within Telegram's 4096-character limit.
 */
export function formatRichTelegramChunks(headerHtml, markdownBody, maxChunkChars = 3000) {
  let effectiveLimit = maxChunkChars;
  let mdChunks = splitMarkdownChunks(markdownBody, effectiveLimit);
  if (mdChunks.length === 0) return [];

  // Re-split smaller if HTML entity escaping expanded any chunk near 4096 chars
  let built = buildHtmlMessages(headerHtml, mdChunks);
  while (built.some((msg) => msg.length > 4000) && effectiveLimit > 800) {
    effectiveLimit = Math.floor(effectiveLimit * 0.65);
    mdChunks = splitMarkdownChunks(markdownBody, effectiveLimit);
    built = buildHtmlMessages(headerHtml, mdChunks);
  }

  return built.map((msg) => (msg.length <= 4096 ? msg : `${msg.slice(0, 4080)}\n…`));
}

function buildHtmlMessages(headerHtml, mdChunks) {
  const total = mdChunks.length;
  return mdChunks.map((chunk, idx) => {
    const prefix = total > 1 && idx > 0
      ? `${headerHtml} <i>(${idx + 1}/${total})</i>`
      : headerHtml;
    return `${prefix}\n\n${markdownToTelegramHtml(chunk)}`;
  });
}

// ---- Smart Hybrid Markdown (.md) File Delivery (REQ-ACP-024) ----

export const VALID_MARKDOWN_FILE_MODES = new Set(['auto', 'always', 'off']);
export const DEFAULT_MD_FILE_MODE = 'auto';
export const DEFAULT_MD_FILE_MIN_CHARS = 1800;
export const DEFAULT_MD_FILE_MIN_HEADINGS = 3;
export const DEFAULT_MD_FILE_TABLES_AS_FILE = true;
export const TELEGRAM_CAPTION_LIMIT = 1024;

const GFM_TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;
const GFM_SINGLE_COL_SEPARATOR_RE = /^\s*\|\s*:?-{2,}:?\s*\|\s*$/;
const ATX_HEADING_RE = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/;
const HORIZONTAL_RULE_RE = /^\s*(?:[-*_]\s*){3,}$/;

const CYRILLIC_TRANSLIT = {
  а: 'a', б: 'b', в: 'v', г: 'g', ґ: 'g', д: 'd', е: 'e', ё: 'yo', є: 'ye',
  ж: 'zh', з: 'z', и: 'i', і: 'i', ї: 'yi', й: 'y', к: 'k', л: 'l', м: 'm',
  н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh',
  ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e',
  ю: 'yu', я: 'ya',
};

/**
 * Normalizes a Markdown file delivery mode (`auto` | `always` | `off`),
 * accepting common aliases (`on`/`file` -> `always`, `never`/`text`/`inline` -> `off`).
 */
export function normalizeMarkdownFileMode(rawMode, fallback = DEFAULT_MD_FILE_MODE) {
  const resolvedFallback =
    fallback === '' || fallback === null
      ? fallback
      : VALID_MARKDOWN_FILE_MODES.has(fallback)
        ? fallback
        : DEFAULT_MD_FILE_MODE;
  const cleaned = String(rawMode ?? '').trim().toLowerCase();
  if (!cleaned) return resolvedFallback;
  if (cleaned === 'auto' || cleaned === 'hybrid' || cleaned === 'smart') return 'auto';
  if (cleaned === 'always' || cleaned === 'on' || cleaned === 'file' || cleaned === 'md') {
    return 'always';
  }
  if (cleaned === 'off' || cleaned === 'never' || cleaned === 'text' || cleaned === 'inline') {
    return 'off';
  }
  return resolvedFallback;
}

/**
 * Removes fenced code blocks (``` or ~~~) while preserving line structure so
 * syntax detectors never misclassify code comments or pipes as Markdown.
 */
function stripFencedCodeBlocks(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let fenceChar = null;
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fenceChar) {
        fenceChar = marker[0];
        fenceLen = marker.length;
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed === marker) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (!fenceChar) {
      out.push(line);
    }
  }

  return out.join('\n');
}

function stripInlineMarkdown(text) {
  return String(text ?? '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Detects whether Markdown contains at least one GFM table outside fenced code blocks.
 */
export function hasMarkdownTable(markdown) {
  const stripped = stripFencedCodeBlocks(markdown);
  const lines = stripped.split('\n');
  for (let i = 0; i < lines.length - 1; i += 1) {
    const header = lines[i];
    const sep = lines[i + 1];
    if (!header.includes('|')) continue;
    if (!header.replace(/[\s|:-]/g, '')) continue;
    if (GFM_TABLE_SEPARATOR_RE.test(sep) || GFM_SINGLE_COL_SEPARATOR_RE.test(sep)) {
      return true;
    }
  }
  return false;
}

/**
 * Counts ATX headings (`#`..`######`) outside fenced code blocks.
 */
export function countMarkdownHeadings(markdown) {
  const stripped = stripFencedCodeBlocks(markdown);
  let count = 0;
  for (const line of stripped.split('\n')) {
    if (ATX_HEADING_RE.test(line)) count += 1;
  }
  return count;
}

/**
 * Decides whether an outgoing agent reply should be delivered as a native Telegram
 * `.md` document (`sendDocument`) or as regular Telegram HTML message(s) (`REQ-ACP-024`).
 */
export function shouldSendAsMarkdownFile(markdown, options = {}) {
  const text = String(markdown ?? '').replace(/\r\n/g, '\n').trim();
  const mode = normalizeMarkdownFileMode(options.mode, DEFAULT_MD_FILE_MODE);
  const minChars = Number.isFinite(Number(options.minChars)) && Number(options.minChars) > 0
    ? Number(options.minChars)
    : DEFAULT_MD_FILE_MIN_CHARS;
  const minHeadings = Number.isFinite(Number(options.minHeadings)) && Number(options.minHeadings) >= 0
    ? Number(options.minHeadings)
    : DEFAULT_MD_FILE_MIN_HEADINGS;
  const tablesAsFile = options.tablesAsFile !== false;
  const maxChunkChars = Number.isFinite(Number(options.maxChunkChars)) && Number(options.maxChunkChars) > 0
    ? Number(options.maxChunkChars)
    : 3000;

  if (!text) {
    return {
      asFile: false,
      mode,
      reason: 'empty',
      reasons: [],
      metrics: { charCount: 0, hasTable: false, headingCount: 0, estimatedChunks: 0 },
    };
  }

  const hasTable = hasMarkdownTable(text);
  const headingCount = countMarkdownHeadings(text);
  const estimatedChunks = splitMarkdownChunks(text, maxChunkChars).length;
  const metrics = {
    charCount: text.length,
    hasTable,
    headingCount,
    estimatedChunks,
  };

  if (mode === 'off') {
    return { asFile: false, mode, reason: 'mode_off', reasons: [], metrics };
  }

  if (mode === 'always') {
    return { asFile: true, mode, reason: 'mode_always', reasons: ['mode_always'], metrics };
  }

  const reasons = [];
  if (tablesAsFile && hasTable) reasons.push('markdown_table');
  if (estimatedChunks > 1) reasons.push('multi_chunk');
  if (text.length > minChars) reasons.push('length_threshold');
  if (minHeadings > 0 && headingCount >= minHeadings) reasons.push('structured_headings');

  return {
    asFile: reasons.length > 0,
    mode,
    reason: reasons[0] || 'short_message',
    reasons,
    metrics,
  };
}

/**
 * Extracts the first ATX heading (stripped of inline Markdown) as a display title.
 */
export function extractMarkdownTitle(markdown, maxChars = 90) {
  const stripped = stripFencedCodeBlocks(markdown);
  for (const line of stripped.split('\n')) {
    const match = line.match(ATX_HEADING_RE);
    if (match) {
      const clean = stripInlineMarkdown(match[1]);
      if (clean) {
        return clean.length > maxChars ? `${clean.slice(0, maxChars - 1).trimEnd()}…` : clean;
      }
    }
  }
  return '';
}

function slugifyToAscii(raw, maxLength = 48) {
  const lower = String(raw ?? '').toLowerCase();
  let translit = '';
  for (const ch of lower) {
    translit += Object.prototype.hasOwnProperty.call(CYRILLIC_TRANSLIT, ch)
      ? CYRILLIC_TRANSLIT[ch]
      : ch;
  }
  return translit
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
}

/**
 * Derives a clean, portable `.md` filename from the first Markdown heading
 * (transliterating Cyrillic/diacritics to ASCII) with a deterministic fallback.
 */
export function deriveMarkdownFilename(
  markdown,
  { fallbackPrefix = 'reply', maxSlugLength = 48 } = {}
) {
  const title = extractMarkdownTitle(markdown, 120);
  const titleSlug = title ? slugifyToAscii(title, maxSlugLength) : '';
  const fallbackSlug = slugifyToAscii(fallbackPrefix, maxSlugLength) || 'reply';
  const base = titleSlug || fallbackSlug;
  return `${base}.md`;
}

/**
 * Extracts up to `maxLines` concise, readable preview lines for Telegram captions,
 * skipping code fences, table separators, horizontal rules, and duplicate titles.
 */
export function extractMarkdownPreviewLines(
  markdown,
  { maxLines = 3, maxLineChars = 110, skipTitle = '' } = {}
) {
  const stripped = stripFencedCodeBlocks(markdown);
  const normalizedTitle = stripInlineMarkdown(skipTitle).toLowerCase();
  const preview = [];

  for (const rawLine of stripped.split('\n')) {
    if (preview.length >= maxLines) break;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (HORIZONTAL_RULE_RE.test(trimmed)) continue;
    if (GFM_TABLE_SEPARATOR_RE.test(trimmed) || GFM_SINGLE_COL_SEPARATOR_RE.test(trimmed)) {
      continue;
    }

    let cleaned = trimmed;
    const headingMatch = cleaned.match(ATX_HEADING_RE);
    if (headingMatch) {
      cleaned = headingMatch[1];
    } else {
      cleaned = cleaned
        .replace(/^>\s*/, '')
        .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
        .replace(/^\d+[.)]\s+/, '');
    }

    if (cleaned.includes('|') && cleaned.split('|').length >= 3) {
      cleaned = cleaned
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((cell) => stripInlineMarkdown(cell))
        .filter(Boolean)
        .join(' · ');
    } else {
      cleaned = stripInlineMarkdown(cleaned);
    }

    if (!cleaned) continue;
    if (normalizedTitle && cleaned.toLowerCase() === normalizedTitle) continue;

    if (cleaned.length > maxLineChars) {
      cleaned = `${cleaned.slice(0, maxLineChars - 1).trimEnd()}…`;
    }
    preview.push(cleaned);
  }

  return preview;
}

function formatByteSizeCompact(bytes) {
  const num = Number(bytes) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Formats a concise Telegram HTML caption (`<= 1024` chars) for an outbound `.md`
 * reply document: workspace header, extracted title, filename, byte size, and a
 * 2–3 line preview (`REQ-ACP-024`).
 */
export function formatMarkdownFileCaption({
  workspaceLabel = '',
  markdown = '',
  fileName = 'reply.md',
  byteLength = null,
  maxLength = TELEGRAM_CAPTION_LIMIT,
} = {}) {
  const text = String(markdown ?? '');
  const sizeBytes = byteLength != null ? Number(byteLength) : Buffer.byteLength(text, 'utf8');
  const sizeLabel = formatByteSizeCompact(sizeBytes);
  const title = extractMarkdownTitle(text, 85);
  const safeFileName = String(fileName || 'reply.md').trim() || 'reply.md';

  const headerLine = workspaceLabel
    ? `🤖 <b>Antigravity</b> <code>[${escapeHtml(workspaceLabel)}]</code>`
    : '🤖 <b>Antigravity</b>';

  const titleLine = title
    ? `📄 <b>${escapeHtml(title)}</b> · <code>${escapeHtml(safeFileName)}</code> (<code>${escapeHtml(sizeLabel)}</code>)`
    : `📄 <code>${escapeHtml(safeFileName)}</code> (<code>${escapeHtml(sizeLabel)}</code>)`;

  const baseLines = [headerLine, titleLine];
  const baseCaption = baseLines.join('\n');
  const previewLines = extractMarkdownPreviewLines(text, {
    maxLines: 3,
    maxLineChars: 110,
    skipTitle: title,
  });

  if (previewLines.length === 0) {
    return baseCaption.length <= maxLength
      ? baseCaption
      : `📄 <code>${escapeHtml(safeFileName)}</code> (<code>${escapeHtml(sizeLabel)}</code>)`;
  }

  const kept = [];
  for (const line of previewLines) {
    const candidate = `${baseCaption}\n\n${[...kept, escapeHtml(line)].join('\n')}`;
    if (candidate.length <= maxLength) {
      kept.push(escapeHtml(line));
    } else {
      break;
    }
  }

  if (kept.length === 0) {
    return baseCaption.length <= maxLength
      ? baseCaption
      : `📄 <code>${escapeHtml(safeFileName)}</code> (<code>${escapeHtml(sizeLabel)}</code>)`;
  }

  return `${baseCaption}\n\n${kept.join('\n')}`;
}

/**
 * Formats a compact one-line summary of the active Markdown file delivery config
 * for `/status`, `/md`, and CLI `npm run status`.
 */
export function formatMarkdownFileConfigSummary(mdConfig = {}) {
  const mode = normalizeMarkdownFileMode(mdConfig.mode, DEFAULT_MD_FILE_MODE);
  if (mode === 'off') return 'off (inline text)';
  if (mode === 'always') return 'always (.md file)';
  const minChars = Number(mdConfig.minChars) || DEFAULT_MD_FILE_MIN_CHARS;
  const minHeadings = mdConfig.minHeadings != null ? Number(mdConfig.minHeadings) : DEFAULT_MD_FILE_MIN_HEADINGS;
  const tablesAsFile = mdConfig.tablesAsFile !== false;
  const parts = [`>${minChars} chars`];
  if (tablesAsFile) parts.push('tables');
  if (minHeadings > 0) parts.push(`>=${minHeadings} headings`);
  return `auto (${parts.join(', ')})`;
}
