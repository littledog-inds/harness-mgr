// #517: bare `hm update` updates hm itself; `<id>` / `--all` still update harnesses.
// Every subprocess runs with stubbed self-update/scanner/updater modules: nothing here can
// touch the network, the checkout, or a harness installed on the host.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveUpdateRoute } from '../../src/cli/dispatch.js';
import { generateBashCompletion } from '../../src/cli/completion.js';
import { findCommandSpec } from '../../src/cli/shared.js';
import { rmTemp } from '../helpers/rm-temp.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bin = path.join(root, 'bin', 'hm.js');
const NOTICE = 'hm self-update is deprecated and will be removed in v3.0.0; use "hm update" instead';

const STUBS = {
  'self-update.js': `
    export async function checkSelfUpdate() {
      return { currentVersion: '1.0.0', latestVersion: '1.1.0', updateAvailable: true, installMode: 'git', releaseUrl: 'https://example.invalid/r' };
    }
    export async function runSelfUpdate(onLine) {
      onLine('STUB-SELF-UPDATE-APPLIED', false);
      return { ok: true, updated: true };
    }`,
  // Utilities, servers and apps (#632) are out of scope here: keep the host scan out of this routing test.
  'update-target-scan.js': `
    export async function scanExtraUpdateTargets() { return { targets: [], failedKinds: [], uncheckedKinds: [] }; }
    export const normalizeExtraScan = (r) => r;
    export const matchExtraUpdateTargets = () => [];
    export const isAutoUpdatable = () => false;
    export const uniqueBatchUpdates = (targets) => targets;
    export const isManualUpdate = () => false;`,
  'scanner.js': `
    export async function scanHostHarnesses() {
      return { harnesses: [{ id: 'fake', name: 'Fake', installed: true, installedVersion: '1.0.0', latestVersion: '2.0.0', updateStatus: 'outdated', updateAction: { cmd: 'fake', args: ['update'], label: 'fake update' } }] };
    }`,
  'versions.js': `export async function checkLatestVersions() {}`,
  'updater.js': `
    export async function updateHostHarness(h, onLine) {
      onLine('STUB-HARNESS-UPDATED ' + h.id, false);
      return { ok: true, code: 0 };
    }`,
};

function sandbox(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-update-517-')));
  t.after(() => rmTemp(dir));
  const hooks = path.join(dir, 'hooks.mjs');
  fs.writeFileSync(
    hooks,
    `const STUBS = ${JSON.stringify(STUBS)};
export async function resolve(specifier, context, next) {
  const name = specifier.replace(/^\\.\\.\\//, '');
  if (context.parentURL?.endsWith('/src/cli/packages.js') && STUBS[name]) {
    return { url: 'data:text/javascript,' + encodeURIComponent(STUBS[name]), shortCircuit: true };
  }
  return next(specifier, context);
}`
  );
  fs.writeFileSync(
    path.join(dir, 'register.mjs'),
    `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(hooks).href)});\n`
  );
  return dir;
}

function hm(dir, args, env = {}) {
  const res = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(dir, 'register.mjs')).href, bin, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
      XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, XDG_DATA_HOME: dir,
      HM_CONFIG_DIR: dir, HM_CACHE_DIR: dir, NO_COLOR: '1', HM_NO_WELCOME: '1', HM_NO_DEPRECATION: '',
      ...env,
    },
    encoding: 'utf8', shell: false, timeout: 30_000,
  });
  assert.ifError(res.error);
  return res;
}

test('#517 resolveUpdateRoute picks self-update or harness update', () => {
  const route = (positional, ...flags) => resolveUpdateRoute(new Set(flags), positional);
  for (const [positional, flags] of [
    [[], []], [['self'], []], [['hm'], []], [['HM'], []], [[], ['--check']], [[], ['--apply']],
    [[], ['--json']], [[], ['--force']], [['self'], ['--check']],
    // An explicit `self` target wins over --all, which then fails validation.
    [['self'], ['--all']],
  ]) {
    assert.equal(route(positional, ...flags).self, true, `${positional} ${flags}`);
  }
  for (const [positional, flags] of [
    [['claude'], []], [[], ['--all']], [['claude'], ['--check']], [[], ['--all', '--check']],
  ]) {
    assert.equal(route(positional, ...flags).self, false, `${positional} ${flags}`);
  }
  assert.deepEqual(route(['self', 'extra']).positional, ['extra']);
});

test('#517 bare update, update self/hm, and upgrade apply the self-update', (t) => {
  const dir = sandbox(t);
  for (const args of [['update'], ['update', 'self'], ['update', 'hm'], ['upgrade'], ['update', '--apply']]) {
    const res = hm(dir, args);
    assert.equal(res.status, 0, `${args}: ${res.stderr}`);
    assert.match(res.stdout, /STUB-SELF-UPDATE-APPLIED/, String(args));
    assert.ok(!res.stderr.includes(NOTICE), String(args));
  }
});

test('#517 update --check [--json] matches self-update', (t) => {
  const dir = sandbox(t);
  for (const extra of [['--check'], ['--check', '--json'], ['--json']]) {
    const direct = hm(dir, ['self-update', ...extra]);
    for (const head of [['update'], ['update', 'self'], ['update', 'hm']]) {
      const res = hm(dir, [...head, ...extra]);
      assert.equal(res.status, direct.status, res.stderr);
      assert.equal(res.stdout, direct.stdout, `${head} ${extra}`);
      assert.doesNotMatch(res.stdout, /STUB-SELF-UPDATE-APPLIED/);
    }
  }
  assert.match(hm(dir, ['update', '--check']).stdout, /Run hm update to update\./);
});

test('#517 update <id> and update --all still update harnesses', (t) => {
  const dir = sandbox(t);
  for (const args of [['update', 'fake'], ['update', '--all']]) {
    const res = hm(dir, args);
    assert.equal(res.status, 0, `${args}: ${res.stderr}`);
    assert.match(res.stdout, /STUB-HARNESS-UPDATED fake/);
    assert.doesNotMatch(res.stdout, /STUB-SELF-UPDATE/);
  }
});

test('#517 self-update flags stay invalid on a harness update', (t) => {
  const dir = sandbox(t);
  for (const args of [['update', '--all', '--apply'], ['update', 'fake', '--apply'], ['update', 'fake', '--yes'], ['update', '--all', '--force']]) {
    const res = hm(dir, args);
    assert.equal(res.status, 2, String(args));
    assert.match(res.stderr, /Unknown or unsupported option .* for `hm update`/);
    assert.equal(res.stdout, '');
  }
  for (const args of [['update', 'self', '--all'], ['--update', '--all']]) {
    const res = hm(dir, args);
    assert.equal(res.status, 2, String(args));
    assert.doesNotMatch(res.stdout, /STUB-/);
  }
  const stray = hm(dir, ['update', 'self', 'extra']);
  assert.equal(stray.status, 2);
  assert.match(stray.stderr, /Unexpected argument "extra"/);
});

test('#517 self-update still works and warns once on stderr', (t) => {
  const dir = sandbox(t);
  for (const name of ['self-update', 'selfupdate']) {
    const res = hm(dir, [name]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /STUB-SELF-UPDATE-APPLIED/);
    assert.equal(res.stderr.split(NOTICE).length, 2, res.stderr);
    assert.ok(!res.stdout.includes(NOTICE));
  }
});

test('#517 the deprecation notice is suppressed for quiet and machine output', (t) => {
  const dir = sandbox(t);
  for (const flag of ['--json', '-q', '--quiet']) {
    const res = hm(dir, ['self-update', '--check', flag]);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!res.stderr.includes(NOTICE), flag);
  }
  // self-update has no --plain output: it stays a usage error, with no notice added to it.
  const plain = hm(dir, ['self-update', '--check', '--plain']);
  assert.equal(plain.status, 2);
  assert.ok(!plain.stderr.includes(NOTICE));
  assert.ok(!hm(dir, ['self-update', '--check'], { HM_NO_DEPRECATION: '1' }).stderr.includes(NOTICE));
});

test('#517 root --update and -U self-update without a notice', (t) => {
  const dir = sandbox(t);
  for (const flag of ['--update', '-U']) {
    const res = hm(dir, [flag]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /STUB-SELF-UPDATE-APPLIED/);
    assert.ok(!res.stderr.includes(NOTICE), flag);
  }
  const bad = hm(dir, ['status', '-U']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Option "-U" cannot be combined with `hm status`/);
});

test('#517 help and completion document hm update as the self-update command', (t) => {
  const dir = sandbox(t);
  const spec = findCommandSpec('update');
  assert.ok(spec.examples.includes('hm update'));
  for (const flag of ['--all', '--check', '--apply', '--force', '--yes', '-y', '--json']) {
    assert.ok(spec.allowedFlags.includes(flag), flag);
  }
  // `--help` on any update form shows the update help and never runs anything.
  for (const args of [['update', '--help'], ['update', 'self', '--help'], ['help', 'update']]) {
    const res = hm(dir, args);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /hm update — /);
    assert.doesNotMatch(res.stdout, /STUB-/);
  }
  assert.match(findCommandSpec('self-update').summary, /^Deprecated/);
  assert.match(generateBashCompletion(), /self hm/);
});
