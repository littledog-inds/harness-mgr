#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SEMVER_RE,
  isDirectRun,
  parseRepoSlugFromPackage,
} from './extract-release-notes.mjs';
import { isValidIsoDate, parseTopChangelogRelease } from './check-release.mjs';
import { getWinZipFilename } from './build-windows-zip.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const PACKAGE_IDENTIFIER = 'LittleDogInds.HarnessManager';
export const MANIFEST_VERSION = '1.6.0';
export const DEFAULT_REPO_SLUG = 'littledog-inds/harness-mgr';
export const SHA256_PLACEHOLDER = '<SHA256_PLACEHOLDER>';
export const SHA256_RE = /^[0-9a-f]{64}$/i;

export const WINGET_MANIFEST_FILENAMES = Object.freeze({
  version: `${PACKAGE_IDENTIFIER}.yaml`,
  locale: `${PACKAGE_IDENTIFIER}.locale.en-US.yaml`,
  installer: `${PACKAGE_IDENTIFIER}.installer.yaml`,
});

const REPO_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ZIP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.zip$/;
const RELATIVE_EXE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*\.exe$/i;
const YAML_INJECTION_RE = /[\r\n\0\x00-\x1f\x7f"':#`]/;

function assertNoYamlControlChars(value, label) {
  if (/[\r\n\0\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`Invalid ${label}: contains disallowed control or newline characters.`);
  }
}

/**
 * Validate a strict SemVer string (without leading `v`).
 *
 * @param {unknown} raw
 * @param {string} [label]
 * @returns {string}
 */
export function assertValidSemver(raw, label = 'version') {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${label}: expected a string.`);
  }
  assertNoYamlControlChars(raw, label);
  if (YAML_INJECTION_RE.test(raw) || raw !== raw.trim() || !SEMVER_RE.test(raw)) {
    throw new Error(`Invalid ${label} "${raw}": expected strict semver (e.g. 2.9.1).`);
  }
  return raw;
}

/**
 * Validate a strict calendar ISO date (`YYYY-MM-DD`).
 *
 * @param {unknown} raw
 * @param {string} [label]
 * @returns {string}
 */
export function assertValidReleaseDate(raw, label = 'releaseDate') {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${label}: expected YYYY-MM-DD string.`);
  }
  assertNoYamlControlChars(raw, label);
  if (raw !== raw.trim() || !isValidIsoDate(raw)) {
    throw new Error(`Invalid ${label} "${raw}": expected valid calendar ISO date YYYY-MM-DD.`);
  }
  return raw;
}

/**
 * Validate a 64-character hex SHA-256 digest and normalize to uppercase (WinGet convention).
 *
 * @param {unknown} raw
 * @param {string} [label]
 * @returns {string}
 */
export function assertValidSha256(raw, label = 'sha256') {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${label}: expected a 64-character hex string.`);
  }
  assertNoYamlControlChars(raw, label);
  if (raw !== raw.trim() || !SHA256_RE.test(raw)) {
    throw new Error(`Invalid ${label} "${raw}": expected 64 hexadecimal characters.`);
  }
  return raw.toUpperCase();
}

/**
 * Validate a GitHub `owner/repo` slug.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function assertValidRepoSlug(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Invalid repoSlug: expected "owner/repo".');
  }
  assertNoYamlControlChars(raw, 'repoSlug');
  if (YAML_INJECTION_RE.test(raw) || raw !== raw.trim() || !REPO_SLUG_RE.test(raw) || raw.includes('..')) {
    throw new Error(`Invalid repoSlug "${raw}": expected "owner/repo".`);
  }
  const [owner, repo] = raw.split('/');
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new Error(`Invalid repoSlug "${raw}": dot segments are not allowed.`);
  }
  return raw;
}

/**
 * Validate a safe relative `.exe` entry point inside the portable zip for WinGet.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function assertValidNestedRelativeExe(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Invalid nestedRelativeFilePath: expected a relative .exe path.');
  }
  assertNoYamlControlChars(raw, 'nestedRelativeFilePath');
  if (
    raw !== raw.trim() ||
    raw.includes('..') ||
    raw.includes('\\') ||
    raw.includes('//') ||
    !RELATIVE_EXE_RE.test(raw)
  ) {
    throw new Error(
      `Invalid nestedRelativeFilePath "${raw}": expected a safe relative .exe path (e.g. hm.exe).`
    );
  }
  return raw;
}

// Published releases before v2.15 have only the manual portable assets.
// Include v2.15 prereleases in the new layout.
function getInstallerFilename(version, arch) {
  const [major, minor] = assertValidSemver(version).split('.').map(Number);
  const channel = major > 2 || (major === 2 && minor >= 15) ? 'winget' : 'win';
  return getWinZipFilename(version, arch, channel);
}

// Prereleases use the runtime minimum of their target release.
function getMinimumNodeVersion(version) {
  const [major, minor, patch] = version.split('-', 1)[0].split('.').map(Number);
  if (major >= 3) return '24.11.0';
  if (major === 2 && (minor > 17 || (minor === 17 && patch >= 1))) return '22.0.0';
  return '20.0.0';
}

/**
 * Build the canonical GitHub Release `.zip` URL for a Windows architecture.
 *
 * @param {string} version
 * @param {'x64' | 'arm64'} arch
 * @param {string} [repoSlug]
 * @returns {string}
 */
export function buildInstallerUrl(version, arch, repoSlug = DEFAULT_REPO_SLUG) {
  const safeVersion = assertValidSemver(version, 'version');
  const safeRepo = assertValidRepoSlug(repoSlug);
  const filename = getInstallerFilename(safeVersion, arch);
  return `https://github.com/${safeRepo}/releases/download/v${safeVersion}/${filename}`;
}

/**
 * Strictly validate an HTTPS GitHub Release `.zip` URL for a given version and repo.
 *
 * @param {unknown} raw
 * @param {{ version: string, repoSlug: string, expectedZipName?: string }} context
 * @returns {string}
 */
export function assertValidInstallerUrl(raw, { version, repoSlug, expectedZipName }) {
  if (typeof raw !== 'string') {
    throw new Error('Invalid installerUrl: expected an HTTPS GitHub URL string.');
  }
  assertNoYamlControlChars(raw, 'installerUrl');
  if (raw !== raw.trim() || /\s/.test(raw) || /["'`#]/.test(raw)) {
    throw new Error(`Invalid installerUrl "${raw}": disallowed whitespace or YAML characters.`);
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid installerUrl "${raw}": malformed URL.`);
  }

  if (parsed.protocol !== 'https:' || parsed.origin !== 'https://github.com') {
    throw new Error(`Invalid installerUrl "${raw}": must use https://github.com.`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      `Invalid installerUrl "${raw}": credentials, query strings, and fragments are not allowed.`
    );
  }
  if (parsed.href !== raw) {
    throw new Error(`Invalid installerUrl "${raw}": URL must be normalized.`);
  }

  const expectedPrefix = `/${repoSlug}/releases/download/v${version}/`;
  if (!parsed.pathname.startsWith(expectedPrefix)) {
    throw new Error(
      `Invalid installerUrl "${raw}": pathname must start with "${expectedPrefix}".`
    );
  }

  const assetName = parsed.pathname.slice(expectedPrefix.length);
  if (assetName.includes('/') || !ZIP_NAME_RE.test(assetName) || assetName.includes('..')) {
    throw new Error(`Invalid installerUrl "${raw}": asset filename must be a safe .zip basename.`);
  }

  if (expectedZipName !== undefined && assetName !== expectedZipName) {
    throw new Error(
      `Invalid installerUrl "${raw}": asset filename "${assetName}" does not match expected "${expectedZipName}".`
    );
  }

  return raw;
}

/**
 * Parse a `SHA256SUMS.txt` file and extract the uppercase SHA-256 digests for the
 * WinGet installer assets matching `version`.
 *
 * @param {string} checksumsText
 * @param {string} version
 * @returns {{ sha256X64: string, sha256Arm64: string }}
 */
export function parseChecksumsForWinZips(checksumsText, version) {
  const safeVersion = assertValidSemver(version, 'version');
  const x64Name = getInstallerFilename(safeVersion, 'x64');
  const arm64Name = getInstallerFilename(safeVersion, 'arm64');

  const lines = String(checksumsText || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');

  const hashes = new Map();
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line);
    if (!match) continue;
    const digest = match[1].toUpperCase();
    const basename = path.posix.basename(match[2].replace(/\\/g, '/'));
    if (hashes.has(basename) && hashes.get(basename) !== digest) {
      throw new Error(`Conflicting SHA-256 entries for "${basename}" in checksums file.`);
    }
    hashes.set(basename, digest);
  }

  const sha256X64 = hashes.get(x64Name);
  const sha256Arm64 = hashes.get(arm64Name);
  if (!sha256X64) {
    throw new Error(`Missing SHA-256 entry for "${x64Name}" in checksums file.`);
  }
  if (!sha256Arm64) {
    throw new Error(`Missing SHA-256 entry for "${arm64Name}" in checksums file.`);
  }

  return { sha256X64, sha256Arm64 };
}

/**
 * Render all three synchronized WinGet 1.6 manifests deterministically with LF endings
 * and zero `<SHA256_PLACEHOLDER>` tokens.
 *
 * @param {{
 *   version: string,
 *   releaseDate: string,
 *   sha256X64: string,
 *   sha256Arm64: string,
 *   repoSlug?: string,
 *   x64Url?: string,
 *   arm64Url?: string,
 *   nestedRelativeFilePath?: string,
 * }} options
 */
export function renderWingetManifests(options) {
  if (!options || typeof options !== 'object') {
    throw new Error('renderWingetManifests requires an options object.');
  }

  const version = assertValidSemver(options.version, 'version');
  const releaseDate = assertValidReleaseDate(options.releaseDate, 'releaseDate');
  const sha256X64 = assertValidSha256(options.sha256X64, 'sha256X64');
  const sha256Arm64 = assertValidSha256(options.sha256Arm64, 'sha256Arm64');
  if (sha256X64 === sha256Arm64) {
    throw new Error(
      'Invalid checksums: sha256X64 and sha256Arm64 must be distinct digests for their respective architecture archives.'
    );
  }
  const repoSlug = assertValidRepoSlug(
    options.repoSlug === undefined ? DEFAULT_REPO_SLUG : options.repoSlug
  );
  const [publisher] = repoSlug.split('/');
  const nestedRelativeFilePath = assertValidNestedRelativeExe(
    options.nestedRelativeFilePath === undefined ? 'hm.exe' : options.nestedRelativeFilePath
  );

  const expectedX64Name = getInstallerFilename(version, 'x64');
  const expectedArm64Name = getInstallerFilename(version, 'arm64');

  const x64Url =
    options.x64Url === undefined
      ? buildInstallerUrl(version, 'x64', repoSlug)
      : assertValidInstallerUrl(options.x64Url, {
          version,
          repoSlug,
          expectedZipName: expectedX64Name,
        });

  const arm64Url =
    options.arm64Url === undefined
      ? buildInstallerUrl(version, 'arm64', repoSlug)
      : assertValidInstallerUrl(options.arm64Url, {
          version,
          repoSlug,
          expectedZipName: expectedArm64Name,
        });

  const versionYaml = [
    `# yaml-language-server: $schema=https://aka.ms/winget-manifest.version.${MANIFEST_VERSION}.schema.json`,
    '',
    `PackageIdentifier: ${PACKAGE_IDENTIFIER}`,
    `PackageVersion: ${version}`,
    'DefaultLocale: en-US',
    'ManifestType: version',
    `ManifestVersion: ${MANIFEST_VERSION}`,
    '',
  ].join('\n');

  const localeYaml = [
    `# yaml-language-server: $schema=https://aka.ms/winget-manifest.defaultLocale.${MANIFEST_VERSION}.schema.json`,
    '',
    `PackageIdentifier: ${PACKAGE_IDENTIFIER}`,
    `PackageVersion: ${version}`,
    'PackageLocale: en-US',
    `Publisher: ${publisher}`,
    `PublisherUrl: https://github.com/${publisher}`,
    `PublisherSupportUrl: https://github.com/${repoSlug}/issues`,
    'PackageName: Harness Manager',
    `PackageUrl: https://github.com/${repoSlug}`,
    'License: MIT',
    `LicenseUrl: https://github.com/${repoSlug}/blob/main/LICENSE`,
    'Copyright: Copyright (c) 2026 harness-mgr contributors',
    'ShortDescription: Take control of your AI coding setup. Discover, install, inspect, update, fix, and back up coding agents, configs, MCPs, skills, hooks, and LSPs from one TUI/CLI.',
    'Description: |-',
    '  Harness Manager (hm) is a zero-dependency Node.js terminal UI and CLI for Windows, macOS, WSL, and Linux',
    '  that tracks installed AI coding harnesses, checks versions, resolves duplicate or off-PATH installs,',
    '  detects architecture mismatches, audits MCP/Skills/Hooks/LSP ecosystems, and inspects WSL2 without waking',
    '  stopped distros.',
    'Moniker: hm',
    'Tags:',
    '  - ai',
    '  - cli',
    '  - tui',
    '  - harness',
    '  - developer-tools',
    '  - terminal',
    '  - wsl',
    '  - claude',
    '  - codex',
    '  - opencode',
    '  - nodejs',
    `ReleaseNotesUrl: https://github.com/${repoSlug}/releases/tag/v${version}`,
    'Documentations:',
    '  - DocumentLabel: README',
    `    DocumentUrl: https://github.com/${repoSlug}#readme`,
    'ManifestType: defaultLocale',
    `ManifestVersion: ${MANIFEST_VERSION}`,
    '',
  ].join('\n');

  const installerYaml = [
    `# yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.${MANIFEST_VERSION}.schema.json`,
    '',
    `PackageIdentifier: ${PACKAGE_IDENTIFIER}`,
    `PackageVersion: ${version}`,
    'InstallerLocale: en-US',
    'Platform:',
    '  - Windows.Desktop',
    'MinimumOSVersion: 10.0.17763.0',
    'InstallerType: zip',
    'NestedInstallerType: portable',
    'NestedInstallerFiles:',
    `  - RelativeFilePath: ${nestedRelativeFilePath}`,
    '    PortableCommandAlias: hm',
    'Dependencies:',
    '  PackageDependencies:',
    '    - PackageIdentifier: OpenJS.NodeJS.LTS',
    `      MinimumVersion: ${getMinimumNodeVersion(version)}`,
    'UpgradeBehavior: install',
    'Commands:',
    '  - hm',
    `ReleaseDate: ${releaseDate}`,
    'Installers:',
    '  - Architecture: x64',
    `    InstallerUrl: ${x64Url}`,
    `    InstallerSha256: ${sha256X64}`,
    '  - Architecture: arm64',
    '    MinimumOSVersion: 10.0.22621.0',
    `    InstallerUrl: ${arm64Url}`,
    `    InstallerSha256: ${sha256Arm64}`,
    'ManifestType: installer',
    `ManifestVersion: ${MANIFEST_VERSION}`,
    '',
  ].join('\n');

  const files = {
    [WINGET_MANIFEST_FILENAMES.version]: versionYaml,
    [WINGET_MANIFEST_FILENAMES.locale]: localeYaml,
    [WINGET_MANIFEST_FILENAMES.installer]: installerYaml,
  };

  for (const [name, content] of Object.entries(files)) {
    if (content.includes(SHA256_PLACEHOLDER)) {
      throw new Error(`Internal error: placeholder remained in rendered manifest "${name}".`);
    }
  }

  return {
    versionYaml,
    localeYaml,
    installerYaml,
    files,
    metadata: {
      packageIdentifier: PACKAGE_IDENTIFIER,
      manifestVersion: MANIFEST_VERSION,
      version,
      releaseDate,
      repoSlug,
      x64Url,
      arm64Url,
      sha256X64,
      sha256Arm64,
    },
  };
}

/**
 * Render and write (or `--check` verify) the 3 WinGet manifest files in `outDir`.
 *
 * @param {{
 *   version: string,
 *   releaseDate: string,
 *   sha256X64: string,
 *   sha256Arm64: string,
 *   repoSlug?: string,
 *   x64Url?: string,
 *   arm64Url?: string,
 *   nestedRelativeFilePath?: string,
 *   outDir?: string,
 *   check?: boolean,
 * }} options
 */
export function updateWingetManifests(options) {
  const rendered = renderWingetManifests(options);
  const outDir = path.resolve(
    options.outDir || path.join(REPO_ROOT, 'packaging', 'winget', 'manifests')
  );

  if (options.check) {
    const mismatches = [];
    for (const [filename, expected] of Object.entries(rendered.files)) {
      const targetPath = path.join(outDir, filename);
      if (!fs.existsSync(targetPath)) {
        mismatches.push(`${filename}: file not found`);
        continue;
      }
      const actual = fs.readFileSync(targetPath, 'utf8').replace(/\r\n/g, '\n');
      if (actual !== expected) {
        mismatches.push(`${filename}: content differs from rendered manifest`);
      }
    }
    return { ok: mismatches.length === 0, outDir, mismatches, ...rendered };
  }

  fs.mkdirSync(outDir, { recursive: true });
  const writtenPaths = [];
  for (const [filename, content] of Object.entries(rendered.files)) {
    const targetPath = path.join(outDir, filename);
    fs.writeFileSync(targetPath, content, 'utf8');
    writtenPaths.push(targetPath);
  }

  return { ok: true, outDir, writtenPaths, mismatches: [], ...rendered };
}

export function formatUsage() {
  return [
    'Usage:',
    '  node scripts/update-winget-manifests.mjs (--sha256-x64 <64-hex> --sha256-arm64 <64-hex> | --checksums <SHA256SUMS.txt>) [options]',
    '',
    'Options:',
    '  --version <X.Y.Z>           Release semver version (default: package.json version)',
    '  --release-date <YYYY-MM-DD> Release ISO date (default: CHANGELOG.md top entry or UTC today)',
    '  --sha256-x64 <64-hex>       SHA-256 hex digest for the x64 installer zip',
    '  --sha256-arm64 <64-hex>     SHA-256 hex digest for the arm64 installer zip',
    '  --checksums <path>          Read x64 and arm64 SHA-256 digests from SHA256SUMS.txt',
    '  --repo <owner/repo>         GitHub repository slug (default: from package.json)',
    '  --x64-url <https://...>     Override x64 GitHub Release URL',
    '  --arm64-url <https://...>   Override arm64 GitHub Release URL',
    '  --out-dir <path>            Output directory (default: packaging/winget/manifests)',
    '  --check                     Verify manifests in --out-dir match rendered output without writing',
    '  -h, --help                  Show this help message',
  ].join('\n');
}

/**
 * Parse CLI arguments for `update-winget-manifests.mjs`.
 *
 * @param {string[]} [argv]
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    version: null,
    releaseDate: null,
    sha256X64: null,
    sha256Arm64: null,
    checksums: null,
    repo: null,
    x64Url: null,
    arm64Url: null,
    outDir: null,
    check: false,
    help: false,
  };

  const valueFlags = new Map([
    ['--version', 'version'],
    ['--release-date', 'releaseDate'],
    ['--sha256-x64', 'sha256X64'],
    ['--sha256-arm64', 'sha256Arm64'],
    ['--checksums', 'checksums'],
    ['--repo', 'repo'],
    ['--x64-url', 'x64Url'],
    ['--arm64-url', 'arm64Url'],
    ['--out-dir', 'outDir'],
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--check') {
      opts.check = true;
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : null;

    if (valueFlags.has(flag)) {
      const val = inlineVal !== null ? inlineVal : argv[++i];
      if (typeof val !== 'string' || !val.trim() || (inlineVal === null && val.startsWith('-'))) {
        return { ...opts, error: `Option "${flag}" requires a value.` };
      }
      opts[valueFlags.get(flag)] = val;
      continue;
    }

    return { ...opts, error: `Unknown argument "${arg}". Run with --help for usage.` };
  }

  if (!opts.help && opts.checksums && (opts.sha256X64 || opts.sha256Arm64)) {
    return {
      ...opts,
      error: 'Conflicting options: --checksums cannot be combined with --sha256-x64 or --sha256-arm64.',
    };
  }

  return { ...opts, error: null };
}

function readPackageJson(repoRoot) {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

function resolveDefaultReleaseDate(repoRoot, targetVersion) {
  try {
    const changelog = fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8');
    const top = parseTopChangelogRelease(changelog);
    if (top.found && top.version === targetVersion && top.date && isValidIsoDate(top.date)) {
      return top.date;
    }
  } catch {
    // Fallback to UTC date below
  }
  return new Date().toISOString().slice(0, 10);
}

function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.error) {
    console.error(`[update-winget-manifests] Error: ${cli.error}`);
    process.exit(2);
  }
  if (cli.help) {
    console.log(formatUsage());
    process.exit(0);
  }

  const pkg = readPackageJson(REPO_ROOT);
  const version = cli.version ?? pkg?.version;
  if (!version) {
    console.error(
      '[update-winget-manifests] Error: --version was not provided and package.json version could not be read.'
    );
    process.exit(1);
  }

  let sha256X64 = cli.sha256X64;
  let sha256Arm64 = cli.sha256Arm64;

  if (cli.checksums) {
    try {
      const checksumsText = fs.readFileSync(path.resolve(cli.checksums), 'utf8');
      const parsed = parseChecksumsForWinZips(checksumsText, version);
      sha256X64 = cli.sha256X64 ?? parsed.sha256X64;
      sha256Arm64 = cli.sha256Arm64 ?? parsed.sha256Arm64;
    } catch (err) {
      console.error(`[update-winget-manifests] Error: ${err.message}`);
      process.exit(1);
    }
  }

  if (!sha256X64 || !sha256Arm64) {
    console.error(
      '[update-winget-manifests] Error: provide both --sha256-x64 and --sha256-arm64, or --checksums.'
    );
    process.exit(2);
  }

  const repoSlug = cli.repo ?? parseRepoSlugFromPackage(pkg);
  const releaseDate = cli.releaseDate ?? resolveDefaultReleaseDate(REPO_ROOT, version);

  let result;
  try {
    result = updateWingetManifests({
      version,
      releaseDate,
      sha256X64,
      sha256Arm64,
      repoSlug,
      x64Url: cli.x64Url ?? undefined,
      arm64Url: cli.arm64Url ?? undefined,
      outDir: cli.outDir ?? undefined,
      check: cli.check,
    });
  } catch (err) {
    console.error(`[update-winget-manifests] Error: ${err.message}`);
    process.exit(1);
  }

  if (!result.ok) {
    console.error('[update-winget-manifests] Manifest check failed:');
    for (const m of result.mismatches) {
      console.error(`  - ${m}`);
    }
    process.exit(1);
  }

  if (cli.check) {
    console.log(
      `[update-winget-manifests] OK: 3 manifests in ${result.outDir} match v${result.metadata.version}`
    );
  } else {
    console.log(
      `[update-winget-manifests] Wrote 3 WinGet manifests for v${result.metadata.version} to ${result.outDir}`
    );
  }
}

if (isDirectRun(process.argv[1], __filename)) {
  main();
}
