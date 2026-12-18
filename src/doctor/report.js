// Doctor submodule: report.js

import os from 'node:os';
import { realpathSafe } from '../fs-safe.js';
import { redactSensitiveOutput } from '../redaction.js';
import { asciiSafe, asciiVerbatim, asciiVerbatimData } from '../text.js';
import { runDoctorDiagnostics } from './diagnostics.js';
import { formatCleanupCommandText } from './install-cleanup.js';

/**
 * Redact home directory prefixes and defense-in-depth secret-like tokens, URL credentials,
 * and sensitive query parameters before sharing a report.
 */
export function redactReportText(text, homeDir = os.homedir()) {
  if (text === null || text === undefined) return '';
  let out = redactSensitiveOutput(String(text), homeDir);
  if (typeof homeDir === 'string' && homeDir.trim()) {
    const realHome = realpathSafe(homeDir);
    if (realHome && realHome !== homeDir) {
      out = redactSensitiveOutput(out, realHome);
    }
  }
  return out;
}

function escapeMdCell(str) {
  // Fold first in ASCII text mode: a `·` folded to `|` after escaping would add a table column (#331).
  return String(asciiSafe(String(str ?? ''))).replace(/[\\|]/g, '\\$&').replace(/\r?\n/g, ' ');
}

/**
 * Build a clean, shareable, strictly redacted Markdown diagnostic summary (`hm doctor --report`).
 */
export function buildDoctorReport({
  appVersion = 'unknown',
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.version,
  homeDir = os.homedir(),
  harnesses = [],
  diagnostics = null,
} = {}) {
  const diag = diagnostics || runDoctorDiagnostics({ harnesses, homeDir });
  const r = (val) => redactReportText(val, homeDir);
  const lines = [];

  lines.push('# Harness Manager Diagnostic Report');
  lines.push('');
  lines.push(`- **hm version:** \`${escapeMdCell(appVersion)}\``);
  lines.push(`- **Platform:** \`${escapeMdCell(platform)}\` (\`${escapeMdCell(arch)}\`)`);
  lines.push(`- **Node.js:** \`${escapeMdCell(nodeVersion)}\``);
  lines.push(`- **Generated:** \`${new Date().toISOString()}\``);
  lines.push('');

  const s = diag.summary || {
    errors: 0,
    warnings: 0,
    info: 0,
    configsChecked: 0,
    configsInvalid: 0,
    toolchainsReady: 0,
    toolchainsTotal: 0,
    deadPathDirs: 0,
    duplicatePathDirs: 0,
  };
  lines.push('## Summary');
  lines.push('');
  lines.push(
    `- **Issues:** ${s.errors} error(s), ${s.warnings} warning(s), ${s.info} info`
  );
  const skippedCfgNote = s.configsSkipped > 0 ? `, ${s.configsSkipped} skipped` : '';
  lines.push(
    `- **Configs Validated:** ${s.configsChecked} (${s.configsInvalid} invalid${skippedCfgNote})`
  );
  lines.push(
    `- **Core Toolchains:** ${s.toolchainsReady}/${s.toolchainsTotal} ready`
  );
  lines.push(
    `- **PATH Hygiene:** ${s.deadPathDirs} dead dir(s), ${s.duplicatePathDirs} duplicate(s)`
  );
  lines.push('');

  // Installed harnesses table
  lines.push('## Installed Harnesses');
  lines.push('');
  const installed = (harnesses || []).filter((h) => h && h.installed);
  if (installed.length === 0) {
    lines.push('_No harnesses detected._');
  } else {
    lines.push('| Harness | Version | Health | Source | Arch | PATH |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const h of installed) {
      lines.push(
        `| ${escapeMdCell(h.name || h.id)} | ${escapeMdCell(h.installedVersion || '—')} | ${escapeMdCell(h.health || 'ok')} | ${escapeMdCell(r(h.source || '—'))} | ${escapeMdCell(h.arch || '—')} | ${h.inPath ? 'yes' : 'no'} |`
      );
    }
  }
  lines.push('');

  // Toolchain readiness table
  lines.push('## Toolchain Readiness');
  lines.push('');
  const toolchains = diag.toolchains || [];
  if (toolchains.length === 0) {
    lines.push('_Not checked._');
  } else {
    lines.push('| Tool | Status | Resolved Path |');
    lines.push('| --- | --- | --- |');
    for (const t of toolchains) {
      lines.push(
        `| \`${escapeMdCell(t.name)}\` | ${t.available ? 'ready' : t.offPath ? 'off PATH' : 'missing'} | ${t.path ? `\`${escapeMdCell(asciiVerbatim(r(t.path)))}\`` : '—'} |`
      );
    }
  }
  lines.push('');

  // PATH hygiene
  lines.push('## PATH Hygiene');
  lines.push('');
  const ph = diag.pathHygiene || { totalEntries: 0, validDirs: [], deadDirs: [], duplicates: [], unprobedDirs: [] };
  lines.push(`- **Total Entries:** ${ph.totalEntries}`);
  lines.push(`- **Valid Directories:** ${ph.validDirs.length}`);
  lines.push(`- **Dead Directories:** ${ph.deadDirs.length}`);
  lines.push(`- **Duplicate Entries:** ${ph.duplicates.length}`);
  if (ph.unprobedDirs?.length > 0) {
    lines.push(`- **Unprobed WSL UNC Entries (skipped):** ${ph.unprobedDirs.length}`);
  }
  if (ph.deadDirs.length > 0) {
    lines.push('');
    lines.push('Dead PATH directories (redacted):');
    for (const d of ph.deadDirs.slice(0, 10)) {
      lines.push(`- \`${r(d)}\``);
    }
    if (ph.deadDirs.length > 10) {
      lines.push(`- _...and ${ph.deadDirs.length - 10} more_`);
    }
  }
  const hmInst = diag.hmInstall || null;
  if (hmInst && (hmInst.active || hmInst.isShadowed || hmInst.cloudSync)) {
    lines.push('');
    lines.push('### Harness Manager Install');
    lines.push('');
    if (hmInst.active) {
      const verSuffix = hmInst.active.version ? `, v${hmInst.active.version}` : '';
      const staleSuffix = hmInst.active.stale ? ', stale' : '';
      lines.push(
        `- **Active:** \`${escapeMdCell(asciiVerbatim(r(hmInst.active.execPath)))}\` (${escapeMdCell(hmInst.active.installType)}${escapeMdCell(verSuffix)}${staleSuffix})`
      );
    }
    if (Array.isArray(hmInst.shadowed) && hmInst.shadowed.length > 0) {
      lines.push(`- **Shadowed Installs:** ${hmInst.shadowed.length}`);
      for (const sh of hmInst.shadowed) {
        const verSuffix = sh.version ? `, v${sh.version}` : '';
        const staleSuffix = sh.stale ? ', stale' : '';
        lines.push(
          `  - \`${escapeMdCell(asciiVerbatim(r(sh.execPath)))}\` (${escapeMdCell(sh.installType)}${escapeMdCell(verSuffix)}${staleSuffix})`
        );
      }
      if (Array.isArray(hmInst.cleanupCommands) && hmInst.cleanupCommands.length > 0) {
        lines.push('- **Suggested Cleanup Commands (redacted):**');
        for (const cmd of hmInst.cleanupCommands) {
          const noteSuffix = cmd.note ? ` — ${r(cmd.note)}` : '';
          // Redact raw paths BEFORE shell-quoting so home dirs containing apostrophes never bypass redaction
          const redactedCmd = cmd.commandKind
            ? formatCleanupCommandText(cmd, { isWin: Boolean(cmd.isWin), transformPath: r })
            : cmd.command
              ? r(cmd.command)
              : null;
          if (redactedCmd) {
            // A copyable command is user data: `--ascii` must not fold `tools—old` to `tools--old` (#331).
            lines.push(`  - \`${asciiVerbatim(redactedCmd)}\`${noteSuffix}`);
          } else if (cmd.note) {
            lines.push(`  - ${r(cmd.note)}`);
          }
        }
      }
    }
    if (hmInst.cloudSync) {
      lines.push(
        `- **Cloud-Synced Git Warning:** \`${escapeMdCell(asciiVerbatim(r(hmInst.cloudSync.path)))}\` is inside ${escapeMdCell(hmInst.cloudSync.provider)} (cloud sync locks \`.git/worktrees\` and \`.git/objects\`).`
      );
    }
  }
  lines.push('');

  // Config syntax status
  lines.push('## Config Syntax');
  lines.push('');
  const cfgs = diag.configSyntax || [];
  if (cfgs.length === 0) {
    lines.push('_No harness config files found._');
  } else {
    lines.push('| File | Harness | Format | Status |');
    lines.push('| --- | --- | --- | --- |');
    for (const c of cfgs) {
      let status;
      if (c.valid === true) {
        status =
          Array.isArray(c.warnings) && c.warnings.length > 0
            ? `valid (warn${c.warnings[0].line ? ` line ${c.warnings[0].line}` : ''}: ${c.warnings[0].message})`
            : 'valid';
      } else if (c.status === 'skipped') {
        status = c.errorMessage || 'Skipped (>512 KB)';
      } else if (c.status === 'unreadable') {
        status = `unreadable: ${c.errorMessage || 'unable to read config file'}`;
      } else {
        status = `invalid${c.errorLine ? ` (line ${c.errorLine})` : ''}: ${c.errorMessage || 'syntax error'}`;
      }
      lines.push(
        `| \`${escapeMdCell(asciiVerbatim(r(c.filePath)))}\` | ${escapeMdCell(c.harness)} | ${escapeMdCell(c.format)} | ${escapeMdCell(r(status))} |`
      );
    }
  }
  lines.push('');

  lines.push('## Auth Presence');
  lines.push('');
  const auth = diag.authPresence || { harnesses: [], envVars: [] };
  lines.push('| Target | Kind | Status |');
  lines.push('| --- | --- | --- |');
  for (const ev of auth.envVars || []) {
    lines.push(`| \`${escapeMdCell(ev.name)}\` | env | ${ev.present ? 'present' : 'missing'} |`);
  }
  for (const ah of auth.harnesses || []) {
    const srcNote = ah.sources?.length ? ` (${ah.sources.join(', ')})` : '';
    const statusText = ah.present
      ? `present${escapeMdCell(srcNote)}`
      : ah.status === 'n/a' || ah.status === 'unknown'
        ? ah.status + (ah.statusDetail ? ' (' + escapeMdCell(r(ah.statusDetail)) + ')' : '')
        : 'missing';
    lines.push(
      `| ${escapeMdCell(ah.name)} | harness | ${statusText} |`
    );
  }
  for (const ov of auth.overrides || []) {
    lines.push(
      `| \`${escapeMdCell(ov.name)}\` | override | ${escapeMdCell(r(ov.target || 'enabled'))} |`
    );
  }
  lines.push('');

  // Opt-in Live Probes (strictly redacted; only included when --live was run)
  if (diag.liveProbes && diag.liveProbes.enabled) {
    lines.push('## Live Probes');
    lines.push('');
    const liveMcps = Array.isArray(diag.liveProbes.mcpServers) ? diag.liveProbes.mcpServers : [];
    const liveAuth = Array.isArray(diag.liveProbes.auth) ? diag.liveProbes.auth : [];
    lines.push('### MCP Servers (Live Handshake & Context Cost)');
    lines.push('');
    if (liveMcps.length === 0) {
      lines.push('_No MCP servers discovered._');
    } else {
      lines.push('| Server | Harness | Scope | Status | Tools | Est. Tokens | Latency | Note |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
      for (const s of liveMcps) {
        const toolsCol = s.toolCount === null || s.toolCount === undefined ? '—' : String(s.toolCount);
        const tokensCol = s.contextTokens === null || s.contextTokens === undefined ? '—' : `~${s.contextTokens}`;
        const latencyCol = s.latencyMs ? `${s.latencyMs}ms` : '—';
        const noteCol = s.error || s.note || '—';
        lines.push(
          `| ${escapeMdCell(r(s.name))} | ${escapeMdCell(s.harnessId || s.source || '—')} | ${escapeMdCell(s.scope || 'global')} | ${escapeMdCell(s.status || 'unknown')} | ${toolsCol} | ${tokensCol} | ${latencyCol} | ${escapeMdCell(r(noteCol))} |`
        );
      }
    }
    lines.push('');

    lines.push('### Tier-1 Auth Health (Read-Only)');
    lines.push('');
    if (liveAuth.length === 0) {
      lines.push('_No Tier-1 harnesses inspected._');
    } else {
      lines.push('| Harness | Token Status | Expiry | Conflicts | CLI Probe | Path |');
      lines.push('| --- | --- | --- | --- | --- | --- |');
      for (const a of liveAuth) {
        const conflictStr =
          Array.isArray(a.conflicts) && a.conflicts.length > 0
            ? a.conflicts.map((cf) => cf.envVar).join(', ')
            : 'none';
        const cliStr = a.cliStatus && a.cliStatus !== 'not-run' ? a.cliStatus : '—';
        const pathStr = a.authPath ? `\`${escapeMdCell(asciiVerbatim(r(a.authPath)))}\`` : '—';
        lines.push(
          `| ${escapeMdCell(a.name || a.harnessId)} | ${escapeMdCell(a.tokenStatus || 'missing')} | ${escapeMdCell(r(a.expiryAge || '—'))} | ${escapeMdCell(conflictStr)} | ${escapeMdCell(cliStr)} | ${pathStr} |`
        );
      }
    }
    lines.push('');
  }

  // Issue checklist
  lines.push('## Diagnostic Checklist');
  lines.push('');
  const items = diag.items || [];
  if (items.length === 0) {
    lines.push('- [x] All diagnostic checks passed with no issues.');
  } else {
    for (const it of items) {
      const tag = String(it.severity || 'info').toUpperCase();
      const title = r(it.title || it.kind);
      let detailText = it.detail ? asciiVerbatimData(r(it.detail), [r(it.path || ''), String(it.path || '')]) : '';
      if (it.kind === 'hm-shadowed' && it.activeInstall && Array.isArray(it.shadowedInstalls)) {
        const fmtInst = (inst) =>
          `${asciiVerbatim(r(inst.execPath))} (${inst.installType}${inst.version ? `, v${inst.version}` : ''}${inst.stale ? ', stale' : ''})`;
        detailText = `Active: ${fmtInst(it.activeInstall)}. Shadowed: ${it.shadowedInstalls.map(fmtInst).join('; ')}.`;
      }
      const detail = detailText ? ` — ${detailText}` : '';
      lines.push(`- [ ] **[${tag}]** \`${it.kind}\` ${title}${detail}`);
    }
  }
  lines.push('');

  return lines.join('\n');
}
