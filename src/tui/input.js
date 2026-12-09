import os from 'node:os';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { OSC_PROGRESS_CLEAR, OSC_TITLE_RESTORE } from '../ansi.js';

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
export function createInputDemuxer(inputStream, onMouse, onPaste = null) {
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
        if (typeof SharedArrayBuffer === 'function') {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
        }
      } catch {}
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
