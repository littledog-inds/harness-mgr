import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import { isolateProcessEnv } from '../helpers/sandbox.js';
import { runDoctorFixCli } from '../../src/cli/doctor/fix.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { planDoctorFixes, applyDoctorFix } from '../../src/doctor-fixers.js';
import { cmdRepair } from '../../src/cli/repair.js';
import { repairHostHarness } from '../../src/updater.js';
import { planLocalNpmRepair, platformDependency } from '../../src/local-npm-repair.js';

isolateProcessEnv(after, { prefix: 'hm-repair-', deleteKeys: ['HM_OFFLINE'] });
const { scanHostHarnesses } = await import('../../src/scanner.js');
const pkg = '@opencode/cli';
const version = '2.6.5';
const spec = pkg + '@' + version;
const win = process.platform === 'win32';
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const noop = () => {};

function fixture(t) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm wrapper-')));
  t.after(() => rmTemp(cwd));
  const modules = path.join(cwd, 'node_modules');
  const bin = path.join(modules, '.bin');
  const dep = path.join(modules, pkg);
  const cli = path.join(dep, 'cli.cjs');
  const activePath = path.join(bin, win ? 'opencode.cmd' : 'opencode');
  fs.mkdirSync(dep, { recursive: true });
  fs.mkdirSync(bin);
  const root = path.join(cwd, 'package.json');
  const manifest = path.join(dep, 'package.json');
  const policy = { dependencies: { [pkg]: '^' + version }, allowScripts: { [spec]: true } };
  const installed = { name: pkg, version, scripts: { postinstall: 'node ./postinstall.mjs' } };
  const lock = path.join(cwd, 'package-lock.json');
  write(root, policy);
  write(manifest, installed);
  write(lock, { lockfileVersion: 3, packages: { ['node_modules/' + pkg]: {
    version, resolved: 'https://registry.npmjs.org/@opencode/cli/-/cli-2.6.5.tgz', hasInstallScript: true,
  } } });
  const binary = ok => fs.writeFileSync(cli, [
    '#!/usr/bin/env node', "if (process.argv[2] !== '--version') process.exit(9);",
    ok ? "console.log('v2.6.5');" : "console.error('postinstall script was not run'); process.exitCode = 1;",
  ].join('\n'), { mode: 0o700 });
  binary(false);
  if (win) fs.writeFileSync(activePath, '@echo off\r\nnode "%~dp0\\..\\@opencode\\cli\\cli.cjs" %*\r\n');
  else fs.symlinkSync(cli, activePath);
  const scan = async () => (await scanHostHarnesses({
    config: {}, onlyIds: ['opencode'], discoveryRoots: { pathDirs: [bin] }, skipCacheWrite: true, cacheDir: cwd,
  })).harnesses[0];
  const h = { name: 'OpenCode', id: 'opencode', activePath, installed: true, localPackageManager: 'npm',
    npmPackage: pkg, packageDir: cwd, health: 'needs-repair', commands: ['opencode'] };
  const repair = (runCommand, opts = {}) => {
    const repairAction = planLocalNpmRepair(h);
    return repairHostHarness({ ...h, repairAction }, noop, {
      runCommand, confirmedLocalNpmRepair: repairAction?.localNpmRepair, ...opts,
    });
  };
  return { cwd, root, lock, policy, manifest, installed, modules, binary, scan, h, repair };
}

test('#1441 failed live probe offers Tier 2 only and exact read-only repair preview', async t => {
  const f = fixture(t);
  const h = await f.scan();
  assert.equal(h.health, 'needs-repair');
  assert.equal(h.repairAction?.cwd, f.cwd);
  const diag = runDoctorDiagnostics({ harnesses: [h], configFiles: [], homeDir: null, cwd: null });
  const safe = await planDoctorFixes(diag, { kindFilter: 'repair', safeOnly: true });
  assert.deepEqual(safe.planned, []);
  const { tier1, tier2 } = await planDoctorFixes(diag, { kindFilter: 'repair' });
  assert.deepEqual(tier1, []);
  assert.equal(tier2.length, 1);
  const [plan] = tier2;
  assert.equal(plan.fixTier, 'confirm-with-diff');
  assert.match(plan.previewLines.join(' '), /postinstall.*--version/);
  assert.equal((await applyDoctorFix(plan, { repairHostHarness: assert.fail })).status, 'skipped');
  const logs = [];
  t.mock.method(console, 'log', line => logs.push(line));
  const before = fs.readFileSync(f.root);
  await cmdRepair({ positional: ['opencode'], flags: new Set(['--dry-run', '--json']) }, [h], false,
    { preMutation: assert.fail, promptConfirm: assert.fail, repairHostHarness: assert.fail });
  const preview = JSON.parse(logs.at(-1));
  assert.ok(preview.planned[0].command.includes('npm rebuild ' + spec + ' --ignore-scripts=false'));
  assert.ok(preview.planned[0].command.includes(f.cwd));
  assert.deepEqual(fs.readFileSync(f.root), before);
  f.binary(true);
  assert.equal((await f.scan()).repairAction, null);
});

test('#1441 CLI needs individual confirmation before backup and dispatch, even with --yes', async t => {
  const f = fixture(t);
  const h = await f.scan();
  t.mock.method(console, 'log', noop);
  const ctx = { positional: [h.id], flags: new Set(['--yes']) };
  const deps = { preMutation: assert.fail, repairHostHarness: assert.fail, canPromptInteractively: () => false };
  await assert.rejects(cmdRepair(ctx, [h], false, deps), { code: 'CONFIRMATION_REQUIRED' });
  const prompt = q => {
    assert.ok(q.includes(spec) && q.includes('postinstall') && q.includes(f.cwd));
    return false;
  };
  await cmdRepair(ctx, [h], false, { ...deps, canPromptInteractively: () => true, promptConfirm: prompt });
  const exit = process.exitCode;
  t.after(() => { process.exitCode = exit; });
  const calls = [];
  await cmdRepair(ctx, [h], false, {
    canPromptInteractively: () => true, promptConfirm: () => { calls.push('confirm'); return true; },
    preMutation: () => calls.push('backup'),
    repairHostHarness: (_, __, opts) => { calls.push(opts.confirmedLocalNpmRepair); return { ok: true }; },
  });
  assert.deepEqual(calls, ['confirm', 'backup', h.repairAction.localNpmRepair]);
});

test('#1441 refuse missing, stale, wildcard, denied or unverifiable allowScripts and unsafe wrappers', t => {
  const f = fixture(t);
  for (const allowScripts of [undefined, [], {}, true, { [pkg]: 'true' }, { [pkg + '@*']: true },
    { [pkg + '@2.6.4']: true }, { [spec]: true, [pkg]: false }, { [pkg]: true, [spec]: false }]) {
    write(f.root, { ...f.policy, allowScripts });
    assert.equal(planLocalNpmRepair(f.h), null);
  }
  for (const override of [{ dependencies: { [pkg]: 'file:elsewhere' } }, { scripts: { install: 'unexpected' } },
    { workspaces: ['*'] }, { packageManager: 'pnpm@10' }]) {
    write(f.root, { ...f.policy, ...override });
    assert.equal(planLocalNpmRepair(f.h), null);
  }
  fs.writeFileSync(f.root, '{');
  assert.equal(planLocalNpmRepair(f.h), null);
  write(f.root, f.policy);
  write(f.lock, { packages: {} });
  assert.equal(planLocalNpmRepair(f.h), null);
  fs.unlinkSync(f.lock);
  write(f.root, { ...f.policy, allowScripts: { [pkg]: true } });
  assert.ok(planLocalNpmRepair(f.h));
  for (const override of [{ activePath: process.execPath }, { localPackageManager: 'pnpm' }, { id: 'custom' }]) {
    assert.equal(planLocalNpmRepair({ ...f.h, ...override }), null);
  }
  const alias = path.join(f.cwd, 'linked');
  fs.symlinkSync(f.cwd, alias, win ? 'junction' : 'dir');
  assert.equal(planLocalNpmRepair({ ...f.h, packageDir: alias }), null);
  fs.unlinkSync(alias);
  fs.writeFileSync(path.join(f.cwd, '.npmrc'), 'ignore-scripts=true');
  assert.equal(planLocalNpmRepair(f.h), null);
});

test('#1441 recheck trust after confirmation and require a successful live --version', async t => {
  const f = fixture(t);
  const action = planLocalNpmRepair(f.h);
  const h = { ...f.h, repairAction: action };
  assert.equal((await repairHostHarness(h, noop, { runCommand: assert.fail })).ok, false);
  const opts = { runCommand: assert.fail, confirmedLocalNpmRepair: action.localNpmRepair };
  assert.equal((await repairHostHarness(h, noop, { ...opts, safeOnly: true })).ok, false);
  write(f.root, { ...f.policy, allowScripts: {} });
  assert.equal((await repairHostHarness(h, noop, opts)).ok, false);
  write(f.root, f.policy);
  const failed = await f.repair(() => ({ ok: true }));
  assert.match(failed.error, /--version/);
  const success = await f.repair((cmd, args, options) => {
    assert.ok(path.isAbsolute(cmd));
    assert.deepEqual(args, ['rebuild', spec, '--ignore-scripts=false']);
    assert.equal(options.cwd, f.cwd);
    assert.equal(options.shell, false);
    f.binary(true);
    return { ok: true };
  });
  assert.equal(success.afterVersion, version);
  assert.equal((await f.repair(() => ({ ok: false }))).ok, false);
});

test('#1441 restore a missing host package without enabling scripts for the whole install', async t => {
  for (const [platform, osName, arch] of [['linux', 'linux', 'x64'], ['wsl', 'linux', 'arm64'],
    ['darwin', 'darwin', 'arm64'], ['win32', 'windows', 'arm64'], ['win32', 'windows', 'x64']]) {
    const name = pkg + '-' + osName + '-' + arch;
    assert.equal(platformDependency({ [name]: version }, platform, arch), name);
    assert.equal(platformDependency({ ['../' + name]: version }, platform, arch), undefined);
  }
  const f = fixture(t);
  const name = pkg + '-' + (win ? 'windows' : process.platform) + '-' + process.arch;
  write(f.manifest, { ...f.installed, optionalDependencies: { [name]: version } });
  assert.match(planLocalNpmRepair(f.h).label, /npm install --ignore-scripts --include=optional then npm rebuild/);
  const calls = [];
  const result = await f.repair((cmd, args) => {
    calls.push(args[0]);
    if (args[0] === 'install') {
      const dir = path.join(f.modules, name);
      fs.mkdirSync(dir);
      write(path.join(dir, 'package.json'), { name, version });
    } else f.binary(true);
    return { ok: true };
  });
  assert.deepEqual(calls, ['install', 'rebuild']);
  assert.equal(result.ok, true);
});

test('#1441 Doctor passes individual approval through to a real npm rebuild and live probe', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(path.dirname(f.manifest), 'postinstall.mjs'), [
    "import fs from 'node:fs';",
    "fs.writeFileSync('cli.cjs', '#!/usr/bin/env node\\nconsole.log(\\'v2.6.5\\');\\n');",
  ].join('\n'), { mode: 0o600 });
  const h = await f.scan();
  const item = { key: 'repair:opencode', kind: 'repair', harness: h };
  const { tier2 } = await planDoctorFixes({ items: [item] });
  const result = await applyDoctorFix(tier2[0], {
    confirmLocalNpmRepair: true, repairHostHarness, deferPostVerify: true,
  });
  assert.equal(result.status, 'applied', result.error);
  assert.equal((await f.scan()).health, 'ok');
});

test('#1441 a changed postinstall after optional install cannot inherit approval', async t => {
  const f = fixture(t);
  const name = pkg + '-' + (win ? 'windows' : process.platform) + '-' + process.arch;
  const installed = { ...f.installed, optionalDependencies: { [name]: version } };
  write(f.manifest, installed);
  const calls = [];
  const res = await f.repair((cmd, args) => {
    calls.push(args[0]);
    const dir = path.join(f.modules, name);
    fs.mkdirSync(dir);
    write(path.join(dir, 'package.json'), { name, version });
    write(f.manifest, { ...installed, scripts: { postinstall: 'node changed.mjs' } });
    return { ok: true };
  });
  assert.deepEqual(calls, ['install']);
  assert.equal(res.ok, false);
});

test('#1441 Doctor --yes never grants script consent, including an explicit repair filter', async t => {
  const f = fixture(t);
  const h = await f.scan();
  const item = { key: 'repair:opencode', kind: 'repair', harness: h };
  const exit = process.exitCode;
  t.after(() => { process.exitCode = exit; });
  const logs = [];
  t.mock.method(console, 'log', line => logs.push(line));
  for (const kindFilter of [null, 'repair']) {
    await runDoctorFixCli({ flags: new Set(['--yes', '--json']), promptConfirm: assert.fail }, {
      diagnostics: { items: [item] }, harnesses: [h], targetCwd: f.cwd, effectiveFormat: 'json',
      assumeYes: true, kindFilter, runCommand: assert.fail,
    });
    const output = JSON.parse(logs.at(-1));
    assert.deepEqual(output.applied, []);
    assert.match(output.skipped[0].reason, /postinstall/);
  }
});

test('#1441 mixed --all skips unconfirmed scripts but backs up and repairs other targets', async t => {
  const f = fixture(t);
  const h = await f.scan();
  const other = { id: 'hermes', name: 'Hermes', installed: true, health: 'needs-repair',
    repairAction: { cmd: 'hermes', args: ['pm', 'repair'] } };
  const exit = process.exitCode;
  t.after(() => { process.exitCode = exit; });
  const logs = [];
  t.mock.method(console, 'log', line => logs.push(line));
  for (const flags of [['--all', '--json'], ['--all', '--ci'], ['--all']]) {
    const calls = [];
    await cmdRepair({ flags: new Set(flags), positional: [] }, [h, other], false, {
      canPromptInteractively: () => true, promptConfirm: flags.length > 1 ? assert.fail : () => false,
      preMutation: (_, __, ids) => assert.deepEqual(ids, ['hermes']),
      repairHostHarness: target => { calls.push(target.id); return { ok: true }; },
    });
    assert.deepEqual(calls, ['hermes']);
    if (flags.includes('--json')) assert.equal(JSON.parse(logs.at(-1)).skipped[0].id, h.id);
    else assert.match(logs.at(-1), /Skipped OpenCode/);
  }
});

test('#1441 Installed routes one repair to Doctor and keeps the selected batch on the update path', async t => {
  const { runBatchHarnessUpdates } = await import('../../src/tui/batch-update.js');
  const { buildHostUpdateMenuAction } = await import('../../src/tui/update-gating.js');
  const { handleInstalledTabKeypress } = await import('../../src/tui/keypress/installed-tab.js');
  const { createDoctorBatchActions } = await import('../../src/tui/actions/doctor-batch.js');
  const f = fixture(t);
  const h = await f.scan();
  const items = [];
  const state = { harnesses: [h] };
  const actions = { confirmApplyDoctorItemFix: item => items.push(item) };
  const core = { render: noop, runInModal: assert.fail, getActiveItem: () => h };
  await buildHostUpdateMenuAction({ item: h, ...core, ...actions }).run();
  await handleInstalledTabKeypress({ state, services: {}, core, actions }, 'u', {});
  assert.deepEqual(items.map(item => item.key), ['repair:opencode', 'repair:opencode']);
  const calls = [];
  await runBatchHarnessUpdates({ items: [h], state, render: noop, onLine: noop, allowRepair: true,
    repairHostHarness: assert.fail, updateHostHarness: target => { calls.push(target.id); return { ok: true }; },
  });
  assert.deepEqual(calls, ['opencode']);
  const notices = [];
  const doctor = createDoctorBatchActions({ state, core: { ...core, setNotice: (_, msg) => notices.push(msg) } });
  await doctor.confirmApplySelectedDoctorBatch([items[0]]);
  assert.match(notices[0], /postinstall individually/);
  assert.equal(state.confirm, undefined);
});

test('#1441 Linux chooses the matching libc package and reports missing optional installs', async t => {
  const generic = pkg + '-linux-x64';
  const optional = { [generic]: version, [generic + '-musl']: version, [generic + '-gnu']: version };
  for (const libc of ['musl', 'gnu']) {
    assert.equal(platformDependency(optional, 'linux', 'x64', libc), generic + '-' + libc);
  }
  const f = fixture(t);
  const name = pkg + '-' + (win ? 'windows' : process.platform) + '-' + process.arch;
  write(f.manifest, { ...f.installed, optionalDependencies: { [name]: version } });
  const res = await f.repair(() => ({ ok: true }));
  assert.match(res.error, /still missing/);
});

test('#1441 --all needs consent if every target requires a prompt, but respects explicit cancellation', async t => {
  const h = await fixture(t).scan();
  const deps = { preMutation: assert.fail, repairHostHarness: assert.fail, canPromptInteractively: () => true };
  t.mock.method(console, 'log', noop);
  for (const flag of ['--ci', '--json']) {
    await assert.rejects(cmdRepair({ flags: new Set(['--all', flag]), positional: [] }, [h], false, deps),
      { code: 'CONFIRMATION_REQUIRED', exitCode: 2 });
  }
  await cmdRepair({ flags: new Set(['--all']), positional: [] }, [h], false, { ...deps, promptConfirm: () => false });
});

test('#1441 libc detection avoids system reports for generic packages and caches the first report', t => {
  const pkgName = pkg + '-linux-arm64';
  const previous = process.report.excludeNetwork;
  const report = t.mock.method(process.report, 'getReport', () => {
    if (typeof previous === 'boolean') assert.equal(process.report.excludeNetwork, true);
    return { header: { glibcVersionRuntime: '2.39' } };
  });
  assert.equal(platformDependency({ [pkgName]: version }, 'linux', 'arm64'), pkgName);
  assert.equal(report.mock.callCount(), 0);
  const gnu = pkgName + '-gnu';
  for (const platform of ['linux', 'wsl']) assert.equal(platformDependency({ [gnu]: version }, platform, 'arm64'), gnu);
  assert.equal(report.mock.callCount(), 1);
  assert.equal(process.report.excludeNetwork, previous);
});
