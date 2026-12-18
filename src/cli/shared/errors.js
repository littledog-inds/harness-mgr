import { isStderrColorEnabled } from '../../ansi.js';
import { JSON_SCHEMA_VERSION } from '../../json-contracts.js';
import { findCommandSpec } from './commands.js';
import { cleanSingleLine, sanitizeCliErrorText, SECRET_OBJECT_KEY_RE } from './format.js';

function sanitizeErrorDetailsValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeCliErrorText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return sanitizeCliErrorText(String(value));
  if (depth >= 8) return '[TRUNCATED]';
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeErrorDetailsValue(item, depth + 1, seen));
    }
    const entries = [];
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const safeVal =
        k && SECRET_OBJECT_KEY_RE.test(k) && v !== null && v !== undefined
          ? '[REDACTED]'
          : sanitizeErrorDetailsValue(v, depth + 1, seen);
      entries.push([k, safeVal]);
    }
    return Object.fromEntries(entries);
  } finally {
    seen.delete(value);
  }
}

/**
 * Structured expected CLI error routed through the centralized error renderer and exit-code mapper.
 */
export class CliError extends Error {
  /**
   * @param {string} message
   * @param {{
   *   exitCode?: number,
   *   hint?: string | null,
   *   code?: string | null,
   *   details?: Record<string, unknown> | null,
   *   usage?: string | null,
   *   examples?: string[] | null,
   *   journal?: boolean,
   * }} [options]
   */
  constructor(
    message,
    { exitCode = 1, hint = null, code = null, details = null, usage = null, examples = null, journal = true } = {}
  ) {
    super(String(message ?? 'Command failed'));
    this.name = 'CliError';
    this.exitCode = Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? exitCode : 1;
    this.hint = typeof hint === 'string' && hint.trim() ? hint.trim() : null;
    this.code = typeof code === 'string' && code.trim() ? code.trim() : null;
    this.details = details && typeof details === 'object' && !Array.isArray(details) ? details : null;
    this.usage = typeof usage === 'string' && usage.trim() ? usage.trim() : null;
    this.examples = Array.isArray(examples)
      ? examples.map((e) => String(e ?? '').trim()).filter(Boolean)
      : null;
    this.journal = journal !== false;
  }
}

/**
 * Format a CliError (or generic Error) for either structured JSON or human-readable stderr output.
 *
 * @param {unknown} err
 * @param {{ jsonMode?: boolean, color?: boolean }} [options]
 * @returns {string}
 */
export function formatCliError(err, { jsonMode = false, color = isStderrColorEnabled() } = {}) {
  const isCli = err instanceof CliError;
  const rawMessage =
    err && typeof err === 'object' && 'message' in err && /** @type {{ message?: unknown }} */ (err).message
      ? /** @type {{ message?: unknown }} */ (err).message
      : String(err ?? 'Command failed');
  const safeMsg = sanitizeCliErrorText(rawMessage) || 'Command failed';
  const safeCode = isCli && err.code ? cleanSingleLine(err.code) : null;
  const safeHint = isCli && err.hint ? sanitizeCliErrorText(err.hint) : null;

  if (jsonMode) {
    /** @type {Array<[string, unknown]>} */
    const payloadEntries = [
      ['schemaVersion', JSON_SCHEMA_VERSION],
      ['ok', false],
      ['error', safeMsg],
      ...(safeCode ? [/** @type {[string, unknown]} */ (['code', safeCode])] : []),
      ...(safeHint ? [/** @type {[string, unknown]} */ (['hint', safeHint])] : []),
    ];
    if (isCli && err.details) {
      const sanitizedDetails = /** @type {Record<string, unknown>} */ (sanitizeErrorDetailsValue(err.details));
      for (const [key, value] of Object.entries(sanitizedDetails)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (key === 'schemaVersion' || key === 'ok' || key === 'error') continue;
        if (key === 'code' && safeCode) continue;
        if (key === 'hint' && safeHint) continue;
        payloadEntries.push([key, value]);
      }
    }
    return JSON.stringify(Object.fromEntries(payloadEntries), null, 2);
  }

  const useColor = Boolean(color);
  const styleErrorLabel = (s) => (useColor ? `\x1b[1m\x1b[31m${s}\x1b[39m\x1b[22m` : s);
  const styleErrorText = (s) => (useColor ? `\x1b[31m${s}\x1b[39m` : s);
  const styleHeading = (s) => (useColor ? `\x1b[1m${s}\x1b[22m` : s);
  const styleDim = (s) => (useColor ? `\x1b[90m${s}\x1b[39m` : s);

  const lines = [`${styleErrorLabel('Error:')} ${styleErrorText(safeMsg)}`];
  const usageLines =
    isCli && err.usage
      ? err.usage
          .split(/\r?\n/)
          .map((line) => sanitizeCliErrorText(line.replace(/^Usage:\s*/i, '')))
          .filter(Boolean)
      : [];
  const exampleLines =
    isCli && Array.isArray(err.examples)
      ? err.examples.map((ex) => sanitizeCliErrorText(ex)).filter(Boolean)
      : [];

  if (usageLines.length > 0) {
    lines.push('');
    lines.push(styleHeading('Usage:'));
    for (const uLine of usageLines) {
      lines.push(`  ${uLine}`);
    }
  }
  if (exampleLines.length > 0) {
    lines.push('');
    lines.push(styleHeading('Examples:'));
    for (const ex of exampleLines) {
      lines.push(`  ${ex}`);
    }
  }
  if (safeHint) {
    if (usageLines.length > 0 || exampleLines.length > 0) {
      lines.push('');
    }
    lines.push(styleDim(`Try: ${safeHint}`));
  }
  // The stable code that `--json` reports as "code", so scripts and bug reports can cite one identifier.
  if (safeCode) {
    lines.push(styleDim(`Code: ${safeCode}`));
  }
  return lines.join('\n');
}

/**
 * Render a CliError to stdout (JSON mode) or stderr (human mode) and return its mapped exit code.
 *
 * @param {unknown} err
 * @param {{ jsonMode?: boolean, flags?: Set<string> } | null} [ctx]
 * @param {{
 *   jsonMode?: boolean,
 *   color?: boolean,
 *   stdout?: { write: (chunk: string) => unknown },
 *   stderr?: { write: (chunk: string) => unknown },
 * }} [opts]
 * @returns {number}
 */
export function renderCliError(err, ctx = null, opts = {}) {
  const hasPlainJsonConflict = Boolean(ctx?.flags?.has?.('--plain') && ctx?.flags?.has?.('--json'));
  const jsonMode = Boolean(
    opts.jsonMode !== undefined
      ? opts.jsonMode
      : !hasPlainJsonConflict && (ctx?.jsonMode ?? ctx?.flags?.has?.('--json'))
  );
  const stdout = opts.stdout || process.stdout;
  const stderr = opts.stderr || process.stderr;
  const color = opts.color !== undefined ? Boolean(opts.color) : !jsonMode && isStderrColorEnabled();
  const formatted = formatCliError(err, { jsonMode, color });
  const exitCode = err instanceof CliError ? err.exitCode : 1;
  if (jsonMode) {
    stdout.write(`${formatted}\n`);
  } else {
    stderr.write(`${formatted}\n`);
  }
  return exitCode;
}

/**
 * Throw a standardized exit-2 CliError with concise subcommand Usage, Examples, and --help hint.
 *
 * @param {import('../../types.js').CliCommandSpec | { name?: string, usage?: string, examples?: string[] } | string | null | undefined} spec
 * @param {string} message
 * @returns {never}
 */
export function throwMissingArgumentError(spec, message) {
  const resolved = typeof spec === 'string' ? findCommandSpec(spec) : spec;
  const cmdName = resolved && typeof resolved.name === 'string' && resolved.name.trim() ? resolved.name.trim() : null;
  const usage = resolved && typeof resolved.usage === 'string' ? resolved.usage : null;
  const examples =
    resolved && Array.isArray(resolved.examples)
      ? resolved.examples.filter((ex) => typeof ex === 'string' && ex.trim()).slice(0, 2)
      : [];
  const hint = cmdName ? `Run 'hm ${cmdName} --help' for details.` : "Run 'hm --help' for details.";
  throw new CliError(message, {
    exitCode: 2,
    code: 'MISSING_ARG',
    usage,
    examples,
    hint,
  });
}
