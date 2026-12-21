// #651: Real OS PTY (Linux/macOS) and Windows ConPTY terminal-emulator test suite
// Covers tmux/screen env, SIGWINCH burst storms, split multi-byte UTF-8, bracketed paste,
// SGR 1006 mouse, and Windows ConPTY raw-mode / Ctrl-C / VT-mode / resize lifecycle for hm and hm.exe.

import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';

import { getIconMode, setColorEnabled, setIconMode, setTruecolorOverride, stripAnsi } from '../../src/ansi.js';
import { createInputDemuxer } from '../../src/tui/input.js';
import { buildFooter } from '../../src/tui/render-panels.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { handleFilterInputKeypress } from '../../src/tui/keypress/global.js';
import { rmTemp } from '../helpers/rm-temp.js';
import {
  CONPTY_DRIVER_SOURCE_PATH,
  DEFAULT_CONPTY_RESIZE_STORM_SIZES,
  DEFAULT_MULTIPLEXER_ENVS,
  DEFAULT_SIGWINCH_STORM_SIZES,
  HM_BIN,
  POSIX_PTY_DRIVER_PATH,
  WIN_CONSOLE_MODES,
  buildBracketedPasteSequence,
  buildSgrMouseSequence,
  buildStagedWindowsLauncher,
  compileConPtyDriver,
  conPtyPreferencesSteps,
  createPtySandbox,
  createVtScreen,
  evaluateConPtyConsoleRestore,
  evaluatePosixPtyRestore,
  resolveConPtyCompiler,
  resolvePython3,
  runPosixPtyScenario,
  runPreferencesScenario,
  runWindowsConPtyScenario,
  serializeConPtyPlan,
  splitUtf8ByteChunks,
} from '../../scripts/lib/pty-harness.mjs';
import { formatUsage, hoverSteps, parseCliArgs, runHoverScenario } from '../../scripts/pty-suite.mjs';

// ---------------------------------------------------------------------------
// 1. Cross-platform unit & contract tests (Linux / macOS / Windows / WSL)
// ---------------------------------------------------------------------------

test('#651: handleFilterInputKeypress accepts 2-, 3-, and 4-byte UTF-8 code points and backspaces whole code points', async () => {
  let renders = 0;
  const state = { filter: '', filtering: true, statusMessage: '' };
  const ctx = { state, core: { render: () => { renders += 1; } } };

  for (const ch of ['c', 'a', 'f', 'é', '-', '日', '🚀']) {
    await handleFilterInputKeypress(ctx, ch, { ctrl: false, meta: false });
  }
  assert.equal(state.filter, 'café-日🚀');
  assert.equal(renders, 7);

  // Backspace must remove the entire 4-byte emoji surrogate pair, not leave a lone high surrogate
  await handleFilterInputKeypress(ctx, '', { name: 'backspace' });
  assert.equal(state.filter, 'café-日');
  assert.equal(state.filter.includes('\uFFFD'), false);

  // Control characters must still be rejected
  await handleFilterInputKeypress(ctx, '\x07', { ctrl: false, meta: false });
  assert.equal(state.filter, 'café-日');
});

test('#651: createInputDemuxer reassembles byte-split UTF-8, split bracketed paste, and split SGR mouse packets', async () => {
  const raw = new PassThrough();
  /** @type {Array<Record<string, any>>} */
  const mouseEvents = [];
  /** @type {string[]} */
  const pastes = [];
  const demux = createInputDemuxer(
    raw,
    (ev) => mouseEvents.push(ev),
    (text) => pastes.push(text)
  );
  const routed = new PassThrough();
  demux.on('data', (chunk) => routed.write(chunk));
  readline.emitKeypressEvents(routed);

  /** @type {string[]} */
  const keyChars = [];
  routed.on('keypress', (str) => {
    if (str) keyChars.push(str);
  });

  // 1. Byte-by-byte split 2-, 3-, and 4-byte UTF-8
  for (const b of Buffer.from('café-日🚀', 'utf8')) {
    raw.write(Buffer.from([b]));
  }
  // 2. Byte-by-byte split bracketed paste containing dangerous hotkeys + UTF-8
  for (const b of Buffer.from(buildBracketedPasteSequence('qPN\r\ncafé'), 'utf8')) {
    raw.write(Buffer.from([b]));
  }
  // 3. Byte-by-byte split SGR 1006 mouse press, wheel, and release
  const mouseStream =
    buildSgrMouseSequence({ btn: 0, col: 42, row: 2, release: false }) +
    buildSgrMouseSequence({ btn: 65, col: 42, row: 10, release: false }) +
    buildSgrMouseSequence({ btn: 0, col: 42, row: 2, release: true });
  for (const b of Buffer.from(mouseStream, 'ascii')) {
    raw.write(Buffer.from([b]));
  }

  await new Promise((r) => setTimeout(r, 40));
  demux.cleanup();

  assert.equal(keyChars.join(''), 'café-日🚀', 'Only non-paste, non-mouse UTF-8 characters should reach keypresses');
  assert.deepEqual(pastes, ['qPN\r\ncafé']);
  assert.deepEqual(mouseEvents, [
    { btn: 0, col: 42, row: 2, release: false },
    { btn: 65, col: 42, row: 10, release: false },
    { btn: 0, col: 42, row: 2, release: true },
  ]);
});

test('#651: createVtScreen tracks CUP, CUF, ED, EL, OSC, and resize dimensions', () => {
  const screen = createVtScreen(40, 10);
  screen.feed('\x1b]0;hm title\x07\x1b[2J\x1b[1;1Hhm v2.15.0\x1b[5CInstalled');
  assert.equal(screen.hasText('hm v2.15.0'), true);
  assert.equal(screen.hasText('Installed'), true);
  assert.equal(screen.rowText(1).trimEnd(), 'hm v2.15.0     Installed');

  screen.feed('\x1b[2;3HPreferences\x1b[K');
  assert.equal(screen.hasText('Preferences'), true);

  screen.feed('\x1b[2;1H\x1b[2K');
  assert.equal(screen.hasText('Preferences'), false);

  screen.resize(120, 34);
  screen.feed('\x1b[2J\x1b[1;1H' + 'x'.repeat(118));
  assert.equal(screen.cols, 120);
  assert.equal(screen.rows, 34);
  assert.equal(screen.maxVisibleRowWidth(), 118);
});

test('#651: createPtySandbox strips host multiplexer/token/CI env vars and isolates config/cache', () => {
  const prevTmux = process.env.TMUX;
  const prevSty = process.env.STY;
  const prevGhToken = process.env.GH_TOKEN;
  process.env.TMUX = '/tmp/host-tmux/default,99,0';
  process.env.STY = '99.pts-0.host';
  process.env.GH_TOKEN = 'ghp_unit_test_dummy_token_0000000000000000';

  const sandbox = createPtySandbox({
    term: DEFAULT_MULTIPLEXER_ENVS.tmux.TERM,
    extraEnv: DEFAULT_MULTIPLEXER_ENVS.tmux,
    seedCaches: false,
  });
  try {
    assert.equal(sandbox.env.TERM, 'tmux-256color');
    assert.equal(sandbox.env.TMUX, DEFAULT_MULTIPLEXER_ENVS.tmux.TMUX);
    assert.equal(sandbox.env.STY, undefined);
    assert.equal(sandbox.env.GH_TOKEN, undefined);
    assert.equal(sandbox.env.HM_OFFLINE, '1');
    assert.equal(sandbox.env.HM_NO_WELCOME, '1');
    assert.equal(sandbox.env.HM_NO_PATH_CHECK, '1');
    assert.equal(sandbox.env.HM_NO_AUTO_BACKUP, '1');
    assert.equal(sandbox.env.HOME, sandbox.home);
  } finally {
    if (prevTmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = prevTmux;
    if (prevSty === undefined) delete process.env.STY;
    else process.env.STY = prevSty;
    if (prevGhToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prevGhToken;
    rmTemp(sandbox.tmp);
  }
});

test('#651: evaluatePosixPtyRestore and evaluateConPtyConsoleRestore enforce strict raw/VT cleanup contracts', () => {
  const goodPosix = {
    initialEcho: true,
    initialCanon: true,
    rawModeEntered: true,
    restoredEcho: true,
    restoredCanon: true,
    sawAltEnter: true,
    sawAltExit: true,
    sawCursorRestore: true,
    sawMouseOn: true,
    sawMouseOff: true,
    sawBracketedPasteOff: true,
    sawOscProgressClear: true,
  };
  assert.deepEqual(evaluatePosixPtyRestore(goodPosix, 'clean', { requireOscProgressClear: true }), {
    ok: true,
    failures: [],
  });

  const hover = { ...goodPosix, sawHoverOn: true };
  const requireHover = { expectHoverMode: true };
  assert.equal(evaluatePosixPtyRestore(hover, '', requireHover).ok, true);
  assert.equal(evaluatePosixPtyRestore(goodPosix, '', requireHover).ok, false);
  assert.equal(evaluatePosixPtyRestore({ ...hover, sawMouseOff: false }, '', requireHover).ok, false);
  assert.equal(evaluatePosixPtyRestore({ ...hover, sawMouseOn: false }, '', requireHover).ok, false);

  const badPosix = evaluatePosixPtyRestore({ ...goodPosix, restoredEcho: false, sawMouseOff: false }, 'TypeError: boom');
  assert.equal(badPosix.ok, false);
  assert.ok(badPosix.failures.some((f) => f.includes('ECHO')));
  assert.ok(badPosix.failures.some((f) => f.includes('mouse tracking')));
  assert.ok(badPosix.failures.some((f) => f.includes('TypeError')));

  const {
    ENABLE_PROCESSED_INPUT,
    ENABLE_LINE_INPUT,
    ENABLE_ECHO_INPUT,
    ENABLE_VIRTUAL_TERMINAL_INPUT,
    ENABLE_PROCESSED_OUTPUT,
    ENABLE_WRAP_AT_EOL_OUTPUT,
    ENABLE_VIRTUAL_TERMINAL_PROCESSING,
  } = WIN_CONSOLE_MODES;
  const cookedIn = ENABLE_PROCESSED_INPUT | ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT;
  const vtOut = ENABLE_PROCESSED_OUTPUT | ENABLE_WRAP_AT_EOL_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING;

  const goodProbe = {
    ok: true,
    hasInitialInputMode: true,
    hasInitialOutputMode: true,
    hasAfterInputMode: true,
    hasAfterOutputMode: true,
    initialInputMode: cookedIn,
    initialOutputMode: vtOut,
    afterInputMode: cookedIn,
    afterOutputMode: vtOut,
    sawRawMode: true,
    afterCursorVisible: true,
  };
  assert.deepEqual(evaluateConPtyConsoleRestore(goodProbe, 'clean'), { ok: true, failures: [] });
  for (const flag of ['hasInitialInputMode', 'hasInitialOutputMode', 'hasAfterInputMode', 'hasAfterOutputMode']) {
    const missing = evaluateConPtyConsoleRestore({ ...goodProbe, [flag]: false, sawVtOutputOn: true }, 'clean');
    assert.equal(missing.ok, false, flag);
    assert.match(missing.failures[0], /could not read/, flag);
  }

  // Leaked VT input + missing ECHO + hidden cursor must fail loudly
  const leakedProbe = {
    ...goodProbe,
    afterInputMode: ENABLE_PROCESSED_INPUT | ENABLE_LINE_INPUT | ENABLE_VIRTUAL_TERMINAL_INPUT,
    afterCursorVisible: false,
  };
  const badConPty = evaluateConPtyConsoleRestore(leakedProbe, 'UnhandledPromiseRejection');
  assert.equal(badConPty.ok, false);
  assert.ok(badConPty.failures.some((f) => f.includes('ENABLE_ECHO_INPUT')));
  assert.ok(badConPty.failures.some((f) => f.includes('ENABLE_VIRTUAL_TERMINAL_INPUT')));
  assert.ok(badConPty.failures.some((f) => f.includes('cursor')));
  assert.ok(badConPty.failures.some((f) => f.includes('UnhandledPromiseRejection')));
});

test('#651: serializeConPtyPlan, splitUtf8ByteChunks, and pty-suite CLI parser work deterministically', () => {
  const chunks = splitUtf8ByteChunks('é日🚀', 1);
  assert.equal(chunks.length, 2 + 3 + 4);
  const reassembled = Buffer.concat(chunks.map((b) => Buffer.from(b, 'base64'))).toString('utf8');
  assert.equal(reassembled, 'é日🚀');

  const plan = serializeConPtyPlan({
    targetExe: 'C:\\hm\\hm.exe',
    targetArgs: ['--version'],
    cwd: 'C:\\work',
    initialCols: 100,
    initialRows: 30,
    probeOutPath: 'C:\\tmp\\probe.json',
    steps: [
      { type: 'wait_initial' },
      { type: 'resize_storm', sizes: [[52, 15], [84, 24]], delayMs: 25, finalCols: 120, finalRows: 34, minLineLen: 112 },
      ...conPtyPreferencesSteps(),
    ],
  });
  assert.match(plan, /^TARGET_EXE=C:\\hm\\hm\.exe$/m);
  assert.match(plan, /^USE_PROBE=1$/m);
  assert.match(plan, /^STEP=resize_storm\|52x15,84x24\|25\|120\|34\|112$/m);
  assert.deepEqual(plan.split(/\r?\n/).filter((line) => line.startsWith('STEP=')).slice(2), [
    'STEP=write_b64|UA==|80',
    'STEP=wait_screen|Preferences',
    'STEP=write_b64|cQ==|80',
    'STEP=write_b64|Vg==|80',
    'STEP=write_b64|cQ==|80',
  ]);

  const ctrlC = serializeConPtyPlan({
    targetExe: process.execPath, cwd: process.cwd(), useProbe: false,
    steps: [{ type: 'write', text: '\x03' }],
  });
  assert.match(ctrlC, /^STEP=write_b64\|Aw==\|80$/m);

  assert.equal(parseCliArgs(['--help']).help, true);
  assert.equal(parseCliArgs(['--json']).json, true);
  assert.ok(parseCliArgs(['--bogus']).error);
  assert.match(formatUsage(), /scripts\/pty-suite\.mjs/);
});

test('#1404: Discover entry and Home require the normal footer with ANSI and truecolor keycaps', (t) => {
  const icons = getIconMode();
  t.after(() => {
    setTruecolorOverride(null);
    setColorEnabled(null);
    setIconMode(icons);
  });
  setIconMode('ascii');
  setColorEnabled(true);
  const state = createInitialTuiState({
    tab: 1, discoverCatalog: [{ id: 'tool', name: 'Tool', discoverKind: 'cli', via: 'npm' }],
  });
  const steps = hoverSteps();
  for (const rgb of [false, true]) {
    setTruecolorOverride(rgb);
    const normal = stripAnsi(buildFooter(state, 120));
    const hover = stripAnsi(buildFooter(state, 120, new Set(), 'Filter the list by all.'));
    for (const key of ['2', '\x1b[H']) {
      const check = steps[steps.findIndex(step => step.text === key) + 1];
      assert.equal(check.type, 'wait_discover');
      assert.ok(normal.includes(check.contains), normal);
      assert.ok(!hover.includes(check.contains), hover);
    }
  }
});

test('#1404: ConPTY transports motion without clicks, both F6 directions and footer checks', () => {
  const plan = serializeConPtyPlan({ targetExe: process.execPath, cwd: os.tmpdir(), steps: hoverSteps() });
  const writes = plan.split('\n').filter(line => line.startsWith('STEP=write_b64|'))
    .map(line => Buffer.from(line.split('|')[1], 'base64').toString());
  assert.deepEqual(writes, [
    '2', '\x1b[<35;9;5M', '\x1b[<35;9;4M', '\x1b[17~', '\x1b[17;2~', '\x1b[H',
    '\x1b[<35;112;4M', '\x1b[<35;114;8M', 'q',
  ]);
  assert.equal(plan.match(/^STEP=hover_chip\|/gm)?.length, 2);
  assert.equal(plan.match(/^STEP=wait_discover\|/gm)?.length, 10);
});

test('#651: POSIX PTY Python driver and Windows ConPTY C# driver satisfy static source contracts', () => {
  assert.equal(fs.existsSync(POSIX_PTY_DRIVER_PATH), true);
  assert.equal(fs.existsSync(CONPTY_DRIVER_SOURCE_PATH), true);

  const csSource = fs.readFileSync(CONPTY_DRIVER_SOURCE_PATH, 'utf8');
  for (const sym of [
    'CreatePseudoConsole',
    'ResizePseudoConsole',
    'ClosePseudoConsole',
    'PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE',
    'InitializeProcThreadAttributeList',
    'UpdateProcThreadAttribute',
    'EXTENDED_STARTUPINFO_PRESENT',
    'STARTF_USESTDHANDLES',
    'GetConsoleMode',
    'Console.CursorVisible',
    'Console.WindowWidth',
    'Console.WindowHeight',
    'Process.Start',
    'Process.GetProcessById',
    'SafeFileHandle',
    'SafeWaitHandle',
    'AnonymousPipeServerStream',
    'input.ClientSafePipeHandle',
    'output.ClientSafePipeHandle',
    'ENABLE_VIRTUAL_TERMINAL_INPUT',
    'ENABLE_VIRTUAL_TERMINAL_PROCESSING',
    '--child-probe',
  ]) {
    assert.ok(csSource.includes(sym), `conpty-driver.cs must include ${sym}`);
  }
  // Replaced P/Invokes must stay eliminated in favor of managed SafeHandle/Stream/WaitHandle/Process APIs
  for (const removedPInvoke of ['CreatePipe', 'CloseHandle', 'TerminateProcess', 'WaitForSingleObject', 'ReadFile', 'WriteFile']) {
    assert.equal(
      new RegExp(`\\b${removedPInvoke}\\b`).test(csSource),
      false,
      `conpty-driver.cs must not P/Invoke ${removedPInvoke}`
    );
  }
  // Only the Win32 operations needed for direct ConPTY startup, resize, teardown and probing.
  const imports = [...csSource.matchAll(/\[DllImport\(([^)]+)\)\]\s*(?:\[return:[^\]]+\]\s*)?private static extern \w+ (\w+)\(/g)];
  assert.deepEqual(imports.map(([, , name]) => name), [
    'CreatePseudoConsole', 'ResizePseudoConsole', 'ClosePseudoConsole',
    'InitializeProcThreadAttributeList', 'UpdateProcThreadAttribute', 'DeleteProcThreadAttributeList',
    'CreateProcessExW', 'GetExitCodeProcess', 'GetStdHandle', 'GetConsoleMode',
  ]);
  assert.equal(imports.length, csSource.split('[DllImport(').length - 1);
  for (const [, args] of imports) {
    assert.match(args, /^"kernel32\.dll",/);
    assert.match(args, /ExactSpelling = true/);
    assert.match(args, /CallingConvention = CallingConvention\.Winapi/);
  }
  assert.doesNotMatch(csSource, /SuppressUnmanagedCodeSecurity/);
  assert.match(csSource, /out SafePseudoConsoleHandle phPC/);
  assert.match(csSource, /using \(hPC\)\s*\{\s*if \(hr != 0 \|\| hPC == null \|\| hPC.IsInvalid\)/);
  assert.doesNotMatch(csSource, /hPC\.Dispose\(/);
  const waitForChild = csSource.match(/private static uint WaitForChildExit\([\s\S]*?\n    \}/)?.[0] ?? '';
  assert.match(waitForChild, /timedOut = !WaitForProcessExit\(pi\.hProcess, timeoutMs\);\s*if \(timedOut\)/);
  assert.match(waitForChild, /SafeTerminateProcess\(pi\.dwProcessId\);\s*if \(!WaitForProcessExit\(pi\.hProcess, 3000\)\) return 1;/);
  assert.match(waitForChild, /if \(!GetExitCodeProcess\(pi\.hProcess, out exitCode\)\)/);
  assert.ok(waitForChild.indexOf('return 1;') < waitForChild.indexOf('GetExitCodeProcess('));
  assert.doesNotMatch(waitForChild, /Process\.GetProcessById\(/);
  assert.match(waitForChild, /return exitCode;\s*\}$/);
  assert.match(csSource, /exitCode = WaitForChildExit\(pi, stepTimeoutMs, out timedOut\);/);
  assert.match(csSource, /ResizePseudoConsole\(SafePseudoConsoleHandle hPC, COORD size\)/);
  assert.match(csSource, /if \(screen.Cols == cols && screen.Rows == rows\) return;\s*int hr = ResizePseudoConsole/);
  assert.match(csSource, /!sawVtOutputOn && GetConsoleMode\(hStdOut, out curOut\)/);
  assert.match(csSource, /ReleaseHandle\(\)\s*\{\s*ClosePseudoConsole\(handle\)/);
  assert.match(csSource, /if \(attrInitialized\) DeleteProcThreadAttributeList\(attrList\);\s*Marshal.FreeHGlobal\(attrList\)/);
  assert.match(csSource, /GetConsoleMode\(SafeFileHandle hConsoleHandle/);
  for (const name of ['STD_INPUT_HANDLE', 'STD_OUTPUT_HANDLE']) {
    assert.ok(csSource.includes(`new SafeFileHandle(GetStdHandle(${name}), false)`));
  }
  // Stay compatible with the inbox .NET Framework compiler.
  assert.equal(csSource.includes('HashSet<'), false, 'conpty-driver.cs must not depend on System.Core HashSet');
  assert.equal(csSource.includes('using System.Linq'), false, 'conpty-driver.cs must not depend on System.Core System.Linq');
  assert.equal(csSource.includes('ArgumentList'), false, 'conpty-driver.cs must stay compatible with .NET Framework 4.x');
  assert.equal(csSource.includes('catch (Exception'), false, 'conpty-driver.cs must use specific catch clauses');

  // Verify Python syntax on POSIX without writing __pycache__ into the repository
  const py = resolvePython3();
  if (py.ok) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pycompile-'));
    try {
      const pycPath = path.join(tmpDir, 'driver.pyc');
      const res = spawnSync(
        py.bin,
        ['-c', 'import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)', POSIX_PTY_DRIVER_PATH, pycPath],
        { encoding: 'utf8', shell: false, timeout: 10_000 }
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
    } finally {
      rmTemp(tmpDir);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Real OS PTY suite on Linux / macOS (AC 1)
// ---------------------------------------------------------------------------

describe('#651: Real OS POSIX PTY terminal-emulator suite (Linux/macOS)', () => {
  const py = resolvePython3();
  /** @type {ReturnType<typeof createPtySandbox> | null} */
  let sandbox = null;

  before(() => {
    if (process.platform !== 'win32' && py.ok) {
      sandbox = createPtySandbox({ prefix: 'hm-pty-651-' });
    }
  });

  after(() => {
    if (sandbox) rmTemp(sandbox.tmp);
  });

  test('#1404: startup resets, partial resets and late enables cannot pass as mouse restoration', (t) => {
    if (!py.ok) return t.skip(py.reason);
    const probe = String.raw`
import runpy, sys
flags = runpy.run_path(sys.argv[1])["mouse_flags"]
click = b"\x1b[?1000h\x1b[?1006h"
hover = b"\x1b[?1003h\x1b[?1006h"
reset = b"\x1b[?1003l\x1b[?1000l\x1b[?1006l"
frame = b"\x1b[?2026h"
end = b"\x1b[?1049l"
for mode in (click, hover):
    start = reset + mode + frame
    assert flags(start + reset + end) == dict(sawMouseOn=True, sawClickOn=mode == click,
                                           sawHoverOn=mode == hover, sawMouseOff=True)
    for bad in (end, reset[8:] + end, reset[:-8] + end, reset + mode + end, reset + frame + end, end + reset):
        assert not flags(start + bad)["sawMouseOff"]
assert not flags(frame + hover + reset + end)["sawHoverOn"]
assert not flags(hover[:8] + frame + hover[8:] + reset + end)["sawMouseOn"]
assert not flags(hover + reset + frame + reset + end)["sawMouseOn"]
assert not flags(hover + click + frame + reset + end)["sawHoverOn"]
assert not flags(click + hover + frame + reset + end)["sawClickOn"]
assert not flags(hover + b"\x1b[?1006l" + frame + reset + end)["sawHoverOn"]
assert not flags(hover + b"\x1b[?1000l" + frame + reset + end)["sawHoverOn"]
assert not flags(click + b"\x1b[?1003l" + frame + reset + end)["sawClickOn"]
for change in (b"\x1b[?1003;1006l", b"\x1b[?25;01003;2004l"):
    assert not flags(hover + change + frame + reset + end)["sawMouseOn"]
assert flags(hover + b"\x1b[?25;2004l" + frame + reset + end)["sawHoverOn"]
again = b"\x1b[?1003;1006h"
assert flags(hover + again + frame + reset + end)["sawHoverOn"]
assert not flags(again + frame + reset + end)["sawHoverOn"]
assert not flags(hover + b"\x1b[?1002;1006h" + frame + reset + end)["sawHoverOn"]
assert not flags(hover + frame + reset + b"\x1b[?1003;1006h" + end)["sawMouseOff"]
`;
    const res = spawnSync(py.bin, ['-B', '-c', probe, POSIX_PTY_DRIVER_PATH], { shell: false, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
  });

  test('#1404: empty chip lookups fail before and after a valid lookup', (t) => {
    if (!py.ok) return t.skip(py.reason);
    const empty = { type: 'hover_chip', labels: [] };
    const { payload } = runPosixPtyScenario({
      pyBin: py.bin, sandbox,
      steps: [
        { type: 'wait_initial' }, empty,
        { type: 'hover_chip', labels: ['hm'] }, empty,
        { type: 'write', text: 'q' },
      ],
    });
    assert.deepEqual(payload.stepResults.map(step => step.ok), [true, false, true, false, true]);
    assert.equal(payload.exitCode, 0);
  });

  test('#1404: SGR motion and F6 change Discover help without moving selection on a real PTY', (t) => {
    if (!py.ok) return t.skip(py.reason);
    const result = runHoverScenario('posix:hover', { pyBin: py.bin });
    assert.equal(result.ok, true, JSON.stringify(result.details));
  });

  test('#1308: POSIX resize and teardown tolerate child exit and close both PTY ends independently', (t) => {
    if (!py.ok) return t.skip(py.reason);
    const probe = `
import os, runpy, signal, sys, unittest
from unittest.mock import patch

run_plan = runpy.run_path(sys.argv[1])["run_plan"]
check = unittest.TestCase()
real_close = os.close
def close_then_fail(fd):
    real_close(fd)
    raise OSError("already closed")

with patch("subprocess.Popen") as spawn, patch("os.kill", side_effect=ProcessLookupError) as resize, \\
     patch("os.killpg", side_effect=ProcessLookupError) as kill, patch("os.close", side_effect=close_then_fail) as close:
    child = spawn.return_value
    child.poll.return_value = None
    child.wait.side_effect = lambda timeout: setattr(child.poll, "return_value", 0)
    plan = {"argv": ["fixture"], "stepTimeoutSec": 0, "steps": [{"type": "resize", "cols": 91, "rows": 26}]}
    result = run_plan(plan)
    check.assertTrue(result["timedOut"])
    check.assertEqual((result["finalCols"], result["finalRows"]), (91, 26))
    resize.assert_called_once_with(child.pid, signal.SIGWINCH)
    kill.assert_called_once_with(child.pid, signal.SIGKILL)
    child.wait.assert_called_once_with(timeout=2.0)
    check.assertEqual(close.call_count, 2)
    check.assertNotEqual(close.call_args_list[0], close.call_args_list[1])

    child.poll.return_value = None
    kill.reset_mock()
    close.reset_mock()
    with check.assertRaises(KeyError):
        run_plan(dict(plan, steps=[{}]))
    kill.assert_called_once_with(child.pid, signal.SIGKILL)
    check.assertEqual(close.call_count, 2)
`;
    const res = spawnSync(py.bin, ['-c', probe, POSIX_PTY_DRIVER_PATH], {
      encoding: 'utf8', shell: false, timeout: 10_000, env: sandbox.env,
    });
    assert.equal(res.status, 0, res.stderr || res.error?.message);
  });

  test('tmux (TERM=tmux-256color) and screen (TERM=screen-256color) env lifecycle & termios/VT restore', (t) => {
    if (process.platform === 'win32' || !py.ok) {
      t.skip(py.reason || 'POSIX PTY requires Linux/macOS with python3');
      return;
    }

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

      assert.equal(payload.timedOut, false, `${muxName}: TUI timed out waiting to exit`);
      assert.equal(payload.renderedInitial, true, `${muxName}: initial frame did not render`);
      assert.equal(payload.exitCode, 0, `${muxName}: expected exit 0, got ${payload.exitCode}`);
      assert.deepEqual(
        payload.stepResults.filter((s) => !s.ok),
        [],
        `${muxName}: failing PTY steps`
      );
      // Without HM_OSC_PROGRESS=1, tmux/screen must not emit spurious OSC 9;4 sequences
      assert.equal(
        payload.sawOscProgressAny,
        false,
        `${muxName}: should not emit OSC 9;4 progress by default under ${muxEnv.TERM}`
      );
      assert.deepEqual(cleanRestore.failures, [], `${muxName}: clean restore failures`);
    }
  });

  test('only the main view saves V after q closes Preferences on a resized PTY', (t) => {
    if (process.platform === 'win32' || !py.ok) {
      t.skip(py.reason || 'Windows runs these steps in ConPTY');
      return;
    }
    const isolated = createPtySandbox();
    t.after(() => rmTemp(isolated.tmp));
    const options = {
      pyBin: py.bin,
      sandbox: isolated,
      steps: [
        { type: 'wait_initial' },
        { type: 'resize', cols: 120, rows: 34, minLineLen: 112 },
      ],
    };
    // Move V before the close key. The session still exits cleanly but must fail the focus check.
    const ignored = runPreferencesScenario((plan) => {
      const steps = plan.steps;
      const close = steps.length - 3;
      [steps[close], steps[close + 1]] = [steps[close + 1], steps[close]];
      return runPosixPtyScenario(plan);
    }, options);
    assert.equal(ignored.payload.exitCode, 0);
    assert.deepEqual(ignored.payload.stepResults.filter((s) => !s.ok).map((s) => s.type), ['view_mode_after_preferences']);

    // The Windows suite reuses the sandbox for hm and hm.exe. Check both directions.
    for (const mode of ['full', 'simple']) {
      const { payload, cleanRestore } = runPreferencesScenario(runPosixPtyScenario, options);
      assert.deepEqual(payload.stepResults.filter((s) => !s.ok), []);
      assert.equal(payload.stepResults.at(-1).actual, mode);
      assert.equal(payload.timedOut, false);
      assert.equal(payload.exitCode, 0);
      assert.deepEqual(cleanRestore.failures, []);
    }
  });

  test('Preferences consumes the Activity and Help shortcuts until closed', (t) => {
    if (process.platform === 'win32' || !py.ok) {
      t.skip(py.reason || 'Windows runs these steps in ConPTY');
      return;
    }
    const { payload, cleanRestore } = runPosixPtyScenario({
      pyBin: py.bin,
      sandbox,
      steps: [
        { type: 'wait_initial' },
        { type: 'resize', cols: 120, rows: 34, minLineLen: 112 },
        // Negative control: without the close key, Preferences consumes both shortcuts.
        { type: 'write', text: 'P' },
        { type: 'wait_screen', contains: 'Preferences' },
        { type: 'write', text: 'N' },
        { type: 'write', text: '?' },
        { type: 'assert_alive', forbidTexts: ['Activity', 'Keyboard Shortcuts'] },
        { type: 'write', text: ',' },
        { type: 'wait_main_restored', modalTitle: 'Preferences' },
        { type: 'write', text: 'N' },
        { type: 'wait_screen', contains: 'Activity & Notices' },
        { type: 'write', text: 'N' },
        { type: 'wait_main_restored', modalTitle: 'Activity & Notices' },
        // Keep Help coverage on the real PTY, independent of the Windows quit check.
        { type: 'write', text: '?' },
        { type: 'wait_screen', contains: 'Keyboard Shortcuts' },
        { type: 'write', text: '?' },
        { type: 'wait_main_restored', modalTitle: 'Keyboard Shortcuts' },
        { type: 'write', text: 'q' },
      ],
    });
    assert.deepEqual(payload.stepResults.filter((s) => !s.ok), []);
    assert.equal(payload.timedOut, false);
    assert.equal(payload.exitCode, 0);
    assert.deepEqual(cleanRestore.failures, []);
  });

  test('SIGWINCH burst storms (including <60x18 small-terminal dips) recover cleanly to final geometry', (t) => {
    if (process.platform === 'win32' || !py.ok) {
      t.skip(py.reason || 'POSIX PTY requires Linux/macOS with python3');
      return;
    }

    const { payload, cleanRestore } = runPosixPtyScenario({
      pyBin: py.bin,
      sandbox,
      initialCols: 100,
      initialRows: 30,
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
        { type: 'write', text: 'P' },
        { type: 'wait_screen', contains: 'Preferences' },
        { type: 'write', text: '\x1b' },
        { type: 'wait_main_restored', modalTitle: 'Preferences' },
        { type: 'write', text: 'q' },
      ],
    });

    assert.equal(payload.timedOut, false, 'SIGWINCH storm session timed out');
    assert.equal(payload.exitCode, 0, `expected exit 0, got ${payload.exitCode}`);
    const storm = payload.stepResults.find((s) => s.type === 'sigwinch_storm');
    assert.ok(storm, 'missing sigwinch_storm step result');
    assert.equal(storm.ok, true, `SIGWINCH storm failed: ${JSON.stringify(storm)}`);
    assert.equal(storm.appliedCount, DEFAULT_SIGWINCH_STORM_SIZES.length);
    assert.equal(storm.stuckTooSmall, false, 'TUI stayed stuck on Too small screen after storm recovery');
    assert.equal(payload.finalCols, 118);
    assert.equal(payload.finalRows, 34);
    assert.ok(storm.maxVisibleWidth >= 112 && storm.maxVisibleWidth <= 118, `unexpected width ${storm.maxVisibleWidth}`);
    assert.deepEqual(
      payload.stepResults.filter((s) => !s.ok),
      [],
      'all post-storm interactive steps must succeed'
    );
    assert.deepEqual(cleanRestore.failures, [], 'termios and VT teardown must be clean after SIGWINCH storm');
  });

  test('split multi-byte UTF-8 chunks, split bracketed paste, and split SGR 1006 mouse over real PTY', (t) => {
    if (process.platform === 'win32' || !py.ok) {
      t.skip(py.reason || 'POSIX PTY requires Linux/macOS with python3');
      return;
    }

    const { payload, cleanRestore } = runPosixPtyScenario({
      pyBin: py.bin,
      sandbox,
      initialCols: 104,
      initialRows: 30,
      extraEnv: { HM_OSC_PROGRESS: '1' },
      requireOscProgressClear: true,
      steps: [
        { type: 'wait_initial' },
        // 1. Bracketed paste on main screen containing quit/modal hotkeys must be safely ignored
        { type: 'bracketed_paste', payload: 'qPN\r\n', chunkSize: 2, delayMs: 10 },
        { type: 'assert_alive', waitMs: 120, forbidTexts: ['Preferences', 'Activity & Notices'] },
        // 2. Byte-split 2-, 3-, and 4-byte UTF-8 typed into live filter
        { type: 'write', text: '/' },
        { type: 'write_chunks', chunksB64: splitUtf8ByteChunks('café-日🚀', 1), delayMs: 12 },
        { type: 'wait_screen', contains: 'café-日🚀' },
        // 3. Split bracketed paste into live filter (markers + embedded CR/LF + q + UTF-8)
        { type: 'bracketed_paste', payload: ' +q\r\né', chunkSize: 3, delayMs: 10 },
        { type: 'wait_screen', contains: 'café-日🚀 +q é' },
        { type: 'write', text: '\x1b' },
        { type: 'wait_screen', contains: 'Filter:', absent: true },
        // 4. Split UTF-8 + split bracketed paste inside Command Palette (`:`)
        { type: 'write', text: ':' },
        { type: 'wait_screen', contains: 'Command Palette' },
        { type: 'write_chunks', chunksB64: splitUtf8ByteChunks('thé', 1), delayMs: 12 },
        { type: 'bracketed_paste', payload: '\nq', chunkSize: 2, delayMs: 10 },
        { type: 'wait_screen', contains: 'thé q' },
        { type: 'write', text: '\x1b' },
        { type: 'wait_main_restored', modalTitle: 'Command Palette' },
        // 5. Split SGR 1006 mouse click on `prefs`, wheel scroll, close, and click `Discover` tab
        { type: 'sgr_mouse_click_text', row: 2, text: 'prefs', split: true, delayMs: 10 },
        { type: 'wait_screen', contains: 'Preferences' },
        { type: 'sgr_mouse', btn: 65, col: 50, row: 15, split: true, delayMs: 10 },
        { type: 'sgr_mouse', btn: 64, col: 50, row: 15, split: true, delayMs: 10 },
        { type: 'write', text: '\x1b' },
        { type: 'wait_main_restored', modalTitle: 'Preferences' },
        { type: 'sgr_mouse_click_text', row: 2, text: 'Discover', split: true, delayMs: 10 },
        { type: 'assert_alive', waitMs: 120, forbidTexts: ['Filter:', 'Preferences'] },
        { type: 'write', text: 'q' },
      ],
    });

    assert.equal(payload.timedOut, false, 'UTF-8/paste/mouse PTY session timed out');
    assert.equal(payload.exitCode, 0, `expected exit 0, got ${payload.exitCode}`);
    assert.equal(payload.sawBracketedPasteOn, true, 'TUI must enable bracketed paste (\\x1b[?2004h)');
    assert.equal(payload.sawClickOn, true, 'Default mode must enable click tracking (\\x1b[?1000h\\x1b[?1006h)');
    assert.deepEqual(
      payload.stepResults.filter((s) => !s.ok),
      [],
      'all UTF-8, bracketed paste, and SGR mouse PTY steps must pass'
    );
    assert.equal(
      payload.screenRows.some((r) => r.includes('\uFFFD')),
      false,
      'screen must not contain UTF-8 replacement characters'
    );
    assert.deepEqual(cleanRestore.failures, [], 'termios and VT teardown must be clean');
  });
});

// ---------------------------------------------------------------------------
// 3. Real Windows ConPTY suite for `hm` and `hm.exe` PE launcher (AC 2)
// ---------------------------------------------------------------------------

describe('#651: Real Windows ConPTY harness for hm and hm.exe PE launcher', () => {
  const compiler = resolveConPtyCompiler();
  let buildTmp = null;
  let driverExe = null;
  let stagedLauncher = null;
  /** @type {ReturnType<typeof createPtySandbox> | null} */
  let sandbox = null;

  before(() => {
    if (process.platform !== 'win32' || !compiler.ok) return;
    buildTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-conpty-651-'));
    sandbox = createPtySandbox({ prefix: 'hm-conpty-sbx-651-' });
    ({ exePath: driverExe } = compileConPtyDriver(path.join(buildTmp, 'driver')));
    stagedLauncher = buildStagedWindowsLauncher(path.join(buildTmp, 'launcher'));
  });

  after(() => {
    if (sandbox) rmTemp(sandbox.tmp);
    if (buildTmp) rmTemp(buildTmp);
  });

  test('#1404: ConPTY preserves soft wraps across reads and the column across LF', (t) => {
    if (!compiler.ok) return t.skip(compiler.error);
    const chunks = [
      '\x1b[3;1H' + 'Discover 1/20'.padEnd(120, '-'),
      '\x1b[0mCategories\r\nTYPE\nNAME',
      '\x1b[6;9H' + '-'.repeat(112) + '\r\n| > first',
      '\x1b[2147483647B\r\x1b[?7l\x1b[2147483647C !\x1b[?7h\rHelp',
      '\x1b[9;120Hxy',
    ];
    const res = spawnSync(driverExe, ['--replay-vt', ...chunks.map(s => Buffer.from(s).toString('base64'))],
      { encoding: 'utf8', timeout: 10_000 });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr);
    const rows = res.stdout.split(/\r?\n/);
    assert.deepEqual(rows.slice(2, 7), [
      'Discover 1/20'.padEnd(120, '-'), 'Categories', 'TYPE', '    NAME' + '-'.repeat(112), '| > first',
    ]);
    assert.equal(rows[9], 'y');
    assert.equal(rows[29], 'Help'.padEnd(119) + '!');
  });

  for (const label of ['hm-node', 'hm-exe']) {
    test('#1404: ConPTY hover, F6 and console restoration for ' + label, (t) => {
      if (!compiler.ok) return t.skip(compiler.error);
      const node = label === 'hm-node';
      const result = runHoverScenario('conpty:' + label + ':hover', {
        driverExe,
        targetExe: node ? process.execPath : stagedLauncher.exePath,
        targetArgs: node ? [HM_BIN] : [],
      });
      assert.equal(result.ok, true, JSON.stringify(result.details));
    });
  }

  test('ConPTY rejects invalid dimensions before conversion to a Win32 COORD', (t) => {
    if (process.platform !== 'win32' || !compiler.ok) {
      t.skip(compiler.error || 'Windows ConPTY test runs on Windows with C# compiler');
      return;
    }
    // The large width would wrap to 100 when cast to a signed 16-bit coordinate.
    for (const [initialCols, initialRows] of [[65636, 30], [100, 0]]) {
      assert.throws(
        () => runWindowsConPtyScenario({
          driverExe, sandbox, initialCols, initialRows, targetArgs: ['-e', 'process.exit(0)'], steps: [],
        }),
        new RegExp(`Invalid ConPTY size: ${initialCols}x${initialRows}`)
      );
    }
  });

  test('#1308: ConPTY preserves the exit status of a short-lived child without a probe', (t) => {
    if (process.platform !== 'win32' || !compiler.ok) return t.skip('Windows ConPTY requires a C# compiler');
    const { payload } = runWindowsConPtyScenario({
      driverExe, sandbox, useProbe: false, targetArgs: ['-e', 'process.exit(37)'], steps: [],
    });
    assert.equal(payload.timedOut, false);
    assert.equal(payload.exitCode, 37);
  });

  test('#1308: ConPTY preserves the status when the child exits before the final wait', (t) => {
    if (process.platform !== 'win32' || !compiler.ok) return t.skip('Windows ConPTY requires a C# compiler');
    const { payload } = runWindowsConPtyScenario({
      driverExe, sandbox, useProbe: false, targetArgs: ['-e', 'process.exit(37)'],
      // A silent child exits during or before the first step. The driver must
      // observe that exit before it enters WaitForChildExit, even on a slow host.
      steps: [{ type: 'wait_screen', contains: 'never printed' }, { type: 'assert_alive', waitMs: 0 }],
    });
    assert.equal(payload.stepResults.at(-1)?.error, 'process exited early');
    assert.equal(payload.timedOut, false);
    assert.equal(payload.exitCode, 37);
  });

  test('#1308: ConPTY reports a timeout without returning STILL_ACTIVE as the exit status', (t) => {
    if (process.platform !== 'win32' || !compiler.ok) return t.skip('Windows ConPTY requires a C# compiler');
    const { payload } = runWindowsConPtyScenario({
      driverExe, sandbox, useProbe: false, stepTimeoutMs: 100, sessionTimeoutMs: 15_000,
      targetArgs: ['-e', 'setTimeout(() => {}, 30000)'], steps: [],
    });
    assert.equal(payload.timedOut, true);
    assert.ok(Number.isInteger(payload.exitCode));
    assert.notEqual(payload.exitCode, 0);
    assert.notEqual(payload.exitCode, 259);
  });

  test('#1308: ConPTY reports a failed resize after attaching a live child without hanging on EOF', (t) => {
    if (process.platform !== 'win32' || !compiler.ok) return t.skip('Windows ConPTY requires a C# compiler');
    assert.throws(() => runWindowsConPtyScenario({
      driverExe, sandbox, useProbe: false, sessionTimeoutMs: 15_000,
      targetArgs: ['-e', 'setTimeout(() => {}, 30000)'],
      steps: [{ type: 'resize', cols: 0, rows: 30 }],
    }), /Invalid ConPTY size: 0x30/);
  });

  test('hm (node bin/hm.js): raw-mode lifecycle, ConPTY resize storm, and VT-mode cleanup', (t) => {
    if (process.platform !== 'win32' || !compiler.ok) {
      t.skip(compiler.error || 'Windows ConPTY test runs on Windows with C# compiler');
      return;
    }

    const { payload, consoleRestore } = runPreferencesScenario(runWindowsConPtyScenario, {
      driverExe,
      sandbox,
      targetExe: process.execPath,
      targetArgs: [HM_BIN],
      initialCols: 100,
      initialRows: 30,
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

    assert.equal(payload.timedOut, false, 'hm ConPTY interactive session timed out');
    assert.equal(payload.renderedInitial, true, 'hm did not render initial frame in ConPTY');
    assert.equal(payload.exitCode, 0, `hm exited ${payload.exitCode} instead of 0`);
    assert.deepEqual(
      payload.stepResults.filter((s) => !s.ok),
      [],
      'all hm ConPTY interactive/resize steps must succeed'
    );
    assert.equal(payload.stepResults.find((s) => s.type === 'resize_storm').appliedCount, DEFAULT_CONPTY_RESIZE_STORM_SIZES.length);
    assert.equal(payload.probe?.afterWidth, 120);
    assert.equal(payload.probe?.afterHeight, 34);
    assert.ok(
      Array.isArray(payload.probe?.observedSizes) && payload.probe.observedSizes.includes('120x34'),
      `expected ConPTY probe to observe 120x34 resize, got ${JSON.stringify(payload.probe?.observedSizes)}`
    );
    assert.deepEqual(consoleRestore.failures, [], 'hm ConPTY raw-mode and VT-mode cleanup must be clean');
  });

  test('hm (node bin/hm.js): Ctrl-C (\\x03) raw-mode and VT-mode cleanup in ConPTY', (t) => {
    if (process.platform !== 'win32' || !compiler.ok) {
      t.skip(compiler.error || 'Windows ConPTY test runs on Windows with C# compiler');
      return;
    }

    const { payload, consoleRestore } = runWindowsConPtyScenario({
      driverExe,
      sandbox,
      targetExe: process.execPath,
      targetArgs: [HM_BIN],
      steps: [
        { type: 'wait_initial' },
        { type: 'write', text: '\x03' },
      ],
    });

    assert.equal(payload.timedOut, false, 'hm ConPTY Ctrl-C session timed out');
    assert.equal(payload.renderedInitial, true, 'hm did not render initial frame before Ctrl-C');
    assert.equal(payload.exitCode, 0, `hm Ctrl-C exited ${payload.exitCode} instead of 0`);
    assert.deepEqual(consoleRestore.failures, [], 'hm Ctrl-C must restore raw mode, VT mode, and cursor');
  });

  test('hm.exe PE launcher: interactive TTY forwarding, raw-mode lifecycle, ConPTY resize storm, and VT-mode cleanup', (t) => {
    if (process.platform !== 'win32' || !compiler.ok) {
      t.skip(compiler.error || 'Windows ConPTY test runs on Windows with C# compiler');
      return;
    }

    const { payload, consoleRestore } = runPreferencesScenario(runWindowsConPtyScenario, {
      driverExe,
      sandbox,
      targetExe: stagedLauncher.exePath,
      targetArgs: [],
      initialCols: 100,
      initialRows: 30,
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

    assert.equal(payload.timedOut, false, 'hm.exe ConPTY interactive session timed out');
    assert.equal(payload.renderedInitial, true, 'hm.exe did not forward ConPTY TTY to render initial frame');
    assert.equal(payload.exitCode, 0, `hm.exe exited ${payload.exitCode} instead of 0`);
    assert.deepEqual(
      payload.stepResults.filter((s) => !s.ok),
      [],
      'all hm.exe ConPTY interactive/resize steps must succeed'
    );
    assert.equal(payload.stepResults.find((s) => s.type === 'resize_storm').appliedCount, DEFAULT_CONPTY_RESIZE_STORM_SIZES.length);
    assert.equal(payload.probe?.afterWidth, 120);
    assert.equal(payload.probe?.afterHeight, 34);
    assert.deepEqual(consoleRestore.failures, [], 'hm.exe ConPTY raw-mode and VT-mode cleanup must be clean');
  });

  test('hm.exe PE launcher: Ctrl-C (\\x03) raw-mode/VT-mode cleanup and direct root ConPTY launch', (t) => {
    if (process.platform !== 'win32' || !compiler.ok) {
      t.skip(compiler.error || 'Windows ConPTY test runs on Windows with C# compiler');
      return;
    }

    // 1. Probed Ctrl-C cleanup through hm.exe -> node.exe
    const ctrlC = runWindowsConPtyScenario({
      driverExe,
      sandbox,
      targetExe: stagedLauncher.exePath,
      targetArgs: [],
      steps: [
        { type: 'wait_initial' },
        { type: 'write', text: '\x03' },
      ],
    });
    assert.equal(ctrlC.payload.timedOut, false, 'hm.exe ConPTY Ctrl-C session timed out');
    assert.equal(ctrlC.payload.renderedInitial, true, 'hm.exe did not render initial frame before Ctrl-C');
    assert.equal(ctrlC.payload.exitCode, 0, `hm.exe Ctrl-C exited ${ctrlC.payload.exitCode} instead of 0`);
    assert.deepEqual(ctrlC.consoleRestore.failures, [], 'hm.exe Ctrl-C must restore raw mode, VT mode, and cursor');

    // 2. Direct root ConPTY launch (hm.exe directly attached to PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE)
    const direct = runWindowsConPtyScenario({
      driverExe,
      sandbox,
      targetExe: stagedLauncher.exePath,
      targetArgs: [],
      useProbe: false,
      initialCols: 100,
      initialRows: 30,
      steps: [
        { type: 'wait_initial' },
        { type: 'resize', cols: 116, rows: 32, minLineLen: 108 },
        { type: 'write', text: 'q' },
      ],
    });
    assert.equal(direct.payload.timedOut, false, 'hm.exe direct ConPTY session timed out');
    assert.equal(direct.payload.renderedInitial, true, 'hm.exe direct ConPTY did not render initial frame');
    assert.equal(direct.payload.exitCode, 0, `hm.exe direct ConPTY exited ${direct.payload.exitCode}`);
    assert.deepEqual(
      direct.payload.stepResults.filter((s) => !s.ok),
      [],
      'hm.exe direct ConPTY resize & quit steps must succeed'
    );
    assert.equal(direct.ptyOutput.includes('UnhandledPromiseRejection'), false);
    assert.equal(direct.ptyOutput.includes('TypeError'), false);
    assert.equal(direct.ptyOutput.includes('ReferenceError'), false);
  });
});
