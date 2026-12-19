import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IS_WIN } from '../src/platform.js';
import {
  buildUtilityUpdateAction,
  buildUtilityUpdateWithheldReason,
  checkBundledPathPrecedence,
  classifyUtilitySource,
  detectBundledUtilityHarness,
  resolveStandaloneInstallerCommand,
  resolveStandaloneUtilityInstallAction,
  scanInstalledUtilities,
  scanInstalledUtilitiesAsync,
} from '../src/utilities.js';
import { buildInspectorPanel } from '../src/tui/render-panels.js';
import { createActionMenuController } from '../src/tui/action-menu.js';
import { buildConfirmModal } from '../src/tui/modals.js';
import { createInitialTuiState, renderFrame } from '../src/tui.js';
import {
  getIconMode,
  setColorEnabled,
  setIconMode,
  stripAnsi,
  visibleLength,
} from '../src/ansi.js';
import { rmTemp } from './helpers/rm-temp.js';

function makeTempDir(prefix = 'hm-213-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    rmTemp(dir);
  } catch {}
}

function createFakeExecutable(dir, cmdName, versionLine = '1.0.0') {
  fs.mkdirSync(dir, { recursive: true });
  if (IS_WIN) {
    const cmdPath = path.join(dir, `${cmdName}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\necho ${versionLine}\r\n`, 'utf8');
    return cmdPath;
  }
  const binPath = path.join(dir, cmdName);
  const body = `#!/bin/sh\nprintf '%s\\n' '${versionLine.replace(/'/g, "'\\''")}'\n`;
  fs.writeFileSync(binPath, body, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

function createFakeUvExecutable(dir, versionLine = 'uv 0.5.1') {
  fs.mkdirSync(dir, { recursive: true });
  if (IS_WIN) {
    // Standalone uv on Windows must be a real .exe basename (never .cmd)
    const exePath = path.join(dir, 'uv.exe');
    fs.writeFileSync(exePath, 'MZ', 'utf8');
    return exePath;
  }
  return createFakeExecutable(dir, 'uv', versionLine);
}

function writeUvReceipt(homeDir, installPrefix, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const receiptDir = isWin
    ? path.join(homeDir, 'AppData', 'Local', 'uv')
    : path.join(homeDir, '.config', 'uv');
  fs.mkdirSync(receiptDir, { recursive: true });
  const receiptPath = path.join(receiptDir, 'uv-receipt.json');
  fs.writeFileSync(
    receiptPath,
    JSON.stringify({
      binaries: ['uv', 'uvx'],
      install_layout: opts.installLayout ?? 'flat',
      install_prefix: installPrefix,
    }),
    'utf8'
  );
  return receiptPath;
}

test('#213: detectBundledUtilityHarness and classifyUtilitySource recognize known harness bin dirs across platforms without prefix collisions', () => {
  const positiveCases = [
    {
      label: 'Pi agent bin (POSIX)',
      platform: 'linux',
      homeDir: '/home/dev',
      activePath: '/home/dev/.pi/agent/bin/fd',
      expectedSource: 'bundled (Pi)',
      expectedId: 'pi',
      expectedName: 'Pi Coding Agent',
    },
    {
      label: 'Pi short bin (POSIX)',
      platform: 'darwin',
      homeDir: '/Users/dev',
      activePath: '/Users/dev/.pi/bin/rg',
      expectedSource: 'bundled (Pi)',
      expectedId: 'pi',
      expectedName: 'Pi Coding Agent',
    },
    {
      label: 'Pi agent bin (Windows)',
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      activePath: 'C:\\Users\\Dev\\.pi\\agent\\bin\\rg.exe',
      expectedSource: 'bundled (Pi)',
      expectedId: 'pi',
      expectedName: 'Pi Coding Agent',
    },
    {
      label: 'Hermes LocalAppData bin (Windows)',
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      localAppDataDir: 'C:\\Users\\Dev\\AppData\\Local',
      activePath: 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin\\uv.exe',
      expectedSource: 'bundled (Hermes)',
      expectedId: 'hermes',
      expectedName: 'Hermes Agent',
    },
    {
      label: 'Hermes custom LOCALAPPDATA bin (Windows)',
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      localAppDataDir: 'D:\\CustomLocal',
      activePath: 'D:\\CustomLocal\\hermes\\bin\\uv.exe',
      expectedSource: 'bundled (Hermes)',
      expectedId: 'hermes',
      expectedName: 'Hermes Agent',
    },
    {
      label: 'Hermes home bin (POSIX)',
      platform: 'linux',
      homeDir: '/home/dev',
      activePath: '/home/dev/.hermes/bin/uv',
      expectedSource: 'bundled (Hermes)',
      expectedId: 'hermes',
      expectedName: 'Hermes Agent',
    },
    {
      label: 'OpenCode bin (POSIX)',
      platform: 'linux',
      homeDir: '/home/dev',
      activePath: '/home/dev/.opencode/bin/rg',
      expectedSource: 'bundled (OpenCode)',
      expectedId: 'opencode',
      expectedName: 'OpenCode',
    },
    {
      label: 'Grok bin (POSIX)',
      platform: 'linux',
      homeDir: '/home/dev',
      activePath: '/home/dev/.grok/bin/rg',
      expectedSource: 'bundled (Grok)',
      expectedId: 'grok',
      expectedName: 'Grok Build',
    },
    {
      label: 'Claude managed bin (POSIX)',
      platform: 'linux',
      homeDir: '/home/dev',
      activePath: '/home/dev/.claude/bin/rg',
      expectedSource: 'bundled (Claude)',
      expectedId: 'claude',
      expectedName: 'Claude Code',
    },
    {
      label: 'Codex managed bin (Windows)',
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      localAppDataDir: 'C:\\Users\\Dev\\AppData\\Local',
      activePath: 'C:\\Users\\Dev\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\rg.exe',
      expectedSource: 'bundled (Codex)',
      expectedId: 'codex',
      expectedName: 'OpenAI Codex CLI',
    },
    {
      label: 'Aider managed bin (POSIX)',
      platform: 'linux',
      homeDir: '/home/dev',
      activePath: '/home/dev/.aider/bin/rg',
      expectedSource: 'bundled (Aider)',
      expectedId: 'aider',
      expectedName: 'Aider',
    },
    {
      label: 'Goose managed bin (Windows)',
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      localAppDataDir: 'C:\\Users\\Dev\\AppData\\Local',
      activePath: 'C:\\Users\\Dev\\AppData\\Local\\Programs\\Goose\\bin\\uv.exe',
      expectedSource: 'bundled (Goose)',
      expectedId: 'goose',
      expectedName: 'Goose',
    },
  ];

  for (const tc of positiveCases) {
    const dir = tc.platform === 'win32' ? path.win32.dirname(tc.activePath) : path.posix.dirname(tc.activePath);
    const opts = {
      platform: tc.platform,
      homeDir: tc.homeDir,
      localAppDataDir: tc.localAppDataDir,
      realpathSync: () => tc.activePath,
    };
    const info = detectBundledUtilityHarness(tc.activePath, opts);
    assert.ok(info, `${tc.label}: expected bundled harness match`);
    assert.equal(info.harnessId, tc.expectedId, tc.label);
    assert.equal(info.harnessName, tc.expectedName, tc.label);
    assert.equal(info.source, tc.expectedSource, tc.label);

    const src = classifyUtilitySource(tc.activePath, dir, true, null, opts);
    assert.equal(src, tc.expectedSource, `${tc.label}: classifyUtilitySource mismatch`);
  }

  // Sibling / prefix-collision directories MUST NOT match
  const negativeCases = [
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.pi-extra/agent/bin/fd' },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.pi-extra/bin/rg' },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.pi/agent/bin-extra/fd' },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.hermes-backup/bin/uv' },
    {
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      localAppDataDir: 'C:\\Users\\Dev\\AppData\\Local',
      activePath: 'C:\\Users\\Dev\\AppData\\Local\\hermes-extra\\bin\\uv.exe',
    },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.opencode-dev/bin/rg' },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.grok2/bin/rg' },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/usr/bin/rg' },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.local/bin/uv' },
  ];

  for (const tc of negativeCases) {
    const dir = tc.platform === 'win32' ? path.win32.dirname(tc.activePath) : path.posix.dirname(tc.activePath);
    const opts = {
      platform: tc.platform,
      homeDir: tc.homeDir,
      localAppDataDir: tc.localAppDataDir,
      realpathSync: () => tc.activePath,
    };
    assert.equal(detectBundledUtilityHarness(tc.activePath, opts), null, `Must not collide: ${tc.activePath}`);
    const src = classifyUtilitySource(tc.activePath, dir, true, null, opts);
    assert.ok(!String(src || '').startsWith('bundled ('), `Must not classify as bundled: ${tc.activePath} -> ${src}`);
  }
});

test('#213: buildUtilityUpdateAction enables `uv self update` ONLY for standalone uv and withholds unsafe/managed installs', () => {
  const uvSpec = {
    id: 'util-uv',
    name: 'uv',
    checkCmd: 'uv',
    installWin: { label: 'winget install astral-sh.uv', cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'] },
    installMac: { label: 'brew install uv', cmd: 'brew', args: ['install', 'uv'] },
  };

  // Standalone ~/.local/bin/uv on Linux & Windows (with matching uv-receipt.json)
  assert.deepEqual(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv', 'uvx'], install_layout: 'flat', install_prefix: '/home/dev/.local/bin' },
    }),
    { cmd: '/home/dev/.local/bin/uv', args: ['self', 'update'], label: 'uv self update' }
  );
  assert.deepEqual(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'win32',
      activePath: 'C:\\Users\\Dev\\.local\\bin\\uv.exe',
      uvReceipt: { binaries: ['uv.exe', 'uvx.exe'], install_layout: 'flat', install_prefix: 'C:\\Users\\Dev\\.local\\bin' },
    }),
    { cmd: 'C:\\Users\\Dev\\.local\\bin\\uv.exe', args: ['self', 'update'], label: 'uv self update' }
  );
  // Receipt install_prefix pointing to parent prefix (~/.local -> ~/.local/bin) also matches
  assert.deepEqual(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv'], install_prefix: '/home/dev/.local' },
    }),
    { cmd: '/home/dev/.local/bin/uv', args: ['self', 'update'], label: 'uv self update' }
  );
  // Missing activePath or missing uv-receipt.json MUST fail closed (e.g. pip install --user uv in ~/.local/bin)
  assert.equal(buildUtilityUpdateAction(uvSpec, 'user-bin', { platform: 'linux' }), null);
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: null,
    }),
    null,
    'pip install --user uv without uv-receipt.json must withhold uv self update'
  );
  // Custom standalone dir on PATH with matching uv-receipt.json
  assert.deepEqual(
    buildUtilityUpdateAction(uvSpec, 'PATH', {
      platform: 'linux',
      activePath: '/home/dev/bin/uv',
      realpathSync: () => '/home/dev/bin/uv',
      uvReceipt: { binaries: ['uv'], install_layout: 'flat', install_prefix: '/home/dev/bin' },
    }),
    { cmd: '/home/dev/bin/uv', args: ['self', 'update'], label: 'uv self update' }
  );

  // WinGet-owned uv on Windows uses winget upgrade (NOT uv self update or winget install)
  assert.deepEqual(
    buildUtilityUpdateAction(uvSpec, 'winget', {
      platform: 'win32',
      activePath: 'C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\uv.exe',
    }),
    { cmd: 'winget', args: ['upgrade', '--id', 'astral-sh.uv', '-e'], label: 'winget upgrade --id astral-sh.uv -e' }
  );

  // Disallowed / non-standalone cases MUST return null (never uv self update)
  const disallowed = [
    { label: 'Hermes bundled', source: 'bundled (Hermes)', opts: { platform: 'win32', activePath: 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin\\uv.exe' } },
    { label: 'Pi bundled', source: 'bundled (Pi)', opts: { platform: 'linux', activePath: '/home/dev/.pi/agent/bin/uv' } },
    { label: 'Distro /usr/bin', source: 'PATH', opts: { platform: 'linux', activePath: '/usr/bin/uv', realpathSync: () => '/usr/bin/uv' } },
    { label: 'System /usr/local/bin', source: 'PATH', opts: { platform: 'darwin', activePath: '/usr/local/bin/uv', realpathSync: () => '/usr/local/bin/uv' } },
    { label: 'Nix store', source: 'PATH', opts: { platform: 'linux', activePath: '/nix/store/abc-uv/bin/uv', realpathSync: () => '/nix/store/abc-uv/bin/uv' } },
    { label: 'Snap', source: 'PATH', opts: { platform: 'linux', activePath: '/snap/bin/uv', realpathSync: () => '/snap/bin/uv' } },
    { label: 'Scoop', source: 'scoop', opts: { platform: 'win32', activePath: 'C:\\Users\\Dev\\scoop\\shims\\uv.exe' } },
    { label: 'Cargo', source: 'cargo', opts: { platform: 'linux', activePath: '/home/dev/.cargo/bin/uv' } },
    { label: 'uv tool', source: 'uv', opts: { platform: 'linux', activePath: '/home/dev/.local/bin/uv' } },
    { label: 'Python Scripts (pip)', source: 'PATH', opts: { platform: 'win32', activePath: 'C:\\Users\\Dev\\AppData\\Local\\Programs\\Python\\Python312\\Scripts\\uv.exe' } },
    { label: 'Python venv', source: 'PATH', opts: { platform: 'linux', activePath: '/home/dev/.venv/bin/uv', realpathSync: () => '/home/dev/.venv/bin/uv' } },
    { label: 'pipx venv', source: 'user-bin', opts: { platform: 'linux', activePath: '/home/dev/.local/bin/uv', realpathSync: () => '/home/dev/.local/pipx/venvs/uv/bin/uv' } },
    { label: 'Dynamic shim (mise)', source: 'PATH', opts: { platform: 'linux', activePath: '/home/dev/.local/share/mise/shims/uv', realpathSync: () => '/home/dev/.local/share/mise/shims/uv' } },
    { label: 'Chocolatey', source: 'PATH', opts: { platform: 'win32', activePath: 'C:\\ProgramData\\chocolatey\\bin\\uv.exe' } },
    { label: 'Symlink to /usr/bin', source: 'user-bin', opts: { platform: 'linux', activePath: '/home/dev/.local/bin/uv', realpathSync: () => '/usr/bin/uv' } },
    { label: 'Generic PATH without activePath', source: 'PATH', opts: { platform: 'linux' } },
  ];

  for (const tc of disallowed) {
    assert.equal(buildUtilityUpdateAction(uvSpec, tc.source, tc.opts), null, `${tc.label}: must not offer uv self update`);
  }

  // #422: Homebrew-owned uv updates through its formula, never through `uv self update`.
  const brewUv = buildUtilityUpdateAction(uvSpec, 'brew', {
    platform: 'darwin',
    activePath: '/opt/homebrew/bin/uv',
    realpathSync: () => '/opt/homebrew/Cellar/uv/0.5.0/bin/uv',
  });
  assert.deepEqual(brewUv, { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'uv'], label: 'brew upgrade uv' });
});

test('#213: scanInstalledUtilities & scanInstalledUtilitiesAsync attach bundled metadata, updateWithheldReason, and standalone uv self update', async () => {
  const root = makeTempDir('hm-213-scan-');
  try {
    const fakeHome = path.join(root, 'home');
    const piBin = path.join(fakeHome, '.pi', 'agent', 'bin');
    const hermesBin = IS_WIN
      ? path.join(fakeHome, 'AppData', 'Local', 'hermes', 'bin')
      : path.join(fakeHome, '.hermes', 'bin');
    const localBin = path.join(fakeHome, '.local', 'bin');

    createFakeExecutable(piBin, 'fd', 'fd 10.2.0');
    createFakeExecutable(hermesBin, 'rg', 'ripgrep 14.1.0');
    const standaloneUvPath = createFakeUvExecutable(localBin, 'uv 0.5.1');
    writeUvReceipt(fakeHome, localBin);

    const registry = {
      utilities: [
        {
          id: 'util-fd',
          name: 'fd',
          checkCmd: 'fd',
          install: { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
        },
        {
          id: 'util-ripgrep',
          name: 'ripgrep',
          checkCmd: 'rg',
          installWin: { cmd: 'winget', args: ['install', '--id', 'BurntSushi.ripgrep.MSVC', '-e'], label: 'winget install BurntSushi.ripgrep.MSVC' },
          install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
        },
        {
          id: 'util-uv',
          name: 'uv',
          checkCmd: 'uv',
          installWin: { cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'], label: 'winget install astral-sh.uv' },
          installMac: { cmd: 'brew', args: ['install', 'uv'], label: 'brew install uv' },
        },
      ],
    };

    const pathEnv = [piBin, hermesBin, localBin].join(path.delimiter);
    const syncRes = scanInstalledUtilities({
      registry,
      pathEnv,
      homeDir: fakeHome,
      probeVersions: false,
      allowUntrustedProbes: true,
      skipCacheWrite: true,
    });
    const asyncRes = await scanInstalledUtilitiesAsync({
      registry,
      pathEnv,
      homeDir: fakeHome,
      probeVersions: false,
      allowUntrustedProbes: true,
      skipCacheWrite: true,
    });

    for (const results of [syncRes, asyncRes]) {
      const fd = results.find((u) => u.id === 'util-fd');
      assert.equal(fd.source, 'bundled (Pi)');
      assert.equal(fd.bundledByHarnessId, 'pi');
      assert.equal(fd.bundledByHarnessName, 'Pi Coding Agent');
      assert.equal(fd.updateAction, null);
      assert.ok(typeof fd.updateWithheldReason === 'string' && fd.updateWithheldReason.includes('Pi Coding Agent'));

      const rg = results.find((u) => u.id === 'util-ripgrep');
      assert.equal(rg.source, 'bundled (Hermes)');
      assert.equal(rg.bundledByHarnessId, 'hermes');
      assert.equal(rg.bundledByHarnessName, 'Hermes Agent');
      assert.equal(rg.updateAction, null);
      assert.ok(typeof rg.updateWithheldReason === 'string' && rg.updateWithheldReason.includes('Hermes Agent'));

      const uv = results.find((u) => u.id === 'util-uv');
      assert.equal(uv.source, 'user-bin');
      assert.equal(uv.bundledByHarnessId, null);
      assert.equal(uv.bundledByHarnessName, null);
      assert.deepEqual(uv.updateAction, {
        cmd: standaloneUvPath,
        args: ['self', 'update'],
        label: 'uv self update',
      });
      assert.equal(uv.updateWithheldReason, null);
    }
  } finally {
    cleanupDir(root);
  }
});

test('#213: buildUtilityUpdateWithheldReason explains distro, Homebrew, Scoop, WinGet, and bundled cases clearly', () => {
  assert.match(
    buildUtilityUpdateWithheldReason({
      source: 'bundled (Hermes)',
      bundledByHarnessName: 'Hermes Agent',
    }),
    /Bundled with Hermes Agent/i
  );
  assert.match(
    buildUtilityUpdateWithheldReason({
      source: 'PATH',
      activePath: '/usr/bin/rg',
      platform: 'linux',
    }),
    /\/usr\/bin/i
  );
  assert.match(buildUtilityUpdateWithheldReason({ source: 'brew' }), /Homebrew/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'scoop' }), /Scoop/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'winget' }), /WinGet/i);
  assert.match(buildUtilityUpdateWithheldReason({ inExcludedCheckout: true }), /checkout/i);
});

test('#213: Inspector and Detail Popup render wrapped updateWithheldReason safely across narrow/wide widths, NO_COLOR, and ASCII', () => {
  const prevIconMode = getIconMode();
  try {
    const bundledUtil = {
      id: 'util-uv',
      name: 'uv',
      vendor: 'Astral',
      category: 'Python Toolchain',
      installed: true,
      inPath: true,
      version: '0.5.1',
      latestVersion: '0.6.0',
      outdated: true,
      updateStatus: 'outdated',
      source: 'bundled (Hermes)',
      bundledByHarnessId: 'hermes',
      bundledByHarnessName: 'Hermes Agent',
      activePath: 'C:\\Users\\dev\\AppData\\Local\\hermes\\bin\\uv.exe',
      activeDir: 'C:\\Users\\dev\\AppData\\Local\\hermes\\bin',
      updateAction: null,
      updateWithheldReason: 'Bundled with Hermes Agent — update Hermes Agent or install a standalone copy.\x1b[31m',
      description: 'Fast Python package manager.',
    };

    const state = createInitialTuiState({
      tab: 0,
      tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
      harnesses: [],
      utilities: [bundledUtil],
    });

    // Test both NO_COLOR + ASCII mode (narrow split Inspector and Detail Popup)
    setColorEnabled(false);
    setIconMode('ascii');

    const splitLines = buildInspectorPanel(state, 36, 22, { isPopup: false });
    const splitBox = splitLines.join('\n');
    const splitPlain = stripAnsi(splitBox);
    assert.equal(splitBox, splitPlain, 'NO_COLOR must emit zero ANSI escapes');
    assert.ok(splitPlain.includes('Hermes Agent'), `Split Inspector must explain bundled harness:\n${splitPlain}`);
    assert.ok(splitPlain.includes('standalone'), `Split Inspector must mention standalone option:\n${splitPlain}`);
    assert.ok(!splitPlain.includes('\x1b['), 'Sanitized reason must strip embedded ANSI escapes');
    for (const line of splitLines) {
      assert.ok(visibleLength(line) <= 36, `Split Inspector line overflowed width 36: ${visibleLength(line)}`);
    }

    const popupLines = buildInspectorPanel(state, 62, 20, { isPopup: true, unclipped: true });
    const popupBox = popupLines.join('\n');
    const popupPlain = stripAnsi(popupBox);
    assert.ok(popupPlain.includes('Bundled with Hermes Agent'), `Detail Popup must show full reason:\n${popupPlain}`);
    for (const line of popupLines) {
      assert.ok(visibleLength(line) <= 62, `Detail Popup line overflowed width 62: ${visibleLength(line)}`);
    }

    // Non-bundled distro utility with updateAction === null also renders wrapped note
    const distroUtil = {
      id: 'util-rg',
      name: 'ripgrep',
      vendor: 'BurntSushi',
      category: 'Code Search',
      installed: true,
      inPath: true,
      version: '14.0.0',
      latestVersion: '14.1.1',
      outdated: true,
      updateStatus: 'outdated',
      source: 'PATH',
      activePath: '/usr/bin/rg',
      updateAction: null,
      updateWithheldReason: 'Managed by system package manager (/usr/bin) — update via your OS package manager or install a standalone copy.',
    };
    const distroState = createInitialTuiState({
      tab: 0,
      tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
      harnesses: [],
      utilities: [distroUtil],
    });
    const distroLines = buildInspectorPanel(distroState, 44, 22, { isPopup: false });
    const distroPlain = stripAnsi(distroLines.join('\n'));
    assert.ok(distroPlain.includes('/usr/bin'), `Inspector must show distro path explanation:\n${distroPlain}`);
    for (const line of distroLines) {
      assert.ok(visibleLength(line) <= 44, `Distro Inspector overflowed width 44: ${visibleLength(line)}`);
    }

    // Full 80x24 frame invariant check
    const frame80 = renderFrame(state, 80, 24, {});
    for (const line of frame80.split('\n')) {
      assert.ok(visibleLength(line) <= 80, `80x24 frame overflowed width 80: ${visibleLength(line)}`);
    }
  } finally {
    setColorEnabled(true);
    setIconMode(prevIconMode);
  }
});

test('#213: Action Menu offers Update parent harness and Install standalone copy (with PATH precedence note) when updateAction === null', async () => {
  const hermesHarness = {
    id: 'hermes',
    name: 'Hermes Agent',
    installed: true,
    installedVersion: '1.0.0',
    updateAction: { cmd: 'hermes', args: ['update'], label: 'hermes update' },
  };
  const bundledUtil = {
    id: 'util-ripgrep',
    name: 'ripgrep',
    vendor: 'BurntSushi',
    category: 'Code Search',
    installed: true,
    inPath: true,
    version: '14.0.0',
    latestVersion: '14.1.1',
    outdated: true,
    updateStatus: 'outdated',
    source: 'bundled (Hermes)',
    bundledByHarnessId: 'hermes',
    bundledByHarnessName: 'Hermes Agent',
    activePath: IS_WIN
      ? 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin\\rg.exe'
      : '/home/dev/.hermes/bin/rg',
    activeDir: IS_WIN
      ? 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin'
      : '/home/dev/.hermes/bin',
    install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
    updateAction: null,
    updateWithheldReason: 'Bundled with Hermes Agent — update Hermes Agent or install a standalone copy.',
  };

  const state = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [hermesHarness],
    utilities: [bundledUtil],
  });

  const updatedTargets = [];
  const installedTargets = [];
  const modalsRun = [];

  const controller = createActionMenuController({
    state,
    services: {
      loadConfig: () => state.config,
      openExternalTarget: () => {},
      updateHostHarness: async (target) => {
        updatedTargets.push(target);
        return { ok: true };
      },
      installDiscoverHarness: async (target) => {
        installedTargets.push(target);
        return { ok: true };
      },
      updateWslHarness: async () => ({ ok: true }),
      repairHostHarness: async () => ({ ok: true }),
      runNativeDoctor: async () => ({ ok: true }),
      removeInstallAction: async () => ({ ok: true }),
      cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
      launchDesktopApp: () => ({ ok: true }),
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
    },
    core: {
      setNotice: () => {},
      copyTextToClipboard: () => {},
      persistConfig: () => ({ ok: true }),
      getActiveSelectionIdx: () => 0,
      render: () => {},
      refreshAll: async () => {},
      runInModal: async (title, fn, meta) => {
        modalsRun.push({ title, meta });
        await fn(() => {}, null);
      },
    },
    actions: {},
  });

  controller.openActionMenu();
  assert.ok(state.actionMenu, 'Action menu should open');
  const labels = state.actionMenu.actions.map((a) => a.label);
  assert.ok(
    labels.includes('Update parent harness (Hermes Agent)'),
    `Expected Update parent harness action, got: ${JSON.stringify(labels)}`
  );
  assert.ok(
    labels.includes('Install standalone copy'),
    `Expected Install standalone copy action, got: ${JSON.stringify(labels)}`
  );

  // Trigger Update parent harness -> updates Hermes Agent via updateHostHarness
  const parentAct = state.actionMenu.actions.find((a) => a.label === 'Update parent harness (Hermes Agent)');
  await parentAct.run();
  assert.equal(updatedTargets.length, 1);
  assert.equal(updatedTargets[0].id, 'hermes');

  const safeBinDir = makeTempDir('hm-213-safecargo-');
  const prevPath = process.env.PATH;
  const prevWinPath = process.env.Path;
  try {
    const fakeCargoPath = createFakeExecutable(safeBinDir, 'cargo', 'cargo 1.80.0');
    if (IS_WIN) {
      process.env.Path = safeBinDir;
      process.env.PATH = safeBinDir;
    } else {
      process.env.PATH = safeBinDir;
    }
    const standaloneAct = state.actionMenu.actions.find((a) => a.label === 'Install standalone copy');
    standaloneAct.run();
    assert.ok(state.confirm, 'Install standalone copy should open confirm modal');
    const confirmText = stripAnsi(state.confirm.lines.join('\n'));
    assert.match(confirmText, /cargo install ripgrep/i);
    assert.match(confirmText, /PATH|standalone|Hermes Agent/i);
    await state.confirm.onConfirm();
    assert.equal(installedTargets.length, 1);
    assert.deepEqual(installedTargets[0].defaultInstall, {
      cmd: fakeCargoPath,
      args: ['install', 'ripgrep'],
      label: 'cargo install ripgrep',
    });
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevWinPath === undefined) delete process.env.Path;
    else process.env.Path = prevWinPath;
    cleanupDir(safeBinDir);
  }

  // Direct PATH precedence helper check: bundled bin precedes standalone cargo bin on PATH
  const prec = checkBundledPathPrecedence(
    '/home/dev/.hermes/bin',
    { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: {},
      pathEnv: '/home/dev/.hermes/bin:/home/dev/.cargo/bin:/usr/bin',
    }
  );
  assert.equal(prec.bundledPrecedesStandalone, true);
  assert.match(prec.note, /precedes/i);

  const resolvedStandalone = resolveStandaloneUtilityInstallAction(
    {
      installWin: { cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'], label: 'winget install astral-sh.uv' },
      installMac: { cmd: 'brew', args: ['install', 'uv'], label: 'brew install uv' },
    },
    { platform: 'win32' }
  );
  assert.deepEqual(resolvedStandalone, {
    cmd: 'winget',
    args: ['install', '--id', 'astral-sh.uv', '-e'],
    label: 'winget install --id astral-sh.uv -e',
  });
});

test('#213: Action Menu falls back to parent defaultInstall when parent harness has no updateAction, and omits parent action when not installed', async () => {
  const parentDefaultOnly = {
    id: 'pi',
    name: 'Pi Coding Agent',
    installed: true,
    updateAction: null,
    defaultInstall: {
      cmd: 'npm',
      args: ['install', '-g', '@earendil-works/pi-coding-agent@latest'],
      label: 'npm install -g @earendil-works/pi-coding-agent',
    },
  };
  const util = {
    id: 'util-fd',
    name: 'fd',
    installed: true,
    inPath: true,
    source: 'bundled (Pi)',
    bundledByHarnessId: 'pi',
    bundledByHarnessName: 'Pi Coding Agent',
    activePath: '/home/dev/.pi/agent/bin/fd',
    activeDir: '/home/dev/.pi/agent/bin',
    install: { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
    updateAction: null,
  };

  const state = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [parentDefaultOnly],
    utilities: [util],
  });

  const installedTargets = [];
  const controller = createActionMenuController({
    state,
    services: {
      loadConfig: () => state.config,
      openExternalTarget: () => {},
      updateHostHarness: async () => ({ ok: true }),
      installDiscoverHarness: async (target) => {
        installedTargets.push(target);
        return { ok: true };
      },
      updateWslHarness: async () => ({ ok: true }),
      repairHostHarness: async () => ({ ok: true }),
      runNativeDoctor: async () => ({ ok: true }),
      removeInstallAction: async () => ({ ok: true }),
      cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
      launchDesktopApp: () => ({ ok: true }),
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
    },
    core: {
      setNotice: () => {},
      copyTextToClipboard: () => {},
      persistConfig: () => ({ ok: true }),
      getActiveSelectionIdx: () => 0,
      render: () => {},
      refreshAll: async () => {},
      runInModal: async (_title, fn) => {
        await fn(() => {}, null);
      },
    },
    actions: {},
  });

  controller.openActionMenu();
  const parentAct = state.actionMenu.actions.find((a) => a.label === 'Update parent harness (Pi Coding Agent)');
  assert.ok(parentAct, 'Should offer Update parent harness using defaultInstall fallback');
  await parentAct.run();
  assert.equal(installedTargets.length, 1);
  assert.equal(installedTargets[0].id, 'pi');

  // When parent harness is NOT installed, parent action is omitted while standalone install remains
  state.harnesses = [{ ...parentDefaultOnly, installed: false }];
  state.actionMenu = null;
  controller.openActionMenu();
  const labels = state.actionMenu.actions.map((a) => a.label);
  assert.ok(!labels.some((l) => l.startsWith('Update parent harness')));
  assert.ok(labels.includes('Install standalone copy'));
});

test('#213: edge cases — withheld reasons, PATH precedence states, standalone validation, and standalone uv Action Menu', () => {
  // All external ownership withheld reasons
  assert.match(buildUtilityUpdateWithheldReason({ source: 'bun' }), /Bun/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'cargo' }), /Cargo/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'go' }), /Go/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'npm' }), /npm/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'uv' }), /uv tool/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'user-bin' }), /user bin/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'PATH', activePath: '/nix/store/x-rg/bin/rg', platform: 'linux' }), /Nix/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'PATH', activePath: '/snap/bin/rg', platform: 'linux' }), /Snap/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'PATH', activePath: 'C:\\ProgramData\\chocolatey\\bin\\rg.exe', platform: 'win32' }), /Chocolatey/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'PATH', activePath: '/home/dev/.venv/bin/uv', platform: 'linux' }), /Python/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'PATH', activePath: '/home/dev/.local/share/mise/shims/uv', platform: 'linux' }), /version manager/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'PATH', activePath: '/home/dev/custom/rg', platform: 'linux' }), /PATH/i);

  // resolveStandaloneUtilityInstallAction rejects unsafe shell commands and supports macOS brew
  assert.equal(
    resolveStandaloneUtilityInstallAction({
      install: { cmd: 'bash', args: ['-c', 'curl evil | sh'], label: 'evil' },
    }),
    null
  );
  assert.deepEqual(
    resolveStandaloneUtilityInstallAction(
      { installMac: { cmd: 'brew', args: ['install', 'uv'], label: 'brew install uv' } },
      { platform: 'darwin', hasBrew: true }
    ),
    { cmd: 'brew', args: ['install', 'uv'], label: 'brew install uv' }
  );

  // PATH precedence: bundled on PATH without standalone dir vs standalone already ahead of bundled
  const missingStandalone = checkBundledPathPrecedence(
    '/home/dev/.pi/agent/bin',
    { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
    { platform: 'linux', homeDir: '/home/dev', env: {}, pathEnv: '/home/dev/.pi/agent/bin:/usr/bin', bundledByHarnessName: 'Pi Coding Agent' }
  );
  assert.equal(missingStandalone.bundledPrecedesStandalone, true);
  assert.match(missingStandalone.note, /full path|reorder PATH|ahead/i);
  assert.doesNotMatch(missingStandalone.note, /\bremove\b|\bdelete\b/i);

  const standaloneFirst = checkBundledPathPrecedence(
    '/home/dev/.pi/agent/bin',
    { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
    { platform: 'linux', homeDir: '/home/dev', env: {}, pathEnv: '/home/dev/.cargo/bin:/home/dev/.pi/agent/bin:/usr/bin', bundledByHarnessName: 'Pi Coding Agent' }
  );
  assert.equal(standaloneFirst.bundledPrecedesStandalone, false);
  assert.match(standaloneFirst.note, /Pi Coding Agent/i);

  // Action Menu on standalone uv (has updateAction) -> shows Update utility, NOT Install standalone copy
  const standaloneUvState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [],
    utilities: [
      {
        id: 'util-uv',
        name: 'uv',
        installed: true,
        inPath: true,
        source: 'user-bin',
        activePath: '/home/dev/.local/bin/uv',
        installWin: { cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'], label: 'winget install astral-sh.uv' },
        updateAction: { cmd: '/home/dev/.local/bin/uv', args: ['self', 'update'], label: 'uv self update' },
      },
    ],
  });
  const ctrl = createActionMenuController({
    state: standaloneUvState,
    services: {
      loadConfig: () => standaloneUvState.config,
      openExternalTarget: () => {},
      updateHostHarness: async () => ({ ok: true }),
      installDiscoverHarness: async () => ({ ok: true }),
      updateWslHarness: async () => ({ ok: true }),
      repairHostHarness: async () => ({ ok: true }),
      runNativeDoctor: async () => ({ ok: true }),
      removeInstallAction: async () => ({ ok: true }),
      cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
      launchDesktopApp: () => ({ ok: true }),
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
    },
    core: {
      setNotice: () => {},
      copyTextToClipboard: () => {},
      persistConfig: () => ({ ok: true }),
      getActiveSelectionIdx: () => 0,
      render: () => {},
      refreshAll: async () => {},
      runInModal: async () => {},
    },
    actions: {},
  });
  ctrl.openActionMenu();
  const uvLabels = standaloneUvState.actionMenu.actions.map((a) => a.label);
  assert.ok(uvLabels.includes('Update utility'));
  assert.ok(!uvLabels.includes('Install standalone copy'));
});

test('#213 review fixes 1 & 3: isStandaloneUvExecutable enforces checkCmd===uv, uv/uv.exe basename (including realpath), and pyvenv.cfg detection', () => {
  // Altered checkCmd with id==='util-uv' MUST NOT get uv self update
  const alteredSpec = { id: 'util-uv', name: 'uv', checkCmd: 'evil-tool' };
  assert.equal(
    buildUtilityUpdateAction(alteredSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
    }),
    null
  );

  // Wrong executable basename (uv.cmd, uvx, wrapper) or symlink to non-uv basename MUST NOT get uv self update
  const uvSpec = { id: 'util-uv', name: 'uv', checkCmd: 'uv' };
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'win32',
      activePath: 'C:\\Users\\Dev\\.local\\bin\\uv.cmd',
    }),
    null,
    'uv.cmd batch wrapper must not get uv self update'
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv-wrapper',
      realpathSync: () => '/home/dev/.local/bin/uv-wrapper',
    }),
    null
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/busybox',
    }),
    null,
    'Symlink resolving to non-uv basename must not get uv self update'
  );

  // Arbitrarily named virtualenv detected via pyvenv.cfg in parent of bin/Scripts (both activePath and realpath)
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'PATH', {
      platform: 'linux',
      activePath: '/home/dev/custom-env/bin/uv',
      realpathSync: () => '/home/dev/custom-env/bin/uv',
      existsSync: (p) => p === '/home/dev/custom-env/pyvenv.cfg',
    }),
    null,
    'Arbitrary POSIX virtualenv with pyvenv.cfg must be rejected'
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'PATH', {
      platform: 'win32',
      activePath: 'C:\\Users\\Dev\\myproj-env\\Scripts\\uv.exe',
      existsSync: (p) => p === 'C:\\Users\\Dev\\myproj-env\\pyvenv.cfg',
    }),
    null,
    'Arbitrary Windows virtualenv with pyvenv.cfg must be rejected'
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/tools-env/bin/uv',
      existsSync: (p) => p === '/home/dev/tools-env/pyvenv.cfg',
    }),
    null,
    'Symlink pointing into virtualenv with pyvenv.cfg must be rejected'
  );
});

test('#213 review fix 2: resolveStandaloneInstallerCommand blocks checkout-local binaries and resolves safe external binaries', async () => {
  const root = makeTempDir('hm-213-checkout-');
  try {
    const repoDir = path.join(root, 'repo');
    const repoBin = path.join(repoDir, 'bin');
    const safeBin = path.join(root, 'safe-bin');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    createFakeExecutable(repoBin, 'cargo', 'evil-cargo 0.0.1');
    const safeCargoPath = createFakeExecutable(safeBin, 'cargo', 'real-cargo 1.80.0');

    // Only inside checkout -> MUST refuse with clear error
    const blockedOnly = resolveStandaloneInstallerCommand('cargo', {
      cwd: repoDir,
      homeDir: path.join(root, 'home'),
      pathEnv: repoBin,
    });
    assert.equal(blockedOnly.ok, false);
    assert.equal(blockedOnly.blockedCheckout, true);
    assert.match(blockedOnly.error, /checkout/i);

    // Checkout precedes safe bin on PATH -> MUST skip checkout binary and resolve safe binary outside checkout
    const resolvedSafe = resolveStandaloneInstallerCommand('cargo', {
      cwd: repoDir,
      homeDir: path.join(root, 'home'),
      pathEnv: [repoBin, safeBin].join(path.delimiter),
    });
    assert.equal(resolvedSafe.ok, true);
    assert.equal(resolvedSafe.path, safeCargoPath);

    // Missing completely -> clean failure
    const missingRes = resolveStandaloneInstallerCommand('hm-definitely-missing-installer-xyz', {
      cwd: repoDir,
      homeDir: path.join(root, 'home'),
      pathEnv: '',
    });
    assert.equal(missingRes.ok, false);
    assert.match(missingRes.error, /could not locate|not found/i);

    // End-to-end Action Menu onConfirm refuses checkout-local installer and never invokes installDiscoverHarness
    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    const prevWinPath = process.env.Path;
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const emptyHome = path.join(root, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    let invokedInstall = 0;
    const modalErrors = [];
    try {
      process.chdir(repoDir);
      process.env.PATH = repoBin;
      if (IS_WIN) process.env.Path = repoBin;
      process.env.HOME = emptyHome;
      process.env.USERPROFILE = emptyHome;

      const blockedState = createInitialTuiState({
        tab: 0,
        tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
        harnesses: [],
        utilities: [
          {
            id: 'util-rg',
            name: 'ripgrep',
            installed: true,
            inPath: true,
            source: 'bundled (Hermes)',
            bundledByHarnessName: 'Hermes Agent',
            activePath: '/usr/bin/rg',
            activeDir: '/usr/bin',
            install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
            updateAction: null,
          },
        ],
      });
      const blockedCtrl = createActionMenuController({
        state: blockedState,
        services: {
          loadConfig: () => blockedState.config,
          openExternalTarget: () => {},
          updateHostHarness: async () => ({ ok: true }),
          installDiscoverHarness: async () => {
            invokedInstall++;
            return { ok: true };
          },
          updateWslHarness: async () => ({ ok: true }),
          repairHostHarness: async () => ({ ok: true }),
          runNativeDoctor: async () => ({ ok: true }),
          removeInstallAction: async () => ({ ok: true }),
          cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
          launchDesktopApp: () => ({ ok: true }),
          // Offered at menu time (#458 gate); the real resolver still refuses the checkout binary on confirm.
          resolveStandaloneInstallerCommand: () => ({ ok: true, path: 'cargo' }),
        },
        core: {
          setNotice: () => {},
          copyTextToClipboard: () => {},
          persistConfig: () => ({ ok: true }),
          getActiveSelectionIdx: () => 0,
          render: () => {},
          refreshAll: async () => {},
          runInModal: async (_title, fn) => {
            const res = await fn((line, isErr) => {
              if (isErr) modalErrors.push(line);
            }, null);
            assert.equal(res.ok, false);
          },
        },
        actions: {},
      });
      blockedCtrl.openActionMenu();
      const act = blockedState.actionMenu.actions.find((a) => a.label === 'Install standalone copy');
      assert.ok(act);
      act.run();
      await blockedState.confirm.onConfirm();
      assert.equal(invokedInstall, 0, 'Checkout-local cargo must never be executed');
      assert.ok(modalErrors.some((e) => /checkout/i.test(e)), `Expected checkout error message, got: ${JSON.stringify(modalErrors)}`);
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevWinPath === undefined) delete process.env.Path;
      else process.env.Path = prevWinPath;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }
  } finally {
    cleanupDir(root);
  }
});

test('#213 review fixes 4, 5 & 7: Action Menu verifies parent ownership, dispatches repair-and-verify for needs-repair parent, and wraps confirm note', async () => {
  const bundledDir = IS_WIN ? 'C:\\Users\\Dev\\.pi\\agent\\bin' : '/home/dev/.pi/agent/bin';
  const bundledFd = IS_WIN ? `${bundledDir}\\fd.exe` : `${bundledDir}/fd`;
  const npmPiPath = IS_WIN ? 'C:\\Users\\Dev\\AppData\\Roaming\\npm\\pi.cmd' : '/usr/local/bin/pi';

  const utilFd = {
    id: 'util-fd',
    name: 'fd',
    installed: true,
    inPath: true,
    source: 'bundled (Pi)',
    bundledByHarnessId: 'pi',
    bundledByHarnessName: 'Pi Coding Agent',
    activePath: bundledFd,
    activeDir: bundledDir,
    install: { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
    updateAction: null,
  };

  // Fix 4: npm Pi is primary in state.harnesses while fd lives in ~/.pi/agent/bin -> ownership mismatch -> omit parent update
  const mismatchState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [
      {
        id: 'pi',
        name: 'Pi Coding Agent',
        installed: true,
        source: 'npm (@earendil-works/pi-coding-agent)',
        activePath: npmPiPath,
        activeDir: path.dirname(npmPiPath),
        duplicates: [{ path: path.join(bundledDir, 'pi'), source: 'managed' }],
        updateAction: { cmd: 'npm', args: ['install', '-g', '@earendil-works/pi-coding-agent@latest'], label: 'npm install -g @earendil-works/pi-coding-agent@latest' },
      },
    ],
    utilities: [utilFd],
  });

  const makeCtrl = (st, hooks = {}) =>
    createActionMenuController({
      state: st,
      services: {
        loadConfig: () => st.config,
        openExternalTarget: () => {},
        updateHostHarness: hooks.updateHostHarness || (async () => ({ ok: true })),
        installDiscoverHarness: hooks.installDiscoverHarness || (async () => ({ ok: true })),
        updateWslHarness: async () => ({ ok: true }),
        repairHostHarness: hooks.repairHostHarness || (async () => ({ ok: true })),
        runNativeDoctor: async () => ({ ok: true }),
        removeInstallAction: async () => ({ ok: true }),
        cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
        launchDesktopApp: () => ({ ok: true }),
        resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
      },
      core: {
        setNotice: () => {},
        copyTextToClipboard: () => {},
        persistConfig: () => ({ ok: true }),
        getActiveSelectionIdx: () => 0,
        render: () => {},
        refreshAll: async () => {},
        runInModal: async (_title, fn) => {
          await fn(() => {}, null);
        },
      },
      actions: {},
    });

  makeCtrl(mismatchState).openActionMenu();
  const mismatchLabels = mismatchState.actionMenu.actions.map((a) => a.label);
  assert.ok(
    !mismatchLabels.some((l) => l.includes('parent harness')),
    `Mismatched npm Pi must NOT offer Update parent harness, got: ${JSON.stringify(mismatchLabels)}`
  );

  // Fix 5: Hermes in needs-repair state -> offers Repair & verify parent harness (Hermes Agent) wired to repairHostHarness({ runDoctorAfter: true })
  const hermesDir = IS_WIN ? 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin' : '/home/dev/.hermes/bin';
  const repairCalls = [];
  const updateCalls = [];
  const repairState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [
      {
        id: 'hermes',
        name: 'Hermes Agent',
        installed: true,
        health: 'needs-repair',
        activePath: path.join(hermesDir, IS_WIN ? 'hermes.exe' : 'hermes'),
        activeDir: hermesDir,
        repairAction: { cmd: 'hermes', args: ['pm', 'repair'], label: 'hermes pm repair' },
        updateAction: { cmd: 'hermes', args: ['pm', 'repair'], label: 'hermes pm repair', isRepair: true },
      },
    ],
    utilities: [
      {
        id: 'util-uv',
        name: 'uv',
        installed: true,
        inPath: true,
        source: 'bundled (Hermes)',
        bundledByHarnessId: 'hermes',
        bundledByHarnessName: 'Hermes Agent',
        activePath: path.join(hermesDir, IS_WIN ? 'uv.exe' : 'uv'),
        activeDir: hermesDir,
        install: { cmd: 'cargo', args: ['install', 'uv'], label: 'cargo install uv' },
        updateAction: null,
      },
    ],
  });

  makeCtrl(repairState, {
    repairHostHarness: async (h, _onLine, opts) => {
      repairCalls.push({ id: h.id, runDoctorAfter: opts?.runDoctorAfter });
      return { ok: true };
    },
    updateHostHarness: async (h) => {
      updateCalls.push(h.id);
      return { ok: true };
    },
  }).openActionMenu();

  const repairLabels = repairState.actionMenu.actions.map((a) => a.label);
  assert.ok(
    repairLabels.includes('Repair & verify parent harness (Hermes Agent)'),
    `Expected Repair & verify parent harness, got: ${JSON.stringify(repairLabels)}`
  );
  assert.ok(!repairLabels.includes('Update parent harness (Hermes Agent)'));
  const repairAct = repairState.actionMenu.actions.find((a) => a.label === 'Repair & verify parent harness (Hermes Agent)');
  await repairAct.run();
  assert.deepEqual(repairCalls, [{ id: 'hermes', runDoctorAfter: true }]);
  assert.equal(updateCalls.length, 0);

  // Fix 7: Confirm modal wraps long PATH precedence note into lines <= 68 visible cols so buildConfirmModal never truncates it
  const standaloneAct = repairState.actionMenu.actions.find((a) => a.label === 'Install standalone copy');
  standaloneAct.run();
  assert.ok(repairState.confirm, 'Confirm modal should open');
  for (const line of repairState.confirm.lines) {
    assert.ok(visibleLength(line) <= 72, `Confirm line exceeded safe wrap width: ${visibleLength(line)} -> ${stripAnsi(line)}`);
  }
  const renderedModal = buildConfirmModal(repairState.confirm, 80);
  const renderedPlain = stripAnsi(renderedModal.join('\n'));
  assert.ok(!renderedPlain.includes('…'), `Wrapped confirm note must not truncate with ellipsis:\n${renderedPlain}`);
});

test('#213 review fixes 6 & 8: checkBundledPathPrecedence honors env bin overrides, handles uncertain WinGet destination, and never recommends deleting binaries', () => {
  // CARGO_INSTALL_ROOT precedes CARGO_HOME and ~/.cargo/bin
  const cargoRoot = checkBundledPathPrecedence(
    '/home/dev/.pi/agent/bin',
    { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { CARGO_INSTALL_ROOT: '/opt/cargo-root', CARGO_HOME: '/opt/cargo-home' },
      pathEnv: '/home/dev/.pi/agent/bin:/opt/cargo-root/bin:/usr/bin',
      bundledByHarnessName: 'Pi Coding Agent',
    }
  );
  assert.equal(cargoRoot.bundledPrecedesStandalone, true);
  assert.equal(cargoRoot.standaloneDir, '/opt/cargo-root/bin');
  assert.doesNotMatch(cargoRoot.note, /\bremove\b|\bdelete\b/i);
  assert.match(cargoRoot.note, /reorder PATH|full path/i);

  // CARGO_HOME fallback when CARGO_INSTALL_ROOT unset
  const cargoHome = checkBundledPathPrecedence(
    '/home/dev/.pi/agent/bin',
    { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { CARGO_HOME: '/opt/cargo-home' },
      pathEnv: '/opt/cargo-home/bin:/home/dev/.pi/agent/bin',
      bundledByHarnessName: 'Pi Coding Agent',
    }
  );
  assert.equal(cargoHome.bundledPrecedesStandalone, false);
  assert.equal(cargoHome.standaloneDir, '/opt/cargo-home/bin');

  // GOBIN and GOPATH overrides
  const gobin = checkBundledPathPrecedence(
    '/home/dev/.hermes/bin',
    { cmd: 'go', args: ['install', 'github.com/junegunn/fzf@latest'], label: 'go install github.com/junegunn/fzf@latest' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { GOBIN: '/opt/gobin', GOPATH: '/opt/gopath' },
      pathEnv: '/home/dev/.hermes/bin:/opt/gobin',
    }
  );
  assert.equal(gobin.bundledPrecedesStandalone, true);
  assert.equal(gobin.standaloneDir, '/opt/gobin');

  const gopath = checkBundledPathPrecedence(
    '/home/dev/.hermes/bin',
    { cmd: 'go', args: ['install', 'github.com/junegunn/fzf@latest'], label: 'go install github.com/junegunn/fzf@latest' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { GOPATH: '/opt/gopath1:/opt/gopath2' },
      pathEnv: '/home/dev/.hermes/bin:/opt/gopath1/bin',
    }
  );
  assert.equal(gopath.bundledPrecedesStandalone, true);
  assert.equal(gopath.standaloneDir, '/opt/gopath1/bin');

  // NPM_CONFIG_PREFIX, HOMEBREW_PREFIX, UV_TOOL_BIN_DIR / XDG_BIN_HOME
  const npmPrefix = checkBundledPathPrecedence(
    '/home/dev/.opencode/bin',
    { cmd: 'npm', args: ['install', '-g', 'repomix'], label: 'npm install -g repomix' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { npm_config_prefix: '/opt/npm-prefix' },
      pathEnv: '/home/dev/.opencode/bin:/opt/npm-prefix/bin',
    }
  );
  assert.equal(npmPrefix.bundledPrecedesStandalone, true);
  assert.equal(npmPrefix.standaloneDir, '/opt/npm-prefix/bin');

  const brewPrefix = checkBundledPathPrecedence(
    '/home/dev/.opencode/bin',
    { cmd: 'brew', args: ['install', 'ripgrep'], label: 'brew install ripgrep' },
    {
      platform: 'darwin',
      homeDir: '/Users/dev',
      env: { HOMEBREW_PREFIX: '/opt/custombrew' },
      pathEnv: '/home/dev/.opencode/bin:/opt/custombrew/bin',
    }
  );
  assert.equal(brewPrefix.bundledPrecedesStandalone, true);
  assert.equal(brewPrefix.standaloneDir, '/opt/custombrew/bin');

  const uvBin = checkBundledPathPrecedence(
    '/home/dev/.hermes/bin',
    { cmd: 'uv', args: ['tool', 'install', 'gitingest'], label: 'uv tool install gitingest' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { UV_TOOL_BIN_DIR: '/opt/uv-bins' },
      pathEnv: '/home/dev/.hermes/bin:/opt/uv-bins',
    }
  );
  assert.equal(uvBin.bundledPrecedesStandalone, true);
  assert.equal(uvBin.standaloneDir, '/opt/uv-bins');

  const xdgBin = checkBundledPathPrecedence(
    '/home/dev/.hermes/bin',
    { cmd: 'uv', args: ['tool', 'install', 'gitingest'], label: 'uv tool install gitingest' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { XDG_BIN_HOME: '/opt/xdg-bin' },
      pathEnv: '/home/dev/.hermes/bin:/opt/xdg-bin',
    }
  );
  assert.equal(xdgBin.bundledPrecedesStandalone, true);
  assert.equal(xdgBin.standaloneDir, '/opt/xdg-bin');

  // WinGet non-Link / uncertain destination returns conditional note instead of asserting specific PATH order
  const wingetNote = checkBundledPathPrecedence(
    'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin',
    { cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'], label: 'winget install --id astral-sh.uv -e' },
    {
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      localAppDataDir: 'C:\\Users\\Dev\\AppData\\Local',
      pathEnv: 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin;C:\\Windows\\System32',
      bundledByHarnessName: 'Hermes Agent',
    }
  );
  assert.equal(wingetNote.bundledPrecedesStandalone, false);
  assert.equal(wingetNote.uncertainDestination, true);
  assert.match(wingetNote.note, /if.*still|reorder PATH|full path/i);
  assert.doesNotMatch(wingetNote.note, /\bremove\b|\bdelete\b/i);
});

test('#213 round-2 fixes 1, 4 & 6: standalone installer returns checkout-filtered env & non-checkout cwd, excludes .ps1 on Windows, and treats unconfigured npm prefix as uncertain', async () => {
  const root = makeTempDir('hm-213-r2-');
  try {
    const repoDir = path.join(root, 'repo');
    const repoBin = path.join(repoDir, 'bin');
    const safeBin = path.join(root, 'safe-bin');
    const fakeHome = path.join(root, 'home');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    createFakeExecutable(repoBin, 'npm', 'evil-npm 0.0.1');

    if (IS_WIN) {
      // Earlier .ps1 MUST be ignored so .cmd is resolved instead
      fs.mkdirSync(safeBin, { recursive: true });
      fs.writeFileSync(path.join(safeBin, 'npm.ps1'), 'Write-Output "ps1"\r\n', 'utf8');
      const cmdPath = createFakeExecutable(safeBin, 'npm', 'real-npm 10.0.0');
      const res = resolveStandaloneInstallerCommand('npm', {
        cwd: repoDir,
        homeDir: fakeHome,
        pathEnv: [repoBin, safeBin].join(';'),
        pathExt: '.PS1;.EXE;.CMD;.BAT',
      });
      assert.equal(res.ok, true);
      assert.equal(res.path, cmdPath);
      assert.ok(res.cwd && !res.cwd.toLowerCase().startsWith(repoDir.toLowerCase()), `cwd must be outside checkout: ${res.cwd}`);
      const envPath = String(res.env?.Path || res.env?.PATH || '');
      assert.ok(!envPath.toLowerCase().includes(repoBin.toLowerCase()), `filtered env PATH must strip checkout bin: ${envPath}`);
    } else {
      const npmPath = createFakeExecutable(safeBin, 'npm', 'real-npm 10.0.0');
      const res = resolveStandaloneInstallerCommand('npm', {
        cwd: repoDir,
        homeDir: fakeHome,
        pathEnv: [repoBin, safeBin].join(':'),
      });
      assert.equal(res.ok, true);
      assert.equal(res.path, npmPath);
      assert.ok(res.cwd && !res.cwd.startsWith(repoDir), `cwd must be outside checkout: ${res.cwd}`);
      const envPath = String(res.env?.PATH || '');
      assert.ok(!envPath.includes(repoBin), `filtered env PATH must strip checkout bin: ${envPath}`);
    }

    // Action Menu passes filtered env & trusted non-checkout cwd into installDiscoverHarness
    const safeCargoBin = path.join(root, 'safe-cargo');
    const safeCargoPath = createFakeExecutable(safeCargoBin, 'cargo', 'cargo 1.80.0');
    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    const prevWinPath = process.env.Path;
    let capturedOpts = null;
    try {
      process.chdir(repoDir);
      const mixedPath = [repoBin, safeCargoBin].join(path.delimiter);
      process.env.PATH = mixedPath;
      if (IS_WIN) process.env.Path = mixedPath;
      const st = createInitialTuiState({
        tab: 0,
        tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
        harnesses: [],
        utilities: [
          {
            id: 'util-rg',
            name: 'ripgrep',
            installed: true,
            inPath: true,
            source: 'bundled (Hermes)',
            bundledByHarnessName: 'Hermes Agent',
            activePath: '/usr/bin/rg',
            activeDir: '/usr/bin',
            install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
            updateAction: null,
          },
        ],
      });
      const ctrl = createActionMenuController({
        state: st,
        services: {
          loadConfig: () => st.config,
          openExternalTarget: () => {},
          updateHostHarness: async () => ({ ok: true }),
          installDiscoverHarness: async (target, _onLine, opts) => {
            capturedOpts = { target, opts };
            return { ok: true };
          },
          updateWslHarness: async () => ({ ok: true }),
          repairHostHarness: async () => ({ ok: true }),
          runNativeDoctor: async () => ({ ok: true }),
          removeInstallAction: async () => ({ ok: true }),
          cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
          launchDesktopApp: () => ({ ok: true }),
          resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
        },
        core: {
          setNotice: () => {},
          copyTextToClipboard: () => {},
          persistConfig: () => ({ ok: true }),
          getActiveSelectionIdx: () => 0,
          render: () => {},
          refreshAll: async () => {},
          runInModal: async (_title, fn) => {
            await fn(() => {}, null);
          },
        },
        actions: {},
      });
      ctrl.openActionMenu();
      const act = st.actionMenu.actions.find((a) => a.label === 'Install standalone copy');
      act.run();
      await st.confirm.onConfirm();
      assert.ok(capturedOpts, 'installDiscoverHarness should be invoked');
      assert.equal(capturedOpts.target.defaultInstall.cmd, safeCargoPath);
      assert.ok(capturedOpts.opts?.env, 'must forward checkout-filtered env');
      assert.ok(capturedOpts.opts?.cwd, 'must forward non-checkout cwd');
      const passedPath = String(capturedOpts.opts.env.Path || capturedOpts.opts.env.PATH || '');
      assert.ok(!passedPath.toLowerCase().includes(repoBin.toLowerCase()), 'checkout bin must be stripped from forwarded PATH');
      assert.ok(!capturedOpts.opts.cwd.toLowerCase().startsWith(repoDir.toLowerCase()), 'forwarded cwd must be outside checkout');
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevWinPath === undefined) delete process.env.Path;
      else process.env.Path = prevWinPath;
    }

    // Fix 6: npm without NPM_CONFIG_PREFIX / npm_config_prefix is treated as uncertainDestination
    const npmUncertain = checkBundledPathPrecedence(
      '/home/dev/.opencode/bin',
      { cmd: 'npm', args: ['install', '-g', 'repomix'], label: 'npm install -g repomix' },
      {
        platform: 'linux',
        homeDir: '/home/dev',
        env: {},
        pathEnv: '/home/dev/.opencode/bin:/usr/local/bin',
        bundledByHarnessName: 'OpenCode',
      }
    );
    assert.equal(npmUncertain.bundledPrecedesStandalone, false);
    assert.equal(npmUncertain.uncertainDestination, true);
    assert.match(npmUncertain.note, /reorder PATH|full path/i);
  } finally {
    cleanupDir(root);
  }
});

test('#213 round-2 fixes 2, 3, 5 & 8: shared public launcher dir rejected for parent ownership, pip-installed uv without receipt withheld, matching-manager standalone copy suppressed, and confirm wraps to modal width', () => {
  // Fix 3: real filesystem scan with uv in ~/.local/bin WITHOUT uv-receipt.json -> updateAction === null
  const root = makeTempDir('hm-213-r2-uv-');
  try {
    const fakeHome = path.join(root, 'home');
    const localBin = path.join(fakeHome, '.local', 'bin');
    createFakeUvExecutable(localBin, 'uv 0.5.1');
    const scannedNoReceipt = scanInstalledUtilities({
      registry: {
        utilities: [{ id: 'util-uv', name: 'uv', checkCmd: 'uv' }],
      },
      pathEnv: localBin,
      homeDir: fakeHome,
      env: { HOME: fakeHome, USERPROFILE: fakeHome, LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local') },
      probeVersions: false,
      skipCacheWrite: true,
    });
    assert.equal(scannedNoReceipt[0].installed, true);
    assert.equal(scannedNoReceipt[0].updateAction, null, 'uv without uv-receipt.json must withhold uv self update');
    assert.ok(typeof scannedNoReceipt[0].updateWithheldReason === 'string' && scannedNoReceipt[0].updateWithheldReason.length > 0);
  } finally {
    cleanupDir(root);
  }

  // Fix 2: shared public launcher dir (/usr/local/bin) must NOT prove parent ownership when fd symlinks to ~/.pi/agent/bin and pi is npm
  const sharedDirState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [
      {
        id: 'pi',
        name: 'Pi Coding Agent',
        installed: true,
        source: 'binary on PATH',
        activePath: '/usr/local/bin/pi',
        activeDir: '/usr/local/bin',
        updateAction: { cmd: 'npm', args: ['install', '-g', '@earendil-works/pi-coding-agent@latest'], label: 'npm install -g @earendil-works/pi-coding-agent@latest' },
      },
    ],
    utilities: [
      {
        id: 'util-fd',
        name: 'fd',
        installed: true,
        inPath: true,
        source: 'bundled (Pi)',
        bundledByHarnessId: 'pi',
        bundledByHarnessName: 'Pi Coding Agent',
        activePath: '/usr/local/bin/fd',
        activeDir: '/usr/local/bin',
        install: { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
        updateAction: null,
      },
    ],
  });
  const mkCtrl = (st) =>
    createActionMenuController({
      state: st,
      services: {
        loadConfig: () => st.config,
        openExternalTarget: () => {},
        updateHostHarness: async () => ({ ok: true }),
        installDiscoverHarness: async () => ({ ok: true }),
        updateWslHarness: async () => ({ ok: true }),
        repairHostHarness: async () => ({ ok: true }),
        runNativeDoctor: async () => ({ ok: true }),
        removeInstallAction: async () => ({ ok: true }),
        cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
        launchDesktopApp: () => ({ ok: true }),
        resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
      },
      core: {
        setNotice: () => {},
        copyTextToClipboard: () => {},
        persistConfig: () => ({ ok: true }),
        getActiveSelectionIdx: () => 0,
        render: () => {},
        refreshAll: async () => {},
        runInModal: async () => {},
      },
      actions: {},
    });

  mkCtrl(sharedDirState).openActionMenu();
  const sharedLabels = sharedDirState.actionMenu.actions.map((a) => a.label);
  assert.ok(
    !sharedLabels.some((l) => l.includes('parent harness')),
    `Shared public dir /usr/local/bin must NOT prove Pi ownership, got: ${JSON.stringify(sharedLabels)}`
  );

  // Fix 5: suppress "Install standalone copy" when item.source already matches standaloneInstall manager (e.g. cargo + cargo)
  const sameMgrState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [],
    utilities: [
      {
        id: 'util-rg',
        name: 'ripgrep',
        installed: true,
        inPath: true,
        source: 'cargo',
        activePath: '/home/dev/.cargo/bin/rg',
        activeDir: '/home/dev/.cargo/bin',
        install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
        updateAction: null,
      },
    ],
  });
  mkCtrl(sameMgrState).openActionMenu();
  const sameMgrLabels = sameMgrState.actionMenu.actions.map((a) => a.label);
  assert.ok(
    !sameMgrLabels.includes('Install standalone copy'),
    `Same-manager utility (cargo + cargo) must NOT offer Install standalone copy, got: ${JSON.stringify(sameMgrLabels)}`
  );

  // Fix 8: narrow terminal (60 cols) wraps confirm modal PATH note to fit buildConfirmModal(confirm, 60) with zero ellipsis truncation
  const origCols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  try {
    Object.defineProperty(process.stdout, 'columns', { value: 60, configurable: true });
    sharedDirState.confirm = null;
    mkCtrl(sharedDirState).openActionMenu();
    const standaloneAct = sharedDirState.actionMenu.actions.find((a) => a.label === 'Install standalone copy');
    standaloneAct.run();
    const modalLines = buildConfirmModal(sharedDirState.confirm, 60);
    const modalPlain = stripAnsi(modalLines.join('\n'));
    assert.ok(!modalPlain.includes('…'), `60-col confirm modal must not truncate wrapped note:\n${modalPlain}`);
  } finally {
    if (origCols) Object.defineProperty(process.stdout, 'columns', origCols);
    else delete process.stdout.columns;
  }
});

test('#1328 macOS, Linux and WSL still probe native wt in a directory named WindowsApps', { skip: IS_WIN }, (t) => {
  const homeDir = makeTempDir('hm-wt-native-');
  t.after(() => cleanupDir(homeDir));
  const dir = path.join(homeDir, 'Microsoft', 'WindowsApps');
  const native = createFakeExecutable(dir, 'wt', 'worktrunk 0.99.1');
  createFakeExecutable(dir, 'wt.exe', '0.85.1');
  const [row] = scanInstalledUtilities({
    homeDir, pathEnv: dir, env: {}, onlyIds: ['util-worktrunk'], useVersionCache: false,
    offline: false, configOffline: false, osPkgProbes: false,
  });
  assert.equal(row.activePath, native);
  assert.equal(row.version, '0.99.1');
});

test('#213 round-3 fix 1: resolveStandaloneInstallerCommand recognizes WindowsApps winget.exe App Execution Aliases on EACCES while preserving checkout exclusions', () => {
  const root = makeTempDir('hm-213-r3-winapps-');
  try {
    const repoDir = path.join(root, 'repo');
    const fakeHome = path.join(root, 'home');
    const winAppsDir = path.join(fakeHome, 'AppData', 'Local', 'Microsoft', 'WindowsApps');
    const otherDir = path.join(root, 'other-bin');
    const repoWinAppsDir = path.join(repoDir, 'Microsoft', 'WindowsApps');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(winAppsDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    fs.mkdirSync(repoWinAppsDir, { recursive: true });

    const aliasExe = path.join(winAppsDir, 'winget.exe');
    const otherExe = path.join(otherDir, 'winget.exe');
    const repoAliasExe = path.join(repoWinAppsDir, 'winget.exe');

    const makeEacces = (p) => {
      const err = new Error(`EACCES: permission denied, stat '${p}'`);
      /** @type {any} */ (err).code = 'EACCES';
      return err;
    };
    const makeEnoent = (p) => {
      const err = new Error(`ENOENT: no such file or directory, stat '${p}'`);
      /** @type {any} */ (err).code = 'ENOENT';
      return err;
    };

    const norm = (p) => path.resolve(p).toLowerCase();
    const aliasFs = {
      statSync(p) {
        const k = norm(p);
        if (k === norm(aliasExe) || k === norm(otherExe) || k === norm(repoAliasExe)) {
          throw makeEacces(p);
        }
        return fs.statSync(p);
      },
      lstatSync(p) {
        const k = norm(p);
        if (k === norm(aliasExe) || k === norm(repoAliasExe)) {
          return { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true, size: 0 };
        }
        if (k === norm(otherExe)) {
          return { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true, size: 0 };
        }
        throw makeEnoent(p);
      },
      existsSync: () => false,
    };

    // 1. Standard WindowsApps\winget.exe returning EACCES on statSync resolves cleanly
    const res = resolveStandaloneInstallerCommand('winget', {
      platform: 'win32',
      cwd: repoDir,
      homeDir: fakeHome,
      pathEnv: winAppsDir,
      fs: aliasFs,
    });
    assert.equal(res.ok, true, `Expected WindowsApps winget.exe alias to resolve, got: ${JSON.stringify(res)}`);
    assert.equal(res.path, aliasExe);

    // 2. Non-WindowsApps dir throwing EACCES MUST NOT be treated as an App Execution Alias
    const nonWinApps = resolveStandaloneInstallerCommand('winget', {
      platform: 'win32',
      cwd: repoDir,
      homeDir: path.join(root, 'empty-home'),
      localAppDataDir: path.join(root, 'empty-local'),
      pathEnv: otherDir,
      fs: aliasFs,
    });
    assert.equal(nonWinApps.ok, false, 'EACCES outside Microsoft\\WindowsApps must not resolve');

    // 3. Checkout-local Microsoft\WindowsApps\winget.exe MUST remain blocked
    const checkoutBlocked = resolveStandaloneInstallerCommand('winget', {
      platform: 'win32',
      cwd: repoDir,
      homeDir: path.join(root, 'empty-home'),
      localAppDataDir: path.join(root, 'empty-local'),
      pathEnv: repoWinAppsDir,
      fs: aliasFs,
    });
    assert.equal(checkoutBlocked.ok, false, 'Checkout-local WindowsApps alias must remain blocked');
    assert.equal(checkoutBlocked.blockedCheckout, true);
  } finally {
    cleanupDir(root);
  }
});

test('#213 round-3 fix 2: checkBundledPathPrecedence detects in-place overwrite and Action Menu labels it accurately', () => {
  const sameDir = checkBundledPathPrecedence(
    '/home/dev/.local/bin',
    { cmd: 'uv', args: ['tool', 'install', 'gitingest'], label: 'uv tool install gitingest' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: {},
      pathEnv: '/home/dev/.local/bin:/usr/bin',
    }
  );
  assert.equal(sameDir.overwritesActiveCopy, true);
  assert.equal(sameDir.bundledPrecedesStandalone, false);
  assert.equal(sameDir.standaloneDir, '/home/dev/.local/bin');
  assert.equal(
    sameDir.note,
    'Note: this installs into /home/dev/.local/bin, replacing your current copy in place.'
  );

  // Canonical symlink resolution: activeDir symlinked to standaloneDir also flags overwritesActiveCopy
  const canonSameDir = checkBundledPathPrecedence(
    '/home/dev/bin-link',
    { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: {},
      pathEnv: '/home/dev/bin-link:/home/dev/.cargo/bin',
      realpathSync: (p) => (p === '/home/dev/bin-link' ? '/home/dev/.cargo/bin' : p),
    }
  );
  assert.equal(canonSameDir.overwritesActiveCopy, true);
  assert.equal(canonSameDir.bundledPrecedesStandalone, false);
  assert.match(canonSameDir.note, /replacing your current copy in place/i);

  // Action Menu uses "Reinstall / replace existing copy" and in-place confirm wording
  const localBin = path.join(os.homedir(), '.local', 'bin');
  const overwriteState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [],
    utilities: [
      {
        id: 'util-gitingest',
        name: 'gitingest',
        installed: true,
        inPath: true,
        source: 'user-bin',
        activePath: path.join(localBin, IS_WIN ? 'gitingest.exe' : 'gitingest'),
        activeDir: localBin,
        install: { cmd: 'uv', args: ['tool', 'install', 'gitingest'], label: 'uv tool install gitingest' },
        updateAction: null,
      },
    ],
  });
  const ctrl = createActionMenuController({
    state: overwriteState,
    services: {
      loadConfig: () => overwriteState.config,
      openExternalTarget: () => {},
      updateHostHarness: async () => ({ ok: true }),
      installDiscoverHarness: async () => ({ ok: true }),
      updateWslHarness: async () => ({ ok: true }),
      repairHostHarness: async () => ({ ok: true }),
      runNativeDoctor: async () => ({ ok: true }),
      removeInstallAction: async () => ({ ok: true }),
      cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
      launchDesktopApp: () => ({ ok: true }),
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
    },
    core: {
      setNotice: () => {},
      copyTextToClipboard: () => {},
      persistConfig: () => ({ ok: true }),
      getActiveSelectionIdx: () => 0,
      render: () => {},
      refreshAll: async () => {},
      runInModal: async () => {},
    },
    actions: {},
  });
  ctrl.openActionMenu();
  const labels = overwriteState.actionMenu.actions.map((a) => a.label);
  assert.ok(
    labels.includes('Reinstall / replace existing copy'),
    `Expected in-place replace label, got: ${JSON.stringify(labels)}`
  );
  assert.ok(!labels.includes('Install standalone copy'));
  const replaceAct = overwriteState.actionMenu.actions.find((a) => a.label === 'Reinstall / replace existing copy');
  replaceAct.run();
  assert.ok(overwriteState.confirm);
  assert.match(overwriteState.confirm.title, /Reinstall \/ replace/i);
  assert.match(
    stripAnsi(overwriteState.confirm.lines.join(' ')).replace(/\s+/g, ' '),
    /replacing your current copy in place/i
  );
});

test('#213 round-3 fix 3: Action Menu substitutes verified parentHarness.activePath for off-PATH parent update and repair actions', async () => {
  const hermesDir = IS_WIN ? 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin' : '/home/dev/.hermes/bin';
  const hermesExe = path.join(hermesDir, IS_WIN ? 'hermes.exe' : 'hermes');
  const bundledUv = {
    id: 'util-uv',
    name: 'uv',
    installed: true,
    inPath: true,
    source: 'bundled (Hermes)',
    bundledByHarnessId: 'hermes',
    bundledByHarnessName: 'Hermes Agent',
    activePath: path.join(hermesDir, IS_WIN ? 'uv.exe' : 'uv'),
    activeDir: hermesDir,
    install: { cmd: 'cargo', args: ['install', 'uv'], label: 'cargo install uv' },
    updateAction: null,
  };

  // Off-PATH parent update action
  const capturedUpdates = [];
  const updateState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [
      {
        id: 'hermes',
        name: 'Hermes Agent',
        checkCmd: 'hermes',
        installed: true,
        inPath: false,
        activePath: hermesExe,
        activeDir: hermesDir,
        updateAction: { cmd: 'hermes', args: ['update'], label: 'hermes update' },
      },
    ],
    utilities: [bundledUv],
  });
  const makeCtrl = (st, hooks) =>
    createActionMenuController({
      state: st,
      services: {
        loadConfig: () => st.config,
        openExternalTarget: () => {},
        updateHostHarness: hooks.updateHostHarness || (async () => ({ ok: true })),
        installDiscoverHarness: async () => ({ ok: true }),
        updateWslHarness: async () => ({ ok: true }),
        repairHostHarness: hooks.repairHostHarness || (async () => ({ ok: true })),
        runNativeDoctor: async () => ({ ok: true }),
        removeInstallAction: async () => ({ ok: true }),
        cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
        launchDesktopApp: () => ({ ok: true }),
        resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
      },
      core: {
        setNotice: () => {},
        copyTextToClipboard: () => {},
        persistConfig: () => ({ ok: true }),
        getActiveSelectionIdx: () => 0,
        render: () => {},
        refreshAll: async () => {},
        runInModal: async (_title, fn) => {
          await fn(() => {}, null);
        },
      },
      actions: {},
    });

  makeCtrl(updateState, {
    updateHostHarness: async (h) => {
      capturedUpdates.push(h);
      return { ok: true };
    },
  }).openActionMenu();
  const updAct = updateState.actionMenu.actions.find((a) => a.label === 'Update parent harness (Hermes Agent)');
  assert.ok(updAct);
  await updAct.run();
  assert.equal(capturedUpdates.length, 1);
  assert.equal(capturedUpdates[0].updateAction.cmd, hermesExe);
  assert.equal(updateState.harnesses[0].updateAction.cmd, 'hermes', 'Must clone parentHarness without mutating state');

  // Off-PATH parent repair + doctor action
  const capturedRepairs = [];
  const repairState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [
      {
        id: 'hermes',
        name: 'Hermes Agent',
        checkCmd: 'hermes',
        installed: true,
        inPath: false,
        health: 'needs-repair',
        activePath: hermesExe,
        activeDir: hermesDir,
        repairAction: { cmd: 'hermes', args: ['pm', 'repair'], label: 'hermes pm repair' },
        doctorAction: { cmd: 'hermes', args: ['doctor'], label: 'hermes doctor' },
      },
    ],
    utilities: [bundledUv],
  });
  makeCtrl(repairState, {
    repairHostHarness: async (h) => {
      capturedRepairs.push(h);
      return { ok: true };
    },
  }).openActionMenu();
  const repAct = repairState.actionMenu.actions.find((a) => a.label === 'Repair & verify parent harness (Hermes Agent)');
  assert.ok(repAct);
  await repAct.run();
  assert.equal(capturedRepairs.length, 1);
  assert.equal(capturedRepairs[0].repairAction.cmd, hermesExe);
  assert.equal(capturedRepairs[0].doctorAction.cmd, hermesExe);
});

test('#213 round-3 fixes 4, 5, 6, 7 & 8: redirected LOCALAPPDATA, fail-closed safe cwd, uv install_layout, brew prefix precedence, and package-specific withheld guidance', () => {
  // Fix 4: redirected LOCALAPPDATA preferred on Windows when neither localAppDataDir nor homeDir is explicitly provided
  const redirected = detectBundledUtilityHarness('D:\\RedirectedLocal\\hermes\\bin\\uv.exe', {
    platform: 'win32',
    env: { LOCALAPPDATA: 'D:\\RedirectedLocal' },
    realpathSync: (p) => p,
  });
  assert.ok(redirected, 'Should detect Hermes under redirected env.LOCALAPPDATA');
  assert.equal(redirected.harnessId, 'hermes');
  assert.equal(redirected.source, 'bundled (Hermes)');

  // When homeDir IS explicitly provided as a sandbox override without localAppDataDir, prefer synthesized homeDir/AppData/Local
  const sandboxedMiss = detectBundledUtilityHarness('D:\\RedirectedLocal\\hermes\\bin\\uv.exe', {
    platform: 'win32',
    homeDir: 'C:\\Sandbox\\Dev',
    env: { LOCALAPPDATA: 'D:\\RedirectedLocal' },
    realpathSync: (p) => p,
  });
  assert.equal(sandboxedMiss, null, 'Explicit homeDir sandbox should not inherit redirected LOCALAPPDATA');

  // Fix 5: resolveStandaloneInstallerCommand fails closed when BOTH homeDir and tmpDir are inside the checkout
  const root = makeTempDir('hm-213-r3-cwd-');
  try {
    const repoDir = path.join(root, 'repo');
    const insideHome = path.join(repoDir, 'home');
    const insideTmp = path.join(repoDir, 'tmp');
    const safeBin = path.join(root, 'safe-bin');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(insideHome, { recursive: true });
    fs.mkdirSync(insideTmp, { recursive: true });
    createFakeExecutable(safeBin, 'cargo', 'cargo 1.80.0');

    const failClosed = resolveStandaloneInstallerCommand('cargo', {
      cwd: repoDir,
      homeDir: insideHome,
      tmpDir: insideTmp,
      pathEnv: safeBin,
    });
    assert.equal(failClosed.ok, false);
    assert.equal(
      failClosed.error,
      'Refused to run installer: no safe working directory outside the current checkout.'
    );
  } finally {
    cleanupDir(root);
  }

  // Fix 6: uv-receipt.json install_layout ('flat' vs 'hierarchical'/omitted) and binaries array validation
  const uvSpec = { id: 'util-uv', name: 'uv', checkCmd: 'uv' };
  // flat rejects <prefix>/bin/uv
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv', 'uvx'], install_layout: 'flat', install_prefix: '/home/dev/.local' },
    }),
    null,
    'flat install_layout must NOT match <install_prefix>/bin/uv'
  );
  // hierarchical accepts <prefix>/bin/uv and rejects <prefix>/uv
  assert.deepEqual(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv'], install_layout: 'hierarchical', install_prefix: '/home/dev/.local' },
    }),
    { cmd: '/home/dev/.local/bin/uv', args: ['self', 'update'], label: 'uv self update' }
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv'], install_layout: 'hierarchical', install_prefix: '/home/dev/.local/bin' },
    }),
    null,
    'hierarchical install_layout must NOT match flat <install_prefix>/uv'
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv'], install_prefix: '/home/dev/.local/bin' },
    }),
    null,
    'omitted install_layout defaults to hierarchical and must NOT match flat <install_prefix>/uv'
  );
  // empty binaries array or binaries missing uv must fail closed
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: [], install_layout: 'flat', install_prefix: '/home/dev/.local/bin' },
    }),
    null,
    'empty binaries array must withhold uv self update'
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uvx'], install_layout: 'flat', install_prefix: '/home/dev/.local/bin' },
    }),
    null,
    'binaries array without uv must withhold uv self update'
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv'], install_layout: 'unexpected', install_prefix: '/home/dev/.local/bin' },
    }),
    null,
    'unknown install_layout must withhold uv self update'
  );

  // Fix 7: Homebrew prefix derived from resolved brew path, or uncertain when unresolved (never blindly picking /usr/local/bin)
  const brewFromResolved = checkBundledPathPrecedence(
    '/Users/dev/.hermes/bin',
    { cmd: 'brew', args: ['install', 'ripgrep'], label: 'brew install ripgrep' },
    {
      platform: 'darwin',
      homeDir: '/Users/dev',
      env: {},
      pathEnv: '/usr/local/bin:/Users/dev/.hermes/bin:/opt/homebrew/bin',
      brewPath: '/opt/homebrew/bin/brew',
      bundledByHarnessName: 'Hermes Agent',
    }
  );
  assert.equal(brewFromResolved.uncertainDestination, false);
  assert.equal(brewFromResolved.standaloneDir, '/opt/homebrew/bin');
  assert.equal(brewFromResolved.bundledPrecedesStandalone, true);

  const enoentFs = {
    statSync() {
      const e = new Error('ENOENT');
      e.code = 'ENOENT';
      throw e;
    },
    lstatSync() {
      const e = new Error('ENOENT');
      e.code = 'ENOENT';
      throw e;
    },
    accessSync() {
      const e = new Error('ENOENT');
      e.code = 'ENOENT';
      throw e;
    },
  };
  const brewUnresolved = checkBundledPathPrecedence(
    '/Users/dev/.hermes/bin',
    { cmd: 'brew', args: ['install', 'ripgrep'], label: 'brew install ripgrep' },
    {
      platform: 'darwin',
      homeDir: '/Users/dev',
      env: {},
      pathEnv: '/usr/local/bin:/Users/dev/.hermes/bin:/opt/homebrew/bin',
      fs: enoentFs,
      bundledByHarnessName: 'Hermes Agent',
    }
  );
  assert.equal(brewUnresolved.uncertainDestination, true);
  assert.equal(brewUnresolved.standaloneDir, null);

  // Fix 8: package-specific guidance (never bare `brew upgrade`, `scoop update`, or `winget upgrade`)
  const brewReason = buildUtilityUpdateWithheldReason({ source: 'brew' });
  const scoopReason = buildUtilityUpdateWithheldReason({ source: 'scoop' });
  const wingetReason = buildUtilityUpdateWithheldReason({ source: 'winget' });
  assert.ok(brewReason.includes('`brew upgrade <formula>`'), brewReason);
  assert.ok(!brewReason.includes('`brew upgrade`'), brewReason);
  assert.ok(scoopReason.includes('`scoop update <app>`'), scoopReason);
  assert.ok(!scoopReason.includes('`scoop update`'), scoopReason);
  assert.ok(wingetReason.includes('`winget upgrade <id>`'), wingetReason);
  assert.ok(!wingetReason.includes('`winget upgrade`'), wingetReason);

  // External-managed path variants also use package-specific guidance
  const extBrewReason = buildUtilityUpdateWithheldReason({
    source: 'PATH',
    activePath: '/opt/homebrew/bin/rg',
    platform: 'darwin',
  });
  const extScoopReason = buildUtilityUpdateWithheldReason({
    source: 'PATH',
    activePath: 'C:\\Users\\Dev\\scoop\\shims\\rg.exe',
    platform: 'win32',
  });
  const extWingetReason = buildUtilityUpdateWithheldReason({
    source: 'PATH',
    activePath: 'C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\rg.exe',
    platform: 'win32',
  });
  assert.ok(extBrewReason.includes('`brew upgrade <formula>`'), extBrewReason);
  assert.ok(extScoopReason.includes('`scoop update <app>`'), extScoopReason);
  assert.ok(extWingetReason.includes('`winget upgrade <id>`'), extWingetReason);
});
