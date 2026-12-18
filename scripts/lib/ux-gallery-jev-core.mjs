// Advisory TUI screenshot visual outlier checks with TypeSafe Jev (#845).
// Pure helpers + HTTP client + zero-dependency PNG dimension/downscale guard.
// Runs deterministic geometry + findTightPuaGlyphs checks first, then sends
// 280–1568 px PNGs to jev-1.14.0 with `TypeSafe-Danger-Zone-Images: true`.
// Strictly advisory: never throws from askJevVisual / evaluateVisualFrames and
// always fails open on missing key, dimension/resize error, timeout, non-200,
// disabled-image account errors, or malformed JSON.
// Zero runtime npm dependencies (Node >= 20, ESM).

import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { visibleLength } from '../../src/ansi.js';
import { analyzeScreenGeometry } from '../../src/remote/geometry.js';
import { BUILTIN_THEMES } from '../../src/themes.js';
import { redactSmokeText } from './smoke-remote-core.mjs';
import { UX_SURFACES } from './ux-surfaces.mjs';

const KNOWN_THEME_IDS = new Set(BUILTIN_THEMES.map((t) => t.id));
const KNOWN_THEME_MODES = new Set(['dark', 'light', 'no-color']);
const KNOWN_SCREEN_IDS = new Set(UX_SURFACES.map((s) => s.id));
const SAFE_VIEWPORT_RE = /^\d{2,3}x\d{2,3}$/;

export const JEV_URL = 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = 'jev-1.14.0';
export const JEV_IMAGE_HEADER = 'TypeSafe-Danger-Zone-Images';
export const JEV_IMAGE_TIMEOUT_MS = 15_000;
export const JEV_USAGE_CONSOLE_URL = 'https://console.typesafe.ai/usage';

/** Jev image dimension & payload limits (inclusive). */
export const JEV_MIN_IMAGE_SIDE = 280;
export const JEV_MAX_IMAGE_SIDE = 1568;
export const JEV_MIN_IMAGE_PIXELS = JEV_MIN_IMAGE_SIDE * JEV_MIN_IMAGE_SIDE; // 78,400
export const JEV_MAX_IMAGE_PIXELS = JEV_MAX_IMAGE_SIDE * JEV_MAX_IMAGE_SIDE; // 2,458,624
export const JEV_MAX_IMAGE_BYTES = 16 * 1024 * 1024;
export const JEV_MAX_RESPONSE_BYTES = 256 * 1024;
export const JEV_MAX_ERROR_BODY_BYTES = 8 * 1024;
/** Jev 1.14 input price in USD per million tokens (advisory cost estimate only). */
export const JEV_USD_PER_MTOK = 0.042;

const MAX_DECODED_PNG_SIDE = 8192;
const MAX_DECODED_PNG_BYTES = 128 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PUA_RE = /[\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFD}]/u;
const MASKED_HOME_RE = /(?:(?:\b[A-Za-z]:|\/mnt\/[a-z])?[\\/]+Users[\\/]+|\/home\/)\*+/g;
const segmenter = new Intl.Segmenter();

/**
 * Thresholds used in code to translate Jev probabilities/scores into advisory outlier flags.
 */
export const JEV_OUTLIER_THRESHOLDS = Object.freeze({
  clipNoul: 0.7,
  contrastNoul: 0.7,
  lowQualityScore: 1.2,
  mediumNoul: 0.35,
  mediumQualityScore: 1.8,
});

/**
 * Ordered descriptive levels for the `visual_quality` Score question (0 = worst, 3 = cleanest).
 */
export const VISUAL_QUALITY_LEVELS = Object.freeze([
  'Severely broken layout: unreadable text, heavily overlapping elements, missing or shattered box borders, or major clipping that blocks use.',
  'Noticeable visual defect: clipped label, colliding glyph or border, misaligned column, or low-contrast active text that degrades readability.',
  'Minor visual polish issue: slight crowding or tight spacing, while all text, borders, and controls remain legible and intact.',
  'Clean, crisp terminal UI: aligned borders, readable contrast on all active text (excluding any intentionally dimmed modal backdrop), and no clipping or overlap.',
]);

/**
 * All Jev visual question wordings live in one place so they can be audited and tuned cleanly.
 * Notice `low_contrast_unreadable` explicitly excludes intentionally dimmed modal backdrops.
 */
export const JEV_VISUAL_QUESTIONS = Object.freeze({
  text_clipped_or_overlapping: Object.freeze({
    type: 'noul',
    instructions:
      'Does `screenshot` show clipped text, overlapping characters or icons, broken box borders, or colliding UI elements?',
    criteria: Object.freeze({
      true: 'Visible text is cut off mid-word against a border or edge, icons or Nerd Font glyphs spill into adjacent text or borders, box-drawing borders are misaligned or torn, or a modal or toast overlaps and corrupts foreground text.',
      false:
        'All foreground text, icons, labels, and box borders fit cleanly inside their panels with no unintended overlap, collision, or broken borders.',
    }),
  }),
  low_contrast_unreadable: Object.freeze({
    type: 'noul',
    instructions:
      'Is any active foreground text or control in `screenshot` unreadable due to low contrast against its background? Ignore intentionally dimmed background content behind an open modal dialog.',
    criteria: Object.freeze({
      true: 'Active foreground text, labels, borders, selected rows, or controls in the main view or inside an open modal blend into their background (such as dark text on a dark background, pale text on a light background, or an invisible selection highlight) making them hard or impossible to read.',
      false:
        'All active foreground text and interactive controls have clear, readable contrast against their background. Intentionally dimmed or muted backdrop content behind an open modal dialog does not count as a contrast defect.',
    }),
  }),
  visual_quality: Object.freeze({
    type: 'score',
    instructions: 'How clean and readable is the overall visual layout and rendering of this terminal UI in `screenshot`?',
    criteria: VISUAL_QUALITY_LEVELS,
  }),
});

// Precomputed CRC32 table for pure-Node PNG chunk encoding.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** @param {Buffer} buf */
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * @param {string} type
 * @param {Buffer} data
 * @returns {Buffer}
 */
function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(data.length, 0);
  const checksum = Buffer.allocUnsafe(4);
  checksum.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, checksum]);
}

/**
 * PUA (Nerd Font) glyphs with no blank cell after them. Terminals that draw these two cells wide
 * spill into that neighbor, which plain-text width checks cannot see, so reviewers check them.
 *
 * @param {string} plain
 * @returns {Array<{ row: number, col: number, codepoint: string }>}
 */
export function findTightPuaGlyphs(plain) {
  const str = String(plain ?? '');
  // Fast path: skip Intl.Segmenter allocation entirely when no PUA codepoint is present.
  if (!PUA_RE.test(str)) return [];
  const hits = [];
  const lines = str.replace(/\r\n?/g, '\n').split('\n');
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row];
    if (!PUA_RE.test(line)) continue;
    let col = 1;
    /** @type {string | null} */
    let prevCell = null;
    let prevCol = 1;
    for (const { segment: cell } of segmenter.segment(line)) {
      if (prevCell !== null && PUA_RE.test(prevCell) && cell !== ' ') {
        const cp = prevCell.codePointAt(0);
        if (cp !== undefined) {
          hits.push({ row: row + 1, col: prevCol, codepoint: `U+${cp.toString(16).toUpperCase()}` });
        }
      }
      prevCell = cell;
      prevCol = col;
      col += visibleLength(cell);
    }
  }
  return hits;
}

/**
 * Parse PNG header metadata and detect animated PNGs (`acTL`) without inflating pixel data.
 *
 * @param {Buffer} buf
 * @returns {{
 *   width: number,
 *   height: number,
 *   bitDepth: number,
 *   colorType: number,
 *   compression: number,
 *   filter: number,
 *   interlace: number,
 *   animated: boolean,
 *   hasTrns: boolean,
 *   hasSrgb: boolean,
 *   hasIccp: boolean,
 *   gamma: number | null,
 *   idatChunks: Buffer[],
 * } | null}
 */
export function readPngMetadata(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) return null;
  }
  /** @type {Buffer | null} */
  let ihdr = null;
  let animated = false;
  let hasTrns = false;
  let hasSrgb = false;
  let hasIccp = false;
  /** @type {number | null} */
  let gamma = null;
  let sawIend = false;
  /** @type {Buffer[]} */
  const idatChunks = [];
  for (let at = 8; at + 12 <= buf.length; ) {
    const length = buf.readUInt32BE(at);
    if (length > buf.length - at - 12) return null;
    const type = buf.toString('latin1', at + 4, at + 8);
    const data = buf.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR' && !ihdr) ihdr = data;
    else if (type === 'acTL') animated = true;
    else if (type === 'tRNS') hasTrns = true;
    else if (type === 'sRGB') hasSrgb = true;
    else if (type === 'iCCP') hasIccp = true;
    else if (type === 'gAMA' && data.length === 4) gamma = data.readUInt32BE(0);
    else if (type === 'IDAT') idatChunks.push(data);
    else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    at += length + 12;
  }
  if (!ihdr || ihdr.length !== 13 || !sawIend) return null;
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  if (width === 0 || height === 0) return null;
  return {
    width,
    height,
    bitDepth: ihdr[8],
    colorType: ihdr[9],
    compression: ihdr[10],
    filter: ihdr[11],
    interlace: ihdr[12],
    animated,
    hasTrns,
    hasSrgb,
    hasIccp,
    gamma,
    idatChunks,
  };
}

/**
 * Check whether `(width, height)` satisfies Jev's strict image dimension bounds.
 *
 * @param {number} width
 * @param {number} height
 * @returns {{ ok: boolean, reason: string | null }}
 */
export function validatePngDimensions(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return { ok: false, reason: 'Invalid PNG dimensions' };
  }
  if (width < JEV_MIN_IMAGE_SIDE || height < JEV_MIN_IMAGE_SIDE) {
    return {
      ok: false,
      reason: `PNG ${width}x${height} is below Jev minimum ${JEV_MIN_IMAGE_SIDE}px per side`,
    };
  }
  if (width > JEV_MAX_IMAGE_SIDE || height > JEV_MAX_IMAGE_SIDE) {
    return {
      ok: false,
      reason: `PNG ${width}x${height} exceeds Jev maximum ${JEV_MAX_IMAGE_SIDE}px per side`,
    };
  }
  const pixels = width * height;
  if (pixels < JEV_MIN_IMAGE_PIXELS || pixels > JEV_MAX_IMAGE_PIXELS) {
    return {
      ok: false,
      reason: `PNG ${width}x${height} (${pixels} px) outside Jev pixel range ${JEV_MIN_IMAGE_PIXELS}..${JEV_MAX_IMAGE_PIXELS}`,
    };
  }
  return { ok: true, reason: null };
}

/**
 * Paeth predictor per PNG specification (RFC 2083).
 * @param {number} a
 * @param {number} b
 * @param {number} c
 */
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Encode an 8-bit RGB (`channels = 3`) or RGBA (`channels = 4`) pixel buffer into a valid PNG.
 *
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} pixels
 * @param {3 | 4} [channels]
 * @returns {Buffer}
 */
export function encodeRawPng(width, height, pixels, channels = 4) {
  const colorType = channels === 3 ? 2 : 6;
  const rowBytes = width * channels;
  const expected = rowBytes * height;
  if (pixels.length !== expected) {
    throw new Error(`Expected ${expected} pixel bytes for ${width}x${height}x${channels}, got ${pixels.length}`);
  }
  const raw = Buffer.allocUnsafe((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const outOff = y * (rowBytes + 1);
    raw[outOff] = 0; // Filter type 0 (None)
    raw.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), outOff + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // non-interlaced
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Decode an 8-bit non-interlaced RGB or RGBA PNG into raw scanline pixels (unfiltered).
 *
 * @param {ReturnType<typeof readPngMetadata>} meta
 * @returns {{ width: number, height: number, channels: 3 | 4, pixels: Uint8Array }}
 */
function decodePngPixels(meta) {
  if (!meta) throw new Error('Not a valid PNG image');
  if (meta.animated) throw new Error('Animated PNGs are not supported by Jev');
  if (meta.bitDepth !== 8 || meta.interlace !== 0 || meta.compression !== 0 || meta.filter !== 0) {
    throw new Error(`Unsupported PNG format (bitDepth=${meta.bitDepth}, colorType=${meta.colorType}, interlace=${meta.interlace})`);
  }
  /** @type {3 | 4 | 0} */
  const channels = meta.colorType === 2 ? 3 : meta.colorType === 6 ? 4 : 0;
  if (!channels) {
    throw new Error(`Unsupported PNG colorType ${meta.colorType} (expected 8-bit RGB or RGBA)`);
  }
  if (meta.width > MAX_DECODED_PNG_SIDE || meta.height > MAX_DECODED_PNG_SIDE) {
    throw new Error(`PNG ${meta.width}x${meta.height} exceeds safe decode ceiling ${MAX_DECODED_PNG_SIDE}px`);
  }
  const rowBytes = meta.width * channels;
  const stride = rowBytes + 1;
  const totalBytes = stride * meta.height;
  if (totalBytes > MAX_DECODED_PNG_BYTES) {
    throw new Error('PNG decoded pixel buffer exceeds safe memory limit');
  }
  const inflated = zlib.inflateSync(Buffer.concat(meta.idatChunks), { maxOutputLength: totalBytes });
  if (inflated.length !== totalBytes) {
    throw new Error(`Corrupt PNG pixel stream (expected ${totalBytes} bytes, got ${inflated.length})`);
  }
  const pixels = new Uint8Array(rowBytes * meta.height);
  for (let y = 0; y < meta.height; y++) {
    const filterType = inflated[y * stride];
    const inOff = y * stride + 1;
    const outOff = y * rowBytes;
    const prevOff = (y - 1) * rowBytes;
    if (filterType === 0) {
      pixels.set(inflated.subarray(inOff, inOff + rowBytes), outOff);
    } else if (filterType === 1) {
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= channels ? pixels[outOff + i - channels] : 0;
        pixels[outOff + i] = (inflated[inOff + i] + left) & 0xff;
      }
    } else if (filterType === 2) {
      for (let i = 0; i < rowBytes; i++) {
        const up = y > 0 ? pixels[prevOff + i] : 0;
        pixels[outOff + i] = (inflated[inOff + i] + up) & 0xff;
      }
    } else if (filterType === 3) {
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= channels ? pixels[outOff + i - channels] : 0;
        const up = y > 0 ? pixels[prevOff + i] : 0;
        pixels[outOff + i] = (inflated[inOff + i] + ((left + up) >> 1)) & 0xff;
      }
    } else if (filterType === 4) {
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= channels ? pixels[outOff + i - channels] : 0;
        const up = y > 0 ? pixels[prevOff + i] : 0;
        const upLeft = y > 0 && i >= channels ? pixels[prevOff + i - channels] : 0;
        pixels[outOff + i] = (inflated[inOff + i] + paethPredictor(left, up, upLeft)) & 0xff;
      }
    } else {
      throw new Error(`Unknown PNG scanline filter type ${filterType}`);
    }
  }
  return { width: meta.width, height: meta.height, channels, pixels };
}

/**
 * Pure-Node zero-dependency area-average PNG downscaler for oversized screenshots (e.g. 2x Retina).
 * Preserves aspect ratio so the longest side is at most `maxSide`.
 *
 * @param {Buffer} pngBuf
 * @param {number} [maxSide]
 * @returns {{ buffer: Buffer, width: number, height: number }}
 */
export function downscalePngBuffer(pngBuf, maxSide = JEV_MAX_IMAGE_SIDE) {
  const meta = readPngMetadata(pngBuf);
  if (!meta) throw new Error('Invalid PNG header');
  const longest = Math.max(meta.width, meta.height);
  if (longest <= maxSide) {
    return { buffer: pngBuf, width: meta.width, height: meta.height };
  }
  if (meta.hasTrns) {
    throw new Error('Cannot downscale PNG with tRNS colorkey transparency chunk');
  }
  // Exact integer division avoids floating-point rounding loss at exact boundary ratios (e.g. 3080x550 -> 1568x280).
  const targetW = Math.min(maxSide, Math.max(1, Math.floor((meta.width * maxSide) / longest)));
  const targetH = Math.min(maxSide, Math.max(1, Math.floor((meta.height * maxSide) / longest)));
  const dimCheck = validatePngDimensions(targetW, targetH);
  if (!dimCheck.ok) {
    throw new Error(`Resizing ${meta.width}x${meta.height} to ${targetW}x${targetH} fails Jev bounds: ${dimCheck.reason}`);
  }
  const { width, height, channels, pixels } = decodePngPixels(meta);
  const out = new Uint8Array(targetW * targetH * channels);
  for (let ty = 0; ty < targetH; ty++) {
    const y0 = (ty * height) / targetH;
    const y1 = ((ty + 1) * height) / targetH;
    const sy0 = Math.floor(y0);
    const sy1 = Math.min(height, Math.ceil(y1));
    for (let tx = 0; tx < targetW; tx++) {
      const x0 = (tx * width) / targetW;
      const x1 = ((tx + 1) * width) / targetW;
      const sx0 = Math.floor(x0);
      const sx1 = Math.min(width, Math.ceil(x1));
      const dst = (ty * targetW + tx) * channels;
      if (channels === 4) {
        // Area-weighted, premultiplied-alpha box resampling preserves crisp text edges and transparency.
        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let aWeightSum = 0;
        let wSum = 0;
        for (let sy = sy0; sy < sy1; sy++) {
          const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
          if (wy <= 0) continue;
          const rowOff = sy * width * 4;
          for (let sx = sx0; sx < sx1; sx++) {
            const wx = Math.min(sx + 1, x1) - Math.max(sx, x0);
            if (wx <= 0) continue;
            const w = wx * wy;
            wSum += w;
            const p = rowOff + sx * 4;
            const a = pixels[p + 3];
            if (a > 0) {
              const aw = a * w;
              rSum += pixels[p] * aw;
              gSum += pixels[p + 1] * aw;
              bSum += pixels[p + 2] * aw;
              aWeightSum += aw;
            }
          }
        }
        if (aWeightSum > 0 && wSum > 0) {
          out[dst] = Math.round(rSum / aWeightSum);
          out[dst + 1] = Math.round(gSum / aWeightSum);
          out[dst + 2] = Math.round(bSum / aWeightSum);
          out[dst + 3] = Math.round(aWeightSum / wSum);
        } else {
          out[dst] = 0;
          out[dst + 1] = 0;
          out[dst + 2] = 0;
          out[dst + 3] = 0;
        }
      } else {
        let c0 = 0;
        let c1 = 0;
        let c2 = 0;
        let wSum = 0;
        for (let sy = sy0; sy < sy1; sy++) {
          const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
          if (wy <= 0) continue;
          const rowOff = sy * width * 3;
          for (let sx = sx0; sx < sx1; sx++) {
            const wx = Math.min(sx + 1, x1) - Math.max(sx, x0);
            if (wx <= 0) continue;
            const w = wx * wy;
            wSum += w;
            const p = rowOff + sx * 3;
            c0 += pixels[p] * w;
            c1 += pixels[p + 1] * w;
            c2 += pixels[p + 2] * w;
          }
        }
        if (wSum > 0) {
          out[dst] = Math.round(c0 / wSum);
          out[dst + 1] = Math.round(c1 / wSum);
          out[dst + 2] = Math.round(c2 / wSum);
        }
      }
    }
  }
  return {
    buffer: encodeRawPng(targetW, targetH, out, channels),
    width: targetW,
    height: targetH,
  };
}

const ESSENTIAL_PNG_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'sRGB', 'IDAT', 'IEND']);
const SRGB_GAMMA = 45455;
const SRGB_GAMMA_TOLERANCE = 500;

/**
 * Strip ancillary PNG chunks (tEXt, iTXt, zTXt, eXIf, tIME, etc.) and any trailing bytes
 * after `IEND` so private image metadata never leaves the machine on upload.
 *
 * @param {Buffer} buf
 * @returns {Buffer | null}
 */
export function stripPngMetadataChunks(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) return null;
  }
  /** @type {Buffer[]} */
  const parts = [PNG_SIGNATURE];
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  for (let at = 8; at + 12 <= buf.length; ) {
    const length = buf.readUInt32BE(at);
    if (length > buf.length - at - 12) return null;
    const type = buf.toString('latin1', at + 4, at + 8);
    const totalChunkLen = length + 12;
    if (type === 'IHDR') sawIhdr = true;
    else if (type === 'IDAT') sawIdat = true;
    if (ESSENTIAL_PNG_CHUNKS.has(type)) {
      parts.push(buf.subarray(at, at + totalChunkLen));
    }
    if (type === 'IEND') {
      sawIend = true;
      break;
    }
    at += totalChunkLen;
  }
  if (!sawIhdr || !sawIdat || !sawIend) return null;
  return Buffer.concat(parts);
}

/**
 * Validate and prepare a PNG buffer for Jev (`280–1568 px` per side, `<= 16 MiB`, still PNG).
 * Strips ancillary metadata chunks and trailing bytes after `IEND`, and automatically downscales
 * oversized PNGs (e.g. 2x Retina captures) in memory.
 * Never throws: returns `{ ok: false, reason, error }` so callers fail open cleanly.
 *
 * @param {Buffer} pngBuf
 * @param {{ maxSide?: number, allowResize?: boolean }} [opts]
 * @returns {
 *   | { ok: true, buffer: Buffer, width: number, height: number, originalWidth: number, originalHeight: number, resized: boolean }
 *   | { ok: false, reason: 'dimension_error' | 'resize_error', error: string, originalWidth?: number, originalHeight?: number }
 * }
 */
export function preparePngForJev(pngBuf, opts = {}) {
  const maxSide = opts.maxSide ?? JEV_MAX_IMAGE_SIDE;
  const allowResize = opts.allowResize !== false;
  if (!Buffer.isBuffer(pngBuf) || pngBuf.length === 0) {
    return { ok: false, reason: 'dimension_error', error: 'Empty or non-buffer PNG input' };
  }
  if (pngBuf.length > JEV_MAX_IMAGE_BYTES) {
    return {
      ok: false,
      reason: 'dimension_error',
      error: `PNG file size ${pngBuf.length} bytes exceeds Jev ${JEV_MAX_IMAGE_BYTES} byte limit`,
    };
  }
  const meta = readPngMetadata(pngBuf);
  if (!meta) {
    return { ok: false, reason: 'dimension_error', error: 'Input is not a valid PNG image' };
  }
  if (meta.animated) {
    return {
      ok: false,
      reason: 'dimension_error',
      error: 'Animated PNGs (acTL) are rejected by Jev',
      originalWidth: meta.width,
      originalHeight: meta.height,
    };
  }
  // Reject non-sRGB color profiles/gamma (unless sRGB chunk is set) rather than stripping them
  // and silently shifting displayed contrast before Jev evaluates readability.
  if (!meta.hasSrgb && (meta.hasIccp || (meta.gamma !== null && Math.abs(meta.gamma - SRGB_GAMMA) > SRGB_GAMMA_TOLERANCE))) {
    return {
      ok: false,
      reason: 'dimension_error',
      error: 'PNG uses a non-sRGB color profile (iCCP) or non-sRGB gamma (gAMA); convert to sRGB before visual contrast evaluation',
      originalWidth: meta.width,
      originalHeight: meta.height,
    };
  }
  const directCheck = validatePngDimensions(meta.width, meta.height);
  if (directCheck.ok && meta.width <= maxSide && meta.height <= maxSide) {
    const cleanBuf = stripPngMetadataChunks(pngBuf);
    if (!cleanBuf) {
      return { ok: false, reason: 'dimension_error', error: 'Input PNG is missing required image chunks' };
    }
    return {
      ok: true,
      buffer: cleanBuf,
      width: meta.width,
      height: meta.height,
      originalWidth: meta.width,
      originalHeight: meta.height,
      resized: false,
    };
  }
  if (meta.width < JEV_MIN_IMAGE_SIDE || meta.height < JEV_MIN_IMAGE_SIDE) {
    return {
      ok: false,
      reason: 'dimension_error',
      error: directCheck.reason || `PNG ${meta.width}x${meta.height} is smaller than ${JEV_MIN_IMAGE_SIDE}px`,
      originalWidth: meta.width,
      originalHeight: meta.height,
    };
  }
  if (!allowResize) {
    return {
      ok: false,
      reason: 'dimension_error',
      error: directCheck.reason || `PNG ${meta.width}x${meta.height} exceeds ${maxSide}px max edge`,
      originalWidth: meta.width,
      originalHeight: meta.height,
    };
  }
  try {
    const resized = downscalePngBuffer(pngBuf, maxSide);
    if (resized.buffer.length > JEV_MAX_IMAGE_BYTES) {
      return {
        ok: false,
        reason: 'resize_error',
        error: `Resized PNG (${resized.buffer.length} bytes) exceeds Jev ${JEV_MAX_IMAGE_BYTES} byte limit`,
        originalWidth: meta.width,
        originalHeight: meta.height,
      };
    }
    return {
      ok: true,
      buffer: resized.buffer,
      width: resized.width,
      height: resized.height,
      originalWidth: meta.width,
      originalHeight: meta.height,
      resized: true,
    };
  } catch (err) {
    return {
      ok: false,
      reason: 'resize_error',
      error: err instanceof Error ? err.message : String(err),
      originalWidth: meta.width,
      originalHeight: meta.height,
    };
  }
}

/**
 * Deterministic geometry + `findTightPuaGlyphs` pre-check (runs BEFORE any Jev call).
 *
 * @param {{
 *   plainText?: string | null,
 *   geometry?: any,
 *   tightPuaGlyphs?: Array<{ row: number, col: number, codepoint: string }> | number | null,
 *   viewport?: { cols?: number, rows?: number },
 *   invariantViolations?: Array<{ ruleId?: string, message?: string }>,
 *   colorLeak?: boolean,
 *   redactionLeak?: boolean,
 *   extraSecretTokens?: string[],
 * }} [input]
 */
export function runDeterministicFrameChecks(input = {}) {
  const plainText = typeof input.plainText === 'string' ? input.plainText : null;
  const rawGeometry = input.geometry;
  const validGeometry =
    rawGeometry &&
    typeof rawGeometry === 'object' &&
    !Array.isArray(rawGeometry) &&
    typeof rawGeometry.ok === 'boolean' &&
    Array.isArray(rawGeometry.overflowLines) &&
    Array.isArray(rawGeometry.boxes) &&
    rawGeometry.boxes.every((b) => b && typeof b === 'object') &&
    Array.isArray(rawGeometry.rawEscLeaks) &&
    Array.isArray(rawGeometry.jsArtifacts)
      ? rawGeometry
      : null;
  const geometry = validGeometry || (plainText !== null ? analyzeScreenGeometry(plainText, input.viewport || {}) : null);
  // Prefer recomputing tight PUA glyphs from verified plainText when available so a stale numeric
  // manifest count cannot mask a tight glyph after stale geometry is rejected.
  const tightPuaList =
    plainText !== null
      ? findTightPuaGlyphs(plainText)
      : Array.isArray(input.tightPuaGlyphs)
        ? input.tightPuaGlyphs
        : Array.isArray(geometry?.tightPuaGlyphs)
          ? geometry.tightPuaGlyphs
          : [];
  const tightPuaCount =
    plainText !== null
      ? tightPuaList.length
      : typeof input.tightPuaGlyphs === 'number'
        ? input.tightPuaGlyphs
        : tightPuaList.length;
  const overflowLines = Array.isArray(geometry?.overflowLines) ? geometry.overflowLines.length : 0;
  const tornBoxes = Array.isArray(geometry?.boxes)
    ? geometry.boxes.filter((b) => b && typeof b === 'object' && !b.closed).length
    : 0;
  const rawEscLeaks = Array.isArray(geometry?.rawEscLeaks) ? geometry.rawEscLeaks.length : 0;
  const jsArtifacts = Array.isArray(geometry?.jsArtifacts) ? geometry.jsArtifacts.length : 0;
  const truncations = Array.isArray(geometry?.truncations) ? geometry.truncations.length : 0;
  const violationsList = Array.isArray(input.invariantViolations) ? input.invariantViolations : [];
  const invariantViolations = violationsList.length;
  const colorLeak = Boolean(input.colorLeak);
  const hasUnredactedPaths = Array.isArray(geometry?.unredactedHomePaths) && geometry.unredactedHomePaths.length > 0;
  let hasSecretInText = false;
  if (plainText !== null) {
    // Normalize CRLF/CR to LF before calling redactSmokeText (which normalizes line endings),
    // so clean Windows .txt sidecars never trigger a false redaction_leak. Also scan for active API key tokens.
    const probe = plainText.replace(/\r\n?/g, '\n').replace(MASKED_HOME_RE, '~');
    const extraTokens = Array.isArray(input.extraSecretTokens)
      ? input.extraSecretTokens.filter((t) => typeof t === 'string' && t.length >= 4)
      : [];
    if (redactSmokeText(probe, extraTokens.length ? { extraTokens } : undefined) !== probe) hasSecretInText = true;
  }
  const redactionLeak =
    Boolean(input.redactionLeak) ||
    hasUnredactedPaths ||
    hasSecretInText ||
    violationsList.some((v) => v && v.ruleId === 'redaction-leak');
  const geometryOk = geometry ? Boolean(geometry.ok) : true;

  /** @type {string[]} */
  const reasons = [];
  if (!geometryOk) reasons.push('geometry_not_ok');
  if (overflowLines > 0) reasons.push(`overflow_lines:${overflowLines}`);
  if (tornBoxes > 0) reasons.push(`torn_boxes:${tornBoxes}`);
  if (rawEscLeaks > 0) reasons.push(`raw_esc_leaks:${rawEscLeaks}`);
  if (jsArtifacts > 0) reasons.push(`js_artifacts:${jsArtifacts}`);
  if (tightPuaCount > 0) reasons.push(`tight_pua_glyphs:${tightPuaCount}`);
  if (invariantViolations > 0) reasons.push(`invariant_violations:${invariantViolations}`);
  if (colorLeak) reasons.push('no_color_leak');
  if (redactionLeak) reasons.push('redaction_leak');

  const ok = reasons.length === 0;
  return {
    ok,
    checked: Boolean(geometry || plainText !== null || typeof input.tightPuaGlyphs === 'number'),
    issueCount: reasons.length,
    reasons,
    geometryOk,
    overflowLines,
    tornBoxes,
    rawEscLeaks,
    jsArtifacts,
    truncations,
    tightPuaGlyphs: tightPuaCount,
    invariantViolations,
    colorLeak,
    redactionLeak,
  };
}

/**
 * Build the Jev System One JSON request payload for one TUI screenshot PNG.
 *
 * @param {Buffer} pngBuf
 * @param {{
 *   theme?: string | null,
 *   themeMode?: string | null,
 *   viewport?: string | null,
 *   screen?: string | null,
 *   hasModal?: boolean,
 *   assetRef?: string,
 * }} [meta]
 */
export function buildVisualJevRequest(pngBuf, meta = {}) {
  const assetRef = meta.assetRef || `tui-shot-${crypto.randomUUID()}`;
  // Allowlist outbound metadata so arbitrary manifest strings (paths, usernames, credentials)
  // can never leave the machine in state.context.
  const safeTheme = typeof meta.theme === 'string' && KNOWN_THEME_IDS.has(meta.theme) ? meta.theme : 'unknown';
  const safeThemeMode = typeof meta.themeMode === 'string' && KNOWN_THEME_MODES.has(meta.themeMode) ? meta.themeMode : 'unknown';
  const safeViewport = typeof meta.viewport === 'string' && SAFE_VIEWPORT_RE.test(meta.viewport) ? meta.viewport : 'unknown';
  const safeScreen = typeof meta.screen === 'string' && KNOWN_SCREEN_IDS.has(meta.screen) ? meta.screen : 'unknown';
  return {
    model: JEV_MODEL,
    state: {
      screenshot: assetRef,
      context: {
        theme: safeTheme,
        theme_mode: safeThemeMode,
        viewport: safeViewport,
        screen: safeScreen,
        has_modal_overlay: Boolean(meta.hasModal),
      },
    },
    assets: {
      [assetRef]: {
        type: 'image',
        format: 'png',
        data_base64: pngBuf.toString('base64'),
      },
    },
    questions: JEV_VISUAL_QUESTIONS,
  };
}

/**
 * Validate and extract the three visual answers from a Jev response body.
 * Returns `null` on any malformed or out-of-range value.
 *
 * @param {unknown} body
 * @returns {{
 *   model: string,
 *   textClippedOrOverlapping: number,
 *   lowContrastUnreadable: number,
 *   visualQuality: { score: number, normalized: number, confidence: number | null, probabilities: Record<string, number> },
 *   inputTokens: number,
 *   outputTokens: number,
 * } | null}
 */
export function parseVisualJevResponse(body) {
  const b = /** @type {any} */ (body);
  if (!b || typeof b !== 'object' || !b.answers || typeof b.answers !== 'object') return null;

  const clip = b.answers.text_clipped_or_overlapping;
  if (!clip || clip.type !== 'noul' || typeof clip.noul !== 'number' || !Number.isFinite(clip.noul) || clip.noul < 0 || clip.noul > 1) {
    return null;
  }

  const contrast = b.answers.low_contrast_unreadable;
  if (
    !contrast ||
    contrast.type !== 'noul' ||
    typeof contrast.noul !== 'number' ||
    !Number.isFinite(contrast.noul) ||
    contrast.noul < 0 ||
    contrast.noul > 1
  ) {
    return null;
  }

  const quality = b.answers.visual_quality;
  const maxLevel = VISUAL_QUALITY_LEVELS.length - 1;
  if (
    !quality ||
    quality.type !== 'score' ||
    typeof quality.score !== 'number' ||
    !Number.isFinite(quality.score) ||
    quality.score < 0 ||
    quality.score > maxLevel
  ) {
    return null;
  }

  /** @type {Record<string, number>} */
  const probabilities = {};
  if (quality.probabilities && typeof quality.probabilities === 'object') {
    for (let i = 0; i <= maxLevel; i++) {
      const p = quality.probabilities[String(i)];
      if (p !== undefined) {
        if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) return null;
        probabilities[String(i)] = p;
      }
    }
  }

  let confidence = null;
  if (quality.confidence !== undefined) {
    if (typeof quality.confidence !== 'number' || !Number.isFinite(quality.confidence) || quality.confidence < 0 || quality.confidence > 1) {
      return null;
    }
    confidence = quality.confidence;
  }

  const rawInputTokens = b?.usage?.input_tokens;
  const rawOutputTokens = b?.usage?.output_tokens;
  if (rawInputTokens !== undefined && (typeof rawInputTokens !== 'number' || !Number.isFinite(rawInputTokens) || rawInputTokens < 0)) {
    return null;
  }
  if (rawOutputTokens !== undefined && (typeof rawOutputTokens !== 'number' || !Number.isFinite(rawOutputTokens) || rawOutputTokens < 0)) {
    return null;
  }
  const inputTokens = typeof rawInputTokens === 'number' ? rawInputTokens : 0;
  const outputTokens = typeof rawOutputTokens === 'number' ? rawOutputTokens : 0;

  return {
    model: typeof b.model === 'string' && b.model ? b.model : JEV_MODEL,
    textClippedOrOverlapping: clip.noul,
    lowContrastUnreadable: contrast.noul,
    visualQuality: {
      score: quality.score,
      normalized: quality.score / maxLevel,
      confidence,
      probabilities,
    },
    inputTokens: Number.isFinite(inputTokens) && inputTokens >= 0 ? inputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) && outputTokens >= 0 ? outputTokens : 0,
  };
}

/**
 * Detect HTTP errors indicating that TypeSafe image API usage is disabled for the account/key.
 *
 * @param {number} status
 * @param {string} bodyText
 * @returns {boolean}
 */
export function isImagesDisabledError(status, bodyText) {
  if (status !== 400 && status !== 403) return false;
  const text = String(bodyText || '').toLowerCase();
  if (!text) return false;
  if (text.includes('danger-zone-images') || text.includes('console.typesafe.ai')) return true;
  const mentionsImages = /\bimages?\b/.test(text);
  const mentionsDisabled = /\b(?:disabled|not enabled|off by default|enable|opt[- ]?in|not allowed|not permitted)\b/.test(text);
  return mentionsImages && mentionsDisabled;
}

/**
 * Read a bounded response body string safely without throwing.
 * @param {any} res
 * @param {number} maxBytes
 * @returns {Promise<{ ok: boolean, text: string, truncated: boolean, error?: unknown }>}
 */
async function readBoundedResponseText(res, maxBytes) {
  try {
    if (res?.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;
      let truncated = false;
      for await (const chunk of res.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          truncated = true;
          try {
            await res.body.cancel?.();
          } catch {
            // Ignore stream cancellation error after hitting byte cap.
          }
          break;
        }
        chunks.push(buf);
      }
      return { ok: !truncated, text: Buffer.concat(chunks).toString('utf8'), truncated };
    }
    if (typeof res?.text === 'function') {
      const text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        return { ok: false, text: text.slice(0, maxBytes), truncated: true };
      }
      return { ok: true, text, truncated: false };
    }
    if (typeof res?.json === 'function') {
      const data = await res.json();
      const text = JSON.stringify(data);
      const truncated = Buffer.byteLength(text, 'utf8') > maxBytes;
      return { ok: !truncated, text, truncated };
    }
    return { ok: false, text: '', truncated: false };
  } catch (err) {
    return { ok: false, text: '', truncated: false, error: err };
  }
}

/**
 * Scrub secrets and collapse control characters for safe diagnostic warnings.
 * @param {string} text
 * @param {string | undefined} apiKey
 */
function sanitizeWarning(text, apiKey) {
  const extraTokens = typeof apiKey === 'string' && apiKey.length >= 4 ? [apiKey] : [];
  return redactSmokeText(String(text || ''), { extraTokens })
    .replace(/[\r\n\x00-\x1f\x7f-\x9f]+/g, ' ')
    .trim();
}

/**
 * Combine an optional caller `AbortSignal` and a millisecond timeout without relying on
 * `AbortSignal.any` (which was added in Node 20.3 and is absent on Node 20.0–20.2).
 *
 * @param {AbortSignal | undefined} callerSignal
 * @param {number} timeoutMs
 */
function createRequestSignal(callerSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    const err = new Error(`Timed out after ${timeoutMs}ms`);
    err.name = 'TimeoutError';
    controller.abort(err);
  }, timeoutMs);
  timer.unref?.();

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    },
  };
}

/**
 * Send one visual request to TypeSafe Jev (`jev-1.14.0`).
 * Strictly fail-open: never throws; returns structured `{ status, ... }`.
 *
 * @param {object} request
 * @param {{ apiKey?: string, fetchImpl?: typeof fetch, timeoutMs?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<
 *   | { status: 'ok', answer: NonNullable<ReturnType<typeof parseVisualJevResponse>>, latencyMs: number }
 *   | { status: 'skipped' | 'error', reason: string, warning: string, hint?: string, httpStatus?: number, latencyMs: number }
 * >}
 */
export async function askJevVisual(request, opts = {}) {
  const apiKey = opts.apiKey;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : JEV_IMAGE_TIMEOUT_MS;
  const callerSignal = opts.signal;

  if (callerSignal?.aborted) {
    return {
      status: 'skipped',
      reason: 'aborted',
      warning: 'Jev visual check aborted by caller signal.',
      latencyMs: 0,
    };
  }
  if (!apiKey || !String(apiKey).trim()) {
    return {
      status: 'skipped',
      reason: 'missing_api_key',
      warning: 'TYPESAFE_API_KEY is not set; skipping advisory Jev visual outlier checks.',
      latencyMs: 0,
    };
  }
  if (typeof fetchImpl !== 'function') {
    return {
      status: 'error',
      reason: 'no_fetch',
      warning: 'Global fetch is unavailable; skipping advisory Jev visual outlier checks.',
      latencyMs: 0,
    };
  }

  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  const reqCtrl = createRequestSignal(callerSignal, timeoutMs);
  try {
    let res;
    try {
      res = await fetchImpl(JEV_URL, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          [JEV_IMAGE_HEADER]: 'true',
        },
        body: JSON.stringify(request),
        signal: reqCtrl.signal,
      });
    } catch (err) {
      if (callerSignal?.aborted) {
        return {
          status: 'skipped',
          reason: 'aborted',
          warning: 'Jev visual check aborted by caller signal.',
          latencyMs: elapsed(),
        };
      }
      const name = /** @type {any} */ (err)?.name;
      const isTimeout = reqCtrl.isTimedOut() || name === 'TimeoutError' || name === 'AbortError';
      return {
        status: 'error',
        reason: isTimeout ? 'timeout' : 'network_error',
        warning: isTimeout
          ? `Jev visual check timed out after ${timeoutMs}ms (fail-open).`
          : sanitizeWarning(`Jev visual check network error: ${/** @type {any} */ (err)?.message || 'request failed'}`, apiKey),
        latencyMs: elapsed(),
      };
    }

    const status = Number(res?.status) || 0;
    if (status !== 200) {
      const errBody = await readBoundedResponseText(res, JEV_MAX_ERROR_BODY_BYTES);
      // Redact the full bounded body BEFORE truncating so a secret straddling the 240-char boundary never leaks a prefix.
      const bodySnippet = sanitizeWarning(errBody.text, apiKey).slice(0, 240).trim();
      if (isImagesDisabledError(status, errBody.text)) {
        const hint = `Enable image API usage for your TypeSafe account/key at ${JEV_USAGE_CONSOLE_URL}`;
        return {
          status: 'error',
          reason: 'images_disabled',
          httpStatus: status,
          hint,
          warning: `Jev image API returned HTTP ${status} (images disabled on account/key). ${hint}`,
          latencyMs: elapsed(),
        };
      }
      return {
        status: 'error',
        reason: `http_${status}`,
        httpStatus: status,
        warning: bodySnippet
          ? `Jev visual check returned HTTP ${status}: ${bodySnippet}`
          : `Jev visual check returned HTTP ${status} (fail-open).`,
        latencyMs: elapsed(),
      };
    }

    const rawBody = await readBoundedResponseText(res, JEV_MAX_RESPONSE_BYTES);
    if (!rawBody.ok) {
      if (rawBody.truncated) {
        return {
          status: 'error',
          reason: 'response_too_large',
          warning: `Jev visual check response exceeded ${JEV_MAX_RESPONSE_BYTES} bytes (fail-open).`,
          latencyMs: elapsed(),
        };
      }
      if (callerSignal?.aborted) {
        return {
          status: 'skipped',
          reason: 'aborted',
          warning: 'Jev visual check aborted while reading response body.',
          latencyMs: elapsed(),
        };
      }
      const errName = /** @type {any} */ (rawBody.error)?.name;
      const isTimeout = reqCtrl.isTimedOut() || errName === 'TimeoutError' || errName === 'AbortError';
      return {
        status: 'error',
        reason: isTimeout ? 'timeout' : 'network_error',
        warning: isTimeout
          ? `Jev visual check timed out reading response body after ${timeoutMs}ms (fail-open).`
          : sanitizeWarning(
              `Jev visual check failed reading response body: ${/** @type {any} */ (rawBody.error)?.message || 'stream read failed'}`,
              apiKey
            ),
        latencyMs: elapsed(),
      };
    }

    let parsedJson;
    try {
      parsedJson = JSON.parse(rawBody.text);
    } catch {
      return {
        status: 'error',
        reason: 'malformed_json',
        warning: 'Jev visual check returned malformed JSON (fail-open).',
        latencyMs: elapsed(),
      };
    }

    const answer = parseVisualJevResponse(parsedJson);
    if (!answer) {
      return {
        status: 'error',
        reason: 'invalid_response',
        warning: 'Jev visual check response did not match expected Noul/Score schema (fail-open).',
        latencyMs: elapsed(),
      };
    }

    return { status: 'ok', answer, latencyMs: elapsed() };
  } finally {
    reqCtrl.cleanup();
  }
}

/**
 * Translate typed Jev answers into an advisory outlier score and severity in code.
 *
 * @param {NonNullable<ReturnType<typeof parseVisualJevResponse>>} answer
 * @param {typeof JEV_OUTLIER_THRESHOLDS} [thresholds]
 */
export function scoreVisualOutlier(answer, thresholds = JEV_OUTLIER_THRESHOLDS) {
  const clip = answer.textClippedOrOverlapping;
  const contrast = answer.lowContrastUnreadable;
  const qualityScore = answer.visualQuality.score;
  const qualityDefect = 1 - answer.visualQuality.normalized;
  const maxDefect = Math.max(clip, contrast);
  const minDefect = Math.min(clip, contrast);
  const outlierScore = Number(Math.min(1, Math.max(0, 0.55 * maxDefect + 0.25 * minDefect + 0.2 * qualityDefect)).toFixed(4));

  /** @type {string[]} */
  const reasons = [];
  if (clip >= thresholds.clipNoul) reasons.push(`text_clipped_or_overlapping=${clip.toFixed(2)}`);
  if (contrast >= thresholds.contrastNoul) reasons.push(`low_contrast_unreadable=${contrast.toFixed(2)}`);
  if (qualityScore <= thresholds.lowQualityScore) reasons.push(`visual_quality=${qualityScore.toFixed(2)}/3`);

  const flagged = reasons.length > 0;
  /** @type {'high' | 'medium' | 'none'} */
  let severity = 'none';
  if (flagged) severity = 'high';
  else if (clip >= thresholds.mediumNoul || contrast >= thresholds.mediumNoul || qualityScore <= thresholds.mediumQualityScore) {
    severity = 'medium';
  }

  return {
    outlierScore,
    flagged,
    severity,
    reasons,
  };
}

/**
 * Sort evaluated frame results into an advisory outlier ranking (most suspicious first).
 *
 * @param {any[]} records
 */
export function rankAdvisoryOutliers(records) {
  return [...records]
    .sort((a, b) => {
      const scoreDiff = (b.jev?.outlierScore ?? -1) - (a.jev?.outlierScore ?? -1);
      if (scoreDiff !== 0) return scoreDiff;
      const detDiff = (b.deterministic?.issueCount ?? 0) - (a.deterministic?.issueCount ?? 0);
      if (detDiff !== 0) return detDiff;
      return String(a.id || '').localeCompare(String(b.id || ''));
    })
    .map((entry, idx) => ({ rank: idx + 1, ...entry }));
}

/**
 * Run deterministic checks first, validate/downscale PNGs to 280–1568px, call Jev advisory checks
 * with bounded concurrency, and return a ranked advisory outlier report.
 * Supports lazy `loadPngBuffer` callbacks so screenshots are read on demand inside workers.
 * Never throws: every error fails open with warnings.
 *
 * @param {Array<{
 *   id: string,
 *   pngBuffer?: Buffer | null,
 *   loadPngBuffer?: () => Buffer | null,
 *   pngPath?: string | null,
 *   plainText?: string | null,
 *   geometry?: any,
 *   deterministic?: ReturnType<typeof runDeterministicFrameChecks>,
 *   tightPuaGlyphs?: Array<{ row: number, col: number, codepoint: string }> | number | null,
 *   viewport?: string | { cols?: number, rows?: number } | null,
 *   theme?: string | null,
 *   themeMode?: string | null,
 *   screen?: string | null,
 *   hasModal?: boolean,
 *   invariantViolations?: any[],
 *   colorLeak?: boolean,
 *   redactionLeak?: boolean,
 * }>} frames
 * @param {{
 *   apiKey?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   concurrency?: number,
 *   thresholds?: Partial<typeof JEV_OUTLIER_THRESHOLDS>,
 *   allowResize?: boolean,
 *   signal?: AbortSignal,
 * }} [opts]
 */
export async function evaluateVisualFrames(frames, opts = {}) {
  const apiKey = opts.apiKey;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : JEV_IMAGE_TIMEOUT_MS;
  const concurrency = Math.max(1, Math.min(8, Number(opts.concurrency) || 4));
  const thresholds = { ...JEV_OUTLIER_THRESHOLDS, ...opts.thresholds };
  const allowResize = opts.allowResize !== false;
  const signal = opts.signal;

  /** @type {Set<string>} */
  const warningSet = new Set();
  const addWarning = (msg) => {
    if (msg) warningSet.add(sanitizeWarning(msg, apiKey));
  };

  // Phase 1: Always run deterministic geometry + findTightPuaGlyphs checks first on every frame.
  const prepared = (frames || []).map((frame) => {
    let viewportObj;
    let viewportSpec = 'unknown';
    if (typeof frame.viewport === 'string') {
      viewportSpec = frame.viewport;
      const m = /^(\d+)x(\d+)$/.exec(frame.viewport);
      if (m) viewportObj = { cols: Number(m[1]), rows: Number(m[2]) };
    } else if (frame.viewport && typeof frame.viewport === 'object') {
      viewportObj = frame.viewport;
      if (frame.viewport.cols && frame.viewport.rows) {
        viewportSpec = `${frame.viewport.cols}x${frame.viewport.rows}`;
      }
    }

    const extraSecretTokens = typeof apiKey === 'string' && apiKey.length >= 4 ? [apiKey] : [];
    const deterministic =
      frame.deterministic && typeof frame.deterministic === 'object'
        ? frame.deterministic
        : runDeterministicFrameChecks({
            plainText: frame.plainText,
            geometry: frame.geometry,
            tightPuaGlyphs: frame.tightPuaGlyphs,
            viewport: viewportObj,
            invariantViolations: frame.invariantViolations,
            colorLeak: frame.colorLeak,
            redactionLeak: frame.redactionLeak,
            extraSecretTokens,
          });

    return {
      frame,
      viewportSpec,
      deterministic,
    };
  });

  if (!apiKey || !String(apiKey).trim()) {
    const missingMsg = 'TYPESAFE_API_KEY is not set; skipping advisory Jev visual outlier checks.';
    addWarning(missingMsg);
    const records = prepared.map(({ frame, viewportSpec, deterministic }) => ({
      id: frame.id,
      screen: frame.screen || null,
      theme: frame.theme || null,
      viewport: viewportSpec,
      hasModal: Boolean(frame.hasModal),
      deterministic,
      deterministicFlagged: !deterministic.ok,
      jevFlagged: false,
      jevOnlyCatch: false,
      jev: { status: 'skipped', reason: 'missing_api_key', warning: missingMsg, latencyMs: 0 },
    }));
    const ranked = rankAdvisoryOutliers(records);
    return buildReport(ranked, [...warningSet], { missingApiKey: true, thresholds });
  }

  // Phase 2: Bounded concurrent advisory Jev image checks with dimension/resize guard.
  /** @type {any[]} */
  const records = Array.from({ length: prepared.length });
  /** @type {{ reason: string, warning: string, hint?: string } | null} */
  let abortBatch = null;
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < prepared.length) {
      const idx = nextIdx++;
      const { frame, viewportSpec, deterministic } = prepared[idx];
      const base = {
        id: frame.id,
        screen: frame.screen || null,
        theme: frame.theme || null,
        viewport: viewportSpec,
        hasModal: Boolean(frame.hasModal),
        deterministic,
        deterministicFlagged: !deterministic.ok,
      };

      if (signal?.aborted) {
        const abortMsg = 'Jev visual check aborted by caller signal.';
        addWarning(abortMsg);
        records[idx] = {
          ...base,
          jevFlagged: false,
          jevOnlyCatch: false,
          jev: { status: 'skipped', reason: 'aborted', warning: abortMsg, latencyMs: 0 },
        };
        continue;
      }

      if (abortBatch) {
        records[idx] = {
          ...base,
          jevFlagged: false,
          jevOnlyCatch: false,
          jev: {
            status: 'skipped',
            reason: abortBatch.reason,
            warning: abortBatch.warning,
            ...(abortBatch.hint ? { hint: abortBatch.hint } : {}),
            latencyMs: 0,
          },
        };
        continue;
      }

      // Never upload screenshots whose local deterministic check already flagged a redaction leak.
      if (deterministic.redactionLeak) {
        const msg = `${frame.id}: skipped Jev upload because local deterministic check flagged a redaction leak.`;
        addWarning(msg);
        records[idx] = {
          ...base,
          jevFlagged: false,
          jevOnlyCatch: false,
          jev: { status: 'skipped', reason: 'redaction_leak', warning: msg, latencyMs: 0 },
        };
        continue;
      }

      /** @type {Buffer | null} */
      let pngBuffer = null;
      if (typeof frame.loadPngBuffer === 'function') {
        try {
          pngBuffer = frame.loadPngBuffer();
        } catch (err) {
          const msg = `${frame.id}: failed reading PNG (${err instanceof Error ? err.message : String(err)}).`;
          addWarning(msg);
          records[idx] = {
            ...base,
            jevFlagged: false,
            jevOnlyCatch: false,
            jev: { status: 'skipped', reason: 'missing_png', warning: msg, latencyMs: 0 },
          };
          continue;
        }
      } else if (Buffer.isBuffer(frame.pngBuffer)) {
        pngBuffer = frame.pngBuffer;
      }

      if (!Buffer.isBuffer(pngBuffer)) {
        const msg = `${frame.id}: missing PNG buffer; skipped Jev visual check.`;
        addWarning(msg);
        records[idx] = {
          ...base,
          jevFlagged: false,
          jevOnlyCatch: false,
          jev: { status: 'skipped', reason: 'missing_png', warning: msg, latencyMs: 0 },
        };
        continue;
      }

      const img = preparePngForJev(pngBuffer, { allowResize });
      if (!img.ok) {
        const msg = `${frame.id}: ${img.error} (fail-open).`;
        addWarning(msg);
        records[idx] = {
          ...base,
          jevFlagged: false,
          jevOnlyCatch: false,
          jev: {
            status: 'skipped',
            reason: img.reason,
            warning: msg,
            ...(img.originalWidth ? { originalDimensions: `${img.originalWidth}x${img.originalHeight}` } : {}),
            latencyMs: 0,
          },
        };
        continue;
      }

      const req = buildVisualJevRequest(img.buffer, {
        theme: frame.theme,
        themeMode: frame.themeMode,
        viewport: viewportSpec,
        screen: frame.screen,
        hasModal: frame.hasModal,
      });

      const res = await askJevVisual(req, { apiKey, fetchImpl, timeoutMs, signal });
      if (res.status !== 'ok') {
        addWarning(`${frame.id}: ${res.warning}`);
        if (res.reason === 'images_disabled') {
          abortBatch = { reason: res.reason, warning: res.warning, hint: res.hint };
        }
        records[idx] = {
          ...base,
          image: {
            width: img.width,
            height: img.height,
            originalWidth: img.originalWidth,
            originalHeight: img.originalHeight,
            resized: img.resized,
          },
          jevFlagged: false,
          jevOnlyCatch: false,
          jev: {
            status: res.status,
            reason: res.reason,
            warning: res.warning,
            ...(res.hint ? { hint: res.hint } : {}),
            ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
            latencyMs: res.latencyMs,
          },
        };
        continue;
      }

      const scored = scoreVisualOutlier(res.answer, thresholds);
      records[idx] = {
        ...base,
        image: {
          width: img.width,
          height: img.height,
          originalWidth: img.originalWidth,
          originalHeight: img.originalHeight,
          resized: img.resized,
        },
        jevFlagged: scored.flagged,
        jevOnlyCatch: scored.flagged && deterministic.checked && deterministic.ok,
        jev: {
          status: 'ok',
          model: res.answer.model,
          text_clipped_or_overlapping: res.answer.textClippedOrOverlapping,
          low_contrast_unreadable: res.answer.lowContrastUnreadable,
          visual_quality: res.answer.visualQuality.score,
          visual_quality_normalized: Number(res.answer.visualQuality.normalized.toFixed(4)),
          visual_quality_confidence: res.answer.visualQuality.confidence,
          visual_quality_probabilities: res.answer.visualQuality.probabilities,
          outlierScore: scored.outlierScore,
          flagged: scored.flagged,
          severity: scored.severity,
          reasons: scored.reasons,
          input_tokens: res.answer.inputTokens,
          output_tokens: res.answer.outputTokens,
          latencyMs: res.latencyMs,
        },
      };
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, prepared.length)) }, worker));
  const ranked = rankAdvisoryOutliers(records);
  return buildReport(ranked, [...warningSet], { missingApiKey: false, thresholds });
}

/**
 * Assemble the final advisory outlier report.
 * @param {any[]} ranked
 * @param {string[]} warnings
 * @param {{ missingApiKey: boolean, thresholds: typeof JEV_OUTLIER_THRESHOLDS }} flags
 */
function buildReport(ranked, warnings, flags) {
  const evaluated = ranked.filter((r) => r.jev?.status === 'ok');
  const skipped = ranked.filter((r) => r.jev?.status === 'skipped');
  const errors = ranked.filter((r) => r.jev?.status === 'error');
  const deterministicFlagged = ranked.filter((r) => r.deterministicFlagged);
  const jevFlagged = ranked.filter((r) => r.jevFlagged);
  const jevOnlyCatches = ranked.filter((r) => r.jevOnlyCatch);
  const inputTokens = evaluated.reduce((s, r) => s + (r.jev.input_tokens || 0), 0);
  const outputTokens = evaluated.reduce((s, r) => s + (r.jev.output_tokens || 0), 0);
  const totalLatencyMs = evaluated.reduce((s, r) => s + (r.jev.latencyMs || 0), 0);

  return {
    schema: 'hm-ux-jev-outliers/1',
    mode: 'advisory',
    blocking: false,
    model: JEV_MODEL,
    generatedAt: new Date().toISOString(),
    thresholds: { ...flags.thresholds },
    warnings,
    summary: {
      totalFrames: ranked.length,
      evaluatedFrames: evaluated.length,
      skippedFrames: skipped.length,
      errorFrames: errors.length,
      missingApiKey: flags.missingApiKey,
      deterministicFlagged: deterministicFlagged.length,
      jevFlagged: jevFlagged.length,
      jevOnlyCatches: jevOnlyCatches.length,
      inputTokens,
      outputTokens,
      estimatedUsd: Number(((inputTokens / 1e6) * JEV_USD_PER_MTOK).toFixed(6)),
      avgLatencyMs: evaluated.length ? Math.round(totalLatencyMs / evaluated.length) : 0,
    },
    outliers: ranked.filter((r) => r.jevFlagged || r.deterministicFlagged),
    frames: ranked,
  };
}

const ANSI_STRIP_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

/**
 * Strip terminal escape/control sequences and escape Markdown table characters before printing.
 * @param {unknown} value
 */
function sanitizeSummaryCell(value) {
  return String(value ?? '')
    .replace(ANSI_STRIP_RE, '')
    .replace(/[\r\n\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ')
    .replace(/[\\|`]/g, (ch) => `\\${ch}`)
    .trim();
}

/**
 * Format an advisory outlier report as a concise Markdown summary table.
 * @param {ReturnType<typeof buildReport>} report
 * @param {{ topN?: number }} [opts]
 */
export function formatOutlierSummary(report, opts = {}) {
  const topN = opts.topN ?? 15;
  const s = report.summary;
  const lines = [
    '## Advisory Visual Outlier Check (Jev jev-1.14.0)',
    '',
    'Advisory only: never blocks CI. Deterministic geometry and `findTightPuaGlyphs` run first.',
    '',
    `Frames: ${s.totalFrames} · evaluated: ${s.evaluatedFrames} · skipped: ${s.skippedFrames} · errors: ${s.errorFrames} · deterministic flagged: ${s.deterministicFlagged} · Jev flagged: ${s.jevFlagged} · Jev-only catches: ${s.jevOnlyCatches} · avg latency: ${s.avgLatencyMs}ms · tokens: ${s.inputTokens}`,
  ];
  if (report.warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const w of report.warnings) lines.push(`- ${sanitizeSummaryCell(w)}`);
  }
  const rows = report.frames.slice(0, topN);
  if (rows.length > 0) {
    lines.push(
      '',
      '| Rank | Frame | Det | Clip | Contrast | Quality | Outlier | Status |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |'
    );
    for (const r of rows) {
      const safeId = sanitizeSummaryCell(r.id);
      const det = !r.deterministic?.checked
        ? 'not checked'
        : r.deterministicFlagged
          ? `flag (${sanitizeSummaryCell(r.deterministic.reasons.join(', '))})`
          : 'ok';
      if (r.jev?.status === 'ok') {
        const tag = r.jevOnlyCatch ? 'jev-only outlier' : r.jevFlagged ? 'outlier' : sanitizeSummaryCell(r.jev.severity);
        lines.push(
          `| ${r.rank} | \`${safeId}\` | ${det} | ${r.jev.text_clipped_or_overlapping.toFixed(2)} | ${r.jev.low_contrast_unreadable.toFixed(2)} | ${r.jev.visual_quality.toFixed(2)}/3 | ${r.jev.outlierScore.toFixed(2)} | ${tag} |`
        );
      } else {
        const statusLabel = `${sanitizeSummaryCell(r.jev?.status || 'skipped')}: ${sanitizeSummaryCell(r.jev?.reason || 'unknown')}`;
        lines.push(`| ${r.rank} | \`${safeId}\` | ${det} | — | — | — | — | ${statusLabel} |`);
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}
