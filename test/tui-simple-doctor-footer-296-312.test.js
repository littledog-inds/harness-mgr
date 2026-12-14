import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { rmTemp } from './helpers/rm-temp.js';

// Isolate home/config/cache before importing app modules so tests never touch real user files.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-296-312-env-'));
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
  { createInitialTuiState, renderFrame, runTui, getVisibleTabs },
  { getActionableDoctorSummary, shouldShowSimpleDoctorAlert, canQuickJumpSimpleDoctor },
  { buildFooter },
  { DEFAULT_CONFIG, resolveEffectiveUi },
  {
    getTheme,
    setTheme,
    getIconMode,
    setIconMode,
    isColorEnabled,
    setColorEnabled,
    stripAnsi,
    sliceVisible,
    visibleLength,
  },
] = await Promise.all([
  import('../src/tui.js'),
  import('../src/tui/lists.js'),
  import('../src/tui/render-panels.js'),
  import('../src/config.js'),
  import('../src/ansi.js'),
]);

function makeHarness(id, name, overrides = {}) {
  return {
    id,
    name,
    vendor: 'TestVendor',
    category: 'CLI Agent',
    installed: true,
    inPath: true,
    installedVersion: '1.0.0',
    latestVersion: '1.0.0',
    updateStatus: 'up-to-date',
    health: 'ok',
    source: 'npm',
    activePath: `/usr/local/bin/${id}`,
    duplicates: [],
    updateAction: { cmd: 'npm', args: ['install', '-g', `${id}@latest`], label: `npm i -g ${id}@latest` },
    ...overrides,
  };
}

function makeSimpleState(overrides = {}) {
  const cfg = {
    ...DEFAULT_CONFIG,
    viewMode: 'simple',
    reducedMotion: true,
    ...overrides.config,
  };
  const sessionUiOverrides = overrides.sessionUiOverrides || {};
  const effectiveUi = resolveEffectiveUi(cfg, sessionUiOverrides);
  return createInitialTuiState({
    config: cfg,
    sessionUiOverrides,
    effectiveUi,
    appVersion: '2.5.0',
    harnesses: [
      makeHarness('claude', 'Claude Code', {
        installedVersion: '2.0.0',
        latestVersion: '2.1.0',
        updateStatus: 'outdated',
      }),
      makeHarness('codex', 'Codex CLI'),
    ],
    doctorDiagnostics: { items: [], summary: { errors: 0, warnings: 0, info: 0, total: 0 } },
    ...overrides,
  });
}

function createMockTty({ cols = 80, rows = 24 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;

  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.chunks = [];
  const origWrite = stdout.write.bind(stdout);
  stdout.write = (chunk, ...rest) => {
    stdout.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return origWrite(chunk, ...rest);
  };
  stdout.getPlain = () => stripAnsi(stdout.chunks.join(''));

  const signalTarget = new EventEmitter();
  const exitCodes = [];
  const exitFn = (code) => exitCodes.push(code);
  return { stdin, stdout, signalTarget, exitCodes, exitFn };
}

function flush(ms = 25) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendKey(stdin, seq, waitMs = 30) {
  stdin.write(seq);
  await flush(waitMs);
}

async function sendSgrMouse(stdin, btn, col, row, waitMs = 30) {
  stdin.write(`\x1b[<${btn};${col};${row}M`);
  await flush(waitMs);
}

function createMockServices(initialConfig = {}) {
  let storedConfig = {
    ...DEFAULT_CONFIG,
    viewMode: 'simple',
    reducedMotion: true,
    mouse: true,
    ...initialConfig,
  };
  return {
    configFileExists: () => true,
    loadConfig: () => ({ ...storedConfig }),
    saveConfig: (patch) => {
      storedConfig = { ...storedConfig, ...patch };
      return { ok: true, config: { ...storedConfig } };
    },
    saveConfigSafe: (patch) => {
      storedConfig = { ...storedConfig, ...patch };
      return { ok: true, config: { ...storedConfig } };
    },
    replaceConfigSafe: (nextCfg) => {
      storedConfig = { ...DEFAULT_CONFIG, ...nextCfg };
      return { ok: true, config: { ...storedConfig } };
    },
    loadWslCache: () => ({}),
    resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
    attachDiskFootprints: () => {},
    scanHostHarnessesFast: async () => ({ harnesses: [], artifacts: [] }),
    scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
    listWslDistros: async () => ({ available: false, distros: [] }),
    scanWslDistro: async () => ({ scanned: true, harnesses: [], mcps: [], skills: [], lsps: [] }),
    scanDesktopApps: async () => ({ available: false, apps: [], installed: [], appxAvailable: false }),
    scanRunningProcesses: async () => ({ totalAiRamBytes: 0, byHarness: new Map(), byDesktop: new Map(), processes: [], wslVm: { running: false, ramBytes: 0 } }),
    scanInstalledUtilitiesAsync: async () => [],
    scanEcosystem: () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] }),
    checkLatestVersions: async () => {},
    checkUtilityLatestVersions: async () => {},
    checkSelfUpdate: async () => null,
    refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
    shouldEmitTerminalOsc: () => false,
    shouldEmitOscProgress: () => false,
  };
}

test('#296: Simple View stays clean at 0 actionable findings and surfaces clickable Doctor indicator when >=1 findings exist (80x24, 120x36, NO_COLOR, --ascii)', () => {
  const prevTheme = getTheme()?.id || 'copper-slate';
  const prevIcon = getIconMode() || 'unicode';
  const prevColor = isColorEnabled();
  try {
    setTheme('copper-slate');

    // 1. 0 actionable findings (empty AND info-only) -> clean Simple View, no Doctor chip
    const cleanStates = [
      makeSimpleState({ doctorDiagnostics: { items: [], summary: { errors: 0, warnings: 0, info: 0 } } }),
      makeSimpleState({
        doctorDiagnostics: {
          items: [{ id: 'info-1', kind: 'auth', severity: 'info', title: 'ANTHROPIC_API_KEY present' }],
          summary: { errors: 0, warnings: 0, info: 1 },
        },
      }),
    ];
    for (const [cols, rows] of [[80, 24], [120, 36]]) {
      setIconMode('unicode');
      setColorEnabled(true);
      for (const st of cleanStates) {
        assert.deepEqual(getActionableDoctorSummary(st), { errors: 0, warnings: 0, actionable: 0 });
        assert.equal(shouldShowSimpleDoctorAlert(st), false);
        assert.equal(canQuickJumpSimpleDoctor(st), false);

        const hitMap = {};
        const frame = renderFrame(st, cols, rows, hitMap);
        const lines = frame.split('\n');
        assert.equal(lines.length, rows);
        for (const l of lines) assert.ok(visibleLength(l) <= cols, `Overflow at ${cols}x${rows}`);
        const row1 = stripAnsi(lines[0]);
        assert.ok(!row1.includes('doctor'), `Clean Simple View (${cols}x${rows}) must not show doctor badge: ${row1}`);
        assert.ok(!hitMap.topChips.some((ch) => ch.id === 'doctor'), 'Clean Simple View must not register doctor hitbox');
      }
    }

    // 2. Actionable findings (warnings-only and errors+warnings) at 80x24 and 120x36
    const warnState = makeSimpleState({
      doctorDiagnostics: {
        items: [{ id: 'w1', kind: 'path', severity: 'warn', title: 'Claude missing from PATH' }],
        summary: { errors: 0, warnings: 1, info: 0 },
      },
    });
    const errAndWarnState = makeSimpleState({
      doctorDiagnostics: {
        items: [
          { id: 'e1', kind: 'config-syntax', severity: 'error', title: 'Invalid settings.json' },
          { id: 'w1', kind: 'duplicate', severity: 'warn', title: 'Duplicate binary' },
          { id: 'i1', kind: 'auth', severity: 'info', title: 'Info item (not actionable)' },
        ],
        summary: { errors: 1, warnings: 1, info: 1 },
      },
    });

    assert.deepEqual(getActionableDoctorSummary(warnState), { errors: 0, warnings: 1, actionable: 1 });
    assert.deepEqual(getActionableDoctorSummary(errAndWarnState), { errors: 1, warnings: 1, actionable: 2 });

    const modes = [
      { label: 'unicode+color', icon: 'unicode', color: true, warnGlyph: '▲', errGlyph: '✗', sep: '·' },
      { label: 'unicode+NO_COLOR', icon: 'unicode', color: false, warnGlyph: '▲', errGlyph: '✗', sep: '·' },
      { label: 'ascii+color', icon: 'ascii', color: true, warnGlyph: '!', errGlyph: 'x', sep: '|' },
      { label: 'ascii+NO_COLOR', icon: 'ascii', color: false, warnGlyph: '!', errGlyph: 'x', sep: '|' },
    ];

    for (const mode of modes) {
      setIconMode(mode.icon);
      setColorEnabled(mode.color);
      for (const [cols, rows] of [[80, 24], [120, 36]]) {
        for (const [st, expectedGlyph, expectedCount] of [
          [warnState, mode.warnGlyph, 1],
          [errAndWarnState, mode.errGlyph, 2],
        ]) {
          const hitMap = {};
          const raw = renderFrame(st, cols, rows, hitMap);
          const lines = raw.split('\n');
          assert.equal(lines.length, rows, `${mode.label} ${cols}x${rows}: exact row count`);
          for (const l of lines) {
            assert.ok(visibleLength(l) <= cols, `${mode.label} ${cols}x${rows}: line overflow`);
          }
          if (!mode.color) {
            assert.doesNotMatch(
              raw,
              /\x1b\[(?:3[0-9]|4[0-9]|9[0-7]|10[0-7]|38;|48;)/,
              `${mode.label} ${cols}x${rows}: NO_COLOR must emit zero ANSI color codes`
            );
            assert.equal(lines[0], stripAnsi(lines[0]), `${mode.label} ${cols}x${rows}: Row 1 must emit zero ANSI under NO_COLOR`);
          }
          const plain = stripAnsi(raw);
          const row1 = plain.split('\n')[0];
          const expectedLabel = `${expectedGlyph} ${expectedCount} doctor [3]`;
          assert.ok(
            row1.includes(expectedLabel),
            `${mode.label} ${cols}x${rows}: Row 1 must contain "${expectedLabel}", got: ${row1}`
          );
          if (mode.icon === 'ascii') {
            assert.ok(!/[\u2500-\u257f▲✗·]/.test(row1), `${mode.label}: Row 1 must remain pure ASCII: ${row1}`);
          }
          if (!mode.color) {
            assert.ok(row1.includes(`[${expectedLabel}]`), `${mode.label}: NO_COLOR chip must use clean single brackets: ${row1}`);
          }
          const docChip = hitMap.topChips.find((ch) => ch.id === 'doctor');
          assert.ok(docChip && docChip.row === 1, `${mode.label} ${cols}x${rows}: doctor chip hitbox missing`);
          const slicedChip = sliceVisible(row1, docChip.startCol - 1, docChip.endCol);
          assert.ok(
            slicedChip.includes(`${expectedCount} doctor`),
            `${mode.label} ${cols}x${rows}: hitbox "${slicedChip}" must align with rendered doctor chip`
          );
        }
      }
    }

    // 3. Respects explicit user opt-outs (`ui.showDoctorChip: false`, `ui.tabs.doctor: false`)
    setIconMode('unicode');
    setColorEnabled(true);
    const optedOutChip = makeSimpleState({
      config: { ui: { ...DEFAULT_CONFIG.ui, showDoctorChip: false } },
      doctorDiagnostics: warnState.doctorDiagnostics,
    });
    assert.equal(shouldShowSimpleDoctorAlert(optedOutChip), false);
    assert.ok(!stripAnsi(renderFrame(optedOutChip, 80, 24, {}).split('\n')[0]).includes('doctor'));

    const optedOutTab = makeSimpleState({
      config: { ui: { ...DEFAULT_CONFIG.ui, tabs: { ...DEFAULT_CONFIG.ui.tabs, doctor: false } } },
      doctorDiagnostics: warnState.doctorDiagnostics,
    });
    assert.equal(canQuickJumpSimpleDoctor(optedOutTab), false);
    const optedOutTabRow1 = stripAnsi(renderFrame(optedOutTab, 80, 24, {}).split('\n')[0]);
    assert.ok(optedOutTabRow1.includes('▲ 1 doctor') && !optedOutTabRow1.includes('· 3') && !optedOutTabRow1.includes('[3]'));

    // 4. Fallback summary works even when doctorDiagnostics is null (needs-repair harness)
    const fallbackState = makeSimpleState({
      harnesses: [makeHarness('claude', 'Claude Code', { health: 'needs-repair' })],
      doctorDiagnostics: null,
    });
    assert.deepEqual(getActionableDoctorSummary(fallbackState), { errors: 1, warnings: 0, actionable: 1 });
    assert.equal(shouldShowSimpleDoctorAlert(fallbackState), true);

    // 5. CLI session view overrides (--simple / --full) preserve expected Simple vs Full Doctor chrome
    const cliSimpleOverride = makeSimpleState({
      config: { viewMode: 'full' },
      sessionUiOverrides: { viewMode: 'simple' },
      doctorDiagnostics: warnState.doctorDiagnostics,
    });
    assert.equal(cliSimpleOverride.effectiveUi.viewMode, 'simple');
    assert.ok(stripAnsi(renderFrame(cliSimpleOverride, 80, 24, {}).split('\n')[0]).includes('▲ 1 doctor [3]'));

    const cliFullOverride = makeSimpleState({
      config: { viewMode: 'simple' },
      sessionUiOverrides: { viewMode: 'full' },
      doctorDiagnostics: warnState.doctorDiagnostics,
    });
    assert.equal(cliFullOverride.effectiveUi.viewMode, 'full');
    const fullRow1 = stripAnsi(renderFrame(cliFullOverride, 120, 36, {}).split('\n')[0]);
    assert.ok(fullRow1.includes('1 doctor') && !fullRow1.includes('· 3') && !fullRow1.includes('[4]'));
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
    setColorEnabled(prevColor);
  }
});

test('#296: interactive Simple View one-key jump (3) and mouse click open Doctor findings cleanly and preserve V / --simple / --full toggles', async () => {
  const tty = createMockTty({ cols: 80, rows: 24 });
  const services = createMockServices({ viewMode: 'simple' });
  const doctorDiagnostics = {
    items: [
      {
        key: 'cfg:claude',
        id: 'cfg-claude',
        kind: 'config-syntax',
        severity: 'error',
        title: 'Claude Code invalid JSON',
        subtitle: 'settings.json',
        detail: 'Trailing comma on line 4',
      },
    ],
    summary: { errors: 1, warnings: 0, info: 0, total: 1 },
  };

  let ctl;
  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      skipInitialRefresh: true,
      initialState: {
        harnesses: [makeHarness('claude', 'Claude Code')],
        doctorDiagnostics,
      },
      services,
    });

    assert.equal(ctl.state.effectiveUi.viewMode, 'simple');
    assert.deepEqual(getVisibleTabs(ctl.state).map((t) => t.id), ['installed', 'discover']);

    // 1. Pressing '3' in Simple View jumps directly to Doctor without needing V,
    //    clearing stale search/category filters so the advertised finding is immediately visible
    ctl.state.filter = 'codex';
    ctl.state.tabFilter.doctor = 'path-cache';
    ctl.render();
    await sendKey(tty.stdin, '3');
    assert.equal(ctl.state.effectiveUi.viewMode, 'simple', 'Jumping to Doctor must keep Simple View active');
    assert.equal(ctl.state.tempRevealedTab, 'doctor', 'Doctor tab must be temp-revealed in Simple View');
    assert.equal(ctl.state.tab, 2, 'Active tab index must switch to Doctor');
    assert.equal(ctl.state.filter, '', 'Doctor alert jump must clear stale search filter');
    assert.equal(ctl.state.tabFilter.doctor, 'all', 'Doctor alert jump must reset Doctor category filter to all');
    assert.deepEqual(getVisibleTabs(ctl.state).map((t) => t.id), ['installed', 'discover', 'doctor']);

    // 2. Returning with '1' clears tempRevealedTab cleanly
    await sendKey(tty.stdin, '1');
    assert.equal(ctl.state.tab, 0);
    assert.equal(ctl.state.tempRevealedTab, null);
    assert.deepEqual(getVisibleTabs(ctl.state).map((t) => t.id), ['installed', 'discover']);

    // 3. Clicking the top-bar Doctor chip in Simple View jumps directly to Doctor and clears stale filters
    ctl.state.filter = 'codex';
    ctl.state.tabFilter.doctor = 'path-cache';
    const hitMap = {};
    renderFrame(ctl.state, 80, 24, hitMap);
    const docChip = hitMap.topChips.find((ch) => ch.id === 'doctor');
    assert.ok(docChip, 'Simple View must expose clickable doctor topChip');
    await sendSgrMouse(tty.stdin, 0, docChip.startCol + 1, docChip.row);
    assert.equal(ctl.state.tempRevealedTab, 'doctor');
    assert.equal(ctl.state.tab, 2);
    assert.equal(ctl.state.filter, '', 'Clicking Doctor chip must clear stale search filter');
    assert.equal(ctl.state.tabFilter.doctor, 'all', 'Clicking Doctor chip must reset Doctor category filter to all');

    // 4. Navigating with Left arrow from Doctor returns cleanly and clears tempRevealedTab
    await sendKey(tty.stdin, '\x1b[D');
    assert.equal(ctl.state.tab, 1, 'Left from temp Doctor returns to Discover');
    assert.equal(ctl.state.tempRevealedTab, null);

    // 5. V toggle still switches cleanly to Full View and back to Simple View
    await sendKey(tty.stdin, '3');
    assert.equal(ctl.state.tab, 2);
    await sendKey(tty.stdin, 'V');
    assert.equal(ctl.state.effectiveUi.viewMode, 'full');
    assert.equal(ctl.state.tempRevealedTab, null, 'Full View promotes Doctor to permanent tab');
    assert.equal(ctl.state.tab, 2, 'Full View keeps user on Doctor tab');

    // In Full View, clicking the regular Doctor chip preserves existing Doctor category filter & global filter
    ctl.state.tabFilter.doctor = 'config';
    ctl.state.filter = 'claude';
    await sendKey(tty.stdin, '1');
    const fullHitMap = {};
    renderFrame(ctl.state, 80, 24, fullHitMap);
    const fullDocChip = fullHitMap.topChips.find((ch) => ch.id === 'doctor');
    assert.ok(fullDocChip && !fullDocChip.resetFilter, 'Full View regular Doctor chip must not set resetFilter');
    await sendSgrMouse(tty.stdin, 0, fullDocChip.startCol + 1, fullDocChip.row);
    assert.equal(ctl.state.tab, 2);
    assert.equal(ctl.state.tabFilter.doctor, 'config', 'Full View Doctor chip must preserve Doctor category filter');
    assert.equal(ctl.state.filter, 'claude', 'Full View Doctor chip must preserve global search filter');
    ctl.state.filter = '';
    ctl.state.tabFilter.doctor = 'all';

    await sendKey(tty.stdin, 'V');
    assert.equal(ctl.state.effectiveUi.viewMode, 'simple');
    assert.equal(ctl.state.tab, 0, 'Returning to Simple View resets cleanly to Installed');

    // 6. With 0 actionable findings, pressing '3' stays on Installed (no-op)
    ctl.state.doctorDiagnostics = { items: [], summary: { errors: 0, warnings: 0, info: 0, total: 0 } };
    ctl.render();
    await sendKey(tty.stdin, '3');
    assert.equal(ctl.state.tab, 0, 'With 0 actionable findings, pressing 3 must remain on Installed');
    assert.equal(ctl.state.tempRevealedTab, null);

    await sendKey(tty.stdin, 'q');
    assert.deepEqual(tty.exitCodes, [0]);
  } finally {
    ctl?.exitAltScreen?.();
  }
});

test('#312: Installed tab footer shows U update all (N) right after u update when outdated harnesses exist, excludes pinned/ignored, and fits 80x24 cleanly', () => {
  const prevTheme = getTheme()?.id || 'copper-slate';
  const prevIcon = getIconMode() || 'unicode';
  const prevColor = isColorEnabled();
  try {
    setTheme('copper-slate');
    setIconMode('unicode');

    // 1. 0 outdated harnesses -> omit U update all
    const upToDateState = makeSimpleState({
      harnesses: [
        makeHarness('claude', 'Claude Code', { updateStatus: 'up-to-date' }),
        makeHarness('codex', 'Codex CLI', { updateStatus: 'up-to-date' }),
      ],
    });
    for (const width of [80, 120]) {
      const footer = stripAnsi(buildFooter(upToDateState, width));
      assert.ok(visibleLength(footer) <= width, `Footer overflow at width ${width}: ${footer}`);
      assert.ok(footer.includes('update'), `Footer must keep u update hint at width ${width}`);
      assert.ok(!footer.includes('update all'), `Footer must omit U update all when 0 outdated (${width}): ${footer}`);
    }

    // 2. 1 outdated harness -> U update all (1) right after u update
    const oneOutdatedState = makeSimpleState({
      harnesses: [
        makeHarness('claude', 'Claude Code', { installedVersion: '1.0.0', latestVersion: '1.1.0', updateStatus: 'outdated' }),
        makeHarness('codex', 'Codex CLI', { updateStatus: 'up-to-date' }),
      ],
    });
    for (const color of [true, false]) {
      setColorEnabled(color);
      for (const width of [80, 120]) {
        const raw = buildFooter(oneOutdatedState, width);
        const plain = stripAnsi(raw);
        if (!color) assert.equal(raw, plain, 'NO_COLOR footer must emit zero ANSI escapes');
        assert.ok(visibleLength(raw) <= width, `Footer overflow (color=${color}, w=${width}): ${plain}`);
        // #754: one primary verb per footer; with outdated rows it is U update all (N).
        assert.match(plain, /U\s*\]?\s+update all \(1\)/, `Expected U update all (1) (${width}): ${plain}`);
        assert.ok(!plain.endsWith('[…') && !plain.endsWith('…'), `Footer at ${width} must not awkwardly truncate mid-hint: ${plain}`);
      }
    }

    // 3. 3 outdated harnesses + pinned + ignored + non-updatable -> count is strictly 3
    setColorEnabled(true);
    const mixedState = makeSimpleState({
      harnesses: [
        makeHarness('claude', 'Claude Code', { updateStatus: 'outdated', latestVersion: '2.0.0' }),
        makeHarness('codex', 'Codex CLI', { updateStatus: 'outdated', latestVersion: '2.0.0' }),
        makeHarness('opencode', 'OpenCode', { updateStatus: 'outdated', latestVersion: '2.0.0' }),
        makeHarness('gemini', 'Gemini CLI', { updateStatus: 'outdated', latestVersion: '2.0.0', pinnedVersion: '1.0.0' }),
        makeHarness('aider', 'Aider', { updateStatus: 'outdated', latestVersion: '2.0.0', ignored: true }),
        makeHarness('manual-tool', 'Manual Tool', { updateStatus: 'outdated', latestVersion: '2.0.0', updateAction: null }),
      ],
    });
    for (const width of [80, 120]) {
      const plain = stripAnsi(buildFooter(mixedState, width));
      assert.ok(visibleLength(plain) <= width);
      assert.ok(plain.includes('update all (3/5)'), `Expected auto=3 of 5 outdated, excluding pinned/ignored/manual (${width}): ${plain}`);
    }

    // 4. Scoped search filter narrows U update all (N) to visible matches
    const filteredState = { ...mixedState, filter: 'codex' };
    assert.ok(stripAnsi(buildFooter(filteredState, 120)).includes('update all (1)'));

    // 5. Batch-selected mode and WSL filter pill omit U update all
    const batchState = { ...mixedState, batchSelected: new Set(['cli:claude']) };
    const batchFooter = stripAnsi(buildFooter(batchState, 120));
    assert.ok(batchFooter.includes('update selected (1)'));
    assert.ok(!batchFooter.includes('update all'));

    const wslState = { ...mixedState, tabFilter: { ...mixedState.tabFilter, installed: 'wsl' } };
    assert.ok(!stripAnsi(buildFooter(wslState, 120)).includes('update all'));

    // 6. Selected desktop app row at 80 cols: the one primary verb is l launch (#754)
    const appSelectedState = makeSimpleState({
      harnesses: [
        makeHarness('claude', 'Claude Code', { updateStatus: 'outdated', latestVersion: '2.0.0' }),
      ],
      detectDesktopApps: true,
      desktopInfo: {
        available: true,
        appxAvailable: false,
        apps: [],
        installed: [
          {
            id: 'cursor-app',
            name: 'Cursor',
            installed: true,
            version: '0.45.0',
            source: 'installer',
            installPath: '/opt/cursor',
            runtime: { running: false, pidCount: 0, ramBytes: 0 },
          },
        ],
      },
      selected: [1, 0, 0, 0], // index 1 = Cursor desktop app
    });
    const appFooter80 = stripAnsi(buildFooter(appSelectedState, 80));
    assert.ok(visibleLength(appFooter80) <= 80);
    assert.match(appFooter80, /l\]?\s+launch/, `App-selected 80-col footer must show l launch: ${appFooter80}`);
    assert.ok(!appFooter80.includes('update all'), `#754: one primary verb only: ${appFooter80}`);

    // 7. Status message at tight 80-col width never corrupts the last fitted key hint
    const tightStatusState = { ...oneOutdatedState, statusMessage: 'Refreshed versions' };
    const tightFooter = stripAnsi(buildFooter(tightStatusState, 80));
    assert.ok(visibleLength(tightFooter) <= 80);
    assert.ok(tightFooter.includes('update all (1)'), `Status message must not truncate U update all (1): ${tightFooter}`);
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
    setColorEnabled(prevColor);
  }
});
