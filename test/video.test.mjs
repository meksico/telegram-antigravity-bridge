import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import {
  buildVideoPromptBlocks,
  extractTelegramVideo,
  isStagedMediaReadPermission,
  stageTelegramVideoFile,
  validateTelegramVideo,
} from '../src/video.mjs';

test('REQ-ACP-012 (#23): extractTelegramVideo handles video, video_note, animation, video documents & ignores non-video docs', () => {
  assert.equal(extractTelegramVideo({ text: 'hello' }), null);
  assert.equal(
    extractTelegramVideo({
      document: { file_id: 'doc-pdf', file_name: 'report.pdf', mime_type: 'application/pdf', file_size: 1024 },
    }),
    null
  );

  const video = extractTelegramVideo({
    video: {
      file_id: 'vid-1',
      file_name: 'demo.mp4',
      mime_type: 'video/mp4',
      duration: 24,
      file_size: 2_500_000,
      width: 1280,
      height: 720,
    },
  });
  assert.equal(video.kind, 'video');
  assert.equal(video.mimeType, 'video/mp4');
  assert.equal(video.duration, 24);
  assert.equal(video.width, 1280);

  const note = extractTelegramVideo({
    video_note: { file_id: 'vnote-1', length: 384, duration: 15, file_size: 900_000 },
  });
  assert.equal(note.kind, 'video_note');
  assert.equal(note.mimeType, 'video/mp4');
  assert.equal(note.width, 384);
  assert.equal(note.height, 384);

  const anim = extractTelegramVideo({
    animation: { file_id: 'anim-1', file_name: 'clip.mp4', mime_type: 'video/mp4', duration: 4, file_size: 300_000 },
  });
  assert.equal(anim.kind, 'animation');

  const docVideo = extractTelegramVideo({
    document: { file_id: 'vdoc-1', file_name: 'screenrec.mov', mime_type: 'application/octet-stream', file_size: 4_000_000 },
  });
  assert.equal(docVideo.kind, 'video_document');
  assert.equal(docVideo.mimeType, 'video/quicktime');
});

test('REQ-ACP-012 (#23): validateTelegramVideo enforces enablement, 20 MB size cap, and duration limits', () => {
  const sample = { kind: 'video', fileId: 'v1', mimeType: 'video/mp4', duration: 60, fileSize: 5_000_000 };
  assert.equal(validateTelegramVideo(sample, { enabled: true }).ok, true);
  assert.equal(validateTelegramVideo(sample, { enabled: false }).reason, 'video_disabled');
  assert.equal(validateTelegramVideo(sample, { enabled: true, maxBytes: 1_000_000 }).reason, 'video_too_large');
  assert.equal(validateTelegramVideo(sample, { enabled: true, maxDurationSeconds: 30 }).reason, 'video_too_long');
});

test('REQ-ACP-012 (#23): stageTelegramVideoFile sanitizes filenames, enforces exact-path read guardrails, and cleans up', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-vid-unit-'));
  try {
    const staged = stageTelegramVideoFile({
      videoBuffer: Buffer.from('fake-mp4-binary'),
      mimeType: 'video/mp4',
      fileName: '../../../etc/passwd;rm -rf.mp4',
      kind: 'video',
      tempRoot,
    });
    assert.ok(fs.existsSync(staged.canonicalPath));
    assert.ok(staged.canonicalPath.startsWith(fs.realpathSync(tempRoot)));
    assert.ok(staged.canonicalPath.endsWith('.mp4'));
    assert.equal(staged.bytes, 15);

    const stagedSet = new Set([staged.canonicalPath]);
    // Exact staged path read -> allowed
    assert.equal(
      isStagedMediaReadPermission(
        { name: 'read_file', kind: 'read', args: { Path: staged.canonicalPath } },
        stagedSet
      ),
      true
    );
    // Write/delete/command on staged path -> blocked
    assert.equal(
      isStagedMediaReadPermission(
        { name: 'delete_file', kind: 'delete', args: { Path: staged.canonicalPath } },
        stagedSet
      ),
      false
    );
    assert.equal(
      isStagedMediaReadPermission(
        { name: 'edit_file', kind: 'read', args: { Path: staged.canonicalPath } },
        stagedSet
      ),
      false
    );
    // Read on non-staged file -> blocked
    assert.equal(
      isStagedMediaReadPermission(
        { name: 'read_file', kind: 'read', args: { Path: '/etc/passwd' } },
        stagedSet
      ),
      false
    );

    const blocks = buildVideoPromptBlocks({
      stagedPath: staged.canonicalPath,
      videoMeta: { kind: 'video_note', mimeType: 'video/mp4', duration: 11, width: 384, height: 384 },
      caption: 'What is shown here?',
      bytes: staged.bytes,
      echoTranscript: true,
    });
    assert.equal(blocks.length, 1);
    assert.match(blocks[0].text, /read_file/);
    assert.match(blocks[0].text, /What is shown here\?/);
    assert.match(blocks[0].text, /Transcript/);

    staged.cleanup();
    assert.equal(fs.existsSync(staged.dirPath), false, 'staged temp directory must be removed on cleanup');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('REQ-ACP-012 (#23): loadConfig parses TGSYNC_VIDEO_* env overrides deterministically', () => {
  const cfg = loadConfig({
    envFile: '/nonexistent/.env',
    localConfigFile: '/nonexistent/config.local.json',
    env: {
      TGSYNC_VIDEO_ENABLED: 'true',
      TGSYNC_VIDEO_MAX_BYTES: '10485760',
      TGSYNC_VIDEO_MAX_DURATION_SECONDS: '180',
    },
  });
  assert.equal(cfg.video.enabled, true);
  assert.equal(cfg.video.maxBytes, 10485760);
  assert.equal(cfg.video.maxDurationSeconds, 180);
});
