import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { snapshotFiles } from '../../scripts/sync-data-snapshots.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import { buildReleaseNotes, selectPublishedPredecessor } from '../../scripts/extract-release-notes.mjs';
import {
  REQUIRED_PACK_FILES, checkChangelogCompareLinks, collectRuntimeModulePaths, resolveReleasePredecessor, runReleaseChecks,
} from '../../scripts/check-release.mjs';

const version = '2.17.1';
const repoSlug = 'example/project';
const compare = 'https://github.com/example/project/compare/';
const header = '## [2.17.1] - 2026-12-19\r\n\r\nAll changes.\r\n\r\n[Unreleased]: ' + compare + 'v2.17.1...HEAD\r\n';
const link = tag => header + '[2.17.1]: <' + compare + tag + '...v2.17.1> "changes"\r\n';
const release = (tag_name, fields = {}) => ({
  tag_name, draft: false, prerelease: false, published_at: '2026-12-17T19:06:13Z', ...fields,
});
const stable = release('v2.16.2');

test('#1327: only published stable releases qualify for explicit links and fallback', () => {
  const tag = 'v2.17.0';
  const ancestors = new Set([tag, stable.tag_name]);
  for (const fields of [
    { draft: true }, { draft: null }, { prerelease: true }, { prerelease: undefined },
    { published_at: null }, { published_at: 'invalid' }, { published_at: '0' },
    { name: 'v2.17.0 (Superseded by v2.17.1 — no binaries published)' },
  ]) {
    const releases = [release(tag, { published_at: '2026-12-18T00:00:00Z', ...fields }), stable];
    assert.throws(() => selectPublishedPredecessor(releases, version, tag, ancestors),
      /CHANGELOG\.md: v2\.17\.0 has no published stable GitHub Release\. Compare v2\.16\.2\.\.\.v2\.17\.1/);
    assert.equal(selectPublishedPredecessor(releases, version, null, ancestors), 'v2.16.2');
  }
  for (const badTag of ['v2.17.0-rc.1', 'v2.17.0\nother=value', 'v2.17.0;exit']) {
    assert.throws(() => selectPublishedPredecessor([release(badTag)], version, null, new Set([badTag])),
      /No published stable GitHub Release ancestor/);
  }
  assert.throws(() => selectPublishedPredecessor([stable], version, tag), /no published/);
  assert.throws(() => selectPublishedPredecessor([release('v2.17.1')], version, null, new Set(['v2.17.1'])),
    /No published stable GitHub Release ancestor/);
});

test('#1327: online checks never use partial, malformed or failed responses or print diagnostics', () => {
  for (const result of [
    { status: 1, stdout: JSON.stringify([stable]), stderr: 'private diagnostic' },
    { status: null, error: new Error('private diagnostic') },
    { status: 0, signal: 'SIGTERM', stdout: JSON.stringify([stable]) },
    { status: 0, stdout: '' }, { status: 0, stdout: '{}' },
    { status: 0, stdout: JSON.stringify([stable]) + '\nprivate diagnostic' },
  ]) {
    assert.throws(() => resolveReleasePredecessor({
      repoSlug, version, changelogText: link(stable.tag_name), runGh: () => result,
    }), err => err.message.startsWith('Cannot check published GitHub Releases') && !err.message.includes('private'));
  }
});

test('#1327: paginated releases intersect real Git history on a rerun, excluding HEAD aliases and unrelated tags', t => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm release ü-'));
  t.after(() => rmTemp(repoRoot));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'tag.gpgSign=false', ...args,
  ], { cwd: repoRoot, env, shell: false, windowsHide: true, encoding: 'utf8', input: '' }).trim();
  git('init', '--quiet');
  const tree = git('mktree');
  assert.throws(() => resolveReleasePredecessor({
    repoRoot, env, version, repoSlug, changelogText: header,
    runGh: () => ({ status: 0, stdout: JSON.stringify([stable]) }),
  }), /Cannot check release ancestry/);
  const first = git('commit-tree', tree, '-m', 'first');
  const prior = git('commit-tree', tree, '-p', first, '-m', 'stable');
  const halted = git('commit-tree', tree, '-p', prior, '-m', 'halted');
  const target = git('commit-tree', tree, '-p', halted, '-m', 'target');
  git('update-ref', 'HEAD', target);
  git('tag', 'v2.15.0', first);
  git('tag', '-a', 'v2.16.2', prior, '-m', 'stable');
  git('tag', 'v2.17.0', halted);
  git('tag', 'v2.17.1', target);
  git('tag', '-a', 'v2.17.2', target, '-m', 'alias');
  git('tag', 'v2.18.0', git('commit-tree', tree, '-p', target, '-m', 'future'));

  const newer = ['v2.17.1', 'v2.17.2', 'v2.18.0'].map(tag => release(tag, { published_at: '2026-12-20T00:00:00Z' }));
  const older = release('v2.15.0', { published_at: '2026-12-14T00:00:00Z' });
  const runGh = args => {
    assert.deepEqual(args.slice(0, 4), ['api', '--hostname', 'github.com', '--paginate']);
    assert.equal(args.at(-1), 'repos/example/project/releases?per_page=100');
    return { status: 0, stdout: JSON.stringify([...newer, older]) + '\r\n' + JSON.stringify([stable]) + '\r\n' };
  };
  const resolve = changelogText => resolveReleasePredecessor({
    repoRoot, env, version, repoSlug, changelogText, runGh, requireAncestor: true,
  });
  const prevTag = resolve(header);
  assert.equal(prevTag, 'v2.16.2');
  const notes = buildReleaseNotes({
    version, repo: repoSlug, prevTag, changelogMarkdown: header,
    generatedPrList: '* Fix (#1)\r\n\r\n**Full Changelog**: ' + compare + 'v2.17.0...v2.17.1',
  });
  assert.ok(notes.includes('<summary>Full PR list (v2.16.2...v2.17.1)</summary>'));
  assert.ok(notes.includes('**Full Changelog**: ' + compare + 'v2.16.2...v2.17.1'));
  assert.ok(!notes.includes('v2.17.0'));
  assert.equal(resolve(link('v2.15.0')), 'v2.15.0');
  assert.throws(() => resolve(link('v2.17.0')), /Compare v2\.16\.2\.\.\.v2\.17\.1/);
  assert.throws(() => resolve(link('v2.18.0')), /not an ancestor/);
  assert.throws(() => resolve(link('v2.17.2')), /not an ancestor/);
  for (const suffix of ['', '\r\n' + compare + 'v2.17.0...v2.17.1', ' ' + compare + 'v2.17.0...v2.17.1 bad title']) {
    const changelogText = header + '  [2.17.1]:' + suffix;
    assert.throws(() => resolve(changelogText), /invalid.*compare link/);
    assert.throws(() => resolveReleasePredecessor({
      repoRoot, env, version, repoSlug, changelogText, runGh,
    }), /invalid.*compare link/);
  }
  assert.throws(() => resolve(link('invalid')), /invalid.*compare link/);
  assert.throws(() => resolve(link('v2.16.2') + link('v2.17.0')), /duplicate.*compare link/);
  assert.equal(checkChangelogCompareLinks(header, version, repoSlug).ok, false);
  assert.equal(checkChangelogCompareLinks(header, version, repoSlug, true).ok, true);
  assert.equal(checkChangelogCompareLinks(link('invalid'), version, repoSlug, true).ok, false);
});

test('#1327: either online flag rejects an absent predecessor, even with security acknowledgements', t => {
  const targetVersion = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  const changelog = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..', 'CHANGELOG.md');
  const read = fs.readFileSync;
  const fixture = `## [${targetVersion}] - 2026-12-19

Release notes.

[Unreleased]: https://github.com/littledog-inds/harness-mgr/compare/v${targetVersion}...HEAD
[${targetVersion}]: https://github.com/littledog-inds/harness-mgr/compare/v1.0.0...v${targetVersion}
`;
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === changelog ? fixture : read(file, ...args));
  const packFiles = [...new Set([...REQUIRED_PACK_FILES, ...snapshotFiles, ...collectRuntimeModulePaths()])];
  for (const flags of [{}, { checkAlerts: true }, { checkAdvisories: true }, { checkAlerts: true, checkAdvisories: true }]) {
    let calls = 0;
    const result = runReleaseChecks({
      ...flags, packFiles, checkScreenshots: false, checkConfigParity: false, checkTrustIndex: false,
      checkNarrativeDocs: false, checkDoctorRuleFreshness: false,
      allowAlertsForVersion: targetVersion, allowAdvisoriesForVersion: targetVersion,
      runGh: args => {
        if (args.at(-1).includes('/releases?')) {
          calls++;
          return { status: 0, stdout: '[]' };
        }
        if (args.includes('.[].state')) return { status: 0, stdout: '' };
        return { status: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n[]' };
      },
    });
    if (!flags.checkAlerts && !flags.checkAdvisories) {
      assert.equal(calls, 0);
      assert.equal(result.ok, true, result.errors.join('\n'));
      continue;
    }
    assert.equal(calls, 1);
    assert.ok(result.summary.includes('published-predecessor: FAIL'));
    assert.equal(result.ok, false);
    assert.equal(result.errors.length, 1, result.errors.join('\n'));
    assert.match(result.errors[0], /has no published stable GitHub Release/);
  }
});
