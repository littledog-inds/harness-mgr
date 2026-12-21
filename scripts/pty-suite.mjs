#!/usr/bin/env node
// Standalone real OS PTY (Linux/macOS) and Windows ConPTY terminal-emulator QA suite (#651).
// Zero runtime npm dependencies (Node >= 20, ESM, shell: false everywhere).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isDirectRun } from './extract-release-notes.mjs';
import { saveConfigSafe } from '../src/config.js';
import {
  DEFAULT_CONPTY_RESIZE_STORM_SIZES,
  DEFAULT_MULTIPLEXER_ENVS,
  DEFAULT_SIGWINCH_STORM_SIZES,
  buildSgrMouseSequence,
  buildStagedWindowsLauncher,
  compileConPtyDriver,
  createPtySandbox,
  resolveConPtyCompiler,
  resolvePython3,
  runPosixPtyScenario,
  runPreferencesScenario,
  runWindowsConPtyScenario,
  splitUtf8ByteChunks,
} from './lib/pty-harness.mjs';

const __filename = fileURLToPath(import.meta.url);

export function formatUsage() {
  return [
    'Usage:',
    '  node scripts/pty-suite.mjs [options]',
    '',
    'Options:',
    '  --json       Emit machine-readable JSON summary',
    '  -h, --help   Show this help message',
  ].join('\n');
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = { json: false, help: false, error: null };
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--json') opts.json = true;
    else return { ...opts, error: `Unknown argument "${arg}". Run with --help for usage.` };
  }
  return opts;
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    /* Best-effort teardown on Windows handle release lag. */
  }
}

// Discover at 120x30 with the inspector closed has a category column on
// the left and the status column on the right. Chip positions vary by host.
export function hoverSteps() {
  const write = (text) => ({ type: 'write', text });
  const move = (col, row) => write(buildSgrMouseSequence({ btn: 35, col, row }));
  const footer = (contains) => ({ type: 'wait_discover', contains });
  // Truecolor keycaps omit brackets. The ASCII separator distinguishes selection context from hover help.
  const selection = 'quit  | ';
  const all = 'Filter the list by all.';
  const essential = 'Filter the list by essential.';
  return [
    { type: 'wait_initial' },
    write('2'),
    footer(selection),
    move(9, 5), footer(essential),
    move(9, 4), footer(all),
    write('\x1b[17~'), footer(essential),
    write('\x1b[17;2~'), footer(all),
    write('\x1b[H'), footer(selection), // Home clears keyboard hover.
    move(112, 4), footer('Press s to change the sort order.'),
    { type: 'hover_chip', labels: ['up to date', ' update'] },
    footer('Available updates. Check versions in Installed.'),
    { type: 'hover_chip', labels: ['doctor', 'error', 'clean'] },
    footer('Doctor reports setup issues. Open Doctor to review fixes.'),
    // Hover the second row while the first stays selected.
    move(114, 8), footer('Available to install. Select the row and press Enter.'),
    write('q'),
  ];
}

export function runHoverScenario(name, options) {
  const sandbox = createPtySandbox();
  try {
    const saved = saveConfigSafe({
      hover: 'on', icons: 'ascii', viewMode: 'full', ui: { inspectorMode: 'popup' },
    }, { configDir: sandbox.configDir });
    if (!saved.ok) throw new Error('Cannot configure the hover sandbox');
    const steps = hoverSteps();
    const plan = { ...options, sandbox, initialCols: 120, initialRows: 30, steps };
    const result = options.driverExe
      ? runWindowsConPtyScenario({ ...plan, useProbe: true, stepTimeoutMs: 8000 })
      : runPosixPtyScenario({ ...plan, expectHoverMode: true, stepTimeoutSec: 8 });
    const { payload } = result;
    const restore = result.consoleRestore ?? result.cleanRestore;
    const failedSteps = payload.stepResults.filter((step) => !step.ok);
    return {
      name,
      ok: !payload.timedOut && payload.exitCode === 0 && payload.stepResults.length === steps.length &&
        !failedSteps.length && restore.ok,
      details: { exitCode: payload.exitCode, failedSteps, failures: restore.failures },
    };
  } finally {
    cleanupDir(sandbox.tmp);
  }
}

export function runPosixPtySuite() {
  const py = resolvePython3();
  if (!py.ok) {
    return { platform: process.platform, skipped: true, reason: py.reason, results: [], ok: true };
  }

  const sandbox = createPtySandbox();
  /** @type {Array<{ name: string, ok: boolean, details: Record<string, any> }>} */
  const results = [];
  try {
    // 1. tmux & screen multiplexer env sessions
    for (const [muxName, muxEnv] of Object.entries(DEFAULT_MULTIPLEXER_ENVS)) {
      const { payload, cleanRestore } = runPosixPtyScenario({
        pyBin: py.bin,
        sandbox,
        extraEnv: muxEnv,
        steps: [
          { type: 'wait_initial' },
          { type: 'write', text: 'P' },
          { type: 'wait_screen', contains: 'Preferences' },
          { type: 'write', text: '\x1b' },
          { type: 'wait_main_restored', modalTitle: 'Preferences' },
          { type: 'write', text: 'q' },
        ],
      });
      const ok =
        !payload.timedOut &&
        payload.exitCode === 0 &&
        payload.stepResults.every((s) => s.ok) &&
        cleanRestore.ok;
      results.push({
        name: `posix:${muxName}-env`,
        ok,
        details: { term: muxEnv.TERM, exitCode: payload.exitCode, failures: cleanRestore.failures },
      });
    }

    // 2. SIGWINCH burst storm (including <60x18 small-terminal dips and wide recovery)
    {
      const { payload, cleanRestore } = runPosixPtyScenario({
        pyBin: py.bin,
        sandbox,
        steps: [
          { type: 'wait_initial' },
          {
            type: 'sigwinch_storm',
            sizes: DEFAULT_SIGWINCH_STORM_SIZES,
            delayMs: 10,
            finalCols: 118,
            finalRows: 34,
            minLineLen: 112,
          },
          { type: 'write', text: 'q' },
        ],
      });
      const stormStep = payload.stepResults.find((s) => s.type === 'sigwinch_storm');
      const ok =
        !payload.timedOut &&
        payload.exitCode === 0 &&
        Boolean(stormStep?.ok) &&
        stormStep?.stuckTooSmall === false &&
        cleanRestore.ok;
      results.push({
        name: 'posix:sigwinch-storm',
        ok,
        details: {
          appliedCount: stormStep?.appliedCount ?? 0,
          finalCols: payload.finalCols,
          finalRows: payload.finalRows,
          failures: cleanRestore.failures,
        },
      });
    }

    // 3. Split multi-byte UTF-8, bracketed paste, and SGR 1006 mouse over real PTY
    {
      const { payload, cleanRestore } = runPosixPtyScenario({
        pyBin: py.bin,
        sandbox,
        steps: [
          { type: 'wait_initial' },
          // Bracketed paste on main screen with dangerous hotkeys must not quit or open modals
          { type: 'bracketed_paste', payload: 'qPN\r\n', chunkSize: 2, delayMs: 10 },
          { type: 'assert_alive', waitMs: 120, forbidTexts: ['Preferences', 'Activity & Notices'] },
          // Split multi-byte UTF-8 (2-, 3-, and 4-byte) into live filter
          { type: 'write', text: '/' },
          { type: 'write_chunks', chunksB64: splitUtf8ByteChunks('café-日🚀', 1), delayMs: 12 },
          { type: 'wait_screen', contains: 'café-日🚀' },
          // Split bracketed paste into live filter (embedded CR/LF + q + UTF-8)
          { type: 'bracketed_paste', payload: ' +q\r\né', chunkSize: 3, delayMs: 10 },
          { type: 'wait_screen', contains: 'café-日🚀 +q é' },
          { type: 'write', text: '\x1b' },
          { type: 'wait_screen', contains: 'Filter:', absent: true },
          // SGR 1006 mouse: click prefs button, wheel scroll, close, click Discover tab
          { type: 'sgr_mouse_click_text', row: 2, text: 'prefs', split: true, delayMs: 10 },
          { type: 'wait_screen', contains: 'Preferences' },
          { type: 'sgr_mouse', btn: 65, col: 50, row: 15, split: true, delayMs: 10 },
          { type: 'sgr_mouse', btn: 64, col: 50, row: 15, split: true, delayMs: 10 },
          { type: 'write', text: '\x1b' },
          { type: 'wait_main_restored', modalTitle: 'Preferences' },
          { type: 'sgr_mouse_click_text', row: 2, text: 'Discover', split: true, delayMs: 10 },
          { type: 'assert_alive', waitMs: 120, forbidTexts: ['Filter:'] },
          { type: 'write', text: 'q' },
        ],
      });
      const ok =
        !payload.timedOut &&
        payload.exitCode === 0 &&
        payload.stepResults.every((s) => s.ok) &&
        cleanRestore.ok;
      results.push({
        name: 'posix:utf8-paste-sgr-mouse',
        ok,
        details: {
          exitCode: payload.exitCode,
          failedSteps: payload.stepResults.filter((s) => !s.ok),
          failures: cleanRestore.failures,
        },
      });
    }
    results.push(runHoverScenario('posix:hover', { pyBin: py.bin }));
  } finally {
    cleanupDir(sandbox.tmp);
  }

  return {
    platform: process.platform,
    skipped: false,
    ok: results.every((r) => r.ok),
    results,
  };
}

export function runWindowsConPtySuite() {
  const compiler = resolveConPtyCompiler();
  if (!compiler.ok) {
    return { platform: process.platform, skipped: true, reason: compiler.error, results: [], ok: true };
  }

  const buildTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-conpty-suite-'));
  const sandbox = createPtySandbox({ prefix: 'hm-conpty-sbx-' });
  /** @type {Array<{ name: string, ok: boolean, details: Record<string, any> }>} */
  const results = [];

  try {
    const { exePath: driverExe } = compileConPtyDriver(path.join(buildTmp, 'driver'));
    const launcher = buildStagedWindowsLauncher(path.join(buildTmp, 'launcher'));

    const targets = [
      { label: 'hm-node', targetExe: process.execPath, targetArgs: [path.join(path.dirname(__filename), '..', 'bin', 'hm.js')] },
      { label: 'hm-exe', targetExe: launcher.exePath, targetArgs: [] },
    ];

    for (const target of targets) {
      results.push(runHoverScenario('conpty:' + target.label + ':hover', {
        driverExe, targetExe: target.targetExe, targetArgs: target.targetArgs,
      }));

      // Interactive + resize storm + raw-mode/VT-mode lifecycle
      const interactive = runPreferencesScenario(runWindowsConPtyScenario, {
        driverExe,
        sandbox,
        targetExe: target.targetExe,
        targetArgs: target.targetArgs,
        steps: [
          { type: 'wait_initial' },
          {
            type: 'resize_storm',
            sizes: DEFAULT_CONPTY_RESIZE_STORM_SIZES,
            delayMs: 30,
            finalCols: 120,
            finalRows: 34,
            minLineLen: 112,
          },
        ],
      });
      const okInteractive =
        !interactive.payload.timedOut &&
        interactive.payload.exitCode === 0 &&
        interactive.payload.stepResults.every((s) => s.ok) &&
        interactive.consoleRestore.ok;
      results.push({
        name: `conpty:${target.label}:interactive-resize`,
        ok: okInteractive,
        details: {
          exitCode: interactive.payload.exitCode,
          observedSizes: interactive.payload.probe?.observedSizes ?? [],
          failures: interactive.consoleRestore.failures,
        },
      });

      // Ctrl-C (\x03) raw-mode + VT-mode cleanup
      const ctrlC = runWindowsConPtyScenario({
        driverExe,
        sandbox,
        targetExe: target.targetExe,
        targetArgs: target.targetArgs,
        steps: [
          { type: 'wait_initial' },
          { type: 'write', text: '\x03' },
        ],
      });
      const okCtrlC =
        !ctrlC.payload.timedOut &&
        ctrlC.payload.exitCode === 0 &&
        ctrlC.payload.stepResults.every((s) => s.ok) &&
        ctrlC.consoleRestore.ok;
      results.push({
        name: `conpty:${target.label}:ctrl-c-cleanup`,
        ok: okCtrlC,
        details: {
          exitCode: ctrlC.payload.exitCode,
          failures: ctrlC.consoleRestore.failures,
        },
      });
    }
  } finally {
    cleanupDir(sandbox.tmp);
    cleanupDir(buildTmp);
  }

  return {
    platform: process.platform,
    skipped: false,
    ok: results.every((r) => r.ok),
    results,
  };
}

function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.error) {
    console.error(`[pty-suite] Error: ${cli.error}`);
    process.exit(2);
  }
  if (cli.help) {
    console.log(formatUsage());
    process.exit(0);
  }

  const summary = process.platform === 'win32' ? runWindowsConPtySuite() : runPosixPtySuite();
  if (cli.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else if (summary.skipped) {
    console.log(`[pty-suite] Skipped (${summary.platform}): ${summary.reason}`);
  } else {
    for (const item of summary.results) {
      console.log(`[pty-suite] ${item.ok ? 'PASS' : 'FAIL'} ${item.name}`);
      if (!item.ok) console.error(JSON.stringify(item.details, null, 2));
    }
  }
  process.exit(summary.ok && !(summary.skipped && process.env.GITHUB_ACTIONS === 'true') ? 0 : 1);
}

if (isDirectRun(process.argv[1], __filename)) {
  main();
}
