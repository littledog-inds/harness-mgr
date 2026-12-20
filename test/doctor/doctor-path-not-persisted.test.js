import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGuardedMutators } from '../../src/auto-backup.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { buildDoctorJsonPayload } from '../../src/cli/doctor-json.js';
import { itemMatchesDoctorGroup } from '../../src/doctor-batch.js';
import { applyDoctorFix, planDoctorFix, planDoctorFixes } from '../../src/doctor-fixers.js';
import { collectRollbackTargetPaths } from '../../src/doctor/post-fix-targets.js';
import { addDirToUserPath } from '../../src/updater.js';
import { rmTemp } from '../helpers/rm-temp.js';

const kind = 'path-not-persisted';
const managed = '# Added by harness-mgr (hm)\n';
const warnings = (options) => runDoctorDiagnostics(options).items.filter((it) => it.kind === kind);
const harness = (activeDir, id = 'codex') => ({ id, installed: true, inPath: true, activeDir });
const trusted = {
  lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true, uid: 0, mode: 0o755 }),
  realpathSync: (dir) => dir,
};

function fixture(t, platform = 'win32') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1205-'));
  t.after(() => rmTemp(home));
  return {
    homeDir: home, cwd: home, configFiles: [], platform, isWsl: false, pathEnv: '',
    env: { HOME: home, SHELL: platform === 'darwin' ? '/bin/zsh' : '/bin/bash' },
  };
}

test('#1205 Windows compares active hm and installed harnesses with one Machine + User snapshot', (t) => {
  const opts = fixture(t);
  const bin = path.join(opts.homeDir, 'npm');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'hm.cmd'), '@echo off\r\n', { mode: 0o700 });
  const dir = 'C:\\Tools\\Bin';
  opts.pathEnv = [bin, dir].join(';');
  opts.pathExt = '.CMD';
  opts.env.APPDATA = opts.homeDir;
  opts.harnesses = [{ ...harness(undefined), activePath: path.win32.join(dir, 'codex.exe') }];
  let reads = 0;
  let record = { value: '', machine: '' };
  opts.readUserPath = () => { reads++; return record; };
  const result = runDoctorDiagnostics(opts);
  assert.equal(reads, 1);
  assert.equal(result.hmInstall.active.binDir, bin);
  assert.equal(result.summary.byKind[kind], 2);
  const items = result.items.filter((it) => it.kind === kind);
  assert.equal(items.find((it) => !it.harness).addPathDir, bin);
  assert.equal(items.find((it) => it.harness?.id === 'codex').addPathDir, dir);
  for (const item of items) {
    assert.equal(item.severity, 'warn');
    assert.match(item.detail, /current shell.*new terminal/i);
    assert.equal(item.fixTier, 'confirm-with-diff');
    assert.deepEqual(item.actions, ['add-path']);
    assert.equal(itemMatchesDoctorGroup(item, 'path', { fixableOnly: true }), true);
    assert.equal(itemMatchesDoctorGroup(item, 'tier1'), false);
  }
  const panel = buildDoctorInspectorPanel({ doctorDiagnostics: result }, items[0], 90, 24);
  assert.match(panel.join('\n'), /review PATH change/);
  assert.equal(buildDoctorJsonPayload(result).items.filter((it) => it.kind === kind).length, 2);
  record = { value: '"%appdata%/NPM/"', kind: 'ExpandString', machine: 'c:/TOOLS/bin/' };
  assert.deepEqual(warnings(opts), []);
  record = { value: dir, machine: bin };
  assert.deepEqual(warnings(opts), []);
  record = { value: '%APPDATA%/npm', kind: 'String', machine: dir };
  assert.deepEqual(warnings(opts).map((it) => it.addPathDir), [bin]);
});

test('#1205 incomplete registry reads, inactive commands and off-PATH installs do not imply inherited PATH', (t) => {
  const opts = fixture(t);
  const dir = 'C:\\Tools\\bin';
  opts.pathEnv = dir;
  opts.harnesses = [harness(dir)];
  for (const readUserPath of [
    undefined, () => null, () => ({ value: '' }), () => ({ machine: '' }),
    () => ({ value: '', machine: null }), () => { throw new Error('Unavailable'); },
  ]) assert.deepEqual(warnings({ ...opts, readUserPath }), []);
  opts.readUserPath = () => ({ value: '', machine: '' });
  opts.harnesses = [
    { ...harness(dir), installed: false },
    { ...harness(dir, 'claude'), inPath: false, addToPathAction: { dir } },
    harness('relative', 'goose'),
  ];
  const items = runDoctorDiagnostics(opts).items;
  assert.equal(items.some((it) => it.kind === kind), false);
  assert.equal(items.find((it) => it.key === 'path:claude').kind, 'path');
});

test('#1205 Windows shared bin gets one confirmed PATH edit and clears both warnings', async (t) => {
  const dir = 'C:\\Tools\\bin';
  let saved = '';
  const opts = {
    ...fixture(t), pathEnv: dir, readUserPath: () => ({ value: saved, machine: '' }),
    harnesses: [harness(dir), harness('c:/tools/BIN/', 'goose')],
  };
  const items = warnings(opts);
  assert.equal(items.length, 2);
  const fixOpts = { platform: 'win32', fsOps: trusted, kindFilter: 'path' };
  const safe = await planDoctorFixes({ items }, { ...fixOpts, safeOnly: true });
  assert.equal(safe.planned.length, 0);
  assert.equal(safe.skipped.length, 2);
  const plans = await planDoctorFixes({ items }, fixOpts);
  assert.equal(plans.tier2.length, 1);
  const [plan] = plans.tier2;
  assert.equal(plan.addPathDir, dir);
  assert.match(plan.previewLines.join(' '), /HKCU.*no automatic backup or undo/);
  const apply = {
    ...fixOpts, deferPostVerify: true,
    addDirToUserPath: async (target) => { saved = target; return { ok: true }; },
  };
  await applyDoctorFix(plan, { ...apply, dryRun: true });
  assert.equal(saved, '');
  const refused = await applyDoctorFix(plan, {
    ...apply, fsOps: { ...trusted, lstatSync: () => ({ isSymbolicLink: () => true }) },
  });
  assert.match(refused.error, /symlinked/);
  assert.equal(saved, '');
  const result = await applyDoctorFix(plan, apply);
  assert.equal(result.status, 'applied');
  assert.equal(result.fixAction, 'add-to-path');
  assert.equal(saved, dir);
  assert.deepEqual(collectRollbackTargetPaths(plan, result), []);
  assert.deepEqual(warnings(opts), []);
});

test('#1205 Linux, macOS and WSL need a complete profile and preserve POSIX case', (t) => {
  for (const [platform, isWsl] of [['linux', false], ['darwin', false], ['linux', true]]) {
    const opts = fixture(t, platform);
    const profile = path.join(opts.homeDir, platform === 'darwin' ? '.zshrc' : '.bashrc');
    const native = '/opt/Tools/bin';
    opts.isWsl = isWsl;
    opts.harnesses = [harness(native)];
    opts.pathEnv = native;
    if (isWsl) {
      opts.harnesses.push(harness('/mnt/c/Apps', 'goose'));
      opts.pathEnv += ':/mnt/c/Apps';
    }
    for (const text of ['', 'export PATH=/bin:$PATH', managed + 'export PATH="$UNKNOWN:/bin"', managed + 'export PATH=/opt/Tools/bin/:/bin']) {
      fs.writeFileSync(profile, text, { mode: 0o600 });
      assert.deepEqual(warnings(opts), []);
    }
    fs.writeFileSync(profile, managed + 'export PATH=/opt/tools/bin:/bin');
    assert.deepEqual(warnings(opts).map((it) => it.addPathDir), [native]);
  }
});

test('#1205 POSIX active hm shim uses its bin directory and the profile fixer', { skip: process.platform === 'win32' }, async (t) => {
  const opts = fixture(t, 'linux');
  const profile = path.join(opts.homeDir, '.bashrc');
  const bin = path.join(opts.homeDir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'hm'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  opts.pathEnv = bin;
  fs.writeFileSync(profile, managed + 'export PATH=/usr/bin:/bin\n', { mode: 0o600 });
  const [item] = warnings(opts);
  assert.equal(item.addPathDir, bin);
  assert.match(item.title, /^hm /);
  fs.writeFileSync(profile, managed + 'export PATH="$HOME/bin:/bin"\n');
  assert.deepEqual(warnings(opts), []);

  // Use a trusted synthetic directory: the real fixture lives under a shared temp root.
  const dir = '/opt/agent/bin';
  opts.pathEnv = dir;
  opts.harnesses = [harness(dir)];
  fs.appendFileSync(profile, `# old install: ${dir}\n`);
  const fixOpts = { platform: 'linux', fsOps: trusted };
  const plan = await planDoctorFix(warnings(opts)[0], fixOpts);
  assert.equal(plan.fixTier, 'confirm-with-diff');
  const guarded = createGuardedMutators({
    resolveUserPathProfile: () => ({ profilePath: profile }),
    addDirToUserPath: () => assert.fail('A failed profile backup must prevent the edit'),
  }, null);
  const blocked = await applyDoctorFix(plan, {
    ...fixOpts, deferPostVerify: true, addDirToUserPath: guarded.addDirToUserPath,
    batches: { path: { result: Promise.resolve({ ok: false, error: 'test backup failure' }) } },
  });
  assert.match(blocked.error, /test backup failure/);
  const originalPath = process.env.PATH;
  t.after(() => { process.env.PATH = originalPath; });
  process.env.PATH = dir;
  const result = await applyDoctorFix(plan, {
    ...fixOpts, deferPostVerify: true,
    addDirToUserPath: (target, log, options) => {
      assert.equal(options.requireBackup, true);
      return addDirToUserPath(target, log, { ...options, env: opts.env, homeDir: opts.homeDir });
    },
  });
  assert.equal(result.status, 'applied');
  assert.equal(result.targetPath, profile);
  assert.deepEqual(collectRollbackTargetPaths(plan, result), [profile]);
  assert.match(fs.readFileSync(profile, 'utf8'), /export PATH="\$PATH":'\/opt\/agent\/bin'/);
  assert.deepEqual(warnings(opts), []);
  const persisted = fs.readFileSync(profile, 'utf8');
  const writeOptions = { persistMissingPath: true, env: opts.env, homeDir: opts.homeDir };
  assert.equal((await addDirToUserPath(dir, () => {}, writeOptions)).ok, true);
  assert.equal(fs.readFileSync(profile, 'utf8'), persisted);
  opts.harnesses.push(harness('/opt/other', 'goose'));
  opts.pathEnv += ':/opt/other';
  assert.deepEqual(warnings(opts).map((it) => it.addPathDir), ['/opt/other']);
  const target = path.join(opts.homeDir, 'other-file');
  fs.renameSync(profile, target);
  fs.symlinkSync(target, profile);
  assert.equal((await addDirToUserPath('/opt/other', () => {}, writeOptions)).ok, false);
  assert.equal(fs.readFileSync(target, 'utf8'), persisted);
});

test('#1205 CLI shows an inherited-only hm even without an off-PATH harness', { skip: process.platform === 'win32' }, (t) => {
  const { homeDir } = fixture(t, 'linux');
  const bin = path.join(homeDir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'hm'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  fs.writeFileSync(path.join(homeDir, '.bashrc'), managed + 'export PATH=/bin\n', { mode: 0o600 });
  const cli = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const run = spawnSync(process.execPath, [cli, 'doctor', '--offline'], {
    cwd: homeDir, encoding: 'utf8', shell: false, timeout: 30000,
    env: {
      HOME: homeDir, SHELL: '/bin/bash', PATH: bin, NO_COLOR: '1',
      HM_NO_AUTO_BACKUP: '1',
      HM_DISABLE_HOST_DISCOVERY: '1', XDG_CONFIG_HOME: path.join(homeDir, 'config'),
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\[warn\] \[PATH\] hm is missing from the saved PATH/);
  assert.match(run.stdout, /current shell/);
  assert.doesNotMatch(run.stdout, /All clean!/);
});

test('#1205 project, npx and virtual environment commands warn without offering persistent edits', async (t) => {
  const opts = fixture(t);
  const dirs = [
    'C:\\cache\\_NPX\\hash\\bin', 'C:\\cache\\.npx\\tools',
    'C:\\work\\node_modules\\.bin', 'C:\\work\\.venv\\Scripts', 'C:\\custom\\Scripts',
  ];
  opts.env.Virtual_Env = 'c:/custom';
  opts.env.Conda_Prefix = 'C:/envs/active/';
  dirs.push('C:/envs/active/Scripts/', 'C:/work/node_modules/.bin/');
  opts.harnesses = dirs.map((dir, i) => harness(dir, 'tool-' + i));
  opts.pathEnv = dirs.join(';');
  opts.readUserPath = () => ({ value: '', machine: '' });
  const items = warnings(opts);
  assert.equal(items.length, dirs.length);
  const fixes = { platform: 'win32', fsOps: trusted };
  for (const item of items) {
    assert.equal(item.fixTier, 'manual-guided');
    assert.equal(item.autoAddPath, false);
    assert.deepEqual(item.actions, []);
    assert.match(item.detail, /temporary or project/);
    assert.equal((await planDoctorFix(item, fixes)).status, 'skipped');
  }
  assert.deepEqual((await planDoctorFixes({ items }, fixes)).planned, []);
});

test('#1205 dynamic shell setup after a literal PATH makes the snapshot incomplete', (t) => {
  const opts = fixture(t, 'darwin');
  opts.pathEnv = '/opt/agent/bin';
  opts.harnesses = [harness(opts.pathEnv)];
  const profile = path.join(opts.homeDir, '.zshrc');
  for (const line of [
    'eval "$(brew shellenv)"', '. "$NVM_DIR/nvm.sh"', 'source ~/.cargo/env',
    'path+=(~/bin)', 'path=(~/bin $path)', 'typeset -U path PATH', 'PATH+=:/opt/agent/bin',
  ]) {
    fs.writeFileSync(profile, managed + 'export PATH=/bin\n' + line + '\n', { mode: 0o600 });
    assert.deepEqual(warnings(opts), [], line);
  }
  fs.writeFileSync(profile, managed + 'export PATH=/bin\n# source optional.sh\nexport EDITOR=vi\nexport PATH\n');
  assert.equal(warnings(opts).length, 1);
});

test('#1205 linked profiles give manual guidance before a fix attempt', { skip: process.platform === 'win32' }, async (t) => {
  const opts = fixture(t, 'linux');
  const profile = path.join(opts.homeDir, '.bashrc');
  const linked = path.join(opts.homeDir, 'dotfile');
  fs.writeFileSync(linked, managed + 'export PATH=/bin\n', { mode: 0o600 });
  opts.pathEnv = '/opt/agent/bin';
  opts.harnesses = [harness(opts.pathEnv)];
  for (const link of [fs.linkSync, fs.symlinkSync]) {
    link(linked, profile);
    const [item] = warnings(opts);
    assert.equal(item?.fixTier, 'manual-guided');
    assert.match(item.detail, /profile is linked/);
    assert.doesNotMatch(item.detail, /doctor --fix/);
    assert.equal((await planDoctorFix(item, { platform: 'linux', fsOps: trusted })).status, 'skipped');
    fs.unlinkSync(profile);
  }
});
