// TUI keypress controller: run-modal

import { runReviewedNpmScripts } from '../../local-npm-update.js';
import { spawnSync } from 'node:child_process';
import { isEnterKey, isUpKey, isDownKey } from '../input.js';
import {
  appendLogModalLine,
  finalizeLogModalLines,
  getLogModalViewportHeight,
  getEffectiveLogLines,
  scrollLogModal,
  formatLogModalOutcomeNotice,
  canModalApproveBlockedScripts,
} from '../modals.js';
import { c, theme, sanitizeText } from '../../ansi.js';
import { getTabId } from '../state.js';
import { buildRedactedModalText } from '../render.js';

function openRunModalBugReport(m, openBugReportModal) {
  if (Array.isArray(m?.doctorFixFailures) && m.doctorFixFailures.length > 0) {
    openBugReportModal?.({
      contextKind: 'doctor',
      doctorFixFailures: m.doctorFixFailures,
      doctorFixAllFailures: m.doctorFixFailures,
      doctorFixBatchSummary: m.doctorFixBatchSummary || null,
      doctorFixReportMode: 'consolidated',
      doctorFixFailureIndex: 0,
      includeDiagnostics: true,
    });
  } else {
    openBugReportModal?.({ contextKind: 'log', modal: m });
  }
}

// Live output modal
/**
 * Streaming run/log modal keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 * @feature subprocess
 * @boundary Relaunches hm with the current Node executable and arguments, shell: false.
 */
export async function handleRunModalKeypress(ctx, str, key) {
  const { state, runtime, services, core, actions } = ctx;
  const { approveAndRebuildNpmScripts } = services;
  const { stdout, exitAltScreen, triggerExit, setNotice, copyTextToClipboard, render, refreshAll } = core;
  const { buildModalBundle, buildModalTroubleshootContext, openTroubleshootAgentPicker, openBugReportModal } = actions;
  const m = state.modal;
  const logTotalH = Math.max(10, (runtime.lastRows || stdout.rows || 30) - 3);
  const viewportH = getLogModalViewportHeight(m, logTotalH);
  const maxOff = Math.max(0, getEffectiveLogLines(m).length - viewportH);
  if (str === 'c') {
    const text = buildRedactedModalText(m);
    if (!text) {
      setNotice('info', 'No output to copy yet');
      render();
      return true;
    }
    copyTextToClipboard(text, {
      onResult: (ok) => {
        setNotice(ok ? 'ok' : 'warn', ok ? 'Copied command output to clipboard (redacted)' : 'Clipboard unavailable');
      },
    });
    return true;
  }
  if (!m.running && str === 'A' && canModalApproveBlockedScripts(m)) {
    const groups = m.allowScriptsGroups?.length
      ? m.allowScriptsGroups
      : [{ ...m.allowScriptsRemediation, entries: m.blockedInstallScripts || [] }];
    const rebuild = groups.some(g => g.includeRebuild);
    if (groups.length === 0) return true;
    const confirmLines = [
      rebuild ? 'npm rebuild will execute the listed blocked scripts.' : 'npm 11.20+ reported install scripts not yet covered by allowScripts policy.',
      'Review carefully before approving (Cancel is preselected):',
      '',
    ];
    for (const grp of groups) {
      const grpSpecs = (grp.entries || []).map((e) => e.spec).filter(Boolean);
      const targets = grpSpecs.length > 0 ? grpSpecs : (grp.pkgNames || []);
      confirmLines.push(`Prefix: ${theme.accent2(sanitizeText(grp.prefixDir))}`);
      for (const entry of grp.entries || []) {
        confirmLines.push(
          `  • ${c.bold(theme.text(sanitizeText(entry.spec)))} ${theme.warn(`(${sanitizeText(entry.scripts)})`)}`
        );
      }
      confirmLines.push(`  $ ${theme.subtle(`npm install-scripts approve --allow-scripts-pin=true ${targets.join(' ')}`)}`);
      if (grp.includeRebuild) confirmLines.push(`  $ ${theme.subtle(`npm rebuild ${targets.join(' ')}`)}`);
      confirmLines.push('');
    }
    state.confirm = {
      title: rebuild ? 'Approve and rebuild blocked npm scripts' : 'Approve npm Install Scripts Policy',
      destructive: true,
      selected: 1,
      scrollOffset: 0,
      lines: confirmLines,
      onConfirm: async () => {
        if (state.modal !== m) return;
        if (m.baseOk === undefined) {
          m.baseOk = Boolean(m.ok || m.blockedUpdate);
        }
        if (m.baseExitCode === undefined) {
          m.baseExitCode = m.exitCode;
        }
        const baseExitCode = m.baseExitCode;
        const resolvedEntries = new Set();
        const ctrl = new AbortController();
        m.controller = ctrl;
        m.running = true;
        m.done = false;
        m.cancelled = false;
        m.follow = true;
        m._noticeEmitted = false;
        render();

        const streamLine = (line, isErr, meta = {}) => {
          if (state.modal !== m) return;
          appendLogModalLine(m, line, isErr, meta);
          render();
        };

        let allOk = true;
        let anyCancelled = false;
        let lastCode = 0;
        const remainingGroups = [];

        for (const grp of groups) {
          const grpSpecs = (grp.entries || []).map((e) => e.spec).filter(Boolean);
          if (ctrl.signal.aborted) {
            anyCancelled = true;
            allOk = false;
            remainingGroups.push(grp);
            continue;
          }
          const res = await runReviewedNpmScripts(approveAndRebuildNpmScripts, grp, {
            pkgNames: grp.pkgNames,
            specs: grpSpecs,
            prefixDir: grp.prefixDir,
            onLine: streamLine,
            signal: ctrl.signal,
          });
          if (res?.cancelled || ctrl.signal.aborted) {
            anyCancelled = true;
            allOk = false;
            lastCode = typeof res?.code === 'number' ? res.code : 1;
            remainingGroups.push(grp);
          } else if (!res?.ok) {
            allOk = false;
            lastCode = typeof res?.code === 'number' ? res.code : 1;
            remainingGroups.push(grp);
          } else {
            if (res.afterVersion && !m.batch) m.afterVersion = res.afterVersion;
            if (grp.includeRebuild && res.afterVersion && m.batch?.failed > 0) {
              m.batch.succeeded++;
              m.batch.failed--;
              m.batch.currentLabel = m.batch.failed ? `${m.batch.failed} failed` : 'Done';
              m.baseOk = m.batch.failed === 0;
            }
            for (const entry of grp.entries || []) {
              resolvedEntries.add(entry);
            }
          }
        }

        if (state.modal !== m) return;
        const elapsedMs = Math.max(0, Date.now() - (m.startedAt || Date.now()));
        m.running = false;
        m.done = true;
        m.cancelled = anyCancelled;
        // Preserve original install/batch failure state while letting a successful retry restore baseOk
        const baseOk = m.baseOk;
        m.ok = baseOk !== false && allOk && !anyCancelled;
        m.exitCode = baseOk === false ? baseExitCode : allOk && !anyCancelled ? (baseExitCode ?? 0) : lastCode;
        m.elapsedMs = elapsedMs;
        m.finalElapsed = (elapsedMs / 1000).toFixed(1);
        // Only remove entries belonging to resolved groups (preserving failed prefixes & global warnings)
        const remainingGroupEntries = remainingGroups.flatMap((g) => g.entries || []);
        const globalOrUngrouped = (m.blockedInstallScripts || []).filter(
          (entry) => !resolvedEntries.has(entry) && !remainingGroupEntries.includes(entry)
        );
        m.blockedInstallScripts = [...remainingGroupEntries, ...globalOrUngrouped];
        m.allowScriptsGroups = remainingGroups;
        if (m.blockedInstallScripts.length === 0) {
          m.allowScriptsRemediation = null;
        }
        finalizeLogModalLines(m);
        render();
      },
    };
    render();
    return true;
  }
  if (!m.running && str === 'a') {
    const bundle = buildModalBundle(m);
    openTroubleshootAgentPicker(bundle, {
      title: m.title, ok: m.ok, cancelled: m.cancelled,
      exitCode: Number.isInteger(m.exitCode) ? m.exitCode : null,
      signal: m.signal || null, lines: m.lines || [],
      troubleshootContext: buildModalTroubleshootContext?.(m) || null,
    });
    return true;
  }
  if (!m.running && str === 'B') {
    openRunModalBugReport(m, openBugReportModal);
    return true;
  }
  if (m.running && (str === 'x' || (m.escCancels && key?.name === 'escape'))) {
    m.controller?.abort();
    render();
    return true;
  }
  if (!m.running && m.done && m.ok && m.allowRestart && str === 'R') {
    if (ctx.services.authorizeMutation?.('restart hm') === false) return true;
    exitAltScreen();
    const relaunch = spawnSync(process.execPath, [process.argv[1], ...process.argv.slice(2)], {
      stdio: 'inherit',
      shell: false,
      // This process already printed any Node.js deprecation notice (#502).
      env: { ...process.env, HM_NO_DEPRECATION: '1' },
    });
    if (relaunch.error) {
      console.error(`[hm] Failed to restart: ${relaunch.error.message}`);
      triggerExit(1);
      return true;
    }
    triggerExit(relaunch.status ?? 0);
    return true;
  }
  if (isUpKey(key) || str === 'k') {
    scrollLogModal(m, -1, logTotalH);
    render();
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    scrollLogModal(m, 1, logTotalH);
    render();
    return true;
  }
  if (key?.name === 'pageup') {
    scrollLogModal(m, -Math.max(4, Math.floor(viewportH / 2)), logTotalH);
    render();
    return true;
  }
  if (key?.name === 'pagedown') {
    scrollLogModal(m, Math.max(4, Math.floor(viewportH / 2)), logTotalH);
    render();
    return true;
  }
  if (key?.name === 'home') {
    m.follow = false;
    m.scrollOffset = 0;
    render();
    return true;
  }
  if (str === 'G' || key?.name === 'end') {
    m.follow = true;
    m.scrollOffset = maxOff;
    render();
    return true;
  }
  if (
    !m.running &&
    (isEnterKey(key, str) || key?.name === 'escape' || key?.name === 'space' || (m.done && str === 'q'))
  ) {
    if (m._probeController) {
      try {
        m._probeController.abort();
      } catch {
        // Ignore abort errors during modal dismissal.
      }
    }
    if (m.done && !m._noticeEmitted) {
      const outcomeNotice = formatLogModalOutcomeNotice(m);
      if (outcomeNotice) {
        setNotice(outcomeNotice.level, outcomeNotice.text);
      }
      m._noticeEmitted = true;
    }
    const shouldForceRefresh = !m.cancelled && Boolean(m.done);
    if (!shouldForceRefresh) {
      for (const [name, entry] of state.wslScans.entries()) {
        if (entry) state.wslScans.set(name, { ...entry, cached: true });
      }
    }
    state.modal = null;
    // Targeted post-mutation refresh (#266): a command that names what it touched re-probes only that.
    if (m.refreshTarget && typeof core.refreshAfterMutation === 'function') {
      await core.refreshAfterMutation(m.refreshTarget);
    } else {
      await refreshAll(shouldForceRefresh, { suppressRefreshNotice: Boolean(m.done) });
    }
    if (typeof m.onClose === 'function') {
      m.onClose(m);
    }
  }
  return true;
}

// Centered Detail Popup overlay (Space / I)
/**
 * Detail popup keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleDetailPopupKeypress(ctx, str, key) {
  const { state, runtime, core, actions, actionMenu } = ctx;
  const { copyDetailPopupContent, getActiveItem, render } = core;
  const { askAgentForDoctorItem, scrollDetailPopup, openBugReportModal } = actions;
  const { openActionMenu } = actionMenu;
  const dp = state.detailPopup;
  if (key?.name === 'escape' || key?.name === 'space' || str === ' ' || str === 'I' || str === 'q') {
    state.detailPopup = null;
    render();
    return true;
  }
  if (isEnterKey(key, str)) {
    state.detailPopup = null;
    openActionMenu();
    return true;
  }
  if (str === 'c') {
    copyDetailPopupContent();
    return true;
  }
  if (str === 'a') {
    const tid = getTabId(state.tab, state);
    if (tid === 'doctor') {
      const docItem = getActiveItem('doctor');
      if (docItem) {
        state.detailPopup = null;
        askAgentForDoctorItem?.(docItem);
        return true;
      }
    }
  }
  if (str === 'B') {
    const tid = getTabId(state.tab, state);
    openBugReportModal?.({ contextKind: 'item', item: getActiveItem(tid), tabId: tid });
    return true;
  }
  if (isUpKey(key) || str === 'k') {
    scrollDetailPopup(-1);
    render();
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    scrollDetailPopup(1);
    render();
    return true;
  }
  if (key?.name === 'pageup') {
    scrollDetailPopup(-6);
    render();
    return true;
  }
  if (key?.name === 'pagedown') {
    scrollDetailPopup(6);
    render();
    return true;
  }
  if (key?.name === 'home') {
    dp.scroll = 0;
    render();
    return true;
  }
  if (key?.name === 'end') {
    dp.scroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.detailPopupMaxScroll) || 0));
    render();
    return true;
  }
  return true;
}
