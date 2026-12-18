import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate module-level HOME / LOCALAPPDATA / XDG_CACHE_HOME before importing modules
// that snapshot user cache/home paths at load time (self-update.js, sessions.js, tui/modals.js).
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-unit-cov-env-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });

after(() => {
  rmTemp(ISOLATED_ROOT);
});

async function importWithIsolatedEnv(loader) {
  const overrides = {
    HOME: ISOLATED_HOME,
    USERPROFILE: ISOLATED_HOME,
    LOCALAPPDATA: ISOLATED_LOCAL,
    XDG_CONFIG_HOME: ISOLATED_LOCAL,
    XDG_CACHE_HOME: ISOLATED_LOCAL,
  };
  const saved = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, Object.hasOwn(process.env, k) ? process.env[k] : undefined);
    process.env[k] = v;
  }
  try {
    return await loader();
  } finally {
    for (const [k, prev] of saved.entries()) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  }
}

const [
  selfUpdateMod,
  sessionsMod,
  wslMod,
  archMod,
  processesMod,
  desktopMod,
  updaterMod,
  platformMod,
  modalsMod,
  renderMod,
  paletteMod,
  doctorMod,
  ecosystemMod,
  ansiMod,
] = await importWithIsolatedEnv(() =>
  Promise.all([
    import('../../src/self-update.js'),
    import('../../src/sessions.js'),
    import('../../src/wsl.js'),
    import('../../src/arch.js'),
    import('../../src/processes.js'),
    import('../../src/desktop.js'),
    import('../../src/updater.js'),
    import('../../src/platform.js'),
    import('../../src/tui/modals.js'),
    import('../../src/tui/render.js'),
    import('../../src/tui/palette.js'),
    import('../../src/tui/doctor.js'),
    import('../../src/tui/ecosystem.js'),
    import('../../src/ansi.js'),
  ])
);

const {
  HM_GITHUB_REPO,
  HM_RELEASES_URL,
  getRepoRoot,
  readAppVersionFresh,
  getAppVersion,
  isGitCheckout,
  checkSelfUpdate,
} = selfUpdateMod;

const {
  quoteShellArg,
  formatManualResumeCommand,
  attachDiskFootprints,
  pruneHarnessCache,
  scanRecentSessions,
  LINUX_TERMINAL_CANDIDATES,
  buildTerminalLaunchArgs,
  detectLinuxTerminalEmulator,
  openSessionInTerminal,
} = sessionsMod;

const { formatRelativeAge, getWslHarnessStatus } = wslMod;
const {
  getHostArch,
  readPeArch,
  readElfArch,
  hasLinuxX64Emulation,
  inspectShebangRuntime,
  readShebangRuntime,
  readNativeBinaryArch,
  normalizeAppxArch,
  detectHarnessArch,
  evaluateArchMatch,
} = archMod;
const {
  buildDynamicProcessRegistry,
  attachProcessInfo,
  isLinuxZedEditorProcess,
} = processesMod;
const {
  DESKTOP_CATALOG,
  isUsrSbinMerged,
  isLinuxZedEditorBinary,
  selectLinuxDesktopEntry,
  attachDesktopApps,
  launchDesktopApp,
} = desktopMod;
const {
  formatBytes,
  cleanLeftoverArtifacts,
  buildSafeCmdBatchArgs,
  wrapBashPipefail,
  enforceBashPipefail,
  validateUserPathDir,
  resolveWindowsNpmNodeShim,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  runStreamingCommand,
  updateHostHarness,
  installDiscoverHarness,
  updateWslHarness,
  repairHostHarness,
  runNativeDoctor,
  fixHarnessArch,
  removeInstallAction,
} = updaterMod;
const {
  IS_WIN,
  IS_MAC,
  getPlatformLabel,
  getConfigDir,
  getCacheDir,
  normalizeFsPath,
  copyToClipboard,
  copyToClipboardAsync,
  openExternalTarget,
} = platformMod;
const {
  renderCenteredOverlay,
  buildActionMenuModal,
  buildDedupePickerModal,
  buildConfirmModal,
  buildThemeModal,
  buildProcessesModal,
  renderTextModal,
  compositeToastPill,
  buildNoticesModal,
  renderLogModal,
} = modalsMod;
const { buildHelpOverlay } = renderMod;
const {
  fuzzyScore,
  fuzzyMatchPositions,
  filterPaletteItems,
  createCommandPaletteState,
  buildCommandPaletteItems,
  buildCommandPaletteModal,
  handleCommandPaletteKey,
  handleCommandPalettePaste,
} = paletteMod;
const {
  DOCTOR_FILTERS,
  DOCTOR_SORTS,
  filterDoctorItemsByCategory,
  getDoctorDisplayItems,
  buildDoctorMasterPanel,
  buildDoctorInspectorPanel,
} = doctorMod;
const {
  ECOSYSTEM_SECTIONS,
  ECOSYSTEM_SORTS,
  getEcosystemHarnesses,
  getEcosystemItems,
  buildEcosystemSectionRail,
  buildEcosystemMasterPanel,
  buildEcosystemInspectorPanel,
  buildEcosystemActionMenu,
} = ecosystemMod;
const { stripAnsi, visibleLength } = ansiMod;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const ISOLATED_SELF_UPDATE_CACHE = path.join(ISOLATED_LOCAL, 'harness-mgr', 'self-update-cache.json');

function makeTempDir(prefix = 'hm-unit-cov-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withTempDir(fn, prefix = 'hm-unit-cov-') {
  const tmp = makeTempDir(prefix);
  try {
    return fn(tmp);
  } finally {
    rmTemp(tmp);
  }
}

async function withTempDirAsync(fn, prefix = 'hm-unit-cov-') {
  const tmp = makeTempDir(prefix);
  try {
    return await fn(tmp);
  } finally {
    rmTemp(tmp);
  }
}

function buildSyntheticPe(machineCode, opts = {}) {
  const peOffset = opts.peOffset ?? 0x80;
  const totalSize = opts.totalSize ?? peOffset + 8;
  const buf = Buffer.alloc(totalSize, 0);
  if (opts.validMz !== false && totalSize >= 2) {
    buf[0] = 0x4d;
    buf[1] = 0x5a;
  }
  if (totalSize >= 64) {
    buf.writeUInt32LE(peOffset, 0x3c);
  }
  if (opts.validPe !== false && peOffset >= 0 && peOffset + 6 <= totalSize) {
    buf[peOffset] = 0x50;
    buf[peOffset + 1] = 0x45;
    buf[peOffset + 2] = 0x00;
    buf[peOffset + 3] = 0x00;
    buf.writeUInt16LE(machineCode, peOffset + 4);
  }
  return buf;
}

function buildSyntheticElf(machineCode, opts = {}) {
  const size = opts.size ?? 64;
  const buf = Buffer.alloc(size, 0);
  if (opts.validMagic !== false && size >= 4) {
    buf[0] = 0x7f;
    buf[1] = 0x45;
    buf[2] = 0x4c;
    buf[3] = 0x46;
  }
  if (size >= 20) {
    const bigEndian = Boolean(opts.bigEndian);
    buf[5] = bigEndian ? 2 : 1;
    if (bigEndian) buf.writeUInt16BE(machineCode, 18);
    else buf.writeUInt16LE(machineCode, 18);
  }
  return buf;
}

function buildSyntheticMachO(cpuType, { is64 = true } = {}) {
  const buf = Buffer.alloc(32, 0);
  buf.writeUInt32BE(is64 ? 0xcffaedfe : 0xcefaedfe, 0);
  buf.writeUInt32LE(cpuType >>> 0, 4);
  return buf;
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. src/self-update.js
// ═════════════════════════════════════════════════════════════════════════════

test('self-update: metadata exports match package.json and repo layout', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(HM_GITHUB_REPO, 'littledog-inds/harness-mgr');
  assert.equal(HM_RELEASES_URL, `https://github.com/${HM_GITHUB_REPO}/releases/latest`);
  assert.equal(getRepoRoot(), REPO_ROOT);
  assert.equal(readAppVersionFresh(), pkg.version);
  assert.equal(getAppVersion(), pkg.version);
  assert.equal(typeof isGitCheckout(), 'boolean');
});

function clearProxyEnvForTest() {
  const saved = new Map();
  for (const key of Object.keys(process.env)) {
    if (/^(?:https?|all|no)_proxy$/i.test(key)) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  return () => {
    for (const [key, val] of saved.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  };
}

test('self-update: checkSelfUpdate handles newer release, fresh cache hit, and force refresh', async () => {
  const origFetch = globalThis.fetch;
  const restoreProxyEnv = clearProxyEnvForTest();
  let fetchCalls = 0;
  let seenHeaders = null;
  try {
    globalThis.fetch = async (url, init) => {
      fetchCalls++;
      seenHeaders = init?.headers || null;
      assert.ok(String(url).includes(HM_GITHUB_REPO));
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            tag_name: 'v99.2.3-rc.1',
            html_url: `https://github.com/${HM_GITHUB_REPO}/releases/tag/v99.2.3-rc.1`,
            published_at: '2026-12-01T15:30:00Z',
          };
        },
      };
    };

    const fresh = await checkSelfUpdate({ force: true });
    assert.equal(fetchCalls, 1);
    assert.equal(fresh.latestVersion, '99.2.3-rc.1');
    assert.equal(fresh.updateAvailable, true);
    assert.equal(fresh.releaseUrl, `https://github.com/${HM_GITHUB_REPO}/releases/tag/v99.2.3-rc.1`);
    assert.equal(fresh.publishedAt, '2026-12-01');
    assert.equal(fresh.cached, false);
    assert.ok(seenHeaders?.['User-Agent']?.startsWith('harness-mgr/'));
    assert.equal(seenHeaders?.Accept, 'application/vnd.github+json');

    // Subsequent non-forced call must read isolated temp cache without touching network
    globalThis.fetch = async () => {
      throw new Error('fetch must not be called on fresh cache hit');
    };
    const cached = await checkSelfUpdate({ force: false });
    assert.equal(cached.cached, true);
    assert.equal(cached.latestVersion, '99.2.3-rc.1');
    assert.equal(cached.updateAvailable, true);
    assert.equal(cached.publishedAt, '2026-12-01');
  } finally {
    globalThis.fetch = origFetch;
    restoreProxyEnv();
  }
});

test('self-update: checkSelfUpdate sanitizes untrusted URLs/tags and handles older/error/offline responses', async () => {
  const origFetch = globalThis.fetch;
  const restoreProxyEnv = clearProxyEnvForTest();
  try {
    // Older version + non-GitHub URL + invalid date
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          tag_name: 'v0.0.1',
          html_url: 'https://evil.example.com/hijack',
          published_at: 'not-a-date',
        };
      },
    });
    const older = await checkSelfUpdate({ force: true });
    assert.equal(older.latestVersion, '0.0.1');
    assert.equal(older.updateAvailable, false);
    assert.equal(older.releaseUrl, HM_RELEASES_URL);
    assert.equal(older.publishedAt, null);

    // Credentialed URL & invalid semver tag
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          tag_name: 'release-invalid!',
          html_url: 'https://user:pass@github.com/org/repo/releases/latest',
          published_at: '2026-12-05',
        };
      },
    });
    const invalid = await checkSelfUpdate({ force: true });
    assert.equal(invalid.latestVersion, null);
    assert.equal(invalid.updateAvailable, false);
    assert.equal(invalid.releaseUrl, HM_RELEASES_URL);
    assert.equal(invalid.publishedAt, '2026-12-05');

    // HTTP 403 rate limit
    globalThis.fetch = async () => ({ ok: false, status: 403 });
    const httpErr = await checkSelfUpdate({ force: true });
    assert.equal(httpErr.latestVersion, null);
    assert.equal(httpErr.updateAvailable, false);
    assert.equal(httpErr.error, 'GitHub API returned 403');

    // Network failure / offline
    globalThis.fetch = async () => {
      throw new Error('ENOTFOUND');
    };
    const offline = await checkSelfUpdate({ force: true });
    assert.equal(offline.latestVersion, null);
    assert.equal(offline.updateAvailable, false);
    assert.equal(offline.error, 'ENOTFOUND');
  } finally {
    globalThis.fetch = origFetch;
    restoreProxyEnv();
  }
});

test('self-update: checkSelfUpdate ignores expired or corrupt cache files', async () => {
  const origFetch = globalThis.fetch;
  const restoreProxyEnv = clearProxyEnvForTest();
  try {
    fs.mkdirSync(path.dirname(ISOLATED_SELF_UPDATE_CACHE), { recursive: true });
    // Expired cache (> 10 min old)
    fs.writeFileSync(
      ISOLATED_SELF_UPDATE_CACHE,
      JSON.stringify({
        latestVersion: '1.0.0',
        releaseUrl: HM_RELEASES_URL,
        publishedAt: '2025-01-01',
        checkedAt: Date.now() - 20 * 60 * 1000,
      }),
      'utf8'
    );

    let called = 0;
    globalThis.fetch = async () => {
      called++;
      return {
        ok: true,
        status: 200,
        async json() {
          return { tag_name: 'v88.0.0', html_url: HM_RELEASES_URL, published_at: '2026-12-02' };
        },
      };
    };
    const res = await checkSelfUpdate({ force: false });
    assert.equal(called, 1);
    assert.equal(res.cached, false);
    assert.equal(res.latestVersion, '88.0.0');

    // Corrupt JSON cache
    fs.writeFileSync(ISOLATED_SELF_UPDATE_CACHE, '{corrupt json', 'utf8');
    const res2 = await checkSelfUpdate({ force: false });
    assert.equal(called, 2);
    assert.equal(res2.cached, false);
    assert.equal(res2.latestVersion, '88.0.0');
  } finally {
    globalThis.fetch = origFetch;
    restoreProxyEnv();
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. src/sessions.js + formatRelativeAge / getWslHarnessStatus (src/wsl.js)
// ═════════════════════════════════════════════════════════════════════════════

test('wsl helpers: formatRelativeAge covers invalid, just now, minutes, hours, days, weeks', () => {
  const now = Date.now();
  assert.equal(formatRelativeAge(null), '');
  assert.equal(formatRelativeAge(undefined), '');
  assert.equal(formatRelativeAge(0), '');
  assert.equal(formatRelativeAge(now + 10_000), 'just now');
  assert.equal(formatRelativeAge(now - 15_000), 'just now');
  assert.equal(formatRelativeAge(now - 5 * 60_000), '5m ago');
  assert.equal(formatRelativeAge(now - 59 * 60_000), '59m ago');
  assert.equal(formatRelativeAge(now - 3 * 3600_000), '3h ago');
  assert.equal(formatRelativeAge(now - 2 * 86400_000), '2d ago');
  assert.equal(formatRelativeAge(now - 14 * 86400_000), '14d ago');

  assert.equal(getWslHarnessStatus({ installedVersion: '1.0.0' }, null), 'unknown');
  assert.equal(getWslHarnessStatus({ installedVersion: '1.0.0' }, { latestSource: { type: 'none' } }), 'managed');
  assert.equal(getWslHarnessStatus({ installedVersion: '1.0.0' }, { latestVersion: null }), 'unknown');
  assert.equal(getWslHarnessStatus({ installedVersion: 'invalid' }, { latestVersion: '2.0.0' }), 'unknown');
  assert.equal(getWslHarnessStatus({ installedVersion: '1.0.0' }, { latestVersion: '2.0.0' }), 'outdated');
  assert.equal(getWslHarnessStatus({ installedVersion: '2.0.0' }, { latestVersion: '2.0.0' }), 'up-to-date');
  assert.equal(getWslHarnessStatus({ installedVersion: '2.1.0' }, { latestVersion: '2.0.0' }), 'ahead');
});

test('sessions: quoteShellArg & formatManualResumeCommand quote POSIX and PowerShell safely', () => {
  // POSIX quoting
  assert.equal(quoteShellArg('abc-123_./:', 'linux'), 'abc-123_./:');
  assert.equal(quoteShellArg('', 'linux'), "''");
  assert.equal(quoteShellArg("it's $HOME; rm -rf", 'linux'), "'it'\\''s $HOME; rm -rf'");
  assert.equal(quoteShellArg('line1\nline2\r\\q\'', 'linux'), "$'line1\\nline2\\r\\\\q\\''");
  assert.equal(quoteShellArg('nul\0byte', 'linux'), 'nulbyte');

  // Windows PowerShell quoting
  assert.equal(quoteShellArg('C:\\Users\\dev', 'win32'), 'C:\\Users\\dev');
  assert.equal(quoteShellArg("it's $env:PATH", 'win32'), "'it''s $env:PATH'");
  assert.equal(quoteShellArg('a\r\nb\rc\nd', 'win32'), `('a' + "\`r\`n" + 'b' + "\`r" + 'c' + "\`n" + 'd')`);
  assert.equal(
    quoteShellArg('\u2018smart\u2019\u201A\u201B', 'win32'),
    "('' + [char]0x2018 + 'smart' + [char]0x2019 + [char]0x201A + [char]0x201B)"
  );

  // formatManualResumeCommand
  assert.equal(
    formatManualResumeCommand('claude', ['--resume', 'sess-1'], { platform: 'linux' }),
    'claude --resume sess-1'
  );
  assert.equal(
    formatManualResumeCommand('claude', ['--resume', 'id with space'], {
      platform: 'linux',
      cwd: '/tmp/my proj',
    }),
    "cd '/tmp/my proj' && claude --resume 'id with space'"
  );
  assert.equal(
    formatManualResumeCommand('codex', ['resume', 'abc 123'], { platform: 'win32' }),
    "& codex resume 'abc 123'"
  );
  assert.equal(
    formatManualResumeCommand('-weird', ['a'], { platform: 'win32', cwd: 'C:\\my dir\\repo' }),
    "Set-Location -LiteralPath 'C:\\my dir\\repo'; & '-weird' a"
  );
});

test('sessions: buildTerminalLaunchArgs and detectLinuxTerminalEmulator handle all terminal specs', () => {
  assert.deepEqual(buildTerminalLaunchArgs('kitty', 'claude', ['--resume', '1'], '/work'), [
    '--directory',
    '/work',
    '--',
    'claude',
    '--resume',
    '1',
  ]);
  assert.deepEqual(buildTerminalLaunchArgs('alacritty', 'claude', ['a'], '/work'), [
    '--working-directory',
    '/work',
    '-e',
    'claude',
    'a',
  ]);
  assert.deepEqual(buildTerminalLaunchArgs('wezterm', 'claude', [], '/work'), ['start', '--cwd', '/work', '--', 'claude']);
  assert.deepEqual(buildTerminalLaunchArgs('gnome-terminal', 'claude', ['x'], '/work'), [
    '--working-directory=/work',
    '--',
    'claude',
    'x',
  ]);
  assert.deepEqual(buildTerminalLaunchArgs('konsole', 'claude', [], '/work'), ['--workdir', '/work', '-e', 'claude']);
  assert.deepEqual(buildTerminalLaunchArgs('foot', 'claude', [], '/work'), ['--working-directory', '/work', '--', 'claude']);
  assert.deepEqual(buildTerminalLaunchArgs('ghostty', 'claude', ['--resume']), ['-e', 'claude', '--resume']);
  assert.deepEqual(buildTerminalLaunchArgs('xterm', 'claude', ['--resume']), ['-e', 'claude', '--resume']);
  assert.deepEqual(buildTerminalLaunchArgs('kitty', 'claude', []), ['--', 'claude']);

  assert.ok(LINUX_TERMINAL_CANDIDATES.includes('kitty'));
  assert.ok(LINUX_TERMINAL_CANDIDATES.includes('xterm'));

  // Headless (no DISPLAY/WAYLAND_DISPLAY) -> null
  assert.equal(detectLinuxTerminalEmulator({ env: { PATH: '/usr/bin' } }), null);

  // Mocked fs detecting alacritty on PATH
  const mockFs = {
    statSync: (p) => ({ isFile: () => p === '/usr/local/bin/alacritty' }),
    accessSync: (p) => {
      if (p !== '/usr/local/bin/alacritty') throw new Error('EACCES');
    },
  };
  const found = detectLinuxTerminalEmulator({
    env: { DISPLAY: ':0', PATH: '/usr/bin:/usr/local/bin' },
    fs: mockFs,
  });
  assert.deepEqual(found, { name: 'alacritty', path: '/usr/local/bin/alacritty' });

  // No matching binaries -> null
  assert.equal(
    detectLinuxTerminalEmulator({
      env: { WAYLAND_DISPLAY: 'wayland-0', PATH: '/empty' },
      fs: { statSync: () => ({ isFile: () => false }), accessSync: () => {} },
    }),
    null
  );
});

test('sessions: openSessionInTerminal handles inline, Windows batch/wt.exe, Linux GUI/headless, and macOS paths', () => {
  assert.deepEqual(openSessionInTerminal(null), { ok: false, error: 'No resume command available' });

  withTempDir((tmp) => {
    const sess = { resumeCmd: { cmd: 'claude', args: ['--resume', 's1'] }, cwd: tmp };

    // Inline POSIX success + hooks
    const hooks = [];
    const okRes = openSessionInTerminal(sess, {
      platform: 'linux',
      interactive: true,
      onBeforeSpawn: () => hooks.push('before'),
      onAfterSpawn: () => hooks.push('after'),
      spawnSync: (cmd, args, opts) => {
        assert.equal(cmd, 'claude');
        assert.deepEqual(args, ['--resume', 's1']);
        assert.equal(opts.shell, false);
        assert.equal(opts.cwd, tmp);
        return { status: 0, signal: null };
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.mode, 'inline');
    assert.deepEqual(hooks, ['before', 'after']);

    // Inline non-zero exit, signal, spawn error, thrown error
    const failExit = openSessionInTerminal(sess, {
      platform: 'linux',
      interactive: true,
      spawnSync: () => ({ status: 2, signal: null }),
    });
    assert.equal(failExit.ok, false);
    assert.equal(failExit.error, 'Exited with code 2');

    const failSig = openSessionInTerminal(sess, {
      platform: 'linux',
      interactive: true,
      spawnSync: () => ({ status: null, signal: 'SIGINT' }),
    });
    assert.equal(failSig.ok, false);
    assert.equal(failSig.error, 'Terminated by signal SIGINT');

    const failErr = openSessionInTerminal(sess, {
      platform: 'linux',
      interactive: true,
      spawnSync: () => ({ error: new Error('ENOENT'), status: null }),
    });
    assert.equal(failErr.ok, false);
    assert.equal(failErr.error, 'ENOENT');

    // Inline Windows batch shim: rejects unsafe % arg and falls back cleanly on missing cmd.exe
    const customBat = path.join(tmp, 'custom.cmd');
    fs.writeFileSync(customBat, '@echo off\r\necho custom\r\n', 'utf8');
    const unsafeBatch = openSessionInTerminal(
      { resumeCmd: { cmd: customBat, args: ['--resume', '%USERPROFILE%'] } },
      { platform: 'win32', interactive: true, env: { SystemRoot: 'Z:\\Missing' } }
    );
    assert.equal(unsafeBatch.ok, false);
    assert.ok(unsafeBatch.error.includes('Refused to pass session argument'));

    const missingCmd = openSessionInTerminal(
      { resumeCmd: { cmd: customBat, args: ['--resume', 'safe-id'] } },
      {
        platform: 'win32',
        interactive: true,
        env: { SystemRoot: 'Z:\\Missing' },
        fs: {
          statSync: (p) => ({
            isDirectory: () => p === tmp,
            isFile: () => p === customBat,
          }),
          readFileSync: () => '@echo off\r\necho custom\r\n',
        },
      }
    );
    assert.equal(missingCmd.ok, false);
    assert.ok(missingCmd.error.includes('trusted Windows cmd.exe'));

    // Windows detached wt.exe success & no-PID fallback
    let unrefCalled = false;
    const winOk = openSessionInTerminal(sess, {
      platform: 'win32',
      spawn: (bin, args) => {
        assert.equal(bin, 'wt.exe');
        assert.equal(args[0], 'new-tab');
        return { pid: 4321, on() {}, unref() { unrefCalled = true; } };
      },
    });
    assert.deepEqual(winOk, { ok: true, mode: 'terminal', terminal: 'wt.exe' });
    assert.equal(unrefCalled, true);

    const winFail = openSessionInTerminal(sess, {
      platform: 'win32',
      spawn: () => ({ pid: undefined, on() {} }),
    });
    assert.equal(winFail.ok, false);
    assert.equal(winFail.mode, 'inline');
    assert.ok(winFail.error.includes('PowerShell'));

    // Linux headless fallback
    const linuxHeadless = openSessionInTerminal(sess, {
      platform: 'linux',
      env: { PATH: '/usr/bin' },
    });
    assert.equal(linuxHeadless.ok, false);
    assert.equal(linuxHeadless.mode, 'inline');
    assert.ok(linuxHeadless.error.includes('No GUI terminal emulator detected'));

    // Linux GUI launch & non-executable failure
    const linuxGui = openSessionInTerminal(sess, {
      platform: 'linux',
      env: { DISPLAY: ':0', PATH: '/usr/bin' },
      fs: {
        statSync: (p) => ({
          isDirectory: () => p === tmp,
          isFile: () => p === '/usr/bin/kitty',
        }),
        accessSync: () => {},
      },
      spawn: (bin, args) => {
        assert.equal(bin, '/usr/bin/kitty');
        assert.ok(args.includes('--directory'));
        return { pid: 999, on() {}, unref() {} };
      },
    });
    assert.deepEqual(linuxGui, { ok: true, mode: 'terminal', terminal: 'kitty' });

    // macOS SSH fallback, direct terminal launch, and open-app failure cleanup
    const macSsh = openSessionInTerminal(sess, {
      platform: 'darwin',
      env: { SSH_TTY: '/dev/ttys001', PATH: '/usr/bin' },
    });
    assert.equal(macSsh.ok, false);
    assert.equal(macSsh.mode, 'inline');

    const macDirect = openSessionInTerminal(sess, {
      platform: 'darwin',
      env: { PATH: '/opt/homebrew/bin' },
      fs: {
        statSync: (p) => ({
          isDirectory: () => p === tmp,
          isFile: () => p === '/opt/homebrew/bin/wezterm',
        }),
        accessSync: () => {},
      },
      spawn: (bin) => {
        assert.equal(bin, '/opt/homebrew/bin/wezterm');
        return { pid: 777, on() {}, unref() {} };
      },
    });
    assert.deepEqual(macDirect, { ok: true, mode: 'terminal', terminal: 'wezterm' });

    const macOpenFail = openSessionInTerminal(sess, {
      platform: 'darwin',
      env: { PATH: '/usr/bin' },
      fs: {
        statSync: (p) => ({
          isDirectory: () => p === tmp,
          isFile: () => p === '/usr/bin/open',
        }),
        accessSync: (p) => {
          if (p !== '/usr/bin/open') throw new Error('ENOENT');
        },
        existsSync: (p) => p === '/Applications/iTerm.app',
      },
      spawnSync: () => ({ status: 1, signal: null }),
    });
    assert.equal(macOpenFail.ok, false);
    assert.equal(macOpenFail.mode, 'inline');
    assert.ok(macOpenFail.error.includes('Failed to open iTerm'));
  });
});

test('sessions: isolated attachDiskFootprints, pruneHarnessCache, and scanRecentSessions', () => {
  const outsideDir = path.join(ISOLATED_ROOT, 'outside-cache');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'must not be deleted', 'utf8');

  // Populate Claude, Codex, Antigravity, Hermes fixtures inside isolated ISOLATED_HOME
  const claudeStatsig = path.join(ISOLATED_HOME, '.claude', 'statsig');
  const claudeProj = path.join(ISOLATED_HOME, '.claude', 'projects', 'demo-repo');
  fs.mkdirSync(path.join(claudeStatsig, 'nested'), { recursive: true });
  fs.mkdirSync(claudeProj, { recursive: true });
  fs.writeFileSync(path.join(claudeStatsig, 'a.log'), 'x'.repeat(200), 'utf8');
  fs.writeFileSync(path.join(claudeStatsig, 'nested', 'b.log'), 'y'.repeat(100), 'utf8');
  fs.writeFileSync(
    path.join(claudeProj, 'sess-claude-1.jsonl'),
    JSON.stringify({ summary: 'Fix unit coverage tests' }) + '\n',
    'utf8'
  );

  const codexSessDir = path.join(ISOLATED_HOME, '.codex', 'sessions', '2026', '12');
  fs.mkdirSync(codexSessDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexSessDir, 'rollout-11111111-2222-3333-4444-555555555555.jsonl'),
    'not-json\n' + JSON.stringify({ payload: { cwd: '/workspace/app' } }) + '\n',
    'utf8'
  );

  const agyConvDir = path.join(ISOLATED_HOME, '.gemini', 'antigravity-cli', 'brain', 'conv-abcdef1234567890');
  fs.mkdirSync(agyConvDir, { recursive: true });

  const hermesBase = IS_WIN ? path.join(ISOLATED_LOCAL, 'hermes') : path.join(ISOLATED_HOME, '.hermes');
  const hermesSessDir = path.join(hermesBase, 'sessions');
  fs.mkdirSync(hermesSessDir, { recursive: true });
  fs.writeFileSync(path.join(hermesSessDir, 'hermes-run.jsonl'), '{}\n', 'utf8');

  // 1. attachDiskFootprints
  const harnesses = [{ id: 'claude' }, { id: 'unknown-harness' }];
  attachDiskFootprints(harnesses);
  assert.ok(harnesses[0].dataBytes >= 300);
  assert.ok(harnesses[0].cacheBytes >= 300);
  assert.deepEqual(harnesses[0].cacheDirs, [claudeStatsig]);
  assert.equal(harnesses[1].dataBytes, 0);
  assert.equal(harnesses[1].cacheBytes, 0);
  assert.deepEqual(harnesses[1].cacheDirs, []);

  // 2. scanRecentSessions (all, filtered, limited)
  const allSessions = scanRecentSessions(10);
  assert.equal(allSessions.length, 4);
  const claudeOnly = scanRecentSessions(10, 'claude');
  assert.equal(claudeOnly.length, 1);
  assert.equal(claudeOnly[0].id, 'sess-claude-1');
  assert.equal(claudeOnly[0].title, 'Fix unit coverage tests');

  const codexOnly = scanRecentSessions(10, 'codex');
  assert.equal(codexOnly.length, 1);
  assert.equal(codexOnly[0].id, '11111111-2222-3333-4444-555555555555');
  assert.equal(codexOnly[0].title, '/workspace/app');

  const agyOnly = scanRecentSessions(10, 'agy');
  assert.equal(agyOnly.length, 1);
  assert.ok(agyOnly[0].title.includes('conv-abcdef1'));

  const hermesOnly = scanRecentSessions(10, 'hermes');
  assert.equal(hermesOnly.length, 1);
  assert.equal(hermesOnly[0].resumeCmd, null);

  assert.equal(scanRecentSessions(2).length, 2);

  // 3. pruneHarnessCache: valid cache root succeeds
  const pruneOk = pruneHarnessCache({ cacheDirs: [claudeStatsig] });
  assert.equal(pruneOk.ok, true);
  assert.equal(pruneOk.removedCount, 2);
  assert.ok(pruneOk.freedBytes >= 300);
  assert.deepEqual(fs.readdirSync(claudeStatsig), []);

  // 4. pruneHarnessCache: refuses cache root outside isolated HOME/LOCALAPPDATA
  const pruneOutside = pruneHarnessCache({ cacheDirs: [outsideDir] });
  assert.equal(pruneOutside.ok, false);
  assert.equal(pruneOutside.removedCount, 0);
  assert.ok(pruneOutside.errors[0].error.includes('Skipped redirected or symlinked cache root'));
  assert.equal(fs.readFileSync(path.join(outsideDir, 'keep.txt'), 'utf8'), 'must not be deleted');

  // 5. pruneHarnessCache: refuses symlinked cache root inside HOME when symlinks are permitted
  const linkPath = path.join(ISOLATED_HOME, '.claude', 'symlink-cache');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideDir, linkPath, IS_WIN ? 'junction' : 'dir');
    symlinkCreated = true;
  } catch {}
  if (symlinkCreated) {
    const pruneSym = pruneHarnessCache({ cacheDirs: [linkPath] });
    assert.equal(pruneSym.ok, false);
    assert.equal(pruneSym.removedCount, 0);
    assert.equal(fs.readFileSync(path.join(outsideDir, 'keep.txt'), 'utf8'), 'must not be deleted');
  }

  // 6. pruneHarnessCache: missing dir is safely ignored
  const pruneMissing = pruneHarnessCache({ cacheDirs: [path.join(ISOLATED_HOME, '.claude', 'does-not-exist')] });
  assert.deepEqual(pruneMissing, { ok: true, removedCount: 0, freedBytes: 0, errors: [] });
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. src/arch.js
// ═════════════════════════════════════════════════════════════════════════════

test('arch: readPeArch parses x64, arm64, arm64ec, x86, unknown, and rejects corrupt/non-PE', () => {
  withTempDir((tmp) => {
    const cases = [
      ['x64.exe', buildSyntheticPe(0x8664), 'x64'],
      ['arm64.exe', buildSyntheticPe(0xaa64), 'arm64'],
      ['arm64ec.exe', buildSyntheticPe(0xa641), 'arm64ec'],
      ['x86.exe', buildSyntheticPe(0x014c), 'x86'],
      ['custom.exe', buildSyntheticPe(0x1234), '0x1234'],
      ['short.exe', Buffer.from('MZ'), null],
      ['nonpe.exe', buildSyntheticPe(0x8664, { validMz: false }), null],
      ['badpe.exe', buildSyntheticPe(0x8664, { validPe: false }), null],
      ['zero-off.exe', buildSyntheticPe(0x8664, { peOffset: 0, totalSize: 128 }), null],
      ['huge-off.exe', buildSyntheticPe(0x8664, { peOffset: 2 * 1024 * 1024, totalSize: 128 }), null],
      ['trunc-pe.exe', buildSyntheticPe(0x8664, { peOffset: 0x80, totalSize: 0x82 }), null],
    ];
    for (const [name, buf, expected] of cases) {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, buf);
      assert.equal(readPeArch(p), expected, `PE case ${name}`);
    }
    assert.equal(readPeArch(path.join(tmp, 'missing.exe')), null);
  });
});

test('arch: readElfArch parses LE/BE architectures and rejects corrupt/truncated ELF', () => {
  withTempDir((tmp) => {
    const cases = [
      ['x64.elf', buildSyntheticElf(62), 'x64'],
      ['arm64.elf', buildSyntheticElf(183), 'arm64'],
      ['x86.elf', buildSyntheticElf(3), 'x86'],
      ['arm.elf', buildSyntheticElf(40), 'arm'],
      ['riscv64.elf', buildSyntheticElf(243), 'riscv64'],
      ['unknown.elf', buildSyntheticElf(0x0099), '0x99'],
      ['be-arm64.elf', buildSyntheticElf(183, { bigEndian: true }), 'arm64'],
      ['be-x64.elf', buildSyntheticElf(62, { bigEndian: true }), 'x64'],
      ['trunc.elf', buildSyntheticElf(62, { size: 10 }), null],
      ['nonelf.elf', buildSyntheticElf(62, { validMagic: false }), null],
    ];
    for (const [name, buf, expected] of cases) {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, buf);
      assert.equal(readElfArch(p), expected, `ELF case ${name}`);
    }
    assert.equal(readElfArch(path.join(tmp, 'missing.elf')), null);
  });
});

test('arch: readShebangRuntime, normalizeAppxArch, detectHarnessArch, evaluateArchMatch', () => {
  withTempDir((tmp) => {
    const scripts = [
      ['node.sh', '#!/usr/bin/env node\nconsole.log(1)\n', `js/${process.arch}`],
      ['bun.sh', '#!/usr/bin/env bun\n', `js/${process.arch}`],
      ['deno.sh', '#!/usr/bin/env deno\n', `js/${process.arch}`],
      ['py.sh', '#!/usr/bin/env python3\n', `py/${process.arch}`],
      ['bash.sh', '#!/bin/bash\necho hi\n', 'script'],
      ['sh.sh', '#!/bin/sh\necho hi\n', 'script'],
      ['ruby.sh', '#!/usr/bin/env ruby\n', 'script'],
      ['plain.txt', 'hello world\n', null],
      ['tiny.txt', '#', null],
    ];
    for (const [name, body, expected] of scripts) {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, body, 'utf8');
      assert.equal(readShebangRuntime(p, { pathDirs: [] }), expected, `shebang ${name}`);
    }
    assert.equal(readShebangRuntime(path.join(tmp, 'nope')), null);

    // PATH-resolved runtime binary header inspection (PE / Mach-O / ELF)
    const rtBinDir = path.join(tmp, 'rt-bin');
    fs.mkdirSync(rtBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(rtBinDir, 'node'),
      buildSyntheticMachO(0x0100000c),
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(rtBinDir, 'python3'),
      buildSyntheticElf(0x003e),
      { mode: 0o755 }
    );
    const nodeInfo = inspectShebangRuntime(path.join(tmp, 'node.sh'), {
      platform: 'darwin',
      pathDirs: [rtBinDir],
      fallbackArch: 'x64',
    });
    assert.equal(nodeInfo.arch, 'js/arm64');
    assert.equal(nodeInfo.inspected, true);
    assert.equal(nodeInfo.kind, 'node');
    assert.equal(
      readShebangRuntime(path.join(tmp, 'py.sh'), {
        platform: 'linux',
        pathDirs: [rtBinDir],
        fallbackArch: 'arm64',
      }),
      'py/x64'
    );

    // Linux binfmt_misc x64 emulation capability probe
    assert.equal(hasLinuxX64Emulation({ linuxX64EmulationSupported: true }), true);
    assert.equal(hasLinuxX64Emulation({ linuxX64EmulationSupported: false }), false);
    assert.equal(hasLinuxX64Emulation({ platform: 'darwin' }), false);
    const binfmtDir = path.join(tmp, 'binfmt_misc');
    fs.mkdirSync(binfmtDir, { recursive: true });
    fs.writeFileSync(path.join(binfmtDir, 'status'), 'enabled\n', 'utf8');
    fs.writeFileSync(
      path.join(binfmtDir, 'qemu-x86_64'),
      [
        'enabled',
        'interpreter /usr/bin/qemu-x86_64-static',
        'flags: OCF',
        'offset 0',
        'magic 7f454c4602010100000000000000000002003e00',
        'mask fffffffffffefe00fffffffffffffffffeffffff',
      ].join('\n'),
      'utf8'
    );
    assert.equal(hasLinuxX64Emulation({ platform: 'linux', binfmtDir }), true);
    assert.equal(
      evaluateArchMatch('x64', 'arm64', { platform: 'linux', binfmtDir }).status,
      'emulated'
    );
    fs.writeFileSync(path.join(binfmtDir, 'status'), 'disabled\n', 'utf8');
    assert.equal(hasLinuxX64Emulation({ platform: 'linux', binfmtDir }), false);
    assert.equal(
      evaluateArchMatch('x64', 'arm64', { platform: 'linux', binfmtDir }).status,
      'incompatible'
    );

    // normalizeAppxArch & getHostArch & readNativeBinaryArch
    assert.equal(normalizeAppxArch('ARM64'), 'arm64');
    assert.equal(normalizeAppxArch('aarch64'), 'arm64');
    assert.equal(normalizeAppxArch('AMD64'), 'x64');
    assert.equal(normalizeAppxArch('x86_64'), 'x64');
    assert.equal(normalizeAppxArch('ia32'), 'x86');
    assert.equal(normalizeAppxArch('Neutral'), 'neutral');
    assert.equal(normalizeAppxArch('riscv64'), 'riscv64');
    assert.equal(normalizeAppxArch(''), null);
    assert.ok(typeof getHostArch() === 'string' && getHostArch().length > 0);
    assert.equal(readNativeBinaryArch(null), null);

    // detectHarnessArch: native executable, npm optional dep, packageDir/bin native, pure-js fallback
    assert.equal(detectHarnessArch(null, null), null);
    const nativePath = path.join(tmp, IS_WIN ? 'tool.exe' : 'tool');
    fs.writeFileSync(
      nativePath,
      IS_WIN ? buildSyntheticPe(0xaa64) : IS_MAC ? buildSyntheticMachO(0x0100000c) : buildSyntheticElf(183)
    );
    assert.equal(readNativeBinaryArch(nativePath), 'arm64');
    assert.equal(detectHarnessArch({ path: nativePath }, {}), 'arm64');

    const pkgDir = path.join(tmp, 'node_modules', '@scope', 'mycli');
    const osTag = IS_WIN ? 'win32' : IS_MAC ? 'darwin' : 'linux';
    fs.mkdirSync(path.join(tmp, 'node_modules', '@scope', `mycli-${osTag}-x64`), { recursive: true });
    fs.mkdirSync(pkgDir, { recursive: true });
    const shimPath = path.join(tmp, IS_WIN ? 'mycli.cmd' : 'mycli-wrapper');
    fs.writeFileSync(shimPath, '@echo off\n', 'utf8');
    assert.equal(
      detectHarnessArch({ path: shimPath }, { packageDir: pkgDir, npmPackage: '@scope/mycli', source: 'npm' }),
      'x64'
    );

    // packageDir/bin native binary detection
    const binPkgDir = path.join(tmp, 'node_modules', 'binpkg');
    fs.mkdirSync(path.join(binPkgDir, 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(binPkgDir, 'bin', IS_WIN ? 'runner.exe' : 'runner'),
      IS_WIN
        ? buildSyntheticPe(0x014c)
        : IS_MAC
          ? buildSyntheticMachO(0x00000007, { is64: false })
          : buildSyntheticElf(3)
    );
    const binShim = path.join(tmp, IS_WIN ? 'binpkg.cmd' : 'binpkg');
    fs.writeFileSync(binShim, 'wrapper', 'utf8');
    assert.equal(
      detectHarnessArch({ path: binShim }, { packageDir: binPkgDir, npmPackage: 'binpkg', source: 'npm' }),
      'x86'
    );

    // Pure JS fallback when no native optional dep exists and PATH has no inspectable node binary
    const pureShim = path.join(tmp, IS_WIN ? 'pure.cmd' : 'pure');
    fs.writeFileSync(pureShim, 'not a native bin', 'utf8');
    assert.equal(
      detectHarnessArch({ path: pureShim }, { source: 'npm global' }, { pathDirs: [] }),
      `js/${process.arch}`
    );
  });

  // evaluateArchMatch
  assert.deepEqual(evaluateArchMatch('arm64', 'arm64'), {
    arch: 'arm64',
    hostArch: 'arm64',
    status: 'native',
    mismatch: false,
    label: 'arm64',
  });
  assert.deepEqual(evaluateArchMatch('arm64ec', 'arm64'), {
    arch: 'arm64ec',
    hostArch: 'arm64',
    status: 'native',
    mismatch: false,
    label: 'arm64ec',
  });
  assert.deepEqual(evaluateArchMatch('x64', 'arm64', { platform: 'darwin' }), {
    arch: 'x64',
    hostArch: 'arm64',
    status: 'emulated',
    mismatch: true,
    label: 'x64 (emulated on arm64)',
  });
  assert.deepEqual(evaluateArchMatch('neutral', 'arm64'), {
    arch: 'neutral',
    hostArch: 'arm64',
    status: 'noarch',
    mismatch: false,
    label: 'neutral',
  });
  assert.deepEqual(evaluateArchMatch('script', 'x64'), {
    arch: 'script',
    hostArch: 'x64',
    status: 'noarch',
    mismatch: false,
    label: 'script',
  });
  assert.deepEqual(evaluateArchMatch(null, 'x64'), {
    arch: null,
    hostArch: 'x64',
    status: 'unknown',
    mismatch: false,
    label: '—',
  });
  assert.deepEqual(evaluateArchMatch('js/arm64', 'arm64'), {
    arch: 'js/arm64',
    hostArch: 'arm64',
    status: 'native',
    mismatch: false,
    label: 'js/arm64',
  });
  assert.deepEqual(evaluateArchMatch('py/x64', 'arm64', { platform: 'darwin' }), {
    arch: 'py/x64',
    hostArch: 'arm64',
    status: 'emulated',
    mismatch: true,
    label: 'py/x64 (emulated)',
  });
  assert.deepEqual(evaluateArchMatch('arm64', 'x64', { platform: 'darwin' }), {
    arch: 'arm64',
    hostArch: 'x64',
    status: 'incompatible',
    mismatch: true,
    label: 'arm64 (incompatible with x64)',
  });
  assert.deepEqual(evaluateArchMatch('ppc', 'arm64', { platform: 'darwin' }), {
    arch: 'ppc',
    hostArch: 'arm64',
    status: 'incompatible',
    mismatch: true,
    label: 'ppc (incompatible with arm64)',
  });
  assert.deepEqual(evaluateArchMatch('x86', 'arm64', { platform: 'darwin' }), {
    arch: 'x86',
    hostArch: 'arm64',
    status: 'incompatible',
    mismatch: true,
    label: 'x86 (incompatible with arm64)',
  });
  assert.deepEqual(evaluateArchMatch('x86', 'arm64', { platform: 'win32' }), {
    arch: 'x86',
    hostArch: 'arm64',
    status: 'emulated',
    mismatch: true,
    label: 'x86 (emulated on arm64)',
  });
  assert.deepEqual(evaluateArchMatch('0x99', 'arm64', { platform: 'linux' }), {
    arch: '0x99',
    hostArch: 'arm64',
    status: 'unknown',
    mismatch: false,
    label: '0x99',
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. src/processes.js
// ═════════════════════════════════════════════════════════════════════════════

test('processes: buildDynamicProcessRegistry filters generic runtimes & shims and maps custom harnesses', () => {
  const procFixtureDir = path.join(os.tmpdir(), 'hm-proc-fixture');
  const harnesses = [
    {
      id: 'custom-ai',
      commands: ['custom-ai', 'node', 'python3', 'pwsh', 'bash', 'cmd.exe', 'wrapper.cmd'],
      activePath: path.join(procFixtureDir, 'custom-ai-bin'),
      processNames: ['CustomWorker.exe', 'script.ps1', 'git'],
    },
    {
      id: 'only-ignored',
      commands: ['node', 'python', 'bash', 'sh', 'cmd', 'pwsh', 'deno', 'bun'],
    },
  ];
  const desktops = [
    {
      id: 'codex-desktop',
      exePaths: [
        path.join(procFixtureDir, 'CodexApp.exe'),
        path.join(procFixtureDir, 'launch.bat'),
      ],
      launchAction: { exePath: path.join(procFixtureDir, 'CodexHelper.exe') },
      processNames: ['node.exe', 'CodexRenderer'],
    },
  ];

  const { harnessNames, desktopNames } = buildDynamicProcessRegistry(harnesses, desktops);
  const customNames = harnessNames.get('custom-ai');
  assert.ok(customNames.includes('custom-ai'));
  assert.ok(customNames.includes('custom-ai.exe'));
  assert.ok(customNames.includes('custom-ai-bin'));
  assert.ok(customNames.includes('customworker.exe'));
  assert.ok(customNames.includes('customworker'));
  for (const forbidden of ['node', 'node.exe', 'python3', 'pwsh', 'bash', 'cmd.exe', 'wrapper.cmd', 'script.ps1', 'git']) {
    assert.ok(!customNames.includes(forbidden), `must reject ${forbidden}`);
  }
  assert.equal(harnessNames.has('only-ignored'), false);

  const codexNames = desktopNames.get('codex-desktop');
  assert.ok(codexNames.includes('codexapp.exe'));
  assert.ok(codexNames.includes('codexhelper.exe'));
  assert.ok(codexNames.includes('openai.codex.exe'));
  assert.ok(codexNames.includes('codexrenderer'));
  assert.ok(!codexNames.includes('node.exe'));
  assert.ok(!codexNames.includes('launch.bat'));
});

test('processes: attachProcessInfo maps running state onto harnesses and desktop apps', () => {
  const harnesses = [{ id: 'claude' }, { id: 'codex' }];
  const desktopInfo = { apps: [{ id: 'cursor-ide' }, { id: 'zed-editor' }] };

  // Null procInfo is a safe no-op
  attachProcessInfo(harnesses, desktopInfo, null);
  assert.equal(harnesses[0].runtime, undefined);

  const procInfo = {
    byHarness: new Map([['claude', { running: true, pidCount: 2, ramBytes: 120 * 1024 * 1024 }]]),
    byDesktop: new Map([['cursor-ide', { running: true, pidCount: 5, ramBytes: 640 * 1024 * 1024 }]]),
  };
  attachProcessInfo(harnesses, desktopInfo, procInfo);

  assert.deepEqual(harnesses[0].runtime, { running: true, pidCount: 2, ramBytes: 120 * 1024 * 1024 });
  assert.deepEqual(harnesses[1].runtime, { running: false, pidCount: 0, ramBytes: 0 });
  assert.deepEqual(desktopInfo.apps[0].runtime, { running: true, pidCount: 5, ramBytes: 640 * 1024 * 1024 });
  assert.deepEqual(desktopInfo.apps[1].runtime, { running: false, pidCount: 0, ramBytes: 0 });
});

test('processes: isLinuxZedEditorProcess distinguishes Zed Editor from ZFS Event Daemon', () => {
  assert.equal(isLinuxZedEditorProcess({}), false);
  assert.equal(isLinuxZedEditorProcess({ exePath: '/usr/sbin/zed', uid: 1000 }), false);
  assert.equal(isLinuxZedEditorProcess({ exePath: '/sbin/zed', uid: 1000 }), false);
  assert.equal(isLinuxZedEditorProcess({ exePath: '/usr/lib/zfs/zed', uid: 1000 }), false);

  // Explicit ZFS argv[0] or daemon flags
  assert.equal(
    isLinuxZedEditorProcess({ exePath: '/opt/zed/bin/zed', cmdlineArgs: ['/usr/sbin/zed', '-F'], uid: 1000 }),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess({ exePath: '/opt/zed/bin/zed', cmdline: 'zed\0-FM\0', uid: 1000 }),
    false
  );

  // Unambiguous Zed Editor paths (including editing /etc/zfs/zed.d/zed.rc and deleted exe suffix)
  assert.equal(
    isLinuxZedEditorProcess({
      exePath: '/opt/zed/bin/zed (deleted)',
      cmdlineArgs: ['zed', '/etc/zfs/zed.d/zed.rc'],
      statusTxt: 'Name:\tzed\nUid:\t1000\t1000\t1000\t1000\n',
    }),
    true
  );
  assert.equal(isLinuxZedEditorProcess({ exePath: '/home/dev/.local/bin/zed', uid: 1000 }), true);
  assert.equal(isLinuxZedEditorProcess({ exePath: '/opt/zed/bin/zed', uid: 0 }), false);

  // Ambiguous usr-merged /usr/bin/zed
  assert.equal(
    isLinuxZedEditorProcess({ exePath: '/usr/bin/zed', uid: 0 }, { verifyZedBinary: () => true }),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess({ exePath: '/usr/bin/zed' }, { verifyZedBinary: () => true }),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess({ exePath: '/usr/bin/zed', uid: 1000 }, { verifyZedBinary: () => false }),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess(
      { exePath: '/usr/bin/zed', uid: 1000, environTxt: 'PATH=/usr/bin\0USER=dev' },
      { verifyZedBinary: () => true }
    ),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess(
      { exePath: '/usr/bin/zed', uid: 1000, environTxt: 'PATH=/usr/bin\0WAYLAND_DISPLAY=wayland-0' },
      { verifyZedBinary: () => true }
    ),
    true
  );
  assert.equal(
    isLinuxZedEditorProcess(
      { exePath: '/bin/zed', uid: 1000, environTxt: '' },
      { verifyZedBinary: () => true }
    ),
    true
  );

  // Custom non-unambiguous path with /etc/zfs/ argument requires positive verifyZedBinary
  assert.equal(
    isLinuxZedEditorProcess({ exePath: '/custom/zed', uid: 1000, cmdlineArgs: ['zed', '/etc/zfs/zed.d/x'] }),
    false
  );
  assert.equal(
    isLinuxZedEditorProcess(
      { exePath: '/custom/zed', uid: 1000, cmdlineArgs: ['zed', '/etc/zfs/zed.d/x'] },
      { verifyZedBinary: () => true }
    ),
    true
  );
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. src/desktop.js
// ═════════════════════════════════════════════════════════════════════════════

test('desktop: DESKTOP_CATALOG schema integrity and attachDesktopApps linking', () => {
  assert.ok(Array.isArray(DESKTOP_CATALOG) && DESKTOP_CATALOG.length >= 15);
  const genericNames = new Set(['node', 'node.exe', 'python', 'python3', 'bash', 'sh', 'pwsh', 'cmd', 'cmd.exe']);
  const seenIds = new Set();

  for (const app of DESKTOP_CATALOG) {
    assert.ok(typeof app.id === 'string' && app.id.length > 0);
    assert.equal(seenIds.has(app.id), false, `duplicate desktop id: ${app.id}`);
    seenIds.add(app.id);
    assert.ok(typeof app.name === 'string' && app.name.length > 0);
    assert.ok(typeof app.vendor === 'string' && app.vendor.length > 0);
    assert.ok(typeof app.category === 'string' && app.category.length > 0);
    assert.ok(Array.isArray(app.appxNames));
    assert.ok(Array.isArray(app.exePaths));
    assert.ok(typeof app.homepage === 'string' && app.homepage.startsWith('https://'));
    for (const p of app.processNames || []) {
      assert.equal(genericNames.has(p.toLowerCase()), false, `generic process name ${p} in ${app.id}`);
    }
  }

  const harnesses = [{ id: 'codex' }, { id: 'claude' }, { id: 'gemini' }];
  const desktopResult = {
    installed: [
      { id: 'codex-desktop', harnessId: 'codex', name: 'OpenAI Codex' },
      { id: 'chatgpt-desktop', harnessId: 'codex', name: 'ChatGPT Desktop' },
      { id: 'claude-desktop', harnessId: 'claude', name: 'Claude Desktop' },
      { id: 'zed-editor', harnessId: null, name: 'Zed Editor' },
    ],
  };
  attachDesktopApps(harnesses, desktopResult);
  assert.equal(harnesses[0].desktopApps.length, 2);
  assert.equal(harnesses[0].desktopApp.id, 'codex-desktop');
  assert.equal(harnesses[1].desktopApps.length, 1);
  assert.equal(harnesses[1].desktopApp.id, 'claude-desktop');
  assert.deepEqual(harnesses[2].desktopApps, []);
  assert.equal(harnesses[2].desktopApp, null);

  // Guard invalid launch actions without spawning anything
  assert.deepEqual(launchDesktopApp(null), { ok: false, error: 'No launch action available' });
  assert.deepEqual(launchDesktopApp({ launchAction: { type: 'unknown' } }), {
    ok: false,
    error: 'Unsupported launch action',
  });

  // MSIX launch must use a resolved absolute Windows explorer.exe and fail closed if unresolved
  const msixSpawns = [];
  const msixOk = launchDesktopApp(
    { launchAction: { type: 'msix', aumid: 'OpenAI.Codex_1234!App' } },
    {
      resolveExplorer: () => 'C:\\Windows\\explorer.exe',
      spawn: (cmd, args, spawnOpts) => {
        msixSpawns.push({ cmd, args, spawnOpts });
        return { on() {}, unref() {} };
      },
    }
  );
  assert.deepEqual(msixOk, { ok: true });
  assert.equal(msixSpawns.length, 1);
  assert.equal(msixSpawns[0].cmd, 'C:\\Windows\\explorer.exe');
  assert.deepEqual(msixSpawns[0].args, ['shell:AppsFolder\\OpenAI.Codex_1234!App']);
  assert.equal(msixSpawns[0].spawnOpts.shell, false);

  let refusedSpawnCalled = false;
  const msixFail = launchDesktopApp(
    { launchAction: { type: 'msix', aumid: 'OpenAI.Codex_1234!App' } },
    {
      resolveExplorer: () => null,
      spawn: () => {
        refusedSpawnCalled = true;
        return { on() {}, unref() {} };
      },
    }
  );
  assert.equal(msixFail.ok, false);
  assert.equal(refusedSpawnCalled, false);
});

test('desktop: isUsrSbinMerged, isLinuxZedEditorBinary, and selectLinuxDesktopEntry edge cases', () => {
  assert.equal(isUsrSbinMerged({ realpathSync: () => '/usr/bin' }), true);
  assert.equal(isUsrSbinMerged({ realpathSync: (p) => p }), false);
  assert.equal(
    isUsrSbinMerged({
      realpathSync: () => {
        throw new Error('ENOENT');
      },
    }),
    false
  );

  // isLinuxZedEditorBinary
  assert.equal(isLinuxZedEditorBinary(''), false);
  assert.equal(isLinuxZedEditorBinary('/usr/sbin/zed', { fs: { realpathSync: (p) => p } }), false);
  assert.equal(isLinuxZedEditorBinary('/usr/lib/zfs/zed', { fs: { realpathSync: (p) => p } }), false);
  assert.equal(isLinuxZedEditorBinary('/opt/zed/bin/zed', { fs: { realpathSync: (p) => p } }), true);
  assert.equal(isLinuxZedEditorBinary('/usr/bin/zeditor', { fs: { realpathSync: (p) => p } }), true);
  assert.equal(isLinuxZedEditorBinary('/home/dev/.local/bin/zed', { fs: { realpathSync: (p) => p } }), true);

  // Ambiguous /usr/bin/zed: wrapper script detection
  const makeScriptFs = (scriptBody, existingPaths = new Set()) => ({
    realpathSync: (p) => p,
    openSync: () => 42,
    readSync: (_fd, buf) => buf.write(scriptBody, 0, 'utf8'),
    closeSync: () => {},
    existsSync: (p) => existingPaths.has(p),
  });
  assert.equal(
    isLinuxZedEditorBinary('/usr/bin/zed', {
      fs: makeScriptFs('#!/bin/sh\nexec /usr/sbin/zfs-zed "$@"\n'),
      desktopEntries: [],
    }),
    false
  );
  assert.equal(
    isLinuxZedEditorBinary('/usr/bin/zed', {
      fs: makeScriptFs('#!/bin/sh\nexec /opt/zed/libexec/zed-editor "$@"\n'),
      desktopEntries: [],
    }),
    true
  );

  // Ambiguous /usr/bin/zed: --version probe & desktop/marker fallbacks
  const binaryFs = (existingPaths = new Set()) => ({
    realpathSync: (p) => p,
    openSync: () => {
      throw new Error('EACCES');
    },
    existsSync: (p) => existingPaths.has(p),
  });

  assert.equal(
    isLinuxZedEditorBinary('/usr/bin/zed', {
      fs: binaryFs(),
      spawnSync: () => ({ status: 0, stdout: 'Zed 0.180.0\n', stderr: '' }),
      desktopEntries: [],
    }),
    true
  );
  assert.equal(
    isLinuxZedEditorBinary('/usr/bin/zed', {
      fs: binaryFs(),
      spawnSync: () => ({ status: 1, stdout: '', stderr: 'zed: invalid option -- \'-\'\nusage: zed [-F]' }),
      desktopEntries: [{ file: 'dev.zed.Zed.desktop', name: 'Zed', source: 'Desktop (.desktop)' }],
    }),
    false
  );
  assert.equal(
    isLinuxZedEditorBinary('/usr/bin/zed', {
      fs: binaryFs(),
      spawnSync: () => ({ error: new Error('ETIMEDOUT') }),
      desktopEntries: [{ file: 'dev.zed.Zed.desktop', name: 'Zed', source: 'Flatpak' }],
    }),
    false
  );
  assert.equal(
    isLinuxZedEditorBinary('/usr/bin/zed', {
      fs: binaryFs(),
      spawnSync: () => ({ error: new Error('ETIMEDOUT') }),
      desktopEntries: [{ file: 'dev.zed.Zed.desktop', name: 'Zed', source: 'Desktop (.desktop)' }],
    }),
    true
  );
  assert.equal(
    isLinuxZedEditorBinary('/usr/bin/zed', {
      fs: binaryFs(new Set(['/opt/zed'])),
      spawnSync: () => ({ error: new Error('ETIMEDOUT') }),
      desktopEntries: [],
      home: '/home/dev',
    }),
    true
  );

  // selectLinuxDesktopEntry
  assert.equal(selectLinuxDesktopEntry('zed-editor', null, []), null);
  const spec = { desktopRe: /(?:^|[-.])zed(?:\.desktop|$)|^zed\b/i };
  const entries = [
    { file: 'zfs-zed.desktop', name: 'ZFS Zed', execBin: '/usr/sbin/zed', path: '/a/zfs-zed.desktop', source: 'Desktop (.desktop)' },
    { file: 'bad-zed.desktop', name: 'Zed', execBin: '/usr/bin/zed', path: '/a/bad-zed.desktop', source: 'Desktop (.desktop)' },
    { file: 'dev.zed.Zed.desktop', name: 'Zed', execBin: '/opt/zed/bin/zed', execHasArgs: false, path: '/a/dev.zed.Zed.desktop', source: 'Desktop (.desktop)' },
  ];
  const picked = selectLinuxDesktopEntry('zed-editor', spec, entries, {
    fs: { existsSync: (p) => p === '/opt/zed/bin/zed' || p === '/usr/bin/zed' },
    verifyZedBinary: (p) => p === '/opt/zed/bin/zed',
  });
  assert.equal(picked?.foundBin, '/opt/zed/bin/zed');
  assert.equal(picked?.needsDesktopLauncher, false);

  const flatpakPicked = selectLinuxDesktopEntry(
    'cursor-ide',
    { desktopRe: /cursor/i },
    [{ file: 'cursor.desktop', name: 'Cursor', execBin: 'flatpak', execHasArgs: true, path: '/fp/cursor.desktop', source: 'Flatpak' }],
    { fs: { existsSync: () => false } }
  );
  assert.equal(flatpakPicked?.needsDesktopLauncher, true);
  assert.equal(flatpakPicked?.foundBin, '/fp/cursor.desktop');
});

// ═════════════════════════════════════════════════════════════════════════════
// 6. src/updater.js
// ═════════════════════════════════════════════════════════════════════════════

test('updater: formatBytes covers 0, negative, NaN, B, KB, MB, GB', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-1024), '0 B');
  assert.equal(formatBytes(Number.NaN), '0 B');
  assert.equal(formatBytes(null), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(1024 * 1024), '1.0 MB');
  assert.equal(formatBytes(2.5 * 1024 * 1024 * 1024), '2.5 GB');
});

test('updater: cleanLeftoverArtifacts handles keepLatestOld, includeDirs, and empty lists', () => {
  assert.deepEqual(cleanLeftoverArtifacts([]), { removedCount: 0, keptCount: 0, freedBytes: 0, errors: [] });

  withTempDir((tmp) => {
    const old1 = path.join(tmp, 'claude.exe.old.1');
    const old2 = path.join(tmp, 'claude.exe.old.2');
    const old3 = path.join(tmp, 'codex.exe.old');
    const brokenDir = path.join(tmp, 'broken-pkg');
    fs.writeFileSync(old1, '1111', 'utf8');
    fs.writeFileSync(old2, '222222', 'utf8');
    fs.writeFileSync(old3, '333', 'utf8');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, 'file.txt'), 'abc', 'utf8');

    const artifacts = [
      { path: old1, name: 'claude.exe.old.1', type: 'old-binary', isDirectory: false, sizeBytes: 4, mtimeMs: 1000 },
      { path: old2, name: 'claude.exe.old.2', type: 'old-binary', isDirectory: false, sizeBytes: 6, mtimeMs: 2000 },
      { path: old3, name: 'codex.exe.old', type: 'old-binary', isDirectory: false, sizeBytes: 3, mtimeMs: 1500 },
      { path: brokenDir, name: 'broken-pkg', type: 'broken-dir', isDirectory: true, sizeBytes: 3 },
    ];

    // keepLatestOld: keeps old2 & old3, deletes old1, skips brokenDir
    const res1 = cleanLeftoverArtifacts(artifacts, { keepLatestOld: true, includeDirs: false });
    assert.equal(res1.removedCount, 1);
    assert.equal(res1.keptCount, 2);
    assert.equal(res1.freedBytes, 4);
    assert.deepEqual(res1.errors, []);
    assert.throws(() => fs.statSync(old1), { code: 'ENOENT' });
    assert.ok(fs.statSync(old2).isFile());
    assert.ok(fs.statSync(brokenDir).isDirectory());

    // includeDirs: true purges everything including directories
    const res2 = cleanLeftoverArtifacts(
      artifacts.filter((a) => a.path !== old1),
      { keepLatestOld: true, includeDirs: true }
    );
    assert.equal(res2.removedCount, 3);
    assert.equal(res2.keptCount, 0);
    assert.equal(res2.freedBytes, 12);
    assert.throws(() => fs.statSync(brokenDir), { code: 'ENOENT' });
  });
});

test('updater: buildSafeCmdBatchArgs, wrapBashPipefail, enforceBashPipefail, validateUserPathDir', () => {
  // buildSafeCmdBatchArgs
  const batchArgs = buildSafeCmdBatchArgs('C:\\my tools\\cli.cmd', ['a & b', '100% "ok"', 'x|y^z']);
  assert.deepEqual(batchArgs.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(batchArgs[3], '""C:\\my tools\\cli.cmd" "a & b" "100%% ""ok""" "x|y^z""');
  assert.throws(() => buildSafeCmdBatchArgs('cli.cmd', ['bad\nline']), /NUL or newline/);
  assert.throws(() => buildSafeCmdBatchArgs('cli.cmd', ['bad\0nul']), /NUL or newline/);

  // wrapBashPipefail
  assert.equal(wrapBashPipefail('curl -fsSL x | bash'), 'set -o pipefail; curl -fsSL x | bash');
  assert.equal(wrapBashPipefail('set -o pipefail; echo ok'), 'set -o pipefail; echo ok');
  assert.equal(wrapBashPipefail('  set -euo pipefail; echo ok'), '  set -euo pipefail; echo ok');
  assert.equal(wrapBashPipefail('   '), '   ');
  assert.equal(wrapBashPipefail(null), null);

  // enforceBashPipefail
  const b1 = enforceBashPipefail('/usr/bin/bash', ['-lc', 'curl x | sh']);
  assert.equal(b1.args[1], 'set -o pipefail; curl x | sh');
  const b2 = enforceBashPipefail('bash', ['--rcfile', '/etc/rc', '-eu', '-c', '--', 'echo hi']);
  assert.equal(b2.args[5], 'set -o pipefail; echo hi');
  const b3 = enforceBashPipefail('bash', ['script.sh', '-c', 'not-a-script']);
  assert.deepEqual(b3.args, ['script.sh', '-c', 'not-a-script']);
  const w1 = enforceBashPipefail('wsl.exe', ['-d', 'Ubuntu', '--', 'bash', '-lc', 'curl x | bash']);
  assert.equal(w1.args[5], 'set -o pipefail; curl x | bash');
  const w2 = enforceBashPipefail('wsl', ['-u', 'root', '-e', 'bash', '-c', 'echo 1']);
  assert.equal(w2.args[5], 'set -o pipefail; echo 1');
  const w3 = enforceBashPipefail('wsl.exe', ['bash', '-c', 'echo 2']);
  assert.equal(w3.args[2], 'set -o pipefail; echo 2');
  const passthrough = enforceBashPipefail('npm', ['install', '-g', 'foo']);
  assert.deepEqual(passthrough, { cmd: 'npm', args: ['install', '-g', 'foo'] });

  // validateUserPathDir
  assert.deepEqual(validateUserPathDir('  C:\\Tools\\bin  ', ';'), { ok: true, dir: 'C:\\Tools\\bin' });
  assert.deepEqual(validateUserPathDir(' /opt/my tools ', ':'), { ok: true, dir: ' /opt/my tools ' });
  assert.equal(validateUserPathDir(null, ';').ok, false);
  assert.equal(validateUserPathDir('   ', ';').ok, false);
  assert.equal(validateUserPathDir('C:\\bad\ndir', ';').ok, false);
  assert.equal(validateUserPathDir('C:\\bad\x1bdir', ';').ok, false);
  assert.equal(validateUserPathDir('C:\\a;C:\\b', ';').ok, false);
  assert.equal(validateUserPathDir('/a:/b', ':').ok, false);
});

test('updater: Windows shim/command resolution, streaming stdout/stderr, and skipped/guard/file-removal actions', async () => {
  await withTempDirAsync(async (tmp) => {
    const scriptDir = path.join(tmp, 'node_modules', 'demo');
    fs.mkdirSync(scriptDir, { recursive: true });
    const targetScript = path.join(scriptDir, 'cli.js');
    fs.writeFileSync(targetScript, 'console.log("ok");\n', 'utf8');

    const modernShim = path.join(tmp, 'demo-modern.cmd');
    fs.writeFileSync(
      modernShim,
      [
        '@ECHO off',
        'SETLOCAL',
        'SET dp0=%~dp0',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        ')',
        '"%_prog%" "%dp0%\\node_modules\\demo\\cli.js" %*',
      ].join('\r\n'),
      'utf8'
    );
    assert.equal(resolveWindowsNpmNodeShim(modernShim), targetScript);

    const classicShim = path.join(tmp, 'demo-classic.cmd');
    fs.writeFileSync(
      classicShim,
      [
        '@IF EXIST "%~dp0\\node.exe" (',
        '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\demo\\cli.js" %*',
        ') ELSE (',
        '  @SETLOCAL',
        '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
        '  node  "%~dp0\\node_modules\\demo\\cli.js" %*',
        ')',
      ].join('\r\n'),
      'utf8'
    );
    assert.equal(resolveWindowsNpmNodeShim(classicShim), targetScript);

    const directShim = path.join(tmp, 'demo-direct.cmd');
    fs.writeFileSync(directShim, '@ECHO off\r\nnode "%~dp0\\node_modules\\demo\\cli.js" %*\r\n', 'utf8');
    assert.equal(resolveWindowsNpmNodeShim(directShim), targetScript);

    const customShim = path.join(tmp, 'demo-custom.cmd');
    fs.writeFileSync(customShim, '@ECHO off\r\nSET CUSTOM=1\r\nnode "%~dp0\\node_modules\\demo\\cli.js" %*\r\n', 'utf8');
    assert.equal(resolveWindowsNpmNodeShim(customShim), null);
    assert.equal(resolveWindowsNpmNodeShim(null), null);

    // resolveWindowsCmdExe
    const mockWinFs = {
      statSync: (p) => ({ isFile: () => p === 'D:\\Windows\\System32\\cmd.exe' || p === 'C:\\Windows\\System32\\cmd.exe' }),
      realpathSync: (p) => p,
    };
    assert.equal(
      resolveWindowsCmdExe({ fs: mockWinFs, env: { SystemRoot: 'D:\\Windows' }, processCwd: 'C:\\work' }),
      'D:\\Windows\\System32\\cmd.exe'
    );
    assert.equal(
      resolveWindowsCmdExe({ fs: mockWinFs, env: {}, processCwd: 'C:\\work' }),
      'C:\\Windows\\System32\\cmd.exe'
    );
    assert.equal(
      resolveWindowsCmdExe({ fs: mockWinFs, env: {}, processCwd: 'C:\\Windows\\System32' }),
      null
    );

    // resolveWindowsCommand: non-win32, explicit paths, PATH lookup, CWD shadow block
    assert.deepEqual(resolveWindowsCommand('claude', { platform: 'linux' }), { path: 'claude', isBatch: false });
    assert.deepEqual(resolveWindowsCommand('C:\\bin\\demo.cmd', { platform: 'win32' }), { path: 'C:\\bin\\demo.cmd', isBatch: true });
    assert.deepEqual(resolveWindowsCommand('C:\\bin\\demo.exe', { platform: 'win32' }), { path: 'C:\\bin\\demo.exe', isBatch: false });

    const pathFs = {
      statSync: (p) => ({ isFile: () => p.toLowerCase() === 'c:\\tools\\mycli.cmd' }),
      realpathSync: (p) => p,
    };
    assert.deepEqual(
      resolveWindowsCommand('mycli', { platform: 'win32', env: { PATH: 'C:\\Tools' }, processCwd: 'C:\\proj', fs: pathFs }),
      { path: 'C:\\Tools\\mycli.cmd', isBatch: true }
    );

    const shadowFs = {
      statSync: (p) => ({ isFile: () => p.toLowerCase() === 'c:\\proj\\tool.exe' }),
      realpathSync: (p) => p,
    };
    assert.deepEqual(
      resolveWindowsCommand('tool', { platform: 'win32', env: { PATH: 'C:\\Tools' }, processCwd: 'C:\\proj', fs: shadowFs }),
      { path: null, isBatch: false, blockedCwdShadow: true }
    );

    // Pre-aborted streaming command never spawns
    const ac = new AbortController();
    ac.abort();
    const lines = [];
    const abortRes = await runStreamingCommand('node', ['-v'], {
      signal: ac.signal,
      onLine: (l) => lines.push(l),
    });
    assert.deepEqual(abortRes, { ok: false, cancelled: true, code: -1 });
    assert.ok(lines.some((l) => l.includes('Cancelled before start')));

    // Streaming command using current Node executable (stdout \r/\n + stderr \r\n)
    const streamOut = [];
    const streamRes = await runStreamingCommand(
      process.execPath,
      ['-e', 'process.stdout.write("step1\\rstep2\\ndone\\n"); process.stderr.write("warn\\r\\n");'],
      { onLine: (l, isErr) => streamOut.push({ l, isErr }) }
    );
    assert.equal(streamRes.ok, true);
    assert.ok(streamOut.some((e) => !e.isErr && e.l === 'done'));
    assert.ok(streamOut.some((e) => e.isErr && e.l === 'warn'));

    // Skipped helper actions
    assert.equal((await updateHostHarness({ name: 'x' }, () => {})).skipped, true);
    assert.equal((await installDiscoverHarness({ name: 'x' }, () => {})).skipped, true);
    assert.equal((await updateWslHarness({ name: 'x', distro: 'Ubuntu' }, () => {})).skipped, true);
    assert.equal((await repairHostHarness({ name: 'x' }, () => {})).skipped, true);
    assert.equal((await runNativeDoctor({ name: 'x' }, () => {})).skipped, true);
    assert.equal((await fixHarnessArch({ name: 'x' }, () => {})).skipped, true);
    assert.equal((await removeInstallAction(null, () => {})).skipped, true);
    assert.equal((await removeInstallAction({ type: 'npm-local' }, () => {})).ok, false);
    assert.equal((await removeInstallAction({ type: 'unknown-type' }, () => {})).ok, false);

    // removeInstallAction: file deletion and local-npm-dir guard & verified removal
    const delFile = path.join(tmp, 'shim.cmd');
    fs.writeFileSync(delFile, 'x', 'utf8');
    const delRes = await removeInstallAction({ type: 'file', filePath: delFile }, () => {});
    assert.equal(delRes.ok, true);
    assert.throws(() => fs.statSync(delFile), { code: 'ENOENT' });

    const gitDir = path.join(tmp, 'user-repo');
    fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true });
    const refused = await removeInstallAction({ type: 'local-npm-dir', dir: gitDir, verifiedWrapper: true }, () => {});
    assert.equal(refused.ok, false);
    assert.ok(fs.statSync(gitDir).isDirectory());

    const wrapperDir = path.join(tmp, 'verified-wrapper');
    fs.mkdirSync(wrapperDir, { recursive: true });
    fs.writeFileSync(path.join(wrapperDir, 'index.js'), '', 'utf8');
    const removedWrap = await removeInstallAction({ type: 'local-npm-dir', dir: wrapperDir, verifiedWrapper: true }, () => {});
    assert.equal(removedWrap.ok, true);
    assert.throws(() => fs.statSync(wrapperDir), { code: 'ENOENT' });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 7. src/platform.js
// ═════════════════════════════════════════════════════════════════════════════

test('platform: getPlatformLabel, getConfigDir, getCacheDir, normalizeFsPath, clipboard helpers', async () => {
  const label = getPlatformLabel();
  assert.ok(typeof label === 'string' && label.length > 0);
  if (IS_WIN) assert.equal(label, 'Windows');

  withTempDir((tmp) => {
    const saved = {
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    };
    try {
      process.env.LOCALAPPDATA = tmp;
      process.env.XDG_CONFIG_HOME = tmp;
      process.env.XDG_CACHE_HOME = tmp;
      assert.equal(getConfigDir(), path.join(tmp, 'harness-mgr'));
      assert.equal(getCacheDir(), path.join(tmp, 'harness-mgr'));
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  // normalizeFsPath
  assert.equal(normalizeFsPath(''), '');
  assert.equal(normalizeFsPath(null), '');
  assert.equal(normalizeFsPath('   '), '');
  const normA = normalizeFsPath(`"${path.join(os.tmpdir(), 'hm-norm-test')}${path.sep}"`);
  const normB = normalizeFsPath(path.join(os.tmpdir(), 'hm-norm-test'));
  assert.equal(normA, normB);

  // openExternalTarget empty guard
  assert.equal(openExternalTarget(''), false);
  assert.equal(openExternalTarget(null), false);

  // copyToClipboard candidate fallback & all-fail
  assert.equal(copyToClipboard(''), false);
  const syncCalls = [];
  const syncOk = copyToClipboard('hello', {
    candidates: [['fail1', []], ['throw2', []], ['ok3', ['-x']]],
    spawnSync: (cmd, args, opts) => {
      syncCalls.push(cmd);
      assert.equal(opts.shell, false);
      assert.equal(opts.input, 'hello');
      if (cmd === 'fail1') return { status: 1 };
      if (cmd === 'throw2') throw new Error('ENOENT');
      return { status: 0 };
    },
  });
  assert.equal(syncOk, true);
  assert.deepEqual(syncCalls, ['fail1', 'throw2', 'ok3']);
  assert.equal(copyToClipboard('hello', { candidates: [['fail', []]], spawnSync: () => ({ status: 1 }) }), false);

  // copyToClipboardAsync: empty, pre-aborted, candidate fallback, timeout, mid-flight abort
  assert.equal(await copyToClipboardAsync(''), false);
  const aborted = new AbortController();
  aborted.abort();
  let spawnCalled = false;
  assert.equal(
    await copyToClipboardAsync('hello', {
      signal: aborted.signal,
      spawn: () => {
        spawnCalled = true;
        return null;
      },
    }),
    false
  );
  assert.equal(spawnCalled, false);

  const asyncCalls = [];
  const asyncOk = await copyToClipboardAsync('payload', {
    candidates: [['err-cmd', []], ['nonzero-cmd', []], ['null-cmd', []], ['good-cmd', ['--clip']]],
    timeoutMs: 250,
    spawn: (cmd) => {
      asyncCalls.push(cmd);
      if (cmd === 'null-cmd') return null;
      const child = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), {
        end: () => {},
        destroy: () => {},
      });
      child.kill = () => {};
      queueMicrotask(() => {
        if (cmd === 'err-cmd') child.emit('error', new Error('ENOENT'));
        else if (cmd === 'nonzero-cmd') child.emit('close', 1, null);
        else child.emit('close', 0, null);
      });
      return child;
    },
  });
  assert.equal(asyncOk, true);
  assert.deepEqual(asyncCalls, ['err-cmd', 'nonzero-cmd', 'null-cmd', 'good-cmd']);

  // Timeout kills stalled child and falls through to false when no more candidates
  let timedOutKilled = false;
  const timedOut = await copyToClipboardAsync('payload', {
    candidates: [['stalled', []]],
    timeoutMs: 25,
    spawn: () => {
      const child = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), { end: () => {}, destroy: () => {} });
      child.kill = () => {
        timedOutKilled = true;
      };
      return child;
    },
  });
  assert.equal(timedOut, false);
  assert.equal(timedOutKilled, true);

  // Mid-flight abort kills stalled child and resolves false
  const midAbort = new AbortController();
  let killed = false;
  const abortPromise = copyToClipboardAsync('payload', {
    candidates: [['stalled', []]],
    timeoutMs: 5000,
    signal: midAbort.signal,
    spawn: () => {
      const child = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), { end: () => {}, destroy: () => {} });
      child.kill = () => {
        killed = true;
      };
      return child;
    },
  });
  midAbort.abort();
  assert.equal(await abortPromise, false);
  assert.equal(killed, true);
});

// ═════════════════════════════════════════════════════════════════════════════
// 8. src/tui/modals.js & src/tui/palette.js & src/tui/doctor.js & src/tui/ecosystem.js
// ═════════════════════════════════════════════════════════════════════════════

test('tui/modals: action menu, dedupe picker, confirm, theme, processes, help, text, notices, toast, log modals', () => {
  // buildActionMenuModal (with & without subtitle)
  const menuWithSub = buildActionMenuModal(
    {
      title: 'Claude Code',
      subtitle: 'v2.0.0 · npm global',
      selected: 0,
      actions: [
        { label: 'Update', hint: 'npm i -g' },
        { label: 'Doctor' },
      ],
    },
    90
  );
  const menuNoSub = buildActionMenuModal(
    {
      title: 'Codex',
      selected: 1,
      actions: [
        { label: 'Inspect' },
        { label: 'Remove', hint: 'confirm' },
      ],
    },
    70
  );
  assert.ok(stripAnsi(menuWithSub.join('\n')).includes('v2.0.0'));
  assert.ok(stripAnsi(menuNoSub.join('\n')).includes('Actions · Codex'));

  // renderCenteredOverlay with and without meta / bgLines
  const overlayMeta = renderCenteredOverlay(100, 30, menuNoSub, true);
  assert.equal(overlayMeta.lines.length, 30);
  assert.ok(overlayMeta.topPad > 0 && overlayMeta.leftPad > 0);
  const bg = Array.from({ length: 30 }, () => ' '.repeat(100));
  const composited = renderCenteredOverlay(100, 30, menuNoSub, false, bg);
  assert.equal(composited.length, 30);

  // buildDedupePickerModal
  const dedupe = buildDedupePickerModal(
    {
      harness: { name: 'Claude Code' },
      selected: 0,
      copies: [
        { role: 'ACTIVE', source: 'native', version: '2.1.0', sizeBytes: 12 * 1024 * 1024, path: '/bin/claude' },
        { role: 'DUP', source: 'npm global', version: null, sizeBytes: 0, path: '/npm/claude' },
      ],
    },
    100
  );
  const dedupeTxt = stripAnsi(dedupe.join('\n'));
  assert.ok(dedupeTxt.includes('ACTIVE') && dedupeTxt.includes('DUP') && dedupeTxt.includes('12.0 MB'));

  // buildConfirmModal (scrollable)
  const cfMeta = {};
  const cf = buildConfirmModal(
    {
      title: 'Delete Copies',
      selected: 1,
      scrollOffset: 2,
      lines: Array.from({ length: 12 }, (_, i) => `Item line ${i + 1}`),
    },
    80,
    12,
    cfMeta
  );
  assert.ok(cfMeta.maxScroll > 0);
  assert.ok(stripAnsi(cf.join('\n')).includes('Confirm · Delete Copies'));

  // buildThemeModal
  const tm = buildThemeModal(
    {
      originalThemeId: 'custom-1',
      selected: 1,
      themes: [
        { id: 'dark-1', name: 'Midnight', mode: 'dark', description: 'Dark palette', swatches: [] },
        { id: 'custom-1', name: 'My Custom', mode: 'light', custom: true, description: 'Light custom', swatches: [] },
        { id: 'auto-1', name: 'Auto', mode: 'auto', description: 'Adaptive', swatches: [] },
      ],
    },
    90,
    24
  );
  assert.ok(stripAnsi(tm.lines.join('\n')).includes('[custom]'));

  // buildProcessesModal: empty & active + WSL running/stopped
  const procEmpty = buildProcessesModal({ processInfo: null }, 84, 22);
  const procEmptyTxt = stripAnsi(procEmpty.join('\n'));
  assert.ok(procEmptyTxt.includes('stopped (0 B)'));
  assert.ok(procEmptyTxt.includes('No tracked AI harnesses'));

  const procActive = buildProcessesModal(
    {
      processInfo: {
        totalAiRamBytes: 512 * 1024 * 1024,
        wslVm: { running: true, ramBytes: 1024 * 1024 * 1024 },
        activeProcesses: [
          { name: 'Cursor.exe', pidCount: 6, ramBytes: 400 * 1024 * 1024 },
          { name: 'claude.exe', pidCount: 1, ramBytes: 112 * 1024 * 1024 },
        ],
      },
    },
    84,
    24
  );
  const procActiveTxt = stripAnsi(procActive.join('\n'));
  assert.ok(procActiveTxt.includes('1.0 GB running'));
  assert.ok(procActiveTxt.includes('Cursor.exe'));
  assert.ok(procActiveTxt.includes('2 active'));

  // buildHelpOverlay: with self-update & narrow width (replaces dead buildHelpModal)
  const helpWide = buildHelpOverlay(100, {
    appVersion: '2.4.0',
    selfUpdate: { updateAvailable: true, latestVersion: '2.5.0' },
  });
  assert.ok(stripAnsi(helpWide.join('\n')).includes('v2.5.0 available!'));
  const helpNarrow = buildHelpOverlay(58, { appVersion: '2.4.0' });
  assert.ok(helpNarrow.every((l) => visibleLength(l) <= 58));

  // renderTextModal: empty, wrapped long lines, URL hint, scrolled
  const textEmpty = renderTextModal({ title: 'Empty', lines: [] }, 60, 12);
  assert.equal(textEmpty.length, 12);
  const textWrapped = renderTextModal(
    {
      title: 'Release Notes',
      subtitle: 'v2.4.0',
      url: 'https://example.com',
      scrollOffset: 1,
      lines: ['First line', '', 'A very long line '.repeat(10), 'Tail line'],
    },
    64,
    12
  );
  const textWrappedStr = stripAnsi(textWrapped.join('\n'));
  assert.ok(textWrappedStr.includes('open in browser'));
  assert.ok(textWrappedStr.includes('Release Notes'));

  // compositeToastPill & buildNoticesModal
  const baseBody = Array.from({ length: 12 }, () => ' '.repeat(80));
  for (const level of ['info', 'ok', 'warn', 'error']) {
    const withToast = compositeToastPill(baseBody, { text: `Toast ${level} message`, level }, 80, 12);
    assert.equal(withToast.length, 12);
    assert.ok(withToast.every((r) => visibleLength(r) === 80));
  }
  assert.equal(compositeToastPill(baseBody, { text: 'too narrow' }, 50, 12), baseBody);

  const noticesEmpty = buildNoticesModal({}, [], 80, 16);
  assert.ok(stripAnsi(noticesEmpty.join('\n')).includes('No activity notices'));
  const noticeMeta = {};
  const noticesFull = buildNoticesModal(
    { scrollOffset: 1 },
    [
      { ts: new Date('2026-12-06T12:00:00Z'), level: 'error', text: 'Something failed' },
      { ts: '12:01:02', level: 'warn', text: 'Warning notice' },
      { ts: 'invalid', level: 'ok', text: 'Recovered ok' },
      { ts: null, level: 'info', text: 'Info line '.repeat(12) },
    ],
    76,
    10,
    noticeMeta
  );
  assert.ok(stripAnsi(noticesFull.join('\n')).includes('4 notices'));

  // renderLogModal: running with quiet note, cancelled, failed, done with allowRestart dual footer
  const now = Date.now();
  const logRunning = renderLogModal(
    {
      title: 'Updating all',
      running: true,
      startedAt: now - 10_000,
      lastOutputAt: now - 7_000,
      lines: ['line 1', 'line 2'],
      batch: { total: 3, completed: 1, current: 2, currentLabel: 'Codex' },
    },
    90,
    16,
    2
  );
  const logRunTxt = stripAnsi(logRunning.join('\n'));
  assert.ok(logRunTxt.includes('no output for'));
  assert.ok(logRunTxt.includes('2/3'));

  const logCancelled = renderLogModal(
    {
      title: 'Cancelled job',
      running: false,
      cancelled: true,
      done: true,
      ok: false,
      startedAt: now - 3000,
      finalElapsed: '3.0',
      follow: false,
      scrollOffset: 0,
      lines: Array.from({ length: 20 }, (_, i) => `out ${i}`),
    },
    80,
    12,
    0
  );
  const logCancelTxt = stripAnsi(logCancelled.join('\n'));
  assert.ok(logCancelTxt.includes('cancelled'));
  assert.ok(logCancelTxt.includes('[PAUSED'));

  const logFailed = renderLogModal(
    {
      title: 'Failed job',
      running: false,
      done: true,
      ok: false,
      startedAt: now - 2000,
      lines: ['boom'],
      batch: { total: 2, completed: 2, succeeded: 1, failed: 1 },
    },
    80,
    14,
    0
  );
  assert.ok(stripAnsi(logFailed.join('\n')).includes('failed'));

  const logRestart = renderLogModal(
    {
      title: 'Self-update hm',
      running: false,
      done: true,
      ok: true,
      allowRestart: true,
      startedAt: now - 1000,
      lines: ['Updated hm!'],
    },
    90,
    14,
    0
  );
  const logRestartTxt = stripAnsi(logRestart.join('\n'));
  assert.ok(logRestartTxt.includes('Press [R] to Restart hm now'));
  assert.ok(logRestartTxt.includes('[FOLLOW]'));
});

test('tui/palette: fuzzy scoring, command list, rendering, key handling, and paste sanitization', () => {
  // fuzzyScore tier ordering
  const sExact = fuzzyScore('doctor', 'doctor');
  const sPrefix = fuzzyScore('doc', 'doctor');
  const sWord = fuzzyScore('doc', 'Switch to Doctor');
  const sInner = fuzzyScore('oct', 'Doctor');
  const sSubseq = fuzzyScore('dtr', 'Doctor');
  assert.equal(sExact, 1000);
  assert.ok(sExact > sPrefix && sPrefix > sWord && sWord > sInner && sInner > sSubseq && sSubseq > 0);
  assert.equal(fuzzyScore('zzz', 'Doctor'), null);
  assert.equal(fuzzyScore('', 'Doctor'), 0);

  // fuzzyMatchPositions including multi-word fallback
  assert.deepEqual(fuzzyMatchPositions('doc', 'Doctor'), [0, 1, 2]);
  assert.ok(fuzzyMatchPositions('mcp eco', 'Ecosystem → MCP Servers').length >= 6);
  assert.deepEqual(fuzzyMatchPositions('xyz', 'Doctor'), []);

  // buildCommandPaletteItems & filterPaletteItems
  const calls = [];
  const items = buildCommandPaletteItems(
    {
      platform: 'win32',
      wslInfo: { available: true, distros: [{ name: 'Ubuntu', state: 'Running' }] },
      selfUpdate: { updateAvailable: true, latestVersion: 'v9.0.0' },
      processInfo: { activeProcesses: [{ name: 'claude.exe' }], wslVm: { running: true } },
      noticeHistory: [{ text: 'hi' }],
      detectDesktopApps: true,
      mouseEnabled: false,
    },
    {
      switchTab: (tab, sub) => calls.push(['tab', tab, sub]),
      openHelp: () => calls.push(['help']),
    }
  );
  assert.ok(items.some((i) => i.id === 'nav:installed-wsl'));
  assert.ok(items.some((i) => i.id === 'action:stop-wsl'));
  assert.ok(items.some((i) => i.id === 'action:self-update' && i.badge === 'v9.0.0'));

  const filtered = filterPaletteItems(items, 'mcp eco');
  assert.ok(filtered.length > 0 && filtered[0].id === 'nav:ecosystem-mcp');
  assert.equal(filterPaletteItems(items, '').length, items.length);

  // buildCommandPaletteModal (populated, empty query match, narrow/compact)
  const pm = createCommandPaletteState();
  const rendered = buildCommandPaletteModal(pm, items, 90, 22);
  assert.ok(rendered.lines.length <= 22 && rendered.visibleCount > 0);
  const renderedEmpty = buildCommandPaletteModal({ query: 'zzzz_no_match', selected: 0, scrollStart: 0 }, items, 46, 7);
  assert.ok(stripAnsi(renderedEmpty.lines.join('\n')).includes('No commands matching'));
  const renderedLongQuery = buildCommandPaletteModal({ query: 'a'.repeat(80), selected: 0, scrollStart: 0 }, items, 50, 12);
  assert.ok(stripAnsi(renderedLongQuery.lines.join('\n')).includes('…'));

  // handleCommandPaletteKey: PgDn, PgUp, End, Home, Up/Down, typing, Backspace, Ctrl+U, Enter, Esc
  const keyPm = createCommandPaletteState();
  let renders = 0;
  let closed = 0;
  let executed = null;
  const cbs = {
    pageSize: 4,
    onRender: () => renders++,
    onClose: () => closed++,
    onExecute: (item) => {
      executed = item.id;
    },
  };

  assert.equal(handleCommandPaletteKey(keyPm, items, '', { name: 'pagedown' }, cbs).selected, 4);
  assert.equal(handleCommandPaletteKey(keyPm, items, '', { name: 'pageup' }, cbs).selected, 0);
  assert.equal(handleCommandPaletteKey(keyPm, items, '', { name: 'end' }, cbs).selected, items.length - 1);
  assert.equal(handleCommandPaletteKey(keyPm, items, '', { name: 'home' }, cbs).selected, 0);
  assert.equal(handleCommandPaletteKey(keyPm, items, '', { name: 'down' }, cbs).selected, 1);
  assert.equal(handleCommandPaletteKey(keyPm, items, '', { name: 'up' }, cbs).selected, 0);
  assert.equal(handleCommandPaletteKey(keyPm, items, '', { ctrl: true, name: 'n' }, cbs).selected, 1);
  assert.equal(handleCommandPaletteKey(keyPm, items, '', { ctrl: true, name: 'p' }, cbs).selected, 0);

  // Typing printable chars (including q, j, k, /)
  handleCommandPaletteKey(keyPm, items, 'q', {}, cbs);
  handleCommandPaletteKey(keyPm, items, 'j', {}, cbs);
  assert.equal(keyPm.query, 'qj');
  handleCommandPaletteKey(keyPm, items, '\x7f', { name: 'backspace' }, cbs);
  assert.equal(keyPm.query, 'q');
  handleCommandPaletteKey(keyPm, items, '', { ctrl: true, name: 'u' }, cbs);
  assert.equal(keyPm.query, '');

  // Enter executes selected item; Enter on empty list is noop
  assert.equal(handleCommandPaletteKey(keyPm, [], '\r', { name: 'return' }, cbs).action, 'noop');
  const enterRes = handleCommandPaletteKey(keyPm, items, '\r', { name: 'return' }, cbs);
  assert.equal(enterRes.action, 'execute');
  assert.equal(executed, items[0].id);
  assert.equal(closed, 1);

  // Esc closes
  assert.equal(handleCommandPaletteKey(keyPm, items, '\x1b', { name: 'escape' }, cbs).action, 'close');
  assert.equal(closed, 2);
  assert.equal(handleCommandPaletteKey(keyPm, items, '', { ctrl: true, name: 'z' }, cbs).action, 'noop');
  assert.ok(renders > 0);

  // handleCommandPalettePaste: strips control/ANSI, collapses newlines/tabs, caps at 256
  const pastePm = createCommandPaletteState();
  assert.equal(handleCommandPalettePaste(null, 'hi'), false);
  assert.equal(handleCommandPalettePaste(pastePm, '\x1b[31m\x00'), false);
  assert.equal(handleCommandPalettePaste(pastePm, '  \x1b[32mhello\r\n\tworld  '), true);
  assert.equal(pastePm.query, '  hello world  ');
  handleCommandPalettePaste(pastePm, 'x'.repeat(400));
  assert.equal(pastePm.query.length, 256);
});

test('tui/doctor: filtering, sorting, master panel, and inspector panel across diagnostic kinds', () => {
  const sampleItems = [
    { key: '1', kind: 'repair', severity: 'error', title: 'Hermes broken', harness: { name: 'Hermes', healthDetail: 'pip error', repairAction: { label: 'hermes pm repair' }, doctorAction: { label: 'hermes doctor' } }, detail: 'Needs repair' },
    { key: '2', kind: 'config-syntax', severity: 'error', title: 'Bad JSON', path: '/cfg/a.json', configResult: { harness: 'Claude', format: 'json', errorLine: 4, errorMessage: 'Unexpected token' } },
    { key: '3', kind: 'config-syntax', severity: 'info', title: 'Skipped JSON', path: '/cfg/big.json', sizeBytes: 700000, configResult: { harness: 'Codex', format: 'json', status: 'skipped', sizeBytes: 700000 } },
    { key: '4', kind: 'config-syntax', severity: 'warn', title: 'Unreadable JSON', path: '/cfg/nope.json', configResult: { harness: 'Codex', format: 'toml', status: 'unreadable' } },
    { key: '5', kind: 'mcp-broken', severity: 'error', title: 'Broken MCP', path: '/cfg/mcp.json', detail: 'Not found', mcp: { name: 'srv', source: 'Claude', transport: 'stdio', target: 'missing-bin' } },
    { key: '6', kind: 'lsp-broken', severity: 'error', title: 'Missing pyright LSP', path: '/cfg/lsp.json', detail: 'pyright-langserver not found', lsp: { name: 'pyright', language: 'Python', command: 'pyright-langserver', source: 'OpenCode' } },
    { key: '7', kind: 'lsp-off-path', severity: 'warn', title: 'Off-path LSP', path: '/opt/lsp/bin', addPathDir: '/opt/lsp', lsp: { name: 'gopls', language: 'Go' } },
    { key: '8', kind: 'path', severity: 'warn', title: 'Off PATH', addPathDir: '/opt/cli', harness: { name: 'Agy', activePath: '/opt/cli/agy' } },
    { key: '9', kind: 'duplicate', severity: 'warn', title: 'Dup install', sizeBytes: 5000, harness: { name: 'Claude', source: 'native' }, duplicate: { source: 'npm', version: '1.0', sizeBytes: 5000, reason: 'shadowed', path: '/npm/claude', removeAction: { label: 'npm rm -g' } } },
    { key: '10', kind: 'arch', severity: 'warn', title: 'Arch mismatch', detail: 'Emulated', harness: { name: 'Tool', arch: 'x64', hostArch: 'arm64', activePath: '/bin/tool', fixArchAction: { label: 'Reinstall', available: true, cmd: 'npm' } } },
    { key: '11', kind: 'cache-bloat', severity: 'warn', title: 'Cache bloat', sizeBytes: 900000, cacheDirs: ['/cache/a'], detail: 'Large cache', harness: { name: 'Claude' } },
    { key: '12', kind: 'stale-lock', severity: 'warn', title: 'Stale lock', sizeBytes: 12, path: '/tmp/a.lock', detail: 'Old lock', harness: { name: 'Codex' } },
    { key: '13', kind: 'path-hygiene', severity: 'warn', title: 'Dead PATH', hygieneKind: 'dead', dirs: ['/dead1', '/dead2', '/dead3', '/dead4', '/dead5'] },
    { key: '14', kind: 'toolchain', severity: 'warn', title: 'Missing python', detail: 'Not found', toolchain: { name: 'python3', essential: true } },
    { key: '15', kind: 'auth', severity: 'info', title: 'Auth check', auth: { name: 'OpenAI', present: true, hasAuthFile: true, hasEnvKey: false, expectedEnvVars: ['OPENAI_API_KEY'] } },
    { key: '16', kind: 'artifact', severity: 'info', title: 'claude.old', sizeBytes: 4096, artifact: { name: 'claude.old', type: 'old-binary', sizeBytes: 4096, path: '/bin/claude.old' } },
    { key: '17', kind: 'shim', severity: 'info', title: 'VS Code shim', path: '/shim/code' },
  ];

  assert.equal(DOCTOR_FILTERS.length, 6);
  assert.equal(DOCTOR_SORTS.length, 4);
  assert.equal(filterDoctorItemsByCategory(sampleItems, 'all').length, sampleItems.length);
  assert.equal(filterDoctorItemsByCategory(sampleItems, 'errors').length, 4);
  assert.equal(filterDoctorItemsByCategory(sampleItems, 'config').length, 4);
  assert.equal(filterDoctorItemsByCategory(sampleItems, 'ecosystem').length, 3);
  assert.equal(filterDoctorItemsByCategory(sampleItems, 'installs').length, 4);
  assert.equal(filterDoctorItemsByCategory(sampleItems, 'path-cache').length, 6);

  const state = {
    selected: 0,
    tabFilter: { doctor: 'all' },
    tabSort: { doctor: 'size' },
    doctorDiagnostics: {
      items: sampleItems,
      toolchains: [{ name: 'node', available: true }, { name: 'python3', available: false }],
      pathHygiene: { deadDirs: ['/dead1'], duplicates: [], unprobedDirs: [] },
      authPresence: { envVars: [{ name: 'OPENAI_API_KEY', present: false }] },
    },
  };

  const bySize = getDoctorDisplayItems(state);
  assert.equal(bySize[0].key, '11');
  const byName = getDoctorDisplayItems({ ...state, tabSort: { doctor: 'name' } });
  assert.equal(byName[0].title, 'Arch mismatch');
  const byKind = getDoctorDisplayItems({ ...state, tabSort: { doctor: 'kind' } });
  assert.equal(byKind[0].kind, 'repair');
  const filtered = getDoctorDisplayItems({ ...state, filter: 'pyright' });
  assert.equal(filtered.length, 1);

  // Fallback synthesis when doctorDiagnostics is absent
  const fallbackList = getDoctorDisplayItems({
    harnesses: [
      {
        id: 'h1',
        name: 'H1',
        installed: true,
        health: 'needs-repair',
        inPath: false,
        addToPathAction: { dir: '/opt/h1' },
        duplicates: [{ source: 'npm', path: '/npm/h1', sizeBytes: 100 }],
        archMismatch: true,
        arch: 'x64',
        hostArch: 'arm64',
        shimOnly: true,
      },
    ],
    artifacts: [{ name: 'old', path: '/bin/old', type: 'old-binary', sizeBytes: 20 }],
  });
  assert.equal(fallbackList.length, 6);

  // Master panel: loading, populated with hitMap, clean empty
  const loadingBox = buildDoctorMasterPanel({ loading: true, statusMessage: 'Checking…' }, 80, 14);
  assert.ok(stripAnsi(loadingBox.join('\n')).includes('Checking'));

  const hitMap = {};
  const masterBox = buildDoctorMasterPanel(state, 90, 16, hitMap);
  assert.equal(masterBox.length, 16);
  assert.ok(hitMap.filterPills.length > 0 && hitMap.sortPill && hitMap.rows.length > 0);

  const cleanBox = buildDoctorMasterPanel({ doctorDiagnostics: { items: [] } }, 80, 14);
  assert.ok(stripAnsi(cleanBox.join('\n')).includes('All clean'));

  // Inspector panel: null selection (pane & popup) + every item kind
  const inspEmptyPane = buildDoctorInspectorPanel(state, null, 48, 16);
  assert.ok(stripAnsi(inspEmptyPane.join('\n')).includes('System Health'));
  const inspEmptyPopup = buildDoctorInspectorPanel(state, null, 60, 14, {}, { isPopup: true });
  assert.ok(stripAnsi(inspEmptyPopup.join('\n')).includes('Item Details'));

  for (const item of sampleItems) {
    const box = buildDoctorInspectorPanel(state, item, 52, 16, {});
    assert.equal(box.length, 16, `inspector height for kind ${item.kind}`);
  }
});

test('tui/ecosystem: harnesses, items, rail, master layouts, inspector, and action menus', () => {
  const ecoState = {
    selected: 0,
    tabFilter: { ecosystem: 'all' },
    tabSort: { ecosystem: 'type' },
    harnesses: [{ id: 'claude', installed: true }, { id: 'codex', installed: true }],
    ecosystem: {
      mcpServers: [
        { name: 'github', harnessId: 'claude', source: 'Claude Code', transport: 'stdio', command: 'npx', target: 'npx @mcp/gh', configPath: '/cfg/claude.json', resolvedPath: '/usr/bin/npx', sharedCount: 2 },
        { name: 'github', harnessId: 'codex', source: 'Codex CLI', transport: 'http', url: 'https://mcp.example.com', configPath: '/cfg/codex.toml', broken: true, urlMissing: true },
      ],
      skills: [
        { id: 'tdd', name: 'TDD', scopes: ['Claude (~/.claude)', 'Universal (~/.agents)'], paths: ['/a/SKILL.md', '/b/SKILL.md'], description: 'Test first' },
        { id: 'solo', name: 'Solo', scopes: ['Hermes'], path: '/h/SKILL.md', description: 'Single copy' },
      ],
      lsps: [
        { id: 'ts', name: 'tsserver', language: 'TypeScript', command: 'typescript-language-server', inPath: true, path: '/usr/bin/tsserver', configuredIn: ['claude'], configPath: '/cfg/lsp.json' },
        { id: 'py', name: 'pyright', language: 'Python', command: 'pyright', broken: true, configuredIn: ['codex'] },
        { id: 'go', name: 'gopls', language: 'Go', command: 'gopls', inPath: false, path: '/opt/go/bin/gopls', configuredIn: ['opencode'] },
        { id: 'rs', name: 'rust-analyzer', language: 'Rust', command: 'rust-analyzer', workspaceRelative: true },
      ],
      configs: [
        {
          id: 'claude',
          name: 'Claude Code',
          hasConfig: true,
          hasAuth: true,
          configured: true,
          primaryPath: '/home/.claude/settings.json',
          configFiles: [
            { label: 'settings.json', path: '/home/.claude/settings.json', exists: true, isAuth: false, sizeBytes: 512 },
            { label: 'credentials.json', path: '/home/.claude/credentials.json', exists: true, isAuth: true, sizeBytes: 128 },
          ],
        },
        {
          id: 'gemini',
          name: 'Gemini CLI',
          hasConfig: false,
          hasAuth: false,
          configured: false,
          configFiles: [{ label: 'settings.json', path: '/home/.gemini/settings.json', exists: false, isAuth: false }],
        },
      ],
      rules: [
        { id: 'r1', fileName: 'CLAUDE.md', harnessId: 'claude', harness: 'Claude Code', scope: 'workspace', sizeBytes: 1024, modifiedAt: '2026-12-01T10:30:00Z', path: '/repo/CLAUDE.md' },
        { id: 'r2', fileName: 'AGENTS.md', harness: 'Antigravity', scope: 'global', sizeBytes: 256, mtimeMs: Date.UTC(2026, 11, 2), path: '/home/AGENTS.md' },
      ],
    },
  };

  assert.equal(ECOSYSTEM_SECTIONS.length, 10);
  assert.equal(ECOSYSTEM_SORTS.length, 4);

  const harnesses = getEcosystemHarnesses(ecoState);
  assert.equal(harnesses[0], 'all');
  assert.ok(harnesses.includes('claude') && harnesses.includes('codex') && harnesses.includes('agy'));

  // Flat vs grouped MCP, hide unconfigured, pivot, search, and sorts
  const flatItems = getEcosystemItems(ecoState);
  assert.ok(flatItems.some((i) => i.kind === 'mcp'));
  const groupedItems = getEcosystemItems({ ...ecoState, ecosystemGroupedMcp: true, ecosystemHideUnconfigured: true });
  assert.ok(groupedItems.some((i) => i.kind === 'mcp-group' && i.hasIssue));
  assert.ok(!groupedItems.some((i) => i.kind === 'config' && i.harnessId === 'gemini'));

  const pivoted = getEcosystemItems({ ...ecoState, ecosystemHarnessPivot: 'claude' });
  assert.ok(pivoted.length > 0 && pivoted.every((r) => r.harnessId === 'claude' || r.harnessIds.includes('claude')));
  assert.equal(getEcosystemItems({ ...ecoState, filter: 'CLAUDE.md' }).length, 1);
  for (const sortId of ['type', 'name', 'source', 'status']) {
    assert.ok(getEcosystemItems({ ...ecoState, tabSort: { ecosystem: sortId } }).length > 0);
  }

  // Section rail with hitMap
  const railHit = {};
  const rail = buildEcosystemSectionRail({ ...ecoState, ecosystemGroupedMcp: true, ecosystemHideUnconfigured: true, ecosystemHarnessPivot: 'claude' }, 24, 18, railHit);
  assert.equal(rail.length, 18);
  assert.ok(railHit.filterPills.length > 0 && railHit.ecoGroupBtn && railHit.ecoHideBtn && railHit.ecoPivotBtn);

  // Master panel across every section + loading + empty
  assert.ok(stripAnsi(buildEcosystemMasterPanel({ loading: true }, 70, 12).join('\n')).includes('Scanning ecosystem'));
  for (const sec of ['all', 'issues', 'mcp', 'skill', 'lsp', 'config', 'rule', 'hook']) {
    const hm = {};
    const panel = buildEcosystemMasterPanel(
      { ...ecoState, tabFilter: { ecosystem: sec }, ecosystemGroupedMcp: sec === 'mcp' },
      78,
      14,
      hm,
      { skipFilterPills: sec === 'rule' }
    );
    assert.equal(panel.length, 14, `ecosystem master section ${sec}`);
  }
  const flatMcpPanel = buildEcosystemMasterPanel({ ...ecoState, tabFilter: { ecosystem: 'mcp' } }, 78, 14);
  assert.equal(flatMcpPanel.length, 14);
  const emptyIssues = buildEcosystemMasterPanel({ tabFilter: { ecosystem: 'issues' }, ecosystem: {} }, 70, 12);
  assert.ok(stripAnsi(emptyIssues.join('\n')).includes('No ecosystem issues'));

  // Inspector panel + action menus across all item kinds
  assert.ok(stripAnsi(buildEcosystemInspectorPanel(ecoState, null, 46, 12).join('\n')).includes('Select an item'));
  assert.ok(stripAnsi(buildEcosystemInspectorPanel(ecoState, null, 52, 12, null, { isPopup: true }).join('\n')).includes('Item Details'));
  assert.equal(buildEcosystemActionMenu(null), null);

  const allKindsItems = [
    ...getEcosystemItems({ ...ecoState, ecosystemGroupedMcp: true }).filter((i) => i.kind === 'mcp-group'),
    ...flatItems,
  ];
  const cbLog = [];
  const callbacks = {
    onPreview: (it) => cbLog.push(['preview', it.name]),
    onOpen: (p) => cbLog.push(['open', p]),
    onOpenFolder: (p) => cbLog.push(['folder', p]),
    onCopyPath: (p) => cbLog.push(['copy', p]),
    onAddToPath: (d) => cbLog.push(['add-path', d]),
    onInstallInDiscover: (q) => cbLog.push(['discover', q.kind]),
    onRemoveSkillCopy: (p) => cbLog.push(['rm-skill', p]),
  };

  for (const row of allKindsItems) {
    const insp = buildEcosystemInspectorPanel(ecoState, row, 50, 18, {});
    assert.equal(insp.length, 18, `ecosystem inspector ${row.kind}`);
    const menu = buildEcosystemActionMenu(row, callbacks);
    assert.ok(menu && Array.isArray(menu.actions));
    for (const act of menu.actions) {
      act.run();
    }
    if (row.kind === 'config' && row.harnessId === 'claude') {
      // Auth file must only offer protected preview / folder reveal, never raw open
      assert.ok(menu.actions.some((a) => a.label.includes('[protected]')));
      assert.ok(!menu.actions.some((a) => a.id === 'open:/home/.claude/credentials.json'));
    }
  }
  assert.ok(cbLog.length > 0);
});

// ═════════════════════════════════════════════════════════════════════════════
// 9. scripts/check-coverage.mjs
// ═════════════════════════════════════════════════════════════════════════════

test('check-coverage: LCOV same-name function merging, missing-file accounting, and spec fallback parser', async () => {
  const {
    parseLcovReport,
    parseSpecCoverageReport,
    isUnsupportedLcovReporterError,
  } = await import('../../scripts/check-coverage.mjs');

  withTempDir((tmpRepo) => {
    const srcDir = path.join(tmpRepo, 'src');
    const nestedDir = path.join(srcDir, 'tui');
    const binDir = path.join(tmpRepo, 'bin');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const coveredFile = path.join(srcDir, 'alpha.js');
    const untestedFile = path.join(nestedDir, 'untested.js');
    const binFile = path.join(binDir, 'cli.mjs');

    fs.writeFileSync(coveredFile, 'export const a = 1;\nexport const b = 2;\n', 'utf8');
    fs.writeFileSync(
      untestedFile,
      [
        'export function neverRun(x) {',
        '  if (x) return 1;',
        '  return 2;',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(binFile, 'console.log("hi");\n', 'utf8');

    // Two LCOV records for src/alpha.js with two distinct `run` functions (one hit, one unhit)
    const lcovText = [
      'TN:',
      `SF:${coveredFile}`,
      'FN:10,run',
      'FN:42,run',
      'FNDA:3,run',
      'FNDA:0,run',
      'FNF:2',
      'FNH:1',
      'DA:1,1',
      'DA:2,0',
      'LF:2',
      'LH:1',
      'BRDA:1,0,0,1',
      'BRDA:1,0,1,0',
      'BRF:2',
      'BRH:1',
      'end_of_record',
      'TN:',
      `SF:${coveredFile}`,
      'FN:10,run',
      'FN:42,run',
      'FNDA:0,run',
      'FNDA:0,run',
      'FNF:2',
      'FNH:0',
      'DA:1,0',
      'DA:2,1',
      'LF:2',
      'LH:1',
      'BRDA:1,0,0,0',
      'BRDA:1,0,1,1',
      'BRF:2',
      'BRH:1',
      'end_of_record',
    ].join('\n');

    const lcovReport = parseLcovReport(lcovText, tmpRepo);
    assert.equal(lcovReport.matchedFiles, 1);
    assert.equal(lcovReport.missingFiles, 2);
    assert.equal(lcovReport.files.length, 3);

    const alpha = lcovReport.files.find((f) => f.file === 'src/alpha.js');
    assert.equal(alpha.functionsFound, 2);
    assert.equal(alpha.functionsHit, 1);
    assert.equal(alpha.functionsPct, 50);
    assert.equal(alpha.linesFound, 2);
    assert.equal(alpha.linesHit, 2);
    assert.equal(alpha.branchesFound, 2);
    assert.equal(alpha.branchesHit, 2);

    const untested = lcovReport.files.find((f) => f.file === 'src/tui/untested.js');
    assert.equal(untested.missingFromReport, true);
    assert.equal(untested.linesFound, 4);
    assert.equal(untested.linesHit, 0);
    assert.equal(untested.linesPct, 0);
    assert.equal(untested.branchesPct, 0);
    assert.equal(untested.functionsPct, 0);

    const cli = lcovReport.files.find((f) => f.file === 'bin/cli.mjs');
    assert.equal(cli.missingFromReport, true);
    assert.equal(cli.linesFound, 1);
    assert.equal(cli.linesHit, 0);
    assert.ok(lcovReport.totals.linesPct < 50);

    // Spec coverage parser: tree-indented format (Node 20.13+ / 22+)
    const treeSpecOutput = [
      '✔ sample test (1.0ms)',
      'ℹ start of coverage report',
      'ℹ --------------------------------------------------',
      'ℹ file           | line % | branch % | funcs % | uncovered lines',
      'ℹ --------------------------------------------------',
      'ℹ bin            |        |          |         | ',
      'ℹ  cli.mjs       | 100.00 |   100.00 |  100.00 | ',
      'ℹ src            |        |          |         | ',
      'ℹ  alpha.js      |  50.00 |    50.00 |   50.00 | 2',
      'ℹ test           |        |          |         | ',
      'ℹ  demo.test.js  | 100.00 |   100.00 |  100.00 | ',
      'ℹ --------------------------------------------------',
      'ℹ all files      |  75.00 |    75.00 |   75.00 | ',
      'ℹ --------------------------------------------------',
      'ℹ end of coverage report',
    ].join('\n');

    const treeReport = parseSpecCoverageReport(treeSpecOutput, tmpRepo);
    assert.equal(treeReport.matchedFiles, 2);
    assert.equal(treeReport.missingFiles, 1);
    assert.equal(treeReport.files.length, 3);
    assert.equal(treeReport.files.find((f) => f.file === 'src/alpha.js')?.linesPct, 50);
    assert.equal(treeReport.files.find((f) => f.file === 'bin/cli.mjs')?.linesPct, 100);
    assert.equal(treeReport.files.find((f) => f.file === 'src/tui/untested.js')?.linesPct, 0);
    assert.equal(treeReport.files.some((f) => f.file.startsWith('test/')), false);

    // Spec coverage parser: flat relative-path format (Node 20.0–20.12)
    const flatSpecOutput = [
      'ℹ start of coverage report',
      'ℹ file                | line % | branch % | funcs % | uncovered lines',
      'ℹ bin/cli.mjs         | 100.00 |   100.00 |  100.00 | ',
      'ℹ src/alpha.js        |  50.00 |    75.00 |  100.00 | 2',
      'ℹ src/tui/untested.js |  25.00 |    50.00 |    0.00 | 2-4',
      'ℹ all files           |  58.33 |    75.00 |   66.67 | ',
      'ℹ end of coverage report',
    ].join('\n');

    const flatReport = parseSpecCoverageReport(flatSpecOutput, tmpRepo);
    assert.equal(flatReport.matchedFiles, 3);
    assert.equal(flatReport.missingFiles, 0);
    assert.equal(flatReport.files.find((f) => f.file === 'src/tui/untested.js')?.linesUncovered, 3);
    assert.equal(flatReport.files.find((f) => f.file === 'src/tui/untested.js')?.linesFound, 4);

    // Unsupported lcov reporter detection
    assert.equal(
      isUnsupportedLcovReporterError({
        status: 1,
        stderr: "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'lcov' imported from /repo/",
        stdout: '',
      }),
      true
    );
    assert.equal(
      isUnsupportedLcovReporterError({
        status: 1,
        stderr: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal',
        stdout: '',
      }),
      false
    );
    assert.equal(isUnsupportedLcovReporterError({ status: 0, stderr: 'lcov', stdout: '' }), false);
  });
});
