// @ts-check
// Shared redacted single-file repro bundle summary & bug-report integration helpers (#1071).

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { isProtectedBackupAuthPath } from '../backup-path-rules.js';
import { redactSensitiveOutput } from '../redaction.js';
import { classifyReproConfigRelPath, inspectReproBundle } from './inspect.js';

/** Fixed, anonymized attachment filename used in public bug-report drafts and copy-paste replay commands. */
export const SAFE_BUG_REPORT_REPRO_FILENAME = 'repro-bundle.hm-repro.json';

const INSPECT_WORKER_SENTINEL = '__hmReproInspectWorker';
const INSPECT_WORKER_URL = new URL('./bug-report-repro.js', import.meta.url);

/**
 * Strip control/newline characters and redact secrets/home paths for safe Markdown or single-line display.
 *
 * @param {unknown} raw
 * @param {{ homeDir?: string, maxLen?: number }} [opts]
 * @returns {string}
 */
function sanitizeSummaryField(raw, opts = {}) {
  const maxLen = typeof opts.maxLen === 'number' ? opts.maxLen : 220;
  const cleaned = redactSensitiveOutput(
    String(raw ?? ''),
    typeof opts.homeDir === 'string' ? { homeDir: opts.homeDir } : {}
  )
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

/**
 * Build a compact, strictly redacted single-file repro bundle summary object suitable for
 * TUI display and GitHub bug-report drafts (never leaks raw usernames, hostnames, local filenames, or secrets).
 *
 * @param {{
 *   format?: string,
 *   path?: string,
 *   sha256?: string | null,
 *   componentCount?: number,
 *   configCount?: number,
 *   skippedSensitiveCount?: number,
 *   host?: { platform?: string | null, arch?: string | null } | null,
 *   hmVersion?: string | null,
 * }} info
 * @param {{ homeDir?: string }} [opts]
 * @returns {{
 *   format: 'single-file',
 *   filename: string,
 *   sha256: string | null,
 *   componentCount: number,
 *   configCount: number,
 *   skippedSensitiveCount: number,
 *   platform: string,
 *   arch: string,
 *   hmVersion: string | null,
 * }}
 */
export function buildReproBundleSummary(info, opts = {}) {
  const sha = typeof info?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(info.sha256.trim()) ? info.sha256.trim().toLowerCase() : null;
  return {
    format: 'single-file',
    filename: SAFE_BUG_REPORT_REPRO_FILENAME,
    sha256: sha,
    componentCount: Math.max(0, Math.floor(Number(info?.componentCount) || 0)),
    configCount: Math.max(0, Math.floor(Number(info?.configCount) || 0)),
    skippedSensitiveCount: Math.max(0, Math.floor(Number(info?.skippedSensitiveCount) || 0)),
    platform: sanitizeSummaryField(info?.host?.platform || process.platform, { ...opts, maxLen: 32 }),
    arch: sanitizeSummaryField(info?.host?.arch || process.arch, { ...opts, maxLen: 32 }),
    hmVersion: info?.hmVersion ? sanitizeSummaryField(info.hmVersion, { ...opts, maxLen: 40 }) : null,
  };
}

/**
 * Check whether an inspected repro bundle payload contains a non-empty `environmentId` in `config.json`.
 *
 * @param {any} bundle
 * @returns {boolean}
 */
function bundleContainsEnvironmentId(bundle) {
  const raw = bundle?.configs?.['configs/config/config.json'];
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const parsed = JSON.parse(raw);
    return Boolean(parsed && typeof parsed === 'object' && typeof parsed.environmentId === 'string' && parsed.environmentId.trim());
  } catch {
    return /"environmentId"\s*:/i.test(raw);
  }
}

/**
 * Inspect and validate a local `--single-file` `.hm-repro.json` bundle for reference inside a bug report.
 * Refuses directory bundles, tampered bundles, symlink/UNC paths, and bundles with surviving secret warnings.
 *
 * @param {string} bundlePath
 * @param {{ homeDir?: string }} [opts]
 * @returns {{ ok: true, summary: ReturnType<typeof buildReproBundleSummary>, containsEnvironmentId: boolean } | { ok: false, error: string }}
 * @feature secret-redaction
 * @boundary Validates a single-file repro bundle read-only (integrity + clean secret scan) before referencing its redacted summary in a bug report.
 */
export function inspectSingleFileReproForBugReport(bundlePath, opts = {}) {
  const insp = inspectReproBundle(bundlePath);
  if (!insp.ok) {
    return { ok: false, error: `Invalid repro bundle: ${(insp.errors || ['verification failed']).join('; ')}` };
  }
  if (insp.format !== 'single-file') {
    return {
      ok: false,
      error: 'Bug-report repro integration requires a `--single-file` `.hm-repro.json` bundle (capture with `hm repro capture --single-file`).',
    };
  }
  if (insp.secretScanClean === false) {
    return {
      ok: false,
      error: 'Refused to reference repro bundle in bug report: secret scanner flagged potential sensitive patterns.',
    };
  }
  const bundleConfigs = insp._bundle?.configs;
  if (bundleConfigs && typeof bundleConfigs === 'object') {
    for (const relPath of Object.keys(bundleConfigs)) {
      const policy = classifyReproConfigRelPath(relPath);
      if (policy.ok === false) {
        return {
          ok: false,
          error: `Refused to reference repro bundle in bug report: config entry "${sanitizeSummaryField(relPath, { ...opts, maxLen: 120 })}" is excluded by capture policy (${policy.reason}).`,
        };
      }
      if (isProtectedBackupAuthPath(`/${policy.inner.join('/')}`)) {
        return {
          ok: false,
          error: `Refused to reference repro bundle in bug report: config entry "${sanitizeSummaryField(relPath, { ...opts, maxLen: 120 })}" matches a protected auth path.`,
        };
      }
    }
  }
  return {
    ok: true,
    containsEnvironmentId: bundleContainsEnvironmentId(insp._bundle),
    summary: buildReproBundleSummary(
      {
        format: 'single-file',
        path: insp.path,
        sha256: typeof insp.fileSha256 === 'string' ? insp.fileSha256 : null,
        componentCount: insp.componentCount,
        configCount: insp.configCount,
        skippedSensitiveCount: insp.skippedSensitiveCount,
        host: insp.host,
        hmVersion: insp.hmVersion,
      },
      opts
    ),
  };
}

/**
 * Inspect and validate a local `--single-file` `.hm-repro.json` bundle on a cancellable worker thread
 * so large bundles never block the TUI input/render event loop.
 *
 * @param {string} bundlePath
 * @param {{ homeDir?: string, signal?: AbortSignal | null }} [opts]
 * @returns {Promise<{ ok: true, summary: ReturnType<typeof buildReproBundleSummary>, containsEnvironmentId: boolean } | { ok: false, error: string, cancelled?: boolean }>}
 */
export function inspectSingleFileReproForBugReportAsync(bundlePath, opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return Promise.resolve({ ok: false, cancelled: true, error: 'Cancelled' });
  return new Promise((resolve) => {
    let settled = false;
    const worker = new Worker(INSPECT_WORKER_URL, {
      workerData: {
        [INSPECT_WORKER_SENTINEL]: true,
        bundlePath,
        opts: typeof opts.homeDir === 'string' ? { homeDir: opts.homeDir } : {},
      },
    });
    const finish = (/** @type {any} */ value) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => {
      worker.terminate().catch(() => undefined);
      finish({ ok: false, cancelled: true, error: 'Cancelled' });
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (msg) => {
      worker.terminate().catch(() => undefined);
      if (msg && msg.ok && msg.result) finish(msg.result);
      else finish({ ok: false, error: msg?.error || 'Repro bundle inspection failed.' });
    });
    worker.once('error', (err) => {
      worker.terminate().catch(() => undefined);
      finish({ ok: false, error: err?.message || String(err) });
    });
    worker.once('exit', (code) => {
      if (!settled) finish({ ok: false, error: `Repro inspection worker exited unexpectedly (code ${code}).` });
    });
  });
}

if (!isMainThread && workerData && workerData[INSPECT_WORKER_SENTINEL] === true) {
  try {
    const result = inspectSingleFileReproForBugReport(workerData.bundlePath, workerData.opts || {});
    parentPort?.postMessage({ ok: true, result });
  } catch (err) {
    parentPort?.postMessage({ ok: false, error: err?.message || String(err) });
  }
}

/**
 * Format a compact, strictly redacted Markdown section referencing a `--single-file` repro bundle
 * for inclusion in a GitHub bug report draft using a fixed, non-identifying attachment name.
 *
 * @param {ReturnType<typeof buildReproBundleSummary> | null | undefined} summary
 * @returns {string}
 */
export function formatReproBundleMarkdownSection(summary) {
  if (!summary || typeof summary !== 'object') return '';
  const attachmentName = SAFE_BUG_REPORT_REPRO_FILENAME;
  const replayArg = `'./${attachmentName}'`;
  const sha = typeof summary.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(summary.sha256) ? summary.sha256.toLowerCase() : null;
  const comps = Math.max(0, Math.floor(Number(summary.componentCount) || 0));
  const cfgs = Math.max(0, Math.floor(Number(summary.configCount) || 0));
  const skipped = Math.max(0, Math.floor(Number(summary.skippedSensitiveCount) || 0));
  const lines = [
    '### Redacted Repro Bundle (`--single-file`)',
    `- **Attachment:** \`${attachmentName}\` (attach your local redacted \`.hm-repro.json\` file, renamed to \`${attachmentName}\` so local filenames stay private)`,
    ...(sha ? [`- **SHA-256:** \`${sha}\``] : []),
    `- **Contents:** ${comps} CycloneDX component(s), ${cfgs} redacted config(s), ${skipped} sensitive file(s) skipped`,
    `- **Replay (bash/zsh):** \`hm repro inspect ${replayArg}\` / \`hm repro apply ${replayArg} --sandbox --exec -- status --json\``,
    `- **Replay (PowerShell):** \`hm repro inspect ${replayArg}\` / \`hm repro apply ${replayArg} --sandbox --exec -- status --json\``,
  ];
  return lines.join('\n');
}
