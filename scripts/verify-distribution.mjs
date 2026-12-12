#!/usr/bin/env node
// Assertion helpers for the distribution install checks in
// .github/workflows/verify-distribution.yml and release.yml (#764).
// The workflow steps and scripts/verify-*-install.* run npm, brew, and winget;
// this module checks what those installs produced. Node built-ins only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEMVER_RE, isDirectRun } from './extract-release-notes.mjs';
import { getWinZipFilename } from './build-windows-zip.mjs';

const __filename = fileURLToPath(import.meta.url);

const SHA256_LINE_RE = /^([0-9a-fA-F]{64}) [ *](.+)$/;
const SAFE_ASSET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const MAX_SNIPPET = 160;

export class VerifyError extends Error {}

/**
 * @param {string} text
 * @returns {string}
 */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * @param {string} text
 * @returns {string}
 */
function snippet(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > MAX_SNIPPET ? `${flat.slice(0, MAX_SNIPPET)}...` : flat;
}

/**
 * Normalize the `version` workflow input: empty or `latest` means the latest
 * published release; otherwise a strict semver with an optional leading `v`.
 *
 * @param {unknown} raw
 * @returns {string} `latest` or `X.Y.Z[-prerelease]`
 */
export function normalizeVersionInput(raw) {
  if (raw === undefined || raw === null) return 'latest';
  if (typeof raw !== 'string') throw new VerifyError('Version input must be a string.');
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'latest') return 'latest';
  const bare = trimmed.startsWith('v') ? trimmed.slice(1) : trimmed;
  if (!SEMVER_RE.test(bare)) {
    throw new VerifyError(`Invalid version input "${snippet(raw)}": expected "latest" or a semver such as 2.13.0.`);
  }
  return bare;
}

/**
 * @param {unknown} raw
 * @param {string} label
 * @returns {string}
 */
function assertSemver(raw, label) {
  if (typeof raw !== 'string' || !SEMVER_RE.test(raw)) {
    throw new VerifyError(`Invalid ${label} "${snippet(String(raw))}": expected a semver such as 2.13.0.`);
  }
  return raw;
}

/**
 * Parse `hm --version` output (`hm v<semver>`), tolerating a BOM, CRLF, and
 * surrounding blank lines.
 *
 * @param {string} output
 * @returns {string | null} the semver, or null when the output is not one version line
 */
export function parseHmVersion(output) {
  const lines = stripBom(String(output ?? ''))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== 1) return null;
  const match = /^hm v(\S+)$/.exec(lines[0]);
  return match && SEMVER_RE.test(match[1]) ? match[1] : null;
}

/**
 * @param {string} output `hm --version` output
 * @param {string | null} [expected] the semver that must match; any semver when null
 * @returns {string} the parsed version
 */
export function assertHmVersion(output, expected = null) {
  const actual = parseHmVersion(output);
  if (actual === null) {
    throw new VerifyError(`hm --version printed "${snippet(output)}", expected "hm v<semver>".`);
  }
  if (expected !== null && expected !== undefined) {
    const want = assertSemver(expected, 'expected version');
    if (actual !== want) {
      throw new VerifyError(`hm --version printed "hm v${actual}", expected "hm v${want}".`);
    }
  }
  return actual;
}

/**
 * @param {string} text
 * @param {string} label
 * @returns {any}
 */
export function parseJsonOutput(text, label) {
  const body = stripBom(String(text ?? '')).trim();
  if (!body) throw new VerifyError(`${label} printed no output.`);
  try {
    return JSON.parse(body);
  } catch (err) {
    throw new VerifyError(`${label} printed invalid JSON (${err.message}): "${snippet(body)}"`);
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Check the shape of `hm doctor --json` or `hm list --json`.
 *
 * @param {unknown} report
 * @param {'doctor' | 'list'} kind
 */
export function assertHmReport(report, kind) {
  const label = `hm ${kind} --json`;
  if (!isPlainObject(report)) throw new VerifyError(`${label} did not print a JSON object.`);
  if (!Number.isInteger(report.schemaVersion) || /** @type {number} */ (report.schemaVersion) < 1) {
    throw new VerifyError(`${label} has no positive integer schemaVersion.`);
  }
  if (kind === 'doctor') {
    if (!isPlainObject(report.summary) || !Number.isInteger(report.summary.total)) {
      throw new VerifyError(`${label} has no summary.total count.`);
    }
    return;
  }
  if (kind === 'list') {
    if (!Array.isArray(report.harnesses) || report.harnesses.length === 0) {
      throw new VerifyError(`${label} has no harnesses array.`);
    }
    return;
  }
  throw new VerifyError(`Unknown report kind "${kind}".`);
}

/**
 * Parse a `sha256sum`-format checksums file into basename -> lowercase digest.
 * Rejects malformed lines, path components, and conflicting duplicates.
 *
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseSha256Sums(text) {
  /** @type {Map<string, string>} */
  const sums = new Map();
  const lines = stripBom(String(text ?? '')).split(/\r?\n/);
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    const match = SHA256_LINE_RE.exec(line);
    if (!match) throw new VerifyError(`Checksums line ${index + 1} is not "<sha256>  <file>".`);
    const name = match[2];
    if (!SAFE_ASSET_NAME_RE.test(name) || name.includes('..')) {
      throw new VerifyError(`Checksums line ${index + 1} names an unsafe file "${snippet(name)}".`);
    }
    const digest = match[1].toLowerCase();
    const prior = sums.get(name);
    if (prior !== undefined && prior !== digest) {
      throw new VerifyError(`Checksums file has conflicting entries for "${name}".`);
    }
    sums.set(name, digest);
  });
  if (sums.size === 0) throw new VerifyError('Checksums file has no entries.');
  return sums;
}

/**
 * @param {string} filePath
 * @returns {Promise<string>} lowercase hex SHA-256 of the file contents
 */
export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Check that `filePath` matches its entry in a checksums file.
 *
 * @param {{ file: string, sumsText: string }} options
 * @returns {Promise<string>} the matching digest
 */
export async function verifyAssetChecksum({ file, sumsText }) {
  const name = path.basename(file);
  const expected = parseSha256Sums(sumsText).get(name);
  if (!expected) throw new VerifyError(`Checksums file has no entry for "${name}".`);
  const actual = await sha256File(file);
  if (actual !== expected) {
    throw new VerifyError(`SHA-256 mismatch for "${name}": got ${actual}, expected ${expected}.`);
  }
  return actual;
}

/**
 * Read the stable version from `brew info --json=v2 <formula>` output.
 *
 * @param {unknown} info
 * @returns {string}
 */
export function brewStableVersion(info) {
  const formulae = isPlainObject(info) ? info.formulae : undefined;
  if (!Array.isArray(formulae) || formulae.length !== 1 || !isPlainObject(formulae[0])) {
    throw new VerifyError('brew info --json=v2 must describe exactly one formula.');
  }
  const versions = formulae[0].versions;
  const stable = isPlainObject(versions) ? versions.stable : undefined;
  return assertSemver(stable, 'Homebrew stable version');
}

/**
 * Read the tarball filename from `npm pack --json` output.
 *
 * @param {unknown} packed
 * @returns {string}
 */
export function npmPackFilename(packed) {
  const entry = Array.isArray(packed) && packed.length === 1 ? packed[0] : undefined;
  const filename = isPlainObject(entry) ? entry.filename : undefined;
  if (typeof filename !== 'string' || !SAFE_ASSET_NAME_RE.test(filename) || !filename.endsWith('.tgz')) {
    throw new VerifyError('npm pack --json must report exactly one safe .tgz filename.');
  }
  return filename;
}

export function formatUsage() {
  return [
    'Usage: node scripts/verify-distribution.mjs <command> [options]',
    '',
    'Commands:',
    '  resolve-version --input <latest|X.Y.Z>        Print "latest" or the normalized semver',
    '  check-version --actual <text> [--expected <X.Y.Z>]',
    '                                                Check `hm --version` output',
    '  check-json --kind <doctor|list> --file <path> Check `hm doctor --json` or `hm list --json`',
    '  check-sha256 --file <asset> --sums <path>     Check an asset against SHA256SUMS.txt',
    '  brew-version --file <path>                    Print the version from `brew info --json=v2`',
    '  pack-filename --file <path>                   Print the tarball name from `npm pack --json`',
    '  win-zip-name --version <X.Y.Z> [--arch <x64|arm64>]',
    '                                                Print the portable zip asset name',
    '',
    'Exit codes: 0 pass, 1 check failed, 2 usage error.',
  ].join('\n');
}

const COMMAND_FLAGS = {
  'resolve-version': ['input'],
  'check-version': ['actual', 'expected'],
  'check-json': ['kind', 'file'],
  'check-sha256': ['file', 'sums'],
  'brew-version': ['file'],
  'pack-filename': ['file'],
  'win-zip-name': ['version', 'arch'],
};

/**
 * @param {string[]} argv
 * @returns {{ command: string | null, options: Record<string, string>, help: boolean, error: string | null }}
 */
export function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  /** @type {Record<string, string>} */
  const options = {};
  if (!command || command === '-h' || command === '--help') {
    return { command: null, options, help: true, error: null };
  }
  const allowed = Object.hasOwn(COMMAND_FLAGS, command) ? COMMAND_FLAGS[command] : undefined;
  if (!allowed) return { command, options, help: false, error: `Unknown command "${command}".` };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '-h' || arg === '--help') return { command, options, help: true, error: null };
    const eq = arg.indexOf('=');
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const name = flag.startsWith('--') ? flag.slice(2) : '';
    if (!allowed.includes(name)) {
      return { command, options, help: false, error: `Unknown option "${flag}" for ${command}.` };
    }
    // --actual may legitimately be empty or start with "-" (it is captured output).
    const value = eq >= 0 ? arg.slice(eq + 1) : rest[++i];
    if (value === undefined) return { command, options, help: false, error: `Option "${flag}" requires a value.` };
    options[name] = value;
  }
  const required = {
    'check-version': ['actual'],
    'check-json': ['kind', 'file'],
    'check-sha256': ['file', 'sums'],
    'brew-version': ['file'],
    'pack-filename': ['file'],
    'win-zip-name': ['version'],
  }[command] ?? [];
  const missing = required.find((name) => options[name] === undefined || (name !== 'actual' && options[name] === ''));
  if (missing) return { command, options, help: false, error: `Option "--${missing}" is required for ${command}.` };
  return { command, options, help: false, error: null };
}

/**
 * @param {string} file
 * @returns {string}
 */
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new VerifyError(`Cannot read "${file}": ${err.code ?? err.message}`);
  }
}

/**
 * Run one command. Returns the line to print on success.
 *
 * @param {string} command
 * @param {Record<string, string>} options
 * @returns {Promise<string>}
 */
export async function runCommand(command, options) {
  switch (command) {
    case 'resolve-version':
      return normalizeVersionInput(options.input);
    case 'check-version': {
      const expected = options.expected ? normalizeVersionInput(options.expected) : null;
      if (expected === 'latest') throw new VerifyError('--expected must be a semver, not "latest".');
      return `ok: hm v${assertHmVersion(options.actual, expected)}`;
    }
    case 'check-json': {
      if (options.kind !== 'doctor' && options.kind !== 'list') {
        throw new VerifyError(`--kind must be "doctor" or "list", not "${snippet(options.kind)}".`);
      }
      assertHmReport(parseJsonOutput(readText(options.file), `hm ${options.kind} --json`), options.kind);
      return `ok: hm ${options.kind} --json`;
    }
    case 'check-sha256': {
      const digest = await verifyAssetChecksum({ file: options.file, sumsText: readText(options.sums) });
      return `ok: ${path.basename(options.file)} sha256 ${digest}`;
    }
    case 'brew-version':
      return brewStableVersion(parseJsonOutput(readText(options.file), 'brew info --json=v2'));
    case 'pack-filename':
      return npmPackFilename(parseJsonOutput(readText(options.file), 'npm pack --json'));
    case 'win-zip-name': {
      const version = normalizeVersionInput(options.version);
      if (version === 'latest') throw new VerifyError('--version must be a semver, not "latest".');
      try {
        return getWinZipFilename(version, options.arch ?? 'x64');
      } catch (err) {
        throw new VerifyError(err.message);
      }
    }
    default:
      throw new VerifyError(`Unknown command "${command}".`);
  }
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.error) {
    console.error(`[verify-distribution] Error: ${cli.error}`);
    console.error(formatUsage());
    process.exit(2);
  }
  if (cli.help) {
    console.log(formatUsage());
    return;
  }
  try {
    console.log(await runCommand(/** @type {string} */ (cli.command), cli.options));
  } catch (err) {
    console.error(`[verify-distribution] ${err instanceof VerifyError ? 'Check failed' : 'Error'}: ${err.message}`);
    process.exit(1);
  }
}

if (isDirectRun(process.argv[1], __filename)) {
  await main();
}
