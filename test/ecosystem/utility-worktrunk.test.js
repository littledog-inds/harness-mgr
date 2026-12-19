import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';

// Capture Windows discovery rules in this test file's isolated module graph.
// Keep native filesystem paths so the same scan fixtures run on every host.
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
try {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  await import('../../src/platform.js');
} finally {
  Object.defineProperty(process, 'platform', platform);
}
const { scanInstalledUtilities, scanInstalledUtilitiesAsync } = await import('../../src/utilities.js');
const registry = JSON.parse(fs.readFileSync(new URL('../../catalog/registry.json', import.meta.url), 'utf8'));

test('#1328 audit: only Worktrunk overlaps built-in WindowsApps commands', () => {
  const aliases = new Set(['wt', 'python', 'python3', 'winget', 'notepad', 'mspaint', 'msedge', 'wsl']);
  const hits = [];
  for (const { id, checkCmd, altCmds = [] } of registry.utilities) {
    for (const raw of [checkCmd, ...altCmds]) {
      const cmd = raw?.trim().toLowerCase().replace(/\.exe$/, '');
      if (aliases.has(cmd)) hits.push([id, cmd]);
    }
  }
  assert.deepEqual(hits, [['util-worktrunk', 'wt']]);
});

function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wt-'));
  t.after(() => rmTemp(homeDir));
  const bin = (...parts) => {
    const dir = path.join(homeDir, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'wt.exe'), 'MZ');
    return dir;
  };
  const alias = bin('AppData', 'Local', 'Microsoft', 'WindowsApps');
  const cargo = () => bin('.cargo', 'bin');
  return { homeDir, bin, alias, cargo };
}

async function checkScans(homeDir, dirs, expectedDir = null) {
  const opts = {
    registry, onlyIds: ['util-worktrunk'], homeDir, env: {}, platform: 'win32',
    pathEnv: dirs.join(';'), pathExt: '.EXE', wingetProbes: false, osPkgProbes: false,
    useVersionCache: false, offline: false, configOffline: false,
  };
  const calls = [];
  const stdout = 'worktrunk 0.99.1\n';
  const record = (cmd, args, options) => calls.push([cmd, args, options.shell]);
  const spawnSync = (...args) => {
    record(...args);
    return { status: 0, stdout, stderr: '' };
  };
  const spawn = (...args) => {
    record(...args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from(stdout));
      child.emit('close', 0);
    });
    return child;
  };
  const expected = expectedDir && path.join(expectedDir, 'wt.exe');
  for (const scan of [scanInstalledUtilities, scanInstalledUtilitiesAsync]) {
    calls.length = 0;
    const [row] = await scan({ ...opts, spawnSync, spawn });
    assert.deepEqual(calls, expected ? [[expected, ['--version'], false]] : [], scan.name);
    assert.equal(row.installed, Boolean(expected));
    assert.equal(row.activePath, expected);
    assert.equal(row.inPath, dirs.includes(expectedDir));
    assert.equal(row.version, expected ? '0.99.1' : null);
  }
}

test('#1328 WindowsApps alone never reports Worktrunk or spawns Windows Terminal', async (t) => {
  const { homeDir, alias } = fixture(t);
  await checkScans(homeDir, [alias]);
});

test('#1328 WindowsApps App Execution Alias with denied stat also stays unprobed', async (t) => {
  const { homeDir, alias } = fixture(t);
  const stat = fs.statSync;
  const exe = path.join(alias, 'wt.exe');
  t.mock.method(fs, 'statSync', (file, ...args) => {
    if (file === exe) throw Object.assign(new Error('alias'), { code: 'EACCES' });
    return stat(file, ...args);
  });
  await checkScans(homeDir, [alias]);
});

test('#1328 WindowsApps before Cargo probes only the real Worktrunk on PATH', async (t) => {
  const { homeDir, alias, cargo } = fixture(t);
  const real = cargo();
  await checkScans(homeDir, [alias, real], real);
});

test('#1328 skip package paths and junctions, then find Cargo outside PATH', async (t) => {
  const { homeDir, bin, cargo } = fixture(t);
  const pkg = bin('Program Files', 'WiNdOwSaPpS', 'Package', 'bin');
  const terminal = bin('Packages', 'Microsoft.WindowsTerminalPreview_fixture');
  const link = path.join(homeDir, 'bin');
  fs.symlinkSync(pkg, link, process.platform === 'win32' ? 'junction' : 'dir');
  await checkScans(homeDir, [pkg, terminal, link], cargo());
});

test('#1328 unrelated WindowsApps directories and prefix lookalikes remain valid', async (t) => {
  const { homeDir, bin } = fixture(t);
  for (const real of [bin('WindowsApps-local'), bin('Tools', 'WindowsApps', 'bin')]) {
    await checkScans(homeDir, [real], real);
  }
});
