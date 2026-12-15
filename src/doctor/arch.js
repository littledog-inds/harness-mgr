// @ts-check
// Doctor submodule: architecture mismatch classification and remediation (#735).

import { HARNESS_CATALOG } from '../catalog.js';

/** @type {Map<string, any>} */
const HARNESS_BY_ID = new Map(HARNESS_CATALOG.map((entry) => [entry.id, entry]));

const X64_ARCH_NAMES = new Set(['x64', 'amd64', 'x86_64']);

/**
 * Return true when an emulated x64 binary on an ARM64 host is known upstream to ship
 * x64-only builds for the target platform (so no native ARM64 build is available yet).
 *
 * @param {any} target Harness or desktop app record.
 * @param {{ platform?: string | null }} [opts]
 * @returns {boolean}
 */
export function isX64OnlyUpstreamArch(target, opts = {}) {
  if (!target || typeof target !== 'object') return false;
  if (target.archStatus === 'incompatible') return false;
  if (target.hostArch !== 'arm64') return false;
  if (target.fixArchAction?.available || target.fixArchAction?.cmd) return false;

  const archLower = String(target.arch || '').trim().toLowerCase();
  if (archLower.startsWith('js/') || archLower.startsWith('py/')) return false;
  if (archLower && !X64_ARCH_NAMES.has(archLower)) return false;

  const effectivePlatform =
    typeof opts?.platform === 'string' && opts.platform ? opts.platform : process.platform;

  if (Object.hasOwn(target, 'arm64NativeStatus')) {
    if (target.arm64NativeStatus !== 'x64-only') return false;
    const platforms = Array.isArray(target.arm64NotePlatforms) ? target.arm64NotePlatforms : null;
    return !platforms || platforms.includes(effectivePlatform);
  }

  if (
    target.fixArchAction?.isCheckOnly === true &&
    target.fixArchAction?.available === false &&
    !target.fixArchAction?.cmd
  ) {
    return true;
  }

  const catalogEntry = typeof target.id === 'string' && target.id ? HARNESS_BY_ID.get(target.id) : null;
  if (catalogEntry?.arm64NativeStatus === 'x64-only') {
    const platforms = Array.isArray(catalogEntry.arm64NotePlatforms)
      ? catalogEntry.arm64NotePlatforms
      : null;
    return !platforms || platforms.includes(effectivePlatform);
  }

  return false;
}

/**
 * Build a Doctor diagnostic item for an installed harness with `archMismatch === true`.
 *
 * @param {any} h
 * @param {{ platform?: string | null }} [opts]
 */
export function buildHarnessArchDoctorItem(h, opts = {}) {
  const isIncompatible = h.archStatus === 'incompatible';
  const isX64Only = !isIncompatible && isX64OnlyUpstreamArch(h, opts);
  const severity = isIncompatible ? 'error' : isX64Only ? 'info' : 'warn';
  const subtitle = isIncompatible
    ? 'incompatible'
    : h.fixArchAction?.available
      ? 'fixable'
      : isX64Only
        ? 'x64-only'
        : 'emulated';
  const detail =
    h.archNote ||
    (isIncompatible
      ? `Incompatible ${h.arch} binary cannot run on ${h.hostArch} host`
      : isX64Only
        ? h.arm64Note || `Running ${h.arch || 'x64'} binary on ${h.hostArch} host (no native ARM64 build upstream yet)`
        : `Running ${h.arch} binary on ${h.hostArch} host`);
  return {
    key: `arch:${h.id}`,
    kind: 'arch',
    severity,
    title: `${h.name || h.id} · ${h.arch} on ${h.hostArch}`,
    subtitle,
    detail,
    harness: h,
    path: h.activePath || null,
    sizeBytes: 0,
    actions: h.fixArchAction?.cmd ? ['fix-arch'] : [],
  };
}

/**
 * Build a Doctor diagnostic item for an installed desktop app with `archMismatch === true`.
 *
 * @param {any} app
 * @param {{ platform?: string | null }} [opts]
 */
export function buildDesktopArchDoctorItem(app, opts = {}) {
  const isIncompatible = app.archStatus === 'incompatible';
  const isX64Only = !isIncompatible && isX64OnlyUpstreamArch(app, opts);
  const severity = isIncompatible ? 'error' : isX64Only ? 'info' : 'warn';
  const subtitle = isIncompatible ? 'incompatible' : isX64Only ? 'x64-only' : 'emulated';
  const detail = isIncompatible
    ? `Desktop app binary (${app.arch}) is incompatible with ${app.hostArch} host`
    : app.archNote ||
      app.arm64Note ||
      (isX64Only
        ? `Desktop app ships x64-only binaries on ${app.hostArch} host (no native ARM64 build upstream yet)`
        : `Desktop app is ${app.arch} on ${app.hostArch} host`);
  return {
    key: `arch-app:${app.id}`,
    kind: 'arch',
    severity,
    title: `${app.name} · ${app.arch} on ${app.hostArch}`,
    subtitle,
    detail,
    harness: null,
    desktopApp: app,
    path: app.installPath || null,
    sizeBytes: 0,
    actions: [],
  };
}

/**
 * Build Doctor diagnostic items for installed companion server binaries (e.g. Rex `rex.exe`)
 * with `archMismatch === true` even when the desktop GUI client itself is native (#1018).
 * Skips headless apps because `buildDesktopArchDoctorItem` already reports the companion as the app.
 *
 * @param {any} app
 * @param {{ platform?: string | null }} [opts]
 */
export function collectDesktopCompanionArchDoctorItems(app, opts = {}) {
  if (!app || app.headless || !Array.isArray(app.companions)) return [];
  const items = [];
  for (const comp of app.companions) {
    if (!comp || !comp.installed || !comp.archMismatch) continue;
    const isIncompatible = comp.archStatus === 'incompatible';
    const isX64Only = !isIncompatible && isX64OnlyUpstreamArch(comp, opts);
    const severity = isIncompatible ? 'error' : isX64Only ? 'info' : 'warn';
    const subtitle = isIncompatible ? 'incompatible' : isX64Only ? 'x64-only' : 'emulated';
    const compName = comp.name || comp.id || 'companion';
    const detail = isIncompatible
      ? `Companion ${compName} (${comp.arch}) is incompatible with ${comp.hostArch} host`
      : comp.archNote ||
        `Companion ${compName} is ${comp.arch} on ${comp.hostArch} host`;
    items.push({
      key: `arch-companion:${app.id}:${comp.id || compName}`,
      kind: 'arch',
      severity,
      title: `${app.name} (${compName}) · ${comp.arch} on ${comp.hostArch}`,
      subtitle,
      detail,
      harness: null,
      desktopApp: app,
      companion: comp,
      path: comp.path || app.installPath || null,
      sizeBytes: 0,
      actions: [],
    });
  }
  return items;
}

/**
 * Resolve display metadata for a Doctor desktop/companion `arch` finding (#1018).
 *
 * @param {any} item
 */
export function resolveDesktopArchItemDisplay(item) {
  const app = item?.desktopApp || {};
  const comp = item?.companion || null;
  const target = comp || app;
  const label = comp
    ? `${app.name || app.id} (${comp.name || comp.id})`
    : `${app.name || app.id} (desktop app)`;
  return {
    target,
    label,
    pathLabel: comp ? 'Binary: ' : 'App:    ',
  };
}

/**
 * Return true when a Doctor `arch` finding represents an informational upstream x64-only binary.
 *
 * @param {any} item
 * @param {{ platform?: string | null }} [opts]
 * @returns {boolean}
 */
export function isX64OnlyArchFinding(item, opts = {}) {
  if (!item || typeof item !== 'object') return false;
  if (item.kind !== 'arch' && item.kind !== 'arch-mismatch') return false;
  if (typeof item.severity === 'string' && item.severity) {
    if (item.severity !== 'info') return false;
    if (item.subtitle === 'x64-only') return true;
  }
  const target = item.harness || item.desktopApp || null;
  return Boolean(target && isX64OnlyUpstreamArch(target, opts));
}

/**
 * Build Tier-3 (manual-guided) remediation steps for a Doctor `arch` / `arch-mismatch` finding.
 *
 * @param {any} item
 * @param {string} harnessName
 * @param {string} safePath
 * @param {{ platform?: string | null }} [opts]
 * @returns {string[]}
 */
export function buildArchRemediationSteps(item, harnessName, safePath, opts = {}) {
  if (isX64OnlyArchFinding(item, opts)) {
    return [
      `${harnessName} currently ships x64-only binaries for this ARM64 platform and runs under emulation — no immediate action is required.`,
      'Watch upstream releases for native ARM64 support and reinstall once a native build is published.',
      'Re-run `hm doctor` after upgrading to confirm native ARM64 detection.',
    ];
  }
  const comp =
    item?.companion ||
    (item?.desktopApp?.headless
      ? item?.desktopApp?.companions?.find((c) => c?.installed && (c?.remediation || Array.isArray(c?.remediationSteps)))
      : null) ||
    null;
  const remediationSteps = Array.isArray(comp?.remediationSteps) && comp.remediationSteps.length > 0 ? comp.remediationSteps : null;
  const remediation = comp?.remediation || null;
  const docsUrl = item?.companion?.docsUrl || item?.desktopApp?.docsUrl || null;
  if (remediationSteps) {
    return [
      ...remediationSteps,
      ...(docsUrl ? [`See official installation docs: ${docsUrl}`] : []),
      'Re-run `hm doctor` to confirm the binary matches your host architecture.',
    ];
  }
  if (remediation) {
    return [
      `Install the native ${comp?.hostArch || item?.desktopApp?.hostArch || 'host-architecture'} build: ${remediation}`,
      ...(docsUrl ? [`See official installation docs: ${docsUrl}`] : []),
      'Re-run `hm doctor` to confirm the binary matches your host architecture.',
    ];
  }
  return [
    `Check the installed architecture vs host OS architecture for ${harnessName}${safePath ? ` (${safePath})` : ''}.`,
    'Reinstall the native host-architecture build from the official package manager or installer.',
    ...(docsUrl ? [`See official installation docs: ${docsUrl}`] : []),
    'Re-run `hm doctor` to confirm the binary matches your host architecture.',
  ];
}
