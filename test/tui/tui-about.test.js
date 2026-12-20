import test, { describe, after } from 'node:test';
import { isolateProcessEnv } from '../helpers/sandbox.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __envIso = isolateProcessEnv(after, { prefix: "hm-tui-about-", extraEnv: {"COLORTERM": "truecolor"}, deleteKeys: ["NO_COLOR", "HM_NO_COLOR", "HM_OFFLINE"] });

const { DEFAULT_CONFIG, resolveEffectiveUi } = await import('../../src/config.js');
const { runTui } = await import('../../src/tui.js');
const {
  getTopActiveModal,
  createInitialTuiState,
  getEffectiveUi,
  mergeSelfUpdate,
  recordNoticeEntry,
  dismissActiveModal,
} = await import('../../src/tui/state.js');
const { getIconMode, setIconMode, setColorEnabled, isColorEnabled, stripAnsi, visibleLength, theme } = await import('../../src/ansi.js');
const ansi = await import('../../src/ansi.js');
const { renderFrame } = await import('../../src/tui/render.js');
const { createTuiActions } = await import('../../src/tui/actions.js');
const {
  buildAboutInfo,
  describeWslStatus,
  ABOUT_LOGO_MIN_COLS,
  ABOUT_SIDE_BY_SIDE_MIN_COLS,
  buildAboutModal,
  formatAboutClipboardText,
  getAboutLinks,
  getFocusableAboutLinkIds,
  getPackageLinks,
  toSafeHttpsUrl,
} = await import('../../src/tui/about.js');
const {
  IS_WIN,
  IS_WSL,
  getCacheDir,
  getDefaultCacheDir,
  migrateLegacyAppDirs,
  buildOpenExternalInvocation,
} = await import('../../src/platform.js');
const { getVersionCachePath } = await import('../../src/versions.js');
const { getRegistryCacheFilePath } = await import('../../src/registry.js');
const {
  ABOUT_LOGO_CYCLE,
  ABOUT_LOGO_FRAMES,
  ABOUT_LOGO_HEIGHT,
  ABOUT_LOGO_WIDTH,
  aboutLogoFrame,
  aboutLogoFrameKey,
  renderAboutLogo,
  rgbTo256,
} = await import('../../src/tui/about-logo.js');
const { advanceAboutAnimation, createAboutAnimator } = await import('../../src/tui/about-animation.js');
const { createKeypressHandler } = await import('../../src/tui/keypress.js');
const { createMouseHandler } = await import('../../src/tui/mouse.js');
const { buildCommandPaletteItems } = await import('../../src/tui/palette.js');
const { getSettingsRows, getVisibleSettingsRows, handleSettingsModalKey, createSettingsModalState } = await import('../../src/tui/settings.js');
const { getBackupStoreDir } = await import('../../src/backup.js');

describe('tui-about-anim-live-733', () => {
// #733: the live TUI animates the About portrait only while About is open and motion is allowed.


const prevColor = ansi.isColorEnabled();
const prevIcons = ansi.getIconMode();

after(() => {
  ansi.setColorEnabled(prevColor);
  ansi.setIconMode(prevIcons);
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await wait(20);
}

function mockTty() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 110, rows: 32 });
  const stderr = Object.assign(new PassThrough(), { isTTY: true });
  stdout.resume();
  stderr.resume();
  return { stdin, stdout, stderr, signalTarget: new EventEmitter(), exitFn: () => {} };
}

function services(config) {
  const cfg = { ...DEFAULT_CONFIG, detectDesktopApps: false, ...config };
  const empty = async () => ({ harnesses: [], artifacts: [] });
  return {
    configFileExists: () => true,
    loadConfig: () => ({ ...cfg }),
    saveConfig: () => ({ ok: true, config: { ...cfg } }),
    saveConfigSafe: () => ({ ok: true, config: { ...cfg } }),
    loadWslCache: () => ({}),
    resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detection: { detected: false, reason: 'mock', installedFonts: [] } }),
    attachDiskFootprints: () => {},
    scanHostHarnessesFast: empty,
    scanHostHarnesses: empty,
    listWslDistros: async () => ({ available: false, distros: [] }),
    scanWslDistro: async () => ({ scanned: true, harnesses: [], mcps: [], skills: [], lsps: [] }),
    scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
    scanRunningProcesses: async () => ({ totalAiRamBytes: 0, processes: [], byHarness: new Map(), byDesktop: new Map(), wslVm: { running: false, ramBytes: 0 } }),
    scanInstalledUtilitiesAsync: async () => [],
    scanEcosystem: () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] }),
    checkLatestVersions: async () => {},
    checkUtilityLatestVersions: async () => {},
    checkSelfUpdate: async () => ({ updateAvailable: false }),
    refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
    shouldEmitTerminalOsc: () => false,
    openExternalTarget: () => true,
  };
}

async function startWithAbout(config) {
  const tty = mockTty();
  let frames = 0;
  const ctl = await runTui({
    ...tty,
    env: { HM_NO_WELCOME: '1', TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    colorFlag: true,
    escapeCodeTimeout: 10,
    skipInitialRefresh: true,
    services: services(config),
    onFrame: () => {
      frames++;
    },
  });
  ansi.setIconMode('unicode');
  await wait(50);
  tty.stdin.write('?');
  await wait(30);
  tty.stdin.write('a');
  await until(() => getTopActiveModal(ctl.state) === 'about');
  assert.equal(getTopActiveModal(ctl.state), 'about');
  // Let the async install-mode lookup finish and repaint so it is not counted as animation.
  await until(() => ctl.state.aboutModal?.info?.installMode !== 'detecting');
  assert.notEqual(ctl.state.aboutModal?.info?.installMode, 'detecting', 'install-mode lookup did not finish');
  return { ctl, tty, frames: () => frames, resetFrames: () => (frames = 0) };
}

test('#733 live: the portrait animates while About is open and the timer stops on close', async () => {
  const run = await startWithAbout({ reducedMotion: false });
  try {
    assert.equal(run.ctl.getLastHitMap().aboutAnimated, true);
    run.resetFrames();
    await until(() => run.frames() >= 2);
    assert.ok(run.frames() >= 2, `expected animation repaints, got ${run.frames()}`);
    assert.ok(run.ctl.state.aboutModal.animTick > 0);

    run.tty.stdin.write('\x1b');
    await until(() => run.ctl.state.aboutModal === null);
    assert.equal(run.ctl.state.aboutModal, null);
    run.resetFrames();
    await wait(700);
    assert.equal(run.frames(), 0, 'no repaints after About closes');
  } finally {
    run.ctl.exitAltScreen?.();
  }
});

test('#733 live: reducedMotion keeps the portrait static with no timer repaints', async () => {
  const run = await startWithAbout({ reducedMotion: true });
  try {
    assert.equal(run.ctl.getLastHitMap().aboutAnimated, false);
    run.resetFrames();
    await wait(700);
    assert.equal(run.frames(), 0, 'no animation repaints under reducedMotion');
    assert.equal(run.ctl.state.aboutModal.animTick, 0);
  } finally {
    run.ctl.exitAltScreen?.();
  }
});
});

describe('tui-about-header-511', () => {
// #511: About modal WSL status and HM_CACHE_DIR display; narrow header sheds chips before clipping REMOTE.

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
});

describe('tui-about-logo-733', () => {
// #733: littledog portrait, animation frames, and clickable links in the About modal.

const prevIcons = getIconMode();
const prevColor = isColorEnabled();
after(() => {
  setIconMode(prevIcons);
  setColorEnabled(prevColor);
});

const HALF_BLOCKS = /[▀▄█]/;
const OSC8_OPEN = /\x1b\]8;;https:\/\/[^\x07]+\x07/g;

function useMode(icons, color) {
  setIconMode(icons);
  setColorEnabled(color);
}

function fixedInfo(overrides = {}) {
  return {
    ...buildAboutInfo({
      appVersion: '9.9.9',
      installDir: '/opt/hm',
      configDir: '/opt/hm-config',
      cacheDir: '/opt/hm-cache',
      backupDir: '/opt/hm-backups',
      installMode: 'npm',
      wslInfo: null,
    }),
    ...overrides,
  };
}

function render(am, cols, rows = 40, opts = {}) {
  const meta = {};
  const lines = buildAboutModal({ scroll: 0, ...am }, null, cols, rows, meta, opts);
  return { lines, text: lines.map(stripAnsi), raw: lines.join('\n'), meta };
}

// ---------------------------------------------------------------- logo module

test('#733 logo: every mode has fixed height and exact width', () => {
  useMode('unicode', true);
  for (const mode of /** @type {const} */ (['truecolor', '256', 'ascii'])) {
    for (let tick = 0; tick < ABOUT_LOGO_CYCLE; tick++) {
      const lines = renderAboutLogo({ mode, tick });
      assert.equal(lines.length, ABOUT_LOGO_HEIGHT, `${mode} height`);
      for (const l of lines) assert.equal(visibleLength(l), ABOUT_LOGO_WIDTH, `${mode} tick ${tick}: ${JSON.stringify(stripAnsi(l))}`);
    }
  }
});

test('#733 logo: truecolor and 256-color use quadrant blocks, contour dots, and hairline on the teal field; every line resets', () => {
  const tc = renderAboutLogo({ mode: 'truecolor' });
  assert.ok(tc.some((l) => HALF_BLOCKS.test(l)));
  assert.ok(tc.some((l) => /[▖▗▘▝▚▞▙▟▛▜]/.test(l)), 'uses 2x2 Unicode quadrant blocks');
  assert.ok(tc.some((l) => l.includes('·')), 'includes subtle silhouette contour dots');
  assert.equal(stripAnsi(tc.at(-2)).trim(), '─'.repeat(ABOUT_LOGO_WIDTH - 4), 'teal hairline divider above wordmark');
  assert.match(tc.join(''), /48;2;2;56;68/, 'deep teal #023844 background');
  assert.match(tc.at(-1), /\x1b\[0;3;/, 'italic wordmark');
  assert.equal(stripAnsi(tc.at(-1)).trim(), 'littledog industries');
  const c256 = renderAboutLogo({ mode: '256' });
  assert.doesNotMatch(c256.join(''), /[34]8;2;/, 'no 24-bit codes in 256-color mode');
  assert.match(c256.join(''), /48;5;23m/, 'teal maps to xterm-256 index 23');
  for (const l of [...tc, ...c256]) assert.ok(l.endsWith('\x1b[0m'), 'line ends with a reset so color never leaks');
});

test('#733 logo: ASCII fallback is plain printable ASCII with no escapes', () => {
  for (const tick of [0, 5, 18, 26]) {
    const lines = renderAboutLogo({ mode: 'ascii', tick });
    for (const l of lines) assert.match(l, /^[\x20-\x7e]+$/);
    assert.deepEqual(lines, renderAboutLogo({ mode: 'ascii', tick: 0 }), 'ASCII art never animates');
  }
  assert.ok(renderAboutLogo({ mode: 'ascii' }).some((l) => l.includes('(o)')));
  // An unknown mode falls back to ASCII rather than emitting escapes.
  assert.doesNotMatch(renderAboutLogo({ mode: /** @type {any} */ ('bogus') }).join(''), /\x1b/);
});

test('#733 logo: 2-4 sprite frames: blink, ear perk + nose twitch, and a wordmark shimmer sweep', () => {
  assert.ok(ABOUT_LOGO_FRAMES.length >= 2 && ABOUT_LOGO_FRAMES.length <= 4);
  const seen = new Set();
  for (let t = 0; t < ABOUT_LOGO_CYCLE; t++) seen.add(aboutLogoFrame(t).sprite);
  assert.deepEqual([...seen].sort(), [...ABOUT_LOGO_FRAMES].sort());

  const base = renderAboutLogo({ mode: 'truecolor', tick: 15 });
  const blink = renderAboutLogo({ mode: 'truecolor', tick: 18 });
  const perk = renderAboutLogo({ mode: 'truecolor', tick: 26 });
  assert.equal(aboutLogoFrame(18).sprite, 'blink');
  assert.equal(aboutLogoFrame(26).sprite, 'perk');
  const diffRows = (a, b) => a.map((l, i) => (l === b[i] ? -1 : i)).filter((i) => i >= 0);
  assert.deepEqual(diffRows(base, blink), [6], 'blink only changes the eye row');
  assert.deepEqual(diffRows(base, perk), [0, 7, 8], 'perk changes the ear tip and the nose');

  // The shimmer walks left to right across the wordmark, then rests.
  const shimmerCols = [];
  for (let t = 0; t < ABOUT_LOGO_CYCLE; t++) {
    const s = aboutLogoFrame(t).shimmer;
    if (s !== null) shimmerCols.push(s);
  }
  assert.ok(shimmerCols.length >= 4);
  assert.deepEqual(shimmerCols, [...shimmerCols].sort((a, b) => a - b));
  assert.notEqual(renderAboutLogo({ mode: 'truecolor', tick: 2 }).at(-1), renderAboutLogo({ mode: 'truecolor', tick: 6 }).at(-1));
  assert.match(renderAboutLogo({ mode: 'truecolor', tick: 4 }).at(-1), /\x1b\[0;1;3;38;2;255;255;255/);
});

test('#733 logo: ticks wrap and junk ticks render the base frame', () => {
  assert.equal(aboutLogoFrameKey(ABOUT_LOGO_CYCLE + 18), aboutLogoFrameKey(18));
  assert.equal(aboutLogoFrameKey(-ABOUT_LOGO_CYCLE + 26), aboutLogoFrameKey(26));
  for (const junk of [NaN, Infinity, undefined, null, '7x']) {
    assert.deepEqual(renderAboutLogo({ mode: 'truecolor', tick: /** @type {any} */ (junk) }), renderAboutLogo({ mode: 'truecolor', tick: 0 }));
  }
});

test('#733 logo: rgbTo256 keeps hue and sends near-neutrals to the gray ramp', () => {
  assert.equal(rgbTo256([5, 57, 66]), 23);
  assert.equal(rgbTo256([0, 0, 0]), 16);
  assert.equal(rgbTo256([255, 255, 255]), 231);
  assert.equal(rgbTo256([27, 22, 20]), 234);
  assert.equal(rgbTo256([128, 128, 128]), 244);
  assert.equal(rgbTo256([300, -5, 128]), rgbTo256([255, 0, 128]));
});

// ---------------------------------------------------------------- URL safety

test('#733 links: toSafeHttpsUrl accepts only clean https URLs', () => {
  assert.equal(toSafeHttpsUrl('https://github.com/littledog-inds'), 'https://github.com/littledog-inds');
  assert.equal(toSafeHttpsUrl('https://example.test/a#readme'), 'https://example.test/a#readme');
  for (const bad of [
    'http://example.test/',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'https://user:pw@example.test/',
    'https://token@example.test/',
    'https://example.test/a b',
    'https://example.test/\x1b]8;;evil\x07',
    'https://example.test/\u0085',
    '--help',
    'C:\\Windows\\system32\\calc.exe',
    `https://example.test/${'a'.repeat(2100)}`,
    '',
    null,
    42,
  ]) {
    assert.equal(toSafeHttpsUrl(bad), null, JSON.stringify(bad));
  }
});

test('#733 links: the org link is derived from a GitHub repository URL only', () => {
  assert.equal(getPackageLinks({ repository: 'git+https://github.com/acme-org/tool.git' }).org, 'https://github.com/acme-org');
  assert.equal(getPackageLinks({ repository: { url: 'https://gitlab.example/acme/tool' } }).org, '');
  assert.equal(getPackageLinks({ repository: 'https://github.com/' }).org, '');
  assert.equal(getPackageLinks({ repository: 'https://github.com/bad_owner!/x' }).org, '');
  assert.equal(getPackageLinks({}).org, '');
  const info = fixedInfo();
  assert.match(info.org, /^https:\/\/github\.com\/[A-Za-z0-9-]+$/);
  assert.ok(formatAboutClipboardText(info, null).includes(`Org: ${info.org}`));
  assert.deepEqual(getFocusableAboutLinkIds(info), ['repo', 'docs', 'issues', 'org']);
});

test('#733 links: an unsafe link renders as plain text and is never focusable or clickable', () => {
  useMode('unicode', true);
  const info = fixedInfo({ issues: 'http://insecure.test/issues', org: '' });
  assert.deepEqual(getFocusableAboutLinkIds(info), ['repo', 'docs']);
  assert.equal(getAboutLinks(info).find((l) => l.id === 'issues')?.url, null);
  const f = render({ info }, 110);
  const issuesRow = f.text.find((line) => /\bIssues\s/.test(line));
  assert.equal(issuesRow?.match(/\bIssues\s+(\S+)/)?.[1], info.issues);
  assert.ok(!f.meta.links.some((l) => l.id === 'issues' || l.id === 'org'));
  assert.ok(!f.text.some((l) => /\bOrg\b/.test(l)), 'an empty org hides its row');
  assert.doesNotMatch(f.raw, /\x1b\]8;;http:/);
});

// ---------------------------------------------------------------- layout

test('#733 layout: side by side from 68 cols, stacked from 64, wordmark only below 64', () => {
  useMode('unicode', true);
  assert.equal(ABOUT_SIDE_BY_SIDE_MIN_COLS, 68);
  assert.equal(ABOUT_LOGO_MIN_COLS, 64);
  const info = fixedInfo();
  for (const cols of [40, 50, 60, 63, 64, 66, 67, 68, 69, 80, 110, 200]) {
    const f = render({ info }, cols);
    for (const l of f.lines) assert.ok(visibleLength(l) <= cols, `${cols}: overflow ${JSON.stringify(stripAnsi(l))}`);
    const titleRow = f.text.findIndex((l) => l.includes('harness-mgr (hm) v9.9.9'));
    const wordRow = f.text.findIndex((l) => l.includes('littledog industries'));
    const hasArt = f.text.some((l) => HALF_BLOCKS.test(l));
    if (cols >= 68) {
      assert.ok(hasArt, `${cols}: portrait`);
      assert.ok(f.text[1].includes('harness-mgr (hm)') && HALF_BLOCKS.test(f.text[1]), `${cols}: portrait beside the title`);
    } else if (cols >= 64) {
      assert.ok(hasArt, `${cols}: portrait`);
      assert.ok(wordRow < titleRow, `${cols}: portrait stacked above the details`);
      assert.ok(!HALF_BLOCKS.test(f.text[titleRow]));
    } else {
      assert.ok(!hasArt, `${cols}: no portrait`);
      assert.ok(f.text.some((l) => l.includes('by littledog industries')), `${cols}: wordmark`);
      assert.equal(f.meta.animated, false);
    }
  }
});

test('#733 layout: ASCII mode and NO_COLOR use the ASCII portrait with no escapes or OSC 8', () => {
  const info = fixedInfo();
  useMode('ascii', true);
  let f = render({ info, focusedLink: 'docs' }, 110);
  for (const l of f.text) assert.match(l, /^[\x20-\x7e]*$/, `non-ASCII: ${l}`);
  assert.ok(f.text.some((l) => l.includes('(o)')));
  assert.doesNotMatch(f.raw, /\x1b\]8;/);
  assert.ok(f.text.some((l) => l.includes('>Docs')), 'ASCII focus marker');
  assert.equal(f.meta.animated, false);

  useMode('unicode', false);
  f = render({ info, focusedLink: 'docs' }, 110);
  assert.doesNotMatch(f.raw, /\x1b/, 'NO_COLOR: zero escape sequences');
  assert.ok(f.text.some((l) => l.includes('(o)')));
  assert.ok(f.text.some((l) => l.includes('▸Docs')), 'focus stays visible without color');
  assert.equal(f.meta.animated, false);
});

test('#733 layout: OSC 8 wraps each link with color on and leaves widths unchanged', () => {
  useMode('unicode', true);
  const info = fixedInfo();
  for (const cols of [60, 66, 110]) {
    const f = render({ info }, cols);
    const targets = [...f.raw.matchAll(OSC8_OPEN)].map((m) => m[0].slice(5, -1));
    for (const l of getAboutLinks(info)) assert.ok(targets.includes(l.url), `${cols}: OSC 8 for ${l.id}`);
    for (const line of f.lines) assert.ok(visibleLength(line) <= cols);
    assert.equal((f.raw.match(/\x1b\]8;;\x07/g) || []).length, targets.length, 'every OSC 8 link is closed');
  }
  // A narrow value column wraps a URL; every wrapped piece links to the same target.
  const narrow = render({ info: fixedInfo({ repo: 'https://github.com/littledog-inds/a-very-long-repository-name-that-wraps' }) }, 40);
  const repoHits = narrow.meta.links.filter((l) => l.id === 'repo');
  assert.ok(repoHits.length >= 2);
  assert.equal(new Set(repoHits.map((h) => h.row)).size, repoHits.length);
});

test('#733 layout: color depth falls back to 256 colors', () => {
  useMode('unicode', true);
  const f = render({ info: fixedInfo() }, 110, 40, { colorDepth: '256' });
  assert.match(f.raw, /48;5;23m/);
  assert.doesNotMatch(f.raw, /48;2;5;57;66/);
});

// ---------------------------------------------------------------- reduced motion

test('#733 motion: reducedMotion pins the static frame and reports no animation', () => {
  useMode('unicode', true);
  const info = fixedInfo();
  const still = render({ info, animTick: 0 }, 110, 40, { reducedMotion: true });
  assert.equal(still.meta.animated, false);
  for (let t = 0; t < ABOUT_LOGO_CYCLE; t++) {
    assert.equal(render({ info, animTick: t }, 110, 40, { reducedMotion: true }).raw, still.raw, `tick ${t}`);
  }
  const moving = render({ info, animTick: 18 }, 110, 40);
  assert.equal(moving.meta.animated, true);
  assert.notEqual(moving.raw, render({ info, animTick: 15 }, 110, 40).raw);
});

test('#733 motion: no animation once the portrait is scrolled out of view', () => {
  useMode('unicode', true);
  const info = fixedInfo();
  assert.equal(render({ info, scroll: 0 }, 66, 12).meta.animated, true);
  assert.equal(render({ info, scroll: 99 }, 66, 12).meta.animated, false);
});

// ---------------------------------------------------------------- animator

function fakeClock() {
  const timers = new Map();
  let next = 1;
  return {
    timers,
    setIntervalFn: (fn, ms) => {
      const id = next++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearIntervalFn: (id) => timers.delete(id),
    fire: () => [...timers.values()].forEach((t) => t.fn()),
  };
}

test('#733 animator: starts once, repaints only on visible changes, and stops on close', () => {
  const clock = fakeClock();
  const state = { aboutModal: { animTick: 0 } };
  let repaints = 0;
  let scheduled = 0;
  const anim = createAboutAnimator({
    state,
    repaint: () => repaints++,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    schedule: (start) => {
      scheduled++;
      start();
    },
  });
  assert.equal(anim.running, false);
  anim.sync(true);
  anim.sync(true);
  assert.equal(clock.timers.size, 1, 'one timer, however often a frame paints');
  assert.equal(scheduled, 1);
  assert.equal([...clock.timers.values()][0].ms, 250, 'low FPS');

  for (let i = 0; i < ABOUT_LOGO_CYCLE; i++) clock.fire();
  assert.equal(state.aboutModal.animTick, 0, 'a full cycle wraps');
  assert.ok(repaints > 0 && repaints < ABOUT_LOGO_CYCLE, `idle ticks skip the repaint (${repaints})`);

  anim.sync(false);
  assert.equal(anim.running, false);
  assert.equal(clock.timers.size, 0, 'closing clears the timer on the next paint');
  anim.stop();

  anim.sync(true);
  state.aboutModal = null;
  clock.fire();
  assert.equal(clock.timers.size, 0, 'a tick after close stops the timer itself');
});

test('#733 animator: advanceAboutAnimation is a no-op without an open modal', () => {
  assert.equal(advanceAboutAnimation({ aboutModal: null }), false);
  const state = { aboutModal: { animTick: 17 } };
  assert.equal(advanceAboutAnimation(state), true, 'tick 18 blinks');
  assert.equal(state.aboutModal.animTick, 18);
});

// ---------------------------------------------------------------- TUI wiring

function harness({ cols = 110, rows = 32 } = {}) {
  const state = createInitialTuiState({});
  const calls = { opened: [], notices: [] };
  const runtime = { lastCols: cols, lastRows: rows, lastHitMap: {}, exited: false, pendingReleaseNotesReqId: 0 };
  const core = {
    stdout: { columns: cols, rows },
    render: () => {},
    setNotice: (level, text) => calls.notices.push({ level, text }),
    copyTextToClipboard: () => {},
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
    checkSelfUpdate: async () => null,
    loadConfig: () => state.config,
  };
  const actions = { ...createTuiActions({ state, runtime, services, core }) };
  const ctx = { state, runtime, services, core, actions, actionMenu: { openActionMenu: () => {}, confirmDedupeSelection: () => {} } };
  const press = createKeypressHandler(ctx);
  const frame = () => {
    const hitMap = { modalItems: [], tabs: [], rows: [], topChips: [], filterPills: [], filterPillArrows: [], settingsCategories: [] };
    const out = renderFrame(state, cols, rows, hitMap);
    runtime.lastHitMap = hitMap;
    return { lines: out.split('\n'), hitMap };
  };
  const key = async (str, name = str, extra = {}) => {
    await press(str, { name, ...extra });
    await new Promise((r) => setImmediate(r));
    frame();
  };
  const click = (col, row) => createMouseHandler(ctx)({ btn: 0, col, row });
  return { state, runtime, calls, actions, frame, key, click };
}

test('#733 TUI: render publishes link hit boxes and the animation flag', () => {
  useMode('unicode', true);
  const h = harness();
  h.actions.openAboutModal();
  let { hitMap, lines } = h.frame();
  assert.equal(hitMap.aboutAnimated, true);
  assert.deepEqual(hitMap.aboutLinkHits.map((l) => l.id), ['repo', 'docs', 'issues', 'org']);
  for (const hit of hitMap.aboutLinkHits) {
    // The hit box covers exactly the URL text on screen (1-based columns and rows).
    const plain = stripAnsi(lines[hit.row - 1]);
    const shown = [...plain].slice(hit.startCol - 1, hit.endCol).join('');
    assert.ok(hit.url.replace(/^https:\/\//, '').startsWith(shown), `${hit.id}: ${shown}`);
    assert.ok(hit.startCol >= hitMap.aboutBounds.startCol && hit.endCol <= hitMap.aboutBounds.endCol);
  }

  h.state.effectiveUi = { ...getEffectiveUi(h.state), reducedMotion: true };
  ({ hitMap } = h.frame());
  assert.equal(hitMap.aboutAnimated, false, 'reducedMotion: zero animation timer');

  h.state.aboutModal = null;
  ({ hitMap } = h.frame());
  assert.equal(hitMap.aboutAnimated, undefined, 'closed modal: zero animation timer');
});

for (const [cols, rows] of [[110, 32], [66, 40], [60, 24]]) {
  test(`#733 TUI: clicking each link at ${cols}x${rows} opens it and keeps About open`, async () => {
    useMode('unicode', true);
    const h = harness({ cols, rows });
    h.actions.openAboutModal();
    h.frame();
    h.state.mouseEnabled = true;
    const hits = h.runtime.lastHitMap.aboutLinkHits;
    assert.ok(hits.length >= 4);
    for (const hit of hits) {
      await h.click(hit.endCol, hit.row);
      assert.equal(h.calls.opened.at(-1), hit.url);
      assert.equal(h.state.aboutModal?.focusedLink, hit.id);
      h.frame();
    }
    assert.ok(h.calls.notices.every((n) => n.level === 'info'));
    // A click inside the box that misses every link neither opens nor closes.
    const before = h.calls.opened.length;
    const hit = h.runtime.lastHitMap.aboutLinkHits[0];
    await h.click(hit.startCol - 2, hit.row);
    assert.equal(h.calls.opened.length, before);
    assert.equal(getTopActiveModal(h.state), 'about');
  });
}

test('#733 TUI: Tab / Shift+Tab cycle link focus and Enter opens the focused link', async () => {
  useMode('unicode', true);
  const h = harness();
  h.actions.openAboutModal();
  h.frame();
  const ids = getFocusableAboutLinkIds(h.state.aboutModal.info);
  for (const id of [...ids, ids[0]]) {
    await h.key('\t', 'tab');
    assert.equal(h.state.aboutModal.focusedLink, id);
  }
  await h.key('\x1b[Z', 'tab', { shift: true });
  assert.equal(h.state.aboutModal.focusedLink, ids.at(-1), 'Shift+Tab wraps backwards');
  await h.key('\r', 'return');
  assert.equal(h.calls.opened.at(-1), h.state.aboutModal.info.org);
  assert.equal(getTopActiveModal(h.state), 'about', 'Enter on a link keeps About open');
  assert.ok(stripAnsi(h.frame().lines.join('\n')).includes(stripAnsi(`${theme.keyCap('Enter')} open`)));

  const fresh = harness();
  fresh.actions.openAboutModal();
  fresh.frame();
  await fresh.key('\x1b[Z', 'tab', { shift: true });
  assert.equal(fresh.state.aboutModal.focusedLink, ids.at(-1), 'Shift+Tab from nothing focuses the last link');

  const plain = harness();
  plain.actions.openAboutModal();
  await plain.key('\r', 'return');
  assert.equal(plain.state.aboutModal, null, 'Enter with no focused link still closes');
  assert.equal(plain.calls.opened.length, 0);
});

test('#733 TUI: Tab scrolls a short modal so the focused link is visible', async () => {
  useMode('unicode', true);
  const h = harness({ cols: 66, rows: 18 });
  h.actions.openAboutModal();
  h.frame();
  const ids = getFocusableAboutLinkIds(h.state.aboutModal.info);
  for (const id of ids) {
    await h.key('\t', 'tab');
    const { aboutLinkRows, aboutListH } = h.runtime.lastHitMap;
    const row = aboutLinkRows[id];
    const scroll = h.state.aboutModal.scroll;
    assert.ok(row >= scroll && row < scroll + aboutListH, `${id} row ${row} outside ${scroll}+${aboutListH}`);
    assert.ok(h.runtime.lastHitMap.aboutLinkHits.some((l) => l.id === id), `${id} clickable on screen`);
  }
  // Back to the first link scrolls up again.
  await h.key('\t', 'tab');
  assert.ok(h.state.aboutModal.scroll <= h.runtime.lastHitMap.aboutLinkRows[ids[0]]);
});

test('#733 TUI: Enter does not open a focused link that is scrolled off screen', async () => {
  useMode('unicode', true);
  const h = harness({ cols: 66, rows: 18 });
  h.actions.openAboutModal();
  h.frame();
  await h.key('\t', 'tab');
  assert.equal(h.state.aboutModal.focusedLink, 'repo');
  assert.ok(stripAnsi(h.frame().lines.join('\n')).includes(stripAnsi(`${theme.keyCap('Enter')} open`)));
  await h.key('', 'end');
  assert.ok(!h.runtime.lastHitMap.aboutLinkHits.some((l) => l.id === 'repo'), 'repo is off screen');
  assert.ok(stripAnsi(h.frame().lines.join('\n')).includes(stripAnsi(`${theme.keyCap('Tab')} links`)), 'footer offers link focus');
  await h.key('\r', 'return');
  assert.equal(h.calls.opened.length, 0);
  assert.equal(h.state.aboutModal, null, 'Enter falls back to closing');
});

test('#733 TUI: [o] and link activation refuse a non-https URL', async () => {
  const h = harness();
  h.actions.openAboutModal();
  h.state.aboutModal.info.homepage = 'file:///etc/passwd';
  await h.key('o');
  assert.equal(h.calls.opened.length, 0);
  assert.equal(h.calls.notices.at(-1).level, 'warn');
  h.actions.openAboutLink('nope');
  assert.equal(h.calls.opened.length, 0);
});

// ---------------------------------------------------------------- cross-platform opener

for (const [platform, isWsl, cmd] of [
  ['darwin', false, /^open$/],
  ['linux', false, /^xdg-open$/],
  ['linux', true, /^wslview$/],
  ['win32', false, /^C:\\Windows\\explorer\.exe$/i],
]) {
  test(`#733 opener: an About link spawns without a shell on ${platform}${isWsl ? ' (WSL)' : ''}`, () => {
    const url = toSafeHttpsUrl(fixedInfo().issues);
    assert.ok(url);
    const spec = buildOpenExternalInvocation(url, false, {
      platform,
      isWsl,
      env: { SystemRoot: 'C:\\Windows', PATH: '/usr/bin' },
      fs: { statSync: () => ({ isFile: () => true, isDirectory: () => false }), existsSync: () => true },
    });
    assert.ok(spec, 'an opener is resolved');
    assert.match(spec.cmd, cmd);
    assert.deepEqual(spec.args, [url], 'the URL is one argv entry, never part of a command string');
    assert.equal(spec.spawnOptions.shell, false);
  });
}
});

describe('tui-about-modal-482', () => {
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
});
