// Doctor findings for broken statuslines (#667): a referenced script or binary that is missing or
// not executable, or a Codex MCP status line provider that is not configured.

/**
 * @param {any[] | null | undefined} statuslines `ecosystem.statuslines` records.
 * @returns {any[]} Doctor items of kind `statusline-broken`.
 */
export function collectStatuslineDoctorItems(statuslines) {
  const items = [];
  for (const sl of Array.isArray(statuslines) ? statuslines : []) {
    if (!sl || typeof sl !== 'object' || !sl.broken || sl.enabled === false) continue;
    const label = sl.harnessLabel || sl.harness || 'unknown';
    const issue = sl.issue || 'Statusline command or script is missing or not executable.';
    items.push({
      key: `statusline-broken:${sl.id || `${sl.harness}:${sl.scope}:${sl.key}`}`,
      kind: 'statusline-broken',
      severity: 'error',
      title: `Statusline ${sl.key || 'statusLine'} (${label}${sl.scope === 'Workspace' ? ', workspace' : ''})`,
      subtitle: /not executable/i.test(issue) ? 'not executable' : /provider|MCP/i.test(issue) ? 'missing provider' : 'missing script',
      detail: `${issue}${sl.command ? ` — ${sl.command}` : ''}`,
      harness: sl.harness || null,
      path: sl.path || null,
      sizeBytes: 0,
      statusline: sl,
      actions: sl.path ? ['open-config', 'preview'] : [],
    });
  }
  return items;
}
