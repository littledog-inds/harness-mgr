#!/usr/bin/env node
// Generates authentic, pixel-accurate PNG screenshots of the actual `hm` TUI
// directly from `renderFrame()` ANSI output via headless Microsoft Edge / Chromium,
// and writes an OS/font-independent sidecar (`docs/images/.screenshots-meta.json`)
// recording `{ version, ansiSha256 }` for deterministic freshness verification.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  getIconMode,
  getTheme,
  getTruecolorOverride,
  isColorEnabled,
  setColorEnabled,
  setIconMode,
  setTheme,
  setTruecolorOverride,
} from '../src/ansi.js';
import { getAppVersion } from '../src/app-version.js';
import { writeFileAtomic } from '../src/fs-safe.js';
import { cropPngHeight, findLocalBrowser } from '../src/remote/ansi-render.js';
import { BUILTIN_THEMES } from '../src/themes.js';
import { renderFrame } from '../src/tui.js';
import { isInsideDir } from './external-tool.mjs';
import { buildSampleState } from './lib/sample-state.mjs';
import { decodePngPixels, readPngMetadata } from './lib/ux-gallery-jev-core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

export const SCREENSHOTS_DIR_REL = 'docs/images';
export const SCREENSHOTS_META_REL = 'docs/images/.screenshots-meta.json';
export const SCREENSHOT_FILES = Object.freeze([
  'screenshot-discover.png',
  'screenshot-doctor.png',
  'screenshot-ecosystem.png',
  'screenshot-installed.png',
  'screenshot-simple-popup.png',
  'screenshot-themes.png',
]);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SCREENSHOT_GLOB_RE = /^screenshot-.+\.png$/i;
const SCALE = 2;
const WINDOW_SLACK_PX = 200;

function sha256Hex(data) {
  return typeof data === 'string'
    ? crypto.createHash('sha256').update(data, 'utf8').digest('hex')
    : crypto.createHash('sha256').update(data).digest('hex');
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Exact ANSI SGR truecolor/16-color parser -> HTML spans preserving every cell faithfully.
 * Strips OSC 8 hyperlink wrappers before SGR parsing so URLs render cleanly.
 */
function ansiToHtml(ansi) {
  const cleaned = String(ansi || '').replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  const regex = /\x1b\[([0-9;]*)m/g;
  let fg = null;
  let bg = null;
  let bold = false;
  let dim = false;
  let underline = false;
  let inverse = false;

  const openSpan = () => {
    const styles = [];
    const effFg = inverse ? bg || '#13161e' : fg;
    const effBg = inverse ? fg || '#dee2ea' : bg;
    if (effFg) styles.push(`color:${effFg}`);
    if (effBg) styles.push(`background:${effBg}`);
    if (bold) styles.push('font-weight:700');
    if (dim) styles.push('opacity:0.72');
    if (underline) styles.push('text-decoration:underline');
    return styles.length ? `<span style="${styles.join(';')}">` : '';
  };

  let out = '';
  let lastIdx = 0;
  let m;
  while ((m = regex.exec(cleaned)) !== null) {
    const chunk = cleaned.slice(lastIdx, m.index);
    if (chunk) {
      const open = openSpan();
      out += open ? `${open}${escapeHtml(chunk)}</span>` : escapeHtml(chunk);
    }
    const codes = m[1] ? m[1].split(';').map(Number) : [0];
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) {
        fg = null; bg = null; bold = false; dim = false; underline = false; inverse = false;
      } else if (c === 1) bold = true;
      else if (c === 2) dim = true;
      else if (c === 4) underline = true;
      else if (c === 7) inverse = true;
      else if (c === 22) { bold = false; dim = false; }
      else if (c === 24) underline = false;
      else if (c === 27) inverse = false;
      else if (c === 39) fg = null;
      else if (c === 49) bg = null;
      else if (c >= 30 && c <= 37) {
        const ansi16Map = ['#1e222a', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#abb2bf'];
        fg = ansi16Map[c - 30];
      } else if (c >= 90 && c <= 97) {
        const ansi16Bright = ['#5c6370', '#f7768e', '#a6e3a1', '#f9e2af', '#89b4fa', '#cba6f7', '#89dceb', '#ffffff'];
        fg = ansi16Bright[c - 90];
      } else if (c === 38 && codes[i + 1] === 2) {
        fg = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`;
        i += 4;
      } else if (c === 48 && codes[i + 1] === 2) {
        bg = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`;
        i += 4;
      }
    }
    lastIdx = regex.lastIndex;
  }
  const tail = cleaned.slice(lastIdx);
  if (tail) {
    const open = openSpan();
    out += open ? `${open}${escapeHtml(tail)}</span>` : escapeHtml(tail);
  }
  return out;
}

function buildTerminalHtml({ ansi: ansiFrame, title: windowTitle, bgHex, heightPx }) {
  const htmlBody = ansiToHtml(ansiFrame);
  const regFont = 'C:/Windows/Fonts/JetBrainsMonoNerdFont-Regular.ttf';
  const boldFont = 'C:/Windows/Fonts/JetBrainsMonoNerdFont-Bold.ttf';
  const fontFaceCss =
    fs.existsSync(regFont)
      ? `@font-face { font-family: "HMJetBrainsNF"; src: url("file:///${regFont}") format("truetype"); font-weight: 400; }
         ${fs.existsSync(boldFont) ? `@font-face { font-family: "HMJetBrainsNF"; src: url("file:///${boldFont}") format("truetype"); font-weight: 700; }` : ''}`
      : '';
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  ${fontFaceCss}
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: #0a0c10;
    width: 100%;
    height: ${heightPx}px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: "HMJetBrainsNF", "JetBrainsMono Nerd Font", "JetBrainsMono NF", "Cascadia Mono", "Consolas", monospace;
    overflow: hidden;
  }
  .window {
    background: ${bgHex};
    border: 1px solid #2b3140;
    border-radius: 12px;
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
    overflow: hidden;
    display: inline-block;
  }
  .titlebar {
    height: 34px;
    background: #181c26;
    border-bottom: 1px solid #252a37;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 14px;
    font-family: "Segoe UI", system-ui, sans-serif;
    font-size: 12px;
    color: #9aa2b1;
  }
  .dots { display: flex; gap: 7px; }
  .dot { width: 11px; height: 11px; border-radius: 50%; }
  .dot.r { background: #e06c75; }
  .dot.y { background: #e5a93c; }
  .dot.g { background: #7ec699; }
  .term {
    padding: 12px 16px 14px 16px;
    font-family: "HMJetBrainsNF", "JetBrainsMono Nerd Font", "JetBrainsMono NF", "Cascadia Mono", "Consolas", monospace;
    font-size: 13.5px;
    line-height: 1.2;
    color: #dee2ea;
    white-space: pre;
    font-variant-ligatures: none;
  }
</style>
</head>
<body>
  <div class="window">
    <div class="titlebar">
      <div class="dots"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span></div>
      <div>${escapeHtml(windowTitle)}</div>
      <div style="width:48px"></div>
    </div>
    <pre class="term">${htmlBody}</pre>
  </div>
</body>
</html>`;
}

// Chrome can wrap the top of the viewport onto the bottom of the PNG (#1359).
// Compare decoded full rows so differing PNG filters and matching hashes don't hide it.
function checkScreenshotPixels(bytes, file) {
  const { width, height, channels, pixels } = decodePngPixels(readPngMetadata(bytes));
  const data = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  const stride = width * channels;
  // The smallest reported strip was 12 rows. Ignore identical solid margins.
  for (let rows = Math.floor(height / 2); rows >= 12; rows--) {
    const top = data.subarray(0, stride * rows);
    if (!top.equals(data.subarray(-top.length))) continue;
    if (top.subarray(channels).equals(top.subarray(0, -channels))) break;
    throw new Error(`${file}: repeated top strip at the bottom (${rows} rows). Regenerate the screenshots.`);
  }
}

/** Keep the fixed CSS frame and discard the browser's extra viewport space. */
export function finishScreenshot(bytes, { widthPx, heightPx, file }) {
  const meta = readPngMetadata(bytes);
  if (!meta || meta.width !== widthPx * SCALE || meta.height < heightPx * SCALE) {
    throw new Error(`Invalid or undersized browser screenshot for ${file}`);
  }
  const png = cropPngHeight(bytes, heightPx * SCALE);
  checkScreenshotPixels(png, file);
  return png;
}

function renderPng(browserPath, frame, outPng) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-shot-'));
  const tmpHtml = path.join(tmpDir, 'frame.html');
  const tmpPng = path.join(tmpDir, 'out.png');
  const profileDir = path.join(tmpDir, 'profile');
  try {
    fs.writeFileSync(tmpHtml, buildTerminalHtml(frame), { mode: 0o600 });
    execFileSync(
      browserPath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--hide-scrollbars',
        `--user-data-dir=${profileDir}`,
        `--force-device-scale-factor=${SCALE}`,
        // Chrome's usable viewport can be shorter than its window on macOS.
        `--window-size=${frame.widthPx},${frame.heightPx + WINDOW_SLACK_PX}`,
        `--screenshot=${tmpPng}`,
        pathToFileURL(tmpHtml).href,
      ],
      { stdio: 'pipe', windowsHide: true, timeout: 25000, shell: false }
    );
    const bytes = finishScreenshot(fs.readFileSync(tmpPng), frame);
    writeFileAtomic(outPng, bytes, { mode: 0o644, tmpPrefix: '.hm-shot-png' });
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup after headless screenshot capture.
    }
  }
}

/**
 * Render all six deterministic screenshot ANSI frames and return their SHA-256 digests.
 * Restores previous color, icon, and theme globals before returning so callers (such as
 * unit tests or `check-release.mjs`) observe no side effects.
 *
 * @param {{ version?: string }} [opts]
 */
export function renderScreenshotFrames(opts = {}) {
  const version = typeof opts.version === 'string' && opts.version.trim() ? opts.version.trim() : getAppVersion();
  const prevColor = isColorEnabled();
  const prevTruecolor = getTruecolorOverride();
  const prevIcons = getIconMode();
  const prevThemeId = getTheme()?.id || 'copper-slate';

  try {
    setColorEnabled(true);
    setTruecolorOverride(true);
    // Keep the same frame on capture hosts without a patched icon font.
    setIconMode('unicode');

    const frames = [];

    // 1. Hero Screenshot: Full View Installed (Copper Slate, 4 tabs, telemetry chips, split Inspector)
    setTheme('copper-slate');
    const state1 = buildSampleState({ viewMode: 'full', themeId: 'copper-slate', appVersion: version });
    const ansi1 = renderFrame(state1, 120, 28, {});
    frames.push({
      file: 'screenshot-installed.png',
      ansi: ansi1,
      ansiSha256: sha256Hex(ansi1),
      title: 'Windows Terminal — hm (Full View · Installed · Copper Slate)',
      bgHex: '#12151d',
      widthPx: 1080,
      heightPx: 565,
    });

    // 2. Simple View + Centered Detail Popup Screenshot (Default Simple View, 2 tabs, dimmed backdrop + drop shadow)
    setTheme('copper-slate');
    const stateSimple = {
      ...buildSampleState({ viewMode: 'simple', themeId: 'copper-slate', appVersion: version }),
      detailPopup: { scroll: 0 },
    };
    const ansiSimple = renderFrame(stateSimple, 120, 28, {});
    frames.push({
      file: 'screenshot-simple-popup.png',
      ansi: ansiSimple,
      ansiSha256: sha256Hex(ansiSimple),
      title: 'Windows Terminal — hm (Simple View · Detail Popup)',
      bgHex: '#12151d',
      widthPx: 1080,
      heightPx: 565,
    });

    // 3. Discover 3-Pane App-Store Screenshot (Full View, sorted by Trending)
    setTheme('copper-slate');
    const state3 = {
      ...buildSampleState({ viewMode: 'full', themeId: 'copper-slate', appVersion: version }),
      tab: 1,
      selected: [0, 1, 0, 0],
      discoverLimit: 0,
      discoverHideInstalled: false,
      tabFilter: { installed: 'all', discover: 'all', doctor: 'all', ecosystem: 'all' },
      tabSort: { installed: 'default', discover: 'trending', doctor: 'severity', ecosystem: 'type' },
    };
    const ansi3 = renderFrame(state3, 140, 28, {});
    frames.push({
      file: 'screenshot-discover.png',
      ansi: ansi3,
      ansiSha256: sha256Hex(ansi3),
      title: 'Windows Terminal — hm (Discover · 3-Pane App Store)',
      bgHex: '#12151d',
      widthPx: 1240,
      heightPx: 565,
    });

    // 4. Doctor Tab Screenshot: Full View Doctor (tiered findings + Inspector details)
    setTheme('copper-slate');
    const stateDoctor = {
      ...buildSampleState({ viewMode: 'full', themeId: 'copper-slate', appVersion: version }),
      tab: 2,
      selected: [0, 0, 0, 0],
      tabFilter: { installed: 'all', discover: 'all', doctor: 'all', ecosystem: 'all' },
      tabSort: { installed: 'default', discover: 'trending', doctor: 'severity', ecosystem: 'type' },
    };
    const ansiDoctor = renderFrame(stateDoctor, 120, 28, {});
    frames.push({
      file: 'screenshot-doctor.png',
      ansi: ansiDoctor,
      ansiSha256: sha256Hex(ansiDoctor),
      title: 'Windows Terminal — hm (Doctor · Tiered Findings & Inspector)',
      bgHex: '#12151d',
      widthPx: 1080,
      heightPx: 565,
    });

    // 5. Ecosystem Tab Screenshot: Full View Ecosystem (MCP servers, Skills, Hooks, LSPs)
    setTheme('copper-slate');
    const stateEcosystem = {
      ...buildSampleState({ viewMode: 'full', themeId: 'copper-slate', appVersion: version }),
      tab: 3,
      selected: [0, 0, 0, 0],
      tabFilter: { installed: 'all', discover: 'all', doctor: 'all', ecosystem: 'all' },
      tabSort: { installed: 'default', discover: 'trending', doctor: 'severity', ecosystem: 'type' },
    };
    const ansiEcosystem = renderFrame(stateEcosystem, 120, 28, {});
    frames.push({
      file: 'screenshot-ecosystem.png',
      ansi: ansiEcosystem,
      ansiSha256: sha256Hex(ansiEcosystem),
      title: 'Windows Terminal — hm (Ecosystem · MCP, Skills, Hooks & LSPs)',
      bgHex: '#12151d',
      widthPx: 1080,
      heightPx: 565,
    });

    // 6. Theme Selector Screenshot: Live built-in theme selector (Catppuccin Mocha preview over dimmed backdrop)
    setTheme('catppuccin-mocha');
    const state4 = {
      ...buildSampleState({ viewMode: 'full', themeId: 'catppuccin-mocha', appVersion: version }),
      themeModal: {
        themes: BUILTIN_THEMES,
        selected: 1,
        originalThemeId: 'copper-slate',
      },
    };
    const ansi4 = renderFrame(state4, 120, 28, {});
    frames.push({
      file: 'screenshot-themes.png',
      ansi: ansi4,
      ansiSha256: sha256Hex(ansi4),
      title: 'Windows Terminal — hm (Theme Selector · Catppuccin Mocha)',
      bgHex: '#1e1e2e',
      widthPx: 1080,
      heightPx: 565,
    });

    const sortedFrames = [...frames].sort((a, b) => a.file.localeCompare(b.file));
    const combinedHash = sha256Hex(sortedFrames.map((f) => `${f.file}:${f.ansiSha256}`).join('\n'));
    return { version, ansiSha256: combinedHash, frames };
  } finally {
    setColorEnabled(prevColor);
    setTruecolorOverride(prevTruecolor);
    setIconMode(prevIcons);
    setTheme(prevThemeId);
  }
}

/**
 * Build the deterministic sidecar payload written to `docs/images/.screenshots-meta.json`.
 * When `repoRoot` is supplied, also records `pngSha256` for each PNG in `docs/images/`.
 *
 * @param {{ version?: string, repoRoot?: string, pngHashes?: Record<string, string> }} [opts]
 */
export function buildScreenshotsMeta(opts = {}) {
  const rendered = renderScreenshotFrames(opts);
  const screenshots = {};
  for (const frame of [...rendered.frames].sort((a, b) => a.file.localeCompare(b.file))) {
    let pngSha256 = opts.pngHashes?.[frame.file];
    if (!pngSha256 && opts.repoRoot) {
      const absPng = path.join(path.resolve(opts.repoRoot), SCREENSHOTS_DIR_REL, frame.file);
      try {
        pngSha256 = sha256Hex(fs.readFileSync(absPng));
      } catch {
        pngSha256 = undefined;
      }
    }
    screenshots[frame.file] = {
      version: rendered.version,
      ansiSha256: frame.ansiSha256,
      ...(pngSha256 ? { pngSha256 } : {}),
    };
  }
  return {
    version: rendered.version,
    ansiSha256: rendered.ansiSha256,
    screenshots,
  };
}

/**
 * Verify that every `docs/images/screenshot-*.png` exists, is a valid PNG inside the repo,
 * matches the current `package.json` version in `docs/images/.screenshots-meta.json`, and
 * matches the freshly rendered deterministic ANSI frame hashes.
 *
 * @param {string} [repoRoot]
 * @param {{
 *   version?: string,
 *   renderFrames?: (opts: { version: string }) => { version: string, ansiSha256: string, frames: Array<{ file: string, ansiSha256: string }> },
 * }} [opts]
 */
export function checkScreenshotsFreshness(repoRoot = ROOT, opts = {}) {
  const absRoot = path.resolve(repoRoot);
  let realRoot;
  try {
    realRoot = fs.realpathSync.native(absRoot);
  } catch {
    realRoot = absRoot;
  }

  const errors = [];
  let version = typeof opts.version === 'string' && opts.version.trim() ? opts.version.trim() : '';
  if (!version) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(absRoot, 'package.json'), 'utf8'));
      version = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
    } catch (err) {
      errors.push(`screenshots: failed to read package.json (${err.message})`);
      return { ok: false, count: 0, version: '', errors };
    }
  }

  const imagesDir = path.join(absRoot, SCREENSHOTS_DIR_REL);
  let dirEntries = [];
  try {
    dirEntries = fs.readdirSync(imagesDir, { withFileTypes: true });
  } catch (err) {
    errors.push(`screenshots: cannot read ${SCREENSHOTS_DIR_REL} (${err.message})`);
    return { ok: false, count: 0, version, errors };
  }

  const expectedSet = new Set(SCREENSHOT_FILES);
  const dirEntryByName = new Map(dirEntries.map((entry) => [entry.name, entry]));
  const actualPngs = dirEntries
    .filter((entry) => SCREENSHOT_GLOB_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort();

  for (const actual of actualPngs) {
    if (!expectedSet.has(actual)) {
      errors.push(
        `screenshots: unexpected screenshot "${SCREENSHOTS_DIR_REL}/${actual}" is not tracked by scripts/capture-screenshot.mjs`
      );
    }
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const actualPngHashes = new Map();

  for (const file of SCREENSHOT_FILES) {
    if (dirEntryByName.get(file)?.isSymbolicLink()) {
      errors.push(`screenshots: ${SCREENSHOTS_DIR_REL}/${file} must be a regular file (symlink refused)`);
      continue;
    }
    const absFile = path.join(imagesDir, file);
    let realFile;
    try {
      realFile = fs.realpathSync.native(absFile);
    } catch {
      errors.push(`screenshots: missing ${SCREENSHOTS_DIR_REL}/${file} (run "node scripts/capture-screenshot.mjs")`);
      continue;
    }
    if (!isInsideDir(realFile, realRoot)) {
      errors.push(`screenshots: ${SCREENSHOTS_DIR_REL}/${file} resolves outside repository root`);
      continue;
    }
    let fd = null;
    try {
      fd = fs.openSync(absFile, openFlags);
      const st = fs.fstatSync(fd);
      if (!st.isFile()) {
        errors.push(`screenshots: ${SCREENSHOTS_DIR_REL}/${file} must be a regular file`);
        continue;
      }
      if (st.size < PNG_MAGIC.length) {
        errors.push(`screenshots: ${SCREENSHOTS_DIR_REL}/${file} is empty or truncated`);
        continue;
      }
      const bytes = fs.readFileSync(fd);
      if (!bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
        errors.push(`screenshots: ${SCREENSHOTS_DIR_REL}/${file} does not have a valid PNG header`);
      } else {
        actualPngHashes.set(file, sha256Hex(bytes));
        try {
          checkScreenshotPixels(bytes, file);
        } catch (err) {
          errors.push(`screenshots: ${SCREENSHOTS_DIR_REL}/${file} failed pixel check (${err.message})`);
        }
      }
    } catch (err) {
      if (err?.code === 'ELOOP') {
        errors.push(`screenshots: ${SCREENSHOTS_DIR_REL}/${file} must be a regular file (symlink refused)`);
      } else {
        errors.push(`screenshots: failed to read ${SCREENSHOTS_DIR_REL}/${file} (${err.message})`);
      }
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close failure on read-only PNG descriptor.
        }
      }
    }
  }

  const metaPath = path.join(absRoot, SCREENSHOTS_META_REL);
  let meta = null;
  let metaFd = null;
  if (dirEntryByName.get(path.basename(SCREENSHOTS_META_REL))?.isSymbolicLink()) {
    errors.push(`screenshots: ${SCREENSHOTS_META_REL} must be a regular file (symlink refused)`);
  } else {
    try {
      const realMeta = fs.realpathSync.native(metaPath);
      if (!isInsideDir(realMeta, realRoot)) {
        errors.push(`screenshots: ${SCREENSHOTS_META_REL} resolves outside repository root`);
      } else {
        metaFd = fs.openSync(metaPath, openFlags);
        const metaStat = fs.fstatSync(metaFd);
        if (!metaStat.isFile()) {
          errors.push(`screenshots: ${SCREENSHOTS_META_REL} must be a regular file`);
        } else {
          meta = JSON.parse(fs.readFileSync(metaFd, 'utf8'));
        }
      }
    } catch (err) {
      if (err?.code === 'ELOOP') {
        errors.push(`screenshots: ${SCREENSHOTS_META_REL} must be a regular file (symlink refused)`);
      } else {
        errors.push(
          `screenshots: missing or unreadable ${SCREENSHOTS_META_REL} (${err.message}); run "node scripts/capture-screenshot.mjs"`
        );
      }
    } finally {
      if (metaFd !== null) {
        try {
          fs.closeSync(metaFd);
        } catch {
          // Ignore close failure on read-only metadata descriptor.
        }
      }
    }
  }

  if (meta !== null) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      errors.push(`screenshots: ${SCREENSHOTS_META_REL} must contain a JSON object`);
    } else {
      if (meta.version !== version) {
        errors.push(
          `screenshots: ${SCREENSHOTS_META_REL} version is "${meta.version ?? ''}", expected "${version}" (refresh with "node scripts/capture-screenshot.mjs")`
        );
      }

      const fresh = (opts.renderFrames || renderScreenshotFrames)({ version });
      if (meta.ansiSha256 !== fresh.ansiSha256) {
        errors.push(
          `screenshots: ${SCREENSHOTS_META_REL} top-level ansiSha256 does not match freshly rendered ANSI frames (expected ${fresh.ansiSha256}, got ${meta.ansiSha256 ?? 'missing'}); refresh with "node scripts/capture-screenshot.mjs"`
        );
      }

      const entries = meta.screenshots && typeof meta.screenshots === 'object' && !Array.isArray(meta.screenshots)
        ? meta.screenshots
        : null;
      if (!entries) {
        errors.push(`screenshots: ${SCREENSHOTS_META_REL} is missing "screenshots" object`);
      } else {
        const freshByFile = new Map(fresh.frames.map((f) => [f.file, f]));
        for (const file of SCREENSHOT_FILES) {
          const rec = entries[file];
          const exp = freshByFile.get(file);
          if (!rec || typeof rec !== 'object') {
            errors.push(`screenshots: ${SCREENSHOTS_META_REL} is missing entry for "${file}"`);
            continue;
          }
          if (rec.version !== version) {
            errors.push(
              `screenshots: ${SCREENSHOTS_META_REL} entry "${file}" has version "${rec.version ?? ''}", expected "${version}"`
            );
          }
          if (exp && rec.ansiSha256 !== exp.ansiSha256) {
            errors.push(
              `screenshots: ${SCREENSHOTS_META_REL} entry "${file}" ansiSha256 is stale (expected ${exp.ansiSha256}, got ${rec.ansiSha256 ?? 'missing'}); refresh with "node scripts/capture-screenshot.mjs"`
            );
          }
          const actualPng = actualPngHashes.get(file);
          if (typeof rec.pngSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(rec.pngSha256)) {
            errors.push(
              `screenshots: ${SCREENSHOTS_META_REL} entry "${file}" is missing a valid pngSha256; refresh with "node scripts/capture-screenshot.mjs"`
            );
          } else if (actualPng && rec.pngSha256 !== actualPng) {
            errors.push(
              `screenshots: ${SCREENSHOTS_DIR_REL}/${file} PNG bytes do not match ${SCREENSHOTS_META_REL} pngSha256 (expected ${rec.pngSha256}, got ${actualPng}); refresh with "node scripts/capture-screenshot.mjs"`
            );
          }
        }
        for (const key of Object.keys(entries)) {
          if (!expectedSet.has(key)) {
            errors.push(`screenshots: ${SCREENSHOTS_META_REL} lists unknown screenshot "${key}"`);
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    count: SCREENSHOT_FILES.length,
    version,
    errors,
  };
}

function writeScreenshotsMeta(repoRoot, rendered) {
  const screenshots = {};
  for (const frame of [...rendered.frames].sort((a, b) => a.file.localeCompare(b.file))) {
    const absPng = path.join(repoRoot, SCREENSHOTS_DIR_REL, frame.file);
    const bytes = fs.readFileSync(absPng);
    checkScreenshotPixels(bytes, frame.file);
    screenshots[frame.file] = {
      version: rendered.version,
      ansiSha256: frame.ansiSha256,
      pngSha256: sha256Hex(bytes),
    };
  }
  const payload = {
    version: rendered.version,
    ansiSha256: rendered.ansiSha256,
    screenshots,
  };
  const metaPath = path.join(repoRoot, SCREENSHOTS_META_REL);
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  writeFileAtomic(metaPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o644, tmpPrefix: '.hm-shot-meta' });
  return metaPath;
}

function main(argv = process.argv.slice(2)) {
  let metaOnly = false;
  let force = false;
  let check = false;
  for (const arg of argv) {
    if (arg === '--meta-only') metaOnly = true;
    else if (arg === '--force') force = true;
    else if (arg === '--check') check = true;
    else if (arg === '-h' || arg === '--help') {
      console.log('Usage: node scripts/capture-screenshot.mjs [--check] [--meta-only [--force]]');
      return 0;
    } else {
      console.error(`Unknown argument "${arg}". Usage: node scripts/capture-screenshot.mjs [--check] [--meta-only [--force]]`);
      return 2;
    }
  }

  if (check) {
    const res = checkScreenshotsFreshness(ROOT);
    if (!res.ok) {
      for (const err of res.errors) console.error(`[screenshots] ${err}`);
      return 1;
    }
    console.log(`[screenshots] OK (${res.count} screenshots, v${res.version})`);
    return 0;
  }

  const docsDir = path.join(ROOT, SCREENSHOTS_DIR_REL);
  fs.mkdirSync(docsDir, { recursive: true });
  const rendered = renderScreenshotFrames();

  if (metaOnly) {
    const metaPath = path.join(ROOT, SCREENSHOTS_META_REL);
    let existing = null;
    try {
      existing = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    } catch {
      existing = null;
    }
    if (existing && existing.ansiSha256 && existing.ansiSha256 !== rendered.ansiSha256 && !force) {
      console.error(
        '[screenshots] Refusing --meta-only because the rendered ANSI frames changed without regenerating PNGs. Run "node scripts/capture-screenshot.mjs" (or pass --meta-only --force if PNGs were already refreshed externally).'
      );
      return 1;
    }
  } else {
    const browser = findLocalBrowser();
    if (!browser) {
      console.error('Could not find Microsoft Edge, Chrome, or Chromium for screenshot rendering (set HM_BROWSER_PATH to override).');
      return 1;
    }
    for (const frame of rendered.frames) {
      const outPng = path.join(docsDir, frame.file);
      renderPng(browser, frame, outPng);
      console.log(`Generated ${outPng}`);
    }
  }

  const metaPath = writeScreenshotsMeta(ROOT, rendered);
  console.log(`Wrote ${metaPath} (v${rendered.version}, sha256=${rendered.ansiSha256.slice(0, 12)})`);
  return 0;
}

function isDirectRun(argv1 = process.argv[1], moduleFile = __filename) {
  if (!argv1) return false;
  try {
    return fs.realpathSync.native(path.resolve(argv1)) === fs.realpathSync.native(moduleFile);
  } catch {
    return path.resolve(argv1) === path.resolve(moduleFile);
  }
}

if (isDirectRun()) {
  process.exitCode = main();
}
