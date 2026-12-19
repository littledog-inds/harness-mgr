import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');

/** Collapses all whitespace so that indentation and line-wrap changes do not break an assertion. */
const flat = (text) => text.replace(/\s+/g, ' ');

/** Returns the YAML block of one top-level job in a workflow (default ci.yml). */
function jobBlock(id, yml = ciYml) {
  const start = yml.indexOf(`\n  ${id}:\n`);
  assert.notEqual(start, -1, `workflow must define job ${id}`);
  const next = yml.slice(start + 1).search(/\n {2}[a-z0-9-]+:(?: #.*)?\n/);
  return next === -1 ? yml.slice(start) : yml.slice(start, start + 1 + next);
}

test('#774, #1004, #1087: pull_request and push: main coalesce via concurrency while merge_group and manual runs never cancel', () => {
  assert.ok(ciYml.includes('\n  push:\n    branches: [main]\n'));
  assert.ok(
    ciYml.includes(
      "concurrency:\n  group: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && 'ci-main' || format('{0}-{1}', github.workflow, github.ref) }}\n  cancel-in-progress: ${{ github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main') }}\n"
    )
  );
});

test('#424, #774, #777, #834: Ubuntu runs Node 26 coverage on non-docs changes and shares its steps with macOS Node 26', () => {
  const block = jobBlock('test');
  assert.ok(block.includes('    name: ubuntu-latest / Node 26\n'));
  assert.ok(block.includes('    needs: changes\n'));
  assert.ok(block.includes("    if: needs.changes.outputs.docs_only != 'true'\n"));
  assert.ok(block.includes('    runs-on: ubuntu-latest\n'));
  assert.doesNotMatch(block, /macos-latest/);
  assert.ok(block.includes("      NODE_VERSION: '26'"));
  assert.ok(block.includes('steps: &coverage-steps'));
  assert.ok(block.includes('node-version: ${{ env.NODE_VERSION }}'));
  assert.ok(block.includes('run: npm run test:coverage'));
  const macos = jobBlock('test-macos');
  for (const line of [
    '    name: macos-latest / Node 26',
    '    needs: changes',
    "    if: github.event_name != 'merge_group' && github.event_name != 'push' && needs.changes.outputs.docs_only != 'true' && (github.event_name != 'pull_request' || github.event.pull_request.draft == false)",
    '    runs-on: macos-latest',
    "      NODE_VERSION: '26'",
    '    steps: *coverage-steps',
  ]) assert.ok(macos.split('\n').includes(line), line);
});

test('#424, #777, #1087: Windows Node 26 runs in 4 shards with WinGet validation on shard 1 and skips Draft PRs', () => {
  const block = jobBlock('test-windows');
  assert.ok(block.includes('runs-on: windows-latest'));
  assert.ok(block.includes("if: needs.changes.outputs.docs_only != 'true' && (github.event_name != 'pull_request' || github.event.pull_request.draft == false)"));
  assert.ok(block.includes("node-version: ['26']"));
  assert.ok(block.includes('shard: [1, 2, 3, 4]'));
  assert.ok(block.includes('run: node --test --test-shard=${{ matrix.shard }}/4 --test-concurrency=2'));
  assert.ok(flat(block).includes('- name: Validate WinGet manifests (Windows) if: matrix.shard == 1 '));
});

test('#758: only Windows PR shard 2 runs the sandbox install/uninstall suite', () => {
  const steps = jobBlock('test-windows').split('\n      - name: ');
  const lifecycle = steps.filter((step) => step.includes('npm run test:e2e:lifecycle'));
  assert.equal(lifecycle.length, 1, 'the Windows job must run the lifecycle suite exactly once');
  const [, ...settings] = lifecycle[0].trimEnd().split('\n');
  assert.deepEqual(settings.map((line) => line.trim()), [
    "if: github.event_name == 'pull_request' && matrix.shard == 2",
    'run: npm run test:e2e:lifecycle',
  ]);
});

test('#777: ci.yml stays on Node 26 only', () => {
  for (const removed of ['node-compat', 'node-compat-windows', 'test-node20-compat', 'test-node-lts', 'full-e2e']) {
    assert.equal(ciYml.includes(`\n  ${removed}:\n`), false, `ci.yml must not define ${removed}`);
  }
});

for (const name of ['nightly-qa.yml', 'release.yml']) {
  test(`#1312: ${name} runs Node 22/24 coverage on Ubuntu and macOS and four shards per version on Windows`, () => {
    const yml = readWorkflow(name);
    const coverage = jobBlock('node-compat', yml);
    const windows = jobBlock('node-compat-windows', yml);
    for (const block of [coverage, windows]) {
      assert.ok(block.includes("node-version: ['22', '24']"));
      assert.ok(block.includes('node-version: ${{ matrix.node-version }}'));
      assert.ok(block.includes('fail-fast: false'));
      assert.ok(block.includes('run: npm run lint'));
      assert.doesNotMatch(block, /continue-on-error|^ +(?:if|exclude|max-parallel):/m);
    }
    assert.ok(coverage.includes('runs-on: ${{ matrix.os }}'));
    assert.ok(coverage.includes('os: [ubuntu-latest, macos-latest]'));
    assert.ok(coverage.includes('run: npm run test:coverage\n'));
    assert.doesNotMatch(coverage, /windows-latest|--test-shard/);
    assert.ok(windows.includes('runs-on: windows-latest'));
    assert.ok(windows.includes('shard: [1, 2, 3, 4]'));
    assert.ok(windows.includes('run: node --test --test-shard=${{ matrix.shard }}/4 --test-concurrency=2\n'));
    assert.doesNotMatch(windows, /test:coverage|--experimental-test-coverage/);
  });
}

test('#424, #777, #834: CI Gate checks all required jobs and their skip policies', () => {
  const block = jobBlock('ci-gate');
  assert.ok(block.includes('name: CI Gate'));
  assert.ok(block.includes('if: always()'));
  assert.ok(block.includes('runs-on: ubuntu-slim'));
  assert.ok(block.includes('needs: [changes, static-analysis, security-lint, test, test-macos, test-windows, fuzz-monkey-lifecycle, ux-invariants, hostile-env, prepublish-e2e]'));
  for (const id of ['changes', 'static-analysis', 'security-lint', 'test', 'test-macos', 'test-windows', 'fuzz-monkey-lifecycle', 'ux-invariants', 'hostile-env', 'prepublish-e2e']) {
    assert.ok(block.includes(`\${{ needs.${id}.result }}`), `ci-gate must read needs.${id}.result`);
  }
  assert.ok(block.includes('check changes "${RESULT_CHANGES}" 0'));
  assert.ok(block.includes('check static-analysis "${RESULT_STATIC_ANALYSIS}" 0'));
  assert.ok(block.includes('check security-lint "${RESULT_SECURITY_LINT}" 0'));
  assert.ok(block.includes('check test "${RESULT_TEST}" "${docs_skip}"'));
  assert.ok(block.includes('EVENT_NAME: ${{ github.event_name }}'));
  assert.ok(block.includes('RESULT_TEST_MACOS: ${{ needs.test-macos.result }}'));
  assert.ok(block.includes('check test-macos "${RESULT_TEST_MACOS}" "${macos_skip}"'));
  assert.ok(block.includes('check test-windows "${RESULT_TEST_WINDOWS}" "${windows_skip}"'));
  assert.ok(block.includes('check fuzz-monkey-lifecycle "${RESULT_FUZZ_MONKEY_LIFECYCLE}" "${docs_skip}"'));
  assert.ok(block.includes('check ux-invariants "${RESULT_UX_INVARIANTS}" "${docs_skip}"'));
  assert.ok(block.includes('check hostile-env "${RESULT_HOSTILE_ENV}" "${hostile_skip}"'));
  assert.ok(block.includes('if [ "${EVENT_NAME}" = "pull_request" ] || [ "${EVENT_NAME}" = "merge_group" ]; then is_pr_or_mq=1; fi'));
  // No expression is interpolated into the gate script itself.
  const script = block.slice(block.indexOf('run: |'));
  assert.ok(!script.includes('${{'));
});

test('#774, #1087: CI Gate accepts a skipped macOS check only on merge groups and push: main (for non-docs Ready runs) and rejects unsuccessful results', (t) => {
  // Git for Windows supplies Bash on the Windows runners. WSL uses the POSIX path.
  const windows = process.platform === 'win32';
  const bash = windows ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe') : '/bin/bash';
  if (!fs.existsSync(bash)) return t.skip('Bash is unavailable');

  const block = jobBlock('ci-gate');
  const script = block.split('        run: |\n')[1].replace(/^ {10}/gm, '');
  const env = { INSTALLER_CHANGED: 'true', ...(windows && { SystemRoot: process.env.SystemRoot }) };
  for (const [, key] of block.matchAll(/^ {10}(RESULT_[A-Z0-9_]+):/gm)) env[key] = 'success';
  env.DOCS_ONLY = 'false';
  env.HOSTILE_ENV_RELEVANT = 'true';
  env.HOSTILE_LONG_PATH_RELEVANT = 'true';
  for (const event of ['pull_request', 'push', 'merge_group', 'workflow_dispatch']) {
    for (const result of ['success', 'skipped', 'failure', 'cancelled', '']) {
      const run = spawnSync(bash, ['--noprofile', '--norc'], {
        input: script, encoding: 'utf8', shell: false, timeout: 5000,
        env: { ...env, EVENT_NAME: event, RESULT_TEST_MACOS: result },
      });
      assert.ifError(run.error);
      const pass = result === 'success' || ((event === 'merge_group' || event === 'push') && result === 'skipped');
      assert.equal(run.status, pass ? 0 : 1, `${event} / ${result}: ${run.stdout}${run.stderr}`);
      if (!pass) assert.ok(run.stdout.includes(`::error::test-macos: ${result || 'missing'}`));
    }
  }
});

// `persist-credentials: false` must sit inside the checkout step's own `with` block.
const CHECKOUT_WITHOUT_CREDENTIALS = /uses: actions\/checkout@[0-9a-f]{40} # v7\.\d+\.\d+\n {8}with:\n(?: {10}\S.*\n)*? {10}persist-credentials: false\n/;

const LIVE_SUITES = [
  'npm run test:cli:matrix',
  'npm run test:e2e:mcp',
  'npm run test:e2e:lifecycle',
  'npm run test:smoke:remote',
  'npm run test:e2e:live -- --sandbox --live-mutate',
];

test('#469, #777: full-e2e runs the live suites on all 3 OSes in nightly-qa.yml', () => {
  assert.match(ciYml, /\n {2}workflow_dispatch:\n/);
  const nightlyYml = readWorkflow('nightly-qa.yml');
  assert.match(nightlyYml, /\n {2}workflow_dispatch:\n/);
  const block = jobBlock('full-e2e', nightlyYml);
  assert.ok(block.includes('os: [ubuntu-latest, macos-latest, windows-latest]'));
  assert.match(block, /node-version: '26'/);
  assert.match(block, CHECKOUT_WITHOUT_CREDENTIALS);
  const smokeOut = ' -- --out "${RUNNER_TEMP}/smoke-remote"';
  for (const cmd of LIVE_SUITES) {
    const line = cmd === 'npm run test:smoke:remote' ? cmd + smokeOut : cmd;
    assert.ok(block.includes(`run: ${line}\n`), `full-e2e must run ${line}`);
  }
  assert.ok(block.includes('run: npm run test:fuzz:remote -- --out "${RUNNER_TEMP}/smoke-remote/fuzz"\n'));
});

test('#469, #777: release depends on credential-free 3-OS live-e2e and cross-OS node-compat gates', () => {
  const releaseYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8').replace(/\r\n/g, '\n');
  const gate = jobBlock('live-e2e', releaseYml);
  assert.ok(gate.includes('os: [ubuntu-latest, macos-latest, windows-latest]'));
  for (const cmd of LIVE_SUITES) assert.ok(gate.includes(`run: ${cmd}\n`), `live-e2e must run ${cmd}`);
  assert.ok(gate.includes('run: npm run test:fuzz:remote\n'));
  assert.ok(flat(gate).includes('permissions: contents: read steps:'));
  assert.match(gate, CHECKOUT_WITHOUT_CREDENTIALS);
  assert.doesNotMatch(gate, /: write|secrets\.|continue-on-error|\n\s+if:/);
  const release = jobBlock('release', releaseYml);
  const needs = release.match(/^    needs: \[([^\]]+)\]/m)[1].split(', ');
  assert.ok(needs.includes('live-e2e'));
  for (const id of ['node-compat', 'node-compat-windows']) {
    assert.ok(needs.includes(id), `publish requires ${id}`);
    const compat = jobBlock(id, releaseYml);
    assert.ok(compat.includes('needs: [advisory-gate]'));
    assert.match(compat, CHECKOUT_WITHOUT_CREDENTIALS);
    assert.ok(compat.includes('ref: ${{ github.sha }}'));
    assert.ok(compat.includes('package-manager-cache: false'));
    assert.doesNotMatch(compat, /: write|secrets\./);
  }
  assert.ok(release.includes("    if: success() && github.ref_type == 'tag' && !inputs.dry_run\n"));
});

const readWorkflow = (name) => fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', name), 'utf8').replace(/\r\n/g, '\n');

test('#503: every workflow uses the Node 24 artifact actions', () => {
  const dir = path.join(REPO_ROOT, '.github', 'workflows');
  const seen = [];
  for (const name of fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    for (const [, action, ref] of readWorkflow(name).matchAll(/uses: actions\/(upload|download)-artifact@(.+)/g)) {
      assert.match(ref, action === 'upload' ? /^[0-9a-f]{40} # v7\.\d+\.\d+$/ : /^[0-9a-f]{40} # v8\.\d+\.\d+$/, `${name}: actions/${action}-artifact@${ref}`);
      seen.push(`${name}:${action}`);
    }
  }
  assert.ok(seen.includes('release.yml:upload'));
  assert.ok(seen.includes('release.yml:download'));
});

test('#503: distro matrix covers each package manager on a non-EOL image', () => {
  const pairs = [...readWorkflow('distro-pkg-matrix.yml').matchAll(/- image: (\S+)\n\s+expect: (\S+)/g)].map(([, image, expect]) => `${image} ${expect}`);
  // Renovate bumps the numbered tags (#499) and digests (#1005), so match their shape, not one version.
  const digest = '@sha256:[0-9a-f]{64}';
  const expected = [
    new RegExp(`^debian:bookworm-slim${digest} apt$`),
    new RegExp(`^fedora:\\d+${digest} dnf$`),
    new RegExp(`^rockylinux:\\d+(\\.\\d+)?${digest} dnf$`),
    new RegExp(`^opensuse\\/leap:\\d+\\.\\d+${digest} zypper$`),
    /^archlinux:latest pacman$/,
    new RegExp(`^alpine:3\\.\\d+${digest} apk$`),
  ];
  assert.equal(pairs.length, expected.length);
  expected.forEach((pattern, i) => assert.match(pairs[i], pattern));

  // A bump may only move forward: never below the oldest versions known to be supported.
  const floors = { fedora: '44', rockylinux: '9', 'opensuse/leap': '16.0', alpine: '3.23' };
  for (const [name, floor] of Object.entries(floors)) {
    const version = pairs.find((p) => p.startsWith(`${name}:`)).slice(name.length + 1).split(/[@ ]/)[0];
    assert.ok(version.localeCompare(floor, 'en', { numeric: true }) >= 0, `${name}:${version} is older than ${floor}`);
  }
});

test('#790, #840: Fuzz Monkey workflows, job names, and docs are aligned while keeping CI Gate intact', () => {
  const wf = (f) => fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', f), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, '.github', 'workflows', 'chaos-nightly.yml')), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, '.github', 'workflows', 'chaos-downlevel.yml')), false);
  const nightly = wf('fuzz-monkey-nightly.yml');
  const downlevel = wf('fuzz-monkey-downlevel.yml');
  assert.match(nightly, /^name: Fuzz Monkey Nightly$/m);
  assert.match(jobBlock('fuzz-monkey', nightly), /\n {4}name: Fuzz Monkey lifecycle \(\$\{\{ matrix\.os \}\}\)\n/);
  assert.match(downlevel, /^name: Fuzz Monkey Downlevel$/m);
  assert.match(jobBlock('fuzz-monkey', downlevel), /\n {4}name: Fuzz Monkey downlevel \(\$\{\{ matrix\.label \}\}\)\n/);
  assert.match(jobBlock('fuzz-monkey-container', downlevel), /\n {4}name: Fuzz Monkey downlevel \(linux container, no brew\)\n/);
  assert.match(jobBlock('fuzz-monkey-lifecycle', ciYml), /\n {4}name: Fuzz Monkey lifecycle \(seeded\)\n/);
  assert.match(jobBlock('ci-gate', ciYml), /\n {4}name: CI Gate\n/);
  for (const text of [nightly, downlevel, ciYml]) {
    assert.doesNotMatch(text, /QAos Monkey/i);
  }
  for (const text of [nightly, downlevel]) assert.doesNotMatch(text, /^\s*name: (?:Downlevel )?Chaos /im);
  const docs = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'ci.md'), 'utf8');
  assert.match(docs, /^## Fuzz Monkey lifecycle QA$/m);
  assert.match(docs, /^## Fuzz Monkey downlevel QA$/m);
});
