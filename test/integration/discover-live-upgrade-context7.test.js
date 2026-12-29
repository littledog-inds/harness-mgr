import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { buildSafeCmdBatchArgs } from '../../src/updater.js';
import { runSubprocess } from '../../scripts/discover-live-install-qa.mjs';
import { exerciseUpgrade, main } from '../../scripts/discover-live-upgrade-qa.mjs';
import { loadDiscoverCatalogForPlatform } from '../../scripts/lib/discover-live-core.mjs';
import { upgradeFailures, upgradeMarkdown } from '../../scripts/lib/discover-upgrade-report.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const id = 'skill-context7';
const url = 'https://github.com/upstash/context7.git';
const tags = [{ name: 'v1.0.0' }, { name: '1.1.0' }];
const response = (status) => new Response(status === 200 ? JSON.stringify(tags) : 'private detail', {
  status, headers: status === 403 ? { 'x-ratelimit-remaining': '0' } : {},
});

function gitArgs(args) {
  if (args[0] !== '/d') return args;
  // executableInvocation rejects embedded quotes. Only decode our quoted git.cmd format.
  const [shim, ...tokens] = args[3].slice(2, -2).split('" "');
  assert.match(shim, /\\git\.cmd$/i);
  assert.deepEqual(args, buildSafeCmdBatchArgs(shim, tokens));
  return tokens;
}

test('#1514 Git fixture sees the same arguments through the Windows sandbox wrapper', () => {
  const shim = 'C:\\qa sandbox\\git.cmd';
  const dir = 'C:\\qa sandbox\\1.0.0';
  for (const args of [
    ['ls-remote', '--tags', '--refs', '--', url],
    ['clone', '--depth', '1', '--branch', tags[0].name, '--', url, dir],
    ['-C', dir, 'rev-parse', 'HEAD', 'refs/tags/v1.0.0^{commit}'],
  ]) {
    assert.deepEqual(gitArgs(buildSafeCmdBatchArgs(shim, args)), args);
  }
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm skill tags '));
  t.after(() => rmTemp(dir));
  const config = path.join(dir, 'fixture.gitconfig');
  writeFileAtomic(config, '');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir,
    USERPROFILE: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config };
  assert.ok(fs.statSync(env.GIT_CONFIG_GLOBAL).isFile());
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, shell: false, timeout: 30_000 });
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture');
  git('tag', tags[0].name);
  git('tag', tags[1].name);
  git('tag', 'release\u00a0notes');
  git('config', '--file', config, 'url.' + pathToFileURL(dir).href + '.insteadOf', url);
  return { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config, GIT_ALLOW_PROTOCOL: 'file' };
}

test('#1514 real Git lists and checks both tags even when the skill API is unavailable', async (t) => {
  const gitEnv = fixture(t);
  for (const status of [200, 403, 429, 503]) {
    let report;
    let root;
    const calls = [];
    const res = response(status);
    const code = await main(['--category', 'skills', '--only', id, '--max-age-releases', '1'], {
      fetchImpl: async () => res,
      runCmd: async (file, commandArgs, opts) => {
        const args = gitArgs(commandArgs);
        root = opts.env.HM_SANDBOX_ROOT;
        calls.push(args[0]);
        assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0');
        if (args[0] !== '-C') assert.ok(args.includes(url));
        return runSubprocess(file, commandArgs, { ...opts, env: { ...opts.env, ...gitEnv } });
      },
      stdout: (text) => { report = JSON.parse(text); },
    });
    assert.equal(code, 0, JSON.stringify(report.results));
    assert.ok(res.bodyUsed);
    assert.deepEqual(calls, [...(status === 200 ? [] : ['ls-remote']), 'clone', '-C', 'clone', '-C']);
    assert.ok(root && !fs.existsSync(root));
    assert.deepEqual(report.results, [{ id, source: 'skill', category: 'skills', prior: '1.0.0', current: '1.1.0',
      age: 1, coverage: 'unpinnable', status: 'unpinnable', reason: 'no-skill-manifests' }]);
    assert.match(upgradeMarkdown(report), /unpinnable \| no-skill-manifests/);
    assert.deepEqual(upgradeFailures([report]), []);
  }
});

test('#1514 no platform hides failed lookups, removed skills or unrelated skill files', async () => {
  for (const [platform, isWsl] of [['win32', false], ['darwin', false], ['linux', false], ['linux', true]]) {
    const item = loadDiscoverCatalogForPlatform({ platform, isWsl }).find((i) => i.id === id);
    for (const [fault, reason] of [['404', 'registry-http'], ['git', 'registry-unavailable'], ['timeout', 'registry-timeout'],
      ['removed', 'incomplete-skill-tag'], ['unrelated', 'incomplete-skill-tag'], ['wrong', 'wrong-skill-tag']]) {
      const status = fault === '404' ? 404 : ['git', 'timeout'].includes(fault) ? 429 : 200;
      const calls = [];
      const result = await exerciseUpgrade(item, {
        fetchImpl: async () => response(status),
        runCmd: async (_file, commandArgs) => {
          const args = gitArgs(commandArgs);
          calls.push(args[0]);
          if (args[0] === 'ls-remote') return { code: 1, timedOut: fault === 'timeout', stderr: 'private detail' };
          if (args[0] === 'clone') {
            const dir = args.at(-1);
            fs.mkdirSync(dir);
            const name = fault === 'unrelated' ? 'another' : 'find-docs';
            if (fault === 'unrelated' || (fault === 'removed' && args.includes(tags[0].name))) {
              writeFileAtomic(path.join(dir, 'SKILL.md'), '---\r\nname: ' + name + '\r\n---\r\n');
            }
          }
          return { code: 0, timedOut: false, stdout: fault === 'wrong' ? 'abc\ndef\n' : 'abc\nabc\n' };
        },
      });
      assert.equal(result.status, 'failed', platform + fault);
      assert.equal(result.reason, reason, platform + fault);
      assert.doesNotMatch(JSON.stringify(result), /private detail/);
      if (status !== 200) assert.deepEqual(calls, status === 404 ? [] : ['ls-remote']);
    }
  }
});

test('#1514 cancellation during the Git lookup stops before checkout and removes the sandbox', async () => {
  const item = loadDiscoverCatalogForPlatform().find((i) => i.id === id);
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const calls = [];
  const result = exerciseUpgrade(item, {
    signal: controller.signal, fetchImpl: async () => response(429),
    runCmd: (_file, args, opts) => {
      calls.push(gitArgs(args)[0]);
      started.resolve(opts);
      return pending.promise;
    },
  });
  const opts = await Promise.race([started.promise, result.then(() => null)]);
  assert.ok(opts);
  assert.ok(fs.existsSync(opts.env.HM_SANDBOX_ROOT));
  assert.ok(opts.timeoutMs > 0 && opts.timeoutMs <= 30_000);
  controller.abort();
  pending.resolve({ code: 0, timedOut: false, stdout: '' });
  assert.equal((await result).reason, 'cancelled');
  assert.deepEqual(calls, ['ls-remote']);
  assert.ok(!fs.existsSync(opts.env.HM_SANDBOX_ROOT));
});
