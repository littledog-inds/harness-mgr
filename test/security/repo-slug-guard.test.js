/**
 * Regression guard for old repository slugs (#597).
 * The canonical repository is littledog-inds/harness-mgr (#427).
 *
 * The bare legacy on-disk name `harness-manager` (state dirs, marker owners,
 * package names) and the `@ariel-ookla-ride` user handle are legitimate and
 * must not match. The old WinGet publisher prefix must not return (#607).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SELF = 'test/security/repo-slug-guard.test.js';

// Patterns and samples are assembled from parts so this file never matches itself.
const OLD_OWNER = ['ookla', 'ariel', 'ride'].join('-');
const LEGACY_NAME = ['harness', 'manager'].join('-');
const OLD_WINGET_PUBLISHER = ['Ookla', 'Ariel', 'Ride'].join('');

const PATTERNS = [
  // old WinGet PackageIdentifier and manifest path
  new RegExp(`${OLD_WINGET_PUBLISHER}[./\\\\]HarnessManager`, 'i'),
  // owner/repo slug, including the regex-source forms `owner\/repo` and `(a|owner)\/repo`
  new RegExp(`${OLD_OWNER}(?:\\|[\\w-]+)*\\)?\\\\?/(?:harness-|tap|homebrew-tap)`, 'i'),
  // owner-only URL, e.g. a publisher URL
  new RegExp(`github\\.com/${OLD_OWNER}(?![\\w-])`, 'i'),
  // any owner's legacy repository URL
  new RegExp(
    `(?:github\\.com[/:]|api\\.github\\.com/repos/|raw\\.githubusercontent\\.com/|github:)[\\w.-]+/${LEGACY_NAME}(?![\\w-])`,
    'i'
  )
];

// Exact paths allowed to name the old repository: the reason, and for shipped
// code the exact number of matching lines, so a new old URL there still fails.
const ALLOWLIST = new Map([
  ['src/registry.js', { lines: 2, reason: 'migrates cached catalog URLs that point at the old repository' }],
  ['src/self-update/detect.js', { lines: 4, reason: 'recognizes installs that came from the old repository' }],
  ['scripts/install.sh', { lines: 2, reason: 'upgrades checkouts whose remote is the old repository' }],
  ['scripts/install.ps1', { lines: 1, reason: 'upgrades checkouts whose remote is the old repository' }],
  ['test/unit/rename-migration.test.js', { reason: 'tests migration from the old repository' }],
  ['test/unit/api-json-contracts.test.js', { reason: 'tests legacy catalog URL migration' }],
  ['test/ecosystem/mcp-server.test.js', { reason: 'tests legacy catalog URL migration' }],
  ['CHANGELOG.md', { reason: 'historical release entries describe the past migration' }]
]);

function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    shell: false
  })
    .split('\0')
    .filter(Boolean);
}

const matches = (line) => PATTERNS.some((pattern) => pattern.test(line));

function offendingLines(file) {
  let text;
  try {
    text = readFileSync(path.join(REPO_ROOT, file), 'utf8');
  } catch (err) {
    // Tracked but deleted in the working tree: nothing to scan.
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return text
    .split('\n')
    .flatMap((line, i) => (matches(line) ? [`${file}:${i + 1}`] : []));
}

test('no tracked file references an old repository slug', () => {
  const files = trackedFiles().filter((file) => !ALLOWLIST.has(file));
  assert.ok(files.includes('README.md') && files.includes('package.json'));

  const offenders = files.flatMap(offendingLines);
  assert.equal(
    offenders.length,
    0,
    `Old repository references (use littledog-inds/harness-mgr):\n${offenders.join('\n')}`
  );
});

test('slug patterns catch old references and ignore legitimate names', () => {
  const bad = [
    `${OLD_OWNER}/harness-mgr`,
    `${OLD_OWNER.toUpperCase()}/Harness-Mgr`,
    `brew install ${OLD_OWNER}/tap/harness-mgr`,
    `TAP_REPO: ${OLD_OWNER}/homebrew-tap`,
    `git@github.com:${OLD_OWNER}/harness-mgr.git`,
    `/(?:littledog-inds|${OLD_OWNER})\\/harness-(?:mgr|manager)/`,
    `(${OLD_OWNER}|littledog-inds)\\/harness-mgr`,
    `PublisherUrl: https://github.com/${OLD_OWNER}`,
    `https://github.com/littledog-inds/${LEGACY_NAME}`,
    `ssh://git@github.com/someone/${LEGACY_NAME}.git`,
    `https://raw.githubusercontent.com/someone/${LEGACY_NAME}/main/catalog/registry.json`,
    `https://codeload.github.com/someone/${LEGACY_NAME}/tar.gz/v1`,
    `https://api.github.com/repos/someone/${LEGACY_NAME}/releases`,
    `github:someone/${LEGACY_NAME}#v1.0.0`,
    `PackageIdentifier: ${OLD_WINGET_PUBLISHER}.HarnessManager`,
    `manifests/o/${OLD_WINGET_PUBLISHER}/HarnessManager/1.0.0/`
  ];
  const good = [
    `* @${OLD_OWNER}`,
    `const ISSUE_ASSIGNEES = ['${OLD_OWNER}'];`,
    'https://github.com/littledog-inds/harness-mgr',
    'brew install littledog-inds/tap/harness-mgr',
    `~/.config/${LEGACY_NAME}/state.json`,
    `"name": "${LEGACY_NAME}"`,
    'PackageIdentifier: LittleDogInds.HarnessManager'
  ];

  for (const sample of bad) assert.ok(matches(sample), `should be flagged: ${sample}`);
  for (const sample of good) assert.ok(!matches(sample), `should pass: ${sample}`);
  assert.deepEqual(offendingLines(SELF), []);
});

test('every slug allowlist entry is tracked and still needed', () => {
  const tracked = new Set(trackedFiles());
  for (const [file, { lines, reason }] of ALLOWLIST) {
    assert.ok(tracked.has(file), `allowlisted file is not tracked: ${file}`);
    // CHANGELOG.md stays exempt even if its history stops matching.
    if (file === 'CHANGELOG.md') continue;
    const found = offendingLines(file);
    assert.ok(found.length > 0, `stale allowlist entry: ${file} (${reason})`);
    if (lines !== undefined) {
      assert.equal(found.length, lines, `${file} (${reason}) old references changed:\n${found.join('\n')}`);
    }
  }
});
