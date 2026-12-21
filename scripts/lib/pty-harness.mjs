// Shared real OS PTY (Linux/macOS) and Windows ConPTY terminal-emulator test harness (#651).
// Zero runtime npm dependencies (Node >= 20, ESM, shell: false everywhere).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { getEffectiveCatalog } from '../../src/catalog.js';
import { getConfigPath, loadConfigStrict } from '../../src/config.js';
import { readRegularFileNoFollowSafe } from '../../src/fs-safe.js';
import {
  DEFAULT_REGISTRY_URL,
  loadBundledRegistry,
  writeCachedRemoteRegistry,
} from '../../src/registry.js';
import { writeVersionCache } from '../../src/versions.js';
import {
  LAUNCHER_SOURCE_PATH,
  buildWindowsLaunchers,
  resolveRoslynCompiler,
} from '../build-windows-launcher.mjs';
import { PE_MACHINE_BY_ARCH, readPeMachine } from '../build-windows-zip.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
export const POSIX_PTY_DRIVER_PATH = path.join(__dirname, 'posix-pty-driver.py');
export const CONPTY_DRIVER_SOURCE_PATH = path.join(__dirname, 'conpty-driver.cs');

const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

export const DEFAULT_PTY_STEP_TIMEOUT_S = 30;
export const DEFAULT_PTY_SESSION_TIMEOUT_MS = 180_000;
const CONPTY_COMPILE_TIMEOUT_MS = 180_000;

export const WIN_CONSOLE_MODES = Object.freeze({
  ENABLE_PROCESSED_INPUT: 0x0001,
  ENABLE_LINE_INPUT: 0x0002,
  ENABLE_ECHO_INPUT: 0x0004,
  ENABLE_WINDOW_INPUT: 0x0008,
  ENABLE_VIRTUAL_TERMINAL_INPUT: 0x0200,
  ENABLE_PROCESSED_OUTPUT: 0x0001,
  ENABLE_WRAP_AT_EOL_OUTPUT: 0x0002,
  ENABLE_VIRTUAL_TERMINAL_PROCESSING: 0x0004,
});

export const DEFAULT_SIGWINCH_STORM_SIZES = Object.freeze([
  Object.freeze([110, 32]),
  Object.freeze([52, 14]),
  Object.freeze([80, 24]),
  Object.freeze([132, 38]),
  Object.freeze([45, 12]),
  Object.freeze([60, 18]),
  Object.freeze([124, 36]),
  Object.freeze([70, 20]),
  Object.freeze([54, 15]),
  Object.freeze([140, 40]),
  Object.freeze([62, 19]),
  Object.freeze([96, 28]),
  Object.freeze([50, 14]),
  Object.freeze([112, 32]),
  Object.freeze([84, 24]),
  Object.freeze([126, 35]),
]);

export const DEFAULT_CONPTY_RESIZE_STORM_SIZES = Object.freeze([
  Object.freeze([84, 24]),
  Object.freeze([52, 15]),
  Object.freeze([96, 28]),
  Object.freeze([64, 20]),
  Object.freeze([50, 14]),
  Object.freeze([80, 24]),
]);

// A second modal title is unreliable on ConPTY's incremental screen. Only the
// main view handles V, so require a persisted change in the isolated sandbox.
export function conPtyPreferencesSteps() {
  return [
    { type: 'write', text: 'P' },
    { type: 'wait_screen', contains: 'Preferences' },
    { type: 'write', text: 'q' },
    { type: 'write', text: 'V' },
    { type: 'write', text: 'q' },
  ];
}

export function runPreferencesScenario(run, options) {
  const { configDir } = options.sandbox;
  const before = loadConfigStrict({ configDir })?.viewMode;
  if (!before) throw new Error('Cannot read the initial sandbox view mode');
  const result = run({ ...options, steps: [...options.steps, ...conPtyPreferencesSteps()] });
  const expected = before === 'full' ? 'simple' : 'full';
  // Read the saved field directly. A missing field must not pass via a default.
  const saved = readRegularFileNoFollowSafe(getConfigPath({ configDir }), { maxBytes: 1024 * 1024 });
  const actual = saved.raw && !saved.truncated ? JSON.parse(saved.raw)?.viewMode : null;
  result.payload.stepResults.push({
    type: 'view_mode_after_preferences', ok: actual === expected, expected, actual,
  });
  return result;
}

export const DEFAULT_MULTIPLEXER_ENVS = Object.freeze({
  tmux: Object.freeze({
    TERM: 'tmux-256color',
    TMUX: '/tmp/hm-pty-tmux-test/default,12345,0',
    TMUX_PANE: '%0',
  }),
  screen: Object.freeze({
    TERM: 'screen-256color',
    STY: '12345.pts-0.hm-pty-test',
    WINDOW: '0',
  }),
});

const STRIPPED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'NO_COLOR',
  'CI',
  'FORCE_COLOR',
  'CLICOLOR',
  'CLICOLOR_FORCE',
  'COLORTERM',
  'TERM',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'WT_SESSION',
  'CONEMUPID',
  'TMUX',
  'TMUX_PANE',
  'STY',
  'WINDOW',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
]);

/**
 * Split a UTF-8 string into raw byte chunks encoded as base64, intentionally splitting
 * multi-byte UTF-8 sequences across chunk boundaries.
 *
 * @param {string} text
 * @param {number} [chunkSize=1]
 * @returns {string[]}
 */
export function splitUtf8ByteChunks(text, chunkSize = 1) {
  const bytes = Buffer.from(String(text ?? ''), 'utf8');
  const step = Math.max(1, Math.trunc(Number(chunkSize) || 1));
  /** @type {string[]} */
  const chunks = [];
  for (let i = 0; i < bytes.length; i += step) {
    chunks.push(bytes.subarray(i, i + step).toString('base64'));
  }
  return chunks;
}

/**
 * Wrap a payload in xterm bracketed-paste markers (`\x1b[200~` ... `\x1b[201~`).
 *
 * @param {string} payload
 * @returns {string}
 */
export function buildBracketedPasteSequence(payload) {
  return `\x1b[200~${String(payload ?? '')}\x1b[201~`;
}

/**
 * Format an SGR 1006 mouse sequence (`\x1b[<btn;col;rowM` or `m`).
 *
 * @param {{ btn: number, col: number, row: number, release?: boolean }} ev
 * @returns {string}
 */
export function buildSgrMouseSequence({ btn, col, row, release = false }) {
  return `\x1b[<${Math.trunc(btn)};${Math.trunc(col)};${Math.trunc(row)}${release ? 'm' : 'M'}`;
}

/**
 * Lightweight pure-JS VT100/xterm cursor-grid emulator mirroring `posix-pty-driver.py` and `conpty-driver.cs`.
 *
 * @param {number} cols
 * @param {number} rows
 */
export function createVtScreen(cols, rows) {
  let width = Math.max(1, Math.trunc(cols) || 80);
  let height = Math.max(1, Math.trunc(rows) || 24);
  /** @type {Map<number, string[]>} */
  const grid = new Map();
  let curRow = 1;
  let curCol = 1;
  let state = 'text';
  let csiBuf = '';
  let oscEsc = false;

  const ensureRow = (r) => {
    let row = grid.get(r);
    if (!row) {
      row = Array(width).fill(' ');
      grid.set(r, row);
    } else if (row.length < width) {
      while (row.length < width) row.push(' ');
    }
    return row;
  };

  const clearScreen = () => {
    grid.clear();
    curRow = 1;
    curCol = 1;
  };

  const clearEol = () => {
    const row = ensureRow(curRow);
    for (let i = Math.max(0, curCol - 1); i < row.length; i++) row[i] = ' ';
  };

  const parseNum = (s, fallback) => {
    if (!s || !/^\d+$/.test(s)) return fallback;
    return Number.parseInt(s, 10);
  };

  const handleCsi = (paramStr, finalCh) => {
    if (finalCh === 'H' || finalCh === 'f') {
      const parts = paramStr ? paramStr.split(';') : [];
      curRow = Math.max(1, Math.min(height, parseNum(parts[0], 1)));
      curCol = Math.max(1, Math.min(width, parseNum(parts[1], 1)));
      return;
    }
    if (finalCh === 'J') {
      const mode = parseNum(paramStr, 0);
      if (mode === 2 || mode === 3) {
        clearScreen();
      } else if (mode === 0) {
        clearEol();
        for (const r of grid.keys()) {
          if (r > curRow) grid.delete(r);
        }
      }
      return;
    }
    if (finalCh === 'K') {
      const mode = parseNum(paramStr, 0);
      if (mode === 0) clearEol();
      else if (mode === 2) grid.set(curRow, Array(width).fill(' '));
      return;
    }
    if (finalCh === 'C') {
      curCol = Math.min(width, curCol + Math.max(1, parseNum(paramStr, 1)));
    } else if (finalCh === 'D') {
      curCol = Math.max(1, curCol - Math.max(1, parseNum(paramStr, 1)));
    } else if (finalCh === 'A') {
      curRow = Math.max(1, curRow - Math.max(1, parseNum(paramStr, 1)));
    } else if (finalCh === 'B') {
      curRow = Math.min(height, curRow + Math.max(1, parseNum(paramStr, 1)));
    } else if (finalCh === 'G') {
      curCol = Math.max(1, Math.min(width, parseNum(paramStr, 1)));
    }
  };

  const feed = (chunk) => {
    const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
    for (const ch of str) {
      const cp = ch.codePointAt(0) ?? 0;
      if (state === 'text') {
        if (ch === '\x1b') {
          state = 'esc';
        } else if (ch === '\r') {
          curCol = 1;
        } else if (ch === '\n') {
          curRow = Math.min(height, curRow + 1);
          curCol = 1;
        } else if (ch === '\b') {
          curCol = Math.max(1, curCol - 1);
        } else if (cp >= 32 && cp !== 127) {
          if (curRow >= 1 && curRow <= height && curCol >= 1 && curCol <= width) {
            const row = ensureRow(curRow);
            row[curCol - 1] = ch;
          }
          curCol = Math.min(width + 1, curCol + 1);
        }
      } else if (state === 'esc') {
        if (ch === '[') {
          state = 'csi';
          csiBuf = '';
        } else if (ch === ']') {
          state = 'osc';
          oscEsc = false;
        } else if (ch === '(' || ch === ')' || ch === '*' || ch === '+') {
          state = 'charset';
        } else {
          state = 'text';
        }
      } else if (state === 'charset') {
        state = 'text';
      } else if (state === 'csi') {
        if (cp >= 0x40 && cp <= 0x7e) {
          handleCsi(csiBuf, ch);
          state = 'text';
        } else {
          csiBuf += ch;
        }
      } else if (state === 'osc') {
        if (oscEsc) {
          oscEsc = false;
          if (ch === '\\') state = 'text';
        } else if (ch === '\x07') {
          state = 'text';
        } else if (ch === '\x1b') {
          oscEsc = true;
        }
      }
    }
  };

  const rowText = (r) => {
    const row = grid.get(r);
    return row ? row.slice(0, width).join('') : '';
  };

  const allRows = () => {
    const out = [];
    for (let r = 1; r <= height; r++) out.push(rowText(r));
    return out;
  };

  const hasText = (needle) => {
    if (!needle) return true;
    for (let r = 1; r <= height; r++) {
      if (rowText(r).includes(needle)) return true;
    }
    return false;
  };

  const maxVisibleRowWidth = () => {
    let maxW = 0;
    for (let r = 1; r <= height; r++) {
      const trimmed = rowText(r).trimEnd();
      if (trimmed.length > maxW) maxW = trimmed.length;
    }
    return maxW;
  };

  const resize = (nextCols, nextRows) => {
    width = Math.max(1, Math.trunc(nextCols) || width);
    height = Math.max(1, Math.trunc(nextRows) || height);
    curRow = Math.max(1, Math.min(height, curRow));
    curCol = Math.max(1, Math.min(width, curCol));
  };

  return {
    get cols() {
      return width;
    },
    get rows() {
      return height;
    },
    feed,
    resize,
    rowText,
    allRows,
    hasText,
    maxVisibleRowWidth,
  };
}

/**
 * Evaluate POSIX PTY termios & VT teardown invariants from a `posix-pty-driver.py` payload.
 *
 * @param {Record<string, any>} payload
 * @param {string} ptyOutput
 * @param {{ requireOscProgressClear?: boolean, expectMouseOn?: boolean, expectHoverMode?: boolean }} [options]
 * @returns {{ ok: boolean, failures: string[] }}
 */
export function evaluatePosixPtyRestore(payload, ptyOutput, options = {}) {
  const { requireOscProgressClear = false, expectMouseOn = true } = options;
  /** @type {string[]} */
  const failures = [];

  if (payload?.initialEcho !== true) failures.push('PTY should start with termios ECHO enabled');
  if (payload?.initialCanon !== true) failures.push('PTY should start with termios ICANON enabled');
  if (payload?.rawModeEntered !== true) failures.push('TUI must enter raw mode (ECHO/ICANON off) while running');
  if (payload?.restoredEcho !== true) failures.push('TUI exit must restore termios ECHO flag');
  if (payload?.restoredCanon !== true) failures.push('TUI exit must restore termios ICANON flag');
  if (payload?.sawAltEnter !== true) failures.push('PTY output must include alt-screen enter (\\x1b[?1049h)');
  if (payload?.sawAltExit !== true) failures.push('PTY output must include alt-screen exit (\\x1b[?1049l)');
  if (payload?.sawCursorRestore !== true) failures.push('PTY output must include cursor restore (\\x1b[?25h)');
  if (options.expectHoverMode && payload?.sawHoverOn !== true) {
    failures.push('PTY startup must enable Any-Event mouse tracking (\\x1b[?1003h\\x1b[?1006h)');
  }
  if ((expectMouseOn || options.expectHoverMode) && payload?.sawMouseOn !== true) {
    failures.push('PTY output must enable click or Any-Event SGR mouse tracking');
  }
  if (payload?.sawMouseOff !== true) {
    failures.push('PTY output must disable mouse tracking on exit (\\x1b[?1003l\\x1b[?1000l\\x1b[?1006l)');
  }
  if (payload?.sawBracketedPasteOff !== true) {
    failures.push('PTY output must disable bracketed paste (\\x1b[?2004l)');
  }
  if (requireOscProgressClear && payload?.sawOscProgressClear !== true) {
    failures.push('PTY output must emit OSC 9;4 progress clear (\\x1b]9;4;0)');
  }
  const text = String(ptyOutput ?? '');
  for (const token of ['UnhandledPromiseRejection', 'TypeError', 'ReferenceError']) {
    if (text.includes(token)) failures.push(`PTY output contained runtime error token: ${token}`);
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Evaluate Windows ConPTY raw-mode lifecycle, Ctrl-C/VT-mode cleanup, and cursor restoration
 * from a `conpty-driver.exe --child-probe` report.
 *
 * @param {Record<string, any> | null | undefined} probe
 * @param {string} ptyOutput
 * @returns {{ ok: boolean, failures: string[] }}
 */
export function evaluateConPtyConsoleRestore(probe, ptyOutput) {
  /** @type {string[]} */
  const failures = [];
  if (!probe || probe.ok !== true) {
    failures.push(`ConPTY child probe failed or missing: ${probe?.error || 'no probe report'}`);
    return { ok: false, failures };
  }
  if (!probe.hasInitialInputMode || !probe.hasAfterInputMode) {
    failures.push('ConPTY probe could not read STD_INPUT_HANDLE console mode before/after exit');
  }
  if (!probe.hasInitialOutputMode || !probe.hasAfterOutputMode) {
    failures.push('ConPTY probe could not read STD_OUTPUT_HANDLE console mode before/after exit');
  }
  if (probe.sawRawMode !== true) {
    failures.push('TUI did not enter Windows raw mode (ENABLE_LINE_INPUT & ENABLE_ECHO_INPUT cleared)');
  }

  const initIn = Number(probe.initialInputMode) >>> 0;
  const afterIn = Number(probe.afterInputMode) >>> 0;
  const initOut = Number(probe.initialOutputMode) >>> 0;
  const afterOut = Number(probe.afterOutputMode) >>> 0;

  const {
    ENABLE_PROCESSED_INPUT,
    ENABLE_LINE_INPUT,
    ENABLE_ECHO_INPUT,
    ENABLE_VIRTUAL_TERMINAL_INPUT,
    ENABLE_PROCESSED_OUTPUT,
    ENABLE_WRAP_AT_EOL_OUTPUT,
    ENABLE_VIRTUAL_TERMINAL_PROCESSING,
  } = WIN_CONSOLE_MODES;

  for (const [name, flag] of [
    ['ENABLE_PROCESSED_INPUT', ENABLE_PROCESSED_INPUT],
    ['ENABLE_LINE_INPUT', ENABLE_LINE_INPUT],
    ['ENABLE_ECHO_INPUT', ENABLE_ECHO_INPUT],
    ['ENABLE_VIRTUAL_TERMINAL_INPUT', ENABLE_VIRTUAL_TERMINAL_INPUT],
  ]) {
    const beforeSet = (initIn & flag) !== 0;
    const afterSet = (afterIn & flag) !== 0;
    if (beforeSet !== afterSet) {
      failures.push(
        `Windows input console flag ${name} was not restored (initial=${beforeSet}, after=${afterSet}, init=0x${initIn.toString(16)}, after=0x${afterIn.toString(16)})`
      );
    }
  }

  for (const [name, flag] of [
    ['ENABLE_PROCESSED_OUTPUT', ENABLE_PROCESSED_OUTPUT],
    ['ENABLE_WRAP_AT_EOL_OUTPUT', ENABLE_WRAP_AT_EOL_OUTPUT],
  ]) {
    if ((initOut & flag) !== 0 && (afterOut & flag) === 0) {
      failures.push(
        `Windows output console flag ${name} was cleared across exit (init=0x${initOut.toString(16)}, after=0x${afterOut.toString(16)})`
      );
    }
  }
  if ((initOut & ENABLE_VIRTUAL_TERMINAL_PROCESSING) !== 0 && (afterOut & ENABLE_VIRTUAL_TERMINAL_PROCESSING) === 0) {
    failures.push(
      `Windows output VT flag ENABLE_VIRTUAL_TERMINAL_PROCESSING was cleared across exit (init=0x${initOut.toString(16)}, after=0x${afterOut.toString(16)})`
    );
  }

  if (probe.afterCursorVisible !== true) {
    failures.push('ConPTY console cursor was not restored to visible (bVisible=true) after exit');
  }

  const text = String(ptyOutput ?? '');
  for (const token of ['UnhandledPromiseRejection', 'TypeError', 'ReferenceError']) {
    if (text.includes(token)) failures.push(`ConPTY output contained runtime error token: ${token}`);
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Serialize a structured ConPTY host plan for `conpty-driver.exe --plan`.
 *
 * @param {{
 *   targetExe: string,
 *   targetArgs?: string[],
 *   cwd: string,
 *   initialCols?: number,
 *   initialRows?: number,
 *   stepTimeoutMs?: number,
 *   useProbe?: boolean,
 *   probeOutPath?: string | null,
 *   steps: Array<Record<string, any>>,
 * }} plan
 * @returns {string}
 */
export function serializeConPtyPlan(plan) {
  const lines = [
    `TARGET_EXE=${plan.targetExe}`,
    ...(plan.targetArgs || []).map((a) => `TARGET_ARG=${a}`),
    `CWD=${plan.cwd}`,
    `INITIAL_COLS=${Math.trunc(plan.initialCols ?? 100)}`,
    `INITIAL_ROWS=${Math.trunc(plan.initialRows ?? 30)}`,
    `STEP_TIMEOUT_MS=${Math.trunc(plan.stepTimeoutMs ?? DEFAULT_PTY_STEP_TIMEOUT_S * 1000)}`,
    `USE_PROBE=${plan.useProbe === false ? '0' : '1'}`,
  ];
  if (plan.useProbe !== false && plan.probeOutPath) {
    lines.push(`PROBE_OUT=${plan.probeOutPath}`);
  }
  for (const step of plan.steps || []) {
    if (step.type === 'wait_initial' || step.type === 'exit_wait') {
      lines.push(`STEP=${step.type}`);
    } else if (step.type === 'resize') {
      const minLen = step.minLineLen ?? Math.max(40, Number(step.cols) - 10);
      lines.push(`STEP=resize|${Math.trunc(step.cols)}|${Math.trunc(step.rows)}|${Math.trunc(minLen)}`);
    } else if (step.type === 'resize_storm') {
      const pairs = (step.sizes || []).map(([c, r]) => `${Math.trunc(c)}x${Math.trunc(r)}`).join(',');
      const minLen = step.minLineLen ?? Math.max(40, Number(step.finalCols) - 10);
      lines.push(
        `STEP=resize_storm|${pairs}|${Math.trunc(step.delayMs ?? 25)}|${Math.trunc(step.finalCols)}|${Math.trunc(step.finalRows)}|${Math.trunc(minLen)}`
      );
    } else if (step.type === 'write') {
      const b64 = Buffer.from(String(step.text ?? ''), 'utf8').toString('base64');
      lines.push(`STEP=write_b64|${b64}|${Math.trunc(step.settleMs ?? 80)}`);
    } else if (step.type === 'hover_chip' || step.type === 'wait_discover') {
      const fields = step.type === 'hover_chip' ? step.labels : [step.contains];
      const encoded = fields.map((text) => Buffer.from(text, 'utf8').toString('base64'));
      lines.push(`STEP=${step.type}|${encoded.join('|')}`);
    } else if (step.type === 'wait_screen') {
      lines.push(`STEP=${step.absent ? 'wait_screen_absent' : 'wait_screen'}|${step.contains}`);
    } else if (step.type === 'assert_alive') {
      lines.push(`STEP=assert_alive|${Math.trunc(step.waitMs ?? 150)}`);
    } else {
      throw new Error(`Unsupported ConPTY plan step type: ${step.type}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function buildMinimalPath() {
  const dirs = [path.dirname(process.execPath)];
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    dirs.push(path.join(sysRoot, 'System32'));
  } else {
    dirs.push('/usr/bin', '/bin');
  }
  return [...new Set(dirs.filter(Boolean))].join(path.delimiter);
}

function seedSandboxCaches(cacheDir, configDir) {
  const now = Math.trunc(Date.now());
  fs.mkdirSync(cacheDir, { recursive: true });

  /** @type {Record<string, any>} */
  const versionCache = { schemaVersion: 2, installedById: {} };
  for (const item of getEffectiveCatalog()) {
    const src = item?.latestSource;
    if (src && src.type !== 'none') {
      if (src.type === 'npm' && typeof src.pkg === 'string' && src.pkg.trim()) {
        versionCache[`npm:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
      } else if (src.type === 'pypi' && typeof src.pkg === 'string' && src.pkg.trim()) {
        versionCache[`pypi:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
      } else if (src.type === 'github' && typeof src.repo === 'string' && src.repo.trim()) {
        versionCache[`github:${src.repo.trim()}`] = { version: '1.0.0', ts: now };
      }
    }
    if (typeof item?.githubRepo === 'string' && item.githubRepo.trim()) {
      versionCache[`stars:${item.githubRepo.trim()}`] = { stars: 1000, ts: now };
    }
  }

  writeVersionCache(versionCache, { cacheDir });
  if (configDir && path.resolve(configDir) !== path.resolve(cacheDir)) {
    fs.mkdirSync(configDir, { recursive: true });
    writeVersionCache(versionCache, { cacheDir: configDir });
  }
  writeCachedRemoteRegistry(loadBundledRegistry(), DEFAULT_REGISTRY_URL, now, cacheDir);

  fs.writeFileSync(
    path.join(cacheDir, 'self-update-cache.json'),
    JSON.stringify(
      {
        latestVersion: PKG.version,
        checkedAt: now,
        releaseUrl: 'https://github.com/littledog-inds/harness-mgr/releases',
        publishedAt: null,
      },
      null,
      2
    ),
    { encoding: 'utf8', mode: 0o600 }
  );
}

/**
 * Create an isolated, offline, secret-free sandbox for real PTY / ConPTY sessions.
 *
 * @param {{
 *   term?: string,
 *   extraEnv?: Record<string, string>,
 *   seedCaches?: boolean,
 *   prefix?: string,
 * }} [options]
 */
export function createPtySandbox(options = {}) {
  const { term = 'xterm-256color', extraEnv = {}, seedCaches = true, prefix = 'hm-pty-' } = options;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(tmp, 'home');
  const xdgConfig = path.join(tmp, 'xdg-config');
  const xdgCache = path.join(tmp, 'xdg-cache');
  const appdata = path.join(tmp, 'appdata');
  const localappdata = path.join(tmp, 'localappdata');
  const work = path.join(tmp, 'work');

  for (const dir of [home, xdgConfig, xdgCache, appdata, localappdata, work]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const cacheDir =
    process.platform === 'win32'
      ? path.join(localappdata, 'harness-mgr')
      : path.join(xdgCache, 'harness-mgr');
  const configDir =
    process.platform === 'win32'
      ? path.join(localappdata, 'harness-mgr')
      : path.join(xdgConfig, 'harness-mgr');

  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith('HM_') || upper.startsWith('WSL_') || STRIPPED_ENV_KEYS.has(upper)) {
      continue;
    }
    env[key] = value;
  }

  env.PATH = buildMinimalPath();
  env.HOME = home;
  env.USERPROFILE = home;
  env.XDG_CONFIG_HOME = xdgConfig;
  env.XDG_CACHE_HOME = xdgCache;
  env.APPDATA = appdata;
  env.LOCALAPPDATA = localappdata;
  env.HM_CONFIG_DIR = configDir;
  env.HM_NO_AUTO_BACKUP = '1';
  env.HM_NO_WELCOME = '1';
  env.HM_NO_PATH_CHECK = '1';
  env.HM_OFFLINE = '1';
  env.HM_DISABLE_HOST_DISCOVERY = '1';
  env.TERM = term;

  for (const [key, value] of Object.entries(extraEnv || {})) {
    if (value === undefined || value === null) delete env[key];
    else env[key] = String(value);
  }

  if (seedCaches) {
    seedSandboxCaches(cacheDir, configDir);
  }

  return { tmp, home, xdgConfig, xdgCache, appdata, localappdata, work, cacheDir, configDir, env };
}

/**
 * Locate python3 on POSIX systems for `pty.openpty()` execution.
 */
export function resolvePython3() {
  if (process.platform === 'win32') {
    return { ok: false, bin: null, reason: 'POSIX PTY requires Linux/macOS' };
  }
  const check = spawnSync('python3', ['-c', 'import pty, termios, sys; print(sys.executable)'], {
    encoding: 'utf8',
    shell: false,
    timeout: 5000,
  });
  if (check.error || check.status !== 0) {
    return { ok: false, bin: null, reason: 'python3 with pty/termios is unavailable' };
  }
  return { ok: true, bin: (check.stdout || '').trim() || 'python3', reason: null };
}

/**
 * Run a scripted real POSIX OS PTY session via `scripts/lib/posix-pty-driver.py`.
 *
 * @param {{
 *   pyBin: string,
 *   sandbox: ReturnType<typeof createPtySandbox>,
 *   argv?: string[],
 *   initialCols?: number,
 *   initialRows?: number,
 *   stepTimeoutSec?: number,
 *   sessionTimeoutMs?: number,
 *   extraEnv?: Record<string, string>,
 *   steps: Array<Record<string, any>>,
 *   requireOscProgressClear?: boolean,
 *   expectMouseOn?: boolean,
 *   expectHoverMode?: boolean,
 * }} options
 */
export function runPosixPtyScenario(options) {
  const {
    pyBin,
    sandbox,
    argv = [process.execPath, HM_BIN],
    initialCols = 100,
    initialRows = 30,
    stepTimeoutSec = DEFAULT_PTY_STEP_TIMEOUT_S,
    sessionTimeoutMs = DEFAULT_PTY_SESSION_TIMEOUT_MS,
    extraEnv = {},
    steps,
    requireOscProgressClear = false,
    expectMouseOn = true,
  } = options;

  const planPath = path.join(sandbox.tmp, `pty-plan-${crypto.randomBytes(6).toString('hex')}.json`);
  const plan = {
    argv,
    cwd: sandbox.work,
    initialCols,
    initialRows,
    stepTimeoutSec,
    steps,
  };
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), { encoding: 'utf8', mode: 0o600 });

  const env = { ...sandbox.env, ...extraEnv };
  try {
    const res = spawnSync(pyBin, [POSIX_PTY_DRIVER_PATH, planPath], {
      cwd: sandbox.work,
      env,
      encoding: 'utf8',
      shell: false,
      timeout: sessionTimeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });

    if (res.error) throw new Error(`POSIX PTY driver spawn error: ${res.error.message}`);
    if (res.signal) throw new Error(`POSIX PTY driver terminated by signal ${res.signal}`);
    if (res.status !== 0) {
      throw new Error(
        `POSIX PTY driver exited ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      );
    }

    /** @type {Record<string, any>} */
    let payload;
    try {
      payload = JSON.parse(res.stdout);
    } catch (err) {
      const snippet = String(res.stdout || '').slice(0, 400);
      const stderrSnippet = String(res.stderr || '').slice(0, 400);
      throw new Error(
        `POSIX PTY driver emitted invalid JSON (${err instanceof Error ? err.message : String(err)})\nstdout:\n${snippet}\nstderr:\n${stderrSnippet}`
      );
    }
    const ptyOutput = Buffer.from(payload.outputB64 || '', 'base64').toString('utf8');
    const cleanRestore = evaluatePosixPtyRestore(payload, ptyOutput, {
      requireOscProgressClear,
      expectMouseOn,
      expectHoverMode: options.expectHoverMode,
    });
    return { payload, ptyOutput, cleanRestore };
  } finally {
    try {
      fs.unlinkSync(planPath);
    } catch {
      /* Temp plan file may already be cleaned up. */
    }
  }
}

/**
 * Locate a C# compiler on Windows capable of compiling `conpty-driver.cs` (Roslyn `csc.dll` or inbox `.NET Framework 4.x csc.exe`).
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveConPtyCompiler(env = process.env) {
  if (process.platform !== 'win32') {
    return { ok: false, kind: null, error: 'ConPTY compiler is only available on Windows.' };
  }
  const roslyn = resolveRoslynCompiler(env);
  if (roslyn.ok) {
    return { ok: true, kind: 'roslyn', ...roslyn };
  }
  const sysRoot = env.SystemRoot || 'C:\\Windows';
  const refDir = path.join(sysRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  const cscExe = path.join(refDir, 'csc.exe');
  const mscorlib = path.join(refDir, 'mscorlib.dll');
  const systemDll = path.join(refDir, 'System.dll');
  if (fs.existsSync(cscExe) && fs.existsSync(mscorlib) && fs.existsSync(systemDll)) {
    return { ok: true, kind: 'framework-csc', cscExe, mscorlib, systemDll };
  }
  return {
    ok: false,
    kind: null,
    error: `${roslyn.error} Fallback csc.exe was also not found at "${cscExe}".`,
  };
}

function compileCSharpExe({ compiler, sourcePath, outPath, platform = 'anycpu' }) {
  const commonArgs = [
    '/nologo',
    '/nostdlib',
    '/optimize+',
    '/target:exe',
    `/platform:${platform}`,
    `/r:${compiler.mscorlib}`,
    `/r:${compiler.systemDll}`,
    ...(sourcePath === CONPTY_DRIVER_SOURCE_PATH
      ? [`/r:${path.join(path.dirname(compiler.systemDll), 'System.Core.dll')}`]
      : []),
    `/out:${outPath}`,
    sourcePath,
  ];
  const exe = compiler.kind === 'roslyn' ? compiler.dotnetExe : compiler.cscExe;
  const args = compiler.kind === 'roslyn' ? [compiler.cscDll, '/deterministic', ...commonArgs] : commonArgs;

  const res = spawnSync(exe, args, {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: CONPTY_COMPILE_TIMEOUT_MS,
  });
  if (res.error || res.signal || res.status !== 0) {
    const detail = (res.stderr || res.stdout || res.error?.message || `exit ${res.status}`).trim();
    throw new Error(`Failed to compile ${path.basename(outPath)}: ${detail}`);
  }
  return outPath;
}

/**
 * Compile `scripts/lib/conpty-driver.cs` into `<outDir>/conpty-driver.exe` on Windows.
 *
 * @param {string} outDir
 * @param {NodeJS.ProcessEnv} [env]
 */
export function compileConPtyDriver(outDir, env = process.env) {
  const compiler = resolveConPtyCompiler(env);
  if (!compiler.ok) {
    throw new Error(compiler.error);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'conpty-driver.exe');
  const hostPlatform = process.arch === 'arm64' ? 'arm64' : 'x64';
  compileCSharpExe({
    compiler,
    sourcePath: CONPTY_DRIVER_SOURCE_PATH,
    outPath,
    platform: hostPlatform,
  });
  return { exePath: outPath, compilerKind: compiler.kind };
}

/**
 * Compile the real Windows PE `hm.exe` launcher and stage it alongside a minimal ESM `bin/hm.js`
 * entry shim pointing at the repo's real `bin/hm.js`.
 *
 * @param {string} stageDir
 * @param {NodeJS.ProcessEnv} [env]
 */
export function buildStagedWindowsLauncher(stageDir, env = process.env) {
  const hostArch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const appDir = path.join(stageDir, 'hm launcher app');
  const binDir = path.join(appDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });

  const exePath = path.join(appDir, 'hm.exe');
  const roslyn = resolveRoslynCompiler(env);
  if (roslyn.ok) {
    const built = buildWindowsLaunchers({ arch: hostArch, outDir: path.join(stageDir, 'compiled') });
    fs.copyFileSync(built.artifacts[0].outPath, exePath);
  } else {
    const compiler = resolveConPtyCompiler(env);
    if (!compiler.ok) throw new Error(compiler.error);
    compileCSharpExe({
      compiler,
      sourcePath: LAUNCHER_SOURCE_PATH,
      outPath: exePath,
      platform: hostArch,
    });
  }

  const bytes = fs.readFileSync(exePath);
  const machine = readPeMachine(bytes);
  const expectedMachine = PE_MACHINE_BY_ARCH[hostArch];
  if (machine !== expectedMachine) {
    throw new Error(
      `Staged hm.exe has unexpected PE machine 0x${machine === null ? 'invalid' : machine.toString(16)} (expected 0x${expectedMachine.toString(16)})`
    );
  }

  fs.writeFileSync(path.join(appDir, 'package.json'), '{"type":"module"}\n', { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(
    path.join(binDir, 'hm.js'),
    `import ${JSON.stringify(pathToFileURL(HM_BIN).href)};\n`,
    { encoding: 'utf8', mode: 0o600 }
  );

  return { appDir, exePath, arch: hostArch, machine };
}

/**
 * Run a scripted Windows ConPTY scenario via compiled `conpty-driver.exe`.
 *
 * @param {{
 *   driverExe: string,
 *   sandbox: ReturnType<typeof createPtySandbox>,
 *   targetExe?: string,
 *   targetArgs?: string[],
 *   initialCols?: number,
 *   initialRows?: number,
 *   stepTimeoutMs?: number,
 *   sessionTimeoutMs?: number,
 *   useProbe?: boolean,
 *   extraEnv?: Record<string, string>,
 *   steps: Array<Record<string, any>>,
 * }} options
 */
export function runWindowsConPtyScenario(options) {
  const {
    driverExe,
    sandbox,
    targetExe = process.execPath,
    targetArgs = [HM_BIN],
    initialCols = 100,
    initialRows = 30,
    stepTimeoutMs = DEFAULT_PTY_STEP_TIMEOUT_S * 1000,
    sessionTimeoutMs = DEFAULT_PTY_SESSION_TIMEOUT_MS,
    useProbe = true,
    extraEnv = {},
    steps,
  } = options;

  const id = crypto.randomBytes(6).toString('hex');
  const planPath = path.join(sandbox.tmp, `conpty-plan-${id}.txt`);
  const probeOutPath = useProbe ? path.join(sandbox.tmp, `conpty-probe-${id}.json`) : null;
  const planText = serializeConPtyPlan({
    targetExe,
    targetArgs,
    cwd: sandbox.work,
    initialCols,
    initialRows,
    stepTimeoutMs,
    useProbe,
    probeOutPath,
    steps,
  });
  fs.writeFileSync(planPath, planText, { encoding: 'utf8', mode: 0o600 });

  const env = { ...sandbox.env, ...extraEnv };
  try {
    const res = spawnSync(driverExe, ['--plan', planPath], {
      cwd: sandbox.work,
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: sessionTimeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });

    if (res.error) throw new Error(`ConPTY driver spawn error: ${res.error.message}`);
    if (res.signal) throw new Error(`ConPTY driver terminated by signal ${res.signal}`);
    if (res.status !== 0) {
      throw new Error(`ConPTY driver exited ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    }

    /** @type {Record<string, any>} */
    let payload;
    try {
      payload = JSON.parse(res.stdout);
    } catch (err) {
      const snippet = String(res.stdout || '').slice(0, 400);
      const stderrSnippet = String(res.stderr || '').slice(0, 400);
      throw new Error(
        `ConPTY driver emitted invalid JSON (${err instanceof Error ? err.message : String(err)})\nstdout:\n${snippet}\nstderr:\n${stderrSnippet}`
      );
    }
    const ptyOutput = Buffer.from(payload.outputB64 || '', 'base64').toString('utf8');
    const consoleRestore = useProbe
      ? evaluateConPtyConsoleRestore(payload.probe, ptyOutput)
      : { ok: true, failures: [] };
    return { payload, ptyOutput, consoleRestore };
  } finally {
    for (const file of [planPath, probeOutPath]) {
      if (!file) continue;
      try {
        fs.unlinkSync(file);
      } catch {
        /* Temp plan/probe file may already be cleaned up. */
      }
    }
  }
}
