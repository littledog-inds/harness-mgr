// Shared pure Doctor TUI filter, sort, severity, summary, and fix-tier helpers.
// Zero filesystem or network I/O.

import { theme } from '../ansi.js';
import { formatBytes } from '../updater.js';
import { memoDerived } from './derived.js';
import { getDoctorKindCategory, getDoctorKindRank } from '../doctor-kinds.js';
import { attachDoctorGuidance } from '../doctor-guidance.js';
import { buildHarnessArchDoctorItem } from '../doctor/arch.js';
import { collectArtifactDoctorItems } from '../doctor/artifacts.js';
import { FIX_TIERS, getFixTierBadge, getFixTierForKind, getItemFixTier } from '../doctor-fixers.js';

export const DOCTOR_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'errors', label: 'Errors' },
  { id: 'config', label: 'Config' },
  { id: 'ecosystem', label: 'Ecosystem' },
  { id: 'installs', label: 'Installs' },
  { id: 'path-cache', label: 'Path/Cache' },
];

export const DOCTOR_SORTS = [
  { id: 'severity', label: 'Severity' },
  { id: 'size', label: 'Size ↓' },
  { id: 'kind', label: 'Type' },
  { id: 'name', label: 'Name' },
];

const SEVERITY_ORDER = {
  error: 0,
  ERROR: 0,
  warn: 1,
  WARN: 1,
  info: 2,
  INFO: 2,
  CLEAN: 2,
};

export function normalizeSeverity(sev) {
  const s = String(sev || 'info').toLowerCase();
  if (s === 'error') return 'error';
  if (s === 'warn' || s === 'warning') return 'warn';
  return 'info';
}

export function getFallbackDoctorItems(state) {
  const items = [];
  for (const h of state?.harnesses || []) {
    if (!h) continue;
    if (h.health === 'needs-repair') {
      items.push({
        key: `repair:${h.id}`,
        kind: 'repair',
        fixTier: getFixTierForKind('repair'),
        severity: 'error',
        title: `${h.name || h.id} needs repair`,
        subtitle: h.repairAction?.label || 'manual',
        detail: h.healthNote || 'Run repair command',
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
      });
    }
    if (h.installed && !h.inPath && h.addToPathAction) {
      items.push({
        key: `path:${h.id}`,
        kind: 'path',
        fixTier: getFixTierForKind('path'),
        severity: 'warn',
        title: `${h.name || h.id} missing from PATH`,
        subtitle: 'off PATH',
        detail: h.activeDir || h.activePath || '',
        harness: h,
        path: h.activePath || h.activeDir || null,
        addPathDir: h.activeDir || h.addToPathAction.dir || null,
        sizeBytes: 0,
      });
    }
    if (h.installed && Array.isArray(h.duplicates)) {
      for (const d of h.duplicates) {
        items.push({
          key: `dup:${h.id}:${d.path}`,
          kind: 'duplicate',
          fixTier: getFixTierForKind('duplicate'),
          severity: 'warn',
          title: `${h.name || h.id} · ${d.source}`,
          subtitle: d.sizeBytes ? formatBytes(d.sizeBytes) : d.reason || 'duplicate',
          detail: `${d.reason || 'duplicate'} — ${d.path}${d.version ? ` (v${d.version})` : ''}`,
          harness: h,
          duplicate: d,
          path: d.path || null,
          sizeBytes: Number(d.sizeBytes || 0),
        });
      }
    }
    if (h.installed && h.archMismatch) {
      const archItem = buildHarnessArchDoctorItem(h, { platform: state?.platform });
      items.push({ ...archItem, fixTier: getItemFixTier(archItem) });
    }
    if (h.shimOnly) {
      items.push({
        key: `shim:${h.id}`,
        kind: 'shim',
        fixTier: getFixTierForKind('shim'),
        severity: 'info',
        title: `${h.name || h.id} (VS Code shim)`,
        subtitle: 'not installed',
        detail: h.activePath || '',
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
      });
    }
  }
  items.push(...collectArtifactDoctorItems(state?.artifacts, { keepLatestOldBackup: state?.config?.keepLatestOldBackup !== false, allowFsStat: false }));
  for (const it of items) attachDoctorGuidance(it);
  return items;
}

export function getRawDoctorItems(state) {
  if (Array.isArray(state?.doctorDiagnostics?.items)) {
    return state.doctorDiagnostics.items;
  }
  return getFallbackDoctorItems(state);
}

/**
 * Filter diagnostic items by one of the DOCTOR_FILTERS category IDs.
 */
export function filterDoctorItemsByCategory(items, filterId = 'all') {
  const list = Array.isArray(items) ? items : [];
  if (!filterId || filterId === 'all') return list;
  if (filterId === 'errors') {
    return list.filter((it) => normalizeSeverity(it.severity) === 'error');
  }
  if (
    filterId === 'config' ||
    filterId === 'ecosystem' ||
    filterId === 'installs' ||
    filterId === 'path-cache'
  ) {
    return list.filter((it) => getDoctorKindCategory(it?.kind) === filterId);
  }
  return list;
}

function itemSizeBytes(it) {
  return Number(it?.sizeBytes ?? it?.duplicate?.sizeBytes ?? it?.artifact?.sizeBytes ?? 0);
}

/**
 * Purely merges, category-filters, text-filters, and sorts `state.doctorDiagnostics?.items`.
 */
export function getDoctorDisplayItems(state) {
  const activeFilter = state?.tabFilter?.doctor || 'all';
  return memoDerived(
    'doctorDisplayItems',
    state,
    [typeof state?.filter === 'string' ? state.filter : '', activeFilter, state?.tabSort?.doctor || ''],
    () => computeDoctorDisplayItems(state, activeFilter)
  );
}

function computeDoctorDisplayItems(state, activeFilter) {
  const raw = getRawDoctorItems(state);
  let items = filterDoctorItemsByCategory(raw, activeFilter);

  const query = typeof state?.filter === 'string' ? state.filter.trim().toLowerCase() : '';
  if (query) {
    items = items.filter((it) => {
      const harnessName =
        typeof it.harness === 'string' ? it.harness : it.harness?.name || it.harness?.id || '';
      const hay = [it.title, it.subtitle, it.detail, it.kind, it.path, harnessName]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(query);
    });
  }

  const sortId = state?.tabSort?.doctor || 'severity';
  const sorted = [...items];
  sorted.sort((a, b) => {
    if (sortId === 'size') {
      const diff = itemSizeBytes(b) - itemSizeBytes(a);
      if (diff !== 0) return diff;
    } else if (sortId === 'kind') {
      const kDiff = getDoctorKindRank(a.kind) - getDoctorKindRank(b.kind);
      if (kDiff !== 0) return kDiff;
    } else if (sortId === 'name') {
      return String(a.title || '').localeCompare(String(b.title || ''));
    }
    const sDiff = (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9);
    if (sDiff !== 0) return sDiff;
    const kDiff = getDoctorKindRank(a.kind) - getDoctorKindRank(b.kind);
    if (kDiff !== 0) return kDiff;
    return String(a.title || '').localeCompare(String(b.title || ''));
  });

  return sorted;
}

export function resolveItemFixTier(item) {
  if (
    item?.fixTier === FIX_TIERS.SAFE_AUTO ||
    item?.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF ||
    item?.fixTier === FIX_TIERS.MANUAL_GUIDED
  ) {
    return item.fixTier;
  }
  return getItemFixTier(item);
}

export function doctorFixTierBadge(item) {
  if (item?.kind === 'path-pending-restart') return theme.info('[info]');
  const tier = resolveItemFixTier(item);
  const badge = getFixTierBadge(tier);
  if (tier === FIX_TIERS.SAFE_AUTO) return theme.ok(badge);
  if (tier === FIX_TIERS.CONFIRM_WITH_DIFF) return theme.accent2(badge);
  return theme.muted(badge);
}

export function computeSummaryFromState(state, rawItems) {
  const diag = state?.doctorDiagnostics;
  if (diag?.summary) return diag.summary;
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const it of rawItems) {
    const s = normalizeSeverity(it.severity);
    if (s === 'error') errors++;
    else if (s === 'warn') warnings++;
    else info++;
  }
  const toolchains = diag?.toolchains || [];
  return {
    total: rawItems.length,
    errors,
    warnings,
    info,
    configsChecked: (diag?.configSyntax || []).filter((cfg) => cfg.valid !== null).length,
    configsInvalid: (diag?.configSyntax || []).filter((cfg) => cfg.valid === false).length,
    configsSkipped: (diag?.configSyntax || []).filter(
      (cfg) => cfg.status === 'skipped' || cfg.status === 'unreadable'
    ).length,
    toolchainsReady: toolchains.filter((t) => t.available).length,
    toolchainsTotal: toolchains.length,
    deadPathDirs: diag?.pathHygiene?.deadDirs?.length || 0,
    duplicatePathDirs: diag?.pathHygiene?.duplicates?.length || 0,
    unprobedPathDirs: diag?.pathHygiene?.unprobedDirs?.length || 0,
    nativeDoctorTargets: diag?.nativeDoctorTargets?.length || 0,
  };
}
