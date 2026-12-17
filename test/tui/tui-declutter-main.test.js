import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate home/config/cache before importing app modules so tests never touch real user files.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-754-env-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });
const ENV_KEYS = ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'HM_CONFIG_DIR'];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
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
  { createInitialTuiState, renderFrame },
  { buildFooter, getFooterPrimaryVerb, compactFooterLabel, FOOTER_ITEM_BUDGET },
  { isQuietTopChrome, TOP_CHIP_DROP_ORDER },
  { buildCommandPaletteItems },
  { buildShortcutPaletteItems, resolvePaletteTabId },
  { buildHelpOverlay },
  { DEFAULT_CONFIG, resolveEffectiveUi },
  { setIconMode, getIconMode, setColorEnabled, isColorEnabled, stripAnsi, visibleLength },
] = await Promise.all([
  import('../../src/tui.js'),
  import('../../src/tui/render-panels.js'),
  import('../../src/tui/render-chips.js'),
  import('../../src/tui/palette.js'),
  import('../../src/tui/palette-shortcuts.js'),
  import('../../src/tui/render.js'),
  import('../../src/config.js'),
  import('../../src/ansi.js'),
]);

const MODES = [
  { label: 'color', color: true, icon: 'unicode' },
  { label: 'NO_COLOR', color: false, icon: 'unicode' },
  { label: 'ascii', color: false, icon: 'ascii' },
];
const SIZES = [
  [60, 20],
  [80, 24],
  [120, 36],
];

function withMode(mode, fn) {
  const prevIcon = getIconMode();
  const prevColor = isColorEnabled();
  try {
    setIconMode(mode.icon);
    setColorEnabled(mode.color);
    fn();
  } finally {
    setIconMode(prevIcon);
    setColorEnabled(prevColor);
  }
}

function forEachMode(fn) {
  for (const mode of MODES) withMode(mode, () => fn(mode));
}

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

function makeState({ viewMode = 'simple', ui = {}, ...overrides } = {}) {
  const config = { ...DEFAULT_CONFIG, viewMode, reducedMotion: true, ui: { ...DEFAULT_CONFIG.ui, ...ui } };
  return createInitialTuiState({
    config,
    sessionUiOverrides: {},
    effectiveUi: resolveEffectiveUi(config, {}),
    appVersion: '2.5.0',
    harnesses: [makeHarness('claude', 'Claude Code'), makeHarness('codex', 'Codex CLI')],
    doctorDiagnostics: { items: [], summary: { errors: 0, warnings: 0, info: 0, total: 0 } },
    ...overrides,
  });
}

const OUTDATED = [
  makeHarness('claude', 'Claude Code', { latestVersion: '2.0.0', updateStatus: 'outdated' }),
  makeHarness('codex', 'Codex CLI'),
];

/** NO_COLOR keycaps render as `[k]`; each footer item has exactly one keycap. */
function countFooterItems(state, width) {
  let n = 0;
  withMode({ color: false, icon: getIconMode() }, () => {
    n = (stripAnsi(buildFooter(state, width)).match(/\[[^\]]+\] /g) || []).length;
  });
  return n;
}

const footerCases = () => ({
  'installed idle': makeState(),
  'installed outdated': makeState({ harnesses: OUTDATED }),
  'installed needs-repair': makeState({ harnesses: [makeHarness('claude', 'Claude Code', { health: 'needs-repair' })] }),
  'installed batch': makeState({ harnesses: OUTDATED, batchSelected: new Set(['cli:claude']) }),
  'installed WSL filter': makeState({ tabFilter: { installed: 'wsl', discover: 'all', doctor: 'all', ecosystem: 'all' } }),
  'installed unfiled errors': makeState({ harnesses: OUTDATED, errorInboxUnfiled: 2 }),
  'discover': makeState({ tab: 1 }),
  'doctor (full)': makeState({ viewMode: 'full', tab: 2 }),
  'ecosystem (full)': makeState({ viewMode: 'full', tab: 3 }),
});

test('#754: main footer keeps a strict <= 5-item budget on every tab, size, and render mode', () => {
  assert.equal(FOOTER_ITEM_BUDGET, 5);
  forEachMode((mode) => {
    for (const [name, state] of Object.entries(footerCases())) {
      for (const [w] of SIZES) {
        const plain = stripAnsi(buildFooter(state, w));
        const where = `${mode.label} ${name} @${w}`;
        assert.ok(visibleLength(plain) <= w, `${where}: footer overflows: ${plain}`);
        assert.ok(countFooterItems(state, w) <= FOOTER_ITEM_BUDGET, `${where}: more than 5 items: ${plain}`);
        // Duplicated / pinned chrome is gone from the footer.
        for (const gone of ['prefs', 'simple', 'tabs', 'details', 'refresh', 'theme']) {
          assert.ok(!plain.includes(gone), `${where}: footer must not show "${gone}": ${plain}`);
        }
        assert.ok(/Enter\]?\s+(actions|menu)/.test(plain), `${where}: Enter actions leads the footer: ${plain}`);
      }
      // At 110 cols every standard item fits with full labels and room for context.
      const wide = stripAnsi(buildFooter(state, 110));
      assert.ok(wide.includes('commands') && wide.includes('quit'), `${mode.label} ${name}: ${wide}`);
      // At 60 cols commands can yield to context. Quit stays visible.
      const narrow = stripAnsi(buildFooter(state, 60));
      assert.ok(narrow.includes('quit') && /(?:cmds|commands|[·|])/.test(narrow), `${mode.label} ${name} @60: ${narrow}`);
    }
  });
});

test('#754: footer shows exactly one context-sensitive primary verb', () => {
  const verb = (state) => {
    const tabId = ['installed', 'discover', 'doctor', 'ecosystem'][state.tab] || 'installed';
    return getFooterPrimaryVerb(state, tabId, state.batchSelected?.size || 0);
  };
  assert.equal(verb(makeState()), null, 'up-to-date harness omits misleading u update (#931)');
  assert.deepEqual(
    verb(makeState({ harnesses: [makeHarness('claude', 'Claude Code', { latestVersion: null, updateStatus: 'unknown' })] })),
    ['u', 'update']
  );
  assert.deepEqual(verb(makeState({ harnesses: OUTDATED })), ['U', 'update all (1)']);
  assert.deepEqual(
    verb(makeState({ harnesses: [makeHarness('claude', 'Claude Code', { health: 'needs-repair' }), ...OUTDATED.slice(0, 1)] })),
    ['u', 'repair']
  );
  assert.deepEqual(verb(makeState({ harnesses: OUTDATED, batchSelected: new Set(['cli:claude']) })), [
    'u',
    'update selected (1)',
  ]);
  assert.deepEqual(verb(makeState({ tab: 1 })), ['i', 'install']);
  assert.deepEqual(verb(makeState({ harnesses: [] })), null, 'empty Installed list has no verb');
  const wsl = makeState({ tabFilter: { installed: 'wsl', discover: 'all', doctor: 'all', ecosystem: 'all' } });
  assert.deepEqual(getFooterPrimaryVerb(wsl, 'installed', 0), ['w', 'scan']);
  assert.equal(getFooterPrimaryVerb(makeState({ viewMode: 'full' }), 'doctor', 0), null, 'no finding, no verb');

  const batchFooter = stripAnsi(buildFooter(makeState({ harnesses: OUTDATED, batchSelected: new Set(['cli:claude']) }), 120));
  assert.ok(batchFooter.includes('Esc') && batchFooter.includes('clear'), `batch mode keeps Esc clear: ${batchFooter}`);
  assert.ok(!batchFooter.includes('update all'), batchFooter);

  const errFooter = stripAnsi(buildFooter(makeState({ harnesses: OUTDATED, errorInboxUnfiled: 1 }), 120));
  assert.ok(errFooter.includes('1 new error'), `unfiled error badge stays (#675): ${errFooter}`);
  assert.ok(!errFooter.includes('filter'), `the error badge takes the / filter slot: ${errFooter}`);
});

test('#754: compact footer labels shorten only known labels', () => {
  assert.equal(compactFooterLabel('actions'), 'menu');
  assert.equal(compactFooterLabel('commands'), 'cmds');
  assert.equal(compactFooterLabel('update all (3/5)'), 'all (3/5)');
  assert.equal(compactFooterLabel('install selected (2)'), 'sel (2)');
  assert.equal(compactFooterLabel('12 new errors'), '12 err');
  assert.equal(compactFooterLabel('quit'), 'quit');
  assert.equal(compactFooterLabel('filter'), 'filter');
});

test('#754: Row 1 is quiet in default Simple View: alerts only, plus one subtle healthy mark', () => {
  forEachMode((mode) => {
    for (const [w, h] of SIZES) {
      const where = `${mode.label} ${w}x${h}`;
      const hit = {};
      const row1 = stripAnsi(renderFrame(makeState({ wslInfo: { available: true, distros: [] } }), w, h, hit).split('\n')[0]);
      assert.ok(visibleLength(row1) <= w, `${where}: ${row1}`);
      for (const passive of ['up to date', 'WSL', ' CLI', ' app']) {
        assert.ok(!row1.includes(passive), `${where}: quiet Row 1 must hide "${passive}": ${row1}`);
      }
      assert.ok(row1.includes('healthy'), `${where}: one healthy mark: ${row1}`);
      assert.ok(row1.includes(mode.icon === 'ascii' ? '+ healthy' : '✓ healthy'), `${where}: ${row1}`);
      assert.deepEqual(hit.topChips.map((c) => c.id), ['healthy'], `${where}: only the healthy hitbox`);

      const outHit = {};
      const outRow = stripAnsi(renderFrame(makeState({ harnesses: OUTDATED }), w, h, outHit).split('\n')[0]);
      assert.ok(outRow.includes('1 update') && !outRow.includes('healthy'), `${where}: ${outRow}`);
      assert.deepEqual(outHit.topChips.map((c) => c.id), ['updates']);
    }
  });
});

test('#754: actionable doctor and REMOTE chips stay; healthy hides while loading or on a failed scan', () => {
  const doctorState = makeState({
    doctorDiagnostics: {
      items: [{ id: 'd1', severity: 'error', title: 'Broken config', kind: 'config' }],
      summary: { errors: 1, warnings: 0, info: 0, total: 1 },
    },
  });
  const docHit = {};
  const docRow = stripAnsi(renderFrame(doctorState, 120, 36, docHit).split('\n')[0]);
  assert.ok(docRow.includes('1 to fix') && !docRow.includes('healthy'), `doctor alert replaces healthy: ${docRow}`);
  assert.deepEqual(docHit.topChips.map((c) => c.id), ['doctor']);

  const remoteHit = {};
  const remote = makeState({ remoteControl: { enabled: true, isLan: true, readonly: true } });
  const remoteRow = stripAnsi(renderFrame(remote, 80, 24, remoteHit).split('\n')[0]);
  assert.ok(remoteRow.includes('REMOTE LAN RO') && remoteRow.includes('healthy'), remoteRow);
  assert.deepEqual(remoteHit.topChips.map((c) => c.id), ['healthy', 'remote']);

  for (const flag of [{ loading: true }, { inventoryStale: true }]) {
    const row = stripAnsi(renderFrame(makeState(flag), 120, 36, {}).split('\n')[0]);
    assert.ok(!row.includes('healthy'), `${JSON.stringify(flag)}: no healthy claim: ${row}`);
  }
});

test('#754: Full View and Preferences chip opt-ins keep full telemetry', () => {
  assert.equal(isQuietTopChrome({ viewMode: 'simple' }), true);
  assert.equal(isQuietTopChrome({ viewMode: 'full' }), false);
  for (const opt of ['showDoctorChip', 'showWslChip', 'showRamChip']) {
    assert.equal(isQuietTopChrome({ viewMode: 'simple', [opt]: true }), false, opt);
  }
  forEachMode((mode) => {
    const full = stripAnsi(renderFrame(makeState({ viewMode: 'full' }), 120, 36, {}).split('\n')[0]);
    assert.ok(full.includes('2 CLI') && full.includes('up to date'), `${mode.label} full: ${full}`);
    assert.ok(!full.includes('healthy'), `${mode.label} full: ${full}`);
    const optIn = stripAnsi(renderFrame(makeState({ ui: { showDoctorChip: true } }), 120, 36, {}).split('\n')[0]);
    assert.ok(optIn.includes('2 CLI') && optIn.includes('up to date'), `${mode.label} opt-in: ${optIn}`);
  });
  assert.equal(TOP_CHIP_DROP_ORDER.includes('remote'), false, 'REMOTE is never dropped (#511)');
});

test('#754: Row 2 drops the t theme hint; P prefs stays; the theme pill is a Row 1 Full View chip', () => {
  forEachMode((mode) => {
    for (const viewMode of ['simple', 'full']) {
      for (const [w, h] of SIZES) {
        const where = `${mode.label} ${viewMode} ${w}x${h}`;
        const hit = {};
        const lines = renderFrame(makeState({ viewMode }), w, h, hit).split('\n');
        const row2 = stripAnsi(lines[1]);
        assert.ok(!/(\[t\]|\bt\b)\s+\w/.test(row2), `${where}: no t theme hint in Row 2: ${row2}`);
        assert.equal(Object.hasOwn(hit, 'themeBtn'), false, `${where}: no Row 2 theme hitbox`);
        assert.equal(/(\[P\]|\bP\b)\s+prefs/.test(row2), w >= 78, `${where}: P prefs gated at 78: ${row2}`);
        assert.ok(row2.includes('help'), `${where}: ? help stays: ${row2}`);
        const footer = stripAnsi(lines[h - 1]);
        assert.ok(!footer.includes('prefs'), `${where}: no P prefs in footer: ${footer}`);
        const themeChip = hit.topChips.find((c) => c.id === 'theme');
        assert.equal(Boolean(themeChip), viewMode === 'full' && w >= 104, `${where}: theme pill gating`);
        for (const chip of hit.topChips) {
          assert.equal(chip.row, 1);
          assert.ok(chip.startCol >= 1 && chip.endCol <= w && chip.startCol <= chip.endCol, `${where}: ${JSON.stringify(chip)}`);
        }
      }
    }
  });
});

test('#754: help lists every direct hotkey the footer no longer shows', () => {
  withMode(MODES[1], () => {
    const help = stripAnsi(buildHelpOverlay(120, makeState(), 80).join('\n'));
    for (const key of ['r', 'B', 'c', 'g', 's', 'V', 'X', 'P', 't', 'Space', '/', ':', 'Enter', 'q', 'u', 'U', 'i', 'f']) {
      assert.ok(help.includes(`[${key}]`), `Help must document [${key}]`);
    }
  });
});

test('#754: Command Palette lists the hotkeys with their key, per active tab', () => {
  const hintsFor = (state) => new Set(buildCommandPaletteItems(state, {}).map((i) => i.hint));
  const common = ['/', 'g', 's', 'Doctor B', 'Doctor c', 'V', 'P', 't', 'Space', 'r', '?'];
  const installed = hintsFor(makeState());
  for (const k of [...common, 'u', 'U', 'X']) assert.ok(installed.has(k), `Installed palette hint ${k}`);
  assert.ok(!installed.has('i') && !installed.has('f'));
  const discover = hintsFor(makeState({ tab: 1 }));
  for (const k of [...common, 'i', 'X']) assert.ok(discover.has(k), `Discover palette hint ${k}`);
  assert.ok(
    buildCommandPaletteItems(makeState({ tab: 1 }), {}).some((i) => i.id === 'key:discover:c'),
    'Discover palette lists c (sub-category)'
  );
  const doctor = hintsFor(makeState({ viewMode: 'full', tab: 2 }));
  assert.ok(doctor.has('f') && doctor.has('B') && doctor.has('c') && !doctor.has('u'));

  const ids = buildCommandPaletteItems(makeState(), {}).map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length, 'palette ids stay unique');

  const pressed = [];
  const items = buildShortcutPaletteItems(makeState(), { pressKey: (k) => pressed.push(k) }, ['installed', 'discover']);
  for (const item of items.filter((i) => i.id.startsWith('key:'))) item.run();
  assert.deepEqual(pressed, ['/', 'g', 's', 'u', 'U', 'X']);
  // Missing action handlers never throw.
  for (const item of items) assert.doesNotThrow(() => item.run());
});

test('#754: palette tab resolution matches the visible tab strip, including a revealed tab', () => {
  assert.equal(resolvePaletteTabId({ tab: 0 }, ['installed', 'discover']), 'installed');
  assert.equal(resolvePaletteTabId({ tab: 1 }, ['installed', 'discover']), 'discover');
  assert.equal(resolvePaletteTabId({ tab: 2, tempRevealedTab: 'doctor' }, ['installed', 'discover']), 'doctor');
  assert.equal(resolvePaletteTabId({ tab: 9 }, ['installed', 'discover']), 'discover', 'clamps high');
  assert.equal(resolvePaletteTabId({ tab: -3 }, ['installed']), 'installed', 'clamps low');
  assert.equal(resolvePaletteTabId({ tab: 'ecosystem' }, []), 'ecosystem');
  assert.equal(resolvePaletteTabId({}, undefined), 'installed');
});
