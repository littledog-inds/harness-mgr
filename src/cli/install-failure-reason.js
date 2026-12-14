// #682: report which installer error code made a child such as `skills add` fail, so
// `hm install --json` says more than the exit code.
//
// Only the bracketed code (for example `[SKILLS_NO_MATCHING_SKILLS]`) is kept, never the text
// around it: that text can echo credentials, and a per-line redactor cannot see multi-line secrets.

const MAX_CODES = 4;
const MAX_REASON_CHARS = 200;
// The code needs an underscore, so log levels (`[INFO]`) and `[REDACTED]` markers do not match.
const CODE_RE = /\[[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\]/g;

/**
 * @returns {{
 *   push: (line: unknown, meta?: unknown) => void,
 *   reason: () => string,
 *   tap: <A extends unknown[]>(onLine: (line: unknown, isErr: unknown, meta?: unknown, ...rest: A) => void) =>
 *     (line: unknown, isErr: unknown, meta?: unknown, ...rest: A) => void,
 *   message: (code: unknown) => string,
 * }}
 */
export function createFailureReasonCollector() {
  /** @type {string[]} */
  const codes = [];
  // The stream parser never flushes an unterminated last line as final, so keep its latest preview.
  /** @type {Map<string, string>} */
  const previews = new Map();
  const add = (/** @type {string} */ text) => {
    for (const code of text.match(CODE_RE) || []) {
      if (codes.includes(code)) continue;
      codes.push(code);
      if (codes.length > MAX_CODES) codes.shift();
    }
  };
  const collector = {
    /** @param {unknown} line @param {unknown} [meta] */
    push(line, meta) {
      const info = meta && typeof meta === 'object' ? /** @type {{ final?: unknown, stream?: unknown }} */ (meta) : {};
      const text = String(line ?? '').slice(0, 1000);
      const stream = typeof info.stream === 'string' ? info.stream : 'stdout';
      if (info.final === false) {
        previews.set(stream, text);
        return;
      }
      previews.delete(stream);
      add(text);
    },
    reason() {
      const all = [...codes];
      for (const text of previews.values()) {
        for (const code of text.match(CODE_RE) || []) if (!all.includes(code)) all.push(code);
      }
      return all.slice(-MAX_CODES).join(' ').slice(0, MAX_REASON_CHARS);
    },
    // Wrap only the target install's line callback, so prerequisite output never becomes its reason.
    /** @param {(line: unknown, isErr: unknown, meta?: unknown, ...rest: any[]) => void} onLine */
    tap(onLine) {
      return (line, isErr, meta, ...rest) => {
        collector.push(line, meta);
        onLine(line, isErr, meta, ...rest);
      };
    },
    /** @param {unknown} code */
    message(code) {
      const why = collector.reason();
      return `Install failed (exit code ${code ?? 1})${why ? `: ${why}` : ''}`;
    },
  };
  return collector;
}
