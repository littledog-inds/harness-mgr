// CLI failure summary & `--report-failures` reviewed bug-report handoff for `hm doctor --fix` (#1028).
// Reuses `hm bug-report` redaction, safe-save, offline policy, and confirmation semantics.

import fs from 'node:fs';
import path from 'node:path';
import { c, cErr, getIconMode } from '../ansi.js';
import { loadConfigReadOnly } from '../config.js';
import { collectDiagnosticBundle, resolveDiagnosticScope } from '../diagnostics.js';
import { buildTier3RemediationSteps, getFixTierBadge, redactDoctorText } from '../doctor-fixers.js';
import { lstatSafe, readFileHash, realpathSafe, writeFileAtomic } from '../fs-safe.js';
import { isOfflineMode } from '../net.js';
import {
  buildBugReportDraft,
  checkGhCliAvailabilityAsync,
  isBugReportEnabled,
  openBugReportInBrowser,
  submitBugReportViaGh,
} from '../bug-report.js';
import { resolveSafeSavePath, runBugReportCli } from '../cli/bug-report.js';
import { wrapIndentedText } from '../cli/layout.js';
import { CliError, canPromptInteractively, cleanSingleLine, getAppVersion } from '../cli/shared.js';
import {
  applyRollbackToFailurePackets,
  collectDoctorFixFailurePackets,
  groupDoctorFixFailuresByRule,
} from './fix-failure-packets.js';
import { printPostApplySkippedFindings } from './cli-fix-skipped.js';

/**
 * Validate `--report-failures` option combinations BEFORE any Doctor fix mutates disk.
 * Rejects `--open` + `--gh`, `--save -` (stdout mixes raw fix output with shareable redacted draft),
 * unsafe `--save` targets, and non-interactive `--gh` without `--yes` (when online).
 *
 * @param {any} ctx
 * @param {{ offline?: boolean, configOffline?: boolean, isInteractive?: boolean, assumeYes?: boolean, noInput?: boolean, checkInteractiveGh?: boolean }} [opts]
 */
export function validateDoctorFixReportFlags(ctx, opts = {}) {
  const flags = ctx?.flags;
  if (!flags?.has?.('--report-failures')) return;
  const openInBrowser = flags.has('--open');
  const submitViaGh = flags.has('--gh');
  if (openInBrowser && submitViaGh) {
    throw new CliError('Conflicting options `--open` and `--gh` cannot be used together.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Use either `--open` (browser) or `--gh` (GitHub CLI).',
    });
  }
  const savePathRaw = ctx?.cliSavePath ?? null;
  if (savePathRaw === '-') {
    throw new CliError(
      'Option `--save -` (stdout) cannot be used with `hm doctor --fix --report-failures` because fix output also writes to stdout.',
      {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Pass a local file path (e.g. `--save ./doctor-fix-report.md`) to export only the redacted report.',
      }
    );
  }
  if (savePathRaw !== null) {
    const resolved = resolveSafeSavePath(savePathRaw);
    const { identity } = assertNoLinkedAncestors(resolved);
    if (ctx && typeof ctx === 'object' && !ctx._validatedSaveTarget) {
      ctx._validatedSaveTarget = { resolved, identity, expectedHash: readFileHash(resolved) };
    }
  }
  if (!opts.checkInteractiveGh) return;
  const assumeYes = Boolean(opts.assumeYes ?? (flags.has('--yes') || flags.has('-y')));
  const noInput = Boolean(opts.noInput ?? (ctx?.noInput || flags.has('--no-input')));
  const offline = resolveEffectiveOffline(ctx, opts);
  const isInteractive =
    typeof opts.isInteractive === 'boolean'
      ? opts.isInteractive
      : typeof ctx?.isInteractive === 'function'
        ? Boolean(ctx.isInteractive(ctx))
        : canPromptInteractively(ctx);
  if (submitViaGh && !assumeYes && !offline && (noInput || !isInteractive)) {
    throw new CliError('Refusing to submit GitHub issue via `--gh` without interactive confirmation.', {
      exitCode: 2,
      code: 'CONFIRMATION_REQUIRED',
      hint: 'Pass `--yes` (or `-y`) to confirm non-interactive submission, or omit `--gh` to preview first.',
    });
  }
}

const DARWIN_SYSTEM_ROOT_LINKS = new Set(['/var', '/tmp', '/etc']);

function assertNoLinkedAncestors(targetFilePath, flag = '--save') {
  const resolved = path.resolve(targetFilePath);
  const root = path.parse(resolved).root;
  let cur = path.dirname(resolved);
  let deepestExistingDir = null;
  while (cur && cur !== root) {
    const st = lstatSafe(cur);
    if (st) {
      if (st.isSymbolicLink()) {
        const allowSystemLink = process.platform === 'darwin' && DARWIN_SYSTEM_ROOT_LINKS.has(cur);
        if (!allowSystemLink) {
          throw new CliError(`Refusing to write \`${flag}\` output through symlinked ancestor "${cleanSingleLine(cur)}".`, {
            exitCode: 2,
            code: 'INVALID_OPTION',
            hint: 'Pass a file path whose ancestor directories are real local directories.',
          });
        }
      } else if (!st.isDirectory()) {
        throw new CliError(`Parent path "${cleanSingleLine(cur)}" for \`${flag}\` is not a directory.`, {
          exitCode: 2,
          code: 'INVALID_OPTION',
          hint: 'Pass a file path inside a real local directory.',
        });
      }
      if (!deepestExistingDir && st.isDirectory()) deepestExistingDir = cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const anchorDir = deepestExistingDir || root;
  const realAnchor = realpathSafe(anchorDir) || anchorDir;
  let identity = null;
  try {
    const st = fs.lstatSync(realAnchor, { bigint: true });
    identity = { anchorDir, dir: realAnchor, dev: st.dev, ino: st.ino };
  } catch {
    identity = null;
  }
  return { resolved, identity };
}

function scrubOptedOutEnvironmentIdFromValue(value, guid) {
  if (!guid || typeof guid !== 'string' || guid.trim().length < 8) return value;
  const trimmed = guid.trim();
  const escapedFull = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fullRe = new RegExp(escapedFull, 'gi');
  const prefix8 = trimmed.slice(0, 8);
  const hasPrefix = /^[0-9a-f]{8}$/i.test(prefix8);
  const envPrefixRe = hasPrefix ? new RegExp(`(\\benv=)${prefix8}\\b`, 'gi') : null;
  const guidPrefixRe = hasPrefix ? new RegExp(`(Environment GUID:?\\s*)${prefix8}(?:\\.\\.\\.|…)?`, 'gi') : null;
  const scrubStr = (s) => {
    let out = s.replace(fullRe, '[redacted-environment-id]');
    if (envPrefixRe) out = out.replace(envPrefixRe, '$1[redacted]');
    if (guidPrefixRe) out = out.replace(guidPrefixRe, '$1[redacted-environment-id]');
    return out;
  };
  const walk = (v) => {
    if (typeof v === 'string') return scrubStr(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      /** @type {Record<string, any>} */
      const next = {};
      for (const [k, val] of Object.entries(v)) next[k] = walk(val);
      return next;
    }
    return v;
  };
  return walk(value);
}

function scrubPacketsForConfig(packets, cfg) {
  if (!Array.isArray(packets) || packets.length === 0) return packets;
  const hideGuid = cfg?.shareEnvironmentId === false;
  const hideSysInfo = cfg?.shareSystemInfo === false;
  const guid = hideGuid && typeof cfg?.environmentId === 'string' && cfg.environmentId.trim().length >= 8 ? cfg.environmentId : '';
  if (!guid && !hideSysInfo) return packets;
  return packets.map((p) => {
    let next = guid ? scrubOptedOutEnvironmentIdFromValue(p, guid) : { ...p };
    if (hideSysInfo) {
      next = { ...next, os: null };
    }
    if (typeof /** @type {any} */ (p)?.__findingKey === 'string') {
      Object.defineProperty(next, '__findingKey', {
        value: /** @type {any} */ (p).__findingKey,
        enumerable: false,
        configurable: true,
      });
    }
    if (Array.isArray(/** @type {any} */ (p)?.__allTargetPaths)) {
      Object.defineProperty(next, '__allTargetPaths', {
        value: /** @type {any} */ (p).__allTargetPaths,
        enumerable: false,
        configurable: true,
      });
    }
    return next;
  });
}

function resolveEffectiveOffline(ctx, opts = {}) {
  const cliOffline = opts.offline === true || ctx?.flags?.has?.('--offline') ? true : undefined;
  return isOfflineMode({
    env: ctx?.env || process.env,
    offline: cliOffline,
    configOffline: opts.configOffline,
  });
}

function summarizeBatchForReport(applied, verificationBatch) {
  const s = verificationBatch?.summary || null;
  return {
    applied: Array.isArray(applied) ? applied.length : 0,
    ...(s
      ? {
          verifiedLive: s.verifiedLive ?? 0,
          verifiedStatic: s.verifiedStatic ?? 0,
          verificationFailed: s.verificationFailed ?? 0,
        }
      : {}),
  };
}

/**
 * Print a concise, strictly redacted failure summary block for CLI `hm doctor --fix` runs
 * when one or more fixes failed to apply, failed verification, or remained detected.
 *
 * @param {import('./fix-failure-packets.js').DoctorFixFailurePacket[]} packets
 * @param {number} cols
 * @param {{ reportFailures?: boolean }} [opts]
 */
export function printCliDoctorFixFailureSummary(packets, cols, opts = {}) {
  if (!Array.isArray(packets) || packets.length === 0) return;
  console.log('');
  console.log(`  ${c.bold(c.yellow(`Failure Summary (${packets.length} failed/unverified):`))}`);
  for (const pkt of packets) {
    const head = `[${cleanSingleLine(pkt.ruleId)}] (${cleanSingleLine(pkt.verificationStatus)}) ${cleanSingleLine(pkt.title)}`;
    for (const line of wrapIndentedText(head, cols, { indent: 4, continuationIndent: 6, prefix: `${c.yellow('!')} ` })) {
      console.log(line);
    }
    if (pkt.targetPath) {
      for (const line of wrapIndentedText(`Target: ${cleanSingleLine(pkt.targetPath)}`, cols, { indent: 6, continuationIndent: 8, style: c.gray })) {
        console.log(line);
      }
    }
    const detail = pkt.applyError || pkt.verificationDetail;
    if (detail) {
      for (const line of wrapIndentedText(`Detail: ${cleanSingleLine(detail)}`, cols, { indent: 6, continuationIndent: 8, style: c.gray })) {
        console.log(line);
      }
    }
    const rbNote = pkt.rollbackDetail ? ` (${cleanSingleLine(pkt.rollbackDetail)})` : '';
    for (const line of wrapIndentedText(`Rollback: ${cleanSingleLine(pkt.rollbackStatus)}${rbNote}`, cols, { indent: 6, continuationIndent: 8, style: c.gray })) {
      console.log(line);
    }
  }
  if (!opts.reportFailures) {
    for (const line of wrapIndentedText(
      'Run `hm doctor --fix --report-failures` (optionally with `--save <path>`, `--open`, or `--gh`) to review and file a redacted bug report.',
      cols,
      { indent: 4, continuationIndent: 6, style: c.gray }
    )) {
      console.log(line);
    }
  }
}

function buildDraftPair(packets, ctx, opts) {
  const cfg = opts.config || ctx?.config || loadConfigReadOnly();
  const batchSummary = summarizeBatchForReport(opts.applied, opts.verificationBatch);
  const common = {
    contextKind: 'doctor',
    titleOverride: ctx?.cliTitle ?? null,
    userDescription: ctx?.cliDescription ?? null,
    includeDiagnostics: !ctx?.flags?.has?.('--no-diagnostics'),
    diagnosticScope: ctx?.cliScope ?? undefined,
    ...(opts.diagnosticsBundle ? { diagnosticsBundle: opts.diagnosticsBundle } : {}),
    config: cfg,
    harnesses: opts.harnesses,
    doctorDiagnostics: opts.diagnostics,
    doctorFixBatchSummary: batchSummary,
    appVersion: ctx?.appVersion || getAppVersion(),
    env: ctx?.env,
    homeDir: ctx?.homeDir,
    platform: ctx?.platform,
    arch: ctx?.arch,
    nodeVersion: ctx?.nodeVersion,
    isWsl: ctx?.isWsl,
    wslDistro: ctx?.wslDistro,
  };
  const draft = buildBugReportDraft({ ...common, doctorFixFailures: packets });
  const ruleGroups = groupDoctorFixFailuresByRule(packets);
  const perRuleDrafts = ruleGroups.map((group) => {
    const single = buildBugReportDraft({ ...common, titleOverride: null, doctorFixFailures: group.packets });
    return {
      ruleId: group.ruleId,
      count: group.packets.length,
      verificationStatus: group.packets[0]?.verificationStatus || 'verification-failed',
      title: single.title,
      body: single.body,
      bodyTruncated: single.bodyTruncated,
      githubUrl: single.githubUrl,
      urlTruncated: single.urlTruncated,
    };
  });
  return { cfg, batchSummary, draft, perRuleDrafts };
}

function verifySaveIdentityMatch(saveTarget, preflight, expectedRealParent = null, expectedParentSt = null) {
  assertNoLinkedAncestors(saveTarget);
  if (preflight?.identity) {
    let curReal = null;
    let curSt = null;
    try {
      curReal = realpathSafe(preflight.identity.anchorDir) || preflight.identity.anchorDir;
      curSt = fs.lstatSync(curReal, { bigint: true });
    } catch {
      curSt = null;
    }
    if (
      !curSt ||
      curReal !== preflight.identity.dir ||
      curSt.dev !== preflight.identity.dev ||
      curSt.ino !== preflight.identity.ino
    ) {
      throw new CliError('Refusing to write `--save` output: destination directory changed during run.', {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Re-run with a stable local output directory.',
      });
    }
  }
  if (expectedRealParent && expectedParentSt) {
    const parentDir = path.dirname(saveTarget);
    const liveReal = realpathSafe(parentDir);
    let liveSt = null;
    try {
      liveSt = liveReal ? fs.lstatSync(liveReal, { bigint: true }) : null;
    } catch {
      liveSt = null;
    }
    if (!liveSt || liveReal !== expectedRealParent || liveSt.dev !== expectedParentSt.dev || liveSt.ino !== expectedParentSt.ino) {
      throw new CliError('Refusing to write `--save` output: parent directory changed before publication.', {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Re-run with a stable local output directory.',
      });
    }
  }
}

function ensureSafeReportParentDir(saveTarget, preflight) {
  const parentDir = path.dirname(saveTarget);
  verifySaveIdentityMatch(saveTarget, preflight);
  const root = path.parse(parentDir).root;
  const rel = parentDir.slice(root.length);
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = root;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    const st = lstatSafe(cur);
    if (!st) {
      fs.mkdirSync(cur, { mode: 0o700 });
    } else if (st.isSymbolicLink()) {
      const allowSystemLink = process.platform === 'darwin' && DARWIN_SYSTEM_ROOT_LINKS.has(cur);
      if (!allowSystemLink) {
        throw new CliError(`Refusing to write \`--save\` output through symlinked ancestor "${cleanSingleLine(cur)}".`, {
          exitCode: 2,
          code: 'INVALID_OPTION',
          hint: 'Pass a file path whose ancestor directories are real local directories.',
        });
      }
    } else if (!st.isDirectory()) {
      throw new CliError(`Parent path "${cleanSingleLine(cur)}" for \`--save\` is not a directory.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Pass a file path inside a real local directory.',
      });
    }
  }
  const realParent = realpathSafe(parentDir);
  if (!realParent) {
    throw new CliError('Unable to resolve destination directory for `--save`.', { exitCode: 2, code: 'INVALID_OPTION' });
  }
  const parentSt = fs.lstatSync(realParent, { bigint: true });
  verifySaveIdentityMatch(saveTarget, preflight, realParent, parentSt);
  return { realParent, parentSt };
}

/**
 * @feature config-writes
 * @boundary Writes redacted Doctor fix failure drafts atomically with mode 0600 inside the verified real parent directory, using the pre-fix expectedHash and re-verifying ancestor/directory identity before publication.
 */
function saveFailureDraftIfRequested(ctx, draft, packets, perRuleDrafts, isJson) {
  const savePathRaw = ctx?.cliSavePath ?? null;
  if (savePathRaw === null || savePathRaw === '-') return null;
  const saveTarget = resolveSafeSavePath(savePathRaw);
  const preflight = ctx?._validatedSaveTarget;
  const { realParent, parentSt } = ensureSafeReportParentDir(saveTarget, preflight);
  const canonicalDest = path.join(realParent, path.basename(saveTarget));
  const expectedHash = preflight && Object.hasOwn(preflight, 'expectedHash') ? preflight.expectedHash : readFileHash(canonicalDest);
  const content = isJson
    ? JSON.stringify(
        {
          schemaVersion: 1,
          title: draft.title,
          body: draft.body,
          bodyTruncated: draft.bodyTruncated,
          githubUrl: draft.githubUrl,
          urlTruncated: draft.urlTruncated,
          contextKind: draft.contextKind,
          failedFixes: packets,
          perRuleDrafts,
        },
        null,
        2
      ) + '\n'
    : `# ${draft.title}\n\n${draft.body}\n`;
  writeFileAtomic(canonicalDest, content, {
    mode: 0o600,
    mkdir: false,
    expectedHash,
    tmpPrefix: '.hm-doctor-fix-report',
    beforePublish: () => verifySaveIdentityMatch(saveTarget, preflight, realParent, parentSt),
  });
  return saveTarget;
}

async function collectSharedDoctorDiagnosticsBundle(ctx, opts, cfg) {
  const flags = ctx?.flags || new Set();
  const includeDiagnostics = !flags.has('--no-diagnostics');
  const diagnosticScope = resolveDiagnosticScope({
    diagnosticScope: includeDiagnostics ? ctx?.cliScope ?? null : 'off',
    includeDiagnostics,
    contextKind: 'doctor',
  });
  const hasScannedInputs = Boolean(opts.ecosystem || Array.isArray(opts.harnesses) || opts.diagnostics);
  return collectDiagnosticBundle({
    scan: includeDiagnostics && !hasScannedInputs,
    config: cfg,
    signal: opts.signal,
    cwd: opts.targetCwd || process.cwd(),
    appVersion: ctx?.appVersion || getAppVersion(),
    harnesses: opts.harnesses,
    ecosystem: opts.ecosystem,
    doctorDiagnostics: opts.diagnostics,
    diagnosticScope,
    contextKind: 'doctor',
  });
}

/**
 * Build the structured `failureReport` object for `hm doctor --fix --report-failures --json`,
 * honoring `--offline`, `bugReportEnabled`, safe `--save`, and `hm bug-report` confirmation gates.
 *
 * @param {import('./fix-failure-packets.js').DoctorFixFailurePacket[]} packets
 * @param {any} ctx
 * @param {Record<string, any>} opts
 */
export async function buildCliJsonFailureReport(packets, ctx, opts) {
  validateDoctorFixReportFlags(ctx);
  const flags = ctx?.flags || new Set();
  const openInBrowser = flags.has('--open');
  const submitViaGh = flags.has('--gh');
  const assumeYes = Boolean(opts.assumeYes || flags.has('--yes') || flags.has('-y'));
  const offline = resolveEffectiveOffline(ctx, opts);
  const execCwdOpts = { cwd: opts.targetCwd || process.cwd(), processCwd: process.cwd() };
  if (!Array.isArray(packets) || packets.length === 0) {
    return {
      generated: false,
      count: 0,
      offline,
      submitted: false,
      opened: false,
      savedPath: null,
      draft: null,
      perRuleDrafts: [],
    };
  }

  const cfg = opts.config || ctx?.config || loadConfigReadOnly();
  const diagnosticsBundle = await collectSharedDoctorDiagnosticsBundle(ctx, opts, cfg);
  const { draft, perRuleDrafts } = buildDraftPair(packets, ctx, { ...opts, config: cfg, diagnosticsBundle });
  const safePackets = scrubPacketsForConfig(packets, cfg);
  const enabled = isBugReportEnabled(cfg);
  let savedPath = null;
  let saveError = null;
  try {
    savedPath = saveFailureDraftIfRequested(ctx, draft, safePackets, perRuleDrafts, true);
  } catch (err) {
    saveError = cleanSingleLine(err?.message || String(err));
  }
  const baseReport = {
    generated: true,
    ...(saveError ? { ok: false, saveError, error: saveError } : {}),
    count: packets.length,
    mode: 'consolidated',
    offline,
    bugReportEnabled: enabled,
    savedPath,
    submitted: false,
    opened: false,
    draft: {
      title: draft.title,
      body: draft.body,
      bodyTruncated: draft.bodyTruncated,
      githubUrl: draft.githubUrl,
      urlTruncated: draft.urlTruncated,
      contextKind: draft.contextKind,
      includeDiagnostics: draft.includeDiagnostics,
      diagnosticScope: draft.diagnosticScope,
    },
    perRuleDrafts,
  };

  if (saveError) return baseReport;
  if (!openInBrowser && !submitViaGh) return baseReport;
  if (!enabled) {
    return {
      ...baseReport,
      ok: false,
      disabled: true,
      error: 'Outbound bug reporting is disabled in configuration (`bugReportEnabled: false`).',
    };
  }
  if (offline) {
    return {
      ...baseReport,
      ok: false,
      code: 'OFFLINE_MODE',
      error: 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode).',
    };
  }

  const deps = ctx?.bugReportDeps || {};
  if (openInBrowser) {
    const openFn = typeof deps.openBugReportInBrowser === 'function' ? deps.openBugReportInBrowser : openBugReportInBrowser;
    const res = await openFn(draft, { bugReportEnabled: true, signal: opts.signal, env: ctx?.env, ...execCwdOpts });
    return {
      ...baseReport,
      ok: Boolean(res?.ok),
      opened: Boolean(res?.ok),
      copiedFullBody: Boolean(res?.copiedFullBody),
      copiedFallback: Boolean(res?.copiedFallback),
      ...(res?.ok ? {} : { error: res?.error || 'Unable to open browser' }),
    };
  }

  // `--gh` submission gated behind confirmation semantics.
  if (!assumeYes) {
    const canPrompt = Boolean(!opts.noInput && opts.isInteractive && typeof opts.askConfirm === 'function');
    if (!canPrompt) {
      throw new CliError('Refusing to submit GitHub issue via `--gh` without interactive confirmation.', {
        exitCode: 2,
        code: 'CONFIRMATION_REQUIRED',
        hint: 'Pass `--yes` (or `-y`) to confirm non-interactive submission, or omit `--gh` to preview first.',
      });
    }
    console.error(`\n${cErr.bold(cErr.cyan('GitHub Issue Preview (Redacted)'))}`);
    console.error(`${cErr.bold('Title:')} ${draft.title}\n`);
    console.error(draft.body);
    console.error('');
    const confirmed = await opts.askConfirm('Create this public GitHub issue via `gh` now? [y/N] ');
    if (!confirmed) return { ...baseReport, ok: false, cancelled: true };
  }

  const checkGhFn = typeof deps.checkGhCliAvailabilityAsync === 'function' ? deps.checkGhCliAvailabilityAsync : checkGhCliAvailabilityAsync;
  const submitGhFn = typeof deps.submitBugReportViaGh === 'function' ? deps.submitBugReportViaGh : submitBugReportViaGh;
  const ghCheck = await checkGhFn({ signal: opts.signal, env: ctx?.env, ...execCwdOpts });
  if (!ghCheck?.available || !ghCheck?.authenticated) {
    return {
      ...baseReport,
      ok: false,
      error: ghCheck?.message || ghCheck?.reason || 'gh CLI is unavailable or not authenticated',
    };
  }
  const submitRes = await submitGhFn(draft, {
    bugReportEnabled: true,
    ghCmd: ghCheck.ghCmd || undefined,
    signal: opts.signal,
    env: ctx?.env,
    ...execCwdOpts,
  });
  return {
    ...baseReport,
    ok: Boolean(submitRes?.ok),
    submitted: Boolean(submitRes?.ok),
    ...(submitRes?.issueUrl ? { issueUrl: submitRes.issueUrl } : {}),
    ...(submitRes?.ok ? {} : { error: submitRes?.error || 'gh issue create failed' }),
  };
}

/**
 * Run the non-JSON `--report-failures` handoff after `hm doctor --fix` finishes,
 * delegating preview, `--save`, `--offline`, `--open`, and `--gh` confirmation to `runBugReportCli`.
 *
 * @param {import('./fix-failure-packets.js').DoctorFixFailurePacket[]} packets
 * @param {any} ctx
 * @param {Record<string, any>} opts
 */
export async function runCliDoctorFixFailureReport(packets, ctx, opts) {
  const flags = ctx?.flags || new Set();
  if (!Array.isArray(packets) || packets.length === 0) {
    if (!opts.quiet) {
      console.log(c.green('  No failed or unverified fixes — no bug report draft needed.'));
    }
    return;
  }

  const cfg = opts.config || ctx?.config || loadConfigReadOnly();
  const offline = resolveEffectiveOffline(ctx, opts);
  const batchSummary = summarizeBatchForReport(opts.applied, opts.verificationBatch);
  const includeDiagnostics = !flags.has('--no-diagnostics');
  const diagnosticsBundle = await collectSharedDoctorDiagnosticsBundle(ctx, opts, cfg);
  const sharedOpts = {
    contextKind: 'doctor',
    config: cfg,
    harnesses: opts.harnesses,
    ecosystem: opts.ecosystem,
    doctorDiagnostics: opts.diagnostics,
    diagnosticsBundle,
    doctorFixFailures: packets,
    doctorFixBatchSummary: batchSummary,
    includeDiagnostics,
    ...(offline ? { offline: true } : {}),
    ...(ctx?.env ? { env: ctx.env } : {}),
    ...(ctx?.platform ? { platform: ctx.platform } : {}),
    ...(ctx?.homeDir ? { homeDir: ctx.homeDir } : {}),
    ...ctx?.bugReportDeps,
  };

  const hasExplicitAction = flags.has('--open') || flags.has('--gh');
  const { draft, perRuleDrafts } = buildDraftPair(packets, ctx, { ...opts, config: cfg, diagnosticsBundle });
  const savedPath = saveFailureDraftIfRequested(ctx, draft, scrubPacketsForConfig(packets, cfg), perRuleDrafts, false);
  if (opts.quiet && !hasExplicitAction) {
    return;
  }
  const baseHandoffCtx = { ...ctx, ...(opts.targetCwd ? { cliCwd: opts.targetCwd } : {}), ...(savedPath ? { cliSavePath: null } : {}) };
  await runBugReportCli(baseHandoffCtx, sharedOpts);
  if (savedPath && !opts.quiet) {
    console.log(`${c.green('Saved redacted report to:')} ${savedPath}`);
  }

  if (
    hasExplicitAction ||
    offline ||
    opts.quiet ||
    opts.assumeYes ||
    opts.noInput ||
    !opts.isInteractive ||
    !isBugReportEnabled(cfg) ||
    typeof opts.askLine !== 'function'
  ) {
    return;
  }

  const rawAns = await opts.askLine(
    'Open redacted draft in [o] browser, submit via [g] gh (prompts to confirm), or [N]one (done)? [o/g/N] '
  );
  const choice = String(rawAns || '').trim().toLowerCase();
  if (choice === 'o' || choice === 'open' || choice === 'browser') {
    const nextFlags = new Set(flags);
    nextFlags.add('--open');
    await runBugReportCli({ ...baseHandoffCtx, flags: nextFlags, cliSavePath: null }, sharedOpts);
  } else if (choice === 'g' || choice === 'gh') {
    const nextFlags = new Set(flags);
    nextFlags.add('--gh');
    nextFlags.delete('--yes');
    nextFlags.delete('-y');
    await runBugReportCli({ ...baseHandoffCtx, flags: nextFlags, cliSavePath: null }, sharedOpts);
  }
}

/**
 * Finalize `hm doctor --fix` JSON and text outputs including structured failure packets (`failedFixes`),
 * failure summaries, rollback updates, and `--report-failures` handoff.
 *
 * @param {any} ctx
 * @param {Record<string, any>} state
 */
export async function finalizeCliDoctorFixOutput(ctx, state) {
  const {
    payload,
    exitCode,
    isJson,
    quiet,
    isInteractive,
    assumeYes,
    noInputFlag,
    askLine,
    askConfirm,
    restoreBackupSnapshot,
    signal,
    applied,
    failed,
    failedRawPairs,
    verificationBatch,
    diagnostics,
    harnesses,
    ecosystem,
    targetCwd,
    offline,
    configOffline,
    summaryCols,
    recordTextVerbatim,
    printCliAppliedFixOutcome,
    printCliBatchVerificationBanner,
    maybePromptCliBatchRollback,
    FIX_TIERS,
    formatBytes,
    totalFreedBytes,
    backupIds,
    skipped,
    cancelled,
    errGlyph,
  } = state;

  const reportFailures = Boolean(ctx?.flags?.has?.('--report-failures'));
  let failurePackets = collectDoctorFixFailurePackets(
    { failed: failedRawPairs, verificationBatch },
    {
      homeDir: ctx?.homeDir,
      appVersion: ctx?.appVersion || getAppVersion(),
      platform: ctx?.platform,
      arch: ctx?.arch,
      nodeVersion: ctx?.nodeVersion,
      isWsl: ctx?.isWsl,
      wslDistro: ctx?.wslDistro,
      env: ctx?.env,
    }
  );
  const effectiveCfg = ctx?.config || loadConfigReadOnly();
  failurePackets = scrubPacketsForConfig(failurePackets, effectiveCfg);
  payload.failedFixes = failurePackets;

  if (isJson) {
    let finalExit = exitCode;
    if (reportFailures) {
      const report = await buildCliJsonFailureReport(failurePackets, ctx, {
        applied,
        verificationBatch,
        diagnostics,
        harnesses,
        ecosystem,
        targetCwd,
        offline,
        configOffline,
        assumeYes,
        noInput: noInputFlag,
        isInteractive,
        askConfirm,
        signal,
      });
      payload.failureReport = report;
      if ('ok' in report && report.ok === false && finalExit === 0) finalExit = 1;
    }
    console.log(JSON.stringify(payload, null, 2));
    process.exitCode = finalExit;
    return;
  }

  if (quiet) {
    for (const r of failed) {
      console.error(cErr.red(`[${cleanSingleLine(r.kind)}] ${cleanSingleLine(r.error || r.title || 'Failed')}`));
    }
    for (const fi of verificationBatch?.summary?.failedItems || []) {
      console.error(cErr.red(`[${cleanSingleLine(fi.kind)}] Verification failed: ${cleanSingleLine(fi.verificationDetail)}${fi.restoreCommand ? ` (${fi.restoreCommand})` : ''}`));
    }
    for (const ne of verificationBatch?.summary?.unattributedNewErrors || []) {
      console.error(cErr.red(`[${cleanSingleLine(ne.kind)}] Post-fix batch error: ${cleanSingleLine(ne.title)}`));
    }
    if (reportFailures && failurePackets.length > 0) {
      await runCliDoctorFixFailureReport(failurePackets, ctx, {
        applied, verificationBatch, diagnostics, harnesses, ecosystem, targetCwd, offline, configOffline,
        quiet: true, assumeYes, noInput: noInputFlag, isInteractive, askLine, signal,
      });
    }
    if (cancelled) console.error(cErr.yellow('Cancelled; the remaining fixes did not run.'));
    process.exitCode = exitCode;
    return;
  }

  const printSummaryWrapped = (text, opts = {}) => {
    for (const line of wrapIndentedText(text, summaryCols, opts)) console.log(line);
  };
  const cleanSummaryRedacted = (v) => cleanSingleLine(redactDoctorText(v, { homeDir: ctx?.homeDir }));
  const dash = getIconMode() === 'ascii' ? '--' : '—';
  const printSkippedSummary = () =>
    printPostApplySkippedFindings(skipped, {
      dash,
      printWrapped: printSummaryWrapped,
      cleanRedacted: cleanSummaryRedacted,
      c,
      getFixTierBadge,
      buildTier3RemediationSteps: (it) => buildTier3RemediationSteps(it, { homeDir: ctx?.homeDir }),
      excludeConfirmationRequired: true,
    });

  console.log('');
  if (applied.length === 0 && failed.length === 0) {
    const tier2Skipped = skipped.filter((s) => s.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF && /Confirmation required/i.test(String(s.reason || '')));
    if (tier2Skipped.length > 0) {
      for (const line of wrapIndentedText(
        `Skipped ${tier2Skipped.length} Tier 2 fix(es) requiring confirmation. Re-run interactively or pass --yes (preview with --dry-run).`,
        summaryCols,
        { indent: 0, continuationIndent: 0, style: c.yellow }
      )) {
        console.log(line);
      }
    } else {
      console.log(c.green('No fixable issues needed changes.'));
    }
    printSkippedSummary();
    if (reportFailures) {
      await runCliDoctorFixFailureReport(failurePackets, ctx, {
        applied, verificationBatch, diagnostics, harnesses, ecosystem, targetCwd, offline, configOffline,
        quiet: false, assumeYes, noInput: noInputFlag, isInteractive, askLine, signal,
      });
    }
  } else {
    for (const r of applied) {
      printCliAppliedFixOutcome(r, { cols: summaryCols, recordTextVerbatim });
    }
    for (const r of failed) {
      for (const line of wrapIndentedText(`[${cleanSingleLine(r.kind)}] ${recordTextVerbatim(r.error || r.title || 'Failed', r)}`, summaryCols, {
        indent: 2,
        continuationIndent: 4,
        prefix: `${cErr.red(errGlyph)} `,
      })) {
        console.error(line);
      }
      for (const w of Array.isArray(r.warnings) ? r.warnings : []) {
        for (const line of wrapIndentedText(recordTextVerbatim(w, r), summaryCols, {
          indent: 4,
          continuationIndent: 6,
          prefix: `${cErr.yellow('!')} `,
        })) {
          console.error(line);
        }
      }
    }
    const freedNote = totalFreedBytes > 0 ? `, freed ${formatBytes(totalFreedBytes)}` : '';
    const backupNote = backupIds.length > 0 ? `, ${backupIds.length} backup(s)` : '';
    console.log('');
    for (const line of wrapIndentedText(
      `${applied.length} applied, ${skipped.length} skipped, ${failed.length} failed${freedNote}${backupNote}`,
      summaryCols,
      { indent: 2, continuationIndent: 4, prefix: `${c.bold('Summary:')} ` }
    )) {
      console.log(line);
    }
    printSkippedSummary();
    printCliBatchVerificationBanner(verificationBatch, summaryCols);
    const rollback = await maybePromptCliBatchRollback(verificationBatch, {
      isInteractive, isJson, quiet, assumeYes, askLine, askConfirm, restoreBackupSnapshot, signal,
    });
    if (rollback) {
      failurePackets = applyRollbackToFailurePackets(failurePackets, rollback, { homeDir: ctx?.homeDir });
    }
    printCliDoctorFixFailureSummary(failurePackets, summaryCols, { reportFailures });
    if (reportFailures) {
      await runCliDoctorFixFailureReport(failurePackets, ctx, {
        applied, verificationBatch, diagnostics, harnesses, ecosystem, targetCwd, offline, configOffline,
        quiet: false, assumeYes, noInput: noInputFlag, isInteractive, askLine, signal,
      });
    }
  }
  if (cancelled) console.error(cErr.yellow('Cancelled; the remaining fixes did not run.'));
  console.log('');
  process.exitCode = process.exitCode && process.exitCode !== 0 ? process.exitCode : exitCode;
}
