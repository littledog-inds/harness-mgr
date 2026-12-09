/**
 * Helpers that keep `NODE_V8_COVERAGE` away from disposable fixture child processes (#431).
 *
 * `node --test --experimental-test-coverage` exports `NODE_V8_COVERAGE=<dir>`. Every `node` child
 * inherits it and writes `coverage-<pid>-*.json` into that directory when it exits. A fixture child
 * that a test stops by force (`taskkill /T /F`, `SIGKILL`, Job Object termination, timeout or
 * output-limit kill) can be interrupted in the middle of that write. The truncated file then fails
 * the coverage report of the whole run with `SyntaxError: Unexpected end of JSON input`.
 *
 * Use these helpers ONLY for disposable fixture children. Children that run the real `bin/hm.js` to
 * a normal exit must keep the variable so that their coverage counts.
 */

const V8_COVERAGE_ENV_KEY = 'NODE_V8_COVERAGE';

function isV8CoverageKey(key) {
  // Windows environment names are case-insensitive, so match every casing.
  return String(key).toUpperCase() === V8_COVERAGE_ENV_KEY;
}

/**
 * Return a shallow copy of `env` without `NODE_V8_COVERAGE`. The input object is not changed.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string | undefined>}
 */
export function withoutV8Coverage(env = process.env) {
  /** @type {Record<string, string | undefined>} */
  const out = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (!isV8CoverageKey(key)) out[key] = value;
  }
  return out;
}

/**
 * Remove `NODE_V8_COVERAGE` from `env` in place and return a function that puts it back.
 *
 * For fixture children that a production API starts from the ambient `process.env` (no `env`
 * option to pass). Node records the coverage directory of the CURRENT process at startup, so the
 * current process still reports its own coverage. Typical use: `t.after(disableV8CoverageForChildren())`.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {() => void} restore function (safe to call more than once)
 */
export function disableV8CoverageForChildren(env = process.env) {
  /** @type {Array<[string, string | undefined]>} */
  const saved = [];
  for (const key of Object.keys(env)) {
    if (isV8CoverageKey(key)) {
      saved.push([key, env[key]]);
      delete env[key];
    }
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    for (const [key, value] of saved) {
      if (value !== undefined) env[key] = value;
    }
  };
}
