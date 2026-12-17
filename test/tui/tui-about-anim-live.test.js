// #733: the live TUI animates the About portrait only while About is open and motion is allowed.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate home/config/cache before the app modules load.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-733-env-'));
const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'HM_CONFIG_DIR', 'HM_CACHE_DIR'];
const SAVED = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
for (const d of ['home', 'config', 'cache']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
Object.assign(process.env, {
  HOME: path.join(ROOT, 'home'),
  USERPROFILE: path.join(ROOT, 'home'),
  APPDATA: ROOT,
  LOCALAPPDATA: ROOT,
  XDG_CONFIG_HOME: ROOT,
  XDG_CACHE_HOME: path.join(ROOT, 'cache'),
  HM_CONFIG_DIR: path.join(ROOT, 'config'),
  HM_CACHE_DIR: path.join(ROOT, 'cache'),
});

const [{ DEFAULT_CONFIG }, { runTui }, { getTopActiveModal }, ansi] = await Promise.all([
  import('../../src/config.js'),
  import('../../src/tui.js'),
  import('../../src/tui/state.js'),
  import('../../src/ansi.js'),
]);
const prevColor = ansi.isColorEnabled();
const prevIcons = ansi.getIconMode();

after(() => {
  for (const [k, v] of Object.entries(SAVED)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  ansi.setColorEnabled(prevColor);
  ansi.setIconMode(prevIcons);
  rmTemp(ROOT);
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
