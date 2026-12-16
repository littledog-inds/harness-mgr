// TUI keypress controller: bug-report-modal

import { isEnterKey, isUpKey, isDownKey, isLeftKey, isRightKey } from '../input.js';
import { groupDoctorFixFailuresByRule } from '../../doctor/fix-failure-packets.js';
import { handleErrorInboxKeypress } from './error-inbox.js';
import { sanitizeText, segmentGraphemes } from '../../ansi.js';
import {
  MAX_BUG_DESCRIPTION_CHARS,
  truncateBugDescriptionSafe,
  rebuildBugReportDraftWithDescription,
} from '../bug-report.js';

function handleDoctorFixReportNav(bm, str, key, actions) {
  if (bm.submitting || groupDoctorFixFailuresByRule(bm.doctorFixAllFailures).length <= 1) return false;
  if (str === 'm') { actions.toggleDoctorFixBugReportMode?.(bm); return true; }
  if (str === '[' || isLeftKey(key)) { actions.stepDoctorFixBugReportFailure?.(bm, -1); return true; }
  if (str === ']' || isRightKey(key)) { actions.stepDoctorFixBugReportFailure?.(bm, 1); return true; }
  return false;
}

// Bug Report Preview modal overlay (#206, #314) — stacks cleanly above log modal & detail popup
/**
 * Bug report modal keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleBugReportModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const { setNotice, copyTextToClipboard, render } = core;
  const {
    closeBugReportModal,
    toggleBugReportDiagnostics,
    toggleBugReportGuid,
    toggleBugReportReproBundle,
    updateBugReportDescription,
    submitBugReportBrowser,
    submitBugReportGh,
    installGhFromBugReport,
  } = actions;
  const bm = state.bugReportModal;
  // `Tab` switches between the report preview and the Recorded Errors tab (#675).
  if (bm.view === 'errors') return handleErrorInboxKeypress(ctx, str, key);
  if (!bm.editingDescription && !bm.submitting && (key?.name === 'tab' || str === '\t')) {
    if (bm.errorInbox?.busy) {
      bm.view = 'errors';
      render();
    } else if (typeof actions.openRecordedErrors === 'function') {
      actions.openRecordedErrors(bm);
    }
    return true;
  }
  if (bm.editingDescription) {
    if (key?.name === 'escape') {
      bm.editingDescription = false;
      bm.editBuffer = '';
      render();
      return true;
    }
    // Bare LF (\n) in raw mode comes from unbracketed pasted newlines (interactive Enter sends CR \r).
    // Preserve it in editBuffer instead of committing so split-chunk pastes cannot trigger preview shortcuts.
    if (str === '\n' && !key?.ctrl && !key?.meta) {
      const cur = String(bm.editBuffer || '');
      const remaining = Math.max(0, MAX_BUG_DESCRIPTION_CHARS - cur.length);
      if (remaining > 0) {
        bm.editBuffer = cur + '\n';
        render();
      }
      return true;
    }
    if (key?.name === 'return' || str === '\r') {
      if (typeof updateBugReportDescription === 'function') {
        updateBugReportDescription(bm, bm.editBuffer);
      } else {
        const rebuilt = rebuildBugReportDraftWithDescription(bm, bm.editBuffer);
        Object.assign(bm, rebuilt, {
          editingDescription: false,
          editBuffer: '',
          scrollOffset: 0,
          _lastEditCommitAt: Date.now(),
        });
        render();
      }
      return true;
    }
    if (key?.ctrl && key?.name === 'u') {
      if (bm.editBuffer) {
        bm.editBuffer = '';
        render();
      }
      return true;
    }
    if (key?.ctrl && key?.name === 'w') {
      const next = String(bm.editBuffer || '').replace(/\S+\s*$/, '');
      if (next !== bm.editBuffer) {
        bm.editBuffer = next;
        render();
      }
      return true;
    }
    if (key?.name === 'backspace' || str === '\x7f' || str === '\b') {
      const chars = Array.from(segmentGraphemes(String(bm.editBuffer || '')));
      if (chars.length > 0) {
        chars.pop();
        bm.editBuffer = chars.join('');
        render();
      }
      return true;
    }
    if (str && !key?.ctrl && !key?.meta) {
      const cleaned = sanitizeText(str).replace(/[\r\n\t]+/g, ' ');
      if (cleaned) {
        const cur = String(bm.editBuffer || '');
        const remaining = Math.max(0, MAX_BUG_DESCRIPTION_CHARS - cur.length);
        const addition = truncateBugDescriptionSafe(cleaned, remaining);
        if (addition) {
          bm.editBuffer = cur + addition;
          render();
        }
      }
    }
    return true;
  }

  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.bugReportMaxScroll) || 0));
  if (key?.name === 'escape' || str === 'q') {
    if (typeof closeBugReportModal === 'function') {
      closeBugReportModal();
    } else {
      state.bugReportModal = null;
      render();
    }
    return true;
  }
  if (!bm.submitting && !bm.capturingRepro && str === 'e') {
    bm.editingDescription = true;
    bm.editBuffer = String(bm.description || '');
    render();
    return true;
  }
  if (!bm.submitting && !bm.capturingRepro && str === 'd') {
    toggleBugReportDiagnostics?.(bm);
    return true;
  }
  if (!bm.submitting && !bm.capturingRepro && str === 'u') {
    toggleBugReportGuid?.(bm);
    return true;
  }
  if (!bm.submitting && !bm.capturingRepro && str === 'r') {
    await toggleBugReportReproBundle?.(bm);
    return true;
  }
  if (handleDoctorFixReportNav(bm, str, key, actions)) return true;
  if (str === 'c') {
    const text = String(bm.body || '');
    if (!text) {
      bm.statusKind = 'info';
      bm.statusMessage = 'Nothing to copy';
      setNotice('info', 'Nothing to copy');
      render();
      return true;
    }
    copyTextToClipboard(text, {
      onResult: (ok) => {
        const msg = ok ? 'Copied redacted bug report to clipboard' : 'Clipboard unavailable';
        if (state.bugReportModal === bm) {
          bm.statusKind = ok ? 'ok' : 'warn';
          bm.statusMessage = msg;
        }
        setNotice(ok ? 'ok' : 'warn', msg);
      },
    });
    return true;
  }
  const justCommittedEdit =
    Number.isFinite(bm._lastEditCommitAt) && Date.now() - bm._lastEditCommitAt < 25;
  if (!bm.submitting && !bm.capturingRepro && !justCommittedEdit && (str === 'o' || isEnterKey(key, str))) {
    if (typeof submitBugReportBrowser === 'function') {
      await submitBugReportBrowser(bm);
    }
    return true;
  }
  if (!bm.submitting && !bm.capturingRepro && !justCommittedEdit && str === 'g') {
    if (typeof submitBugReportGh === 'function') {
      await submitBugReportGh(bm);
    }
    return true;
  }
  if (!bm.submitting && !bm.capturingRepro && !justCommittedEdit && str === 'i') {
    if (typeof installGhFromBugReport === 'function') {
      await installGhFromBugReport(bm);
    }
    return true;
  }
  if (isUpKey(key) || str === 'k') {
    bm.scrollOffset = Math.max(0, Math.min(maxScroll, bm.scrollOffset || 0) - 1);
    render();
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    bm.scrollOffset = Math.min(maxScroll, (bm.scrollOffset || 0) + 1);
    render();
    return true;
  }
  if (key?.name === 'pageup') {
    bm.scrollOffset = Math.max(0, Math.min(maxScroll, bm.scrollOffset || 0) - 8);
    render();
    return true;
  }
  if (key?.name === 'pagedown') {
    bm.scrollOffset = Math.min(maxScroll, (bm.scrollOffset || 0) + 8);
    render();
    return true;
  }
  if (key?.name === 'home') {
    bm.scrollOffset = 0;
    render();
    return true;
  }
  if (key?.name === 'end') {
    bm.scrollOffset = maxScroll;
    render();
    return true;
  }
  return true;
}
