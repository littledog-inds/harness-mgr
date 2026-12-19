// Log context for bug report drafts.
export function formatLogStatus({ ok, cancelled, exitCode, signal = null, blockedInstallScripts = null }) {
  if (cancelled) return 'cancelled';
  if (signal) return `failed (signal ${signal})`;
  if (ok === true && Array.isArray(blockedInstallScripts) && blockedInstallScripts.length > 0) {
    return Number.isInteger(exitCode)
      ? `completed with unreviewed install scripts (exit code ${exitCode})`
      : 'completed with unreviewed install scripts';
  }
  if (ok === true) {
    return Number.isInteger(exitCode) ? `succeeded (exit code ${exitCode})` : 'succeeded';
  }
  if (ok === false) {
    return Number.isInteger(exitCode) ? `failed (exit code ${exitCode})` : 'failed';
  }
  if (Number.isInteger(exitCode)) {
    return exitCode === 0 ? 'succeeded (exit code 0)' : `failed (exit code ${exitCode})`;
  }
  return 'completed';
}

/**
 * Pick the first failure in the most recent batch summary, before the report's
 * 120-line output limit can hide it. Only search the declared summary rows.
 * @param {string[]} redactedLines
 * @returns {{ item: string, outcome: string } | null}
 */
export function pickBatchFailure(redactedLines) {
  for (let i = redactedLines.length - 1; i >= 0; i--) {
    const header = /^=== Summary: (\d+)\/(\d+) succeeded, (\d+) failed ===$/.exec(redactedLines[i].trim());
    if (!header) continue;
    const [, succeeded, total, failed] = header.map(Number);
    if (!failed || succeeded + failed !== total || total > redactedLines.length - i - 1) return null;
    let firstFailure = null;
    let failureCount = 0;
    for (let j = i + 1; j <= i + total; j++) {
      const row = redactedLines[j].trim();
      const outcome = /: failed(?: \(exit -?\d{1,10}\))?$/.exec(row);
      if (!outcome) {
        if (!/: ok(?: \(\d+ unreviewed scripts?\))?$/.test(row)) return null;
        continue;
      }
      failureCount++;
      const item = row.slice(0, outcome.index).replace(/^[x✗\uf057] /, '').trim();
      if (!item) return null;
      firstFailure ??= { item, outcome: outcome[0] };
    }
    return failureCount === failed ? firstFailure : null;
  }
  return null;
}
