import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import { updateHostHarness, approveAndRebuildNpmScripts } from '../../src/updater.js';
import { scanHostHarnesses, applyCachedProbeFallback } from '../../src/scanner.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { handleBlockedInstallScriptsCli } from '../../src/cli/packages.js';
import { formatUpdateResultRecord } from '../../src/cli/update-plan.js';
import { trackNpmBlocks, localNpmProbePath } from '../../src/local-npm-update.js';
import { runBatchHarnessUpdates } from '../../src/tui/batch-update.js';
import { RunModalController } from '../../src/tui/run-modal-controller.js';
import { handleRunModalKeypress } from '../../src/tui/keypress/run-modal.js';
import { formatLogModalOutcomeBanner } from '../../src/tui/modals.js';
import { stripAnsi } from '../../src/ansi.js';

const windows = process.platform === 'win32';
const pkg = '@opencode/cli';
const spec = pkg + '@2.6.4';
const oldPin = pkg + '@2.6.1';
const header = 'npm warn install-scripts 1 package had install scripts blocked because they are not covered by allowScripts:';
const entry = `npm warn install-scripts   ${spec} (postinstall: node ./postinstall.mjs)`;
const warning = [header, entry, 'npm warn install-scripts', 'npm warn install-scripts Run npm install-scripts ls to review.'].join('\r\n');
const advisory = warning.replace('had install scripts blocked because they are not', 'has install scripts not yet');
const noop = () => {};

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm 1298-'));
  t.after(() => rmTemp(dir));
  const bin = path.join(dir, 'node_modules', '.bin');
  const dep = path.join(dir, 'node_modules', pkg);
  fs.mkdirSync(dep, { recursive: true });
  fs.mkdirSync(bin);
  const manifest = path.join(dir, 'package.json');
  const cli = path.join(dep, 'cli.cjs');
  const activePath = path.join(bin, windows ? 'opencode.cmd' : 'opencode');
  const npm = path.join(dir, 'npm-cli.js');
  const writeJson = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj), { mode: 0o600 });
  const setPin = pin => writeJson(manifest, { name: 'wrapper', dependencies: { [pkg]: '^2.6.4' }, allowScripts: { [pin]: true } });
  setPin(oldPin);
  writeJson(path.join(dep, 'package.json'), { name: pkg, version: '2.6.4', scripts: { postinstall: 'node ./postinstall.mjs' } });
  writeJson(path.join(dir, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: { ['node_modules/' + pkg]: { version: '2.6.4', resolved: 'https://registry.npmjs.org/@opencode/cli/-/cli-2.6.4.tgz', hasInstallScript: true } },
  });
  const binary = (text, code = 0) => fs.writeFileSync(cli, [
    '#!/usr/bin/env node',
    "if (process.argv[2] !== '--version') process.exit(9);",
    `console.log(${JSON.stringify(text)}); process.exitCode = ${code};`,
  ].join('\n'), { mode: 0o700 });
  binary('Windows cannot run this application', 1);
  if (windows) fs.writeFileSync(activePath, '@echo off\r\nnode "%~dp0\\..\\@opencode\\cli\\cli.cjs" %*\r\n');
  else fs.symlinkSync(cli, activePath);
  const harness = {
    name: 'OpenCode', id: 'opencode', activePath, packageDir: dir, installed: true, localPackageManager: 'npm',
    updateAction: { cmd: process.execPath, args: [npm, 'install', pkg + '@latest'], cwd: dir },
  };
  const update = (output = warning, stream = 'stderr', code = 0, extraArgs = []) => {
    fs.writeFileSync(npm, `process.${stream}.write(${JSON.stringify(output)}); process.exitCode = ${code};`);
    return updateHostHarness({ ...harness, updateAction: {
      ...harness.updateAction, args: [...harness.updateAction.args, ...extraArgs],
    } }, noop);
  };
  return { dir, bin, activePath, harness, cli, binary, setPin, update };
}

test('#1298 exit 0 with a real npm 12 block stays incomplete even with a working binary', async t => {
  const f = fixture(t);
  f.binary('v2.6.4');
  const res = await f.update();
  assert.equal(res.ok, false);
  assert.equal(res.code, 0);
  assert.equal(res.failureReason, 'npm-scripts-blocked');
  assert.match(res.failureHint, /allowScripts/);
  const record = formatUpdateResultRecord(f.harness, res, res.ok);
  assert.equal(record.ok, false);
  assert.equal(record.hasBlockedInstallScripts, true);
  assert.equal(record.blockedInstallScripts[0].spec, spec);
  assert.equal(record.remediationCommands.length, 2);
  assert.ok(record.remediationCommands[0].endsWith('install-scripts approve --allow-scripts-pin=true ' + spec));
  assert.ok(record.remediationCommands[1].endsWith('rebuild ' + spec));
  for (const cmd of record.remediationCommands) assert.ok(cmd.includes(f.dir));
  const logs = [];
  const opts = { canPrompt: () => true, log: line => logs.push(line), approveAndRebuildFn: assert.fail };
  for (const flags of [new Set(['--json']), new Set(['--yes', '--no-input']), new Set()]) {
    const outcome = await handleBlockedInstallScriptsCli(res, { flags }, {
      ...opts, promptConfirmFn: q => {
        assert.equal(flags.size, 0);
        assert.match(q, /npm rebuild.*\[y\/N\]/);
        return false;
      },
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.approved, false);
    if (flags.has('--json')) assert.deepEqual(logs, []);
  }
  assert.ok(logs.some(line => line.includes('rebuild ' + spec)));
});

test('#1298 live version wins over the manifest, npm 11 advisory, stdout and global scopes stay distinct', async t => {
  const f = fixture(t);
  f.binary('OpenCode v2.6.5');
  const res = await f.update(advisory);
  assert.equal(res.ok, true);
  assert.equal(res.afterVersion, '2.6.5');
  assert.equal(res.allowScriptsRemediation.includeRebuild, false);
  assert.equal((await f.update(warning, 'stdout')).ok, true);
  assert.equal((await f.update(warning, 'stderr', 0, ['--global'])).ok, true);
  const failed = await f.update(warning, 'stderr', 7);
  assert.equal(failed.code, 7);
  assert.equal(failed.ok, false);
  assert.equal(failed.allowScriptsRemediation.includeRebuild, false);
});

test('#1298 no package entry, unsafe specs or truncated lists cannot authorize a rebuild', async t => {
  const f = fixture(t);
  for (const msg of [header, header + '\n' + entry.replace(spec, '../escape@1'), header + '\n' + entry.slice(0, -1),
    warning.replace('1 package', '2 packages')]) {
    const res = await f.update(msg);
    assert.equal(res.ok, false);
    assert.equal(res.failureReason, 'npm-scripts-blocked');
    assert.equal(res.allowScriptsRemediation.canRunInPrefix, false);
    assert.deepEqual(res.allowScriptsRemediation.commands, []);
  }
  const rejected = await f.update(warning, 'stderr', 0, ['--prefix=a', '--prefix=b']);
  assert.notEqual(rejected.allowScriptsRemediation?.canRunInPrefix, true);
  const tracker = trackNpmBlocks(noop);
  tracker.onLine(header, true, { stream: 'meta' });
  tracker.onLine(header, true, { stream: 'stdout' });
  assert.equal(tracker.count(), 0);
  tracker.onLine(header, true, { stream: 'stderr', final: false });
  tracker.onLine('\x1b[33m' + header.toUpperCase() + '\x1b[0m', true, { stream: 'stderr', final: true, replace: true });
  assert.equal(tracker.count(), 1);
});

test('#1298 silent broken CLI cannot use the package or cache as proof in update or Doctor', async t => {
  const f = fixture(t);
  const scan = async () => (await scanHostHarnesses({
    config: {}, onlyIds: ['opencode'], discoveryRoots: { pathDirs: [f.bin] }, skipCacheWrite: true, cacheDir: f.dir,
  })).harnesses[0];
  const broken = await scan();
  assert.equal(broken.localPackageManager, 'npm');
  assert.equal(broken.health, 'needs-repair');
  assert.equal(broken.installedVersion, 'unknown');
  assert.equal(broken.repairAction, null);
  const diag = runDoctorDiagnostics({ harnesses: [broken], configFiles: [], homeDir: null, cwd: null });
  assert.ok(diag.items.some(i => i.kind === 'repair' && i.severity === 'error' && i.detail.includes('--version')));
  assert.ok(diag.items.some(i => i.kind === 'npm-allow-scripts' && i.npmAllowScripts.stalePins.includes(oldPin)));
  const sig = { activePath: f.activePath, mtimeMs: 1, sizeBytes: 229 };
  const probe = { version: 'unknown', health: broken.health, timedOut: true };
  assert.equal(applyCachedProbeFallback(probe, { ...sig, installedVersion: '2.6.4' }, sig), probe);
  for (const [text, code] of [['Node.js v2.6.4', 1], ['placeholder', 0], ['', 1]]) {
    f.binary(text, code);
    const result = await f.update('');
    assert.equal(result.ok, false);
    assert.equal(result.failureReason, 'npm-version-probe-failed');
  }
  f.binary('v2.6.4');
  assert.equal((await scan()).health, 'ok');
  fs.unlinkSync(f.activePath);
  assert.equal((await f.update('')).ok, false);
  assert.equal(localNpmProbePath(process.execPath, f.dir), null);
  assert.equal(localNpmProbePath('opencode', f.dir), null);
  if (!windows) {
    fs.symlinkSync(process.execPath, f.activePath);
    assert.equal((await f.update('')).ok, false);
  }
});

test('#1298 explicit CLI consent uses a pinned approval followed by a scoped rebuild and a fresh probe', async t => {
  const f = fixture(t);
  const res = await f.update();
  const opts = { log: noop, errorLog: noop, canPrompt: () => true, promptConfirmFn: () => true };
  const stillBroken = await handleBlockedInstallScriptsCli(res, {}, {
    ...opts, approveAndRebuildFn: async () => ({ ok: true }),
  });
  assert.equal(stillBroken.ok, false);
  const calls = [];
  const fixed = await handleBlockedInstallScriptsCli(res, {}, {
    ...opts,
    approveAndRebuildFn: params => approveAndRebuildNpmScripts({
      ...params, runCommand: async (cmd, args, options) => {
        calls.push([cmd, args, options.shell]);
        if (args.includes('approve')) f.setPin(spec);
        if (args.includes('rebuild')) f.binary('v2.6.4');
        return { ok: true, code: 0 };
      },
    }),
  });
  assert.deepEqual(calls, [
    ['npm', ['--prefix', f.dir, 'install-scripts', 'approve', '--allow-scripts-pin=true', spec], false],
    ['npm', ['--prefix', f.dir, 'rebuild', spec], false],
  ]);
  assert.equal(fixed.ok, true);
  assert.equal(fixed.rebuildResult.afterVersion, '2.6.4');
});

test('#1298 TUI counts failed updates and requires a separate, Cancel-default rebuild confirmation', async t => {
  const f = fixture(t);
  const res = await f.update();
  const state = { modal: {} };
  const batch = await runBatchHarnessUpdates({
    state, items: [f.harness], updateHostHarness: async () => res, render: noop, onLine: noop,
  });
  assert.equal(batch.ok, false);
  assert.equal(state.modal.batch.failed, 1);
  assert.equal(batch.allowScriptsGroups[0].includeRebuild, true);
  const modal = new RunModalController({
    state, lifecycle: {}, screen: { render: noop, streamRepaint: { cancel: noop } },
  });
  await modal.runInModal('Updating OpenCode', async () => res, { activity: null, invalidates: false });
  assert.equal(state.modal.ok, false);
  assert.match(stripAnsi(formatLogModalOutcomeBanner(state.modal, 100)), /Update incomplete.*Approve and rebuild/);
  const calls = [];
  await handleRunModalKeypress({
    state, runtime: {}, actions: {}, core: { stdout: {}, render: noop },
    services: { approveAndRebuildNpmScripts: async params => {
      calls.push(params);
      f.binary('v2.6.4');
      return { ok: true };
    } },
  }, 'A', {});
  assert.equal(state.confirm.selected, 1);
  assert.match(stripAnsi(state.confirm.lines.join('\n')), /npm rebuild @opencode\/cli@2\.6\.4/);
  assert.equal(calls.length, 0);
  await state.confirm.onConfirm();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].rebuild, true);
  assert.deepEqual(calls[0].specs, [spec]);
  assert.equal(state.modal.afterVersion, '2.6.4');
  assert.equal(state.modal.ok, true);
});

test('#1298 single and batch JSON exit 1 while preserving npm exit 0 and both repair commands', async t => {
  const f = fixture(t);
  const res = await f.update(warning.replace('postinstall.mjs', 'postinstall.mjs --password=example-value'));
  const { cmdUpdate } = await import('../../src/cli/packages.js');
  const before = process.exitCode;
  const config = process.env.HM_CONFIG_DIR;
  process.env.HM_CONFIG_DIR = f.dir;
  t.after(() => {
    process.exitCode = before;
    if (config === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = config;
  });
  const output = [];
  t.mock.method(console, 'log', line => output.push(line));
  const deps = {
    scanner: { scanHostHarnesses: async () => ({ harnesses: [{ ...f.harness, updateStatus: 'outdated' }] }) },
    versions: { checkLatestVersions: noop },
    updater: { updateHostHarness: async () => res },
  };
  for (const all of [false, true]) {
    const flags = new Set(['--json', '--yes']);
    if (all) flags.add('--all');
    process.exitCode = 0;
    await cmdUpdate({ flags, positional: all ? [] : ['opencode'], jsonMode: true }, deps);
    assert.equal(process.exitCode, 1);
    assert.equal(output.length, 1);
    const raw = output.pop();
    assert.doesNotMatch(raw, /example-value/);
    const json = JSON.parse(raw);
    assert.equal(json.ok, false);
    const row = all ? json.results[0] : json;
    assert.equal(row.ok, false);
    assert.equal(row.code, 0);
    assert.equal(row.failureReason, 'npm-scripts-blocked');
    assert.equal(row.remediationCommands.length, 2);
  }
});

test('#1298 cancellation, repeated blocking and remote paths fail closed', async t => {
  const f = fixture(t);
  const ctrl = new AbortController();
  const cancelled = await updateHostHarness(f.harness, noop, {
    signal: ctrl.signal, runCommand: async () => {
      ctrl.abort();
      return { ok: true, code: 0 };
    },
  });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.ok, false);
  const res = await f.update();
  f.binary('v2.6.4');
  const failed = await handleBlockedInstallScriptsCli(res, {}, {
    log: noop, errorLog: noop, canPrompt: () => true, promptConfirmFn: () => true,
    approveAndRebuildFn: async ({ onLine }) => {
      onLine(header, true);
      return { ok: true };
    },
  });
  assert.equal(failed.ok, false);
  assert.match(failed.rebuildResult.error, /still blocked/);
  for (const prefix of ['//wsl.localhost/Example/opt/tool', String.raw`\\wsl$\Example\opt\tool`]) {
    assert.equal(localNpmProbePath(prefix + '/node_modules/.bin/opencode', prefix), null);
  }
});

test('#1298 an advisory package never substitutes for an unparseable blocked package', async t => {
  const f = fixture(t);
  const malformed = warning.replace(spec, '../invalid@1');
  for (const output of [advisory + '\n' + malformed, malformed + '\n' + advisory]) {
    const result = await f.update(output);
    assert.equal(result.ok, false);
    assert.equal(result.blockedInstallScripts.length, 1);
    assert.equal(result.allowScriptsRemediation.canRunInPrefix, false);
    assert.deepEqual(result.allowScriptsRemediation.commands, []);
  }
});

test('#1298 wrapped warnings redact values in live output and the parsed script list', async t => {
  const f = fixture(t);
  for (const prefix of ['', 'npm warn install-scripts ']) {
    const lines = [];
    const start = entry.slice(0, -1) + ' --password';
    const end = prefix + '  example-value)';
    const output = [header, start, end].join('\n');
    assert.ok(output.endsWith('example-value)'));
    fs.writeFileSync(f.harness.updateAction.args[0], `console.error(${JSON.stringify(output)})`);
    const res = await updateHostHarness(f.harness, line => lines.push(line));
    assert.equal(res.allowScriptsRemediation.includeRebuild, true);
    assert.doesNotMatch(lines.join('\n'), /example-value/);
    const scripts = res.blockedInstallScripts[0].scripts;
    assert.doesNotMatch(scripts, /example-value/);
    assert.match(scripts, /postinstall/);
    assert.match(scripts, /REDACTED/);
  }
});

test('#1298 successful batch rebuilds clear only the failures they repair', async t => {
  const f = fixture(t);
  const res = await f.update();
  f.binary('v2.6.4');
  for (const otherFailed of [true, false]) {
    const state = {};
    const controller = new RunModalController({
      state, lifecycle: {}, screen: { render: noop, streamRepaint: { cancel: noop } },
    });
    await controller.runInModal('Updating two tools', () => runBatchHarnessUpdates({
      state, items: [f.harness, { id: 'other' }], onLine: noop, render: noop,
      updateHostHarness: async h => h === f.harness ? res : { ok: !otherFailed },
    }), { activity: null, invalidates: false });
    assert.equal(state.modal.ok, false);
    await handleRunModalKeypress({
      state, runtime: {}, actions: {}, core: { stdout: {}, render: noop },
      services: { approveAndRebuildNpmScripts: async () => ({ ok: true }) },
    }, 'A', {});
    await state.confirm.onConfirm();
    assert.equal(state.modal.batch.failed, otherFailed ? 1 : 0);
    assert.equal(state.modal.batch.succeeded, otherFailed ? 1 : 2);
    assert.equal(state.modal.ok, !otherFailed);
  }
});
