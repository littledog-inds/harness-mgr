import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { MAX_CAPTURE_BYTES, runSubprocess } from '../../scripts/discover-live-install-qa.mjs';
import { exerciseUpgrade, main } from '../../scripts/discover-live-upgrade-qa.mjs';
import { loadDiscoverCatalogForPlatform } from '../../scripts/lib/discover-live-core.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

test('#1515 Cloudflare resolves an empty tag list through real Git after an HTTP 403', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hm tags '));
  t.after(() => rmTemp(repo));
  execFileSync('git', ['init', '--bare', '--quiet', repo], { shell: false });
  const server = createServer((req, res) => {
    res.writeHead(403, { 'x-ratelimit-remaining': '0' });
    res.end('private diagnostic');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const requests = [];
  const commands = [];
  const remote = 'https://github.com/cloudflare/skills.git';
  let output;
  const code = await main(['--category', 'skills', '--only', 'skill-cloudflare', '--max-age-releases', '1'], {
    stdout: text => { output = text; },
    hostEnv: { ...process.env, GH_TOKEN: 'private diagnostic', HTTPS_PROXY: 'https://user@example.invalid' },
    fetchImpl: (url, init) => {
      requests.push(url);
      return fetch('http://127.0.0.1:' + server.address().port, init);
    },
    runCmd: (file, args, opts) => {
      commands.push({ file, args, opts });
      // Redirect Git itself so Windows batch arguments also pass through unchanged.
      return runSubprocess(file, args, { ...opts, env: {
        ...opts.env, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'url.' + pathToFileURL(repo).href + '.insteadOf', GIT_CONFIG_VALUE_0: remote,
      } });
    },
  });
  assert.deepEqual(requests, ['https://api.github.com/repos/cloudflare/skills/tags?per_page=100']);
  assert.equal(code, 0, output);
  const report = JSON.parse(output);
  assert.deepEqual(report.failures, []);
  assert.equal(report.results[0].coverage, 'unpinnable');
  assert.equal(report.results[0].reason, 'no-stable-current');
  assert.equal(commands.length, 1);
  const { args, opts } = commands[0];
  assert.ok(args.join(' ').replaceAll('"', '').endsWith('ls-remote --tags --refs -- ' + remote));
  assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(opts.env.GH_TOKEN, undefined);
  assert.equal(opts.env.HTTPS_PROXY, undefined);
  assert.ok(opts.timeoutMs > 0 && opts.timeoutMs <= 30_000);
  assert.equal(fs.existsSync(opts.env.HM_SANDBOX_ROOT), false);
});

test('Git failure or timeout never hides a registry error on any skill platform', async () => {
  for (const [platform, isWsl] of [['win32', false], ['darwin', false], ['linux', false], ['linux', true]]) {
    const item = loadDiscoverCatalogForPlatform({ platform, isWsl }).find(i => i.id === 'skill-cloudflare');
    for (const [code, timedOut, stdout] of [[128, false, ''], [0, true, ''], [0, false, 'a'.repeat(MAX_CAPTURE_BYTES)]]) {
      const roots = [];
      const result = await exerciseUpgrade(item, {
        fetchImpl: () => new Response(null, { status: 503 }),
        runCmd: (file, args, { env }) => {
          roots.push(env.HM_SANDBOX_ROOT);
          return { code, timedOut, stdout, stderr: 'private diagnostic' };
        },
      });
      assert.deepEqual(result, { id: item.id, status: 'failed', source: 'skill', reason: 'registry-http' });
      assert.equal(roots.length, 1);
      assert.equal(fs.existsSync(roots[0]), false);
    }
  }
});

test('a recovered tag pair enters the normal seed path and preserves a clone failure', async () => {
  const item = loadDiscoverCatalogForPlatform().find(i => i.id === 'skill-cloudflare');
  const calls = [];
  const roots = new Set();
  const result = await exerciseUpgrade(item, {
    fetchImpl: () => new Response(null, { status: 429 }),
    runCmd: (file, args, { env }) => {
      roots.add(env.HM_SANDBOX_ROOT);
      const command = args.join(' ').replaceAll('"', '');
      calls.push(command);
      if (command.includes('ls-remote')) {
        const stdout = ['v1.0.0', 'v1.1.0'].map(tag => 'b'.repeat(40) + '\trefs/tags/' + tag + '\n').join('');
        return { code: 0, stdout, timedOut: false };
      }
      return { code: 128, stderr: 'private diagnostic', timedOut: false };
    },
  });
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes('clone --depth 1 --branch v1.0.0 -- https://github.com/cloudflare/skills.git'));
  assert.equal(roots.size, 1);
  assert.equal(fs.existsSync([...roots][0]), false);
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'seed');
  assert.equal(result.exitCode, 128);
  assert.equal(result.prior, '1.0.0');
  assert.equal(result.current, '1.1.0');
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
});

test('direct cancellation stops the pending lookup process before its timeout', async (t) => {
  const controller = new AbortController();
  const server = createServer(() => controller.abort());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const item = loadDiscoverCatalogForPlatform().find(i => i.id === 'skill-cloudflare');
  let child;
  const result = await exerciseUpgrade(item, {
    signal: controller.signal,
    fetchImpl: () => new Response(null, { status: 429 }),
    runCmd: async (file, args, opts) => {
      // The server cancels only after this child connects. Keep the request pending.
      const url = 'http://127.0.0.1:' + server.address().port;
      child = await runSubprocess(process.execPath, ['-e', 'fetch(process.argv[1])', url], {
        ...opts, windowsVerbatimArguments: false, timeoutMs: 5000,
      });
      return child;
    },
  });
  assert.equal(result.reason, 'cancelled');
  assert.equal(child.timedOut, false);
  assert.notEqual(child.code, 0);
});
