// Diagnostic scope vocabulary for bug reports (#460). Import-free so TUI renderers can use it.

export const DIAGNOSTIC_SCOPES = ['focused', 'full', 'off'];
export const DIAGNOSTIC_SCOPE_LABELS = {
  focused: 'focused (selected item)',
  full: 'full (all harnesses & doctor)',
  off: 'off',
};

/**
 * Default diagnostic scope for a report context: only general reports and whole-Doctor reports
 * (no finding selected) describe the entire host.
 */
export function getDefaultDiagnosticScope(contextKind, item = null) {
  if (['item', 'log', 'notice', 'preview'].includes(contextKind)) return 'focused';
  return contextKind === 'doctor' && item ? 'focused' : 'full';
}

/** Resolve `diagnosticScope`, falling back to the boolean `includeDiagnostics` form. */
export function resolveDiagnosticScope(opts = {}) {
  if (DIAGNOSTIC_SCOPES.includes(opts.diagnosticScope)) return opts.diagnosticScope;
  return opts.includeDiagnostics ? getDefaultDiagnosticScope(opts.contextKind, opts.item) : 'off';
}

export function nextDiagnosticScope(scope) {
  return DIAGNOSTIC_SCOPES[(DIAGNOSTIC_SCOPES.indexOf(scope) + 1) % DIAGNOSTIC_SCOPES.length];
}
