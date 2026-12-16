import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import {
  buildDocumentPromptBlocks,
  classifyDocumentType,
  extractTelegramDocument,
  isLikelyTextBuffer,
  normalizeDocumentMimeType,
  sanitizeDocumentFilename,
  stageTelegramDocumentFile,
  validateTelegramDocument,
} from '../src/document.mjs';
import { isStagedMediaReadPermission } from '../src/video.mjs';

test('REQ-ACP-013 (#25): extractTelegramDocument handles PDF, uncompressed images, code/text & ignores video docs', () => {
  assert.equal(extractTelegramDocument({ text: 'plain text' }), null);
  assert.equal(
    extractTelegramDocument({
      document: { file_id: 'vid-doc', file_name: 'clip.mp4', mime_type: 'video/mp4', file_size: 1024 },
    }),
    null,
    'video documents must be left for video.mjs'
  );
  assert.equal(
    extractTelegramDocument({
      document: { file_id: 'vid-mov', file_name: 'demo.mov', mime_type: 'application/octet-stream', file_size: 2048 },
    }),
    null,
    'video extensions must be left for video.mjs'
  );

  const pdf = extractTelegramDocument({
    document: { file_id: 'doc-pdf', file_name: 'spec.pdf', mime_type: 'application/pdf', file_size: 42000 },
  });
  assert.equal(pdf.category, 'pdf');
  assert.equal(pdf.multimodal, true);
  assert.equal(pdf.mimeType, 'application/pdf');
  assert.equal(pdf.extension, '.pdf');

  const png = extractTelegramDocument({
    document: { file_id: 'doc-png', file_name: 'screenshot.png', mime_type: 'image/png', file_size: 150000 },
  });
  assert.equal(png.category, 'image');
  assert.equal(png.multimodal, true);
  assert.equal(png.mimeType, 'image/png');

  const jsonDoc = extractTelegramDocument({
    document: { file_id: 'doc-json', file_name: 'metrics.json', mime_type: 'application/octet-stream', file_size: 1200 },
  });
  assert.equal(jsonDoc.category, 'text');
  assert.equal(jsonDoc.isText, true);
  assert.equal(jsonDoc.mimeType, 'application/json');

  const docx = extractTelegramDocument({
    document: {
      file_id: 'doc-office',
      file_name: 'report.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      file_size: 30000,
    },
  });
  assert.equal(docx.category, 'binary');
  assert.equal(docx.isText, false);
});

test('REQ-ACP-013 (#25): classifyDocumentType detects text heuristics vs binary buffers & special filenames', () => {
  assert.equal(
    classifyDocumentType({ mimeType: 'application/octet-stream', fileName: 'Dockerfile' }).category,
    'text'
  );
  assert.equal(
    classifyDocumentType({
      mimeType: 'application/octet-stream',
      fileName: 'mystery.dat',
      buffer: Buffer.from('col1,col2\n1,2\n3,4\n', 'utf8'),
    }).category,
    'text'
  );
  assert.equal(
    classifyDocumentType({
      mimeType: 'application/octet-stream',
      fileName: 'mystery.dat',
      buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0xff]),
    }).category,
    'binary'
  );
  assert.equal(isLikelyTextBuffer(Buffer.from('Hello UTF-8 мир 🚀\n')), true);
  assert.equal(isLikelyTextBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])), false);
  assert.equal(normalizeDocumentMimeType('application/octet-stream', 'notes.md'), 'text/markdown');
});

test('REQ-ACP-013 (#25): validateTelegramDocument enforces enablement, size cap, blocked executables & allowlist', () => {
  const samplePdf = {
    kind: 'document',
    fileId: 'd1',
    fileName: 'architecture.pdf',
    extension: '.pdf',
    rawMimeType: 'application/pdf',
    mimeType: 'application/pdf',
    fileSize: 2_000_000,
  };
  assert.equal(validateTelegramDocument(samplePdf, { enabled: true }).ok, true);
  assert.equal(validateTelegramDocument(samplePdf, { enabled: false }).reason, 'document_disabled');
  assert.equal(validateTelegramDocument(samplePdf, { enabled: true, maxBytes: 1_000_000 }).reason, 'document_too_large');

  // Blocked executable extension (including double extension)
  const exeDoc = extractTelegramDocument({
    document: { file_id: 'bad-1', file_name: 'invoice.pdf.exe', mime_type: 'application/octet-stream', file_size: 5000 },
  });
  assert.equal(validateTelegramDocument(exeDoc, { enabled: true }).reason, 'document_extension_blocked');

  // Blocked executable MIME type even when renamed
  const elfDoc = extractTelegramDocument({
    document: { file_id: 'bad-2', file_name: 'payload.bin', mime_type: 'application/x-executable', file_size: 5000 },
  });
  assert.equal(validateTelegramDocument(elfDoc, { enabled: true }).reason, 'document_mime_blocked');

  // Strict allowlist mode (fail-closed)
  assert.equal(
    validateTelegramDocument(samplePdf, { enabled: true, allowedExtensions: ['.pdf', '.md'] }).ok,
    true
  );
  assert.equal(
    validateTelegramDocument(samplePdf, { enabled: true, allowedExtensions: ['.txt', '.md'] }).reason,
    'document_extension_not_allowed'
  );
  const noExtDoc = extractTelegramDocument({
    document: { file_id: 'd-noext', file_name: 'Makefile', mime_type: 'text/plain', file_size: 500 },
  });
  assert.equal(
    validateTelegramDocument(noExtDoc, { enabled: true, allowedExtensions: ['.pdf', '.txt'] }).reason,
    'document_extension_not_allowed'
  );
});

test('REQ-ACP-013 (#25): stageTelegramDocumentFile sanitizes filenames, sets private permissions, allows exact read_file & cleans up', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-doc-unit-'));
  try {
    assert.equal(sanitizeDocumentFilename('../../../etc/passwd;rm -rf.pdf', 'application/pdf'), 'passwd_rm_-rf.pdf');

    const staged = stageTelegramDocumentFile({
      documentBuffer: Buffer.from('%PDF-1.4 mock content'),
      mimeType: 'application/pdf',
      fileName: '../../secret/../report 2026.pdf',
      tempRoot,
    });
    assert.ok(fs.existsSync(staged.canonicalPath));
    assert.ok(staged.canonicalPath.startsWith(fs.realpathSync(tempRoot)));
    assert.ok(staged.canonicalPath.endsWith('.pdf'));
    assert.equal(staged.bytes, 21);

    const dirMode = fs.statSync(staged.dirPath).mode & 0o777;
    const fileMode = fs.statSync(staged.filePath).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);

    const stagedSet = new Set([staged.canonicalPath]);
    assert.equal(
      isStagedMediaReadPermission(
        { name: 'read_file', kind: 'read', args: { Path: staged.canonicalPath } },
        stagedSet
      ),
      true
    );
    assert.equal(
      isStagedMediaReadPermission(
        { name: 'write_file', kind: 'edit', args: { Path: staged.canonicalPath } },
        stagedSet
      ),
      false
    );
    assert.equal(
      isStagedMediaReadPermission(
        { name: 'read_file', kind: 'read', args: { Path: '/etc/shadow' } },
        stagedSet
      ),
      false
    );

    const pdfBlocks = buildDocumentPromptBlocks({
      stagedPath: staged.canonicalPath,
      docMeta: { fileName: 'report 2026.pdf', mimeType: 'application/pdf', fileSize: staged.bytes },
      caption: 'Summarize section 2',
      bytes: staged.bytes,
    });
    assert.equal(pdfBlocks.length, 1);
    assert.match(pdfBlocks[0].text, /Telegram PDF document/);
    assert.match(pdfBlocks[0].text, /read_file/);
    assert.match(pdfBlocks[0].text, /Summarize section 2/);

    const binBlocks = buildDocumentPromptBlocks({
      stagedPath: '/tmp/tgsync-media-xyz/data.docx',
      docMeta: { fileName: 'data.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', fileSize: 1000 },
      classification: { category: 'binary', multimodal: false, isText: false },
    });
    assert.match(binBlocks[0].text, /Telegram binary document/);

    staged.cleanup();
    staged.cleanup(); // Idempotent
    assert.equal(fs.existsSync(staged.dirPath), false, 'staged temp directory must be deleted on cleanup');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('REQ-ACP-013 (#25): loadConfig parses TGSYNC_DOCUMENT_* env overrides deterministically', () => {
  const cfg = loadConfig({
    envFile: '/nonexistent/.env',
    localConfigFile: '/nonexistent/config.local.json',
    env: {
      TGSYNC_DOCUMENT_ENABLED: 'true',
      TGSYNC_DOCUMENT_MAX_BYTES: '5242880',
      TGSYNC_DOCUMENT_ALLOWED_EXTENSIONS: 'pdf, .md, JSON',
      TGSYNC_DOCUMENT_BLOCKED_EXTENSIONS: '.exe, .sh',
    },
  });
  assert.equal(cfg.document.enabled, true);
  assert.equal(cfg.document.maxBytes, 5242880);
  assert.deepEqual(cfg.document.allowedExtensions, ['.pdf', '.md', '.json']);
  assert.deepEqual(cfg.document.blockedExtensions, ['.exe', '.sh']);
});
