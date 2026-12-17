import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { rmTemp } from '../helpers/rm-temp.js';

const workflow = (name) => fs.readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const ci = workflow('ci');
const release = workflow('release');
const installer = workflow('prepublish-e2e');
const bash = process.platform === 'win32'
  ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
  : '/bin/bash';

function stepScript(yaml, step) {
  const lines = yaml.split(`      - name: ${step}\n`)[1]?.split('        run: |\n')[1];
  assert.ok(lines, `missing script for ${step}`);
  return lines.split(/\n(?= {0,9}\S)/)[0].replace(/^ {10}/gm, '');
}

function runStep(script, cwd, env) {
  const res = spawnSync(bash, ['--noprofile', '--norc'], {
    input: script, cwd, env: { ...process.env, ...env }, encoding: 'utf8', shell: false, timeout: 15000,
  });
  assert.ifError(res.error);
  return res;
}

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hm installer-'));
  t.after(() => rmTemp(cwd));
  return cwd;
}

test('#831: the PR path check detects nested edits, removals and workflow changes, and fails closed on Git errors', (t) => {
  if (!fs.existsSync(bash)) return t.skip('Bash is unavailable');
  const cwd = fixture(t);
  const config = path.join(cwd, 'empty.gitconfig');
  fs.writeFileSync(config, '');
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    ...args], { cwd, env: gitEnv, shell: false, stdio: 'pipe' });
  git('init', '--quiet', '--template=');
  const script = stepScript(ci, 'Check installer paths in the PR merge commit');
  const output = path.join(cwd, '.git', 'step-output');
  const check = () => {
    fs.writeFileSync(output, '');
    return runStep(script, cwd, { ...gitEnv, GITHUB_OUTPUT: output });
  };
  git('commit', '--allow-empty', '-qm', 'Base');
  assert.notEqual(check().status, 0, 'missing first parent must fail the job');
  assert.equal(fs.readFileSync(output, 'utf8'), '');

  for (const file of ['docs/package.json', 'scripts/nested/with spaces.mjs', 'bin/hm.js',
    'packaging/nested/manifest', 'package.json', '.github/workflows/prepublish-e2e.yml']) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), 'fixture\n');
    for (const operation of ['add', 'rm']) {
      git(operation, '--', file);
      git('commit', '-qm', 'Fixture change');
      const res = check();
      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.readFileSync(output, 'utf8').trim(), `changed=${!file.startsWith('docs/')}`, `${operation} ${file}`);
    }
  }
});

test('#831: CI Gate rejects failed, cancelled and missing installer results, and restricts skips', (t) => {
  if (!fs.existsSync(bash)) return t.skip('Bash is unavailable');
  const script = stepScript(ci, 'Check results of required jobs');
  const passing = Object.fromEntries([...ci.matchAll(/^ {10}(RESULT_[A-Z0-9_]+):/gm)].map(([, key]) => [key, 'success']));
  for (const [event, changed, result, expected] of [
    ['pull_request', 'true', 'success', 0], ['pull_request', 'true', 'skipped', 1],
    ['pull_request', 'false', 'skipped', 0], ['pull_request', '', 'skipped', 1],
    ['pull_request', 'false', 'cancelled', 1], ['pull_request', 'false', 'failure', 1],
    ['merge_group', '', 'skipped', 0], ['merge_group', '', '', 1],
    ['push', '', 'skipped', 1], ['workflow_dispatch', '', 'skipped', 1],
  ]) {
    const res = runStep(script, undefined, {
      ...passing, DOCS_ONLY: 'false', HOSTILE_ENV_RELEVANT: 'true', HOSTILE_LONG_PATH_RELEVANT: 'true', EVENT_NAME: event, INSTALLER_CHANGED: changed, RESULT_INSTALLER: result,
    });
    assert.equal(res.status, expected, res.stdout + res.stderr);
  }
});

test('#831: advisory sign-off uses the main package version for dry runs and the ref version for releases', (t) => {
  if (!fs.existsSync(bash)) return t.skip('Bash is unavailable');
  const cwd = fixture(t);
  const version = '1.2.3-rc.1';
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ version }));
  const script = stepScript(release, 'Require version-specific maintainer security-advisory sign-off (zero secrets)');
  const check = (dry, type, name, ack) => runStep(script, cwd, {
    DRY_RUN: String(dry), REF_TYPE: type, REF_NAME: name, ACK_VERSION: ack, GH_REPO: 'example/repo',
  }).status;
  assert.equal(check(true, 'branch', 'main', version), 0);
  assert.equal(check(false, 'tag', 'v2.0.0', '2.0.0'), 0);
  for (const args of [
    [true, 'branch', 'main', ''], [true, 'branch', 'main', '1.2.3'],
    [false, 'branch', 'main', version], [true, 'branch', 'feature', version],
    [true, 'tag', 'main', version], [true, 'tag', 'v2.0.0', '2.0.0'],
    [false, 'tag', 'v2.0.0', version], [false, 'tag', 'v02.0.0', '02.0.0'],
  ]) assert.equal(check(...args), 1, args.join('/'));
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ version: 'invalid' }));
  assert.equal(check(true, 'branch', 'main', 'invalid'), 1);
});

test('#831: CI, nightly and release use the same read-only three-OS installer matrix', () => {
  for (const caller of [ci, release]) assert.match(caller, /\n  prepublish-e2e:(?: #[^\n]*)?\n(?:    [^\n]+\n)*?    uses: \.\/\.github\/workflows\/prepublish-e2e\.yml/);
  assert.match(installer, /  workflow_call:\n  schedule:\n    - cron: '\d+ \d+ \* \* \*'/);
  assert.match(installer, /runs-on: \$\{\{ matrix\.os \}\}/);
  assert.match(installer, /fail-fast: false\n      matrix:\n        os: \[ubuntu-latest, macos-latest, windows-latest\]/);
  assert.match(installer, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(installer, /run: npm run test:prepublish\n/);
  assert.doesNotMatch(installer, /: write|secrets\.|continue-on-error|\n\s+if:/);
  assert.match(ci, /if: github\.event_name != 'merge_group' && \(github\.event_name != 'pull_request' \|\| \(github\.event\.pull_request\.draft == false && needs\.static-analysis\.outputs\.installer_changed == 'true'\)\)/);
});

test('#831: dry runs use the shared release checks and cannot reach a publishing job', () => {
  assert.match(release, /workflow_dispatch:\n    inputs:\n      dry_run:\n[^\n]+\n        type: boolean\n        default: false/);
  assert.ok(release.includes("DRY_RUN: ${{ github.event_name == 'workflow_dispatch' && inputs.dry_run }}"));
  const [gates, publish] = release.split('\n  release:\n');
  assert.ok(publish);
  const [beforeYield, afterYield] = gates.split('\n  yield-draft-ci:\n');
  assert.ok(afterYield, 'release.yml must define yield-draft-ci before release');
  const nextGateIdx = afterYield.search(/\n {2}[a-z0-9-]+:\n/);
  assert.notEqual(nextGateIdx, -1, 'yield-draft-ci must precede pre-release gate jobs');
  const yieldJob = afterYield.slice(0, nextGateIdx);
  const otherGates = beforeYield + afterYield.slice(nextGateIdx);
  assert.doesNotMatch(yieldJob, /secrets\.|(?:contents|id-token|attestations|issues|packages|pull-requests|deployments|security-events): write/);
  assert.match(yieldJob, /\n {6}actions: write\n/);
  assert.doesNotMatch(otherGates, /: write|secrets\./);
  assert.match(otherGates, /security-events: read/);
  assert.match(otherGates, /run: npm run release:check -- --check-alerts/);
  assert.match(publish, /if: success\(\) && github\.ref_type == 'tag' && !inputs\.dry_run/);
  for (const downstream of publish.split(/\n  [\w-]+:\n/).slice(1)) {
    assert.match(downstream, /\n    needs: (?:release\n|\[release,)/);
    assert.doesNotMatch(downstream, /\n    if: .*always\(/);
  }
});
