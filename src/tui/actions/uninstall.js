// TUI action controller: uninstall (#614). One confirmation modal (Cancel selected first) for skills,
// MCP servers, utilities, LSPs, desktop apps and harnesses (#637) from the Installed, Discover and
// Ecosystem tabs; the uninstall itself
// runs through the guarded `uninstallCatalogItem` service, which takes the #259 backup first.

import { c, theme, sanitizeText } from '../../ansi.js';
import { HARNESS_CATALOG } from '../../catalog.js';
import { registryAppDesktopId } from '../../desktop-registry.js';
import { getActiveRegistry } from '../../registry.js';
import { catalogMcpNames, planUninstall, publicUninstallPlan, uninstallRefusal } from '../../uninstall.js';

const PACKAGE_TOGGLE = 'package';

/**
 * Map a TUI row (Discover item, Installed row, Ecosystem row) to what `runUninstall` takes.
 *
 * @param {any} row
 * @param {any[]} catalog Discover catalog items.
 * @returns {{ item: any, skillNames?: string[] } | { error: string }}
 */
export function resolveTuiUninstallTarget(row, catalog = []) {
  if (!row) return { error: 'Nothing selected' };
  if (row.discoverKind) return { item: row };
  const kind = row.itemKind || row.kind;
  const items = Array.isArray(catalog) ? catalog : [];
  if (kind === 'skill') {
    // The directory name (`skill.id`), not the SKILL.md frontmatter name.
    const dir = row.skill?.id || row.skill?.name || row.id || row.name;
    return { item: { id: dir, name: row.skill?.name || row.name || dir, discoverKind: 'skill' }, skillNames: [dir] };
  }
  if (kind === 'mcp' || kind === 'mcp-group') {
    const g = row.mcpGroup;
    const names = [g?.canonicalName, g?.displayName, ...(g?.entries || []).map((e) => e?.name), row.mcp?.name, row.name]
      .filter((n) => typeof n === 'string' && n);
    const lower = new Set(names.map((n) => n.toLowerCase()));
    const cat = items.find((it) => it.discoverKind === 'mcp' && [...catalogMcpNames(it)].some((n) => lower.has(n)));
    // A server that is not in the catalog can still be de-registered by name (no package to remove).
    return { item: cat || { id: names[0] || 'mcp', name: names[0] || 'MCP server', discoverKind: 'mcp', mcpNames: [...new Set(names)] } };
  }
  if (kind === 'utility') {
    const id = String(row.id || '').toLowerCase();
    const cat = items.find((it) => it.discoverKind === 'utility' && (it.id.toLowerCase() === `util-${id}` || it.id.toLowerCase() === id || String(it.checkCmd || '').toLowerCase() === id));
    return cat ? { item: cat } : { error: `${row.name || row.id} is not a catalog utility; remove it with its package manager` };
  }
  if (kind === 'lsp') {
    const cmd = row.lsp?.command;
    const cat = items.find((it) => it.discoverKind === 'lsp' && cmd && (it.checkCmd === cmd || (it.altCmds || []).includes(cmd)));
    return cat ? { item: cat } : { error: `${row.name || cmd || 'This LSP'} is not a catalog LSP; remove it with its package manager` };
  }
  if (kind === 'app') {
    const id = String(row.id || '').toLowerCase();
    // Discover hides installed apps, so the full registry supplies the install actions of an Installed row.
    let reg = null;
    try {
      reg = (getActiveRegistry({ readOnly: true }).apps || []).find((a) => registryAppDesktopId(a) === id) || null;
    } catch {} // The catalog or the installed row supplies the app identity if the registry is unavailable.
    const cat = items.find((it) => it.discoverKind === 'app' && registryAppDesktopId(it) === id) || (reg && { ...reg, discoverKind: 'app' });
    return { item: cat || { id: row.registryId || id, name: row.name || id, desktopId: id, discoverKind: 'app' } };
  }
  if (kind === 'cli' || kind === 'tui') {
    const id = String(row.id || '').toLowerCase();
    const entry = HARNESS_CATALOG.find((h) => h.id === id);
    return { item: { ...(entry || row), id, name: row.name || entry?.name || id, _kind: 'cli' } };
  }
  return { error: `${row.name || row.id || 'This item'} cannot be uninstalled by hm` };
}

const UNINSTALL_KINDS = new Set(['skill', 'mcp', 'mcp-group', 'utility', 'lsp', 'app', 'cli', 'tui']);

/**
 * True when a row gets the Uninstall (`X`) entry in its Enter action menu (#690): an installed or
 * partly installed Discover skill, MCP, utility, LSP, app or harness, or an Installed or Ecosystem row of those kinds.
 *
 * @param {any} row
 * @returns {boolean}
 */
export function canOfferUninstall(row) {
  if (!row) return false;
  if (row.discoverKind) return Boolean(row.alreadyInstalled || row.partialMatch) && UNINSTALL_KINDS.has(row.discoverKind);
  return UNINSTALL_KINDS.has(row.itemKind || row.kind);
}

/** Confirmation lines for a plan; every path is already `~/`-relative. */
export function describeUninstallPlan(p) {
  const lines = [`Item:    ${c.bold(theme.text(sanitizeText(p.name || p.id)))} (${sanitizeText(p.kind || 'item')})`];
  for (const t of (p.mcp?.harnesses || []).filter((h) => h.status !== 'absent')) {
    lines.push(`Config:  ${theme.warn(sanitizeText(t.label))} ${theme.subtle(sanitizeText(`${t.path}: ${t.reason}`))}`);
  }
  for (const s of (p.skills?.skills || []).slice(0, 6)) {
    const links = s.links.length ? ` + ${s.links.length} link(s)` : '';
    lines.push(`Skill:   ${theme.warn(sanitizeText(s.name))} ${theme.subtle(sanitizeText(`${s.canonical || 'lock entry'}${links}`))}`);
  }
  if ((p.skills?.skills || []).length > 6) lines.push(theme.subtle(`… and ${p.skills.skills.length - 6} more skill(s)`));
  if (p.app?.installed) lines.push(`App:     ${theme.subtle(sanitizeText([p.app.installPath, p.app.source].filter(Boolean).join(', ')))}`);
  if (p.backup?.harnesses?.length) lines.push(`Backup:  ${theme.subtle(sanitizeText(`${p.backup.harnesses.join(', ')} config`))}`);
  if (p.package && p.package.status !== 'not-found') {
    lines.push(`Package: ${theme.accent2(sanitizeText(p.package.command || p.package.reason || p.package.status))}`);
  }
  const willBackup = Boolean(
    p.skills ||
    p.mcp?.harnesses?.some((h) => h.status === 'remove') ||
    (p.backup && p.package?.status === 'uninstall')
  );
  if (willBackup) lines.push('', theme.subtle('A backup is taken first (restore from the Backups view).'));
  return lines;
}

/**
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx
 */
export function createUninstallActions(ctx) {
  const { state, runtime, services, core } = ctx;
  const { setNotice, render, runInModal } = core;
  let planningUninstall = false;

  async function confirmUninstallItem(row) {
    if (planningUninstall || state.confirm) return;
    const target = resolveTuiUninstallTarget(row, state.discoverCatalog || []);
    if ('error' in target) {
      setNotice('warn', target.error);
      render();
      return;
    }
    const refusal = target.skillNames ? null : uninstallRefusal(target.item);
    if (refusal) {
      setNotice('warn', refusal);
      render();
      return;
    }
    const homeOpt = services.homeDir ? { homeDir: services.homeDir } : {};
    const skillOpt = target.skillNames ? { skillNames: target.skillNames } : {};
    planningUninstall = true;
    let plan;
    try {
      plan = await planUninstall(target.item, { ...homeOpt, ...skillOpt, ...services.uninstallPlanOpts });
    } catch (err) {
      setNotice('error', `Could not plan the uninstall: ${err?.message || err}`);
      render();
      return;
    } finally {
      planningUninstall = false;
    }
    if (runtime?.exited || state.confirm) return;
    const name = plan.name || target.item.id;
    if (!plan.hasWork) {
      setNotice('warn', plan.package?.status === 'manual' ? plan.package.reason : `${name} is not installed`);
      render();
      return;
    }
    const registered = plan.mcp ? plan.mcp.targets.filter((t) => t.status === 'remove') : [];
    const hasPackage = plan.package?.status === 'uninstall';
    const toggles =
      plan.mcp && registered.length + (hasPackage ? 1 : 0) > 1
        ? [
            ...registered.map((t) => ({ id: t.id, label: t.label, note: t.path, checked: true })),
            ...(hasPackage ? [{ id: PACKAGE_TOGGLE, label: 'Uninstall the package', note: plan.package.action.label, checked: true }] : []),
          ]
        : null;
    const confirmSpec = {
      title: `Uninstall ${name}`,
      destructive: true,
      selected: 1, // Safe default: Cancel
      deferClose: true,
      lines: [
        ...describeUninstallPlan(publicUninstallPlan(plan)),
        ...(toggles && hasPackage ? [theme.subtle('The package is removed only with every harness checked.')] : []),
      ],
      ...(toggles ? { toggles, togglesTitle: 'Remove from (1-9 toggle, a = all):' } : {}),
      onConfirm: async ({ toggles: picked = null } = {}) => {
        const chosen = Array.isArray(picked) ? picked : null;
        const harnessIds = chosen ? chosen.filter((t) => t.checked && t.id !== PACKAGE_TOGGLE).map((t) => t.id) : null;
        const keepPackage = chosen ? !chosen.some((t) => t.id === PACKAGE_TOGGLE && t.checked) : false;
        if (chosen && harnessIds.length === 0 && keepPackage) {
          setNotice('info', 'Nothing selected; nothing was removed');
          render();
          return;
        }
        const allHarnesses = !harnessIds || harnessIds.length === registered.length;
        if (hasPackage && !keepPackage && !allHarnesses) {
          // Unchecked harnesses still start the server from this package.
          setNotice('warn', 'The package is removed only with every harness checked; nothing was removed');
          render();
          return;
        }
        if (state.confirm === confirmSpec) state.confirm = null;
        await runInModal(
          `Uninstalling ${name}`,
          (onLine, signal) =>
            services.uninstallCatalogItem(target.item, onLine, {
              signal,
              ...homeOpt,
              ...skillOpt,
              ...(allHarnesses ? {} : { harnessIds }),
              keepPackage: hasPackage && keepPackage,
              ...services.uninstallPlanOpts,
            }),
          { actionLabel: `Uninstalling ${name}`, commandLabel: hasPackage && !keepPackage ? plan.package.action.label : null }
        );
      },
    };
    state.confirm = confirmSpec;
    render();
  }

  return { confirmUninstallItem };
}
