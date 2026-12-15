// #682: report which installer error code made a child such as `skills add` fail, so
// `hm install --json` says more than the exit code.
//
// Only the bracketed code (for example `[SKILLS_NO_MATCHING_SKILLS]`) or fixed TLS diagnostic
// code (`[TLS_UNKNOWN_ISSUER]`) is kept, never the text around it: that text can echo
// credentials, and a per-line redactor cannot see multi-line secrets.

import {
  TLS_UNKNOWN_ISSUER_CODE,
  buildTlsProxyFailureHint,
  isTlsUnknownIssuerError,
} from '../tls-proxy-hints.js';

const MAX_CODES = 4;
const MAX_REASON_CHARS = 200;
// The code needs an underscore, so log levels (`[INFO]`) and `[REDACTED]` markers do not match.
const CODE_RE = /\[[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\]/g;

/**
 * @param {string} text
 * @param {boolean} isMeta
 * @returns {string[]}
 */
function extractCodesFromText(text, isMeta) {
  /** @type {string[]} */
  const found = text.match(CODE_RE) || [];
  if (!isMeta && isTlsUnknownIssuerError(text) && !found.includes(TLS_UNKNOWN_ISSUER_CODE)) {
    return [...found, TLS_UNKNOWN_ISSUER_CODE];
  }
  return found;
}

/**
 * @returns {{
 *   push: (line: unknown, meta?: unknown) => void,
 *   reason: () => string,
 *   hasTlsUnknownIssuer: () => boolean,
 *   hint: (opts?: { retriedWithSystemCerts?: boolean }) => string | null,
 *   tap: <A extends unknown[]>(onLine: (line: unknown, isErr: unknown, meta?: unknown, ...rest: A) => void) =>
 *     (line: unknown, isErr: unknown, meta?: unknown, ...rest: A) => void,
 *   message: (code: unknown, actionLabel?: string) => string,
 * }}
 */
export function createFailureReasonCollector() {
  /** @type {string[]} */
  const codes = [];
  let sawTlsFinal = false;
  // The stream parser never flushes an unterminated last line as final, so keep its latest preview.
  /** @type {Map<string, { text: string, isMeta: boolean }>} */
  const previews = new Map();
  const add = (/** @type {string} */ text, /** @type {boolean} */ isMeta) => {
    if (!isMeta && isTlsUnknownIssuerError(text)) sawTlsFinal = true;
    for (const code of extractCodesFromText(text, isMeta)) {
      if (codes.includes(code)) continue;
      codes.push(code);
      if (codes.length > MAX_CODES) codes.shift();
    }
  };
  const collector = {
    /** @param {unknown} line @param {unknown} [meta] */
    push(line, meta) {
      const info =
        meta && typeof meta === 'object'
          ? /** @type {{ final?: unknown, stream?: unknown, isRetryStart?: unknown }} */ (meta)
          : {};
      if (info.isRetryStart === true) {
        codes.length = 0;
        previews.clear();
        sawTlsFinal = false;
        return;
      }
      const text = String(line ?? '').slice(0, 1000);
      const stream = typeof info.stream === 'string' ? info.stream : 'stdout';
      const isMeta = stream === 'meta';
      if (info.final === false) {
        previews.set(stream, { text, isMeta });
        return;
      }
      previews.delete(stream);
      add(text, isMeta);
    },
    reason() {
      const all = [...codes];
      for (const entry of previews.values()) {
        for (const code of extractCodesFromText(entry.text, entry.isMeta)) {
          if (!all.includes(code)) all.push(code);
        }
      }
      return all.slice(-MAX_CODES).join(' ').slice(0, MAX_REASON_CHARS);
    },
    hasTlsUnknownIssuer() {
      if (sawTlsFinal) return true;
      for (const entry of previews.values()) {
        if (!entry.isMeta && isTlsUnknownIssuerError(entry.text)) return true;
      }
      return false;
    },
    /** @param {{ retriedWithSystemCerts?: boolean }} [opts] */
    hint(opts = {}) {
      return collector.hasTlsUnknownIssuer() ? buildTlsProxyFailureHint(opts) : null;
    },
    // Wrap only the target install's line callback, so prerequisite output never becomes its reason.
    /** @param {(line: unknown, isErr: unknown, meta?: unknown, ...rest: any[]) => void} onLine */
    tap(onLine) {
      return (line, isErr, meta, ...rest) => {
        collector.push(line, meta);
        onLine(line, isErr, meta, ...rest);
      };
    },
    /** @param {unknown} code @param {string} [actionLabel] */
    message(code, actionLabel = 'Install') {
      const why = collector.reason();
      return `${actionLabel} failed (exit code ${code ?? 1})${why ? `: ${why}` : ''}`;
    },
  };
  return collector;
}
