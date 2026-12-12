#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  SEMVER_RE,
  isDirectRun,
  parseRepoSlugFromPackage,
} from './extract-release-notes.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_REPO_SLUG = 'littledog-inds/harness-mgr';
export const FORMULA_DESC = 'TUI and CLI to diagnose, update, and manage AI coding tools';
export const SHA256_RE = /^[0-9a-f]{64}$/i;

const REPO_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TARBALL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.tgz$/;
const RUBY_STRING_INJECTION_RE = /["'\\#\r\n\0`$\x00-\x1f\x7f]/;
const NUMERIC_ID_RE = /^(?:0|[1-9]\d*)$/;

/**
 * Reject characters that could break out of or interpolate inside a Ruby double-quoted string.
 *
 * @param {string} value
 * @param {string} label
 */
function assertNoRubyStringInjection(value, label) {
  if (RUBY_STRING_INJECTION_RE.test(value)) {
    throw new Error(`Invalid ${label}: contains disallowed Ruby string or control characters.`);
  }
}

/**
 * @param {unknown} raw
 * @param {string} [label]
 * @returns {string}
 */
export function assertValidSemver(raw, label = 'version') {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${label}: expected a string.`);
  }
  assertNoRubyStringInjection(raw, label);
  if (raw !== raw.trim() || !SEMVER_RE.test(raw)) {
    throw new Error(`Invalid ${label} "${raw}": expected strict semver (e.g. 2.8.1).`);
  }
  return raw;
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
export function assertValidRepoSlug(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Invalid repoSlug: expected "owner/repo".');
  }
  assertNoRubyStringInjection(raw, 'repoSlug');
  if (raw !== raw.trim() || !REPO_SLUG_RE.test(raw) || raw.includes('..')) {
    throw new Error(`Invalid repoSlug "${raw}": expected "owner/repo".`);
  }
  const [owner, repo] = raw.split('/');
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new Error(`Invalid repoSlug "${raw}": dot segments are not allowed.`);
  }
  return raw;
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
export function assertValidTarballName(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Invalid tarballName: expected a .tgz filename.');
  }
  assertNoRubyStringInjection(raw, 'tarballName');
  if (raw !== raw.trim() || !TARBALL_NAME_RE.test(raw) || raw.includes('..')) {
    throw new Error(`Invalid tarballName "${raw}": expected safe basename ending in .tgz.`);
  }
  return raw;
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
export function assertValidSha256(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Invalid sha256: expected a 64-character hex string.');
  }
  assertNoRubyStringInjection(raw, 'sha256');
  if (raw !== raw.trim() || !SHA256_RE.test(raw)) {
    throw new Error(`Invalid sha256 "${raw}": expected 64 hexadecimal characters.`);
  }
  return raw.toLowerCase();
}

/**
 * Build the canonical GitHub Release tarball URL for a version.
 *
 * @param {string} version
 * @param {string} [repoSlug]
 * @param {string} [tarballName]
 * @returns {string}
 */
export function buildTarballUrl(version, repoSlug = DEFAULT_REPO_SLUG, tarballName) {
  const safeVersion = assertValidSemver(version, 'version');
  const safeRepo = assertValidRepoSlug(repoSlug);
  const safeTarball = assertValidTarballName(tarballName ?? `harness-mgr-${safeVersion}.tgz`);
  return `https://github.com/${safeRepo}/releases/download/v${safeVersion}/${safeTarball}`;
}

/**
 * Validate that `tarballUrl` is a strict HTTPS GitHub Release `.tgz` URL matching
 * the expected repository and tag version, with no credentials, query, hash, or injection chars.
 *
 * @param {unknown} raw
 * @param {{ version: string, repoSlug: string, tarballName?: string }} context
 * @returns {string}
 */
export function assertValidTarballUrl(raw, { version, repoSlug, tarballName }) {
  if (typeof raw !== 'string') {
    throw new Error('Invalid tarballUrl: expected an HTTPS GitHub URL string.');
  }
  assertNoRubyStringInjection(raw, 'tarballUrl');
  if (raw !== raw.trim() || /\s/.test(raw)) {
    throw new Error(`Invalid tarballUrl "${raw}": whitespace is not allowed.`);
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid tarballUrl "${raw}": malformed URL.`);
  }

  if (parsed.protocol !== 'https:' || parsed.origin !== 'https://github.com') {
    throw new Error(`Invalid tarballUrl "${raw}": must use https://github.com.`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`Invalid tarballUrl "${raw}": credentials, query strings, and fragments are not allowed.`);
  }
  if (parsed.href !== raw) {
    throw new Error(`Invalid tarballUrl "${raw}": URL must be normalized.`);
  }

  const expectedPrefix = `/${repoSlug}/releases/download/v${version}/`;
  if (!parsed.pathname.startsWith(expectedPrefix)) {
    throw new Error(
      `Invalid tarballUrl "${raw}": pathname must start with "${expectedPrefix}".`
    );
  }

  const assetName = parsed.pathname.slice(expectedPrefix.length);
  if (assetName.includes('/') || !TARBALL_NAME_RE.test(assetName) || assetName.includes('..')) {
    throw new Error(`Invalid tarballUrl "${raw}": asset filename must be a safe .tgz basename.`);
  }

  if (tarballName !== undefined && assetName !== tarballName) {
    throw new Error(
      `Invalid tarballUrl "${raw}": asset filename "${assetName}" does not match tarballName "${tarballName}".`
    );
  }

  return raw;
}

/**
 * Build a `file://` URL for a local `npm pack` tarball so a pre-release formula can be
 * installed before the GitHub Release exists (#764). Characters that the URL path
 * encoder leaves alone but Ruby strings must not hold (`'` and `$`) are percent-encoded.
 *
 * @param {string} tarballPath
 * @returns {string}
 */
export function buildLocalTarballUrl(tarballPath) {
  if (typeof tarballPath !== 'string' || !tarballPath.trim()) {
    throw new Error('Invalid localTarball: expected a path to a .tgz file.');
  }
  assertValidTarballName(path.basename(tarballPath));
  const href = pathToFileURL(path.resolve(tarballPath)).href.replace(/'/g, '%27').replace(/\$/g, '%24');
  return assertValidFileTarballUrl(href);
}

/**
 * Validate a local `file://` tarball URL: no host, credentials, query, or fragment,
 * normalized, a safe `.tgz` basename, and nothing that could break a Ruby string.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function assertValidFileTarballUrl(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Invalid localTarballUrl: expected a file:// URL string.');
  }
  assertNoRubyStringInjection(raw, 'localTarballUrl');
  if (raw !== raw.trim() || /\s/.test(raw)) {
    throw new Error(`Invalid localTarballUrl "${raw}": whitespace is not allowed.`);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid localTarballUrl "${raw}": malformed URL.`);
  }
  if (parsed.protocol !== 'file:' || parsed.host !== '') {
    throw new Error(`Invalid localTarballUrl "${raw}": must be a file:// URL with no host.`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.href !== raw) {
    throw new Error(`Invalid localTarballUrl "${raw}": URL must be normalized, with no query or fragment.`);
  }
  const assetName = parsed.pathname.slice(parsed.pathname.lastIndexOf('/') + 1);
  if (!TARBALL_NAME_RE.test(assetName) || assetName.includes('..')) {
    throw new Error(`Invalid localTarballUrl "${raw}": file name must be a safe .tgz basename.`);
  }
  return raw;
}

/**
 * Generate a deterministic Homebrew Ruby formula (`class HarnessMgr < Formula`).
 *
 * @param {{
 *   version: string,
 *   tarballUrl?: string,
 *   sha256: string,
 *   repoSlug?: string,
 *   tarballName?: string,
 *   localTarballUrl?: string,
 * }} options `localTarballUrl` (a `file://` URL, #764) replaces the GitHub Release URL
 *   and adds an explicit `version` line, since Homebrew cannot infer it from every path.
 * @returns {string}
 */
export function generateHomebrewFormula(options) {
  if (!options || typeof options !== 'object') {
    throw new Error('generateHomebrewFormula requires an options object.');
  }

  const version = assertValidSemver(options.version, 'version');
  const repoSlug = assertValidRepoSlug(
    options.repoSlug === undefined ? DEFAULT_REPO_SLUG : options.repoSlug
  );
  const explicitTarballName =
    options.tarballName === undefined ? undefined : assertValidTarballName(options.tarballName);
  const sha256 = assertValidSha256(options.sha256);

  const localUrl = options.localTarballUrl;
  if (localUrl !== undefined && (options.tarballUrl !== undefined || explicitTarballName !== undefined)) {
    throw new Error('localTarballUrl cannot be combined with tarballUrl or tarballName.');
  }
  let tarballUrl;
  if (localUrl !== undefined) {
    tarballUrl = assertValidFileTarballUrl(localUrl);
  } else if (options.tarballUrl === undefined) {
    tarballUrl = buildTarballUrl(version, repoSlug, explicitTarballName);
  } else {
    tarballUrl = assertValidTarballUrl(options.tarballUrl, {
      version,
      repoSlug,
      tarballName: explicitTarballName,
    });
  }

  const homepage = `https://github.com/${repoSlug}`;
  assertNoRubyStringInjection(FORMULA_DESC, 'desc');
  assertNoRubyStringInjection(homepage, 'homepage');
  assertNoRubyStringInjection(tarballUrl, 'tarballUrl');
  assertNoRubyStringInjection(sha256, 'sha256');

  const lines = [
    'class HarnessMgr < Formula',
    `  desc "${FORMULA_DESC}"`,
    `  homepage "${homepage}"`,
    `  url "${tarballUrl}"`,
    ...(localUrl === undefined ? [] : [`  version "${version}"`]),
    `  sha256 "${sha256}"`,
    '  license "MIT"',
    '',
    '  depends_on "node"',
    '',
    '  def install',
    '    system "npm", "install", *std_npm_args',
    '    bin.install_symlink Dir["#{libexec}/bin/*"]',
    '    man_page = "#{libexec}/lib/node_modules/harness-mgr/man/hm.1"',
    '    man1.install man_page if File.exist?(man_page)',
    '  end',
    '',
    '  test do',
    '    assert_match "hm v#{version}", shell_output("#{bin}/hm --version")',
    '  end',
    'end',
    '',
  ];

  return lines.join('\n');
}

/**
 * Parse SemVer 2.0.0 precedence for two valid semver strings using arbitrary-precision
 * numeric comparison (BigInt) and preserving hyphens inside prerelease identifiers.
 *
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareSemver(a, b) {
  const va = assertValidSemver(a, 'versionA');
  const vb = assertValidSemver(b, 'versionB');
  if (va === vb) return 0;

  const dashA = va.indexOf('-');
  const dashB = vb.indexOf('-');
  const coreA = dashA === -1 ? va : va.slice(0, dashA);
  const preA = dashA === -1 ? '' : va.slice(dashA + 1);
  const coreB = dashB === -1 ? vb : vb.slice(0, dashB);
  const preB = dashB === -1 ? '' : vb.slice(dashB + 1);

  const partsA = coreA.split('.').map((n) => BigInt(n));
  const partsB = coreB.split('.').map((n) => BigInt(n));

  for (let i = 0; i < 3; i++) {
    if (partsA[i] !== partsB[i]) {
      return partsA[i] > partsB[i] ? 1 : -1;
    }
  }

  if (!preA && preB) return 1;
  if (preA && !preB) return -1;

  const idsA = preA.split('.');
  const idsB = preB.split('.');
  const maxLen = Math.max(idsA.length, idsB.length);
  for (let i = 0; i < maxLen; i++) {
    if (i >= idsA.length) return -1;
    if (i >= idsB.length) return 1;
    const idA = idsA[i];
    const idB = idsB[i];
    if (idA === idB) continue;
    const numA = NUMERIC_ID_RE.test(idA);
    const numB = NUMERIC_ID_RE.test(idB);
    if (numA && numB) {
      return BigInt(idA) > BigInt(idB) ? 1 : -1;
    }
    if (numA !== numB) {
      return numA ? -1 : 1;
    }
    return idA > idB ? 1 : -1;
  }

  return 0;
}

/**
 * Extract `url`, `sha256`, and `version` metadata from an existing Homebrew formula.
 * Handles optional inline `# comments` on `url` and `sha256` lines.
 *
 * @param {string} formulaText
 * @returns {{ url: string | null, sha256: string | null, version: string | null }}
 */
export function parseFormulaMetadata(formulaText) {
  const text = String(formulaText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const urlMatch = /^\s*url\s+"([^"\r\n]+)"(?:\s+#.*)?\s*$/m.exec(text);
  const shaMatch = /^\s*sha256\s+"([0-9a-f]{64})"(?:\s+#.*)?\s*$/im.exec(text);
  const url = urlMatch ? urlMatch[1] : null;
  const sha256 = shaMatch ? shaMatch[1].toLowerCase() : null;

  let version = null;
  if (url) {
    try {
      const parsed = new URL(url);
      const tagMatch = /\/releases\/download\/v([^/]+)\//.exec(parsed.pathname);
      const candidate = tagMatch ? tagMatch[1] : null;
      if (candidate && SEMVER_RE.test(candidate)) {
        version = candidate;
      }
    } catch {
      version = null;
    }
  }

  return { url, sha256, version };
}

/**
 * Decide whether an automated tap update should write, no-op, skip a downgrade, or fail on conflict.
 *
 * @param {string | null | undefined} existingFormula
 * @param {{ version: string, sha256: string, generatedFormula: string }} target
 * @returns {{
 *   action: 'write' | 'noop' | 'skip-downgrade' | 'conflict',
 *   reason: string,
 *   existingVersion: string | null,
 *   existingSha256: string | null,
 * }}
 */
export function evaluateFormulaUpdate(existingFormula, target) {
  const version = assertValidSemver(target?.version, 'version');
  const sha256 = assertValidSha256(target?.sha256);
  const generatedFormula = String(target?.generatedFormula || '').replace(/\r\n/g, '\n');

  if (!existingFormula || !String(existingFormula).trim()) {
    return {
      action: 'write',
      reason: `Formula does not exist yet; creating for v${version}.`,
      existingVersion: null,
      existingSha256: null,
    };
  }

  const normalizedExisting = String(existingFormula).replace(/\r\n/g, '\n');
  const meta = parseFormulaMetadata(normalizedExisting);

  if (normalizedExisting === generatedFormula) {
    return {
      action: 'noop',
      reason: `Formula is already up to date at v${version} (${sha256}).`,
      existingVersion: meta.version,
      existingSha256: meta.sha256,
    };
  }

  if (!meta.url || !meta.version || !meta.sha256) {
    return {
      action: 'conflict',
      reason: 'Existing formula has unreadable url/version/sha256 metadata; refusing to overwrite automatically.',
      existingVersion: meta.version,
      existingSha256: meta.sha256,
    };
  }

  if (compareSemver(meta.version, version) > 0) {
    return {
      action: 'skip-downgrade',
      reason: `Existing formula version (${meta.version}) is newer than target (${version}); skipping downgrade.`,
      existingVersion: meta.version,
      existingSha256: meta.sha256,
    };
  }

  if (meta.version === version && meta.sha256 !== sha256) {
    return {
      action: 'conflict',
      reason: `Existing formula for v${version} has conflicting sha256 (${meta.sha256} != ${sha256}).`,
      existingVersion: meta.version,
      existingSha256: meta.sha256,
    };
  }

  return {
    action: 'write',
    reason:
      meta.version === version
        ? `Updating formula recipe/URL for v${version}.`
        : `Updating formula from v${meta.version} to v${version}.`,
    existingVersion: meta.version,
    existingSha256: meta.sha256,
  };
}

export function formatUsage() {
  return [
    'Usage:',
    '  node scripts/generate-homebrew-formula.mjs --sha256 <64-hex> [options]',
    '',
    'Options:',
    '  --version <X.Y.Z>        Release semver version (default: package.json version)',
    '  --sha256 <64-hex>        SHA-256 hex digest of the release tarball (required unless --local-tarball)',
    '  --url <https://...>      Override GitHub Release tarball URL',
    '  --local-tarball <path>   Point the formula at a local npm pack .tgz via file:// (pre-release checks;',
    '                           computes --sha256 from the file when omitted)',
    '  --repo <owner/repo>      GitHub repository slug (default: from package.json)',
    '  --tarball <name.tgz>     Release tarball filename (default: harness-mgr-<version>.tgz)',
    '  --out <path>             Write formula to file instead of stdout',
    '  -h, --help               Show this help message',
  ].join('\n');
}

/**
 * Parse CLI arguments for `generate-homebrew-formula.mjs`.
 *
 * @param {string[]} [argv]
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    version: null,
    sha256: null,
    url: null,
    repo: null,
    tarball: null,
    localTarball: null,
    out: null,
    help: false,
  };

  const valueFlags = new Map([
    ['--version', 'version'],
    ['--sha256', 'sha256'],
    ['--url', 'url'],
    ['--repo', 'repo'],
    ['--tarball', 'tarball'],
    ['--local-tarball', 'localTarball'],
    ['--out', 'out'],
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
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

  if (!opts.help && opts.localTarball && (opts.url || opts.tarball)) {
    return { ...opts, error: 'Conflicting options: --local-tarball cannot be combined with --url or --tarball.' };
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

function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.error) {
    console.error(`[generate-homebrew-formula] Error: ${cli.error}`);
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
      '[generate-homebrew-formula] Error: --version was not provided and package.json version could not be read.'
    );
    process.exit(1);
  }
  if (!cli.sha256 && !cli.localTarball) {
    console.error('[generate-homebrew-formula] Error: --sha256 is required.');
    process.exit(2);
  }

  const repoSlug = cli.repo ?? parseRepoSlugFromPackage(pkg);
  let formula;
  try {
    let sha256 = cli.sha256;
    let localTarballUrl;
    if (cli.localTarball) {
      localTarballUrl = buildLocalTarballUrl(cli.localTarball);
      const digest = crypto.createHash('sha256').update(fs.readFileSync(cli.localTarball)).digest('hex');
      if (sha256 && sha256.toLowerCase() !== digest) {
        throw new Error(`--sha256 does not match ${path.basename(cli.localTarball)} (${digest}).`);
      }
      sha256 = digest;
    }
    formula = generateHomebrewFormula({
      version,
      tarballUrl: cli.url ?? undefined,
      sha256,
      repoSlug,
      tarballName: cli.tarball ?? undefined,
      localTarballUrl,
    });
  } catch (err) {
    console.error(`[generate-homebrew-formula] Error: ${err.message}`);
    process.exit(1);
  }

  if (cli.out) {
    const outPath = path.resolve(cli.out);
    try {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, formula, 'utf8');
    } catch (err) {
      console.error(`[generate-homebrew-formula] Error: failed to write "${outPath}": ${err.message}`);
      process.exit(1);
    }
  } else {
    process.stdout.write(formula);
  }
}

if (isDirectRun(process.argv[1], __filename)) {
  main();
}
