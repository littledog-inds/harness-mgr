import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs, { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';
import {
  ALLOWED_CODEQL_ALERT_THRESHOLDS,
  ALLOWED_CODEQL_SECURITY_THRESHOLDS,
  GITHUB_ACTIONS_APP_ID,
  REQUIRED_STATUS_CHECKS,
  runVerifyMainRulesetCli,
  verifyMainBranchRules,
  verifyMainBranchRulesJson,
} from '../../scripts/verify-main-ruleset.mjs';
import os from 'node:os';
import { rmTemp } from '../helpers/rm-temp.js';
import { createHash, randomUUID } from 'node:crypto';

describe('ci-environments-776', () => {
const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const release = read('../../.github/workflows/release.yml');
const verify = read('../../.github/workflows/verify-secrets.yml');
const docs = read('../../docs/ci.md');

function jobBlock(text, name) {
  const match = text.match(new RegExp(`^  ${name}:\\n((?:(?:    .*)?\\n)+)`, 'm'));
  assert.ok(match, `job ${name} exists`);
  return match[1];
}

test('#776: jobs that read publishing secrets bind environment: release', () => {
  for (const job of ['release', 'homebrew-bump', 'winget-publish']) {
    assert.match(jobBlock(release, job), /^ {4}environment: release$/m, job);
  }
});

test('#776: no other release job names an environment', () => {
  const bound = [...release.matchAll(/^ {2}([\w-]+):\n(?:(?: {4}.*)?\n)*? {4}environment: /gm)].map((m) => m[1]);
  assert.deepEqual(bound.sort(), ['homebrew-bump', 'release', 'winget-publish']);
});

test('#776: verify-secrets binds each check to its environment and scope input', () => {
  assert.match(verify, /^ {6}scope:\n(?: {8}.*\n)*? {8}options: \[qa-ledger, release\]$/m);
  for (const [job, env] of [['homebrew', 'release'], ['qa-history', 'qa-ledger'], ['winget', 'release']]) {
    const block = jobBlock(verify, job);
    assert.match(block, new RegExp(`^ {4}environment: ${env}$`, 'm'), job);
    assert.match(block, new RegExp(`^ {4}if: inputs\\.scope == '${env}'$`, 'm'), job);
  }
});

test('#776: docs/ci.md documents setup for both environments and npm Trusted Publishing', () => {
  for (const text of ['--env release', '--env qa-ledger', '`v*`', 'Trusted Publisher', 'environment name `release`']) {
    assert.ok(docs.includes(text), text);
  }
});
});

describe('ci-hardening-1004', () => {
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOW_DIR = path.join(REPO_ROOT, '.github', 'workflows');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');
const workflowFiles = fs.readdirSync(WORKFLOW_DIR).filter((f) => /\.ya?ml$/.test(f)).sort();

/**
 * Split a workflow YAML file into `{ name, block }` entries for every job under `jobs:`.
 * @param {string} yml
 * @returns {Array<{ name: string, block: string }>}
 */
function parseJobs(yml) {
  const idx = yml.indexOf('\njobs:\n');
  if (idx === -1) return [];
  const section = yml.slice(idx + '\njobs:\n'.length);
  const end = section.search(/^\S/m);
  const jobsBody = end === -1 ? section : section.slice(0, end);
  return jobsBody
    .split(/\n(?= {2}[a-zA-Z0-9_-]+:)/)
    .map((chunk) => {
      const match = chunk.match(/^ {2}([a-zA-Z0-9_-]+):/);
      return match ? { name: match[1], block: chunk } : null;
    })
    .filter(Boolean);
}

/**
 * Extract the top-level `on:` section of a workflow YAML file.
 * @param {string} yml
 */
function parseOnSection(yml) {
  const idx = yml.search(/^on:/m);
  if (idx === -1) return '';
  const rest = yml.slice(idx);
  const nextTop = rest.slice(3).search(/^\S/m);
  return nextTop === -1 ? rest : rest.slice(0, nextTop + 3);
}

/**
 * Return all transitive local relative imports starting from `entryRel`.
 * @param {string} entryRel
 */
function collectLocalImports(entryRel) {
  const visited = new Set();
  function visit(rel) {
    const norm = rel.replace(/\\/g, '/');
    if (visited.has(norm)) return;
    visited.add(norm);
    const src = read(...norm.split('/'));
    for (const match of src.matchAll(/(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(norm), match[1]));
      visit(target);
    }
  }
  visit(entryRel);
  return [...visited].sort();
}

test('#1004: failure-triage checks out scripts strictly from refs/heads/main with contents: read and covers all transitive imports', () => {
  const ci = read('.github', 'workflows', 'ci.yml');
  const job = parseJobs(ci).find((j) => j.name === 'failure-triage');
  assert.ok(job, 'failure-triage job must exist in ci.yml');
  assert.match(job.block, /^ {4}permissions:\n {6}actions: read\n {6}contents: read\n/m);
  assert.doesNotMatch(job.block, /: write\b/);
  assert.match(job.block, /^ {10}ref: refs\/heads\/main$/m);
  assert.match(job.block, /^ {10}persist-credentials: false$/m);
  assert.match(job.block, /^ {10}sparse-checkout-cone-mode: false$/m);

  const sparseMatch = job.block.match(/^ {10}sparse-checkout: \|\n((?: {12}\S+\n)+)/m);
  assert.ok(sparseMatch, 'failure-triage must declare sparse-checkout patterns');
  const patterns = sparseMatch[1].trim().split('\n').map((l) => l.trim());
  assert.ok(patterns.includes('/package.json'), 'package.json is required for ESM "type": "module"');
  assert.ok(patterns.includes('scripts/ci-failure-triage.mjs'));

  const covered = (file) =>
    patterns.some((pat) => {
      const clean = pat.replace(/^\//, '');
      return clean.endsWith('/') ? file.startsWith(clean) : file === clean;
    });
  for (const dep of collectLocalImports('scripts/ci-failure-triage.mjs')) {
    assert.ok(covered(dep), `failure-triage sparse-checkout must include transitive import ${dep}`);
  }
});

test('#1004: refresh-registry.yml gates on refs/heads/main and binds a main-only Environment', () => {
  const yml = read('.github', 'workflows', 'refresh-registry.yml');
  const job = parseJobs(yml).find((j) => j.name === 'refresh-registry');
  assert.ok(job, 'refresh-registry job must exist');
  assert.match(job.block, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  assert.match(job.block, /^ {4}environment: refresh-registry$/m);

  const docs = read('docs', 'ci.md');
  assert.ok(docs.includes('| `refresh-registry` | Selected branches: `main` | `OPENAI_API_KEY`, `REFRESH_PR_TOKEN` |'));
});

test('#1418: the refresh-registry job allows 30 minutes for refresh and PR creation', () => {
  const yml = read('.github', 'workflows', 'refresh-registry.yml');
  const job = parseJobs(yml).find((j) => j.name === 'refresh-registry');
  assert.ok(job, 'refresh-registry job must exist');
  assert.match(job.block, /^ {4}timeout-minutes: 30$/m);
});

test('#1004: every non-reusable job in .github/workflows/*.yml declares an explicit timeout-minutes', () => {
  const missing = [];
  const invalid = [];
  let checked = 0;

  for (const file of workflowFiles) {
    const yml = read('.github', 'workflows', file);
    for (const { name, block } of parseJobs(yml)) {
      // Reusable workflow caller jobs (`uses:`) cannot declare `timeout-minutes` in GitHub Actions.
      if (/^ {4}uses:\s*\S+/m.test(block)) continue;
      checked += 1;
      const m = block.match(/^ {4}timeout-minutes:\s*(\S+)/m);
      if (!m) {
        missing.push(`${file}::${name}`);
      } else {
        const val = Number(m[1]);
        if (!Number.isInteger(val) || val < 1 || val > 360) {
          invalid.push(`${file}::${name}=${m[1]}`);
        }
      }
    }
  }

  assert.ok(checked >= 35, `expected to inspect >=35 jobs, got ${checked}`);
  assert.deepEqual(missing, [], `jobs missing timeout-minutes: ${missing.join(', ')}`);
  assert.deepEqual(invalid, [], `jobs with invalid timeout-minutes: ${invalid.join(', ')}`);
});

test('#1004, #1087: no workflow cancels merge_group or schedule runs, only ci.yml coalesces push: main via ci-main, and docs/ci.md matches', () => {
  const CI_MAIN_CANCEL_EXPR = "${{ github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main') }}";
  for (const file of workflowFiles) {
    const yml = read('.github', 'workflows', file);
    const onSection = parseOnSection(yml);
    const hasProtectedTrigger =
      /^ {2}(?:push|merge_group|schedule):/m.test(onSection);
    if (!hasProtectedTrigger) continue;

    for (const match of yml.matchAll(/^\s*cancel-in-progress:\s*(.+)$/gm)) {
      const expr = match[1].trim();
      assert.notEqual(expr, 'true', `${file} must not unconditionally cancel push/merge_group/schedule runs`);
      assert.doesNotMatch(
        expr,
        /\b(?:merge_group|schedule)\b/,
        `${file} cancel-in-progress must not include merge_group or schedule: ${expr}`,
      );
      if (file === 'ci.yml') {
        assert.equal(expr, CI_MAIN_CANCEL_EXPR, `ci.yml must coalesce only pull_request and push: main: ${expr}`);
        continue;
      }
      assert.doesNotMatch(
        expr,
        /\bpush\b/,
        `${file} cancel-in-progress must not include push: ${expr}`,
      );
      const allowed =
        expr === 'false' ||
        expr === "${{ github.event_name == 'pull_request' }}" ||
        expr === "${{ github.event_name == 'pull_request_target' }}";
      assert.ok(allowed, `${file} has unexpected cancel-in-progress expression: ${expr}`);
    }
  }

  assert.match(
    read('.github', 'workflows', 'ci.yml'),
    /^concurrency:\n {2}group: \$\{\{ github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && 'ci-main' \|\| format\('\{0\}-\{1\}', github\.workflow, github\.ref\) \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \|\| \(github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\) \}\}$/m,
    'ci.yml',
  );
  for (const file of ['dependency-review.yml', 'actionlint.yml', 'zizmor.yml', 'distro-pkg-matrix.yml']) {
    const yml = read('.github', 'workflows', file);
    assert.match(yml, /^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m, file);
  }
  assert.match(
    read('.github', 'workflows', 'verify-distribution.yml'),
    /^ {2}cancel-in-progress: false$/m,
    'verify-distribution.yml',
  );

  const docs = read('docs', 'ci.md');
  assert.match(docs, /Pushes to `main` coalesce bursts under concurrency group `ci-main` \(`cancel-in-progress: true`\)/);
  assert.match(docs, /Merge groups and manual runs never cancel in-progress runs\./);
});

test('#1004: winget-publish downloads a version-pinned WingetCreate binary and verifies SHA-256 before submit', () => {
  const release = read('.github', 'workflows', 'release.yml');
  const job = parseJobs(release).find((j) => j.name === 'winget-publish');
  assert.ok(job, 'winget-publish job must exist in release.yml');
  assert.match(job.block, /^ {4}environment: release$/m);
  assert.match(job.block, /^ {10}WINGETCREATE_VERSION: '\d+\.\d+\.\d+\.\d+'$/m);
  assert.match(job.block, /^ {10}WINGETCREATE_SHA256: '[0-9a-f]{64}'$/m);
  assert.match(
    job.block,
    /https:\/\/github\.com\/microsoft\/winget-create\/releases\/download\/v\$\(\$env:WINGETCREATE_VERSION\)\/wingetcreate\.exe/,
  );
  assert.doesNotMatch(job.block, /install --id Microsoft\.WingetCreate/);

  const downloadIdx = job.block.indexOf('Invoke-WebRequest -Uri $wingetCreateUrl');
  const hashIdx = job.block.indexOf('Get-FileHash -Algorithm SHA256 -LiteralPath $wingetCreatePath');
  const submitIdx = job.block.indexOf('& $wingetCreatePath submit');
  assert.ok(downloadIdx > 0, 'must download wingetcreate.exe');
  assert.ok(hashIdx > downloadIdx, 'SHA-256 verification must follow download');
  assert.ok(submitIdx > hashIdx, 'SHA-256 verification must precede wingetcreate submit');
});
});

describe('ci-hygiene-1005', () => {
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');

const EXPECTED_GITLEAKS_VERSION = '8.30.1';
const EXPECTED_GITLEAKS_SHA256 = '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb';

/** Mirrors the live `Protect main` ruleset (id 28872731) from `/rules/branches/main`. */
function makeProtectMainRules() {
  return [
    { type: 'deletion', ruleset_source_type: 'Organization', ruleset_id: 29289269 },
    { type: 'non_fast_forward', ruleset_source_type: 'Organization', ruleset_id: 29289269 },
    { type: 'deletion', ruleset_source_type: 'Repository', ruleset_id: 28872731 },
    { type: 'non_fast_forward', ruleset_source_type: 'Repository', ruleset_id: 28872731 },
    {
      type: 'pull_request',
      parameters: {
        required_approving_review_count: 0,
        required_review_thread_resolution: true,
        allowed_merge_methods: ['merge', 'squash', 'rebase'],
      },
      ruleset_source_type: 'Repository',
      ruleset_id: 28872731,
    },
    {
      type: 'required_status_checks',
      parameters: {
        strict_required_status_checks_policy: false,
        do_not_enforce_on_create: false,
        required_status_checks: [
          { context: 'Dependency Review & Zero-Dep Guard', integration_id: 15368 },
          { context: 'CI Gate', integration_id: 15368 },
        ],
      },
      ruleset_source_type: 'Repository',
      ruleset_id: 28872731,
    },
    {
      type: 'code_scanning',
      parameters: {
        code_scanning_tools: [
          {
            tool: 'CodeQL',
            security_alerts_threshold: 'medium_or_higher',
            alerts_threshold: 'errors_and_warnings',
          },
        ],
      },
      ruleset_source_type: 'Repository',
      ruleset_id: 28872731,
    },
    {
      type: 'code_quality',
      parameters: { severity: 'warnings' },
      ruleset_source_type: 'Repository',
      ruleset_id: 28872731,
    },
    {
      type: 'merge_queue',
      parameters: {
        merge_method: 'SQUASH',
        max_entries_to_build: 2,
        min_entries_to_merge: 1,
        max_entries_to_merge: 5,
        grouping_strategy: 'HEADGREEN',
      },
      ruleset_source_type: 'Repository',
      ruleset_id: 28872731,
    },
  ];
}

function jobBlock(yml, jobName) {
  const match = yml.match(new RegExp(`^  ${jobName}:\\n((?:(?: {4}.*)?\\n)+)`, 'm'));
  assert.ok(match, `expected job '${jobName}'`);
  return match[1];
}

test('#1005: verifyMainBranchRules accepts live Protect main ruleset (28872731) and exports constants', () => {
  assert.equal(GITHUB_ACTIONS_APP_ID, 15368);
  assert.deepEqual(ALLOWED_CODEQL_SECURITY_THRESHOLDS, ['all', 'medium_or_higher']);
  assert.deepEqual(ALLOWED_CODEQL_ALERT_THRESHOLDS, ['all', 'errors_and_warnings']);
  assert.deepEqual(
    REQUIRED_STATUS_CHECKS.map((c) => [c.context, c.integrationId]),
    [
      ['CI Gate', 15368],
      ['Dependency Review & Zero-Dep Guard', 15368],
    ],
  );
  assert.deepEqual(verifyMainBranchRules(makeProtectMainRules()), { ok: true, missing: [] });

  const stricterCodeql = makeProtectMainRules().map((r) =>
    r.type === 'code_scanning'
      ? {
          ...r,
          parameters: {
            code_scanning_tools: [
              { tool: 'CodeQL', security_alerts_threshold: 'all', alerts_threshold: 'all' },
            ],
          },
        }
      : r,
  );
  assert.deepEqual(verifyMainBranchRules(stricterCodeql), { ok: true, missing: [] });
});

test('#1005: verifyMainBranchRules fails closed when any Protect main guard is missing or weakened', () => {
  const withoutMergeQueue = makeProtectMainRules().filter((r) => r.type !== 'merge_queue');
  assert.equal(verifyMainBranchRules(withoutMergeQueue).ok, false);
  assert.match(verifyMainBranchRules(withoutMergeQueue).missing.join('\n'), /merge_queue/);

  const nonSquashQueue = makeProtectMainRules().map((r) =>
    r.type === 'merge_queue' ? { ...r, parameters: { ...r.parameters, merge_method: 'MERGE' } } : r,
  );
  assert.equal(verifyMainBranchRules(nonSquashQueue).ok, false);
  assert.match(verifyMainBranchRules(nonSquashQueue).missing.join('\n'), /SQUASH/);

  const withoutCodeScanning = makeProtectMainRules().filter((r) => r.type !== 'code_scanning');
  assert.equal(verifyMainBranchRules(withoutCodeScanning).ok, false);
  assert.match(verifyMainBranchRules(withoutCodeScanning).missing.join('\n'), /CodeQL/);

  const wrongScanner = makeProtectMainRules().map((r) =>
    r.type === 'code_scanning'
      ? {
          ...r,
          parameters: {
            code_scanning_tools: [
              { tool: 'OtherScanner', security_alerts_threshold: 'all', alerts_threshold: 'all' },
            ],
          },
        }
      : r,
  );
  assert.equal(verifyMainBranchRules(wrongScanner).ok, false);
  assert.match(verifyMainBranchRules(wrongScanner).missing.join('\n'), /CodeQL/);

  for (const [sec, alerts] of [
    ['none', 'none'],
    ['high_or_higher', 'errors_and_warnings'],
    ['critical', 'errors_and_warnings'],
    ['medium_or_higher', 'errors'],
    ['medium_or_higher', 'none'],
    [undefined, 'errors_and_warnings'],
    ['medium_or_higher', undefined],
  ]) {
    const weakenedCodeql = makeProtectMainRules().map((r) =>
      r.type === 'code_scanning'
        ? {
            ...r,
            parameters: {
              code_scanning_tools: [
                { tool: 'CodeQL', security_alerts_threshold: sec, alerts_threshold: alerts },
              ],
            },
          }
        : r,
    );
    const res = verifyMainBranchRules(weakenedCodeql);
    assert.equal(res.ok, false, `expected CodeQL (${sec}, ${alerts}) to fail closed`);
    assert.match(res.missing.join('\n'), /CodeQL/);
  }

  const missingCiGate = makeProtectMainRules().map((r) =>
    r.type === 'required_status_checks'
      ? {
          ...r,
          parameters: {
            ...r.parameters,
            required_status_checks: [{ context: 'Dependency Review & Zero-Dep Guard', integration_id: 15368 }],
          },
        }
      : r,
  );
  assert.equal(verifyMainBranchRules(missingCiGate).ok, false);
  assert.match(verifyMainBranchRules(missingCiGate).missing.join('\n'), /CI Gate/);

  const missingDepReview = makeProtectMainRules().map((r) =>
    r.type === 'required_status_checks'
      ? {
          ...r,
          parameters: {
            ...r.parameters,
            required_status_checks: [{ context: 'CI Gate', integration_id: 15368 }],
          },
        }
      : r,
  );
  assert.equal(verifyMainBranchRules(missingDepReview).ok, false);
  assert.match(verifyMainBranchRules(missingDepReview).missing.join('\n'), /Dependency Review & Zero-Dep Guard/);

  const forgedIntegrationId = makeProtectMainRules().map((r) =>
    r.type === 'required_status_checks'
      ? {
          ...r,
          parameters: {
            ...r.parameters,
            required_status_checks: [
              { context: 'Dependency Review & Zero-Dep Guard', integration_id: 15368 },
              { context: 'CI Gate', integration_id: 99999 },
            ],
          },
        }
      : r,
  );
  assert.equal(verifyMainBranchRules(forgedIntegrationId).ok, false);
  assert.match(verifyMainBranchRules(forgedIntegrationId).missing.join('\n'), /CI Gate.*15368/);

  for (const invalid of [null, undefined, {}, '[]', 42]) {
    assert.equal(verifyMainBranchRules(invalid).ok, false);
  }
  for (const raw of ['', '   ', '{bad json', '{"type":"merge_queue"}']) {
    assert.equal(verifyMainBranchRulesJson(raw).ok, false);
  }
});

test('#1005: verify-main-ruleset.mjs CLI exits 0 on valid rules and 1 with warnings on invalid rules', () => {
  const warnings = [];
  assert.equal(runVerifyMainRulesetCli(JSON.stringify(makeProtectMainRules()), (m) => warnings.push(m)), 0);
  assert.deepEqual(warnings, []);

  assert.equal(runVerifyMainRulesetCli('[]', (m) => warnings.push(m)), 1);
  assert.equal(warnings.length, 4);

  const scriptPath = path.join(REPO_ROOT, 'scripts', 'verify-main-ruleset.mjs');
  const okRun = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(makeProtectMainRules()),
    encoding: 'utf8',
    shell: false,
    timeout: 10000,
  });
  assert.ifError(okRun.error);
  assert.equal(okRun.status, 0, okRun.stderr);

  const badRun = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify([]),
    encoding: 'utf8',
    shell: false,
    timeout: 10000,
  });
  assert.ifError(badRun.error);
  assert.equal(badRun.status, 1);
  assert.match(badRun.stderr, /merge_queue/);
  assert.match(badRun.stderr, /CodeQL/);
  assert.match(badRun.stderr, /CI Gate/);
  assert.match(badRun.stderr, /Dependency Review & Zero-Dep Guard/);
});

test('#1005: refresh-registry.yml delegates ruleset check to verify-main-ruleset.mjs and removes stale legacy checks', () => {
  const yml = read('.github', 'workflows', 'refresh-registry.yml');
  assert.ok(yml.includes('node scripts/verify-main-ruleset.mjs'));
  assert.doesNotMatch(yml, /strict_required_status_checks_policy/);
  assert.doesNotMatch(yml, /ubuntu-latest \/ Node 20/);
  assert.doesNotMatch(yml, /all 10 strict required/);
  assert.match(yml, /CI Gate/);
  assert.match(yml, /Dependency Review & Zero-Dep Guard/);
  assert.match(yml, /gh pr merge "\$PR_URL" --auto --squash --match-head-commit "\$COMMIT_SHA"/);
  assert.doesNotMatch(yml, /gh pr merge .*--delete-branch/);
});

test('#1005: static-analysis setup-node steps cache .github/tools/static-analysis/package-lock.json', () => {
  const ciStatic = jobBlock(read('.github', 'workflows', 'ci.yml'), 'static-analysis');
  const releaseValidate = jobBlock(read('.github', 'workflows', 'release.yml'), 'validate');

  for (const [label, block] of [
    ['ci.yml static-analysis', ciStatic],
    ['release.yml validate', releaseValidate],
  ]) {
    assert.match(block, /cache: ['"]?npm['"]?/, label);
    assert.match(block, /cache-dependency-path: \.github\/tools\/static-analysis\/package-lock\.json/, label);
  }
});

test('#1005: prepublish-e2e.yml and verify-secrets.yml declare scoped concurrency blocks', () => {
  const prepublish = read('.github', 'workflows', 'prepublish-e2e.yml');
  assert.match(
    prepublish,
    /^concurrency:\n {2}group: prepublish-e2e-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}-\$\{\{ inputs\.platforms \|\| 'all' \}\}\n {2}cancel-in-progress: false$/m,
  );

  const verifySecrets = read('.github', 'workflows', 'verify-secrets.yml');
  assert.match(
    verifySecrets,
    /^concurrency:\n {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ inputs\.scope \}\}-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: false$/m,
  );
});

test('#1005: governance workflows move write permissions from top-level to job-level', () => {
  for (const [file, job, expectedPerms] of [
    ['milestone-rebalance.yml', 'rebalance', ['contents: read', 'issues: write', 'models: read']],
    ['pr-milestone-sync.yml', 'sync-pr-milestone', ['issues: read', 'pull-requests: write']],
    [
      'security-alerts-monitor.yml',
      'monitor',
      ['contents: read', 'issues: write', 'security-events: read', 'vulnerability-alerts: read'],
    ],
  ]) {
    const yml = read('.github', 'workflows', file);
    assert.match(yml, /^permissions: \{\}$/m, `${file} must set top-level permissions: {}`);
    const block = jobBlock(yml, job);
    assert.match(block, /^ {4}permissions:\n/m, `${file}:${job} must declare job-level permissions`);
    for (const perm of expectedPerms) {
      assert.match(block, new RegExp(`^ {6}${perm}$`, 'm'), `${file}:${job} missing ${perm}`);
    }
  }
});

test('#1005: distro-pkg-matrix.yml pins non-rolling image digests, uses version-independent labels, and Renovate tracks all digests', () => {
  const yml = read('.github', 'workflows', 'distro-pkg-matrix.yml');
  assert.match(yml, /^ {4}name: \$\{\{ matrix\.label \}\} \(\$\{\{ matrix\.expect \}\}\)$/m);
  assert.match(yml, /# Intentional rolling exception:[\s\S]*?- image: archlinux:latest\n/);

  const labels = [...yml.matchAll(/^ {10}(?:- | {2})label: (\S+)$/gm)].map((m) => m[1]);
  assert.deepEqual(labels, [
    'debian',
    'fedora',
    'rockylinux',
    'opensuse/leap',
    'archlinux',
    'alpine',
    'ubuntu',
    'debian-mint',
    'fedora',
    'almalinux-yum',
    'archlinux',
    'alpine',
    'opensuse-leap',
  ]);
  for (const label of labels) {
    assert.doesNotMatch(label, /[:0-9]/, `label '${label}' must stay version-independent`);
  }

  // Exact regex from littledog-inds/.github default.json customManagers[0].matchStrings[0]
  const orgRenovateRe =
    /^[ \t]*(?:-[ \t]+)?image:[ \t]*["']?(?<depName>(?:[a-z0-9.-]+(?::\d+)?\/)?[a-z0-9._/-]+):(?<currentValue>[0-9][a-z0-9._-]*)(?:@(?<currentDigest>sha256:[a-f0-9]{64}))?["']?[ \t]*(?:#[^\r\n]*)?\r?$/gm;
  const orgMatches = [...yml.matchAll(orgRenovateRe)].map((m) => m.groups);
  assert.deepEqual(
    orgMatches.map((g) => g.depName),
    ['fedora', 'rockylinux', 'opensuse/leap', 'alpine', 'ubuntu', 'fedora', 'almalinux', 'alpine', 'opensuse/leap'],
  );

  // Repo-local Renovate customManager tracks debian:bookworm-slim digest updates
  const renovateCfg = JSON.parse(read('renovate.json'));
  const debianMgr = renovateCfg.customManagers?.find((m) =>
    m.matchStrings?.some((s) => s.includes('bookworm-slim')),
  );
  assert.ok(debianMgr, 'renovate.json must define a customManager for debian:bookworm-slim digests');
  const rawPattern = debianMgr.matchStrings[0].replace(/^\(\?m:/, '').replace(/\)$/, '');
  const debianRe = new RegExp(rawPattern, 'gm');
  const debianMatches = [...yml.matchAll(debianRe)].map((m) => m.groups);
  assert.equal(debianMatches.length, 2);
  for (const dm of debianMatches) {
    assert.equal(dm.depName, 'debian');
    assert.equal(dm.currentValue, 'bookworm-slim');
  }

  const debianDigestOnlyRule = renovateCfg.packageRules?.find(
    (r) => r.matchDepNames?.includes('debian') && r.matchCurrentValue === 'bookworm-slim',
  );
  assert.ok(debianDigestOnlyRule, 'renovate.json must keep debian:bookworm-slim on digest-only updates');
  assert.equal(debianDigestOnlyRule.enabled, false);

  for (const g of [...debianMatches, ...orgMatches]) {
    assert.match(g.currentDigest ?? '', /^sha256:[a-f0-9]{64}$/, `${g.depName} must carry a pinned digest`);
  }
});

test('#1005: cron schedules avoid :00 and collisions, e2e-upgrades names Node 26, and docs/ci.md matches', () => {
  const refresh = read('.github', 'workflows', 'refresh-registry.yml');
  assert.doesNotMatch(refresh, /^  schedule:/m);

  const scorecard = read('.github', 'workflows', 'scorecard.yml');
  assert.match(scorecard, /^ {4}- cron: '29 5 \* \* 1'$/m);

  const e2eUpgrades = read('.github', 'workflows', 'e2e-upgrades.yml');
  assert.match(e2eUpgrades, /^ {4}name: \$\{\{ matrix\.os \}\} \/ Node 26$/m);
  assert.doesNotMatch(e2eUpgrades, /Node 22/);

  // Verify no workflow runs at minute :00 and scorecard does not collide with nightly-qa.
  const workflowDir = path.join(REPO_ROOT, '.github', 'workflows');
  const crons = [];
  for (const file of fs.readdirSync(workflowDir).filter((f) => /\.ya?ml$/.test(f))) {
    for (const m of read('.github', 'workflows', file).matchAll(/^\s*- cron:\s*'([^']+)'/gm)) {
      crons.push({ file, expr: m[1] });
      const minute = m[1].split(/\s+/)[0];
      assert.notEqual(minute, '0', `${file} must not schedule at :00 (${m[1]})`);
    }
  }
  const nightlyCron = crons.find((c) => c.file === 'nightly-qa.yml')?.expr;
  const scorecardCron = crons.find((c) => c.file === 'scorecard.yml')?.expr;
  assert.ok(nightlyCron && scorecardCron);
  assert.notEqual(nightlyCron.split(/\s+/).slice(0, 2).join(' '), scorecardCron.split(/\s+/).slice(0, 2).join(' '));

  const doc = read('docs', 'ci.md');
  assert.ok(doc.includes('Scheduled refreshes run in `harness-mgr-data`'));
  assert.ok(doc.includes('Push to `main`, Mondays 05:29 UTC'));
  assert.ok(doc.includes('scripts/verify-main-ruleset.mjs'));
  assert.doesNotMatch(doc, /Known gap: `refresh-registry\.yml` still expects/);
});

test('#1005/#984: secrets.yml calls SHA-pinned secrets-reusable.yml, and refresh-registry.yml + release.yml align Gitleaks 8.30.1', () => {
  const refreshYml = read('.github', 'workflows', 'refresh-registry.yml');
  assert.match(refreshYml, new RegExp(`GITLEAKS_VERSION: ${EXPECTED_GITLEAKS_VERSION.replaceAll('.', '\\.')}\\b`), 'refresh-registry.yml');
  assert.match(refreshYml, new RegExp(`GITLEAKS_SHA256: ${EXPECTED_GITLEAKS_SHA256}\\b`), 'refresh-registry.yml');
  assert.doesNotMatch(refreshYml, /8\.24\.2/, 'refresh-registry.yml');

  const releaseYml = read('.github', 'workflows', 'release.yml');
  assert.ok(releaseYml.includes(`GITLEAKS_VERSION="${EXPECTED_GITLEAKS_VERSION}"`));
  assert.ok(releaseYml.includes(`GITLEAKS_SHA256="${EXPECTED_GITLEAKS_SHA256}"`));

  const secretsYml = read('.github', 'workflows', 'secrets.yml');
  assert.match(secretsYml, /^permissions: \{\}$/m);
  assert.match(secretsYml, /^ {6}contents: read$/m);
  assert.match(
    secretsYml,
    /uses: littledog-inds\/\.github\/\.github\/workflows\/secrets-reusable\.yml@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m,
  );
  assert.doesNotMatch(secretsYml, /actions\/checkout|secrets:\s*inherit/);
});
});

describe('ci-link-check-498', () => {
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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

test('#498/#984: link check calls SHA-pinned link-check-reusable.yml with read-only permissions', () => {
  const yml = workflow();
  assert.match(
    yml,
    /uses: littledog-inds\/\.github\/\.github\/workflows\/link-check-reusable\.yml@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m,
  );
  assert.match(yml, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(yml, /: write\b|secrets:\s*inherit/);
});

test('#498: link check covers the three targets, loads the config, and fails into the job summary', () => {
  const args = /^ {6}args: (.+)$/m.exec(workflow())?.[1] ?? '';
  // lychee only auto-loads `lychee.toml`, so the dotfile must be named explicitly.
  assert.match(args, /--config \.lychee\.toml /);
  for (const target of ['README.md', "'docs/**/*.md'", 'catalog/registry.json']) {
    assert.ok(args.split(/\s+/).includes(target), `args must include ${target}`);
  }
  assert.match(workflow(), /^ {6}fail: true$/m);
  assert.match(workflow(), /^ {6}job_summary: true$/m);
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
  assert.ok(doc.includes('HM_LIVE_UPSTREAM=1 node --test test/ecosystem/skill-context7-selector.test.js'));
  assert.ok(doc.includes('upstream-skill-selectors'));
});

/** Extract a single top-level job block from a GitHub Actions workflow file. */
function jobBlock(yml, jobId) {
  const marker = `\n  ${jobId}:\n`;
  const start = yml.indexOf(marker);
  assert.ok(start >= 0, `workflow must define job "${jobId}"`);
  const rest = yml.slice(start + marker.length);
  const nextJob = rest.search(/\n {2}[a-zA-Z0-9_-]+:\n/);
  return nextJob >= 0 ? rest.slice(0, nextJob) : rest;
}

/** Build a `data:text/javascript;base64,...` preload that stubs `globalThis.fetch` and logs requested URLs. */
function fetchStubDataUrl(status) {
  const code = [
    `const status = ${Number(status)};`,
    'globalThis.fetch = async (input) => {',
    '  const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url || input);',
    '  process.stderr.write(`HM_STUB_FETCH=${url}\\n`);',
    '  return new Response(status === 200 ? "# find-docs\\n" : "Not Found", { status });',
    '};',
  ].join('\n');
  return `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
}

/** Extract a single step from a job block matching `predicate`. */
function findJobStep(job, predicate, label) {
  const stepsIdx = job.indexOf('\n    steps:\n');
  assert.ok(stepsIdx >= 0, 'job must define steps');
  const steps = job.slice(stepsIdx + '\n    steps:\n'.length).split(/\n(?= {6}- )/);
  const hit = steps.find(predicate);
  assert.ok(hit, `job must include step: ${label}`);
  return hit;
}

/** Extract `HM_LIVE_UPSTREAM` and the `run:` command from the live selector step in `job`. */
function liveSelectorStepContract(job) {
  const step = findJobStep(job, (s) => /^ {8}run:\s*.*skill-context7-selector\.test\.js/m.test(s), 'live skill-context7 selector run');
  const runCmd = /^ {8}run:\s*(.+)$/m.exec(step)?.[1]?.trim() ?? '';
  const stepEnvVal = /^ {8}env:\n(?: {10}[A-Z0-9_]+:.*\n)*? {10}HM_LIVE_UPSTREAM:\s*['"]?([^'"\s]+)['"]?$/m.exec(step)?.[1];
  const inlineEnvMatch = /^HM_LIVE_UPSTREAM=['"]?([^'"\s]+)['"]?\s+(.+)$/.exec(runCmd);
  const envVal = inlineEnvMatch ? inlineEnvMatch[1] : stepEnvVal;
  const cmd = inlineEnvMatch ? inlineEnvMatch[2].trim() : runCmd;
  return { step, envVal, cmd };
}

test('#987: link-check.yml wires the live upstream skill-context7 selector check as an enforced job', () => {
  const yml = workflow();
  const job = jobBlock(yml, 'upstream-skill-selectors');

  assert.match(job, /^ {4}runs-on: ubuntu-latest$/m);
  assert.match(job, /^ {4}timeout-minutes: [1-9]\d*$/m);
  assert.doesNotMatch(job, /^\s*continue-on-error:\s*true\b/m);
  assert.doesNotMatch(job, /^\s*if:/m);
  assert.doesNotMatch(job, /\$\{\{/);

  assert.match(job, /uses: actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m);
  assert.match(job, /^\s+persist-credentials: false$/m);
  assert.match(job, /uses: actions\/setup-node@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m);
  assert.match(job, /^\s+package-manager-cache: false$/m);

  const { envVal, cmd } = liveSelectorStepContract(job);
  assert.equal(envVal, '1', 'live selector step must set HM_LIVE_UPSTREAM=1 on the same step');
  assert.equal(cmd, 'node --test test/ecosystem/skill-context7-selector.test.js');
});

test('#987: executing the wired workflow command runs the live upstream selector check and fails on upstream 404', () => {
  const job = jobBlock(workflow(), 'upstream-skill-selectors');
  const { envVal, cmd } = liveSelectorStepContract(job);
  assert.equal(envVal, '1');
  const parts = cmd.split(/\s+/);
  assert.equal(parts[0], 'node');
  const testArgs = parts.slice(1);
  const testFile = testArgs.find((a) => a.endsWith('.test.js'));
  assert.ok(testFile, 'wired command must name a test file');
  const testSource = read(...testFile.split('/'));
  assert.match(testSource, /HM_LIVE_UPSTREAM !== '1'/);

  const expectedUrl = 'https://raw.githubusercontent.com/upstash/context7/HEAD/skills/find-docs/SKILL.md';
  const runWith = (liveVal, status, extraArgs = []) => {
    const env = { ...process.env };
    delete env.HM_LIVE_UPSTREAM;
    delete env.NODE_TEST_CONTEXT;
    if (liveVal !== undefined) env.HM_LIVE_UPSTREAM = liveVal;
    // Put Node test options before positional test file paths for Node 20 compatibility.
    return spawnSync(process.execPath, ['--import', fetchStubDataUrl(status), '--test-reporter=tap', ...extraArgs, ...testArgs], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
  };

  const combined = (res) => `${res.stdout}\n${res.stderr}`;

  // Without HM_LIVE_UPSTREAM=1 (unset, '0', or 'true'), the live check stays skipped with zero network calls.
  for (const val of [undefined, '0', 'true']) {
    const skipped = runWith(val, 404, ['--test-name-pattern', 'live upstream skill folder exists']);
    assert.equal(skipped.status, 0, combined(skipped));
    assert.ok(!combined(skipped).includes('HM_STUB_FETCH='), `expected no fetch when HM_LIVE_UPSTREAM=${String(val)}`);
    assert.match(skipped.stdout, /skipped 1/);
  }

  // With the exact env value wired in link-check.yml, HTTP 200 executes the live check and passes.
  const ok = runWith(envVal, 200);
  assert.equal(ok.status, 0, combined(ok));
  assert.ok(combined(ok).includes(`HM_STUB_FETCH=${expectedUrl}`), `expected fetch of ${expectedUrl}, got:\n${combined(ok)}`);
  assert.match(ok.stdout, /skipped 0/);
  assert.match(ok.stdout, /fail 0/);

  // A 404 (upstream rename/removal) fails the wired command with a non-zero exit code.
  const missing = runWith(envVal, 404, ['--test-name-pattern', 'live upstream skill folder exists']);
  assert.notEqual(missing.status, 0, '404 from upstream must fail the workflow check');
  assert.ok(combined(missing).includes(`HM_STUB_FETCH=${expectedUrl}`), `expected fetch of ${expectedUrl}, got:\n${combined(missing)}`);
  assert.match(missing.stdout, /returned 404/);
});
});

describe('ci-matrix-424', () => {
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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
    "    if: github.event_name != 'merge_group' && github.event_name != 'push' && needs.changes.outputs.docs_only != 'true'",
    '    runs-on: macos-latest',
    "      NODE_VERSION: '26'",
    '    steps: *coverage-steps',
  ]) assert.ok(macos.split('\n').includes(line), line);
});

test('#1491: Ubuntu allows setup and a full V8 coverage retry', () => {
  // Run 51134964218 took 79 seconds to set up and 746 seconds for the first attempt.
  const minutes = Number(jobBlock('test').match(/^ {4}timeout-minutes: (\d+)$/m)?.[1]);
  assert.ok(minutes >= 30, 'allow two 13-minute runs plus setup and reporting');
});

test('#424, #777, #1087: Windows Node 26 runs in 4 shards with WinGet validation on shard 1 on Draft and Ready PRs', () => {
  const block = jobBlock('test-windows');
  assert.ok(block.includes('runs-on: windows-latest'));
  assert.ok(block.includes("if: needs.changes.outputs.docs_only != 'true'"));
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

test('#1397: nightly runs Node 26 coverage on Ubuntu and macOS and four Windows shards', () => {
  const yml = readWorkflow('nightly-qa.yml');
  const coverage = jobBlock('node-compat', yml);
  const windows = jobBlock('node-compat-windows', yml);
  for (const block of [coverage, windows]) {
    assert.ok(block.includes("node-version: '26'"));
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

test('#424, #777, #834: CI Gate checks all required jobs and their skip policies', () => {
  const block = jobBlock('ci-gate');
  assert.ok(block.includes('name: CI Gate'));
  assert.ok(block.includes('if: always()'));
  assert.ok(block.includes('runs-on: ubuntu-slim'));
  assert.ok(block.includes('needs: [changes, static-analysis, security-lint, test, test-macos, test-windows, fuzz-monkey-lifecycle, ux-invariants, hostile-env, hostile-env-macos, prepublish-e2e, prepublish-other]'));
  for (const id of ['changes', 'static-analysis', 'security-lint', 'test', 'test-macos', 'test-windows', 'fuzz-monkey-lifecycle', 'ux-invariants', 'hostile-env', 'hostile-env-macos', 'prepublish-e2e', 'prepublish-other']) {
    assert.ok(block.includes(`\${{ needs.${id}.result }}`), `ci-gate must read needs.${id}.result`);
  }
  assert.ok(block.includes('check changes "${RESULT_CHANGES}" 0'));
  assert.ok(block.includes('check static-analysis "${RESULT_STATIC_ANALYSIS}" 0'));
  assert.ok(block.includes('check security-lint "${RESULT_SECURITY_LINT}" 0'));
  assert.ok(block.includes('check test "${RESULT_TEST}" "${docs_skip}"'));
  assert.ok(block.includes('EVENT_NAME: ${{ github.event_name }}'));
  assert.ok(block.includes('RESULT_TEST_MACOS: ${{ needs.test-macos.result }}'));
  assert.ok(block.includes('check test-macos "${RESULT_TEST_MACOS}" "${macos_skip}"'));
  assert.ok(block.includes('check test-windows "${RESULT_TEST_WINDOWS}" "${docs_skip}"'));
  assert.ok(block.includes('check fuzz-monkey-lifecycle "${RESULT_FUZZ_MONKEY_LIFECYCLE}" "${docs_skip}"'));
  assert.ok(block.includes('check ux-invariants "${RESULT_UX_INVARIANTS}" "${docs_skip}"'));
  assert.ok(block.includes('check hostile-env "${RESULT_HOSTILE_ENV}" "${hostile_skip}"'));
  assert.ok(block.includes('if [ "${EVENT_NAME}" = "pull_request" ] || [ "${EVENT_NAME}" = "merge_group" ]; then is_pr_or_mq=1; fi'));
  // No expression is interpolated into the gate script itself.
  const script = block.slice(block.indexOf('run: |'));
  assert.ok(!script.includes('${{'));
});

test('#774, #1087, #1396: CI Gate accepts non-docs macOS skips on merge groups and only test-macos skips on main', (t) => {
  // Git for Windows supplies Bash on the Windows runners. WSL uses the POSIX path.
  const windows = process.platform === 'win32';
  const bash = windows ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe') : '/bin/bash';
  if (!fs.existsSync(bash)) return t.skip('Bash is unavailable');

  const block = jobBlock('ci-gate');
  const script = block.split('        run: |\n')[1].replace(/^ {10}/gm, '');
  const env = { HEAVY_MACOS: 'true', INSTALLER_CHANGED: 'true', ...(windows && { SystemRoot: process.env.SystemRoot }) };
  for (const [, key] of block.matchAll(/^ {10}(RESULT_[A-Z0-9_]+):/gm)) env[key] = 'success';
  env.DOCS_ONLY = 'false';
  env.HOSTILE_ENV_RELEVANT = 'true';
  env.HOSTILE_LONG_PATH_RELEVANT = 'true';
  for (const [key, job] of [
    ['RESULT_TEST_MACOS', 'test-macos'],
    ['RESULT_HOSTILE_MACOS', 'hostile-env-macos'],
    ['RESULT_INSTALLER', 'prepublish-e2e'],
  ]) {
    for (const event of ['pull_request', 'push', 'merge_group', 'workflow_dispatch']) {
      const allowSkip = event === 'merge_group' || (event === 'push' && job === 'test-macos');
      for (const result of ['success', 'skipped', 'failure', 'cancelled', '']) {
        const run = spawnSync(bash, ['--noprofile', '--norc'], {
          input: script, encoding: 'utf8', shell: false, timeout: 5000,
          env: { ...env, EVENT_NAME: event, [key]: result },
        });
        assert.ifError(run.error);
        const pass = result === 'success' || (allowSkip && result === 'skipped');
        assert.equal(run.status, pass ? 0 : 1, `${event} / ${job} / ${result}: ${run.stdout}${run.stderr}`);
        if (!pass) assert.ok(run.stdout.includes(`::error::${job}: ${result || 'missing'}`));
      }
    }
  }
});

// `persist-credentials: false` must sit inside the checkout step's own `with` block.
const CHECKOUT_WITHOUT_CREDENTIALS = /uses: actions\/checkout@[0-9a-f]{40} # v7\.\d+\.\d+\n {8}with:\n(?: {10}\S.*\n)*? {10}persist-credentials: false\n/;

const LIVE_SUITES = [
  'npm run test:pty',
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

test('#1397: release retains Node 26 coverage and credential-free 3-OS live E2E without compatibility jobs', () => {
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
  assert.doesNotMatch(releaseYml, /node-compat|matrix\.node-version/);
  for (const id of ['validate', 'arm64-linux', 'hostile-env-macos', 'prepublish-e2e', 'build-windows-launchers']) {
    assert.ok(needs.includes(id), `publish requires ${id}`);
  }
  const validate = jobBlock('validate', releaseYml);
  assert.ok(validate.includes("node-version: '26'"));
  assert.ok(validate.includes('run: npm run test:coverage\n'));
  assert.ok(gate.includes("node-version: '26'"));
  assert.ok(jobBlock('post-release-verify', releaseYml).includes('needs: release'));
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
});

describe('ci-renovate-499', () => {
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');
const exists = (...parts) => fs.existsSync(path.join(REPO_ROOT, ...parts));
const config = () => JSON.parse(read('renovate.json'));

test('#499: renovate.json extends only the shared org preset', () => {
  assert.deepEqual(config().extends, ['github>littledog-inds/.github']);
});

test('#499: Dependabot version updates and their auto-merge workflow are gone', () => {
  for (const file of ['dependabot.yml', 'dependabot.yaml', 'workflows/dependabot-auto-merge.yml']) {
    assert.equal(exists('.github', file), false, `.github/${file} duplicates Renovate`);
  }
  assert.doesNotMatch(read('.github', 'workflows', 'zizmor.yml'), /dependabot/);
});

test('#499: Dependabot alone opens security PRs, and Dependency Review stays', () => {
  assert.deepEqual(config().vulnerabilityAlerts, { enabled: false });
  assert.equal(exists('.github', 'workflows', 'dependency-review.yml'), true);
});

test('#499: action version updates wait 7 days, as the Dependabot cooldown did', () => {
  const rule = config().packageRules.find((r) => r.minimumReleaseAge);
  assert.ok(rule, 'release age rule is missing');
  assert.equal(rule.minimumReleaseAge, '7 days');
  assert.deepEqual(rule.matchManagers, ['github-actions']);
  assert.deepEqual(rule.matchUpdateTypes, ['major', 'minor', 'patch']);
});

test('#499: only aged minor/patch releases of actions that required checks run auto-merge', () => {
  const merging = config().packageRules.filter((r) => r.automerge === true);
  assert.equal(config().automerge, undefined);
  assert.equal(merging.length, 1);
  assert.deepEqual(merging[0].matchManagers, ['github-actions']);
  assert.deepEqual(merging[0].matchUpdateTypes, ['minor', 'patch']);
  assert.equal(merging[0].groupName, 'github-actions (auto-merge)');
  assert.deepEqual(merging[0].matchPackageNames, [
    'actions/checkout',
    'actions/setup-node',
  ]);
});

test('#499: every auto-merged action runs in a required check workflow', () => {
  const required = ['ci.yml', 'dependency-review.yml'].map((f) => read('.github', 'workflows', f)).join('\n');
  for (const name of config().packageRules.find((r) => r.automerge).matchPackageNames) {
    assert.ok(required.includes(`uses: ${name}@`), `${name} is not exercised before auto-merge`);
  }
});

test('#499: digest-only updates are grouped apart for review', () => {
  const rule = config().packageRules.find((r) => r.groupName === 'github-actions digests (review)');
  assert.ok(rule, 'digest rule is missing');
  assert.deepEqual(rule.matchUpdateTypes, ['digest']);
  assert.equal(rule.matchPackageNames, undefined);
  assert.notEqual(rule.automerge, true);
});

test('#499: zizmor is exempt from the release age because ghcr.io gives no timestamps', () => {
  const rules = config().packageRules;
  const index = rules.findIndex((r) => r.matchDepNames?.includes('ghcr.io/zizmorcore/zizmor'));
  assert.ok(index >= 0, 'zizmor rule is missing');
  assert.equal(rules[index].minimumReleaseAge, null);
  assert.ok(index > rules.findIndex((r) => r.minimumReleaseAge === '7 days'), 'the override must come later');
});

test('#499: Node major bumps need dashboard approval', () => {
  const rule = config().packageRules.find((r) => r.matchDepNames?.includes('node'));
  assert.ok(rule, 'Node rule is missing');
  assert.deepEqual(rule.matchUpdateTypes, ['major']);
  assert.equal(rule.dependencyDashboardApproval, true);
});

test('#499: Renovate rebases only on conflict, so the merge queue is not churned', () => {
  assert.equal(config().rebaseWhen, 'conflicted');
});

test('#499: release notes exclude both dependency bots', () => {
  const release = read('.github', 'release.yml');
  assert.match(release, /^ {6}- dependabot\[bot\]$/m);
  assert.match(release, /^ {6}- renovate\[bot\]$/m);
});

test('#499: docs/ci.md documents the Renovate setup', () => {
  const doc = read('docs', 'ci.md');
  assert.match(doc, /^## Dependency updates$/m);
  for (const needle of [
    '../renovate.json',
    'littledog-inds/.github',
    'Dependency Dashboard',
    'merge queue',
    'security alerts',
    'does not create alerts for SHA-pinned actions',
  ]) {
    assert.ok(doc.includes(needle), `docs/ci.md should mention ${needle}`);
  }
  assert.doesNotMatch(doc, /dependabot-auto-merge|dependabot\.yml/);
});
});

describe('ci-security-lint-777', () => {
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

  // A stalled connection must leave time for retries and the mandatory scan (#1287).
  for (const step of [actionlintStep, gitleaksInstallStep]) {
    const download = step.replace(/\\\n\s*/g, ' ').split('\n').find((line) => line.trimStart().startsWith('curl '));
    assert.match(download, /--connect-timeout 15\b/);
    assert.match(download, /--max-time 60\b/);
    assert.match(download, /--retry 3\b/);
    assert.match(download, /(?:^|\s)--retry-connrefused(?:\s|$)/);
    assert.match(download, /--retry-max-time 180\b/);
  }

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

test('#1397: the package and docs agree on the v3 Node.js minimum', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.engines?.node, '>=26.0.0');
  assert.deepEqual(pkg.dependencies, {});
  for (const file of ['README.md', 'docs/install.md', 'docs/ci.md', 'ROADMAP.md']) {
    const doc = read(file);
    assert.ok(doc.includes('>= 22.0.0'), file);
    assert.match(doc, /starting with `v2\.17\.1`/i, file);
    assert.match(doc, /v2\.16\.2` and earlier support Node\.js 20/, file);
    assert.match(doc, /v3\.0\.0` requires Node\.js `>= 26\.0\.0`/, file);
  }
});

test('#777: docs/ci.md includes updated Mermaid diagram and Node version table covering ci.yml, nightly-qa.yml, and release.yml', () => {
  const mermaidMatch = ciDocs.match(/```mermaid\n([\s\S]*?)\n```/);
  assert.ok(mermaidMatch, 'docs/ci.md must contain a Mermaid diagram');
  const diagram = mermaidMatch[1];
  assert.ok(diagram.includes('Security lint'), 'Mermaid diagram must show Security lint');
  assert.ok(diagram.includes('Node 26'), 'Mermaid diagram must show Node 26');
  assert.ok(diagram.includes('Node 26 x 3 OSes<br/>4 Windows shards'));
  assert.ok(diagram.includes('Nightly QA'), 'Mermaid diagram must show Nightly QA');

  // Node version table under ## Node.js support
  const nodeSection = ciDocs.slice(ciDocs.indexOf('## Node.js support'));
  assert.match(nodeSection, /\| Workflow \| Trigger \| OS matrix \| Node\.js versions \| Suites \|/);
  for (const wf of ['`ci.yml`', '`nightly-qa.yml`', '`release.yml`']) {
    assert.ok(nodeSection.includes(wf), `Node.js support table must include ${wf}`);
  }
  assert.ok(nightlyYml.includes('node-compat:') && nightlyYml.includes('full-e2e:'));
  assert.ok(nightlyYml.includes('node-compat-windows:'));
  assert.ok(releaseYml.includes('live-e2e:'));
});

test('#1480: both refresh PR paths use the issue link before candidate text', () => {
  const yml = read('.github', 'workflows', 'refresh-registry.yml');
  const script = stepScript(yml, 'Open or update pull request');
  assert.match(yml, /^      issues: write$/m);
  assert.match(yml, /^          ISSUE_TOKEN: \$\{\{ github.token \}\}$/m);
  assert.match(script, /ISSUE_NUMBER=.*[^]*git push[^]*"Closes #\$ISSUE_NUMBER"[^]*CANDIDATES_SUMMARY=/);
  assert.match(script, /gh pr edit .*--body "\$PR_BODY"/);
  assert.match(script, /gh pr create[^]*--body "\$PR_BODY"/);
});

test('#1480: refresh reuses only its own open issue and fails closed before push', (t) => {
  if (process.platform === 'win32' || !fs.existsSync('/bin/bash') ||
      spawnSync('jq', ['--version']).status !== 0) return t.skip('Ubuntu Bash and jq workflow');
  const script = stepScript(read('.github', 'workflows', 'refresh-registry.yml'), 'Open or update pull request');
  const section = script.split('COMMIT_SHA="$(git rev-parse HEAD)"')[1].split('# Re-resolve after push')[0];
  const stub = `
    set -euo pipefail
    git() { echo "$1"; }
    gh() {
      [[ "$GH_TOKEN" == actions ]] || return 10
      case "$1" in
        api)
          [[ "$*" == *--paginate* && "$*" == *'creator=github-actions%5Bbot%5D'* && "$*" == *state=open* ]] || return 11
          echo "$pages"
          return "$lookup"
          ;;
        issue)
          [[ "$*" == "issue create "* && "$*" == *"--milestone Backlog"* &&
             "$*" == *"--assignee ariel-ookla-ride"* && "$*" == *"area: ecosystem"* &&
             "$*" == *"type: chore"* && "$*" == *"priority: P2"* && "$*" == *"effort: S"* ]] || return 12
          echo "$created"
          ;;
        *) return 13 ;;
      esac
    }
  `;
  const run = (branch, pages, lookup = '0', created = 'https://github.com/org/repo/issues/42') =>
    spawnSync('/bin/bash', ['--noprofile', '--norc'], {
      encoding: 'utf8', input: stub + section + '\necho "$PR_BODY"',
      env: { PATH: process.env.PATH, BRANCH: branch, GITHUB_REPOSITORY: 'org/repo', ISSUE_TOKEN: 'actions',
        GH_TOKEN: 'pr', AUTO_MERGE_ALLOWED: 'false', CODEX_REVIEW_STATUS: 'passed', CANDIDATES_MD: '/dev/null',
        pages, lookup, created },
    });
  const registry = 'chore/refresh-registry';
  const feeds = 'chore/refresh-feeds';
  const issue = { title: `Track ${registry}`, number: 15 };
  const pages = JSON.stringify([{ ...issue, number: 14, pull_request: {} }]) + '\n' + JSON.stringify([issue]);
  for (const [branch, number] of [[registry, 15], [feeds, 42]]) {
    const result = run(branch, pages);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.split('\n').includes('Closes #' + number));
  }
  for (const result of [
    run(feeds, '[]', '1'),
    run(feeds, ''),
    run(feeds, '[null]'),
    run(feeds, '[]', '0', '42'),
    run(feeds, '[]', '0', 'https://github.com/other/repo/issues/42'),
    run(registry, pages + '\n' + pages),
  ]) {
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /push/);
  }
});

test('#1341: ARM64 gate retries only the pull and keeps the Ubuntu digest', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX bash workflow');
  const workflow = read('.github', 'workflows', 'arm64-linux.yml');
  const script = stepScript(workflow, 'Check the candidate inside bare ARM64 Ubuntu 26.04');
  const stub = `
    docker() {
      echo "$*"
      case "$1" in
        pull) (( ++pulls > failures )) ;;
        run) return "$gate" ;;
        *) return 99 ;;
      esac
    }
    pulls=0
  `;
  for (const [failures, gate] of [[0, 0], [1, 0], [2, 0], [0, 42]]) {
    const result = spawnSync('/bin/bash', ['-e'], {
      input: stub + script, encoding: 'utf8', env: { GITHUB_WORKSPACE: '/repo', failures: String(failures), gate: String(gate) },
    });
    assert.equal(result.status, failures === 2 ? 1 : gate, result.stderr);
    const calls = result.stdout.trim().split('\n');
    const image = calls[0].match(/^pull --platform linux\/arm64 public\.ecr\.aws\/docker\/library\/(ubuntu:26\.04@sha256:[a-f0-9]{64})$/)?.[1];
    assert.ok(image, calls[0]);
    const hub = 'docker.io/library/' + image;
    const expected = [calls[0]];
    if (failures) expected.push('pull --platform linux/arm64 ' + hub);
    if (failures < 2) {
      const selected = failures ? hub : 'public.ecr.aws/docker/library/' + image;
      expected.push('run --rm --pull=never --platform linux/arm64 --volume /repo:/repo:ro --workdir /repo ' +
        selected + ' bash scripts/arm64-release-gate.sh --container');
    }
    assert.deepEqual(calls, expected);
  }
});
});

describe('ci-verify-secrets-763', () => {
const workflow = readFileSync(new URL('../../.github/workflows/verify-secrets.yml', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n');
const script = workflow.split('        run: &verify |\n')[1].split('\n  qa-history:')[0].trimEnd().replace(/^          /gm, '');
const tap = 'littledog-inds/homebrew-tap';
const qa = 'littledog-inds/hm-qa';
const winget = 'WINGET_GITHUB_TOKEN';

test('#763: manual dispatch isolates each secret on a permissionless runner', () => {
  assert.match(workflow.match(/^on:\n(?:[ \t]+.*\n)+/m)?.[0], /^on:\n {2}workflow_dispatch:\n {4}inputs:\n {6}scope:\n(?: {8}.*\n)+$/);
  assert.match(workflow, /^permissions: \{\}$/m);
  const jobs = workflow.split(/^  [\w-]+:\n    name: Check /m).slice(1);
  assert.equal(jobs.length, 3);
  for (const [index, [name, repo]] of [['HOMEBREW_TAP_TOKEN', tap], ['QA_HISTORY_TOKEN', qa], [winget, "''"]].entries()) {
    const job = jobs[index];
    assert.match(job, /^    permissions: \{\}$/m);
    assert.deepEqual([...job.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]), [name]);
    assert.ok(job.includes(`GH_TOKEN: \${{ secrets.${name} }}`));
    assert.ok(job.includes(`TOKEN_NAME: ${name}\n`));
    assert.ok(job.includes(`TARGET_REPO: ${repo}\n`));
    assert.ok(job.includes(index === 0 ? 'run: &verify |' : 'run: *verify'));
    const [environment, scope] = index === 1 ? ['qa-ledger', 'qa-ledger'] : ['release', 'release'];
    assert.match(job, new RegExp(`^    environment: ${environment}$`, 'm'));
    assert.match(job, new RegExp(`^    if: inputs\\.scope == '${scope}'$`, 'm'));
  }
  assert.match(workflow, /GIT_TERMINAL_PROMPT: '0'/);
  assert.match(workflow, /shell: node \{0\}/);
  assert.doesNotMatch(script, /\$\{\{/);
});

// Run the workflow's Node step in a child. Replace only GitHub and the gh/git
// commands. Check stdout and stderr for both forms of the credential.
function installFakes() {
  const calls = [];
  const scenario = JSON.parse(process.env.SCENARIO);
  const token = process.env.GH_TOKEN;
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  process.on('exit', () => console.log(JSON.stringify(calls)));
  globalThis.fetch = async (url, options) => {
    const api = url.startsWith('https://api.github.com/');
    calls.push([options.method ?? 'GET', url, options.redirect,
      options.headers.Authorization === (api ? `Bearer ${token}` : `Basic ${basic}`)]);
    if (scenario.networkError) throw Error(token);
    if (!api && scenario.serviceError) throw Error(basic);
    if (!api) return new Response(null, {
      status: scenario.serviceStatus ?? 200,
      headers: { 'content-type': scenario.serviceType ?? 'application/x-git-receive-pack-advertisement' },
    });
    return new Response(scenario.body ?? JSON.stringify({ permissions: { push: true }, login: token }), {
      status: scenario.status ?? 200,
    });
  };
  require('node:child_process').execFileSync = (command, args, options) => {
    calls.push([command, args, options.stdio, options.shell, ...(options.input ? [options.input] : [])]);
    if (args[0] === scenario.failCommand) throw Error(token);
    if (args[0] === 'credential') {
      return scenario.credential ?? `username=x-access-token\r\npassword=${token}\r\n`;
    }
  };
}

function run(name, repo, scenario = {}) {
  const marker = randomUUID();
  const env = { GH_TOKEN: scenario.missing ? '' : marker, TOKEN_NAME: name, TARGET_REPO: repo,
    SCENARIO: JSON.stringify(scenario) };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const child = spawnSync(process.execPath, ['--input-type=commonjs', '-'], {
    input: `(${installFakes.toString()})();\n${script}`,
    env, encoding: 'utf8', shell: false, timeout: 10000,
  });
  assert.ifError(child.error);
  const log = child.stdout + child.stderr;
  assert.ok(!log.includes(marker));
  assert.ok(!log.includes(Buffer.from(`x-access-token:${marker}`).toString('base64')));
  const calls = JSON.parse(child.stdout.trimEnd().split('\n').at(-1));
  return { calls, status: child.status, log };
}

for (const [name, repo] of [['HOMEBREW_TAP_TOKEN', tap], ['QA_HISTORY_TOKEN', qa]]) {
  test(`#763: ${name} checks both GitHub endpoints and the release Git commands`, () => {
    const remote = `https://github.com/${repo}.git`;
    const result = run(name, repo);
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.calls, [
      ['GET', `https://api.github.com/repos/${repo}`, 'error', true],
      ['gh', ['auth', 'setup-git', '--hostname', 'github.com', '--force'], 'ignore', false],
      ['git', ['credential', 'fill'], ['pipe', 'pipe', 'ignore'], false, `url=${remote}\n\n`],
      ['GET', `${remote}/info/refs?service=git-receive-pack`, 'error', true],
      ['git', ['ls-remote', remote], 'ignore', false],
    ]);
    const missing = run(name, repo, { missing: true });
    assert.equal(missing.status, 1);
    assert.match(missing.log, /Required secret is missing/);
    assert.deepEqual(missing.calls, []);
  });
}

test('#763: each failure stops before the next request and reports the failing check', () => {
  for (const [scenario, count, message] of [
    [{ status: 401 }, 1, /HTTP 401/],
    [{ status: 403 }, 1, /HTTP 403/],
    [{ status: 404 }, 1, /HTTP 404/],
    [{ status: 201 }, 1, /HTTP 201/],
    [{ networkError: true }, 1, /GET .* failed/],
    [{ body: '{' }, 1, /GET .* failed/],
    ...['{}', '{"permissions":{"push":false}}', '{"permissions":{"push":"true"}}'].map(
      (body) => [{ body }, 1, /push permission/]),
    [{ serviceError: true }, 4, /push service.*failed/],
    [{ serviceStatus: 403 }, 4, /HTTP 403.*organization approval/],
    [{ serviceType: 'text/html' }, 4, /push service.*failed/],
    [{ failCommand: 'auth' }, 2, /gh auth setup-git failed/],
    [{ failCommand: 'credential' }, 3, /git credential fill failed/],
    [{ credential: 'username=x-access-token\npassword=other\n' }, 3, /did not return the configured token/],
    [{ credential: '' }, 3, /did not return the configured token/],
    [{ failCommand: 'ls-remote' }, 5, /git ls-remote .* failed/],
  ]) {
    const result = run('QA_HISTORY_TOKEN', qa, scenario);
    assert.equal(result.status, 1, JSON.stringify(scenario));
    assert.match(result.log, /::error::QA_HISTORY_TOKEN:/);
    assert.match(result.log, message);
    assert.equal(result.calls.length, count);
  }
});

test('#763: WinGet skips an unset token and checks only GET /user for a configured token', () => {
  const missing = run(winget, '', { missing: true });
  assert.equal(missing.status, 0);
  assert.match(missing.log, /Skipping optional WINGET_GITHUB_TOKEN/);
  assert.deepEqual(missing.calls, []);
  for (const status of [200, 201, 401, 403]) {
    const result = run(winget, '', { status });
    assert.equal(result.status, status === 200 ? 0 : 1);
    assert.deepEqual(result.calls, [['GET', 'https://api.github.com/user', 'error', true]]);
    if (status !== 200) assert.ok(result.log.includes(`HTTP ${status}`));
  }
});
});

describe('security-alerts-monitor-493', () => {
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('#493/#984: security-alerts-monitor.yml runs weekly and on demand via SHA-pinned org reusable with minimal permissions', () => {
  const yml = fs
    .readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'security-alerts-monitor.yml'), 'utf8')
    .replace(/\r\n/g, '\n');

  assert.match(yml, /\n {2}schedule:\n {4}- cron: '\d+ \d+ \* \* [0-6]'\n/);
  assert.match(yml, /\n {2}workflow_dispatch:\n/);
  assert.match(yml, /\npermissions: \{\}\n\n/);
  assert.match(yml, /\n {4}if: github\.ref == 'refs\/heads\/main'\n/);
  assert.match(
    yml,
    /\n {4}permissions:\n {6}contents: read\n {6}issues: write\n {6}security-events: read\n {6}vulnerability-alerts: read\n/,
  );
  assert.match(yml, /\nconcurrency:\n/);

  const pinMatch = yml.match(
    /uses: littledog-inds\/\.github\/\.github\/workflows\/security-alerts-monitor-reusable\.yml@([0-9a-f]{40}) # v\d+\.\d+\.\d+$/m,
  );
  assert.ok(pinMatch, 'must pin security-alerts-monitor-reusable.yml to a 40-char commit SHA');
  assert.ok(yml.includes(`helper_ref: '${pinMatch[1]}'`), 'helper_ref must match uses SHA');
  assert.match(yml, /\n {6}environment: 'security-monitor'\n/);
  assert.match(yml, /\n {6}issue_labels: 'type: chore,priority: P1,area: cli'\n/);
  assert.ok(yml.includes('SECURITY_ALERTS_TOKEN: ${{ secrets.SECURITY_ALERTS_TOKEN }}'));
  assert.doesNotMatch(yml, /actions\/checkout|secrets:\s*inherit/);
});
});
