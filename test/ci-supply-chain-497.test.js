import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_DIR = path.join(REPO_ROOT, '.github', 'workflows');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');
const workflows = fs.readdirSync(WORKFLOW_DIR).filter((f) => /\.ya?ml$/.test(f));
const workflow = (name) => read('.github', 'workflows', name);

const EXTERNAL_PINNED_USES =
  /uses:\s+[\w.-]+\/[\w./-]+@[0-9a-f]{40}\s+#\s*(?:v\d[\w.-]*|zizmor:\s*ignore\[ref-version-mismatch\]\s+\S.{10,})\s*$/;

/** Return every `uses:` line that is not a local path or a full commit SHA with a version-tag comment or documented ref-version-mismatch ignore. */
function unpinnedUses(yml) {
  return yml
    .split('\n')
    .filter((line) => /^\s*(?:- )?uses:/.test(line))
    .filter((line) => !/uses:\s+\.\/\S+\s*$/.test(line) && !EXTERNAL_PINNED_USES.test(line));
}

/** Return any `littledog-inds/.github` reusable workflow job whose `uses:` SHA and `helper_ref:` input disagree. */
function helperRefMismatches(yml) {
  const issues = [];
  const jobBlocks = yml.split(/\n(?= {2}[a-zA-Z0-9_-]+:(?:\s|$))/);
  for (const block of jobBlocks) {
    const usesMatch = block.match(/^\s+uses:\s+littledog-inds\/\.github\/\.github\/workflows\/[\w.-]+@([0-9a-f]{40})\b/m);
    if (!usesMatch) continue;
    const helperMatch = block.match(/^\s+helper_ref:\s*(.+?)\s*$/m);
    if (!helperMatch) continue;
    const rawValue = helperMatch[1].replace(/\s+#.*$/, '').trim();
    const unquoted =
      (rawValue.startsWith("'") && rawValue.endsWith("'")) || (rawValue.startsWith('"') && rawValue.endsWith('"'))
        ? rawValue.slice(1, -1)
        : rawValue;
    if (unquoted !== usesMatch[1]) {
      issues.push(`uses @${usesMatch[1]} != helper_ref ${unquoted}`);
    }
  }
  return issues;
}

/** Return the text of each `actions/checkout` or `actions/setup-node` step. */
function stepsUsing(yml, action) {
  return yml.split(/\n(?=\s*- (?:name|uses|id|if):)/).filter((step) => step.includes(`uses: ${action}@`));
}

/** Return the steps of `action` that do not set `input: false`. */
function stepsMissingFalse(yml, action, input) {
  return stepsUsing(yml, action).filter((step) => !new RegExp(`^\\s+${input}: false\\b`, 'm').test(step));
}

test('#497: the pin check rejects tags, short SHAs, missing version comments, and mutable branch comments (#1044)', () => {
  const sha = 'a'.repeat(40);
  for (const bad of [
    '        uses: actions/checkout@v7',
    '      - uses: actions/checkout@main # main',
    `        uses: actions/checkout@${sha.slice(0, 12)} # v7.0.1`,
    `        uses: actions/checkout@${sha}`,
    `    uses: littledog-inds/.github/.github/workflows/pr-ac-gate-reusable.yml@${sha} # main`,
    `    uses: littledog-inds/.github/.github/workflows/pr-ac-gate-reusable.yml@${sha} # master`,
    `    uses: littledog-inds/.github/.github/workflows/pr-ac-gate-reusable.yml@${sha} # refs/heads/main`,
    `    uses: littledog-inds/.github/.github/workflows/pr-ac-gate-reusable.yml@${sha} # HEAD`,
    `    uses: littledog-inds/.github/.github/workflows/pr-ac-gate-reusable.yml@${sha} # zizmor: ignore[ref-version-mismatch]`,
    `    uses: littledog-inds/.github/.github/workflows/pr-ac-gate-reusable.yml@${sha} # zizmor: ignore[dangerous-triggers] wrong rule for uses pin`,
  ]) {
    assert.deepEqual(unpinnedUses(bad), [bad], `expected rejection for: ${bad}`);
  }
  assert.deepEqual(
    unpinnedUses(
      [
        `        uses: actions/checkout@${sha} # v7.0.1`,
        `    uses: littledog-inds/.github/.github/workflows/pr-ac-gate-reusable.yml@${sha} # zizmor: ignore[ref-version-mismatch] untagged littledog-inds/.github commit pin`,
        '    uses: ./.github/workflows/x.yml',
      ].join('\n')
    ),
    []
  );
});

test('#1044: littledog-inds/.github reusable workflow pins stay in lockstep with helper_ref and avoid mutable branch comments', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  assert.deepEqual(
    helperRefMismatches(
      `jobs:\n  gate:\n    uses: littledog-inds/.github/.github/workflows/pr-ac-gate-reusable.yml@${shaA} # v1.0.0\n    with:\n      helper_ref: '${shaB}'\n`
    ),
    [`uses @${shaA} != helper_ref ${shaB}`]
  );
  assert.deepEqual(
    helperRefMismatches(
      `jobs:\n  gate:\n    uses: littledog-inds/.github/.github/workflows/pr-ac-gate-reusable.yml@${shaA} # v1.0.0\n    with:\n      helper_ref: 'main'\n`
    ),
    [`uses @${shaA} != helper_ref main`]
  );
  assert.deepEqual(
    helperRefMismatches(
      `jobs:\n  gate:\n    uses: littledog-inds/.github/.github/workflows/pr-ac-gate-reusable.yml@${shaA} # v1.0.0\n    with:\n      helper_ref: '\${{ github.ref }}'\n`
    ),
    [`uses @${shaA} != helper_ref \${{ github.ref }}`]
  );
  assert.deepEqual(
    helperRefMismatches(
      `jobs:\n  triage:\n    uses: littledog-inds/.github/.github/workflows/ai-triage-reusable.yml@${shaA} # v1.0.0\n    with:\n      helper_ref: '${shaA}'\n  sweep: # scheduled\n    uses: littledog-inds/.github/.github/workflows/ai-triage-reusable.yml@${shaA} # v1.0.0\n    with:\n      helper_ref: '${shaB}'\n`
    ),
    [`uses @${shaA} != helper_ref ${shaB}`]
  );
  assert.deepEqual(
    helperRefMismatches(
      `jobs:\n  gate:\n    uses: littledog-inds/.github/.github/workflows/pr-ac-gate-reusable.yml@${shaA} # v1.0.0\n    with:\n      helper_ref: '${shaA}'\n`
    ),
    []
  );
  for (const name of workflows) {
    assert.deepEqual(helperRefMismatches(workflow(name)), [], name);
  }
});

test('#497: the input check flags a bare checkout even when a sibling step sets the input', () => {
  for (const indent of ['  ', '      ']) {
    const bare = `${indent}- uses: actions/checkout@x`;
    const safe = `${indent}- name: Safe\n${indent}  uses: actions/checkout@x\n${indent}  with:\n${indent}    persist-credentials: false`;
    assert.deepEqual(stepsMissingFalse(`steps:\n${bare}\n${safe}`, 'actions/checkout', 'persist-credentials'), [bare]);
  }
});

test('#497: every action in every workflow is pinned to a full commit SHA', () => {
  for (const name of workflows) assert.deepEqual(unpinnedUses(workflow(name)), [], name);
});

test('#497: no checkout persists credentials and release jobs restore no package cache outside read-only static-analysis', () => {
  for (const name of workflows) {
    assert.deepEqual(stepsMissingFalse(workflow(name), 'actions/checkout', 'persist-credentials'), [], name);
  }
  const releaseSteps = stepsUsing(workflow('release.yml'), 'actions/setup-node');
  assert.ok(releaseSteps.length > 0);
  const withoutDisable = stepsMissingFalse(workflow('release.yml'), 'actions/setup-node', 'package-manager-cache');
  // Only the read-only `validate` job caches the pinned static-analysis lockfile (#1005).
  assert.equal(withoutDisable.length, 1);
  assert.match(withoutDisable[0], /^\s+cache: ['"]?npm['"]?$/m);
  assert.match(withoutDisable[0], /^\s+cache-dependency-path: \.github\/tools\/static-analysis\/package-lock\.json$/m);
  const publishHalf = workflow('release.yml').slice(workflow('release.yml').indexOf('\n  release:\n'));
  assert.deepEqual(stepsMissingFalse(publishHalf, 'actions/setup-node', 'package-manager-cache'), []);
});

test('#497/#984: scorecard.yml runs on main and weekly via SHA-pinned scorecard-reusable.yml', () => {
  const yml = workflow('scorecard.yml');
  assert.match(yml, /\n {2}push:\n {4}branches: \[main\]\n/);
  assert.match(yml, /\n {2}schedule:\n {4}- cron: '\d+ \d+ \* \* \d'\n/);
  assert.doesNotMatch(yml, /pull_request|id-token: write|secrets:\s*inherit/);
  assert.match(yml, /\npermissions: \{\}\n/);
  assert.match(yml, /\n {6}contents: read\n/);
  assert.match(yml, /\n {6}security-events: write\n/);
  assert.match(
    yml,
    /uses: littledog-inds\/\.github\/\.github\/workflows\/scorecard-reusable\.yml@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m,
  );
});

for (const name of ['zizmor.yml', 'actionlint.yml']) {
  test(`#497/#984: ${name} runs on pull requests that touch workflows via SHA-pinned org reusable without privileged triggers`, () => {
    const yml = workflow(name);
    const stem = name.replace(/\.yml$/, '');
    assert.match(yml, /\n {2}pull_request:\n {4}paths:\n(?: {6}- .*\n)*? {6}- '\.github\/workflows\/\*\*'\n/);
    assert.doesNotMatch(yml, /pull_request_target|continue-on-error|secrets:\s*inherit/);
    assert.match(yml, /\npermissions: \{\}\n/);
    assert.match(yml, /\n {6}contents: read\n/);
    assert.match(
      yml,
      new RegExp(`uses: littledog-inds/\\.github/\\.github/workflows/${stem}-reusable\\.yml@[0-9a-f]{40} # v\\d+\\.\\d+\\.\\d+$`, 'm'),
    );
  });
}

test('#497/#984: zizmor.yml enables SARIF upload with minimal job permissions', () => {
  const yml = workflow('zizmor.yml');
  assert.match(yml, /\n {6}security-events: write\n/);
  assert.match(yml, /\n {6}upload_sarif: true\n/);
});

test('#497/#984: dependency-review.yml calls dependency-review-reusable.yml with zero-dep guard and preserves required check name', () => {
  const yml = workflow('dependency-review.yml');
  assert.match(yml, /\npermissions: \{\}\n/);
  assert.match(
    yml,
    /uses: littledog-inds\/\.github\/\.github\/workflows\/dependency-review-reusable\.yml@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m,
  );
  assert.match(yml, /\n {6}forbid_runtime_deps: true\n/);
  assert.match(yml, /\n {4}name: Dependency Review & Zero-Dep Guard\n/);
  assert.match(yml, /\n {4}needs: \[review\]\n/);
  assert.match(yml, /\n {4}if: always\(\)\n/);
  assert.doesNotMatch(yml, /secrets:\s*inherit/);
});

test('#983/#984: no workflow uses secrets: inherit and pr-ac-gate.yml grants checks/statuses read', () => {
  for (const name of workflows) {
    assert.doesNotMatch(workflow(name), /^\s*secrets:\s*inherit\b/m, `${name} must never use secrets: inherit`);
  }
  const acGate = workflow('pr-ac-gate.yml');
  assert.match(acGate, /\n {6}checks: read\n/);
  assert.match(acGate, /\n {6}statuses: read\n/);
});

test('#497: actionlint ignores stay scoped to the two scopes it does not know', () => {
  const config = read('.github', 'actionlint.yaml');
  assert.match(config, /ci\.yml:\n {4}ignore:\n {6}- 'unknown permission scope "code-quality"'/);
  assert.match(config, /security-alerts-monitor\.yml:\n {4}ignore:\n {6}- 'unknown permission scope "vulnerability-alerts"'/);
  assert.doesNotMatch(config, /\.\*|\*\*/);
});

test('#497: every inline zizmor suppression states a reason', () => {
  for (const name of workflows) {
    for (const line of workflow(name).split('\n').filter((l) => l.includes('zizmor: ignore'))) {
      assert.match(line, /# zizmor: ignore\[[a-z-]+\] \S.{10,}/, `${name}: ${line}`);
    }
  }
});

test('#497: docs/ci.md documents the three new workflows', () => {
  const doc = read('docs', 'ci.md');
  for (const name of ['scorecard.yml', 'zizmor.yml', 'actionlint.yml']) {
    assert.ok(doc.includes(`[\`${name}\`](../.github/workflows/${name})`), name);
  }
});

test('#612/#984: secrets.yml never checks out PR code and delegates to SHA-pinned secrets-reusable.yml', () => {
  const yml = workflow('secrets.yml');
  assert.equal(stepsUsing(yml, 'actions/checkout').length, 0);
  assert.match(
    yml,
    /uses: littledog-inds\/\.github\/\.github\/workflows\/secrets-reusable\.yml@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m,
  );
});

test('#612: workflow tool installs use npm ci with exact, hashed lockfiles', () => {
  for (const [file, dir] of [
    ['ci.yml', 'static-analysis'],
    ['release.yml', 'static-analysis'],
    ['refresh-registry.yml', 'codex'],
  ]) {
    assert.ok(workflow(file).includes(`.github/tools/${dir}/package-lock.json`), `${file} must copy the ${dir} lockfile`);
    assert.match(workflow(file), /npm ci --ignore-scripts/, `${file} must install with npm ci`);
    const manifest = JSON.parse(read('.github', 'tools', dir, 'package.json'));
    const lock = JSON.parse(read('.github', 'tools', dir, 'package-lock.json'));
    assert.deepEqual(lock.packages[''].devDependencies, manifest.devDependencies);
    for (const [name, version] of Object.entries(manifest.devDependencies)) {
      assert.match(version, /^\d+\.\d+\.\d+$/, `${name} must be an exact version`);
    }
    for (const [key, entry] of Object.entries(lock.packages)) {
      if (key) assert.match(entry.integrity ?? '', /^sha512-/, `${dir}: ${key} has no integrity hash`);
    }
  }
});

test('#1113: pr-ac-checkoff.yml grants checks: read + optional TYPESAFE_API_KEY and all 15 org callers share one SHA pin', () => {
  const yml = workflow('pr-ac-checkoff.yml');
  assert.match(yml, /\n {2}pull_request_target:[^\n]*\n {4}types: \[closed\]\n/);
  assert.match(yml, /\npermissions: \{\}\n/);
  assert.match(
    yml,
    /github\.event\.pull_request\.merged == true &&\n\s+github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
  );
  assert.equal(stepsUsing(yml, 'actions/checkout').length, 0, 'pr-ac-checkoff.yml must never check out PR code');
  assert.doesNotMatch(yml, /^\s*secrets:\s*inherit\b/m);
  for (const perm of ['actions: read', 'checks: read', 'issues: write', 'pull-requests: read']) {
    assert.match(yml, new RegExp(`^ {6}${perm}$`, 'm'));
  }
  assert.doesNotMatch(yml, /^\s*(?:contents|models):/m, 'pr-ac-checkoff.yml must not grant contents or models permissions');
  const pinMatch = yml.match(
    /uses: littledog-inds\/\.github\/\.github\/workflows\/pr-ac-checkoff-reusable\.yml@([0-9a-f]{40}) # (v\d+\.\d+\.\d+)$/m,
  );
  assert.ok(pinMatch, 'pr-ac-checkoff.yml must pin pr-ac-checkoff-reusable.yml to a 40-char SHA with version comment');
  assert.ok(yml.includes(`helper_ref: '${pinMatch[1]}'`), 'helper_ref must match uses SHA');
  assert.match(yml, /^\s+typesafe_api_key:\s*\$\{\{\s*secrets\.TYPESAFE_API_KEY\s*\}\}$/m);

  const orgPins = new Set();
  let callerCount = 0;
  for (const name of workflows) {
    const matches = [
      ...workflow(name).matchAll(
        /uses: littledog-inds\/\.github\/\.github\/workflows\/[\w.-]+@([0-9a-f]{40}) # (v\d+\.\d+\.\d+)$/gm,
      ),
    ];
    if (matches.length === 0) continue;
    callerCount++;
    for (const m of matches) {
      orgPins.add(`${m[1]}@${m[2]}`);
    }
  }
  assert.equal(callerCount, 15, 'expected 15 littledog-inds/.github caller workflows');
  assert.equal(orgPins.size, 1, `expected all 15 org callers to share one SHA@tag pin, saw: ${[...orgPins].join(', ')}`);
});
