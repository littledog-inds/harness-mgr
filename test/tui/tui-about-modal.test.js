import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderFrame } from '../../src/tui/render.js';
import { mergeSelfUpdate, recordNoticeEntry } from '../../src/tui/state.js';
import { createInitialTuiState, getTopActiveModal, dismissActiveModal } from '../../src/tui/state.js';
import { createKeypressHandler } from '../../src/tui/keypress.js';
import { createMouseHandler } from '../../src/tui/mouse.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { buildAboutInfo, formatAboutClipboardText, getPackageLinks } from '../../src/tui/about.js';
import { buildCommandPaletteItems } from '../../src/tui/palette.js';
import { getSettingsRows, getVisibleSettingsRows, handleSettingsModalKey, createSettingsModalState } from '../../src/tui/settings.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { getBackupStoreDir } from '../../src/backup.js';
import { getIconMode, setIconMode, setColorEnabled, isColorEnabled, stripAnsi, visibleLength } from '../../src/ansi.js';

const PKG = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const prevIcons = getIconMode();
const prevColor = isColorEnabled();
after(() => {
  setIconMode(prevIcons);
  setColorEnabled(prevColor);
});

function harness({ selfUpdate = null, checkResult = null } = {}) {
  const state = createInitialTuiState({});
  state.selfUpdate = selfUpdate;
  const calls = { copied: [], opened: [], checks: 0, notices: [] };
  const runtime = { lastCols: 110, lastRows: 32, lastHitMap: {}, exited: false, pendingReleaseNotesReqId: 0 };
  const render = () => {};
  const core = {
    stdout: { columns: 110, rows: 32 },
    render,
    setNotice: (level, text) => calls.notices.push({ level, text }),
    copyTextToClipboard: (text, { onResult }) => {
      calls.copied.push(text);
      onResult(true);
    },
    isSmallTerminal: () => false,
    triggerExit: () => {},
    clearToastTimer: () => {},
    releaseNotesTracker: { invalidate: () => {} },
  };
  const services = {
    openExternalTarget: (t) => {
      calls.opened.push(t);
      return true;
    },
    checkSelfUpdate: async () => {
      calls.checks++;
      return checkResult;
    },
    loadConfig: () => state.config,
  };
  const real = createTuiActions({ state, runtime, services, core });
  const actions = { ...real };
  const actionMenu = { openActionMenu: () => {}, confirmDedupeSelection: () => {} };
  const ctx = { state, runtime, services, core, actions, actionMenu };
  const press = createKeypressHandler(ctx);
  const key = async (str, name = str) => {
    await press(str, { name });
    await new Promise((r) => setImmediate(r));
  };
  return { state, runtime, core, services, actions, actionMenu, calls, key };
}

function frameFor(state, cols, rows) {
  const hitMap = { modalItems: [], tabs: [], rows: [], topChips: [], filterPills: [], filterPillArrows: [], settingsCategories: [] };
  const out = renderFrame(state, cols, rows, hitMap);
  return { lines: out.split('\n'), text: stripAnsi(out), raw: out, hitMap };
}

test('#482: package links are derived from package.json', () => {
  const links = getPackageLinks();
  assert.equal(links.homepage, PKG.homepage);
  assert.equal(links.issues, PKG.bugs.url);
  assert.equal(links.repo, PKG.repository.url.replace(/^git\+/, '').replace(/\.git$/, ''));
  assert.deepEqual(
    getPackageLinks({ homepage: 'https://x.test/h', bugs: { url: 'https://x.test/i' }, repository: { url: 'git+https://x.test/r.git' } }),
    { repo: 'https://x.test/r', homepage: 'https://x.test/h', issues: 'https://x.test/i', org: '' }
  );
});

test('#482: backup directory matches getBackupStoreDir, with and without env overrides', () => {
  const saved = { HM_BACKUP_DIR: process.env.HM_BACKUP_DIR, HM_CONFIG_DIR: process.env.HM_CONFIG_DIR };
  try {
    for (const env of [{}, { HM_CONFIG_DIR: path.join(os.tmpdir(), 'cfg') }, { HM_BACKUP_DIR: path.join(os.tmpdir(), 'bk') }]) {
      delete process.env.HM_BACKUP_DIR;
      delete process.env.HM_CONFIG_DIR;
      Object.assign(process.env, env);
      const expected = getBackupStoreDir();
      assert.match(expected, /(backups|bk)$/);
      assert.equal(buildAboutInfo().backupDir, buildAboutInfo({ backupDir: expected }).backupDir);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('#482: every path is redacted to ~ in the info and the clipboard text', () => {
  const home = os.homedir();
  const info = buildAboutInfo({
    appVersion: '9.9.9',
    installDir: path.join(home, 'src', 'harness-mgr'),
    configDir: path.join(home, '.config', 'harness-mgr'),
    cacheDir: path.join(home, '.cache', 'harness-mgr'),
    backupDir: '/Users/someoneelse/backups',
  });
  for (const k of ['installPath', 'configDir', 'cacheDir', 'backupDir']) assert.match(info[k], /^~/, k);
  const text = formatAboutClipboardText(info, null);
  assert.ok(!text.includes(home));
  assert.ok(!text.includes('someoneelse'));
  assert.match(text, /harness-mgr \(hm\) v9\.9\.9/);
  assert.match(text, /License: MIT/);
  assert.ok(text.includes(PKG.bugs.url));
});

for (const [cols, rows] of [[60, 18], [110, 32]]) {
  for (const icons of ['nerd', 'unicode', 'ascii']) {
    for (const color of [true, false]) {
      test(`#482: About renders at ${cols}x${rows} icons=${icons} color=${color}`, async () => {
        setIconMode(icons);
        setColorEnabled(color);
        const h = harness();
        h.state.iconInfo = { mode: icons, setting: icons };
        h.actions.openAboutModal();
        const f = frameFor(h.state, cols, rows);
        assert.ok(f.lines.length <= rows);
        for (const line of f.lines) assert.ok(visibleLength(line) <= cols, `overflow: ${stripAnsi(line)}`);
        assert.match(f.text, /About harness-mgr/);
        // exactly one footer carrying every quick action
        for (const k of ['c', 'u', 'o', 'w', 'Esc']) assert.ok(f.text.includes(k), `footer key ${k}`);
        assert.equal(f.lines.filter((l) => /copy/i.test(stripAnsi(l)) && /Esc/.test(stripAnsi(l))).length, 1);
        if (icons === 'ascii') assert.doesNotMatch(f.text, /[^\x00-\x7f]/);
        if (!color) assert.doesNotMatch(f.raw, /\x1b\[(?:[34]8;|(?:3|4|9|10)[0-7][;m])/);

        // everything is reachable by scrolling, in full and untruncated
        let seen = f.text;
        for (let i = 0; i < 40; i++) {
          h.runtime.lastHitMap = frameFor(h.state, cols, rows).hitMap;
          await h.key('', 'down');
          seen += frameFor(h.state, cols, rows).text;
        }
        for (const want of [
          `v${h.state.appVersion}`, 'MIT', 'Node.js', process.version, process.arch,
          'Theme', 'Icons', 'Install', 'Config', 'Cache', 'Backups', PKG.bugs.url.replace(/^https:\/\//, ''),
        ]) {
          assert.ok(seen.includes(want), `missing ${want}`);
        }
        assert.ok(!seen.includes(os.homedir()));
      });
    }
  }
}

test('#482: update status reflects state.selfUpdate', () => {
  setIconMode('unicode');
  const h = harness();
  h.actions.openAboutModal();
  assert.match(frameFor(h.state, 110, 32).text, /not checked/i);
  h.state.selfUpdate = { updateAvailable: false, latestVersion: h.state.appVersion };
  assert.match(frameFor(h.state, 110, 32).text, /up to date/i);
  h.state.selfUpdate = { updateAvailable: true, latestVersion: '99.0.0' };
  assert.match(frameFor(h.state, 110, 32).text, /v99\.0\.0 available/);
  h.state.selfUpdate = { updateAvailable: false, latestVersion: null, error: 'offline' };
  assert.match(frameFor(h.state, 110, 32).text, /check failed/i);
});

test('#482: Command Palette view:about opens the modal', () => {
  const h = harness();
  const item = buildCommandPaletteItems(h.state, h.actions.getCommandPaletteActions()).find((i) => i.id === 'view:about');
  assert.equal(item?.label, 'About harness-mgr');
  item.run();
  assert.equal(getTopActiveModal(h.state), 'about');
});

test('#482: Help (?) shows [a] About and a opens it', async () => {
  setIconMode('unicode');
  const h = harness();
  await h.key('?');
  for (const [cols, rows] of [[60, 18], [110, 32]]) {
    assert.match(frameFor(h.state, cols, rows).text, /\ba\b.{0,3}about/i);
  }
  await h.key('a');
  assert.equal(h.state.showHelp, false);
  assert.equal(getTopActiveModal(h.state), 'about');
});

test('#482: Preferences has an About action row that opens the modal', async () => {
  const sm = createSettingsModalState(DEFAULT_CONFIG, []);
  assert.ok(getSettingsRows(sm, 'Copper Slate').some((r) => r.key === 'openAbout'));
  const h = harness();
  h.state.settingsModal = sm;
  sm.categoryIdx = 0;
  sm.searchQuery = 'about';
  sm.selected = getVisibleSettingsRows(sm, 'Copper Slate').findIndex((r) => r.key === 'openAbout');
  assert.ok(sm.selected >= 0);
  let opened = 0;
  handleSettingsModalKey(sm, '\r', { name: 'return' }, { onOpenAbout: () => opened++ });
  assert.equal(opened, 1);
  h.actions.getSettingsCallbacks().onOpenAbout();
  assert.equal(h.state.settingsModal, null);
  assert.equal(getTopActiveModal(h.state), 'about');
});

test('#482: Esc and q close; dismissActiveModal closes', async () => {
  const h = harness();
  for (const [str, name] of [['', 'escape'], ['q', 'q']]) {
    h.actions.openAboutModal();
    await h.key(str, name);
    assert.equal(h.state.aboutModal, null);
  }
  h.actions.openAboutModal();
  assert.equal(dismissActiveModal(h.state), 'about');
  assert.equal(h.state.aboutModal, null);
});

test('#482: [c] copies redacted info and [o] opens the package.json homepage', async () => {
  const h = harness();
  h.actions.openAboutModal();
  await h.key('c');
  assert.equal(h.calls.copied.length, 1);
  assert.ok(!h.calls.copied[0].includes(os.homedir()));
  assert.equal(h.calls.notices.at(-1).level, 'ok');
  await h.key('o');
  assert.deepEqual(h.calls.opened, [PKG.homepage]);
  assert.equal(getTopActiveModal(h.state), 'about');
});

test('#482: [w] closes About and opens What\'s New', async () => {
  const h = harness();
  h.actions.openAboutModal();
  await h.key('w');
  assert.equal(h.state.aboutModal, null);
  assert.equal(getTopActiveModal(h.state), 'welcome');
});

test('#482: [u] checks for updates, then runs self-update when one is available', async () => {
  const upToDate = harness({ checkResult: { updateAvailable: false, latestVersion: '1.0.0' } });
  upToDate.actions.openAboutModal();
  await upToDate.key('u');
  assert.equal(upToDate.calls.checks, 1);
  assert.equal(upToDate.state.selfUpdate.latestVersion, '1.0.0');
  assert.match(upToDate.calls.notices.at(-1).text, /up to date/);

  const failed = harness({ checkResult: { updateAvailable: false, latestVersion: null, error: 'offline' } });
  failed.actions.openAboutModal();
  await failed.key('u');
  assert.equal(failed.calls.notices.at(-1).level, 'warn');

  const newer = harness({ selfUpdate: { updateAvailable: true, latestVersion: '99.0.0', currentVersion: '1.0.0', installMode: 'git' } });
  newer.actions.openAboutModal();
  await newer.key('u');
  assert.equal(newer.calls.checks, 0);
  assert.equal(newer.state.aboutModal, null);
  assert.equal(getTopActiveModal(newer.state), 'confirm');
});

test('#482: a failed check keeps a known version and a closed modal never says "press u"', async () => {
  const h = harness();
  let resolve;
  let checks = 0;
  h.services.checkSelfUpdate = () => {
    checks++;
    return new Promise((r) => (resolve = r));
  };
  h.actions.openAboutModal();
  await h.key('u');
  // close and reopen mid-check: still shown as checking, no second request
  await h.key('', 'escape');
  h.actions.openAboutModal();
  assert.match(frameFor(h.state, 110, 32).text, /checking/);
  await h.key('u');
  assert.equal(checks, 1);
  await h.key('', 'escape');
  resolve({ updateAvailable: true, latestVersion: '99.0.0', canSelfUpdate: true });
  await new Promise((r) => setImmediate(r));
  assert.match(h.calls.notices.at(-1).text, /Ctrl\+U/);
  assert.doesNotMatch(h.calls.notices.at(-1).text, /press u/);

  h.state.selfUpdate = { updateAvailable: false, latestVersion: '1.0.0' };
  h.actions.openAboutModal();
  await h.key('u');
  resolve({ updateAvailable: false, latestVersion: null, error: 'offline' });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.state.selfUpdate.latestVersion, '1.0.0');
  assert.equal(h.calls.notices.at(-1).level, 'warn');
});

test('#482: an install that cannot self-update is not promised an update', async () => {
  const h = harness({
    checkResult: { updateAvailable: true, latestVersion: '99.0.0', canSelfUpdate: false, installMode: 'homebrew' },
  });
  h.actions.openAboutModal();
  await h.key('u');
  assert.match(h.calls.notices.at(-1).text, /upgrade instructions/);
});

test('#482: WSL-mounted Windows profile names with spaces are fully redacted', () => {
  const info = buildAboutInfo({
    configDir: '/mnt/c/Users/Jane Smith/AppData/Local/harness-mgr',
    cacheDir: '/mnt/d/Users/Jane Smith',
  });
  assert.equal(info.configDir, '~/AppData/Local/harness-mgr');
  assert.equal(info.cacheDir, '~');
});

test('#482: the real home wins over the WSL profile rule when it is nested under one', () => {
  const saved = process.env.HOME;
  const home = '/mnt/c/Users/SharedAccount/wsl-profiles/Jane Smith';
  const savedHomedir = os.homedir;
  try {
    process.env.HOME = home;
    os.homedir = () => home;
    assert.equal(buildAboutInfo({ configDir: `${home}/.config/harness-mgr` }).configDir, '~/.config/harness-mgr');
    os.homedir = () => `${home}/`;
    assert.equal(buildAboutInfo({ configDir: `${home}/.config` }).configDir, '~/.config');
    // a home above the profile directory must not leave the profile name behind
    os.homedir = () => '/mnt/c/Users';
    assert.equal(buildAboutInfo({ configDir: '/mnt/c/Users/Jane Smith/AppData' }).configDir, '~/AppData');
  } finally {
    os.homedir = savedHomedir;
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
  }
});

test('#482: a later failed refresh cannot erase a known update', () => {
  const known = { updateAvailable: true, latestVersion: '99.0.0' };
  const failed = { updateAvailable: false, latestVersion: null, error: 'timeout' };
  assert.equal(mergeSelfUpdate(known, failed), known);
  assert.equal(mergeSelfUpdate(null, failed), failed);
  const newer = { updateAvailable: false, latestVersion: '1.0.0' };
  assert.equal(mergeSelfUpdate(known, newer), newer);
});

test('#482: info and ok feedback is visible while About is open', () => {
  setIconMode('unicode');
  const h = harness();
  h.actions.openAboutModal();
  recordNoticeEntry(h.state, 'ok', 'Copied version and system info');
  const text = frameFor(h.state, 60, 18).text;
  assert.match(text, /Copied version and system info/);
  assert.doesNotMatch(text, /dismiss/); // Esc closes About, so the notice must not claim otherwise
});

test('#482: remote recordings treat About as navigation-only', () => {
  const src = fs.readFileSync(new URL('../../src/remote/server.js', import.meta.url), 'utf8');
  assert.match(src, /NAVIGATION_ONLY_MODALS = new Set\(\[[^\]]*'about'/);
});

test('#482: unknown keys are swallowed and a click outside closes', async () => {
  const h = harness();
  h.actions.openAboutModal();
  await h.key('P');
  assert.equal(getTopActiveModal(h.state), 'about');
  h.runtime.lastHitMap = frameFor(h.state, 110, 32).hitMap;
  assert.ok(h.runtime.lastHitMap.aboutBounds);
  h.state.mouseEnabled = true;
  await createMouseHandler(h)({ btn: 0, col: 1, row: 3 });
  assert.equal(h.state.aboutModal, null);
});
