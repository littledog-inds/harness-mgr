// Shared npm lockfile verification helpers for allowScripts policy checks (#363, #734).
// Mirrors npm 11.20+ (@npmcli/arborist) hidden-lockfile rules while preserving fail-closed
// precedence for npm-shrinkwrap.json and package-lock.json.

import path from 'node:path';

export const HIDDEN_LOCKFILE_REL = 'node_modules/.package-lock.json';
const NPM_MISSING_RESOLVED_URL_RE = /has no ["']?resolved["']? url|refresh the lockfile/i;

/**
 * Read a prefix's trusted lockfile map in strict npm precedence order:
 * 1. `npm-shrinkwrap.json` (if present, NEVER falls back on error)
 * 2. `package-lock.json` (if present, NEVER falls back on error)
 * 3. `node_modules/.package-lock.json` (ONLY when both root lockfiles are absent, e.g. `--no-package-lock`)
 *
 * When a root lockfile is loaded and `node_modules/.package-lock.json` also exists, attaches
 * `hiddenPackages` (or `hiddenLockfileError`) so callers can verify Arborist's actual tree agrees.
 *
 * @param {string} prefixDir
 * @param {(filePath: string, maxBytes: number) => { ok: boolean, json?: any, reason?: string }} readJson
 * @param {number} maxBytes
 * @returns {{
 *   ok: boolean,
 *   fileName?: string,
 *   lockPath?: string,
 *   packages?: Record<string, any>,
 *   isHiddenLockfile?: boolean,
 *   hiddenPackages?: Record<string, any> | null,
 *   hiddenLockfileError?: string | null,
 *   reason?: string,
 * }}
 */
export function readPrefixLockfileWithHidden(prefixDir, readJson, maxBytes) {
  const hiddenPath = path.join(prefixDir, 'node_modules', '.package-lock.json');

  const extractPackages = (res) =>
    res?.json?.packages && typeof res.json.packages === 'object' && !Array.isArray(res.json.packages)
      ? res.json.packages
      : null;

  for (const fileName of ['npm-shrinkwrap.json', 'package-lock.json']) {
    const lockPath = path.join(prefixDir, fileName);
    const res = readJson(lockPath, maxBytes);
    if (!res?.ok) {
      // npm prefers shrinkwrap over package-lock and never silently ignores an unreadable root lockfile.
      if (res?.reason === 'missing') continue;
      return { ok: false, reason: `unreadable-lockfile (${res?.reason || 'unreadable'})`, fileName };
    }
    const packages = extractPackages(res);
    if (!packages) {
      return { ok: false, reason: 'missing-packages-map', fileName };
    }
    const hiddenRes = readJson(hiddenPath, maxBytes);
    let hiddenPackages = null;
    let hiddenLockfileError = null;
    if (hiddenRes?.ok) {
      hiddenPackages = extractPackages(hiddenRes);
      if (!hiddenPackages) hiddenLockfileError = 'missing-packages-map';
    } else if (hiddenRes?.reason && hiddenRes.reason !== 'missing') {
      hiddenLockfileError = hiddenRes.reason;
    }
    return {
      ok: true,
      fileName,
      lockPath,
      packages,
      isHiddenLockfile: false,
      hiddenPackages,
      hiddenLockfileError,
    };
  }

  const hiddenRes = readJson(hiddenPath, maxBytes);
  if (!hiddenRes?.ok) {
    if (hiddenRes?.reason === 'missing') {
      return { ok: false, reason: 'missing-lockfile' };
    }
    return {
      ok: false,
      reason: `unreadable-lockfile (${hiddenRes?.reason || 'unreadable'})`,
      fileName: HIDDEN_LOCKFILE_REL,
    };
  }
  const hiddenPackages = extractPackages(hiddenRes);
  if (!hiddenPackages) {
    return { ok: false, reason: 'missing-packages-map', fileName: HIDDEN_LOCKFILE_REL };
  }
  return {
    ok: true,
    fileName: HIDDEN_LOCKFILE_REL,
    lockPath: hiddenPath,
    packages: hiddenPackages,
    isHiddenLockfile: true,
    hiddenPackages,
    hiddenLockfileError: null,
  };
}

/**
 * Verify that when `node_modules/.package-lock.json` exists alongside a root lockfile,
 * its entry for `relPath` agrees on `(pkgName, expectedVersion)` and has a pinnable `resolved` URL.
 * Real `npm install-scripts approve` reads `node_modules/.package-lock.json` via `Arborist.loadActual()`;
 * if it is stale or missing `resolved`, npm falls back to unpinned approval or fails with `ENOMATCH`.
 *
 * @param {{ isHiddenLockfile?: boolean, hiddenPackages?: Record<string, any> | null, hiddenLockfileError?: string | null } | null | undefined} lockfile
 * @param {string} relPath
 * @param {string} pkgName
 * @param {string} expectedVersion
 * @param {(resolved: unknown, pkgName: string, version: string) => boolean} isPinnableTarballUrl
 * @param {(relKey: string) => string | null} derivePkgName
 * @returns {{ ok: boolean, reason?: 'unreadable-hidden-lockfile' | 'stale-hidden-lockfile' }}
 */
export function checkHiddenLockfileAgreement(
  lockfile,
  relPath,
  pkgName,
  expectedVersion,
  isPinnableTarballUrl,
  derivePkgName
) {
  if (!lockfile || lockfile.isHiddenLockfile) return { ok: true };
  if (lockfile.hiddenLockfileError) {
    return { ok: false, reason: 'unreadable-hidden-lockfile' };
  }
  const hiddenPackages = lockfile.hiddenPackages;
  if (!hiddenPackages) return { ok: true };

  const entry =
    Object.prototype.hasOwnProperty.call(hiddenPackages, relPath) &&
    hiddenPackages[relPath] &&
    typeof hiddenPackages[relPath] === 'object' &&
    !Array.isArray(hiddenPackages[relPath])
      ? hiddenPackages[relPath]
      : null;
  if (!entry || entry.link === true || entry.inBundle === true) {
    return { ok: false, reason: 'stale-hidden-lockfile' };
  }
  const canonicalName =
    typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : derivePkgName(relPath);
  const entryVer = typeof entry.version === 'string' ? entry.version.trim() : '';
  if (
    canonicalName !== pkgName ||
    entryVer !== expectedVersion ||
    !isPinnableTarballUrl(entry.resolved, pkgName, expectedVersion)
  ) {
    return { ok: false, reason: 'stale-hidden-lockfile' };
  }
  return { ok: true };
}

/**
 * Collect all non-bundled, non-linked versions of `pkgName` currently recorded in `lockPackages`.
 * Used to distinguish genuinely stale `allowScripts` pins from live installed sibling versions.
 *
 * @param {Record<string, any> | null | undefined} lockPackages
 * @param {string} pkgName
 * @param {(relKey: string) => string | null} derivePkgName
 * @returns {Set<string>}
 */
export function findInstalledVersionsInLockfile(lockPackages, pkgName, derivePkgName) {
  const versions = new Set();
  if (!lockPackages || typeof lockPackages !== 'object' || Array.isArray(lockPackages)) {
    return versions;
  }
  for (const [relKey, entry] of Object.entries(lockPackages)) {
    if (!relKey || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.link === true || entry.inBundle === true) continue;
    const canonicalName =
      typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : derivePkgName(relKey);
    if (canonicalName !== pkgName) continue;
    const ver = typeof entry.version === 'string' ? entry.version.trim() : '';
    if (ver) versions.add(ver);
  }
  return versions;
}

/**
 * Format the refusal error when npm writes an unpinned allowScripts key instead of a version pin,
 * adding actionable lockfile-refresh guidance when npm reported a missing `resolved` URL.
 *
 * @param {string} pkgName
 * @param {string} targetSpec
 * @param {string[]} approveOutputLines
 * @param {string} safePrefixDir
 * @param {string} restoreNote
 * @returns {string}
 */
export function formatUnpinnedApprovalError(pkgName, targetSpec, approveOutputLines, safePrefixDir, restoreNote) {
  const sawMissingResolved =
    Array.isArray(approveOutputLines) && approveOutputLines.some((line) => NPM_MISSING_RESOLVED_URL_RE.test(line));
  if (sawMissingResolved) {
    return (
      `Refused: npm wrote an unpinned allowScripts entry for ${pkgName} instead of pinning ${targetSpec} ` +
      `because ${HIDDEN_LOCKFILE_REL} lacks a pinnable registry "resolved" URL. ` +
      `Run \`npm install\` in ${safePrefixDir} to refresh the lockfile, then retry.${restoreNote}`
    );
  }
  return `Refused: npm wrote an unpinned allowScripts entry for ${pkgName} instead of pinning ${targetSpec}.${restoreNote}`;
}

/**
 * Statuses from `inspectInstalledAndLockfileSpec` that prevent version-pinned approval.
 * @param {string} status
 * @returns {boolean}
 */
export function isUnpinnableSpecStatus(status) {
  return (
    status === 'unpinnable' ||
    status === 'missing-lockfile-entry' ||
    status === 'missing-lockfile' ||
    status === 'stale-hidden-lockfile' ||
    status === 'unreadable-hidden-lockfile'
  );
}

/**
 * Format the withheld reason when one or more requested specs cannot be version-pinned.
 *
 * @param {Array<{ spec: string, status: string }>} unpinnable
 * @param {string} safePrefix
 * @returns {string}
 */
export function formatLockfileWithheldReason(unpinnable, safePrefix) {
  const specsText = unpinnable.map((u) => u.spec).join(', ');
  if (unpinnable.some((u) => u.status === 'stale-hidden-lockfile' || u.status === 'unreadable-hidden-lockfile')) {
    return (
      `No approve command is offered for ${specsText}: ${HIDDEN_LOCKFILE_REL} in ${safePrefix} is out of sync, ` +
      `unreadable, or lacks a pinnable registry \`resolved\` URL, so npm cannot pin a specific version. ` +
      `Run \`npm install\` in ${safePrefix} to refresh the lockfile, then review again.`
    );
  }
  const why = unpinnable.some((u) => u.status === 'unpinnable')
    ? 'the lockfile entry lacks a pinnable registry `resolved` URL (e.g. omit-lockfile-registry-resolved or a local link)'
    : unpinnable.some((u) => u.status === 'missing-lockfile-entry')
      ? 'the lockfile has no matching entry for the installed package'
      : 'no readable package-lock.json or npm-shrinkwrap.json exists in the prefix';
  return `No approve command is offered for ${specsText}: ${why}, so a version-pinned approval cannot be verified. Reinstall with a lockfile that records registry \`resolved\` URLs, then review again.`;
}

/**
 * Format a pre-approval verification failure for a single reviewed spec.
 *
 * @param {{ spec: string, pkgName: string, version: string | null }} parsed
 * @param {{ status: string, seenVersions?: string[] }} check
 * @param {string} safePrefixDir
 * @param {{ fileName?: string } | null} lockfile
 * @returns {string}
 */
export function formatSpecVerifyError(parsed, check, safePrefixDir, lockfile) {
  if (check.status === 'version-drift') {
    const seenStr = Array.isArray(check.seenVersions) && check.seenVersions.length > 0 ? check.seenVersions.join(', ') : 'missing';
    return `Refused approval: installed version of ${parsed.pkgName} (${seenStr}) no longer matches reviewed version ${parsed.version}. Refresh and review again.`;
  }
  if (check.status === 'stale-hidden-lockfile' || check.status === 'unreadable-hidden-lockfile') {
    return `Refused approval: ${HIDDEN_LOCKFILE_REL} in ${safePrefixDir} is out of sync, unreadable, or lacks a pinnable registry resolved URL for ${parsed.spec}; npm could fail or record an unpinned approval. Run \`npm install\` in ${safePrefixDir} to refresh the lockfile, then retry.`;
  }
  if (check.status === 'missing-lockfile') {
    return `Refused approval: cannot verify version-pinned identity for ${parsed.spec} because ${safePrefixDir} has no readable package-lock.json or npm-shrinkwrap.json. Review and approve manually with \`npm install-scripts\`.`;
  }
  if (check.status === 'unpinnable') {
    return `Refused approval: lockfile entry for ${parsed.spec} lacks a pinnable registry resolved URL (e.g. omit-lockfile-registry-resolved or local link); npm could record an unpinned approval. Review and approve manually.`;
  }
  if (check.status === 'missing-lockfile-entry') {
    return `Refused approval: installed ${parsed.spec} is missing a matching lockfile entry in ${lockfile?.fileName || 'package-lock.json'}; cannot guarantee a version-pinned approval. Review and approve manually.`;
  }
  return `Refused approval: reviewed package ${parsed.spec} is no longer installed in ${safePrefixDir}.`;
}
