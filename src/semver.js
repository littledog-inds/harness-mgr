export const SAFE_SEMVER_VER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// npm permits up to 256 characters. Reject empty identifiers and leading zeroes
// on numeric prerelease identifiers, but allow zero-padded build metadata.
export function validNpmVersion(version) {
  if (typeof version !== 'string' || version.length > 256 || !SAFE_SEMVER_VER_RE.test(version)) return false;
  const [release, build] = version.split('+');
  const [core, ...prerelease] = release.split('-');
  if (core.split('.').some(n => /^0\d/.test(n) || !Number.isSafeInteger(Number(n)))) return false;
  if (build?.split('.').includes('')) return false;
  return !prerelease.length || prerelease.join('-').split('.').every(id => id && !/^0\d+$/.test(id));
}

/**
 * Parse semver "major.minor.patch[-prerelease]" for comparison.
 * @param {unknown} ver
 * @returns {{ major: string, minor: string, patch: string, pre: string | null } | null}
 */
function parseSemverLoose(ver) {
  if (!ver || typeof ver !== 'string') return null;
  const clean = ver.trim().replace(/^v/i, '');
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: m[1],
    minor: m[2],
    patch: m[3],
    pre: m[4] || null,
  };
}

/**
 * Compare two all-digit SemVer identifiers exactly: digit count first, then lexical order.
 * `Number` loses precision above 2^53, so `9007199254740993` and `9007199254740992` would compare equal.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
function compareNumericIdentifiers(a, b) {
  const na = a.replace(/^0+(?=\d)/, '');
  const nb = b.replace(/^0+(?=\d)/, '');
  if (na.length !== nb.length) return na.length < nb.length ? -1 : 1;
  if (na === nb) return 0;
  return na < nb ? -1 : 1;
}

/**
 * Compare two SemVer strings: returns -1 if a < b, 0 if equal, 1 if a > b, null if uncomparable.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {-1 | 0 | 1 | null}
 */
export function compareSemverSafe(a, b) {
  const pa = parseSemverLoose(a);
  const pb = parseSemverLoose(b);
  if (!pa || !pb) return null;
  for (const part of /** @type {const} */ (['major', 'minor', 'patch'])) {
    const coreDiff = compareNumericIdentifiers(pa[part], pb[part]);
    if (coreDiff !== 0) return coreDiff;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  const aParts = pa.pre.split('.');
  const bParts = pb.pre.split('.');
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    if (i >= aParts.length) return -1;
    if (i >= bParts.length) return 1;
    const ai = aParts[i];
    const bi = bParts[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const numDiff = compareNumericIdentifiers(ai, bi);
      if (numDiff !== 0) return numDiff;
      continue;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}
