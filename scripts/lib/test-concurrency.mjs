// Shared HM_TEST_CONCURRENCY parser and Node test-runner arg helper (#1142).

export const TEST_CONCURRENCY_ENV = 'HM_TEST_CONCURRENCY';
export const MAX_TEST_CONCURRENCY = 64;

/**
 * Parse a strict positive integer concurrency limit (1..64) from `env.HM_TEST_CONCURRENCY`.
 * Returns `null` when unset, blank, non-integer, or out of range.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {number | null}
 */
export function parseTestConcurrency(env = process.env) {
  const raw = env?.[TEST_CONCURRENCY_ENV];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]{0,2}$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_TEST_CONCURRENCY) {
    return null;
  }
  return parsed;
}

/**
 * Insert `--test-concurrency=<N>` immediately after `--test` when `HM_TEST_CONCURRENCY` is valid
 * and no explicit `--test-concurrency` flag is present before `--`.
 *
 * @param {readonly string[]} args
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
export function appendTestConcurrencyArg(args, env = process.env) {
  const list = Array.isArray(args) ? [...args] : [];
  const endOfOpts = list.indexOf('--');
  const flagLimit = endOfOpts === -1 ? list.length : endOfOpts;
  const testFlagIdx = list.slice(0, flagLimit).indexOf('--test');
  if (testFlagIdx === -1) return list;

  for (let i = 0; i < flagLimit; i++) {
    const arg = list[i];
    if (arg === '--test-concurrency' || arg.startsWith('--test-concurrency=')) {
      return list;
    }
  }

  const concurrency = parseTestConcurrency(env);
  if (concurrency === null) return list;

  list.splice(testFlagIdx + 1, 0, `--test-concurrency=${concurrency}`);
  return list;
}
