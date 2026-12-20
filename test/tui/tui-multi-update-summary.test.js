import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  isColorEnabled,
  getIconMode,
  setColorEnabled,
  setIconMode,
  stripAnsi,
  visibleLength,
} from '../../src/ansi.js';
import {
  formatBatchOutcomeDetail,
  formatBatchVersionTransition,
  runBatchHarnessUpdates,
} from '../../src/tui/batch-update.js';
import {
  formatLogModalOutcomeBanner,
  formatLogModalOutcomeNotice,
  renderLogModal,
} from '../../src/tui/modals.js';
import { buildBugReportDraft } from '../../src/bug-report.js';
import { runTui } from '../../src/tui.js';

async function withDisplayModesAsync({ color, icons }, fn) {
  const prevColor = isColorEnabled();
  const prevIcons = getIconMode();
  try {
    setColorEnabled(color);
    setIconMode(icons);
    return await fn();
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcons);
  }
}

function makeOutdatedHarness(id, name, installedVersion, latestVersion, cmdLabel) {
  return {
    id,
    name,
    vendor: 'Vendor',
    category: 'Agent',
    installed: true,
    installedVersion,
    latestVersion,
    updateStatus: 'outdated',
    health: 'ok',
    source: 'npm',
    activePath: `/usr/local/bin/${id}`,
    inPath: true,
    updateAction: { cmd: id, args: ['update'], label: cmdLabel },
  };
}

function assertExactModalBox(lines, width, height, label) {
  assert.equal(lines.length, height, `${label}: expected ${height} rows, got ${lines.length}`);
  for (let i = 0; i < lines.length; i++) {
    assert.equal(visibleLength(lines[i]), width, `${label}: row ${i} visible width mismatch`);
  }
}

async function waitFor(predicate, timeoutMs = 10000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  if (predicate()) return;
  throw new Error('Timed out waiting for condition');
}

test('#1017: formatBatchOutcomeDetail and formatBatchVersionTransition handle unicode, ASCII, and non-batch modals', () => {
  assert.equal(formatBatchOutcomeDetail(null), '');
  assert.equal(formatBatchOutcomeDetail({}), '');
  assert.equal(formatBatchOutcomeDetail({ batch: { total: 0 } }), '');
  assert.equal(formatBatchOutcomeDetail({ batch: { total: 3, completed: 3, succeeded: 3, failed: 0 } }), '3/3 ok');
  assert.equal(
    formatBatchOutcomeDetail({ batch: { total: 3, completed: 3, succeeded: 2, failed: 1 } }),
    '2/3 ok, 1 failed'
  );
  assert.equal(
    formatBatchOutcomeDetail({ batch: { total: 3, completed: 3, succeeded: 0, failed: 3 } }),
    '0/3 ok, 3 failed'
  );

  withDisplayModesSync({ color: false, icons: 'unicode' }, () => {
    assert.equal(
      formatBatchVersionTransition({ installedVersion: '0.177.3', latestVersion: '0.177.4' }),
      '(0.177.3 → 0.177.4)'
    );
    assert.equal(formatBatchVersionTransition({ installedVersion: '', latestVersion: '1.0.0' }), '(— → 1.0.0)');
    assert.equal(formatBatchVersionTransition({}), '');
  });

  withDisplayModesSync({ color: false, icons: 'ascii' }, () => {
    assert.equal(
      formatBatchVersionTransition({ installedVersion: '0.177.3', latestVersion: '0.177.4' }),
      '(0.177.3 -> 0.177.4)'
    );
    assert.equal(formatBatchVersionTransition({ installedVersion: '', latestVersion: '1.0.0' }), '(- -> 1.0.0)');
  });
});

function withDisplayModesSync({ color, icons }, fn) {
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

test('#1017: runBatchHarnessUpdates emits overall summary, per-item breakdown, batch progress, and shared snapshot on all-succeed', async () => {
  const items = [
    makeOutdatedHarness('codex', 'OpenAI Codex CLI', '0.177.3', '0.177.4', 'codex update'),
    makeOutdatedHarness('hermes', 'Hermes Agent', '1.0.2', '1.0.4', 'hermes update'),
    makeOutdatedHarness('grok', 'Grok Build (CLI)', '1.0.106', '1.0.112', 'grok update'),
  ];
  const state = { modal: { lines: [] } };
  const emitted = [];
  const seenBatches = new Set();
  const progressTrail = [];

  const res = await withDisplayModesAsync({ color: false, icons: 'unicode' }, () =>
    runBatchHarnessUpdates({
      state,
      items,
      render: () => {
        if (state.modal?.batch) progressTrail.push(state.modal.progressPct);
      },
      onLine: (line, isErr, meta) => emitted.push({ line, isErr: Boolean(isErr), meta }),
      signal: new AbortController().signal,
      updateHostHarness: async (h, onLine, opts) => {
        seenBatches.add(opts.mutationBatch);
        onLine(`Updated ${h.name}`, false);
        return { ok: true, code: 0 };
      },
    })
  );

  assert.equal(res.ok, true);
  assert.equal(seenBatches.size, 1, 'all items in batch must share one mutationBatch snapshot');
  assert.deepEqual(state.modal.batch, {
    current: 3,
    total: 3,
    completed: 3,
    succeeded: 3,
    failed: 0,
    currentLabel: 'Done',
  });
  assert.equal(state.modal.progressPct, 100);
  assert.ok(progressTrail.includes(0) && progressTrail.includes(33) && progressTrail.includes(67) && progressTrail.includes(100));

  const joined = emitted.map((e) => e.line).join('\n');
  assert.ok(joined.includes('=== [1/3] Updating OpenAI Codex CLI (0.177.3 → 0.177.4) ==='), joined);
  assert.ok(joined.includes('=== [2/3] Updating Hermes Agent (1.0.2 → 1.0.4) ==='), joined);
  assert.ok(joined.includes('=== [3/3] Updating Grok Build (CLI) (1.0.106 → 1.0.112) ==='), joined);
  assert.ok(joined.includes('=== Summary: 3/3 succeeded, 0 failed ==='), joined);
  assert.ok(joined.includes('  ✓ OpenAI Codex CLI (0.177.3 → 0.177.4): ok'), joined);
  assert.ok(joined.includes('  ✓ Hermes Agent (1.0.2 → 1.0.4): ok'), joined);
  assert.ok(joined.includes('  ✓ Grok Build (CLI) (1.0.106 → 1.0.112): ok'), joined);
  assert.equal(emitted.some((e) => e.isErr), false, 'no error-styled lines on full success');
});

test('#1017: runBatchHarnessUpdates reports partial failures, exit codes, thrown errors, and blocked install scripts', async () => {
  const items = [
    makeOutdatedHarness('codex', 'OpenAI Codex CLI', '0.177.3', '0.177.4', 'codex update'),
    makeOutdatedHarness('hermes', 'Hermes Agent', '1.0.2', '1.0.4', 'hermes update'),
    makeOutdatedHarness('grok', 'Grok Build (CLI)', '1.0.106', '1.0.112', 'grok update'),
  ];
  const state = { modal: { lines: [] } };
  const emitted = [];
  const blockedEntry = { spec: 'pkg@1.0.0', pkgName: 'pkg', scripts: 'postinstall' };

  const res = await withDisplayModesAsync({ color: false, icons: 'unicode' }, () =>
    runBatchHarnessUpdates({
      state,
      items,
      render: () => {},
      onLine: (line, isErr, meta) => emitted.push({ line, isErr: Boolean(isErr), meta }),
      signal: new AbortController().signal,
      updateHostHarness: async (h) => {
        if (h.id === 'codex') {
          return {
            ok: true,
            code: 0,
            blockedInstallScripts: [blockedEntry],
            allowScriptsRemediation: {
              canRunInPrefix: true,
              prefixDir: '/tmp/fake-prefix',
              pkgNames: ['pkg'],
              commands: ['npm install-scripts approve pkg@1.0.0'],
            },
          };
        }
        if (h.id === 'hermes') return { ok: false, code: 2 };
        throw new Error('network timeout');
      },
    })
  );

  assert.equal(res.ok, false);
  assert.equal(res.hasBlockedInstallScripts, true);
  assert.equal(res.blockedInstallScripts.length, 1);
  assert.equal(res.allowScriptsGroups.length, 1);
  assert.deepEqual(state.modal.batch, {
    current: 3,
    total: 3,
    completed: 3,
    succeeded: 1,
    failed: 2,
    currentLabel: '2 failed',
  });

  const joined = emitted.map((e) => e.line).join('\n');
  assert.ok(joined.includes('=== Summary: 1/3 succeeded, 2 failed ==='), joined);
  assert.ok(joined.includes('  ✓ OpenAI Codex CLI (0.177.3 → 0.177.4): ok (1 unreviewed script)'), joined);
  assert.ok(joined.includes('  ✗ Hermes Agent (1.0.2 → 1.0.4): failed (exit 2)'), joined);
  assert.ok(joined.includes('Error: network timeout'), joined);
  assert.ok(joined.includes('  ✗ Grok Build (CLI) (1.0.106 → 1.0.112): failed'), joined);
  const errLine = emitted.find((e) => e.line.includes('Error: network timeout'));
  assert.equal(errLine?.meta?.stream, 'stderr', 'thrown error must emit on stderr so runInModal records lastErrLine');
  const summaryLine = emitted.find((e) => e.line.includes('=== Summary:'));
  assert.equal(summaryLine?.isErr, true, 'summary header must use error styling when any item fails');
});

for (const [platform, isWsl, icons] of [
  ['darwin', false, 'nerd'],
  ['win32', false, 'ascii'],
  ['linux', false, 'unicode'],
  ['linux', true, 'ascii'],
]) {
  test(`#1343: report names the failed update before a final success (${isWsl ? 'WSL' : platform})`, async () => {
    const items = Array.from({ length: 9 }, (_, i) => ({ name: `Tool ${i + 1}` }));
    items.push(
      makeOutdatedHarness('rustup', 'Rustup (cargo)', '1.29.2', '1.29.4', 'brew upgrade rustup'),
      makeOutdatedHarness('oxlint', 'Oxlint', '1.97.0', '1.98.0', 'npm install -g oxlint@latest')
    );
    const modal = { title: 'Update all 11 outdated harnesses', lines: [] };
    const result = await withDisplayModesAsync({ color: false, icons }, () =>
      runBatchHarnessUpdates({
        state: { modal },
        items,
        render: () => {},
        onLine: (line) => modal.lines.push(line),
        updateHostHarness: async (item) => item.id === 'rustup' ? { ok: false, code: 1 } : { ok: true },
      })
    );
    assert.equal(result.ok, false);
    assert.equal(modal.batch.succeeded, 10);
    assert.equal(modal.batch.failed, 1);
    const draft = buildBugReportDraft({
      contextKind: 'log', platform, isWsl,
      modal: { ...modal, ok: result.ok, lines: platform === 'win32' ? modal.lines.join('\r\n') : modal.lines },
    });
    assert.match(draft.description, /Rustup \(cargo\).*: failed \(exit 1\)/);
    assert.doesNotMatch(draft.description, /Oxlint|Last output:/);
    assert.ok(draft.body.includes(draft.description));
    assert.match(draft.body, /10\/11 succeeded, 1 failed ===[\s\S]*Rustup .*: failed \(exit 1\)\r?\n.*Oxlint .*: ok/);
  });
}

test('#1343: first failed item survives the output limit, redaction and inline code escaping', () => {
  const homeDir = '/test-home';
  const secret = ['ghp', 'a'.repeat(36)].join('_');
  const lines = [
    '=== Summary: 120/122 succeeded, 2 failed ===',
    `  x Tool \`name\` ${homeDir}/bin ${secret} ${'a'.repeat(200)}: failed (exit -1)`,
    '  x Other: failed',
    ...Array.from({ length: 120 }, (_, i) => `  + Tool ${i}: ok`),
  ];
  const draft = buildBugReportDraft({ contextKind: 'log', homeDir, modal: { ok: false, lines } });
  assert.match(draft.description, /Tool 'name'.*\.\.\.: failed \(exit -1\)/);
  assert.ok(!draft.body.includes(homeDir));
  assert.ok(!draft.body.includes(secret));
  assert.match(draft.body, /last 120 of 123 lines/);
});

test('#1343: latest summary wins, missing exit codes stay absent and user descriptions take precedence', () => {
  const lines = [
    '=== Summary: 0/1 succeeded, 1 failed ===',
    '  x Old: failed (exit 1)',
    '=== Summary: 1/2 succeeded, 1 failed ===',
    '  x Current: failed',
    '  + Last: ok (1 unreviewed script)',
  ];
  const draft = buildBugReportDraft({
    contextKind: 'log', modal: { ok: false, lines }, userDescription: 'Custom report',
  });
  assert.equal(draft.description, 'Custom report');
  assert.match(draft.autoDescription, /`Current: failed`/);
  assert.doesNotMatch(draft.autoDescription, /Old|Last|exit/);
});

test('#1343: ordinary, cancelled, successful and incomplete logs keep the last meaningful output', () => {
  const summary = ['=== Summary: 0/1 succeeded, 1 failed ===', '  x Tool: failed (exit 2)'];
  for (const modal of [
    { ok: false, lines: [summary[1]] },
    { ok: false, cancelled: true, lines: summary },
    { ok: true, lines: summary },
    { ok: false, lines: ['=== Summary: 2/3 succeeded, 1 failed ===', summary[1]] },
    { ok: false, lines: [summary[0], '  + Tool: ok', summary[1]] },
    { ok: false, lines: ['=== Summary: 1/2 succeeded, 1 failed ===', summary[1], summary[1]] },
  ]) {
    const lines = [...modal.lines, 'Final message', '---', ''];
    const draft = buildBugReportDraft({ contextKind: 'log', modal: { ...modal, lines } });
    assert.match(draft.description, /Last output: `Final message`/);
  }
});

test('#1017: runBatchHarnessUpdates handles cancellation mid-batch and ASCII-only mode cleanly', async () => {
  const items = [
    makeOutdatedHarness('codex', 'OpenAI Codex CLI', '0.177.3', '0.177.4', 'codex update'),
    makeOutdatedHarness('hermes', 'Hermes Agent', '1.0.2', '1.0.4', 'hermes update'),
    makeOutdatedHarness('grok', 'Grok Build (CLI)', '1.0.106', '1.0.112', 'grok update'),
  ];
  const state = { modal: { lines: [] } };
  const emitted = [];
  const ac = new AbortController();

  const res = await withDisplayModesAsync({ color: false, icons: 'ascii' }, () =>
    runBatchHarnessUpdates({
      state,
      items,
      render: () => {},
      onLine: (line, isErr, meta) => emitted.push({ line, isErr: Boolean(isErr), meta }),
      signal: ac.signal,
      updateHostHarness: async (h) => {
        if (h.id === 'codex') return { ok: true, code: 0 };
        ac.abort();
        return { ok: false, cancelled: true };
      },
    })
  );

  assert.equal(res.ok, false);
  assert.equal(res.cancelled, true);
  assert.equal(state.modal.batch.completed, 1);
  assert.equal(state.modal.batch.succeeded, 1);
  assert.equal(state.modal.batch.failed, 0);
  assert.equal(state.modal.progressPct, 33);

  const joined = emitted.map((e) => e.line).join('\n');
  assert.ok(joined.includes('=== Cancelled during Hermes Agent (1/3 completed: 1 ok, 0 failed, 1 skipped) ==='), joined);
  assert.ok(joined.includes('  + OpenAI Codex CLI (0.177.3 -> 0.177.4): ok'), joined);
  assert.ok(joined.includes('  x Hermes Agent (1.0.2 -> 1.0.4): cancelled'), joined);
  assert.ok(joined.includes('  - Grok Build (CLI) (1.0.106 -> 1.0.112): skipped'), joined);
  assert.equal(/[^\x09\x0a\x0d\x20-\x7e]/.test(joined), false, `ASCII mode emitted non-ASCII:\n${joined}`);

  // Signal aborts just as item 1 succeeds -> item 1's completion is preserved before cancelling remaining items
  const emittedBetween = [];
  const stateBetween = { modal: { lines: [] } };
  const acBetween = new AbortController();
  const resBetween = await withDisplayModesAsync({ color: false, icons: 'ascii' }, () =>
    runBatchHarnessUpdates({
      state: stateBetween,
      items,
      render: () => {},
      onLine: (line) => emittedBetween.push(line),
      signal: acBetween.signal,
      updateHostHarness: async () => {
        acBetween.abort();
        return { ok: true, code: 0 };
      },
    })
  );
  assert.equal(resBetween.cancelled, true);
  assert.equal(stateBetween.modal.batch.completed, 1);
  assert.equal(stateBetween.modal.batch.succeeded, 1);
  assert.ok(emittedBetween.join('\n').includes('=== Cancelled after 1/3 (1 ok, 0 failed, 2 skipped) ==='));
  assert.ok(emittedBetween.join('\n').includes('  + OpenAI Codex CLI (0.177.3 -> 0.177.4): ok'));

  // Aborted before loop starts triggers Cancelled after 0/3.
  const preAborted = new AbortController();
  preAborted.abort();
  const emittedPre = [];
  const statePre = { modal: { lines: [] } };
  const resPre = await withDisplayModesAsync({ color: false, icons: 'ascii' }, () =>
    runBatchHarnessUpdates({
      state: statePre,
      items,
      render: () => {},
      onLine: (line) => emittedPre.push(line),
      signal: preAborted.signal,
      updateHostHarness: async () => ({ ok: true, code: 0 }),
    })
  );
  assert.equal(resPre.cancelled, true);
  assert.equal(statePre.modal.batch.completed, 0);
  assert.ok(emittedPre.join('\n').includes('=== Cancelled after 0/3 (0 ok, 0 failed, 3 skipped) ==='));

  // Empty item list returns clean ok result
  const emptyRes = await runBatchHarnessUpdates({
    state: { modal: {} },
    items: [],
    render: () => {},
    onLine: () => {},
    updateHostHarness: async () => ({ ok: true }),
  });
  assert.equal(emptyRes.ok, true);
});

test('#1017: runBatchHarnessUpdates supports mixed repair + update mode when allowRepair is enabled', async () => {
  const broken = {
    ...makeOutdatedHarness('codex', 'OpenAI Codex CLI', '0.177.3', '0.177.4', 'codex update'),
    health: 'needs-repair',
    repairAction: { cmd: 'npm', args: ['i', '-g', '@openai/codex'], label: 'npm i -g @openai/codex' },
  };
  const outdated = makeOutdatedHarness('grok', 'Grok Build (CLI)', '1.0.106', '1.0.112', 'grok update');
  const state = { modal: { lines: [] } };
  const calls = [];
  const emitted = [];

  const res = await withDisplayModesAsync({ color: false, icons: 'unicode' }, () =>
    runBatchHarnessUpdates({
      state,
      items: [broken, outdated],
      allowRepair: true,
      render: () => {},
      onLine: (line) => emitted.push(line),
      signal: new AbortController().signal,
      repairHostHarness: async (h) => {
        calls.push(`repair:${h.id}`);
        return { ok: true, code: 0 };
      },
      updateHostHarness: async (h) => {
        calls.push(`update:${h.id}`);
        return { ok: true, code: 0 };
      },
    })
  );

  assert.equal(res.ok, true);
  assert.deepEqual(calls, ['repair:codex', 'update:grok']);
  const joined = emitted.join('\n');
  assert.ok(joined.includes('=== [1/2] Repairing OpenAI Codex CLI ==='), joined);
  assert.ok(joined.includes('=== [2/2] Updating Grok Build (CLI) (1.0.106 → 1.0.112) ==='), joined);
  assert.ok(joined.includes('=== Summary: 2/2 succeeded, 0 failed ==='), joined);
});

test('#1017: formatLogModalOutcomeBanner, formatLogModalOutcomeNotice, and renderLogModal include batch summary across modes & widths', () => {
  const cases = [
    {
      name: 'batch-all-ok',
      modal: {
        title: 'Update all 3 outdated harnesses',
        actionLabel: 'Update all 3 outdated harnesses',
        running: false,
        done: true,
        ok: true,
        cancelled: false,
        exitCode: null,
        elapsedMs: 12400,
        progressPct: 100,
        batch: { current: 3, total: 3, completed: 3, succeeded: 3, failed: 0, currentLabel: 'Done' },
        lines: ['=== Summary: 3/3 succeeded, 0 failed ===', '  + Codex: ok'],
      },
      expectBanner: '3/3 ok',
      expectNotice: 'Update all 3 outdated harnesses succeeded (3/3 ok',
      expectLevel: 'ok',
    },
    {
      name: 'batch-partial-fail',
      modal: {
        title: 'Update all 3 outdated harnesses',
        actionLabel: 'Update all 3 outdated harnesses',
        running: false,
        done: true,
        ok: false,
        cancelled: false,
        exitCode: null,
        elapsedMs: 9100,
        progressPct: 100,
        batch: { current: 3, total: 3, completed: 3, succeeded: 2, failed: 1, currentLabel: '1 failed' },
        lines: ['=== Summary: 2/3 succeeded, 1 failed ===', '  x Hermes: failed'],
      },
      expectBanner: '2/3 ok, 1 failed',
      expectNotice: 'Update all 3 outdated harnesses failed (2/3 ok, 1 failed',
      expectLevel: 'error',
    },
    {
      name: 'batch-cancelled',
      modal: {
        title: 'Update all 3 outdated harnesses',
        actionLabel: 'Update all 3 outdated harnesses',
        running: false,
        done: true,
        ok: false,
        cancelled: true,
        exitCode: null,
        elapsedMs: 4200,
        progressPct: 33,
        batch: { current: 2, total: 3, completed: 1, succeeded: 1, failed: 0, currentLabel: 'Cancelled' },
        lines: ['=== Cancelled during Hermes Agent (1/3 completed: 1 ok, 0 failed, 1 skipped) ==='],
      },
      expectBanner: '1/3 ok',
      expectNotice: 'Update all 3 outdated harnesses cancelled (1/3 ok',
      expectLevel: 'warn',
    },
  ];

  for (const mode of [
    { color: true, icons: 'unicode' },
    { color: false, icons: 'ascii' },
  ]) {
    withDisplayModesSync(mode, () => {
      for (const tc of cases) {
        const banner = stripAnsi(formatLogModalOutcomeBanner(tc.modal, 80));
        assert.ok(banner.includes(tc.expectBanner), `${tc.name} (${mode.icons}) banner missing count: ${banner}`);

        const notice = formatLogModalOutcomeNotice(tc.modal);
        assert.equal(notice.level, tc.expectLevel);
        assert.ok(notice.text.includes(tc.expectNotice), `${tc.name} (${mode.icons}) notice missing count: ${notice.text}`);

        for (const [w, h] of [
          [60, 16],
          [80, 24],
          [120, 30],
        ]) {
          const rendered = renderLogModal(tc.modal, w, h, 0);
          assertExactModalBox(rendered, w, h, `${tc.name}-${mode.icons}-${w}x${h}`);
          if (!mode.color) {
            assert.equal(/\x1b\[/.test(rendered.join('\n')), false, `${tc.name} NO_COLOR must emit zero ANSI escapes`);
          }
          if (mode.icons === 'ascii') {
            const plain = stripAnsi(rendered.join('\n'));
            assert.equal(/[^\x09\x0a\x0d\x20-\x7e]/.test(plain), false, `${tc.name} ASCII mode leaked non-ASCII:\n${plain}`);
          }
        }
      }
    });
  }
});

test('#1017: interactive runTui pressing U shows overall batch summary in log modal and outcome toast on dismiss (success & partial failure)', async () => {
  for (const scenario of ['all-ok', 'partial-fail']) {
    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.setRawMode = () => {};
    const stdout = new PassThrough();
    stdout.isTTY = true;
    stdout.columns = 104;
    stdout.rows = 28;
    const frames = [];
    stdout.on('data', (chunk) => frames.push(chunk.toString('utf8')));

    const harnesses = [
      makeOutdatedHarness('codex', 'OpenAI Codex CLI', '0.177.3', '0.177.4', 'codex update'),
      makeOutdatedHarness('hermes', 'Hermes Agent', '1.0.2', '1.0.4', 'hermes update'),
      makeOutdatedHarness('grok', 'Grok Build (CLI)', '1.0.106', '1.0.112', 'grok update'),
    ];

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
        scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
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
        runDoctorDiagnostics: () => ({ items: [], summary: { total: 0, errors: 0, warnings: 0, info: 0 } }),
        checkLatestVersions: async () => {},
        checkUtilityLatestVersions: async () => {},
        checkSelfUpdate: async () => ({ updateAvailable: false, currentVersion: '2.15.0' }),
        refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
        updateHostHarness: async (h, onLine) => {
          onLine(`$ ${h.updateAction.label}`, false);
          if (scenario === 'partial-fail' && h.id === 'hermes') {
            onLine('hermes update failed', true);
            return { ok: false, code: 1 };
          }
          onLine(`Updated ${h.name}`, false);
          return { ok: true, code: 0 };
        },
      },
    });

    try {
      await waitFor(() => ctl.state.harnesses.length === 3 && !ctl.state.loading);

      // Press 'U' to open "Update all 3 outdated harnesses" confirm modal
      stdin.write('U');
      await waitFor(() => Boolean(ctl.state.confirm));
      assert.equal(ctl.state.confirm.title, 'Update all 3 outdated harnesses');

      // Confirm with 'y' and wait for batch update modal to complete
      stdin.write('y');
      await waitFor(() => Boolean(ctl.state.modal && ctl.state.modal.done && !ctl.state.modal.running));

      const modal = ctl.state.modal;
      assert.equal(modal.ok, scenario === 'all-ok');
      assert.equal(modal.batch.total, 3);
      assert.equal(modal.batch.completed, 3);
      assert.equal(modal.batch.succeeded, scenario === 'all-ok' ? 3 : 2);
      assert.equal(modal.batch.failed, scenario === 'all-ok' ? 0 : 1);

      const modalLog = modal.lines.map((l) => stripAnsi(String(l))).join('\n');
      const expectedSummary =
        scenario === 'all-ok'
          ? '=== Summary: 3/3 succeeded, 0 failed ==='
          : '=== Summary: 2/3 succeeded, 1 failed ===';
      assert.ok(modalLog.includes(expectedSummary), `${scenario}: missing summary in modal log:\n${modalLog}`);
      assert.ok(modalLog.includes('OpenAI Codex CLI (0.177.3 → 0.177.4): ok'), modalLog);
      assert.ok(
        modalLog.includes(
          scenario === 'all-ok'
            ? 'Hermes Agent (1.0.2 → 1.0.4): ok'
            : 'Hermes Agent (1.0.2 → 1.0.4): failed (exit 1)'
        ),
        modalLog
      );
      assert.ok(modalLog.includes('Grok Build (CLI) (1.0.106 → 1.0.112): ok'), modalLog);

      const lastRendered = stripAnsi(frames.slice(-4).join('\n'));
      assert.ok(
        lastRendered.includes(scenario === 'all-ok' ? 'Succeeded (3/3 ok' : 'Failed (2/3 ok, 1 failed'),
        `${scenario}: rendered modal frame missing overall outcome banner:\n${lastRendered}`
      );

      // Dismiss modal with Enter and verify outcome toast + Activity & Notices carry overall batch counts
      stdin.write('\r');
      await waitFor(() => ctl.state.modal === null);
      const expectedToast =
        scenario === 'all-ok'
          ? 'Update all 3 outdated harnesses succeeded (3/3 ok'
          : 'Update all 3 outdated harnesses failed (2/3 ok, 1 failed';
      assert.ok(
        ctl.state.toast?.text?.includes(expectedToast) || ctl.state.notice?.text?.includes(expectedToast),
        `${scenario}: dismiss notice/toast missing batch counts: ${JSON.stringify({ notice: ctl.state.notice, toast: ctl.state.toast })}`
      );
      assert.ok(
        ctl.state.noticeHistory.some((n) => n.text.includes(expectedToast)),
        `${scenario}: Activity & Notices missing batch counts: ${JSON.stringify(ctl.state.noticeHistory)}`
      );
    } finally {
      ctl?.exitAltScreen({ skipTty: true });
      stdin.destroy();
      stdout.destroy();
    }
  }
});

test('#1017: interactive runTui batch Update Selected (B then u) shares summary, commandLabel, and outcome toast', async () => {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = 104;
  stdout.rows = 28;
  stdout.resume();

  const harnesses = [
    makeOutdatedHarness('codex', 'OpenAI Codex CLI', '0.177.3', '0.177.4', 'codex update'),
    makeOutdatedHarness('hermes', 'Hermes Agent', '1.0.2', '1.0.4', 'hermes update'),
  ];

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
      scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
      scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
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
      runDoctorDiagnostics: () => ({ items: [], summary: { total: 0, errors: 0, warnings: 0, info: 0 } }),
      checkLatestVersions: async () => {},
      checkUtilityLatestVersions: async () => {},
      checkSelfUpdate: async () => ({ updateAvailable: false, currentVersion: '2.15.0' }),
      refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
      updateHostHarness: async (h, onLine) => {
        onLine(`Updated ${h.name}`, false);
        return { ok: true, code: 0 };
      },
    },
  });

  try {
    await waitFor(() => ctl.state.harnesses.length === 2 && !ctl.state.loading);
    stdin.write('B');
    await waitFor(() => ctl.state.batchSelected.size === 2);
    stdin.write('u');
    await waitFor(() => Boolean(ctl.state.confirm));
    assert.equal(ctl.state.confirm.title, 'Update Selected (2)');
    stdin.write('y');
    await waitFor(() => Boolean(ctl.state.modal && ctl.state.modal.done && !ctl.state.modal.running));

    assert.equal(ctl.state.modal.ok, true);
    assert.equal(ctl.state.modal.commandLabel, 'codex update && hermes update');
    assert.deepEqual(ctl.state.modal.batch, {
      current: 2,
      total: 2,
      completed: 2,
      succeeded: 2,
      failed: 0,
      currentLabel: 'Done',
    });
    const logText = ctl.state.modal.lines.map((l) => stripAnsi(String(l))).join('\n');
    assert.ok(logText.includes('=== Summary: 2/2 succeeded, 0 failed ==='), logText);

    stdin.write('\r');
    await waitFor(() => ctl.state.modal === null);
    assert.ok(ctl.state.toast?.text?.includes('Update Selected (2) succeeded (2/2 ok'), JSON.stringify(ctl.state.toast));
  } finally {
    ctl?.exitAltScreen({ skipTty: true });
    stdin.destroy();
    stdout.destroy();
  }
});

test('#1017: tail abort as final batch item succeeds keeps modal outcome consistent with batch summary', async () => {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = 104;
  stdout.rows = 28;
  stdout.resume();

  const harnesses = [
    makeOutdatedHarness('codex', 'OpenAI Codex CLI', '0.177.3', '0.177.4', 'codex update'),
    makeOutdatedHarness('hermes', 'Hermes Agent', '1.0.2', '1.0.4', 'hermes update'),
  ];

  const signalTarget = new EventEmitter();
  let ctl;
  ctl = await runTui({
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
      scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
      scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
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
      runDoctorDiagnostics: () => ({ items: [], summary: { total: 0, errors: 0, warnings: 0, info: 0 } }),
      checkLatestVersions: async () => {},
      checkUtilityLatestVersions: async () => {},
      checkSelfUpdate: async () => ({ updateAvailable: false, currentVersion: '2.15.0' }),
      refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
      updateHostHarness: async (h, onLine) => {
        onLine(`Updated ${h.name}`, false);
        if (h.id === 'hermes') {
          // User hits cancel just as the final item finishes with ok: true
          ctl.state.modal?.controller?.abort();
        }
        return { ok: true, code: 0 };
      },
    },
  });

  try {
    await waitFor(() => ctl.state.harnesses.length === 2 && !ctl.state.loading);
    stdin.write('U');
    await waitFor(() => Boolean(ctl.state.confirm));
    stdin.write('y');
    await waitFor(() => Boolean(ctl.state.modal && ctl.state.modal.done && !ctl.state.modal.running));

    assert.equal(ctl.state.modal.ok, true);
    assert.equal(ctl.state.modal.cancelled, false);
    assert.equal(ctl.state.modal.batch.succeeded, 2);
    assert.equal(ctl.state.modal.batch.failed, 0);
    const logText = ctl.state.modal.lines.map((l) => stripAnsi(String(l))).join('\n');
    assert.ok(logText.includes('=== Summary: 2/2 succeeded, 0 failed ==='), logText);
  } finally {
    ctl?.exitAltScreen({ skipTty: true });
    stdin.destroy();
    stdout.destroy();
  }
});
