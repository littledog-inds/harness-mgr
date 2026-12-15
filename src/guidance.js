// Shared zero-dependency guidance provenance schema, validator, and CLI/TUI formatters (#922).

import { c, theme, formatOsc8Link, isColorEnabled, wrapText } from './ansi.js';
import { sanitizeText, visibleLength, truncateVisible } from './text.js';
import {
  GUIDANCE_BASES,
  GUIDANCE_VERIFIED_DATE,
  isValidGuidanceDate,
  isValidGuidanceUrl,
  validateGuidance,
  assertValidGuidance,
  createGuidance,
  cloneGuidance,
} from './guidance-schema.js';

export {
  GUIDANCE_BASES,
  GUIDANCE_VERIFIED_DATE,
  isValidGuidanceDate,
  isValidGuidanceUrl,
  validateGuidance,
  assertValidGuidance,
  createGuidance,
  cloneGuidance,
};

/**
 * @typedef {import('./guidance-schema.js').GuidanceBasis} GuidanceBasis
 * @typedef {import('./guidance-schema.js').GuidanceProvenance} GuidanceProvenance
 */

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
