// Doctor CLI JSON serializer and text guidance formatter (#922).

import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { getItemFixTier, getFixTierBadge } from '../doctor-fixers.js';
import { resolveDoctorItemGuidance } from '../doctor-guidance.js';
import { cloneGuidance, formatGuidanceCliLine } from '../guidance.js';

/**
 * Project an npm allowScripts finding for `hm doctor --json`: package, version, and lifecycle event
 * names only. `scripts[].command` and `scriptsSummary` hold literal dependency commands and are omitted.
 * @param {any} finding
 */
export function projectNpmAllowScriptsForJson(finding) {
  const { scripts, scriptsSummary: _omitted, ...rest } = finding || {};
  return {
    ...rest,
    scripts: (Array.isArray(scripts) ? scripts : []).map((s) => ({ event: s?.event ?? null })),
  };
}

function projectLiveProbesForJson(liveProbes) {
  if (!liveProbes?.enabled) return undefined;
  return {
    enabled: true,
    allowWorkspaceMcp: Boolean(liveProbes.allowWorkspaceMcp),
    mcpServers: (liveProbes.mcpServers || []).map((s) => ({
      name: s.name ?? null,
      source: s.source ?? null,
      harnessId: s.harnessId ?? null,
      transport: s.transport ?? null,
      scope: s.scope ?? 'global',
      workspaceScoped: Boolean(s.workspaceScoped),
      configPath: s.configPath ?? null,
      ...(s.url ? { url: s.url } : {}),
      status: s.status ?? null,
      severity: s.severity ?? null,
      toolCount: s.toolCount ?? null,
      contextTokens: s.contextTokens ?? null,
      contextCostLevel: s.contextCostLevel ?? 'none',
      latencyMs: Number(s.latencyMs || 0),
      ...(s.httpStatus ? { httpStatus: s.httpStatus } : {}),
      ...(s.serverInfo ? { serverInfo: s.serverInfo } : {}),
      ...(s.protocolVersion ? { protocolVersion: s.protocolVersion } : {}),
      ...(s.error ? { error: s.error } : {}),
      ...(s.note ? { note: s.note } : {}),
      ...(s.skippedReason ? { skippedReason: s.skippedReason } : {}),
    })),
    auth: (liveProbes.auth || []).map((a) => ({
      harnessId: a.harnessId ?? null,
      name: a.name ?? null,
      installed: Boolean(a.installed),
      authPath: a.authPath ?? null,
      tokenStatus: a.tokenStatus ?? 'missing',
      expiresAt: a.expiresAt ?? null,
      expiryAge: a.expiryAge ?? null,
      hasOAuth: Boolean(a.hasOAuth),
      conflicts: Array.isArray(a.conflicts)
        ? a.conflicts.map((cf) => ({ envVar: cf.envVar ?? null, message: cf.message ?? null }))
        : [],
      cliStatus: a.cliStatus ?? 'not-run',
      cliDetail: a.cliDetail ?? null,
      severity: a.severity ?? 'info',
    })),
    summary: liveProbes.summary || null,
  };
}

/**
 * Build the deterministic `hm doctor --json` payload (strictly projected fields, including `guidance`).
 * @param {any} diagnostics
 */
export function buildDoctorJsonPayload(diagnostics) {
  const items = (diagnostics.items || []).map((item) => {
    const harnessObj = item.harness && typeof item.harness === 'object' ? item.harness : null;
    const harnessStr = typeof item.harness === 'string' ? item.harness : null;
    const guidance = cloneGuidance(resolveDoctorItemGuidance(item));
    return {
      key: item.key ?? null,
      kind: item.kind ?? null,
      fixTier: item.fixTier || getItemFixTier(item),
      fixTierBadge: item.kind === 'path-pending-restart' ? '[info]' : getFixTierBadge(item.fixTier || getItemFixTier(item)),
      severity: item.severity ?? null,
      title: item.title ?? null,
      subtitle: item.subtitle ?? null,
      detail: item.detail ?? null,
      ...(item.remediation ? { remediation: item.remediation, docsUrl: item.docsUrl ?? null } : {}),
      guidance,
      harnessId: harnessObj?.id || item.harnessId || harnessStr || null,
      harnessName: harnessObj?.name || null,
      path: item.path || null,
      sizeBytes: item.sizeBytes ?? null,
      ...(item.largeSkill ? { footprint: item.skill.footprint, alternatives: item.skill.alternatives } : {}),
      ...(Array.isArray(item.cleanupCommands)
        ? {
            cleanupCommands: item.cleanupCommands.map((cmd) => ({
              role: cmd.role ?? null,
              installType: cmd.installType ?? null,
              path: cmd.path ?? null,
              command: cmd.command ?? null,
              note: cmd.note ?? null,
            })),
          }
        : {}),
      ...(item.cloudProvider ? { cloudProvider: item.cloudProvider } : {}),
      // JSON output is captured into diagnostics: it names lifecycle events only. Command bodies can
      // carry secrets, so they stay in the local approval preview.
      ...(item.npmAllowScripts ? { npmAllowScripts: projectNpmAllowScriptsForJson(item.npmAllowScripts) } : {}),
      ...(item.nodeRuntime
        ? {
            nodeUpgrade: {
              managerId: item.nodeRuntime.manager?.id ?? null,
              auto: Boolean(item.nodeRuntime.upgrade?.auto),
              commands: [...(item.nodeRuntime.upgrade?.commands || [])],
              reinstallCommand: item.nodeRuntime.reinstall?.command || null,
            },
          }
        : {}),
    };
  });

  const projectHmInstallEntry = (entry) =>
    entry
      ? {
          execPath: entry.execPath ?? null,
          binDir: entry.binDir ?? null,
          entryPath: entry.entryPath ?? null,
          installDir: entry.installDir ?? null,
          installType: entry.installType ?? 'manual',
          shimKind: entry.shimKind ?? null,
          version: entry.version ?? null,
          stale: Boolean(entry.stale),
          commands: Array.isArray(entry.commands) ? [...entry.commands] : [],
          shims: Array.isArray(entry.shims) ? [...entry.shims] : [],
        }
      : null;

  const hmInstall = {
    active: projectHmInstallEntry(diagnostics.hmInstall?.active),
    shadowed: (diagnostics.hmInstall?.shadowed || []).map(projectHmInstallEntry),
    isShadowed: Boolean(diagnostics.hmInstall?.isShadowed),
    cleanupCommands: (diagnostics.hmInstall?.cleanupCommands || []).map((cmd) => ({
      role: cmd.role ?? null,
      installType: cmd.installType ?? null,
      path: cmd.path ?? null,
      command: cmd.command ?? null,
      note: cmd.note ?? null,
    })),
    cloudSync: diagnostics.hmInstall?.cloudSync
      ? {
          provider: diagnostics.hmInstall.cloudSync.provider ?? null,
          matchedSegment: diagnostics.hmInstall.cloudSync.matchedSegment ?? null,
          path: diagnostics.hmInstall.cloudSync.path ?? null,
        }
      : null,
  };

  const authPresence = {
    harnesses: (diagnostics.authPresence?.harnesses || []).map((ah) => ({
      id: ah.id ?? null,
      name: ah.name ?? null,
      present: Boolean(ah.present),
      status: ah.status || (ah.present ? 'present' : 'missing'),
      hasAuthFile: Boolean(ah.hasAuthFile),
      hasEnvKey: Boolean(ah.hasEnvKey),
      expectedEnvVars: Array.isArray(ah.expectedEnvVars) ? [...ah.expectedEnvVars] : [],
      sources: Array.isArray(ah.sources) ? [...ah.sources] : [],
    })),
    envVars: (diagnostics.authPresence?.envVars || []).map((ev) => ({
      name: ev.name ?? null,
      harnessId: ev.harnessId ?? null,
      label: ev.label ?? null,
      present: Boolean(ev.present),
      status: ev.status || (ev.present ? 'present' : 'missing'),
    })),
    conflicts: (diagnostics.authPresence?.conflicts || []).map((cf) => ({
      harnessId: cf.harnessId ?? null,
      envVar: cf.envVar ?? null,
    })),
    overrides: (diagnostics.authPresence?.overrides || []).map((ov) => ({
      name: ov.name ?? null,
      kind: ov.kind ?? null,
      harnessId: ov.harnessId ?? null,
      label: ov.label ?? null,
      active: Boolean(ov.active),
      target: ov.target ?? null,
    })),
    items: (diagnostics.authPresence?.items || []).map((it) => ({
      harnessId: it.auth?.id || it.harness?.id || it.harnessId || null,
      harnessName: it.auth?.name || it.harness?.name || it.harnessName || null,
      hasAuthFile: Boolean(it.auth?.hasAuthFile ?? it.hasAuthFile),
      envVarsPresent: Array.isArray(it.auth?.sources)
        ? it.auth.sources.filter((s) => s !== 'auth file')
        : Array.isArray(it.envVarsPresent)
          ? [...it.envVarsPresent]
          : [],
      authenticated: Boolean(it.auth?.present ?? it.authenticated),
    })),
  };

  const nativeDoctorTargets = (diagnostics.nativeDoctorTargets || []).map((t) => ({
    id: t.id ?? null,
    name: t.name ?? null,
    command: t.doctorAction?.label || null,
  }));

  const liveProbes = projectLiveProbesForJson(diagnostics.liveProbes);

  return {
    schemaVersion: JSON_SCHEMA_VERSION,
    summary: diagnostics.summary,
    items,
    configSyntax: diagnostics.configSyntax,
    pathHygiene: diagnostics.pathHygiene,
    hmInstall,
    toolchains: diagnostics.toolchains,
    authPresence,
    nativeDoctorTargets,
    nodeRuntime: diagnostics.nodeRuntime ?? null,
    ...(diagnostics.projectManifest
      ? {
          projectManifest: {
            found: Boolean(diagnostics.projectManifest.found),
            valid: Boolean(diagnostics.projectManifest.valid),
            status: diagnostics.projectManifest.status ?? null,
            file: diagnostics.projectManifest.relPath ?? null,
            checks: diagnostics.projectManifest.checks ?? null,
            errors: Array.isArray(diagnostics.projectManifest.errors)
              ? [...diagnostics.projectManifest.errors]
              : [],
          },
        }
      : {}),
    ...(liveProbes ? { liveProbes } : {}),
  };
}

/**
 * Format a Doctor finding's provenance line for CLI text output (`Basis: <basis> · Source: <source>`).
 * @param {any} itemOrKind
 * @param {Record<string, any>} [opts]
 * @returns {string}
 */
export function formatDoctorGuidanceCliLine(itemOrKind, opts = {}) {
  const guidance = resolveDoctorItemGuidance(itemOrKind);
  return guidance ? formatGuidanceCliLine(guidance, opts) : '';
}
