// @ts-check
// Strict PURL parser, per-ecosystem allowlist regex validators, and allowlisted argv checks (#1071).
// Zero runtime dependencies — Node.js built-ins only.

export const ALLOWED_PROVISION_COMMANDS = Object.freeze(['winget', 'npm', 'brew', 'uv', 'cargo', 'scoop']);
const ALLOWED_PROVISION_COMMAND_SET = new Set(ALLOWED_PROVISION_COMMANDS);

export const SUPPORTED_PURL_ECOSYSTEMS = Object.freeze(['npm', 'winget', 'brew', 'pypi', 'cargo', 'scoop']);
const SUPPORTED_PURL_ECOSYSTEM_SET = new Set(SUPPORTED_PURL_ECOSYSTEMS);

export const VALID_PROVISION_FORMATS = Object.freeze(['ps1', 'sh', 'dockerfile']);
const VALID_PROVISION_FORMAT_SET = new Set(VALID_PROVISION_FORMATS);

const MAX_PURL_LENGTH = 512;
const MAX_ARGV_TOKEN_LENGTH = 256;

// Linear-time per-ecosystem strict allowlist regexes (no nested quantifiers; zero shell metacharacters).
const NPM_SCOPE_RE = /^@[a-z0-9][a-z0-9._-]{0,63}$/;
const NPM_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SEMVER_RE = /^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}(?:-[0-9A-Za-z][0-9A-Za-z.-]{0,48})?(?:\+[0-9A-Za-z][0-9A-Za-z.-]{0,48})?$/;
const WINGET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WINGET_VER_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const BREW_TAP_RE = /^[a-z0-9][a-z0-9_-]{0,63}\/[a-z0-9][a-z0-9_-]{0,63}$/;
const BREW_NAME_RE = /^[a-z0-9][a-z0-9@._+-]{0,127}$/;
const BREW_VER_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const PYPI_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PYPI_VER_RE = /^[0-9][0-9A-Za-z._+-]{0,63}$/;
const CARGO_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SCOOP_BUCKET_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SCOOP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SCOOP_VER_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;

// Universal defense-in-depth invariant for every executable argv token emitted or passed to shell: false.
const SAFE_ARGV_TOKEN_RE = /^[A-Za-z0-9@._/:+=-]+$/;
const UNKNOWN_VERSION_SENTINELS = new Set(['unknown', 'n/a', 'none', 'unversioned', 'timeout']);
const SAFE_BENIGN_PURL_QUALIFIERS = new Set(['arch', 'cask']);

/**
 * Normalize a captured component version, returning `null` for empty or scanner unknown-version sentinels.
 *
 * @param {unknown} rawVersion
 * @returns {string | null}
 */
export function normalizeCapturedVersion(rawVersion) {
  if (typeof rawVersion !== 'string') return null;
  const trimmed = rawVersion.trim();
  if (!trimmed || UNKNOWN_VERSION_SENTINELS.has(trimmed.toLowerCase())) return null;
  return trimmed;
}
const CONTROL_OR_SPACE_RE = /[\x00-\x1f\x7f\s]/;
const COMMENT_STRIP_RE = /[\x00-\x1f\x7f-\x9f]+/g;
const ANSI_ESC_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

/**
 * Strip ANSI escapes and all control/newline characters so untrusted metadata can never break out of a `#` comment.
 *
 * @param {unknown} value
 * @param {number} [maxLen]
 * @returns {string}
 */
export function sanitizeCommentText(value, maxLen = 220) {
  const cleaned = String(value ?? '')
    .replace(ANSI_ESC_RE, '')
    .replace(COMMENT_STRIP_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

/**
 * Resolve default provisioning script format from a host platform string.
 *
 * @param {string | null | undefined} platform
 * @returns {'ps1' | 'sh'}
 */
export function defaultFormatForPlatform(platform) {
  return String(platform || process.platform).toLowerCase() === 'win32' ? 'ps1' : 'sh';
}

/**
 * Normalize and validate an explicit `--format` value (`ps1` | `sh` | `dockerfile`).
 *
 * @param {string | null | undefined} rawFormat
 * @param {string | null | undefined} [fallbackPlatform]
 * @returns {{ ok: true, format: 'ps1' | 'sh' | 'dockerfile' } | { ok: false, error: string }}
 */
export function resolveProvisionFormat(rawFormat, fallbackPlatform) {
  if (rawFormat === null || rawFormat === undefined || String(rawFormat).trim() === '') {
    return { ok: true, format: defaultFormatForPlatform(fallbackPlatform) };
  }
  const norm = String(rawFormat).trim().toLowerCase();
  if (!VALID_PROVISION_FORMAT_SET.has(norm)) {
    return {
      ok: false,
      error: `Invalid \`--format\` value "${sanitizeCommentText(rawFormat, 60)}" for \`hm repro apply --provision\`. Expected \`ps1\`, \`sh\`, or \`dockerfile\`.`,
    };
  }
  return { ok: true, format: /** @type {'ps1' | 'sh' | 'dockerfile'} */ (norm) };
}

/**
 * Verify that an executable command + argv tuple satisfies the strict provisioning allowlist
 * (allowlisted binary name, safe token charset, no `..`, no control characters or shell metacharacters).
 *
 * @param {string} command
 * @param {string[]} args
 * @returns {{ ok: true } | { ok: false, error: string }}
 * @feature subprocess
 * @boundary Enforces strict executable and argv allowlist invariants before script emission or shell-free provisioning execution.
 */
export function validateAllowlistedArgv(command, args) {
  if (typeof command !== 'string' || !ALLOWED_PROVISION_COMMAND_SET.has(command)) {
    return { ok: false, error: `Command "${sanitizeCommentText(command, 60)}" is not in the provisioning allowlist.` };
  }
  if (!Array.isArray(args) || args.length === 0) {
    return { ok: false, error: `Command "${command}" has an empty argument list.` };
  }
  for (const tok of args) {
    if (
      typeof tok !== 'string' ||
      tok.length === 0 ||
      tok.length > MAX_ARGV_TOKEN_LENGTH ||
      tok.includes('..') ||
      !SAFE_ARGV_TOKEN_RE.test(tok)
    ) {
      return { ok: false, error: `Rejected unsafe argument token for "${command}": "${sanitizeCommentText(tok, 80)}".` };
    }
  }
  return { ok: true };
}

/**
 * Decode a single percent-encoded PURL segment safely.
 *
 * @param {string} seg
 * @returns {{ ok: true, value: string } | { ok: false, error: string }}
 */
function decodePurlSegment(seg) {
  try {
    const value = decodeURIComponent(seg);
    if (value.includes('\0') || /[\x00-\x1f\x7f]/.test(value)) {
      return { ok: false, error: 'PURL segment contains control characters.' };
    }
    return { ok: true, value };
  } catch {
    return { ok: false, error: 'Malformed percent-encoding in PURL.' };
  }
}

/**
 * Parse a Package URL (`purl`) into `{ type, namespace, name, version, qualifiers }`.
 * Rejects control characters, whitespace, malformed percent-encoding, traversal segments, and empty fields.
 *
 * @param {unknown} rawPurl
 * @returns {{
 *   ok: true,
 *   raw: string,
 *   type: string,
 *   namespace: string,
 *   name: string,
 *   version: string,
 *   qualifiers: Record<string, string>,
 * } | { ok: false, raw: string, error: string }}
 */
export function parsePurl(rawPurl) {
  if (typeof rawPurl !== 'string') {
    return { ok: false, raw: '', error: 'Missing or non-string purl.' };
  }
  const raw = rawPurl.trim();
  if (!raw || raw.length > MAX_PURL_LENGTH) {
    return { ok: false, raw: sanitizeCommentText(raw, 80), error: 'Empty or oversized purl.' };
  }
  if (CONTROL_OR_SPACE_RE.test(raw) || raw.includes('\\')) {
    return { ok: false, raw: sanitizeCommentText(raw, 80), error: 'PURL contains disallowed whitespace, backslash, or control characters.' };
  }
  if (!raw.startsWith('pkg:')) {
    return { ok: false, raw: sanitizeCommentText(raw, 80), error: 'PURL must start with "pkg:".' };
  }

  let body = raw.slice(4);
  if (body.includes('#')) {
    return { ok: false, raw: sanitizeCommentText(raw, 80), error: 'PURL subpaths ("#...") are not supported for provisioning.' };
  }

  /** @type {Record<string, string>} */
  const qualifiers = {};
  const qIdx = body.indexOf('?');
  if (qIdx !== -1) {
    const qStr = body.slice(qIdx + 1);
    body = body.slice(0, qIdx);
    if (!qStr) return { ok: false, raw: sanitizeCommentText(raw, 80), error: 'PURL has empty qualifier string.' };
    for (const pair of qStr.split('&')) {
      const eq = pair.indexOf('=');
      if (eq <= 0 || eq === pair.length - 1) {
        return { ok: false, raw: sanitizeCommentText(raw, 80), error: 'Malformed PURL qualifier.' };
      }
      const k = pair.slice(0, eq).toLowerCase();
      if (!/^[a-z0-9._-]+$/.test(k)) {
        return { ok: false, raw: sanitizeCommentText(raw, 80), error: `Invalid PURL qualifier key "${sanitizeCommentText(k, 40)}".` };
      }
      const decVal = decodePurlSegment(pair.slice(eq + 1));
      if (decVal.ok === false) return { ok: false, raw: sanitizeCommentText(raw, 80), error: decVal.error };
      qualifiers[k] = decVal.value;
    }
  }

  const slashIdx = body.indexOf('/');
  if (slashIdx <= 0 || slashIdx === body.length - 1) {
    return { ok: false, raw: sanitizeCommentText(raw, 80), error: 'PURL is missing ecosystem type or package name.' };
  }
  const type = body.slice(0, slashIdx).toLowerCase();
  if (!/^[a-z][a-z0-9+.-]{0,31}$/.test(type)) {
    return { ok: false, raw: sanitizeCommentText(raw, 80), error: `Invalid PURL ecosystem "${sanitizeCommentText(type, 40)}".` };
  }

  const rest = body.slice(slashIdx + 1);
  const rawSegments = rest.split('/');
  if (rawSegments.some((s) => s.length === 0 || s === '.' || s === '..')) {
    return { ok: false, raw: sanitizeCommentText(raw, 80), error: 'PURL contains empty or traversal path segment.' };
  }
  const lastSeg = rawSegments.pop() || '';
  const atIdx = lastSeg.lastIndexOf('@');
  let rawName = lastSeg;
  let rawVersion = '';
  if (atIdx !== -1) {
    if (atIdx === 0 || atIdx === lastSeg.length - 1) {
      return { ok: false, raw: sanitizeCommentText(raw, 80), error: 'PURL has empty package name or empty version after "@".' };
    }
    rawName = lastSeg.slice(0, atIdx);
    rawVersion = lastSeg.slice(atIdx + 1);
  }

  const decName = decodePurlSegment(rawName);
  if (decName.ok === false) return { ok: false, raw: sanitizeCommentText(raw, 80), error: decName.error };
  let version = '';
  if (rawVersion) {
    const decVer = decodePurlSegment(rawVersion);
    if (decVer.ok === false) return { ok: false, raw: sanitizeCommentText(raw, 80), error: decVer.error };
    version = decVer.value;
  }

  /** @type {string[]} */
  const decodedNs = [];
  for (const nsSeg of rawSegments) {
    const decNs = decodePurlSegment(nsSeg);
    if (decNs.ok === false) return { ok: false, raw: sanitizeCommentText(raw, 80), error: decNs.error };
    if (!decNs.value || decNs.value === '.' || decNs.value === '..' || decNs.value.includes('/') || decNs.value.includes('\\')) {
      return { ok: false, raw: sanitizeCommentText(raw, 80), error: 'PURL namespace contains invalid traversal or separator.' };
    }
    decodedNs.push(decNs.value);
  }

  return { ok: true, raw, type, namespace: decodedNs.join('/'), name: decName.value, version, qualifiers };
}

/**
 * Validate a parsed PURL against strict per-ecosystem allowlist regexes and map supported
 * ecosystems to strictly allowlisted `shell: false` argv commands.
 *
 * @param {string} rawPurl
 * @param {{ source?: string | null, kind?: string | null }} [meta]
 * @returns {{
 *   ok: true,
 *   manualOnly: true,
 *   ecosystem: string,
 *   packageId: string,
 *   version: string | null,
 *   reason: string,
 * } | {
 *   ok: true,
 *   manualOnly: false,
 *   ecosystem: 'npm' | 'winget' | 'brew' | 'pypi' | 'cargo' | 'scoop',
 *   packageId: string,
 *   version: string | null,
 *   command: string,
 *   args: string[],
 *   versionPinned: boolean,
 * } | {
 *   ok: false,
 *   error: string,
 *   rawPurl: string,
 * }}
 * @feature subprocess
 * @boundary Validates every PURL ecosystem, package ID, scope, and version against strict per-ecosystem allowlist regexes before command generation.
 */
export function validateProvisionPurl(rawPurl, meta = {}) {
  const parsed = parsePurl(rawPurl);
  if (parsed.ok === false) return { ok: false, error: parsed.error, rawPurl: parsed.raw };
  const { type, namespace, name, qualifiers } = parsed;
  const version = normalizeCapturedVersion(parsed.version) || '';
  const kind = String(meta.kind || '').trim().toLowerCase();
  const source = String(meta.source || '').trim().toLowerCase();

  if (type === 'generic') {
    const displayId = namespace ? `${namespace}/${name}` : name;
    return {
      ok: true,
      manualOnly: true,
      ecosystem: 'generic',
      packageId: sanitizeCommentText(displayId, 160),
      version: version ? sanitizeCommentText(version, 64) : null,
      reason: 'generic-purl',
    };
  }
  if (kind === 'desktop') {
    const displayId = namespace ? `${namespace}/${name}` : name;
    return {
      ok: true,
      manualOnly: true,
      ecosystem: type,
      packageId: sanitizeCommentText(displayId, 160),
      version: version ? sanitizeCommentText(version, 64) : null,
      reason: 'commercial-desktop-app',
    };
  }
  if (!SUPPORTED_PURL_ECOSYSTEM_SET.has(type)) {
    return {
      ok: false,
      error: `Unsupported PURL ecosystem "${sanitizeCommentText(type, 40)}" (allowed: ${SUPPORTED_PURL_ECOSYSTEMS.join(', ')}, generic).`,
      rawPurl: parsed.raw,
    };
  }
  if (name.includes('..') || namespace.includes('..') || version.includes('..')) {
    return { ok: false, error: `Rejected ".." sequence in PURL "${sanitizeCommentText(parsed.raw, 120)}".`, rawPurl: parsed.raw };
  }
  if (source === 'custom' || source.startsWith('custom:') || source === 'local' || source === 'private') {
    const displayId = namespace ? `${namespace}/${name}` : name;
    return {
      ok: true,
      manualOnly: true,
      ecosystem: type,
      packageId: sanitizeCommentText(displayId, 160),
      version: version ? sanitizeCommentText(version, 64) : null,
      reason: `anonymized-package-source:${sanitizeCommentText(source, 32)}`,
    };
  }
  const customSourceQualifier = Object.keys(qualifiers).find((k) => !SAFE_BENIGN_PURL_QUALIFIERS.has(k));
  if (customSourceQualifier) {
    const displayId = namespace ? `${namespace}/${name}` : name;
    return {
      ok: true,
      manualOnly: true,
      ecosystem: type,
      packageId: sanitizeCommentText(displayId, 160),
      version: version ? sanitizeCommentText(version, 64) : null,
      reason: `custom-package-source:${sanitizeCommentText(customSourceQualifier, 32)}`,
    };
  }

  let command = '';
  /** @type {string[]} */
  let args = [];
  let packageId = name;
  let versionPinned = false;

  if (type === 'npm') {
    if (namespace && !NPM_SCOPE_RE.test(namespace)) return { ok: false, error: `Invalid npm scope "${sanitizeCommentText(namespace, 80)}".`, rawPurl: parsed.raw };
    if (!NPM_NAME_RE.test(name)) return { ok: false, error: `Invalid npm package name "${sanitizeCommentText(name, 80)}".`, rawPurl: parsed.raw };
    if (/\.(?:tgz|tar\.gz|tar)$/i.test(name)) {
      return { ok: false, error: `Invalid npm package name "${sanitizeCommentText(name, 80)}": local archive-shaped names are refused.`, rawPurl: parsed.raw };
    }
    if (version && !SEMVER_RE.test(version)) return { ok: false, error: `Invalid npm version "${sanitizeCommentText(version, 80)}".`, rawPurl: parsed.raw };
    packageId = namespace ? `${namespace}/${name}` : name;
    if (packageId.length > 214) return { ok: false, error: 'npm package name exceeds 214 characters.', rawPurl: parsed.raw };
    command = 'npm';
    args = ['install', '-g', version ? `${packageId}@${version}` : packageId];
    versionPinned = Boolean(version);
  } else if (type === 'winget') {
    if (namespace) return { ok: false, error: `winget PURL must not contain a namespace ("${sanitizeCommentText(namespace, 80)}").`, rawPurl: parsed.raw };
    if (!WINGET_ID_RE.test(name)) return { ok: false, error: `Invalid winget package ID "${sanitizeCommentText(name, 80)}" (expected Publisher.Package).`, rawPurl: parsed.raw };
    if (version && !WINGET_VER_RE.test(version)) return { ok: false, error: `Invalid winget version "${sanitizeCommentText(version, 80)}".`, rawPurl: parsed.raw };
    command = 'winget';
    args = ['install', '--exact', '--id', packageId, ...(version ? ['--version', version] : []), '--accept-source-agreements', '--accept-package-agreements'];
    versionPinned = Boolean(version);
  } else if (type === 'brew') {
    if (namespace && !BREW_TAP_RE.test(namespace)) return { ok: false, error: `Invalid Homebrew tap "${sanitizeCommentText(namespace, 80)}".`, rawPurl: parsed.raw };
    if (!BREW_NAME_RE.test(name)) return { ok: false, error: `Invalid Homebrew formula/cask name "${sanitizeCommentText(name, 80)}".`, rawPurl: parsed.raw };
    if (version && !BREW_VER_RE.test(version)) return { ok: false, error: `Invalid Homebrew version "${sanitizeCommentText(version, 80)}".`, rawPurl: parsed.raw };
    packageId = namespace ? `${namespace}/${name}` : name;
    const isCask = qualifiers.cask === 'true' || source.includes('cask');
    command = 'brew';
    args = isCask ? ['install', '--cask', packageId] : ['install', packageId];
  } else if (type === 'pypi') {
    if (namespace) return { ok: false, error: `PyPI PURL must not contain a namespace ("${sanitizeCommentText(namespace, 80)}").`, rawPurl: parsed.raw };
    if (!PYPI_NAME_RE.test(name)) return { ok: false, error: `Invalid PyPI package name "${sanitizeCommentText(name, 80)}".`, rawPurl: parsed.raw };
    if (version && !PYPI_VER_RE.test(version)) return { ok: false, error: `Invalid PyPI version "${sanitizeCommentText(version, 80)}".`, rawPurl: parsed.raw };
    command = 'uv';
    args = ['tool', 'install', version ? `${packageId}==${version}` : packageId];
    versionPinned = Boolean(version);
  } else if (type === 'cargo') {
    if (namespace) return { ok: false, error: `Cargo PURL must not contain a namespace ("${sanitizeCommentText(namespace, 80)}").`, rawPurl: parsed.raw };
    if (!CARGO_NAME_RE.test(name)) return { ok: false, error: `Invalid Cargo crate name "${sanitizeCommentText(name, 80)}".`, rawPurl: parsed.raw };
    if (version && !SEMVER_RE.test(version)) return { ok: false, error: `Invalid Cargo version "${sanitizeCommentText(version, 80)}".`, rawPurl: parsed.raw };
    command = 'cargo';
    args = version ? ['install', packageId, '--version', version, '--locked'] : ['install', packageId, '--locked'];
    versionPinned = Boolean(version);
  } else if (type === 'scoop') {
    if (namespace && !SCOOP_BUCKET_RE.test(namespace)) return { ok: false, error: `Invalid Scoop bucket "${sanitizeCommentText(namespace, 80)}".`, rawPurl: parsed.raw };
    if (!SCOOP_NAME_RE.test(name)) return { ok: false, error: `Invalid Scoop package name "${sanitizeCommentText(name, 80)}".`, rawPurl: parsed.raw };
    if (version && !SCOOP_VER_RE.test(version)) return { ok: false, error: `Invalid Scoop version "${sanitizeCommentText(version, 80)}".`, rawPurl: parsed.raw };
    packageId = namespace ? `${namespace}/${name}` : name;
    command = 'scoop';
    args = ['install', packageId];
  }

  const argvCheck = validateAllowlistedArgv(command, args);
  if (argvCheck.ok === false) return { ok: false, error: argvCheck.error, rawPurl: parsed.raw };

  return {
    ok: true,
    manualOnly: false,
    ecosystem: /** @type {'npm' | 'winget' | 'brew' | 'pypi' | 'cargo' | 'scoop'} */ (type),
    packageId,
    version: version || null,
    command,
    args,
    versionPinned,
  };
}
