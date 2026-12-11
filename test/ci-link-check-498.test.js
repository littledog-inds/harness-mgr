import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');
const workflow = () => read('.github', 'workflows', 'link-check.yml');
const config = () => read('.lychee.toml');

/** Return the compiled `exclude` regexes from `.lychee.toml` (TOML literal strings). */
function excludes() {
  const block = /^exclude = \[\n([\s\S]*?)^\]/m.exec(config());
  assert.ok(block, '.lychee.toml needs a multi-line exclude array');
  return [...block[1].matchAll(/^\s*'([^']+)',/gm)].map((m) => new RegExp(m[1]));
}
const excluded = (url) => excludes().some((re) => re.test(url));

test('#498: link check runs weekly and on demand, never on pull requests or pushes', () => {
  const yml = workflow();
  assert.match(yml, /^ {2}schedule:\n {4}- cron: '\d{1,2} \d{1,2} \* \* [0-6]'$/m);
  assert.match(yml, /^ {2}workflow_dispatch:/m);
  assert.doesNotMatch(yml, /^ {2}(pull_request|pull_request_target|push|merge_group):/m);
});

test('#498: link check uses a SHA-pinned lychee-action with read-only permissions', () => {
  const yml = workflow();
  assert.match(yml, /uses: lycheeverse\/lychee-action@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m);
  assert.match(yml, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(yml, /: write\b/);
});

test('#498: link check covers the three targets, loads the config, and fails into the job summary', () => {
  const args = /^ {10}args: (.+)$/m.exec(workflow())?.[1] ?? '';
  // lychee only auto-loads `lychee.toml`, so the dotfile must be named explicitly.
  assert.match(args, /--config \.lychee\.toml /);
  for (const target of ['README.md', "'docs/**/*.md'", 'catalog/registry.json']) {
    assert.ok(args.split(/\s+/).includes(target), `args must include ${target}`);
  }
  assert.match(workflow(), /^ {10}fail: true$/m);
  assert.match(workflow(), /^ {10}jobSummary: true$/m);
});

test('#498: lychee config bounds timeouts and retries and tolerates rate limiting', () => {
  const toml = config();
  for (const key of ['timeout', 'max_retries', 'retry_wait_time', 'max_concurrency']) {
    assert.match(toml, new RegExp(`^${key} = [1-9]\\d*$`, 'm'));
  }
  // Exact list: a wider range such as "200..=499" would hide every dead link.
  assert.match(toml, /^accept = \["200\.\.=299", "429"\]$/m);
});

test('#498: lychee excludes local, placeholder, and bot-blocked URLs', () => {
  for (const url of [
    'http://localhost:3000/',
    'http://127.0.0.1:8080/health',
    'http://[::1]/',
    'https://example.com/path',
    'https://docs.example.org/',
    'https://%3Chost%3E:%3Cport%3E/',
    'https://%3chost%3e/',
    'https://api.github.com/',
    'https://www.npmjs.com/package/harness-mgr',
  ]) {
    assert.ok(excluded(url), `${url} should be excluded`);
  }
});

test('#498: lychee excludes do not hide real links', () => {
  for (const url of [
    'https://github.com/littledog-inds/harness-mgr',
    'https://api.github.com/repos/lycheeverse/lychee-action',
    'https://localhost.run/docs',
    'https://example.com.attacker.test/',
    'https://notexample.com/',
    'https://nodejs.org/en/download',
  ]) {
    assert.ok(!excluded(url), `${url} should be checked`);
  }
});

test('#498: docs/ci.md documents the link check and how to run it locally', () => {
  const doc = read('docs', 'ci.md');
  assert.match(doc, /\[`link-check\.yml`\]\(\.\.\/\.github\/workflows\/link-check\.yml\)/);
  assert.match(doc, /lychee --config \.lychee\.toml/);
});
