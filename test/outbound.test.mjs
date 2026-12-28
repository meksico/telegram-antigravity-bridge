import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import {
  DEFAULT_OUTBOUND_MAX_BYTES,
  deliverOutboundFiles,
  extractOutboundDirectives,
  imageHasAlphaChannel,
  pngBufferHasAlpha,
  pngFileHasAlpha,
  selectTelegramMediaMethod,
  sendValidatedOutboundFile,
  validateOutboundFile,
  webpBufferHasAlpha,
  webpFileHasAlpha,
} from '../src/outbound.mjs';
import {
  TELEGRAM_MAX_PHOTO_BYTES,
  TELEGRAM_MAX_UPLOAD_BYTES,
  createTelegramClient,
} from '../src/telegram.mjs';

test('REQ-ACP-014 (#26): createTelegramClient multipart upload methods support topics, captions, 429 retry, HTML fallback & limits', async () => {
  const requests = [];
  let attempt = 0;

  const mockFetch = async (url, init) => {
    attempt += 1;
    const fields = {};
    let uploadedBlob = null;
    let uploadedField = '';
    for (const [k, v] of init.body.entries()) {
      if (typeof v === 'string') {
        fields[k] = v;
      } else {
        uploadedField = k;
        uploadedBlob = v;
      }
    }
    requests.push({
      url,
      method: init.method,
      fields,
      uploadedField,
      fileName: uploadedBlob?.name || '',
      fileType: uploadedBlob?.type || '',
      fileSize: uploadedBlob?.size ?? 0,
    });

    // Simulate 429 retry on first sendVideo call
    if (url.endsWith('/sendVideo') && attempt === 1) {
      return {
        ok: false,
        status: 429,
        async json() {
          return { ok: false, error_code: 429, parameters: { retry_after: 0.2 } };
        },
      };
    }

    // Simulate 400 HTML entity parse error on sendDocument with parse_mode
    if (url.endsWith('/sendDocument') && fields.parse_mode === 'HTML') {
      return {
        ok: false,
        status: 400,
        async json() {
          return { ok: false, error_code: 400, description: "Bad Request: can't parse entities" };
        },
      };
    }

    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, result: { message_id: 500 + requests.length } };
      },
    };
  };

  const client = createTelegramClient('123:test-token', { fetchImpl: mockFetch });

  // 1. sendVideo with 429 retry & topic thread
  const videoRes = await client.sendVideo({
    chatId: '-100555',
    messageThreadId: 77,
    buffer: Buffer.from('fake-mp4-data'),
    fileName: 'walkthrough.mp4',
    mimeType: 'video/mp4',
    caption: '<b>Demo</b> walkthrough',
  });
  assert.equal(videoRes.message_id, 502);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].uploadedField, 'video');
  assert.equal(requests[1].fileName, 'walkthrough.mp4');
  assert.equal(requests[1].fields.chat_id, '-100555');
  assert.equal(requests[1].fields.message_thread_id, '77');
  assert.equal(requests[1].fields.supports_streaming, 'true');
  assert.equal(requests[1].fields.parse_mode, 'HTML');

  // 2. sendPhoto
  const photoRes = await client.sendPhoto({
    chatId: '-100555',
    messageThreadId: 77,
    buffer: Buffer.from('fake-png-bytes'),
    fileName: 'chart.png',
    mimeType: 'image/png',
    caption: 'Chart',
  });
  assert.equal(photoRes.message_id, 503);
  assert.equal(requests[2].uploadedField, 'photo');
  assert.equal(requests[2].fileName, 'chart.png');

  // 3. sendAudio
  const audioRes = await client.sendAudio({
    chatId: '-100555',
    buffer: Buffer.from('fake-mp3-bytes'),
    fileName: 'summary.mp3',
    mimeType: 'audio/mpeg',
    title: 'Summary',
    performer: 'Antigravity',
  });
  assert.equal(audioRes.message_id, 504);
  assert.equal(requests[3].uploadedField, 'audio');
  assert.equal(requests[3].fields.title, 'Summary');
  assert.equal(requests[3].fields.performer, 'Antigravity');

  // 4. sendDocument with HTML parse fallback to plain text
  const docRes = await client.sendDocument({
    chatId: '-100555',
    buffer: Buffer.from('%PDF-1.7'),
    fileName: 'report.pdf',
    mimeType: 'application/pdf',
    caption: '<b>Bad <tag></b>',
    disableContentTypeDetection: true,
  });
  assert.equal(docRes.message_id, 506);
  assert.equal(requests[4].fields.parse_mode, 'HTML');
  assert.equal(requests[4].fields.disable_content_type_detection, 'true');
  assert.equal(requests[5].fields.parse_mode, undefined);
  assert.equal(requests[5].fields.disable_content_type_detection, 'true');
  assert.equal(requests[5].fields.caption, 'Bad ');

  // 5. Reject empty (0-byte) files & oversized payloads before network call
  await assert.rejects(
    () =>
      client.sendDocument({
        chatId: '-100555',
        buffer: Buffer.alloc(0),
        fileName: 'empty.txt',
      }),
    (err) => err.code === 'EMPTY_FILE'
  );

  await assert.rejects(
    () =>
      client.sendPhoto({
        chatId: '-100555',
        buffer: Buffer.alloc(TELEGRAM_MAX_PHOTO_BYTES + 1),
        fileName: 'huge.png',
      }),
    (err) => err.code === 'FILE_TOO_LARGE'
  );

  await assert.rejects(
    () =>
      client.sendDocument({
        chatId: '-100555',
        buffer: Buffer.alloc(1024),
        fileName: 'capped.bin',
        maxBytes: 512,
      }),
    (err) => err.code === 'FILE_TOO_LARGE'
  );
});

test('REQ-ACP-014 (#26): selectTelegramMediaMethod picks optimal Telegram method and honors uncompressed overrides', () => {
  assert.equal(
    selectTelegramMediaMethod({ filePath: '/ws/demo.mp4', sizeBytes: 1024 }).method,
    'sendVideo'
  );
  assert.equal(
    selectTelegramMediaMethod({ filePath: '/ws/clip.mov', sizeBytes: 1024 }).method,
    'sendVideo'
  );
  assert.equal(
    selectTelegramMediaMethod({ filePath: '/ws/clip.webm', sizeBytes: 1024 }).method,
    'sendVideo'
  );
  assert.equal(
    selectTelegramMediaMethod({ filePath: '/ws/screen.png', sizeBytes: 2 * 1024 * 1024 }).method,
    'sendPhoto'
  );

  // Oversized image (> 10 MiB) automatically downgrades to sendDocument
  const bigImg = selectTelegramMediaMethod({
    filePath: '/ws/huge.png',
    sizeBytes: TELEGRAM_MAX_PHOTO_BYTES + 1024,
  });
  assert.equal(bigImg.method, 'sendDocument');
  assert.equal(bigImg.downgradedFromPhoto, true);

  // Explicit uncompressed request routes image to sendDocument
  assert.equal(
    selectTelegramMediaMethod({
      filePath: '/ws/screen.png',
      sizeBytes: 1024,
      requestedType: 'document',
    }).method,
    'sendDocument'
  );

  assert.equal(
    selectTelegramMediaMethod({ filePath: '/ws/voice.mp3', sizeBytes: 1024 }).method,
    'sendAudio'
  );
  assert.equal(
    selectTelegramMediaMethod({ filePath: '/ws/report.pdf', sizeBytes: 1024 }).method,
    'sendDocument'
  );
  assert.equal(
    selectTelegramMediaMethod({ filePath: '/ws/vector.svg', sizeBytes: 1024 }).method,
    'sendDocument'
  );
});

test('REQ-ACP-014 (#26): validateOutboundFile enforces fail-closed security, symlink, outside-workspace, and size guardrails', () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-outbound-sec-'));
  const fakeHome = path.join(baseTmp, 'fakehome');
  const workspace = path.join(fakeHome, 'projects', 'app');
  const outsideDir = path.join(fakeHome, 'other-secret-dir');
  const fakeTgRoot = path.join(fakeHome, 'projects', 'TgSync');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
  fs.mkdirSync(path.join(fakeTgRoot, '.state'), { recursive: true });

  // Safe deliverables
  const pdfFile = path.join(workspace, 'report.pdf');
  const envExample = path.join(workspace, '.env.example');
  const tmpVideo = path.join(os.tmpdir(), `tgsync-out-test-${Date.now()}.mp4`);
  fs.writeFileSync(pdfFile, '%PDF-1.7 sample');
  fs.writeFileSync(envExample, 'TELEGRAM_BOT_TOKEN=\n');
  fs.writeFileSync(tmpVideo, 'fake-mp4-bytes');

  // Sensitive files inside workspace
  const dotEnv = path.join(workspace, '.env');
  const dotEnvProd = path.join(workspace, '.env.production');
  const pemKey = path.join(workspace, 'server.pem');
  const idRsa = path.join(workspace, 'id_rsa');
  const gitCfg = path.join(workspace, '.git', 'config');
  const hooksJson = path.join(workspace, 'hooks.json');
  const oauthTok = path.join(workspace, 'antigravity-oauth-token');
  const emptyFile = path.join(workspace, 'empty.txt');
  fs.writeFileSync(dotEnv, 'SECRET=123');
  fs.writeFileSync(dotEnvProd, 'SECRET=456');
  fs.writeFileSync(pemKey, '-----BEGIN PRIVATE KEY-----');
  fs.writeFileSync(idRsa, '-----BEGIN OPENSSH PRIVATE KEY-----');
  fs.writeFileSync(gitCfg, '[core]');
  fs.writeFileSync(hooksJson, '{}');
  fs.writeFileSync(oauthTok, 'tok');
  fs.writeFileSync(emptyFile, '');

  // TgSync protected secrets (even when TgSync IS the active workspace)
  const tgEnv = path.join(fakeTgRoot, '.env');
  const tgLocal = path.join(fakeTgRoot, 'config.local.json');
  const tgStateFile = path.join(fakeTgRoot, '.state', 'acp_sessions.json');
  fs.writeFileSync(tgEnv, 'TELEGRAM_BOT_TOKEN=secret');
  fs.writeFileSync(tgLocal, '{"secret":true}');
  fs.writeFileSync(tgStateFile, '{}');

  // Outside workspace file (/etc/hosts is outside workspace, /tmp, and artifact brain) + symlink escape
  const outsideFile = '/etc/hosts';
  const symlinkEscape = path.join(workspace, 'escape-link.txt');
  const symlinkEnv = path.join(workspace, 'innocent.txt');
  fs.symlinkSync(outsideFile, symlinkEscape);
  fs.symlinkSync(dotEnv, symlinkEnv);

  try {
    const cfg = { rootDir: fakeTgRoot };

    // Allowed workspace & /tmp & .env.example
    const okPdf = validateOutboundFile(pdfFile, { workspaceCwd: workspace, config: cfg });
    assert.equal(okPdf.ok, true);
    assert.equal(okPdf.mimeType, 'application/pdf');

    const okExample = validateOutboundFile(envExample, { workspaceCwd: workspace, config: cfg });
    assert.equal(okExample.ok, true);

    const okTmp = validateOutboundFile(tmpVideo, { workspaceCwd: workspace, config: cfg });
    assert.equal(okTmp.ok, true);

    // Blocked sensitive files
    for (const bad of [dotEnv, dotEnvProd, pemKey, idRsa, gitCfg, hooksJson, oauthTok]) {
      const res = validateOutboundFile(bad, { workspaceCwd: workspace, config: cfg });
      assert.equal(res.ok, false, `Expected sensitive file to be blocked: ${bad}`);
      assert.equal(res.reason, 'sensitive_file');
    }

    // Blocked Antigravity CLI settings.json
    const agySettings = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');
    const agyRes = validateOutboundFile(agySettings, { workspaceCwd: workspace, config: cfg });
    assert.equal(agyRes.ok, false);
    assert.equal(agyRes.reason, 'sensitive_file');

    // Blocked TgSync .env / config.local.json / .state/* even when workspace === TgSync
    for (const secretPath of [tgEnv, tgLocal, tgStateFile]) {
      const res = validateOutboundFile(secretPath, { workspaceCwd: fakeTgRoot, config: cfg });
      assert.equal(res.ok, false, `Expected TgSync secret to be blocked: ${secretPath}`);
      assert.equal(res.reason, 'tgsync_secret');
    }

    // Blocked outside-workspace path and symlink escapes
    const outRes = validateOutboundFile(outsideFile, { workspaceCwd: workspace, config: cfg });
    assert.equal(outRes.ok, false);
    assert.equal(outRes.reason, 'outside_workspace');

    const symOutRes = validateOutboundFile(symlinkEscape, { workspaceCwd: workspace, config: cfg });
    assert.equal(symOutRes.ok, false);
    assert.equal(symOutRes.reason, 'outside_workspace');

    const symEnvRes = validateOutboundFile(symlinkEnv, { workspaceCwd: workspace, config: cfg });
    assert.equal(symEnvRes.ok, false);
    assert.equal(symEnvRes.reason, 'sensitive_file');

    // Blocked empty file, directory, oversized file, and disabled config
    assert.equal(
      validateOutboundFile(emptyFile, { workspaceCwd: workspace, config: cfg }).reason,
      'empty_file'
    );
    assert.equal(
      validateOutboundFile(workspace, { workspaceCwd: workspace, config: cfg }).reason,
      'not_a_file'
    );
    assert.equal(
      validateOutboundFile(pdfFile, {
        workspaceCwd: workspace,
        config: cfg,
        outboundConfig: { maxBytes: 4 },
      }).reason,
      'too_large'
    );
    assert.equal(
      validateOutboundFile(pdfFile, {
        workspaceCwd: workspace,
        config: cfg,
        outboundConfig: { enabled: false },
      }).reason,
      'disabled'
    );
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
    fs.rmSync(tmpVideo, { force: true });
  }
});

test('REQ-ACP-014 (#26): extractOutboundDirectives parses inline & fenced directives while ignoring code blocks and backticks', () => {
  const sample = [
    'Here are your deliverables!',
    '',
    'Example syntax in inline code `[tgsync:send-file /tmp/ignored-inline.txt]` should stay untouched.',
    '',
    '```markdown',
    '[tgsync:send-file /tmp/ignored-in-fence.pdf]',
    '```',
    '',
    '[tgsync:send-file "/tmp/my report.pdf" caption="Quarterly PDF"]',
    '[tgsync:send-file /tmp/diagram.png as=document caption="Full resolution"]',
    '[tgsync:send-video /tmp/demo.mp4 | caption: Walkthrough clip]',
    '',
    '```tgsync:send-file',
    '{"path": "/tmp/audio.mp3", "caption": "Voice summary"}',
    '```',
  ].join('\n');

  const { cleanedText, directives } = extractOutboundDirectives(sample);
  assert.equal(directives.length, 4);
  assert.deepEqual(
    directives.map((d) => ({ path: d.path, caption: d.caption, requestedType: d.requestedType })),
    [
      { path: '/tmp/my report.pdf', caption: 'Quarterly PDF', requestedType: 'auto' },
      { path: '/tmp/diagram.png', caption: 'Full resolution', requestedType: 'document' },
      { path: '/tmp/demo.mp4', caption: 'Walkthrough clip', requestedType: 'video' },
      { path: '/tmp/audio.mp3', caption: 'Voice summary', requestedType: 'auto' },
    ]
  );

  // Code examples remain intact while real directives are cleanly stripped
  assert.match(cleanedText, /`\[tgsync:send-file \/tmp\/ignored-inline\.txt\]`/);
  assert.match(cleanedText, /\[tgsync:send-file \/tmp\/ignored-in-fence\.pdf\]/);
  assert.doesNotMatch(cleanedText, /my report\.pdf/);
  assert.doesNotMatch(cleanedText, /diagram\.png/);
  assert.doesNotMatch(cleanedText, /Walkthrough clip/);
  assert.doesNotMatch(cleanedText, /Voice summary/);
});

test('REQ-ACP-014 (#26): deliverOutboundFiles enforces maxFilesPerTurn and falls back from sendPhoto to sendDocument on invalid dimensions', async () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-deliver-'));
  const img1 = path.join(tmpWs, 'tall-screenshot.png');
  const txt2 = path.join(tmpWs, 'notes.txt');
  const txt3 = path.join(tmpWs, 'extra.txt');
  fs.writeFileSync(img1, 'png-bytes');
  fs.writeFileSync(txt2, 'hello world');
  fs.writeFileSync(txt3, 'skipped file');

  const calls = { sendPhoto: [], sendDocument: [], sendMessage: [] };
  const mockTg = {
    async sendChatAction() {
      return true;
    },
    async sendPhoto(args) {
      calls.sendPhoto.push(args);
      const err = new Error('Bad Request: PHOTO_INVALID_DIMENSIONS');
      err.statusCode = 400;
      throw err;
    },
    async sendDocument(args) {
      calls.sendDocument.push(args);
      return { message_id: 900 + calls.sendDocument.length };
    },
    async sendMessage(args) {
      calls.sendMessage.push(args);
      return { message_id: 999 };
    },
  };

  try {
    const res = await deliverOutboundFiles({
      directives: [
        { path: img1, caption: 'Tall <chart>', requestedType: 'auto' },
        { path: txt2, caption: 'Notes', requestedType: 'auto' },
        { path: txt3, caption: 'Third', requestedType: 'auto' },
      ],
      tgClient: mockTg,
      chatId: '-1001',
      messageThreadId: 12,
      workspaceCwd: tmpWs,
      workspaceLabel: 'demo',
      outboundConfig: { enabled: true, maxFilesPerTurn: 2 },
    });

    assert.equal(res.sent.length, 2);
    assert.equal(res.skippedCount, 1);
    assert.equal(calls.sendPhoto.length, 1);
    assert.equal(calls.sendDocument.length, 2);
    // Caption HTML-escaped safely
    assert.equal(calls.sendDocument[0].caption, 'Tall &lt;chart&gt;');
    assert.equal(res.sent[0].downgradedFromPhoto, true);
    assert.equal(res.sent[0].method, 'sendDocument');
    // Limit reached warning emitted
    assert.equal(calls.sendMessage.length, 1);
    assert.match(calls.sendMessage[0].html, /Outbound file limit reached/);
    assert.match(calls.sendMessage[0].html, /skipped 1 extra file/);

    // Direct sendValidatedOutboundFile smoke test
    const single = await sendValidatedOutboundFile({
      filePath: txt2,
      tgClient: mockTg,
      chatId: '-1001',
      workspaceCwd: tmpWs,
    });
    assert.equal(single.ok, true);
    assert.equal(single.method, 'sendDocument');
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('REQ-ACP-014 (#26): loadConfig parses TGSYNC_OUTBOUND_* overrides and CLI send-file fails closed on sensitive files', () => {
  const missingEnv = path.join(os.tmpdir(), 'tgsync-nonexistent-outbound.env');
  const missingLocal = path.join(os.tmpdir(), 'tgsync-nonexistent-outbound.json');
  const cfg = loadConfig({
    envFile: missingEnv,
    localConfigFile: missingLocal,
    env: {
      TGSYNC_OUTBOUND_ENABLED: 'false',
      TGSYNC_OUTBOUND_MAX_BYTES: '999999999', // Clamped to 50 MiB on default cloud API
      TGSYNC_OUTBOUND_MAX_FILES_PER_TURN: '8',
    },
  });
  assert.equal(cfg.outbound.enabled, false);
  assert.equal(cfg.outbound.maxBytes, TELEGRAM_MAX_UPLOAD_BYTES);
  assert.equal(cfg.outbound.maxBytes, DEFAULT_OUTBOUND_MAX_BYTES);
  assert.equal(cfg.outbound.maxFilesPerTurn, 8);

  const cfgDefault = loadConfig({ envFile: missingEnv, localConfigFile: missingLocal, env: {} });
  assert.equal(cfgDefault.outbound.enabled, true);
  assert.equal(cfgDefault.outbound.maxBytes, 52428800);
  assert.equal(cfgDefault.outbound.maxFilesPerTurn, 5);

  // CLI helper must fail closed when pointed at a sensitive file (.env)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-cli-out-'));
  const fakeEnv = path.join(tmpDir, '.env');
  fs.writeFileSync(fakeEnv, 'SECRET=abc\n');
  try {
    const cli = spawnSync(
      process.execPath,
      [
        path.resolve('bin/tgsync.mjs'),
        'send-file',
        fakeEnv,
        '--workspace',
        tmpDir,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          TELEGRAM_BOT_TOKEN: '123:fake-token',
          TELEGRAM_CHAT_ID: '-100999',
        },
      }
    );
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /Blocked outbound upload/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeMinimalPng({ colorType = 2, withTrns = false } = {}) {
  const makeChunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4, 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13, 0);
  ihdr.writeUInt32BE(1, 0); // width
  ihdr.writeUInt32BE(1, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  const chunks = [sig, makeChunk('IHDR', ihdr)];
  if (withTrns) {
    chunks.push(makeChunk('tRNS', Buffer.from([0x00])));
  }
  chunks.push(makeChunk('IDAT', Buffer.from([0x00])));
  chunks.push(makeChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function makeMinimalWebp({ chunkType = 'VP8X', alpha = false } = {}) {
  const header = Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'binary');
  if (chunkType === 'VP8X') {
    const body = Buffer.alloc(10, 0);
    body[0] = alpha ? 0x10 : 0x00;
    const len = Buffer.alloc(4);
    len.writeUInt32LE(body.length, 0);
    return Buffer.concat([header, Buffer.from('VP8X', 'ascii'), len, body]);
  }
  const body = Buffer.alloc(5, 0);
  body[0] = 0x2f; // VP8L signature byte
  body[4] = alpha ? 0x10 : 0x00;
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, Buffer.from('VP8L', 'ascii'), len, body]);
}

test('REQ-ACP-014 (v2.30.0): alpha-preserving outbound PNG/WebP detection routes transparent images to sendDocument', async () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsync-outbound-alpha-'));
  try {
    const rgbPng = path.join(tmpWs, 'opaque.png');
    const rgbaPng = path.join(tmpWs, 'rgba.png');
    const gaPng = path.join(tmpWs, 'gray-alpha.png');
    const palOpaquePng = path.join(tmpWs, 'pal-opaque.png');
    const palTrnsPng = path.join(tmpWs, 'pal-trns.png');
    const webpVp8xAlpha = path.join(tmpWs, 'alpha-vp8x.webp');
    const webpVp8xOpaque = path.join(tmpWs, 'opaque-vp8x.webp');
    const webpVp8lAlpha = path.join(tmpWs, 'alpha-vp8l.webp');
    const webpVp8lOpaque = path.join(tmpWs, 'opaque-vp8l.webp');

    fs.writeFileSync(rgbPng, makeMinimalPng({ colorType: 2 }));
    fs.writeFileSync(rgbaPng, makeMinimalPng({ colorType: 6 }));
    fs.writeFileSync(gaPng, makeMinimalPng({ colorType: 4 }));
    fs.writeFileSync(palOpaquePng, makeMinimalPng({ colorType: 3, withTrns: false }));
    fs.writeFileSync(palTrnsPng, makeMinimalPng({ colorType: 3, withTrns: true }));
    fs.writeFileSync(webpVp8xAlpha, makeMinimalWebp({ chunkType: 'VP8X', alpha: true }));
    fs.writeFileSync(webpVp8xOpaque, makeMinimalWebp({ chunkType: 'VP8X', alpha: false }));
    fs.writeFileSync(webpVp8lAlpha, makeMinimalWebp({ chunkType: 'VP8L', alpha: true }));
    fs.writeFileSync(webpVp8lOpaque, makeMinimalWebp({ chunkType: 'VP8L', alpha: false }));

    // Buffer & file inspectors
    assert.equal(pngBufferHasAlpha(makeMinimalPng({ colorType: 2 })), false);
    assert.equal(pngBufferHasAlpha(makeMinimalPng({ colorType: 6 })), true);
    assert.equal(pngBufferHasAlpha(makeMinimalPng({ colorType: 4 })), true);
    assert.equal(pngBufferHasAlpha(makeMinimalPng({ colorType: 3, withTrns: false })), false);
    assert.equal(pngBufferHasAlpha(makeMinimalPng({ colorType: 3, withTrns: true })), true);
    assert.equal(pngBufferHasAlpha(Buffer.from('not-a-png')), false);
    assert.equal(pngBufferHasAlpha(Buffer.alloc(10)), false);

    assert.equal(pngFileHasAlpha(rgbPng), false);
    assert.equal(pngFileHasAlpha(rgbaPng), true);
    assert.equal(pngFileHasAlpha(gaPng), true);
    assert.equal(pngFileHasAlpha(palOpaquePng), false);
    assert.equal(pngFileHasAlpha(palTrnsPng), true);

    assert.equal(webpBufferHasAlpha(makeMinimalWebp({ chunkType: 'VP8X', alpha: true })), true);
    assert.equal(webpBufferHasAlpha(makeMinimalWebp({ chunkType: 'VP8X', alpha: false })), false);
    assert.equal(webpBufferHasAlpha(makeMinimalWebp({ chunkType: 'VP8L', alpha: true })), true);
    assert.equal(webpBufferHasAlpha(makeMinimalWebp({ chunkType: 'VP8L', alpha: false })), false);
    assert.equal(webpFileHasAlpha(webpVp8xAlpha), true);
    assert.equal(webpFileHasAlpha(webpVp8xOpaque), false);
    assert.equal(webpFileHasAlpha(webpVp8lAlpha), true);
    assert.equal(webpFileHasAlpha(webpVp8lOpaque), false);

    assert.equal(imageHasAlphaChannel(rgbaPng), true);
    assert.equal(imageHasAlphaChannel(rgbPng), false);
    assert.equal(imageHasAlphaChannel(webpVp8xAlpha), true);

    // Method selection
    assert.equal(selectTelegramMediaMethod({ filePath: rgbPng, sizeBytes: 128 }).method, 'sendPhoto');
    assert.equal(selectTelegramMediaMethod({ filePath: rgbaPng, sizeBytes: 128 }).method, 'sendDocument');
    assert.equal(selectTelegramMediaMethod({ filePath: rgbaPng, sizeBytes: 128 }).preservedTransparency, true);
    assert.equal(selectTelegramMediaMethod({ filePath: palTrnsPng, sizeBytes: 128 }).method, 'sendDocument');
    assert.equal(selectTelegramMediaMethod({ filePath: webpVp8xAlpha, sizeBytes: 128 }).method, 'sendDocument');
    assert.equal(selectTelegramMediaMethod({ filePath: webpVp8xOpaque, sizeBytes: 128 }).method, 'sendPhoto');
    // Explicit requestedType='photo' stays sendPhoto under 10 MiB
    assert.equal(
      selectTelegramMediaMethod({ filePath: rgbaPng, sizeBytes: 128, requestedType: 'photo' }).method,
      'sendPhoto'
    );

    // End-to-end sendValidatedOutboundFile passes disableContentTypeDetection for sendDocument
    const sent = [];
    const mockTg = {
      async sendChatAction() {},
      async sendPhoto(args) {
        sent.push({ kind: 'photo', args });
        return { message_id: 1 };
      },
      async sendDocument(args) {
        sent.push({ kind: 'document', args });
        return { message_id: 2 };
      },
    };

    const rOpaque = await sendValidatedOutboundFile({
      filePath: rgbPng,
      tgClient: mockTg,
      chatId: '-1001',
      workspaceCwd: tmpWs,
    });
    assert.equal(rOpaque.method, 'sendPhoto');
    assert.equal(rOpaque.preservedTransparency, false);
    assert.equal(sent[0].args.disableContentTypeDetection, undefined);

    const rAlpha = await sendValidatedOutboundFile({
      filePath: rgbaPng,
      tgClient: mockTg,
      chatId: '-1001',
      workspaceCwd: tmpWs,
    });
    assert.equal(rAlpha.method, 'sendDocument');
    assert.equal(rAlpha.preservedTransparency, true);
    assert.equal(sent[1].args.disableContentTypeDetection, true);
    assert.equal(sent[1].args.mimeType, 'image/png');
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});
