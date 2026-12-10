#!/usr/bin/env node
// Generates authentic, pixel-accurate PNG screenshots of the actual `hm` TUI
// directly from `renderFrame()` ANSI output via headless Microsoft Edge / Chromium.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setColorEnabled, setIconMode, setTheme, listThemes } from '../src/ansi.js';
import { renderFrame } from '../src/tui.js';
import { buildSampleState } from './lib/sample-state.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(ROOT, 'docs', 'images');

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

function buildTerminalHtml(ansiFrame, windowTitle, bgHex = '#11141c') {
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
  html, body {
    background: #0a0c10;
    width: 100%;
    height: 100%;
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

function findEdgeBinary() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function renderPng(edgePath, html, outPng, widthPx, heightPx) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-shot-'));
  const tmpHtml = path.join(tmpDir, 'frame.html');
  const profileDir = path.join(tmpDir, 'profile');
  fs.writeFileSync(tmpHtml, html, 'utf8');
  try {
    execFileSync(
      edgePath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--hide-scrollbars',
        `--user-data-dir=${profileDir}`,
        '--force-device-scale-factor=2',
        `--window-size=${widthPx},${heightPx}`,
        `--screenshot=${outPng}`,
        `file:///${tmpHtml.replace(/\\/g, '/')}`,
      ],
      { stdio: 'pipe', windowsHide: true, timeout: 25000 }
    );
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

const edge = findEdgeBinary();
if (!edge) {
  console.error('Could not find Microsoft Edge or Chrome for screenshot rendering.');
  process.exit(1);
}

fs.mkdirSync(DOCS_DIR, { recursive: true });
setColorEnabled(true);
setIconMode('nerd');

// 1. Hero Screenshot: Full View Installed (Copper Slate, 4 tabs, telemetry chips, split Inspector)
setTheme('copper-slate');
const state1 = buildSampleState({ viewMode: 'full', themeId: 'copper-slate' });
const frame1 = renderFrame(state1, 120, 28, {});
const html1 = buildTerminalHtml(frame1, 'Windows Terminal — hm (Full View · Installed · Copper Slate)', '#12151d');
const png1 = path.join(DOCS_DIR, 'screenshot-installed.png');
renderPng(edge, html1, png1, 1080, 565);
console.log(`Generated ${png1}`);

// 2. Simple View + Centered Detail Popup Screenshot (Default Simple View, 2 tabs, dimmed backdrop + drop shadow)
setTheme('copper-slate');
const stateSimple = {
  ...buildSampleState({ viewMode: 'simple', themeId: 'copper-slate' }),
  detailPopup: { scroll: 0 },
};
const frameSimple = renderFrame(stateSimple, 120, 28, {});
const htmlSimple = buildTerminalHtml(frameSimple, 'Windows Terminal — hm (Simple View · Detail Popup)', '#12151d');
const pngSimple = path.join(DOCS_DIR, 'screenshot-simple-popup.png');
renderPng(edge, htmlSimple, pngSimple, 1080, 565);
console.log(`Generated ${pngSimple}`);

// 3. Discover 3-Pane App-Store Screenshot (Full View, All 96 entries sorted by Trending with NEW/HOT badges)
setTheme('copper-slate');
const state3 = {
  ...buildSampleState({ viewMode: 'full', themeId: 'copper-slate' }),
  tab: 1,
  selected: [0, 1, 0, 0],
  discoverLimit: 0,
  discoverHideInstalled: false,
  tabFilter: { installed: 'all', discover: 'all', doctor: 'all', ecosystem: 'all' },
  tabSort: { installed: 'default', discover: 'trending', doctor: 'severity', ecosystem: 'type' },
};
const frame3 = renderFrame(state3, 120, 28, {});
const html3 = buildTerminalHtml(frame3, 'Windows Terminal — hm (Discover · 3-Pane App Store)', '#12151d');
const png3 = path.join(DOCS_DIR, 'screenshot-discover.png');
renderPng(edge, html3, png3, 1080, 565);
console.log(`Generated ${png3}`);

// 4. Theme Selector Screenshot: Live 17-theme selector (Catppuccin Mocha preview over dimmed backdrop)
setTheme('catppuccin-mocha');
const state4 = {
  ...buildSampleState({ viewMode: 'full', themeId: 'catppuccin-mocha' }),
  themeModal: {
    themes: listThemes(),
    selected: 1,
    originalThemeId: 'copper-slate',
  },
};
const frame4 = renderFrame(state4, 120, 28, {});
const html4 = buildTerminalHtml(frame4, 'Windows Terminal — hm (Theme Selector · Catppuccin Mocha)', '#1e1e2e');
const png4 = path.join(DOCS_DIR, 'screenshot-themes.png');
renderPng(edge, html4, png4, 1080, 565);
console.log(`Generated ${png4}`);
