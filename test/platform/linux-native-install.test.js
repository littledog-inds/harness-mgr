import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HARNESS_CATALOG } from '../../src/catalog.js';
import {
  buildNativeLinuxPackageInstallAction,
  loadBundledRegistry,
  resolveNativeLinuxPackageManager,
  resolveRegistryInstallAction,
  validateInstallAction,
  validateLinuxPackages,
} from '../../src/registry.js';
import { resolveInstallAction } from '../../src/scanner.js';
import { buildDiscoverCatalog, detectMissingInstallPrerequisite } from '../../src/discover.js';
import { nativeInstallFailureHint } from '../../src/cli/packages.js';
import { getLspExtraBinDirs, scanLsps } from '../../src/ecosystem/lsps.js';
import { normalizeFsPath, IS_WIN } from '../../src/platform.js';
import { rmTemp } from '../helpers/rm-temp.js';

const APT_USER = Object.freeze({ manager: 'apt', path: '/usr/bin/apt-get', sudoPath: '/usr/bin/sudo', isRoot: false });
const APT_ROOT = Object.freeze({ manager: 'apt', path: '/usr/bin/apt-get', sudoPath: null, isRoot: true });
const APT_OPTS = Object.freeze(['-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold']);
const PACMAN_USER = Object.freeze({ manager: 'pacman', path: '/usr/bin/pacman', sudoPath: '/usr/bin/sudo', isRoot: false });

const registry = loadBundledRegistry();
const util = (id) => registry.utilities.find((u) => u.id === id);

// Fake fs: only the listed absolute paths exist as executable files.
function fakeFs(execPaths) {
  const set = new Set(execPaths);
  return {
    statSync(p) {
      if (!set.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { isFile: () => true };
    },
    accessSync(p) {
      if (!set.has(p)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    },
  };
}

test('#639 agy: catalog declares the official WinGet, Homebrew cask, and install.sh channels', () => {
  const agy = HARNESS_CATALOG.find((h) => h.id === 'agy');
  assert.deepEqual(agy.commands, ['agy']);
  assert.deepEqual(agy.defaultInstall, {
    label: 'winget install --id Google.AntigravityCLI -e',
    cmd: 'winget',
    args: ['install', '--id', 'Google.AntigravityCLI', '-e'],
  });
  assert.deepEqual(agy.installMac.args, ['install', '--cask', 'antigravity-cli']);
  assert.equal(agy.wslInstall, 'curl -fsSL https://antigravity.google/cli/install.sh | bash');
  assert.deepEqual(agy.platforms, ['win32', 'darwin', 'linux', 'wsl']);
  // Both package-manager actions pass the remote-registry install grammar.
  assert.ok(validateInstallAction(agy.defaultInstall));
  assert.ok(validateInstallAction(agy.installMac));

  assert.equal(resolveInstallAction(agy, { platform: 'win32' }).cmd, 'winget');
  assert.deepEqual(resolveInstallAction(agy, { platform: 'darwin' }), agy.installMac);
  assert.deepEqual(resolveInstallAction(agy, { platform: 'linux' }), {
    label: agy.wslInstall,
    cmd: 'bash',
    args: ['-lc', agy.wslInstall],
  });
});

test('#639 agy: Discover offers the cask on macOS, WinGet on Windows, and install.sh on Linux/WSL', () => {
  const state = { harnesses: HARNESS_CATALOG.map((h) => ({ ...h, installed: false })), apps: [], utilities: [], mcps: [], skills: [] };
  const agyFor = (env) => buildDiscoverCatalog(state, { registry, ...env }).find((it) => it.id === 'agy');
  assert.deepEqual(agyFor({ platform: 'darwin', isWsl: false }).defaultInstall.args, ['install', '--cask', 'antigravity-cli']);
  assert.equal(agyFor({ platform: 'win32', isWsl: false }).defaultInstall.cmd, 'winget');
  assert.equal(agyFor({ platform: 'linux', isWsl: false }).via, 'script');
  assert.equal(agyFor({ platform: 'linux', isWsl: true }).via, 'script');
});

test('#639 validateLinuxPackages accepts known managers and rejects unsafe names', () => {
  assert.deepEqual(validateLinuxPackages({ apt: 'gh', yum: 'gh', zypper: 'gh', apk: ['nodejs', 'npm'] }), {
    apt: ['gh'],
    yum: ['gh'],
    zypper: ['gh'],
    apk: ['nodejs', 'npm'],
  });
  assert.equal(validateLinuxPackages(undefined), null);
  assert.equal(validateLinuxPackages({}), null);
  assert.equal(validateLinuxPackages({ emerge: 'gh' }), null, 'unknown manager');
  assert.equal(validateLinuxPackages({ apt: '-o=Dpkg::Pre-Invoke=x' }), null, 'leading dash');
  assert.equal(validateLinuxPackages({ apt: '../evil' }), null, 'path traversal');
  assert.equal(validateLinuxPackages({ apt: 'GH' }), null, 'uppercase');
  assert.equal(validateLinuxPackages({ apt: 'gh; rm -rf /' }), null, 'shell metacharacters');
  assert.equal(validateLinuxPackages({ apt: ['a', 'b', 'c', 'd'] }), null, 'more than 3 packages');
  assert.equal(validateLinuxPackages({ apt: [] }), null);
});

test('#639 bundled catalog: core utilities carry valid native package maps', () => {
  for (const id of ['util-gh', 'util-go', 'util-git', 'util-jq', 'util-ripgrep', 'util-fd', 'util-gitleaks', 'util-node']) {
    assert.ok(util(id)?.linuxPackages, `${id} has linuxPackages`);
  }
  assert.deepEqual(util('util-gh').linuxPackages.pacman, ['github-cli']);
  assert.deepEqual(util('util-go').linuxPackages.apt, ['golang-go']);
  // Debian ships fd as `fdfind`, so apt must not claim to provide the `fd` command.
  assert.equal(util('util-fd').linuxPackages.apt, undefined);
  // Distro `cargo` packages do not provide `rustup`, which util-rustup also stands in for as a prerequisite.
  assert.equal(util('util-rustup').linuxPackages, undefined);
});

test('#639 Linux without Linuxbrew: util-gh installs through apt instead of go install', () => {
  const act = resolveRegistryInstallAction(util('util-gh'), 'utility', {
    platform: 'linux',
    hasBrew: false,
    nativePackageManager: APT_USER,
  });
  assert.equal(act.cmd, '/usr/bin/sudo');
  // sudo sees /usr/bin/apt-get install first, so `NOPASSWD: /usr/bin/apt-get install *` sudoers rules still match.
  assert.deepEqual(act.args, ['-n', '/usr/bin/apt-get', 'install', '-y', ...APT_OPTS, 'gh']);
  assert.equal(act.label, `sudo -n apt-get install -y ${APT_OPTS.join(' ')} gh`);
  assert.equal(act.nativePackageManager, 'apt');
  assert.equal(act.manualHint, 'sudo apt-get install -y gh');

  const rootAct = resolveRegistryInstallAction(util('util-gh'), 'utility', {
    platform: 'linux',
    hasBrew: false,
    nativePackageManager: APT_ROOT,
  });
  assert.equal(rootAct.cmd, '/usr/bin/apt-get');
  assert.deepEqual(rootAct.args, ['install', '-y', ...APT_OPTS, 'gh']);
  assert.equal(rootAct.manualHint, 'apt-get install -y gh');

  const pacmanAct = resolveRegistryInstallAction(util('util-gh'), 'utility', {
    platform: 'linux',
    hasBrew: false,
    nativePackageManager: PACMAN_USER,
  });
  assert.deepEqual(pacmanAct.args, ['-n', '/usr/bin/pacman', '-S', '--needed', '--noconfirm', 'github-cli']);
});

test('#639 resolution order: Linuxbrew first, native next, source builds last', () => {
  const withBrew = resolveRegistryInstallAction(util('util-gh'), 'utility', {
    platform: 'linux',
    hasBrew: true,
    nativePackageManager: APT_USER,
  });
  assert.equal(withBrew.cmd, 'brew');

  const noNative = resolveRegistryInstallAction(util('util-gh'), 'utility', {
    platform: 'linux',
    hasBrew: false,
    nativePackageManager: null,
  });
  assert.equal(noNative.cmd, 'go', 'no native manager keeps the go install fallback');

  // ripgrep has no installLinux: apt comes ahead of `cargo install ripgrep`.
  const rg = resolveRegistryInstallAction(util('util-ripgrep'), 'utility', {
    platform: 'linux',
    hasBrew: false,
    nativePackageManager: APT_USER,
  });
  assert.deepEqual(rg.args.slice(-1), ['ripgrep']);

  // fd has no apt package: fall back to cargo.
  const fd = resolveRegistryInstallAction(util('util-fd'), 'utility', {
    platform: 'linux',
    hasBrew: false,
    nativePackageManager: APT_USER,
  });
  assert.equal(fd.cmd, 'cargo');

  // node installs nodejs and npm together.
  const node = resolveRegistryInstallAction(util('util-node'), 'utility', {
    platform: 'linux',
    hasBrew: false,
    nativePackageManager: APT_USER,
  });
  assert.deepEqual(node.args.slice(-2), ['nodejs', 'npm']);

  // macOS and Windows never use the Linux map.
  assert.equal(
    resolveRegistryInstallAction(util('util-jq'), 'utility', { platform: 'darwin', hasBrew: false, nativePackageManager: APT_USER }).cmd,
    null
  );
  assert.equal(
    resolveRegistryInstallAction(util('util-jq'), 'utility', { platform: 'win32', nativePackageManager: APT_USER }).cmd,
    'winget'
  );
});

test('#639 a simulated platform never probes the host package manager', () => {
  const throwingFs = {
    statSync() {
      throw new Error('host fs must not be probed');
    },
  };
  const act = resolveRegistryInstallAction(util('util-jq'), 'utility', { platform: 'linux', hasBrew: false, fs: throwingFs });
  assert.equal(act.cmd, null);
});

test('#639 resolveNativeLinuxPackageManager probes fixed system paths only', () => {
  const env = { PATH: '/tmp/evil-bin' };
  assert.deepEqual(
    resolveNativeLinuxPackageManager({ platform: 'linux', env, isRoot: false, fs: fakeFs(['/usr/bin/apt-get', '/usr/bin/sudo']) }),
    APT_USER
  );
  assert.deepEqual(
    resolveNativeLinuxPackageManager({ platform: 'linux', env, isRoot: true, fs: fakeFs(['/usr/bin/apt-get']) }),
    APT_ROOT
  );
  assert.equal(
    resolveNativeLinuxPackageManager({ platform: 'linux', env, isRoot: false, fs: fakeFs(['/sbin/apk']) }),
    null,
    'non-root without sudo cannot install'
  );
  assert.equal(
    resolveNativeLinuxPackageManager({ platform: 'linux', env, isRoot: true, fs: fakeFs(['/sbin/apk']) }).manager,
    'apk'
  );
  assert.equal(
    resolveNativeLinuxPackageManager({ platform: 'linux', env, isRoot: true, fs: fakeFs(['/tmp/evil-bin/apt-get']) }),
    null,
    'PATH is never consulted'
  );
  assert.equal(
    resolveNativeLinuxPackageManager({
      platform: 'linux',
      env: { HM_SANDBOX_ROOT: '/tmp/sbx' },
      isRoot: true,
      fs: fakeFs(['/usr/bin/apt-get']),
    }),
    null,
    'sandbox sessions never reach the host package manager'
  );
  assert.equal(resolveNativeLinuxPackageManager({ platform: 'darwin', isRoot: true, fs: fakeFs(['/usr/bin/apt-get']) }), null);
  assert.equal(buildNativeLinuxPackageInstallAction({ manager: 'emerge', path: '/usr/bin/emerge', isRoot: true }, ['gh']), null);
  assert.equal(buildNativeLinuxPackageInstallAction({ manager: 'yum', path: '/usr/bin/yum', isRoot: true }, ['gh']).nativePackageManager, 'yum');
  assert.equal(buildNativeLinuxPackageInstallAction({ manager: 'zypper', path: '/usr/bin/zypper', isRoot: true }, ['gh']).nativePackageManager, 'zypper');
});

test('#639 prerequisite chain: missing go on Linux without brew resolves to apt golang-go', () => {
  const prereq = detectMissingInstallPrerequisite(
    { label: 'go install github.com/cli/cli/v2/cmd/gh@latest', cmd: 'go', args: ['install', 'github.com/cli/cli/v2/cmd/gh@latest'] },
    {
      registry,
      platform: 'linux',
      hasBrew: false,
      nativePackageManager: APT_USER,
      isCommandAvailable: () => false,
      targetId: 'util-lazygit',
    }
  );
  assert.equal(prereq.catalogId, 'util-go');
  assert.equal(prereq.canAutoInstall, true);
  assert.deepEqual(prereq.installAction.args, ['-n', '/usr/bin/apt-get', 'install', '-y', ...APT_OPTS, 'golang-go']);

  // A native action has no catalog prerequisite of its own (sudo/apt-get are system tools).
  assert.equal(detectMissingInstallPrerequisite(prereq.installAction, { registry, isCommandAvailable: () => false }), null);
});

test('#639 nativeInstallFailureHint points at the interactive sudo command', () => {
  const act = buildNativeLinuxPackageInstallAction(APT_USER, ['gh']);
  assert.match(nativeInstallFailureHint(act), /`sudo apt-get install -y gh`.*sudo apt-get update/);
  assert.match(nativeInstallFailureHint(buildNativeLinuxPackageInstallAction(PACMAN_USER, ['gh'])), /`sudo pacman -Syu` \(this upgrades the whole system\)/);
  const dnfAct = buildNativeLinuxPackageInstallAction({ ...APT_USER, manager: 'dnf', path: '/usr/bin/dnf' }, ['gh']);
  assert.doesNotMatch(nativeInstallFailureHint(dnfAct), /first\./);
  assert.equal(nativeInstallFailureHint({ cmd: 'go', args: [] }), null);
});

test('#639 getLspExtraBinDirs honors GOBIN, CARGO_HOME, and UV_TOOL_BIN_DIR like utilities.js', () => {
  const home = path.resolve(os.tmpdir(), 'hm-639-home');
  const abs = (...p) => path.resolve(os.tmpdir(), 'hm-639', ...p);
  const dirs = getLspExtraBinDirs(home, {
    GOBIN: abs('gobin'),
    GOPATH: abs('gopath'),
    CARGO_HOME: abs('cargo'),
    UV_TOOL_BIN_DIR: abs('uvbin'),
  });
  assert.deepEqual(dirs.slice(0, 3), [abs('gobin'), path.join(abs('cargo'), 'bin'), abs('uvbin')]);
  assert.ok(dirs.includes(path.join(home, '.cargo', 'bin')), 'defaults stay searched');

  // Fallbacks: first GOPATH entry, CARGO_INSTALL_ROOT over CARGO_HOME, XDG_BIN_HOME.
  const fb = getLspExtraBinDirs(home, {
    GOPATH: [abs('gp1'), abs('gp2')].join(path.delimiter),
    CARGO_INSTALL_ROOT: abs('cargo-root'),
    CARGO_HOME: abs('cargo'),
    XDG_BIN_HOME: abs('xdg'),
  });
  assert.deepEqual(fb.slice(0, 3), [path.join(abs('gp1'), 'bin'), path.join(abs('cargo-root'), 'bin'), abs('xdg')]);

  // Relative overrides are ignored; duplicates of the defaults are collapsed.
  const rel = getLspExtraBinDirs(home, { GOBIN: 'bin', CARGO_HOME: path.join(home, '.cargo') });
  assert.ok(!rel.includes('bin'));
  const keys = rel.map((d) => normalizeFsPath(path.resolve(d)));
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(getLspExtraBinDirs(home, {}), getLspExtraBinDirs(home, null));
});

test('#639 scanLsps finds a language server installed into a custom GOBIN', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-639-lsp-'));
  try {
    const homeDir = path.join(root, 'home');
    const goBin = path.join(root, 'custom-gobin');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(goBin, { recursive: true });
    const exe = path.join(goBin, IS_WIN ? 'gopls.cmd' : 'gopls');
    fs.writeFileSync(exe, IS_WIN ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 });
    const opts = {
      registry: { lsps: [{ id: 'lsp-gopls', name: 'gopls', checkCmd: 'gopls', language: 'Go' }] },
      pathEnv: '',
      homeDir,
      cwd: homeDir,
      opencodeConfigPath: path.join(homeDir, 'missing.json'),
      probeVersions: false,
      useVersionCache: false,
    };
    assert.equal(scanLsps({ ...opts, env: {} }).length, 0);
    const found = scanLsps({ ...opts, env: { GOBIN: goBin } });
    assert.equal(found.length, 1);
    assert.equal(normalizeFsPath(path.dirname(found[0].path)), normalizeFsPath(goBin));
  } finally {
    rmTemp(root);
  }
});
