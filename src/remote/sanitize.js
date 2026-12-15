// Terminal escape / OSC-52 sanitizer for remote RPC payloads (#676).
// Strips 7-bit/8-bit OSC (including OSC-52 clipboard writes and OSC-8 links),
// DCS/SOS/PM/APC, CSI, ESC sequences, and control characters from untrusted remote strings.

const OSC_7BIT_RE = /\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g;
const OSC_8BIT_RE = /\x9d[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g;
const DCS_STR_RE = /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)?/g;
const CSI_7BIT_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const CSI_8BIT_RE = /\x9b[0-?]*[ -/]*[@-~]/g;
const ESC_2BYTE_RE = /\x1b[@-Z\\-_]/g;
const STRAY_ESC_RE = /\x1b/g;
const CTRL_MULTILINE_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const CTRL_SINGLELINE_RE = /[\x00-\x1f\x7f-\x9f]/g;

const DISALLOWED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SANITIZE_DEPTH = 32;

/**
 * Strip terminal escape sequences (OSC-52, OSC-8, DCS, CSI, ESC) and control chars from a string.
 *
 * @param {unknown} input
 * @param {{ multiline?: boolean }} [opts]
 * @returns {string}
 */
export function sanitizeRemoteString(input, opts = {}) {
  const multiline = opts?.multiline === true;
  const raw = String(input ?? '').replace(/\r\n?/g, '\n');
  const stripped = raw
    .replace(OSC_7BIT_RE, '')
    .replace(OSC_8BIT_RE, '')
    .replace(DCS_STR_RE, '')
    .replace(CSI_7BIT_RE, '')
    .replace(CSI_8BIT_RE, '')
    .replace(ESC_2BYTE_RE, '')
    .replace(STRAY_ESC_RE, '');
  if (multiline) {
    return stripped.replace(CTRL_MULTILINE_RE, '');
  }
  return stripped.replace(/\n+/g, ' ').replace(CTRL_SINGLELINE_RE, '');
}

/**
 * Recursively sanitize every string and object key in a JSON-compatible remote payload
 * against terminal escape (OSC-52, CSI, DCS, C0/C1) and prototype-pollution injection.
 *
 * @param {unknown} value
 * @param {{ multiline?: boolean }} [opts]
 * @returns {any}
 */
export function sanitizeRemotePayload(value, opts = {}) {
  const multiline = opts?.multiline === true;
  const seen = new WeakSet();

  /**
   * @param {unknown} node
   * @param {number} depth
   * @returns {any}
   */
  const walk = (node, depth) => {
    if (node === null || node === undefined) return node ?? null;
    if (typeof node === 'string') return sanitizeRemoteString(node, { multiline });
    if (typeof node === 'boolean') return node;
    if (typeof node === 'number') return Number.isFinite(node) ? node : null;
    if (typeof node === 'bigint') return String(node);
    if (typeof node !== 'object') return null;

    if (depth >= MAX_SANITIZE_DEPTH) return '[TRUNCATED]';
    if (seen.has(node)) return '[CIRCULAR]';
    seen.add(node);

    try {
      if (node instanceof Date) {
        return Number.isNaN(node.getTime()) ? null : node.toISOString();
      }
      if (Array.isArray(node)) {
        return node.map((item) => walk(item, depth + 1));
      }
      /** @type {Record<string, any>} */
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
        const safeKey = sanitizeRemoteString(k, { multiline: false });
        if (!safeKey || DISALLOWED_KEYS.has(safeKey)) continue;
        out[safeKey] = walk(v, depth + 1);
      }
      return out;
    } finally {
      seen.delete(node);
    }
  };

  return walk(value, 0);
}
