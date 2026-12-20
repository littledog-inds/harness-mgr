import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideDir } from './fs-safe.js';
import { redactSecretsText } from './redaction.js';
import { stripAnsi } from './text.js';

// npm 11's "not yet covered" notice can describe scripts that already ran.
// Only the explicit block header justifies offering to execute them.
const BLOCK_HEADER = /^npm\s+warn\s+install-scripts\s+(?:(\d+) packages? (?:had|have|has) )?install scripts blocked because they are not covered by allowScripts\b/i;

const WARN_PREFIX = /^npm\s+warn\s+install-scripts\b/i;
const ENTRY = /^(@?[^@\s()]+@[^@\s()]+)\s+\(/;

/** @param {Function} onLine */
export function trackNpmBlocks(onLine) {
  let count = 0;
  let remaining = 0;
  let preview = '';
  let mixed = false;
  let continuationLines = 0;
  const specs = new Set();
  // Associate each warning entry with its own header. A missing blocked entry must
  // never be filled in by an advisory entry elsewhere in the same npm output.
  const record = text => {
    const header = text.match(BLOCK_HEADER);
    if (header) {
      remaining = Number(header[1]) || 1;
      count += remaining;
    } else if (WARN_PREFIX.test(text)) {
      const entry = text.replace(WARN_PREFIX, '').trim().match(ENTRY);
      if (!entry) remaining = 0;
      else if (!remaining || specs.size >= 200) mixed = true;
      else {
        specs.add(entry[1]);
        remaining--;
      }
    }
  };
  const finish = () => {
    if (preview) record(preview);
    preview = '';
    return count;
  };
  return {
    onLine(line, isErr, meta) {
      if (meta?.stream === 'stderr' || (!meta?.stream && isErr)) {
        const text = stripAnsi(String(line)).trim();
        // A partial line is replaced on each chunk. Commit only its final form.
        const warn = WARN_PREFIX.test(text);
        const startsEntry = warn && ENTRY.test(text.replace(WARN_PREFIX, '').trim());
        const wrapped = continuationLines > 0 && !startsEntry && !BLOCK_HEADER.test(text) && (warn || !/^npm\s/i.test(text));
        preview = wrapped ? '' : text.slice(0, 512);
        if (meta?.final !== false) {
          finish();
          // Match the parser's bounded continuation window, including repeated npm prefixes.
          continuationLines = text.endsWith(')') ? 0 : startsEntry ? 20 : wrapped ? continuationLines - 1 : 0;
        }
        // A flag and its value may span lines. The complete, redacted command
        // appears in the approval preview after the parser joins the fragments.
        line = wrapped ? '[wrapped npm script]' : redactSecretsText(String(line));
      }
      onLine?.(line, isErr, meta);
    },
    count: finish,
    covers: entries => !mixed && entries.length === count && entries.every(e => specs.has(e.spec)),
  };
}

/** Resolve npm's POSIX .bin symlink, but never follow it outside this installation. */
export function localNpmProbePath(file, prefix) {
  if (typeof file !== 'string' || typeof prefix !== 'string' || !path.isAbsolute(file) || !path.isAbsolute(prefix)) return null;
  if (/^[/\\]{2}/.test(file) || /^[/\\]{2}/.test(prefix)) return null;
  try {
    const modules = path.join(fs.realpathSync.native(prefix), 'node_modules');
    const target = fs.realpathSync.native(file);
    return isPathInsideDir(target, modules) && fs.statSync(target).isFile() ? target : null;
  } catch {
    return null;
  }
}

export function failedNpmProbe(timedOut = false) {
  return {
    version: 'unknown', health: 'needs-repair', timedOut,
    healthNote: `Local npm --version ${timedOut ? 'timed out' : 'failed'}. Review allowScripts and rebuild the package in its wrapper directory if trusted.`,
  };
}

/** Probe the same installation, never a PATH fallback, cached version or package manifest. */
async function probeUpdatedBinary(target, signal, env = process.env) {
  const { probeBinaryVersion } = await import('./scanner/probe.js');
  const hit = { path: target.activePath, ext: path.extname(target.activePath || '').toLowerCase() };
  return probeBinaryVersion(hit, target, { localPackageManager: 'npm', packageDir: target.packageDir }, signal, env);
}

/**
 * @param {Record<string, any>} res
 * @param {Record<string, any>} harness
 * @param {string} prefix
 * @param {ReturnType<typeof trackNpmBlocks>} tracker
 * @param {Function} onLine
 * @param {Record<string, any>} opts
 */
export async function checkLocalNpmUpdate(res, harness, prefix, tracker, onLine, opts) {
  if (res.blockedInstallScripts?.length) {
    res = { ...res, blockedInstallScripts: res.blockedInstallScripts.map(e => ({ ...e, scripts: redactSecretsText(e.scripts) })) };
  }
  if (!res.ok || res.cancelled || res.skipped) return res;
  const blockedCount = tracker.count();
  const target = { id: harness.id, activePath: harness.activePath, packageDir: prefix };
  const probe = await probeUpdatedBinary(target, opts.signal, opts.env);
  if (opts.signal?.aborted || probe.aborted) return { ...res, ok: false, cancelled: true };
  if (!blockedCount && probe.health === 'ok') return { ...res, afterVersion: probe.version };

  const failureHint = blockedCount
    ? 'Update incomplete. npm blocked install scripts. Review allowScripts in the wrapper directory before approval and rebuild.'
    : probe.healthNote;
  onLine?.(failureHint, true, { stream: 'meta', final: true, isFailureHint: true });
  const result = {
    ...res, ok: false, failureHint,
    failureReason: blockedCount ? 'npm-scripts-blocked' : 'npm-version-probe-failed',
  };
  if (!blockedCount) return result;
  const entries = res.blockedInstallScripts || [];
  if (!tracker.covers(entries) || res.blockedInstallScriptsIncomplete || entries.some(e => e.incomplete)) {
    return {
      ...result, hasBlockedInstallScripts: true,
      allowScriptsRemediation: { canRunInPrefix: false, commands: [], withheldReason: 'Incomplete or mixed npm script list. Review with npm install-scripts ls in the wrapper directory.' },
    };
  }
  // Do not reinstate a prefix rejected by the invocation/lockfile checks.
  const approvedPrefix = res.allowScriptsRemediation?.prefixDir;
  if (!res.allowScriptsRemediation?.canRunInPrefix || !approvedPrefix) return result;
  if (/^[/\\]{2}/.test(approvedPrefix) || path.relative(prefix, approvedPrefix)) {
    return {
      ...result,
      allowScriptsRemediation: { canRunInPrefix: false, commands: [], withheldReason: 'Review the local npm prefix manually before approval.' },
    };
  }
  const { buildNpmAllowScriptsRemediation } = await import('./updater.js');
  const remediation = buildNpmAllowScriptsRemediation(entries, approvedPrefix, { includeRebuild: true });
  return { ...result, allowScriptsRemediation: { ...remediation, probeTarget: target } };
}

/**
 * @feature subprocess
 * @boundary After explicit consent, approves pinned npm scripts in the wrapper directory. For blocked updates, rebuilds those packages and checks the local executable with --version.
 */
export async function runReviewedNpmScripts(approve, group, params) {
  const rebuild = group.includeRebuild === true && Boolean(group.probeTarget);
  const tracker = trackNpmBlocks(params.onLine);
  const result = await approve({ ...params, rebuild, onLine: tracker.onLine });
  if (!rebuild || !result?.ok || result.cancelled) return result;
  const probe = await probeUpdatedBinary(group.probeTarget, params.signal);
  if (params.signal?.aborted || probe.aborted) return { ...result, ok: false, cancelled: true };
  if (tracker.count() || probe.health !== 'ok') {
    const error = tracker.count() ? 'npm still blocked install scripts.' : probe.healthNote;
    params.onLine(error, true, { stream: 'meta', final: true });
    return { ...result, ok: false, error };
  }
  return { ...result, afterVersion: probe.version };
}
