import os from 'node:os';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { OSC_PROGRESS_CLEAR, OSC_TITLE_RESTORE } from '../ansi.js';
import { sleepSyncMs } from '../fs-safe.js';

export const MOUSE_OFF = '\x1b[?1003l\x1b[?1000l\x1b[?1006l';
export const MOUSE_CLICK = '\x1b[?1000h\x1b[?1006h';
export const MOUSE_HOVER = '\x1b[?1003h\x1b[?1006h';
export const BRACKETED_PASTE_ON = '\x1b[?2004h';
export const BRACKETED_PASTE_OFF = '\x1b[?2004l';
export const TERMINAL_OSC_CLEANUP = OSC_PROGRESS_CLEAR + OSC_TITLE_RESTORE;

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const MAX_PASTE_CHARS = 64 * 1024;
const MAX_SGR_PENDING = 24;
const FLUSH_TIMEOUT_MS = 30;

const SGR_MOUSE_PREFIX_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const SGR_MOUSE_PARTIAL_RE = /^\x1b\[<[\d;]*$/;

const SIGNAL_EXIT_CODES = {
  SIGHUP: 128 + (os.constants.signals.SIGHUP || 1),
  SIGINT: 128 + (os.constants.signals.SIGINT || 2),
  SIGTERM: 128 + (os.constants.signals.SIGTERM || 15),
};

function getTrailingPrefixLen(str, token) {
  const maxCheck = Math.min(str.length, token.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    if (str.endsWith(token.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

function isPartialDemuxPrefix(rem) {
  if (!rem) return false;
  if (PASTE_START.startsWith(rem) || PASTE_END.startsWith(rem)) return true;
  if (rem.length < MAX_SGR_PENDING && SGR_MOUSE_PARTIAL_RE.test(rem)) return true;
  return false;
}

/**
 * Demultiplex SGR 1006 mouse packets (\x1b[<btn;col;rowM/m) and bracketed paste blocks
 * (\x1b[200~ ... \x1b[201~) out of raw stdin BEFORE readline.emitKeypressEvents sees them,
 * preventing leaked digit/'m' keypresses and accidental shortcut/Enter execution on paste.
 */
export function createInputDemuxer(inputStream, onMouse, onPaste = null, onChunkStart = null) {
  const keyStream = new PassThrough();
  const decoder = new StringDecoder('utf8');

  let pending = '';
  let flushTimer = null;
  let inPaste = false;
  let pasteChunks = [];
  let pasteLen = 0;
  let cleanedUp = false;

  const clearFlush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const emitKeys = (text) => {
    if (!text || cleanedUp || keyStream.destroyed || keyStream.writableEnded) return;
    keyStream.write(text);
  };

  const scheduleFlush = (timeoutMs = FLUSH_TIMEOUT_MS) => {
    clearFlush();
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (cleanedUp || inPaste || !pending) return;
      const toFlush = pending;
      pending = '';
      emitKeys(toFlush);
    }, timeoutMs);
    flushTimer.unref?.();
  };

  const appendPaste = (segment) => {
    if (!segment || pasteLen >= MAX_PASTE_CHARS) return;
    const remaining = MAX_PASTE_CHARS - pasteLen;
    if (segment.length <= remaining) {
      pasteChunks.push(segment);
      pasteLen += segment.length;
      return;
    }
    let cut = remaining;
    // Avoid splitting a UTF-16 surrogate pair at the cap boundary
    const lastCode = segment.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1;
    }
    if (cut > 0) {
      pasteChunks.push(segment.slice(0, cut));
      pasteLen += cut;
    }
  };

  const onData = (chunk) => {
    if (cleanedUp) return;
    // One raw read can emit multiple key and mouse events, including via feedRaw.
    onChunkStart?.();
    clearFlush();

    const incoming = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    const data = pending + incoming;
    pending = '';
    if (!data) return;

    let pos = 0;
    while (pos < data.length) {
      if (cleanedUp) break;
      if (inPaste) {
        const endIdx = data.indexOf(PASTE_END, pos);
        if (endIdx !== -1) {
          appendPaste(data.slice(pos, endIdx));
          const pastedText = pasteChunks.join('');
          inPaste = false;
          pasteChunks = [];
          pasteLen = 0;
          pos = endIdx + PASTE_END.length;
          if (onPaste) {
            onPaste(pastedText);
          }
          continue;
        }

        // Hold any trailing partial prefix of \x1b[201~ across chunk boundaries;
        // never emit paste contents or partial paste-end prefixes to keyStream.
        const tail = data.slice(pos);
        const prefixLen = getTrailingPrefixLen(tail, PASTE_END);
        if (prefixLen > 0) {
          appendPaste(tail.slice(0, tail.length - prefixLen));
          pending = tail.slice(tail.length - prefixLen);
        } else {
          appendPaste(tail);
        }
        break;
      }

      const escIdx = data.indexOf('\x1b', pos);
      if (escIdx === -1) {
        emitKeys(data.slice(pos));
        break;
      }
      if (escIdx > pos) {
        emitKeys(data.slice(pos, escIdx));
        pos = escIdx;
      }

      const rem = data.slice(pos);

      if (rem.startsWith(PASTE_START)) {
        inPaste = true;
        pasteChunks = [];
        pasteLen = 0;
        pos += PASTE_START.length;
        continue;
      }

      if (rem.startsWith(PASTE_END)) {
        // Discard stray paste-end marker outside an active paste block
        pos += PASTE_END.length;
        continue;
      }

      const mouseMatch = SGR_MOUSE_PREFIX_RE.exec(rem);
      if (mouseMatch) {
        if (onMouse) {
          onMouse({
            btn: Number(mouseMatch[1]),
            col: Number(mouseMatch[2]),
            row: Number(mouseMatch[3]),
            release: mouseMatch[4] === 'm',
          });
        }
        pos += mouseMatch[0].length;
        continue;
      }

      if (isPartialDemuxPrefix(rem)) {
        pending = rem;
        // Retain the short flush timeout ONLY for standalone bare ESC so pressing Esc stays snappy;
        // multi-byte CSI prefixes (e.g. \x1b[, \x1b[2, \x1b[20, \x1b[200, \x1b[<...) stay buffered
        // across arbitrarily long chunk pauses until the next byte disambiguates them.
        if (rem === '\x1b') {
          scheduleFlush(FLUSH_TIMEOUT_MS);
        }
        break;
      }

      const nextEsc = data.indexOf('\x1b', pos + 1);
      if (nextEsc === -1) {
        emitKeys(rem);
        break;
      }
      emitKeys(data.slice(pos, nextEsc));
      pos = nextEsc;
    }
  };

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearFlush();
    if (typeof inputStream.off === 'function') {
      inputStream.off('data', onData);
    } else if (typeof inputStream.removeListener === 'function') {
      inputStream.removeListener('data', onData);
    }
    keyStream.off('close', cleanup);
    pending = '';
    inPaste = false;
    pasteChunks = [];
    pasteLen = 0;
  };

  inputStream.on('data', onData);
  keyStream.on('close', cleanup);
  keyStream.feedRaw = (chunk) => onData(chunk);
  keyStream.cleanup = cleanup;
  keyStream.destroyDemuxer = cleanup;

  return keyStream;
}

/**
 * Install scoped, idempotent terminal restoration hooks for process signals,
 * synchronous exit, uncaught exceptions, and unhandled promise rejections.
 * Returns an idempotent `uninstall()` function that detaches all listeners.
 */
export function installTerminalSafetyHooks(restoreFn, options = {}) {
  const { onFatalError = null, target = process, exitFn = null, shouldIgnoreSignal = null, killFn = null } = options || {};
  const hasCustomExitFn = typeof exitFn === 'function';
  const doExit = hasCustomExitFn ? exitFn : (code) => process.exit(code);
  const doKill = typeof killFn === 'function' ? killFn : (pid, sig) => process.kill(pid, sig);

  let restored = false;
  let restoreResult = null;
  let uninstalled = false;
  const attached = [];

  const safeRestore = () => {
    if (restored) return restoreResult;
    restored = true;
    if (typeof restoreFn !== 'function') return null;
    try {
      restoreResult = restoreFn() ?? null;
    } catch {
      // Never let terminal restoration errors mask shutdown/crash handling
    }
    return restoreResult;
  };

  const uninstall = () => {
    if (uninstalled) return;
    uninstalled = true;
    for (const [event, handler] of attached) {
      if (typeof target.off === 'function') {
        target.off(event, handler);
      } else if (typeof target.removeListener === 'function') {
        target.removeListener(event, handler);
      }
    }
    attached.length = 0;
  };

  const attach = (event, handler) => {
    try {
      target.on(event, handler);
      attached.push([event, handler]);
    } catch {
      // Ignore unsupported platform signals cleanly
    }
  };

  const makeSignalHandler = (signal) => () => {
    if (typeof shouldIgnoreSignal === 'function') {
      try {
        if (shouldIgnoreSignal(signal)) return;
      } catch {
        // Proceed with safe shutdown if predicate throws
      }
    }
    const res = safeRestore();
    uninstall();
    const skipTty = Boolean(res && typeof res === 'object' && res.skipTty);
    if (skipTty && !hasCustomExitFn && target === process && process.platform !== 'win32') {
      // Node.js process.exit() unconditionally runs C++ ResetStdio() -> tcsetattr() with its
      // startup termios snapshot (nodejs/node#35536). When terminating while backgrounded or
      // with the TTY relinquished, re-raise the default signal after uninstalling our handler
      // so the kernel terminates cleanly without overwriting the foreground shell's termios.
      try {
        doKill(process.pid, signal);
        sleepSyncMs(100);
      } catch { /* signal re-raise failed; doExit below handles termination */ }
    }
    doExit(SIGNAL_EXIT_CODES[signal] ?? 128, { signal, skipTty });
  };

  const onExit = () => {
    safeRestore();
  };

  const makeFatalHandler = (kind) => (err) => {
    safeRestore();
    uninstall();
    if (typeof onFatalError === 'function') {
      try {
        onFatalError(err, kind);
      } catch {
        // Ignore fatal logger errors so process still exits cleanly
      }
    } else {
      try {
        console.error(err);
      } catch {
        // Ignore stderr write errors during crash teardown
      }
    }
    doExit(1);
  };

  attach('SIGINT', makeSignalHandler('SIGINT'));
  attach('SIGTERM', makeSignalHandler('SIGTERM'));
  attach('SIGHUP', makeSignalHandler('SIGHUP'));
  attach('exit', onExit);
  attach('uncaughtException', makeFatalHandler('uncaughtException'));
  attach('unhandledRejection', makeFatalHandler('unhandledRejection'));

  return uninstall;
}

/**
 * POSIX job-control suspend/resume for the main TUI (#437).
 *
 * `suspend()` runs `onSuspend` (leave raw mode and the alternate screen), then stops the foreground
 * process group with SIGTSTP, as the terminal driver does for Ctrl+Z in cooked mode. `SIGCONT` runs
 * `onResume` (re-enter raw mode and the alternate screen, repaint). The kernel discards SIGTSTP for an
 * orphaned process group, so a short fallback timer resumes when no stop happened; `resume` is idempotent.
 * An external `kill -TSTP` takes the same path. A `SIGCONT` that arrives while not suspended (after
 * `kill -STOP`/`-CONT`) calls `onContinue` so the caller can re-assert terminal modes and repaint.
 * Windows has no job control: `suspend()` returns false and no listener is attached.
 *
 * @param {{
 *   target?: { on: Function, off?: Function, removeListener?: Function },
 *   platform?: string,
 *   killFn?: ((pid: number, signal: string) => unknown) | null,
 *   onSuspend?: () => unknown,
 *   onResume?: () => unknown,
 *   onContinue?: () => unknown,
 *   fallbackMs?: number,
 *   canSuspend?: (() => boolean) | null,
 * }} [options]
 * @returns {{ supported: boolean, suspend: () => boolean, isSuspended: () => boolean, dispose: () => void }}
 */
export function createJobControlSuspender(options = {}) {
  const {
    target = process,
    platform = process.platform,
    killFn = null,
    onSuspend = null,
    onResume = null,
    onContinue = null,
    canSuspend = null,
    fallbackMs = 250,
  } = options || {};
  const supported = platform !== 'win32' && typeof killFn === 'function' && typeof target?.on === 'function';
  let suspended = false;
  let disposed = false;
  let fallbackTimer = null;
  let tstpAttached = false;

  const detach = (event, handler) => {
    try {
      if (typeof target.off === 'function') target.off(event, handler);
      else if (typeof target.removeListener === 'function') target.removeListener(event, handler);
    } catch { /* best-effort signal listener detach */ }
  };
  const safeCall = (fn) => {
    if (typeof fn !== 'function') return;
    try {
      fn();
    } catch {
      // A failed terminal write must not leave the suspend state machine stuck
    }
  };
  const clearFallback = () => {
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };
  const attachTstp = () => {
    if (tstpAttached || disposed) return;
    try {
      target.on('SIGTSTP', onTstp);
      tstpAttached = true;
    } catch { /* SIGTSTP unsupported on this runtime */ }
  };
  const detachTstp = () => {
    if (!tstpAttached) return;
    tstpAttached = false;
    detach('SIGTSTP', onTstp);
  };

  const resume = () => {
    if (!suspended) return;
    suspended = false;
    clearFallback();
    attachTstp();
    if (!disposed) safeCall(onResume);
  };

  const suspend = () => {
    if (!supported || disposed || suspended) return false;
    // Covers the key and an external SIGTSTP alike.
    if (typeof canSuspend === 'function' && !canSuspend()) return false;
    suspended = true;
    safeCall(onSuspend);
    // A listener suppresses the default stop action, so ours comes off before the signal is raised.
    detachTstp();
    // The timer is ref'd on purpose: stdin is paused while suspended, and it keeps the loop alive.
    fallbackTimer = setTimeout(resume, Math.max(0, Number(fallbackMs) || 0));
    try {
      killFn(0, 'SIGTSTP');
    } catch {
      resume();
    }
    return true;
  };

  function onTstp() {
    suspend();
  }
  const onCont = () => {
    if (disposed) return;
    if (suspended) resume();
    else safeCall(onContinue);
  };

  if (supported) {
    attachTstp();
    try {
      target.on('SIGCONT', onCont);
    } catch { /* SIGCONT unsupported on this runtime */ }
  }

  return {
    supported,
    suspend,
    isSuspended: () => suspended,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      suspended = false;
      clearFallback();
      detachTstp();
      if (supported) detach('SIGCONT', onCont);
    },
  };
}

/**
 * True for Ctrl+Z as raw mode delivers it: the SUB byte, with no SIGTSTP from the terminal driver.
 */
export function isSuspendKey(key, str) {
  return str === '\x1a' || Boolean(key?.ctrl && !key?.meta && key?.name === 'z');
}

export function isEnterKey(key, str) {
  return key?.name === 'return' || key?.name === 'enter' || str === '\r' || str === '\n';
}

export function isUpKey(key) {
  return key?.name === 'up' || key?.sequence === '\x1b[A' || key?.sequence === '\x1bOA';
}

export function isDownKey(key) {
  return key?.name === 'down' || key?.sequence === '\x1b[B' || key?.sequence === '\x1bOB';
}

export function isLeftKey(key) {
  return key?.name === 'left' || key?.sequence === '\x1b[D' || key?.sequence === '\x1bOD';
}

export function isRightKey(key) {
  return key?.name === 'right' || key?.sequence === '\x1b[C' || key?.sequence === '\x1bOC';
}
