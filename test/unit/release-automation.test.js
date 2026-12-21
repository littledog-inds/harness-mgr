import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  extractChangelogSection,
  extractPrevTagFromChangelog,
  buildReleaseNotes,
  parseRepoSlugFromPackage,
  parseCliArgs as parseExtractCliArgs,
} from '../../scripts/extract-release-notes.mjs';

import {
  isValidSemver,
  isValidIsoDate,
  parseTopChangelogRelease,
  extractTopLevelYamlScalar,
  checkVersionSync,
  checkChangelogCompareLinks,
  extractMarkdownLinkTargets,
  checkReadmeRelativeLinks,
  inspectRuntimeModules,
  collectRuntimeModulePaths,
  checkNpmPackAllowlist,
  resolveNpmCommand,
  runNpmPackDryRun,
  checkSecurityAdvisories,
  checkSecurityAlerts,
  runReleaseChecks,
  parseCliArgs as parseCheckCliArgs,
} from '../../scripts/check-release.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeTempDir(prefix = 'hm-release-auto-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const SAMPLE_CHANGELOG = `# Changelog

## [Unreleased]

## [2.7.0] - 2026-12-08

Short summary for 2.7.0.

### Highlights
- Fast local backups (#199).
- In-place self-update (#212).

### Fixed
- Handled TERM=dumb cleanly (#150).

## [2.6.1] - 2026-12-07

### Fixed
- Older release entry (#200).

[Unreleased]: https://github.com/littledog-inds/harness-mgr/compare/v2.7.0...HEAD
[2.7.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.6.1...v2.7.0
[2.6.1]: https://github.com/littledog-inds/harness-mgr/compare/v2.6.0...v2.6.1
`;

test('#250: extractChangelogSection extracts exact version, handles LF/CRLF, and stops before next heading or link defs', () => {
  const section = extractChangelogSection(SAMPLE_CHANGELOG, '2.7.0');
  assert.ok(section.includes('Short summary for 2.7.0.'));
  assert.ok(section.includes('### Highlights'));
  assert.ok(section.includes('Handled TERM=dumb cleanly (#150).'));
  assert.ok(!section.includes('Older release entry'));
  assert.ok(!section.includes('[Unreleased]:'));

  // Stops before bottom reference links on the last release entry
  const lastSection = extractChangelogSection(SAMPLE_CHANGELOG, '2.6.1');
  assert.ok(lastSection.includes('Older release entry (#200).'));
  assert.ok(!lastSection.includes('[Unreleased]:'));
  assert.ok(!lastSection.includes('[2.6.1]:'));

  // Handles CRLF line endings identically
  const crlf = SAMPLE_CHANGELOG.replace(/\n/g, '\r\n');
  assert.equal(extractChangelogSection(crlf, '2.7.0'), section);

  // Ignores headings and link definitions inside fenced code examples
  const fencedChangelog = [
    '# Changelog',
    '',
    '## [2.8.0] - 2026-12-09',
    '',
    'Example heading inside code block:',
    '```markdown',
    '## [Example] - 2026-01-01',
    '[Example]: https://example.com/compare/v1.0.0...v2.0.0',
    '```',
    '',
    '### Fixed',
    '- Post-fence fix must remain included (#300).',
    '',
    '## [2.7.0] - 2026-12-08',
    '- Previous release.',
  ].join('\n');
  const fencedSection = extractChangelogSection(fencedChangelog, '2.8.0');
  assert.ok(fencedSection.includes('Post-fence fix must remain included (#300).'));
  assert.ok(!fencedSection.includes('Previous release.'));
  assert.ok(parseTopChangelogRelease(fencedChangelog).body.includes('Post-fence fix must remain included (#300).'));

  // Preserves entries after an arbitrary inline reference link definition such as `[docs]: https://...`
  const refMidSection = [
    '# Changelog',
    '',
    '## [2.8.0] - 2026-12-09',
    '',
    '### Added',
    '- Read the [docs].',
    '',
    '[docs]: https://example.org/docs',
    '',
    '### Fixed',
    '- Post-reference fix must remain included (#301).',
    '',
    '[Unreleased]: https://github.com/littledog-inds/harness-mgr/compare/v2.8.0...HEAD',
    '[2.8.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.7.0...v2.8.0',
  ].join('\n');
  const refSection = extractChangelogSection(refMidSection, '2.8.0');
  assert.ok(refSection.includes('Post-reference fix must remain included (#301).'));
  assert.ok(!refSection.includes('[Unreleased]:'));
  assert.ok(parseTopChangelogRelease(refMidSection).body.includes('Post-reference fix must remain included (#301).'));
});

test('#250: extractChangelogSection throws clearly on missing, empty, or invalid version', () => {
  assert.throws(() => extractChangelogSection(SAMPLE_CHANGELOG, '9.9.9'), /not found/i);
  assert.throws(() => extractChangelogSection(SAMPLE_CHANGELOG, 'not-a-semver'), /Invalid version/i);

  const emptySectionMd = `# Changelog\n\n## [2.8.0] - 2026-12-09\n\n## [2.7.0] - 2026-12-08\n\n- Something\n`;
  assert.throws(() => extractChangelogSection(emptySectionMd, '2.8.0'), /empty/i);
});

test('#250: buildReleaseNotes formats curated notes, upgrade block, provenance commands, optional PR list, and Full Changelog', () => {
  const notes = buildReleaseNotes({
    changelogMarkdown: SAMPLE_CHANGELOG,
    version: '2.7.0',
    tag: 'v2.7.0',
    repo: 'littledog-inds/harness-mgr',
    tarballName: 'harness-mgr-2.7.0.tgz',
    prevTag: 'v2.6.1',
    generatedPrList: '## What\'s Changed\n* feat: backups by @dev in #199 </details>\n\n**Full Changelog**: https://github.com/littledog-inds/harness-mgr/compare/v2.6.1...v2.7.0\n',
  });

  assert.ok(notes.includes('Short summary for 2.7.0.'));
  assert.ok(notes.includes('\n---\n'));
  assert.ok(notes.includes('### Install or Upgrade'));
  assert.ok(notes.includes('\n```bash\nhm update\n```'));
  assert.ok(notes.includes('v2.7.0') && notes.includes('v2.11.x'));
  assert.ok(notes.includes('https://github.com/littledog-inds/harness-mgr#quick-install'));
  assert.ok(notes.includes('<summary>Verify release provenance & checksums</summary>'));
  assert.ok(notes.includes('gh attestation verify "harness-mgr-2.7.0.tgz" --repo "littledog-inds/harness-mgr"'));
  assert.ok(notes.includes('sha256sum -c SHA256SUMS.txt'));
  assert.ok(notes.includes('<summary>Full PR list (v2.6.1...v2.7.0)</summary>'));
  assert.ok(notes.includes('&lt;/details&gt;'), 'PR title closing </details> must be escaped');
  assert.ok(notes.includes('**Full Changelog**: https://github.com/littledog-inds/harness-mgr/compare/v2.6.1...v2.7.0'));
  // Ensure Full Changelog was not duplicated from generatedPrList
  assert.equal(notes.match(/\*\*Full Changelog\*\*:/g)?.length, 1);

  // Without prevTag or generatedPrList
  const minimal = buildReleaseNotes({
    changelogMarkdown: SAMPLE_CHANGELOG,
    version: '2.7.0',
  });
  assert.ok(!minimal.includes('Full PR list'));
  assert.ok(!minimal.includes('**Full Changelog**:'));
  assert.ok(minimal.includes('gh attestation verify "harness-mgr-2.7.0.tgz" --repo "littledog-inds/harness-mgr"'));

  // Rejects unsafe repo, tarball name, or mismatched tag/version
  assert.throws(
    () => buildReleaseNotes({ changelogMarkdown: SAMPLE_CHANGELOG, version: '2.7.0', repo: '../bad' }),
    /Invalid repo slug/i
  );
  assert.throws(
    () => buildReleaseNotes({ changelogMarkdown: SAMPLE_CHANGELOG, version: '2.7.0', tarballName: 'evil"; rm -rf /.tgz' }),
    /Invalid tarball name/i
  );
  assert.throws(
    () => buildReleaseNotes({ changelogMarkdown: SAMPLE_CHANGELOG, version: '2.7.0', tag: 'v2.6.1' }),
    /does not match version/i
  );

  // Stable notes include legacy < v2.7.0 archive/npm upgrade guidance alongside hm update
  assert.ok(notes.includes('< v2.7.0'));

  // Prerelease notes pin the exact GitHub tag archive instead of suggesting bare `hm update` or unpublished npm registry versions
  const preChangelog = `# Changelog\n\n## [2.8.0-rc.1] - 2026-12-09\n\n### Highlights\n- Release candidate.\n\n[2.8.0-rc.1]: https://github.com/littledog-inds/harness-mgr/compare/v2.7.0...v2.8.0-rc.1\n`;
  const preNotes = buildReleaseNotes({
    changelogMarkdown: preChangelog,
    version: '2.8.0-rc.1',
    tag: 'v2.8.0-rc.1',
    repo: 'littledog-inds/harness-mgr',
    prevTag: 'v2.7.0',
  });
  assert.ok(preNotes.includes('### Install or Upgrade (Prerelease)'));
  assert.ok(preNotes.includes('Prereleases are not served by `hm update`'));
  assert.ok(preNotes.includes('--version v2.8.0-rc.1'));
  assert.ok(preNotes.includes('https://github.com/littledog-inds/harness-mgr/archive/refs/tags/v2.8.0-rc.1.tar.gz'));
  assert.ok(!preNotes.includes('npm install -g harness-mgr@2.8.0-rc.1'));
  assert.ok(preNotes.includes('-Version v2.8.0-rc.1'));
  assert.equal(extractPrevTagFromChangelog(preChangelog, '2.8.0-rc.1', 'littledog-inds/harness-mgr'), 'v2.7.0');
  // Case-insensitive reference label matching (CommonMark) with case-sensitive tag verification
  const upperLabelCl = preChangelog.replace('[2.8.0-rc.1]:', '[2.8.0-RC.1]:');
  assert.equal(extractPrevTagFromChangelog(upperLabelCl, '2.8.0-rc.1', 'littledog-inds/harness-mgr'), 'v2.7.0');
  assert.equal(extractPrevTagFromChangelog(SAMPLE_CHANGELOG, '2.7.0', 'littledog-inds/harness-mgr'), 'v2.6.1');
  assert.equal(extractPrevTagFromChangelog(SAMPLE_CHANGELOG, '2.7.0', 'other/repo'), null);
});

test('#250: extract-release-notes CLI writes --out file and fails cleanly on bad args/missing version', () => {
  const tmpDir = makeTempDir('hm-extract-cli-');
  try {
    const outFile = path.join(tmpDir, 'RELEASE_NOTES.md');
    const prFile = path.join(tmpDir, 'pr-list.md');
    fs.writeFileSync(prFile, '* chore: release pipeline (#250)\n', 'utf8');

    const res = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts', 'extract-release-notes.mjs'),
        '--version',
        '2.7.0',
        '--tag',
        'v2.7.0',
        '--prev-tag',
        'v2.6.1',
        '--pr-notes-file',
        prFile,
        '--out',
        outFile,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const written = fs.readFileSync(outFile, 'utf8');
    assert.ok(written.includes('### Highlights'));
    assert.ok(written.includes('Full PR list (v2.6.1...v2.7.0)'));
    assert.ok(written.includes('chore: release pipeline (#250)'));

    const missing = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'extract-release-notes.mjs'), '--version', '9.9.9'],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /not found/i);

    assert.equal(parseExtractCliArgs(['--unknown']).error !== null, true);
    assert.equal(parseRepoSlugFromPackage({ repository: { url: 'git+https://github.com/foo/bar.git' } }), 'foo/bar');
    assert.equal(parseRepoSlugFromPackage({ repository: { url: 'https://evil.example.com/foo/bar.git' } }), 'littledog-inds/harness-mgr');
  } finally {
    rmTemp(tmpDir);
  }
});

test('#250: checkVersionSync validates semver, calendar ISO date, non-empty body, and all 3 WinGet manifests', () => {
  assert.equal(isValidSemver('2.7.0'), true);
  assert.equal(isValidSemver('2.8.0-rc.0'), true);
  assert.equal(isValidSemver('2.8.0-rc.1'), true);
  assert.equal(isValidSemver('2.8.0-01a'), true);
  assert.equal(isValidSemver('2.8.0-rc.01'), false);
  assert.equal(isValidSemver('2.8.0-01'), false);
  assert.equal(isValidSemver('02.7.0'), false);
  assert.equal(isValidSemver('v2.7.0'), false);

  assert.equal(isValidIsoDate('2026-12-08'), true);
  assert.equal(isValidIsoDate('2024-02-29'), true);
  assert.equal(isValidIsoDate('2026-02-29'), false);
  assert.equal(isValidIsoDate('2026-02-30'), false);
  assert.equal(isValidIsoDate('2026-13-01'), false);

  const okManifests = [
    { file: 'a.yaml', content: 'PackageVersion: 2.7.0\n' },
    { file: 'b.yaml', content: 'PackageVersion: 2.7.0\n' },
    { file: 'c.yaml', content: 'PackageVersion: 2.7.0\n' },
  ];
  assert.equal(
    checkVersionSync({ pkgVersion: '2.7.0', changelogText: SAMPLE_CHANGELOG, wingetManifests: okManifests }).ok,
    true
  );

  // CHANGELOG version mismatch
  const badClVer = checkVersionSync({
    pkgVersion: '2.8.0',
    changelogText: SAMPLE_CHANGELOG,
    wingetManifests: okManifests.map((m) => ({ ...m, content: 'PackageVersion: 2.8.0\n' })),
  });
  assert.equal(badClVer.ok, false);
  assert.ok(badClVer.errors.some((e) => e.includes('CHANGELOG.md: top release heading')));

  // Invalid calendar date in CHANGELOG
  const badDateMd = SAMPLE_CHANGELOG.replace('## [2.7.0] - 2026-12-08', '## [2.7.0] - 2026-02-30');
  const badDateRes = checkVersionSync({
    pkgVersion: '2.7.0',
    changelogText: badDateMd,
    wingetManifests: okManifests,
  });
  assert.equal(badDateRes.ok, false);
  assert.ok(badDateRes.errors.some((e) => e.includes('invalid calendar ISO date')));

  // WinGet manifest mismatch
  const badWinget = checkVersionSync({
    pkgVersion: '2.7.0',
    changelogText: SAMPLE_CHANGELOG,
    wingetManifests: [
      okManifests[0],
      okManifests[1],
      { file: 'installer.yaml', content: 'PackageVersion: 2.6.1\n' },
    ],
  });
  assert.equal(badWinget.ok, false);
  assert.ok(badWinget.errors.some((e) => e.includes('installer.yaml') && e.includes('2.6.1')));

  const parsedTop = parseTopChangelogRelease(SAMPLE_CHANGELOG);
  assert.equal(parsedTop.version, '2.7.0');
  assert.equal(parsedTop.date, '2026-12-08');

  // Quoted, commented, missing-separator, and indented multiline WinGet YAML PackageVersion handling
  assert.equal(extractTopLevelYamlScalar("PackageVersion: '2.7.0'\n", 'PackageVersion').value, '2.7.0');
  assert.equal(extractTopLevelYamlScalar('PackageVersion: "2.7.0"\n', 'PackageVersion').value, '2.7.0');
  assert.equal(extractTopLevelYamlScalar('PackageVersion: 2.7.0 # release\n', 'PackageVersion').value, '2.7.0');
  assert.equal(extractTopLevelYamlScalar('PackageVersion: "2.7.0"invalid\n', 'PackageVersion').value, null);
  assert.equal(extractTopLevelYamlScalar('PackageVersion: "2.7.0 "\n', 'PackageVersion').value, '2.7.0 ');
  assert.equal(extractTopLevelYamlScalar('PackageVersion:2.7.0\n', 'PackageVersion').found, false);
  const maskedIndented = 'Description: |-\n  PackageVersion: 2.7.0\nPackageVersion: 2.6.1\n';
  assert.equal(extractTopLevelYamlScalar(maskedIndented, 'PackageVersion').value, '2.6.1');
  const badIndentedOnly = checkVersionSync({
    pkgVersion: '2.7.0',
    changelogText: SAMPLE_CHANGELOG,
    wingetManifests: [okManifests[0], okManifests[1], { file: 'installer.yaml', content: maskedIndented }],
  });
  assert.equal(badIndentedOnly.ok, false);
});

test('#250: checkChangelogCompareLinks validates [Unreleased] and [<version>] GitHub compare URLs', () => {
  const ok = checkChangelogCompareLinks(SAMPLE_CHANGELOG, '2.7.0', 'littledog-inds/harness-mgr');
  assert.equal(ok.ok, true, ok.errors.join('; '));

  // Missing [Unreleased]
  const noUnreleased = SAMPLE_CHANGELOG.replace(/^\[Unreleased\]:.*$/m, '');
  const r1 = checkChangelogCompareLinks(noUnreleased, '2.7.0', 'littledog-inds/harness-mgr');
  assert.equal(r1.ok, false);
  assert.ok(r1.errors.some((e) => e.includes('[Unreleased]')));

  // Wrong version in [Unreleased]
  const staleUnreleased = SAMPLE_CHANGELOG.replace('compare/v2.7.0...HEAD', 'compare/v2.6.1...HEAD');
  const r2 = checkChangelogCompareLinks(staleUnreleased, '2.7.0', 'littledog-inds/harness-mgr');
  assert.equal(r2.ok, false);

  // Missing [2.7.0] link
  const noVersionLink = SAMPLE_CHANGELOG.replace(/^\[2\.7\.0\]:.*$/m, '');
  const r3 = checkChangelogCompareLinks(noVersionLink, '2.7.0', 'littledog-inds/harness-mgr');
  assert.equal(r3.ok, false);
  assert.ok(r3.errors.some((e) => e.includes('[2.7.0]')));

  // Non-GitHub host or non-default port rejected (full origin check)
  const spoofedHost = SAMPLE_CHANGELOG.replace(
    'https://github.com/littledog-inds/harness-mgr/compare/v2.7.0...HEAD',
    'https://evil.example/littledog-inds/harness-mgr/compare/v2.7.0...HEAD'
  );
  assert.equal(checkChangelogCompareLinks(spoofedHost, '2.7.0', 'littledog-inds/harness-mgr').ok, false);

  const nonDefaultPort = SAMPLE_CHANGELOG.replaceAll('https://github.com/', 'https://github.com:8443/');
  assert.equal(checkChangelogCompareLinks(nonDefaultPort, '2.7.0', 'littledog-inds/harness-mgr').ok, false);
  assert.equal(extractPrevTagFromChangelog(nonDefaultPort, '2.7.0', 'littledog-inds/harness-mgr'), null);

  // Duplicate [2.7.0] or [Unreleased] definitions rejected (even if second one is valid)
  const dupVersion = `${SAMPLE_CHANGELOG}\n[2.7.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.6.1...v2.7.0\n`;
  const dupVerRes = checkChangelogCompareLinks(dupVersion, '2.7.0', 'littledog-inds/harness-mgr');
  assert.equal(dupVerRes.ok, false);
  assert.ok(dupVerRes.errors.some((e) => e.includes('duplicate [2.7.0]')));

  const dupUnreleased = `${SAMPLE_CHANGELOG}\n[Unreleased]: https://github.com/littledog-inds/harness-mgr/compare/v2.7.0...HEAD\n`;
  const dupUnrelRes = checkChangelogCompareLinks(dupUnreleased, '2.7.0', 'littledog-inds/harness-mgr');
  assert.equal(dupUnrelRes.ok, false);
  assert.ok(dupUnrelRes.errors.some((e) => e.includes('duplicate [Unreleased]')));

  // 4-space indented definitions are rendered as code blocks by CommonMark/GitHub and MUST be rejected
  const indentedDefs = SAMPLE_CHANGELOG
    .replace(/^\[Unreleased\]:/m, '    [Unreleased]:')
    .replace(/^\[2\.7\.0\]:/m, '    [2.7.0]:');
  const indentRes = checkChangelogCompareLinks(indentedDefs, '2.7.0', 'littledog-inds/harness-mgr');
  assert.equal(indentRes.ok, false);
  assert.equal(extractPrevTagFromChangelog(indentedDefs, '2.7.0', 'littledog-inds/harness-mgr'), null);

  // Reference definition with optional Markdown title (`"Previous release"`) is parsed & caught when stale or duplicate
  const titledStaleFirst = SAMPLE_CHANGELOG.replace(
    '[2.7.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.6.1...v2.7.0',
    '[2.7.0]: https://example.org/old "Previous release"\n[2.7.0]: https://github.com/littledog-inds/harness-mgr/compare/v2.6.1...v2.7.0'
  );
  const titledRes = checkChangelogCompareLinks(titledStaleFirst, '2.7.0', 'littledog-inds/harness-mgr');
  assert.equal(titledRes.ok, false);
  assert.ok(titledRes.errors.some((e) => e.includes('duplicate [2.7.0]')));

  // Nonexistent predecessor tag typo (`v2.6.11` instead of previous heading `v2.6.1`) fails offline preflight
  const wrongPrev = SAMPLE_CHANGELOG.replace('compare/v2.6.1...v2.7.0', 'compare/v2.6.11...v2.7.0');
  const wrongPrevRes = checkChangelogCompareLinks(wrongPrev, '2.7.0', 'littledog-inds/harness-mgr');
  assert.equal(wrongPrevRes.ok, false);
  assert.ok(wrongPrevRes.errors.some((e) => e.includes('v2.6.11') && e.includes('v2.6.1')));

  // Multiline HTML-commented footer definitions are invisible on GitHub and MUST fail validation & return null
  const commentedFooter = SAMPLE_CHANGELOG.replace(
    '[Unreleased]:',
    '<!--\n[Unreleased]:'
  ) + '-->\n';
  assert.equal(checkChangelogCompareLinks(commentedFooter, '2.7.0', 'littledog-inds/harness-mgr').ok, false);
  assert.equal(extractPrevTagFromChangelog(commentedFooter, '2.7.0', 'littledog-inds/harness-mgr'), null);
});

test('#250: checkReadmeRelativeLinks validates existing files, catches broken links, and ignores code blocks & external URLs', () => {
  const tmpDir = makeTempDir('hm-readme-links-');
  try {
    fs.mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'docs', 'shot.png'), 'png', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'CHANGELOG.md'), '# cl\n', 'utf8');

    const goodMd = [
      '![Shot](./docs/shot.png)',
      'See [`CHANGELOG.md`](./CHANGELOG.md#v270), [escaped](CHANGELOG\\.md), [web](https://example.com), [mail](mailto:a@b.c), and [sec](#local).',
      'Inline code `[ignored](./does-not-exist.md)` should be skipped.',
      '',
      '    [indented-code-ignored](./absent.md)',
      '',
      '- List item',
      '    continuation with real link [cl](./CHANGELOG.md)',
      '```markdown',
      '[also-ignored](./missing-in-fence.md)',
      '```',
    ].join('\n');

    const ok = checkReadmeRelativeLinks(goodMd, tmpDir);
    assert.equal(ok.ok, true, ok.errors.join('; '));
    assert.equal(ok.count, 4);

    const brokenMd = `${goodMd}\nSee [missing](./docs/nope.png).\n`;
    const bad = checkReadmeRelativeLinks(brokenMd, tmpDir);
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => e.includes('./docs/nope.png')));

    const escapeMd = 'See [outside](../outside.txt).\n';
    const esc = checkReadmeRelativeLinks(escapeMd, tmpDir);
    assert.equal(esc.ok, false);
    assert.ok(esc.errors.some((e) => e.includes('escapes repository root')));

    // Continuation-line reference and inline destinations are checked cleanly
    const contBroken = '[ref][doc]\n\n[doc]:\n  ./missing-ref.md\n\n[inline](\n  ./missing-inline.md)\n';
    const contRes = checkReadmeRelativeLinks(contBroken, tmpDir);
    assert.equal(contRes.ok, false);
    assert.ok(contRes.errors.some((e) => e.includes('./missing-ref.md')));
    assert.ok(contRes.errors.some((e) => e.includes('./missing-inline.md')));

    assert.equal(extractMarkdownLinkTargets('```md\n[x](./y)\n```\n[a](./b)').length, 1);
  } finally {
    rmTemp(tmpDir);
  }
});

test('#250: checkNpmPackAllowlist requires core files and blocks leaked dev/secret paths', () => {
  const validFiles = [
    'package.json',
    'bin/hm.js',
    'src/platform.js',
    'catalog/registry.json',
    'skills/hm/SKILL.md',
    'man/hm.1',
    'README.md',
    'LICENSE',
    'CHANGELOG.md',
  ];
  assert.equal(checkNpmPackAllowlist(validFiles).ok, true);

  // Missing required file
  const missingBin = checkNpmPackAllowlist(validFiles.filter((f) => f !== 'bin/hm.js'));
  assert.equal(missingBin.ok, false);
  assert.ok(missingBin.errors.some((e) => e.includes('bin/hm.js')));

  const missingSkill = checkNpmPackAllowlist(validFiles.filter((f) => f !== 'skills/hm/SKILL.md'));
  assert.deepEqual(missingSkill.errors, ['npm pack: missing required file "skills/hm/SKILL.md"']);

  // Missing lazily loaded runtime module under src/ is caught when expectedRuntimeFiles is supplied
  const runtimeMods = collectRuntimeModulePaths(REPO_ROOT);
  assert.ok(runtimeMods.includes('src/cli/backup.js'), 'collectRuntimeModulePaths must include lazily loaded src/cli/backup.js');
  assert.equal(inspectRuntimeModules(REPO_ROOT).symlinks.length, 0);
  const missingLazy = checkNpmPackAllowlist(validFiles, { expectedRuntimeFiles: ['bin/hm.js', 'src/cli/backup.js'] });
  assert.equal(missingLazy.ok, false);
  assert.ok(missingLazy.errors.some((e) => e.includes('src/cli/backup.js')));

  // Non-npm npm_execpath (e.g. Yarn Classic yarn.js) must be ignored in favor of real npm
  const tmpYarn = makeTempDir('hm-yarn-execpath-');
  try {
    const fakeYarn = path.join(tmpYarn, 'yarn.js');
    fs.writeFileSync(fakeYarn, '// yarn\n', 'utf8');
    const resolved = resolveNpmCommand(REPO_ROOT, {
      env: { ...process.env, npm_execpath: fakeYarn },
    });
    assert.equal(resolved.found, true);
    assert.notEqual(path.resolve(resolved.displayPath || ''), path.resolve(fakeYarn));
  } finally {
    rmTemp(tmpYarn);
  }

  // Disallowed prefixes and files
  for (const leaked of [
    'test/unit/hm.test.js',
    'docs/screenshot-installed.png',
    'scripts/check-release.mjs',
    '.github/workflows/release.yml',
    '.git/HEAD',
    'memory-bank/progress.md',
    '.env',
    '.env.local',
    'certs/dev.pem',
    'private.key',
    'src/client.p12',
    'src/client.PFX',
    'AGENTS.md',
    'CLAUDE.md',
    'src/GEMINI.md',
    'src/AGENTS.local.md',
    'src/AGENTS.override.md',
    'src/CLAUDE.local.md',
    'src/SOUL.md',
    'src/.claude/settings.json',
    'src/.agents/skills/private/SKILL.md',
    'skills/private/SKILL.md',
    'skills/hm/notes.md',
    'src/id_ed25519',
    'packaging/winget/README.md',
  ]) {
    const res = checkNpmPackAllowlist([...validFiles, leaked]);
    assert.equal(res.ok, false, `Expected "${leaked}" to be rejected by npm pack allowlist`);
  }
});

test('#250: checkSecurityAdvisories verifies repo-admin scope, projects only state, hides private payloads, distinguishes throttling vs 403, and supports version-scoped ack', () => {
  const ADMIN_REPO_RESPONSE = [
    'HTTP/2.0 200 OK',
    'X-Oauth-Scopes: gist, read:org, repo, workflow',
    '',
    JSON.stringify({ permissions: { admin: true, push: true, pull: true } }),
  ].join('\r\n');

  const LOW_PRIV_REPO_RESPONSE = [
    'HTTP/2.0 200 OK',
    'Content-Type: application/json',
    '',
    JSON.stringify({ permissions: { admin: false, push: false, pull: true } }),
  ].join('\r\n');

  const makeGhMock = ({ repoMeta, list }) => (args) => {
    const isMeta = args.includes('-i');
    if (isMeta) {
      return repoMeta ? repoMeta(args) : { status: 0, stdout: ADMIN_REPO_RESPONSE, stderr: '' };
    }
    return list(args);
  };

  const seenCalls = [];
  const publishedRes = checkSecurityAdvisories({
    repoSlug: 'littledog-inds/harness-mgr',
    version: '2.7.0',
    runGh: makeGhMock({
      repoMeta: (args) => {
        seenCalls.push(args);
        return { status: 0, stdout: ADMIN_REPO_RESPONSE, stderr: '' };
      },
      list: (args) => {
        seenCalls.push(args);
        return { status: 0, stdout: 'published\n', stderr: '' };
      },
    }),
  });
  assert.equal(publishedRes.ok, true);
  assert.equal(publishedRes.checked, 1);
  assert.equal(publishedRes.warning, null);
  assert.equal(seenCalls.length, 2);
  const hostFlagIdx0 = seenCalls[0].indexOf('--hostname');
  assert.ok(hostFlagIdx0 >= 0);
  assert.equal(seenCalls[0][hostFlagIdx0 + 1], 'github.com');
  assert.ok(seenCalls[0].includes('-i') && seenCalls[0].includes('repos/littledog-inds/harness-mgr'));
  const hostFlagIdx1 = seenCalls[1].indexOf('--hostname');
  assert.ok(hostFlagIdx1 >= 0);
  assert.equal(seenCalls[1][hostFlagIdx1 + 1], 'github.com');
  assert.ok(seenCalls[1].includes('--jq') && seenCalls[1].includes('.[].state'));

  const draftRes = checkSecurityAdvisories({
    repoSlug: 'littledog-inds/harness-mgr',
    version: '2.7.0',
    runGh: makeGhMock({
      list: () => ({ status: 0, stdout: 'published\ndraft\n', stderr: '' }),
    }),
  });
  assert.equal(draftRes.ok, false);
  assert.equal(draftRes.draftCount, 1);
  assert.ok(draftRes.errors.some((e) => e.includes('1 draft') && e.includes('/security/advisories')));

  const triageRes = checkSecurityAdvisories({
    repoSlug: 'littledog-inds/harness-mgr',
    version: '2.7.0',
    runGh: makeGhMock({
      list: () => ({ status: 0, stdout: 'triage\n', stderr: '' }),
    }),
  });
  assert.equal(triageRes.ok, false);
  assert.equal(triageRes.triageCount, 1);
  assert.ok(triageRes.errors.some((e) => e.includes('1 triage')));

  // Exact version-scoped acknowledgment allows shipping the fixing or deferred release
  const ackRes = checkSecurityAdvisories({
    repoSlug: 'littledog-inds/harness-mgr',
    version: '2.7.1',
    acknowledgedVersion: '2.7.1',
    runGh: makeGhMock({
      list: () => ({ status: 0, stdout: 'draft\n', stderr: '' }),
    }),
  });
  assert.equal(ackRes.ok, true);
  assert.match(ackRes.warning || '', /acknowledged for v2\.7\.1/);

  // Stale acknowledgment version does NOT bypass the gate
  const staleAckRes = checkSecurityAdvisories({
    repoSlug: 'littledog-inds/harness-mgr',
    version: '2.7.2',
    acknowledgedVersion: '2.7.1',
    runGh: makeGhMock({
      list: () => ({ status: 0, stdout: 'draft\n', stderr: '' }),
    }),
  });
  assert.equal(staleAckRes.ok, false);

  // Low-privilege / fine-grained token without provable advisory scope MUST fail closed without version ack,
  // even when GET /security-advisories returns HTTP 200 with zero drafts
  const unverifiedFailRes = checkSecurityAdvisories({
    repoSlug: 'littledog-inds/harness-mgr',
    version: '2.7.0',
    runGh: makeGhMock({
      repoMeta: () => ({ status: 0, stdout: LOW_PRIV_REPO_RESPONSE, stderr: '' }),
      list: () => ({ status: 0, stdout: 'published\n', stderr: '' }),
    }),
  });
  assert.equal(unverifiedFailRes.ok, false);
  assert.match(unverifiedFailRes.errors.join('\n'), /unverified/i);

  // Low-privilege / fine-grained token with explicit version-scoped ack passes with explicit warning
  const unverifiedAckRes = checkSecurityAdvisories({
    repoSlug: 'littledog-inds/harness-mgr',
    version: '2.7.0',
    acknowledgedVersion: '2.7.0',
    runGh: makeGhMock({
      repoMeta: () => ({ status: 0, stdout: LOW_PRIV_REPO_RESPONSE, stderr: '' }),
      list: () => ({ status: 0, stdout: 'published\n', stderr: '' }),
    }),
  });
  assert.equal(unverifiedAckRes.ok, true);
  assert.match(unverifiedAckRes.warning || '', /acknowledged for v2\.7\.0/);

  // Spawn error (e.g. ENOBUFS) with partial stdout containing private text must NEVER echo stdout
  const secretSummary = 'Zero-day RCE in secret-parser.js';
  const bufErrRes = checkSecurityAdvisories({
    repoSlug: 'littledog-inds/harness-mgr',
    version: '2.7.0',
    runGh: makeGhMock({
      list: () => ({
        status: null,
        stdout: `[{"summary":"${secretSummary}"`,
        stderr: '',
        error: Object.assign(new Error('maxBuffer exceeded'), { code: 'ENOBUFS' }),
      }),
    }),
  });
  assert.equal(bufErrRes.ok, false);
  assert.ok(!bufErrRes.errors.join('\n').includes(secretSummary));
  assert.match(bufErrRes.errors.join('\n'), /ENOBUFS/);

  // Unexpected stdout format must NEVER echo raw stdout
  const badFmtRes = checkSecurityAdvisories({
    repoSlug: 'littledog-inds/harness-mgr',
    version: '2.7.0',
    runGh: makeGhMock({
      list: () => ({
        status: 0,
        stdout: `{"summary":"${secretSummary}"}\n`,
        stderr: '',
      }),
    }),
  });
  assert.equal(badFmtRes.ok, false);
  assert.ok(!badFmtRes.errors.join('\n').includes(secretSummary));

  // Rate-limit HTTP 403 must FAIL (even if acknowledgedVersion is set)
  const rateLimitRes = checkSecurityAdvisories({
    repoSlug: 'littledog-inds/harness-mgr',
    version: '2.7.0',
    acknowledgedVersion: '2.7.0',
    runGh: makeGhMock({
      repoMeta: () => ({ status: 1, stdout: '', stderr: 'gh: API rate limit exceeded for user (HTTP 403)' }),
      list: () => ({ status: 0, stdout: '', stderr: '' }),
    }),
  });
  assert.equal(rateLimitRes.ok, false);
  assert.match(rateLimitRes.errors.join('\n'), /rate limit/i);
});

test('#492: checkSecurityAlerts enforces secret hard-fail, medium+ gating, RELEASE_ACK_ALERTS_VERSION, low-only warnings, pagination, and fail-closed errors', () => {
  const REPO = 'littledog-inds/harness-mgr';
  const http200 = (payload, extraHeaders = []) => ({
    status: 0,
    stdout: ['HTTP/2.0 200 OK', 'Content-Type: application/json', ...extraHeaders, '', JSON.stringify(payload)].join('\r\n'),
    stderr: '',
  });
  const makeAlertsGh = (handlers, seen = []) => (args) => {
    seen.push(args);
    const endpoint = args[args.length - 1];
    if (endpoint.includes('/code-scanning/alerts')) {
      return typeof handlers.codeScanning === 'function' ? handlers.codeScanning(endpoint, args) : http200([]);
    }
    if (endpoint.includes('/dependabot/alerts')) {
      return typeof handlers.dependabot === 'function' ? handlers.dependabot(endpoint, args) : http200([]);
    }
    if (endpoint.includes('/secret-scanning/alerts')) {
      return typeof handlers.secretScanning === 'function' ? handlers.secretScanning(endpoint, args) : http200([]);
    }
    return { status: 1, stdout: '', stderr: `Unexpected endpoint: ${endpoint}` };
  };

  // 1. Zero open alerts across all endpoints -> PASS and verifies pinned github.com + ref=refs/heads/main + generic secret_type query
  const seenCalls = [];
  const cleanRes = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: {},
    runGh: makeAlertsGh({}, seenCalls),
  });
  assert.equal(cleanRes.ok, true, cleanRes.errors.join('\n'));
  assert.equal(cleanRes.warnings.length, 0);
  assert.equal(cleanRes.codeScanning.total, 0);
  assert.equal(cleanRes.dependabot.total, 0);
  assert.equal(cleanRes.secretScanning.total, 0);
  assert.equal(seenCalls.length, 4);
  for (const call of seenCalls) {
    const idx = call.indexOf('--hostname');
    assert.ok(idx >= 0 && call[idx + 1] === 'github.com', 'must pin --hostname github.com');
  }
  assert.ok(seenCalls[0].at(-1).includes('code-scanning/alerts?state=open&ref=refs/heads/main'));
  assert.ok(seenCalls[1].at(-1).includes('dependabot/alerts?state=open'));
  assert.ok(seenCalls[2].at(-1).includes('secret-scanning/alerts?state=open'));
  assert.ok(!seenCalls[2].at(-1).includes('secret_type='));
  assert.ok(seenCalls[3].at(-1).includes('secret-scanning/alerts?state=open'));
  assert.ok(seenCalls[3].at(-1).includes('secret_type='));

  // 2. Open Secret Scanning alert is a HARD FAILURE (cannot be bypassed by RELEASE_ACK_ALERTS_VERSION or acknowledgedVersion, and never leaks secret value)
  const leakedSecret = 'FAKE-SECRET-PAYLOAD-DO-NOT-ECHO';
  const secretFail = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    acknowledgedVersion: '2.12.0',
    env: { RELEASE_ACK_ALERTS_VERSION: '2.12.0' },
    runGh: makeAlertsGh({
      secretScanning: () => http200([{ number: 1, state: 'open', secret: leakedSecret }]),
    }),
  });
  assert.equal(secretFail.ok, false);
  assert.equal(secretFail.secretScanning.total, 1);
  assert.match(secretFail.errors.join('\n'), /1 open Secret Scanning alert/i);
  assert.ok(!secretFail.errors.join('\n').includes(leakedSecret), 'must never echo secret payload');

  // 3. Medium+ Code Scanning and Dependabot ("moderate" / "high" / "critical") fail without matching ack
  const mediumFail = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: {},
    runGh: makeAlertsGh({
      codeScanning: () => http200([{ number: 72, rule: { id: 'js/log-injection', security_severity_level: 'medium' } }]),
      dependabot: () => http200([{ number: 3, security_advisory: { severity: 'moderate' } }]),
    }),
  });
  assert.equal(mediumFail.ok, false);
  assert.equal(mediumFail.codeScanning.blocking, 1);
  assert.equal(mediumFail.dependabot.blocking, 1);
  assert.match(mediumFail.errors.join('\n'), /2 open medium\+ alert/i);
  assert.match(mediumFail.errors.join('\n'), /RELEASE_ACK_ALERTS_VERSION=2\.12\.0/);

  // Stale RELEASE_ACK_ALERTS_VERSION does NOT bypass the gate
  const staleAckFail = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: { RELEASE_ACK_ALERTS_VERSION: '2.11.0' },
    runGh: makeAlertsGh({
      codeScanning: () => http200([{ number: 91, rule: { security_severity_level: 'high' } }]),
    }),
  });
  assert.equal(staleAckFail.ok, false);
  assert.equal(staleAckFail.acknowledged, false);

  // 4. Matching RELEASE_ACK_ALERTS_VERSION acknowledges medium+ Code Scanning / Dependabot alerts with warning
  const envAckPass = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: { RELEASE_ACK_ALERTS_VERSION: '2.12.0' },
    runGh: makeAlertsGh({
      codeScanning: () => http200([{ number: 91, rule: { security_severity_level: 'high' } }]),
      dependabot: () => http200([{ number: 4, security_advisory: { severity: 'critical' } }]),
    }),
  });
  assert.equal(envAckPass.ok, true, envAckPass.errors.join('\n'));
  assert.equal(envAckPass.acknowledged, true);
  assert.match(envAckPass.warnings.join('\n'), /acknowledged for v2\.12\.0/i);

  // 5. Low-only alerts pass with non-blocking warning
  const lowOnlyPass = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: {},
    runGh: makeAlertsGh({
      codeScanning: () => http200([{ number: 101, rule: { security_severity_level: 'low' } }, { number: 102, rule: { severity: 'note' } }]),
      dependabot: () => http200([{ number: 5, security_advisory: { severity: 'low' } }]),
    }),
  });
  assert.equal(lowOnlyPass.ok, true, lowOnlyPass.errors.join('\n'));
  assert.equal(lowOnlyPass.codeScanning.blocking, 0);
  assert.equal(lowOnlyPass.codeScanning.low, 2);
  assert.equal(lowOnlyPass.dependabot.blocking, 0);
  assert.equal(lowOnlyPass.dependabot.low, 1);
  assert.match(lowOnlyPass.warnings.join('\n'), /3 open low-severity/i);

  // 6. Pagination follows Link: <...>; rel="next" cleanly across multiple pages (including GitHub's /repositories/<id>/... URLs)
  const pageCalls = [];
  const paginatedFail = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: {},
    runGh: makeAlertsGh(
      {
        codeScanning: (endpoint) => {
          if (!endpoint.includes('page=2')) {
            return http200(
              [{ number: 1, rule: { security_severity_level: 'low' } }],
              [`Link: <https://api.github.com/repositories/123456789/code-scanning/alerts?state=open&ref=refs%2Fheads%2Fmain&per_page=100&page=2>; rel="next"`]
            );
          }
          return http200([{ number: 2, rule: { security_severity_level: 'medium' } }]);
        },
      },
      pageCalls
    ),
  });
  assert.equal(paginatedFail.ok, false);
  assert.equal(paginatedFail.codeScanning.pages, 2);
  assert.equal(paginatedFail.codeScanning.total, 2);
  assert.equal(paginatedFail.codeScanning.low, 1);
  assert.equal(paginatedFail.codeScanning.blocking, 1);
  assert.ok(pageCalls.some((c) => c.at(-1).includes('repositories/123456789/code-scanning/alerts') && c.at(-1).includes('page=2')));

  // Untrusted Link header host is rejected fail-closed
  const badLinkRes = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: {},
    runGh: makeAlertsGh({
      codeScanning: () => http200([], ['Link: <https://evil.example/repos/littledog-inds/harness-mgr/code-scanning/alerts?page=2>; rel="next"']),
    }),
  });
  assert.equal(badLinkRes.ok, false);
  assert.match(badLinkRes.errors.join('\n'), /invalid pagination Link header/i);

  // Malformed rel="next" link without angle brackets must fail closed (never treated as last page)
  const malformedLinkRes = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: {},
    runGh: makeAlertsGh({
      codeScanning: () => http200([], ['Link: https://api.github.com/repos/littledog-inds/harness-mgr/code-scanning/alerts?page=2; rel="next"']),
    }),
  });
  assert.equal(malformedLinkRes.ok, false);
  assert.match(malformedLinkRes.errors.join('\n'), /invalid pagination Link header/i);

  // 7. API error handling (500, 429 rate limit, 403, missing gh, malformed JSON, spawn error, CI GITHUB_TOKEN secret-scanning 403)
  const serverErr = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: { RELEASE_ACK_ALERTS_VERSION: '2.12.0' },
    runGh: makeAlertsGh({
      dependabot: () => ({ status: 1, stdout: 'HTTP/2.0 500 Internal Server Error\r\n\r\n{"message":"boom"}', stderr: 'gh: HTTP 500' }),
    }),
  });
  assert.equal(serverErr.ok, false);
  assert.match(serverErr.errors.join('\n'), /HTTP 500/);

  const rateErr = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: { RELEASE_ACK_ALERTS_VERSION: '2.12.0' },
    runGh: makeAlertsGh({
      codeScanning: () => ({ status: 1, stdout: '', stderr: 'gh: API rate limit exceeded (HTTP 429)' }),
    }),
  });
  assert.equal(rateErr.ok, false);
  assert.match(rateErr.errors.join('\n'), /rate limit/i);

  const localSecret403 = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: {},
    runGh: makeAlertsGh({
      secretScanning: () => ({
        status: 1,
        stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible by integration"}',
        stderr: 'gh: Resource not accessible by integration (HTTP 403)',
      }),
    }),
  });
  assert.equal(localSecret403.ok, false, 'local 403 on secret-scanning must fail closed');

  // CI 403 on Dependabot/Secret Scanning WITHOUT RELEASE_VERIFIED_ALERTS_VERSION (even if RELEASE_ACK_ADVISORIES_VERSION is set!) MUST fail closed
  const ci403NoSignoff = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: { GITHUB_ACTIONS: 'true', RELEASE_ACK_ADVISORIES_VERSION: '2.12.0' },
    runGh: makeAlertsGh({
      dependabot: () => ({
        status: 1,
        stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible by integration"}',
        stderr: 'gh: Resource not accessible by integration (HTTP 403)',
      }),
      secretScanning: () => ({
        status: 1,
        stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible by integration"}',
        stderr: 'gh: Resource not accessible by integration (HTTP 403)',
      }),
    }),
  });
  assert.equal(ci403NoSignoff.ok, false, 'CI 403 without RELEASE_VERIFIED_ALERTS_VERSION sign-off must fail closed');
  assert.match(ci403NoSignoff.errors.join('\n'), /RELEASE_VERIFIED_ALERTS_VERSION=2\.12\.0/);

  // HTTP 404 with integration text must NOT be treated as CI HTTP 403 warning even with sign-off
  const ci404Integration = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: { GITHUB_ACTIONS: 'true', RELEASE_VERIFIED_ALERTS_VERSION: '2.12.0' },
    runGh: makeAlertsGh({
      dependabot: () => ({
        status: 1,
        stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Resource not accessible by integration"}',
        stderr: 'gh: Resource not accessible by integration (HTTP 404)',
      }),
    }),
  });
  assert.equal(ci404Integration.ok, false, 'HTTP 404 must never pass as HTTP 403 CI warning');

  // CI 403 on Dependabot/Secret Scanning WITH exact version RELEASE_VERIFIED_ALERTS_VERSION warns and passes
  // (even when GH_DEBUG=api includes X-RateLimit-Remaining: 4999 on stderr)
  const ciSecretAndDep403 = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: { GITHUB_ACTIONS: 'true', RELEASE_VERIFIED_ALERTS_VERSION: '2.12.0' },
    runGh: makeAlertsGh({
      dependabot: () => ({
        status: 1,
        stdout: 'HTTP/2.0 403 Forbidden\r\nX-RateLimit-Remaining: 4999\r\n\r\n{"message":"Resource not accessible by integration"}',
        stderr: 'X-RateLimit-Remaining: 4999\ngh: Resource not accessible by integration (HTTP 403)',
      }),
      secretScanning: () => ({
        status: 1,
        stdout: 'HTTP/2.0 403 Forbidden\r\nX-RateLimit-Remaining: 4998\r\n\r\n{"message":"Resource not accessible by integration"}',
        stderr: 'X-RateLimit-Remaining: 4998\ngh: Resource not accessible by integration (HTTP 403)',
      }),
    }),
  });
  assert.equal(ciSecretAndDep403.ok, true, ciSecretAndDep403.errors.join('\n'));
  assert.equal(ciSecretAndDep403.dependabot.unverifiedInCi, true);
  assert.equal(ciSecretAndDep403.secretScanning.unverifiedInCi, true);
  assert.match(ciSecretAndDep403.warnings.join('\n'), /dependabot.*GITHUB_TOKEN/i);
  assert.match(ciSecretAndDep403.warnings.join('\n'), /secret-scanning.*GITHUB_TOKEN/i);

  // Local 403 on Dependabot must STILL fail closed
  const localDep403 = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: {},
    runGh: makeAlertsGh({
      dependabot: () => ({
        status: 1,
        stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible by integration"}',
        stderr: 'gh: Resource not accessible by integration (HTTP 403)',
      }),
    }),
  });
  assert.equal(localDep403.ok, false, 'local 403 on dependabot must fail closed');

  // Secret alert on page 1 followed by page 2 integration 403 in CI must STILL HARD FAIL and report lower bound
  const secretPage1Then403 = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: { GITHUB_ACTIONS: 'true', RELEASE_VERIFIED_ALERTS_VERSION: '2.12.0', RELEASE_ACK_ALERTS_VERSION: '2.12.0' },
    runGh: makeAlertsGh({
      secretScanning: (endpoint) => {
        if (!endpoint.includes('page=2')) {
          return http200(
            [{ number: 7, state: 'open', secret: leakedSecret }],
            [`Link: <https://api.github.com/repositories/123456789/secret-scanning/alerts?state=open&per_page=100&page=2>; rel="next"`]
          );
        }
        return {
          status: 1,
          stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible by integration"}',
          stderr: 'gh: Resource not accessible by integration (HTTP 403)',
        };
      },
    }),
  });
  assert.equal(secretPage1Then403.ok, false, 'open secret alert on page 1 must never be masked by later-page 403');
  assert.equal(secretPage1Then403.secretScanning.total, 1);
  assert.equal(secretPage1Then403.secretScanning.truncated, true);
  assert.equal(secretPage1Then403.secretScanning.unverifiedInCi, false);
  assert.match(secretPage1Then403.errors.join('\n'), /at least 1 open Secret Scanning alert/i);

  // HTTP 204 and HTTP 200 with empty body must FAIL CLOSED (never treated as zero alerts)
  const http204Res = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: {},
    runGh: makeAlertsGh({
      codeScanning: () => ({ status: 0, stdout: 'HTTP/2.0 204 No Content\r\n\r\n', stderr: '' }),
    }),
  });
  assert.equal(http204Res.ok, false);
  assert.match(http204Res.errors.join('\n'), /HTTP 204/);

  const empty200Res = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: {},
    runGh: makeAlertsGh({
      dependabot: () => ({ status: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n   ', stderr: '' }),
    }),
  });
  assert.equal(empty200Res.ok, false);
  assert.match(empty200Res.errors.join('\n'), /empty API response/i);

  // Code Scanning 403 must STILL fail closed in CI
  const ciCodeScan403 = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: { GITHUB_ACTIONS: 'true' },
    runGh: makeAlertsGh({
      codeScanning: () => ({
        status: 1,
        stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible by integration"}',
        stderr: 'gh: Resource not accessible by integration (HTTP 403)',
      }),
    }),
  });
  assert.equal(ciCodeScan403.ok, false);

  const missingGhRes = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: { RELEASE_ACK_ALERTS_VERSION: '2.12.0' },
    runGh: () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), missingGh: true }),
  });
  assert.equal(missingGhRes.ok, false);
  assert.match(missingGhRes.errors.join('\n'), /gh CLI not found/);

  const badJsonRes = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.12.0',
    env: {},
    runGh: makeAlertsGh({
      secretScanning: () => ({ status: 0, stdout: `HTTP/2.0 200 OK\r\n\r\nnot-json-${leakedSecret}`, stderr: '' }),
    }),
  });
  assert.equal(badJsonRes.ok, false);
  assert.ok(!badJsonRes.errors.join('\n').includes(leakedSecret), 'parse failure must never echo raw body');
});

test('#821: npm pack gives a slow child time to exit and rejects output from a failed child', () => {
  const manifest = JSON.stringify([{ files: [{ path: 'package.json' }] }]);
  const failed = (code) => Object.assign(new Error('private diagnostic'), { code });
  for (const [processResult, expected] of [
    [{ status: null, error: failed('ETIMEDOUT'), signal: 'SIGTERM' }, 'timed out after 120000 ms'],
    [{ status: null, error: failed('ENOENT') }, 'ENOENT'],
    [{ status: null, signal: 'SIGTERM' }, 'signal SIGTERM'],
    [{ status: 1 }, 'exit 1'],
  ]) {
    const result = runNpmPackDryRun(REPO_ROOT, {
      spawnSync: (_command, _args, options) => {
        assert.equal(options.timeout, 120_000);
        return { stdout: manifest, stderr: 'private diagnostic', ...processResult };
      },
    });
    assert.deepEqual(result, { ok: false, files: [], errors: [`npm pack --dry-run --json failed: ${expected}`] });
  }
  const malformed = runNpmPackDryRun(REPO_ROOT, {
    spawnSync: () => ({ status: 0, stdout: 'private diagnostic' }),
  });
  assert.deepEqual(malformed, { ok: false, files: [], errors: ['npm pack --dry-run --json returned invalid JSON'] });
});

test('#250: runReleaseChecks and check-release CLI pass on the live repository with isolated npm cache', () => {
  const tmpDir = makeTempDir('hm-npm-pack-iso-');
  try {
    const isolatedEnv = {
      ...process.env,
      HM_OFFLINE: '1',
      npm_config_cache: path.join(tmpDir, 'npm-cache'),
      npm_config_userconfig: path.join(tmpDir, 'npmrc'),
      npm_config_logs_dir: path.join(tmpDir, 'npm-logs'),
      npm_config_update_notifier: 'false',
    };

    const version = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
    const tag = extractPrevTagFromChangelog(fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8'), version);
    const res = runReleaseChecks({
      repoRoot: REPO_ROOT,
      env: isolatedEnv,
      checkAlerts: Boolean(tag),
      runGh: (args) => args.at(-1).includes('/releases?')
        ? { status: 0, stdout: JSON.stringify([{ tag_name: tag, draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z' }]) }
        : { status: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n[]', stderr: '' },
    });
    // Offline checks require an explicit link. The online fallback uses a
    // fixture with real Git history in release-predecessor.test.js.
    const missing = `CHANGELOG.md: missing bottom [${version}] compare link definition`;
    assert.deepEqual(res.errors, tag ? [] : [missing]);
    assert.equal(res.ok, Boolean(tag));
    assert.equal(res.version, version);
    if (tag) {
      assert.ok(res.summary.includes(`published-predecessor: OK (${tag})`));
      assert.ok(res.summary.some((s) => s.includes('security-alerts: OK')));
    }

    const cliRes = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'check-release.mjs')],
      { cwd: REPO_ROOT, env: isolatedEnv, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(cliRes.status, tag ? 0 : 1, cliRes.stderr || cliRes.stdout);
    assert.match(cliRes.stdout + cliRes.stderr, /knowledge: offline, bundled snapshot valid but freshness unchecked/);
    if (tag) assert.match(cliRes.stdout, /\[release:check\] PASS/);
    else assert.ok(cliRes.stderr.includes(missing));

    assert.equal(parseCheckCliArgs(['--check-advisories']).checkAdvisories, true);
    assert.equal(
      parseCheckCliArgs(['--check-advisories', '--allow-advisories-for-version', '2.7.0']).allowAdvisoriesForVersion,
      '2.7.0'
    );
    assert.equal(
      parseCheckCliArgs(['--check-advisories', '--allow-advisories-for-version=2.7.1-rc.1']).allowAdvisoriesForVersion,
      '2.7.1-rc.1'
    );
    assert.equal(
      parseCheckCliArgs(['--allow-advisories-for-version', '2.7.0']).error !== null,
      true,
      '--allow-advisories-for-version without --check-advisories must fail'
    );
    assert.equal(parseCheckCliArgs(['--check-advisories', '--allow-advisories-for-version', 'bad']).error !== null, true);
    assert.equal(parseCheckCliArgs(['--check-alerts']).checkAlerts, true);
    assert.equal(
      parseCheckCliArgs(['--check-alerts', '--allow-alerts-for-version', '2.12.0']).allowAlertsForVersion,
      '2.12.0'
    );
    assert.equal(
      parseCheckCliArgs(['--check-alerts', '--allow-alerts-for-version=2.12.0-rc.1']).allowAlertsForVersion,
      '2.12.0-rc.1'
    );
    assert.equal(
      parseCheckCliArgs(['--allow-alerts-for-version', '2.12.0']).error !== null,
      true,
      '--allow-alerts-for-version without --check-alerts must fail'
    );
    assert.equal(parseCheckCliArgs(['--check-alerts', '--allow-alerts-for-version', 'bad']).error !== null, true);
    assert.equal(parseCheckCliArgs(['--bad-flag']).error !== null, true);

  } finally {
    rmTemp(tmpDir);
  }
});

test('#250: release workflow, .github/release.yml, package.json, CHANGELOG.md, and WinGet README enforce release invariants', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts?.['release:check'], 'node ./scripts/check-release.mjs');
  assert.deepEqual(pkg.dependencies, {});
  assert.equal(pkg.devDependencies, undefined);

  const releaseWorkflow = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.ok(releaseWorkflow.includes('GITLEAKS_VERSION="8.30.1"'));
  assert.ok(
    releaseWorkflow.includes('GITLEAKS_SHA256="551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"')
  );
  assert.ok(releaseWorkflow.includes('.github/tools/static-analysis/package-lock.json'));
  assert.ok(releaseWorkflow.includes('cd "${TOOLS_DIR}" && npm ci --ignore-scripts'));
  assert.ok(releaseWorkflow.includes('HM_REQUIRE_OXLINT'));
  assert.ok(releaseWorkflow.includes('HM_REQUIRE_TSC'));
  assert.ok(releaseWorkflow.includes('advisory-gate:'));
  assert.ok(releaseWorkflow.includes('needs: [advisory-gate]'));
  assert.ok(releaseWorkflow.includes('security-events: read'));
  assert.ok(releaseWorkflow.includes('RELEASE_VERIFIED_ALERTS_VERSION'));
  assert.ok(releaseWorkflow.includes('RELEASE_ACK_ALERTS_VERSION'));
  assert.ok(releaseWorkflow.includes('npm run release:check -- --check-alerts'));
  assert.ok(!releaseWorkflow.includes('SECURITY_ADVISORIES_TOKEN'), 'tag-loaded release workflow must never reference a classic admin PAT');
  assert.ok(releaseWorkflow.includes('RELEASE_ACK_ADVISORIES_VERSION'));
  assert.ok(releaseWorkflow.includes('Private security-advisory sign-off required'));
  assert.ok(releaseWorkflow.includes('m.title === tag'));
  assert.ok(releaseWorkflow.includes('automatic reopen FAILED'));
  assert.ok(releaseWorkflow.includes('process.stdout.write(resolveReleasePredecessor({'));
  assert.ok(releaseWorkflow.includes('requireAncestor: true'));
  assert.ok(!releaseWorkflow.includes('git describe'));
  assert.ok(releaseWorkflow.includes('previous_tag_name=${prev_tag}'));
  assert.ok(releaseWorkflow.includes('--prev-tag "$prev_tag"'));
  assert.ok(releaseWorkflow.includes('echo "prev_tag=${prev_tag}" >> "$GITHUB_OUTPUT"'));
  assert.ok(releaseWorkflow.includes('npm run test:coverage'));
  assert.ok(releaseWorkflow.includes('sha256sum -c SHA256SUMS.txt'));
  assert.ok(releaseWorkflow.includes('npm install --prefix'));
  assert.ok(releaseWorkflow.includes('scripts/extract-release-notes.mjs'));
  assert.ok(releaseWorkflow.includes('--notes-file dist/RELEASE_NOTES.md'));
  assert.ok(!releaseWorkflow.includes('release create "$RELEASE_TAG" "$TARBALL_PATH" dist/SHA256SUMS.txt --repo "$GH_REPO" --title "Harness Manager ${RELEASE_TAG}" --generate-notes'));
  const npmPublishStepStart = releaseWorkflow.indexOf('- name: Publish to npm with provenance');
  assert.ok(npmPublishStepStart !== -1, 'release.yml must include Publish to npm with provenance step');
  const npmPublishStepEnd = releaseWorkflow.indexOf('- name: Auto-close matching GitHub milestone', npmPublishStepStart);
  const npmPublishStep = releaseWorkflow.slice(npmPublishStepStart, npmPublishStepEnd > npmPublishStepStart ? npmPublishStepEnd : undefined);
  const absTarballIdx = npmPublishStep.indexOf('ABS_TARBALL="${PWD}/${TARBALL_PATH}"');
  const publishArgsIdx = npmPublishStep.indexOf('publish_args=(publish "$ABS_TARBALL" --provenance --access public)');
  assert.ok(
    absTarballIdx !== -1 && publishArgsIdx !== -1 && absTarballIdx < publishArgsIdx,
    'Publish to npm with provenance step must assign ABS_TARBALL="${PWD}/${TARBALL_PATH}" before publish_args so npm-package-arg does not treat dist/<file> as a GitHub shorthand'
  );
  assert.ok(releaseWorkflow.includes('post-release-verify:'));
  assert.ok(releaseWorkflow.includes('ubuntu-latest') && releaseWorkflow.includes('macos-latest') && releaseWorkflow.includes('windows-latest'));
  assert.ok(releaseWorkflow.includes('bash scripts/install.sh --yes --version "$RELEASE_TAG"'));
  assert.ok(releaseWorkflow.includes('install.ps1 -Yes -Version $env:RELEASE_TAG'));
  assert.ok(releaseWorkflow.includes('refs/tags/${PREV_TAG}:scripts/install.sh'));
  assert.ok(releaseWorkflow.includes('refs/tags/${tag}:scripts/install.ps1'));
  assert.ok(releaseWorkflow.includes('IsNullOrWhiteSpace($freshStatus)'));
  assert.ok(releaseWorkflow.includes('IsNullOrWhiteSpace($upgStatus)'));
  const notesStep = releaseWorkflow.split('id: notes')[1].split('PR_NOTES_FILE=')[0];
  assert.ok(notesStep.includes('set -euo pipefail'));
  assert.ok(notesStep.includes('prev_tag="$(node --input-type=module'));
  assert.ok(notesStep.includes('process.exitCode = 1;'));
  assert.ok(releaseWorkflow.includes('update --check'));
  assert.ok(!releaseWorkflow.includes('self-update --check'));
  assert.ok(releaseWorkflow.includes('milestones?state=open&per_page=100" --paginate --slurp'));

  const releaseYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'release.yml'), 'utf8');
  for (const label of [
    'type: feature',
    'type: bug',
    'type: perf',
    'type: docs',
    'accessibility',
    'type: tooling',
    'type: chore',
    'ignore-for-release',
    'outcome: duplicate',
    'outcome: negative result',
    'outcome: wontfix',
    'dependabot[bot]',
  ]) {
    assert.ok(releaseYml.includes(label), `.github/release.yml missing expected label/author "${label}"`);
  }

  const changelog = fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
  const v270 = extractChangelogSection(changelog, '2.7.0');
  assert.ok(v270.includes('> [!IMPORTANT]'));
  assert.ok(v270.includes('### Highlights'));
  assert.ok(v270.includes('### Added'));
  assert.ok(v270.includes('### Changed'));
  assert.ok(v270.includes('### Fixed'));
  assert.ok(v270.includes('### Internal'));
  assert.ok(v270.includes('(#199)'));
  assert.ok(!v270.includes('`#199`'), '2.7.0 issue references should not be wrapped in backticks');

  const wingetReadme = fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'winget', 'README.md'), 'utf8');
  assert.ok(wingetReadme.includes('scripts/build-windows-zip.mjs'));
  assert.ok(wingetReadme.includes('scripts/update-winget-manifests.mjs'));
  assert.ok(wingetReadme.includes('WINGET_GITHUB_TOKEN'));
  assert.ok(wingetReadme.includes('winget validate'));
});
