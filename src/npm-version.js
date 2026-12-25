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
