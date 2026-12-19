import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.mjs';
import {
  countMarkdownHeadings,
  deriveMarkdownFilename,
  escapeHtml,
  extractMarkdownPreviewLines,
  extractMarkdownTitle,
  formatMarkdownFileCaption,
  formatMarkdownFileConfigSummary,
  formatRichTelegramChunks,
  hasMarkdownTable,
  markdownToTelegramHtml,
  normalizeMarkdownFileMode,
  shouldSendAsMarkdownFile,
  splitMarkdownChunks,
} from '../src/markdown.mjs';

test('escapeHtml escapes &, <, >, and quotes safely', () => {
  assert.equal(escapeHtml('<script attr="x">&'), '&lt;script attr=&quot;x&quot;&gt;&amp;');
});

test('markdownToTelegramHtml converts headings, bold, italic, code, and links safely', () => {
  const md = [
    '# Heading One',
    '',
    'Hello **bold** and *italic* and ~~old~~ with `inline <tag>` code.',
    'External: [Docs](https://example.com/a?x=1&y=2)',
    'Local: [hooks.mjs](file:///Users/test/hook.mjs#L10)',
    '',
    '```js',
    'const x = a < b && c > d;',
    '```',
  ].join('\n');

  const html = markdownToTelegramHtml(md);

  assert.ok(html.includes('<b>Heading One</b>'));
  assert.ok(html.includes('<b>bold</b>'));
  assert.ok(html.includes('<i>italic</i>'));
  assert.ok(html.includes('<s>old</s>'));
  assert.ok(html.includes('<code>inline &lt;tag&gt;</code>'));
  assert.ok(html.includes('<a href="https://example.com/a?x=1&amp;y=2">Docs</a>'));
  assert.ok(html.includes('<code>hooks.mjs</code>'));
  assert.ok(!html.includes('file://'));
  assert.ok(html.includes('<pre><code class="language-js">const x = a &lt; b &amp;&amp; c &gt; d;</code></pre>'));
});

test('splitMarkdownChunks preserves fenced code blocks across chunk boundaries', () => {
  const codeLines = Array.from({ length: 120 }, (_, i) => `console.log("line_${i}_padding_text_here");`);
  const md = `Intro paragraph.\n\n\`\`\`js\n${codeLines.join('\n')}\n\`\`\`\n\nOutro.`;

  const chunks = splitMarkdownChunks(md, 900);
  assert.ok(chunks.length >= 3);

  for (const chunk of chunks) {
    assert.ok(chunk.length <= 900, `Chunk exceeded limit: ${chunk.length}`);
    const fences = chunk.match(/```/g) || [];
    assert.equal(fences.length % 2, 0, `Unbalanced code fence in chunk:\n${chunk}`);
  }
});

test('formatRichTelegramChunks guarantees every HTML chunk fits within Telegram 4096-char limit', () => {
  const longSpecialChars = Array.from({ length: 220 }, () => 'a < b && c > d **ok**').join('\n');
  const chunks = formatRichTelegramChunks('🤖 <b>Antigravity</b>', longSpecialChars, 3000);

  assert.ok(chunks.length >= 2);
  assert.ok(chunks[0].startsWith('🤖 <b>Antigravity</b>\n\n'));
  assert.ok(chunks[1].startsWith('🤖 <b>Antigravity</b> <i>(2/'));

  for (const msg of chunks) {
    assert.ok(msg.length <= 4096, `HTML message exceeded 4096 chars: ${msg.length}`);
  }
});

test('REQ-ACP-024: normalizeMarkdownFileMode handles valid modes, aliases & strict empty fallback', () => {
  assert.equal(normalizeMarkdownFileMode('auto'), 'auto');
  assert.equal(normalizeMarkdownFileMode('always'), 'always');
  assert.equal(normalizeMarkdownFileMode('on'), 'always');
  assert.equal(normalizeMarkdownFileMode('file'), 'always');
  assert.equal(normalizeMarkdownFileMode('off'), 'off');
  assert.equal(normalizeMarkdownFileMode('text'), 'off');
  assert.equal(normalizeMarkdownFileMode('invalid', 'auto'), 'auto');
  assert.equal(normalizeMarkdownFileMode('invalid', ''), '');
  assert.equal(normalizeMarkdownFileMode('', ''), '');
});

test('REQ-ACP-024: hasMarkdownTable & countMarkdownHeadings ignore fenced code blocks', () => {
  const codeOnly = [
    'Short note with code:',
    '```python',
    '# Heading 1 inside code',
    '# Heading 2 inside code',
    '# Heading 3 inside code',
    '| Col A | Col B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '```',
    '---',
  ].join('\n');

  assert.equal(hasMarkdownTable(codeOnly), false);
  assert.equal(countMarkdownHeadings(codeOnly), 0);

  const realTable = [
    '# Comparison',
    '',
    '| Option | Score |',
    '| :--- | ---: |',
    '| Hybrid | 90 |',
  ].join('\n');

  assert.equal(hasMarkdownTable(realTable), true);
  assert.equal(countMarkdownHeadings(realTable), 1);
});

test('REQ-ACP-024: shouldSendAsMarkdownFile classifies short, table, long, structured & override modes', () => {
  const shortReply = 'Готово! Изменения применены, тесты прошли (120/120).';
  assert.equal(shouldSendAsMarkdownFile(shortReply).asFile, false);
  assert.equal(shouldSendAsMarkdownFile(shortReply).reason, 'short_message');
  assert.equal(shouldSendAsMarkdownFile(shortReply, { mode: 'always' }).asFile, true);
  assert.equal(shouldSendAsMarkdownFile(shortReply, { mode: 'always' }).reason, 'mode_always');

  const tableReply = [
    '# Сравнение вариантов',
    '',
    '| Вариант | Балл |',
    '| --- | --- |',
    '| A | 90 |',
  ].join('\n');
  const tableDecision = shouldSendAsMarkdownFile(tableReply);
  assert.equal(tableDecision.asFile, true);
  assert.equal(tableDecision.reason, 'markdown_table');
  assert.equal(shouldSendAsMarkdownFile(tableReply, { tablesAsFile: false }).asFile, false);
  assert.equal(shouldSendAsMarkdownFile(tableReply, { mode: 'off' }).asFile, false);

  const structuredReply = [
    '# Overview',
    'Intro text.',
    '## Architecture',
    'Details here.',
    '## Next Steps',
    'Ship it.',
  ].join('\n');
  const structuredDecision = shouldSendAsMarkdownFile(structuredReply);
  assert.equal(structuredDecision.asFile, true);
  assert.equal(structuredDecision.reason, 'structured_headings');
  assert.equal(shouldSendAsMarkdownFile(structuredReply, { minHeadings: 0 }).asFile, false);

  const longPlain = 'A'.repeat(1900);
  const longDecision = shouldSendAsMarkdownFile(longPlain);
  assert.equal(longDecision.asFile, true);
  assert.equal(longDecision.reason, 'length_threshold');
});

test('REQ-ACP-024: deriveMarkdownFilename, preview lines & caption format cleanly within 1024 chars', () => {
  const ruDoc = [
    '# Анализ архитектуры **TgSync**',
    '',
    'Краткое резюме: длинные ответы теперь приходят как `.md` файл.',
    '- Поддерживаются таблицы и заголовки',
    '- Есть команда `/md` для переключения',
    '',
    '| Параметр | Значение |',
    '| :--- | :--- |',
    '| Порог | 1800 |',
  ].join('\n');

  assert.equal(extractMarkdownTitle(ruDoc), 'Анализ архитектуры TgSync');
  assert.equal(deriveMarkdownFilename(ruDoc), 'analiz-arkhitektury-tgsync.md');
  assert.equal(
    deriveMarkdownFilename('No heading text here', { fallbackPrefix: 'reply-bridge' }),
    'reply-bridge.md'
  );

  const preview = extractMarkdownPreviewLines(ruDoc, {
    maxLines: 3,
    skipTitle: 'Анализ архитектуры TgSync',
  });
  assert.equal(preview.length, 3);
  assert.ok(preview[0].includes('Краткое резюме'));
  assert.ok(!preview.some((line) => line.includes('---')));

  const caption = formatMarkdownFileCaption({
    workspaceLabel: 'telegram-antigravity-bridge',
    markdown: ruDoc,
    fileName: 'analiz-arkhitektury-tgsync.md',
    byteLength: Buffer.byteLength(ruDoc, 'utf8'),
  });
  assert.ok(caption.length <= 1024);
  assert.ok(caption.includes('telegram-antigravity-bridge'));
  assert.ok(caption.includes('analiz-arkhitektury-tgsync.md'));
  assert.ok(caption.includes('Анализ архитектуры TgSync'));
  assert.ok(caption.includes('Краткое резюме'));
  assert.ok(/\(\<code\>\d+(\.\d+)?\s*(B|KB|MB)\<\/code\>\)/.test(caption));
});

test('REQ-ACP-024: loadConfig parses TGSYNC_OUTBOUND_MD_* env overrides & formats summary', () => {
  const cfg = loadConfig({
    env: {
      TGSYNC_OUTBOUND_MD_MODE: 'always',
      TGSYNC_OUTBOUND_MD_MIN_CHARS: '2400',
      TGSYNC_OUTBOUND_MD_MIN_HEADINGS: '4',
      TGSYNC_OUTBOUND_MD_TABLES_AS_FILE: 'false',
    },
  });
  assert.equal(cfg.outbound.markdownFile.mode, 'always');
  assert.equal(cfg.outbound.markdownFile.minChars, 2400);
  assert.equal(cfg.outbound.markdownFile.minHeadings, 4);
  assert.equal(cfg.outbound.markdownFile.tablesAsFile, false);
  assert.equal(formatMarkdownFileConfigSummary(cfg.outbound.markdownFile), 'always (.md file)');
  assert.equal(
    formatMarkdownFileConfigSummary({ mode: 'auto', minChars: 1800, minHeadings: 3, tablesAsFile: true }),
    'auto (>1800 chars, tables, >=3 headings)'
  );
});
