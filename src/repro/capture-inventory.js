// @ts-check
// Pure inventory, shadow/probe, and diagnostics redaction/shaping helpers for `hm repro capture` (#1070).

import path from 'node:path';
import { anonymizePackageSource, anonymizeReproPath, anonymizeReproText } from './redact.js';

const MAX_PROBE_TEXT_CHARS = 512;
const MAX_DIAG_ISSUES = 200;

/**
 * Bound and sanitize a probe output string.
 *
 * @param {unknown} raw
 * @param {import('./redact.js').ReproAnonymizerContext} ctx
 * @returns {string}
 */
function boundProbeText(raw, ctx) {
  const clean = anonymizeReproText(raw ?? '', ctx).trim();
  if (clean.length <= MAX_PROBE_TEXT_CHARS) return clean;
  return `${clean.slice(0, MAX_PROBE_TEXT_CHARS)}...`;
}

/**
 * Extract shadowed binary chains and bounded version probe records from scanned harnesses & utilities.
 *
 * @param {any[]} harnesses
 * @param {any[]} utilities
 * @param {import('./redact.js').ReproAnonymizerContext} ctx
 * @param {{ failedOnly?: boolean }} [opts]
 */
export function extractShadowsAndProbes(harnesses, utilities, ctx, opts = {}) {
  const failedOnly = Boolean(opts.failedOnly);
  const shadows = [];
  const probes = [];
  const pmMap = new Map();

  const recordPm = (/** @type {unknown} */ rawMgr) => {
    const anon = anonymizePackageSource(rawMgr, ctx);
    if (!anon || anon === 'unknown' || anon === 'standalone' || anon === 'native' || anon === 'direct') return;
    if (!pmMap.has(anon)) pmMap.set(anon, { id: anon, available: true, count: 0 });
    pmMap.get(anon).count += 1;
  };

  for (const h of Array.isArray(harnesses) ? harnesses : []) {
    if (!h?.installed) continue;
    const hasDup = Array.isArray(h.duplicates) && h.duplicates.length > 0;
    const isFailing = (h.health && h.health !== 'ok') || Boolean(h.archMismatch) || h.inPath === false || hasDup;
    if (failedOnly && !isFailing) continue;

    recordPm(h.packageManager || h.source);
    const cmd = String(h.activeCommand || h.commands?.[0] || h.id || '').trim();
    const activeVer = typeof h.installedVersion === 'string' ? h.installedVersion : '';
    const probeFailed =
      h.health === 'needs-repair' ||
      h.health === 'broken' ||
      h.health === 'warn' ||
      h.health === 'shim-only' ||
      activeVer === 'timeout';
    const activeExit = Number.isInteger(h.probeExitCode) ? h.probeExitCode : probeFailed ? 1 : 0;
    const stdoutText = activeVer && activeVer !== 'timeout' && activeVer !== 'unknown' ? `${cmd} ${activeVer}` : '';
    const stderrText = activeExit !== 0 ? (h.healthNote || (activeVer === 'timeout' ? '--version timed out' : 'probe failed')) : '';

    if (cmd) {
      probes.push({
        kind: 'harness',
        id: String(h.id || cmd),
        command: cmd,
        args: ['--version'],
        slotIndex: 0,
        active: true,
        inPath: h.inPath !== false,
        path: anonymizeReproPath(h.activePath || '', ctx),
        exitCode: activeExit,
        stdout: boundProbeText(stdoutText, ctx),
        stderr: boundProbeText(stderrText, ctx),
        version: activeVer || null,
        arch: h.arch || null,
        source: anonymizePackageSource(h.packageManager || h.source || 'unknown', ctx),
      });
    }

    if (hasDup) {
      const shadowedPaths = [];
      for (let i = 0; i < h.duplicates.length; i++) {
        const dup = h.duplicates[i];
        if (!dup) continue;
        recordPm(dup.packageManager || dup.source);
        const dupPath = anonymizeReproPath(dup.path || '', ctx);
        if (dupPath) shadowedPaths.push(dupPath);
        const dupCmd = String(dup.command || cmd || h.id || '').trim();
        const dupVer = typeof dup.version === 'string' ? dup.version : '';
        if (dupCmd) {
          probes.push({
            kind: 'harness',
            id: String(h.id || dupCmd),
            command: dupCmd,
            args: ['--version'],
            slotIndex: i + 1,
            active: false,
            inPath: !dup.offPath,
            path: dupPath,
            exitCode: 0,
            stdout: boundProbeText(dupVer ? `${dupCmd} ${dupVer}` : '', ctx),
            stderr: '',
            version: dupVer || null,
            arch: dup.arch || null,
            source: anonymizePackageSource(dup.packageManager || dup.source || 'unknown', ctx),
          });
        }
      }
      shadows.push({
        kind: 'harness',
        id: String(h.id || cmd),
        command: cmd || String(h.id || ''),
        activePath: anonymizeReproPath(h.activePath || '', ctx),
        shadowedPaths,
      });
    }
  }

  for (const u of Array.isArray(utilities) ? utilities : []) {
    if (!u?.installed) continue;
    const hasDup = Array.isArray(u.duplicates) && u.duplicates.length > 0;
    const isFailing = u.inPath === false || Boolean(u.archMismatch) || hasDup;
    if (failedOnly && !isFailing) continue;

    recordPm(u.packageManager || u.source);
    const derivedBin = typeof u.activePath === 'string' && u.activePath.trim() ? path.basename(u.activePath.trim()) : '';
    const cmd = String(u.command || derivedBin || u.id || '').trim();
    const ver = typeof u.version === 'string' ? u.version : '';
    if (cmd) {
      probes.push({
        kind: 'utility',
        id: String(u.id || cmd),
        command: cmd,
        args: ['--version'],
        slotIndex: 0,
        active: true,
        inPath: u.inPath !== false,
        path: anonymizeReproPath(u.activePath || '', ctx),
        exitCode: 0,
        stdout: boundProbeText(ver ? `${cmd} ${ver}` : '', ctx),
        stderr: '',
        version: ver || null,
        arch: u.arch || null,
        source: anonymizePackageSource(u.packageManager || u.source || 'unknown', ctx),
      });
    }
    if (hasDup) {
      const shadowedPaths = [];
      for (let i = 0; i < u.duplicates.length; i++) {
        const dup = u.duplicates[i];
        if (!dup) continue;
        recordPm(dup.packageManager || dup.source);
        const dupPath = anonymizeReproPath(dup.path || '', ctx);
        if (dupPath) shadowedPaths.push(dupPath);
        const dupCmd = String(dup.command || cmd || u.id || '').trim();
        const dupVer = typeof dup.version === 'string' ? dup.version : '';
        if (dupCmd) {
          probes.push({
            kind: 'utility',
            id: String(u.id || dupCmd),
            command: dupCmd,
            args: ['--version'],
            slotIndex: i + 1,
            active: false,
            inPath: !dup.offPath,
            path: dupPath,
            exitCode: 0,
            stdout: boundProbeText(dupVer ? `${dupCmd} ${dupVer}` : '', ctx),
            stderr: '',
            version: dupVer || null,
            arch: dup.arch || null,
            source: anonymizePackageSource(dup.packageManager || dup.source || 'unknown', ctx),
          });
        }
      }
      shadows.push({
        kind: 'utility',
        id: String(u.id || cmd),
        command: cmd || String(u.id || ''),
        activePath: anonymizeReproPath(u.activePath || '', ctx),
        shadowedPaths,
      });
    }
  }

  const packageManagers = [...pmMap.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { shadows, probes, packageManagers };
}

/**
 * Sanitize inventory rows for `--simulate-host` (`HM_REPRO_OVERLAY`) cross-OS replay.
 *
 * @param {{ harnesses?: any[], utilities?: any[], desktopApps?: any }} inventory
 * @param {import('./redact.js').ReproAnonymizerContext} ctx
 * @param {{ failedOnly?: boolean }} [opts]
 */
export function buildRedactedOverlayInventory(inventory, ctx, opts = {}) {
  const failedOnly = Boolean(opts.failedOnly);
  const rawHarnesses = Array.isArray(inventory.harnesses) ? inventory.harnesses : [];
  const harnesses = rawHarnesses
    .filter((h) => {
      if (!h?.installed) return false;
      if (!failedOnly) return true;
      return (h.health && h.health !== 'ok') || Boolean(h.archMismatch) || h.inPath === false || (Array.isArray(h.duplicates) && h.duplicates.length > 0);
    })
    .map((h) => ({
      id: h.id,
      name: anonymizeReproText(h.name || h.id, ctx),
      vendor: h.vendor ? anonymizeReproText(h.vendor, ctx) : null,
      category: h.category || null,
      tier: h.tier ?? null,
      installed: true,
      inPath: h.inPath !== false,
      activeCommand: h.activeCommand || h.commands?.[0] || h.id,
      activePath: anonymizeReproPath(h.activePath || '', ctx),
      activeDir: anonymizeReproPath(h.activeDir || '', ctx),
      installedVersion: h.installedVersion || null,
      latestVersion: h.latestVersion || null,
      source: anonymizePackageSource(h.source || h.packageManager || 'unknown', ctx),
      packageManager: h.packageManager ? anonymizePackageSource(h.packageManager, ctx) : null,
      localPackageManager: typeof h.localPackageManager === 'string' && h.localPackageManager ? h.localPackageManager : null,
      localRegistrySpecValid: typeof h.localRegistrySpecValid === 'boolean' ? h.localRegistrySpecValid : null,
      packageName: h.packageName || h.npmPackage || null,
      npmPackage: h.npmPackage || null,
      arch: h.arch || null,
      hostArch: h.hostArch || null,
      archStatus: h.archStatus || null,
      archMismatch: Boolean(h.archMismatch),
      health: h.health || 'ok',
      duplicates: (Array.isArray(h.duplicates) ? h.duplicates : []).map((d) => ({
        command: d.command || h.activeCommand || h.id,
        path: anonymizeReproPath(d.path || '', ctx),
        version: d.version || null,
        source: anonymizePackageSource(d.source || d.packageManager || 'unknown', ctx),
        offPath: Boolean(d.offPath),
        arch: d.arch || null,
      })),
    }));

  const rawUtils = Array.isArray(inventory.utilities) ? inventory.utilities : [];
  const utilities = rawUtils
    .filter((u) => {
      if (!u?.installed) return false;
      if (!failedOnly) return true;
      return u.inPath === false || Boolean(u.archMismatch) || (Array.isArray(u.duplicates) && u.duplicates.length > 0);
    })
    .map((u) => ({
      id: u.id,
      name: anonymizeReproText(u.name || u.id, ctx),
      vendor: u.vendor ? anonymizeReproText(u.vendor, ctx) : null,
      category: u.category || null,
      installed: true,
      inPath: u.inPath !== false,
      version: u.version || null,
      latestVersion: u.latestVersion || null,
      activePath: anonymizeReproPath(u.activePath || '', ctx),
      activeDir: anonymizeReproPath(u.activeDir || '', ctx),
      source: anonymizePackageSource(u.source || u.packageManager || 'unknown', ctx),
      packageManager: u.packageManager ? anonymizePackageSource(u.packageManager, ctx) : null,
      packageName: u.packageName || null,
      npmPkg: u.npmPkg || u.npmPackage || null,
      osPackageName: u.osPackageName || null,
      brewFormula: u.brewFormula || null,
      wingetId: u.wingetId || null,
      pypiPkg: u.pypiPkg || null,
      cargoCrate: u.cargoCrate || null,
      scoopPkg: u.scoopPkg || null,
      arch: u.arch || null,
      archMismatch: Boolean(u.archMismatch),
      bundledByHarnessId: u.bundledByHarnessId || null,
      duplicates: (Array.isArray(u.duplicates) ? u.duplicates : []).map((d) => ({
        command: d.command || u.command || u.id,
        path: anonymizeReproPath(d.path || '', ctx),
        version: d.version || null,
        source: anonymizePackageSource(d.source || d.packageManager || 'unknown', ctx),
        packageName: d.packageName || d.osPackageName || null,
        offPath: Boolean(d.offPath),
        arch: d.arch || null,
      })),
    }));

  const rawDesktop = Array.isArray(inventory.desktopApps)
    ? inventory.desktopApps
    : Array.isArray(inventory.desktopApps?.apps)
      ? inventory.desktopApps.apps
      : [];
  const desktopApps = rawDesktop
    .filter((a) => Boolean(a?.installed) && (!failedOnly || Boolean(a.archMismatch)))
    .map((a) => ({
      id: a.id,
      harnessId: a.harnessId || null,
      name: anonymizeReproText(a.name || a.id, ctx),
      vendor: a.vendor ? anonymizeReproText(a.vendor, ctx) : null,
      installed: true,
      version: a.version || null,
      source: anonymizePackageSource(a.source || 'desktop', ctx),
      installPath: anonymizeReproPath(a.installPath || a.path || '', ctx),
      bundleId: a.bundleId ? anonymizeReproText(a.bundleId, ctx) : null,
      arch: a.arch || null,
      archStatus: a.archStatus || null,
      archMismatch: Boolean(a.archMismatch),
    }));

  return { harnesses, utilities, desktopApps };
}

/**
 * Sanitize optional doctor diagnostics for `env.json` (maps both `runDoctorDiagnostics` `items` and `issues`).
 *
 * @param {any} rawDiag
 * @param {import('./redact.js').ReproAnonymizerContext} ctx
 * @param {{ failedOnly?: boolean }} [opts]
 */
export function sanitizeDiagnostics(rawDiag, ctx, opts = {}) {
  if (!rawDiag || typeof rawDiag !== 'object') {
    return { included: false, failed: false, errorCount: 0, warnCount: 0, issues: [] };
  }
  if (rawDiag.failed) {
    return {
      included: true,
      failed: true,
      error: anonymizeReproText(rawDiag.error || 'Doctor diagnostics failed', ctx),
      errorCount: 0,
      warnCount: 0,
      issues: [],
    };
  }
  const rawIssues = Array.isArray(rawDiag.items)
    ? rawDiag.items
    : Array.isArray(rawDiag.issues)
      ? rawDiag.issues
      : [];
  const filtered = opts.failedOnly
    ? rawIssues.filter((i) => i && (i.severity === 'error' || i.severity === 'warn' || i.severity === 'warning'))
    : rawIssues;
  const errorCount = filtered.filter((i) => i?.severity === 'error').length;
  const warnCount = filtered.filter((i) => i?.severity === 'warn' || i?.severity === 'warning').length;
  const truncatedCount = Math.max(0, filtered.length - MAX_DIAG_ISSUES);
  const issues = filtered.slice(0, MAX_DIAG_ISSUES).map((issue) => ({
    code: String(issue?.code || issue?.id || issue?.kind || 'issue'),
    severity: String(issue?.severity || 'info'),
    target: issue?.target || issue?.harnessId ? anonymizeReproText(issue.target || issue.harnessId, ctx) : null,
    title: issue?.title ? anonymizeReproText(issue.title, ctx) : null,
    message: anonymizeReproText(issue?.message || issue?.detail || issue?.title || issue?.summary || '', ctx),
  }));
  return { included: true, failed: false, errorCount, warnCount, ...(truncatedCount > 0 ? { truncatedCount } : {}), issues };
}

/**
 * Retain only broken MCP servers and broken/dangling/shadowed skills when capturing `--failed-only`.
 *
 * @param {any} ecosystem
 */
export function filterFailedEcosystem(ecosystem) {
  if (!ecosystem || typeof ecosystem !== 'object') return null;
  return {
    mcpServers: (Array.isArray(ecosystem.mcpServers) ? ecosystem.mcpServers : []).filter(
      (m) => Boolean(m && (m.broken || m.commandMissing || m.urlMissing || m.malformedCommand || m.status === 'broken'))
    ),
    skills: (Array.isArray(ecosystem.skills) ? ecosystem.skills : []).filter(
      (s) => Boolean(s && (s.isDanglingSymlink || s.hasConflict || s.shadowed || s.drifted || (Array.isArray(s.copyHashes) && s.copyHashes.some((c) => c?.isDanglingSymlink))))
    ),
  };
}
