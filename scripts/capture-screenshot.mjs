#!/usr/bin/env node
// Generates authentic, pixel-accurate PNG screenshots of the actual `hm` TUI
// directly from `renderFrame()` ANSI output via headless Microsoft Edge / Chromium.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setIconMode, setTheme, listThemes } from '../src/ansi.js';
import { renderFrame } from '../src/tui.js';
import { buildDiscoverCatalog } from '../src/discover.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(ROOT, 'docs');

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Exact ANSI SGR truecolor/16-color parser -> HTML spans preserving every cell faithfully.
 */
function ansiToHtml(ansi) {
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
    if (dim) styles.push('opacity:0.7');
    if (underline) styles.push('text-decoration:underline');
    return styles.length ? `<span style="${styles.join(';')}">` : '';
  };

  let out = '';
  let lastIdx = 0;
  let m;
  while ((m = regex.exec(ansi)) !== null) {
    const chunk = ansi.slice(lastIdx, m.index);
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
  const tail = ansi.slice(lastIdx);
  if (tail) {
    const open = openSpan();
    out += open ? `${open}${escapeHtml(tail)}</span>` : escapeHtml(tail);
  }
  return out;
}

function buildSampleState() {
  const harnesses = [
    {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '2.1.337',
      latestVersion: '2.1.337',
      updateStatus: 'up-to-date',
      source: 'native (~/.local/bin)',
      activePath: 'C:\\Users\\dev\\.local\\bin\\claude.exe',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      sizeBytes: 124500000,
      dataBytes: 48200000,
      cacheBytes: 6400000,
      cacheDirs: ['C:\\Users\\dev\\.claude\\debug'],
      runtime: { running: true, pidCount: 6, ramBytes: 660400000 },
      desktopApp: { name: 'Claude Desktop', version: '1.1.412' },
      duplicates: [],
      updateAction: { label: 'claude update', cmd: 'claude', args: ['update'] },
      doctorAction: { label: 'claude doctor', cmd: 'claude', args: ['doctor'] },
    },
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      vendor: 'OpenAI',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '0.174.0',
      latestVersion: '0.174.0',
      updateStatus: 'up-to-date',
      source: 'native installer',
      activePath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      sizeBytes: 98400000,
      dataBytes: 19400000,
      cacheBytes: 1200000,
      runtime: { running: true, pidCount: 2, ramBytes: 123300000 },
      duplicates: [],
      updateAction: { label: 'codex update', cmd: 'codex', args: ['update'] },
      doctorAction: { label: 'codex doctor', cmd: 'codex', args: ['doctor'] },
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      vendor: 'Anomaly / SST',
      category: 'Multi-Model',
      installed: true,
      inPath: true,
      installedVersion: '2.4.3',
      latestVersion: '2.4.5',
      updateStatus: 'outdated',
      source: 'local npm (@opencode/cli)',
      activePath: 'C:\\Users\\dev\\AppData\\Local\\opencode2\\node_modules\\.bin\\opencode.cmd',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      sizeBytes: 62000000,
      dataBytes: 8500000,
      cacheBytes: 0,
      runtime: { running: false, pidCount: 0, ramBytes: 0 },
      duplicates: [],
      updateAction: { label: 'npm install @opencode/cli@latest', cmd: 'npm', args: ['install', '@opencode/cli@latest'] },
    },
    {
      id: 'agy',
      name: 'Antigravity CLI',
      vendor: 'Google',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '1.5.25',
      latestVersion: null,
      updateStatus: 'managed',
      source: 'native (LocalAppData)',
      activePath: 'C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      sizeBytes: 228000000,
      dataBytes: 92000000,
      cacheBytes: 4200000,
      runtime: { running: true, pidCount: 1, ramBytes: 370700000 },
      duplicates: [],
      updateAction: { label: 'Auto-updates via Antigravity', cmd: null, args: [] },
    },
    {
      id: 'hermes',
      name: 'Hermes Agent',
      vendor: 'Nous Research',
      category: 'Autonomous',
      installed: true,
      inPath: true,
      installedVersion: '0.23.6',
      latestVersion: '0.23.6',
      updateStatus: 'up-to-date',
      source: 'native (LocalAppData)',
      activePath: 'C:\\Users\\dev\\AppData\\Local\\hermes\\bin\\hermes.exe',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      sizeBytes: 84000000,
      dataBytes: 31000000,
      cacheBytes: 2100000,
      runtime: { running: true, pidCount: 4, ramBytes: 368200000 },
      duplicates: [],
      updateAction: { label: 'hermes update', cmd: 'hermes', args: ['update'] },
      doctorAction: { label: 'hermes doctor', cmd: 'hermes', args: ['doctor'] },
    },
    {
      id: 'grok',
      name: 'Grok Build (CLI)',
      vendor: 'xAI',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '1.0.104',
      latestVersion: '1.0.104',
      updateStatus: 'up-to-date',
      source: 'native (~/.grok/bin)',
      activePath: 'C:\\Users\\dev\\.grok\\bin\\grok.exe',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      sizeBytes: 158497424,
      dataBytes: 5100000,
      cacheBytes: 0,
      runtime: { running: false, pidCount: 0, ramBytes: 0 },
      duplicates: [],
      updateAction: { label: 'grok update', cmd: 'grok', args: ['update'] },
      doctorAction: { label: 'grok doctor', cmd: 'grok', args: ['doctor'] },
    },
    {
      id: 'pi',
      name: 'Pi Coding Agent',
      vendor: 'Earendil / Mario Zechner',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '1.8.0',
      latestVersion: '1.8.0',
      updateStatus: 'up-to-date',
      source: 'managed (@earendil-works/pi)',
      activePath: 'C:\\Users\\dev\\.pi\\agent\\bin\\pi.cmd',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      sizeBytes: 21000000,
      dataBytes: 3200000,
      cacheBytes: 0,
      runtime: { running: false, pidCount: 0, ramBytes: 0 },
      duplicates: [],
      updateAction: { label: 'pi update', cmd: 'pi', args: ['update'] },
    },
    {
      id: 'herdr',
      name: 'Herdr TUI',
      vendor: 'Herdr',
      category: 'Agent TUI',
      installed: true,
      inPath: true,
      installedVersion: '0.9.5',
      latestVersion: '0.9.5',
      updateStatus: 'up-to-date',
      source: 'binary on PATH',
      activePath: 'C:\\Users\\dev\\.herdr\\packages\\standalone\\current\\herdr.exe',
      arch: 'x64',
      hostArch: 'arm64',
      archMismatch: true,
      archLabel: 'x64≠arm64',
      archNote: 'Herdr Windows standalone release is x64-only (running emulated on arm64)',
      sizeBytes: 18500000,
      dataBytes: 420000,
      cacheBytes: 0,
      runtime: { running: false, pidCount: 0, ramBytes: 0 },
      duplicates: [],
      updateAction: { label: 'herdr update', cmd: 'herdr', args: ['update'] },
      doctorAction: { label: 'herdr status', cmd: 'herdr', args: ['status'] },
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      vendor: 'Google',
      category: 'CLI Agent',
      installed: false,
      popularRank: 1,
      stars: 109700,
      latestVersion: '0.24.0',
      homepage: 'https://github.com/google-gemini/gemini-cli',
      description: 'Google open-source Gemini terminal agent with generous free tier & MCP.',
      defaultInstall: { label: 'npm install -g @google/gemini-cli', cmd: 'npm', args: ['install', '-g', '@google/gemini-cli@latest'] },
    },
    {
      id: 'goose',
      name: 'Goose',
      vendor: 'Block',
      category: 'Autonomous',
      installed: false,
      popularRank: 2,
      stars: 57300,
      latestVersion: '1.21.0',
      homepage: 'https://block.github.io/goose/',
      description: 'Open-source, extensible MCP-native developer agent by Block.',
      defaultInstall: { label: 'irm https://github.com/block/goose/releases/download/stable/download_cli.ps1 | iex', cmd: 'pwsh', args: [] },
    },
  ];

  const desktopInstalled = [
    {
      id: 'claude-desktop',
      name: 'Claude Desktop',
      vendor: 'Anthropic',
      category: 'Desktop App',
      version: '1.1.412',
      source: 'MSIX / Store',
      installPath: 'C:\\Program Files\\WindowsApps\\Claude_1.1.412_arm64',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      harnessId: 'claude',
      runtime: { running: true, pidCount: 6, ramBytes: 660400000 },
      launchAction: { type: 'msix', aumid: 'Claude' },
    },
    {
      id: 'codex-desktop',
      name: 'OpenAI Codex',
      vendor: 'OpenAI',
      category: 'Desktop App',
      version: '26.1201.5006.0',
      source: 'MSIX / Store',
      installPath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_arm64',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      harnessId: 'codex',
      runtime: { running: true, pidCount: 2, ramBytes: 123300000 },
      launchAction: { type: 'msix', aumid: 'OpenAI.Codex' },
    },
    {
      id: 'antigravity-ide',
      name: 'Antigravity',
      vendor: 'Google',
      category: 'AI IDE',
      version: '2.38.0.0',
      source: 'Native installer',
      installPath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      harnessId: 'agy',
      launchAction: { type: 'exe', exePath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe' },
    },
    {
      id: 'cursor-ide',
      name: 'Cursor',
      vendor: 'Cursor',
      category: 'AI IDE',
      version: '3.33.23',
      source: 'Native installer',
      installPath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\cursor\\Cursor.exe',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      harnessId: 'cursor',
      launchAction: { type: 'exe', exePath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\cursor\\Cursor.exe' },
    },
  ];

  const ecosystem = {
    configs: [
      { id: 'claude', name: 'Claude Code', configured: true, files: ['~/.claude.json'], primaryPath: '~/.claude.json' },
      { id: 'codex', name: 'OpenAI Codex', configured: true, files: ['~/.codex/config.toml'], primaryPath: '~/.codex/config.toml' },
      { id: 'grok', name: 'Grok Build', configured: true, files: ['~/.grok/auth.json'], primaryPath: '~/.grok/auth.json' },
    ],
    mcpServers: [
      { name: 'context7', source: 'Claude Code', transport: 'stdio', target: 'npx', configPath: '~/.claude.json', broken: false, sharedCount: 2 },
      { name: 'playwright', source: 'Codex CLI', transport: 'stdio', target: 'npx', configPath: '~/.codex/config.toml', broken: false, sharedCount: 1 },
    ],
    skills: [
      { id: 'brainstorming', name: 'brainstorming', description: 'Explore design before implementation', path: '~/.agents/skills/brainstorming/SKILL.md', paths: ['~/.agents/skills/brainstorming/SKILL.md'], scopes: ['Universal'] },
      { id: 'test-driven-development', name: 'test-driven-development', description: 'Write failing tests first', path: '~/.agents/skills/tdd/SKILL.md', paths: ['~/.agents/skills/tdd/SKILL.md'], scopes: ['Universal'] },
      { id: 'humanizer', name: 'humanizer', description: 'Remove AI writing patterns', path: '~/.agents/skills/humanizer/SKILL.md', paths: ['~/.agents/skills/humanizer/SKILL.md'], scopes: ['Universal'] },
    ],
  };

  const state = {
    tab: 0,
    selected: [0, 0, 0, 0, 0],
    selectedKey: [null, null, null, null, null],
    loading: false,
    busy: false,
    spinIdx: 0,
    statusMessage: '',
    notice: null,
    harnesses,
    artifacts: [
      {
        path: 'C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe.1796477.old',
        name: 'agy.exe.1796477.old',
        type: 'old-binary',
        isDirectory: false,
        sizeBytes: 228300000,
      },
    ],
    wslInfo: { available: true, distros: [{ name: 'Ubuntu-24.04', state: 'Stopped', version: '2', isDefault: true }] },
    wslScans: new Map(),
    detectDesktopApps: true,
    desktopInfo: { apps: desktopInstalled, installed: desktopInstalled, appxAvailable: true },
    processInfo: {
      available: true,
      wslVm: { running: false, ramBytes: 0 },
      totalAiRamBytes: 1522600000,
      activeProcesses: [],
    },
    ecosystem,
    tabFilter: { installed: 'all', discover: 'all', doctor: 'all', wsl: 'all', ecosystem: 'all' },
    tabSort: { installed: 'default', discover: 'popular', doctor: 'severity', wsl: 'default', ecosystem: 'type' },
    inspectorScroll: 0,
    filter: '',
    filtering: false,
    modal: null,
    textModal: null,
    themeModal: null,
    confirm: null,
    picker: null,
    actionMenu: null,
    showHelp: false,
  };
  state.discoverCatalog = buildDiscoverCatalog(state);
  return state;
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
setIconMode('nerd');

// 1. Hero Screenshot: Unified Installed View (Copper Slate theme)
setTheme('copper-slate');
const state1 = buildSampleState();
const frame1 = renderFrame(state1, 120, 28, {});
const html1 = buildTerminalHtml(frame1, 'Windows Terminal — hm (Installed · Copper Slate)', '#12151d');
const png1 = path.join(DOCS_DIR, 'screenshot-installed.png');
renderPng(edge, html1, png1, 1080, 565);
console.log(`Generated ${png1}`);

// 2. Theme Selector Screenshot: Live Catppuccin Mocha preview
setTheme('catppuccin-mocha');
const state2 = {
  ...buildSampleState(),
  themeModal: {
    themes: listThemes(),
    selected: 1,
    originalThemeId: 'copper-slate',
  },
};
const frame2 = renderFrame(state2, 120, 28, {});
const html2 = buildTerminalHtml(frame2, 'Windows Terminal — hm (Theme Selector · Catppuccin Mocha)', '#1e1e2e');
const png2 = path.join(DOCS_DIR, 'screenshot-themes.png');
renderPng(edge, html2, png2, 1080, 565);
console.log(`Generated ${png2}`);

// 3. Discover 3-Pane App-Store Screenshot (Copper Slate theme, Utilities selected)
setTheme('copper-slate');
const state3 = {
  ...buildSampleState(),
  tab: 1,
  discoverLimit: 10,
  discoverHideInstalled: false,
  tabFilter: { installed: 'all', discover: 'utility', doctor: 'all', wsl: 'all', ecosystem: 'all' },
};
const frame3 = renderFrame(state3, 120, 28, {});
const html3 = buildTerminalHtml(frame3, 'Windows Terminal — hm (Discover · 3-Pane App Store)', '#12151d');
const png3 = path.join(DOCS_DIR, 'screenshot-discover.png');
renderPng(edge, html3, png3, 1080, 565);
console.log(`Generated ${png3}`);
