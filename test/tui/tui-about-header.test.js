// #511: About modal WSL status and HM_CACHE_DIR display; narrow header sheds chips before clipping REMOTE.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { renderFrame } from '../../src/tui/render.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { buildAboutInfo, describeWslStatus } from '../../src/tui/about.js';
import { getIconMode, setIconMode, setColorEnabled, isColorEnabled, stripAnsi, visibleLength } from '../../src/ansi.js';
import { IS_WIN, IS_WSL, getCacheDir, getDefaultCacheDir, migrateLegacyAppDirs } from '../../src/platform.js';
import { getVersionCachePath } from '../../src/versions.js';
import { getRegistryCacheFilePath } from '../../src/registry.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { DEFAULT_CONFIG, resolveEffectiveUi } from '../../src/config.js';

const prevIcons = getIconMode();
const prevColor = isColorEnabled();
after(() => {
  setIconMode(prevIcons);
  setColorEnabled(prevColor);
});

const distro = (name, state) => ({ name, state });
const WIN = { isWin: true, isWsl: false };

test('#511: Windows host reports WSL availability and running count', () => {
  const info = { available: true, error: null, distros: [distro('a', 'Running'), distro('b', 'Stopped')] };
  assert.equal(describeWslStatus(info, WIN), 'available (1 running)');
  assert.equal(describeWslStatus({ available: true, distros: [] }, WIN), 'available (0 running)');
  assert.equal(describeWslStatus({ available: false, error: 'WSL unavailable', distros: [] }, WIN), 'not available');
  assert.equal(describeWslStatus({ available: false, distros: [] }, WIN), 'not checked yet');
});

test('#511: inside WSL and non-Windows hosts are labeled distinctly', () => {
  assert.equal(describeWslStatus(null, { isWin: false, isWsl: true, distro: 'Ubuntu' }), 'inside WSL (Ubuntu)');
  assert.equal(describeWslStatus(null, { isWin: false, isWsl: false }), 'no');
});

test('#511: open About modal tracks live wslInfo', () => {
  const state = createInitialTuiState({});
  state.selfUpdate = { installMode: 'git' };
  const core = { render: () => {}, setNotice: () => {}, copyTextToClipboard: () => {} };
  const actions = createTuiActions({ state, runtime: { exited: false }, services: {}, core });
  actions.openAboutModal();
  state.wslInfo = { available: true, error: null, distros: [distro('a', 'Running')] };
  assert.equal(state.aboutModal.info.wsl, describeWslStatus(state.wslInfo));
  if (IS_WIN && !IS_WSL) assert.equal(state.aboutModal.info.wsl, 'available (1 running)');
});

test('#511: About Cache path reflects HM_CACHE_DIR', () => {
  const saved = process.env.HM_CACHE_DIR;
  const override = path.join(os.tmpdir(), 'hm-511-cache-override');
  try {
    delete process.env.HM_CACHE_DIR;
    const fallback = buildAboutInfo().cacheDir;
    process.env.HM_CACHE_DIR = `  ${override}  `;
    assert.equal(buildAboutInfo().cacheDir, buildAboutInfo({ cacheDir: override }).cacheDir);
    assert.match(buildAboutInfo().cacheDir, /hm-511-cache-override$/);
    process.env.HM_CACHE_DIR = '   ';
    assert.equal(buildAboutInfo().cacheDir, fallback);
  } finally {
    if (saved === undefined) delete process.env.HM_CACHE_DIR;
    else process.env.HM_CACHE_DIR = saved;
  }
});

function headerState(remoteControl, extra = {}) {
  const state = createInitialTuiState({});
  state.appVersion = '2.11.0';
  state.loading = false;
  state.busy = false;
  state.detectDesktopApps = true;
  state.config = { ...DEFAULT_CONFIG, viewMode: 'full' };
  state.effectiveUi = resolveEffectiveUi(state.config);
  state.harnesses = Array.from({ length: 9 }, (_, i) => ({ id: `h${i}`, name: `h${i}`, installed: true, health: 'needs-repair' }));
  state.remoteControl = remoteControl;
  return Object.assign(state, extra);
}

function header(state, cols) {
  const hitMap = { modalItems: [], tabs: [], rows: [], topChips: [], filterPills: [], filterPillArrows: [], settingsCategories: [] };
  const line = renderFrame(state, cols, 18, hitMap).split('\n')[0];
  return { text: stripAnsi(line), width: visibleLength(line), hitMap };
}

for (const icons of ['nerd', 'unicode', 'ascii']) {
  for (const color of [true, false]) {
    for (const [rc, label] of [
      [{ enabled: true }, 'REMOTE'],
      [{ enabled: true, readonly: true }, 'REMOTE RO'],
      [{ enabled: true, isLan: true, readonly: true }, 'REMOTE LAN RO'],
    ]) {
      test(`#511: 60x18 header keeps ${label} whole, icons=${icons} color=${color}`, () => {
        setIconMode(icons);
        setColorEnabled(color);
        for (const extra of [{}, { selfUpdate: { updateAvailable: true, latestVersion: '2.12.0' }, busy: true }]) {
          const h = header(headerState(rc, extra), 60);
          assert.ok(h.width <= 60);
          assert.ok(h.text.includes(label), h.text);
          assert.doesNotMatch(h.text, /…|\.\.\./);
          const remoteHit = h.hitMap.topChips.find((c) => c.id === 'remote');
          assert.ok(remoteHit && remoteHit.endCol <= 60);
        }
      });
    }
  }
}

test('#511: summary chips shed before updates/REMOTE, and stay when there is room', () => {
  setIconMode('unicode');
  setColorEnabled(true);
  const narrow = header(headerState({ enabled: true, isLan: true, readonly: true }), 60);
  const ids = narrow.hitMap.topChips.map((c) => c.id);
  assert.ok(!ids.includes('installed'), narrow.text);
  assert.ok(ids.includes('updates') && ids.includes('remote'), narrow.text);
  const wide = header(headerState({ enabled: true }), 110).hitMap.topChips.map((c) => c.id);
  for (const id of ['installed', 'updates', 'doctor', 'remote']) assert.ok(wide.includes(id), id);
});

function withEnv(env, fn) {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const apply = (vals) => {
    for (const [k, v] of Object.entries(vals)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(env);
  try {
    return fn();
  } finally {
    apply(saved);
  }
}

test('#511: HM_CACHE_DIR moves every cache, so the About row names the folder in use', () => {
  const override = path.join(os.tmpdir(), 'hm-511-cache', 'harness-mgr');
  withEnv({ HM_CACHE_DIR: override, HM_CONFIG_DIR: path.join(os.tmpdir(), 'hm-511-config') }, () => {
    assert.equal(getCacheDir(), override);
    assert.notEqual(getDefaultCacheDir(), override);
    assert.equal(path.dirname(getVersionCachePath()), override);
    assert.ok(getRegistryCacheFilePath('https://example.test/r.json').startsWith(override + path.sep));
  });
  withEnv({ HM_CACHE_DIR: undefined }, () => assert.equal(getCacheDir(), getDefaultCacheDir()));
});

test('#511: legacy cache files are not migrated into an HM_CACHE_DIR override', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-511-migrate-'));
  try {
    const base = path.join(root, 'base');
    const override = path.join(root, 'override', 'harness-mgr');
    const legacy = path.join(base, 'harness-manager', 'wsl-cache.json');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, '{}');
    const env = { LOCALAPPDATA: base, XDG_CACHE_HOME: base, XDG_CONFIG_HOME: path.join(root, 'cfg'), HM_CONFIG_DIR: path.join(root, 'hm-config'), HM_CACHE_DIR: override };
    withEnv(env, () => migrateLegacyAppDirs({ force: true }));
    assert.ok(fs.existsSync(legacy));
    assert.ok(!fs.existsSync(path.join(override, 'wsl-cache.json')));
  } finally {
    rmTemp(root);
  }
});

test('#511: config purge skips an HM_CACHE_DIR it does not own instead of aborting', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-511-purge-'));
  try {
    const config = path.join(root, 'cfg', 'harness-mgr');
    const custom = path.join(root, 'my-cache');
    fs.mkdirSync(config, { recursive: true });
    fs.mkdirSync(custom, { recursive: true });
    fs.writeFileSync(path.join(config, 'config.json'), '{}');
    fs.writeFileSync(path.join(custom, 'wsl-cache.json'), '{}');
    const env = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      LOCALAPPDATA: path.join(root, 'local'),
      XDG_CONFIG_HOME: path.join(root, 'xdg-config'),
      XDG_CACHE_HOME: path.join(root, 'xdg-cache'),
      HM_CONFIG_DIR: config,
      HM_CACHE_DIR: custom,
      HM_BACKUP_DIR: path.join(root, 'backups'),
    };
    const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
    const res = spawnSync(process.execPath, [bin, 'config', 'purge', '--yes'], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /Skipping HM_CACHE_DIR .*not an hm-owned directory/);
    assert.ok(!fs.existsSync(path.join(config, 'config.json')));
    assert.ok(fs.existsSync(path.join(custom, 'wsl-cache.json')));
    const json = spawnSync(process.execPath, [bin, 'config', 'purge', '--yes', '--json'], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).skipped.map((s) => s.path), [custom]);
  } finally {
    rmTemp(root);
  }
});
