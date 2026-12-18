import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  JEV_IMAGE_HEADER,
  JEV_IMAGE_TIMEOUT_MS,
  JEV_MAX_IMAGE_SIDE,
  JEV_MIN_IMAGE_SIDE,
  JEV_MODEL,
  JEV_URL,
  JEV_USAGE_CONSOLE_URL,
  JEV_VISUAL_QUESTIONS,
  askJevVisual,
  buildVisualJevRequest,
  downscalePngBuffer,
  encodeRawPng,
  evaluateVisualFrames,
  findTightPuaGlyphs,
  formatOutlierSummary,
  isImagesDisabledError,
  parseVisualJevResponse,
  preparePngForJev,
  rankAdvisoryOutliers,
  readPngMetadata,
  runDeterministicFrameChecks,
  scoreVisualOutlier,
  stripPngMetadataChunks,
  validatePngDimensions,
} from '../../scripts/lib/ux-gallery-jev-core.mjs';
import {
  buildSeededVisualCorpus,
  runSeededEvaluation,
  summarizeBeforeAfterEval,
  wilsonLowerBound,
} from '../../scripts/lib/ux-gallery-jev-eval.mjs';
import {
  loadGalleryFrames,
  loadStandalonePngFrames,
  parseJevArgs,
  readRegularBufferNoFollowDetailed,
  runJevCli,
} from '../../scripts/ux-gallery-jev.mjs';
import { SCREENS, buildVariants, parseGalleryArgs, runGallery } from '../../scripts/ux-gallery.mjs';

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-jev-845-')));
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
const tmp = (name) => path.join(ROOT, name);

const FAKE_API_KEY = 'stub-test-credential';

/** Build a solid-color valid 8-bit PNG of given dimensions and channel count. */
function makeSolidPng(width, height, rgba = [30, 40, 50, 255], channels = 4) {
  const pixels = new Uint8Array(width * height * channels);
  for (let i = 0; i < width * height; i++) {
    const off = i * channels;
    pixels[off] = rgba[0];
    pixels[off + 1] = rgba[1];
    pixels[off + 2] = rgba[2];
    if (channels === 4) pixels[off + 3] = rgba[3];
  }
  return encodeRawPng(width, height, pixels, channels);
}

/** Build a PNG using all 5 scanline filter types (None, Sub, Up, Average, Paeth) to verify decoder parity. */
function makeFilteredPng(width, height, channels = 4) {
  const rowBytes = width * channels;
  const pixels = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = (y * width + x) * channels;
      pixels[off] = (x * 7 + y * 3) & 0xff;
      pixels[off + 1] = (x * 5 + y * 11) & 0xff;
      pixels[off + 2] = (x * 13 + y * 2) & 0xff;
      if (channels === 4) pixels[off + 3] = 255;
    }
  }
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  const raw = Buffer.allocUnsafe((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const filter = y % 5;
    const outOff = y * (rowBytes + 1);
    const curOff = y * rowBytes;
    const prevOff = (y - 1) * rowBytes;
    raw[outOff] = filter;
    for (let i = 0; i < rowBytes; i++) {
      const cur = pixels[curOff + i];
      const left = i >= channels ? pixels[curOff + i - channels] : 0;
      const up = y > 0 ? pixels[prevOff + i] : 0;
      const upLeft = y > 0 && i >= channels ? pixels[prevOff + i - channels] : 0;
      let enc = cur;
      if (filter === 1) enc = (cur - left) & 0xff;
      else if (filter === 2) enc = (cur - up) & 0xff;
      else if (filter === 3) enc = (cur - ((left + up) >> 1)) & 0xff;
      else if (filter === 4) enc = (cur - paeth(left, up, upLeft)) & 0xff;
      raw[outOff + 1 + i] = enc;
    }
  }
  const base = makeSolidPng(width, height, [0, 0, 0, 255], channels);
  // Rebuild using IHDR + new IDAT + IEND.
  const ihdrEnd = 8 + 12 + 13;
  const ihdrPart = base.subarray(0, ihdrEnd);
  const iendPart = base.subarray(base.length - 12);
  const idatData = zlib.deflateSync(raw);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(idatData.length, 0);
  const body = Buffer.concat([Buffer.from('IDAT', 'latin1'), idatData]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([ihdrPart, len, body, crcBuf, iendPart]);
}

function makeJevOkBody({ clip = 0.04, contrast = 0.05, quality = 2.88, inputTokens = 820, outputTokens = 28 } = {}) {
  return {
    model: JEV_MODEL,
    answers: {
      text_clipped_or_overlapping: { type: 'noul', noul: clip },
      low_contrast_unreadable: { type: 'noul', noul: contrast },
      visual_quality: {
        type: 'score',
        score: quality,
        confidence: 0.88,
        probabilities: { '0': 0.0, '1': 0.02, '2': 0.1, '3': 0.88 },
      },
    },
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
}

function stubResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

test('PNG dimension guard passes valid 280-1568 PNGs, downscales 2x Retina PNGs, and rejects out-of-bounds/invalid PNGs', () => {
  assert.equal(JEV_MIN_IMAGE_SIDE, 280);
  assert.equal(JEV_MAX_IMAGE_SIDE, 1568);
  assert.equal(JEV_IMAGE_TIMEOUT_MS, 15_000);

  // Valid 1x TUI size (within 280..1568) passes through unchanged.
  const validPng = makeSolidPng(948, 600, [17, 20, 28, 255]);
  const ok = preparePngForJev(validPng);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.resized, false);
    assert.equal(ok.width, 948);
    assert.equal(ok.height, 600);
  }

  // Oversized 2x Retina PNG (2160x1130) downscales cleanly to <=1568px max edge.
  const retinaPng = makeSolidPng(2160, 1130, [239, 241, 245, 255], 4);
  const resized = preparePngForJev(retinaPng);
  assert.equal(resized.ok, true);
  if (resized.ok) {
    assert.equal(resized.resized, true);
    assert.equal(resized.originalWidth, 2160);
    assert.equal(resized.originalHeight, 1130);
    assert.equal(resized.width, 1568);
    assert.ok(resized.height >= 280 && resized.height <= 1568);
    const meta = readPngMetadata(resized.buffer);
    assert.equal(meta?.width, resized.width);
    assert.equal(meta?.height, resized.height);
  }

  // Downscaler handles all 5 PNG scanline filters (None/Sub/Up/Average/Paeth) and RGB (3-channel).
  const filteredRgb = makeFilteredPng(1800, 900, 3);
  const scaledFiltered = downscalePngBuffer(filteredRgb, JEV_MAX_IMAGE_SIDE);
  assert.equal(scaledFiltered.width, 1568);
  assert.equal(scaledFiltered.height, 784);
  assert.equal(readPngMetadata(scaledFiltered.buffer)?.colorType, 2);

  // Below minimum side (200x400) fails cleanly with dimension_error.
  const tooSmall = preparePngForJev(makeSolidPng(200, 400));
  assert.equal(tooSmall.ok, false);
  if (!tooSmall.ok) assert.equal(tooSmall.reason, 'dimension_error');

  // Extreme aspect ratio (2000x300 -> 1568x235 < 280) fails cleanly with resize_error.
  const tooSkinny = preparePngForJev(makeSolidPng(2000, 300));
  assert.equal(tooSkinny.ok, false);
  if (!tooSkinny.ok) assert.equal(tooSkinny.reason, 'resize_error');

  // allowResize: false rejects oversized PNG cleanly.
  const noResize = preparePngForJev(retinaPng, { allowResize: false });
  assert.equal(noResize.ok, false);
  if (!noResize.ok) assert.equal(noResize.reason, 'dimension_error');

  // Non-PNG / corrupt buffers fail cleanly.
  assert.equal(preparePngForJev(Buffer.from('not-a-png')).ok, false);
  assert.equal(preparePngForJev(Buffer.alloc(0)).ok, false);

  // Animated PNG (contains acTL chunk) is rejected per Jev limits.
  const basePng = makeSolidPng(400, 400);
  const actlChunk = Buffer.from([0, 0, 0, 8, 0x61, 0x63, 0x54, 0x4c, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0]);
  const apng = Buffer.concat([basePng.subarray(0, 33), actlChunk, basePng.subarray(33)]);
  const apngRes = preparePngForJev(apng);
  assert.equal(apngRes.ok, false);
  if (!apngRes.ok) assert.match(apngRes.error, /Animated PNG/i);

  assert.equal(validatePngDimensions(280, 280).ok, true);
  assert.equal(validatePngDimensions(1568, 1568).ok, true);
  assert.equal(validatePngDimensions(279, 280).ok, false);
  assert.equal(validatePngDimensions(1569, 280).ok, false);
});

test('question definitions include dimmed modal backdrop exclusion and valid request structure', () => {
  assert.equal(JEV_VISUAL_QUESTIONS.text_clipped_or_overlapping.type, 'noul');
  assert.equal(JEV_VISUAL_QUESTIONS.low_contrast_unreadable.type, 'noul');
  assert.equal(JEV_VISUAL_QUESTIONS.visual_quality.type, 'score');
  assert.match(JEV_VISUAL_QUESTIONS.low_contrast_unreadable.instructions, /dimmed/i);
  assert.match(JEV_VISUAL_QUESTIONS.low_contrast_unreadable.criteria.false, /dimmed.*modal/i);

  const png = makeSolidPng(320, 320);
  const req = buildVisualJevRequest(png, {
    theme: 'catppuccin-latte',
    themeMode: 'light',
    viewport: '110x32',
    screen: 'help',
    hasModal: true,
    assetRef: 'fixed-ref-1',
  });
  assert.equal(req.model, JEV_MODEL);
  assert.equal(req.state.screenshot, 'fixed-ref-1');
  assert.equal(req.state.context.has_modal_overlay, true);
  assert.equal(req.assets['fixed-ref-1'].type, 'image');
  assert.equal(req.assets['fixed-ref-1'].format, 'png');
  assert.equal(req.assets['fixed-ref-1'].data_base64, png.toString('base64'));
});

test('#1338 a pre-aborted visual request skips fetch', async (t) => {
  const fetchImpl = t.mock.fn();
  const result = await askJevVisual({}, { apiKey: FAKE_API_KEY, signal: AbortSignal.abort(), fetchImpl });
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'aborted');
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test('#1305 a visual request keeps its deadline referenced and clears it on caller abort', async (t) => {
  const controller = new AbortController();
  const timers = t.mock.method(globalThis, 'setTimeout');
  const clears = t.mock.method(globalThis, 'clearTimeout');
  const reason = new Error('cancelled');
  let deadline, referenced, requestSignal, parentListeners;
  const result = await askJevVisual({}, {
    apiKey: FAKE_API_KEY,
    signal: controller.signal,
    fetchImpl: async (_url, { signal }) => {
      deadline = timers.mock.calls.at(-1).result;
      referenced = deadline.hasRef();
      requestSignal = signal;
      parentListeners = getEventListeners(controller.signal, 'abort').length;
      controller.abort(reason);
      throw signal.reason;
    },
  });
  assert.equal(parentListeners, 0);
  assert.equal(requestSignal.reason, reason);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(referenced, true);
  assert.equal(result.reason, 'aborted');
  assert.ok(clears.mock.calls.some(({ arguments: [timer] }) => timer === deadline));
});

test('askJevVisual sends required header/model and handles valid scores, timeouts, non-200, disabled-image, and malformed JSON fail-open', async () => {
  const req = buildVisualJevRequest(makeSolidPng(320, 320), { assetRef: 'shot-1' });

  // 1. Valid response + header/method assertions
  let capturedUrl = null;
  let capturedInit = null;
  const okRes = await askJevVisual(req, {
    apiKey: FAKE_API_KEY,
    timeoutMs: 5000,
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return stubResponse(200, makeJevOkBody({ clip: 0.84, contrast: 0.12, quality: 1.05 }));
    },
  });
  assert.equal(capturedUrl, JEV_URL);
  assert.equal(capturedInit.method, 'POST');
  assert.equal(capturedInit.redirect, 'error');
  assert.equal(capturedInit.headers[JEV_IMAGE_HEADER], 'true');
  assert.equal(capturedInit.headers.Authorization, `Bearer ${FAKE_API_KEY}`);
  assert.equal(okRes.status, 'ok');
  if (okRes.status === 'ok') {
    assert.equal(okRes.answer.textClippedOrOverlapping, 0.84);
    assert.equal(okRes.answer.lowContrastUnreadable, 0.12);
    assert.equal(okRes.answer.visualQuality.score, 1.05);
    const scored = scoreVisualOutlier(okRes.answer);
    assert.equal(scored.flagged, true);
    assert.equal(scored.severity, 'high');
    assert.ok(scored.outlierScore > 0.5);
  }

  // 2. Missing API key -> skipped without calling fetch
  let fetchCalled = false;
  const noKey = await askJevVisual(req, {
    apiKey: '',
    fetchImpl: async () => {
      fetchCalled = true;
      return stubResponse(200, makeJevOkBody());
    },
  });
  assert.equal(fetchCalled, false);
  assert.equal(noKey.status, 'skipped');
  assert.equal(noKey.reason, 'missing_api_key');

  // 3. Timeout -> fail-open error without throwing
  const parent = new AbortController();
  const timedOut = await askJevVisual(req, {
    signal: parent.signal,
    apiKey: FAKE_API_KEY,
    timeoutMs: 15,
    fetchImpl: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      }),
  });
  assert.equal(parent.signal.aborted, false);
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0);
  assert.equal(timedOut.status, 'error');
  assert.equal(timedOut.reason, 'timeout');
  assert.match(timedOut.warning, /timed out/i);

  // 4. Disabled-image HTTP error -> fail-open warning with console.typesafe.ai/usage hint
  assert.equal(isImagesDisabledError(403, 'Image API usage is disabled for this key'), true);
  assert.equal(isImagesDisabledError(400, 'TypeSafe-Danger-Zone-Images header required'), true);
  assert.equal(isImagesDisabledError(500, 'Internal error'), false);
  const disabledRes = await askJevVisual(req, {
    apiKey: FAKE_API_KEY,
    fetchImpl: async () => stubResponse(403, JSON.stringify({ error: 'Images are not enabled for this account' })),
  });
  assert.equal(disabledRes.status, 'error');
  if (disabledRes.status !== 'ok') {
    assert.equal(disabledRes.reason, 'images_disabled');
    assert.ok(disabledRes.hint?.includes(JEV_USAGE_CONSOLE_URL));
    assert.ok(disabledRes.warning.includes(JEV_USAGE_CONSOLE_URL));
    assert.ok(!disabledRes.warning.includes(FAKE_API_KEY));
  }

  // 5. Generic non-200 HTTP error (with key echoed in error body -> scrubbed!)
  const http503 = await askJevVisual(req, {
    apiKey: FAKE_API_KEY,
    fetchImpl: async () => stubResponse(503, `Backend busy for token ${FAKE_API_KEY}`),
  });
  assert.equal(http503.status, 'error');
  if (http503.status !== 'ok') {
    assert.equal(http503.reason, 'http_503');
    assert.ok(!http503.warning.includes(FAKE_API_KEY));
  }

  // 6. Malformed JSON -> fail-open error
  const badJson = await askJevVisual(req, {
    apiKey: FAKE_API_KEY,
    fetchImpl: async () => stubResponse(200, '{not valid json'),
  });
  assert.equal(badJson.status, 'error');
  if (badJson.status !== 'ok') assert.equal(badJson.reason, 'malformed_json');

  // 7. Invalid response schema (out-of-range noul / score) -> fail-open error
  assert.equal(parseVisualJevResponse({ answers: {} }), null);
  assert.equal(parseVisualJevResponse(makeJevOkBody({ clip: 1.5 })), null);
  assert.equal(parseVisualJevResponse(makeJevOkBody({ quality: 9 })), null);
  const badSchema = await askJevVisual(req, {
    apiKey: FAKE_API_KEY,
    fetchImpl: async () => stubResponse(200, { answers: { text_clipped_or_overlapping: { type: 'noul', noul: -0.2 } } }),
  });
  assert.equal(badSchema.status, 'error');
  if (badSchema.status !== 'ok') assert.equal(badSchema.reason, 'invalid_response');
});

test('evaluateVisualFrames runs deterministic geometry + findTightPuaGlyphs first, ranks advisory outliers, and short-circuits disabled-image batches', async () => {
  const validPng = makeSolidPng(640, 400);
  const tinyPng = makeSolidPng(120, 120);

  // Verify deterministic-first helper catches tight PUA glyphs and geometry overflow
  const detPua = runDeterministicFrameChecks({ plainText: '│\uf013Claude│\n' });
  assert.equal(detPua.ok, false);
  assert.equal(detPua.tightPuaGlyphs, 1);
  assert.deepEqual(findTightPuaGlyphs('│\uf013Claude│'), [{ row: 1, col: 2, codepoint: 'U+F013' }]);

  const frames = [
    {
      id: 'clean-dimmed-modal',
      pngBuffer: validPng,
      plainText: '╭──────────╮\n│ Clean UI │\n╰──────────╯',
      viewport: '110x32',
      theme: 'copper-slate',
      themeMode: 'dark',
      screen: 'help',
      hasModal: true,
    },
    {
      id: 'light-contrast-defect',
      pngBuffer: validPng,
      plainText: '╭──────────╮\n│ Light UI │\n╰──────────╯',
      viewport: '110x32',
      theme: 'catppuccin-latte',
      themeMode: 'light',
      screen: 'installed',
      hasModal: false,
    },
    {
      id: 'pua-collision-defect',
      pngBuffer: validPng,
      plainText: '╭──────────╮\n│\uf013Broken  │\n╰──────────╯',
      viewport: '110x32',
      theme: 'copper-slate',
      themeMode: 'dark',
      screen: 'installed',
      hasModal: false,
    },
    {
      id: 'tiny-invalid-png',
      pngBuffer: tinyPng,
      plainText: '╭──────────╮\n│ Tiny     │\n╰──────────╯',
      viewport: '60x18',
    },
  ];

  const report = await evaluateVisualFrames(frames, {
    apiKey: FAKE_API_KEY,
    concurrency: 1,
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(String(init.body));
      if (payload.state.context.theme_mode === 'light') {
        return stubResponse(200, makeJevOkBody({ clip: 0.05, contrast: 0.92, quality: 0.8 }));
      }
      if (payload.state.context.has_modal_overlay) {
        return stubResponse(200, makeJevOkBody({ clip: 0.04, contrast: 0.06, quality: 2.9 }));
      }
      return stubResponse(200, makeJevOkBody({ clip: 0.78, contrast: 0.08, quality: 1.1 }));
    },
  });

  assert.equal(report.mode, 'advisory');
  assert.equal(report.blocking, false);
  assert.equal(report.summary.totalFrames, 4);
  assert.equal(report.summary.evaluatedFrames, 3);
  assert.equal(report.summary.skippedFrames, 1);
  assert.equal(report.summary.deterministicFlagged, 1); // pua-collision-defect
  assert.equal(report.summary.jevFlagged, 2); // light-contrast-defect + pua-collision-defect
  assert.equal(report.summary.jevOnlyCatches, 1); // light-contrast-defect (deterministic ok, Jev caught!)
  assert.equal(report.frames[0].id, 'light-contrast-defect'); // highest outlierScore ranked #1
  assert.equal(report.frames[0].jevOnlyCatch, true);
  assert.equal(report.frames[1].id, 'pua-collision-defect');
  assert.equal(report.frames[1].deterministicFlagged, true);
  const md = formatOutlierSummary(report);
  assert.match(md, /Advisory Visual Outlier Check/);
  assert.match(md, /jev-only outlier/);

  // Short-circuit batch when images are disabled on account/key
  let calls = 0;
  const disabledBatch = await evaluateVisualFrames(frames.slice(0, 3), {
    apiKey: FAKE_API_KEY,
    concurrency: 1,
    fetchImpl: async () => {
      calls++;
      return stubResponse(403, JSON.stringify({ error: 'Images are disabled for this key' }));
    },
  });
  assert.equal(calls, 1);
  assert.equal(disabledBatch.summary.errorFrames, 1);
  assert.equal(disabledBatch.summary.skippedFrames, 2);
  assert.ok(disabledBatch.warnings.some((w) => w.includes(JEV_USAGE_CONSOLE_URL)));

  // Ranking tie-breaker stability check
  const ranked = rankAdvisoryOutliers([
    { id: 'b', deterministic: { issueCount: 0 }, jev: { outlierScore: 0.2 } },
    { id: 'a', deterministic: { issueCount: 0 }, jev: { outlierScore: 0.2 } },
  ]);
  assert.deepEqual(
    ranked.map((r) => r.id),
    ['a', 'b']
  );
});

test('ux-gallery-jev CLI fails open (exit 0) on missing key/errors, writes atomic 0600 JSON, and returns exit 2 on bad usage', async () => {
  assert.equal(parseJevArgs(['--help']).help, true);
  assert.throws(() => parseJevArgs([]), { exitCode: 2 });
  assert.throws(() => parseJevArgs(['--gallery', 'a', '--png', 'b']), { exitCode: 2 });
  assert.throws(() => parseJevArgs(['--png', 'x.png', '--timeout-ms', '-5']), { exitCode: 2 });

  const pngFile = tmp('sample.png');
  fs.writeFileSync(pngFile, makeSolidPng(400, 320), { mode: 0o600 });
  const reportFile = tmp('report.json');

  // Missing API key -> exit 0 + warning + 0600 JSON written
  let outText = '';
  let errText = '';
  const codeNoKey = await runJevCli(['--png', pngFile, '--out', reportFile, '--json'], {
    env: {},
    stdout: (s) => {
      outText += s;
    },
    stderr: (s) => {
      errText += s;
    },
  });
  assert.equal(codeNoKey, 0);
  assert.match(errText, /TYPESAFE_API_KEY/);
  const parsed = JSON.parse(outText);
  assert.equal(parsed.summary.missingApiKey, true);
  assert.ok(fs.existsSync(reportFile));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(reportFile).mode & 0o777, 0o600);
  }

  // Stubbed valid Jev response -> exit 0 + ranked outlier output
  let okOut = '';
  const codeOk = await runJevCli(['--png', pngFile], {
    env: { TYPESAFE_API_KEY: FAKE_API_KEY },
    fetchImpl: async () => stubResponse(200, makeJevOkBody({ clip: 0.1, contrast: 0.1, quality: 2.9 })),
    stdout: (s) => {
      okOut += s;
    },
    stderr: () => {},
  });
  assert.equal(codeOk, 0);
  assert.match(okOut, /Advisory Visual Outlier Check/);

  // Bad usage -> exit 2
  const badCode = await runJevCli(['--unknown'], { stdout: () => {}, stderr: () => {} });
  assert.equal(badCode, 2);
});

test('ux-gallery --jev renders at 1x scale, runs advisory Jev check, and never fails gallery exit on Jev errors', async () => {
  const opts = parseGalleryArgs(['--out', 'dir', '--jev', '--screens', 'installed', '--icons', 'ascii', '--no-no-color']);
  assert.equal(opts.jev, true);

  const renderScales = [];
  const warnings = [];
  const manifest = await runGallery({
    outDir: tmp('gallery-jev'),
    variants: buildVariants({ themes: ['catppuccin-latte'], icons: ['ascii'], noColor: false }),
    viewports: ['60x18'],
    screens: SCREENS.filter((s) => s.id === 'installed'),
    png: true,
    jev: true,
    jevApiKey: FAKE_API_KEY,
    jevFetchImpl: async () => stubResponse(200, makeJevOkBody({ clip: 0.85, contrast: 0.1, quality: 1.0 })),
    startSession: async () => ({
      call: async (method) =>
        method === 'screen' ? { cols: 60, rows: 18, text: '╭──────────╮\n│ Installed│\n╰──────────╯' } : { loading: false, busy: false, activeModal: null },
      stop: async () => {},
    }),
    renderPng: async (_ansi, file, renderOpts) => {
      renderScales.push(renderOpts.scale);
      fs.writeFileSync(file, makeSolidPng(528, 348), { mode: 0o600 });
    },
    identityTokens: [],
    nerdFont: false,
    log: (msg) => warnings.push(msg),
  });

  assert.deepEqual(renderScales, [1]);
  assert.deepEqual(manifest.failures, []);
  assert.equal(manifest.jevOutliers?.summary.evaluatedFrames, 1);
  assert.equal(manifest.jevOutliers?.summary.jevFlagged, 1);
  assert.equal(manifest.frames[0].jev?.flagged, true);
  const jevFile = path.join(tmp('gallery-jev'), 'jev-outliers.json');
  assert.ok(fs.existsSync(jevFile));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(jevFile).mode & 0o777, 0o600);
  }
  const html = fs.readFileSync(path.join(tmp('gallery-jev'), 'index.html'), 'utf8');
  assert.match(html, /Jev advisory outlier/);

  // Fail-open when --jev is combined with --no-png
  const noPngLogs = [];
  const noPngManifest = await runGallery({
    outDir: tmp('gallery-jev-nopng'),
    variants: buildVariants({ themes: ['copper-slate'], icons: ['ascii'], noColor: false }),
    viewports: ['60x18'],
    screens: SCREENS.filter((s) => s.id === 'installed'),
    png: false,
    jev: true,
    jevApiKey: FAKE_API_KEY,
    startSession: async () => ({
      call: async (method) =>
        method === 'screen' ? { cols: 60, rows: 18, text: 'Installed' } : { loading: false, busy: false, activeModal: null },
      stop: async () => {},
    }),
    identityTokens: [],
    nerdFont: false,
    log: (msg) => noPngLogs.push(msg),
  });
  assert.equal(noPngManifest.jevOutliers?.summary.evaluatedFrames, 0);
  assert.ok(noPngLogs.some((m) => m.includes('--no-png')));
});

test('seeded evaluation corpus covers all 4 defect families + clean/dimmed controls and computes BEFORE/AFTER metrics', async () => {
  const corpus = buildSeededVisualCorpus();
  const families = new Set(corpus.map((c) => c.defectFamily));
  for (const required of [
    'clean',
    'clean-dimmed-modal',
    'clipped-label',
    'broken-light-contrast',
    'overlapping-modal',
    'nerd-font-collision',
  ]) {
    assert.ok(families.has(required), `missing seeded family: ${required}`);
  }

  assert.ok(wilsonLowerBound(4, 4) > 0.4 && wilsonLowerBound(4, 4) < 0.6);
  assert.ok(wilsonLowerBound(45, 45) >= 0.9);

  // Run seeded evaluation with stubbed PNG renderer + stubbed Jev responses
  const evalOut = tmp('seeded-eval');
  const res = await runSeededEvaluation({
    outDir: evalOut,
    apiKey: FAKE_API_KEY,
    renderPng: async (_ansi, file) => {
      fs.writeFileSync(file, makeSolidPng(948, 600), { mode: 0o600 });
    },
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(String(init.body));
      const { theme_mode: themeMode, has_modal_overlay: hasModal, screen } = payload.state.context;
      // Simulate Jev catching light-theme contrast defects (missed by deterministic checks)
      // while not flagging clean dimmed-modal backdrops.
      if (themeMode === 'light' && screen === 'settings' && hasModal) {
        return stubResponse(200, makeJevOkBody({ clip: 0.05, contrast: 0.91, quality: 0.8 }));
      }
      return stubResponse(200, makeJevOkBody({ clip: 0.05, contrast: 0.08, quality: 2.9 }));
    },
  });

  const c = res.comparison;
  assert.equal(c.sampleCount, corpus.length);
  // Deterministic BEFORE misses broken-light-contrast (plain-text geometry is clean)
  assert.ok(c.beforeDeterministic.fn >= 2, 'deterministic baseline should miss light-contrast defects');
  // AFTER combined adds Jev-only catches on light-contrast defects
  assert.ok(c.jevOnlyCatches.includes('broken-light-contrast-modal-110x32'));
  assert.equal(c.dimmedBackdropFalsePositives.length, 0);
  // 11 seeded frames < 30 required blind-labeled sample bar -> adoptionReady stays false
  assert.equal(c.nightlyAdoptionGate.adoptionReady, false);
  assert.ok(fs.existsSync(path.join(evalOut, 'seeded-eval.json')));

  const recheck = summarizeBeforeAfterEval(res.report, corpus);
  assert.equal(recheck.sampleCount, corpus.length);
});

test('review hardening: linked gallery dirs rejected, AbortSignal stops uploads, lazy loads, body timeout, jevOnlyCatch guard, sanitized summary, custom thresholds', async () => {
  const validPng = makeSolidPng(400, 320);

  // 1. Custom thresholds recorded in report + jevOnlyCatch requires deterministic.checked
  const customThresholds = { clipNoul: 0.5, contrastNoul: 0.5 };
  let lazyLoads = 0;
  const noKeyReport = await evaluateVisualFrames(
    [
      {
        id: 'standalone-no-det',
        loadPngBuffer: () => {
          lazyLoads++;
          return validPng;
        },
      },
    ],
    { apiKey: '', thresholds: customThresholds }
  );
  assert.equal(lazyLoads, 0, 'lazy PNG loader must not read disk when API key is missing');
  assert.equal(noKeyReport.thresholds.clipNoul, 0.5);

  const uncheckedDetReport = await evaluateVisualFrames(
    [
      {
        id: 'frame\x1b[2J|evil`id',
        loadPngBuffer: () => {
          lazyLoads++;
          return validPng;
        },
      },
    ],
    {
      apiKey: FAKE_API_KEY,
      thresholds: customThresholds,
      fetchImpl: async () => stubResponse(200, makeJevOkBody({ clip: 0.6, contrast: 0.1, quality: 1.5 })),
    }
  );
  assert.equal(lazyLoads, 1);
  assert.equal(uncheckedDetReport.thresholds.clipNoul, 0.5);
  assert.equal(uncheckedDetReport.frames[0].jevFlagged, true);
  assert.equal(uncheckedDetReport.frames[0].deterministic.checked, false);
  assert.equal(uncheckedDetReport.frames[0].jevOnlyCatch, false, 'unchecked deterministic baseline must not count as jevOnlyCatch');
  const safeMd = formatOutlierSummary(uncheckedDetReport);
  assert.ok(!safeMd.includes('\x1b['), 'ANSI escape sequences must be stripped from printed summary');

  // 2. Stalled HTTP 200 response body reports timeout, not response_too_large
  const bodyTimeoutRes = await askJevVisual(buildVisualJevRequest(validPng, { assetRef: 'ref-body-timeout' }), {
    apiKey: FAKE_API_KEY,
    timeoutMs: 25,
    fetchImpl: async (_url, init) => ({
      status: 200,
      ok: true,
      body: {
        async *[Symbol.asyncIterator]() {
          await new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const err = new Error('body stalled');
              err.name = 'TimeoutError';
              reject(err);
            });
          });
          yield Buffer.from('');
        },
      },
    }),
  });
  assert.equal(bodyTimeoutRes.status, 'error');
  if (bodyTimeoutRes.status !== 'ok') assert.equal(bodyTimeoutRes.reason, 'timeout');

  // 3. Caller AbortSignal stops queued uploads immediately
  const abort = new AbortController();
  let uploadCount = 0;
  const abortedReport = await evaluateVisualFrames(
    [
      { id: 'f1', pngBuffer: validPng, plainText: 'ok' },
      { id: 'f2', pngBuffer: validPng, plainText: 'ok' },
      { id: 'f3', pngBuffer: validPng, plainText: 'ok' },
    ],
    {
      apiKey: FAKE_API_KEY,
      concurrency: 1,
      signal: abort.signal,
      fetchImpl: async () => {
        uploadCount++;
        abort.abort();
        return stubResponse(200, makeJevOkBody());
      },
    }
  );
  assert.equal(uploadCount, 1);
  assert.equal(abortedReport.summary.evaluatedFrames, 1);
  assert.equal(abortedReport.summary.skippedFrames, 2);

  // 4. Symlinked gallery frames directory is rejected before reading/uploading PNGs
  if (process.platform !== 'win32') {
    const outsideDir = tmp('outside-secret-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.png'), validPng);
    const badGallery = tmp('symlinked-gallery');
    fs.mkdirSync(badGallery, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(badGallery, 'frames'));
    fs.writeFileSync(
      path.join(badGallery, 'manifest.json'),
      JSON.stringify({ frames: [{ id: 'x', files: { png: 'frames/secret.png' } }] })
    );
    let uploaded = false;
    let errLog = '';
    const exitCode = await runJevCli(['--gallery', badGallery], {
      env: { TYPESAFE_API_KEY: FAKE_API_KEY },
      fetchImpl: async () => {
        uploaded = true;
        return stubResponse(200, makeJevOkBody());
      },
      stdout: () => {},
      stderr: (s) => {
        errLog += s;
      },
    });
    assert.equal(exitCode, 0);
    assert.equal(uploaded, false, 'symlinked gallery frames directory must never upload outside PNGs');
    assert.match(errLog, /symlinked/i);

    // 5. Symlinked PNG file inside real frames/ directory is also rejected
    const goodGallery = tmp('symlinked-png-gallery');
    fs.mkdirSync(path.join(goodGallery, 'frames'), { recursive: true });
    fs.symlinkSync(path.join(outsideDir, 'secret.png'), path.join(goodGallery, 'frames', 'linked.png'));
    fs.writeFileSync(
      path.join(goodGallery, 'manifest.json'),
      JSON.stringify({ frames: [{ id: 'linked-frame', files: { png: 'frames/linked.png' } }] })
    );
    let linkedUploaded = false;
    await runJevCli(['--gallery', goodGallery], {
      env: { TYPESAFE_API_KEY: FAKE_API_KEY },
      fetchImpl: async () => {
        linkedUploaded = true;
        return stubResponse(200, makeJevOkBody());
      },
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(linkedUploaded, false, 'symlinked PNG inside frames/ must never be uploaded');
  }

  // 6. Malformed geometry sidecar (boxes: [null]) falls back cleanly without crashing the batch
  const malformedGeomReport = await evaluateVisualFrames(
    [
      { id: 'bad-geom', pngBuffer: validPng, plainText: 'ok', geometry: { boxes: [null], ok: true } },
      { id: 'good-frame', pngBuffer: validPng, plainText: 'ok' },
    ],
    {
      apiKey: FAKE_API_KEY,
      fetchImpl: async () => stubResponse(200, makeJevOkBody()),
    }
  );
  assert.equal(malformedGeomReport.summary.evaluatedFrames, 2);

  // 7. HTTP error body echoing API key across the 240-char truncation boundary is redacted BEFORE slicing
  const prefixLength = 5;
  const padding = 'x'.repeat(240 - prefixLength);
  const boundaryErrorBody = padding + FAKE_API_KEY + ' tail';
  const boundaryErrRes = await askJevVisual(buildVisualJevRequest(validPng, { assetRef: 'ref-boundary' }), {
    apiKey: FAKE_API_KEY,
    fetchImpl: async () => stubResponse(500, boundaryErrorBody),
  });
  assert.equal(boundaryErrRes.status, 'error');
  if (boundaryErrRes.status !== 'ok') {
    assert.ok(boundaryErrRes.warning.includes(padding), 'warning must include the error body up to the key');
    assert.ok(!boundaryErrRes.warning.includes(FAKE_API_KEY.slice(0, prefixLength)), 'must not leak API key prefix across 240-char slice');
  }

  // 8. Standalone unchecked PNG displays `not checked` in summary table
  assert.match(safeMd, /\|\s*not checked\s*\|/);

  // 9. Missing Jev predictions in seeded eval do NOT inflate jevOnly precision or true negatives
  const corpus = buildSeededVisualCorpus();
  const emptyEvalReport = await evaluateVisualFrames(
    corpus.map((c) => ({ id: c.id, pngBuffer: validPng, plainText: 'ok' })),
    { apiKey: '' }
  );
  const emptySummary = summarizeBeforeAfterEval(emptyEvalReport, corpus);
  assert.equal(emptySummary.jevEvaluatedCount, 0);
  assert.equal(emptySummary.jevCoverage, 0);
  assert.equal(emptySummary.jevOnly.evaluatedCount, 0);
  assert.equal(emptySummary.jevOnly.tn, 0);
  assert.equal(emptySummary.jevOnly.precision, null);
  assert.equal(emptySummary.nightlyAdoptionGate.completeJevEvaluation, false);
  assert.equal(emptySummary.nightlyAdoptionGate.adoptionReady, false);

  // 10. Non-modal state screens (`installed-empty`) set hasModal: false in runGallery
  const emptySurfaceManifest = await runGallery({
    outDir: tmp('gallery-empty-modal-check'),
    variants: buildVariants({ themes: ['copper-slate'], icons: ['ascii'], noColor: false }),
    viewports: ['60x18'],
    screens: SCREENS.filter((s) => s.id === 'installed-empty' || s.id === 'help'),
    png: false,
    startSession: async () => ({
      call: async (method) =>
        method === 'screen' ? { cols: 60, rows: 18, text: 'ok' } : { loading: false, busy: false, activeModal: 'help' },
      stop: async () => {},
    }),
    identityTokens: [],
    nerdFont: false,
  });
  const emptyFrame = emptySurfaceManifest.frames.find((f) => f.screen === 'installed-empty');
  const helpFrame = emptySurfaceManifest.frames.find((f) => f.screen === 'help');
  assert.equal(emptyFrame?.hasModal, false);
  assert.equal(helpFrame?.hasModal, true);

  // 11. Frames with redaction-leak violations are NEVER loaded or uploaded to TypeSafe
  let leakedPngLoaded = false;
  let leakedUploaded = false;
  const leakReport = await evaluateVisualFrames(
    [
      {
        id: 'leaked-frame',
        loadPngBuffer: () => {
          leakedPngLoaded = true;
          return validPng;
        },
        plainText: 'ok',
        invariantViolations: [{ ruleId: 'redaction-leak', message: 'secret found' }],
      },
      {
        id: 'clean-frame',
        pngBuffer: validPng,
        plainText: 'ok',
      },
    ],
    {
      apiKey: FAKE_API_KEY,
      fetchImpl: async () => {
        leakedUploaded = true;
        return stubResponse(200, makeJevOkBody());
      },
    }
  );
  assert.equal(leakedPngLoaded, false, 'redaction-leak frame PNG must not be loaded');
  assert.equal(leakedUploaded, true, 'non-leaked sibling frame must still evaluate');
  const leakedRec = leakReport.frames.find((f) => f.id === 'leaked-frame');
  assert.equal(leakedRec?.jev?.status, 'skipped');
  assert.equal(leakedRec?.jev?.reason, 'redaction_leak');

  // 12. Empty {} geometry sidecar falls back to plainText analysis instead of reporting geometry_not_ok
  const fallbackDet = runDeterministicFrameChecks({ plainText: '╭────╮\n│ ok │\n╰────╯', geometry: {} });
  assert.equal(fallbackDet.ok, true);
  assert.equal(fallbackDet.checked, true);
  const noTextEmptyGeom = runDeterministicFrameChecks({ geometry: {} });
  assert.equal(noTextEmptyGeom.checked, false);

  // 13. Legacy gallery manifest resolves modal metadata from UX_SURFACES, verifies sha256, and drops raw text/geometry
  const legacyDir = tmp('legacy-gallery');
  fs.mkdirSync(path.join(legacyDir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'frames', 'a.png'), validPng);
  fs.writeFileSync(path.join(legacyDir, 'frames', 'a.txt'), 'ok\n');
  fs.writeFileSync(
    path.join(legacyDir, 'manifest.json'),
    JSON.stringify({
      frames: [
        { id: 'ps', screen: 'path-shadow', kind: 'warning-state', files: { png: 'frames/a.png', text: 'frames/a.txt' }, sha256: { png: '0'.repeat(64) } },
        { id: 'ei', screen: 'error-inbox', kind: 'error-state', files: { png: 'frames/a.png' } },
        { id: 'ie', screen: 'installed-empty', kind: 'empty-state', files: { png: 'frames/a.png' } },
      ],
    })
  );
  const loadedLegacy = loadGalleryFrames(legacyDir);
  assert.equal(loadedLegacy.find((f) => f.id === 'ps')?.hasModal, true);
  assert.equal(loadedLegacy.find((f) => f.id === 'ei')?.hasModal, true);
  assert.equal(loadedLegacy.find((f) => f.id === 'ie')?.hasModal, false);
  // Raw plainText/geometry are not retained after deterministic precomputation
  assert.equal('plainText' in loadedLegacy[0], false);
  assert.equal('geometry' in loadedLegacy[0], false);
  assert.equal(loadedLegacy[0].deterministic?.checked, true);
  // Tampered sha256 fails closed to null
  assert.equal(loadedLegacy[0].loadPngBuffer?.(), null);
  assert.ok(Buffer.isBuffer(loadedLegacy[1].loadPngBuffer?.()));

  // 14. Symlinked --out and non-empty --out in runSeededEvaluation are rejected before writing
  if (process.platform !== 'win32') {
    const evilTarget = tmp('eval-symlink-target');
    fs.mkdirSync(evilTarget, { recursive: true });
    const symlinkedEvalOut = tmp('eval-symlink-root');
    fs.symlinkSync(evilTarget, symlinkedEvalOut);
    await assert.rejects(
      runSeededEvaluation({ outDir: symlinkedEvalOut, apiKey: '', renderPng: async () => {} }),
      /symlinked/i
    );
  }
  const nonEmptyEvalOut = tmp('eval-non-empty');
  fs.mkdirSync(nonEmptyEvalOut, { recursive: true });
  fs.writeFileSync(path.join(nonEmptyEvalOut, 'stale.png'), validPng);
  await assert.rejects(
    runSeededEvaluation({ outDir: nonEmptyEvalOut, apiKey: '', renderPng: async () => {} }),
    /new or empty/i
  );

  // 15. Standalone PNG with credential in .txt sidecar is skipped before upload, and filename stays out of API request
  const secretPng = tmp('acme-customer-shot.png');
  const secretTxt = tmp('acme-customer-shot.txt');
  fs.writeFileSync(secretPng, validPng);
  const syntheticCred = ['sk', 'ant', 'api03', 'a1B2'.repeat(10)].join('-');
  fs.writeFileSync(secretTxt, `token: ${syntheticCred}\n`);
  const standaloneFrames = loadStandalonePngFrames([secretPng]);
  assert.equal(standaloneFrames[0].screen, null, 'standalone PNG filename must not be sent as screen context');
  let secretUploaded = false;
  const standaloneSecretReport = await evaluateVisualFrames(standaloneFrames, {
    apiKey: FAKE_API_KEY,
    fetchImpl: async () => {
      secretUploaded = true;
      return stubResponse(200, makeJevOkBody());
    },
  });
  assert.equal(secretUploaded, false, 'standalone PNG whose sidecar text contains a credential must not be uploaded');
  assert.equal(standaloneSecretReport.frames[0].jev?.reason, 'redaction_leak');

  // 16. Malformed null entries in manifest.frames are skipped without aborting valid frames
  const partialManifestDir = tmp('partial-manifest-gallery');
  fs.mkdirSync(path.join(partialManifestDir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(partialManifestDir, 'frames', 'ok.png'), validPng);
  fs.writeFileSync(
    path.join(partialManifestDir, 'manifest.json'),
    JSON.stringify({ frames: [null, 'bad', { id: 'valid-one', files: { png: 'frames/ok.png' } }] })
  );
  const partialLoaded = loadGalleryFrames(partialManifestDir);
  assert.equal(partialLoaded.length, 1);
  assert.equal(partialLoaded[0].id, 'valid-one');

  // 17. Malformed non-string files.png in manifest is isolated to that frame without aborting siblings
  const badPathDir = tmp('bad-path-gallery');
  fs.mkdirSync(path.join(badPathDir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(badPathDir, 'frames', 'good.png'), validPng);
  fs.writeFileSync(
    path.join(badPathDir, 'manifest.json'),
    JSON.stringify({
      frames: [
        { id: 'bad-png-type', files: { png: 42 } },
        { id: 'good-sibling', files: { png: 'frames/good.png' } },
      ],
    })
  );
  const badPathLoaded = loadGalleryFrames(badPathDir);
  assert.equal(badPathLoaded.length, 2);
  assert.equal(badPathLoaded[0].loadPngBuffer, undefined);
  assert.ok(Buffer.isBuffer(badPathLoaded[1].loadPngBuffer?.()));

  // 18. Standalone PNGs with duplicate basenames get distinct local IDs while keeping screen: null
  const dirA = tmp('before');
  const dirB = tmp('after');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.writeFileSync(path.join(dirA, 'screen.png'), validPng);
  fs.writeFileSync(path.join(dirB, 'screen.png'), validPng);
  const dupLoaded = loadStandalonePngFrames([path.join(dirA, 'screen.png'), path.join(dirB, 'screen.png')]);
  assert.notEqual(dupLoaded[0].id, dupLoaded[1].id);
  assert.equal(dupLoaded[0].screen, null);
  assert.equal(dupLoaded[1].screen, null);

  // 19. Present but unreadable (>2 MiB) sibling .txt sidecar blocks upload (redaction fail-closed)
  const bigSidecarPng = tmp('big-sidecar.png');
  const bigSidecarTxt = tmp('big-sidecar.txt');
  fs.writeFileSync(bigSidecarPng, validPng);
  fs.writeFileSync(bigSidecarTxt, 'x'.repeat(2 * 1024 * 1024 + 64));
  const bigSidecarFrames = loadStandalonePngFrames([bigSidecarPng]);
  assert.equal(bigSidecarFrames[0].redactionLeak, true);
  let bigUploaded = false;
  const bigReport = await evaluateVisualFrames(bigSidecarFrames, {
    apiKey: FAKE_API_KEY,
    fetchImpl: async () => {
      bigUploaded = true;
      return stubResponse(200, makeJevOkBody());
    },
  });
  assert.equal(bigUploaded, false, 'present unreadable redaction sidecar must block PNG upload');
  assert.equal(bigReport.frames[0].jev?.reason, 'redaction_leak');

  // 20. Exact (unrounded) Wilson bound comparison rejects 120 TP / 6 FP (0.899997 < 0.9)
  const syntheticCorpus = [
    ...Array.from({ length: 120 }, (_, i) => ({ id: `tp-${i}`, expectedBroken: true, defectFamily: 'clipped-label' })),
    ...Array.from({ length: 6 }, (_, i) => ({ id: `fp-${i}`, expectedBroken: false, defectFamily: 'clean' })),
  ];
  const syntheticReport = {
    frames: syntheticCorpus.map((c) => ({
      id: c.id,
      deterministicFlagged: false,
      jevFlagged: true,
      jev: { status: 'ok', outlierScore: 0.8 },
    })),
  };
  const edgeEval = summarizeBeforeAfterEval(syntheticReport, /** @type {any} */ (syntheticCorpus));
  assert.equal(edgeEval.jevOnly.precisionWilson95Lower, 0.9);
  assert.equal(edgeEval.nightlyAdoptionGate.meetsPrecisionBar, false, 'must compare unrounded Wilson bound against 0.9');
  assert.equal(edgeEval.nightlyAdoptionGate.adoptionReady, false);

  // 21. CRLF Windows .txt sidecar does NOT trigger false redaction_leak
  const crlfDet = runDeterministicFrameChecks({ plainText: '╭────╮\r\n│ ok │\r\n╰────╯\r\n' });
  assert.equal(crlfDet.redactionLeak, false);
  assert.equal(crlfDet.ok, true);

  // 22. stripPngMetadataChunks / preparePngForJev strips tEXt metadata & trailing bytes after IEND
  const textPayload = Buffer.from('Author\0PrivateName', 'latin1');
  const textLen = Buffer.alloc(4);
  textLen.writeUInt32BE(textPayload.length, 0);
  const textChunk = Buffer.concat([textLen, Buffer.from('tEXt', 'latin1'), textPayload, Buffer.alloc(4)]);
  const pngWithMeta = Buffer.concat([validPng.subarray(0, 33), textChunk, validPng.subarray(33), Buffer.from('TRAILING_SECRET')]);
  const stripped = stripPngMetadataChunks(pngWithMeta);
  assert.ok(stripped);
  assert.ok(!stripped.includes(Buffer.from('PrivateName')));
  assert.ok(!stripped.includes(Buffer.from('TRAILING_SECRET')));
  const prepClean = preparePngForJev(pngWithMeta);
  assert.equal(prepClean.ok, true);
  if (prepClean.ok) {
    assert.ok(!prepClean.buffer.includes(Buffer.from('PrivateName')));
    assert.ok(!prepClean.buffer.includes(Buffer.from('TRAILING_SECRET')));
  }

  // 23. Declared missing/mismatched text sidecar and malformed PNG hash block upload
  const hashCheckDir = tmp('hash-check-gallery');
  fs.mkdirSync(path.join(hashCheckDir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(hashCheckDir, 'frames', 'f.png'), validPng);
  fs.writeFileSync(path.join(hashCheckDir, 'frames', 'f.txt'), 'clean text\n');
  fs.writeFileSync(
    path.join(hashCheckDir, 'manifest.json'),
    JSON.stringify({
      frames: [
        { id: 'missing-txt', files: { png: 'frames/f.png', text: 'frames/absent.txt' } },
        { id: 'bad-txt-hash', files: { png: 'frames/f.png', text: 'frames/f.txt' }, sha256: { text: 'a'.repeat(64) } },
        { id: 'malformed-png-hash', files: { png: 'frames/f.png' }, sha256: { png: 'not-a-sha256' } },
      ],
    })
  );
  const hashCheckedFrames = loadGalleryFrames(hashCheckDir);
  assert.equal(hashCheckedFrames[0].deterministic?.redactionLeak, true);
  assert.equal(hashCheckedFrames[1].deterministic?.redactionLeak, true);
  assert.equal(hashCheckedFrames[2].loadPngBuffer, undefined);

  // 24. --timeout-ms < 1 is rejected as usage error (exit 2)
  assert.throws(() => parseJevArgs(['--png', 'x.png', '--timeout-ms', '0.1']), { exitCode: 2 });

  // 25. Standalone PNG/sidecar replacement after loading is rejected before upload
  const racePng = tmp('race-shot.png');
  const raceTxt = tmp('race-shot.txt');
  fs.writeFileSync(racePng, validPng);
  fs.writeFileSync(raceTxt, 'clean screen\n');
  const raceFrames = loadStandalonePngFrames([racePng]);
  // Replace sidecar with a credential after loadStandalonePngFrames ran
  fs.writeFileSync(raceTxt, `secret ${syntheticCred}\n`);
  assert.equal(raceFrames[0].loadPngBuffer?.(), null, 'modified sidecar must invalidate standalone PNG upload');

  // 26. Stale geometry.json whose sha256 mismatches manifest is discarded and recomputed from text
  const geomHashDir = tmp('geom-hash-gallery');
  fs.mkdirSync(path.join(geomHashDir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(geomHashDir, 'frames', 'g.png'), validPng);
  fs.writeFileSync(path.join(geomHashDir, 'frames', 'g.txt'), '│\uf013tight│\n');
  fs.writeFileSync(
    path.join(geomHashDir, 'frames', 'g.geometry.json'),
    JSON.stringify({ ok: true, overflowLines: [], boxes: [], rawEscLeaks: [], jsArtifacts: [], tightPuaGlyphs: [] })
  );
  fs.writeFileSync(
    path.join(geomHashDir, 'manifest.json'),
    JSON.stringify({
      frames: [
        {
          id: 'stale-geom',
          files: { png: 'frames/g.png', text: 'frames/g.txt', geometry: 'frames/g.geometry.json' },
          sha256: { geometry: 'f'.repeat(64) },
        },
      ],
    })
  );
  const geomChecked = loadGalleryFrames(geomHashDir);
  assert.equal(geomChecked[0].deterministic?.tightPuaGlyphs, 1, 'stale geometry must be discarded and recomputed from verified text');

  // 27. Oversized RGB PNG with tRNS chunk fails open with resize_error rather than dropping transparency
  const bigRgb = makeSolidPng(1800, 900, [10, 20, 30], 3);
  const trnsPayload = Buffer.from([0, 10, 0, 20, 0, 30]);
  const trnsLen = Buffer.alloc(4);
  trnsLen.writeUInt32BE(trnsPayload.length, 0);
  const trnsChunk = Buffer.concat([trnsLen, Buffer.from('tRNS', 'latin1'), trnsPayload, Buffer.alloc(4)]);
  const bigTrns = Buffer.concat([bigRgb.subarray(0, 33), trnsChunk, bigRgb.subarray(33)]);
  const trnsPrep = preparePngForJev(bigTrns);
  assert.equal(trnsPrep.ok, false);
  if (!trnsPrep.ok) assert.equal(trnsPrep.reason, 'resize_error');

  // 28. buildVisualJevRequest allowlists outbound theme/screen/viewport so arbitrary strings never leave the machine
  const sanitizedReq = buildVisualJevRequest(validPng, {
    theme: '/Users/alice/secret-theme',
    themeMode: 'custom-mode',
    viewport: '110x32; rm -rf',
    screen: 'customer-acme-dashboard',
    hasModal: false,
    assetRef: 'safe-ref',
  });
  assert.equal(sanitizedReq.state.context.theme, 'unknown');
  assert.equal(sanitizedReq.state.context.theme_mode, 'unknown');
  assert.equal(sanitizedReq.state.context.viewport, 'unknown');
  assert.equal(sanitizedReq.state.context.screen, 'unknown');

  // 29. Blank/non-string files.text or orphaned sha256.text blocks gallery upload
  const invalidTextDir = tmp('invalid-text-gallery');
  fs.mkdirSync(path.join(invalidTextDir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(invalidTextDir, 'frames', 't.png'), validPng);
  fs.writeFileSync(
    path.join(invalidTextDir, 'manifest.json'),
    JSON.stringify({
      frames: [
        { id: 'blank-text', files: { png: 'frames/t.png', text: '   ' } },
        { id: 'nonstring-text', files: { png: 'frames/t.png', text: 123 } },
        { id: 'orphan-text-hash', files: { png: 'frames/t.png' }, sha256: { text: 'a'.repeat(64) } },
      ],
    })
  );
  const invalidTextFrames = loadGalleryFrames(invalidTextDir);
  assert.equal(invalidTextFrames[0].deterministic?.redactionLeak, true);
  assert.equal(invalidTextFrames[1].deterministic?.redactionLeak, true);
  assert.equal(invalidTextFrames[2].deterministic?.redactionLeak, true);

  // 30. Dangling symlink .txt sidecar blocks standalone PNG upload (treated as unreadable, not missing)
  if (process.platform !== 'win32') {
    const danglingPng = tmp('dangling-sidecar.png');
    const danglingTxt = tmp('dangling-sidecar.txt');
    fs.writeFileSync(danglingPng, validPng);
    fs.symlinkSync(tmp('does-not-exist.txt'), danglingTxt);
    const danglingFrames = loadStandalonePngFrames([danglingPng]);
    assert.equal(danglingFrames[0].redactionLeak, true);
  }

  // 31. Both 60x18 and 110x32 broken-clipped-label seeded fixtures actually overflow their declared viewport width
  for (const id of ['broken-clipped-label-60x18', 'broken-clipped-label-110x32']) {
    const entry = corpus.find((c) => c.id === id);
    assert.ok(entry);
    const plain = entry.ansi.replace(/\x1b\[[0-9;]*m/g, '');
    const det = runDeterministicFrameChecks({ plainText: plain, viewport: { cols: entry.cols, rows: entry.rows } });
    assert.ok(det.overflowLines >= 2, `${id} must overflow its ${entry.cols}-col viewport (got ${det.overflowLines})`);
  }

  // 32. Exact boundary downscale (3080x550 -> 1568x280) and area-weighted sharp edge preservation (1569 -> 1568)
  const exactBoundary = preparePngForJev(makeSolidPng(3080, 550, [10, 20, 30, 255], 4));
  assert.equal(exactBoundary.ok, true);
  if (exactBoundary.ok) {
    assert.equal(exactBoundary.width, 1568);
    assert.equal(exactBoundary.height, 280);
  }
  const edgePixels = new Uint8Array(1569 * 300 * 3);
  for (let y = 0; y < 300; y++) {
    for (let x = 0; x < 1569; x++) {
      const off = (y * 1569 + x) * 3;
      const v = x === 0 ? 0 : 255;
      edgePixels[off] = v;
      edgePixels[off + 1] = v;
      edgePixels[off + 2] = v;
    }
  }
  const edgeDown = downscalePngBuffer(encodeRawPng(1569, 300, edgePixels, 3), 1568);
  const edgeMeta = readPngMetadata(edgeDown.buffer);
  assert.ok(edgeMeta);
  const edgeInflated = zlib.inflateSync(Buffer.concat(edgeMeta.idatChunks));
  // First pixel (x=0) overlaps col 0 by 1.0 and col 1 by 1/1568 -> weighted average ~0, NOT 128!
  assert.ok(edgeInflated[1] <= 2, `expected crisp area-weighted edge pixel <= 2, got ${edgeInflated[1]}`);

  // 33. Non-sRGB iCCP or gAMA PNG fails open cleanly instead of silently shifting colors
  const gammaData = Buffer.alloc(4);
  gammaData.writeUInt32BE(100000, 0); // gamma 1.0 (non-sRGB)
  const gammaLen = Buffer.alloc(4);
  gammaLen.writeUInt32BE(4, 0);
  const gammaChunk = Buffer.concat([gammaLen, Buffer.from('gAMA', 'latin1'), gammaData, Buffer.alloc(4)]);
  const nonSrgbPng = Buffer.concat([validPng.subarray(0, 33), gammaChunk, validPng.subarray(33)]);
  const gammaRes = preparePngForJev(nonSrgbPng);
  assert.equal(gammaRes.ok, false);
  if (!gammaRes.ok) assert.match(gammaRes.error, /non-sRGB/i);

  // 34. findTightPuaGlyphs normalizes CRLF so a trailing glyph before \r\n is not a false collision
  assert.deepEqual(findTightPuaGlyphs('\uf000\r\n\uf001 ok\r\n'), []);

  // 35. Recomputed tightPuaGlyphs from verified plainText overrides stale numeric manifest count (0)
  const staleCountDet = runDeterministicFrameChecks({ plainText: '│\uf013tight│\n', tightPuaGlyphs: 0 });
  assert.equal(staleCountDet.tightPuaGlyphs, 1);
  assert.equal(staleCountDet.ok, false);

  // 36. Gallery manifest omitting files.text still checks sibling frames/a.txt for secrets and pins PNG identity
  const implicitTextDir = tmp('implicit-text-gallery');
  fs.mkdirSync(path.join(implicitTextDir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(implicitTextDir, 'frames', 'a.png'), validPng);
  fs.writeFileSync(path.join(implicitTextDir, 'frames', 'a.txt'), `token ${syntheticCred}\n`);
  fs.writeFileSync(path.join(implicitTextDir, 'frames', 'b.png'), validPng);
  fs.writeFileSync(
    path.join(implicitTextDir, 'manifest.json'),
    JSON.stringify({
      frames: [
        { id: 'implicit-secret', files: { png: 'frames/a.png' } },
        { id: 'legacy-race', files: { png: 'frames/b.png' } },
      ],
    })
  );
  const implicitLoaded = loadGalleryFrames(implicitTextDir);
  assert.equal(implicitLoaded[0].deterministic?.redactionLeak, true, 'sibling frames/a.txt secret must block gallery upload');
  // Replace legacy hashless b.png with different bytes/size after load -> rejected before upload
  fs.writeFileSync(path.join(implicitTextDir, 'frames', 'b.png'), makeSolidPng(420, 320));
  assert.equal(implicitLoaded[1].loadPngBuffer?.(), null, 'replaced legacy gallery PNG must be rejected');

  // 37. Corrupt manifest.json overwrites stale --out report with a fresh zero-frame fail-open report
  const brokenGalleryDir = tmp('broken-manifest-gallery');
  fs.mkdirSync(path.join(brokenGalleryDir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(brokenGalleryDir, 'manifest.json'), '{invalid json');
  const staleOutFile = tmp('stale-report.json');
  fs.writeFileSync(staleOutFile, JSON.stringify({ stale: true }));
  const brokenExit = await runJevCli(['--gallery', brokenGalleryDir, '--out', staleOutFile], {
    env: {},
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(brokenExit, 0);
  const refreshed = JSON.parse(fs.readFileSync(staleOutFile, 'utf8'));
  assert.equal(refreshed.stale, undefined);
  assert.equal(refreshed.summary.totalFrames, 0);
  assert.ok(refreshed.warnings.length >= 1);

  // 38. Manifest pairing one PNG with another frame's .txt stem is rejected before upload
  const crossPairDir = tmp('cross-pair-gallery');
  fs.mkdirSync(path.join(crossPairDir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(crossPairDir, 'frames', 'secret.png'), validPng);
  fs.writeFileSync(path.join(crossPairDir, 'frames', 'secret.txt'), `key ${FAKE_API_KEY}\n`);
  fs.writeFileSync(path.join(crossPairDir, 'frames', 'clean.txt'), 'clean text\n');
  fs.writeFileSync(
    path.join(crossPairDir, 'manifest.json'),
    JSON.stringify({
      frames: [{ id: 'swapped', files: { png: 'frames/secret.png', text: 'frames/clean.txt' } }],
    })
  );
  const crossLoaded = loadGalleryFrames(crossPairDir, { extraSecretTokens: [FAKE_API_KEY] });
  assert.equal(crossLoaded[0].deterministic?.redactionLeak, true, 'mismatched text sidecar stem must block upload');

  // 39. Bare active TYPESAFE_API_KEY in frame text is detected as a redaction leak and never uploaded
  let bareKeyUploaded = false;
  const bareKeyReport = await evaluateVisualFrames(
    [{ id: 'bare-key', pngBuffer: validPng, plainText: `Exported value: ${FAKE_API_KEY}\n` }],
    {
      apiKey: FAKE_API_KEY,
      fetchImpl: async () => {
        bareKeyUploaded = true;
        return stubResponse(200, makeJevOkBody());
      },
    }
  );
  assert.equal(bareKeyUploaded, false, 'active API key visible in text sidecar must block upload');
  assert.equal(bareKeyReport.frames[0].jev?.reason, 'redaction_leak');

  // 40. Large 2 MiB ASCII text scans in O(1) segmenter work without OOM/slowness
  assert.deepEqual(findTightPuaGlyphs('a'.repeat(2 * 1024 * 1024)), []);

  // 41. Malformed usage counter object ({ toString: null }) returns null without throwing
  const badUsage = makeJevOkBody();
  badUsage.usage = /** @type {any} */ ({ input_tokens: { toString: null }, output_tokens: 10 });
  assert.equal(parseVisualJevResponse(badUsage), null);

  // 42. Manifest lacking frames array throws descriptive error (and CLI fails open with warning)
  const noFramesDir = tmp('no-frames-gallery');
  fs.mkdirSync(path.join(noFramesDir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(noFramesDir, 'manifest.json'), JSON.stringify({}));
  assert.throws(() => loadGalleryFrames(noFramesDir), /frames array/i);

  // 43. Standalone ID disambiguation reserves final suffixed ID to prevent collisions (v/a.png x2 + v/a#2.png + q/a#2.png)
  const dirV = tmp('dir-v');
  const dirQ = tmp('dir-q');
  fs.mkdirSync(dirV, { recursive: true });
  fs.mkdirSync(dirQ, { recursive: true });
  for (const p of [path.join(dirV, 'a.png'), path.join(dirV, 'a#2.png'), path.join(dirQ, 'a#2.png')]) {
    fs.writeFileSync(p, validPng);
  }
  const collisionLoaded = loadStandalonePngFrames([
    path.join(dirV, 'a.png'),
    path.join(dirV, 'a.png'),
    path.join(dirV, 'a#2.png'),
    path.join(dirQ, 'a#2.png'),
  ]);
  assert.equal(new Set(collisionLoaded.map((f) => f.id)).size, collisionLoaded.length, 'every standalone ID must be unique');

  // 44. readRegularBufferNoFollowDetailed rejects short reads, mid-read growth, and in-place rewrites
  const makeStubFs = ({ preStat, postStat, chunks }) => {
    let fstatCalls = 0;
    let readCalls = 0;
    return /** @type {any} */ ({
      constants: { O_RDONLY: 0, O_NOFOLLOW: 1, O_NONBLOCK: 2 },
      openSync: () => 42,
      fstatSync: () => (++fstatCalls === 1 ? preStat : postStat),
      lstatSync: () => preStat,
      realpathSync: { native: (p) => p },
      readSync: (_fd, buf, offset, length) => {
        const chunk = chunks[readCalls++];
        if (!chunk) return 0;
        const n = Math.min(length, chunk.length);
        chunk.copy(buf, offset, 0, n);
        return n;
      },
      closeSync: () => {},
    });
  };
  const baseStat = {
    isFile: () => true,
    isSymbolicLink: () => false,
    dev: 1n,
    ino: 100n,
    size: 8n,
    mtimeNs: 1000n,
    ctimeNs: 1000n,
  };
  // Stable read succeeds and returns verified post-read metadata
  const stableRes = readRegularBufferNoFollowDetailed(
    'fake.png',
    1024,
    makeStubFs({ preStat: baseStat, postStat: baseStat, chunks: [Buffer.from('12345678')] })
  );
  assert.equal(stableRes.status, 'ok');
  if (stableRes.status === 'ok') {
    assert.equal(stableRes.bytes.toString('utf8'), '12345678');
    assert.equal(stableRes.ctimeNs, 1000n);
  }
  // Short read (file truncated mid-read) fails closed as unreadable
  const shortRes = readRegularBufferNoFollowDetailed(
    'fake.png',
    1024,
    makeStubFs({ preStat: baseStat, postStat: baseStat, chunks: [Buffer.from('1234')] })
  );
  assert.equal(shortRes.status, 'unreadable', 'short read must fail closed');
  // Mid-read growth (extra byte present after initial st.size) fails closed as unreadable
  const grewRes = readRegularBufferNoFollowDetailed(
    'fake.png',
    1024,
    makeStubFs({ preStat: baseStat, postStat: baseStat, chunks: [Buffer.from('12345678'), Buffer.from('9')] })
  );
  assert.equal(grewRes.status, 'unreadable', 'appended bytes mid-read must fail closed');
  // In-place rewrite (mtimeNs changed between pre- and post-read fstat) fails closed as unreadable
  const mtimeChangedRes = readRegularBufferNoFollowDetailed(
    'fake.png',
    1024,
    makeStubFs({ preStat: baseStat, postStat: { ...baseStat, mtimeNs: 2000n }, chunks: [Buffer.from('12345678')] })
  );
  assert.equal(mtimeChangedRes.status, 'unreadable', 'mtimeNs change mid-read must fail closed');
  // In-place rewrite with backdated mtime (ctimeNs changed) fails closed as unreadable
  const ctimeChangedRes = readRegularBufferNoFollowDetailed(
    'fake.png',
    1024,
    makeStubFs({ preStat: baseStat, postStat: { ...baseStat, ctimeNs: 2000n }, chunks: [Buffer.from('12345678')] })
  );
  assert.equal(ctimeChangedRes.status, 'unreadable', 'ctimeNs change mid-read must fail closed');
});
