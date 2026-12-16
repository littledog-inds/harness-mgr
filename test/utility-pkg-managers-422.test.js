import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { resolveWindowsNpmNodeShim } from '../src/updater.js';
import { rmTemp } from './helpers/rm-temp.js';
import { fileURLToPath } from 'node:url';
import {
  OS_MANAGED_UTILITY_SOURCES,
  buildUtilityUpdateAction,
  buildUtilityUpdateGuidance,
  buildUtilityUpdateWithheldReason,
  classifyUtilitySource,
  createOsPackageOwnerResolver,
  describeUtilityPackageOwner,
  isOsManagedUtilitySource,
} from '../src/utilities.js';
import { createActionMenuController } from '../src/tui/action-menu.js';
import { createInitialTuiState } from '../src/tui.js';
import { formatLatestDisplay, getScopedUpdateTargets, resolveStatusBadgeKey } from '../src/tui/lists.js';
import { statusBadge, stripAnsi } from '../src/ansi.js';
import { checkSeededDownlevelActionability } from '../scripts/lib/fuzz-monkey-oracle.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENOENT = { error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) };
const identity = (p) => p;

/**
 * Fake distro: `tools` maps an absolute query-tool path to `(args) => spawnSync-shaped result`;
 * any other tool path is ENOENT. `present` lists frontend binaries that "exist".
 */
function makeDistro({ tools = {}, present = [], links = {}, platform = 'linux', realpathSync = identity, ...rest } = {}) {
  const calls = [];
  const resolver = createOsPackageOwnerResolver({
    ...rest,
    platform,
    realpathSync,
    existsSync: (p) => present.includes(p),
    readlinkSync: (p) => {
      if (Object.hasOwn(links, p)) return links[p];
      throw new Error('EINVAL');
    },
    runner: (cmd, args) => {
      calls.push({ cmd, args });
      return Object.hasOwn(tools, cmd) ? tools[cmd](args) : ENOENT;
    },
  });
  return { resolver, calls };
}

const ok = (stdout) => ({ status: 0, stdout });
const fail = () => ({ status: 1, stdout: '' });
const classify = (p, resolver, platform = 'linux') =>
  classifyUtilitySource(p, path.posix.dirname(p), true, null, { platform, realpathSync: identity, osPkgResolver: resolver });

test('#422 dpkg -S: /usr/bin/rg is owned by apt package ripgrep, never generic PATH', () => {
  const { resolver, calls } = makeDistro({
    tools: { '/usr/bin/dpkg': (args) => (args[1] === '/usr/bin/rg' ? ok('ripgrep: /usr/bin/rg\n') : fail()) },
  });
  assert.deepEqual(resolver.resolve('/usr/bin/rg'), { manager: 'apt', packageName: 'ripgrep' });
  assert.equal(classify('/usr/bin/rg', resolver), 'apt');
  // Probe is an absolute tool path plus an argv array (shell: false shape): the path is one argument.
  assert.deepEqual(calls[0], { cmd: '/usr/bin/dpkg', args: ['-S', '/usr/bin/rg'] });
  assert.equal(
    buildUtilityUpdateGuidance('apt', 'ripgrep'),
    'sudo apt update && sudo apt install --only-upgrade ripgrep'
  );
});

test('#422 dpkg -S: arch-qualified, multi-owner, and diversion output parse to the package name', () => {
  const outputs = {
    '/usr/bin/jq': 'jq:amd64: /usr/bin/jq\n',
    '/usr/bin/fzf': 'fzf, fzf-extras: /usr/bin/fzf\n',
    '/usr/bin/yq': 'diversion by other-pkg from: /usr/bin/yq\ndiversion by other-pkg to: /usr/bin/yq.real\nyq: /usr/bin/yq\n',
  };
  const { resolver } = makeDistro({
    tools: { '/usr/bin/dpkg': (args) => (outputs[args[1]] ? ok(outputs[args[1]]) : fail()) },
  });
  assert.equal(resolver.resolve('/usr/bin/jq').packageName, 'jq');
  assert.equal(resolver.resolve('/usr/bin/fzf').packageName, 'fzf');
  assert.equal(resolver.resolve('/usr/bin/yq').packageName, 'yq');
});

test('#422 merged-/usr: /bin/rg falls back to the /usr/bin/rg record', () => {
  const { resolver } = makeDistro({
    tools: { '/usr/bin/dpkg': (args) => (args[1] === '/usr/bin/rg' ? ok('ripgrep: /usr/bin/rg\n') : fail()) },
  });
  assert.deepEqual(resolver.resolve('/bin/rg'), { manager: 'apt', packageName: 'ripgrep' });
});

test('#422 probes are cached per path and a missing query tool is spawned only once', () => {
  const { resolver, calls } = makeDistro({
    tools: { '/usr/bin/pacman': (args) => ok(`${path.posix.basename(args[1])}\n`) },
  });
  resolver.resolve('/usr/bin/jq');
  resolver.resolve('/usr/bin/jq');
  resolver.resolve('/usr/bin/fzf');
  const count = (cmd) => calls.filter((c) => c.cmd === cmd).length;
  assert.equal(count('/usr/bin/dpkg'), 1, 'absent dpkg is tried once, then remembered as missing');
  assert.equal(count('/usr/bin/rpm'), 1);
  assert.equal(count('/usr/bin/pacman'), 2, 'one query per distinct path');
});

for (const { name, present, manager, command } of [
  { name: 'dnf', present: ['/usr/bin/dnf', '/usr/bin/yum'], manager: 'dnf', command: 'sudo dnf upgrade ripgrep' },
  { name: 'dnf5', present: ['/usr/bin/dnf5'], manager: 'dnf', command: 'sudo dnf upgrade ripgrep' },
  { name: 'yum', present: ['/usr/bin/yum'], manager: 'yum', command: 'sudo yum update ripgrep' },
  { name: 'zypper', present: ['/usr/bin/zypper'], manager: 'zypper', command: 'sudo zypper update ripgrep' },
  { name: 'bare rpm', present: [], manager: 'rpm', command: null },
]) {
  test(`#422 rpm -qf: frontend ${name} -> source ${manager}`, () => {
    const { resolver, calls } = makeDistro({
      present,
      tools: { '/usr/bin/rpm': () => ok('ripgrep\n') },
    });
    assert.deepEqual(resolver.resolve('/usr/bin/rg'), { manager, packageName: 'ripgrep' });
    assert.equal(classify('/usr/bin/rg', resolver), manager);
    const rpmCall = calls.find((c) => c.cmd === '/usr/bin/rpm');
    assert.deepEqual(rpmCall.args, ['-qf', '--qf', '%{NAME}\n', '/usr/bin/rg']);
    assert.equal(buildUtilityUpdateGuidance(manager, 'ripgrep'), command);
  });
}

test('#422 pacman -Qoq -> pacman', () => {
  const { resolver, calls } = makeDistro({ tools: { '/usr/bin/pacman': () => ok('ripgrep\n') } });
  assert.deepEqual(resolver.resolve('/usr/bin/rg'), { manager: 'pacman', packageName: 'ripgrep' });
  assert.deepEqual(calls.find((c) => c.cmd === '/usr/bin/pacman').args, ['-Qoq', '/usr/bin/rg']);
  assert.equal(buildUtilityUpdateGuidance('pacman', 'ripgrep'), 'sudo pacman -Syu ripgrep');
});

test('#422 apk info --who-owns -> apk (version and release stripped)', () => {
  const { resolver, calls } = makeDistro({
    tools: { '/sbin/apk': () => ok('/usr/bin/rg is owned by ripgrep-14.1.1-r0\n') },
  });
  assert.deepEqual(resolver.resolve('/usr/bin/rg'), { manager: 'apk', packageName: 'ripgrep' });
  assert.deepEqual(calls.find((c) => c.cmd === '/sbin/apk').args, ['info', '--who-owns', '/usr/bin/rg']);
  assert.equal(buildUtilityUpdateGuidance('apk', 'ripgrep'), 'sudo apk upgrade ripgrep');
});

test('#422 unowned /usr/bin binary and probe-less scans fall back to system, not PATH', () => {
  const unowned = makeDistro({ tools: { '/usr/bin/dpkg': fail } });
  assert.deepEqual(unowned.resolver.resolve('/usr/bin/rg'), { manager: 'system', packageName: null });
  assert.equal(classify('/usr/bin/rg', unowned.resolver), 'system');
  for (const p of ['/usr/bin/rg', '/bin/rg', '/usr/sbin/rg', '/sbin/rg']) {
    assert.equal(classifyUtilitySource(p, path.posix.dirname(p), true, null, { platform: 'linux', realpathSync: identity }), 'system');
  }
  // macOS /usr/bin belongs to the OS: no Linux query tool is spawned there.
  const mac = makeDistro({ platform: 'darwin', tools: { '/usr/bin/dpkg': () => ok('ripgrep: /usr/bin/rg\n') } });
  assert.equal(mac.resolver.resolve('/usr/bin/rg').manager, 'system');
  assert.equal(mac.calls.length, 0);
  // Manual installs stay generic.
  assert.equal(classify('/usr/local/bin/rg', unowned.resolver), 'PATH');
  assert.equal(buildUtilityUpdateGuidance('system', null), null);
});

test('#422 a package name that is not a safe token never reaches a copyable command', () => {
  const { resolver } = makeDistro({ tools: { '/usr/bin/pacman': () => ok('rg; rm -rf ~\n') } });
  assert.deepEqual(resolver.resolve('/usr/bin/rg'), { manager: 'system', packageName: null });
  assert.equal(buildUtilityUpdateGuidance('apt', 'rg; rm -rf ~'), null);
  assert.equal(buildUtilityUpdateGuidance('apt', '-o=Dpkg::x'), null);
  assert.equal(buildUtilityUpdateGuidance('apt', '$(id)'), null);
});

test('#422 snap, nix, and MacPorts are classified by prefix', () => {
  const { resolver, calls } = makeDistro({
    platform: 'darwin',
    tools: { '/opt/local/bin/port': () => ok('/opt/local/bin/rg is provided by: ripgrep\n') },
    links: { '/snap/bin/yq': '/usr/bin/snap', '/snap/bin/lxd.lxc': '/usr/bin/snap', '/snap/bin/rg': 'ripgrep.rg' },
  });
  assert.equal(classify('/snap/bin/yq', resolver), 'snap');
  assert.deepEqual(resolver.resolve('/snap/bin/yq'), { manager: 'snap', packageName: 'yq' });
  assert.deepEqual(resolver.resolve('/snap/bin/lxd.lxc'), { manager: 'snap', packageName: 'lxd' });
  // A snap alias names the app, not the snap: the link target carries the snap name.
  assert.deepEqual(resolver.resolve('/snap/bin/rg'), { manager: 'snap', packageName: 'ripgrep' });
  // Not a readable link: no guessed package, so no command.
  assert.deepEqual(resolver.resolve('/snap/bin/fzf'), { manager: 'snap', packageName: null });
  assert.equal(buildUtilityUpdateGuidance('snap', 'yq'), 'sudo snap refresh yq');

  const nixPath = '/nix/store/0123456789abcdfghijklmnpqrsvwxyz-ripgrep-14.1.1/bin/rg';
  assert.equal(classify(nixPath, resolver), 'nix');
  assert.deepEqual(resolver.resolve(nixPath), { manager: 'nix', packageName: 'ripgrep' });
  // A user profile may be nix-env, `nix profile`, or home-manager: no single command is correct.
  assert.equal(buildUtilityUpdateGuidance('nix', 'ripgrep'), null);
  assert.equal(
    describeUtilityPackageOwner({}, 'nix', '/run/current-system/sw/bin/rg', { osPkgResolver: resolver, platform: 'linux' }).updateGuidance,
    'sudo nixos-rebuild switch --upgrade'
  );
  // nix-darwin also has /run/current-system, and nixos-rebuild is wrong there.
  assert.equal(
    describeUtilityPackageOwner({}, 'nix', '/run/current-system/sw/bin/rg', { osPkgResolver: resolver, platform: 'darwin' }).updateGuidance,
    null
  );
  // ~/.nix-profile/bin/rg resolves into the store.
  assert.equal(
    classifyUtilitySource('/home/dev/.nix-profile/bin/rg', '/home/dev/.nix-profile/bin', true, null, {
      platform: 'linux',
      realpathSync: () => nixPath,
    }),
    'nix'
  );

  assert.equal(classify('/opt/local/bin/rg', resolver, 'darwin'), 'port');
  assert.deepEqual(resolver.resolve('/opt/local/bin/rg'), { manager: 'port', packageName: 'ripgrep' });
  assert.deepEqual(calls.at(-1), { cmd: '/opt/local/bin/port', args: ['provides', '/opt/local/bin/rg'] });
  assert.equal(buildUtilityUpdateGuidance('port', 'ripgrep'), 'sudo port selfupdate && sudo port upgrade ripgrep');
});

test('#422 OS-managed sources never get an automatic updateAction; guidance carries the command', () => {
  const rg = { id: 'util-ripgrep', checkCmd: 'rg', install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' } };
  for (const source of OS_MANAGED_UTILITY_SOURCES) {
    assert.equal(isOsManagedUtilitySource(source), true);
    assert.equal(buildUtilityUpdateAction(rg, source, { platform: 'linux', activePath: '/usr/bin/rg' }), null, source);
  }
  for (const source of ['PATH', 'brew', 'npm', 'cargo', 'winget', 'scoop', 'choco', null]) {
    assert.equal(isOsManagedUtilitySource(source), false);
  }
  const { resolver } = makeDistro({ tools: { '/usr/bin/dpkg': () => ok('ripgrep: /usr/bin/rg\n') } });
  const owner = describeUtilityPackageOwner(rg, 'apt', '/usr/bin/rg', { osPkgResolver: resolver });
  assert.deepEqual(owner, {
    osPackageManager: 'apt',
    osPackageName: 'ripgrep',
    updateGuidance: 'sudo apt update && sudo apt install --only-upgrade ripgrep',
  });
  const reason = buildUtilityUpdateWithheldReason({ source: 'apt', activePath: '/usr/bin/rg', platform: 'linux', ...owner });
  assert.match(reason, /Managed by apt \(package ripgrep\)/);
  assert.ok(reason.includes(owner.updateGuidance));
});

test('#422 brew: `brew upgrade <formula>` is wired from the Cellar keg; casks are not', () => {
  const rg = { id: 'util-ripgrep', checkCmd: 'rg' };
  const keg = '/opt/homebrew/Cellar/ripgrep/14.1.1/bin/rg';
  assert.equal(classifyUtilitySource('/opt/homebrew/bin/rg', '/opt/homebrew/bin', true, null, { platform: 'darwin', realpathSync: () => keg }), 'brew');
  assert.deepEqual(
    buildUtilityUpdateAction(rg, 'brew', { platform: 'darwin', activePath: '/opt/homebrew/bin/rg', realpathSync: () => keg }),
    { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'ripgrep'], label: 'brew upgrade ripgrep' }
  );
  // Intel keg on a machine that also has ARM Homebrew: the brew that owns the keg runs.
  assert.equal(
    buildUtilityUpdateAction(rg, 'brew', {
      platform: 'darwin',
      activePath: '/usr/local/bin/rg',
      realpathSync: () => '/usr/local/Cellar/ripgrep/14.1.1/bin/rg',
    }).cmd,
    '/usr/local/bin/brew'
  );
  // A nested Cellar further down the path does not change the owning keg.
  assert.equal(
    buildUtilityUpdateAction(rg, 'brew', {
      platform: 'darwin',
      activePath: '/opt/homebrew/bin/tool',
      realpathSync: () => '/opt/homebrew/Cellar/foo/1.0/libexec/Cellar/bar/2.0/bin/tool',
    }).label,
    'brew upgrade foo'
  );
  // Custom prefix: guidance only.
  const customKeg = '/srv/brew/Cellar/ripgrep/14.1.1/bin/rg';
  assert.equal(buildUtilityUpdateAction(rg, 'brew', { platform: 'linux', activePath: customKeg, realpathSync: identity }), null);
  assert.equal(describeUtilityPackageOwner(rg, 'brew', customKeg, { realpathSync: identity }).updateGuidance, 'brew upgrade ripgrep');
  // Versioned formula keeps its @ suffix.
  assert.equal(
    buildUtilityUpdateAction(rg, 'brew', {
      platform: 'linux',
      activePath: '/home/linuxbrew/.linuxbrew/bin/node',
      realpathSync: () => '/home/linuxbrew/.linuxbrew/Cellar/node@22/22.1.0/bin/node',
    }).label,
    'brew upgrade node@22'
  );
  assert.equal(
    buildUtilityUpdateAction(rg, 'brew', {
      platform: 'darwin',
      activePath: '/opt/homebrew/bin/rg',
      realpathSync: () => '/opt/homebrew/Caskroom/ripgrep/14.1.1/rg',
    }),
    null
  );
  // No keg evidence (e.g. a pip script in the brew prefix): withheld, even with a catalog brew formula.
  assert.equal(
    buildUtilityUpdateAction(
      { ...rg, installMac: { cmd: 'brew', args: ['install', 'ripgrep'], label: 'brew install ripgrep' } },
      'brew',
      { platform: 'darwin', activePath: '/opt/homebrew/bin/rg', realpathSync: identity }
    ),
    null
  );
  assert.equal(buildUtilityUpdateAction(rg, 'brew', { platform: 'win32', activePath: keg }), null);
});

test('#422 scoop: user-scope shim -> `scoop update <app>`; global scope is guidance only', () => {
  const rg = { id: 'util-ripgrep', checkCmd: 'rg' };
  const shim = 'C:\\Users\\Dev\\scoop\\shims\\rg.exe';
  const readFileSync = (p) => {
    assert.equal(p, 'C:\\Users\\Dev\\scoop\\shims\\rg.shim');
    return 'path = "C:\\Users\\Dev\\scoop\\apps\\ripgrep\\current\\rg.exe"\n';
  };
  assert.equal(classifyUtilitySource(shim, 'C:\\Users\\Dev\\scoop\\shims', true, null, { platform: 'win32' }), 'scoop');
  assert.deepEqual(buildUtilityUpdateAction(rg, 'scoop', { platform: 'win32', activePath: shim, readFileSync }), {
    cmd: 'scoop',
    args: ['update', 'ripgrep'],
    label: 'scoop update ripgrep',
  });
  const globalShim = 'C:\\ProgramData\\scoop\\shims\\rg.exe';
  const globalRead = () => 'path = "C:\\ProgramData\\scoop\\apps\\ripgrep\\current\\rg.exe"\n';
  assert.equal(buildUtilityUpdateAction(rg, 'scoop', { platform: 'win32', activePath: globalShim, readFileSync: globalRead }), null);
  assert.equal(
    describeUtilityPackageOwner(rg, 'scoop', globalShim, { readFileSync: globalRead }).updateGuidance,
    'scoop update ripgrep --global'
  );
  // Unreadable shim file: no guess.
  const unreadable = () => {
    throw new Error('ENOENT');
  };
  assert.equal(buildUtilityUpdateAction(rg, 'scoop', { platform: 'win32', activePath: shim, readFileSync: unreadable }), null);
});

test('#422 winget stays wired; choco is detected and guidance-only', () => {
  const rg = {
    id: 'util-ripgrep',
    checkCmd: 'rg',
    installWin: {
      cmd: 'winget',
      args: ['install', '--id', 'BurntSushi.ripgrep.MSVC', '-e'],
      label: 'winget install BurntSushi.ripgrep.MSVC',
    },
  };
  const wingetPath = 'C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\rg.exe';
  assert.equal(classifyUtilitySource(wingetPath, path.win32.dirname(wingetPath), true, null, { platform: 'win32' }), 'winget');
  assert.equal(buildUtilityUpdateAction(rg, 'winget', { platform: 'win32', activePath: wingetPath }).cmd, 'winget');

  const chocoPath = 'C:\\ProgramData\\chocolatey\\bin\\rg.exe';
  assert.equal(classifyUtilitySource(chocoPath, path.win32.dirname(chocoPath), true, null, { platform: 'win32' }), 'choco');
  assert.equal(buildUtilityUpdateAction(rg, 'choco', { platform: 'win32', activePath: chocoPath }), null);
  // The shim does not record its package (rg ships in `ripgrep`): no command is guessed from the name.
  assert.deepEqual(describeUtilityPackageOwner(rg, 'choco', chocoPath), {
    osPackageManager: 'choco',
    osPackageName: null,
    updateGuidance: null,
  });
  assert.match(buildUtilityUpdateWithheldReason({ source: 'choco', activePath: chocoPath, platform: 'win32' }), /Chocolatey.*choco upgrade/);
  assert.equal(
    describeUtilityPackageOwner({ ...rg, chocoPkg: 'ripgrep' }, 'choco', chocoPath).updateGuidance,
    'choco upgrade ripgrep -y'
  );
});

function openUtilityMenu(util, { installerAvailable }) {
  const state = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [],
    utilities: [util],
  });
  const copied = [];
  const notices = [];
  const installerChecks = [];
  const controller = createActionMenuController({
    state,
    services: {
      loadConfig: () => state.config,
      openExternalTarget: () => {},
      updateHostHarness: async () => ({ ok: true }),
      installDiscoverHarness: async () => ({ ok: true }),
      updateWslHarness: async () => ({ ok: true }),
      repairHostHarness: async () => ({ ok: true }),
      runNativeDoctor: async () => ({ ok: true }),
      removeInstallAction: async () => ({ ok: true }),
      cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
      launchDesktopApp: () => ({ ok: true }),
      resolveStandaloneInstallerCommand: (cmd) => {
        installerChecks.push(cmd);
        return installerAvailable ? { ok: true, path: `/home/dev/.cargo/bin/${cmd}` } : { ok: false, error: 'not found' };
      },
    },
    core: {
      setNotice: (level, msg) => notices.push({ level, msg }),
      copyTextToClipboard: (text, opts) => {
        copied.push(text);
        opts?.onResult?.(true);
      },
      persistConfig: () => ({ ok: true }),
      getActiveSelectionIdx: () => 0,
      render: () => {},
      refreshAll: async () => {},
      runInModal: async () => {},
    },
    actions: {},
  });
  controller.openActionMenu();
  assert.ok(state.actionMenu, 'Action menu should open');
  return { actions: state.actionMenu.actions, copied, notices, installerChecks };
}

const APT_RIPGREP = Object.freeze({
  id: 'util-ripgrep',
  name: 'ripgrep (rg)',
  vendor: 'BurntSushi',
  category: 'Code Search',
  installed: true,
  inPath: true,
  version: '14.1.0',
  latestVersion: '14.1.1',
  outdated: true,
  updateStatus: 'outdated',
  source: 'apt',
  osPackageManager: 'apt',
  osPackageName: 'ripgrep',
  updateGuidance: 'sudo apt update && sudo apt install --only-upgrade ripgrep',
  activePath: '/usr/bin/rg',
  activeDir: '/usr/bin',
  homepage: 'https://github.com/BurntSushi/ripgrep',
  install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
  updateAction: null,
});

test('#422 Actions modal: [1] is Copy update command; cargo install is omitted when cargo is not installed', () => {
  const { actions, copied, notices, installerChecks } = openUtilityMenu({ ...APT_RIPGREP }, { installerAvailable: false });
  const labels = actions.map((a) => a.label);
  assert.equal(labels[0], 'Copy update command', JSON.stringify(labels));
  assert.equal(actions[0].hint, 'sudo apt update && sudo apt install --only-upgrade ripgrep');
  assert.ok(!labels.includes('Install standalone copy'), JSON.stringify(labels));
  assert.ok(!labels.includes('Update utility'));
  assert.ok(!actions.some((a) => String(a.hint || '').includes('cargo install')));
  assert.deepEqual(installerChecks, ['cargo']);
  actions[0].run();
  assert.deepEqual(copied, ['sudo apt update && sudo apt install --only-upgrade ripgrep']);
  assert.equal(notices.at(-1).level, 'ok');
});

test('#458 Actions modal: with cargo installed, an OS-managed utility still gets no shadowed standalone copy', () => {
  const { actions } = openUtilityMenu({ ...APT_RIPGREP }, { installerAvailable: true });
  const labels = actions.map((a) => a.label);
  assert.equal(labels[0], 'Copy update command', JSON.stringify(labels));
  assert.ok(!labels.includes('Install standalone copy'), JSON.stringify(labels));
});

test('#422 Actions modal: every OS-managed source keeps guidance first and gates the standalone installer', () => {
  for (const source of OS_MANAGED_UTILITY_SOURCES) {
    const guidance = buildUtilityUpdateGuidance(source, 'ripgrep');
    const { actions } = openUtilityMenu(
      { ...APT_RIPGREP, source, osPackageManager: source, updateGuidance: guidance },
      { installerAvailable: false }
    );
    const labels = actions.map((a) => a.label);
    assert.ok(!labels.includes('Install standalone copy'), `${source}: ${JSON.stringify(labels)}`);
    if (guidance) {
      assert.equal(labels[0], 'Copy update command', `${source}: ${JSON.stringify(labels)}`);
      assert.equal(actions[0].hint, guidance);
    } else {
      assert.ok(!labels.includes('Copy update command'), `${source}: ${JSON.stringify(labels)}`);
    }
  }
});

test('#422 Installed status: outdated with updateAction === null shows manual, not update', () => {
  const manual = { ...APT_RIPGREP, itemKind: 'utility' };
  const auto = {
    ...APT_RIPGREP,
    itemKind: 'utility',
    source: 'cargo',
    updateGuidance: null,
    updateAction: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
  };
  assert.equal(resolveStatusBadgeKey(manual), 'outdated-manual');
  assert.equal(resolveStatusBadgeKey(auto), 'outdated');
  const manualBadge = stripAnsi(statusBadge(resolveStatusBadgeKey(manual)));
  assert.match(manualBadge, /manual/);
  assert.doesNotMatch(manualBadge, /update/);
  assert.match(stripAnsi(statusBadge(resolveStatusBadgeKey(auto))), /update/);
  // Harness rows are untouched.
  assert.equal(resolveStatusBadgeKey({ itemKind: 'cli', updateStatus: 'outdated', updateAction: null }), 'outdated');
  // `[U] update all (auto/total)`: only the runnable one is an update target.
  const targets = getScopedUpdateTargets({}, [manual, auto]);
  assert.deepEqual(targets.map((t) => t.source), ['cargo']);
});

test('#422 jq and other CLI utilities never show `via app` / auto', () => {
  const jq = {
    id: 'util-jq',
    name: 'jq',
    itemKind: 'utility',
    installedVersion: '1.7.1',
    latestVersion: null,
    updateStatus: 'managed',
    latestSource: { type: 'none' },
    source: 'apt',
    updateAction: null,
  };
  assert.equal(formatLatestDisplay(jq), '—');
  assert.equal(resolveStatusBadgeKey(jq), 'installed');
  const badge = stripAnsi(statusBadge(resolveStatusBadgeKey(jq)));
  assert.doesNotMatch(badge, /auto|app/);
  assert.equal(formatLatestDisplay({ ...jq, latestVersion: '1.8.1' }), '1.8.1');
  // Desktop apps keep `via app` and the auto badge.
  const app = { itemKind: 'app', updateStatus: 'managed', latestVersion: null };
  assert.equal(formatLatestDisplay(app), 'via app');
  assert.equal(resolveStatusBadgeKey(app), 'managed');
  assert.match(stripAnsi(statusBadge('managed')), /auto/);
});

test('#422 catalog: jq tracks upstream releases at jqlang/jq', () => {
  const registry = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog', 'registry.json'), 'utf8'));
  const jq = registry.utilities.find((u) => u.id === 'util-jq');
  assert.equal(jq.githubRepo, 'jqlang/jq');
});

test('#422 a timed-out probe stops querying that path, is not cached, and the scan budget caps total probe time', () => {
  let timedOut = true;
  const timeoutDistro = makeDistro({
    tools: {
      '/usr/bin/dpkg': () =>
        timedOut ? { error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null } : ok('ripgrep: /usr/bin/rg\n'),
    },
  });
  assert.deepEqual(timeoutDistro.resolver.resolve('/usr/bin/rg'), { manager: 'system', packageName: null });
  assert.equal(timeoutDistro.calls.length, 1, 'no further candidates or tools after a timeout');
  // The same scan asks twice (source, then guidance): the timed-out path is not queried again.
  timedOut = false;
  assert.deepEqual(timeoutDistro.resolver.resolve('/usr/bin/rg'), { manager: 'system', packageName: null });
  assert.equal(timeoutDistro.calls.length, 1);

  let clock = 0;
  const slow = makeDistro({
    budgetMs: 1000,
    now: () => clock,
    tools: {
      '/usr/bin/dpkg': (args) => {
        clock += 600;
        return ok(`${path.posix.basename(args[1])}: ${args[1]}\n`);
      },
    },
  });
  assert.equal(slow.resolver.resolve('/usr/bin/a').manager, 'apt');
  assert.equal(slow.resolver.resolve('/usr/bin/b').manager, 'apt');
  assert.equal(slow.resolver.resolve('/usr/bin/c').manager, 'system', 'budget spent: no more spawns');
  assert.equal(slow.calls.length, 2);
});

test('#756 Windows custom prefix owns only shims for the expected npm package', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-prefix-')));
  t.after(() => rmTemp(root));
  const prefix = path.join(root, 'custom-prefix');
  const pkg = '@scope/tool';
  const tool = path.join(prefix, 'node_modules', pkg, 'tool.js');
  fs.mkdirSync(path.dirname(tool), { recursive: true });
  fs.writeFileSync(tool, '');
  const shim = path.join(prefix, 'tool.CMD');
  fs.writeFileSync(shim, 'node "%~dp0\\node_modules\\@scope\\tool\\tool.js" %*\r\n');
  const classify = (file, env, npmPkg = pkg, platform = 'win32') =>
    classifyUtilitySource(file, path.dirname(file), true, null, { env, platform, npmPkg });

  // On POSIX map a simulated drive to the real fixtures for the prefix identity check.
  const onDrive = (dir) => process.platform === 'win32' ? dir : 'Z:' + dir;
  if (process.platform !== 'win32') {
    const stat = fs.statSync;
    t.mock.method(fs, 'statSync', (file, ...args) => stat(typeof file === 'string' && file.startsWith('Z:/') ? file.slice(2) : file, ...args));
  }
  const manifest = path.join(path.dirname(tool), 'package.json');
  const setBin = (bin) => fs.writeFileSync(manifest, JSON.stringify({ name: pkg, bin }));
  assert.equal(classify(shim, { npm_config_prefix: onDrive(prefix) }), 'PATH', 'missing manifest');
  setBin({ tool: 'tool.js' });
  for (const key of ['npm_config_prefix', 'NPM_CONFIG_PREFIX', 'Npm_Config_Prefix']) {
    assert.equal(classify(shim, { [key]: onDrive(prefix) + '/' }), 'npm', key);
  }
  const env = { npm_config_prefix: onDrive(prefix) };
  assert.equal(classify(shim, {}), 'PATH');
  fs.mkdirSync(prefix + '-other');
  assert.equal(classify(shim, { npm_config_prefix: onDrive(prefix + '-other') }), 'PATH');
  assert.equal(classify(shim, env, '@scope/other'), 'PATH');
  for (const platform of ['darwin', 'linux']) {
    assert.equal(classify(shim, env, pkg, platform), 'PATH', platform);
  }
  const nested = path.join(prefix, 'bin', 'tool.cmd');
  fs.mkdirSync(path.dirname(nested));
  fs.writeFileSync(nested, 'node "%~dp0\\..\\node_modules\\@scope\\tool\\tool.js" %*\r\n');
  assert.equal(classify(nested, env), 'PATH');
  const alias = path.join(root, 'prefix-link');
  fs.symlinkSync(prefix, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(classify(shim, { npm_config_prefix: onDrive(alias) }), 'npm');
  assert.equal(classify(shim, { npm_config_prefix: '\\tools' }), 'PATH');
  setBin({ tool: 'other.js' });
  assert.equal(classify(shim, env), 'PATH');
  setBin('tool.js');
  const otherCase = path.join(root, 'CUSTOM-PREFIX');
  if (fs.existsSync(otherCase)) {
    assert.equal(classify(shim, { npm_config_prefix: onDrive(otherCase) }), 'npm');
  } else {
    fs.mkdirSync(otherCase);
    assert.equal(classify(shim, { npm_config_prefix: onDrive(otherCase) }), 'PATH');
  }
  fs.writeFileSync(path.join(path.dirname(tool), 'lang-server'), '');
  fs.writeFileSync(shim, 'node "%~dp0\\node_modules\\@scope\\tool\\lang-server" %*\r\n');
  setBin('lang-server');
  assert.equal(classify(shim, env), 'npm');
  assert.equal(resolveWindowsNpmNodeShim(shim), null, 'execution still requires a JavaScript extension');
  const rel = '\\node_modules\\@scope\\tool\\lang-server';
  const classic = (fallback) => [
    '@IF EXIST "%~dp0\\node.exe" (', `"%~dp0\\node.exe" "%~dp0${rel}" %*`, ') ELSE (',
    `node "%~dp0${fallback}" %*`, ')',
  ].join('\r\n');
  fs.writeFileSync(shim, classic(rel));
  assert.equal(classify(shim, env), 'npm');
  fs.writeFileSync(shim, classic(rel.toUpperCase()));
  assert.equal(classify(shim, env), 'PATH');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'other.js'), '');
  fs.symlinkSync(outside, path.join(path.dirname(tool), 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(shim, 'node "%~dp0\\node_modules\\@scope\\tool\\linked\\other.js" %*\r\n');
  setBin('linked/other.js');
  assert.equal(classify(shim, env), 'PATH');
  fs.writeFileSync(shim, '@echo hand-written wrapper\r\n');
  assert.equal(classify(shim, env), 'PATH');
});

test('#1105 Windows custom npm prefix recognizes direct absolute node.exe shims as npm and surfaces actionable updateAction', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1105-')));
  t.after(() => rmTemp(root));
  const prefix = path.join(root, 'sändbox-沙箱', 'custom npm prefix');
  const pkg = 'ccstatusline';
  const script = path.join(prefix, 'node_modules', pkg, 'bin', 'ccstatusline.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '// cli\n');
  fs.writeFileSync(
    path.join(prefix, 'node_modules', pkg, 'package.json'),
    JSON.stringify({ name: pkg, version: '6.0.9', bin: { ccstatusline: 'bin/ccstatusline.js' } })
  );
  const shim = path.join(prefix, 'ccstatusline.cmd');
  const writeShim = (content) => fs.writeFileSync(shim, content);
  writeShim(
    `@ECHO off\r\nSETLOCAL\r\n"C:\\hostedtoolcache\\windows\\node\\26.15.0\\x64\\node.exe" "%~dp0\\node_modules\\ccstatusline\\bin\\ccstatusline.js" %*\r\n`
  );

  const onDrive = (dir) => (process.platform === 'win32' ? dir : `Z:${dir}`);
  if (process.platform !== 'win32') {
    const stat = fs.statSync;
    t.mock.method(fs, 'statSync', (file, ...args) =>
      stat(typeof file === 'string' && file.startsWith('Z:/') ? file.slice(2) : file, ...args)
    );
  }
  const env = { npm_config_prefix: onDrive(prefix) };
  const classify = (file, testEnv = env, npmPkg = pkg, platform = 'win32') =>
    classifyUtilitySource(file, path.dirname(file), true, null, { env: testEnv, platform, npmPkg });

  assert.equal(classify(shim), 'npm');
  assert.equal(classify(shim, {}), 'PATH');
  for (const platform of ['darwin', 'linux']) {
    assert.equal(classify(shim, env, pkg, platform), 'PATH', platform);
  }
  assert.equal(resolveWindowsNpmNodeShim(shim), null, 'execution path must remain unchanged');
  assert.equal(resolveWindowsNpmNodeShim(shim, fs, { forOwnership: true }), script);

  const utilCatalogEntry = {
    id: 'util-ccstatusline',
    name: 'ccstatusline',
    npmPkg: 'ccstatusline',
    install: { label: 'npm install -g ccstatusline', cmd: 'npm', args: ['install', '-g', 'ccstatusline'] },
  };
  const updateAction = buildUtilityUpdateAction(utilCatalogEntry, 'npm', { platform: 'win32', activePath: shim, env });
  assert.deepEqual(updateAction, {
    cmd: 'npm',
    args: ['install', '-g', 'ccstatusline@latest'],
    label: 'npm install -g ccstatusline@latest',
  });
  const violations = checkSeededDownlevelActionability({
    seeded: [{ id: 'util-ccstatusline', kind: 'utility', from: '6.0.9' }],
    statusJson: {
      harnesses: [],
      utilities: [
        {
          id: 'util-ccstatusline',
          installed: true,
          version: '6.0.9',
          latestVersion: '9.8.7',
          outdated: true,
          source: 'npm',
          updateAction,
          updateGuidance: null,
        },
      ],
    },
    target: '9.8.7',
    platform: 'win32',
    isCommandAvailable: (c) => c === 'npm',
  });
  assert.deepEqual(violations, []);

  // Scoped npm utility with forward-slash node.exe path
  const scopedPkg = '@tokenade/cli';
  const scopedScript = path.join(prefix, 'node_modules', '@tokenade', 'cli', 'bin', 'tokenade.js');
  fs.mkdirSync(path.dirname(scopedScript), { recursive: true });
  fs.writeFileSync(scopedScript, '// tokenade\n');
  fs.writeFileSync(
    path.join(prefix, 'node_modules', '@tokenade', 'cli', 'package.json'),
    JSON.stringify({ name: scopedPkg, version: '1.0.0', bin: { tokenade: 'bin/tokenade.js' } })
  );
  const scopedShim = path.join(prefix, 'tokenade.cmd');
  fs.writeFileSync(
    scopedShim,
    `"C:/Program Files/nodejs/node.exe" "%~dp0\\node_modules\\@tokenade\\cli\\bin\\tokenade.js" %*\r\n`
  );
  assert.equal(classify(scopedShim, env, scopedPkg), 'npm');

  // Negative security cases: all must be rejected for ownership & execution
  const rejectedShims = [
    ['non-node executable', '"C:\\Program Files\\nodejs\\evil.exe" "%~dp0\\node_modules\\ccstatusline\\bin\\ccstatusline.js" %*\r\n'],
    ['UNC path', '"\\\\server\\share\\node.exe" "%~dp0\\node_modules\\ccstatusline\\bin\\ccstatusline.js" %*\r\n'],
    ['parent traversal', '"C:\\nodejs\\..\\evil\\node.exe" "%~dp0\\node_modules\\ccstatusline\\bin\\ccstatusline.js" %*\r\n'],
    ['NTFS ADS colon', '"C:\\nodejs\\node.exe:stream" "%~dp0\\node_modules\\ccstatusline\\bin\\ccstatusline.js" %*\r\n'],
    ['extra SET line', '@ECHO off\r\nSET FOO=1\r\n"C:\\nodejs\\node.exe" "%~dp0\\node_modules\\ccstatusline\\bin\\ccstatusline.js" %*\r\n'],
    ['shell metachar &', '"C:\\nodejs&calc\\node.exe" "%~dp0\\node_modules\\ccstatusline\\bin\\ccstatusline.js" %*\r\n'],
    ['shell metachar |', '"C:\\nodejs|calc\\node.exe" "%~dp0\\node_modules\\ccstatusline\\bin\\ccstatusline.js" %*\r\n'],
    ['shell metachar %', '"C:\\nodejs%PATH%\\node.exe" "%~dp0\\node_modules\\ccstatusline\\bin\\ccstatusline.js" %*\r\n'],
    ['extra args before %*', '"C:\\nodejs\\node.exe" --eval "%~dp0\\node_modules\\ccstatusline\\bin\\ccstatusline.js" %*\r\n'],
  ];
  for (const [label, body] of rejectedShims) {
    writeShim(body);
    assert.equal(resolveWindowsNpmNodeShim(shim, fs, { forOwnership: true }), null, label);
    assert.equal(classify(shim), 'PATH', label);
  }

  // Mismatched package.json bin entry must also reject
  writeShim(`@ECHO off\r\nSETLOCAL\r\n"C:\\nodejs\\node.exe" "%~dp0\\node_modules\\ccstatusline\\bin\\ccstatusline.js" %*\r\n`);
  fs.writeFileSync(
    path.join(prefix, 'node_modules', pkg, 'package.json'),
    JSON.stringify({ name: pkg, version: '6.0.9', bin: { ccstatusline: 'bin/other.js' } })
  );
  assert.equal(classify(shim), 'PATH', 'mismatched package.json bin');
});
