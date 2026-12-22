import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { writeFileAtomic } from '../../src/fs-safe.js';
import { buildSingleUpdatePreview, formatUpdateResultRecord } from '../../src/cli/update-plan.js';
import { loadDiscoverCatalogForPlatform, buildSandboxLayout } from '../../scripts/lib/discover-live-core.mjs';
import { downlevelSource, resolveDownlevelVersion } from '../../scripts/lib/discover-downlevel-versions.mjs';
import { runSubprocess } from '../../scripts/discover-live-install-qa.mjs';
import {
  checkUpgradeObservation, exerciseUpgrade, main, parseUpgradeArgs,
} from '../../scripts/discover-live-upgrade-qa.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const catalog = loadDiscoverCatalogForPlatform();
const codex = catalog.find((i) => i.id === 'codex');
const aider = catalog.find((i) => i.id === 'aider');
const win = process.platform === 'win32';
const current = '1.12.0';
const prior = '1.10.1';
const packument = {
  'dist-tags': { latest: current },
  versions: Object.fromEntries(['1.9.9', '2.0.0', prior, '1.11.0-rc.1', current, '1.11.0+dev', '1.11.0;bad']
    .map((version) => [version, { version }])),
};
const project = { info: { version: current }, releases: {
  [current]: [{}], [prior]: [{ yanked: true }, { yanked: false }], '1.10.2': [], '1.11.0': [{ yanked: true }],
} };
const response = (data) => async () => ({ ok: true, json: async () => data });
const resolve = (item, data, maxAgeReleases) => resolveDownlevelVersion(item, { fetchImpl: response(data), maxAgeReleases });

test('npm uses dist-tags.latest, exact published predecessors and numeric bounded release age', async () => {
  const requests = [];
  const result = await resolveDownlevelVersion(codex, { fetchImpl: async (url, init) => {
    requests.push({ url, init });
    return response(packument)();
  } });
  assert.equal(requests[0].url, 'https://registry.npmjs.org/@openai%2Fcodex');
  assert.equal(requests[0].init.redirect, 'error');
  assert.equal(requests[0].init.headers.Authorization, undefined);
  assert.deepEqual(result, { status: 'resolved', source: 'npm', name: '@openai/codex', prior, current, ref: prior, age: 1 });
  assert.equal((await resolve(codex, packument, 20)).prior, '1.9.9');
  assert.equal((await resolve(codex, packument, 2)).age, 2);
  await assert.rejects(resolve(codex, packument, 0), RangeError);
  assert.equal((await resolve(codex, { ...packument, versions: { [current]: {} } })).reason, 'no-prior-release');
  assert.equal((await resolve(codex, { ...packument, 'dist-tags': { latest: '1.11.0-rc.1' } })).reason, 'no-stable-current');
});

test('PyPI/uv and crates.io skip yanked releases and empty distributions', async () => {
  assert.equal((await resolve(aider, project)).prior, prior);
  const crate = { install: { cmd: 'cargo', args: ['install', 'sample', '--locked'] } };
  const result = await resolve(crate, { versions: [
    { num: '1.11.0', yanked: true }, { num: prior }, { num: current }, { num: '2.0.0-rc.1' },
  ] });
  assert.equal(result.source, 'crates');
  assert.equal(result.prior, prior);
  assert.equal(result.current, current);
  assert.equal(downlevelSource({ install: { cmd: 'uv', args: ['tool', 'install', 'sample'] } }).source, 'pypi');
});

test('GitHub Releases and skill tags retain the actual ref and drop drafts, prereleases and aliases', async () => {
  const repo = 'example/sample';
  const result = await resolve({ latestSource: { type: 'github', repo } }, [
    { tag_name: 'v1.11.1', draft: true }, { tag_name: 'v1.11.2', prerelease: true },
    { tag_name: 'stable' }, { tag_name: 'v' + prior }, { tag_name: 'v' + current },
  ]);
  assert.equal(result.ref, 'v' + prior);
  assert.equal(result.current, current);
  const tags = [current, 'v' + current, 'v' + prior, 'nightly'].map((name) => ({ name }));
  assert.equal((await resolve({ skillRepo: repo }, tags)).ref, 'v' + prior);
  assert.equal((await resolve({ skillRepo: repo }, [])).reason, 'no-stable-current');
});

test('unpinnable sources do not fetch. Registry failures cannot silently skip a test', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error('private diagnostic'); };
  for (const item of [{}, { manualInstall: true }, { skillRepo: '../bad' }, { npmPkg: '-g' },
    { npmPkg: '@scope/pkg@next' }, { githubRepo: 'example/repo?x=1' }, { npmPkg: '../../bad' }]) {
    const result = await resolveDownlevelVersion(item, { fetchImpl });
    assert.equal(result.status, 'unpinnable');
    assert.ok(result.reason);
  }
  assert.equal(calls, 0);
  assert.deepEqual(await resolveDownlevelVersion(codex, { fetchImpl }),
    { status: 'failed', source: 'npm', reason: 'registry-unavailable' });
  assert.equal((await resolveDownlevelVersion(codex, { fetchImpl: async () => ({ ok: false }) })).reason, 'registry-http');
  for (const broken of [{}, { ...packument, versions: {} }, { ...packument, versions: { [current]: { version: prior } } }]) {
    assert.equal((await resolve(codex, broken)).reason, 'invalid-metadata');
  }
  const signal = AbortSignal.abort();
  assert.equal((await resolveDownlevelVersion(codex, { signal, fetchImpl })).reason, 'cancelled');
  assert.equal(calls, 1);
});

test('Windows, macOS, Linux and WSL use the same CLI ownership rules without running native scripts', async () => {
  for (const [platform, isWsl] of [['linux', false], ['linux', true], ['darwin', false], ['win32', false]]) {
    const items = loadDiscoverCatalogForPlatform({ platform, isWsl }).filter((i) => i.qaCategory === 'harnesses');
    const plan = async (id) => exerciseUpgrade(items.find((i) => i.id === id), { dryRun: true });
    assert.equal((await plan('codex')).source, 'npm');
    assert.equal((await plan('claude')).status, 'dry-run');
    assert.equal((await plan('aider')).source, 'pypi');
    assert.equal((await plan('goose')).reason, 'no-isolated-pin-installer');
    assert.equal((await plan('cursor')).status, 'unpinnable');
  }
});

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-upgrade-'));
  t.after(() => rmTemp(dir));
  return dir;
}

test('offline CLI plans filter before sharding, write private JSON and never start an installer', async (t) => {
  const out = temp(t);
  const reports = [];
  let calls = 0;
  const unexpected = () => { calls++; throw new Error('unexpected call'); };
  const deps = { stdout: (s) => reports.push(JSON.parse(s)), stderr: () => {}, runCmd: unexpected, fetchImpl: unexpected };
  for (const shard of ['1/2', '2/2']) {
    assert.equal(await main(['--category', 'cli', '--only', 'CODEX,claude', '--only', 'aider', '--dry-run',
      '--shard', shard, '--max-age-releases', '3', '--out', out], deps), 0);
    const file = path.join(out, 'report.json');
    if (!win) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), reports.at(-1));
    assert.equal(reports.at(-1).maxAgeReleases, 3);
  }
  assert.deepEqual(reports.flatMap((r) => r.results.map((i) => i.id)).sort(), ['aider', 'claude', 'codex']);
  for (const args of [['--only', 'unknown'], ['--only', 'util-uv'], ['--only', ''], ['--category', 'apps'],
    ['--shard', '3/2'], ['--out', ' '], ['--bad'], ['--max-age-releases', '0'], ['--max-age-releases', '1.5']]) {
    assert.equal(await main(args, deps), 2);
  }
  assert.equal(calls, 0);
  assert.equal(parseUpgradeArgs([]).maxAgeReleases, 1);
});

function observation(expected = prior, item = codex) {
  const entry = {
    id: item.id, installed: true, inPath: true, installedVersion: expected, latestVersion: current,
    updateStatus: expected === current ? 'up-to-date' : 'outdated', duplicates: [],
    updateAction: { cmd: 'npm', args: ['install', '-g', item.latestSource.pkg + '@latest'] },
  };
  return { id: entry.id, expected, current, entry, discover: [], preview: buildSingleUpdatePreview(entry, { checkOnly: true }) };
}

test('oracle rejects false current, manual, stale, missing, malformed, off-PATH and shadowed installs', () => {
  for (const expected of [prior, current]) {
    const o = observation(expected);
    const check = (patch) => checkUpgradeObservation({ ...o, ...patch });
    assert.equal(check({}), null);
    assert.equal(check({ discover: [{ id: 'codex', alreadyInstalled: true }] }), null);
    for (const discover of [null, {}, [{ id: 'codex', alreadyInstalled: false }]]) assert.equal(check({ discover }), 'discover-install');
    for (const patch of [{ installed: false }, { inPath: false }, { latestVersion: null }, { updateStatus: 'unknown' },
      { installedVersion: '1.10.2' }, { duplicates: [{}] }]) assert.ok(check({ entry: { ...o.entry, ...patch } }));
    for (const patch of [{ checkOnly: false }, { id: 'other' }, { ok: false }, { kind: 'utility' },
      { installedVersion: '1.10.2' }, { latestVersion: prior }, { updateStatus: 'unknown' }]) {
      assert.equal(check({ preview: { ...o.preview, ...patch } }), 'check-version');
    }
  }
  const o = observation();
  assert.equal(checkUpgradeObservation({ ...o, preview: { ...o.preview, planned: [] } }), 'no-update-action');
  assert.equal(checkUpgradeObservation({ ...o, entry: { ...o.entry, ignored: true } }), 'no-update-action');
});

const success = (json = null, stdout = '') => ({ json, code: 0, timedOut: false, stdout, stderr: '' });

// Install a real local package layout. Neither npm nor an upstream executable runs in these tests.
function seedHarness(layout, version, first, item) {
  const { id, latestSource: { pkg: name } } = item;
  const pkg = path.join(layout.npmModules, name);
  const script = path.join(pkg, 'cli.js');
  writeFileAtomic(path.join(pkg, 'package.json'), JSON.stringify({ name, version, bin: { [id]: 'cli.js' } }));
  // Cline can start a detached npm update even on --version. Record the attempt synchronously.
  const autoUpdate = id === 'cline'
    ? "if (process.env.CLINE_NO_AUTO_UPDATE !== '1') require('node:fs').mkdirSync('self-update', { recursive: true });"
    : '';
  writeFileAtomic(script, `#!/usr/bin/env node\n${autoUpdate}\nconsole.log("${id}-cli ${version}");\n`, { mode: 0o700 });
  const shim = path.join(layout.npmBin, win ? id + '.cmd' : id);
  if (first && win) writeFileAtomic(shim, `@echo off\r\nnode "%~dp0${path.relative(layout.npmBin, script)}" %*\r\n`);
  else if (first) fs.symlinkSync(script, shim);
  return shim;
}

function fixture(fault = '', item = codex) {
  const calls = [];
  const roots = new Set();
  const environments = [];
  let upgraded = false;
  let scannedAction;
  let activePath;
  const runCmd = async (file, args, opts) => {
    const { env, cwd } = opts;
    const layout = buildSandboxLayout(env.HM_SANDBOX_ROOT);
    roots.add(layout.root);
    environments.push({ env: { ...env }, cwd });
    const version = upgraded && fault !== 'noop' ? current : prior;
    const { entry } = observation(version, item);
    if (!activePath) {
      calls.push(['seed', ...args]);
      if (fault === 'timeout') return { ...success(), timedOut: true };
      activePath = seedHarness(layout, prior, true, item);
      if (fault === 'escape') {
        fs.unlinkSync(activePath);
        fs.symlinkSync(process.execPath, activePath);
      }
      return success();
    }
    if (file !== process.execPath || !args[0]?.endsWith('hm.js')) {
      calls.push(['probe', ...args]);
      if (fault === 'stale' && upgraded) return success(null, prior);
      const result = await runSubprocess(file, args, opts);
      if (fs.existsSync(path.join(cwd, 'self-update'))) calls.push(['self-update']);
      return result;
    }
    calls.push(args.slice(1));
    entry.activePath = activePath;
    if (args[1] === 'status') {
      if (fault === 'bad-status') return success(null);
      if (fault === 'real') {
        const res = await runSubprocess(file, [...args, '--offline'], opts);
        const scanned = res.json?.harnesses?.find((h) => h.id === item.id);
        // Supply only the network fields that offline status lacks.
        if (scanned) {
          scannedAction = scanned.updateAction;
          Object.assign(scanned, { latestVersion: current, updateStatus: entry.updateStatus });
        }
        return res;
      }
      return success({ harnesses: [entry] });
    }
    if (args[1] === 'discover') {
      if (fault === 'real') return runSubprocess(file, [...args, '--offline'], opts);
      return success(fault === 'visible' ? [{ id: item.id, alreadyInstalled: false }] : []);
    }
    if (args.includes('--check')) {
      if (scannedAction) entry.updateAction = scannedAction;
      const check = buildSingleUpdatePreview(entry, { checkOnly: true });
      if (fault === 'false-current') check.updateStatus = 'up-to-date';
      return success(check);
    }
    upgraded = true;
    if (fault === 'exception') throw new Error('private diagnostic');
    if (fault === 'failure') return { ...success(), code: 1 };
    if (fault === 'bad-update') return success({ ok: true, id: 'other' });
    if (fault !== 'noop') seedHarness(layout, current, false, item);
    if (fault === 'duplicate') {
      const extra = path.join(layout.localBin, path.basename(activePath));
      if (win) fs.copyFileSync(activePath, extra);
      else fs.symlinkSync(activePath, extra);
    }
    return success(formatUpdateResultRecord(entry, { code: 0 }, true));
  };
  return { calls, roots, environments, runCmd, fetchImpl: response(packument) };
}

test('isolated downlevel -> outdated -> hm update -> current exercises real offline status, discover and executable', async () => {
  const f = fixture('real');
  const result = await exerciseUpgrade(codex, {
    ...f, hostEnv: { ...process.env, HTTPS_PROXY: 'https://example@example.invalid' },
  });
  assert.equal(result.status, 'passed', result.reason);
  assert.equal(f.roots.size, 1);
  const [root] = f.roots;
  const layout = buildSandboxLayout(root);
  for (const { env, cwd } of f.environments) {
    assert.equal(env.HM_SANDBOX_PROBES, '1');
    assert.equal(env.HOME, layout.home);
    assert.equal(env.npm_config_prefix, layout.npmPrefix);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(cwd, layout.work);
  }
  assert.equal(fs.existsSync(root), false);
  assert.match(f.calls[0].join(' '), /@openai\/codex@1\.10\.1/);
  const checks = [['status', '--fresh', '--no-desktop', '--json'], ['discover', 'cli', '--limit', 'all', '--json'],
    ['update', 'codex', '--check', '--json']];
  assert.deepEqual(f.calls.slice(1).filter(([c]) => c !== 'probe'), [...checks, ['update', 'codex', '--json'], ...checks]);
  assert.equal(f.calls.filter(([c]) => c === 'probe').length, 2);
});

test('Cline probes leave the upgrade to hm before and after the version change (#1490)', async () => {
  const cline = catalog.find((item) => item.id === 'cline');
  const f = fixture('real', cline);
  const result = await exerciseUpgrade(cline, f);
  assert.equal(result.status, 'passed', result.reason);
  assert.equal(f.calls.some(([cmd]) => cmd === 'self-update'), false);
  for (const { env } of f.environments) assert.equal(env.CLINE_NO_AUTO_UPDATE, '1');
  const steps = f.calls.filter(([cmd]) => cmd === 'update' || cmd === 'probe');
  // Windows wraps the probe in cmd.exe, so compare only its position.
  assert.deepEqual(steps.map((args) => args[0] === 'probe' ? ['probe'] : args), [
    ['update', 'cline', '--check', '--json'],
    ['probe'],
    ['update', 'cline', '--json'],
    ['update', 'cline', '--check', '--json'],
    ['probe'],
  ]);
});

test('lifecycle fails closed on detection, process, update, and shim regressions and always cleans up', async () => {
  const faults = {
    timeout: 'seed-timeout', 'bad-status': 'before-status-version', visible: 'before-discover-install',
    'false-current': 'before-check-version', exception: 'update', failure: 'update', 'bad-update': 'update-result',
    noop: 'update-silent-noop', stale: 'after-stale-shim',
    ...(!win ? { duplicate: 'after-duplicate-shim', escape: 'before-unconfined-active-path' } : {}),
  };
  for (const [fault, reason] of Object.entries(faults)) {
    const f = fixture(fault);
    const result = await exerciseUpgrade(codex, f);
    assert.equal(result.status, 'failed', fault);
    assert.equal(result.reason, reason, fault);
    if (reason.startsWith('before-')) assert.ok(!f.calls.some((a) => a.join(' ') === 'update codex --json'));
    assert.equal(fs.existsSync([...f.roots][0]), false);
    assert.doesNotMatch(JSON.stringify(result), /private diagnostic|hm-disc-qa-/);
  }
});

test('uv seeds a sandbox venv without permanently pinning the tool receipt', async (t) => {
  const dir = temp(t);
  writeFileAtomic(path.join(dir, win ? 'uv.exe' : 'uv'), 'fixture', { mode: 0o700 });
  const calls = [];
  const result = await exerciseUpgrade(aider, {
    hostEnv: { ...process.env, PATH: dir }, fetchImpl: response(project),
    runCmd: async (_file, args, { env }) => {
      calls.push({ args, env });
      return success();
    },
  });
  assert.equal(result.reason, 'before-status-version');
  const { env } = calls[0];
  assert.match(calls[0].args.join(' ').replaceAll('"', ''), /tool install aider-chat/);
  assert.ok(calls[1].args.join(' ').includes(path.join(env.UV_TOOL_DIR, 'aider-chat')));
  assert.ok(calls[1].args.join(' ').includes('aider-chat==' + prior));
  assert.equal(fs.existsSync(env.HM_SANDBOX_ROOT), false);
});

test('CLI exits nonzero on upstream failure and emits no raw diagnostics', async () => {
  const reports = [];
  const code = await main(['--only', 'codex,goose'], {
    stdout: (s) => reports.push(s), fetchImpl: async () => { throw new Error('private diagnostic'); },
  });
  assert.equal(code, 1);
  assert.doesNotMatch(reports[0], /private diagnostic/);
  const report = JSON.parse(reports[0]);
  assert.equal(report.ok, false);
  assert.deepEqual(report.results.map((i) => i.status).sort(), ['failed', 'unpinnable']);
});

test('missing or malformed current PyPI files fail instead of skipping a pinned upgrade', async () => {
  for (const releases of [{ [prior]: [{}] }, { [current]: null }, { [current]: [null] }]) {
    const result = await resolve(aider, { ...project, releases });
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'invalid-metadata');
  }
  for (const files of [[], [{ yanked: true }]]) {
    assert.equal((await resolve(aider, { ...project, releases: { [current]: files } })).status, 'unpinnable');
  }
});

test('both phases need one planned target with matching arguments, version and currency flag', () => {
  for (const expected of [prior, current]) {
    const o = observation(expected);
    const planned = o.preview.planned[0];
    const wrong = ['install', '-g', 'other@latest'];
    for (const patch of [
      { args: wrong }, { args: [] }, { planned: [] }, { planned: [planned, planned] },
      ...[{ args: wrong }, { args: null }, { cmd: 'other' }, { installedVersion: '1.0.0' },
        { alreadyUpToDate: expected !== current }].map((change) => ({ planned: [{ ...planned, ...change }] })),
    ]) {
      assert.equal(checkUpgradeObservation({ ...o, preview: { ...o.preview, ...patch } }), 'no-update-action');
    }
  }
});
