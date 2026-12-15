#!/usr/bin/env node
// Standalone real OS PTY (Linux/macOS) and Windows ConPTY terminal-emulator QA suite (#651).
// Zero runtime npm dependencies (Node >= 20, ESM, shell: false everywhere).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isDirectRun } from './extract-release-notes.mjs';
import {
  DEFAULT_CONPTY_RESIZE_STORM_SIZES,
  DEFAULT_MULTIPLEXER_ENVS,
  DEFAULT_SIGWINCH_STORM_SIZES,
  buildStagedWindowsLauncher,
  compileConPtyDriver,
  createPtySandbox,
  resolveConPtyCompiler,
  resolvePython3,
  runPosixPtyScenario,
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
      // Interactive + resize storm + raw-mode/VT-mode lifecycle
      const interactive = runWindowsConPtyScenario({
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
          { type: 'write', text: 'P' },
          { type: 'wait_screen', contains: 'Preferences' },
          { type: 'write', text: '\x1b' },
          { type: 'wait_screen', contains: 'Preferences', absent: true },
          { type: 'write', text: 'q' },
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
  process.exit(summary.ok ? 0 : 1);
}

if (isDirectRun(process.argv[1], __filename)) {
  main();
}
