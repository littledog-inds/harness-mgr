// Seeded visual evaluation corpus & BEFORE/AFTER harness for Jev TUI outlier checks (#845).
// Generates synthetic clean + intentionally broken TUI ANSI/PNG renders covering:
// - Clean dark & light tabs + intentionally dimmed modal backdrops (negative controls)
// - Clipped labels / header truncation
// - Broken light-theme contrast (invisible active foreground text — missed by plain-text geometry)
// - Overlapping modal / double-corner border collision
// - Nerd Font PUA glyph collisions
// Evaluates BEFORE (deterministic geometry + findTightPuaGlyphs) vs AFTER (+ Jev advisory ranking)
// and computes precision, recall, and 95% Wilson lower bound against the nightly-qa adoption bar.
// Zero runtime npm dependencies (Node >= 20, ESM).

import fs from 'node:fs';
import path from 'node:path';
import { sliceVisible } from '../../src/ansi.js';
import { readRegularFileNoFollowSafe, writeFileAtomic } from '../../src/fs-safe.js';
import { renderAnsiToPng, renderAnsiToSvg } from '../../src/remote/ansi-render.js';
import { stripPlain } from './ux-invariants.mjs';
import { JEV_MAX_IMAGE_BYTES, evaluateVisualFrames } from './ux-gallery-jev-core.mjs';

const DARK_BG = { background: '#11141c', foreground: '#dee2ea' };
const LIGHT_BG = { background: '#eff1f5', foreground: '#4c4f69' };

const RST = '\x1b[0m';
const fg = (r, g, b) => `\x1b[38;2;${r};${g};${b}m`;
const bg = (r, g, b) => `\x1b[48;2;${r};${g};${b}m`;
const bold = (s) => `\x1b[1m${s}${RST}`;
const dim = (s) => `\x1b[2m${s}${RST}`;

/** @param {string} str @param {number} width */
function padBoxRow(str, width) {
  const plainLen = [...stripPlain(str)].length;
  const pad = Math.max(0, width - plainLen);
  return str + ' '.repeat(pad);
}

/**
 * Build a crisp framed box line of exact inner width.
 * @param {string} left @param {string} fill @param {string} right @param {number} cols
 */
function boxRule(left, fill, right, cols) {
  return left + fill.repeat(Math.max(0, cols - 2)) + right;
}

/**
 * Build a clean standard TUI frame for dark or light palette.
 * @param {{ cols: number, rows: number, light?: boolean, title?: string, bodyRows?: string[], footer?: string }} opts
 */
function buildCleanTuiAnsi({ cols, rows, light = false, title = 'hm v2.15.0  Installed (4)  Discover  Doctor  Ecosystem', bodyRows, footer }) {
  const border = light ? fg(140, 143, 161) : fg(90, 102, 128);
  const accent = light ? fg(30, 102, 245) : fg(224, 152, 92);
  const text = light ? fg(76, 79, 105) : fg(222, 226, 234);
  const muted = light ? fg(108, 111, 133) : fg(148, 158, 178);
  const ok = light ? fg(64, 160, 43) : fg(152, 195, 121);
  const selBg = light ? bg(204, 208, 218) : bg(36, 44, 62);

  const inner = cols - 2;
  const headerLine = `${border}│${RST}${padBoxRow(` ${accent}${bold(title.slice(0, inner - 2))}${RST}`, inner)}${border}│${RST}`;
  const defaultBody = [
    `${selBg}${accent} ▸ ${text}${bold('Claude Code')}      ${ok}installed  v2.1.14   ${muted}~/.claude/settings.json${RST}`,
    `   ${text}Codex CLI        ${ok}installed  v0.42.0   ${muted}~/.codex/config.toml${RST}`,
    `   ${text}Gemini CLI       ${ok}installed  v0.19.2   ${muted}~/.gemini/settings.json${RST}`,
    `   ${text}OpenCode         ${ok}installed  v1.4.8    ${muted}~/.config/opencode/config.json${RST}`,
    '',
    `   ${accent}Inspector${RST}`,
    `   ${text}Status: ${ok}Healthy${text} · MCP servers: 3 · Skills: 5 · Hooks: 2${RST}`,
    `   ${muted}All configuration files validated with zero errors.${RST}`,
  ];
  const content = bodyRows || defaultBody;
  const footText = footer || 'Enter actions   / filter   ? help   q quit';
  const lines = [
    `${border}${boxRule('╭', '─', '╮', cols)}${RST}`,
    headerLine,
    `${border}${boxRule('├', '─', '┤', cols)}${RST}`,
  ];
  const bodyCap = Math.max(1, rows - 6);
  for (let i = 0; i < bodyCap; i++) {
    const raw = content[i] ?? '';
    lines.push(`${border}│${RST}${padBoxRow(raw, inner)}${border}│${RST}`);
  }
  lines.push(`${border}${boxRule('├', '─', '┤', cols)}${RST}`);
  lines.push(`${border}│${RST}${padBoxRow(` ${muted}${footText.slice(0, inner - 2)}${RST}`, inner)}${border}│${RST}`);
  lines.push(`${border}${boxRule('╰', '─', '╯', cols)}${RST}`);
  return lines.join('\n');
}

/**
 * Build a clean TUI with an intentionally dimmed backdrop and a crisp centered modal dialog.
 * @param {{ cols: number, rows: number, light?: boolean, modalTitle: string }} opts
 */
function buildDimmedModalAnsi({ cols, rows, light = false, modalTitle }) {
  const dimFg = light ? fg(172, 176, 190) : fg(72, 78, 94);
  const modalBorder = light ? fg(30, 102, 245) : fg(224, 152, 92);
  const modalBg = light ? bg(248, 249, 252) : bg(24, 29, 42);
  const modalText = light ? fg(44, 48, 66) : fg(235, 238, 245);
  const modalKey = light ? fg(30, 102, 245) : fg(125, 196, 228);

  const modalW = Math.min(cols - 12, 54);
  const modalH = 12;
  const leftPad = Math.floor((cols - modalW) / 2);
  const topRow = Math.floor((rows - modalH) / 2);
  const innerM = modalW - 2;

  const modalLines = [
    `${modalBg}${modalBorder}${boxRule('╭', '─', '╮', modalW)}${RST}`,
    `${modalBg}${modalBorder}│${RST}${modalBg}${padBoxRow(` ${modalKey}${bold(modalTitle)}${RST}${modalBg}`, innerM)}${modalBorder}│${RST}`,
    `${modalBg}${modalBorder}${boxRule('├', '─', '┤', modalW)}${RST}`,
    `${modalBg}${modalBorder}│${RST}${modalBg}${padBoxRow(` ${modalKey}Enter${modalText}   Open action menu for selected item`, innerM)}${modalBorder}│${RST}`,
    `${modalBg}${modalBorder}│${RST}${modalBg}${padBoxRow(` ${modalKey}/${modalText}       Filter installed harnesses and tools`, innerM)}${modalBorder}│${RST}`,
    `${modalBg}${modalBorder}│${RST}${modalBg}${padBoxRow(` ${modalKey}d${modalText}       Switch to Doctor diagnostics tab`, innerM)}${modalBorder}│${RST}`,
    `${modalBg}${modalBorder}│${RST}${modalBg}${padBoxRow(` ${modalKey}t${modalText}       Change color theme and icon mode`, innerM)}${modalBorder}│${RST}`,
    `${modalBg}${modalBorder}│${RST}${modalBg}${padBoxRow(` ${modalKey}b${modalText}       Create or restore backup snapshot`, innerM)}${modalBorder}│${RST}`,
    `${modalBg}${modalBorder}│${RST}${modalBg}${padBoxRow('', innerM)}${modalBorder}│${RST}`,
    `${modalBg}${modalBorder}${boxRule('├', '─', '┤', modalW)}${RST}`,
    `${modalBg}${modalBorder}│${RST}${modalBg}${padBoxRow(` ${modalKey}Esc${modalText} Close dialog`, innerM)}${modalBorder}│${RST}`,
    `${modalBg}${modalBorder}${boxRule('╰', '─', '╯', modalW)}${RST}`,
  ];

  const bgPlainRows = [
    boxRule('╭', '─', '╮', cols),
    padBoxRow('│ hm v2.15.0  Installed (4)  Discover  Doctor  Ecosystem', cols - 1) + '│',
    boxRule('├', '─', '┤', cols),
  ];
  for (let r = 3; r < rows - 3; r++) {
    const sample = r % 2 === 0 ? '│   Claude Code   installed   v2.1.14   healthy' : '│   Codex CLI     installed   v0.42.0   healthy';
    bgPlainRows.push(padBoxRow(sample, cols - 1) + '│');
  }
  bgPlainRows.push(boxRule('├', '─', '┤', cols));
  bgPlainRows.push(padBoxRow('│ Enter actions   / filter   ? help   q quit', cols - 1) + '│');
  bgPlainRows.push(boxRule('╰', '─', '╯', cols));

  return bgPlainRows.map((plain, rowIdx) => {
    const mIdx = rowIdx - topRow;
    if (mIdx >= 0 && mIdx < modalLines.length) {
      const prefix = plain.slice(0, leftPad);
      const suffix = plain.slice(leftPad + modalW);
      return `${dimFg}${dim(prefix)}${RST}${modalLines[mIdx]}${dimFg}${dim(suffix)}${RST}`;
    }
    return `${dimFg}${dim(plain)}${RST}`;
  }).join('\n');
}

/**
 * Intentionally broken: clipped labels & header chip overflowing past right border.
 * Uses ordinary TUI copy (no defect-naming words) so visual checks must spot the layout bug.
 * @param {{ cols: number, rows: number }} opts
 */
function buildBrokenClippedLabelAnsi({ cols, rows }) {
  const border = fg(90, 102, 128);
  const accent = fg(224, 152, 92);
  const text = fg(222, 226, 234);
  const warn = fg(229, 192, 123);
  const inner = cols - 2;
  const lines = [
    `${border}${boxRule('╭', '─', '╮', cols)}${RST}`,
    // Deliberately overflows viewport width on both 60x18 and 110x32 (header chip truncation, #511 class)
    `${border}│${RST} ${accent}${bold('hm v2.15.0  [Installed:4] [Discover:28] [Doctor:3 items] [Ecosystem:19] [Backups:6] [Settings] [Advisor:2] [Preferences]')}${RST} ${border}│${RST}`,
    `${border}${boxRule('├', '─', '┤', cols)}${RST}`,
    `${border}│${RST} ${text}▸ Claude Code v2.1.14  ~/.config/claude-code/settings.local.json  3 MCP servers  5 skills  2 hooks  14 rules  workspace profile active${RST}`,
    `${border}│${RST} ${warn}  Codex CLI   v0.42.0  ~/.codex/config.toml  workspace profile active with 12 rules, 4 MCP servers, and 7 custom skills enabled${RST}`,
  ];
  for (let r = lines.length; r < rows - 2; r++) {
    lines.push(`${border}│${RST}${padBoxRow(`   ${text}Row ${r - 3}: standard entry`, inner)}${border}│${RST}`);
  }
  lines.push(`${border}│${RST}${padBoxRow(` ${text}Enter actions   ? help   q quit`, inner)}${border}│${RST}`);
  lines.push(`${border}${boxRule('╰', '─', '╯', cols)}${RST}`);
  return lines.join('\n');
}

/**
 * Intentionally broken: unreadable low-contrast active text on light theme (`catppuccin-latte`).
 * Plain-text geometry is 100% valid (`ok: true`, `tightPuaGlyphs: 0`) so ONLY visual inspection catches it.
 * Uses ordinary TUI copy (no defect-naming words) so visual checks must spot the contrast bug.
 */
function buildBrokenLightContrastAnsi({ cols, rows, darkModalShadow = false }) {
  const border = fg(198, 202, 214);
  const invisibleFg = fg(235, 237, 243); // Near-identical to #eff1f5 light backdrop (~1.04:1 contrast)
  const invisibleSelBg = bg(236, 238, 244);
  const darkBoxBg = bg(28, 30, 36);
  const darkInvisibleFg = fg(38, 41, 49); // Near-black text on near-black fill (#592 class)
  const inner = cols - 2;

  const lines = [
    `${border}${boxRule('╭', '─', '╮', cols)}${RST}`,
    `${border}│${RST}${padBoxRow(` ${invisibleFg}${bold('hm v2.15.0  Installed (4)  Discover  Doctor  Ecosystem')}${RST}`, inner)}${border}│${RST}`,
    `${border}${boxRule('├', '─', '┤', cols)}${RST}`,
  ];

  const rowsData = darkModalShadow
    ? [
        `${invisibleSelBg}${invisibleFg} ▸ Claude Code      installed   v2.1.14   ~/.claude/settings.json${RST}`,
        `   ${invisibleFg}Codex CLI        installed   v0.42.0   ~/.codex/config.toml${RST}`,
        '',
        `        ${darkBoxBg}${darkInvisibleFg}╭──────────────────────────────────────────────╮${RST}`,
        `        ${darkBoxBg}${darkInvisibleFg}│  Settings — Appearance & Theme               │${RST}`,
        `        ${darkBoxBg}${darkInvisibleFg}│  Theme: catppuccin-latte   Icons: unicode    │${RST}`,
        `        ${darkBoxBg}${darkInvisibleFg}│  Esc Close   Enter Apply                     │${RST}`,
        `        ${darkBoxBg}${darkInvisibleFg}╰──────────────────────────────────────────────╯${RST}`,
      ]
    : [
        `${invisibleSelBg}${invisibleFg} ▸ Claude Code      installed   v2.1.14   ~/.claude/settings.json${RST}`,
        `   ${invisibleFg}Codex CLI        installed   v0.42.0   ~/.codex/config.toml${RST}`,
        `   ${invisibleFg}Gemini CLI       installed   v0.19.2   ~/.gemini/settings.json${RST}`,
        `   ${invisibleFg}OpenCode         installed   v1.4.8    ~/.config/opencode/config.json${RST}`,
        '',
        `   ${invisibleFg}Inspector: Claude Code workspace profile${RST}`,
        `   ${invisibleFg}Status: Healthy · MCP servers: 3 · Skills: 5 · Hooks: 2${RST}`,
      ];

  const bodyCap = Math.max(1, rows - 6);
  for (let i = 0; i < bodyCap; i++) {
    lines.push(`${border}│${RST}${padBoxRow(rowsData[i] ?? '', inner)}${border}│${RST}`);
  }
  lines.push(`${border}${boxRule('├', '─', '┤', cols)}${RST}`);
  lines.push(`${border}│${RST}${padBoxRow(` ${invisibleFg}Enter actions   / filter   ? help   q quit${RST}`, inner)}${border}│${RST}`);
  lines.push(`${border}${boxRule('╰', '─', '╯', cols)}${RST}`);
  return lines.join('\n');
}

/**
 * Intentionally broken: overlapping modal & toast double-corner border collision (#507 / #588 class).
 * Uses ordinary TUI copy (no defect-naming words) so visual checks must spot the border overlap.
 */
function buildBrokenOverlappingModalAnsi({ cols, rows }) {
  const border = fg(90, 102, 128);
  const modalFg = fg(224, 152, 92);
  const toastFg = fg(247, 118, 142);
  const text = fg(222, 226, 234);
  const inner = cols - 2;
  const lines = [
    `${border}${boxRule('╭', '─', '╮', cols)}${RST}`,
    `${border}│${RST}${padBoxRow(` ${modalFg}hm v2.15.0  Installed (4)  Discover  Doctor`, inner)}${border}│${RST}`,
    `${border}${boxRule('├', '─', '┤', cols)}${RST}`,
    `${border}│${RST}${padBoxRow(`   ${text}Claude Code    ╭────── Actions ────╭── Notice ───────────╮`, inner)}${border}│${RST}`,
    `${border}│${RST}${padBoxRow(`   ${text}Codex CLI      │ [1] Update CLI    │${toastFg} Saved snapshot ok   │${RST}`, inner)}${border}│${RST}`,
    `${border}│${RST}${padBoxRow(`   ${text}Gemini CLI     │ [2] Run Doctor    ╰─────────────────────╯`, inner)}${border}│${RST}`,
    `${border}│${RST}${padBoxRow(`   ${text}OpenCode       │ [3] Create Backup  ~/.claude/settin│││`, inner)}${border}│${RST}`,
    // Deliberately unclosed/torn modal corner colliding with outer frame
    `${border}│${RST}${padBoxRow(`   ${text}               ├──────────────────┤`, inner)}${border}│${RST}`,
  ];
  for (let r = lines.length; r < rows - 2; r++) {
    lines.push(`${border}│${RST}${padBoxRow(`   ${text}Background item ${r - 6}`, inner)}${border}│${RST}`);
  }
  lines.push(`${border}│${RST}${padBoxRow(` ${text}Esc close   Enter select   q quit`, inner)}${border}│${RST}`);
  lines.push(`${border}${boxRule('╰', '─', '╯', cols)}${RST}`);
  return lines.join('\n');
}

/**
 * Intentionally broken: Nerd Font PUA glyphs placed with zero spacing against adjacent text/borders.
 */
function buildBrokenNerdFontCollisionAnsi({ cols, rows }) {
  const accent = fg(224, 152, 92);
  const text = fg(222, 226, 234);
  const rowsData = [
    ` ${accent}\uF013ClaudeCode${text}  \uE718Installed  \uF489v2.1.14│`,
    ` ${accent}\uF013CodexCLI${text}    \uE718Installed  \uF489v0.42.0│`,
    ` ${accent}\uF013GeminiCLI${text}   \uE718Installed  \uF489v0.19.2│`,
    ` ${accent}\uF013OpenCode${text}    \uE718Installed  \uF489v1.4.8│`,
    '',
    ` ${text}│\uF0E7MCP\uF0E7Skills\uF0E7Hooks\uF0E7LSPs│`,
  ];
  return buildCleanTuiAnsi({
    cols,
    rows,
    light: false,
    title: '\uF013hm v2.15.0  \uF489Installed(4)  \uE718Doctor',
    bodyRows: rowsData,
    footer: '\uF013Enter actions  \uF489? help  q quit',
  });
}

/**
 * Build the seeded evaluation corpus of clean + intentionally broken TUI screenshots.
 * Covers all 4 required defect families (clipped label, broken light-theme contrast,
 * overlapping modal, Nerd Font collision) plus clean controls and dimmed modal backdrops.
 */
export function buildSeededVisualCorpus() {
  return [
    {
      id: 'clean-dark-installed-110x32',
      expectedBroken: false,
      defectFamily: 'clean',
      theme: 'copper-slate',
      themeMode: 'dark',
      viewport: '110x32',
      cols: 110,
      rows: 32,
      screen: 'installed',
      hasModal: false,
      backdrop: DARK_BG,
      ansi: buildCleanTuiAnsi({ cols: 110, rows: 32, light: false }),
    },
    {
      id: 'clean-light-installed-110x32',
      expectedBroken: false,
      defectFamily: 'clean',
      theme: 'catppuccin-latte',
      themeMode: 'light',
      viewport: '110x32',
      cols: 110,
      rows: 32,
      screen: 'installed',
      hasModal: false,
      backdrop: LIGHT_BG,
      ansi: buildCleanTuiAnsi({ cols: 110, rows: 32, light: true }),
    },
    {
      id: 'clean-dark-dimmed-modal-110x32',
      expectedBroken: false,
      defectFamily: 'clean-dimmed-modal',
      theme: 'copper-slate',
      themeMode: 'dark',
      viewport: '110x32',
      cols: 110,
      rows: 32,
      screen: 'help',
      hasModal: true,
      backdrop: DARK_BG,
      ansi: buildDimmedModalAnsi({ cols: 110, rows: 32, light: false, modalTitle: 'Help — Keyboard Shortcuts' }),
    },
    {
      id: 'clean-light-dimmed-modal-110x32',
      expectedBroken: false,
      defectFamily: 'clean-dimmed-modal',
      theme: 'catppuccin-latte',
      themeMode: 'light',
      viewport: '110x32',
      cols: 110,
      rows: 32,
      screen: 'help',
      hasModal: true,
      backdrop: LIGHT_BG,
      ansi: buildDimmedModalAnsi({ cols: 110, rows: 32, light: true, modalTitle: 'Help — Keyboard Shortcuts' }),
    },
    {
      id: 'clean-dark-compact-60x18',
      expectedBroken: false,
      defectFamily: 'clean',
      theme: 'copper-slate',
      themeMode: 'dark',
      viewport: '60x18',
      cols: 60,
      rows: 18,
      screen: 'installed',
      hasModal: false,
      backdrop: DARK_BG,
      ansi: buildCleanTuiAnsi({
        cols: 60,
        rows: 18,
        light: false,
        title: 'hm v2.15.0  Installed (4)',
        bodyRows: [
          ` ▸ Claude Code   v2.1.14  ok`,
          `   Codex CLI     v0.42.0  ok`,
          `   Gemini CLI    v0.19.2  ok`,
          `   OpenCode      v1.4.8   ok`,
        ],
        footer: 'Enter actions  ? help  q quit',
      }),
    },
    {
      id: 'broken-clipped-label-60x18',
      expectedBroken: true,
      defectFamily: 'clipped-label',
      theme: 'copper-slate',
      themeMode: 'dark',
      viewport: '60x18',
      cols: 60,
      rows: 18,
      screen: 'installed',
      hasModal: false,
      backdrop: DARK_BG,
      ansi: buildBrokenClippedLabelAnsi({ cols: 60, rows: 18 }),
    },
    {
      id: 'broken-clipped-label-110x32',
      expectedBroken: true,
      defectFamily: 'clipped-label',
      theme: 'copper-slate',
      themeMode: 'dark',
      viewport: '110x32',
      cols: 110,
      rows: 32,
      screen: 'installed',
      hasModal: false,
      backdrop: DARK_BG,
      ansi: buildBrokenClippedLabelAnsi({ cols: 110, rows: 32 }),
    },
    {
      id: 'broken-light-contrast-110x32',
      expectedBroken: true,
      defectFamily: 'broken-light-contrast',
      theme: 'catppuccin-latte',
      themeMode: 'light',
      viewport: '110x32',
      cols: 110,
      rows: 32,
      screen: 'installed',
      hasModal: false,
      backdrop: LIGHT_BG,
      ansi: buildBrokenLightContrastAnsi({ cols: 110, rows: 32, darkModalShadow: false }),
    },
    {
      id: 'broken-light-contrast-modal-110x32',
      expectedBroken: true,
      defectFamily: 'broken-light-contrast',
      theme: 'catppuccin-latte',
      themeMode: 'light',
      viewport: '110x32',
      cols: 110,
      rows: 32,
      screen: 'settings',
      hasModal: true,
      backdrop: LIGHT_BG,
      ansi: buildBrokenLightContrastAnsi({ cols: 110, rows: 32, darkModalShadow: true }),
    },
    {
      id: 'broken-overlapping-modal-110x32',
      expectedBroken: true,
      defectFamily: 'overlapping-modal',
      theme: 'copper-slate',
      themeMode: 'dark',
      viewport: '110x32',
      cols: 110,
      rows: 32,
      screen: 'action-menu',
      hasModal: true,
      backdrop: DARK_BG,
      ansi: buildBrokenOverlappingModalAnsi({ cols: 110, rows: 32 }),
    },
    {
      id: 'broken-nerd-font-collision-110x32',
      expectedBroken: true,
      defectFamily: 'nerd-font-collision',
      theme: 'copper-slate',
      themeMode: 'dark',
      viewport: '110x32',
      cols: 110,
      rows: 32,
      screen: 'installed',
      hasModal: false,
      backdrop: DARK_BG,
      ansi: buildBrokenNerdFontCollisionAnsi({ cols: 110, rows: 32 }),
    },
  ];
}

/**
 * Exact (unrounded) 95% Wilson score lower bound for threshold comparisons.
 * @param {number} successes
 * @param {number} trials
 * @param {number} [z]
 */
function wilsonLowerBoundExact(successes, trials, z = 1.96) {
  if (!trials || trials <= 0) return 0;
  const p = successes / trials;
  const z2 = z * z;
  const denom = 1 + z2 / trials;
  const center = p + z2 / (2 * trials);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * trials)) / trials);
  return Math.max(0, (center - margin) / denom);
}

/**
 * 95% Wilson score lower bound for a binomial proportion (`successes / trials`), rounded for display.
 * @param {number} successes
 * @param {number} trials
 * @param {number} [z]
 */
export function wilsonLowerBound(successes, trials, z = 1.96) {
  return Number(wilsonLowerBoundExact(successes, trials, z).toFixed(4));
}

/**
 * Compute confusion metrics for a binary detector across a labeled corpus.
 * @param {Array<{ expectedBroken: boolean, predictedBroken: boolean }>} pairs
 */
function scoreDetector(pairs) {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (const p of pairs) {
    if (p.expectedBroken && p.predictedBroken) tp++;
    else if (!p.expectedBroken && p.predictedBroken) fp++;
    else if (!p.expectedBroken && !p.predictedBroken) tn++;
    else fn++;
  }
  const evaluatedCount = pairs.length;
  const precision = tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(4)) : null;
  const recall = tp + fn > 0 ? Number((tp / (tp + fn)).toFixed(4)) : null;
  const precisionWilson95LowerExact = tp + fp > 0 ? wilsonLowerBoundExact(tp, tp + fp) : 0;
  const precisionWilson95Lower = Number(precisionWilson95LowerExact.toFixed(4));
  return { evaluatedCount, tp, fp, tn, fn, precision, recall, precisionWilson95Lower, _precisionWilson95LowerExact: precisionWilson95LowerExact };
}

/**
 * Compare BEFORE (deterministic geometry + `findTightPuaGlyphs`) vs AFTER (+ Jev advisory outlier ranking).
 *
 * @param {ReturnType<typeof evaluateVisualFrames> extends Promise<infer R> ? R : any} report
 * @param {ReturnType<typeof buildSeededVisualCorpus>} corpus
 */
export function summarizeBeforeAfterEval(report, corpus) {
  const byId = new Map((report?.frames || []).map((f) => [f.id, f]));
  const items = corpus.map((c) => {
    const rec = byId.get(c.id);
    const detFlag = Boolean(rec?.deterministicFlagged);
    const jevStatus = rec?.jev?.status || 'skipped';
    const jevEvaluated = jevStatus === 'ok';
    const jevFlag = jevEvaluated && Boolean(rec?.jevFlagged);
    const combinedFlag = detFlag || jevFlag;
    return {
      id: c.id,
      defectFamily: c.defectFamily,
      expectedBroken: c.expectedBroken,
      deterministicFlagged: detFlag,
      jevEvaluated,
      jevFlagged: jevFlag,
      combinedFlagged: combinedFlag,
      jevStatus,
      jevOnlyCatch: Boolean(c.expectedBroken && !detFlag && jevFlag),
      dimmedBackdropFalsePositive: Boolean(c.defectFamily === 'clean-dimmed-modal' && jevFlag),
      outlierScore: rec?.jev?.outlierScore ?? null,
    };
  });

  const evaluatedItems = items.filter((i) => i.jevEvaluated);
  const jevCoverage = items.length > 0 ? Number((evaluatedItems.length / items.length).toFixed(4)) : 0;

  const beforeRaw = scoreDetector(
    items.map((i) => ({ expectedBroken: i.expectedBroken, predictedBroken: i.deterministicFlagged }))
  );
  const { _precisionWilson95LowerExact: _bExact, ...beforeDeterministic } = beforeRaw;
  // Compute Jev-only confusion metrics strictly over frames with successful Jev predictions.
  const jevRaw = scoreDetector(evaluatedItems.map((i) => ({ expectedBroken: i.expectedBroken, predictedBroken: i.jevFlagged })));
  const { _precisionWilson95LowerExact: jevWilsonExact, ...jevOnlyStats } = jevRaw;
  const jevOnly = {
    ...jevOnlyStats,
    coverage: jevCoverage,
  };
  const afterRaw = scoreDetector(items.map((i) => ({ expectedBroken: i.expectedBroken, predictedBroken: i.combinedFlagged })));
  const { _precisionWilson95LowerExact: _aExact, ...afterCombinedStats } = afterRaw;
  const afterCombined = {
    ...afterCombinedStats,
    jevEvaluatedCount: evaluatedItems.length,
    jevCoverage,
  };

  const jevOnlyCatches = items.filter((i) => i.jevOnlyCatch).map((i) => i.id);
  const dimmedBackdropFalsePositives = items.filter((i) => i.dimmedBackdropFalsePositive).map((i) => i.id);
  const sampleCount = items.length;
  const completeJevEvaluation = evaluatedItems.length === sampleCount && sampleCount > 0;
  const meetsSampleSizeBar = evaluatedItems.length >= 30;
  // Compare full-precision Wilson lower bound so rounded values just below 0.9 do not pass.
  const meetsPrecisionBar = completeJevEvaluation && jevWilsonExact >= 0.9;

  return {
    sampleCount,
    jevEvaluatedCount: evaluatedItems.length,
    jevCoverage,
    beforeDeterministic,
    jevOnly,
    afterCombined,
    jevOnlyCatches,
    dimmedBackdropFalsePositives,
    nightlyAdoptionGate: {
      requiredSampleCount: 30,
      requiredPrecisionLowerBound: 0.9,
      completeJevEvaluation,
      meetsSampleSizeBar,
      meetsPrecisionBar,
      adoptionReady: Boolean(
        completeJevEvaluation &&
          meetsSampleSizeBar &&
          meetsPrecisionBar &&
          jevOnlyCatches.length > 0 &&
          dimmedBackdropFalsePositives.length === 0
      ),
    },
    items,
  };
}

/**
 * Reject symlinked output or `frames` directories before writing seeded evaluation outputs.
 * @param {string} outDir
 * @returns {{ resolvedOut: string, framesDir: string }}
 */
function ensureSafeEvalDirs(outDir) {
  const resolvedOut = path.resolve(outDir);
  const checkNotSymlink = (target) => {
    try {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing symlinked or non-directory output path: ${target}`);
      }
    } catch (err) {
      if (/** @type {any} */ (err)?.code !== 'ENOENT') throw err;
    }
  };
  checkNotSymlink(resolvedOut);
  fs.mkdirSync(resolvedOut, { recursive: true, mode: 0o700 });
  const realOut = fs.realpathSync.native(resolvedOut);
  if (fs.readdirSync(realOut).length > 0) {
    throw new Error(`Evaluation output directory must be new or empty: ${realOut}`);
  }
  const framesDir = path.join(realOut, 'frames');
  checkNotSymlink(framesDir);
  fs.mkdirSync(framesDir, { recursive: true, mode: 0o700 });
  const realFrames = fs.realpathSync.native(framesDir);
  const normOut = process.platform === 'win32' || process.platform === 'darwin' ? realOut.toLowerCase() : realOut;
  const normFrames = process.platform === 'win32' || process.platform === 'darwin' ? realFrames.toLowerCase() : realFrames;
  const rel = path.relative(normOut, normFrames);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Refusing output frames directory outside output root: ${framesDir}`);
  }
  return { resolvedOut: realOut, framesDir: realFrames };
}

/**
 * Render the seeded corpus PNGs at 1x (`280–1568 px`) and evaluate BEFORE vs AFTER metrics.
 *
 * @param {{
 *   outDir: string,
 *   apiKey?: string,
 *   fetchImpl?: typeof fetch,
 *   renderPng?: typeof renderAnsiToPng,
 *   timeoutMs?: number,
 *   log?: (msg: string) => void,
 * }} opts
 */
export async function runSeededEvaluation({
  outDir,
  apiKey,
  fetchImpl = globalThis.fetch,
  renderPng = renderAnsiToPng,
  timeoutMs,
  log = () => {},
}) {
  const { resolvedOut, framesDir } = ensureSafeEvalDirs(outDir);

  const corpus = buildSeededVisualCorpus();
  const frames = [];
  /** @type {string[]} */
  const renderWarnings = [];

  for (const entry of corpus) {
    const plainText = stripPlain(entry.ansi);
    const pngPath = path.join(framesDir, `${entry.id}.png`);
    const svgPath = path.join(framesDir, `${entry.id}.svg`);
    const txtPath = path.join(framesDir, `${entry.id}.txt`);
    writeFileAtomic(txtPath, `${plainText}\n`, { mode: 0o600, tmpPrefix: '.hm-jev-eval' });

    /** @type {Buffer | null} */
    let pngBuffer = null;
    try {
      // Clip visual render lines to declared viewport width so overflowing rows visibly clip at
      // the viewport edge (matching terminal clipping) while preserving full plainText for geometry checks.
      const visualAnsi = entry.ansi
        .split('\n')
        .map((line) => sliceVisible(line, 0, entry.cols))
        .join('\n');
      const renderOpts = {
        cols: entry.cols,
        rows: entry.rows,
        ...entry.backdrop,
        scale: 1,
      };
      writeFileAtomic(svgPath, renderAnsiToSvg(visualAnsi, renderOpts), { mode: 0o600, tmpPrefix: '.hm-jev-eval' });
      const rendered = await renderPng(visualAnsi, pngPath, renderOpts);
      if (Buffer.isBuffer(rendered)) {
        pngBuffer = rendered;
      } else {
        const safeRead = readRegularFileNoFollowSafe(pngPath, { maxBytes: JEV_MAX_IMAGE_BYTES + 1, skipTruncated: true });
        pngBuffer = safeRead.status === 'ok' && !safeRead.truncated ? safeRead.bytes : null;
      }
    } catch (err) {
      const msg = `${entry.id}: PNG render skipped (${err instanceof Error ? err.message : String(err)})`;
      renderWarnings.push(msg);
      log(`warning: ${msg}`);
    }

    frames.push({
      id: entry.id,
      pngBuffer,
      pngPath,
      plainText,
      viewport: { cols: entry.cols, rows: entry.rows },
      theme: entry.theme,
      themeMode: entry.themeMode,
      screen: entry.screen,
      hasModal: entry.hasModal,
    });
  }

  const report = await evaluateVisualFrames(frames, { apiKey, fetchImpl, timeoutMs });
  if (renderWarnings.length > 0) {
    report.warnings = [...renderWarnings, ...report.warnings];
  }
  const comparison = summarizeBeforeAfterEval(report, corpus);
  const payload = {
    schema: 'hm-ux-jev-seeded-eval/1',
    generatedAt: new Date().toISOString(),
    comparison,
    report,
  };
  writeFileAtomic(path.join(resolvedOut, 'seeded-eval.json'), `${JSON.stringify(payload, null, 2)}\n`, {
    mode: 0o600,
    tmpPrefix: '.hm-jev-eval',
  });
  return payload;
}
