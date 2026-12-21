import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_REPO_SLUG,
  FORMULA_DESC,
  buildTarballUrl,
  compareSemver,
  evaluateFormulaUpdate,
  generateHomebrewFormula,
  parseCliArgs,
  parseFormulaMetadata,
} from '../../scripts/generate-homebrew-formula.mjs';
import { checkNpmPackAllowlist } from '../../scripts/check-release.mjs';
import { detectInstallMode, runSelfUpdate } from '../../src/self-update.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const V281_SHA256 = '22ea27143e72be1458311c97967468e12b590eb6c84f4b02849bff57f739eedc';
const SAMPLE_SHA256 = 'a'.repeat(64);
const OTHER_SHA256 = 'b'.repeat(64);

function makeTempDir(prefix = 'hm-homebrew-252-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('#252: generateHomebrewFormula produces deterministic, valid Homebrew Ruby formula', () => {
  const opts = {
    version: '2.8.1',
    sha256: V281_SHA256.toUpperCase(),
    repoSlug: DEFAULT_REPO_SLUG,
  };
  const first = generateHomebrewFormula(opts);
  const second = generateHomebrewFormula({
    ...opts,
    tarballUrl: `https://github.com/${DEFAULT_REPO_SLUG}/releases/download/v2.8.1/harness-mgr-2.8.1.tgz`,
  });

  assert.equal(first, second, 'output must be deterministic and normalize sha256 to lowercase');
  assert.ok(!first.includes('\r'), 'formula must use LF line endings only');
  assert.ok(first.endsWith('\n'));
  assert.ok(FORMULA_DESC.length <= 80 && !FORMULA_DESC.endsWith('.'));
  assert.ok(first.includes('class HarnessMgr < Formula\n'));
  assert.ok(first.includes(`  desc "${FORMULA_DESC}"\n`));
  assert.ok(first.includes(`  homepage "https://github.com/${DEFAULT_REPO_SLUG}"\n`));
  assert.ok(
    first.includes(
      `  url "https://github.com/${DEFAULT_REPO_SLUG}/releases/download/v2.8.1/harness-mgr-2.8.1.tgz"\n`
    )
  );
  assert.ok(first.includes(`  sha256 "${V281_SHA256}"\n`));
  assert.ok(first.includes('  license "MIT"\n'));
  assert.ok(first.includes('  depends_on "node"\n'));
  assert.ok(first.includes('    system "npm", "install", *std_npm_args\n'));
  assert.ok(first.includes('    bin.install_symlink Dir["#{libexec}/bin/*"]\n'));
  assert.ok(first.includes('libexec}/lib/node_modules/harness-mgr/man/hm.1"'));
  assert.ok(first.includes('man1.install '));
  assert.ok(first.includes('if File.exist?('));
  assert.ok(first.includes('  test do\n'));
  assert.ok(first.includes('    assert_match "hm v#{version}", shell_output("#{bin}/hm --version")\n'));
  assert.equal(
    buildTarballUrl('2.8.1'),
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.8.1/harness-mgr-2.8.1.tgz'
  );
});

test('#780: the tap switches to the dedicated asset and a repeat bump is a no-op', () => {
  for (const version of ['2.15.0', '2.15.0-rc.1']) {
    const options = { version, sha256: SAMPLE_SHA256 };
    const previous = generateHomebrewFormula(options);
    const name = `harness-mgr-${version}-homebrew.tgz`;
    const formula = generateHomebrewFormula({ ...options, tarballName: name });
    assert.deepEqual(parseFormulaMetadata(formula), {
      version,
      sha256: SAMPLE_SHA256,
      url: `https://github.com/${DEFAULT_REPO_SLUG}/releases/download/v${version}/${name}`,
    });
    const target = { ...options, generatedFormula: formula };
    assert.equal(evaluateFormulaUpdate(previous, target).action, 'write');
    assert.equal(evaluateFormulaUpdate(formula.replaceAll('\n', '\r\n'), target).action, 'noop');
  }
});

test('#252: generateHomebrewFormula rejects invalid semver, URLs, SHA-256 digests, and Ruby injection payloads', () => {
  assert.throws(() => generateHomebrewFormula(null), /options object/i);

  // Invalid semver
  for (const badVersion of [
    '',
    'v2.8.1',
    '2.8',
    '02.8.1',
    '2.8.1 ',
    ' 2.8.1',
    '2.8.1-rc.01',
    '2.8.1" + `id`',
    '2.8.1\nputs "pwn"',
    '2.8.1#{system("id")}',
  ]) {
    assert.throws(
      () => generateHomebrewFormula({ version: badVersion, sha256: SAMPLE_SHA256 }),
      /Invalid version/i,
      `Expected invalid version ${JSON.stringify(badVersion)} to throw`
    );
  }

  // Invalid SHA-256
  for (const badSha of [
    '',
    'abc',
    'a'.repeat(63),
    'a'.repeat(65),
    'g'.repeat(64),
    `${'a'.repeat(63)} `,
    `${'a'.repeat(62)}"\n`,
    'a'.repeat(60) + '#{1}',
  ]) {
    assert.throws(
      () => generateHomebrewFormula({ version: '2.8.1', sha256: badSha }),
      /Invalid sha256/i,
      `Expected invalid sha256 ${JSON.stringify(badSha)} to throw`
    );
  }

  // Invalid repoSlug
  for (const badRepo of [
    '',
    'only-owner',
    'a/b/c',
    '../evil',
    'owner/..',
    'owner/repo"#{system("id")}',
    'owner/repo\nputs 1',
  ]) {
    assert.throws(
      () => generateHomebrewFormula({ version: '2.8.1', sha256: SAMPLE_SHA256, repoSlug: badRepo }),
      /Invalid repoSlug/i,
      `Expected invalid repoSlug ${JSON.stringify(badRepo)} to throw`
    );
  }

  // Invalid tarballUrl (non-HTTPS, non-GitHub, ports, credentials, query, mismatch, traversal, Ruby injection)
  for (const badUrl of [
    'http://github.com/littledog-inds/harness-mgr/releases/download/v2.8.1/harness-mgr-2.8.1.tgz',
    'https://evil.example/littledog-inds/harness-mgr/releases/download/v2.8.1/harness-mgr-2.8.1.tgz',
    'https://github.com.evil.example/littledog-inds/harness-mgr/releases/download/v2.8.1/harness-mgr-2.8.1.tgz',
    'https://github.com:8443/littledog-inds/harness-mgr/releases/download/v2.8.1/harness-mgr-2.8.1.tgz',
    'https://user:pass@github.com/littledog-inds/harness-mgr/releases/download/v2.8.1/harness-mgr-2.8.1.tgz',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.8.1/harness-mgr-2.8.1.tgz?raw=1',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.8.1/harness-mgr-2.8.1.tgz#frag',
    'https://github.com/other/repo/releases/download/v2.8.1/harness-mgr-2.8.1.tgz',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.8.0/harness-mgr-2.8.0.tgz',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.8.1/harness-mgr-2.8.1.zip',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.8.1/../../evil.tgz',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.8.1/a"#{system("id")}.tgz',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.8.1/a\\nb.tgz',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.8.1/a\nb.tgz',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.8.1/a`id`.tgz',
  ]) {
    assert.throws(
      () => generateHomebrewFormula({ version: '2.8.1', sha256: SAMPLE_SHA256, tarballUrl: badUrl }),
      /Invalid tarballUrl/i,
      `Expected invalid tarballUrl ${JSON.stringify(badUrl)} to throw`
    );
  }

  // Mismatched explicit tarballName vs tarballUrl
  assert.throws(
    () =>
      generateHomebrewFormula({
        version: '2.8.1',
        sha256: SAMPLE_SHA256,
        tarballName: 'other-2.8.1.tgz',
        tarballUrl:
          'https://github.com/littledog-inds/harness-mgr/releases/download/v2.8.1/harness-mgr-2.8.1.tgz',
      }),
    /does not match tarballName/i
  );
});

test('#252: compareSemver, parseFormulaMetadata, and evaluateFormulaUpdate enforce idempotency, no-downgrade, URL, and SHA-256 safety', () => {
  assert.equal(compareSemver('2.8.1', '2.8.1'), 0);
  assert.equal(compareSemver('2.9.0', '2.8.1'), 1);
  assert.equal(compareSemver('2.8.1', '2.9.0'), -1);
  assert.equal(compareSemver('2.9.0', '2.9.0-rc.1'), 1);
  assert.equal(compareSemver('2.9.0-rc.2', '2.9.0-rc.10'), -1);
  // Hyphens inside prerelease identifiers are preserved
  assert.equal(compareSemver('2.8.1-rc-hotfix.2', '2.8.1-rc-hotfix.1'), 1);
  assert.equal(compareSemver('2.8.1-rc-hotfix.1', '2.8.1-rc-hotfix.2'), -1);
  // Numeric identifiers above Number.MAX_SAFE_INTEGER compare accurately via BigInt
  assert.equal(compareSemver('2.8.1-rc.9007199254740993', '2.8.1-rc.9007199254740992'), 1);
  assert.equal(compareSemver('9007199254740993.0.0', '9007199254740992.0.0'), 1);

  const f281 = generateHomebrewFormula({ version: '2.8.1', sha256: SAMPLE_SHA256 });
  const f290 = generateHomebrewFormula({ version: '2.9.0', sha256: OTHER_SHA256 });

  const meta = parseFormulaMetadata(f281);
  assert.equal(meta.version, '2.8.1');
  assert.equal(meta.sha256, SAMPLE_SHA256);
  assert.ok(meta.url?.endsWith('/v2.8.1/harness-mgr-2.8.1.tgz'));

  // Trailing Ruby inline comments on url / sha256 lines are still parsed
  const commented290 = f290
    .replace(/(url "[^"]+")/, '$1 # release asset')
    .replace(/(sha256 "[^"]+")/, '$1 # verified');
  const commentedMeta = parseFormulaMetadata(commented290);
  assert.equal(commentedMeta.version, '2.9.0');
  assert.equal(commentedMeta.sha256, OTHER_SHA256);
  assert.equal(
    evaluateFormulaUpdate(commented290, { version: '2.8.1', sha256: SAMPLE_SHA256, generatedFormula: f281 }).action,
    'skip-downgrade'
  );

  // Missing file -> write
  assert.equal(
    evaluateFormulaUpdate(null, { version: '2.8.1', sha256: SAMPLE_SHA256, generatedFormula: f281 }).action,
    'write'
  );

  // Identical -> noop
  assert.equal(
    evaluateFormulaUpdate(f281, { version: '2.8.1', sha256: SAMPLE_SHA256, generatedFormula: f281 }).action,
    'noop'
  );

  // Upgrade 2.8.1 -> 2.9.0 -> write
  assert.equal(
    evaluateFormulaUpdate(f281, { version: '2.9.0', sha256: OTHER_SHA256, generatedFormula: f290 }).action,
    'write'
  );

  // Rerun old tag 2.8.1 while tap is at 2.9.0 -> skip-downgrade
  assert.equal(
    evaluateFormulaUpdate(f290, { version: '2.8.1', sha256: SAMPLE_SHA256, generatedFormula: f281 }).action,
    'skip-downgrade'
  );

  // Same version with conflicting SHA-256 -> conflict
  const f281Conflict = generateHomebrewFormula({ version: '2.8.1', sha256: OTHER_SHA256 });
  assert.equal(
    evaluateFormulaUpdate(f281, { version: '2.8.1', sha256: OTHER_SHA256, generatedFormula: f281Conflict }).action,
    'conflict'
  );

  // Same version & SHA-256 but typo in asset URL filename -> must write to repair broken URL
  const f281BrokenUrl = f281.replace('harness-mgr-2.8.1.tgz', 'harness-mgr-2.8.1-typo.tgz');
  assert.equal(
    evaluateFormulaUpdate(f281BrokenUrl, { version: '2.8.1', sha256: SAMPLE_SHA256, generatedFormula: f281 }).action,
    'write'
  );

  // Same version, URL & SHA-256 but broken install recipe -> must write to repair recipe
  const f281BrokenRecipe = f281.replace('    bin.install_symlink Dir["#{libexec}/bin/*"]\n', '');
  assert.equal(
    evaluateFormulaUpdate(f281BrokenRecipe, { version: '2.8.1', sha256: SAMPLE_SHA256, generatedFormula: f281 }).action,
    'write'
  );

  // Unreadable / non-standard formula metadata -> conflict (never blindly overwrite)
  const unreadableFormula = 'class HarnessMgr < Formula\n  url "https://example.com/custom.tar.gz"\nend\n';
  assert.equal(
    evaluateFormulaUpdate(unreadableFormula, { version: '2.8.1', sha256: SAMPLE_SHA256, generatedFormula: f281 }).action,
    'conflict'
  );
});

test('#252: generate-homebrew-formula CLI supports --version, --sha256, --out, --help, and clean error exits', () => {
  const tmpDir = makeTempDir();
  try {
    const outPath = path.join(tmpDir, 'tap with spaces Ω', 'Formula', 'harness-mgr.rb');
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'generate-homebrew-formula.mjs');
    const tarballName = 'harness-mgr-2.15.0-homebrew.tgz';

    const okRes = spawnSync(
      process.execPath,
      [scriptPath, '--version', '2.15.0', '--tarball', tarballName, '--sha256', SAMPLE_SHA256, '--out', outPath],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
    const written = fs.readFileSync(outPath, 'utf8');
    assert.equal(written, generateHomebrewFormula({ version: '2.15.0', sha256: SAMPLE_SHA256, tarballName }));

    // Stdout mode with --flag=value syntax
    const stdoutRes = spawnSync(
      process.execPath,
      [scriptPath, '--version=2.15.0', `--tarball=${tarballName}`, `--sha256=${SAMPLE_SHA256}`],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(stdoutRes.status, 0, stdoutRes.stderr);
    assert.equal(stdoutRes.stdout, written);

    // --help exits 0
    const helpRes = spawnSync(process.execPath, [scriptPath, '--help'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--sha256/);
    assert.match(helpRes.stdout, /--out/);

    // Missing --sha256 exits 2
    const missingSha = spawnSync(process.execPath, [scriptPath, '--version', '2.9.0'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(missingSha.status, 2);
    assert.match(missingSha.stderr, /--sha256 is required/i);

    // Unknown flag exits 2
    assert.ok(parseCliArgs(['--unknown']).error);
    assert.ok(parseCliArgs(['--version']).error);
    const badShaCli = spawnSync(
      process.execPath,
      [scriptPath, '--version', '2.9.0', '--sha256', 'not-hex'],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(badShaCli.status, 1);
    assert.match(badShaCli.stderr, /Invalid sha256/i);
  } finally {
    rmTemp(tmpDir);
  }
});

test('#252: packaging/homebrew/harness-mgr.rb matches v2.8.1 verified SHA-256 and stays excluded from npm pack allowlist', () => {
  const formulaPath = path.join(REPO_ROOT, 'packaging', 'homebrew', 'harness-mgr.rb');
  assert.ok(fs.existsSync(formulaPath), 'packaging/homebrew/harness-mgr.rb must exist');
  const content = fs.readFileSync(formulaPath, 'utf8');
  assert.ok(!content.includes('\r'), 'packaging/homebrew/harness-mgr.rb must use LF endings');

  const expected = generateHomebrewFormula({
    version: '2.8.1',
    sha256: V281_SHA256,
    repoSlug: DEFAULT_REPO_SLUG,
  });
  assert.equal(content, expected);

  // Confirm npm pack allowlist still rejects packaging/homebrew/harness-mgr.rb if accidentally included
  const packRes = checkNpmPackAllowlist([
    'package.json',
    'bin/hm.js',
    'catalog/registry.json',
    'skills/hm/SKILL.md',
    'man/hm.1',
    'README.md',
    'LICENSE',
    'CHANGELOG.md',
    'packaging/homebrew/harness-mgr.rb',
  ]);
  assert.equal(packRes.ok, false);
  assert.deepEqual(packRes.errors, ['npm pack: unexpected non-allowlisted file "packaging/homebrew/harness-mgr.rb"']);
});

/**
 * Extract full multi-line YAML `run:` scalar bodies by indentation so every line
 * of every shell block is inspected (never truncated at the first newline).
 *
 * @param {string} yamlSection
 * @returns {string[]}
 */
function extractYamlRunBlocks(yamlSection) {
  const lines = String(yamlSection || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const blocks = [];

  for (let i = 0; i < lines.length; i++) {
    const m = /^([ \t]*)run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const keyIndent = m[1].length;
    const rest = m[2].trim();

    if (/^[|>][+-]?$/.test(rest)) {
      const bodyLines = [];
      let blockIndent = null;
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (!line.trim()) {
          bodyLines.push('');
          continue;
        }
        const indent = line.length - line.trimStart().length;
        if (blockIndent === null) {
          if (indent <= keyIndent) break;
          blockIndent = indent;
        } else if (indent < blockIndent) {
          break;
        }
        bodyLines.push(line.slice(blockIndent));
        i = j;
      }
      blocks.push(bodyLines.join('\n'));
    } else if (rest) {
      blocks.push(rest);
    }
  }

  return blocks;
}

test('#252: release.yml homebrew-bump job is guarded, retry-safe, CodeQL-safe, and README documents Homebrew commands', () => {
  const releaseYml = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'),
    'utf8'
  );

  assert.ok(releaseYml.includes('HOMEBREW_TARBALL_NAME="harness-mgr-${PKG_VERSION}-homebrew.tgz"'));
  assert.ok(releaseYml.includes('HOMEBREW_TARBALL_PATH="dist/${HOMEBREW_TARBALL_NAME}"'));
  assert.ok(releaseYml.includes('cp -- "$TARBALL_PATH" "$HOMEBREW_TARBALL_PATH"'));
  assert.ok(releaseYml.includes(`HOMEBREW_TARBALL_SHA256="$(awk -v f="$HOMEBREW_TARBALL_NAME" '$2 == f {print $1}' dist/SHA256SUMS.txt)"`));
  for (const field of ['name', 'path', 'sha256']) {
    assert.ok(releaseYml.includes(`echo "homebrew_tarball_${field}=\${HOMEBREW_TARBALL_${field.toUpperCase()}}"`));
  }
  assert.ok(releaseYml.includes('homebrew_tarball_name: ${{ steps.pack.outputs.homebrew_tarball_name }}'));
  assert.ok(releaseYml.includes('homebrew_tarball_sha256: ${{ steps.pack.outputs.homebrew_tarball_sha256 }}'));
  assert.ok(releaseYml.includes('HOMEBREW_TARBALL_PATH: ${{ steps.pack.outputs.homebrew_tarball_path }}'));

  const jobIdx = releaseYml.indexOf('\n  homebrew-bump:\n');
  assert.notEqual(jobIdx, -1, 'release.yml must define homebrew-bump job');
  const nextJobIdx = releaseYml.slice(jobIdx + 1).search(/\n  [a-z][a-z0-9-]*:\n/);
  const jobBlock = nextJobIdx === -1 ? releaseYml.slice(jobIdx) : releaseYml.slice(jobIdx, jobIdx + 1 + nextJobIdx);

  assert.ok(jobBlock.includes('needs: [release, post-release-verify, winget-verify]'));
  assert.ok(jobBlock.includes("if: needs.release.outputs.prerelease != 'true'"));
  assert.ok(jobBlock.includes('contents: read'));
  assert.ok(jobBlock.includes('persist-credentials: false'));
  assert.ok(jobBlock.includes("HAS_TAP_TOKEN: ${{ secrets.HOMEBREW_TAP_TOKEN != '' }}"));
  assert.ok(jobBlock.includes('::notice::Skipping Homebrew tap formula bump:'));
  assert.ok(jobBlock.includes('GH_TOKEN: ${{ secrets.HOMEBREW_TAP_TOKEN }}'));
  assert.ok(jobBlock.includes('PKG_VERSION: ${{ needs.release.outputs.version }}'));
  assert.ok(jobBlock.includes('TARBALL_NAME: ${{ needs.release.outputs.homebrew_tarball_name }}'));
  assert.ok(jobBlock.includes('TARBALL_SHA256: ${{ needs.release.outputs.homebrew_tarball_sha256 }}'));
  assert.ok(jobBlock.includes('TAP_REPO: littledog-inds/homebrew-tap'));
  assert.ok(jobBlock.includes('node scripts/generate-homebrew-formula.mjs'));
  assert.ok(jobBlock.includes('--tarball "$TARBALL_NAME"'));
  assert.ok(jobBlock.includes('--sha256 "$TARBALL_SHA256"'));
  assert.ok(jobBlock.includes('evaluateFormulaUpdate'));
  assert.ok(jobBlock.includes('gh auth setup-git --hostname github.com --force'));
  // Non-fast-forward retry refetches and re-evaluates without force-pushing
  assert.ok(jobBlock.includes('fetch --depth 1 origin "$default_branch"'));
  assert.ok(jobBlock.includes('reset --hard "origin/${default_branch}"'));
  assert.ok(!/git\s+.*\bpush\b[^\n]*(?:--force|-f\b)/.test(jobBlock));

  // CodeQL actions safety: verify EVERY line of EVERY `run:` block in homebrew-bump has zero `${{` interpolations
  const runBlocks = extractYamlRunBlocks(jobBlock);
  assert.equal(runBlocks.length, 2, 'expected 2 run blocks in homebrew-bump');
  assert.ok(runBlocks[0].split('\n').length >= 5, 'guard run block must be extracted in full');
  assert.ok(runBlocks[1].split('\n').length >= 40, 'update run block must be extracted in full');
  for (const scriptBody of runBlocks) {
    assert.ok(
      !scriptBody.includes('${{'),
      `homebrew-bump run: block must never interpolate \${{ ... }} directly:\n${scriptBody}`
    );
  }

  // Negative regression test: verify extractYamlRunBlocks catches an expression on a later line of `run: |`
  const unsafeFixture = [
    '    steps:',
    '      - name: Bad step',
    '        run: |',
    '          set -euo pipefail',
    '          echo "${{ github.event.inputs.unsafe }}"',
  ].join('\n');
  const fixtureBlocks = extractYamlRunBlocks(unsafeFixture);
  assert.equal(fixtureBlocks.length, 1);
  assert.ok(fixtureBlocks[0].includes('${{ github.event.inputs.unsafe }}'));

  // README.md shows the Homebrew one-liner; docs/install.md (#626) documents install, upgrade, and uninstall
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('brew install littledog-inds/tap/harness-mgr'));
  const installDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'install.md'), 'utf8');
  assert.ok(installDoc.includes('brew install littledog-inds/tap/harness-mgr'));
  assert.ok(installDoc.includes('brew upgrade harness-mgr'));
  assert.ok(installDoc.includes('brew uninstall harness-mgr'));
});

test('#252: detectInstallMode and runSelfUpdate classify Homebrew Cellar kegs as homebrew without breaking npm global installs', async () => {
  const tmpDir = makeTempDir('hm-cellar-252-');
  try {
    const cellarPkgDir = path.join(
      tmpDir,
      'Cellar',
      'harness-mgr',
      '2.8.1',
      'libexec',
      'lib',
      'node_modules',
      'harness-mgr'
    );
    fs.mkdirSync(cellarPkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cellarPkgDir, 'package.json'),
      JSON.stringify({ name: 'harness-mgr', version: '2.8.1' }),
      'utf8'
    );

    const cellarMode = detectInstallMode(cellarPkgDir, { isWin: false });
    assert.equal(cellarMode.mode, 'homebrew');
    assert.equal(cellarMode.canSelfUpdate, false);

    // Known macOS/Linuxbrew anchored Cellar paths are recognized even before reading disk
    assert.equal(
      detectInstallMode('/opt/homebrew/Cellar/harness-mgr/2.8.1/libexec/lib/node_modules/harness-mgr', {
        isWin: false,
      }).mode,
      'homebrew'
    );
    assert.equal(
      detectInstallMode('/home/linuxbrew/.linuxbrew/Cellar/harness-mgr/2.8.1/libexec/lib/node_modules/harness-mgr', {
        isWin: false,
      }).mode,
      'homebrew'
    );

    // runSelfUpdate refuses npm mutation and directs Homebrew users to `brew upgrade harness-mgr`
    const lines = [];
    const res = await runSelfUpdate((line) => lines.push(line), {
      installDir: cellarPkgDir,
      platform: 'darwin',
    });
    assert.equal(res.ok, false);
    assert.equal(res.mode, 'homebrew');
    assert.equal(res.manual, true);
    assert.ok(lines.some((l) => l.includes('brew upgrade harness-mgr')));

    // Regular global npm install (outside harness-mgr Cellar keg, including under Homebrew node@22 keg) remains mode: 'npm'
    const npmPkgDir = path.join(tmpDir, 'Cellar', 'node@22', '22.14.0', 'lib', 'node_modules', 'harness-mgr');
    fs.mkdirSync(npmPkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(npmPkgDir, 'package.json'),
      JSON.stringify({ name: 'harness-mgr', version: '2.8.1' }),
      'utf8'
    );
    const npmMode = detectInstallMode(npmPkgDir, { isWin: false });
    assert.equal(npmMode.mode, 'npm');
    assert.equal(npmMode.canSelfUpdate, true);
  } finally {
    rmTemp(tmpDir);
  }
});
