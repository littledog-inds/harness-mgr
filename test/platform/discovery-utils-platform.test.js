import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  IS_WIN,
  buildOpenExternalInvocation,
  openExternalTarget,
  resolveAuthoritativeWindowsSystemRoot,
  resolveWindowsClipExe,
  resolveWslClipExe,
} from '../../src/platform.js';
import {
  loadBundledRegistry,
  parseSafeSkillRepo,
  parseSafeSkillSelector,
  readCachedRemoteRegistry,
  resolveRegistryInstallAction,
  validateInstallAction,
  validateRegistryPayload,
  writeCachedRemoteRegistry,
} from '../../src/registry.js';
import { buildRemoveAction, getKnownInstallDirs, resolveInstallAction, resolveUpdateAction } from '../../src/scanner.js';
import { buildWslProbeScript } from '../../src/wsl.js';
import {
  buildUtilityUpdateAction,
  scanInstalledUtilities,
  scanInstalledUtilitiesAsync,
} from '../../src/utilities.js';
import { rmTemp } from '../helpers/rm-temp.js';

function makeTempDir(prefix = 'hm-w4-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    rmTemp(dir);
  } catch {}
}

function createFakeExecutable(dir, cmdName, versionLine = '1.2.3') {
  fs.mkdirSync(dir, { recursive: true });
  if (IS_WIN) {
    const cmdPath = path.join(dir, `${cmdName}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\necho ${versionLine}\r\n`, 'utf8');
    return cmdPath;
  }
  const binPath = path.join(dir, cmdName);
  const safe = versionLine.replace(/'/g, "'\\''");
  fs.writeFileSync(binPath, `#!/bin/sh\nprintf '%s\\n' '${safe}'\n`, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

function makeVirtualFs({ files = [], dirs = [], dirMeta = {}, statfs = {}, symlinks = {}, realpaths = {}, fileContents = {} } = {}) {
  const normWin = (p) => String(p).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const isWinStyle = (p) => /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
  const norm = (p) => (isWinStyle(p) ? normWin(p) : String(p).replace(/\/+$/, '') || '/');

  const fileSet = new Set(files.map(norm));
  const dirSet = new Set(dirs.map(norm));
  const dirMetaMap = new Map(Object.entries(dirMeta).map(([k, v]) => [norm(k), v]));
  for (const k of dirMetaMap.keys()) dirSet.add(k);
  const statfsMap = new Map(Object.entries(statfs).map(([k, v]) => [norm(k), v]));
  const symlinkMap = new Map(Object.entries(symlinks).map(([k, v]) => [norm(k), v]));
  const realpathMap = new Map(Object.entries(realpaths).map(([k, v]) => [norm(k), v]));
  const contentMap = new Map(Object.entries(fileContents).map(([k, v]) => [norm(k), v]));

  const realpathSync = (p) => {
    const k = norm(p);
    if (realpathMap.has(k)) return realpathMap.get(k);
    throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  };
  realpathSync.native = realpathSync;

  const makeDirStat = (k, isSymlink = false) => {
    const meta = dirMetaMap.get(k) || {};
    return {
      isSymbolicLink: () => isSymlink,
      isFile: () => false,
      isDirectory: () => true,
      ino: meta.ino ?? 0n,
      mtimeMs: meta.mtimeMs ?? 0,
    };
  };

  return {
    existsSync: (p) => {
      const k = norm(p);
      return fileSet.has(k) || dirSet.has(k) || symlinkMap.has(k) || contentMap.has(k);
    },
    statSync: (p) => {
      const k = norm(p);
      if (symlinkMap.has(k)) {
        const target = symlinkMap.get(k);
        return { isFile: () => fileSet.has(norm(target)), isDirectory: () => dirSet.has(norm(target)) };
      }
      if (fileSet.has(k) || contentMap.has(k)) return { isFile: () => true, isDirectory: () => false };
      if (dirSet.has(k)) return makeDirStat(k, false);
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    },
    lstatSync: (p) => {
      const k = norm(p);
      if (symlinkMap.has(k)) {
        return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
      }
      if (fileSet.has(k) || contentMap.has(k)) {
        return { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false };
      }
      if (dirSet.has(k)) return makeDirStat(k, false);
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    },
    statfsSync: (p) => {
      const k = norm(p);
      if (statfsMap.has(k)) return statfsMap.get(k);
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    },
    readFileSync: (p) => {
      const k = norm(p);
      if (contentMap.has(k)) return contentMap.get(k);
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    },
    realpathSync,
  };
}

// ============================================================================
// Issue #102: Homebrew support in registry, macOS discovery/copy, open -R
// ============================================================================

test('#102: validateInstallAction validates strict brew formula & cask grammar and rejects unsafe tokens', () => {
  const validCases = [
    { cmd: 'brew', args: ['install', 'jq'], expectedLabel: 'brew install jq' },
    { cmd: 'brew', args: ['install', 'git-delta'], expectedLabel: 'brew install git-delta' },
    { cmd: 'brew', args: ['install', 'python@3.12'], expectedLabel: 'brew install python@3.12' },
    { cmd: 'brew', args: ['install', '--cask', 'claude'], expectedLabel: 'brew install --cask claude' },
    {
      cmd: 'brew',
      args: ['install', '--cask', 'visual-studio-code'],
      expectedLabel: 'brew install --cask visual-studio-code',
    },
    {
      cmd: 'brew',
      args: ['install', '--cask', 'visual-studio-code@insiders'],
      expectedLabel: 'brew install --cask visual-studio-code@insiders',
    },
  ];
  for (const tc of validCases) {
    const res = validateInstallAction({ cmd: tc.cmd, args: tc.args, label: 'ignored-untrusted-label' });
    assert.deepEqual(res, { cmd: 'brew', args: tc.args, label: tc.expectedLabel });
  }

  const rejectedCases = [
    { cmd: 'brew', args: ['install', '--HEAD', 'jq'] },
    { cmd: 'brew', args: ['install', '--cask', '--force', 'cursor'] },
    { cmd: 'brew', args: ['install', 'https://evil.example/jq.rb'] },
    { cmd: 'brew', args: ['install', './local.rb'] },
    { cmd: 'brew', args: ['install', 'local.rb'] },
    { cmd: 'brew', args: ['install', 'evil/tap/jq'] },
    { cmd: 'brew', args: ['install', '--cask', 'evil/tap/cursor'] },
    { cmd: 'brew', args: ['install', '../jq'] },
    { cmd: 'brew', args: ['install', 'jq', 'fd'] },
    { cmd: 'brew', args: ['tap', 'evil/tap'] },
    { cmd: 'brew', args: ['uninstall', 'jq'] },
    { cmd: 'brew', args: ['upgrade', 'jq'] },
    { cmd: 'brew', args: ['install', 'jq.'] },
    { cmd: 'brew', args: ['install', 'pkg.tar.gz'] },
    { cmd: 'brew', args: ['install', '--cask', '-bad'] },
    { cmd: 'brew', args: ['install', 'JQ'] },
  ];
  for (const bad of rejectedCases) {
    assert.equal(validateInstallAction(bad), null, `Expected rejection for ${JSON.stringify(bad)}`);
  }
});

test('#102: resolveRegistryInstallAction prefers installMac on macOS and preserves installMac in registry cache', () => {
  const bundled = loadBundledRegistry();
  const jq = bundled.utilities.find((u) => u.id === 'util-jq');
  const rg = bundled.utilities.find((u) => u.id === 'util-ripgrep');
  const cursor = bundled.apps.find((a) => a.id === 'app-cursor');
  const luaLsp = bundled.lsps.find((l) => l.id === 'lsp-lua');

  assert.ok(jq && rg && cursor && luaLsp);

  // macOS prefers brew install / brew install --cask
  assert.deepEqual(resolveRegistryInstallAction(jq, 'utility', { platform: 'darwin' }), {
    cmd: 'brew',
    args: ['install', 'jq'],
    label: 'brew install jq',
  });
  assert.deepEqual(resolveRegistryInstallAction(rg, 'utility', { platform: 'darwin' }), {
    cmd: 'brew',
    args: ['install', 'ripgrep'],
    label: 'brew install ripgrep',
  });
  assert.deepEqual(resolveRegistryInstallAction(cursor, 'app', { platform: 'darwin' }), {
    cmd: 'brew',
    args: ['install', '--cask', 'cursor'],
    label: 'brew install --cask cursor',
  });
  assert.deepEqual(resolveRegistryInstallAction(luaLsp, 'lsp', { platform: 'darwin' }), {
    cmd: 'brew',
    args: ['install', 'lua-language-server'],
    label: 'brew install lua-language-server',
  });

  // Windows prefers winget and never selects brew
  assert.equal(resolveRegistryInstallAction(rg, 'utility', { platform: 'win32' }).cmd, 'winget');
  assert.equal(
    resolveRegistryInstallAction(
      { id: 'u-brew-only', install: { cmd: 'brew', args: ['install', 'jq'], label: 'brew install jq' } },
      'utility',
      { platform: 'win32' }
    ).cmd,
    null
  );

  // Linux falls back cleanly to cross-platform cargo/manual install (never winget)
  assert.equal(resolveRegistryInstallAction(rg, 'utility', { platform: 'linux' }).cmd, 'cargo');
  assert.equal(resolveRegistryInstallAction(jq, 'utility', { platform: 'linux' }).cmd, null);

  // macOS without Homebrew falls back to existing cross-platform installer (e.g. cargo),
  // including when brew is supplied via `install` or `installWin`
  assert.equal(resolveRegistryInstallAction(rg, 'utility', { platform: 'darwin', hasBrew: false }).cmd, 'cargo');
  assert.equal(resolveRegistryInstallAction(jq, 'utility', { platform: 'darwin', hasBrew: false }).cmd, null);
  assert.equal(
    resolveRegistryInstallAction(
      { id: 'u-brew-in-install', install: { cmd: 'brew', args: ['install', 'jq'], label: 'brew install jq' } },
      'utility',
      { platform: 'darwin', hasBrew: false }
    ).cmd,
    null
  );
  assert.equal(
    resolveRegistryInstallAction(
      { id: 'u-brew-in-win', installWin: { cmd: 'brew', args: ['install', 'jq'], label: 'brew install jq' } },
      'utility',
      { platform: 'win32' }
    ).cmd,
    null
  );
  // Verified off-PATH Homebrew path is preserved as executable cmd
  assert.equal(
    resolveRegistryInstallAction(jq, 'utility', { platform: 'darwin', brewCmd: '/opt/homebrew/bin/brew' }).cmd,
    '/opt/homebrew/bin/brew'
  );

  // Cached remote registry round-trip preserves installMac
  const tmpCache = makeTempDir('hm-w4-regcache-');
  try {
    const url = 'https://example.com/mac-registry.json';
    const payload = {
      schemaVersion: 2,
      updatedAt: '2026-12-07',
      utilities: [
        {
          id: 'util-mac-demo',
          name: 'Mac Demo',
          worksWith: ['any'],
          installMac: { cmd: 'brew', args: ['install', 'jq'], label: 'brew install jq' },
        },
      ],
    };
    assert.equal(writeCachedRemoteRegistry(payload, url, Date.now(), tmpCache), true);
    const cached = readCachedRemoteRegistry(url, tmpCache);
    assert.deepEqual(cached?.data?.utilities?.[0]?.installMac, {
      cmd: 'brew',
      args: ['install', 'jq'],
      label: 'brew install jq',
    });
  } finally {
    cleanupDir(tmpCache);
  }
});

test('#102: getKnownInstallDirs includes ~/.opencode/bin and macOS .app CLI dirs, and resolveInstallAction uses platform copy', () => {
  const macDirs = getKnownInstallDirs(null, { platform: 'darwin', homeDir: '/Users/dev' });
  assert.ok(macDirs.includes('/Users/dev/.opencode/bin'), 'macOS dirs must include ~/.opencode/bin');
  assert.ok(macDirs.includes('/Applications/Cursor.app/Contents/Resources/app/bin'));
  assert.ok(macDirs.includes('/Applications/Visual Studio Code.app/Contents/Resources/app/bin'));
  assert.ok(macDirs.includes('/Applications/Windsurf.app/Contents/Resources/app/bin'));
  assert.ok(macDirs.includes('/Applications/Antigravity.app/Contents/Resources/app/bin'));

  const linuxDirs = getKnownInstallDirs(null, { platform: 'linux', homeDir: '/home/dev' });
  assert.ok(linuxDirs.includes('/home/dev/.opencode/bin'), 'Linux dirs must include ~/.opencode/bin');
  assert.ok(!linuxDirs.includes('/Applications/Cursor.app/Contents/Resources/app/bin'));

  const wslScript = buildWslProbeScript();
  assert.ok(wslScript.includes('$HOME/.opencode/bin'), 'WSL probe extra_paths should include $HOME/.opencode/bin');
  assert.ok(
    wslScript.includes('find_native_bin "$cmd" "$orig_path" || find_native_bin "$cmd" "$extra_paths"'),
    'WSL harness probe must search $orig_path before $extra_paths'
  );

  // Platform-accurate manual install copy
  const manualHarness = { id: 'custom-ide', defaultInstall: { cmd: 'winget', args: ['install', '--id', 'Foo.Bar', '-e'] } };
  assert.deepEqual(resolveInstallAction(manualHarness, { platform: 'darwin' }), {
    label: 'Manual install on macOS',
    cmd: null,
    args: [],
  });
  assert.deepEqual(resolveInstallAction(manualHarness, { platform: 'linux' }), {
    label: 'Manual install on Linux',
    cmd: null,
    args: [],
  });

  // Protect signed macOS .app bundle launchers from duplicate file deletion
  assert.equal(
    buildRemoveAction(
      { source: 'app bundle (.app)' },
      '/Applications/Cursor.app/Contents/Resources/app/bin/cursor-agent'
    ),
    null
  );

  // Off-PATH OpenCode uses its discovered absolute activePath for native upgrade
  const offPathOpencode = resolveUpdateAction({
    id: 'opencode',
    source: 'native (~/.opencode/bin)',
    inPath: false,
    activePath: '/Users/dev/.opencode/bin/opencode',
  });
  assert.equal(offPathOpencode.cmd, '/Users/dev/.opencode/bin/opencode');
  assert.deepEqual(offPathOpencode.args, ['upgrade']);
});

test('#102: openExternalTarget uses open -R on macOS for existing files with shell: false', () => {
  const macFs = makeVirtualFs({
    files: ['/Users/dev/.config/opencode/opencode.json'],
    dirs: ['/Users/dev/.config/opencode'],
  });

  const revealSpec = buildOpenExternalInvocation('/Users/dev/.config/opencode/opencode.json', true, {
    platform: 'darwin',
    fs: macFs,
  });
  assert.equal(revealSpec.cmd, 'open');
  assert.deepEqual(revealSpec.args, ['-R', '/Users/dev/.config/opencode/opencode.json']);
  assert.equal(revealSpec.spawnOptions.shell, false);

  // selectFile=false opens containing directory on macOS
  const noSelectSpec = buildOpenExternalInvocation('/Users/dev/.config/opencode/opencode.json', false, {
    platform: 'darwin',
    fs: macFs,
  });
  assert.deepEqual(noSelectSpec.args, ['/Users/dev/.config/opencode']);

  // Existing directory opens directly without -R
  const dirSpec = buildOpenExternalInvocation('/Users/dev/.config/opencode', true, {
    platform: 'darwin',
    fs: macFs,
  });
  assert.deepEqual(dirSpec.args, ['/Users/dev/.config/opencode']);

  // Non-existent file falls back to parent directory
  const missingSpec = buildOpenExternalInvocation('/Users/dev/.config/opencode/missing.json', true, {
    platform: 'darwin',
    fs: macFs,
  });
  assert.deepEqual(missingSpec.args, ['/Users/dev/.config/opencode']);

  // URL opens directly
  const urlSpec = buildOpenExternalInvocation('https://example.com/docs', true, {
    platform: 'darwin',
    fs: macFs,
  });
  assert.deepEqual(urlSpec.args, ['https://example.com/docs']);

  // Verify openExternalTarget invokes spawn with shell: false and unrefs child
  const calls = [];
  let unrefCalled = false;
  const ok = openExternalTarget('/Users/dev/.config/opencode/opencode.json', true, {
    platform: 'darwin',
    fs: macFs,
    spawn: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return {
        on: () => {},
        unref: () => {
          unrefCalled = true;
        },
      };
    },
  });
  assert.equal(ok, true);
  assert.equal(unrefCalled, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'open');
  assert.deepEqual(calls[0].args, ['-R', '/Users/dev/.config/opencode/opencode.json']);
  assert.equal(calls[0].opts.shell, false);

  // Windows resolves authoritative explorer.exe instead of bare 'explorer.exe'
  const winFs = makeVirtualFs({
    files: ['D:\\Windows\\explorer.exe', 'D:\\Work\\notes.txt'],
    realpaths: { '\\\\?\\GLOBALROOT\\SystemRoot': 'D:\\Windows' },
  });
  const winSpec = buildOpenExternalInvocation('D:\\Work\\notes.txt', true, {
    platform: 'win32',
    fs: winFs,
  });
  assert.equal(winSpec.cmd, 'D:\\Windows\\explorer.exe');
  assert.deepEqual(winSpec.args, ['/select,', 'D:\\Work\\notes.txt']);
  assert.equal(winSpec.spawnOptions.shell, false);

  // Windows Explorer fails closed when kernel \SystemRoot is unavailable and env indicates non-C: or conflicting roots
  const unverifiedWinFs = makeVirtualFs({
    files: ['C:\\Windows\\explorer.exe', 'D:\\Work\\notes.txt'],
  });
  assert.equal(
    buildOpenExternalInvocation('D:\\Work\\notes.txt', true, {
      platform: 'win32',
      env: { SystemRoot: 'D:\\Windows' },
      fs: unverifiedWinFs,
    }),
    null
  );
  assert.equal(
    buildOpenExternalInvocation('D:\\Work\\notes.txt', true, {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'D:\\Windows' },
      fs: unverifiedWinFs,
    }),
    null
  );
});

// ============================================================================
// Issue #94: Utility update ownership, probe lifecycle/concurrency/abort,
//            checkout visibility vs probe eligibility, single-skill selector
// ============================================================================

test('#94: buildUtilityUpdateAction enforces package-manager ownership, Windows Cargo selection, and uv tool upgrade', () => {
  const rgSpec = {
    id: 'util-ripgrep',
    installWin: { cmd: 'winget', args: ['install', '--id', 'BurntSushi.ripgrep.MSVC', '-e'], label: 'winget install BurntSushi.ripgrep.MSVC' },
    installMac: { cmd: 'brew', args: ['install', 'ripgrep'], label: 'brew install ripgrep' },
    install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
  };

  // Distro / unmanaged PATH binary (e.g. /usr/bin/rg) must NOT offer cargo/winget update
  assert.equal(buildUtilityUpdateAction(rgSpec, 'PATH', { platform: 'linux' }), null);
  assert.equal(buildUtilityUpdateAction(rgSpec, 'PATH', { platform: 'win32' }), null);
  assert.equal(buildUtilityUpdateAction(rgSpec, 'brew', { platform: 'darwin' }), null);
  assert.equal(buildUtilityUpdateAction(rgSpec, 'scoop', { platform: 'win32' }), null);
  assert.equal(buildUtilityUpdateAction(rgSpec, 'bun', { platform: 'linux' }), null);
  assert.equal(buildUtilityUpdateAction(rgSpec, 'user-bin', { platform: 'linux' }), null);

  // On Windows, Cargo-installed %USERPROFILE%\.cargo\bin\rg.exe selects cargo directly even when installWin is WinGet
  assert.deepEqual(buildUtilityUpdateAction(rgSpec, 'cargo', { platform: 'win32' }), {
    cmd: 'cargo',
    args: ['install', 'ripgrep'],
    label: 'cargo install ripgrep',
  });

  // WinGet-installed binary on Windows selects winget upgrade (never winget install)
  assert.deepEqual(buildUtilityUpdateAction(rgSpec, 'winget', { platform: 'win32' }), {
    cmd: 'winget',
    args: ['upgrade', '--id', 'BurntSushi.ripgrep.MSVC', '-e'],
    label: 'winget upgrade --id BurntSushi.ripgrep.MSVC -e',
  });

  // Go-installed binary selects go directly even on Windows with installWin
  const fzfSpec = {
    id: 'util-fzf',
    installWin: { cmd: 'winget', args: ['install', '--id', 'junegunn.fzf', '-e'] },
    install: { cmd: 'go', args: ['install', 'github.com/junegunn/fzf@latest'] },
  };
  assert.deepEqual(buildUtilityUpdateAction(fzfSpec, 'go', { platform: 'win32' }), {
    cmd: 'go',
    args: ['install', 'github.com/junegunn/fzf@latest'],
    label: 'go install github.com/junegunn/fzf@latest',
  });

  // uv tool install validates original install action first and derives uv tool upgrade cleanly
  // ONLY when the active binary is verified as uv-owned (source === 'uv'), NOT generic user-bin (e.g. pipx)
  const uvSpec = {
    id: 'util-gitingest',
    install: { cmd: 'uv', args: ['tool', 'install', 'gitingest'], label: 'uv tool install gitingest' },
  };
  assert.equal(buildUtilityUpdateAction(uvSpec, 'user-bin'), null);
  assert.deepEqual(buildUtilityUpdateAction(uvSpec, 'uv'), {
    cmd: 'uv',
    args: ['tool', 'upgrade', 'gitingest'],
    label: 'uv tool upgrade gitingest',
  });
  // Uninstalled uv metadata also upgrades cleanly
  assert.deepEqual(buildUtilityUpdateAction(uvSpec, null), {
    cmd: 'uv',
    args: ['tool', 'upgrade', 'gitingest'],
    label: 'uv tool upgrade gitingest',
  });

  // Malicious uv install action must be rejected (never upgraded)
  const evilUvSpec = {
    id: 'util-evil-uv',
    install: { cmd: 'uv', args: ['tool', 'install', '--index-url=https://evil.example'], label: 'evil' },
  };
  assert.equal(buildUtilityUpdateAction(evilUvSpec, 'uv'), null);
  assert.equal(buildUtilityUpdateAction(evilUvSpec, null), null);

  // Live scan verifies uv-managed shebang in ~/.local/bin gets source='uv' and uv tool upgrade
  if (!IS_WIN) {
    const tmpUv = makeTempDir('hm-w4-uv-');
    try {
      const localBin = path.join(tmpUv, '.local', 'bin');
      fs.mkdirSync(localBin, { recursive: true });
      const uvWrapper = path.join(localBin, 'hmw4-gitingest');
      fs.writeFileSync(
        uvWrapper,
        '#!/home/dev/.local/share/uv/tools/gitingest/bin/python3\nprint("gitingest 1.0.0")\n',
        { encoding: 'utf8', mode: 0o755 }
      );
      const pipxWrapper = path.join(localBin, 'hmw4-pipxtool');
      fs.writeFileSync(
        pipxWrapper,
        '#!/home/dev/.local/pipx/venvs/pipxtool/bin/python3\nprint("pipxtool 1.0.0")\n',
        { encoding: 'utf8', mode: 0o755 }
      );
      const scanned = scanInstalledUtilities({
        registry: {
          utilities: [
            {
              id: 'u-uv-real',
              name: 'UV Tool',
              checkCmd: 'hmw4-gitingest',
              install: { cmd: 'uv', args: ['tool', 'install', 'gitingest'] },
            },
            {
              id: 'u-pipx-real',
              name: 'Pipx Tool',
              checkCmd: 'hmw4-pipxtool',
              install: { cmd: 'uv', args: ['tool', 'install', 'pipxtool'] },
            },
          ],
        },
        pathEnv: localBin,
        homeDir: tmpUv,
        probeVersions: false,
      });
      const uvHit = scanned.find((u) => u.id === 'u-uv-real');
      const pipxHit = scanned.find((u) => u.id === 'u-pipx-real');
      assert.equal(uvHit.source, 'uv');
      assert.deepEqual(uvHit.updateAction, {
        cmd: 'uv',
        args: ['tool', 'upgrade', 'gitingest'],
        label: 'uv tool upgrade gitingest',
      });
      assert.equal(pipxHit.source, 'user-bin');
      assert.equal(pipxHit.updateAction, null);
    } finally {
      cleanupDir(tmpUv);
    }
  }
});

test('#94: scanInstalledUtilitiesAsync deduplicates probes by resolved path, enforces concurrency cap, and respects AbortSignal', async () => {
  const root = makeTempDir('hm-w4-probes-');
  try {
    const fakeHome = path.join(root, 'home');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(fakeHome, { recursive: true });

    const utilities = [];
    for (let i = 1; i <= 10; i++) {
      createFakeExecutable(binDir, `hmw4-tool-${i}`, `tool ${i}.0.0`);
      utilities.push({
        id: `u-tool-${i}`,
        name: `Tool ${i}`,
        checkCmd: `hmw4-tool-${i}`,
        worksWith: ['any'],
      });
    }
    // Duplicate catalog entry pointing to the exact same executable as u-tool-1
    utilities.push({
      id: 'u-tool-1-dup',
      name: 'Tool 1 Alias',
      checkCmd: 'hmw4-tool-1',
      worksWith: ['any'],
    });

    let activeCount = 0;
    let maxActive = 0;
    let totalSpawns = 0;
    const mockSpawn = (cmd, args) => {
      totalSpawns += 1;
      activeCount += 1;
      if (activeCount > maxActive) maxActive = activeCount;
      const child = new EventEmitter();
      child.pid = 0;
      child.stdout = new EventEmitter();
      child.stdout.destroy = () => {};
      child.stderr = new EventEmitter();
      child.stderr.destroy = () => {};
      child.kill = () => {};
      const joined = `${cmd} ${args.join(' ')}`;
      const m = joined.match(/hmw4-tool-(\d+)/);
      const ver = m ? `${m[1]}.2.3` : '1.0.0';
      setTimeout(() => {
        activeCount -= 1;
        child.stdout.emit('data', Buffer.from(`tool ${ver}\n`));
        child.emit('close', 0, null);
      }, 20);
      return child;
    };

    const res = await scanInstalledUtilitiesAsync({
      registry: { utilities },
      pathEnv: binDir,
      homeDir: fakeHome,
      allowUntrustedProbes: true,
      concurrency: 4,
      spawn: mockSpawn,
    });

    assert.equal(totalSpawns, 10, 'Duplicate executable path must be probed only once');
    assert.ok(maxActive <= 4, `Expected max in-flight probes <= 4, got ${maxActive}`);
    assert.equal(res.find((u) => u.id === 'u-tool-1').version, '1.2.3');
    assert.equal(res.find((u) => u.id === 'u-tool-1-dup').version, '1.2.3');

    // AbortSignal terminates in-flight probes immediately and skips queued probes
    const abortCtrl = new AbortController();
    let killedCount = 0;
    let abortedSpawns = 0;
    const hangingSpawn = () => {
      abortedSpawns += 1;
      const child = new EventEmitter();
      child.pid = 0;
      child.stdout = new EventEmitter();
      child.stdout.destroy = () => {};
      child.stderr = new EventEmitter();
      child.stderr.destroy = () => {};
      child.kill = () => {
        killedCount += 1;
      };
      return child;
    };

    const scanPromise = scanInstalledUtilitiesAsync({
      registry: { utilities },
      pathEnv: binDir,
      homeDir: fakeHome,
      allowUntrustedProbes: true,
      concurrency: 3,
      versionTimeoutMs: 5000,
      signal: abortCtrl.signal,
      spawn: hangingSpawn,
    });

    await new Promise((r) => setTimeout(r, 15));
    abortCtrl.abort();
    const abortedRes = await scanPromise;
    assert.equal(abortedSpawns, 3, 'Queued probes must not start after AbortSignal aborts');
    assert.equal(killedCount, 3, 'All in-flight probes must be killed on abort');
    assert.ok(abortedRes.every((u) => u.version === null));

    // Pre-aborted signal spawns zero processes
    let preAbortedSpawns = 0;
    const preAborted = new AbortController();
    preAborted.abort();
    await scanInstalledUtilitiesAsync({
      registry: { utilities },
      pathEnv: binDir,
      homeDir: fakeHome,
      allowUntrustedProbes: true,
      signal: preAborted.signal,
      spawn: () => {
        preAbortedSpawns += 1;
        return null;
      },
    });
    assert.equal(preAbortedSpawns, 0);
  } finally {
    cleanupDir(root);
  }
});

test('#94: checkout PATH directories remain visible in inventory while blocked from automatic probing', () => {
  const root = makeTempDir('hm-w4-checkout-');
  try {
    const fakeHome = path.join(root, 'home');
    const repoDir = path.join(root, 'repo');
    const repoBin = path.join(repoDir, 'node_modules', '.bin');
    const safeBin = path.join(root, 'safe-bin');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });

    const repoExe = createFakeExecutable(repoBin, 'hmw4-local', 'hmw4-local 9.9.9');
    const safeExe = createFakeExecutable(safeBin, 'hmw4-safe', 'hmw4-safe 3.4.5');

    const sep = IS_WIN ? ';' : ':';
    const spawnCalls = [];
    const results = scanInstalledUtilities({
      registry: {
        utilities: [
          {
            id: 'u-repo',
            name: 'Repo Tool',
            checkCmd: 'hmw4-local',
            npmPkg: 'repomix',
            install: { cmd: 'npm', args: ['install', '-g', 'repomix'] },
            worksWith: ['any'],
          },
          { id: 'u-safe', name: 'Safe Tool', checkCmd: 'hmw4-safe', worksWith: ['any'] },
        ],
      },
      cwd: repoDir,
      homeDir: fakeHome,
      pathEnv: `${repoBin}${sep}${safeBin}`,
      probeVersions: true,
      allowUntrustedProbes: true,
      spawnSync: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, envPath: opts.env?.PATH || opts.env?.Path || '' });
        return { status: 0, stdout: 'hmw4-safe 3.4.5', stderr: '', error: null, signal: null };
      },
    });

    const repoItem = results.find((u) => u.id === 'u-repo');
    const safeItem = results.find((u) => u.id === 'u-safe');

    // Checkout PATH binary is STILL visible in inventory, NOT hidden, yet NEVER auto-probed or globally updated
    assert.equal(repoItem.installed, true);
    assert.equal(repoItem.inPath, true);
    assert.equal(repoItem.activePath, repoExe);
    assert.equal(repoItem.version, null);
    assert.equal(repoItem.updateAction, null, 'Checkout-local node_modules/.bin utility must not offer global npm update');

    // Non-checkout PATH binary IS visible and probed, with checkout dir stripped from probe env PATH
    assert.equal(safeItem.installed, true);
    assert.equal(safeItem.inPath, true);
    assert.equal(safeItem.activePath, safeExe);
    assert.equal(safeItem.version, '3.4.5');
    assert.equal(spawnCalls.length, 1);
    assert.ok(!spawnCalls[0].envPath.includes(repoBin), 'Checkout bin dir must be excluded from safeProbeEnv PATH');
  } finally {
    cleanupDir(root);
  }
});

test('#94: single-skill entries use --skill <id> (via skillSelector or @<id>), reserving --all for packs', () => {
  // parseSafeSkillSelector & parseSafeSkillRepo @<skillId>
  assert.equal(parseSafeSkillSelector('crafting-effective-readmes'), 'crafting-effective-readmes');
  assert.equal(parseSafeSkillSelector('-bad'), null);
  assert.equal(parseSafeSkillSelector('../evil'), null);
  assert.equal(parseSafeSkillSelector('a/b'), null);
  assert.equal(parseSafeSkillSelector('trailing.'), null);

  assert.deepEqual(parseSafeSkillRepo('softaworks/agent-toolkit@crafting-effective-readmes'), {
    owner: 'softaworks',
    repo: 'agent-toolkit',
    slug: 'softaworks/agent-toolkit',
    skill: 'crafting-effective-readmes',
    url: 'https://github.com/softaworks/agent-toolkit',
  });
  for (const bad of [
    'softaworks/agent-toolkit@',
    'softaworks/agent-toolkit@-flag',
    'softaworks/agent-toolkit@../evil',
    'softaworks/agent-toolkit@a@b',
    'softaworks/agent-toolkit@a/b',
  ]) {
    assert.equal(parseSafeSkillRepo(bad), null, `Expected rejection for ${bad}`);
  }

  // Bundled single-skill entry in multi-skill repo uses --skill, NOT --all
  const bundled = loadBundledRegistry();
  const readmes = bundled.skills.find((s) => s.id === 'skill-crafting-readmes');
  assert.ok(readmes);
  const readmesAct = resolveRegistryInstallAction(readmes, 'skill');
  assert.equal(readmesAct.cmd, 'npx');
  assert.deepEqual(readmesAct.args, [
    '--yes',
    '--package=skills',
    'skills',
    'add',
    'https://github.com/softaworks/agent-toolkit',
    '--skill',
    'crafting-effective-readmes',
    '-g',
    '-y',
  ]);
  assert.ok(!readmesAct.args.includes('--all'));

  // Inline @<skillId> syntax also resolves to --skill <id>
  const inlineAct = resolveRegistryInstallAction(
    { id: 'skill-inline', skillRepo: 'softaworks/agent-toolkit@crafting-effective-readmes' },
    'skill'
  );
  assert.deepEqual(inlineAct.args, readmesAct.args);

  // Multi-skill pack retains --all
  const superpowers = bundled.skills.find((s) => s.id === 'skill-superpowers');
  const packAct = resolveRegistryInstallAction(superpowers, 'skill');
  assert.ok(packAct.args.includes('--all'));
  assert.ok(!packAct.args.includes('--skill'));

  // Invalid explicit skillSelector fails closed (never silently widens to --all)
  const badSelectorAct = resolveRegistryInstallAction(
    { id: 'skill-bad-sel', skillRepo: 'softaworks/agent-toolkit', skillSelector: '--exec=evil' },
    'skill'
  );
  assert.equal(badSelectorAct.cmd, null);

  // Conflicting inline @alpha and explicit skillSelector 'beta' fail closed in both validation and resolution
  assert.equal(
    resolveRegistryInstallAction(
      { id: 'skill-conflict', skillRepo: 'softaworks/agent-toolkit@alpha', skillSelector: 'beta' },
      'skill'
    ).cmd,
    null
  );
  const validatedConflict = validateRegistryPayload({
    schemaVersion: 2,
    skills: [
      {
        id: 'skill-conflict-remote',
        name: 'Conflict Remote',
        skillCategory: 'writing',
        skillRepo: 'softaworks/agent-toolkit@alpha',
        skillSelector: 'beta',
      },
    ],
  });
  assert.equal(validatedConflict.skills[0].skillRepo, null);
  assert.equal(validatedConflict.skills[0].skillSelector, null);

  const validatedBad = validateRegistryPayload({
    schemaVersion: 2,
    skills: [
      {
        id: 'skill-bad-remote',
        name: 'Bad Remote',
        skillCategory: 'writing',
        skillRepo: 'softaworks/agent-toolkit',
        skillSelector: '../escape',
      },
    ],
  });
  assert.equal(validatedBad.skills[0].skillRepo, null);
  assert.equal(validatedBad.skills[0].skillSelector, null);
});

// ============================================================================
// Issue #88: Authoritative non-C: Windows OS volume resolution for clip.exe
// ============================================================================

test('#88: resolveWindowsClipExe resolves authoritative non-C: NT SystemRoot and fails closed on spoofed overrides', () => {
  // Non-C: Windows on D:\Windows resolved authoritatively via \\?\GLOBALROOT\SystemRoot
  const dWinFs = makeVirtualFs({
    files: ['D:\\Windows\\System32\\clip.exe', 'E:\\TempSpoof\\System32\\clip.exe'],
    realpaths: { '\\\\?\\GLOBALROOT\\SystemRoot': '\\\\?\\D:\\Windows' },
  });

  assert.equal(resolveAuthoritativeWindowsSystemRoot({ fs: dWinFs }), 'D:\\Windows');
  assert.equal(resolveWindowsClipExe({ fs: dWinFs, env: { SystemRoot: 'D:\\Windows' } }), 'D:\\Windows\\System32\\clip.exe');
  assert.equal(resolveWindowsClipExe({ fs: dWinFs, env: {} }), 'D:\\Windows\\System32\\clip.exe');

  // Spoofed SystemRoot/WINDIR env vars are ignored in favor of kernel \SystemRoot
  assert.equal(
    resolveWindowsClipExe({
      fs: dWinFs,
      env: { SystemRoot: 'E:\\TempSpoof', WINDIR: 'E:\\TempSpoof' },
    }),
    'D:\\Windows\\System32\\clip.exe'
  );

  // Dual-boot safety: when kernel \SystemRoot is D:\Windows and D:\...\clip.exe is absent,
  // never fall back to C:\Windows\System32\clip.exe
  const dualBootMissingClipFs = makeVirtualFs({
    files: ['C:\\Windows\\System32\\clip.exe'],
    realpaths: { '\\\\?\\GLOBALROOT\\SystemRoot': 'D:\\Windows' },
  });
  assert.equal(resolveWindowsClipExe({ fs: dualBootMissingClipFs, env: { SystemRoot: 'D:\\Windows' } }), null);

  // Without authoritative kernel \SystemRoot, unverified non-C: or conflicting env overrides fail closed
  const noGlobalRootFs = makeVirtualFs({
    files: ['D:\\Windows\\System32\\clip.exe', 'C:\\Windows\\System32\\clip.exe'],
  });
  assert.equal(resolveWindowsClipExe({ fs: noGlobalRootFs, env: { SystemRoot: 'D:\\Windows' } }), null);
  assert.equal(resolveWindowsClipExe({ fs: noGlobalRootFs, env: { WINDIR: 'E:\\FakeWindows' } }), null);
  assert.equal(
    resolveWindowsClipExe({ fs: noGlobalRootFs, env: { SystemRoot: 'C:\\Windows', WINDIR: 'D:\\Windows' } }),
    null
  );
  assert.equal(resolveWindowsClipExe({ fs: noGlobalRootFs, env: { SystemRoot: 'C:\\Windows' } }), 'C:\\Windows\\System32\\clip.exe');
});

test('#88: resolveWslClipExe resolves non-C: drvfs/9p Windows mounts via host DriverStore + statfs verification and blocks spoofing', () => {
  const HOST_DRIVERSTORE_INO = 6755399441947697n;
  const HOST_DRIVERSTORE_MTIME = 1796534308000;
  const HOST_VOL_STATFS = { bsize: 4096n, blocks: 120234495n, bfree: 10090313n };
  const DRIVERS_MOUNT_LINE =
    'drivers /usr/lib/wsl/drivers 9p ro,nosuid,nodev,noatime,aname=drivers;fmask=222;dmask=222 0 0';

  // 1. WSL2 non-C: Windows on D:\ (/mnt/d) verified against /usr/lib/wsl/drivers inode/mtime + live statfs volume
  const wsl2DVerified = makeVirtualFs({
    files: ['/mnt/d/Windows/System32/ntoskrnl.exe', '/mnt/d/Windows/System32/clip.exe'],
    dirMeta: {
      '/usr/lib/wsl/drivers': { ino: HOST_DRIVERSTORE_INO, mtimeMs: HOST_DRIVERSTORE_MTIME },
      '/mnt/d/Windows/System32/DriverStore/FileRepository': {
        ino: HOST_DRIVERSTORE_INO,
        mtimeMs: HOST_DRIVERSTORE_MTIME,
      },
    },
    statfs: {
      '/usr/lib/wsl/drivers': HOST_VOL_STATFS,
      '/mnt/d': HOST_VOL_STATFS,
    },
    fileContents: {
      '/proc/mounts': [
        '/dev/sdb / ext4 rw,relatime 0 0',
        DRIVERS_MOUNT_LINE,
        'D:\\134 /mnt/d 9p rw,noatime,aname=drvfs;path=D:\\134;uid=1000;gid=1000 0 0',
      ].join('\n'),
    },
  });
  assert.equal(
    resolveWslClipExe({ fs: wsl2DVerified, env: { PATH: '/mnt/e/evil', WINDIR: 'E:\\Spoof' } }),
    '/mnt/d/Windows/System32/clip.exe'
  );

  // 2. WSL2 custom mount root (/windrive/d) + dual-boot where C:\ is an INACTIVE Windows install
  //    and D:\ is the RUNNING host OS -> selects D:\ accurately!
  const wsl2DualBootDActive = makeVirtualFs({
    files: [
      '/windrive/c/Windows/System32/ntoskrnl.exe',
      '/windrive/c/Windows/System32/clip.exe',
      '/windrive/d/Windows/System32/ntoskrnl.exe',
      '/windrive/d/Windows/System32/clip.exe',
    ],
    dirMeta: {
      '/usr/lib/wsl/drivers': { ino: HOST_DRIVERSTORE_INO, mtimeMs: HOST_DRIVERSTORE_MTIME },
      '/windrive/c/Windows/System32/DriverStore/FileRepository': {
        ino: 111111111n,
        mtimeMs: 1700000000000,
      },
      '/windrive/d/Windows/System32/DriverStore/FileRepository': {
        ino: HOST_DRIVERSTORE_INO,
        mtimeMs: HOST_DRIVERSTORE_MTIME,
      },
    },
    statfs: {
      '/usr/lib/wsl/drivers': HOST_VOL_STATFS,
      '/windrive/c': { bsize: 4096n, blocks: 90000000n, bfree: 5000000n },
      '/windrive/d': HOST_VOL_STATFS,
    },
    fileContents: {
      '/proc/mounts': [
        DRIVERS_MOUNT_LINE,
        'drvfs /windrive/c 9p rw,aname=drvfs;path=C:\\134;uid=1000 0 0',
        'drvfs /windrive/d 9p rw,aname=drvfs;path=D:\\134;uid=1000 0 0',
      ].join('\n'),
    },
  });
  assert.equal(resolveWslClipExe({ fs: wsl2DualBootDActive }), '/windrive/d/Windows/System32/clip.exe');

  // 3. Negative spoofing: cloned Windows disk with IDENTICAL DriverStore inode & mtime
  //    but different live statfs volume geometry/free space -> MUST FAIL CLOSED (null)
  const wsl2ClonedDisk = makeVirtualFs({
    files: ['/mnt/e/Windows/System32/ntoskrnl.exe', '/mnt/e/Windows/System32/clip.exe'],
    dirMeta: {
      '/usr/lib/wsl/drivers': { ino: HOST_DRIVERSTORE_INO, mtimeMs: HOST_DRIVERSTORE_MTIME },
      '/mnt/e/Windows/System32/DriverStore/FileRepository': {
        ino: HOST_DRIVERSTORE_INO,
        mtimeMs: HOST_DRIVERSTORE_MTIME,
      },
    },
    statfs: {
      '/usr/lib/wsl/drivers': HOST_VOL_STATFS,
      '/mnt/e': { bsize: 4096n, blocks: 120234495n, bfree: 9000000n },
    },
    fileContents: {
      '/proc/mounts': [
        DRIVERS_MOUNT_LINE,
        'E:\\134 /mnt/e drvfs rw 0 0',
      ].join('\n'),
    },
  });
  assert.equal(resolveWslClipExe({ fs: wsl2ClonedDisk }), null);

  // 4. Negative spoofing: host OS drive NOT mounted, only a removable USB drive E:\ with fake
  //    ntoskrnl.exe + clip.exe + DriverStore (mismatched inode) -> MUST FAIL CLOSED (null)
  const wsl2UnmountedHostWithUsb = makeVirtualFs({
    files: ['/mnt/e/Windows/System32/ntoskrnl.exe', '/mnt/e/Windows/System32/clip.exe'],
    dirMeta: {
      '/usr/lib/wsl/drivers': { ino: HOST_DRIVERSTORE_INO, mtimeMs: HOST_DRIVERSTORE_MTIME },
      '/mnt/e/Windows/System32/DriverStore/FileRepository': {
        ino: 999999999n,
        mtimeMs: HOST_DRIVERSTORE_MTIME,
      },
    },
    statfs: {
      '/usr/lib/wsl/drivers': HOST_VOL_STATFS,
      '/mnt/e': HOST_VOL_STATFS,
    },
    fileContents: {
      '/proc/mounts': [
        DRIVERS_MOUNT_LINE,
        'E:\\134 /mnt/e drvfs rw 0 0',
      ].join('\n'),
    },
  });
  assert.equal(resolveWslClipExe({ fs: wsl2UnmountedHostWithUsb }), null);

  // 5. WSL1 fallback (no /usr/lib/wsl/drivers 9p mount): trusts C:\ only, rejects unverified non-C:\ disks
  const wsl1UnverifiedD = makeVirtualFs({
    files: ['/mnt/d/Windows/System32/ntoskrnl.exe', '/mnt/d/Windows/System32/clip.exe'],
    fileContents: {
      '/proc/mounts': 'D:\\134 /mnt/d drvfs rw,noatime 0 0\n',
    },
  });
  assert.equal(resolveWslClipExe({ fs: wsl1UnverifiedD }), null);

  const wsl1ValidC = makeVirtualFs({
    files: [
      '/mnt/e/Windows/System32/ntoskrnl.exe',
      '/mnt/e/Windows/System32/clip.exe',
      '/mnt/c/Windows/System32/ntoskrnl.exe',
      '/mnt/c/Windows/System32/clip.exe',
    ],
    fileContents: {
      '/proc/mounts': [
        'E:\\134 /mnt/e drvfs rw 0 0',
        'C:\\134 /mnt/c drvfs rw 0 0',
      ].join('\n'),
    },
  });
  assert.equal(resolveWslClipExe({ fs: wsl1ValidC }), '/mnt/c/Windows/System32/clip.exe');

  // 6. Negative spoofing: non-drvfs/9p mount, subdirectory mount, noexec mount, missing ntoskrnl.exe, symlinked clip.exe
  const wslSpoofedMounts = makeVirtualFs({
    files: [
      '/tmp/fake/Windows/System32/ntoskrnl.exe',
      '/tmp/fake/Windows/System32/clip.exe',
      '/mnt/sub/Windows/System32/ntoskrnl.exe',
      '/mnt/sub/Windows/System32/clip.exe',
      '/mnt/noexec/Windows/System32/ntoskrnl.exe',
      '/mnt/noexec/Windows/System32/clip.exe',
      '/mnt/nokernel/Windows/System32/clip.exe',
      '/mnt/sym/Windows/System32/ntoskrnl.exe',
      '/tmp/evil-clip',
    ],
    dirMeta: {
      '/usr/lib/wsl/drivers': { ino: HOST_DRIVERSTORE_INO, mtimeMs: HOST_DRIVERSTORE_MTIME },
      '/tmp/fake/Windows/System32/DriverStore/FileRepository': { ino: HOST_DRIVERSTORE_INO, mtimeMs: HOST_DRIVERSTORE_MTIME },
      '/mnt/sub/Windows/System32/DriverStore/FileRepository': { ino: HOST_DRIVERSTORE_INO, mtimeMs: HOST_DRIVERSTORE_MTIME },
      '/mnt/noexec/Windows/System32/DriverStore/FileRepository': { ino: HOST_DRIVERSTORE_INO, mtimeMs: HOST_DRIVERSTORE_MTIME },
      '/mnt/sym/Windows/System32/DriverStore/FileRepository': { ino: HOST_DRIVERSTORE_INO, mtimeMs: HOST_DRIVERSTORE_MTIME },
    },
    statfs: {
      '/usr/lib/wsl/drivers': HOST_VOL_STATFS,
      '/tmp/fake': HOST_VOL_STATFS,
      '/mnt/sub': HOST_VOL_STATFS,
      '/mnt/noexec': HOST_VOL_STATFS,
      '/mnt/sym': HOST_VOL_STATFS,
    },
    symlinks: {
      '/mnt/sym/Windows/System32/clip.exe': '/tmp/evil-clip',
    },
    fileContents: {
      '/proc/mounts': [
        DRIVERS_MOUNT_LINE,
        'tmpfs /tmp/fake tmpfs rw 0 0',
        'D:\\134Temp /mnt/sub drvfs rw 0 0',
        'E:\\134 /mnt/noexec drvfs rw,noexec 0 0',
        'F:\\134 /mnt/nokernel drvfs rw 0 0',
        'G:\\134 /mnt/sym drvfs rw 0 0',
      ].join('\n'),
    },
  });
  assert.equal(resolveWslClipExe({ fs: wslSpoofedMounts }), null);
});
