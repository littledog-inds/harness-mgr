// #835: contract and unit tests for JSDoc/api.md link validation, deterministic screenshot
// freshness verification, and narrative-doc version & dynamic-count tripwires.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  getIconMode,
  getTheme,
  getTruecolorOverride,
  isColorEnabled,
  setColorEnabled,
  setIconMode,
  setTheme,
  setTruecolorOverride,
} from '../../src/ansi.js';
import {
  SCREENSHOT_FILES,
  SCREENSHOTS_META_REL,
  buildScreenshotsMeta,
  checkScreenshotsFreshness,
  finishScreenshot,
  renderScreenshotFrames,
} from '../../scripts/capture-screenshot.mjs';
import { buildDeterministicRegistry } from '../../scripts/lib/sample-state.mjs';
import { decodePngPixels, encodeRawPng, readPngMetadata } from '../../scripts/lib/ux-gallery-jev-core.mjs';
import {
  extractJsDocReferences,
  validateApiJsDocAndDocLinks,
} from '../../scripts/lib/jsdoc-links.mjs';
import {
  checkNarrativeDocFreshness,
  extractChangelogVersions,
  extractPreviousReleaseVersion,
  getLiveRepoCounts,
} from '../../scripts/lib/narrative-freshness.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VALID_PNG = encodeRawPng(16, 32, Buffer.alloc(16 * 32 * 3), 3);

function makeTempRepo(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

// ---------------------------------------------------------------------------
// 1. JSDoc {@link ...} / @see ... and docs/api.md link validation
// ---------------------------------------------------------------------------

test('#1345: captured PNGs keep the frame dimensions at 2x without extra browser space', () => {
  for (const { file, widthPx, heightPx } of renderScreenshotFrames().frames) {
    const png = fs.readFileSync(path.join(REPO_ROOT, 'docs/images', file));
    assert.equal(png.readUInt32BE(16), 2 * widthPx, file);
    assert.equal(png.readUInt32BE(20), 2 * heightPx, file);
  }
});

test('#835: live repository passes JSDoc reference and docs/api.md link validation', () => {
  const res = validateApiJsDocAndDocLinks(REPO_ROOT);
  assert.equal(res.ok, true, res.errors.join('\n'));
  assert.ok(res.scannedFiles.includes('src/api.js'));
  assert.ok(res.scannedFiles.includes('types/api.d.ts'));
  assert.ok(res.jsdocRefCount >= 50, `expected >= 50 JSDoc refs, got ${res.jsdocRefCount}`);
  assert.ok(res.docLinkCount >= 2, `expected >= 2 docs/api.md links, got ${res.docLinkCount}`);
});

test('#835: JSDoc reference validator accepts valid {@link} and @see targets and rejects broken ones', () => {
  const dir = makeTempRepo('hm-jsdoc-835-');
  try {
    writeRel(dir, 'README.md', '# Readme\n');
    writeRel(dir, 'src/types.js', '/** @typedef {{ ok: boolean }} ApiResult */\nexport const TYPE_CONTRACT_VERSION = 1;\n');
    writeRel(dir, 'src/json-contracts.js', 'export const JSON_SCHEMA_VERSION = 1;\nexport function validateApiEnvelope(x) { return x; }\n');
    writeRel(
      dir,
      'src/api.js',
      [
        '/**',
        ' * Valid cross-references:',
        ' * {@link loadConfig}',
        ' * {@link ApiResult|the result envelope}',
        ' * {@linkcode validateApiEnvelope}',
        ' * {@link harness-mgr/contracts#JSON_SCHEMA_VERSION}',
        ' * @see loadConfig',
        ' * @see ./json-contracts.js',
        ' * @see ../docs/api.md#overview',
        ' * @see https://nodejs.org/api/esm.html',
        ' * ```js',
        ' * // {@link IgnoredInsideFence}',
        ' * ```',
        ' * @returns {import(\'./types.js\').ApiResult}',
        ' */',
        'export function scanStatus() { return { ok: true }; }',
        'export function loadConfig() { return {}; }',
      ].join('\n')
    );
    writeRel(
      dir,
      'types/api.d.ts',
      [
        '/** {@link scanStatus} and {@link ApiResult} */',
        'export declare function scanStatus(): import(\'./types.js\').ApiResult;',
      ].join('\n')
    );
    writeRel(dir, 'types/types.d.ts', 'export type ApiResult = { ok: boolean };\n');
    writeRel(
      dir,
      'docs/api.md',
      [
        '# API',
        '[README](../README.md)',
        '## Overview',
        'See [Overview](#overview) and [Node](https://nodejs.org/).',
      ].join('\n')
    );

    const okRes = validateApiJsDocAndDocLinks(dir);
    assert.equal(okRes.ok, true, okRes.errors.join('\n'));

    // Now break every category of reference and assert each failure is caught
    writeRel(
      dir,
      'src/api.js',
      [
        '/**',
        ' * Broken symbol: {@link DoesNotExist}',
        ' * Broken module symbol: {@link harness-mgr/contracts#NoSuchExport}',
        ' * @see MissingSymbol',
        ' * @see ./no-such-file.js',
        ' * @see ../docs/api.md#missing-anchor',
        ' * @see ../../outside-repo.md',
        ' * @returns {import(\'./types.js\').MissingType}',
        ' */',
        'export function scanStatus() { return { ok: true }; }',
      ].join('\n')
    );
    writeRel(
      dir,
      'types/api.d.ts',
      '/** Broken dts link: {@link GhostType} */\nexport declare function scanStatus(): void;\n'
    );
    writeRel(
      dir,
      'docs/api.md',
      [
        '# API',
        'See [broken file](./does-not-exist.md), [broken anchor](#no-such-section), [escape](../../escape.md), and [bad url](https://).',
      ].join('\n')
    );

    const badRes = validateApiJsDocAndDocLinks(dir);
    assert.equal(badRes.ok, false);
    const joined = badRes.errors.join('\n');
    assert.match(joined, /src\/api\.js:2:.*DoesNotExist/);
    assert.match(joined, /src\/api\.js:3:.*NoSuchExport/);
    assert.match(joined, /src\/api\.js:4:.*MissingSymbol/);
    assert.match(joined, /src\/api\.js:5:.*no-such-file\.js/);
    assert.match(joined, /src\/api\.js:6:.*missing-anchor/);
    assert.match(joined, /src\/api\.js:7:.*escapes repository root/);
    assert.match(joined, /src\/api\.js:8:.*MissingType/);
    assert.match(joined, /types\/api\.d\.ts:1:.*GhostType/);
    assert.match(joined, /docs\/api\.md:2:.*does-not-exist\.md/);
    assert.match(joined, /docs\/api\.md:2:.*no-such-section/);
    assert.match(joined, /docs\/api\.md:2:.*escapes repository root/);
    assert.match(joined, /docs\/api\.md:2:.*malformed URL/);
  } finally {
    rmTemp(dir);
  }
});

test('#835: npm run api:check (generate-api-docs.mjs --check) exits 1 on broken JSDoc {@link} or docs/api.md link', () => {
  const dir = makeTempRepo('hm-api-check-835-');
  try {
    for (const file of ['README.md', 'src/api.js', 'src/json-contracts.js', 'src/types.js', 'docs/api.md']) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, file), path.join(dir, file));
    }
    const run = () =>
      spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'generate-api-docs.mjs'), '--check', '--root', dir], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 15_000,
      });

    assert.equal(run().status, 0);

    // Inject a broken link in docs/api.md outside the generated reference markers
    const apiDocPath = path.join(dir, 'docs', 'api.md');
    fs.appendFileSync(apiDocPath, '\nSee [missing](./missing-guide.md).\n', 'utf8');
    const brokenDocRes = run();
    assert.equal(brokenDocRes.status, 1);
    assert.match(brokenDocRes.stderr, /missing-guide\.md/);

    // Restore docs/api.md and inject a broken {@link} inside an internal JSDoc comment in src/api.js
    fs.copyFileSync(path.join(REPO_ROOT, 'docs', 'api.md'), apiDocPath);
    const apiJsPath = path.join(dir, 'src', 'api.js');
    const origApiJs = fs.readFileSync(apiJsPath, 'utf8');
    fs.writeFileSync(apiJsPath, `/** Internal note {@link TotallyFakeSymbol}. */\n${origApiJs}`, 'utf8');
    const brokenJsDocRes = run();
    assert.equal(brokenJsDocRes.status, 1);
    assert.match(brokenJsDocRes.stderr, /TotallyFakeSymbol/);
  } finally {
    rmTemp(dir);
  }
});

test('#835: extractJsDocReferences preserves line numbers and skips fenced code blocks', () => {
  const refs = extractJsDocReferences([
    '/**',
    ' * Line 2 {@link Alpha|label}',
    ' * ```ts',
    ' * // {@link Skipped}',
    ' * ```',
    ' * @see Beta',
    ' */',
  ].join('\n'));
  assert.deepEqual(refs, [
    { kind: 'link', target: 'Alpha', line: 2 },
    { kind: 'see', target: 'Beta', line: 6 },
  ]);
});

// ---------------------------------------------------------------------------
// 2. Deterministic screenshot freshness verification
// ---------------------------------------------------------------------------

test('#835: renderScreenshotFrames is deterministic across COLORTERM/NO_COLOR envs and restores ANSI global state', () => {
  const origColor = isColorEnabled();
  const origTruecolor = getTruecolorOverride();
  const origIcons = getIconMode();
  const origTheme = getTheme()?.id || 'copper-slate';

  try {
    setColorEnabled(false);
    setTruecolorOverride(false);
    setIconMode('ascii');
    setTheme('nord');

    const run1 = renderScreenshotFrames({ version: '2.14.0' });
    const run2 = renderScreenshotFrames({ version: '2.14.0' });

    assert.equal(isColorEnabled(), false, 'must restore color state');
    assert.equal(getTruecolorOverride(), false, 'must restore truecolor override');
    assert.equal(getIconMode(), 'ascii', 'must restore icon mode');
    assert.equal(getTheme()?.id, 'nord', 'must restore theme');

    assert.equal(run1.ansiSha256, run2.ansiSha256);
    assert.equal(run1.frames.length, SCREENSHOT_FILES.length);
    for (let i = 0; i < run1.frames.length; i++) {
      assert.equal(run1.frames[i].ansi, run2.frames[i].ansi);
      assert.equal(run1.frames[i].ansiSha256, run2.frames[i].ansiSha256);
    }

    // Verify child processes with COLORTERM unset + NO_COLOR=1 vs COLORTERM=truecolor yield identical hashes
    const probe = 'import("./scripts/capture-screenshot.mjs").then((m) => process.stdout.write(m.renderScreenshotFrames({ version: "2.14.0" }).ansiSha256))';
    const baseEnv = { ...process.env };
    delete baseEnv.COLORTERM;
    delete baseEnv.WT_SESSION;
    const plainEnvRes = spawnSync(process.execPath, ['-e', probe], {
      cwd: REPO_ROOT,
      env: { ...baseEnv, COLORTERM: '', WT_SESSION: '', NO_COLOR: '1' },
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 30_000,
    });
    const tcEnvRes = spawnSync(process.execPath, ['-e', probe], {
      cwd: REPO_ROOT,
      env: { ...baseEnv, COLORTERM: 'truecolor', NO_COLOR: '' },
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 30_000,
    });
    assert.equal(plainEnvRes.status, 0, plainEnvRes.stderr);
    assert.equal(tcEnvRes.status, 0, tcEnvRes.stderr);
    assert.equal(plainEnvRes.stdout, run1.ansiSha256);
    assert.equal(tcEnvRes.stdout, run1.ansiSha256);

    // Changing version changes the rendered ANSI frame hash (catches unrefreshed release screenshots)
    const otherVer = renderScreenshotFrames({ version: '2.15.0' });
    assert.notEqual(otherVer.ansiSha256, run1.ansiSha256);
  } finally {
    setColorEnabled(origColor);
    setTruecolorOverride(origTruecolor);
    setIconMode(origIcons);
    setTheme(origTheme);
  }
});

test('#835: buildDeterministicRegistry insulates screenshot hashes from weekly radar star/push updates', () => {
  const base = {
    updatedAt: '2026-12-01',
    harnesses: [],
    apps: [{ id: 'app-zed', name: 'Zed', githubRepo: 'zed-industries/zed', stars: 60000, starDelta7d: 10, lastPushedAt: '2026-11-01', archived: false }],
    utilities: [{ id: 'util-other', name: 'Other', githubRepo: 'org/other', stars: 100, starDelta7d: 5, lastPushedAt: '2026-11-01', archived: false }],
    mcps: [],
    skills: [],
    lsps: [],
  };
  const mutated = structuredClone(base);
  mutated.updatedAt = '2027-01-15';
  mutated.apps[0].stars = 999999;
  mutated.apps[0].starDelta7d = 5000;
  mutated.apps[0].lastPushedAt = '2027-01-14';
  mutated.utilities[0].stars = 42000;
  mutated.utilities[0].archived = true;

  assert.deepEqual(buildDeterministicRegistry(base), buildDeterministicRegistry(mutated));
});

test('#835: live repository passes checkScreenshotsFreshness and capture-screenshot --check CLI', () => {
  const res = checkScreenshotsFreshness(REPO_ROOT);
  assert.equal(res.ok, true, res.errors.join('\n'));
  assert.equal(res.count, SCREENSHOT_FILES.length);

  const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'capture-screenshot.mjs'), '--check'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
  });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  assert.match(cli.stdout, /\[screenshots\] OK/);
});

test('#1359: crop only the extra viewport, preserving the entire 2x footer in RGB and RGBA', () => {
  const frame = { widthPx: 16, heightPx: 32, file: 'frame.png' };
  for (const channels of [3, 4]) {
    const stride = 32 * channels;
    const pixels = Buffer.alloc(stride * 80);
    pixels.fill(80, stride * 3, stride * 10);
    pixels.fill(180, stride * 60, stride * 64);
    pixels.copy(pixels, stride * 64, 0, stride * 16);
    const wrapped = encodeRawPng(32, 80, pixels, channels);
    const cropped = finishScreenshot(wrapped, frame);
    const decoded = decodePngPixels(readPngMetadata(cropped));
    assert.equal(decoded.width, 32);
    assert.equal(decoded.height, 64);
    assert.deepEqual(Buffer.from(decoded.pixels), pixels.subarray(0, stride * 64));
    assert.deepEqual(finishScreenshot(cropped, frame), cropped);
    assert.throws(() => finishScreenshot(wrapped, { ...frame, heightPx: 40 }), /repeated top strip/);
    assert.throws(() => finishScreenshot(wrapped, { ...frame, heightPx: 41 }), /undersized/);
    assert.throws(() => finishScreenshot(wrapped, { ...frame, widthPx: 15 }), /Invalid/);
  }
  assert.throws(() => finishScreenshot(VALID_PNG.subarray(0, 33), frame), /Invalid/);
});

test('#1359: matching ANSI and PNG hashes cannot hide a repeated title strip', () => {
  const dir = makeTempRepo('hm-shots-1359-');
  try {
    const version = '2.14.0';
    const repeats = [12, 16, 18, 40, 0, 0];
    for (const [i, file] of SCREENSHOT_FILES.entries()) {
      const channels = i % 2 ? 4 : 3;
      const stride = 32 * channels;
      const pixels = Buffer.alloc(stride * 128, 255);
      // A title stripe and a distinct footer. Leave equal flat margins.
      pixels.fill(50, 4 * stride + channels, 5 * stride - channels);
      pixels.fill(90, 80 * stride, 84 * stride);
      const size = repeats[i] * stride;
      pixels.copy(pixels, pixels.length - size, 0, size);
      writeRel(dir, path.join('docs', 'images', file), encodeRawPng(32, 128, pixels, channels));
    }
    const meta = buildScreenshotsMeta({ version, repoRoot: dir });
    writeRel(dir, SCREENSHOTS_META_REL, JSON.stringify(meta));
    const result = checkScreenshotsFreshness(dir, { version });
    assert.equal(result.ok, false);
    assert.equal(result.errors.length, 4, result.errors.join('\n'));
    for (const [i, error] of result.errors.entries()) {
      assert.ok(error.includes(SCREENSHOT_FILES[i]), error);
      assert.match(error, /repeated.*strip/);
      assert.ok(error.includes(`${repeats[i]} rows`), error);
    }
  } finally {
    rmTemp(dir);
  }
});

test('#835: checkScreenshotsFreshness fails on missing PNG, corrupt PNG, extra PNG, version drift, or stale hash', () => {
  const dir = makeTempRepo('hm-shots-835-');
  try {
    const version = '2.14.0';
    let meta;
    const seedValid = () => {
      writeRel(dir, 'package.json', JSON.stringify({ name: 'harness-mgr', version }));
      for (const file of SCREENSHOT_FILES) {
        writeRel(dir, path.join('docs', 'images', file), VALID_PNG);
      }
      meta = buildScreenshotsMeta({ version, repoRoot: dir });
      writeRel(dir, SCREENSHOTS_META_REL, `${JSON.stringify(meta, null, 2)}\n`);
    };

    seedValid();
    assert.equal(checkScreenshotsFreshness(dir).ok, true);

    // 1. Stale version in sidecar
    const staleVer = { ...meta, version: '2.13.0' };
    writeRel(dir, SCREENSHOTS_META_REL, JSON.stringify(staleVer));
    const verFail = checkScreenshotsFreshness(dir);
    assert.equal(verFail.ok, false);
    assert.match(verFail.errors.join('\n'), /version is "2\.13\.0", expected "2\.14\.0"/);

    // 2. Stale ansiSha256 for one screenshot
    seedValid();
    const staleHash = structuredClone(meta);
    staleHash.screenshots['screenshot-discover.png'].ansiSha256 = '0'.repeat(64);
    writeRel(dir, SCREENSHOTS_META_REL, JSON.stringify(staleHash));
    const hashFail = checkScreenshotsFreshness(dir);
    assert.equal(hashFail.ok, false);
    assert.match(hashFail.errors.join('\n'), /screenshot-discover\.png.*ansiSha256 is stale/);

    // 2b. Modified PNG bytes mismatching recorded pngSha256
    seedValid();
    writeRel(dir, path.join('docs', 'images', 'screenshot-installed.png'), Buffer.concat([VALID_PNG, Buffer.from('extra')]));
    const pngHashFail = checkScreenshotsFreshness(dir);
    assert.equal(pngHashFail.ok, false);
    assert.match(pngHashFail.errors.join('\n'), /screenshot-installed\.png.*pngSha256/);

    // 2c. Missing pngSha256 field in sidecar is rejected
    seedValid();
    const missingPngHash = structuredClone(meta);
    delete missingPngHash.screenshots['screenshot-installed.png'].pngSha256;
    writeRel(dir, SCREENSHOTS_META_REL, JSON.stringify(missingPngHash));
    const missingPngHashFail = checkScreenshotsFreshness(dir);
    assert.equal(missingPngHashFail.ok, false);
    assert.match(missingPngHashFail.errors.join('\n'), /missing a valid pngSha256/);

    // 3. Corrupt PNG header
    seedValid();
    writeRel(dir, path.join('docs', 'images', 'screenshot-themes.png'), Buffer.from('not-a-png-file'));
    const pngFail = checkScreenshotsFreshness(dir);
    assert.equal(pngFail.ok, false);
    assert.match(pngFail.errors.join('\n'), /screenshot-themes\.png.*valid PNG header/);

    // 4. Missing PNG
    seedValid();
    fs.unlinkSync(path.join(dir, 'docs', 'images', 'screenshot-installed.png'));
    const missingFail = checkScreenshotsFreshness(dir);
    assert.equal(missingFail.ok, false);
    assert.match(missingFail.errors.join('\n'), /missing docs\/images\/screenshot-installed\.png/);

    // 5. Unexpected untracked screenshot-*.png
    seedValid();
    writeRel(dir, path.join('docs', 'images', 'screenshot-orphan.png'), VALID_PNG);
    const extraFail = checkScreenshotsFreshness(dir);
    assert.equal(extraFail.ok, false);
    assert.match(extraFail.errors.join('\n'), /unexpected screenshot.*screenshot-orphan\.png/);
  } finally {
    rmTemp(dir);
  }
});

// ---------------------------------------------------------------------------
// 3. Narrative-doc version and dynamic-count tripwires
// ---------------------------------------------------------------------------

test('#835: live repository passes narrative-doc freshness tripwires with live repo counts', () => {
  const counts = getLiveRepoCounts(REPO_ROOT);
  assert.ok(counts.catalogEntries >= 100);
  assert.ok(counts.harnesses >= 15);
  assert.ok(counts.desktopApps >= 20);
  assert.ok(counts.themes >= 15);
  assert.ok(counts.workflows >= 20);
  assert.ok(counts.cliCommands >= 30);

  const res = checkNarrativeDocFreshness(REPO_ROOT);
  assert.equal(res.ok, true, res.errors.join('\n'));
  assert.ok(res.checkedFiles >= 10);
  assert.ok(res.countChecks >= 5);
  assert.ok(res.previousVersion, 'expected CHANGELOG.md to yield a previous release version');
});

test('#835: narrative-doc tripwires catch stale previous versions and drifted dynamic counts', () => {
  const changelog = [
    '# Changelog',
    '## [Unreleased]',
    '## [2.14.0] - 2026-12-13',
    '- Current',
    '## [2.13.0] - 2026-12-12',
    '- Previous',
  ].join('\n');
  assert.deepEqual(extractChangelogVersions(changelog), ['2.14.0', '2.13.0']);
  assert.equal(extractPreviousReleaseVersion(changelog, '2.14.0'), '2.13.0');
  // Mid-cycle fallback before 2.15.0 has its own heading in CHANGELOG.md
  assert.equal(extractPreviousReleaseVersion(changelog, '2.15.0'), '2.14.0');

  const dir = makeTempRepo('hm-narrative-835-');
  try {
    writeRel(dir, 'package.json', JSON.stringify({ name: 'harness-mgr', version: '2.14.0' }));
    writeRel(dir, 'CHANGELOG.md', changelog);
    writeRel(
      dir,
      'catalog/registry.json',
      JSON.stringify({ harnesses: [{}], apps: [{}, {}], utilities: [], mcps: [], skills: [], lsps: [] })
    );
    writeRel(dir, '.github/workflows/ci.yml', 'name: CI\n');
    writeRel(dir, '.github/workflows/release.yml', 'name: Release\n');

    const liveCounts = {
      catalogEntries: 116,
      harnesses: 18,
      tier1Harnesses: 5,
      desktopApps: 24,
      themes: 17,
      workflows: 2,
      workflowFiles: ['ci.yml', 'release.yml'],
      cliCommands: 2,
      cliCommandNames: ['status', 'doctor'],
    };

    // Seed clean narrative docs (including allowed historical mentions)
    writeRel(
      dir,
      'README.md',
      [
        '# Harness Manager',
        'Claude Code, OpenAI Codex, Cursor, OpenCode, Gemini CLI, and 13 more.',
        'Detects 18 coding CLIs and 24 companion desktop apps.',
      ].join('\n')
    );
    writeRel(
      dir,
      'ROADMAP.md',
      [
        '# Roadmap',
        '### v2.13.0: Historical shipped section (must be ignored)',
        '- Shipped 96-entry catalog in v2.13.0.',
        '## Planned Milestones (Post-`v2.14.0`)',
        'Track open issues.',
      ].join('\n')
    );
    writeRel(
      dir,
      'docs/install.md',
      [
        '# Install',
        'Since `v2.13.0`, historical note is allowed.',
        'npm install -g https://github.com/littledog-inds/harness-mgr/archive/refs/tags/v2.14.0.tar.gz',
      ].join('\n')
    );
    writeRel(
      dir,
      'docs/tui-guide.md',
      'Offline-first 116-entry catalog and 17 built-in dark and light themes.\n'
    );
    writeRel(
      dir,
      'docs/ci.md',
      [
        '## Workflows',
        '| Workflow | Trigger |',
        '|---|---|',
        '| [`ci.yml`](../.github/workflows/ci.yml) | PR |',
        '| [`release.yml`](../.github/workflows/release.yml) | Tag |',
      ].join('\n')
    );
    writeRel(dir, 'docs/cli-reference.md', '| `hm status` | Status |\n| `hm doctor` | Doctor |\n');

    const passRes = checkNarrativeDocFreshness(dir, { liveCounts });
    assert.equal(passRes.ok, true, passRes.errors.join('\n'));

    // Now introduce every kind of narrative drift
    writeRel(
      dir,
      'README.md',
      [
        '# Harness Manager',
        'Claude Code, OpenAI Codex, Cursor, OpenCode, Gemini CLI, and 12 more.',
        'Detects 17 coding CLIs and 20 companion desktop apps across 5 GitHub Actions workflows and 99 CLI commands.',
        'Upgrade to v2.13.0 before running tests.',
      ].join('\n')
    );
    writeRel(
      dir,
      'ROADMAP.md',
      [
        '# Roadmap',
        '## Planned Milestones (Post-`v2.13.0`)',
      ].join('\n')
    );
    writeRel(
      dir,
      'docs/install.md',
      'npm install -g https://github.com/littledog-inds/harness-mgr/archive/refs/tags/v2.13.0.tar.gz\n'
    );
    writeRel(
      dir,
      'docs/tui-guide.md',
      'Offline-first 96-entry catalog and 15 built-in dark themes.\n'
    );
    writeRel(
      dir,
      'docs/ci.md',
      [
        '## Workflows',
        '| Workflow | Trigger |',
        '|---|---|',
        '| [`ci.yml`](../.github/workflows/ci.yml) | PR |',
        '| [`ghost.yml`](../.github/workflows/ghost.yml) | PR |',
      ].join('\n')
    );
    writeRel(dir, 'docs/cli-reference.md', '| `hm status` | Status |\n');

    const failRes = checkNarrativeDocFreshness(dir, { liveCounts });
    assert.equal(failRes.ok, false);
    const out = failRes.errors.join('\n');
    assert.match(out, /README\.md:2.*5 \+ 12 \(17\) CLIs.*18/);
    assert.match(out, /README\.md:3.*17 coding CLIs.*18/);
    assert.match(out, /README\.md:3.*20 companion desktop apps.*24/);
    assert.match(out, /README\.md:3.*5 workflows.*2/);
    assert.match(out, /README\.md:3.*99 CLI commands.*2/);
    assert.match(out, /README\.md:4.*stale previous version "2\.13\.0"/);
    assert.match(out, /ROADMAP\.md:2.*stale previous version "2\.13\.0"/);
    assert.match(out, /ROADMAP\.md:2.*Planned Milestones.*v2\.13\.0/);
    assert.match(out, /docs\/install\.md:1.*v2\.13\.0/);
    assert.match(out, /docs\/tui-guide\.md:1.*96 catalog entries.*116/);
    assert.match(out, /docs\/tui-guide\.md:1.*15 built-in themes.*17/);
    assert.match(out, /docs\/ci\.md Workflows table is missing release\.yml/);
    assert.match(out, /docs\/ci\.md Workflows table lists removed workflow\(s\) ghost\.yml/);
    assert.match(out, /docs\/cli-reference\.md is missing CLI command\(s\): doctor/);
  } finally {
    rmTemp(dir);
  }
});
