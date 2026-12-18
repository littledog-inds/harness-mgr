// `hm install` verifies the executable, version, and PATH after install, and skips items that are
// already installed unless --force is passed (#628).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

const IS_WIN = process.platform === 'win32';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

// Keep the activity log and config of in-process installs out of the real config dir.
const ISOLATED = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-628-cfg-'));
process.env.HM_CONFIG_DIR = path.join(ISOLATED, 'config');
process.env.HM_CACHE_DIR = path.join(ISOLATED, 'cache');
process.env.HM_NO_DEPRECATION = '1';
process.env.NO_COLOR = '1';
test.after(() => rmTemp(ISOLATED));

const { cmdInstall } = await import('../../src/cli/packages.js');
const { parseCliArgs, createCliContext } = await import('../../src/cli/shared.js');
const { locateInstalledBinary, verifyInstalledTarget, formatPathRemediation, getInstallCommandNames } = await import(
  '../../src/cli/install-verify.js'
);

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTemp(dir));
  return dir;
}

function plantExe(dir, name, version = '1.2.3') {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, IS_WIN ? `${name}.exe` : name);
  fs.writeFileSync(file, IS_WIN ? 'MZ' : `#!/bin/sh\necho "${name} version ${version}"\n`, { mode: 0o700 });
  return file;
}

async function capture(fn) {
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  const prevExit = process.exitCode;
  process.exitCode = 0;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  let exitCode;
  try {
    await fn();
  } finally {
    exitCode = process.exitCode;
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevExit;
  }
  return { stdout: out.join('\n'), stderr: err.join('\n'), exitCode };
}

/** In-process `hm install` with every host scan and the installer replaced. */
function runInstall(argv, { items = [], harnesses = [], install = async () => ({ ok: true, code: 0 }), env, searchDirs = [], probe }) {
  const calls = [];
  const deps = {
    scanner: { scanHostHarnesses: async () => ({ harnesses }) },
    desktop: { scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }) },
    ecosystem: { scanEcosystemAsync: async () => ({}) },
    registry: { getActiveRegistry: () => null, refreshRemoteRegistry: async () => null },
    discover: {
      buildDiscoverCatalog: () => items,
      isEntrySupportedInEnvironment: () => true,
      detectMissingInstallPrerequisite: () => null,
      resolveInstalledPrerequisiteTarget: () => ({ resolved: true }),
    },
    updater: {
      installDiscoverHarness: async (item, onLine, opts) => {
        calls.push(item.id);
        return install(item, onLine, opts);
      },
    },
    resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
    env,
    verifySearchDirs: searchDirs,
    probeInstalledVersion: probe ?? (async () => '1.2.3'),
  };
  return capture(() => cmdInstall(createCliContext(parseCliArgs(['install', ...argv])), deps)).then((r) => ({
    ...r,
    calls,
  }));
}

const utility = (over = {}) => ({
  id: 'util-demo',
  name: 'Demo Tool',
  discoverKind: 'utility',
  checkCmd: 'demo',
  alreadyInstalled: false,
  defaultInstall: { cmd: 'demo-installer', args: ['install', 'demo'], label: 'demo-installer install demo' },
  ...over,
});

test('#628: getInstallCommandNames keeps bare names only, checkCmd first, deduplicated', () => {
  assert.deepEqual(
    getInstallCommandNames({ checkCmd: 'rg', commands: ['rg', 'ripgrep', '../evil', 'a b'], altCmds: ['RG', 'rga'] }),
    ['rg', 'ripgrep', 'rga']
  );
  assert.deepEqual(getInstallCommandNames({}), []);
});

test('#628: locateInstalledBinary checks PATH first, then manager dirs, and confines a sandbox', (t) => {
  const pathDir = tempDir(t, 'hm-628-path-');
  const offDir = tempDir(t, 'hm-628-off-');
  const target = { checkCmd: 'demo', discoverKind: 'utility' };

  assert.equal(locateInstalledBinary(target, { env: { PATH: pathDir }, searchDirs: [offDir] }), null);

  const offExe = plantExe(offDir, 'demo');
  const off = locateInstalledBinary(target, { env: { PATH: pathDir }, searchDirs: [offDir] });
  assert.deepEqual(off, { command: 'demo', binaryPath: offExe, binDir: offDir, onPath: false });

  const onExe = plantExe(pathDir, 'demo');
  const on = locateInstalledBinary(target, { env: { PATH: pathDir }, searchDirs: [offDir] });
  assert.equal(on.binaryPath, onExe);
  assert.equal(on.onPath, true);

  // A sandbox session ignores every directory outside its root, on PATH or not.
  const root = tempDir(t, 'hm-628-root-');
  const sandboxEnv = { PATH: pathDir, HM_SANDBOX_ROOT: root };
  assert.equal(locateInstalledBinary(target, { env: sandboxEnv, searchDirs: [offDir] }), null);
  const insideExe = plantExe(path.join(root, 'bin'), 'demo');
  const inside = locateInstalledBinary(target, { env: { ...sandboxEnv, PATH: [pathDir, path.join(root, 'bin')].join(path.delimiter) } });
  assert.equal(inside.binaryPath, insideExe);
  assert.equal(inside.onPath, true);
});

test('#628: verifyInstalledTarget skips kinds and items with no executable to check', async () => {
  const mcp = await verifyInstalledTarget({ discoverKind: 'mcp', checkCmd: 'x' }, { env: { PATH: '' } });
  assert.equal(mcp.verified, null);
  const noCmd = await verifyInstalledTarget({ discoverKind: 'utility' }, { env: { PATH: '' } });
  assert.equal(noCmd.verified, null);
});

test('#628: the real version probe runs the binary without a shell and parses the version', { skip: IS_WIN }, async (t) => {
  const dir = tempDir(t, 'hm-628-probe-');
  plantExe(dir, 'demo', '4.5.6');
  const v = await verifyInstalledTarget(utility(), { env: { PATH: dir }, searchDirs: [] });
  assert.equal(v.verified, true);
  assert.equal(v.version, '4.5.6');
});

test('#628: formatPathRemediation quotes the bin dir for a POSIX shell', () => {
  assert.equal(formatPathRemediation("/tmp/it's/bin", false), `Add it to your shell profile: export PATH='/tmp/it'\\''s/bin':"$PATH"`);
  assert.match(formatPathRemediation('C:\\Tools\\bin', true), /^Add C:\\Tools\\bin to your user PATH/);
});

test('#628: a healthy install reports verified, binaryPath, version, and onPath in --json', async (t) => {
  const pathDir = tempDir(t, 'hm-628-path-');
  let exe = null;
  const r = await runInstall(['util-demo', '--json'], {
    items: [utility()],
    env: { PATH: pathDir },
    install: async () => {
      exe = plantExe(pathDir, 'demo');
      return { ok: true, code: 0 };
    },
  });
  assert.deepEqual(r.calls, ['util-demo']);
  assert.equal(r.exitCode, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.verified, true);
  assert.equal(out.binaryPath, exe);
  assert.equal(out.version, '1.2.3');
  assert.equal(out.onPath, true);
});

test('#628: an exit-0 install that leaves no executable fails verification', async (t) => {
  const pathDir = tempDir(t, 'hm-628-path-');
  const json = await runInstall(['util-demo', '--json'], { items: [utility()], env: { PATH: pathDir } });
  assert.equal(json.exitCode, 1);
  const out = JSON.parse(json.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.code, 'INSTALL_VERIFICATION_FAILED');
  assert.equal(out.verified, false);
  assert.equal(out.binaryPath, null);
  assert.match(out.error, /no 'demo' executable was found on PATH or in known install directories/);

  const text = await runInstall(['util-demo'], { items: [utility()], env: { PATH: pathDir } });
  assert.equal(text.exitCode, 1);
  assert.match(text.stderr, /Demo Tool: install reported success, but no 'demo' executable was found/);
  assert.match(text.stderr, /hm install util-demo --force/);
});

test('#628: an off-PATH install reports the exact bin dir and the PATH fix', async (t) => {
  const pathDir = tempDir(t, 'hm-628-path-');
  const offDir = tempDir(t, 'hm-628-off-');
  const install = async () => {
    plantExe(offDir, 'demo');
    return { ok: true, code: 0 };
  };
  const json = await runInstall(['util-demo', '--json'], { items: [utility()], env: { PATH: pathDir }, searchDirs: [offDir], install });
  assert.equal(json.exitCode, 0);
  const out = JSON.parse(json.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.verified, true);
  assert.equal(out.onPath, false);
  assert.equal(out.binDir, offDir);
  assert.equal(out.pathRemediation, formatPathRemediation(offDir));

  const text = await runInstall(['util-demo'], { items: [utility()], env: { PATH: pathDir }, searchDirs: [offDir], install });
  assert.equal(text.exitCode, 0);
  assert.ok(text.stderr.includes(`Demo Tool installed to ${offDir}, which is not on PATH.`), text.stderr);
  assert.ok(text.stderr.includes(formatPathRemediation(offDir)), text.stderr);
});

test('#628: an already-installed utility, LSP, or harness is skipped unless --force is passed', async (t) => {
  const pathDir = tempDir(t, 'hm-628-path-');
  const exe = plantExe(pathDir, 'demo');
  const env = { PATH: pathDir };

  // Utility: skip reports the detected path and version.
  const util = await runInstall(['util-demo', '--json'], { items: [utility({ alreadyInstalled: true })], env });
  assert.deepEqual(util.calls, []);
  assert.equal(util.exitCode, 0);
  const utilOut = JSON.parse(util.stdout);
  assert.equal(utilOut.skipped, true);
  assert.equal(utilOut.alreadyInstalled, true);
  assert.equal(utilOut.binaryPath, exe);
  assert.equal(utilOut.version, '1.2.3');

  // LSP: same skip in text mode, with the --force hint.
  const lsp = utility({ id: 'lsp-demo', name: 'Demo LSP', discoverKind: 'lsp', alreadyInstalled: true });
  const lspText = await runInstall(['lsp-demo'], { items: [lsp], env });
  assert.deepEqual(lspText.calls, []);
  assert.match(lspText.stdout, /Demo LSP is already installed \(.*demo.*v1\.2\.3\)\./);
  assert.match(lspText.stdout, /hm install lsp-demo --force/);

  // Harness: the scan's own path, manager, and version are reported.
  const harness = {
    id: 'demo-cli',
    name: 'Demo CLI',
    commands: ['demo'],
    installed: true,
    inPath: true,
    activePath: exe,
    installedVersion: '9.9.9',
    packageManager: 'npm',
    defaultInstall: { cmd: 'npm', args: ['install', '-g', 'demo-cli'], label: 'npm install -g demo-cli' },
  };
  const h = await runInstall(['demo-cli', '--json'], { harnesses: [harness], env });
  assert.deepEqual(h.calls, []);
  const hOut = JSON.parse(h.stdout);
  assert.equal(hOut.skipped, true);
  assert.equal(hOut.manager, 'npm');
  assert.equal(hOut.version, '9.9.9');
  assert.equal(hOut.binaryPath, exe);

  // --force (and -f) reinstalls, then verifies.
  for (const flag of ['--force', '-f']) {
    const forced = await runInstall(['util-demo', flag, '--json'], { items: [utility({ alreadyInstalled: true })], env });
    assert.deepEqual(forced.calls, ['util-demo'], flag);
    const out = JSON.parse(forced.stdout);
    assert.equal(out.skipped, undefined);
    assert.equal(out.verified, true);
    assert.equal(out.binaryPath, exe);
  }
  const forcedHarness = await runInstall(['demo-cli', '--force', '--json'], { harnesses: [harness], env });
  assert.deepEqual(forcedHarness.calls, ['demo-cli']);
  assert.equal(JSON.parse(forcedHarness.stdout).verified, true);
});

test('#630: a listed-installed utility with no working executable is reinstalled, not skipped', async (t) => {
  const pathDir = tempDir(t, 'hm-630-path-');
  const env = { PATH: pathDir };
  // A partial npm install left the package record but no executable: Discover says installed.
  let planted = null;
  const install = async () => {
    planted = plantExe(pathDir, 'demo');
    return { ok: true, code: 0 };
  };
  const r = await runInstall(['util-demo', '--json'], { items: [utility({ alreadyInstalled: true })], env, install });
  assert.deepEqual(r.calls, ['util-demo']);
  assert.equal(r.exitCode, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.skipped, undefined);
  assert.equal(out.verified, true);
  assert.equal(out.binaryPath, planted);

  // The installer still leaves nothing behind: the reinstall fails honestly instead of skipping.
  const empty = tempDir(t, 'hm-630-empty-');
  const broken = await runInstall(['util-demo', '--json'], { items: [utility({ alreadyInstalled: true })], env: { PATH: empty } });
  assert.deepEqual(broken.calls, ['util-demo']);
  assert.equal(broken.exitCode, 1);
  assert.equal(JSON.parse(broken.stdout).code, 'INSTALL_VERIFICATION_FAILED');
});

test('#628: the hm binary accepts --force for install', (t) => {
  const home = tempDir(t, 'hm-628-home-');
  const res = spawnSync(process.execPath, [BIN_PATH, 'install', '--help'], {
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: home, USERPROFILE: home, HM_CONFIG_DIR: path.join(home, 'c'), HM_CACHE_DIR: path.join(home, 'k') },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /--force\|-f/);
});
