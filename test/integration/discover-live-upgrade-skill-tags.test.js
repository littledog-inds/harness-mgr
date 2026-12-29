import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildSafeCmdBatchArgs } from '../../src/updater.js';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { MAX_CAPTURE_BYTES, runSubprocess } from '../../scripts/discover-live-install-qa.mjs';
import { exerciseUpgrade, main } from '../../scripts/discover-live-upgrade-qa.mjs';
import { loadDiscoverCatalogForPlatform } from '../../scripts/lib/discover-live-core.mjs';
import { upgradeFailures } from '../../scripts/lib/discover-upgrade-report.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const id = 'skill-playwright-cli';
const item = loadDiscoverCatalogForPlatform().find((i) => i.id === id);
const url = 'https://github.com/' + item.skillRepo + '.git';
const unavailable = async () => new Response('private diagnostic', { status: 429 });

function gitArgs(args, opts) {
  if (!opts.windowsVerbatimArguments) return args;
  // executableInvocation rejects embedded quotes and percent signs for batch files.
  const [wrapper, ...argv] = args[3].slice(2, -2).split('" "');
  assert.match(wrapper, /[\\/]git\.cmd$/i);
  assert.deepEqual(args, buildSafeCmdBatchArgs(wrapper, argv));
  return argv;
}

test('#1517 Git fixtures see the same arguments through the Windows batch wrapper', () => {
  const dir = 'C:\\QA files\\1.0.0';
  for (const args of [
    ['ls-remote', '--tags', '--refs', '--', url],
    ['clone', '--depth', '1', '--branch', 'v1.0.0', '--', url, dir],
    ['-C', dir, 'rev-parse', 'HEAD', 'refs/tags/v1.0.0^{commit}'],
  ]) {
    const batch = buildSafeCmdBatchArgs('C:\\QA files\\git.cmd', args);
    assert.deepEqual(gitArgs(batch, { windowsVerbatimArguments: true }), args);
    assert.deepEqual(gitArgs(args, {}), args);
  }
});

test('#1517 recover from tags API failure using real Git and distinguish releases without skills', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm git tags '));
  t.after(() => rmTemp(root));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root,
    USERPROFILE: root, XDG_CONFIG_HOME: root, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: root, env, shell: false });
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture');
  for (const tag of ['v0.171.0', 'v0.180.0', 'v0.181.0-beta']) git('tag', tag);
  let sandbox;
  const calls = [];
  const runCmd = (file, rawArgs, opts) => {
    const args = gitArgs(rawArgs, opts);
    sandbox = opts.env.HM_SANDBOX_ROOT;
    assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0');
    assert.ok(['ls-remote', 'clone', '-C'].includes(args[0]));
    if (args[0] !== '-C') assert.ok(args.includes(url));
    calls.push(args[0]);
    // Let Git redirect the remote without changing cmd.exe quoting or expanding URL escapes.
    return runSubprocess(file, rawArgs, { ...opts, env: {
      ...opts.env, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'url.' + pathToFileURL(root).href + '.insteadOf', GIT_CONFIG_VALUE_0: url,
    } });
  };
  let report;
  const code = await main(['--category', 'skills', '--only', id, '--max-age-releases', '1'], {
    runCmd, fetchImpl: unavailable, stdout: (s) => { report = JSON.parse(s); },
  });
  assert.equal(code, 0, JSON.stringify(report.results));
  assert.deepEqual(calls, ['ls-remote', 'clone', '-C', 'clone', '-C']);
  assert.equal(fs.existsSync(sandbox), false);
  assert.deepEqual(report.results, [{ id, source: 'skill', prior: '0.171.0', current: '0.180.0', age: 1,
    status: 'unpinnable', reason: 'no-skill-manifests', category: 'skills', coverage: 'unpinnable' }]);
  assert.deepEqual(upgradeFailures([report]), []);
});

test('#1517 partial tags, wrong skills and failed Git remain failures across platform catalogs', async () => {
  for (const [platform, isWsl] of [['win32', false], ['darwin', false], ['linux', false], ['linux', true]]) {
    const target = loadDiscoverCatalogForPlatform({ platform, isWsl }).find((i) => i.id === id);
    for (const fault of ['prior', 'current', 'wrong', 'exit', 'timeout']) {
      let sandbox;
      const runCmd = async (file, rawArgs, opts) => {
        const args = gitArgs(rawArgs, opts);
        sandbox = opts.env.HM_SANDBOX_ROOT;
        const ok = { code: 0, timedOut: false, stdout: '', stderr: 'private diagnostic' };
        if (args[0] === 'ls-remote') {
          if (fault === 'exit' || fault === 'timeout') return { ...ok, code: 1, timedOut: fault === 'timeout' };
          return { ...ok, stdout: ['1.0.0', '2.0.0'].map((v) => 'a'.repeat(40) + '\trefs/tags/v' + v + '\n').join('') };
        }
        if (args[0] === '-C') return { ...ok, stdout: 'abc\nabc\n' };
        assert.equal(args[0], 'clone');
        const dir = args.at(-1);
        fs.mkdirSync(dir);
        if (fault === 'wrong' || fault === (path.basename(dir) === '1.0.0' ? 'prior' : 'current')) {
          const name = fault === 'wrong' ? 'other' : target.skillIds[0];
          writeFileAtomic(path.join(dir, 'SKILL.md'), '---\nname: ' + name + '\n---\n');
        }
        return ok;
      };
      const result = await exerciseUpgrade(target, { runCmd, fetchImpl: unavailable });
      assert.equal(result.status, 'failed');
      assert.equal(result.reason, fault === 'exit' ? 'registry-unavailable' :
        fault === 'timeout' ? 'registry-timeout' : 'incomplete-skill-tag', platform + fault);
      assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
      assert.ok(sandbox && !fs.existsSync(sandbox));
    }
  }
});

test('#1517 a cancelled or truncated lookup cannot start a checkout', async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const refs = Promise.withResolvers();
    const calls = [];
    const pending = exerciseUpgrade(item, {
      fetchImpl: unavailable, signal: controller.signal,
      runCmd: (file, args, opts) => {
        calls.push(gitArgs(args, opts)[0]);
        started.resolve(opts.env.HM_SANDBOX_ROOT);
        return refs.promise;
      },
    });
    const root = await started.promise;
    assert.equal(fs.existsSync(root), true);
    if (cancel) controller.abort();
    const prefix = 'a'.repeat(40) + '\trefs/tags/';
    const stdout = prefix + 'v1.0.0\n' + prefix + 'x'.repeat(MAX_CAPTURE_BYTES - prefix.length * 2 - 8) + '\n';
    refs.resolve({ code: 0, timedOut: false, stdout, stderr: '' });
    const result = await pending;
    assert.deepEqual(calls, ['ls-remote']);
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, cancel ? 'cancelled' : 'invalid-metadata');
    assert.equal(fs.existsSync(root), false);
  }
});

test('#1517 an early stop after API resolution keeps the version range in the failure report', async () => {
  const controller = new AbortController();
  const metadata = Promise.withResolvers();
  const started = Promise.withResolvers();
  const pending = exerciseUpgrade(item, {
    signal: controller.signal,
    fetchImpl: async () => ({ ok: true, json() { started.resolve(); return metadata.promise; } }),
  });
  await started.promise;
  controller.abort();
  metadata.resolve([{ name: 'v1.0.0' }, { name: 'v2.0.0' }]);
  const result = await pending;
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'cancelled');
  assert.deepEqual([result.prior, result.current, result.age], ['1.0.0', '2.0.0', 1]);
});
