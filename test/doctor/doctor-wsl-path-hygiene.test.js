import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkPathAndToolchains } from '../../src/doctor/toolchains.js';
import { runDoctorDiagnostics } from '../../src/doctor/diagnostics.js';

const POSIX = { skip: process.platform === 'win32' };
const WSL_DRV_RE = /^\/mnt\/[a-z](?:\/|$)/i;

function isMntDrivePath(p) {
  if (typeof p !== 'string') return false;
  const normalized = path.posix.normalize(p.replace(/\\/g, '/'));
  return WSL_DRV_RE.test(normalized);
}

function fakeDirStat() {
  return /** @type {any} */ ({
    isDirectory: () => true,
    isFile: () => false,
    isSymbolicLink: () => false,
    mode: 0o40755,
  });
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-925-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('#925 WSL excludes dead and duplicate /mnt/<drive> entries while flagging real Linux entries and never stat-ing DrvFs', (t) => {
  const existingDirs = new Set(['/usr/local/bin', '/usr/bin', '/mnt/data/bin']);
  const statCalls = [];
  t.mock.method(fs, 'statSync', (p) => {
    const str = String(p);
    statCalls.push(str);
    if (existingDirs.has(str)) return fakeDirStat();
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });

  const pathEnv = [
    '/usr/local/bin',
    '/mnt/c/Program Files/Calibre2/',
    '/mnt/c/Program Files/PowerShell/7',
    '/mnt/c/Program Files/PowerShell/7',
    '/mnt/c/Program Files/PowerShell/7/',
    '" /mnt/c/Program Files/MissingApp/ "',
    '/mnt/D/Tools/bin',
    '/mnt/z',
    '/./mnt/c/Windows/System32',
    '/usr/../mnt/e/Legacy/bin',
    '/nonexistent/linux-tools',
    '/mnt/data/bin',
    '/mnt/data/missing',
    '/usr/local/bin',
    '/usr/bin',
  ].join(':');

  const res = checkPathAndToolchains({
    platform: 'linux',
    isWsl: true,
    cwd: '/home/dev',
    pathEnv,
    toolchains: [],
  });

  assert.deepEqual(res.pathHygiene.validDirs, ['/usr/local/bin', '/mnt/data/bin', '/usr/bin']);
  assert.deepEqual(res.pathHygiene.deadDirs, ['/nonexistent/linux-tools', '/mnt/data/missing']);
  assert.deepEqual(res.pathHygiene.duplicates, ['/usr/local/bin']);

  const deadItem = res.items.find((it) => it.key === 'path-hygiene:dead');
  const dupItem = res.items.find((it) => it.key === 'path-hygiene:duplicates');
  assert.ok(deadItem, 'real Linux dead dirs should still emit path-hygiene:dead');
  assert.equal(deadItem.severity, 'warn');
  assert.deepEqual(deadItem.dirs, ['/nonexistent/linux-tools', '/mnt/data/missing']);
  assert.ok(dupItem, 'real Linux duplicates should still emit path-hygiene:duplicates');
  assert.equal(dupItem.severity, 'info');
  assert.deepEqual(dupItem.dirs, ['/usr/local/bin']);

  // Verify statSafe/fs.statSync never touched any /mnt/<drive> path.
  assert.deepEqual(
    statCalls.filter((p) => isMntDrivePath(p)),
    [],
    `Unexpected DrvFs statSync call(s): ${statCalls.filter((p) => isMntDrivePath(p)).join(', ')}`
  );
  assert.ok(statCalls.includes('/usr/local/bin'));
  assert.ok(statCalls.includes('/nonexistent/linux-tools'));
  assert.ok(statCalls.includes('/mnt/data/missing'));
});

test('#925 WSL PATH with only valid Linux dirs and dead/duplicate /mnt/<drive> entries emits no path-hygiene findings', (t) => {
  const existingDirs = new Set(['/usr/local/bin', '/usr/bin']);
  const statCalls = [];
  t.mock.method(fs, 'statSync', (p) => {
    const str = String(p);
    statCalls.push(str);
    if (existingDirs.has(str)) return fakeDirStat();
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });

  const pathEnv = [
    '/usr/local/bin',
    '/usr/bin',
    '.',
    '/mnt/c/Program Files/Calibre2/',
    '/mnt/c/Program Files/PowerShell/7',
    '/mnt/c/Program Files/PowerShell/7',
    '/mnt/c/Windows/System32',
  ].join(':');

  const res = checkPathAndToolchains({
    platform: 'linux',
    isWsl: true,
    cwd: '/mnt/c/Users/dev/project',
    pathEnv,
    toolchains: [],
  });

  assert.deepEqual(res.pathHygiene.validDirs, ['/usr/local/bin', '/usr/bin']);
  assert.deepEqual(res.pathHygiene.deadDirs, []);
  assert.deepEqual(res.pathHygiene.duplicates, []);
  assert.equal(res.items.some((it) => it.kind === 'path-hygiene'), false);
  assert.deepEqual(statCalls.filter((p) => isMntDrivePath(p)), []);
});

test('#925 non-WSL Linux, macOS, and Windows keep their respective PATH hygiene behavior', (t) => {
  const existingDirs = new Set(['/usr/bin']);
  const statCalls = [];
  t.mock.method(fs, 'statSync', (p) => {
    const str = String(p);
    statCalls.push(str);
    if (existingDirs.has(str)) return fakeDirStat();
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });

  const linuxPath = [
    '/usr/bin',
    '/mnt/c/Program Files/Calibre2/',
    '/mnt/c/Program Files/PowerShell/7',
    '/mnt/c/Program Files/PowerShell/7',
  ].join(':');

  // Plain non-WSL Linux still stats and checks /mnt/c/... entries.
  const plainLinux = checkPathAndToolchains({
    platform: 'linux',
    isWsl: false,
    pathEnv: linuxPath,
    toolchains: [],
  });
  assert.deepEqual(plainLinux.pathHygiene.deadDirs, [
    '/mnt/c/Program Files/Calibre2/',
    '/mnt/c/Program Files/PowerShell/7',
  ]);
  assert.deepEqual(plainLinux.pathHygiene.duplicates, ['/mnt/c/Program Files/PowerShell/7']);
  assert.ok(statCalls.some((p) => isMntDrivePath(p)), 'non-WSL Linux should stat /mnt/c/... normally');

  // macOS ignores isWsl: true and checks /mnt/c/... normally.
  statCalls.length = 0;
  const macRes = checkPathAndToolchains({
    platform: 'darwin',
    isWsl: true,
    pathEnv: linuxPath,
    toolchains: [],
  });
  assert.equal(macRes.pathHygiene.deadDirs.includes('/mnt/c/Program Files/Calibre2/'), true);
  assert.equal(macRes.pathHygiene.duplicates.includes('/mnt/c/Program Files/PowerShell/7'), true);

  // Windows ignores isWsl: true and skips WSL UNC paths without stat-ing them.
  statCalls.length = 0;
  const winRes = checkPathAndToolchains({
    platform: 'win32',
    isWsl: true,
    pathEnv: '\\\\wsl.localhost\\Ubuntu\\usr\\bin;C:\\MissingTools',
    toolchains: [],
  });
  assert.deepEqual(winRes.pathHygiene.unprobedDirs, ['\\\\wsl.localhost\\Ubuntu\\usr\\bin']);
  assert.deepEqual(winRes.pathHygiene.deadDirs, ['C:\\MissingTools']);
  assert.equal(statCalls.some((p) => p.includes('wsl.localhost')), false);
});

test('#925 runDoctorDiagnostics forwards isWsl to path-hygiene checks and skips /mnt/<drive> DrvFs stat calls', (t) => {
  const originalStatSync = fs.statSync;
  const existingDirs = new Set(['/usr/local/bin']);
  const mntStatCalls = [];
  t.mock.method(fs, 'statSync', (p, ...rest) => {
    const str = String(p);
    if (isMntDrivePath(str)) {
      mntStatCalls.push(str);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    if (existingDirs.has(str)) return fakeDirStat();
    if (str === '/nonexistent/linux-only-925') {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return originalStatSync(p, ...rest);
  });

  const pathEnv = [
    '/usr/local/bin',
    '/mnt/c/Program Files/Calibre2/',
    '/mnt/c/Program Files/PowerShell/7',
    '/mnt/c/Program Files/PowerShell/7',
    '/nonexistent/linux-only-925',
    '/usr/local/bin',
  ].join(':');

  const wslDiag = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    configFiles: [],
    homeDir: null,
    cwd: null,
    platform: 'linux',
    isWsl: true,
    pathEnv,
    env: { PATH: pathEnv },
  });

  assert.deepEqual(mntStatCalls, [], 'runDoctorDiagnostics must not stat /mnt/<drive> paths under WSL');
  assert.deepEqual(wslDiag.pathHygiene.deadDirs, ['/nonexistent/linux-only-925']);
  assert.deepEqual(wslDiag.pathHygiene.duplicates, ['/usr/local/bin']);
  assert.equal(wslDiag.summary.deadPathDirs, 1);
  assert.equal(wslDiag.summary.duplicatePathDirs, 1);
  const deadItem = wslDiag.items.find((it) => it.key === 'path-hygiene:dead');
  const dupItem = wslDiag.items.find((it) => it.key === 'path-hygiene:duplicates');
  assert.deepEqual(deadItem?.dirs, ['/nonexistent/linux-only-925']);
  assert.deepEqual(dupItem?.dirs, ['/usr/local/bin']);

  // With isWsl: false, runDoctorDiagnostics reports /mnt/c/... entries normally.
  const plainDiag = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    configFiles: [],
    homeDir: null,
    cwd: null,
    platform: 'linux',
    isWsl: false,
    pathEnv,
    env: { PATH: pathEnv },
  });
  assert.ok(mntStatCalls.length > 0, 'non-WSL runDoctorDiagnostics should stat /mnt/c/... entries');
  assert.ok(plainDiag.pathHygiene.deadDirs.includes('/mnt/c/Program Files/Calibre2/'));
  assert.ok(plainDiag.pathHygiene.duplicates.includes('/mnt/c/Program Files/PowerShell/7'));
});

test('#925 POSIX filesystem check: real Linux valid/dead/duplicate dirs work alongside skipped /mnt/<drive> entries', POSIX, (t) => {
  const root = makeTempDir(t);
  const validDir = path.join(root, 'bin');
  const deadDir = path.join(root, 'gone');
  fs.mkdirSync(validDir);
  const tool = path.join(validDir, 'demo-tool');
  fs.writeFileSync(tool, '#!/bin/sh\n', { mode: 0o755 });

  const originalStatSync = fs.statSync;
  const mntStats = [];
  t.mock.method(fs, 'statSync', (p, ...rest) => {
    const str = String(p);
    if (isMntDrivePath(str)) mntStats.push(str);
    return originalStatSync(p, ...rest);
  });

  const res = checkPathAndToolchains({
    platform: 'linux',
    isWsl: true,
    cwd: root,
    pathEnv: [
      validDir,
      '/mnt/c/Program Files/Calibre2/',
      '/mnt/c/Program Files/PowerShell/7',
      '/mnt/c/Program Files/PowerShell/7',
      deadDir,
      `${validDir}/`,
    ].join(':'),
    toolchains: ['demo-tool'],
  });

  assert.deepEqual(mntStats, []);
  assert.deepEqual(res.pathHygiene.validDirs, [validDir]);
  assert.deepEqual(res.pathHygiene.deadDirs, [deadDir]);
  assert.deepEqual(res.pathHygiene.duplicates, [`${validDir}/`]);
  assert.equal(res.toolchains[0].available, true);
  assert.equal(res.toolchains[0].path, tool);
});
