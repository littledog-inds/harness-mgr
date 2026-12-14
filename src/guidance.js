// Shared zero-dependency guidance provenance schema, validator, and CLI/TUI formatters (#922).

import { c, theme, formatOsc8Link, isColorEnabled, wrapText } from './ansi.js';
import { sanitizeText, visibleLength, truncateVisible } from './text.js';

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

/**
 * Check whether options/environment explicitly disable terminal styling (NO_COLOR, HM_NO_COLOR, TERM=dumb, plain, noColor).
 * @param {{
 *   plain?: boolean,
 *   noColor?: boolean,
 *   env?: Record<string, string | undefined>,
 * }} [opts]
 * @returns {boolean}
 */
function isNoColorRequested(opts = {}) {
  if (opts?.plain === true || opts?.noColor === true) return true;
  const env = opts?.env || process.env;
  return Boolean(
    (env?.NO_COLOR && String(env.NO_COLOR).length > 0) ||
      (env?.HM_NO_COLOR && String(env.HM_NO_COLOR).length > 0) ||
      String(env?.TERM || '').trim().toLowerCase() === 'dumb'
  );
}

/**
 * Determine whether OSC-8 hyperlinks should be emitted for guidance sources.
 * Safely disabled under `NO_COLOR`, `HM_NO_COLOR`, `TERM=dumb`, `--plain`, `--no-color`, or non-TTY.
 * @param {{
 *   osc8?: boolean,
 *   plain?: boolean,
 *   noColor?: boolean,
 *   env?: Record<string, string | undefined>,
 *   stdout?: { isTTY?: boolean } | null,
 * }} [opts]
 * @returns {boolean}
 */
export function shouldEmitGuidanceOsc8(opts = {}) {
  if (isNoColorRequested(opts)) return false;
  if (opts?.osc8 !== undefined) return Boolean(opts.osc8);
  const tty = opts?.stdout !== undefined ? Boolean(opts.stdout?.isTTY) : Boolean(process.stdout?.isTTY);
  return isColorEnabled() && tty;
}

/**
 * Format `guidance.source` as an OSC-8 clickable link when `url` is `https://` and terminal supports it,
 * or sanitized plain text otherwise.
 * @param {GuidanceProvenance | null | undefined} guidance
 * @param {{
 *   osc8?: boolean,
 *   plain?: boolean,
 *   noColor?: boolean,
 *   env?: Record<string, string | undefined>,
 *   stdout?: { isTTY?: boolean } | null,
 * }} [opts]
 * @returns {string}
 */
export function formatGuidanceSource(guidance, opts = {}) {
  if (!guidance || typeof guidance.source !== 'string') return '';
  const safeSource = sanitizeText(guidance.source.trim());
  if (!safeSource) return '';
  if (guidance.url && isValidGuidanceUrl(guidance.url) && shouldEmitGuidanceOsc8(opts)) {
    return formatOsc8Link(safeSource, guidance.url, { enabled: true });
  }
  return safeSource;
}

/**
 * Style a guidance `basis` token for TUI rendering.
 * @param {string} basis
 * @returns {string}
 */
export function styleGuidanceBasisTui(basis) {
  const safe = sanitizeText(String(basis || ''));
  switch (safe) {
    case 'security-advisory':
      return theme.warn(safe);
    case 'spec':
      return theme.accent2(safe);
    case 'vendor-doc':
      return theme.info(safe);
    default:
      return theme.subtle(safe);
  }
}

/**
 * Format a compact single-line CLI summary of guidance provenance (`Basis: <basis> · Source: <source>`).
 * @param {GuidanceProvenance | null | undefined} guidance
 * @param {{
 *   osc8?: boolean,
 *   plain?: boolean,
 *   noColor?: boolean,
 *   env?: Record<string, string | undefined>,
 *   stdout?: { isTTY?: boolean } | null,
 *   styled?: boolean,
 * }} [opts]
 * @returns {string}
 */
export function formatGuidanceCliLine(guidance, opts = {}) {
  if (!guidance || !validateGuidance(guidance).ok) return '';
  const basis = sanitizeText(guidance.basis);
  const source = formatGuidanceSource(guidance, opts);
  if (opts?.styled === false || isNoColorRequested(opts) || !isColorEnabled()) {
    return `Basis: ${basis} · Source: ${source}`;
  }
  const basisStyled =
    basis === 'security-advisory'
      ? c.yellow(basis)
      : basis === 'spec' || basis === 'vendor-doc'
        ? c.cyan(basis)
        : c.gray(basis);
  return `${c.gray('Basis:')} ${basisStyled} ${c.gray('· Source:')} ${c.gray(source)}`;
}

/**
 * Build TUI inspector key-value rows (`Basis` and `Source`) for a guidance provenance object.
 * @param {GuidanceProvenance | null | undefined} guidance
 * @param {number} innerW
 * @param {(label: string, value: string, width: number) => string} kvRowFn
 * @param {{
 *   osc8?: boolean,
 *   plain?: boolean,
 *   noColor?: boolean,
 *   env?: Record<string, string | undefined>,
 *   stdout?: { isTTY?: boolean } | null,
 * }} [opts]
 * @returns {string[]}
 */
export function buildGuidanceInspectorRows(guidance, innerW, kvRowFn, opts = {}) {
  if (!guidance || !validateGuidance(guidance).ok) return [];
  const sourceVal = formatGuidanceSource(guidance, opts);
  const basisRow = kvRowFn('Basis', styleGuidanceBasisTui(guidance.basis), innerW);
  const sourceRow = kvRowFn('Source', theme.subtle(sourceVal), innerW);
  return [basisRow, sourceRow];
}

/**
 * Build wrapped TUI card lines (`Basis` + `Source`) for modal layouts such as the Guided Settings Advisor.
 * @param {GuidanceProvenance | null | undefined} guidance
 * @param {number} maxWidth
 * @param {{
 *   osc8?: boolean,
 *   plain?: boolean,
 *   noColor?: boolean,
 *   env?: Record<string, string | undefined>,
 *   stdout?: { isTTY?: boolean } | null,
 *   indent?: string,
 * }} [opts]
 * @returns {string[]}
 */
export function buildGuidanceCardLines(guidance, maxWidth, opts = {}) {
  if (!guidance || !validateGuidance(guidance).ok) return [];
  const indent = typeof opts?.indent === 'string' ? opts.indent : '  ';
  const avail = Math.max(12, maxWidth - visibleLength(indent));
  const basisLine = truncateVisible(`${indent}${theme.muted('Basis:')}  ${styleGuidanceBasisTui(guidance.basis)}`, maxWidth);
  const sourceText = formatGuidanceSource(guidance, opts);
  const singleSource = `${indent}${theme.muted('Source:')} ${theme.subtle(sourceText)}`;
  if (visibleLength(singleSource) <= maxWidth) {
    return [basisLine, singleSource];
  }
  if (guidance.url && isValidGuidanceUrl(guidance.url) && shouldEmitGuidanceOsc8(opts)) {
    return [basisLine, truncateVisible(singleSource, maxWidth)];
  }
  const wrapped = wrapText(sanitizeText(guidance.source.trim()), Math.max(8, avail - 8));
  const out = [basisLine];
  for (let i = 0; i < wrapped.length; i++) {
    const prefix = i === 0 ? `${indent}${theme.muted('Source:')} ` : `${indent}        `;
    out.push(truncateVisible(`${prefix}${theme.subtle(wrapped[i])}`, maxWidth));
  }
  return out;
}
