export const SAFE_NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;
const SAFE_SCOOP_PKG_RE = /^[a-z0-9][a-z0-9._+-]{0,63}$/i;
const SAFE_WINGET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,95}$/;
const SAFE_BREW_PKG_RE = /^[a-z0-9][a-z0-9._+-]{0,63}(?:@[a-z0-9._-]{1,31})?$/i;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function sanitizeNpmPkgName(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CTRL_CHAR_RE.test(trimmed) || trimmed.includes('..') || trimmed.endsWith('.')) return null;
  return SAFE_NPM_PKG_RE.test(trimmed) ? trimmed : null;
}

export function sanitizeScoopPkgName(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CTRL_CHAR_RE.test(trimmed) || trimmed.includes('..') || trimmed.endsWith('.')) return null;
  return SAFE_SCOOP_PKG_RE.test(trimmed) ? trimmed : null;
}

export function sanitizeWingetPackageId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CTRL_CHAR_RE.test(trimmed) || trimmed.includes('..') || trimmed.endsWith('.')) return null;
  return SAFE_WINGET_ID_RE.test(trimmed) ? trimmed : null;
}

export function sanitizeBrewPkgName(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    CTRL_CHAR_RE.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.endsWith('.') ||
    /\.rb$/i.test(trimmed)
  ) {
    return null;
  }
  return SAFE_BREW_PKG_RE.test(trimmed) ? trimmed : null;
}
