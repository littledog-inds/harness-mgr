// Zero-dependency ANSI frame → HTML / SVG / PNG renderer for `hm remote screenshot` (#447)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { stripAnsi, visibleLength } from '../text.js';
import { readFileHash, writeFileAtomic } from '../fs-safe.js';
import { REMOTE_RESIZE_LIMITS } from './protocol.js';

// A remote server controls the frame and its dimensions, so rendering work is bounded.
const MAX_FRAME_CHARS = 1024 * 1024;
const MAX_PNG_BYTES = 32 * 1024 * 1024;
const MAX_PNG_SIDE = 8192;

const SVG_FONT_STACK =
  '"JetBrainsMono Nerd Font", "CascadiaMono Nerd Font", "MesloLGS NF", ui-monospace, monospace';

export const DEFAULT_FG = '#dee2ea';
export const DEFAULT_BG = '#11141c';
const PNG_SCALE = 2;
const WINDOW_SLACK_PX = 200;
const ANSI16 = ['#1e222a', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#abb2bf'];
const ANSI16_BRIGHT = ['#5c6370', '#f7768e', '#a6e3a1', '#f9e2af', '#89b4fa', '#cba6f7', '#89dceb', '#ffffff'];

const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const SGR_SPLIT_RE = /(\x1b\[[0-9;]*m)/;
const OTHER_ESC_RE = /\x1b(?!\[)[@-Z\\-_]?/g;
const CONTROL_RE = /[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f-\x9f\ufffe\uffff]|\p{Surrogate}/gu;

const NAME_CHARS = `[^\\\\/\\s"'<>|│┃║:*?,;()]+`;
/**
 * A personal home directory on Windows, macOS, Linux, or a WSL mount. Group 1 is the account name.
 * A name with spaces (`C:\Users\Mary Jane\`) only matches when a path separator follows it.
 */
export const HOME_PATH_RE = new RegExp(
  `(?:(?:\\b[A-Za-z]:|/mnt/[a-z])?[\\\\/]+Users[\\\\/]+|/home/)(${NAME_CHARS}(?: ${NAME_CHARS}){0,2}(?=[\\\\/])|${NAME_CHARS})`,
  'g'
);

const segmenter = new Intl.Segmenter();

function color256(n) {
  if (!Number.isInteger(n) || n < 0 || n > 255) return null;
  if (n < 8) return ANSI16[n];
  if (n < 16) return ANSI16_BRIGHT[n - 8];
  const hex = (v) => v.toString(16).padStart(2, '0');
  if (n >= 232) return `#${hex(8 + (n - 232) * 10).repeat(3)}`;
  const i = n - 16;
  const level = (v) => hex(v === 0 ? 0 : 55 + v * 40);
  return `#${level(Math.floor(i / 36))}${level(Math.floor(i / 6) % 6)}${level(i % 6)}`;
}

function applySgr(style, params) {
  const codes = params ? params.split(';').map(Number) : [0];
  let next = { ...style };
  for (let i = 0; i < codes.length; i++) {
    const n = codes[i];
    if (n === 0) next = {};
    else if (n === 1) next.bold = true;
    else if (n === 2) next.dim = true;
    else if (n === 4) next.underline = true;
    else if (n === 7) next.inverse = true;
    else if (n === 22) next.bold = next.dim = false;
    else if (n === 24) next.underline = false;
    else if (n === 27) next.inverse = false;
    else if (n === 39) next.fg = null;
    else if (n === 49) next.bg = null;
    else if (n >= 30 && n <= 37) next.fg = ANSI16[n - 30];
    else if (n >= 90 && n <= 97) next.fg = ANSI16_BRIGHT[n - 90];
    else if (n >= 40 && n <= 47) next.bg = ANSI16[n - 40];
    else if (n >= 100 && n <= 107) next.bg = ANSI16_BRIGHT[n - 100];
    else if (n === 38 || n === 48) {
      const key = n === 38 ? 'fg' : 'bg';
      if (codes[i + 1] === 5) {
        next[key] = color256(codes[i + 2]);
        i += 2;
      } else if (codes[i + 1] === 2) {
        const rgb = codes.slice(i + 2, i + 5).map((v) => Math.max(0, Math.min(255, v | 0)));
        next[key] = `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
        i += 4;
      }
    }
  }
  return next;
}

/** @returns {Array<Array<{ ch: string, width: number, style: any }>>} one cell list per row */
export function parseCells(ansi) {
  const cleaned = String(ansi ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(OSC_RE, '')
    .replace(CSI_RE, (seq) => (/^\x1b\[[0-9;]*m$/.test(seq) ? seq : ''))
    .replace(OTHER_ESC_RE, '')
    .replace(CONTROL_RE, '')
    .replace(/\t/g, ' ');
  const lines = [[]];
  let style = {};
  for (const part of cleaned.split(SGR_SPLIT_RE)) {
    if (part.startsWith('\x1b[')) {
      style = applySgr(style, part.slice(2, -1));
      continue;
    }
    for (const { segment } of segmenter.segment(part)) {
      if (segment === '\n') {
        lines.push([]);
        continue;
      }
      const line = lines[lines.length - 1];
      const width = visibleLength(segment);
      if (width === 0 && line.length > 0) line[line.length - 1].ch += segment;
      else line.push({ ch: segment, width, style });
    }
  }
  return lines.map(redactCellLine);
}

/**
 * Replace each home directory with `~` and pad after the rest of the path, so every border to the
 * right stays on its column.
 */
function redactCellLine(cells) {
  const text = cells.map((cell) => cell.ch).join('');
  const matches = [...text.matchAll(HOME_PATH_RE)];
  if (matches.length === 0) return cells;
  const cellAt = [];
  cells.forEach((cell, i) => {
    for (let k = 0; k < cell.ch.length; k++) cellAt.push(i);
  });
  const out = cells.slice();
  for (const m of matches.reverse()) {
    const start = cellAt[m.index];
    const end = cellAt[m.index + m[0].length - 1] + 1;
    const removed = out.slice(start, end).reduce((sum, cell) => sum + cell.width, 0);
    let tokenEnd = end;
    while (tokenEnd < out.length && !/^[\s│┃║|]/.test(out[tokenEnd].ch)) tokenEnd++;
    const pad = Array.from({ length: Math.max(0, removed - 1) }, () => ({ ch: ' ', width: 1, style: out[end - 1].style }));
    out.splice(tokenEnd, 0, ...pad);
    out.splice(start, end - start, { ch: '~', width: 1, style: out[start].style });
  }
  return out;
}

/** Plain text with home directories replaced by `~`, keeping each row's width. */
export function redactHomePaths(text) {
  return parseCells(text)
    .map((line) => line.map((cell) => cell.ch).join(''))
    .join('\n');
}

function escapeXml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function resolveColors(style, defaults) {
  const fg = style.fg || null;
  const bg = style.bg || null;
  return style.inverse ? { fg: bg || defaults.bg, bg: fg || defaults.fg } : { fg, bg };
}

/** Group consecutive same-style cells; a wide cell is always its own run so it stays on the grid. */
function toRuns(line) {
  const runs = [];
  let col = 0;
  for (const cell of line) {
    const last = runs[runs.length - 1];
    if (last && last.style === cell.style && cell.width === 1 && !last.wide) {
      last.text += cell.ch;
      last.width += 1;
    } else {
      runs.push({ col, text: cell.ch, width: cell.width, style: cell.style, wide: cell.width !== 1 });
    }
    col += cell.width;
  }
  return runs;
}

/** Inline-styled `<span>` markup for use inside a `<pre>`. */
export function ansiToHtml(ansi, opts = {}) {
  const defaults = { fg: opts.foreground || DEFAULT_FG, bg: opts.background || DEFAULT_BG };
  return parseCells(ansi)
    .map((line) =>
      toRuns(line)
        .map(({ text, style }) => {
          const { fg, bg } = resolveColors(style, defaults);
          const css = [
            fg && `color:${fg}`,
            bg && `background:${bg}`,
            style.bold && 'font-weight:700',
            style.dim && 'opacity:0.72',
            style.underline && 'text-decoration:underline',
          ].filter(Boolean);
          return css.length ? `<span style="${css.join(';')}">${escapeXml(text)}</span>` : escapeXml(text);
        })
        .join('')
    )
    .join('\n');
}

function layoutSvg(ansi, opts) {
  const fontSize = Number(opts.fontSize) > 0 ? Number(opts.fontSize) : 14;
  const cellW = fontSize * 0.6;
  const lineH = Math.round(fontSize * 1.25);
  const pad = 12;
  // A caller with its own hard bound (tape animation) may raise the live-capture limit.
  const { maxCols, maxRows } = opts.limits || REMOTE_RESIZE_LIMITS;
  const tooLarge = () =>
    Object.assign(new Error(`Screen content exceeds the ${maxCols}x${maxRows} capture limit.`), {
      code: 'CAPTURE_TOO_LARGE',
      hint: 'Shrink the session first with `hm remote resize <cols> <rows>`.',
    });
  const text = String(ansi ?? '');
  if (text.length > MAX_FRAME_CHARS) throw tooLarge();
  // Cheap size check first: parsing and redacting cells is the expensive part. A cell can be several
  // code units (emoji, combining marks), hence the slack.
  const rough = stripAnsi(text).replace(/\r\n?/g, '\n').split('\n');
  while (rough.length > 1 && !rough[rough.length - 1]) rough.pop();
  if (rough.length > maxRows || rough.some((line) => line.length > maxCols * 32)) throw tooLarge();
  const lines = parseCells(text);
  while (lines.length > 1 && lines[lines.length - 1].length === 0) lines.pop();
  const widest = lines.reduce((max, line) => Math.max(max, line.reduce((s, c) => s + c.width, 0)), 0);
  if (lines.length > maxRows || widest > maxCols) throw tooLarge();
  const cols = Math.min(maxCols, Math.max(1, Number(opts.cols) || 0, widest));
  const rows = Math.min(maxRows, Math.max(1, Number(opts.rows) || 0, lines.length));
  return {
    lines,
    fontSize,
    cellW,
    lineH,
    pad,
    width: Math.ceil(cols * cellW + pad * 2),
    height: rows * lineH + pad * 2,
  };
}

export function renderAnsiToSvg(ansi, opts = {}) {
  const defaults = { fg: opts.foreground || DEFAULT_FG, bg: opts.background || DEFAULT_BG };
  const { lines, fontSize, cellW, lineH, pad, width, height } = layoutSvg(ansi, opts);
  const px = (n) => Number(n.toFixed(2));
  const rects = [];
  const texts = [];
  lines.forEach((line, row) => {
    const top = pad + row * lineH;
    for (const run of toRuns(line)) {
      const { fg, bg } = resolveColors(run.style, defaults);
      const x = px(pad + run.col * cellW);
      const w = px(run.width * cellW);
      if (bg) rects.push(`<rect x="${x}" y="${top}" width="${w}" height="${lineH}" fill="${bg}"/>`);
      if (!run.text.trim() && !run.style.underline) continue;
      const attrs = [
        `x="${x}"`,
        `y="${px(top + fontSize)}"`,
        `textLength="${w}"`,
        'lengthAdjust="spacingAndGlyphs"',
        fg && `fill="${fg}"`,
        run.style.bold && 'font-weight="700"',
        run.style.dim && 'opacity="0.72"',
        run.style.underline && 'text-decoration="underline"',
      ].filter(Boolean);
      // No-break spaces: browsers collapse ordinary spaces in SVG text, which would stretch the glyphs.
      texts.push(`<text ${attrs.join(' ')}>${escapeXml(run.text).replace(/ /g, '\u00a0')}</text>`);
    }
  });
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="${defaults.bg}"/>`,
    ...rects,
    `<g style="font-variant-ligatures:none" font-family='${SVG_FONT_STACK}' font-size="${fontSize}" fill="${defaults.fg}">`,
    ...texts,
    '</g>',
    '</svg>',
    '',
  ].join('\n');
}

function browserCandidates(env, platform) {
  if (platform === 'darwin') {
    return [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }
  if (platform === 'win32') {
    const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
    return roots.flatMap((root) => [
      path.win32.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]);
  }
  const dirs = String(env.PATH || '').split(':').filter((d) => path.isAbsolute(d));
  const names = ['microsoft-edge', 'google-chrome', 'chromium', 'chromium-browser'];
  return names.flatMap((name) => dirs.map((dir) => path.join(dir, name)));
}

/** Local Edge/Chrome/Chromium path, or `null`. `HM_BROWSER_PATH` overrides discovery. */
export function findLocalBrowser({ env = process.env, platform = process.platform } = {}) {
  const override = env.HM_BROWSER_PATH;
  const candidates = override ? [override] : browserCandidates(env, platform);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

/** @param {any[]} parts */
const concatBytes = (parts) => Buffer.concat(parts);

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const body = concatBytes([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body), 0);
  return concatBytes([length, body, checksum]);
}

/**
 * Keep the top `height` rows of an 8-bit non-interlaced RGB/RGBA PNG. PNG row filters only look
 * upward, so dropping trailing rows needs no re-filtering. Other inputs are returned unchanged.
 */
export function cropPngHeight(png, height) {
  const chunks = [];
  for (let at = 8; at + 12 <= png.length; ) {
    const length = png.readUInt32BE(at);
    chunks.push({ type: png.toString('latin1', at + 4, at + 8), data: png.subarray(at + 8, at + 8 + length) });
    at += length + 12;
  }
  const ihdr = chunks.find((c) => c.type === 'IHDR')?.data;
  const channels = { 2: 3, 6: 4 }[ihdr?.[9]];
  if (!ihdr || ihdr.length < 13 || ihdr[8] !== 8 || !channels || ihdr[12] !== 0) return png;
  if (!(height > 0 && height < ihdr.readUInt32BE(4))) return png;
  const fullWidth = ihdr.readUInt32BE(0);
  const fullHeight = ihdr.readUInt32BE(4);
  const undecodable = (why) =>
    Object.assign(new Error(`Browser did not produce a usable PNG (${why}).`), {
      code: 'PNG_RENDER_FAILED',
      hint: 'Save an SVG instead (`--out screen.svg`).',
    });
  if (fullWidth > MAX_PNG_SIDE || fullHeight > MAX_PNG_SIDE) throw undecodable('image too large');
  const stride = fullWidth * channels + 1;
  let pixels;
  try {
    pixels = zlib.inflateSync(concatBytes(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data)), {
      maxOutputLength: Math.max(1, stride * fullHeight),
    });
  } catch {
    throw undecodable('pixel data is corrupt or oversized');
  }
  const header = Buffer.from(ihdr);
  header.writeUInt32BE(height, 4);
  return concatBytes([
    png.subarray(0, 8),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(pixels.subarray(0, stride * height))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Read the browser's screenshot through one descriptor; null when missing, oversized, or not a regular file. */
function readScreenshot(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    return stat.isFile() && stat.size <= MAX_PNG_BYTES ? fs.readFileSync(fd) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Rasterize a frame with a locally installed headless browser.
 *
 * @feature remote-control
 * @feature subprocess
 * @boundary Launches a locally installed Edge/Chromium without a shell, on a private temporary profile, to rasterize an already home-path-redacted screen capture.
 */
export async function renderAnsiToPng(ansi, outPath, opts = {}) {
  const browser = opts.browserPath !== undefined ? opts.browserPath : findLocalBrowser();
  if (!browser) {
    throw Object.assign(new Error('No local Edge or Chromium browser found for PNG output.'), {
      code: 'NO_BROWSER',
      hint: 'Save an SVG instead (`--out screen.svg`), or set HM_BROWSER_PATH to a Chromium-based browser.',
    });
  }
  const scale = Number.isFinite(opts.scale) && opts.scale > 0 && opts.scale <= 4 ? opts.scale : PNG_SCALE;
  const expectedHash = opts.expectedHash === undefined ? readFileHash(outPath) : opts.expectedHash;
  const svg = renderAnsiToSvg(ansi, opts);
  const { width, height } = layoutSvg(ansi, opts);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-shot-'));
  try {
    const htmlPath = path.join(tmpDir, 'frame.html');
    const pngPath = path.join(tmpDir, 'frame.png');
    fs.writeFileSync(htmlPath, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden;background:${DEFAULT_BG}}svg{display:block}</style>${svg}`, {
      mode: 0o600,
    });
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--hide-scrollbars',
      `--user-data-dir=${path.join(tmpDir, 'profile')}`,
      `--force-device-scale-factor=${scale}`,
      // Headless Chromium's viewport is shorter than its window, so over-size it and crop after.
      `--window-size=${width},${height + WINDOW_SLACK_PX}`,
      `--screenshot=${pngPath}`,
      pathToFileURL(htmlPath).href,
    ];
    const failure = await new Promise((resolve) => {
      const child = spawn(browser, args, {
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
        timeout: opts.timeoutMs || 25_000,
        killSignal: 'SIGKILL',
        signal: opts.signal || undefined,
      });
      child.once('error', (err) => resolve(err.message));
      child.once('exit', (code, sig) => resolve(code === 0 ? null : `exit ${code ?? sig}`));
    });
    // Some browser builds linger after writing the screenshot; a complete file still counts.
    const png = readScreenshot(pngPath);
    if (!png || png.subarray(1, 4).toString() !== 'PNG') {
      throw Object.assign(new Error(`Browser did not produce a PNG (${failure || 'no output file'}).`), {
        code: 'PNG_RENDER_FAILED',
        hint: 'Save an SVG instead (`--out screen.svg`).',
      });
    }
    const outPng = cropPngHeight(png, Math.round(height * scale));
    writeFileAtomic(outPath, outPng, { mode: 0o600, expectedHash, tmpPrefix: '.hm-remote-shot' });
    return outPng;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch { /* best-effort temp render dir cleanup */ }
  }
}
