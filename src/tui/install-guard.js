// A background catalog refresh can withdraw an installer while its confirmation is open.
export function cancelChangedInstall(state, items, render) {
  for (const item of items) {
    if (!['cli', 'tui', 'harness'].includes(item.discoverKind || item.itemKind || 'harness')) continue;
    const current = state.discoverCatalog?.find(row => row.id === item.id && row.discoverKind === item.discoverKind);
    if (!item.knowledgeOverride && !current?.knowledgeOverride) continue;
    if (current && JSON.stringify(current.defaultInstall) === JSON.stringify(item.defaultInstall) &&
        current.wslInstall === item.wslInstall) continue;
    state.confirm = null;
    state.statusMessage = 'The installer changed. Select the item again to review the new command.';
    render();
    return true;
  }
  return false;
}

export function approvedInstall(state, item, render, install) {
  const cancelIfChanged = () => cancelChangedInstall(state, [item], render);
  return (target, onLine, opts) => {
    if (cancelIfChanged()) return { ok: false, cancelled: true };
    return install(target, onLine, { ...opts, cancelIfChanged });
  };
}
