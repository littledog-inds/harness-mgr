// Local-time formatting and strict `before:<local-time>` parsing for backup snapshots (#645).
// Pure JS with zero external dependencies; works consistently across Windows, macOS, Linux, and WSL.

import { sanitizeText } from './text.js';

/**
 * Zero-pad a non-negative integer to at least 2 digits.
 *
 * @param {number} n
 * @returns {string}
 */
export function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Format a compact local timezone label for `date` (e.g. `PST`, `UTC`, `UTC-08:00`, `UTC+05:30`).
 * Never throws on minimal-ICU builds.
 *
 * @param {Date} date
 * @returns {string}
 */
export function formatLocalTimezoneLabel(date) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(date);
    const tz = parts.find((p) => p.type === 'timeZoneName')?.value?.trim() || '';
    if (tz && /^[A-Za-z][A-Za-z0-9+:-]{1,9}$/.test(tz)) {
      return tz;
    }
  } catch {
    // Minimal ICU or unsupported locale: fall through to numeric UTC offset.
  }
  const offMin = -date.getTimezoneOffset();
  if (offMin === 0) return 'UTC';
  const sign = offMin >= 0 ? '+' : '-';
  const abs = Math.abs(offMin);
  const hh = pad2(Math.floor(abs / 60));
  const mm = pad2(abs % 60);
  return mm === '00' ? `UTC${sign}${hh}` : `UTC${sign}${hh}:${mm}`;
}

/**
 * Format an ISO-8601 UTC timestamp in the user's local timezone with an explicit timezone label.
 *
 * @param {string | number | Date | null | undefined} isoOrDate
 * @param {{ includeSeconds?: boolean, includeTz?: boolean, fallback?: string }} [opts]
 * @returns {string}
 */
export function formatLocalBackupTime(isoOrDate, opts = {}) {
  const includeSeconds = opts.includeSeconds !== false;
  const includeTz = opts.includeTz !== false;
  const fallback = typeof opts.fallback === 'string' ? opts.fallback : '-';
  if (isoOrDate === null || isoOrDate === undefined || isoOrDate === '') return fallback;
  const date = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (!Number.isFinite(date.getTime())) {
    const clean = sanitizeText(String(isoOrDate)).replace(/[\r\n]+/g, ' ').trim();
    return clean || fallback;
  }
  const y = date.getFullYear();
  const mo = pad2(date.getMonth() + 1);
  const d = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const mm = pad2(date.getMinutes());
  const ss = includeSeconds ? `:${pad2(date.getSeconds())}` : '';
  const tz = includeTz ? formatLocalTimezoneLabel(date) : '';
  return tz ? `${y}-${mo}-${d} ${hh}:${mm}${ss} ${tz}` : `${y}-${mo}-${d} ${hh}:${mm}${ss}`;
}

/**
 * Compact local-time label for TUI tables (`YYYY-MM-DD HH:MM <TZ>`).
 *
 * @param {string | number | Date | null | undefined} isoOrDate
 * @param {string} [fallback]
 * @returns {string}
 */
export function formatLocalBackupTimeCompact(isoOrDate, fallback = '-') {
  return formatLocalBackupTime(isoOrDate, { includeSeconds: false, includeTz: true, fallback });
}

/** @typedef {{ ok: true, cutoffMs: number } | { ok: false, code: 'EINVAL', error: string }} TimeResult */

/**
 * Return zero instants for a gap, one for ordinary times, or two for a repeated time.
 * @param {string} local Validated local ISO timestamp without an offset.
 * @param {number} wallMs Local fields stored as UTC, independent of the host zone.
 * @returns {[] | [number] | [number, number]}
 */
function localInstants(local, wallMs) {
  const Temporal = globalThis.Temporal;
  if (Temporal) {
    const plain = Temporal.PlainDateTime.from(local);
    const zone = Temporal.Now.timeZoneId();
    try {
      return [plain.toZonedDateTime(zone, { disambiguation: 'reject' }).epochMilliseconds];
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      const first = plain.toZonedDateTime(zone, { disambiguation: 'earlier' });
      // For gaps Temporal moves the clock to a different local time.
      if (!plain.equals(first.toPlainDateTime())) return [];
      const second = plain.toZonedDateTime(zone, { disambiguation: 'later' });
      return [first.epochMilliseconds, second.epochMilliseconds];
    }
  }

  // Node 22/24: Date picks the first occurrence. Probe the next day's offset
  // and accept a second instant only if it maps back to the same wall clock.
  const first = new Date(local);
  if (localFieldsMs(first) !== wallMs) return [];
  const earlier = first.getTime();
  const next = new Date(earlier + 86_400_000);
  const later = wallMs + (next.getTime() - localFieldsMs(next));
  return later > earlier && localFieldsMs(new Date(later)) === wallMs ? [earlier, later] : [earlier];
}

/**
 * @param {Date} wall Validated local fields stored as UTC.
 * @returns {TimeResult}
 */
function resolveLocalTime(wall) {
  const local = wall.toISOString().slice(0, -1).replace(/\.?0{1,3}$/, '');
  let instants;
  try {
    instants = localInstants(local, wall.getTime());
  } catch {
    return { ok: false, code: 'EINVAL', error: `Cannot resolve local time "${local}". Specify a UTC offset.` };
  }
  if (instants.length === 1) return { ok: true, cutoffMs: instants[0] };
  if (instants.length === 0) {
    return {
      ok: false, code: 'EINVAL',
      error: `Local time "${local}" does not exist in your time zone. Choose another time or specify a UTC offset.`,
    };
  }

  /** @param {number} instant */
  function candidate(instant) {
    const offset = (wall.getTime() - instant) / 60_000;
    // Historical offsets can include seconds, outside the parser's ±HH:MM syntax.
    if (!Number.isInteger(offset)) return `before:${new Date(instant).toISOString()}`;
    const abs = Math.abs(offset);
    return `before:${local}${offset < 0 ? '-' : '+'}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
  }
  return {
    ok: false, code: 'EINVAL',
    error: `Ambiguous local time "${local}". Choose "${candidate(instants[0])}" or "${candidate(instants[1])}".`,
  };
}

/** @param {Date} date */
function localFieldsMs(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(),
    date.getMinutes(), date.getSeconds(), date.getMilliseconds());
}

const RELATIVE_UNITS_MS = Object.freeze({
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
});

/**
 * Strictly parse `<local-time>` from a `before:<local-time>` snapshot ref.
 * Accepts:
 *   - `YYYY-MM-DD` (local midnight)
 *   - `YYYY-MM-DD HH:MM[:SS[.sss]]` or `YYYY-MM-DDTHH:MM[:SS[.sss]]` (local timezone)
 *   - `YYYY-MM-DDTHH:MM[:SS[.sss]](Z|[+-]HH:MM)` (explicit ISO timezone)
 *   - `HH:MM[:SS]` (today in local timezone)
 *   - `<N><s|m|h|d|w>` (relative duration before `nowMs`, e.g. `30m`, `2h`, `1d`)
 *
 * @param {string} raw
 * @param {number} [nowMs]
 * @returns {TimeResult}
 */
export function parseBeforeLocalTime(raw, nowMs = Date.now()) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) {
    return { ok: false, code: 'EINVAL', error: 'Empty timestamp in `before:<local-time>` snapshot reference.' };
  }

  // Relative duration (e.g. `30m`, `2h`, `1d`, `15m ago`)
  const relMatch = /^(\d{1,6})([smhdw])(?:\s+ago)?$/i.exec(text);
  if (relMatch) {
    const qty = Number(relMatch[1]);
    const unit = RELATIVE_UNITS_MS[relMatch[2].toLowerCase()];
    if (!Number.isFinite(qty) || qty <= 0 || !unit) {
      return { ok: false, code: 'EINVAL', error: `Invalid relative duration "${text}" in snapshot reference.` };
    }
    return { ok: true, cutoffMs: nowMs - qty * unit };
  }

  // Time-only today in local time (`HH:MM` or `HH:MM:SS`)
  const timeOnlyMatch = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (timeOnlyMatch) {
    const base = new Date(nowMs);
    const hh = Number(timeOnlyMatch[1]);
    const mm = Number(timeOnlyMatch[2]);
    const ss = timeOnlyMatch[3] !== undefined ? Number(timeOnlyMatch[3]) : 0;
    const wall = new Date(Date.UTC(base.getFullYear(), base.getMonth(), base.getDate(), hh, mm, ss));
    if (wall.getUTCFullYear() !== base.getFullYear() || hh > 23 || mm > 59 || ss > 59) {
      return { ok: false, code: 'EINVAL', error: `Invalid local time "${text}" in snapshot reference.` };
    }
    return resolveLocalTime(wall);
  }

  // Date-only (`YYYY-MM-DD`) in local time
  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnlyMatch) {
    const wall = new Date(Date.UTC(Number(dateOnlyMatch[1]), Number(dateOnlyMatch[2]) - 1, Number(dateOnlyMatch[3])));
    if (!Number.isFinite(wall.getTime()) || wall.toISOString().slice(0, 10) !== text) {
      return { ok: false, code: 'EINVAL', error: `Invalid calendar date "${text}" in snapshot reference.` };
    }
    return resolveLocalTime(wall);
  }

  // Full date + time with optional fractional seconds and optional explicit TZ (`Z` or `±HH:MM`)
  const fullMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/i.exec(text);
  if (fullMatch) {
    const y = Number(fullMatch[1]);
    const mo = Number(fullMatch[2]);
    const d = Number(fullMatch[3]);
    const hh = Number(fullMatch[4]);
    const mm = Number(fullMatch[5]);
    const ss = fullMatch[6] !== undefined ? Number(fullMatch[6]) : 0;
    const ms = fullMatch[7] !== undefined ? Number(fullMatch[7].padEnd(3, '0')) : 0;
    const tz = fullMatch[8] || '';

    // Validate calendar date independently so Feb 30 or month 13 never silently rolls over.
    const calendarCheck = new Date(Date.UTC(y, mo - 1, d, hh, mm, ss, ms));
    if (
      mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59 ||
      calendarCheck.getUTCFullYear() !== y ||
      calendarCheck.getUTCMonth() !== mo - 1 ||
      calendarCheck.getUTCDate() !== d
    ) {
      return { ok: false, code: 'EINVAL', error: `Invalid date/time "${text}" in snapshot reference.` };
    }
    if (tz) {
      if (tz.toUpperCase() !== 'Z') {
        const offH = Number(tz.slice(1, 3));
        const offM = Number(tz.slice(4, 6));
        if (offH > 23 || offM > 59) {
          return { ok: false, code: 'EINVAL', error: `Invalid timezone offset "${tz}" in snapshot reference.` };
        }
      }
      const isoNorm = `${fullMatch[1]}-${fullMatch[2]}-${fullMatch[3]}T${fullMatch[4]}:${fullMatch[5]}:${pad2(ss)}.${String(ms).padStart(3, '0')}${tz.toUpperCase()}`;
      const parsed = Date.parse(isoNorm);
      if (!Number.isFinite(parsed)) {
        return { ok: false, code: 'EINVAL', error: `Invalid timestamp "${text}" in snapshot reference.` };
      }
      return { ok: true, cutoffMs: parsed };
    }
    return resolveLocalTime(calendarCheck);
  }

  return {
    ok: false,
    code: 'EINVAL',
    error: `Invalid timestamp "${text}" in snapshot reference. Use e.g. "before:2026-12-14 10:30", "before:10:30", or "before:2h".`,
  };
}
