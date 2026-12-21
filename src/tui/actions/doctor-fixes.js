import { withMutationApproval } from '../../mutation-approval.js';
// TUI action controller: doctor-fixes

import { brokenWarnings } from '../../knowledge-consumers.js';
import { guardUpdateConfirmation } from '../update-gating.js';
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from '../../platform.js';
import { c, theme, sanitizeText, icons, getIconMode } from '../../ansi.js';
import { getAppVersion } from '../../app-version.js';
import {
  runDoctorDiagnostics,
  buildDoctorReport,
  getBatchNativeDoctorTargets,
  isTrustedStaleLockPath,
} from '../../doctor.js';
import { FIX_TIERS, planDoctorFix, applyDoctorFix, finalizeDoctorFixBatch, planDoctorFixes, createDoctorFixBatches } from '../../doctor-fixers.js';
import { isLinuxUserPrivateGroup } from '../../doctor/posix-path-profiles.js';
import { POSIX_SHARED_TMP_ROOT_RE, resolveResolvablePathDir } from '../state.js';
import { openDoctorFixAuditModalImpl } from '../doctor-audit.js';
import { maybeOpenWindowsNodeDoctorHandoff } from '../node-handoff-modal.js';
import {
  buildTuiDoctorBatchOutcome,
  finalizeAndStreamTuiDoctorBatch,
  flushTuiDoctorFixesOnError,
  maybeOpenTuiDoctorBatchSummary,
  openDoctorRollbackModal,
  reportSingleTuiDoctorFixOutcome,
} from '../doctor-verify.js';

export function createTuiPostDiagnosticsRunner(state, services, signal = null) {
  return async () => {
    if (signal?.aborted) return null;
    const scanOpts = signal ? { signal } : {};
    const freshHost = typeof services.scanHostHarnesses === 'function' ? await services.scanHostHarnesses(scanOpts) : null;
    if (signal?.aborted) return null;
    const harnesses = freshHost?.harnesses || state.harnesses || [];
    const artifacts = freshHost?.artifacts || state.artifacts || [];
    if (typeof services.attachDiskFootprints === 'function') {
      await services.attachDiskFootprints(harnesses, scanOpts);
      if (signal?.aborted) return null;
    }
    const ecosystem =
      typeof services.scanEcosystem === 'function'
        ? await services.scanEcosystem({ installedHarnesses: harnesses, cwd: process.cwd(), probeLspVersions: false, ...scanOpts })
        : state.ecosystem || {};
    if (signal?.aborted) return null;
    const diagOpts = {
      harnesses,
      artifacts,
      ecosystem,
      desktopInfo: state.desktopInfo,
      detectDesktopApps: state.detectDesktopApps,
      keepLatestOldBackup: state.config?.keepLatestOldBackup !== false,
      cwd: process.cwd(),
      ...scanOpts,
    };
    if (typeof services.runDoctorDiagnostics === 'function') {
      return await services.runDoctorDiagnostics(diagOpts);
    }
    const { runDoctorDiagnosticsAsync } = await import('../../doctor-worker.js');
    return await runDoctorDiagnosticsAsync(diagOpts);
  };
}

function isTrustedPosixOwner(uid, myUid) {
  return uid === 0 || (myUid !== null && uid === myUid);
}

function isPosixPathSafeForUserPath(targetDir) {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const myGid = typeof process.getgid === 'function' ? process.getgid() : null;
  const checkAncestorsAndTarget = (dirPath) => {
    let cur = path.normalize(dirPath);
    let isLeaf = true;
    while (true) {
      let lst;
      let st;
      try {
        lst = fs.lstatSync(cur);
        st = lst.isSymbolicLink() ? fs.statSync(cur) : lst;
      } catch {
        return false;
      }
      // For symlinks, check symlink ownership and target directory permissions (not symlink 0777 mode bits).
      if (lst.isSymbolicLink() && !isTrustedPosixOwner(lst.uid, myUid)) return false;
      if (!st.isDirectory()) return false;
      if (!isTrustedPosixOwner(st.uid, myUid)) return false;
      const worldWritable = (st.mode & 0o002) !== 0;
      const groupWritable = (st.mode & 0o020) !== 0;
      const sticky = (st.mode & 0o1000) !== 0;
      const allowedUpg =
        !worldWritable &&
        groupWritable &&
        isLinuxUserPrivateGroup(process.platform, myUid, myGid, st.uid, st.gid, { allowHostEtcGroup: true });
      if ((worldWritable || groupWritable) && !allowedUpg && (isLeaf || !sticky)) {
        // Non-sticky group/world-writable dir or ancestor lets another user rename/replace binaries.
        return false;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
      isLeaf = false;
    }
    return true;
  };

  let realDir;
  try {
    realDir = fs.realpathSync(targetDir);
  } catch {
    return false;
  }
  if (path.parse(realDir).root === realDir || POSIX_SHARED_TMP_ROOT_RE.test(realDir)) return false;
  return checkAncestorsAndTarget(targetDir) && checkAncestorsAndTarget(realDir);
}

const FILE_DELETING_DOCTOR_PLAN_KINDS = new Set([
  'cache-bloat',
  'artifact',
  'stale-lock',
  'state-bloat',
  'duplicate',
  'skill-duplicate',
  'hm-shadowed',
]);

/**
 * Returns true if a planned Doctor fix will delete files or directories on disk,
 * regardless of whether the plan is Tier 1 (`safe-auto`) or Tier 2 (`confirm-with-diff`).
 *
 * @param {any} plan
 * @returns {boolean}
 */
export function doesDoctorPlanDeleteFiles(plan) {
  if (!plan || typeof plan !== 'object') return false;
  if (plan.status && plan.status !== 'planned') return false;
  if (plan.deletesFiles === true || plan.destructive === true) return true;
  if (Array.isArray(plan.deletePaths) && plan.deletePaths.length > 0) return true;
  if (Array.isArray(plan.artifacts) && plan.artifacts.length > 0) return true;
  if (Array.isArray(plan.cacheDirs) && plan.cacheDirs.length > 0) return true;
  if (Array.isArray(plan.prunableEntries) && plan.prunableEntries.length > 0) return true;
  return typeof plan.kind === 'string' && FILE_DELETING_DOCTOR_PLAN_KINDS.has(plan.kind);
}

/**
 * Doctor remediation confirms: arch/PATH fixes, item fixes, batch native doctors, and the redacted report.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
/**
 * Build the TUI text modal payload for a skipped/noop plan with `manualGuidance`,
 * omitting duplicate text when `reason` and `manualGuidance` are identical.
 *
 * @param {any} item
 * @param {any} plan
 */
export function buildManualGuidanceModal(item, plan) {
  const reason = String(plan?.reason || '').trim();
  const guidanceRaw = String(plan?.manualGuidance || '');
  const guidanceLines = guidanceRaw.split('\n');
  const rawLines = reason && reason !== guidanceRaw.trim() ? [reason, '', ...guidanceLines] : guidanceLines;
  const subtitle =
    item?.kind === 'hm-shadowed'
      ? 'Manual cleanup instructions'
      : item?.kind === 'auth-perms' || item?.kind === 'path-hygiene'
        ? 'Non-destructive POSIX guidance'
        : 'Manual review guidance';
  return {
    title: `Manual Guidance · ${item?.title || item?.kind || 'Doctor'}`,
    subtitle,
    lines: rawLines.filter((l, idx, arr) => l !== '' || (idx > 0 && arr[idx - 1] !== '')),
    scrollOffset: 0,
  };
}

const doctorErrorKeysOf = (diag) =>
  new Set((diag?.items || []).filter((it) => it?.severity === 'error' && it.key).map((it) => it.key));

export function createDoctorFixActions(ctx) {
  const { state, runtime, services, core, actions } = ctx;
  const { runNativeDoctor, fixHarnessArch, addDirToUserPath } = services;
  const {
    setNotice, copyTextToClipboard, render, refreshAll, runInModal,
    waitForDoctorDiagnostics, invalidateInventory = () => {},
  } = core;
  // Post-mutation (#266): rescan the local host only; a Doctor fix never changes upstream versions.
  const refreshAfterMutation = core.refreshAfterMutation || (() => refreshAll(false));
  function confirmFixArch(harness) {
    const act = harness?.fixArchAction;
    if (!act?.cmd) {
      state.statusMessage = act?.note || 'No automated architecture fix available';
      render();
      return;
    }
    state.confirm = {
      title: act.available ? `Fix arch · ${harness.name} (${harness.hostArch})` : `Check update · ${harness.name}`,
      lines: [
        ...brokenWarnings(harness, undefined, state).map(w => sanitizeText(w)),
        `Installed: ${theme.warn(harness.arch)} on ${theme.ok(harness.hostArch)} host`,
        act.note ? `Note:      ${theme.subtle(act.note)}` : '',
        `Command:   ${theme.accent2(act.label)}`,
      ].filter(Boolean),
      onConfirm: guardUpdateConfirmation(state, [harness], render, async ([changed]) => {
        await runInModal(
          `Fixing arch · ${harness.name}`,
          (onLine, signal) => withMutationApproval(fixHarnessArch)(harness, onLine, { signal, cancelIfChanged: changed }),
          {
            actionLabel: `Fixing arch · ${harness.name}`,
            commandLabel: act.label || null,
            beforeVersion: harness.installedVersion || null,
            versionTarget: { kind: 'harness', id: harness.id, name: harness.name },
          }
        );
      }),
    };
    render();
  }
  function confirmAddDirToPath(dir, label = 'Tool') {
    const cleanDir = resolveResolvablePathDir(dir, true);
    if (!cleanDir) {
      setNotice('warn', `Cannot add directory to PATH for ${label}: path is missing, relative, shared temp, UNC, or a filesystem root`);
      render();
      return;
    }
    let targetDir = cleanDir;
    if (!IS_WIN) {
      if (!isPosixPathSafeForUserPath(cleanDir)) {
        setNotice('warn', `Refused to add shared or world-writable directory to PATH for ${label}`);
        render();
        return;
      }
      try {
        targetDir = fs.realpathSync(cleanDir);
      } catch {
        setNotice('warn', `Cannot resolve directory to add to PATH for ${label}`);
        render();
        return;
      }
    }
    state.confirm = {
      title: `Add ${label} to User PATH`,
      lines: [
        `Target:    ${c.bold(theme.text(sanitizeText(label)))}`,
        `Directory: ${theme.accent2(sanitizeText(targetDir))}`,
        IS_WIN
          ? 'Note:      Updates Windows User PATH (open a new terminal to apply everywhere).'
          : 'Note:      Appends directory to your shell profile PATH (open a new terminal to apply).',
      ],
      onConfirm: async () => {
        if (!IS_WIN && !isPosixPathSafeForUserPath(targetDir)) {
          setNotice('warn', `Refused to add shared or world-writable directory to PATH for ${label}`);
          render();
          return;
        }
        await runInModal(`Adding ${label} to User PATH`, (onLine, signal) =>
          addDirToUserPath(targetDir, onLine, { signal })
        );
      },
    };
    render();
  }

  function confirmAddToPath(item) {
    if (!item) {
      state.statusMessage = '';
      render();
      return;
    }
    if (item.addToPathAction?.dir) {
      confirmAddDirToPath(item.addToPathAction.dir, item.name);
      return;
    }
    if (item.itemKind === 'lsp') {
      const l = item.lsp || {};
      const isBroken = Boolean(l.broken || l.status === 'broken' || l.status === 'missing');
      const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
      const addDir = !isBroken && !isWsRel && !l.inPath ? resolveResolvablePathDir(l.path, false) : null;
      if (addDir) {
        confirmAddDirToPath(addDir, l.name || item.name);
        return;
      }
      if (isWsRel) {
        state.statusMessage = `${item.name} is workspace-relative (not managed via global PATH)`;
      } else if (isBroken) {
        state.statusMessage = `${item.name} binary is missing or broken (no folder to add to PATH)`;
      } else if (!l.inPath) {
        state.statusMessage = `${item.name} is off PATH, but its binary folder could not be resolved`;
      } else {
        state.statusMessage = `${item.name} is already on PATH`;
      }
      render();
      return;
    }
    if (item.itemKind === 'mcp' || item.itemKind === 'skill') {
      state.statusMessage = `${item.name} (${item.itemKind.toUpperCase()}) is not managed via PATH`;
      render();
      return;
    }
    if (item.inPath === false) {
      state.statusMessage = `${item.name} is off PATH, but no eligible folder is available to add to PATH`;
      render();
      return;
    }
    state.statusMessage = `${item.name} is already on PATH`;
    render();
  }

  async function confirmApplyDoctorItemFix(item, opts = {}) {
    if (!item || typeof item !== 'object') return;
    if (
      item.kind === 'hm-shadowed' &&
      opts.keepIndex === undefined &&
      opts.keepPath === undefined &&
      opts.keepType === undefined &&
      opts.skipPicker !== true
    ) {
      await actions.openHmShadowedPicker(item, opts);
      return;
    }
    const plan = await planDoctorFix(item, {
      cwd: process.cwd(),
      isTrustedStaleLockPath,
      ...opts,
    });
    if (plan.status === 'skipped' || plan.status === 'noop') {
      if (plan.manualGuidance) {
        state.textModal = buildManualGuidanceModal(item, plan);
      } else {
        setNotice('info', plan.reason || 'Nothing to fix for selected item');
      }
      render();
      return;
    }
    if (!plan.ok || plan.status !== 'planned') {
      setNotice('warn', plan.error || 'Unable to plan fix for selected item');
      render();
      return;
    }

    if (await maybeOpenWindowsNodeDoctorHandoff(plan, item, { state, core, services })) return;
    const isTier2 = plan.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF;
    const deletesFiles = doesDoctorPlanDeleteFiles(plan);
    const isDestructive = isTier2 || deletesFiles;
    const lines = [];
    if (plan.summary) lines.push(c.bold(theme.text(sanitizeText(plan.summary))));
    for (const w of Array.isArray(plan.warnings) ? plan.warnings.slice(0, 6) : []) lines.push(theme.warn(`Warning: ${sanitizeText(w)}`));
    if (plan.diffText) {
      lines.push('');
      for (const dl of String(plan.diffText).split('\n').slice(0, 40)) {
        const clean = sanitizeText(dl);
        if (clean.startsWith('+') && !clean.startsWith('+++')) lines.push(theme.ok(clean));
        else if (clean.startsWith('-') && !clean.startsWith('---')) lines.push(theme.err(clean));
        else lines.push(theme.muted(clean));
      }
    } else if (Array.isArray(plan.previewLines) && plan.previewLines.length > 0) {
      lines.push('');
      for (const pl of plan.previewLines) {
        const clean = sanitizeText(pl);
        if (clean.startsWith('KEEP:')) lines.push(theme.ok(clean));
        else if (clean.startsWith('REMOVE:')) lines.push(theme.warn(clean));
        else if (clean.startsWith('Preserved:')) lines.push(theme.accent2(clean));
        else if (clean.startsWith('Warning:')) lines.push(theme.err(clean));
        else lines.push(theme.subtle(clean));
      }
    }
    const isStreamingCmd =
      plan.installFinding ||
      plan.kind === 'lsp-broken' ||
      plan.kind === 'toolchain' ||
      plan.kind === 'node-eol' ||
      plan.kind === 'node-outdated' ||
      plan.kind === 'repair' ||
      (plan.kind === 'hm-shadowed' && Boolean(plan.hasStreamingCommands)) ||
      plan.kind === 'npm-allow-scripts' ||
      // Artifact cleanup runs in a progress modal that blocks input; Esc cancels it (#544).
      plan.kind === 'artifact';
    state.confirm = {
      title: `${isTier2 ? 'Confirm Fix (Tier 2)' : deletesFiles ? 'Confirm Destructive Fix (Tier 1)' : 'Apply Safe Fix (Tier 1)'} · ${sanitizeText(item.kind || 'doctor')}`,
      destructive: isDestructive,
      selected: isDestructive ? 1 : 0, // Safe Cancel default for all file-deleting or Tier 2 mutations
      lines,
      onConfirm: async () => {
        if (services.authorizeMutation?.('apply a Doctor fix') === false) return;
        if (isStreamingCmd) {
          let streamBatch = null;
          await runInModal(`Fixing ${item.title || item.kind}`, async (onLine, signal) => {
            const t0 = Date.now();
            const r = await applyDoctorFix(plan, {
              cwd: process.cwd(), signal, onLine, isTrustedStaleLockPath, confirmLocalNpmRepair: Boolean(plan.localNpmRepair),
              source: 'tui', beforeErrorKeys: doctorErrorKeysOf(state.doctorDiagnostics), deferPostVerify: true, ...opts,
            });
            if (r.ok && r.status === 'applied') {
              streamBatch = await finalizeAndStreamTuiDoctorBatch([{ plan, result: r, startedAt: t0, durationMs: Math.max(0, Date.now() - t0) }], onLine, {
                harnesses: state.harnesses, cwd: process.cwd(), configOffline: Boolean(state.config?.offlineMode),
                runPostDiagnostics: createTuiPostDiagnosticsRunner(state, services, signal), beforeErrorKeys: doctorErrorKeysOf(state.doctorDiagnostics), source: 'tui', signal, ...opts,
              });
            }
            for (const left of Array.isArray(r.leftoverDirs) ? r.leftoverDirs : []) {
              onLine(`Partially removed: ${left.path} is still on disk (${left.code}). Remove it manually: ${left.recoveryCommand}`, true);
            }
            if (plan.kind === 'artifact') {
              onLine(r.ok ? r.message || 'Done' : r.error || 'Fix failed', !r.ok);
              for (const w of Array.isArray(r.warnings) ? r.warnings : []) onLine(`Warning: ${w}`, true);
            }
            const verOk = !streamBatch || streamBatch.ok !== false;
            return { ok: Boolean(r.ok && verOk), error: r.error, cancelled: r.status === 'cancelled' };
          }, { invalidates: { buckets: ['harnesses', 'utilities', 'desktopApps', 'ecosystem'] }, ...(plan.kind === 'artifact' ? { escCancels: true } : {}) });
          // Closing the completed modal triggers the post-mutation refresh in handleRunModalKeypress.
          if (streamBatch?.summary?.verificationFailed > 0) openDoctorRollbackModal(streamBatch, ctx, { mode: 'failed' });
          return;
        }
        const confirmRef = state.confirm;
        const exitSig = core.advisorAbortSignal ?? null;
        const pendingInv = invalidateInventory({ buckets: ['ecosystem'] }, { signal: exitSig });
        if (pendingInv) {
          await pendingInv;
          if (exitSig?.aborted || state.modal || (state.confirm && state.confirm !== confirmRef)) return;
        }
        const t0 = Date.now();
        const rawRes = await applyDoctorFix(plan, { cwd: process.cwd(), isTrustedStaleLockPath, deferPostVerify: true, source: 'tui', beforeErrorKeys: doctorErrorKeysOf(state.doctorDiagnostics), ...opts });
        const fin = rawRes.ok && rawRes.status === 'applied'
          ? await finalizeDoctorFixBatch([{ plan, result: rawRes, startedAt: t0, durationMs: Math.max(0, Date.now() - t0) }], { harnesses: state.harnesses, cwd: process.cwd(), configOffline: Boolean(state.config?.offlineMode), runPostDiagnostics: createTuiPostDiagnosticsRunner(state, services), beforeErrorKeys: doctorErrorKeysOf(state.doctorDiagnostics), source: 'tui', ...opts })
          : { results: [rawRes], batch: null };
        reportSingleTuiDoctorFixOutcome(item, plan, fin.results[0] || rawRes, ctx, fin.batch);
        await refreshAfterMutation();
      },
    };
    render();
  }

  async function confirmFixAllSafeAutoDoctorItems() {
    const bundle = await planDoctorFixes(state.doctorDiagnostics, {
      safeOnly: true,
      cwd: process.cwd(),
      isTrustedStaleLockPath,
    });
    const planFailedPairs = (bundle.failed || []).map((p) => ({ plan: p, result: p }));
    if (bundle.tier1.length === 0) {
      if (planFailedPairs.length > 0) maybeOpenTuiDoctorBatchSummary(null, buildTuiDoctorBatchOutcome(planFailedPairs, null, 0, state), ctx);
      else { state.statusMessage = 'No Tier 1 safe-auto fixes available'; render(); }
      return;
    }
    const bullet = getIconMode() === 'ascii' ? '-' : '•';
    const okMark = getIconMode() === 'ascii' ? '+' : icons.check;
    const errMark = getIconMode() === 'ascii' ? 'x' : icons.error;
    const deletesFiles = bundle.tier1.some((p) => doesDoctorPlanDeleteFiles(p));
    state.confirm = {
      title: `Apply ${bundle.tier1.length} Tier 1 Safe-Auto Fix(es)`,
      destructive: deletesFiles,
      selected: deletesFiles ? 1 : 0,
      lines: [
        deletesFiles
          ? 'Includes file/cache deletions — review carefully (Cancel preselected):'
          : 'Safe deterministic fixes (backups created before file edits):',
        '',
        ...bundle.tier1.slice(0, 12).map((p) => `${bullet} [${p.kind}] ${sanitizeText(p.summary || p.title || '')}`),
        ...(bundle.tier1.length > 12 ? [theme.muted(`... and ${bundle.tier1.length - 12} more`)] : []),
      ],
      onConfirm: async () => {
        if (services.authorizeMutation?.('apply Doctor fixes') === false) return;
        let batchVerify = null;
        let batchOutcome = { failurePackets: [], batchSummary: null };
        await runInModal(`Applying ${bundle.tier1.length} safe-auto fix(es)`, async (onLine, signal) => {
          let allOk = planFailedPairs.length === 0;
          let appliedCount = 0;
          const appliedPairs = [];
          const failedPairs = [...planFailedPairs];
          const batches = createDoctorFixBatches(bundle.tier1);
          const cancelledAt = async () => {
            if (appliedPairs.length > 0) {
              await finalizeDoctorFixBatch(appliedPairs, { harnesses: state.harnesses, cwd: process.cwd(), offline: true, skipPostVerify: true, source: 'tui' });
              onLine('Verification stopped on cancellation; completed fixes were recorded in activity.jsonl.', true);
            }
            batchOutcome = buildTuiDoctorBatchOutcome(failedPairs, null, appliedCount, state);
            onLine(`\nCancelled after ${appliedCount}/${bundle.tier1.length} applied.`, true);
            return { ok: false, cancelled: true, doctorFixFailures: batchOutcome.failurePackets, doctorFixBatchSummary: batchOutcome.batchSummary };
          };
          try {
            for (const plan of bundle.tier1) {
              if (signal.aborted) return await cancelledAt();
              onLine(`[${plan.kind}] ${plan.summary || plan.title}`, false);
              const t0 = Date.now();
              const r = await applyDoctorFix(plan, { cwd: process.cwd(), signal, onLine, isTrustedStaleLockPath, batches, deferPostVerify: true, source: 'tui', beforeErrorKeys: doctorErrorKeysOf(state.doctorDiagnostics) });
              if (r.backupId) batches.keepSnapshotIds?.add(r.backupId);
              if (r.ok && r.status === 'applied') {
                appliedCount++;
                appliedPairs.push({ plan, result: r, startedAt: t0, durationMs: Math.max(0, Date.now() - t0) });
                if (r.message) onLine(`  ${okMark} ${r.message}`, false);
              } else if (!r.ok) {
                allOk = false;
                if (r.status !== 'cancelled') failedPairs.push({ plan, result: r });
                onLine(`  ${errMark} ${r.error || 'Failed'}`, true);
              }
              for (const w of Array.isArray(r.warnings) ? r.warnings : []) onLine(`  ! ${w}`, true);
              if (r.status === 'cancelled') return await cancelledAt();
            }
          } catch (err) {
            await flushTuiDoctorFixesOnError(appliedPairs, { harnesses: state.harnesses, cwd: process.cwd() });
            throw err;
          }
          if (appliedPairs.length > 0) {
            batchVerify = await finalizeAndStreamTuiDoctorBatch(appliedPairs, onLine, {
              harnesses: state.harnesses, cwd: process.cwd(), configOffline: Boolean(state.config?.offlineMode),
              runPostDiagnostics: createTuiPostDiagnosticsRunner(state, services, signal), beforeErrorKeys: doctorErrorKeysOf(state.doctorDiagnostics), source: 'tui', signal,
            });
            if (batchVerify && batchVerify.ok === false) allOk = false;
          }
          batchOutcome = buildTuiDoctorBatchOutcome(failedPairs, batchVerify, appliedCount, state);
          onLine(`\nCompleted: ${appliedCount}/${bundle.tier1.length} applied.`, !allOk);
          return { ok: allOk, doctorFixFailures: batchOutcome.failurePackets, doctorFixBatchSummary: batchOutcome.batchSummary };
        }, { invalidates: { buckets: ['harnesses', 'utilities', 'desktopApps', 'ecosystem'] } });
        // Closing the completed modal triggers the post-mutation refresh in handleRunModalKeypress.
        maybeOpenTuiDoctorBatchSummary(batchVerify, batchOutcome, ctx);
      },
    };
    render();
  }

  async function runBatchNativeDoctors() {
    const targets = getBatchNativeDoctorTargets(state.harnesses);
    if (targets.length === 0) {
      setNotice('info', 'No installed harnesses with native doctor commands found.');
      render();
      return;
    }
    await runInModal(`Running ${targets.length} native doctor(s)`, async (onLine, signal) => {
      let allOk = true;
      let passed = 0;
      for (let i = 0; i < targets.length; i++) {
        if (signal.aborted) return { ok: false, cancelled: true };
        const t = targets[i];
        onLine(`\n=== [${i + 1}/${targets.length}] ${t.doctorAction.label} (${t.name}) ===`, false);
        const r = await runNativeDoctor({ ...t.harness, doctorAction: t.doctorAction }, onLine, { signal });
        if (r.cancelled) return { ok: false, cancelled: true };
        if (r.ok) passed += 1;
        else allOk = false;
      }
      onLine(`\n=== Summary: ${passed}/${targets.length} native doctor(s) passed ===`, !allOk);
      return { ok: allOk };
    }, { invalidates: false });
  }

  function emitRedactedDoctorReport(diag, { incompleteFsScan = false } = {}) {
    const rawReport = buildDoctorReport({
      appVersion: state.appVersion || getAppVersion(),
      harnesses: state.harnesses,
      diagnostics: diag,
    });
    const report = incompleteFsScan
      ? `> [!WARNING]\n> Filesystem Doctor checks did not complete before this report was generated; config syntax, PATH hygiene, hm-install, and disk/cache findings may be missing.\n\n${rawReport}`
      : rawReport;
    copyTextToClipboard(report, {
      pendingMessage: 'Copying redacted Doctor report…',
      onResult: (copied) => {
        if (copied) {
          if (incompleteFsScan) {
            setNotice(
              'warn',
              `Copied partial Doctor report (${report.split('\n').length} lines) — filesystem checks were incomplete`
            );
          } else {
            setNotice('ok', `Copied redacted Doctor report to clipboard (${report.split('\n').length} lines)`);
          }
        } else {
          setNotice(
            'warn',
            incompleteFsScan
              ? 'Clipboard unavailable — displaying partial Doctor report (filesystem checks were incomplete)'
              : 'Clipboard unavailable — displaying redacted Doctor report'
          );
          state.textModal = {
            title: incompleteFsScan ? 'Redacted Doctor Report (Partial)' : 'Redacted Doctor Report',
            subtitle: incompleteFsScan
              ? 'Warning: filesystem Doctor checks were incomplete'
              : 'Markdown (secrets & home redacted)',
            url: null,
            scrollOffset: 0,
            lines: report.split(/\r?\n/),
          };
        }
      },
    });
  }

  function copyRedactedDoctorReport() {
    if (state.doctorDiagnostics?.pendingFsScan && typeof waitForDoctorDiagnostics === 'function') {
      state.statusMessage = 'Waiting for Doctor checks to complete…';
      render();
      (async () => {
        try {
          let prevPromise = null;
          for (let attempt = 0; attempt < 5; attempt++) {
            if (runtime.exited) return;
            if (!state.doctorDiagnostics?.pendingFsScan) break;
            const nextPromise = waitForDoctorDiagnostics();
            if (!nextPromise || nextPromise === prevPromise) break;
            prevPromise = nextPromise;
            await Promise.resolve(nextPromise);
          }
          if (runtime.exited) return;
          const readyDiag =
            state.doctorDiagnostics ||
            runDoctorDiagnostics({
              harnesses: state.harnesses, artifacts: state.artifacts, ecosystem: state.ecosystem,
              desktopInfo: state.desktopInfo, detectDesktopApps: state.detectDesktopApps, utilities: state.utilities,
            });
          emitRedactedDoctorReport(readyDiag, {
            incompleteFsScan: Boolean(readyDiag?.pendingFsScan),
          });
        } catch {
          if (runtime.exited) return;
          setNotice('warn', 'Doctor checks did not finish — retry copying report shortly');
          render();
        }
      })();
      return;
    }
    const diag =
      state.doctorDiagnostics ||
      runDoctorDiagnostics({
        harnesses: state.harnesses, artifacts: state.artifacts, ecosystem: state.ecosystem,
        desktopInfo: state.desktopInfo, detectDesktopApps: state.detectDesktopApps, utilities: state.utilities,
      });
    emitRedactedDoctorReport(diag, {
      incompleteFsScan: Boolean(diag?.pendingFsScan),
    });
  }

  const openDoctorFixAuditModal = (auditOpts) => openDoctorFixAuditModalImpl(ctx, auditOpts);

  return {
    confirmFixArch,
    confirmAddDirToPath,
    confirmAddToPath,
    confirmApplyDoctorItemFix,
    confirmFixAllSafeAutoDoctorItems,
    runBatchNativeDoctors,
    emitRedactedDoctorReport,
    copyRedactedDoctorReport,
    openDoctorFixAuditModal,
  };
}
