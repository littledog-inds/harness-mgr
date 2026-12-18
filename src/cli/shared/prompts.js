import readline from 'node:readline/promises';
import { isCiEnv } from '../../ansi.js';
import { createAbortError, isAbortError, throwIfAborted } from './signals.js';

let noInputModeEnabled = false;

/**
 * Enable or disable process-wide `--no-input` mode (invoked by `bin/hm.js` on startup).
 *
 * @param {boolean} enabled
 */
export function setNoInputMode(enabled) {
  noInputModeEnabled = Boolean(enabled);
}

/**
 * Return true when process-wide `--no-input` mode has been enabled.
 *
 * @returns {boolean}
 */
export function isNoInputMode() {
  return noInputModeEnabled;
}

/**
 * Return true when `--dry-run` or its `-n` short alias is active in a context or flag set.
 *
 * @param {Set<string> | { dryRun?: boolean, flags?: Set<string> } | null | undefined} ctxOrFlags
 * @returns {boolean}
 */
export function isDryRun(ctxOrFlags) {
  if (!ctxOrFlags) return false;
  if (ctxOrFlags instanceof Set) {
    return ctxOrFlags.has('--dry-run') || ctxOrFlags.has('-n');
  }
  if (typeof ctxOrFlags === 'object') {
    if (ctxOrFlags.dryRun === true) return true;
    const f = ctxOrFlags.flags;
    if (f instanceof Set) return f.has('--dry-run') || f.has('-n');
  }
  return false;
}

/**
 * Return true when interactive terminal prompting is permitted.
 * `--no-input` always forces `false`, even on a real TTY with `CI` unset.
 *
 * @param {{
 *   noInput?: boolean,
 *   flags?: Set<string> | string[],
 *   stdin?: { isTTY?: boolean },
 *   stdout?: { isTTY?: boolean },
 *   stderr?: { isTTY?: boolean },
 *   env?: Record<string, string | undefined>,
 * } | null} [ctxOrOpts]
 * @returns {boolean}
 */
export function isInteractiveTerminal(ctxOrOpts = null) {
  const opts = ctxOrOpts && typeof ctxOrOpts === 'object' ? ctxOrOpts : null;
  const flags = opts?.flags;
  const hasNoInputFlag =
    flags instanceof Set
      ? flags.has('--no-input')
      : Array.isArray(flags)
        ? flags.includes('--no-input')
        : false;
  if (hasNoInputFlag) return false;
  if (opts && Object.prototype.hasOwnProperty.call(opts, 'noInput') && opts.noInput !== undefined) {
    if (opts.noInput) return false;
  } else if (noInputModeEnabled) {
    return false;
  }
  const stdin = opts?.stdin ?? process.stdin;
  const stdout = opts?.stdout ?? process.stdout;
  const env = opts?.env ?? process.env;
  if (opts && Object.prototype.hasOwnProperty.call(opts, 'stderr') && opts.stderr !== undefined) {
    return Boolean(stdin?.isTTY && stdout?.isTTY && opts.stderr?.isTTY && !isCiEnv(env));
  }
  return Boolean(stdin?.isTTY && stdout?.isTTY && !isCiEnv(env));
}

/**
 * Return true when interactive prompting on the prompt output stream (`stderr` by default)
 * is visible to the user (both `stdin`/`stdout` and `stderr` are TTYs, `CI` is unset, and `--no-input` is off).
 * Prevents blind blocking when e.g. `2>errors.log` redirects stderr away from the terminal.
 *
 * @param {{
 *   noInput?: boolean,
 *   flags?: Set<string> | string[],
 *   stdin?: { isTTY?: boolean },
 *   stdout?: { isTTY?: boolean },
 *   stderr?: { isTTY?: boolean },
 *   env?: Record<string, string | undefined>,
 * } | null} [ctxOrOpts]
 * @returns {boolean}
 */
export function canPromptInteractively(ctxOrOpts = null) {
  const opts = ctxOrOpts && typeof ctxOrOpts === 'object' ? ctxOrOpts : null;
  const stderr = opts?.stderr ?? process.stderr;
  return isInteractiveTerminal(ctxOrOpts) && Boolean(stderr?.isTTY);
}

/**
 * Prompt for a single line of input on `output` (default: `stderr`) reading from `input` (default: `stdin`).
 * Returns `null` on EOF without a newline, throws an `AbortError` (`exitCode = 130`) on Ctrl+C (`SIGINT`),
 * and cleanly releases any parent `AbortSignal` listener when finished.
 *
 * @param {string} question
 * @param {{
 *   input?: any,
 *   output?: any,
 *   signal?: AbortSignal | null,
 * }} [opts]
 * @returns {Promise<string | null>}
 */
export async function promptLine(
  question,
  { input = process.stdin, output = process.stderr, signal = null } = {}
) {
  throwIfAborted(signal);
  const rl = readline.createInterface({ input, output });
  const localController = new AbortController();
  const onParentAbort = () => {
    if (!localController.signal.aborted) {
      localController.abort(createAbortError('Prompt aborted'));
    }
  };
  if (signal) {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      const onSigint = () => {
        if (settled) return;
        settled = true;
        rl.off('close', onClose);
        const err = createAbortError('Interrupted by SIGINT');
        /** @type {any} */ (err).exitCode = 130;
        if (!localController.signal.aborted) {
          localController.abort(err);
        }
        rl.close();
        reject(err);
      };
      const onClose = () => {
        queueMicrotask(() => {
          if (settled) return;
          settled = true;
          rl.off('SIGINT', onSigint);
          if (signal?.aborted) {
            reject(createAbortError('Prompt aborted'));
          } else {
            resolve(null);
          }
        });
      };
      rl.once('SIGINT', onSigint);
      rl.once('close', onClose);
      rl.question(question, { signal: localController.signal }).then(
        (ans) => {
          if (settled) return;
          settled = true;
          rl.off('SIGINT', onSigint);
          rl.off('close', onClose);
          resolve(ans);
        },
        (err) => {
          if (settled) return;
          settled = true;
          rl.off('SIGINT', onSigint);
          rl.off('close', onClose);
          reject(err);
        }
      );
    });
  } catch (err) {
    if (signal?.aborted || /** @type {any} */ (err)?.exitCode === 130) {
      throw err;
    }
    if (
      isAbortError(err) ||
      err?.code === 'ERR_USE_AFTER_CLOSE' ||
      /closed/i.test(String(err?.message || ''))
    ) {
      return null;
    }
    throw err;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onParentAbort);
    }
    if (!localController.signal.aborted) {
      localController.abort();
    }
    rl.close();
  }
}

/**
 * Prompt for a `[y/N]` confirmation on `output` (default: `stderr`) reading from `input` (default: `stdin`).
 * Defaults safely to `false` on empty input or EOF, and throws `AbortError` (`exitCode = 130`) on Ctrl+C or abort.
 *
 * @param {string} question
 * @param {{
 *   input?: any,
 *   output?: any,
 *   signal?: AbortSignal | null,
 *   defaultYes?: boolean,
 * }} [opts] `defaultYes` makes an empty answer (Enter) confirm; EOF/abort still declines.
 * @returns {Promise<boolean>}
 */
export async function promptConfirm(
  question,
  { input = process.stdin, output = process.stderr, signal = null, defaultYes = false } = {}
) {
  const answer = await promptLine(question, { input, output, signal });
  // EOF or abort never confirms, even for a `[Y/n]` prompt.
  if (answer === null) return false;
  const normalized = String(answer).trim().toLowerCase();
  if (defaultYes && normalized === '') return true;
  return normalized === 'y' || normalized === 'yes';
}
