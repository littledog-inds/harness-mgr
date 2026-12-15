import {
  c,
  SPINNER_FRAMES,
  getIconMode,
  isColorEnabled,
  segmentGraphemes,
  graphemeDisplayWidth,
  visibleLength,
} from '../ansi.js';
import { sanitizeCliErrorText } from './shared.js';

export const CLI_SPINNER_FRAMES_UNICODE = Object.freeze([...SPINNER_FRAMES]);
export const CLI_SPINNER_FRAMES_ASCII = Object.freeze(['|', '/', '-', '\\']);

const DEFAULT_INTERVAL_MS = 90;
const MIN_INTERVAL_MS = 16;
const DEFAULT_COLUMNS = 80;
const CLEAR_LINE_SEQ = '\r\x1b[2K';

/**
 * @param {Set<string> | string[] | null | undefined} flags
 * @param {string} flagName
 * @returns {boolean}
 */
function hasFlag(flags, flagName) {
  if (!flags) return false;
  if (flags instanceof Set) return flags.has(flagName);
  if (Array.isArray(flags)) return flags.includes(flagName);
  return false;
}

/**
 * Truncate plain single-line text so its visible terminal cell width never exceeds `maxCols`.
 * Uses grapheme clusters so surrogate pairs, ZWJ emoji, combining marks, and CJK wide chars
 * are never split mid-cluster.
 *
 * @param {string} text
 * @param {number} maxCols
 * @param {boolean} ascii
 * @returns {string}
 */
function truncateSingleLine(text, maxCols, ascii) {
  if (maxCols <= 0 || !text) return '';
  if (visibleLength(text) <= maxCols) return text;

  const ellipsis = ascii ? '...' : '…';
  const ellipsisWidth = ascii ? 3 : 1;
  const useEllipsis = maxCols > ellipsisWidth;
  const limit = useEllipsis ? maxCols - ellipsisWidth : maxCols;

  let out = '';
  let vis = 0;
  for (const segment of segmentGraphemes(text)) {
    const w = graphemeDisplayWidth(segment);
    if (vis + w > limit) break;
    out += segment;
    vis += w;
  }
  return useEllipsis ? out + ellipsis : out;
}

/**
 * @typedef {{
 *   stderr?: { isTTY?: boolean, columns?: number, write: (chunk: string) => unknown } | null,
 *   env?: Record<string, string | undefined> | null,
 *   flags?: Set<string> | string[] | null,
 *   quiet?: boolean,
 *   plain?: boolean,
 *   json?: boolean,
 *   noColor?: boolean,
 *   configNoColor?: boolean,
 *   reducedMotion?: boolean,
 *   iconMode?: string | null,
 *   signal?: AbortSignal | null,
 *   signalTarget?: {
 *     listenerCount?: (event: string) => number,
 *     prependListener?: (event: string, fn: () => void) => unknown,
 *     off?: (event: string, fn: () => void) => unknown,
 *     removeListener?: (event: string, fn: () => void) => unknown,
 *   } | null,
 *   intervalMs?: number,
 *   color?: boolean,
 * }} CliProgressOptions
 */

/**
 * @typedef {{
 *   start: (message?: string) => void,
 *   update: (message?: string) => void,
 *   succeed: (message?: string) => void,
 *   fail: (message?: string) => void,
 *   stop: () => void,
 *   isActive: () => boolean,
 * }} CliProgressController
 */

/**
 * Determine whether interactive TTY stderr progress indicators may be emitted.
 * Returns false whenever stderr is not a TTY or any quiet/JSON/no-color/dumb/reduced-motion
 * policy is active, guaranteeing zero ANSI cursor movement or animations in those modes.
 *
 * @param {CliProgressOptions | null | undefined} [options]
 * @returns {boolean}
 */
export function shouldEmitCliProgress(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const stderr = Object.hasOwn(opts, 'stderr') ? opts.stderr : process.stderr;
  if (!stderr || typeof stderr.write !== 'function' || !stderr.isTTY) {
    return false;
  }

  const env = Object.hasOwn(opts, 'env') ? opts.env : process.env;
  const flags = opts.flags ?? null;

  if (opts.json === true || hasFlag(flags, '--json')) return false;
  if (opts.plain === true || hasFlag(flags, '--plain')) return false;
  if (opts.quiet === true || hasFlag(flags, '-q') || hasFlag(flags, '--quiet')) return false;
  if (opts.noColor === true || hasFlag(flags, '--no-color')) return false;
  if (opts.reducedMotion === true) return false;
  if (String(env?.TERM || '').trim().toLowerCase() === 'dumb') return false;
  if (env?.NO_COLOR !== undefined && String(env.NO_COLOR).length > 0) return false;
  if (env?.HM_NO_COLOR !== undefined && String(env.HM_NO_COLOR).length > 0) return false;
  const forceRaw = env?.FORCE_COLOR === undefined || env?.FORCE_COLOR === null ? '' : String(env.FORCE_COLOR).trim();
  const hasForceColor = hasFlag(flags, '--color') || (forceRaw.length > 0 && forceRaw !== '0');
  if (opts.configNoColor === true && !hasForceColor) return false;

  return true;
}

/**
 * Create a TTY-aware stderr progress spinner controller for slow CLI scan/network commands.
 * Returns a pure no-op controller when `shouldEmitCliProgress(options)` is false.
 *
 * @param {CliProgressOptions | null | undefined} [options]
 * @returns {CliProgressController}
 */
export function createCliProgress(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!shouldEmitCliProgress(opts)) {
    return {
      start() {},
      update() {},
      succeed() {},
      fail() {},
      stop() {},
      isActive: () => false,
    };
  }

  const stderr = /** @type {{ isTTY?: boolean, columns?: number, write: (chunk: string) => unknown }} */ (
    Object.hasOwn(opts, 'stderr') ? opts.stderr : process.stderr
  );
  const flags = opts.flags ?? null;
  const signal = opts.signal || null;
  const signalTarget = Object.hasOwn(opts, 'signalTarget')
    ? opts.signalTarget
    : stderr === process.stderr
      ? process
      : null;

  const useAscii =
    opts.iconMode === 'ascii' ||
    hasFlag(flags, '--ascii') ||
    (typeof opts.iconMode !== 'string' && getIconMode() === 'ascii');
  const frames = useAscii ? CLI_SPINNER_FRAMES_ASCII : CLI_SPINNER_FRAMES_UNICODE;

  const rawInterval = Number(opts.intervalMs);
  const intervalMs =
    Number.isFinite(rawInterval) && rawInterval >= MIN_INTERVAL_MS
      ? Math.floor(rawInterval)
      : DEFAULT_INTERVAL_MS;

  const allowColor = opts.color !== undefined ? Boolean(opts.color) : true;
  const shouldStyle = () => allowColor && isColorEnabled();

  let active = false;
  let frameIdx = 0;
  let currentText = '';
  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null;
  /** @type {(() => void) | null} */
  let abortListener = null;
  /** @type {Array<{ event: string, fn: () => void }>} */
  let preSignalListeners = [];

  const safeWrite = (chunk) => {
    try {
      stderr.write(chunk);
    } catch { /* best-effort progress output; broken stderr pipe must not crash command */ }
  };

  const getColumns = () => {
    const rawCols = stderr.columns;
    return Number.isInteger(rawCols) && rawCols > 0 ? rawCols : DEFAULT_COLUMNS;
  };

  const cleanupTimersAndSignal = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (signal && abortListener) {
      try {
        signal.removeEventListener('abort', abortListener);
      } catch { /* best-effort listener cleanup */ }
      abortListener = null;
    }
    if (signalTarget && preSignalListeners.length > 0) {
      for (const { event, fn } of preSignalListeners) {
        try {
          if (typeof signalTarget.off === 'function') {
            signalTarget.off(event, fn);
          } else if (typeof signalTarget.removeListener === 'function') {
            signalTarget.removeListener(event, fn);
          }
        } catch { /* best-effort signal listener cleanup */ }
      }
      preSignalListeners = [];
    }
  };

  const render = () => {
    if (!active) return;
    const cols = getColumns();
    const maxWidth = Math.max(1, cols - 1);
    const frame = frames[frameIdx % frames.length];
    const styledFrame = shouldStyle() ? c.cyan(frame) : frame;

    if (maxWidth <= 2 || !currentText) {
      safeWrite(`${CLEAR_LINE_SEQ}${styledFrame}`);
      return;
    }

    const label = truncateSingleLine(currentText, maxWidth - 2, useAscii);
    safeWrite(`${CLEAR_LINE_SEQ}${styledFrame} ${label}`);
  };

  const stop = () => {
    if (!active) {
      cleanupTimersAndSignal();
      return;
    }
    active = false;
    cleanupTimersAndSignal();
    safeWrite(CLEAR_LINE_SEQ);
  };

  const attachPreSignalHandlers = () => {
    if (!signal || !signalTarget || preSignalListeners.length > 0) return;
    if (
      typeof signalTarget.listenerCount !== 'function' ||
      typeof signalTarget.prependListener !== 'function'
    ) {
      return;
    }
    for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      if (signalTarget.listenerCount(event) > 0) {
        const fn = () => {
          stop();
        };
        signalTarget.prependListener(event, fn);
        preSignalListeners.push({ event, fn });
      }
    }
  };

  const start = (message = '') => {
    if (signal?.aborted) {
      stop();
      return;
    }
    currentText = sanitizeCliErrorText(message);
    if (active) {
      render();
      return;
    }

    active = true;
    frameIdx = 0;

    if (signal && !abortListener) {
      abortListener = () => {
        stop();
      };
      signal.addEventListener('abort', abortListener, { once: true });
    }
    attachPreSignalHandlers();

    // Emit the initial frame synchronously (<100ms) for immediate feedback.
    render();

    timer = setInterval(() => {
      if (!active) {
        cleanupTimersAndSignal();
        return;
      }
      frameIdx = (frameIdx + 1) % frames.length;
      render();
    }, intervalMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  };

  const update = (message = '') => {
    currentText = sanitizeCliErrorText(message);
    if (active) {
      render();
    }
  };

  const finishWithLine = (message, glyph, colorFn) => {
    if (!active) {
      cleanupTimersAndSignal();
      return;
    }
    active = false;
    cleanupTimersAndSignal();
    safeWrite(CLEAR_LINE_SEQ);

    const safeMsg = sanitizeCliErrorText(message);
    if (!safeMsg) return;
    const styledGlyph = shouldStyle() ? colorFn(glyph) : glyph;
    safeWrite(`${styledGlyph} ${safeMsg}\n`);
  };

  const succeed = (message = '') => {
    finishWithLine(message, useAscii ? '+' : '✓', c.green);
  };

  const fail = (message = '') => {
    finishWithLine(message, useAscii ? 'x' : '✗', c.red);
  };

  return {
    start,
    update,
    succeed,
    fail,
    stop,
    isActive: () => active,
  };
}
