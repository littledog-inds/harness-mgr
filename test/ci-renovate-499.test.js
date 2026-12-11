import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
    'actions/dependency-review-action',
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
