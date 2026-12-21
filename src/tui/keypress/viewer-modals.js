// TUI keypress controller: viewer-modals

import { isEnterKey, isUpKey, isDownKey } from '../input.js';
import { renderUnifiedDiff } from '../../diff.js';
import { redactSecretsText } from '../../redaction.js';
import { redactDoctorText } from '../../doctor-tier3.js';
import { stripAnsi } from '../../ansi.js';
import { canDiffModalOpenDoctor, canTextModalOpenDoctor } from '../lists.js';
import { buildRedactedModalText } from '../render.js';

// Diff Viewer modal overlay (#84)
/**
 * Diff viewer keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleDiffModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const { setNotice, copyTextToClipboard, render } = core;
  const { buildDiffModalForItem, openSkillInDoctor, openBugReportModal } = actions;
  const dm = state.diffModal;
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.diffModalMaxScroll) || 0));
  const hunkLines = Array.isArray(runtime.lastHitMap.diffModalHunkLines) ? runtime.lastHitMap.diffModalHunkLines : [];
  if (key?.name === 'escape' || str === 'q') {
    state.diffModal = null;
    render();
    return true;
  }
  if (str === 'f') {
    dm.changesOnly = !dm.changesOnly;
    dm.scrollOffset = 0;
    render();
    return true;
  }
  if (str === 's') {
    dm.mode = dm.mode === 'unified' ? 'side-by-side' : 'unified';
    dm.scrollOffset = 0;
    render();
    return true;
  }
  if ((str === '[' || str === ']') && Array.isArray(dm.pairs) && dm.pairs.length > 1) {
    const delta = str === ']' ? 1 : -1;
    const nextIdx = (dm.pairIndex + delta + dm.pairs.length) % dm.pairs.length;
    const rebuilt = buildDiffModalForItem(dm.item, nextIdx, dm.mode, dm.changesOnly);
    if (rebuilt) state.diffModal = rebuilt;
    render();
    return true;
  }
  const reachableHunks = [
    ...new Set(hunkLines.map((idx) => Math.max(0, Math.min(maxScroll, idx)))),
  ].sort((a, b) => a - b);
  if (str === 'n' && reachableHunks.length > 0) {
    const cur = dm.scrollOffset || 0;
    const nextHunk = reachableHunks.find((idx) => idx > cur);
    dm.scrollOffset = nextHunk !== undefined ? nextHunk : reachableHunks[0];
    render();
    return true;
  }
  if (str === 'N' && reachableHunks.length > 0) {
    const cur = dm.scrollOffset || 0;
    let prevHunk = reachableHunks[reachableHunks.length - 1];
    for (let i = reachableHunks.length - 1; i >= 0; i--) {
      if (reachableHunks[i] < cur) {
        prevHunk = reachableHunks[i];
        break;
      }
    }
    dm.scrollOffset = prevHunk;
    render();
    return true;
  }
  if (str === 'd' && canDiffModalOpenDoctor(state, dm)) {
    openSkillInDoctor(dm.item);
    return true;
  }
  if (str === 'B') {
    const diffLines = dm.diffResult?.ok
      ? renderUnifiedDiff(dm.diffResult, {
          leftLabel: dm.leftLabel,
          rightLabel: dm.rightLabel,
          changesOnly: dm.changesOnly,
        })
          .map((l) => stripAnsi(l))
          .slice(0, 60)
      : [];
    state.diffModal = null;
    openBugReportModal?.({
      contextKind: 'preview',
      preview: {
        kind: 'diff',
        title: dm.title || 'Diff preview',
        lines: diffLines,
      },
      includeDiagnostics: false,
    });
    return true;
  }
  if (str === 'c') {
    if (!dm.diffResult?.ok) {
      setNotice('warn', 'Cannot copy diff: one or both files could not be read');
      render();
      return true;
    }
    const unified = renderUnifiedDiff(dm.diffResult, {
      leftLabel: dm.leftLabel,
      rightLabel: dm.rightLabel,
      changesOnly: dm.changesOnly,
    })
      .map((l) => stripAnsi(l))
      .join('\n');
    const safePayload = dm.item?.doctorRedact
      ? redactDoctorText(redactSecretsText(unified), { tokenReplacement: '<REDACTED>' })
      : redactSecretsText(unified);
    copyTextToClipboard(safePayload, {
      onResult: (ok) => {
        setNotice(ok ? 'ok' : 'warn', ok ? 'Copied redacted unified diff to clipboard' : 'Clipboard unavailable');
      },
    });
    return true;
  }
  if (isUpKey(key) || str === 'k') {
    dm.scrollOffset = Math.max(0, Math.min(maxScroll, dm.scrollOffset || 0) - 1);
    render();
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    dm.scrollOffset = Math.min(maxScroll, (dm.scrollOffset || 0) + 1);
    render();
    return true;
  }
  if (key?.name === 'pageup') {
    dm.scrollOffset = Math.max(0, Math.min(maxScroll, dm.scrollOffset || 0) - 10);
    render();
    return true;
  }
  if (key?.name === 'pagedown') {
    dm.scrollOffset = Math.min(maxScroll, (dm.scrollOffset || 0) + 10);
    render();
    return true;
  }
  if (key?.name === 'home') {
    dm.scrollOffset = 0;
    render();
    return true;
  }
  if (key?.name === 'end') {
    dm.scrollOffset = maxScroll;
    render();
    return true;
  }
  return true;
}

// Text preview modal (release notes / changelog / redacted preview / error details)
/**
 * Scrollable text modal keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleTextModalKeypress(ctx, str, key) {
  const { state, runtime, services, core, actions } = ctx;
  const { openExternalTarget } = services;
  const { setNotice, copyTextToClipboard, render } = core;
  const { buildTextModalBundle, buildTextModalTroubleshootContext, openTroubleshootAgentPicker, openSkillInDoctor, openBugReportModal } = actions;
  const tm = state.textModal;
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.textModalMaxScroll) || 0));
  if (key?.name === 'escape' || str === 'q' || isEnterKey(key, str)) {
    const restorePs = Boolean(tm?.restorePsModal);
    state.textModal = null;
    if (restorePs) {
      state.psModal = true;
    }
    render();
    return true;
  }
  if (str === 'c') {
    if (typeof tm.onCopyCommand === 'function') {
      tm.onCopyCommand();
      return true;
    }
    const text = buildRedactedModalText(tm);
    if (!text) {
      setNotice('info', 'Nothing to copy');
      render();
      return true;
    }
    copyTextToClipboard(text, {
      onResult: (ok) => {
        setNotice(ok ? 'ok' : 'warn', ok ? 'Copied modal output to clipboard (redacted)' : 'Clipboard unavailable');
      },
    });
    return true;
  }
  if (str === 'a') {
    const bundle = buildTextModalBundle(tm);
    openTroubleshootAgentPicker(bundle, {
      title: tm.title,
      ok: typeof tm.title === 'string' && tm.title.startsWith('Error') ? false : undefined,
      lines: tm.lines || [],
      troubleshootContext: buildTextModalTroubleshootContext?.(tm) || null,
    });
    return true;
  }
  if (str === 'B') {
    openBugReportModal?.({
      contextKind: 'preview',
      preview: {
        kind: 'text',
        title: tm.title || 'Text preview',
        lines: Array.isArray(tm.lines) ? tm.lines : [],
      },
      includeDiagnostics: false,
    });
    return true;
  }
  if (str === 'd' && canTextModalOpenDoctor(state, tm)) {
    openSkillInDoctor(tm.doctorItem);
    return true;
  }
  if (str === 'o' && tm.url) {
    if (openExternalTarget(tm.url) !== false) {
      state.statusMessage = `Opened ${tm.url}`;
    }
    render();
    return true;
  }
  if (isUpKey(key) || str === 'k') {
    tm.scrollOffset = Math.max(0, Math.min(maxScroll, tm.scrollOffset || 0) - 1);
    render();
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    tm.scrollOffset = Math.min(maxScroll, (tm.scrollOffset || 0) + 1);
    render();
    return true;
  }
  if (key?.name === 'pageup') {
    tm.scrollOffset = Math.max(0, Math.min(maxScroll, tm.scrollOffset || 0) - 8);
    render();
    return true;
  }
  if (key?.name === 'pagedown') {
    tm.scrollOffset = Math.min(maxScroll, (tm.scrollOffset || 0) + 8);
    render();
    return true;
  }
  if (key?.name === 'home') {
    tm.scrollOffset = 0;
    render();
    return true;
  }
  if (key?.name === 'end') {
    tm.scrollOffset = maxScroll;
    render();
    return true;
  }
  return true;
}
