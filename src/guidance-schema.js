// Pure, zero-dependency guidance provenance schema and validator (#922).
// Zero runtime dependencies, zero I/O or stdout/stderr side effects on import.

export const GUIDANCE_BASES = Object.freeze(['vendor-doc', 'spec', 'security-advisory', 'hm-heuristic']);
const GUIDANCE_BASIS_SET = new Set(GUIDANCE_BASES);
export const GUIDANCE_VERIFIED_DATE = '2026-12-13';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_SOURCE_LENGTH = 240;
const MAX_URL_LENGTH = 2048;

/**
 * @typedef {'vendor-doc' | 'spec' | 'security-advisory' | 'hm-heuristic'} GuidanceBasis
 * @typedef {{
 *   basis: GuidanceBasis,
 *   source: string,
 *   url?: string,
 *   verifiedAt: string,
 * }} GuidanceProvenance
 */

/**
 * Verify `value` is a real YYYY-MM-DD calendar date.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidGuidanceDate(value) {
  if (typeof value !== 'string') return false;
  const m = ISO_DATE_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2020 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

/**
 * Verify `value` is a safe `https://` URL with no credentials, whitespace, or control chars.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidGuidanceUrl(value) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_URL_LENGTH) return false;
  if (CONTROL_CHAR_RE.test(value) || /\s/.test(value)) return false;
  if (!value.startsWith('https://')) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:') return false;
    if (!parsed.hostname) return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate a `guidance` provenance record against the shared schema.
 * @param {unknown} guidance
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateGuidance(guidance) {
  /** @type {string[]} */
  const errors = [];
  if (!guidance || typeof guidance !== 'object' || Array.isArray(guidance)) {
    return { ok: false, errors: ['guidance must be a plain object'] };
  }
  const rec = /** @type {Record<string, unknown>} */ (guidance);
  if (typeof rec.basis !== 'string' || !GUIDANCE_BASIS_SET.has(/** @type {GuidanceBasis} */ (rec.basis))) {
    errors.push(`guidance.basis must be one of: ${GUIDANCE_BASES.join(', ')}`);
  }
  if (typeof rec.source !== 'string' || rec.source.trim().length === 0) {
    errors.push('guidance.source must be a non-empty string');
  } else if (rec.source.length > MAX_SOURCE_LENGTH) {
    errors.push(`guidance.source exceeds ${MAX_SOURCE_LENGTH} characters`);
  } else if (CONTROL_CHAR_RE.test(rec.source)) {
    errors.push('guidance.source must not contain control characters');
  }
  if (rec.url !== undefined && !isValidGuidanceUrl(rec.url)) {
    errors.push('guidance.url must be a valid https:// URL without credentials or whitespace');
  }
  if (!isValidGuidanceDate(rec.verifiedAt)) {
    errors.push('guidance.verifiedAt must be a valid YYYY-MM-DD ISO calendar date');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Normalize and freeze a valid guidance provenance object; throws on schema violation.
 * @param {GuidanceProvenance} guidance
 * @param {string} [context]
 * @returns {Readonly<GuidanceProvenance>}
 */
export function assertValidGuidance(guidance, context = 'guidance') {
  const res = validateGuidance(guidance);
  if (!res.ok) {
    throw new Error(`Invalid ${context}: ${res.errors.join('; ')}`);
  }
  /** @type {GuidanceProvenance} */
  const normalized = {
    basis: guidance.basis,
    source: guidance.source.trim(),
    ...(guidance.url !== undefined ? { url: guidance.url } : {}),
    verifiedAt: guidance.verifiedAt,
  };
  return Object.freeze(normalized);
}

/**
 * Construct a validated, frozen provenance record.
 * @param {{
 *   basis: GuidanceBasis,
 *   source: string,
 *   url?: string,
 *   verifiedAt?: string,
 * }} spec
 * @returns {Readonly<GuidanceProvenance>}
 */
export function createGuidance({ basis, source, url, verifiedAt = GUIDANCE_VERIFIED_DATE }) {
  return assertValidGuidance(
    url !== undefined ? { basis, source, url, verifiedAt } : { basis, source, verifiedAt },
    `guidance(${basis})`
  );
}

/**
 * Return a plain JSON-serializable clone of a valid guidance object, or `null` if invalid.
 * @param {unknown} guidance
 * @returns {GuidanceProvenance | null}
 */
export function cloneGuidance(guidance) {
  if (!validateGuidance(guidance).ok) return null;
  const g = /** @type {GuidanceProvenance} */ (guidance);
  return {
    basis: g.basis,
    source: g.source.trim(),
    ...(g.url !== undefined ? { url: g.url } : {}),
    verifiedAt: g.verifiedAt,
  };
}
