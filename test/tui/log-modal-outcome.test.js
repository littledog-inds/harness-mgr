import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate home/config/cache BEFORE importing app modules so interactive TUI tests never read/mutate real user files.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-291-log-modal-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });

const SAVED_ENV = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  HM_CONFIG_DIR: process.env.HM_CONFIG_DIR,
};

process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.LOCALAPPDATA = ISOLATED_LOCAL;
process.env.XDG_CONFIG_HOME = ISOLATED_LOCAL;
process.env.XDG_CACHE_HOME = ISOLATED_LOCAL;
process.env.HM_CONFIG_DIR = path.join(ISOLATED_LOCAL, 'harness-mgr');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ISOLATED_ROOT);
});

const [
  {
    setColorEnabled,
    setIconMode,
    getIconMode,
    isColorEnabled,
    stripAnsi,
    visibleLength,
  },
  { createStreamLineParser, runStreamingCommand },
  {
    appendLogModalLine,
    finalizeLogModalLines,
    getEffectiveLogLines,
    getLogModalLayout,
    scrollLogModal,
    renderLogModal,
    normalizeModalVersion,
    formatVersionDelta,
    formatLogModalOutcomeBanner,
    formatLogModalOutcomeNotice,
  },
  { runTui },
] = await Promise.all([
  import('../../src/ansi.js'),
  import('../../src/updater.js'),
  import('../../src/tui/modals.js'),
  import('../../src/tui.js'),
]);

function withDisplayModes({ color = true, icons = 'unicode' }, fn) {
  const prevColor = isColorEnabled();
  const prevIcons = getIconMode();
  try {
    setColorEnabled(color);
    setIconMode(icons);
    return fn();
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcons);
  }
}

function assertExactModalBox(lines, expectedW, expectedH, label) {
  assert.equal(lines.length, expectedH, `${label}: expected ${expectedH} rows, got ${lines.length}`);
  for (let i = 0; i < lines.length; i++) {
    assert.equal(
      visibleLength(lines[i]),
      expectedW,
      `${label} row ${i}: expected visibleLength ${expectedW}, got ${visibleLength(lines[i])}: ${JSON.stringify(stripAnsi(lines[i]))}`
    );
  }
}

test('#291: createStreamLineParser preserves visible text against ANSI \\r\\x1b[2K and whitespace overwrites', () => {
  const modal = { lines: [], startedAt: Date.now(), lastOutputAt: Date.now() };
  const parse = createStreamLineParser((line, isErr, meta) => {
    appendLogModalLine(modal, line, isErr, meta);
  });

  // Simulate Hermes / Rich / tqdm spinner clearing the line before exit
  parse(Buffer.from('Downloading Hermes v0.6.0...'), false);
  parse(Buffer.from('\r\x1b[2K'), false);
  parse(Buffer.from('\r   \r'), false);
  parse(Buffer.from('\x1b[2K\n'), false);

  // Incomplete ANSI escape sequence split across chunk boundaries (`\x1b[` then `2K\n`) must not clobber live line
  parse(Buffer.from('Download complete\r\x1b['), false);
  parse(Buffer.from('2K\n'), false);

  // Legitimate non-empty replacement still updates the live line
  parse(Buffer.from('Extracting 25%\rExtracting 100%\r\x1b[2K'), false);

  // Split CRLF across chunk boundary must not erase or duplicate
  parse(Buffer.from('\nSplit line\r'), false);
  parse(Buffer.from('\nAfter split\r\n'), false);

  finalizeLogModalLines(modal);
  const plain = modal.lines.map((l) => stripAnsi(l));
  assert.deepEqual(plain, [
    'Downloading Hermes v0.6.0...',
    'Download complete',
    'Extracting 100%',
    'Split line',
    'After split',
  ]);
});

test('#291: interleaved stdout and stderr live lines replace only their own stream', () => {
  const modal = { lines: [], startedAt: Date.now(), lastOutputAt: Date.now() };
  const parse = createStreamLineParser((line, isErr, meta) => {
    appendLogModalLine(modal, line, isErr, meta);
  });

  parse(Buffer.from('Upgrading Hermes...'), false); // stdout live idx 0
  parse(Buffer.from('spinner 1/3\r'), true); // stderr live idx 1
  parse(Buffer.from('spinner 2/3\r'), true); // replaces stderr idx 1 only
  parse(Buffer.from('\x1b[2K'), true); // empty ANSI clear on stderr ignored
  parse(Buffer.from('\rUpgrading Hermes... done!\n'), false); // replaces stdout idx 0 only
  parse(Buffer.from('spinner 3/3\n'), true); // finalizes stderr idx 1

  finalizeLogModalLines(modal);
  const plain = modal.lines.map((l) => stripAnsi(l));
  assert.deepEqual(plain, ['Upgrading Hermes... done!', 'spinner 3/3']);
});

test('#291: runStreamingCommand protects against \\r\\x1b[2K clear and isolates stdout/stderr', async () => {
  const modal = { lines: [], startedAt: Date.now(), lastOutputAt: Date.now() };
  const stdoutModal = { lines: [], startedAt: Date.now(), lastOutputAt: Date.now() };
  const stderrModal = { lines: [], startedAt: Date.now(), lastOutputAt: Date.now() };
  const script = [
    'process.stdout.write("Hermes upgrading 50%");',
    'process.stderr.write("fetching mirror 1\\r");',
    'process.stderr.write("fetching mirror 2\\r\\x1b[2K");',
    'process.stdout.write("\\r\\x1b[2K");',
    'process.stdout.write("\\nInstalled v0.6.0\\n\\n\\n\\n");',
  ].join(' ');

  const res = await runStreamingCommand(process.execPath, ['-e', script], {
    onLine: (line, isErr, meta) => {
      appendLogModalLine(modal, line, isErr, meta);
      if (!meta?.isCommandEcho) {
        appendLogModalLine(isErr ? stderrModal : stdoutModal, line, isErr, meta);
      }
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.code, 0);
  finalizeLogModalLines(modal);
  finalizeLogModalLines(stdoutModal);
  finalizeLogModalLines(stderrModal);

  const stdoutPlain = stdoutModal.lines.map((l) => stripAnsi(l));
  const stderrPlain = stderrModal.lines.map((l) => stripAnsi(l));
  assert.deepEqual(
    stdoutPlain,
    ['Hermes upgrading 50%', 'Installed v0.6.0'],
    `stdout lines must preserve order and survive \\r\\x1b[2K: ${JSON.stringify(stdoutPlain)}`
  );
  assert.deepEqual(
    stderrPlain,
    ['fetching mirror 2'],
    `stderr line must survive \\r\\x1b[2K: ${JSON.stringify(stderrPlain)}`
  );
  const fullPlain = modal.lines.map((l) => stripAnsi(l));
  assert.notEqual(fullPlain[fullPlain.length - 1], '', 'trailing blank lines must be trimmed on completion');
});

test('#291: trailing and consecutive blank lines collapse so [FOLLOW] keeps real output visible', () => {
  const modal = {
    title: 'Updating Hermes',
    running: true,
    done: false,
    ok: false,
    follow: true,
    startedAt: Date.now() - 1200,
    lines: [],
  };

  appendLogModalLine(modal, '', false, { stream: 'stdout', final: true });
  appendLogModalLine(modal, 'Line A', false, { stream: 'stdout', final: true });
  for (let i = 0; i < 15; i++) {
    appendLogModalLine(modal, '', false, { stream: 'stdout', final: true });
  }
  appendLogModalLine(modal, 'Line B', false, { stream: 'stdout', final: true });
  for (let i = 0; i < 30; i++) {
    appendLogModalLine(modal, '   ', false, { stream: 'stdout', final: true });
  }

  const effective = getEffectiveLogLines(modal).map((l) => stripAnsi(l));
  assert.deepEqual(effective, ['Line A', '', 'Line B']);

  const rendered = withDisplayModes({ color: false, icons: 'unicode' }, () => renderLogModal(modal, 80, 14, 0));
  const plain = stripAnsi(rendered.join('\n'));
  assert.ok(plain.includes('Line A'));
  assert.ok(plain.includes('Line B'));
  assert.ok(plain.includes('[FOLLOW]'));

  // 600-line cap shift keeps per-stream live index accurate
  const ringModal = { lines: [], startedAt: Date.now() };
  appendLogModalLine(ringModal, 'live-stderr', true, { stream: 'stderr', final: false });
  for (let i = 0; i < 605; i++) {
    appendLogModalLine(ringModal, `out-${i}`, false, { stream: 'stdout', final: true });
  }
  assert.equal(ringModal.truncatedHead, true);
  // live-stderr was shifted off the buffer; replacing it must push cleanly rather than clobber index 0
  appendLogModalLine(ringModal, 'stderr-updated', true, { replace: true, stream: 'stderr', final: true });
  assert.equal(stripAnsi(ringModal.lines[0]), 'out-6');
  assert.equal(stripAnsi(ringModal.lines[ringModal.lines.length - 1]), 'stderr-updated');
});

test('#291: renderLogModal shows success outcome banner with version delta and already-up-to-date states', () => {
  assert.equal(normalizeModalVersion('unknown'), null);
  assert.equal(normalizeModalVersion('TIMEOUT'), null);
  assert.equal(normalizeModalVersion('N/A'), null);
  assert.equal(formatVersionDelta('0.5.1', 'unknown'), '');
  assert.equal(formatVersionDelta('0.5.1', 'timeout'), '');
  assert.equal(formatVersionDelta('0.5.1', '0.6.0'), 'v0.5.1 -> v0.6.0');
  assert.equal(formatVersionDelta('v0.6.0', '0.6.0'), 'already at v0.6.0');
  assert.equal(formatVersionDelta(null, '0.6.0'), 'installed v0.6.0');
  assert.equal(formatVersionDelta(null, null), '');

  // Aggregate/batch success without exitCode omits fabricated exit 0
  const batchBanner = stripAnsi(
    formatLogModalOutcomeBanner(
      { done: true, ok: true, cancelled: false, exitCode: null, elapsedMs: 6500 },
      80
    )
  );
  assert.ok(batchBanner.includes('Succeeded (6.5s)'), `expected no exit code when exitCode is null: ${batchBanner}`);
  assert.ok(!batchBanner.includes('exit 0'), `must not fabricate exit 0 when exitCode is null: ${batchBanner}`);

  withDisplayModes({ color: true, icons: 'unicode' }, () => {
    const upgraded = renderLogModal(
      {
        title: 'Updating Hermes',
        actionLabel: 'Updating Hermes',
        running: false,
        done: true,
        ok: true,
        cancelled: false,
        exitCode: 0,
        signal: null,
        elapsedMs: 12400,
        beforeVersion: '0.5.1',
        afterVersion: '0.6.0',
        startedAt: Date.now() - 12400,
        lines: ['$ hermes update', 'Updated successfully'],
      },
      80,
      24,
      0
    );
    assertExactModalBox(upgraded, 80, 24, 'upgraded-80x24');
    const upPlain = stripAnsi(upgraded.join('\n'));
    assert.ok(upPlain.includes('✓ Succeeded (exit 0 · 12.4s)'), `missing success banner:\n${upPlain}`);
    assert.ok(upPlain.includes('v0.5.1 -> v0.6.0'), `missing version delta:\n${upPlain}`);

    const sameVer = renderLogModal(
      {
        title: 'Updating Hermes',
        running: false,
        done: true,
        ok: true,
        cancelled: false,
        exitCode: 0,
        elapsedMs: 3200,
        beforeVersion: 'v0.6.0',
        afterVersion: 'v0.6.0',
        startedAt: Date.now() - 3200,
        lines: ['$ hermes update', 'Already up to date'],
      },
      80,
      24,
      0
    );
    assertExactModalBox(sameVer, 80, 24, 'same-ver-80x24');
    const samePlain = stripAnsi(sameVer.join('\n'));
    assert.ok(samePlain.includes('✓ Succeeded (exit 0 · 3.2s)'), `missing success banner:\n${samePlain}`);
    assert.ok(samePlain.includes('already at v0.6.0'), `missing already-at label:\n${samePlain}`);
  });
});

test('#291: renderLogModal shows explicit muted note for zero-output command plus outcome banner', () => {
  withDisplayModes({ color: true, icons: 'unicode' }, () => {
    for (const emptyLines of [[], ['', '   ', '\x1b[32m   \x1b[0m']]) {
      const rendered = renderLogModal(
        {
          title: 'Updating Hermes',
          running: false,
          done: true,
          ok: true,
          cancelled: false,
          exitCode: 0,
          elapsedMs: 1500,
          startedAt: Date.now() - 1500,
          lines: emptyLines,
        },
        80,
        24,
        0
      );
      assertExactModalBox(rendered, 80, 24, 'zero-output-80x24');
      const plain = stripAnsi(rendered.join('\n'));
      assert.ok(plain.includes('(no output emitted by command)'), `missing zero-output note:\n${plain}`);
      assert.ok(plain.includes('✓ Succeeded (exit 0 · 1.5s)'), `missing outcome banner:\n${plain}`);
    }
  });
});

test('#291: renderLogModal shows accurate failure (exit code & signal) and cancelled banners', () => {
  withDisplayModes({ color: true, icons: 'unicode' }, () => {
    const failedExit = renderLogModal(
      {
        title: 'Updating Hermes',
        running: false,
        done: true,
        ok: false,
        cancelled: false,
        exitCode: 2,
        signal: null,
        elapsedMs: 4200,
        startedAt: Date.now() - 4200,
        lines: ['Error: network timeout'],
      },
      92,
      24,
      0
    );
    assertExactModalBox(failedExit, 92, 24, 'failed-exit-92x24');
    const failPlain = stripAnsi(failedExit.join('\n'));
    assert.ok(
      failPlain.includes('✗ Failed (exit 2 · 4.2s) — press [a] Ask Agent, [c] Copy log, or [B] Report bug'),
      `unexpected failure banner:\n${failPlain}`
    );

    // Signal termination when exitCode === null
    const failedSignal = renderLogModal(
      {
        title: 'Updating Hermes',
        running: false,
        done: true,
        ok: false,
        cancelled: false,
        exitCode: null,
        signal: 'SIGTERM',
        elapsedMs: 5600,
        startedAt: Date.now() - 5600,
        lines: ['terminated'],
      },
      80,
      24,
      0
    );
    assertExactModalBox(failedSignal, 80, 24, 'failed-signal-80x24');
    const sigPlain = stripAnsi(failedSignal.join('\n'));
    assert.ok(sigPlain.includes('✗ Failed (signal SIGTERM · 5.6s)'), `missing signal detail:\n${sigPlain}`);
    assert.ok(!sigPlain.includes('exit null'), 'must never render exit null');
    assert.ok(sigPlain.includes('[a] Ask Agent'), `missing [a] hint at 80x24:\n${sigPlain}`);
    assert.ok(sigPlain.includes('[B] Report bug'), `missing [B] hint at 80x24:\n${sigPlain}`);

    // Cancelled state
    const cancelled = renderLogModal(
      {
        title: 'Updating Hermes',
        running: false,
        done: true,
        ok: false,
        cancelled: true,
        exitCode: null,
        signal: 'SIGINT',
        elapsedMs: 3100,
        startedAt: Date.now() - 3100,
        lines: ['⊘ Command cancelled by user.'],
      },
      80,
      24,
      0
    );
    assertExactModalBox(cancelled, 80, 24, 'cancelled-80x24');
    const cancelPlain = stripAnsi(cancelled.join('\n'));
    assert.ok(cancelPlain.includes('⊘ Cancelled (after 3.1s)'), `missing cancelled banner:\n${cancelPlain}`);
  });
});

test('#291: renderLogModal NO_COLOR + --ascii fidelity at 80x24 across all outcome states', () => {
  withDisplayModes({ color: false, icons: 'ascii' }, () => {
    const cases = [
      {
        name: 'ascii-success-delta',
        modal: {
          title: 'Updating Hermes',
          running: false,
          done: true,
          ok: true,
          cancelled: false,
          exitCode: 0,
          elapsedMs: 12400,
          beforeVersion: '0.5.1',
          afterVersion: '0.6.0',
          startedAt: Date.now() - 12400,
          lines: ['$ hermes update', 'All done'],
        },
        expectSubstrings: ['[OK] Succeeded (exit 0 | 12.4s)', 'v0.5.1 -> v0.6.0'],
      },
      {
        name: 'ascii-failure',
        modal: {
          title: 'Updating Hermes',
          running: false,
          done: true,
          ok: false,
          cancelled: false,
          exitCode: 1,
          elapsedMs: 4200,
          startedAt: Date.now() - 4200,
          lines: ['Permission denied'],
        },
        expectSubstrings: ['[ERR] Failed (exit 1 | 4.2s)', '[a] Ask Agent', '[B] Report bug'],
      },
      {
        name: 'ascii-cancelled',
        modal: {
          title: 'Updating Hermes',
          running: false,
          done: true,
          ok: false,
          cancelled: true,
          elapsedMs: 3100,
          startedAt: Date.now() - 3100,
          lines: [],
        },
        expectSubstrings: ['[X] Cancelled (after 3.1s)', '(no output emitted by command)'],
      },
    ];

    for (const tc of cases) {
      const rendered = renderLogModal(tc.modal, 80, 24, 0);
      assertExactModalBox(rendered, 80, 24, tc.name);
      for (let r = 0; r < rendered.length; r++) {
        assert.equal(/\x1b\[/.test(rendered[r]), false, `${tc.name} row ${r} leaked ANSI escape under NO_COLOR`);
        assert.equal(
          /[^\x20-\x7e]/.test(rendered[r]),
          false,
          `${tc.name} row ${r} leaked non-ASCII char under --ascii: ${JSON.stringify(rendered[r])}`
        );
      }
      const joined = rendered.join('\n');
      for (const sub of tc.expectSubstrings) {
        assert.ok(joined.includes(sub), `${tc.name}: expected ${JSON.stringify(sub)} in:\n${joined}`);
      }
    }

    // Running modal in --ascii mode must ignore non-ASCII opts.spinGlyph override
    const asciiRunning = renderLogModal(
      {
        title: 'Updating Hermes',
        running: true,
        done: false,
        ok: false,
        startedAt: Date.now() - 1000,
        lines: ['Working...'],
      },
      80,
      24,
      1,
      { spinGlyph: '⠋' }
    );
    assertExactModalBox(asciiRunning, 80, 24, 'ascii-running-80x24');
    for (let r = 0; r < asciiRunning.length; r++) {
      assert.equal(
        /[^\x20-\x7e]/.test(asciiRunning[r]),
        false,
        `ascii-running row ${r} leaked non-ASCII char: ${JSON.stringify(asciiRunning[r])}`
      );
    }

    // Outcome banner helper + layout parity check
    const banner = formatLogModalOutcomeBanner(cases[0].modal, 78);
    assert.ok(visibleLength(banner) <= 78);
    const layout = getLogModalLayout(cases[0].modal, 24);
    assert.equal(layout.hasOutcome, true);
    assert.equal(layout.outcomeBannerRows, 2);
    scrollLogModal(cases[0].modal, -1, 24);
    assert.equal(cases[0].modal.follow, false);
  });
});

test('#291: formatLogModalOutcomeNotice and runTui capture version delta and persist outcome toast on dismiss', async () => {
  const okNotice = formatLogModalOutcomeNotice({
    actionLabel: 'Updating Hermes',
    done: true,
    ok: true,
    cancelled: false,
    exitCode: 0,
    elapsedMs: 12400,
    beforeVersion: '0.5.1',
    afterVersion: '0.6.0',
  });
  assert.equal(okNotice.level, 'ok');
  assert.ok(okNotice.text.includes('Updating Hermes succeeded'));
  assert.ok(okNotice.text.includes('v0.5.1 -> v0.6.0'));

  const sigNotice = formatLogModalOutcomeNotice({
    actionLabel: 'Updating Hermes',
    done: true,
    ok: false,
    cancelled: false,
    exitCode: null,
    signal: 'SIGKILL',
    elapsedMs: 2500,
  });
  assert.equal(sigNotice.level, 'error');
  assert.ok(sigNotice.text.includes('signal SIGKILL'));

  const cancelNotice = formatLogModalOutcomeNotice({
    actionLabel: 'Updating Hermes',
    done: true,
    ok: false,
    cancelled: true,
    elapsedMs: 3100,
  });
  assert.equal(cancelNotice.level, 'warn');
  assert.ok(cancelNotice.text.includes('cancelled (after 3.1s)'));

  // Interactive runTui test: upgrade captures beforeVersion, probes afterVersion asynchronously,
  // displays outcome banner, and emits summary toast into Activity & Notices on close.
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = 100;
  stdout.rows = 28;
  const frames = [];
  stdout.on('data', (chunk) => frames.push(chunk.toString('utf8')));

  let currentVersion = '0.5.1';
  const makeHarness = (ver) => ({
    id: 'hermes',
    name: 'Hermes',
    vendor: 'Nous',
    category: 'Agent',
    installed: true,
    installedVersion: ver,
    latestVersion: '0.6.0',
    updateStatus: ver === '0.6.0' ? 'up-to-date' : 'outdated',
    health: 'ok',
    source: 'uv',
    activePath: '/usr/local/bin/hermes',
    inPath: true,
    updateAction: { cmd: 'hermes', args: ['update'], label: 'hermes update' },
  });

  const signalTarget = new EventEmitter();
  const ctl = await runTui({
    stdin,
    stdout,
    signalTarget,
    env: { HM_NO_WELCOME: '1', NO_COLOR: '1' },
    exitFn: () => {},
    escapeCodeTimeout: 5,
    services: {
      configFileExists: () => true,
      loadConfig: () => ({
        theme: 'default',
        viewMode: 'full',
        noColor: true,
        reducedMotion: true,
        welcomeCompleted: true,
        lastSeenVersion: '9.9.9',
      }),
      saveConfig: () => {},
      saveConfigSafe: () => ({ ok: true }),
      replaceConfigSafe: () => ({ ok: true }),
      loadWslCache: () => new Map(),
      resolveIconMode: () => 'unicode',
      attachDiskFootprints: async () => {},
      scanHostHarnessesFast: async () => ({ harnesses: [makeHarness(currentVersion)], artifacts: [] }),
      scanHostHarnesses: async () => ({ harnesses: [makeHarness(currentVersion)], artifacts: [] }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      scanWslDistro: async () => ({ harnesses: [], lsps: [] }),
      scanDesktopApps: async () => ({ apps: [] }),
      scanRunningProcesses: async () => ({
        totalAiRamBytes: 0,
        wslVm: { running: false, ramBytes: 0 },
        activeProcesses: [],
        byHarness: new Map(),
        byApp: new Map(),
      }),
      scanInstalledUtilitiesAsync: async () => [],
      scanEcosystem: async () => ({ mcpServers: [], skills: [], hooks: [], configs: [], lsps: [] }),
      checkLatestVersions: async () => {},
      checkUtilityLatestVersions: async () => {},
      checkSelfUpdate: async () => ({ updateAvailable: false, currentVersion: '2.8.1' }),
      refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
      updateHostHarness: async (_harness, onLine) => {
        // Simulate silent upgrade (only command echo, zero stdout/stderr output)
        onLine('$ hermes update', false, { replace: false, stream: 'meta', final: true, isCommandEcho: true });
        currentVersion = '0.6.0';
        return { ok: true, code: 0, cancelled: false };
      },
    },
  });

  try {
    // Press 'u' to upgrade Hermes in Log Modal
    stdin.write('u');
    await new Promise((r) => setTimeout(r, 80));

    assert.ok(ctl.state.modal, 'log modal should be open');
    assert.equal(ctl.state.modal.done, true);
    assert.equal(ctl.state.modal.ok, true);
    assert.equal(ctl.state.modal.exitCode, 0);
    assert.equal(ctl.state.modal.signal, null);
    assert.equal(ctl.state.modal.cancelled, false);
    assert.equal(typeof ctl.state.modal.elapsedMs, 'number');
    assert.equal(ctl.state.modal.actionLabel, 'Updating Hermes');
    assert.equal(ctl.state.modal.beforeVersion, '0.5.1');
    assert.equal(ctl.state.modal.afterVersion, '0.6.0');

    const modalLinesPlain = ctl.state.modal.lines.map((l) => stripAnsi(l));
    assert.ok(
      modalLinesPlain.includes('(no output emitted by command)'),
      `silent upgrade should show muted empty-output note: ${JSON.stringify(modalLinesPlain)}`
    );

    const renderedText = stripAnsi(frames.join(''));
    assert.ok(renderedText.includes('v0.5.1 -> v0.6.0'), 'rendered log modal should display version delta');

    // Dismiss modal with Enter -> should emit summary toast and preserve it after refreshAll
    stdin.write('\r');
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(ctl.state.modal, null, 'modal should close on Enter');
    assert.ok(ctl.state.toast?.text?.includes('Updating Hermes succeeded'), `missing outcome toast: ${JSON.stringify(ctl.state.toast)}`);
    assert.ok(ctl.state.toast?.text?.includes('v0.5.1 -> v0.6.0'), `toast missing version delta: ${JSON.stringify(ctl.state.toast)}`);
    assert.ok(
      ctl.state.noticeHistory.some((n) => n.level === 'ok' && n.text.includes('Updating Hermes succeeded')),
      `Activity & Notices should record outcome summary: ${JSON.stringify(ctl.state.noticeHistory)}`
    );
  } finally {
    ctl?.exitAltScreen({ skipTty: true });
    stdin.destroy();
    stdout.destroy();
  }
});
