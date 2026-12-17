import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';

import {
  buildNpmAllowScriptsRemediation,
  approveAndRebuildNpmScripts,
} from '../../src/updater.js';
import { checkNpmAllowScriptsHygiene, runDoctorDiagnostics } from '../../src/doctor.js';
import { planDoctorFix, applyDoctorFix } from '../../src/doctor-fixers.js';
import { resolveStandaloneInstallerCommand } from '../../src/utilities.js';
import {
  readPrefixLockfileWithHidden,
  checkHiddenLockfileAgreement,
  findInstalledVersionsInLockfile,
  formatUnpinnedApprovalError,
} from '../../src/npm-lockfile-verify.js';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-734-tests-'));
const ISOLATED_HOME = path.join(TMP_ROOT, 'isolated-home');
fs.mkdirSync(ISOLATED_HOME, { recursive: true });

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function makePrefix(label) {
  const dir = path.join(TMP_ROOT, `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function createMockSpawnSequence(steps = []) {
  const calls = [];
  let idx = 0;
  const spawnFn = (cmd, args, opts) => {
    calls.push({ cmd, args: [...args], opts: { ...opts } });
    const step = steps[idx++] || { code: 0 };
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      try {
        if (typeof step.onRun === 'function') step.onRun(cmd, args, opts);
      } catch {
        // Test hook cleanup; mock step still resolves its configured exit code.
      }
      if (step.stdout) child.stdout.emit('data', Buffer.from(step.stdout, 'utf8'));
      if (step.stderr) child.stderr.emit('data', Buffer.from(step.stderr, 'utf8'));
      child.emit('close', step.code ?? 0, null);
    });
    return child;
  };
  return { calls, spawnFn };
}

function makeOpencodeHarness(prefixDir) {
  return {
    id: 'opencode',
    name: 'OpenCode',
    installed: true,
    source: 'local npm (@opencode/cli)',
    localPackageManager: 'npm',
    packageDir: prefixDir,
    updateAction: { cmd: 'npm', args: ['install', '@opencode/cli@latest'], cwd: prefixDir },
  };
}

function populateOpencodePrefix(prefixDir, {
  installedVersion = '2.5.1',
  allowScripts = { '@opencode/cli@2.5.0': true },
  rootLock = true,
  hiddenLock = false,
  hiddenLockVersion = installedVersion,
  hiddenResolved = `https://registry.npmjs.org/@opencode/cli/-/cli-${hiddenLockVersion}.tgz`,
  rootResolved = `https://registry.npmjs.org/@opencode/cli/-/cli-${installedVersion}.tgz`,
} = {}) {
  writeJson(path.join(prefixDir, 'package.json'), {
    name: 'opencode2',
    private: true,
    dependencies: { '@opencode/cli': `^${installedVersion}` },
    allowScripts,
  });
  writeJson(path.join(prefixDir, 'node_modules', '@opencode', 'cli', 'package.json'), {
    name: '@opencode/cli',
    version: installedVersion,
    scripts: { postinstall: 'node ./postinstall.mjs' },
  });
  if (rootLock) {
    writeJson(path.join(prefixDir, 'package-lock.json'), {
      name: 'opencode2',
      lockfileVersion: 3,
      packages: {
        '': { name: 'opencode2', dependencies: { '@opencode/cli': `^${installedVersion}` } },
        'node_modules/@opencode/cli': {
          version: installedVersion,
          ...(rootResolved ? { resolved: rootResolved } : {}),
          hasInstallScript: true,
        },
      },
    });
  }
  if (hiddenLock) {
    writeJson(path.join(prefixDir, 'node_modules', '.package-lock.json'), {
      name: 'opencode2',
      lockfileVersion: 3,
      packages: {
        'node_modules/@opencode/cli': {
          version: hiddenLockVersion,
          ...(hiddenResolved ? { resolved: hiddenResolved } : {}),
          hasInstallScript: true,
        },
      },
    });
  }
}

test('#734: hidden lockfile fallback (node_modules/.package-lock.json) enables Doctor detection, planning, and approval when root package-lock.json is absent (--no-package-lock)', async () => {
  const prefix = makePrefix('hidden-only');
  populateOpencodePrefix(prefix, { rootLock: false, hiddenLock: true });

  // Also works when harness provenance relies on disk lockfile fallback (no localPackageManager/source metadata)
  const check = checkNpmAllowScriptsHygiene([{ id: 'opencode', name: 'OpenCode', packageDir: prefix }]);
  assert.equal(check.items.length, 1);
  const item = check.items[0];
  assert.equal(item.kind, 'npm-allow-scripts');
  assert.equal(item.title, 'OpenCode: stale allowScripts pin (@opencode/cli@2.5.1)');
  assert.equal(item.subtitle, '2.5.0 -> 2.5.1');
  assert.equal(item.npmAllowScripts.canAutoFix, true);
  assert.deepEqual(item.npmAllowScripts.stalePins, ['@opencode/cli@2.5.0']);
  assert.ok(item.npmAllowScripts.commands[0].includes('install-scripts approve --allow-scripts-pin=true @opencode/cli@2.5.1'));

  const plan = await planDoctorFix(item);
  assert.equal(plan.ok, true);
  assert.equal(plan.status, 'planned');
  assert.ok(
    plan.previewLines.some((l) => l.includes('Policy:  replace @opencode/cli@2.5.0 -> @opencode/cli@2.5.1 in package.json#allowScripts')),
    `Expected stale-pin Policy preview line, got:\n${plan.previewLines.join('\n')}`
  );

  const mock = createMockSpawnSequence([
    {
      code: 0,
      stdout: 'Approved @opencode/cli:\n  removed-stale @opencode/cli@2.5.0\n  added @opencode/cli@2.5.1\n',
      onRun: () => {
        const pkgPath = path.join(prefix, 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        pkg.allowScripts = { '@opencode/cli@2.5.1': true };
        writeJson(pkgPath, pkg);
      },
    },
  ]);
  const res = await approveAndRebuildNpmScripts({
    specs: ['@opencode/cli@2.5.1'],
    prefixDir: prefix,
    spawnFn: mock.spawnFn,
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(mock.calls.length, 1);
});

test('#734: unreadable root package-lock.json or npm-shrinkwrap.json fails closed and NEVER falls back to node_modules/.package-lock.json', async () => {
  for (const rootFile of ['npm-shrinkwrap.json', 'package-lock.json']) {
    const prefix = makePrefix(`fail-closed-${rootFile.replace(/\./g, '-')}`);
    populateOpencodePrefix(prefix, { rootLock: false, hiddenLock: true });
    fs.writeFileSync(path.join(prefix, rootFile), '{ not valid json', 'utf8');

    const check = checkNpmAllowScriptsHygiene([makeOpencodeHarness(prefix)]);
    assert.equal(check.items.length, 1);
    assert.equal(check.items[0].npmAllowScripts.canAutoFix, false, `must fail closed when ${rootFile} is unreadable`);

    const mock = createMockSpawnSequence();
    const res = await approveAndRebuildNpmScripts({
      specs: ['@opencode/cli@2.5.1'],
      prefixDir: prefix,
      spawnFn: mock.spawnFn,
    });
    assert.equal(res.ok, false);
    assert.equal(res.step, 'verify');
    assert.equal(mock.calls.length, 0);
  }
});

test('#734: stale or unpinnable node_modules/.package-lock.json alongside valid root package-lock.json withholds auto-fix with actionable npm install guidance', async () => {
  // Case 1: hidden lockfile still at stale version 2.5.0 while root package-lock.json is 2.5.1
  const staleHidden = makePrefix('stale-hidden');
  populateOpencodePrefix(staleHidden, {
    rootLock: true,
    hiddenLock: true,
    installedVersion: '2.5.1',
    hiddenLockVersion: '2.5.0',
  });

  const diagStale = checkNpmAllowScriptsHygiene([makeOpencodeHarness(staleHidden)]);
  assert.equal(diagStale.items.length, 1);
  const itemStale = diagStale.items[0];
  assert.equal(itemStale.npmAllowScripts.canAutoFix, false);
  assert.match(itemStale.npmAllowScripts.withheldReason || '', /node_modules\/\.package-lock\.json/);
  assert.match(itemStale.npmAllowScripts.withheldReason || '', /npm install/);

  const remStale = buildNpmAllowScriptsRemediation(
    [{ pkgName: '@opencode/cli', version: '2.5.1', spec: '@opencode/cli@2.5.1' }],
    staleHidden
  );
  assert.equal(remStale.canRunInPrefix, false);
  assert.deepEqual(remStale.commands, []);
  assert.match(remStale.withheldReason || '', /node_modules\/\.package-lock\.json/);
  assert.match(remStale.withheldReason || '', /npm install/);

  // planDoctorFix preserves remediation.withheldReason even if an item arrives without canAutoFix: false
  const planStale = await planDoctorFix({
    ...itemStale,
    npmAllowScripts: { ...itemStale.npmAllowScripts, canAutoFix: true, withheldReason: undefined },
  });
  assert.equal(planStale.status, 'skipped');
  assert.match(planStale.reason || '', /node_modules\/\.package-lock\.json/);
  assert.match(planStale.reason || '', /npm install/);

  const mock = createMockSpawnSequence();
  const approveRes = await approveAndRebuildNpmScripts({
    specs: ['@opencode/cli@2.5.1'],
    prefixDir: staleHidden,
    spawnFn: mock.spawnFn,
  });
  assert.equal(approveRes.ok, false);
  assert.equal(approveRes.step, 'verify');
  assert.equal(mock.calls.length, 0);
  assert.match(approveRes.error || '', /node_modules\/\.package-lock\.json/);
  assert.match(approveRes.error || '', /npm install/);

  // Case 2: hidden lockfile matches version 2.5.1 but lacks `resolved` URL
  const missingResolved = makePrefix('hidden-no-resolved');
  populateOpencodePrefix(missingResolved, {
    rootLock: true,
    hiddenLock: true,
    installedVersion: '2.5.1',
    hiddenLockVersion: '2.5.1',
    hiddenResolved: null,
  });
  const diagNoRes = checkNpmAllowScriptsHygiene([makeOpencodeHarness(missingResolved)]);
  assert.equal(diagNoRes.items.length, 1);
  assert.equal(diagNoRes.items[0].npmAllowScripts.canAutoFix, false);
  assert.match(diagNoRes.items[0].npmAllowScripts.withheldReason || '', /npm install/);
});

test('#734: symlinked node_modules/.package-lock.json pointing outside prefix is rejected fail-closed', { skip: process.platform === 'win32' }, async () => {
  const prefix = makePrefix('symlink-hidden');
  populateOpencodePrefix(prefix, { rootLock: true, hiddenLock: false });
  const outsideLock = path.join(TMP_ROOT, `outside-hidden-${Date.now()}.json`);
  writeJson(outsideLock, {
    name: 'opencode2',
    lockfileVersion: 3,
    packages: {
      'node_modules/@opencode/cli': {
        version: '2.5.1',
        resolved: 'https://registry.npmjs.org/@opencode/cli/-/cli-2.5.1.tgz',
        hasInstallScript: true,
      },
    },
  });
  fs.symlinkSync(outsideLock, path.join(prefix, 'node_modules', '.package-lock.json'));

  const diag = checkNpmAllowScriptsHygiene([makeOpencodeHarness(prefix)]);
  assert.equal(diag.items.length, 1);
  assert.equal(diag.items[0].npmAllowScripts.canAutoFix, false);

  const mock = createMockSpawnSequence();
  const res = await approveAndRebuildNpmScripts({
    specs: ['@opencode/cli@2.5.1'],
    prefixDir: prefix,
    spawnFn: mock.spawnFn,
  });
  assert.equal(res.ok, false);
  assert.equal(res.step, 'verify');
  assert.equal(mock.calls.length, 0);
});

test('#734: unpinned npm fallback with missing resolved URL warning rolls back and reports npm install refresh guidance', async () => {
  const prefix = makePrefix('unpinned-hint');
  populateOpencodePrefix(prefix, { rootLock: true, hiddenLock: false });

  const mock = createMockSpawnSequence([
    {
      code: 0,
      stdout: 'Approved @opencode/cli:\n  removed-pinned-allow @opencode/cli@2.5.0\n  added @opencode/cli\n',
      stderr:
        'npm warn install-scripts @opencode/cli: approved by name (all versions) because its package-lock.json entry has no "resolved" URL, so npm can\'t pin a specific version. Run `npm install` to refresh the lockfile and enable pinning.\n',
      onRun: () => {
        const pkgPath = path.join(prefix, 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        pkg.allowScripts = { '@opencode/cli': true };
        writeJson(pkgPath, pkg);
      },
    },
  ]);

  const res = await approveAndRebuildNpmScripts({
    specs: ['@opencode/cli@2.5.1'],
    prefixDir: prefix,
    spawnFn: mock.spawnFn,
  });
  assert.equal(res.ok, false);
  assert.equal(res.step, 'approve');
  assert.match(res.error || '', /node_modules\/\.package-lock\.json/);
  assert.match(res.error || '', /Run `npm install` in/);
  assert.match(res.error || '', /Restored prior package\.json policy/);

  // Prior stale pin restored cleanly (unpinned write rolled back)
  const afterPkg = JSON.parse(fs.readFileSync(path.join(prefix, 'package.json'), 'utf8'));
  assert.deepEqual(afterPkg.allowScripts, { '@opencode/cli@2.5.0': true });

  // Direct unit check of formatUnpinnedApprovalError with and without npm's resolved-URL warning
  const genericMsg = formatUnpinnedApprovalError('esbuild', 'esbuild@0.25.0', ['Approved esbuild'], prefix, '');
  assert.equal(genericMsg, 'Refused: npm wrote an unpinned allowScripts entry for esbuild instead of pinning esbuild@0.25.0.');
});

test('#734: live installed sibling pin is NOT mislabeled as stale, and Doctor plan preview includes both targets', async () => {
  const prefix = makePrefix('live-sibling');
  writeJson(path.join(prefix, 'package.json'), {
    name: 'dual-wrapper',
    private: true,
    dependencies: { esbuild: '^0.25.0', helper: '^1.0.0' },
    allowScripts: { 'esbuild@0.24.0': true },
  });
  writeJson(path.join(prefix, 'node_modules', 'esbuild', 'package.json'), {
    name: 'esbuild',
    version: '0.25.0',
    scripts: { postinstall: 'node install.js' },
  });
  writeJson(path.join(prefix, 'node_modules', 'helper', 'package.json'), {
    name: 'helper',
    version: '1.0.0',
  });
  writeJson(path.join(prefix, 'node_modules', 'helper', 'node_modules', 'esbuild', 'package.json'), {
    name: 'esbuild',
    version: '0.24.0',
    scripts: { postinstall: 'node install.js' },
  });
  writeJson(path.join(prefix, 'package-lock.json'), {
    name: 'dual-wrapper',
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { esbuild: '^0.25.0', helper: '^1.0.0' } },
      'node_modules/esbuild': {
        version: '0.25.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz',
        hasInstallScript: true,
      },
      'node_modules/helper': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/helper/-/helper-1.0.0.tgz',
      },
      'node_modules/helper/node_modules/esbuild': {
        version: '0.24.0',
        resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.24.0.tgz',
        hasInstallScript: true,
      },
    },
  });

  const check = checkNpmAllowScriptsHygiene([
    { id: 'dual', name: 'Dual', source: 'local npm (esbuild)', localPackageManager: 'npm', packageDir: prefix },
  ]);
  assert.equal(check.items.length, 1);
  const item = check.items[0];
  assert.deepEqual(item.npmAllowScripts.stalePins, [], 'installed sibling esbuild@0.24.0 must not be labeled stale');
  assert.equal(item.title, 'Dual: blocked install scripts (esbuild@0.25.0)');

  const plan = await planDoctorFix(item);
  assert.equal(plan.status, 'planned');
  const cmdLine = plan.previewLines.find((l) => l.startsWith('Command:'));
  assert.ok(cmdLine, 'previewLines must include Command:');
  assert.ok(cmdLine.includes('esbuild@0.25.0') && cmdLine.includes('esbuild@0.24.0'), `Command preview must include live sibling pin, got: ${cmdLine}`);
});

test('#734: multiple stale pins display all stale versions in Doctor subtitle and policy preview', async () => {
  const prefix = makePrefix('multi-stale');
  populateOpencodePrefix(prefix, {
    installedVersion: '2.5.1',
    allowScripts: { '@opencode/cli@2.4.5': true, '@opencode/cli@2.5.0': true },
    rootLock: true,
  });

  const diag = runDoctorDiagnostics({
    harnesses: [makeOpencodeHarness(prefix)],
    configFiles: [],
    pathEnv: '',
    homeDir: ISOLATED_HOME,
  });
  const item = diag.items.find((it) => it.kind === 'npm-allow-scripts');
  assert.ok(item);
  assert.deepEqual(item.npmAllowScripts.stalePins, ['@opencode/cli@2.4.5', '@opencode/cli@2.5.0']);
  assert.equal(item.subtitle, '2.4.5, 2.5.0 -> 2.5.1');

  const plan = await planDoctorFix(item);
  assert.equal(plan.status, 'planned');
  assert.ok(
    plan.previewLines.some((l) =>
      l.includes('Policy:  replace @opencode/cli@2.4.5, @opencode/cli@2.5.0 -> @opencode/cli@2.5.1 in package.json#allowScripts')
    )
  );
});

test('#734: cross-platform plan quoting (win32 vs posix), WSL UNC refusal, and resolveStandaloneInstallerCommand platform respect', async () => {
  const prefix = makePrefix('xplat-quote');
  populateOpencodePrefix(prefix, { rootLock: true });
  const check = checkNpmAllowScriptsHygiene([makeOpencodeHarness(prefix)]);
  const item = check.items[0];

  const winPlan = await planDoctorFix(item, { platform: 'win32' });
  const posixPlan = await planDoctorFix(item, { platform: 'linux' });
  assert.equal(winPlan.status, 'planned');
  assert.equal(posixPlan.status, 'planned');
  assert.ok(winPlan.commands[0].includes(`--prefix '${prefix.replace(/'/g, "''")}'`));
  assert.ok(posixPlan.commands[0].includes(`--prefix '${prefix.replace(/'/g, "'\\''")}'`));

  // WSL UNC prefix must be refused
  const uncPlan = await planDoctorFix({
    ...item,
    npmAllowScripts: { ...item.npmAllowScripts, prefixDir: '\\\\wsl$\\Ubuntu\\home\\user\\opencode2' },
  });
  assert.equal(uncPlan.ok, false);
  assert.equal(uncPlan.status, 'failed');
  assert.match(uncPlan.error || '', /remote\/UNC\/WSL/i);

  // resolveStandaloneInstallerCommand honors explicit platform + fs options cleanly
  const binDir = path.join(TMP_ROOT, 'fake-win-npm');
  const fakeNpmCmd = path.join(binDir, 'npm.cmd');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(fakeNpmCmd, '@echo off\r\n', 'utf8');
  const resolved = resolveStandaloneInstallerCommand('npm', {
    platform: 'win32',
    pathEnv: binDir,
    cwd: prefix,
    processCwd: prefix,
    homeDir: ISOLATED_HOME,
    tmpDir: TMP_ROOT,
  });
  assert.equal(resolved.ok, true, resolved.error);
  assert.equal(resolved.path, fakeNpmCmd);
});

test('#734: pure helpers readPrefixLockfileWithHidden, checkHiddenLockfileAgreement, and findInstalledVersionsInLockfile handle edge cases', () => {
  const resMissing = readPrefixLockfileWithHidden(TMP_ROOT, () => ({ ok: false, reason: 'missing' }), 1024);
  assert.equal(resMissing.ok, false);
  assert.equal(resMissing.reason, 'missing-lockfile');

  const agreeNoHidden = checkHiddenLockfileAgreement(
    { isHiddenLockfile: false, hiddenPackages: null, hiddenLockfileError: null },
    'node_modules/@opencode/cli',
    '@opencode/cli',
    '2.5.1',
    () => true,
    () => '@opencode/cli'
  );
  assert.deepEqual(agreeNoHidden, { ok: true });

  const versions = findInstalledVersionsInLockfile(
    {
      'node_modules/@opencode/cli': { version: '2.5.1' },
      'node_modules/a/node_modules/@opencode/cli': { version: '2.5.0', inBundle: true },
      'node_modules/b/node_modules/@opencode/cli': { version: '2.4.0', link: true },
    },
    '@opencode/cli',
    () => '@opencode/cli'
  );
  assert.deepEqual([...versions], ['2.5.1']);
});

// Detect whether local npm supports `install-scripts` (npm >= 11.20) for real-npm integration verification
function hasNpmInstallScriptsSupport() {
  const probe = spawnSync('npm', ['--version'], { encoding: 'utf8', shell: false, windowsHide: true });
  if (probe.status !== 0 || !probe.stdout) return false;
  const m = probe.stdout.trim().match(/^(\d+)\.(\d+)\./);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 11 || (major === 11 && minor >= 20);
}

test(
  '#734 integration: real npm 11.20+ approves stale @opencode/cli@2.5.0 -> 2.5.1 pin (both root+hidden and hidden-only lockfiles) and clears Doctor finding',
  { skip: !hasNpmInstallScriptsSupport() },
  async () => {
    for (const rootLock of [true, false]) {
      const prefix = makePrefix(rootLock ? 'real-npm-both' : 'real-npm-hidden-only');
      populateOpencodePrefix(prefix, { rootLock, hiddenLock: true });

      const before = checkNpmAllowScriptsHygiene([makeOpencodeHarness(prefix)]);
      assert.equal(before.items.length, 1);
      assert.equal(before.items[0].npmAllowScripts.canAutoFix, true);

      const plan = await planDoctorFix(before.items[0]);
      assert.equal(plan.status, 'planned');

      const applied = await applyDoctorFix(plan);
      assert.equal(applied.ok, true, applied.error);
      assert.equal(applied.status, 'applied');

      const pkgAfter = JSON.parse(fs.readFileSync(path.join(prefix, 'package.json'), 'utf8'));
      assert.deepEqual(pkgAfter.allowScripts, { '@opencode/cli@2.5.1': true });

      const after = checkNpmAllowScriptsHygiene([makeOpencodeHarness(prefix)]);
      assert.equal(after.items.length, 0, 'Doctor finding must be cleared after stale-pin approval');
    }
  }
);
