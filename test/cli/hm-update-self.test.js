// #517: bare `hm update` updates hm itself; `<id>` / `--all` still update harnesses.
// Every subprocess runs with stubbed self-update/scanner/updater modules: nothing here can
// touch the network, the checkout, or a harness installed on the host.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveUpdateRoute } from '../../src/cli/dispatch.js';
import { generateBashCompletion } from '../../src/cli/completion.js';
import { findCommandSpec } from '../../src/cli/shared.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';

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

function buildTestEnv(dir, env = {}) {
  return withNoAutoBackup({
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    XDG_CONFIG_HOME: dir,
    XDG_CACHE_HOME: dir,
    XDG_DATA_HOME: dir,
    HM_CONFIG_DIR: dir,
    HM_CACHE_DIR: dir,
    NO_COLOR: '1',
    HM_NO_WELCOME: '1',
    HM_NO_DEPRECATION: '',
    ...env,
  });
}

function hmAsync(dir, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(path.join(dir, 'register.mjs')).href, bin, ...args],
      { cwd: dir, env: buildTestEnv(dir, env), stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true }
    );
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
      reject(new Error(`hm timed out for ${args.join(' ')}`));
    }, 30_000);
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

async function runBatch(items, concurrency, fn) {
  const results = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) {
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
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

test('#517 bare update, update self/hm, and upgrade apply the self-update', async (t) => {
  const dir = sandbox(t);
  await runBatch([['update'], ['update', 'self'], ['update', 'hm'], ['upgrade'], ['update', '--apply']], 4, async (args) => {
    const res = await hmAsync(dir, args);
    assert.equal(res.status, 0, `${args}: ${res.stderr}`);
    assert.match(res.stdout, /STUB-SELF-UPDATE-APPLIED/, String(args));
    assert.ok(!res.stderr.includes(NOTICE), String(args));
  });
});

test('#517 update --check [--json] matches self-update', async (t) => {
  const dir = sandbox(t);
  const extras = [['--check'], ['--check', '--json'], ['--json']];
  const heads = [['update'], ['update', 'self'], ['update', 'hm']];
  await runBatch(extras, 4, async (extra) => {
    const [direct, ...runs] = await Promise.all([
      hmAsync(dir, ['self-update', ...extra]),
      ...heads.map((head) => hmAsync(dir, [...head, ...extra])),
    ]);
    runs.forEach((res, idx) => {
      assert.equal(res.status, direct.status, res.stderr);
      assert.equal(res.stdout, direct.stdout, `${heads[idx]} ${extra}`);
      assert.doesNotMatch(res.stdout, /STUB-SELF-UPDATE-APPLIED/);
    });
  });
  assert.match((await hmAsync(dir, ['update', '--check'])).stdout, /Run hm update to update\./);
});

test('#517 update <id> and update --all still update harnesses', async (t) => {
  const dir = sandbox(t);
  await Promise.all([['update', 'fake'], ['update', '--all']].map(async (args) => {
    const res = await hmAsync(dir, args);
    assert.equal(res.status, 0, `${args}: ${res.stderr}`);
    assert.match(res.stdout, /STUB-HARNESS-UPDATED fake/);
    assert.doesNotMatch(res.stdout, /STUB-SELF-UPDATE/);
  }));
});

test('#517 self-update flags stay invalid on a harness update', async (t) => {
  const dir = sandbox(t);
  const env = buildTestEnv(dir);
  for (const args of [['update', '--all', '--apply'], ['update', 'fake', '--apply'], ['update', 'fake', '--yes'], ['update', '--all', '--force']]) {
    const res = await runCliInProcess(args, { cwd: dir, env });
    assert.equal(res.status, 2, String(args));
    assert.match(res.stderr, /Unknown or unsupported option .* for `hm update`/);
    assert.equal(res.stdout, '');
  }
  for (const args of [['update', 'self', '--all'], ['--update', '--all']]) {
    const res = await runCliInProcess(args, { cwd: dir, env });
    assert.equal(res.status, 2, String(args));
    assert.doesNotMatch(res.stdout, /STUB-/);
  }
  const stray = await runCliInProcess(['update', 'self', 'extra'], { cwd: dir, env });
  assert.equal(stray.status, 2);
  assert.match(stray.stderr, /Unexpected argument "extra"/);
});

test('#517 self-update still works and warns once on stderr', async (t) => {
  const dir = sandbox(t);
  await Promise.all(['self-update', 'selfupdate'].map(async (name) => {
    const res = await hmAsync(dir, [name]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /STUB-SELF-UPDATE-APPLIED/);
    assert.equal(res.stderr.split(NOTICE).length, 2, res.stderr);
    assert.ok(!res.stdout.includes(NOTICE));
  }));
});

test('#517 the deprecation notice is suppressed for quiet and machine output', async (t) => {
  const dir = sandbox(t);
  await runBatch(['--json', '-q', '--quiet'], 4, async (flag) => {
    const res = await hmAsync(dir, ['self-update', '--check', flag]);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!res.stderr.includes(NOTICE), flag);
  });
  // self-update has no --plain output: it stays a usage error, with no notice added to it.
  const plain = await runCliInProcess(['self-update', '--check', '--plain'], { cwd: dir, env: buildTestEnv(dir) });
  assert.equal(plain.status, 2);
  assert.ok(!plain.stderr.includes(NOTICE));
  assert.ok(!(await hmAsync(dir, ['self-update', '--check'], { HM_NO_DEPRECATION: '1' })).stderr.includes(NOTICE));
});

test('#517 root --update and -U self-update without a notice', async (t) => {
  const dir = sandbox(t);
  await Promise.all(['--update', '-U'].map(async (flag) => {
    const res = await hmAsync(dir, [flag]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /STUB-SELF-UPDATE-APPLIED/);
    assert.ok(!res.stderr.includes(NOTICE), flag);
  }));
  const bad = await runCliInProcess(['status', '-U'], { cwd: dir, env: buildTestEnv(dir) });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Option "-U" cannot be combined with `hm status`/);
});

test('#517 help and completion document hm update as the self-update command', async (t) => {
  const dir = sandbox(t);
  const spec = findCommandSpec('update');
  assert.ok(spec.examples.includes('hm update'));
  for (const flag of ['--all', '--check', '--apply', '--force', '--yes', '-y', '--json']) {
    assert.ok(spec.allowedFlags.includes(flag), flag);
  }
  // `--help` on any update form shows the update help and never runs anything.
  for (const args of [['update', '--help'], ['update', 'self', '--help'], ['help', 'update']]) {
    const res = await runCliInProcess(args, { cwd: dir, env: buildTestEnv(dir) });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /hm update — /);
    assert.doesNotMatch(res.stdout, /STUB-/);
  }
  assert.match(findCommandSpec('self-update').summary, /^Deprecated/);
  assert.match(generateBashCompletion(), /self hm/);
});
