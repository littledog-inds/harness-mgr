import { activeKey } from '../keybindings.js';
// Command Palette entries for the bug report, Recorded Errors (#675, #813), and full diagnostics.

/**
 * @param {Record<string, any>} s TUI state.
 * @param {Record<string, any>} act Palette actions.
 * @returns {Array<{ id: string, category: string, label: string, hint: string, keywords: string[], badge?: string, badgeTone?: string, run: () => any }>}
 */
export function buildBugReportPaletteItems(s, act) {
  return [
    {
      id: 'action:report-bug',
      category: 'Actions',
      label: 'Report a Bug / Open GitHub Issue',
      hint: 'bug',
      keywords: ['bug', 'report', 'github', 'issue', 'feedback', 'crash', 'error', 'problem', 'gh'],
      ...(s.config?.bugReportEnabled === false ? { badge: 'disabled', badgeTone: 'muted' } : {}),
      run: () => act.openBugReport?.(),
    },
    {
      id: 'action:recorded-errors',
      category: 'Actions',
      label: 'Recorded Errors',
      hint: activeKey(s, 'global', '!') + ' then Tab',
      keywords: ['errors', 'recorded', 'journal', 'inbox', 'upload', 'failures', 'crash', 'bug', 'issue', 'github'],
      ...(Number(s.errorInboxUnfiled) > 0 ? { badge: `${Math.floor(Number(s.errorInboxUnfiled))} new`, badgeTone: 'warn' } : {}),
      run: () => act.openBugReport?.({ view: 'errors' }),
    },
    {
      id: 'action:send-diagnostics',
      category: 'Actions',
      label: 'Send Full Diagnostics / Create GitHub Issue',
      hint: activeKey(s, 'global', '!') + ' / ' + activeKey(s, 'global', 'Ctrl+B'),
      keywords: ['diagnostics', 'bundle', 'send', 'bug', 'report', 'github', 'issue', 'doctor', 'guid', 'system'],
      ...(s.config?.bugReportEnabled === false ? { badge: 'disabled', badgeTone: 'muted' } : {}),
      run: () => act.sendFullDiagnostics?.(),
    },
    {
      id: 'action:capture-repro-bundle',
      category: 'Actions',
      label: 'Capture Redacted Repro Bundle',
      hint: 'repro',
      keywords: ['repro', 'bundle', 'sbom', 'capture', 'redacted', 'sandbox', 'bug', 'report', 'export'],
      run: () => act.captureReproBundle?.(),
    },
  ];
}
