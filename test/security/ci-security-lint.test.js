import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');

const ciYml = read('.github', 'workflows', 'ci.yml');
const nightlyYml = read('.github', 'workflows', 'nightly-qa.yml');
const releaseYml = read('.github', 'workflows', 'release.yml');
const ciDocs = read('docs', 'ci.md');

function jobBlock(id, yml = ciYml) {
  const start = yml.indexOf(`\n  ${id}:\n`);
  assert.notEqual(start, -1, `workflow must define job ${id}`);
  const next = yml.slice(start + 1).search(/\n {2}[a-z0-9-]+:/);
  return next === -1 ? yml.slice(start) : yml.slice(start, start + 1 + next);
}

function stepScript(yml, stepName) {
  const afterStep = yml.split(`      - name: ${stepName}\n`)[1];
  assert.ok(afterStep, `missing step: ${stepName}`);
  const runPart = afterStep.split('        run: |\n')[1];
  assert.ok(runPart, `missing run script for step: ${stepName}`);
  return runPart.split(/\n(?= {0,9}\S)/)[0].replace(/^ {10}/gm, '');
}

function gitIn(cwd, args, env) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'CI Test',
      GIT_AUTHOR_EMAIL: 'ci-test@example.invalid',
      GIT_COMMITTER_NAME: 'CI Test',
      GIT_COMMITTER_EMAIL: 'ci-test@example.invalid',
      ...env,
    },
  }).trim();
}

test('#777: security-lint runs unconditionally inside CI Gate with step-level workflow path filters and checksum-verified tools', () => {
  const block = jobBlock('security-lint');
  assert.ok(block.includes('    name: Security lint (actionlint + zizmor + gitleaks)\n'));
  assert.ok(block.includes('    needs: changes\n'));
  assert.ok(block.includes('    runs-on: ubuntu-latest\n'));
  assert.ok(block.includes('    permissions:\n      contents: read\n'));
  assert.doesNotMatch(block, /\n {4}if:/, 'security-lint must never skip at the job level');
  assert.doesNotMatch(block, /security-events:\s*write|continue-on-error/);

  // Checkout drops credentials and fetches full history for trusted-base diffs.
  assert.ok(block.includes('persist-credentials: false'));
  assert.ok(block.includes('fetch-depth: 0'));

  // Path filtering lives inside the actionlint and zizmor steps (fail-closed on fail_closed=true and non-PR/merge_group).
  const expectedIf = "if: needs.changes.outputs.workflows == 'true' || needs.changes.outputs.fail_closed == 'true' || (github.event_name != 'pull_request' && github.event_name != 'merge_group')";
  const steps = block.split('\n      - name: ');
  const actionlintStep = steps.find((s) => s.startsWith('Run actionlint\n'));
  const zizmorStep = steps.find((s) => s.startsWith('Run zizmor\n'));
  const gitleaksInstallStep = steps.find((s) => s.startsWith('Install Gitleaks CLI\n'));
  const gitleaksScanStep = steps.find((s) => s.startsWith('Scan commits, raw blobs, and UTF-16 blobs for secrets (trusted base policy)\n'));

  assert.ok(actionlintStep && actionlintStep.includes(expectedIf), 'actionlint step must have step-level path filter');
  assert.match(actionlintStep, /ACTIONLINT_SHA256: [0-9a-f]{64}/);
  assert.ok(actionlintStep.indexOf('sha256sum -c -') > 0 && actionlintStep.indexOf('sha256sum -c -') < actionlintStep.indexOf('tar -xzf'));

  assert.ok(zizmorStep && zizmorStep.includes(expectedIf), 'zizmor step must have step-level path filter');
  assert.match(zizmorStep, /uses: zizmorcore\/zizmor-action@[0-9a-f]{40} # v/);
  assert.ok(zizmorStep.includes('advanced-security: false'));
  assert.ok(zizmorStep.includes('annotations: true'));

  assert.ok(gitleaksInstallStep && !gitleaksInstallStep.includes('\n        if:'), 'gitleaks install must always run');
  assert.match(gitleaksInstallStep, /GITLEAKS_SHA256: [0-9a-f]{64}/);
  assert.ok(gitleaksInstallStep.indexOf('sha256sum -c -') > 0 && gitleaksInstallStep.indexOf('sha256sum -c -') < gitleaksInstallStep.indexOf('tar -xzf'));

  assert.ok(gitleaksScanStep && !gitleaksScanStep.includes('\n        if:'), 'gitleaks scan must always run');
  const scanScript = stepScript(block, 'Scan commits, raw blobs, and UTF-16 blobs for secrets (trusted base policy)');
  assert.ok(!scanScript.includes('${{'), 'gitleaks scan script must never interpolate GitHub expressions directly');

  // CI Gate must require security-lint unconditionally (allow_skipped=0).
  const gate = jobBlock('ci-gate');
  assert.match(gate, /needs: \[[^\]]*\bsecurity-lint\b[^\]]*\]/);
  assert.ok(gate.includes('RESULT_SECURITY_LINT: ${{ needs.security-lint.result }}'));
  assert.ok(gate.includes('check security-lint "${RESULT_SECURITY_LINT}" 0'));
});

test('#777: security-lint gitleaks step preserves trusted-base policy across pull_request, merge_group, push, and workflow_dispatch', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX bash + python3 integration check');
  const bash = '/bin/bash';
  if (!fs.existsSync(bash)) return t.skip('Bash unavailable');
  const pyCheck = spawnSync('python3', ['--version'], { shell: false, encoding: 'utf8' });
  if (pyCheck.status !== 0) return t.skip('python3 unavailable');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-sec-lint-777-'));
  t.after(() => rmTemp(tmp));

  const repoDir = path.join(tmp, 'repo');
  const binDir = path.join(tmp, 'bin');
  const logFile = path.join(tmp, 'gitleaks-calls.jsonl');
  const noHooksDir = path.join(tmp, 'no-hooks');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(noHooksDir, { recursive: true });

  // Fake gitleaks binary that records invocation argv, cwd, resolved config content, ignore content, and a digest of stdin.
  const fakeGitleaks = path.join(binDir, 'gitleaks');
  fs.writeFileSync(
    fakeGitleaks,
    `#!/usr/bin/env python3
import hashlib, json, os, sys
args = sys.argv[1:]
cfg_content = ""
ign_content = ""
for i, a in enumerate(args):
    if a == "--config" and i + 1 < len(args) and os.path.exists(args[i + 1]):
        with open(args[i + 1], "r", encoding="utf-8", errors="replace") as f:
            cfg_content = f.read()
    if a == "--gitleaks-ignore-path" and i + 1 < len(args) and os.path.exists(args[i + 1]):
        with open(args[i + 1], "r", encoding="utf-8", errors="replace") as f:
            ign_content = f.read()
stdin_data = b""
if args and args[0] == "stdin":
    stdin_data = sys.stdin.buffer.read()
rec = {
    "args": args,
    "cwd": os.getcwd(),
    "cfg": cfg_content,
    "ign": ign_content,
    "stdin_len": len(stdin_data),
    "stdin_sha256": hashlib.sha256(stdin_data).hexdigest(),
}
with open(os.environ["MOCK_GITLEAKS_LOG"], "a", encoding="utf-8") as f:
    f.write(json.dumps(rec) + "\\n")
if os.environ.get("MOCK_REJECT") and os.environ["MOCK_REJECT"].encode() in stdin_data:
    sys.exit(1)
`,
    { mode: 0o755 }
  );

  const gitEnv = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(tmp, 'empty.gitconfig'),
  };
  fs.writeFileSync(gitEnv.GIT_CONFIG_GLOBAL, '', 'utf8');

  gitIn(repoDir, ['init', '-b', 'main'], gitEnv);
  gitIn(repoDir, ['config', 'core.hooksPath', noHooksDir], gitEnv);
  gitIn(repoDir, ['config', 'commit.gpgsign', 'false'], gitEnv);
  gitIn(repoDir, ['config', 'core.autocrlf', 'false'], gitEnv);

  // Base commit on main with trusted policy.
  fs.writeFileSync(path.join(repoDir, '.gitleaks.toml'), 'title = "TRUSTED-BASE-POLICY"\n[extend]\nuseDefault = true\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.gitleaksignore'), 'trusted-base-ignore\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'app.txt'), 'hello\n', 'utf8');
  gitIn(repoDir, ['add', '.'], gitEnv);
  gitIn(repoDir, ['commit', '-m', 'base commit'], gitEnv);
  const baseSha = gitIn(repoDir, ['rev-parse', 'HEAD'], gitEnv);

  // PR branch attempts to weaken .gitleaks.toml and .gitleaksignore.
  gitIn(repoDir, ['checkout', '-b', 'pr-branch'], gitEnv);
  fs.writeFileSync(path.join(repoDir, '.gitleaks.toml'), 'title = "WEAKENED-PR-POLICY"\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.gitleaksignore'), 'weakened-pr-ignore\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'feature.txt'), 'new content\n', 'utf8');
  const utf16 = Buffer.from('\ufeffdecoded-marker', 'utf16le');
  fs.writeFileSync(path.join(repoDir, 'utf16.bin'), utf16);
  gitIn(repoDir, ['add', '.'], gitEnv);
  gitIn(repoDir, ['commit', '-m', 'pr commit'], gitEnv);
  const prHeadSha = gitIn(repoDir, ['rev-parse', 'HEAD'], gitEnv);

  // Simulate GitHub PR merge commit (HEAD^1 = main, HEAD^2 = pr-branch).
  gitIn(repoDir, ['checkout', 'main'], gitEnv);
  gitIn(repoDir, ['merge', '--no-ff', 'pr-branch', '-m', 'merge pr'], gitEnv);
  const mergeSha = gitIn(repoDir, ['rev-parse', 'HEAD'], gitEnv);

  const script = stepScript(
    jobBlock('security-lint'),
    'Scan commits, raw blobs, and UTF-16 blobs for secrets (trusted base policy)'
  );

  const runScan = (envOverrides) => {
    fs.writeFileSync(logFile, '', 'utf8');
    const res = spawnSync(bash, ['--noprofile', '--norc'], {
      cwd: repoDir,
      input: script,
      encoding: 'utf8',
      shell: false,
      timeout: 15000,
      env: {
        ...process.env,
        ...gitEnv,
        PATH: `${binDir}:${process.env.PATH || ''}`,
        MOCK_GITLEAKS_LOG: logFile,
        ...envOverrides,
      },
    });
    assert.ifError(res.error);
    const records = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return { res, records };
  };

  // 1. pull_request: MUST use TRUSTED-BASE-POLICY (never WEAKENED-PR-POLICY) and scan base..head.
  const prRun = runScan({
    EVENT_NAME: 'pull_request',
    PR_BASE: baseSha,
    PR_HEAD: prHeadSha,
  });
  assert.equal(prRun.res.status, 0, prRun.res.stderr + prRun.res.stdout);
  // #387: a keyword in a different blob must never arm a rule on this one.
  const streams = prRun.records.slice(1);
  const prefix = Buffer.from('gitleaks-raw-scan\n' + '.'.repeat(4096) + '\n\n\n');
  const expected = [
    'title = "WEAKENED-PR-POLICY"\n', 'weakened-pr-ignore\n', 'new content\n',
    utf16, 'decoded-marker', Buffer.from(utf16).swap16().toString('utf16le'),
  ].map((body) => createHash('sha256').update(prefix).update(body).update('\n').digest('hex'));
  assert.ok(streams.every((rec) => rec.args[0] === 'stdin'));
  assert.deepEqual(streams.map((rec) => rec.stdin_sha256).sort(), expected.sort());
  for (const rec of prRun.records) {
    assert.ok(rec.cfg.includes('TRUSTED-BASE-POLICY'), `must read trusted base config, got: ${rec.cfg}`);
    assert.ok(!rec.cfg.includes('WEAKENED-PR-POLICY'), 'must never read PR head config');
    assert.ok(rec.ign.includes('trusted-base-ignore'), `must read trusted base ignore, got: ${rec.ign}`);
    assert.ok(!rec.ign.includes('weakened-pr-ignore'), 'must never read PR head ignore');
  }
  assert.ok(prRun.records[0].args.includes(`--log-opts=--diff-merges=first-parent ${baseSha}..${prHeadSha}`));
  assert.ok(prRun.records[1].stdin_len > 4096, 'raw blob scanner must stream changed blobs');

  for (const marker of ['new content', 'decoded-marker']) {
    const rejected = runScan({
      EVENT_NAME: 'pull_request', PR_BASE: baseSha, PR_HEAD: prHeadSha, MOCK_REJECT: marker,
    });
    assert.equal(rejected.res.status, 1, 'a failed raw or decoded scan must fail the job');
    assert.match(rejected.res.stderr, /blob [0-9a-f]{40,64}/);
  }

  // 2. pull_request with missing/invalid SHA MUST fail closed.
  for (const badEnv of [
    { EVENT_NAME: 'pull_request', PR_BASE: '', PR_HEAD: prHeadSha },
    { EVENT_NAME: 'pull_request', PR_BASE: '0'.repeat(40), PR_HEAD: prHeadSha },
    { EVENT_NAME: 'pull_request', PR_BASE: baseSha, PR_HEAD: 'f'.repeat(40) },
  ]) {
    const fail = runScan(badEnv);
    assert.equal(fail.res.status, 1, `expected fail-closed for ${JSON.stringify(badEnv)}`);
  }

  // 3. merge_group: uses MG_BASE trusted policy and fails closed if missing or non-ancestor.
  const mgRun = runScan({ EVENT_NAME: 'merge_group', MG_BASE: baseSha });
  assert.equal(mgRun.res.status, 0, mgRun.res.stderr + mgRun.res.stdout);
  assert.equal(mgRun.records.length, prRun.records.length);
  assert.ok(mgRun.records[0].cfg.includes('TRUSTED-BASE-POLICY'));
  assert.ok(mgRun.records[0].args.includes(`--log-opts=--diff-merges=first-parent ${baseSha}..${mergeSha}`));
  assert.ok(mgRun.records[1].stdin_len > 4096, 'merge_group raw blob scanner must stream changed blobs');

  // Non-ancestor commit for merge_group must fail closed.
  gitIn(repoDir, ['checkout', '-b', 'diverged', baseSha], gitEnv);
  fs.writeFileSync(path.join(repoDir, 'div.txt'), 'x\n', 'utf8');
  gitIn(repoDir, ['add', '.'], gitEnv);
  gitIn(repoDir, ['commit', '-m', 'diverged'], gitEnv);
  const divergedSha = gitIn(repoDir, ['rev-parse', 'HEAD'], gitEnv);
  gitIn(repoDir, ['checkout', 'main'], gitEnv);

  for (const badMg of ['', '0'.repeat(40), divergedSha]) {
    const fail = runScan({ EVENT_NAME: 'merge_group', MG_BASE: badMg });
    assert.equal(fail.res.status, 1, `merge_group with bad MG_BASE=${badMg} must fail closed`);
  }

  // 4. push: uses PUSH_BEFORE trusted policy; all-zero PUSH_BEFORE falls back to bare default config.
  const pushRun = runScan({ EVENT_NAME: 'push', PUSH_BEFORE: baseSha, PUSH_AFTER: mergeSha });
  assert.equal(pushRun.res.status, 0, pushRun.res.stderr + pushRun.res.stdout);
  assert.equal(pushRun.records.length, prRun.records.length);
  assert.ok(pushRun.records[0].cfg.includes('TRUSTED-BASE-POLICY'));

  const pushInitRun = runScan({ EVENT_NAME: 'push', PUSH_BEFORE: '0'.repeat(40), PUSH_AFTER: mergeSha });
  assert.equal(pushInitRun.res.status, 0, pushInitRun.res.stderr + pushInitRun.res.stdout);
  assert.equal(pushInitRun.records.length, prRun.records.length + 4); // Also the three base blobs and diverged branch.
  assert.ok(pushInitRun.records[0].cfg.includes('useDefault = true'));
  assert.ok(!pushInitRun.records[0].cfg.includes('WEAKENED-PR-POLICY'));
  assert.equal(pushInitRun.records[0].ign, '');

  // 5. workflow_dispatch: scans HEAD^1..HEAD (resolved before worktree detach) against HEAD^1 trusted base.
  const dispatchRun = runScan({ EVENT_NAME: 'workflow_dispatch' });
  assert.equal(dispatchRun.res.status, 0, dispatchRun.res.stderr + dispatchRun.res.stdout);
  assert.equal(dispatchRun.records.length, prRun.records.length);
  assert.ok(dispatchRun.records[0].cfg.includes('TRUSTED-BASE-POLICY'));
  assert.ok(dispatchRun.records[0].args.includes(`--log-opts=--diff-merges=first-parent ${baseSha}..${mergeSha}`));
  assert.ok(dispatchRun.records[1].stdin_len > 4096, 'workflow_dispatch raw blob scanner must stream changed blobs');

  // 6. Unsupported event fails closed.
  const unknownRun = runScan({ EVENT_NAME: 'schedule' });
  assert.equal(unknownRun.res.status, 1);
});

test('#777: engines.node >=20.0.0 stays intact across package.json, README.md, docs/install.md, and node-deprecation.js', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.engines?.node, '>=20.0.0');
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.match(read('README.md'), /Node\.js 20 or newer/);
  assert.match(read('docs', 'install.md'), /Node\.js 20 or newer/);
  assert.match(read('src', 'cli', 'node-deprecation.js'), /NEXT_MIN_NODE_MAJOR = 24/);
});

test('#777: docs/ci.md includes updated Mermaid diagram and Node version table covering ci.yml, nightly-qa.yml, and release.yml', () => {
  const mermaidMatch = ciDocs.match(/```mermaid\n([\s\S]*?)\n```/);
  assert.ok(mermaidMatch, 'docs/ci.md must contain a Mermaid diagram');
  const diagram = mermaidMatch[1];
  assert.ok(diagram.includes('Security lint'), 'Mermaid diagram must show Security lint');
  assert.ok(diagram.includes('Node 26'), 'Mermaid diagram must show Node 26');
  assert.ok(diagram.includes('Node 20, 22, 24'), 'Mermaid diagram must show nightly/release Node 20/22/24 compat');
  assert.ok(diagram.includes('Nightly QA'), 'Mermaid diagram must show Nightly QA');

  // Node version table under ## Node.js support
  const nodeSection = ciDocs.slice(ciDocs.indexOf('## Node.js support'));
  assert.match(nodeSection, /\| Workflow \| Trigger \| OS matrix \| Node\.js versions \| Suites \|/);
  for (const wf of ['`ci.yml`', '`nightly-qa.yml`', '`release.yml`']) {
    assert.ok(nodeSection.includes(wf), `Node.js support table must include ${wf}`);
  }
  assert.ok(nightlyYml.includes('node-compat:') && nightlyYml.includes('full-e2e:'));
  assert.ok(releaseYml.includes('node-compat:') && releaseYml.includes('live-e2e:'));
});
