import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.mjs';
import {
  buildMediaGroupPromptBlocks,
  classifyMediaGroupMessage,
  combineMediaGroupCaptions,
  extractMediaGroupId,
  extractTelegramPhoto,
  sortMediaGroupMessages,
} from '../src/media-group.mjs';

test('REQ-ACP-031: extractMediaGroupId, extractTelegramPhoto & classifyMediaGroupMessage', () => {
  assert.equal(extractMediaGroupId({}), '');
  assert.equal(extractMediaGroupId({ media_group_id: ' 1234567890 ' }), '1234567890');

  assert.equal(extractTelegramPhoto({}), null);
  assert.deepEqual(
    extractTelegramPhoto({
      photo: [
        { file_id: 'thumb', file_size: 100, width: 90, height: 90 },
        { file_id: 'full', file_size: 54321, width: 1280, height: 960 },
      ],
    }),
    { fileId: 'full', fileSize: 54321, width: 1280, height: 960 }
  );

  // Precedence: audio -> video -> document -> photo -> unsupported
  const audio = classifyMediaGroupMessage({
    message_id: 1,
    audio: { file_id: 'aud-1', file_name: 'track.mp3', mime_type: 'audio/mpeg', duration: 12 },
  });
  assert.equal(audio.kind, 'audio');
  assert.equal(audio.meta.fileId, 'aud-1');

  const video = classifyMediaGroupMessage({
    message_id: 2,
    video: { file_id: 'vid-1', file_name: 'clip.mp4', mime_type: 'video/mp4', duration: 8 },
  });
  assert.equal(video.kind, 'video');
  assert.equal(video.meta.kind, 'video');

  const videoDoc = classifyMediaGroupMessage({
    message_id: 3,
    document: { file_id: 'vdoc-1', file_name: 'raw.mov', mime_type: 'video/quicktime' },
  });
  assert.equal(videoDoc.kind, 'video');
  assert.equal(videoDoc.meta.kind, 'video_document');

  const imgDoc = classifyMediaGroupMessage({
    message_id: 4,
    document: { file_id: 'idoc-1', file_name: 'diagram.png', mime_type: 'image/png', file_size: 1024 },
  });
  assert.equal(imgDoc.kind, 'document');
  assert.equal(imgDoc.meta.category, 'image');

  const pdfDoc = classifyMediaGroupMessage({
    message_id: 5,
    document: { file_id: 'pdf-1', file_name: 'spec.pdf', mime_type: 'application/pdf', file_size: 2048 },
  });
  assert.equal(pdfDoc.kind, 'document');
  assert.equal(pdfDoc.meta.category, 'pdf');

  const photo = classifyMediaGroupMessage({
    message_id: 6,
    caption: 'Look here',
    photo: [{ file_id: 'p-sm' }, { file_id: 'p-lg', file_size: 9000 }],
  });
  assert.equal(photo.kind, 'photo');
  assert.equal(photo.meta.fileId, 'p-lg');
  assert.equal(photo.caption, 'Look here');

  const unsupported = classifyMediaGroupMessage({
    message_id: 7,
    sticker: { file_id: 'stk-1' },
  });
  assert.equal(unsupported.kind, 'unsupported');
});

test('REQ-ACP-031: sortMediaGroupMessages & combineMediaGroupCaptions handle out-of-order & multi-caption albums', () => {
  const unsorted = [
    { message_id: 103, caption: 'Third' },
    { caption: 'No ID A' },
    { message_id: 101, caption: 'First' },
    { message_id: 102, caption: '' },
    { caption: 'No ID B' },
  ];
  const sorted = sortMediaGroupMessages(unsorted);
  assert.deepEqual(
    sorted.map((m) => m.caption),
    ['First', '', 'Third', 'No ID A', 'No ID B']
  );

  // Original array not mutated
  assert.equal(unsorted[0].message_id, 103);

  assert.equal(combineMediaGroupCaptions([{ message_id: 1 }, { message_id: 2 }]), '');
  assert.equal(
    combineMediaGroupCaptions([{ message_id: 1 }, { message_id: 2, caption: 'Compare these two' }]),
    'Compare these two'
  );
  assert.equal(
    combineMediaGroupCaptions(sorted),
    '[Item 1]: First\n[Item 3]: Third\n[Item 4]: No ID A\n[Item 5]: No ID B'
  );
});

test('REQ-ACP-031: buildMediaGroupPromptBlocks handles pure images, multi-doc, mixed photo+video & skipped items', () => {
  // Pure single inline image default
  const single = buildMediaGroupPromptBlocks({
    inlineImages: [{ mimeType: 'image/jpeg', base64: 'AAA=' }],
  });
  assert.equal(single.length, 2);
  assert.equal(single[0].type, 'image');
  assert.equal(single[1].text, 'Analyze this image and help me with it.');

  // Pure multi inline images with caption
  const multi = buildMediaGroupPromptBlocks({
    inlineImages: [
      { mimeType: 'image/jpeg', base64: 'ONE=' },
      { mimeType: 'image/jpeg', base64: 'TWO=' },
    ],
    caption: 'Find the differences',
  });
  assert.equal(multi.length, 3);
  assert.equal(multi[0].data, 'ONE=');
  assert.equal(multi[1].data, 'TWO=');
  assert.equal(multi[2].text, 'Find the differences');

  // Multi uncompressed image documents
  const multiDoc = buildMediaGroupPromptBlocks({
    stagedItems: [
      {
        kind: 'document',
        docMeta: { fileName: 'a.png', mimeType: 'image/png' },
        classification: { category: 'image' },
        staged: { canonicalPath: '/tmp/tgsync-media-1/a.png' },
        bytes: 4096,
      },
      {
        kind: 'document',
        docMeta: { fileName: 'b.png', mimeType: 'image/png' },
        classification: { category: 'image' },
        staged: { canonicalPath: '/tmp/tgsync-media-2/b.png' },
        bytes: 8192,
      },
    ],
  });
  assert.equal(multiDoc.length, 1);
  assert.match(multiDoc[0].text, /containing 2 files:/);
  assert.match(multiDoc[0].text, /\/tmp\/tgsync-media-1\/a\.png/);
  assert.match(multiDoc[0].text, /\/tmp\/tgsync-media-2\/b\.png/);
  assert.match(multiDoc[0].text, /read_file/);

  // Mixed inline photo + staged video + skipped item note
  const mixed = buildMediaGroupPromptBlocks({
    inlineImages: [{ mimeType: 'image/jpeg', base64: 'IMG=' }],
    stagedItems: [
      {
        kind: 'video',
        videoMeta: { kind: 'video', fileName: 'demo.mp4', mimeType: 'video/mp4', duration: 9 },
        staged: { canonicalPath: '/tmp/tgsync-media-v/demo.mp4' },
        bytes: 20480,
      },
    ],
    skippedItems: [{ index: 2, label: 'bad.exe', message: 'blocked executable' }],
    echoTranscript: true,
    caption: 'Review both',
  });
  assert.equal(mixed.length, 2);
  assert.equal(mixed[0].type, 'image');
  assert.match(mixed[1].text, /1 inline image\(s\) and 1 staged file\(s\)/);
  assert.match(mixed[1].text, /demo\.mp4/);
  assert.match(mixed[1].text, /Transcript/);
  assert.match(mixed[1].text, /bad\.exe: blocked executable/);
  assert.match(mixed[1].text, /Review both/);
});

test('REQ-ACP-031: loadConfig parses and clamps TGSYNC_ACP_MEDIA_GROUP_* env overrides', () => {
  const cfg = loadConfig({
    env: {
      TGSYNC_ACP_MEDIA_GROUP_DEBOUNCE_MS: '5',
      TGSYNC_ACP_MEDIA_GROUP_MAX_WAIT_MS: '50',
      TGSYNC_ACP_MEDIA_GROUP_MAX_ITEMS: '99',
    },
  });
  assert.equal(cfg.acp.mediaGroupDebounceMs, 20);
  assert.equal(cfg.acp.mediaGroupMaxWaitMs, 200);
  assert.equal(cfg.acp.mediaGroupMaxItems, 20);

  const valid = loadConfig({
    env: {
      TGSYNC_ACP_MEDIA_GROUP_DEBOUNCE_MS: '600',
      TGSYNC_ACP_MEDIA_GROUP_MAX_WAIT_MS: '3500',
      TGSYNC_ACP_MEDIA_GROUP_MAX_ITEMS: '6',
    },
  });
  assert.equal(valid.acp.mediaGroupDebounceMs, 600);
  assert.equal(valid.acp.mediaGroupMaxWaitMs, 3500);
  assert.equal(valid.acp.mediaGroupMaxItems, 6);
});
