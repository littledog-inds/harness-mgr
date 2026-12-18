import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { classifyUtilitySource, createOsPackageOwnerResolver, describeUtilityPackageOwner } from '../../src/utilities.js';
import { createActionMenuController } from '../../src/tui/action-menu.js';
import { createInitialTuiState } from '../../src/tui.js';

const einval = () => {
  throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
};

/** Fake symlink table: `links[p]` is the readlink target; realpath follows the whole chain. */
function fakeFs(links) {
  const readlinkSync = (p) => (Object.hasOwn(links, p) ? links[p] : einval());
  const realpathSync = (p) => {
    let cur = p;
    for (let i = 0; i < 16 && Object.hasOwn(links, cur); i++) cur = path.posix.resolve(path.posix.dirname(cur), links[cur]);
    return cur;
  };
  return { readlinkSync, realpathSync };
}

/** Fake host: `owned` maps a path to the dpkg package that owns it. */
function scan(activePath, links, { owned = {}, platform = 'linux' } = {}) {
  const calls = [];
  const fsFns = fakeFs(links);
  const resolver = createOsPackageOwnerResolver({
    platform,
    ...fsFns,
    existsSync: () => false,
    runner: (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd !== '/usr/bin/dpkg') return { error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) };
      const name = owned[args[1]];
      return name ? { status: 0, stdout: `${name}: ${args[1]}\n` } : { status: 1, stdout: '' };
    },
  });
  const source = classifyUtilitySource(activePath, path.posix.dirname(activePath), true, null, {
    platform,
    ...fsFns,
    osPkgResolver: resolver,
  });
  const owner = describeUtilityPackageOwner({}, source, activePath, { osPkgResolver: resolver, platform });
  return { source, owner, calls };
}

test('#458 /usr/local/bin/bat -> /usr/bin/batcat reports apt with an upgrade command', () => {
  const { source, owner, calls } = scan(
    '/usr/local/bin/bat',
    { '/usr/local/bin/bat': '/usr/bin/batcat' },
    { owned: { '/usr/bin/batcat': 'bat' } }
  );
  assert.equal(source, 'apt');
  assert.deepEqual(owner, {
    osPackageManager: 'apt',
    osPackageName: 'bat',
    updateGuidance: 'sudo apt update && sudo apt install --only-upgrade bat',
  });
  assert.ok(calls.every((c) => c.cmd.startsWith('/')), 'query tools are absolute paths');
});

test('#458 ~/.local/bin/fd -> /usr/bin/fdfind -> ../lib/cargo/bin/fd (Debian layout) reports apt', () => {
  const { source, owner } = scan(
    '/home/dev/.local/bin/fd',
    { '/home/dev/.local/bin/fd': '/usr/bin/fdfind', '/usr/bin/fdfind': '../lib/cargo/bin/fd' },
    { owned: { '/usr/bin/fdfind': 'fd-find' } }
  );
  assert.equal(source, 'apt');
  assert.equal(owner.osPackageName, 'fd-find');
});

test('#458 symlink to an unowned /usr/bin binary falls back to system, not PATH', () => {
  assert.equal(scan('/usr/local/bin/bat', { '/usr/local/bin/bat': '/usr/bin/batcat' }).source, 'system');
});

test('#458 symlink into /snap/bin reports snap, not the owner of /usr/bin/snap', () => {
  const { source, owner } = scan(
    '/usr/local/bin/yq',
    { '/usr/local/bin/yq': '/snap/bin/yq', '/snap/bin/yq': '/usr/bin/snap' },
    { owned: { '/usr/bin/snap': 'snapd' } }
  );
  assert.equal(source, 'snap');
  assert.equal(owner.osPackageName, 'yq');
});

test('#458 symlink into /opt/local reports port', () => {
  assert.equal(
    scan('/usr/local/bin/rg', { '/usr/local/bin/rg': '/opt/local/bin/rg' }, { platform: 'darwin' }).source,
    'port'
  );
});

test('#458 non-OS targets and unsafe targets keep their old source', () => {
  assert.equal(scan('/usr/local/bin/rg', {}).source, 'PATH');
  assert.equal(scan('/home/dev/.local/bin/rg', {}).source, 'user-bin');
  assert.equal(scan('/usr/local/bin/rg', { '/usr/local/bin/rg': '/opt/tools/rg' }).source, 'PATH');
  const bad = scan('/usr/local/bin/rg', { '/usr/local/bin/rg': '/usr/bin/rg\n--evil' });
  assert.equal(bad.source, 'PATH');
  assert.equal(bad.calls.length, 0);
});

test('#458 a symlink loop terminates', () => {
  const links = { '/usr/local/bin/a': '/usr/local/bin/b', '/usr/local/bin/b': '/usr/local/bin/a' };
  assert.equal(scan('/usr/local/bin/a', links).source, 'PATH');
});

function menuLabels(util, { installerAvailable }) {
  const state = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [],
    utilities: [util],
  });
  const controller = createActionMenuController({
    state,
    services: {
      loadConfig: () => state.config,
      resolveStandaloneInstallerCommand: (cmd) =>
        installerAvailable ? { ok: true, path: `/usr/bin/${cmd}` } : { ok: false, error: 'not found' },
    },
    core: { setNotice: () => {}, render: () => {}, getActiveSelectionIdx: () => 0 },
    actions: { openBugReportModal: () => {} },
  });
  controller.openActionMenu();
  return state.actionMenu.actions.map((a) => a.label);
}

const BAT = Object.freeze({
  id: 'util-bat',
  name: 'bat',
  installed: true,
  inPath: true,
  version: '0.24.0',
  source: 'PATH',
  activePath: '/usr/local/bin/bat',
  activeDir: '/usr/local/bin',
  homepage: 'https://github.com/sharkdp/bat',
  install: { cmd: 'cargo', args: ['install', 'bat', '--locked'], label: 'cargo install bat --locked' },
  updateAction: null,
});
const BUNDLED = Object.freeze({
  ...BAT,
  source: 'bundled (Hermes)',
  bundledByHarnessId: 'hermes',
  bundledByHarnessName: 'Hermes Agent',
  activePath: '/home/dev/.hermes/bin/bat',
  activeDir: '/home/dev/.hermes/bin',
});
const STANDALONE_LABELS = ['Install standalone copy', 'Reinstall / replace existing copy'];
const offersInstall = (labels) => labels.some((l) => STANDALONE_LABELS.includes(l));

for (const source of ['PATH', 'user-bin', 'bundled (Hermes)']) {
  test(`#458 ${source}: no standalone install when the installer is missing`, () => {
    const util = source.startsWith('bundled') ? BUNDLED : { ...BAT, source };
    const labels = menuLabels({ ...util }, { installerAvailable: false });
    assert.ok(!offersInstall(labels), JSON.stringify(labels));
  });
}

for (const [source, dir] of [
  ['PATH', '/usr/local/bin'],
  ['user-bin', '/opt/tools'],
  ['apt', '/usr/bin'],
  ['system', '/usr/bin'],
]) {
  test(`#458 non-bundled ${source} in ${dir} gets no shadowed duplicate install`, () => {
    const labels = menuLabels(
      { ...BAT, source, activeDir: dir, activePath: `${dir}/bat`, updateGuidance: 'sudo apt install bat' },
      { installerAvailable: true }
    );
    assert.ok(!offersInstall(labels), JSON.stringify(labels));
    for (const keep of ['Copy update command', 'Copy path', 'Open homepage']) {
      assert.ok(labels.includes(keep), `${keep}: ${JSON.stringify(labels)}`);
    }
    assert.ok(labels.some((l) => /report|diagnostic/i.test(l)), JSON.stringify(labels));
  });
}

test('#458 bundled utility still offers Install standalone copy', () => {
  const labels = menuLabels({ ...BUNDLED }, { installerAvailable: true });
  assert.ok(labels.includes('Install standalone copy'), JSON.stringify(labels));
});

test('#458 a bundled source without harness fields counts as bundled', () => {
  const labels = menuLabels(
    { ...BUNDLED, bundledByHarnessId: null, bundledByHarnessName: null },
    { installerAvailable: true }
  );
  assert.ok(labels.includes('Install standalone copy'), JSON.stringify(labels));
});

test('#458 non-bundled in-place replacement is still offered', (t) => {
  const saved = { root: process.env.CARGO_INSTALL_ROOT };
  const root = path.join(os.tmpdir(), 'hm-458-cargo-root');
  process.env.CARGO_INSTALL_ROOT = root;
  t.after(() => {
    if (saved.root === undefined) delete process.env.CARGO_INSTALL_ROOT;
    else process.env.CARGO_INSTALL_ROOT = saved.root;
  });
  const dir = path.join(root, 'bin');
  const labels = menuLabels({ ...BAT, activeDir: dir, activePath: path.join(dir, 'bat') }, { installerAvailable: true });
  assert.ok(labels.includes('Reinstall / replace existing copy'), JSON.stringify(labels));
});
