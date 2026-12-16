// @ts-check
// TUI action controller: non-blocking redacted repro bundle capture (#1071).
// Never runs inside renderFrame(); confirms redaction guarantees before writing an atomic 0600 single-file bundle.

import crypto from 'node:crypto';
import path from 'node:path';
import { theme, sanitizeText } from '../../ansi.js';
import { getConfigDir } from '../../platform.js';
import { buildReproBundleSummary, inspectSingleFileReproForBugReportAsync } from '../../repro/bug-report-repro.js';

/**
 * Build a default output path for a TUI-captured single-file repro bundle under `<configDir>/repro/`.
 *
 * @param {{ env?: Record<string, string | undefined>, configDir?: string }} [opts]
 * @returns {string}
 */
export function buildDefaultTuiReproOutPath(opts = {}) {
  const env = opts.env || process.env;
  const baseDir = opts.configDir || (env?.HM_CONFIG_DIR ? path.resolve(env.HM_CONFIG_DIR) : getConfigDir());
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const suffix = crypto.randomBytes(3).toString('hex');
  return path.join(baseDir, 'repro', `hm-repro-${ts}-${suffix}.hm-repro.json`);
}

/**
 * Collect the current in-memory TUI inventory snapshot for offline repro bundle capture.
 * Pure data extraction — performs no filesystem or network I/O.
 *
 * @param {Record<string, any>} state
 */
export function collectTuiInventoryForRepro(state) {
  return {
    harnesses: Array.isArray(state?.harnesses) ? state.harnesses : [],
    utilities: Array.isArray(state?.utilities) ? state.utilities : [],
    desktopApps: state?.desktopInfo || { apps: [], installed: [] },
    ecosystem: state?.ecosystem || null,
    wslDistros: Array.isArray(state?.wslInfo?.distros) ? state.wslInfo.distros : [],
  };
}

/**
 * TUI repro bundle capture actions.
 *
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx
 */
export function createReproActions(ctx) {
  const { state, runtime, services, core } = ctx;
  const { setNotice, beginBusy, endBusy, render, env } = core;

  /**
   * Perform the non-blocking async single-file repro capture and update `state.lastCapturedReproBundle`.
   *
   * @param {{ outPath?: string, signal?: AbortSignal | null, quiet?: boolean, includeEnvironmentId?: boolean }} [opts]
   */
  async function runReproBundleCaptureAsync(opts = {}) {
    if (typeof services.captureReproBundle !== 'function') {
      const msg = 'Repro capture service is unavailable in this session.';
      if (!opts.quiet) {
        setNotice('error', msg);
        render();
      }
      return { ok: false, error: msg };
    }

    const outPath = opts.outPath || buildDefaultTuiReproOutPath({ env });
    const controller = new AbortController();
    const releaseAbort = typeof runtime?.trackExitAbort === 'function' ? runtime.trackExitAbort(controller) : () => {};
    const externalSignal = opts.signal || null;
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort(externalSignal.reason);
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    if (!opts.quiet) {
      beginBusy('Capturing redacted repro bundle…');
      render();
    }

    try {
      const includeEnvironmentId = opts.includeEnvironmentId !== false;
      const res = await services.captureReproBundle({
        inventory: collectTuiInventoryForRepro(state),
        diagnostics: state.doctorDiagnostics || null,
        outPath,
        singleFile: true,
        includeConfigs: true,
        includeDoctor: true,
        includeEnvironmentId,
        online: false,
        env,
        signal: controller.signal,
      });
      if (runtime?.exited || controller.signal.aborted) {
        return { ok: false, cancelled: true, error: 'Cancelled' };
      }
      if (!res || res.ok === false) {
        const isDenied = Boolean(res?.blocked) || res?.code === 'MUTATION_FORBIDDEN';
        const msg = sanitizeText(res?.error || 'Repro bundle capture was refused or failed.');
        if (!opts.quiet) {
          setNotice(isDenied ? 'warn' : 'error', msg);
        }
        return { ok: false, blocked: isDenied, code: res?.code, error: msg };
      }
      const savedPath = res.path || outPath;
      const summary = buildReproBundleSummary({
        format: 'single-file',
        path: savedPath,
        sha256: res.sha256 || null,
        componentCount: res.componentCount,
        configCount: res.configCount,
        skippedSensitiveCount: res.skippedSensitiveCount,
        host: { platform: process.platform, arch: process.arch },
        hmVersion: state.appVersion || null,
      });
      state.lastCapturedReproBundle = summary;
      state.lastCapturedReproBundlePath = savedPath;
      state.lastCapturedReproBundleMeta = {
        containsEnvironmentId:
          typeof res.containsEnvironmentId === 'boolean' ? res.containsEnvironmentId : includeEnvironmentId,
      };
      if (!opts.quiet) {
        const safePath = sanitizeText(savedPath || summary.filename);
        const msg = `Captured redacted repro bundle: ${safePath} (${summary.componentCount} components, ${summary.configCount} configs, ${summary.skippedSensitiveCount} sensitive skipped)`;
        state.statusMessage = msg;
        setNotice('ok', msg);
      }
      return { ok: true, summary, savedPath, result: res };
    } catch (err) {
      if (runtime?.exited || controller.signal.aborted || err?.name === 'AbortError') {
        return { ok: false, cancelled: true, error: 'Cancelled' };
      }
      const msg = `Repro bundle capture failed: ${sanitizeText(err?.message || String(err))}`;
      if (!opts.quiet) {
        setNotice('error', msg);
      }
      return { ok: false, error: msg };
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      releaseAbort();
      if (!opts.quiet) {
        endBusy(false);
        render();
      }
    }
  }

  /**
   * Open a clear redaction confirmation dialog before capturing a redacted single-file repro bundle.
   *
   * @param {{ outPath?: string }} [opts]
   */
  function confirmCaptureReproBundle(opts = {}) {
    state.filtering = false;
    const outPath = opts.outPath || buildDefaultTuiReproOutPath({ env });
    const safeOut = sanitizeText(outPath);
    state.confirm = {
      title: 'Capture Redacted Repro Bundle',
      selected: 0,
      lines: [
        `Output:    ${theme.accent2(safeOut)}`,
        `Format:    ${theme.ok('single-file (.hm-repro.json, mode 0600)')}`,
        `Redaction: ${theme.subtle('Scrubs secrets/tokens, masks usernames/hostnames/paths, skips auth & memory files.')}`,
        `Safety:    ${theme.subtle('Read-only capture (never modifies host or backups); aborts fail-closed if any secret survives.')}`,
      ],
      onConfirm: async () => {
        await runReproBundleCaptureAsync({ outPath });
      },
    };
    render();
  }

  return {
    confirmCaptureReproBundle,
    runReproBundleCaptureAsync,
  };
}

/**
 * Detach an attached repro bundle when the user toggles Environment GUID sharing OFF and the
 * cached capture may include `environmentId`.
 *
 * @param {any} state
 * @param {any} bm
 * @param {boolean} nextIncludeGuid
 * @returns {boolean}
 */
export function detachReproBundleForGuidOptOut(state, bm, nextIncludeGuid) {
  if (nextIncludeGuid || !bm?.reproBundle || state?.lastCapturedReproBundleMeta?.containsEnvironmentId === false) {
    return false;
  }
  bm.reproBundle = null;
  if (bm._draftOpts && typeof bm._draftOpts === 'object') {
    bm._draftOpts = { ...bm._draftOpts };
    delete bm._draftOpts.reproBundle;
  }
  return true;
}

/**
 * Rebuild an open Bug Report modal draft with or without a redacted `--single-file` repro bundle summary.
 *
 * @param {any} session
 * @param {any} bugReportMod
 * @param {any} bm
 * @param {any} reproSummary
 * @param {string} statusMsg
 */
function applyReproBundleToBugModal(session, bugReportMod, bm, reproSummary, statusMsg) {
  const { state, screen } = session;
  if (!bm || state.bugReportModal !== bm) return;
  if (bm._draftOpts && typeof bm._draftOpts === 'object') {
    bm._draftOpts = { ...bm._draftOpts };
    if (reproSummary) bm._draftOpts.reproBundle = reproSummary;
    else delete bm._draftOpts.reproBundle;
  }
  const baseOpts = bm._draftOpts && typeof bm._draftOpts === 'object' ? bm._draftOpts : { contextKind: bm.contextKind || 'general' };
  const rebuilt = bugReportMod.buildBugReportDraft({
    ...baseOpts,
    userDescription: bm.userDescription || '',
    includeDiagnostics: Boolean(bm.includeDiagnostics),
    diagnosticScope: bm.diagnosticScope,
    includeEnvironmentId: bm.includeEnvironmentId !== false,
    reproBundle: reproSummary,
  });
  bm.title = rebuilt.title;
  bm.body = rebuilt.body;
  bm.bodyTruncated = rebuilt.bodyTruncated;
  bm.githubUrl = rebuilt.githubUrl;
  bm.urlTruncated = rebuilt.urlTruncated;
  bm.reproBundle = rebuilt.reproBundle || null;
  bm.scrollOffset = 0;
  bm.statusKind = 'ok';
  bm.statusMessage = statusMsg;
  screen.render();
}

/**
 * Toggle, attach cached, or asynchronously capture a redacted `--single-file` repro bundle from the Bug Report modal.
 *
 * @param {any} controller
 * @param {any} bm
 * @param {{ cachedBugReportModule: any, loadBugReportModule: () => Promise<any> }} deps
 */
export async function toggleBugReportReproBundleAction(controller, bm, deps) {
  const { state, lifecycle, notices, screen, bindings } = controller.session;
  if (!bm || bm.submitting || bm.capturingRepro || state.bugReportModal !== bm) return;
  const bugReportMod = deps.cachedBugReportModule || (await deps.loadBugReportModule().catch(() => null));
  if (!bugReportMod || lifecycle.exited || state.bugReportModal !== bm) return;
  if (bm.reproBundle) {
    applyReproBundleToBugModal(controller.session, bugReportMod, bm, null, 'Redacted repro bundle reference removed from draft');
    return;
  }
  const includeGuid = bm.includeEnvironmentId !== false;
  if (state.lastCapturedReproBundle) {
    let reusable = state.lastCapturedReproBundle;
    const cachedMayHaveGuid = state.lastCapturedReproBundleMeta?.containsEnvironmentId !== false;
    if (!includeGuid && cachedMayHaveGuid) {
      reusable = null;
    }
    const cachedPath =
      reusable && typeof state.lastCapturedReproBundlePath === 'string'
        ? state.lastCapturedReproBundlePath.trim()
        : '';
    if (reusable && cachedPath) {
      if (controller.reproCaptureController) {
        try { controller.reproCaptureController.abort(); } catch { /* cancel stale repro work */ }
      }
      const verifyCtrl = new AbortController();
      controller.reproCaptureController = verifyCtrl;
      bm.capturingRepro = true;
      bm.statusKind = 'info';
      bm.statusMessage = 'Verifying cached redacted repro bundle…';
      screen.render();
      const inspectAsync =
        typeof controller.session?.services?.inspectReproBundleAsync === 'function'
          ? controller.session.services.inspectReproBundleAsync
          : inspectSingleFileReproForBugReportAsync;
      let recheck;
      try {
        recheck = await inspectAsync(cachedPath, { signal: verifyCtrl.signal });
      } catch (err) {
        recheck = { ok: false, error: err?.message || String(err) };
      } finally {
        if (controller.reproCaptureController === verifyCtrl) controller.reproCaptureController = null;
        bm.capturingRepro = false;
      }
      if (lifecycle.exited || verifyCtrl.signal.aborted || recheck?.cancelled || state.bugReportModal !== bm) return;
      if (!recheck?.ok || !recheck.summary?.sha256 || recheck.summary.sha256 !== reusable.sha256) {
        state.lastCapturedReproBundle = null;
        state.lastCapturedReproBundlePath = null;
        state.lastCapturedReproBundleMeta = null;
        reusable = null;
      } else if (!includeGuid && recheck.containsEnvironmentId !== false) {
        reusable = null;
      } else {
        state.lastCapturedReproBundleMeta = { containsEnvironmentId: Boolean(recheck.containsEnvironmentId) };
        reusable = recheck.summary;
      }
    }
    if (reusable) {
      applyReproBundleToBugModal(
        controller.session,
        bugReportMod,
        bm,
        reusable,
        `Attached redacted repro bundle: ${reusable.filename}`
      );
      return;
    }
  }
  const runCapture = bindings?.baseActions?.runReproBundleCaptureAsync;
  if (typeof runCapture !== 'function') {
    bm.statusKind = 'warn';
    bm.statusMessage = 'Repro capture unavailable — run `hm repro capture --single-file`';
    screen.render();
    return;
  }
  if (controller.reproCaptureController) {
    try { controller.reproCaptureController.abort(); } catch { /* cancel stale capture */ }
  }
  const abortCtrl = new AbortController();
  controller.reproCaptureController = abortCtrl;
  bm.capturingRepro = true;
  bm.statusKind = 'info';
  bm.statusMessage = 'Capturing redacted single-file repro bundle…';
  screen.render();
  let res;
  try {
    res = await runCapture({ quiet: true, signal: abortCtrl.signal, includeEnvironmentId: includeGuid });
  } catch (err) {
    res = { ok: false, error: err?.message || String(err) };
  } finally {
    if (controller.reproCaptureController === abortCtrl) controller.reproCaptureController = null;
    bm.capturingRepro = false;
  }
  if (lifecycle.exited || abortCtrl.signal.aborted || res?.cancelled || state.bugReportModal !== bm) return;
  if (res?.ok && res.summary) {
    const msg = `Captured & attached redacted repro bundle: ${res.savedPath || res.summary.filename}`;
    notices.setNotice('ok', msg);
    applyReproBundleToBugModal(controller.session, bugReportMod, bm, res.summary, msg);
  } else {
    const errMsg = res?.error || 'Repro bundle capture failed';
    bm.statusKind = 'error';
    bm.statusMessage = errMsg;
    notices.setNotice('error', errMsg);
    screen.render();
  }
}
