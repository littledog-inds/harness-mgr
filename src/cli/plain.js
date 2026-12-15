import { stripAnsi } from '../ansi.js';

const REMAINING_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const REMAINING_CSI_RE = /\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g;
const REMAINING_ESC2_RE = /\x1b[@-Z\\-_]/g;
const EDGE_DELIM_RE = /^[\r\n\t\v\f\u2028\u2029]+|[\r\n\t\v\f\u2028\u2029]+$/g;
const TSV_BREAK_RE = /[\r\n\t\v\f\u2028\u2029]+/g;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]+/g;

/**
 * Sanitize a single scalar value into a safe, non-truncating TSV field.
 * Strips ANSI/OSC escapes, replaces record delimiters (`\t`, `\r`, `\n`, `\u2028`, `\u2029`, etc.)
 * with single spaces, strips unsafe control characters (`\x00-\x1f`, `\x7f-\x9f`),
 * preserves ordinary internal spaces verbatim (e.g. paths with multiple spaces),
 * and returns `'-'` for empty/null/whitespace-only values so column indices stay stable under `awk`/`cut -f`.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function sanitizeTsvField(value) {
  if (value === null || value === undefined) return '-';
  const cleaned = stripAnsi(String(value))
    .replace(REMAINING_OSC_RE, '')
    .replace(REMAINING_CSI_RE, '')
    .replace(REMAINING_ESC2_RE, '')
    .replace(EDGE_DELIM_RE, '')
    .replace(TSV_BREAK_RE, ' ')
    .replace(CTRL_CHAR_RE, '');
  return cleaned.trim().length > 0 ? cleaned : '-';
}

/**
 * Format an ordered sequence of fields as a single tab-separated line
 * with zero ANSI escapes, zero decorative icons, and zero truncation.
 *
 * @param {Iterable<unknown> | null | undefined} fields
 * @returns {string}
 */
export function formatTsvRecord(fields) {
  if (!fields) return '';
  const list = Array.isArray(fields) ? fields : Array.from(fields);
  return list.map(sanitizeTsvField).join('\t');
}

/**
 * Emit one sanitized TSV record per line via `writeFn`.
 * Empty inputs emit zero lines so shell pipelines handle empty results cleanly with exit 0.
 *
 * @param {Iterable<Iterable<unknown> | string> | null | undefined} records
 * @param {(line: string) => unknown} [writeFn]
 * @returns {number}
 */
export function writePlainRecords(records, writeFn = (line) => console.log(line)) {
  if (!records) return 0;
  let count = 0;
  for (const record of records) {
    if (record === null || record === undefined) continue;
    const line =
      typeof record === 'string'
        ? record.split('\t').map(sanitizeTsvField).join('\t')
        : formatTsvRecord(record);
    writeFn(line);
    count += 1;
  }
  return count;
}

/**
 * Return true when `--plain` one-record-per-line TSV output mode is active on the CLI context.
 *
 * @param {{ plain?: boolean, plainMode?: boolean, flags?: Set<string> | null } | null | undefined} ctx
 * @returns {boolean}
 */
export function isPlainMode(ctx) {
  return Boolean(ctx?.plain || ctx?.plainMode || ctx?.flags?.has?.('--plain'));
}

/**
 * Return true when `-q` / `--quiet` output suppression mode is active on the CLI context.
 *
 * @param {{ quiet?: boolean, quietMode?: boolean, flags?: Set<string> | null } | null | undefined} ctx
 * @returns {boolean}
 */
export function isQuietMode(ctx) {
  return Boolean(
    ctx?.quiet || ctx?.quietMode || ctx?.flags?.has?.('-q') || ctx?.flags?.has?.('--quiet')
  );
}

export function uniqueCsv(values) {
  const seen = new Set();
  const out = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.join(',');
}
