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
import { buildSandboxEnv, buildSandboxLayout, loadDiscoverCatalogForPlatform } from '../../scripts/lib/discover-live-core.mjs';
import { upgradeFailures, upgradeReport } from '../../scripts/lib/discover-upgrade-report.mjs';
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

const remotionId = 'skill-remotion';
const args = ['--category', 'skills', '--only', remotionId, '--max-age-releases', '1'];
const fetchImpl = async () => new Response('private', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });

test('#1516 the CLI checks a real untagged Git repository when GitHub throttles Remotion', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm skill tags '));
  t.after(() => rmTemp(root));
  const repo = path.join(root, 'empty.git');
  execFileSync('git', ['init', '--quiet', '--bare', repo], { cwd: root, shell: false,
    env: { ...buildSandboxEnv(buildSandboxLayout(root)), PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' } });
  let report;
  const calls = [];
  const code = await main(args, {
    fetchImpl, stdout: (text) => { report = JSON.parse(text); },
    hostEnv: { ...process.env, GH_TOKEN: 'private', HTTPS_PROXY: 'https://private@example.invalid' },
    runCmd: async (file, rawArgs, opts) => {
      const argv = gitArgs(rawArgs, opts);
      calls.push({ file, argv, opts });
      if (!argv.includes('ls-remote')) throw new Error('unexpected installer');
      return runSubprocess(file, rawArgs, { ...opts, env: {
        ...opts.env, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_1: 'url.' + pathToFileURL(repo).href + '.insteadOf', GIT_CONFIG_VALUE_1: argv.at(-1),
      } });
    },
  });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  const { argv, opts } = calls[0];
  assert.equal(argv.at(-1), 'https://github.com/remotion-dev/skills.git');
  assert.ok(argv.includes('--tags') && argv.includes('--refs'));
  assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(opts.env.GH_TOKEN, undefined);
  assert.equal(opts.env.HTTPS_PROXY, undefined);
  assert.ok(opts.timeoutMs > 0 && opts.timeoutMs <= 30_000);
  assert.ok(!fs.existsSync(opts.cwd));
  assert.equal(report.results[0].reason, 'no-stable-current');
  assert.equal(report.results[0].coverage, 'unpinnable');
  assert.deepEqual(upgradeFailures([report]), []);
});

test('#1516 Remotion across platform catalogs keeps failed lookups visible without leaking output', async () => {
  for (const [platform, isWsl] of [['linux', false], ['linux', true], ['darwin', false], ['win32', false]]) {
    const item = loadDiscoverCatalogForPlatform({ platform, isWsl }).find((i) => i.id === remotionId);
    let calls = 0;
    const denied = await exerciseUpgrade(item, {
      fetchImpl: async () => new Response('private', { status: 403 }),
      runCmd: async () => { calls++; throw new Error('unexpected Git retry'); },
    });
    assert.equal(calls, 0);
    assert.equal(denied.reason, 'registry-http');
    assert.equal(denied.httpStatus, 403);
    const row = await exerciseUpgrade(item, { fetchImpl, runCmd: async () => ({
      code: 128, stderr: 'private', stdout: '', timedOut: false,
    }) });
    assert.equal(row.status, 'failed');
    assert.equal(row.reason, 'registry-unavailable');
    assert.equal(row.exitCode, 128);
    assert.equal(row.httpStatus, 403);
    assert.doesNotMatch(JSON.stringify(row), /private/);
    const detail = (httpStatus, reason = row.reason, exitCode = row.exitCode) => upgradeFailures([upgradeReport({
      platform, isWsl, dryRun: false, maxAgeReleases: 1, results: [{ ...row, httpStatus, reason, exitCode }],
    })])[0].detail;
    assert.match(detail(row.httpStatus), /registry-unavailable http=403 exit=128$/);
    assert.match(detail(denied.httpStatus, denied.reason, null), /registry-http http=403$/);
    assert.match(detail(429, 'registry-timeout', null), /registry-timeout http=429$/);
    for (const invalid of ['403 private', 200, 600, 403.5]) assert.match(detail(invalid), /registry-unavailable exit=128$/);
  }
});

test('#1516 cancellation stops a pending Git probe before sandbox cleanup', async () => {
  const item = loadDiscoverCatalogForPlatform().find((i) => i.id === remotionId);
  const controller = new AbortController();
  let work;
  let result;
  const row = await exerciseUpgrade(item, {
    signal: controller.signal, fetchImpl,
    runCmd: async (_file, _args, opts) => {
      work = opts.cwd;
      const pending = runSubprocess(process.execPath, ['-e', 'setInterval(() => {}, 60000)'],
        { ...opts, timeoutMs: 5000 });
      controller.abort();
      result = await pending;
      return result;
    },
  });
  assert.equal(row.reason, 'cancelled');
  assert.equal(result.timedOut, false);
  assert.notEqual(result.code, 0);
  assert.ok(!fs.existsSync(work));
});

test('#1516 Windows cancellation stops the child even if taskkill fails or leaves it alive', () => {
  // Isolate the platform override in its own process. Replace only taskkill, never the target.
  const script = `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const moduleUrl = process.argv[1];
    await import(moduleUrl);
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { runSubprocess } = await import(moduleUrl + '?win');
    const spawn = cp.spawn;
    let attempts = 0;
    cp.spawn = (cmd, args, opts) => cmd.endsWith('taskkill.exe')
      ? spawn(process.execPath, ['-e', 'process.exit(' + attempts++ + ')'], opts)
      : spawn(cmd, args, opts);
    syncBuiltinESMExports();
    for (const code of [0, 1]) {
      const controller = new AbortController();
      const pending = runSubprocess(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 2000)'], {
        env: process.env, cwd: process.cwd(), signal: controller.signal, timeoutMs: 1000, termGraceMs: 500,
      });
      controller.abort();
      const result = await pending;
      console.log(attempts === code + 1 && !result.timedOut && result.code !== 0);
    }`;
  const url = new URL('../../scripts/discover-live-install-qa.mjs', import.meta.url);
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', script, url.href],
    { shell: false, timeout: 15_000, encoding: 'utf8' });
  assert.deepEqual(result.trim().split(/\r?\n/), ['true', 'true']);
});
