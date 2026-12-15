import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_CODEQL_ALERT_THRESHOLDS,
  ALLOWED_CODEQL_SECURITY_THRESHOLDS,
  GITHUB_ACTIONS_APP_ID,
  REQUIRED_STATUS_CHECKS,
  runVerifyMainRulesetCli,
  verifyMainBranchRules,
  verifyMainBranchRulesJson,
} from '../scripts/verify-main-ruleset.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
    /^concurrency:\n {2}group: prepublish-e2e-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: false$/m,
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
  assert.match(refresh, /^ {4}- cron: '19 6 \* \* 1'$/m);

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
  assert.ok(doc.includes('Mondays 06:19 UTC, manual'));
  assert.ok(doc.includes('Push to `main`, Mondays 05:29 UTC'));
  assert.ok(doc.includes('scripts/verify-main-ruleset.mjs'));
  assert.doesNotMatch(doc, /Known gap: `refresh-registry\.yml` still expects/);
});

test('#1005: secrets.yml, refresh-registry.yml, and release.yml align Gitleaks 8.30.1 and secrets.yml uses GIT_CONFIG_* env auth', () => {
  for (const file of ['secrets.yml', 'refresh-registry.yml']) {
    const yml = read('.github', 'workflows', file);
    assert.match(yml, new RegExp(`GITLEAKS_VERSION: ${EXPECTED_GITLEAKS_VERSION.replaceAll('.', '\\.')}\\b`), file);
    assert.match(yml, new RegExp(`GITLEAKS_SHA256: ${EXPECTED_GITLEAKS_SHA256}\\b`), file);
    assert.doesNotMatch(yml, /8\.24\.2/, file);
  }

  const releaseYml = read('.github', 'workflows', 'release.yml');
  assert.ok(releaseYml.includes(`GITLEAKS_VERSION="${EXPECTED_GITLEAKS_VERSION}"`));
  assert.ok(releaseYml.includes(`GITLEAKS_SHA256="${EXPECTED_GITLEAKS_SHA256}"`));

  const secretsYml = read('.github', 'workflows', 'secrets.yml');
  assert.doesNotMatch(secretsYml, /git\s+-c\s+["']?http\.https:\/\/github\.com\/\.extraheader=/);
  assert.match(secretsYml, /GIT_CONFIG_COUNT=1/);
  assert.match(secretsYml, /GIT_CONFIG_KEY_0="http\.https:\/\/github\.com\/\.extraheader"/);
  assert.match(secretsYml, /GIT_CONFIG_VALUE_0="AUTHORIZATION: basic \$\{AUTH_B64\}"/);
  assert.match(secretsYml, /unset AUTH_B64/);
});
