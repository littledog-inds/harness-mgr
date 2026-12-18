import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate config/cache before importing TUI modules so tests never touch user files.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-931-env-'));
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
  { createInitialTuiState },
  { buildInspectorPanel, buildFooter, getFooterPrimaryVerb },
  { createActionMenuController },
  { getActionMenuEntries },
  { handleInstalledTabKeypress },
  {
    FORCE_UPDATE_LABEL,
    canOfferPrimaryUpdate,
    formatAlreadyUpToDateNotice,
    isItemAlreadyUpToDate,
  },
  { stripAnsi },
] = await Promise.all([
  import('../../src/tui/state.js'),
  import('../../src/tui/render-panels.js'),
  import('../../src/tui/action-menu.js'),
  import('../../src/tui/action-menu-model.js'),
  import('../../src/tui/keypress/installed-tab.js'),
  import('../../src/tui/update-gating.js'),
  import('../../src/ansi.js'),
]);

function makeCliHarness(overrides = {}) {
  return {
    id: 'herdr',
    name: 'Herdr TUI',
    vendor: 'Herdr',
    category: 'Agent TUI',
    itemKind: 'tui',
    installed: true,
    inPath: true,
    installedVersion: '0.9.5',
    latestVersion: '0.9.5',
    updateStatus: 'up-to-date',
    health: 'ok',
    source: 'cargo',
    activePath: '/usr/local/bin/herdr',
    duplicates: [],
    updateAction: { cmd: 'herdr', args: ['update'], label: 'herdr update' },
    repairAction: { cmd: 'herdr', args: ['update', '--force'], label: 'herdr update --force' },
    ...overrides,
  };
}

function makeUtility(overrides = {}) {
  return {
    id: 'util-rg',
    name: 'ripgrep',
    itemKind: 'utility',
    kind: 'utility',
    installed: true,
    inPath: true,
    version: '14.1.0',
    installedVersion: '14.1.0',
    latestVersion: '14.1.0',
    updateStatus: 'up-to-date',
    health: 'ok',
    source: 'brew',
    activePath: '/opt/homebrew/bin/rg',
    homepage: 'https://github.com/BurntSushi/ripgrep',
    updateAction: { cmd: 'brew', args: ['upgrade', 'ripgrep'], label: 'brew upgrade ripgrep' },
    repairAction: { cmd: 'brew', args: ['reinstall', 'ripgrep'], label: 'brew reinstall ripgrep' },
    ...overrides,
  };
}

function makeWslState({ harnessOverrides = {}, hostHarnesses = [] } = {}) {
  const distro = { name: 'Ubuntu', version: 2, state: 'Running', isDefault: true };
  const harness = {
    id: 'herdr',
    name: 'Herdr TUI',
    installedVersion: '0.9.5',
    activePath: '/home/dev/.cargo/bin/herdr',
    updateLabel: 'herdr update',
    updateNote: null,
    ...harnessOverrides,
  };
  const state = createInitialTuiState({
    tab: 0,
    harnesses: hostHarnesses,
    tabFilter: { installed: 'wsl', discover: 'all', doctor: 'all', ecosystem: 'all' },
    wslInfo: { available: true, distros: [distro] },
    wslScans: { Ubuntu: { scanned: true, harnesses: [harness], lsps: [], cached: false } },
  });
  // Row 0 = distro header, row 1 = wsl-harness.
  state.selected[0] = 1;
  return { state, wslItem: { kind: 'wsl-harness', distro, harness } };
}

function makeMenuController(state, { selectionIdx = 0, calls = null } = {}) {
  const log = calls || { updateHost: 0, updateWsl: 0, repairHost: 0, modal: [], notices: [] };
  const ctrl = createActionMenuController({
    state,
    services: {
      loadConfig: () => state.config,
      openExternalTarget: () => {},
      updateHostHarness: async (item) => {
        log.updateHost += 1;
        return { ok: true, item };
      },
      installDiscoverHarness: async () => ({ ok: true }),
      updateWslHarness: async (h) => {
        log.updateWsl += 1;
        return { ok: true, harness: h };
      },
      repairHostHarness: async (item) => {
        log.repairHost += 1;
        return { ok: true, item };
      },
      runNativeDoctor: async () => ({ ok: true }),
      removeInstallAction: async () => ({ ok: true }),
      cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
      launchDesktopApp: () => ({ ok: true }),
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
    },
    core: {
      setNotice: (lvl, msg) => log.notices.push([lvl, msg]),
      copyTextToClipboard: () => {},
      persistConfig: () => ({ ok: true }),
      getActiveSelectionIdx: () => selectionIdx,
      render: () => {},
      refreshAll: async () => {},
      runInModal: async (title, fn, opts) => {
        log.modal.push({ title, opts });
        return fn(() => {}, new AbortController().signal);
      },
    },
    actions: {
      openBackupsModal: () => {},
      openBugReportModal: () => {},
    },
  });
  return { ctrl, log };
}

function makeKeypressContext(state, activeItem) {
  const calls = { updateHost: 0, updateWsl: 0, repairHost: 0, modal: [], notices: [], renders: 0 };
  const ctx = {
    state,
    services: {
      updateHostHarness: async (item) => {
        calls.updateHost += 1;
        return { ok: true, item };
      },
      updateWslHarness: async (h) => {
        calls.updateWsl += 1;
        return { ok: true, harness: h };
      },
      repairHostHarness: async (item) => {
        calls.repairHost += 1;
        return { ok: true, item };
      },
      openExternalTarget: () => {},
      runNativeDoctor: async () => ({ ok: true }),
      launchDesktopApp: () => ({ ok: true }),
    },
    core: {
      setNotice: (lvl, msg) => calls.notices.push([lvl, msg]),
      getActiveItem: () => activeItem,
      render: () => {
        calls.renders += 1;
      },
      runInModal: async (title, fn, opts) => {
        calls.modal.push({ title, opts });
        return fn(() => {}, new AbortController().signal);
      },
    },
    actions: {
      confirmBatchUpdateInstalled: () => {},
    },
  };
  return { ctx, calls };
}

function splitMenuViews(menu) {
  const primary = getActionMenuEntries({ ...menu, view: 'primary' }).map((e) => e.label);
  const more = getActionMenuEntries({ ...menu, view: 'more' }).map((e) => e.label);
  return { primary, more };
}

test('#931: update-gating helpers classify ok/ahead vs outdated vs needs-repair vs unknown accurately', () => {
  const currentCli = makeCliHarness();
  assert.equal(isItemAlreadyUpToDate(currentCli), true);
  assert.equal(canOfferPrimaryUpdate(currentCli), false);
  assert.equal(formatAlreadyUpToDateNotice(currentCli), 'Herdr TUI is already up to date (0.9.5)');

  // Equal versions even without explicit updateStatus, or updateStatus: 'ok', or ahead.
  assert.equal(
    isItemAlreadyUpToDate(makeCliHarness({ updateStatus: 'ok', latestVersion: null })),
    true
  );
  assert.equal(
    isItemAlreadyUpToDate(makeCliHarness({ updateStatus: undefined, installedVersion: '1.2.0', latestVersion: '1.2.0' })),
    true
  );
  // Generic health `status: 'ok'` without a checked latestVersion must NOT suppress updates.
  assert.equal(
    isItemAlreadyUpToDate({ id: 'app-x', itemKind: 'app', status: 'ok', version: '1.0.0', latestVersion: null }),
    false
  );
  assert.equal(
    isItemAlreadyUpToDate(makeCliHarness({ updateStatus: 'ahead', installedVersion: '1.3.0', latestVersion: '1.2.0' })),
    true
  );

  // Outdated, unknown, and needs-repair (even when versions match) are NOT treated as already up to date.
  const outdated = makeCliHarness({ installedVersion: '0.9.4', latestVersion: '0.9.5', updateStatus: 'outdated' });
  assert.equal(isItemAlreadyUpToDate(outdated), false);
  assert.equal(canOfferPrimaryUpdate(outdated), true);

  const unknown = makeCliHarness({ latestVersion: null, updateStatus: 'unknown' });
  assert.equal(isItemAlreadyUpToDate(unknown), false);
  assert.equal(canOfferPrimaryUpdate(unknown), true);

  const repair = makeCliHarness({ health: 'needs-repair', updateStatus: 'up-to-date' });
  assert.equal(isItemAlreadyUpToDate(repair), false);
  assert.equal(canOfferPrimaryUpdate(repair), false);

  // Missing version omits empty parens in notice.
  assert.equal(
    formatAlreadyUpToDateNotice({ name: 'Custom CLI', installedVersion: null, version: null }),
    'Custom CLI is already up to date'
  );
});

test('#931: Installed CLI/TUI — ok hides u update everywhere, outdated & unknown keep it, needs-repair shows repair', async () => {
  // 1. Up-to-date (ok) CLI/TUI item (cross-platform Windows path included).
  const okItem = makeCliHarness({ activePath: 'C:\\Users\\dev\\.cargo\\bin\\herdr.exe' });
  const okState = createInitialTuiState({ tab: 0, harnesses: [okItem] });
  const okInsp = stripAnsi(buildInspectorPanel(okState, 72, 24, { itemOverride: okItem }).join('\n'));
  assert.doesNotMatch(okInsp, /\bu\]?\s+update\b/, `Up-to-date Inspector must not show u update:\n${okInsp}`);
  assert.equal(getFooterPrimaryVerb(okState, 'installed', 0), null);
  const okFooter = stripAnsi(buildFooter(okState, 120));
  assert.doesNotMatch(okFooter, /\bu\]?\s+update\b/, `Up-to-date footer must not show u update: ${okFooter}`);

  const { ctrl: okMenuCtrl, log: okMenuLog } = makeMenuController(okState);
  okMenuCtrl.openActionMenu();
  const okViews = splitMenuViews(okState.actionMenu);
  assert.ok(!okViews.primary.includes('Update harness'), `Primary menu must omit Update harness: ${okViews.primary}`);
  assert.ok(!okViews.primary.includes(FORCE_UPDATE_LABEL), `Primary menu must not promote Force update: ${okViews.primary}`);
  assert.ok(okViews.more.includes(FORCE_UPDATE_LABEL), `More options must offer Force update: ${okViews.more}`);
  // Explicitly triggering Force update from More options runs the update command.
  const forceEntry = okState.actionMenu.actions.find((a) => a.label === FORCE_UPDATE_LABEL);
  await forceEntry.run();
  assert.equal(okMenuLog.updateHost, 1);

  const okKp = makeKeypressContext(okState, okItem);
  await handleInstalledTabKeypress(okKp.ctx, 'u', {});
  assert.equal(okKp.calls.modal.length, 0, 'u on up-to-date CLI must not open update modal');
  assert.equal(okKp.calls.updateHost, 0, 'u on up-to-date CLI must not invoke updateHostHarness');
  assert.deepEqual(okKp.calls.notices, [['info', 'Herdr TUI is already up to date (0.9.5)']]);
  assert.equal(okState.statusMessage, 'Herdr TUI is already up to date (0.9.5)');

  // 2. Outdated CLI/TUI item keeps u update everywhere.
  const outItem = makeCliHarness({ installedVersion: '0.9.4', latestVersion: '0.9.5', updateStatus: 'outdated' });
  const outState = createInitialTuiState({ tab: 0, harnesses: [outItem] });
  const outInsp = stripAnsi(buildInspectorPanel(outState, 72, 24, { itemOverride: outItem }).join('\n'));
  assert.match(outInsp, /\bu\]?\s+update\b/);
  assert.deepEqual(getFooterPrimaryVerb(outState, 'installed', 0), ['U', 'update all (1)']);

  const { ctrl: outMenuCtrl } = makeMenuController(outState);
  outMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(outState.actionMenu).primary[0], 'Update harness');

  const outKp = makeKeypressContext(outState, outItem);
  await handleInstalledTabKeypress(outKp.ctx, 'u', {});
  assert.equal(outKp.calls.updateHost, 1);
  assert.equal(outKp.calls.modal.length, 1);

  // 3. Unknown latest version (?) keeps u update enabled.
  const unkItem = makeCliHarness({ latestVersion: null, updateStatus: 'unknown' });
  const unkState = createInitialTuiState({ tab: 0, harnesses: [unkItem] });
  const unkInsp = stripAnsi(buildInspectorPanel(unkState, 72, 24, { itemOverride: unkItem }).join('\n'));
  assert.match(unkInsp, /\bu\]?\s+update\b/);
  assert.deepEqual(getFooterPrimaryVerb(unkState, 'installed', 0), ['u', 'update']);
  const { ctrl: unkMenuCtrl } = makeMenuController(unkState);
  unkMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(unkState.actionMenu).primary[0], 'Update harness');
  const unkKp = makeKeypressContext(unkState, unkItem);
  await handleInstalledTabKeypress(unkKp.ctx, 'u', {});
  assert.equal(unkKp.calls.updateHost, 1);

  // 4. needs-repair shows u repair and runs repairHostHarness even when versions match.
  const repItem = makeCliHarness({ health: 'needs-repair', updateStatus: 'needs-repair' });
  const repState = createInitialTuiState({ tab: 0, harnesses: [repItem] });
  const repInsp = stripAnsi(buildInspectorPanel(repState, 72, 24, { itemOverride: repItem }).join('\n'));
  assert.match(repInsp, /\bu\]?\s+repair\b/);
  assert.doesNotMatch(repInsp, /\bu\]?\s+update\b/);
  assert.deepEqual(getFooterPrimaryVerb(repState, 'installed', 0), ['u', 'repair']);

  const { ctrl: repMenuCtrl } = makeMenuController(repState);
  repMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(repState.actionMenu).primary[0], 'Repair & verify');

  const repKp = makeKeypressContext(repState, repItem);
  await handleInstalledTabKeypress(repKp.ctx, 'u', {});
  assert.equal(repKp.calls.repairHost, 1);
  assert.equal(repKp.calls.updateHost, 0);
});

test('#931: WSL harness — up to date (Herdr TUI 0.9.5 -> 0.9.5) hides u update, outdated & unknown keep it, needs-repair shows repair', async () => {
  // 1. Up-to-date WSL harness (repro from issue #931: Herdr TUI 0.9.5 -> 0.9.5).
  const okWsl = makeWslState({
    hostHarnesses: [makeCliHarness({ id: 'herdr', latestVersion: '0.9.5' })],
  });
  const okInsp = stripAnsi(buildInspectorPanel(okWsl.state, 72, 24, { itemOverride: okWsl.wslItem }).join('\n'));
  assert.doesNotMatch(okInsp, /update in WSL|\bu\]?\s+update\b/, `Up-to-date WSL Inspector must hide u update:\n${okInsp}`);
  assert.deepEqual(getFooterPrimaryVerb(okWsl.state, 'installed', 0), ['w', 'scan']);
  const okFooter = stripAnsi(buildFooter(okWsl.state, 120));
  assert.doesNotMatch(okFooter, /\bu\]?\s+update\b/);

  const { ctrl: okMenuCtrl, log: okMenuLog } = makeMenuController(okWsl.state, { selectionIdx: 1 });
  okMenuCtrl.openActionMenu();
  const okViews = splitMenuViews(okWsl.state.actionMenu);
  assert.ok(!okViews.primary.includes('Update harness in WSL'), `WSL primary must omit Update: ${okViews.primary}`);
  assert.ok(!okViews.primary.includes(FORCE_UPDATE_LABEL), `WSL primary must not promote Force update: ${okViews.primary}`);
  assert.ok(okViews.more.includes(FORCE_UPDATE_LABEL), `WSL More options must contain Force update: ${okViews.more}`);
  await okWsl.state.actionMenu.actions.find((a) => a.label === FORCE_UPDATE_LABEL).run();
  assert.equal(okMenuLog.updateWsl, 1);

  const okKp = makeKeypressContext(okWsl.state, okWsl.wslItem);
  await handleInstalledTabKeypress(okKp.ctx, 'u', {});
  assert.equal(okKp.calls.modal.length, 0);
  assert.equal(okKp.calls.updateWsl, 0);
  assert.deepEqual(okKp.calls.notices, [['info', 'Herdr TUI is already up to date (0.9.5)']]);

  // 2. Outdated WSL harness keeps u update in WSL.
  const outWsl = makeWslState({
    harnessOverrides: { installedVersion: '0.9.4' },
    hostHarnesses: [makeCliHarness({ id: 'herdr', latestVersion: '0.9.5' })],
  });
  const outInsp = stripAnsi(buildInspectorPanel(outWsl.state, 72, 24, { itemOverride: outWsl.wslItem }).join('\n'));
  assert.match(outInsp, /update in WSL/);
  assert.deepEqual(getFooterPrimaryVerb(outWsl.state, 'installed', 0), ['u', 'update']);
  const { ctrl: outMenuCtrl } = makeMenuController(outWsl.state, { selectionIdx: 1 });
  outMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(outWsl.state.actionMenu).primary[0], 'Update harness in WSL');
  const outKp = makeKeypressContext(outWsl.state, outWsl.wslItem);
  await handleInstalledTabKeypress(outKp.ctx, 'u', {});
  assert.equal(outKp.calls.updateWsl, 1);

  // 3. Unknown latest version in WSL keeps u update available.
  const unkWsl = makeWslState({ hostHarnesses: [] });
  const unkInsp = stripAnsi(buildInspectorPanel(unkWsl.state, 72, 24, { itemOverride: unkWsl.wslItem }).join('\n'));
  assert.match(unkInsp, /update in WSL/);
  assert.deepEqual(getFooterPrimaryVerb(unkWsl.state, 'installed', 0), ['u', 'update']);

  // 4. WSL needs-repair with updateLabel keeps update enabled; without updateLabel withholds u hint.
  const repWsl = makeWslState({
    harnessOverrides: { health: 'needs-repair' },
    hostHarnesses: [makeCliHarness({ id: 'herdr', latestVersion: '0.9.5' })],
  });
  const repInsp = stripAnsi(buildInspectorPanel(repWsl.state, 72, 24, { itemOverride: repWsl.wslItem }).join('\n'));
  assert.match(repInsp, /update in WSL/);
  assert.deepEqual(getFooterPrimaryVerb(repWsl.state, 'installed', 0), ['u', 'update']);
  const { ctrl: repMenuCtrl } = makeMenuController(repWsl.state, { selectionIdx: 1 });
  repMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(repWsl.state.actionMenu).primary[0], 'Update harness in WSL');

  const repManualWsl = makeWslState({
    harnessOverrides: { health: 'needs-repair', updateLabel: null, updateNote: 'Manual install' },
    hostHarnesses: [makeCliHarness({ id: 'herdr', latestVersion: '0.9.5' })],
  });
  const repManualInsp = stripAnsi(buildInspectorPanel(repManualWsl.state, 72, 24, { itemOverride: repManualWsl.wslItem }).join('\n'));
  assert.doesNotMatch(repManualInsp, /update in WSL|repair in WSL/);
  assert.deepEqual(getFooterPrimaryVerb(repManualWsl.state, 'installed', 0), ['w', 'scan']);
});

test('#931: Utility — ok hides u update and keeps Force update under More options, outdated/unknown keep update, needs-repair repairs', async () => {
  const utilFilter = { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' };

  // 1. Up-to-date utility.
  const okUtil = makeUtility();
  const okState = createInitialTuiState({ tab: 0, harnesses: [], utilities: [okUtil], tabFilter: utilFilter });
  const okInsp = stripAnsi(buildInspectorPanel(okState, 72, 24, { itemOverride: okUtil }).join('\n'));
  assert.doesNotMatch(okInsp, /\bu\]?\s+update\b/, `Up-to-date utility Inspector must hide u update:\n${okInsp}`);
  assert.equal(getFooterPrimaryVerb(okState, 'installed', 0), null);
  const okFooter = stripAnsi(buildFooter(okState, 120));
  assert.doesNotMatch(okFooter, /\bu\]?\s+update\b/);

  const { ctrl: okMenuCtrl, log: okMenuLog } = makeMenuController(okState);
  okMenuCtrl.openActionMenu();
  const okViews = splitMenuViews(okState.actionMenu);
  assert.ok(!okViews.primary.includes('Update utility'), `Utility primary must omit Update utility: ${okViews.primary}`);
  assert.ok(!okViews.primary.includes(FORCE_UPDATE_LABEL), `Utility primary must never promote Force update: ${okViews.primary}`);
  assert.ok(okViews.more.includes(FORCE_UPDATE_LABEL), `Utility More options must offer Force update: ${okViews.more}`);
  await okState.actionMenu.actions.find((a) => a.label === FORCE_UPDATE_LABEL).run();
  assert.equal(okMenuLog.updateHost, 1);

  const okKp = makeKeypressContext(okState, okUtil);
  await handleInstalledTabKeypress(okKp.ctx, 'u', {});
  assert.equal(okKp.calls.modal.length, 0);
  assert.equal(okKp.calls.updateHost, 0);
  assert.deepEqual(okKp.calls.notices, [['info', 'ripgrep is already up to date (14.1.0)']]);
  assert.equal(okState.statusMessage, 'ripgrep is already up to date (14.1.0)');

  // 2. Outdated utility keeps u update everywhere.
  const outUtil = makeUtility({ version: '14.0.0', installedVersion: '14.0.0', latestVersion: '14.1.0', updateStatus: 'outdated' });
  const outState = createInitialTuiState({ tab: 0, harnesses: [], utilities: [outUtil], tabFilter: utilFilter });
  const outInsp = stripAnsi(buildInspectorPanel(outState, 72, 24, { itemOverride: outUtil }).join('\n'));
  assert.match(outInsp, /\bu\]?\s+update\b/);
  assert.deepEqual(getFooterPrimaryVerb(outState, 'installed', 0), ['U', 'update all (1)']);
  const { ctrl: outMenuCtrl } = makeMenuController(outState);
  outMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(outState.actionMenu).primary[0], 'Update utility');
  const outKp = makeKeypressContext(outState, outUtil);
  await handleInstalledTabKeypress(outKp.ctx, 'u', {});
  assert.equal(outKp.calls.updateHost, 1);

  // 3. Unknown latest version utility keeps u update available.
  const unkUtil = makeUtility({ latestVersion: null, updateStatus: 'unknown' });
  const unkState = createInitialTuiState({ tab: 0, harnesses: [], utilities: [unkUtil], tabFilter: utilFilter });
  const unkInsp = stripAnsi(buildInspectorPanel(unkState, 72, 24, { itemOverride: unkUtil }).join('\n'));
  assert.match(unkInsp, /\bu\]?\s+update\b/);
  assert.deepEqual(getFooterPrimaryVerb(unkState, 'installed', 0), ['u', 'update']);
  const { ctrl: unkMenuCtrl } = makeMenuController(unkState);
  unkMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(unkState.actionMenu).primary[0], 'Update utility');

  // 4. needs-repair utility shows u repair in Inspector, footer, Enter menu, and runs repair on u.
  const repUtil = makeUtility({ health: 'needs-repair', updateStatus: 'needs-repair' });
  const repState = createInitialTuiState({ tab: 0, harnesses: [], utilities: [repUtil], tabFilter: utilFilter });
  const repInsp = stripAnsi(buildInspectorPanel(repState, 72, 24, { itemOverride: repUtil }).join('\n'));
  assert.match(repInsp, /\bu\]?\s+repair\b/);
  assert.doesNotMatch(repInsp, /\bu\]?\s+update\b/);
  assert.deepEqual(getFooterPrimaryVerb(repState, 'installed', 0), ['u', 'repair']);
  const { ctrl: repMenuCtrl } = makeMenuController(repState);
  repMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(repState.actionMenu).primary[0], 'Repair & verify');
  const repKp = makeKeypressContext(repState, repUtil);
  await handleInstalledTabKeypress(repKp.ctx, 'u', {});
  assert.equal(repKp.calls.repairHost, 1);
  assert.equal(repKp.calls.updateHost, 0);
});
