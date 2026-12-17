import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkPathAndToolchains, isDefaultOptionalToolPath } from '../../src/doctor/toolchains.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { computeCleanedUserPath, planDoctorFix, WIN_WRITE_USER_PATH_PS } from '../../src/doctor-fixers.js';
import { buildDoctorMasterPanel, buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { stripAnsi } from '../../src/text.js';
import { rmTemp } from '../helpers/rm-temp.js';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dotnet-path-737-'));
  t.after(() => rmTemp(dir));
  return dir;
}

test('#737 isDefaultOptionalToolPath matches ~/.dotnet/tools across Windows/macOS/Linux/WSL and blocks spoofing', () => {
  const winOpts = { platform: 'win32', env: { USERPROFILE: 'C:\\Users\\alice' } };
  for (const ok of [
    'C:\\Users\\alice\\.dotnet\\tools',
    'c:\\users\\alice\\.dotnet\\tools\\',
    'C:/Users/alice/.dotnet/tools/',
    '"C:\\Users\\alice\\.dotnet\\tools"',
    '%USERPROFILE%\\.dotnet\\tools',
    '%userprofile%/.dotnet/tools/',
    '%HOME%\\.dotnet\\tools',
    '~\\.dotnet\\tools',
  ]) {
    assert.equal(isDefaultOptionalToolPath(ok, winOpts), true, `Expected Windows match: ${ok}`);
  }
  for (const bad of [
    '',
    null,
    undefined,
    'C:\\Users\\bob\\.dotnet\\tools',
    'C:\\Users\\alice\\.dotnet\\tools\\..\\other',
    'C:\\Users\\alice\\.dotnet\\other',
    'C:\\Users\\alice\\.cargo\\bin',
    '%USERPROFILE%\\.dotnet\\tools\\..\\evil',
    '~\\.dotnet\\tools\\..\\evil',
  ]) {
    assert.equal(isDefaultOptionalToolPath(bad, winOpts), false, `Expected Windows non-match: ${String(bad)}`);
  }

  for (const [platform, home] of [
    ['darwin', '/Users/alice'],
    ['linux', '/home/alice'],
  ]) {
    const posixOpts = { platform, env: { HOME: home } };
    for (const ok of [
      `${home}/.dotnet/tools`,
      `${home}/.dotnet/tools/`,
      '~/.dotnet/tools',
      '~/.dotnet/tools/',
      '$HOME/.dotnet/tools',
      '${HOME}/.dotnet/tools',
    ]) {
      assert.equal(isDefaultOptionalToolPath(ok, posixOpts), true, `Expected ${platform} match: ${ok}`);
    }
    for (const bad of [
      `${home.replace('alice', 'bob')}/.dotnet/tools`,
      `${home}/.dotnet/tools/../other`,
      `${home}/.dotnet/tools/../../etc`,
      '~/.dotnet/tools/../other',
      '~/../alice/.dotnet/tools',
      `${home}/.cargo/bin`,
      '.dotnet/tools',
    ]) {
      assert.equal(isDefaultOptionalToolPath(bad, posixOpts), false, `Expected ${platform} non-match: ${bad}`);
    }
  }
});

test('#737 checkPathAndToolchains ignores absent ~/.dotnet/tools while keeping real dead dirs, duplicates, and file collisions', (t) => {
  const tmpHome = makeTempDir(t);
  const existingBin = path.join(tmpHome, 'bin');
  fs.mkdirSync(existingBin);
  const realMissing = path.join(tmpHome, 'definitely-missing-bin');
  const absentDotnetTools = path.join(tmpHome, '.dotnet', 'tools');

  // 1. Windows simulation: absent C:\Users\alice\.dotnet\tools is ignored; real dead dir is still flagged
  const winHome = 'C:\\Users\\alice';
  const winDotnet = `${winHome}\\.dotnet\\tools`;
  const winDead = 'C:\\Tools\\gone-bin';
  const winRes = checkPathAndToolchains({
    platform: 'win32',
    delimiter: ';',
    homeDir: winHome,
    env: { USERPROFILE: winHome },
    pathEnv: `${winDotnet};${winDead}`,
    toolchains: [],
  });
  assert.deepEqual(winRes.pathHygiene.deadDirs, [winDead]);
  assert.equal(winRes.items.some((it) => it.key === 'path-hygiene:dead' && it.detail.includes(winDead)), true);

  const winOnlyDotnet = checkPathAndToolchains({
    platform: 'win32',
    delimiter: ';',
    homeDir: winHome,
    env: { USERPROFILE: winHome },
    pathEnv: winDotnet,
    toolchains: [],
  });
  assert.deepEqual(winOnlyDotnet.pathHygiene.deadDirs, []);
  assert.equal(winOnlyDotnet.items.some((it) => it.key === 'path-hygiene:dead'), false);

  // 2. macOS / Linux / WSL simulation (synthetic POSIX paths work across all host OSes including Windows)
  for (const opts of [
    { platform: 'darwin', isWsl: false, simHome: '/Users/hm-synthetic-alice-737' },
    { platform: 'linux', isWsl: false, simHome: '/home/hm-synthetic-alice-737' },
    { platform: 'linux', isWsl: true, simHome: '/home/hm-synthetic-alice-737' },
  ]) {
    const simDotnet = `${opts.simHome}/.dotnet/tools`;
    const simMissing = `${opts.simHome}/definitely-missing-bin`;
    const res = checkPathAndToolchains({
      platform: opts.platform,
      isWsl: opts.isWsl,
      delimiter: ':',
      homeDir: opts.simHome,
      env: { HOME: opts.simHome },
      pathEnv: `${simDotnet}:${simMissing}`,
      toolchains: [],
    });
    assert.deepEqual(res.pathHygiene.deadDirs, [simMissing], `${opts.platform}/wsl=${opts.isWsl}`);
    const cleanOnly = checkPathAndToolchains({
      platform: opts.platform,
      isWsl: opts.isWsl,
      delimiter: ':',
      homeDir: opts.simHome,
      env: { HOME: opts.simHome },
      pathEnv: simDotnet,
      toolchains: [],
    });
    assert.deepEqual(cleanOnly.pathHygiene.deadDirs, [], `${opts.platform}/wsl=${opts.isWsl} clean`);
    assert.equal(cleanOnly.items.some((it) => it.key === 'path-hygiene:dead'), false);
  }

  // 3. Native-platform real filesystem checks (Windows, macOS, Linux)
  const nativeEnv = process.platform === 'win32' ? { USERPROFILE: tmpHome } : { HOME: tmpHome };
  const nativeBaseOpts = {
    platform: process.platform,
    delimiter: path.delimiter,
    homeDir: tmpHome,
    env: nativeEnv,
    toolchains: [],
  };

  const nativeMixed = checkPathAndToolchains({
    ...nativeBaseOpts,
    pathEnv: [existingBin, absentDotnetTools, realMissing].join(path.delimiter),
  });
  assert.deepEqual(nativeMixed.pathHygiene.deadDirs, [realMissing]);
  assert.equal(nativeMixed.pathHygiene.validDirs.includes(existingBin), true);

  const nativeClean = checkPathAndToolchains({
    ...nativeBaseOpts,
    pathEnv: [existingBin, absentDotnetTools].join(path.delimiter),
  });
  assert.deepEqual(nativeClean.pathHygiene.deadDirs, []);
  assert.equal(nativeClean.items.some((it) => it.key === 'path-hygiene:dead'), false);

  // 4. Duplicate absent ~/.dotnet/tools entries are still caught as duplicates
  const dupRes = checkPathAndToolchains({
    ...nativeBaseOpts,
    pathEnv: [absentDotnetTools, absentDotnetTools].join(path.delimiter),
  });
  assert.deepEqual(dupRes.pathHygiene.deadDirs, []);
  assert.equal(dupRes.pathHygiene.duplicates.length, 1);

  // 5. When ~/.dotnet/tools exists as a regular file (broken collision), still flag it as dead
  fs.mkdirSync(path.join(tmpHome, '.dotnet'), { recursive: true });
  fs.writeFileSync(absentDotnetTools, 'not a dir\n', 'utf8');
  const fileCollision = checkPathAndToolchains({
    ...nativeBaseOpts,
    pathEnv: absentDotnetTools,
  });
  assert.deepEqual(fileCollision.pathHygiene.deadDirs, [absentDotnetTools]);

  // 6. When ~/.dotnet/tools exists as a real directory, include it in validDirs
  fs.unlinkSync(absentDotnetTools);
  fs.mkdirSync(absentDotnetTools);
  const existingDotnet = checkPathAndToolchains({
    ...nativeBaseOpts,
    pathEnv: absentDotnetTools,
  });
  assert.deepEqual(existingDotnet.pathHygiene.deadDirs, []);
  assert.equal(existingDotnet.pathHygiene.validDirs.includes(absentDotnetTools), true);
});

test('#737 runDoctorDiagnostics suppresses false path-pending-restart for ~/.dotnet/tools and clarifies real pending restarts', (t) => {
  const home = makeTempDir(t);
  const winHome = 'C:\\Users\\alice';
  const winDotnet = `${winHome}\\.dotnet\\tools`;

  // Exact issue #737 repro: absent ~\.dotnet\tools in Windows process PATH while absent from registry PATH
  const noFalsePending = runDoctorDiagnostics({
    harnesses: [],
    homeDir: winHome,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: winDotnet,
    env: { USERPROFILE: winHome },
    readUserPath: () => ({ value: 'C:\\Tools\\bin', kind: 'ExpandString', machine: '' }),
  });
  assert.equal(noFalsePending.summary.deadPathDirs, 0);
  assert.equal(noFalsePending.items.some((it) => it.key === 'path-hygiene:dead'), false);
  assert.equal(noFalsePending.items.some((it) => it.kind === 'path-pending-restart'), false);

  // Genuine dead directory already cleaned from saved Windows registry PATH still becomes path-pending-restart
  const realPending = runDoctorDiagnostics({
    harnesses: [],
    homeDir: winHome,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: 'C:\\GoneDir',
    env: { USERPROFILE: winHome },
    readUserPath: () => ({ value: 'C:\\Tools\\bin', kind: 'ExpandString', machine: '' }),
  });
  const pendingItem = realPending.items.find((it) => it.key === 'path-hygiene:dead');
  assert.equal(pendingItem?.kind, 'path-pending-restart');
  assert.equal(pendingItem?.severity, 'info');
  assert.match(pendingItem?.detail || '', /Saved PATH is already clean; open a new terminal to load the saved PATH\./);
});

test('#737 computeCleanedUserPath preserves absent ~/.dotnet/tools and WIN_WRITE_USER_PATH_PS broadcasts WM_SETTINGCHANGE', async (t) => {
  const winHome = 'C:\\Users\\alice';
  const existingDir = 'C:\\Tools\\bin';
  const deadDir = 'C:\\Tools\\gone-bin';
  const existingSet = new Set(['c:', existingDir.toLowerCase()]);
  const statFn = (p) => (existingSet.has(String(p).replace(/[\\/]+$/, '').toLowerCase()) ? { isDirectory: () => true } : null);

  // Preserves %USERPROFILE%\.dotnet\tools and literal C:\Users\alice\.dotnet\tools while pruning deadDir
  const raw = `${existingDir};%USERPROFILE%\\.dotnet\\tools;${deadDir}`;
  const cleaned = computeCleanedUserPath(raw, {
    platform: 'win32',
    homeDir: winHome,
    env: { USERPROFILE: winHome },
    statFn,
  });
  assert.equal(cleaned.changed, true);
  assert.deepEqual(cleaned.removedDead, [deadDir]);
  assert.deepEqual(cleaned.keptEntries, [existingDir, '%USERPROFILE%\\.dotnet\\tools']);

  // Duplicate %USERPROFILE%\.dotnet\tools is deduplicated down to one preserved entry
  const dupCleaned = computeCleanedUserPath('%USERPROFILE%\\.dotnet\\tools;%USERPROFILE%\\.dotnet\\tools', {
    platform: 'win32',
    homeDir: winHome,
    env: { USERPROFILE: winHome },
    statFn: () => {
      const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      throw err;
    },
  });
  assert.equal(dupCleaned.changed, true);
  assert.deepEqual(dupCleaned.removedDead, []);
  assert.deepEqual(dupCleaned.removedDuplicates, ['%USERPROFILE%\\.dotnet\\tools']);
  assert.deepEqual(dupCleaned.keptEntries, ['%USERPROFILE%\\.dotnet\\tools']);

  // When only %USERPROFILE%\.dotnet\tools is absent on disk, planDoctorFix reports noop (already clean)
  const noopPlan = await planDoctorFix(
    {
      key: 'path-hygiene:dead',
      kind: 'path-hygiene',
      hygieneKind: 'dead',
      severity: 'warn',
      title: 'PATH has 1 dead directory',
      dirs: [`${winHome}\\.dotnet\\tools`],
    },
    {
      platform: 'win32',
      homeDir: winHome,
      env: { USERPROFILE: winHome },
      statFn,
      winUserPathAdapter: {
        readUserPath: async () => ({ value: `${existingDir};%USERPROFILE%\\.dotnet\\tools`, kind: 'ExpandString' }),
        writeUserPath: async () => ({ ok: true }),
      },
    }
  );
  assert.equal(noopPlan.ok, true);
  assert.equal(noopPlan.status, 'noop');

  // Real fs.statSync path (native platform): absent ~/.dotnet/tools is kept, while file collision is pruned
  const tmpHome = makeTempDir(t);
  const realExisting = path.join(tmpHome, 'ok-bin');
  fs.mkdirSync(realExisting);
  const absentDotnet = path.join(tmpHome, '.dotnet', 'tools');
  const nativeEnv = process.platform === 'win32' ? { USERPROFILE: tmpHome } : { HOME: tmpHome };
  const nativeRaw = [realExisting, absentDotnet].join(path.delimiter);
  const fsKeep = computeCleanedUserPath(nativeRaw, {
    platform: process.platform,
    homeDir: tmpHome,
    env: nativeEnv,
  });
  assert.equal(fsKeep.changed, false);
  assert.deepEqual(fsKeep.keptEntries, [realExisting, absentDotnet]);

  fs.mkdirSync(path.join(tmpHome, '.dotnet'), { recursive: true });
  fs.writeFileSync(absentDotnet, 'file', 'utf8');
  const fsFileCollision = computeCleanedUserPath(nativeRaw, {
    platform: process.platform,
    homeDir: tmpHome,
    env: nativeEnv,
  });
  assert.equal(fsFileCollision.changed, true);
  assert.deepEqual(fsFileCollision.removedDead, [absentDotnet]);

  // Contract check: WIN_WRITE_USER_PATH_PS broadcasts WM_SETTINGCHANGE ('Environment') after verified registry write
  assert.match(WIN_WRITE_USER_PATH_PS, /SendMessageTimeout/);
  assert.match(WIN_WRITE_USER_PATH_PS, /0x001A/);
  assert.match(WIN_WRITE_USER_PATH_PS, /'Environment'/);
});

test('#737 TUI Doctor renders path-pending-restart with PATH badge and clear saved-PATH status', () => {
  const pendingItem = {
    key: 'path-hygiene:dead',
    kind: 'path-pending-restart',
    hygieneKind: 'dead',
    severity: 'info',
    fixTier: 'manual-guided',
    title: 'PATH has 1 dead directory (pending shell restart)',
    subtitle: 'pending shell restart',
    detail: '1 PATH entry does not exist on disk (e.g. C:\\GoneDir). Saved PATH is already clean; open a new terminal to load the saved PATH.',
    dirs: ['C:\\GoneDir'],
    path: 'C:\\GoneDir',
    actions: [],
  };
  const state = {
    selected: 0,
    inspectorScroll: 0,
    doctorDiagnostics: {
      items: [pendingItem],
      summary: { total: 1, errors: 0, warnings: 0, info: 1 },
    },
  };
  const master = stripAnsi(buildDoctorMasterPanel(state, 72, 16, {}).join('\n'));
  assert.match(master, /PATH/);
  assert.match(master, /\[info\]/);

  const inspector = stripAnsi(buildDoctorInspectorPanel(state, pendingItem, 72, 20, {}).join('\n'));
  assert.match(inspector, /Informational/);
  assert.match(inspector, /Saved PATH updated/);
  assert.match(inspector, /C:\\GoneDir/);
});
