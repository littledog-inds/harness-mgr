import { sanitizeText } from './text.js';

/**
 * Strip userinfo, query parameters, and hash fragments from a URL, leaving only `origin + pathname`
 * (or `<protocol>//<redacted>` for opaque origins).
 *
 * @param {string} rawUrl
 * @param {{
 *   empty?: string,
 *   fallback?: string,
 *   httpOnly?: boolean,
 *   sanitize?: boolean,
 * }} [opts]
 * @returns {string}
 * @feature secret-redaction
 * @boundary Strips URL credentials, query strings, and fragments before logging or displaying URLs.
 */
export function redactUrlOriginPath(rawUrl, { empty = '', fallback = '<invalid-url>', httpOnly = false, sanitize = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return empty;
  try {
    const u = new URL(rawUrl.trim());
    if (httpOnly && u.protocol !== 'https:' && u.protocol !== 'http:') {
      return fallback;
    }
    const out = u.origin && u.origin !== 'null' ? `${u.origin}${u.pathname}` : `${u.protocol}//<redacted>`;
    return sanitize ? sanitizeText(out) : out;
  } catch {
    return fallback;
  }
}

/**
 * Redact embedded `http(s)://` URLs inside arbitrary display or log text using `redactUrlOriginPath`.
 *
 * @param {string} text
 * @param {{
 *   pattern?: RegExp,
 *   empty?: string,
 *   fallback?: string,
 *   httpOnly?: boolean,
 *   sanitize?: boolean,
 * }} [opts]
 * @returns {string}
 * @feature secret-redaction
 * @boundary Redacts credentials, query parameters, and fragments from embedded HTTP(S) URLs in text.
 */
export function redactHttpUrlsInText(text, opts = {}) {
  if (typeof text !== 'string' || !text) return '';
  const pattern = opts.pattern || /https?:\/\/[^\s"<>]+/gi;
  return text.replace(pattern, (match) => redactUrlOriginPath(match.replace(/'+$/, ''), opts));
}
