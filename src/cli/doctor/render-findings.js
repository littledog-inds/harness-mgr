import { asciiVerbatim, c, visibleLength } from '../../ansi.js';
import { allocateColumnWidths, formatTableRow } from '../layout.js';
import { cleanSingleLine } from '../shared.js';
import { getFixTierBadge, getItemFixTier } from '../../doctor-fixers.js';
import { isX64OnlyUpstreamArch, resolveDesktopArchItemDisplay } from '../../doctor/arch.js';
import { detailVerbatim } from './verbatim.js';

/** @typedef {ReturnType<typeof import('../doctor-text.js').createDoctorText>} DoctorText */

/** @param {DoctorText} output */
export function printHarnessFindings(diagnostics, harnesses, formatBytes, pendingPath, output) {
  const { detailIndent, subIndent, logWrapped, logPath, logGuidance, finishFinding, markSource } = output;
  const inherited = (diagnostics.items || []).filter((it) => it.kind === 'path-not-persisted');
  let issueCount = inherited.length;
  for (const item of [...inherited, ...pendingPath]) {
    const badge = item.severity === 'warn' ? c.yellow('[warn] [PATH]') : c.cyan('[info] [PATH]');
    logWrapped(cleanSingleLine(item.detail), { prefix: `${badge} ${cleanSingleLine(item.title)}: ` });
    if (item.kind === 'path-not-persisted') logPath('Dir:', item.addPathDir);
    finishFinding(item);
  }

  for (const h of harnesses) {
    const safeName = cleanSingleLine(h.name || h.id);
    const safeActivePath = asciiVerbatim(cleanSingleLine(h.activePath || ''));
    if (h.health === 'needs-repair') {
      issueCount++;
      logWrapped(cleanSingleLine(h.healthNote || ''), {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.red('[REPAIR]'))} ${c.bold(safeName)}: `,
      });
      if (h.healthDetail) {
        logWrapped(cleanSingleLine(h.healthDetail), { prefix: 'Log hint: ', style: c.yellow });
      }
      if (h.staleLockPath) {
        logWrapped(asciiVerbatim(cleanSingleLine(h.staleLockPath)), { prefix: 'Lock:     ', style: c.gray, preserveWhitespace: true });
      }
      logWrapped(
        `Run hm repair ${cleanSingleLine(h.id)} (or hm doctor --fix, or press [f] in Doctor tab)`,
        { prefix: 'Fix:      ' }
      );
      markSource('repair', h);
      logGuidance('repair');
      console.log('');
    }
    if (h.installed && !h.inPath && h.addToPathAction && !pendingPath.some((it) => it.key === `path:${h.id}`)) {
      issueCount++;
      logWrapped('is installed on disk but missing from PATH:', {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.yellow('[PATH]'))}   ${c.bold(safeName)} `,
      });
      logWrapped(safeActivePath, { prefix: 'Binary: ', preserveWhitespace: true });
      logWrapped(
        `Press [p] in hm to add ${asciiVerbatim(cleanSingleLine(h.addToPathAction.dir || ''))} to User PATH`,
        { prefix: 'Fix:    ' }
      );
      markSource('path', h);
      logGuidance('path');
      console.log('');
    }
    if (h.installed && h.duplicates?.length) {
      issueCount += h.duplicates.length;
      const actSz = h.sizeBytes ? `, ${formatBytes(h.sizeBytes)}` : '';
      logWrapped(`has ${h.duplicates.length + 1} installs:`, {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.yellow('[DUPLICATE]'))} ${c.bold(safeName)} `,
      });
      logWrapped(
        `${safeActivePath} (${cleanSingleLine(h.source || '—')}, v${cleanSingleLine(h.installedVersion || '—')}${actSz})`,
        { prefix: 'Active:    ', preserveWhitespace: true }
      );
      for (const d of h.duplicates) {
        const dSz = d.sizeBytes ? `, ${formatBytes(d.sizeBytes)}` : '';
        logWrapped(
          `${asciiVerbatim(cleanSingleLine(d.path || ''))} (${cleanSingleLine(d.source || '—')}${d.version ? `, v${cleanSingleLine(d.version)}` : ''}${dSz}) — ${cleanSingleLine(d.reason || 'duplicate')}`,
          { prefix: 'Duplicate: ', preserveWhitespace: true }
        );
        markSource('duplicate', d);
        if (d.removeAction) {
          logWrapped(asciiVerbatim(cleanSingleLine(d.removeAction.label || '')), {
            indent: subIndent,
            continuationIndent: subIndent + 2,
            prefix: 'Remove: ',
            style: c.cyan,
            preserveWhitespace: true,
          });
        }
      }
      logWrapped(`Run hm dedupe ${cleanSingleLine(h.id)} (or press [d] in Doctor tab)`, {
        prefix: 'Resolve:   ',
      });
      logGuidance('duplicate');
      console.log('');
    }
    if (h.installed && h.archMismatch) {
      const diagSev = (diagnostics.items || []).find((it) => it.key === `arch:${h.id}`)?.severity;
      const archLevel = h.archStatus === 'incompatible' ? 'error' : diagSev === 'info' || (!diagSev && isX64OnlyUpstreamArch(h)) ? 'info' : 'warn';
      if (archLevel !== 'info') issueCount++;
      const archStyle = archLevel === 'error' ? c.red : archLevel === 'info' ? c.cyan : c.yellow;
      const archSuffix = archLevel === 'error' ? ' (incompatible)' : archLevel === 'info' ? ' (x64-only upstream)' : '';
      logWrapped(`on a ${cleanSingleLine(h.hostArch || '')} host${archSuffix}:`, {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(archStyle('[ARCH]'))}   ${c.bold(safeName)} is ${archStyle(cleanSingleLine(h.arch || ''))} `,
      });
      logWrapped(safeActivePath, { prefix: 'Binary: ', preserveWhitespace: true });
      if (h.archNote) logWrapped(cleanSingleLine(h.archNote), { prefix: 'Note:   ', style: c.gray });
      if (h.fixArchAction) {
        const shortcut = h.fixArchAction.cmd ? ' (press [f] in Doctor tab)' : '';
        logWrapped(`${asciiVerbatim(cleanSingleLine(h.fixArchAction.label || ''))}${shortcut}`, {
          prefix: 'Action: ',
          style: c.cyan,
        });
      }
      markSource('arch', h);
      logGuidance({ kind: 'arch', severity: archLevel });
      console.log('');
    }
    if (h.shimOnly) {
      issueCount++;
      logWrapped(`${cleanSingleLine(h.healthNote || '')} (${safeActivePath})`, {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.gray('[SHIM]')}   ${safeName}: `,
      });
      markSource('shim', h);
      logGuidance('shim');
      console.log('');
    }
  }
  return issueCount;
}

/** @param {DoctorText} output */
export function printInstallFindings(diagnostics, artifacts, formatBytes, output) {
  const { cols, detailIndent, subIndent, logWrapped, logPath, logGuidance, finishFinding, markSource } = output;
  let issueCount = 0;
  const npmAllowScriptsItems = (diagnostics.items || []).filter((it) => it.kind === 'npm-allow-scripts');
  if (npmAllowScriptsItems.length > 0) {
    issueCount += npmAllowScriptsItems.length;
    console.log(
      `  ${c.bold(c.yellow('[SCRIPTS]'))} ${npmAllowScriptsItems.length} npm allowScripts warning(s):`
    );
    for (const it of npmAllowScriptsItems) {
      const info = it.npmAllowScripts || {};
      logWrapped(cleanSingleLine(it.title || 'Blocked npm install scripts'), {
        indent: detailIndent,
        continuationIndent: subIndent,
        style: c.bold,
      });
      if (info.scriptsSummary) {
        logWrapped(cleanSingleLine(info.scriptsSummary), {
          indent: subIndent,
          continuationIndent: subIndent + 2,
          prefix: 'Scripts: ',
          style: c.yellow,
        });
      }
      if (Array.isArray(info.stalePins) && info.stalePins.length > 0) {
        logWrapped(cleanSingleLine(info.stalePins.join(', ')), {
          indent: subIndent,
          continuationIndent: subIndent + 2,
          prefix: 'Stale:   ',
          style: c.gray,
        });
      }
      if (info.prefixDir) {
        logPath('Prefix:', info.prefixDir);
      }
      if (info.canAutoFix === false) {
        logWrapped(
          cleanSingleLine(
            info.withheldReason ||
              'Automatic approval is withheld; review and approve manually with `npm install-scripts`.'
          ),
          {
            indent: subIndent,
            continuationIndent: subIndent + 2,
            prefix: 'Fix:     ',
            style: c.yellow,
          }
        );
      } else {
        logWrapped(
          'Run `hm doctor --fix npm-allow-scripts` (or press [f] in Doctor tab) to approve allowScripts policy (run `npm rebuild` separately if a native/postinstall artifact needs rebuilding).',
          {
            indent: subIndent,
            continuationIndent: subIndent + 2,
            prefix: 'Fix:     ',
            style: c.cyan,
          }
        );
      }
      finishFinding(it);
    }
    console.log('');
  }

  const desktopArchItems = (diagnostics.items || []).filter((it) => it.kind === 'arch' && (it.desktopApp || it.utility));
  for (const it of desktopArchItems) {
    const { target, label, pathLabel } = resolveDesktopArchItemDisplay(it);
    const archLevel = target.archStatus === 'incompatible' ? 'error' : it.severity === 'info' || (!it.severity && isX64OnlyUpstreamArch(target)) ? 'info' : 'warn';
    if (archLevel !== 'info') issueCount++;
    const archStyle = archLevel === 'error' ? c.red : archLevel === 'info' ? c.cyan : c.yellow;
    const archSuffix = archLevel === 'error' ? ' (incompatible)' : archLevel === 'info' ? ' (x64-only upstream)' : '';
    logWrapped(`on a ${cleanSingleLine(target.hostArch || '')} host${archSuffix}:`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(archStyle('[ARCH]'))}   ${c.bold(cleanSingleLine(label))} is ${archStyle(cleanSingleLine(target.arch || ''))} `,
    });
    if (it.path) logWrapped(asciiVerbatim(cleanSingleLine(it.path)), { prefix: pathLabel, preserveWhitespace: true });
    if (it.detail) logWrapped(detailVerbatim(it), { prefix: 'Note:   ', style: c.gray });
    finishFinding(it);
    console.log('');
  }

  // #637: editor CLIs (`code`, `zed`...) missing from PATH.
  for (const it of (diagnostics.items || []).filter((x) => x.kind === 'desktop-cli')) {
    issueCount++;
    const badge = it.severity === 'warn' ? c.bold(c.yellow('[CLI]')) : c.bold(c.gray('[CLI]'));
    logWrapped(cleanSingleLine(it.title), { indent: 2, continuationIndent: detailIndent, prefix: `${badge}    ` });
    if (it.cliCompanion?.bundledPath) logWrapped(asciiVerbatim(cleanSingleLine(it.cliCompanion.bundledPath)), { prefix: 'Found:  ', preserveWhitespace: true });
    if (it.cliCompanion?.hint) logWrapped(asciiVerbatim(cleanSingleLine(it.cliCompanion.hint)), { prefix: 'Fix:    ', style: c.cyan, preserveWhitespace: true });
    else if (it.detail) logWrapped(detailVerbatim(it), { prefix: 'Note:   ', style: c.gray });
    finishFinding(it);
    console.log('');
  }

  if (artifacts.length) {
    issueCount += artifacts.length;
    const total = artifacts.reduce((s, a) => s + (a.sizeBytes || 0), 0);
    logWrapped(`${artifacts.length} leftover backup artifact(s) (${formatBytes(total)}):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.cyan('[LEFTOVERS]'))} `,
    });
    const artCols = allocateColumnWidths(
      cols,
      [
        { key: 'type', min: 8, max: 11, weight: 0.3 },
        { key: 'size', min: 7, max: 10, weight: 0.3 },
        { key: 'path', min: 12, flex: true, weight: 2.5 },
      ],
      detailIndent,
      1
    );
    for (const a of artifacts) {
      markSource('artifact', a);
      console.log(
        formatTableRow(
          [cleanSingleLine(a.type || ''), formatBytes(a.sizeBytes), asciiVerbatim(cleanSingleLine(a.path || ''))],
          artCols,
          detailIndent,
          1
        )
      );
    }
    console.log('');
    logWrapped('Run hm clean to remove .old binaries (or hm clean --all to also delete .broken-* dirs).');
    logGuidance('artifact');
    console.log('');
  }
  return issueCount;
}

/** @param {DoctorText} output */
export function printEcosystemFindings(diagnostics, output) {
  const { detailIndent, logWrapped, logPath, finishFinding, logFindings } = output;
  let issueCount = 0;
  // Expanded diagnostics: plaintext secrets in config files (#158, zero-leak)
  const configSecretItems = (diagnostics.items || []).filter((it) => it.kind === 'config-secret');
  if (configSecretItems.length > 0) {
    issueCount += configSecretItems.length;
    logWrapped(`${configSecretItems.length} hardcoded plaintext secret(s) in config files:`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.red('[SECRET]'))} `,
    });
    for (const it of configSecretItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.gray(getFixTierBadge(getItemFixTier(it)))} ${c.bold(cleanSingleLine(it.title || 'Secret'))} — `,
      });
      logPath('File:', it.path);
      finishFinding(it);
    }
    console.log('');
  }

  // Expanded diagnostics: overly permissive workspace approvals (#158)
  const workspaceApprovalItems = (diagnostics.items || []).filter((it) => it.kind === 'workspace-approval');
  if (workspaceApprovalItems.length > 0) {
    issueCount += workspaceApprovalItems.length;
    logWrapped(`${workspaceApprovalItems.length} overly permissive workspace approval(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.yellow('[SECURITY]'))} `,
    });
    for (const it of workspaceApprovalItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.gray(getFixTierBadge(getItemFixTier(it)))} ${c.bold(cleanSingleLine(it.title || 'Approval'))} — `,
      });
      logPath('File:', it.path);
      finishFinding(it);
    }
    console.log('');
  }

  // Expanded diagnostics: broken & Windows-hygiene MCP servers
  const brokenMcpItems = (diagnostics.items || []).filter((it) => it.kind === 'mcp-broken' || it.kind === 'mcp-hm-launcher-stale');
  if (brokenMcpItems.length > 0) {
    issueCount += brokenMcpItems.length;
    console.log(`  ${c.bold(c.red('[MCP]'))}    ${brokenMcpItems.length} broken MCP server(s):`);
    for (const it of brokenMcpItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'MCP'))} — `,
      });
      logPath('Config:', it.path);
      finishFinding(it);
    }
    console.log('');
  }
  const winMcpItems = (diagnostics.items || []).filter((it) => it.kind === 'mcp-windows');
  if (winMcpItems.length > 0) {
    issueCount += winMcpItems.length;
    console.log(`  ${c.bold(c.yellow('[MCP]'))}    ${winMcpItems.length} Windows MCP warning(s):`);
    for (const it of winMcpItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'MCP'))} — `,
      });
      logPath('Config:', it.path);
      finishFinding(it);
    }
    console.log('');
  }

  // Expanded diagnostics: broken & off-PATH LSPs
  const brokenLspItems = (diagnostics.items || []).filter((it) => it.kind === 'lsp-broken');
  if (brokenLspItems.length > 0) {
    issueCount += brokenLspItems.length;
    console.log(`  ${c.bold(c.red('[LSP]'))}    ${brokenLspItems.length} broken LSP configuration(s):`);
    for (const it of brokenLspItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'LSP'))} — `,
      });
      logPath('Config:', it.path);
      finishFinding(it);
    }
    console.log('');
  }

  const offPathLspItems = (diagnostics.items || []).filter((it) => it.kind === 'lsp-off-path');
  if (offPathLspItems.length > 0) {
    issueCount += offPathLspItems.length;
    console.log(`  ${c.bold(c.yellow('[LSP PATH]'))} ${offPathLspItems.length} installed LSP(s) off PATH:`);
    for (const it of offPathLspItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'LSP'))} — `,
      });
      if (it.addPathDir) {
        logPath('Dir:', it.addPathDir, c.cyan);
      }
      finishFinding(it);
    }
    console.log('');
  }

  const unwiredLspItems = (diagnostics.items || []).filter((it) => it.kind === 'lsp-unwired');
  if (unwiredLspItems.length > 0) {
    const warnUnwired = unwiredLspItems.filter((it) => it.severity !== 'info').length;
    issueCount += warnUnwired;
    console.log(`  ${c.bold(warnUnwired > 0 ? c.yellow('[LSP WIRING]') : c.cyan('[LSP WIRING]'))} ${unwiredLspItems.length} installed LSP(s) not wired into a harness:`);
    for (const it of unwiredLspItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.gray(getFixTierBadge(getItemFixTier(it)))} ${c.bold(cleanSingleLine(it.title || 'LSP'))} — `,
      });
      finishFinding(it);
    }
    console.log('');
  }

  // Expanded diagnostics: broken, CRLF, hygiene & duplicate hooks
  const hookDiagItems = (diagnostics.items || []).filter((it) =>
    ['hook-broken', 'statusline-broken', 'hook-crlf', 'hook-hygiene', 'hook-duplicate'].includes(it.kind)
  );
  if (hookDiagItems.length > 0) {
    const activeHookCnt = hookDiagItems.filter((it) => it.severity !== 'info').length;
    issueCount += activeHookCnt;
    const brokenHookCnt = hookDiagItems.filter((it) => it.kind === 'hook-broken' || it.kind === 'statusline-broken').length;
    const hookLabel = brokenHookCnt > 0 ? c.red('[HOOKS]') : activeHookCnt > 0 ? c.yellow('[HOOKS]') : c.cyan('[HOOKS]');
    console.log(`  ${c.bold(hookLabel)}  ${hookDiagItems.length} hook/statusline issue(s):`);
    for (const it of hookDiagItems) {
      const tierBadge = getFixTierBadge(getItemFixTier(it));
      logWrapped(detailVerbatim(it), {
        prefix: `${c.gray(tierBadge)} ${c.bold(cleanSingleLine(it.title || 'Hook'))} — `,
      });
      logPath('Config:', it.path);
      finishFinding(it);
    }
    console.log('');
  }

  const skills = (diagnostics.items || []).filter((it) =>
    ['skill-budget', 'skill-broken-reference', 'skill-eager-load', 'skill-duplicate', 'skill-override'].includes(it.kind)
  );
  issueCount += logFindings('[SKILLS]', skills);

  // Expanded diagnostics: instruction precedence, length/truncation caps, @imports & file integrity (#152)
  const ruleDiagItems = [...output.remaining].filter(
    (it) => it.largeSkill || ['instruction-shadowing', 'instruction-size', 'instruction-hygiene'].includes(it.kind)
  );
  if (ruleDiagItems.length > 0) {
    const actionableRuleCnt = ruleDiagItems.filter((it) => it.severity === 'warn' || it.severity === 'error').length;
    if (actionableRuleCnt > 0) issueCount += actionableRuleCnt;
    const hasRuleErr = ruleDiagItems.some((it) => it.severity === 'error');
    const ruleBadge = hasRuleErr ? c.red('[RULES]') : actionableRuleCnt > 0 ? c.yellow('[RULES]') : c.cyan('[RULES]');
    logWrapped(`${ruleDiagItems.length} instruction/rules hygiene finding(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(ruleBadge)}  `,
    });
    for (const it of ruleDiagItems) {
      const sub = it.subtitle ? ` (${cleanSingleLine(it.subtitle)})` : '';
      const tierBadge = getFixTierBadge(getItemFixTier(it));
      logWrapped(detailVerbatim(it), {
        prefix: `${c.gray(tierBadge)} ${c.bold(cleanSingleLine(it.title || 'Rules'))}${sub} — `,
      });
      logPath('File:  ', it.path);
      finishFinding(it);
    }
    console.log('');
  }
  return issueCount;
}

/** @param {DoctorText} output */
export function printProjectAndStateFindings(diagnostics, formatBytes, output) {
  const { detailIndent, logWrapped, logPath, finishFinding } = output;
  let issueCount = 0;
  // Expanded diagnostics: Git .gitignore hygiene leaks (#288)
  const gitignoreItems = (diagnostics.items || []).filter((it) => it.kind === 'gitignore-leak');
  if (gitignoreItems.length > 0) {
    issueCount += gitignoreItems.length;
    const hasGitignoreErr = gitignoreItems.some((it) => it.severity === 'error');
    const gitBadge = hasGitignoreErr ? c.red('[GITIGNORE]') : c.yellow('[GITIGNORE]');
    logWrapped(`${gitignoreItems.length} Git .gitignore hygiene finding(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(gitBadge)} `,
    });
    for (const it of gitignoreItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || '.gitignore'))} — `,
      });
      logPath('File:  ', it.path);
      finishFinding(it);
    }
    console.log('');
  }

  // Expanded diagnostics: optional project manifest (`hm.json`) findings (#298)
  const projectManifestItems = (diagnostics.items || []).filter(
    (it) =>
      it.kind === 'project-manifest-invalid' ||
      it.kind === 'project-harness-missing' ||
      it.kind === 'project-harness-version' ||
      it.kind === 'project-mcp-missing' ||
      it.kind === 'project-instruction-missing' ||
      it.kind === 'host-check-skipped'
  );
  if (projectManifestItems.length > 0) {
    issueCount += projectManifestItems.length;
    const hasPmErr = projectManifestItems.some((it) => it.severity === 'error');
    const pmBadge = hasPmErr ? c.red('[PROJECT]') : c.yellow('[PROJECT]');
    logWrapped(`${projectManifestItems.length} project manifest (hm.json) finding(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(pmBadge)} `,
    });
    for (const it of projectManifestItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Project'))} — `,
      });
      logPath('File:  ', it.path);
      finishFinding(it);
    }
    console.log('');
  }

  // Expanded diagnostics: cache bloat & disk footprint notices
  const cacheBloatItems = (diagnostics.items || []).filter((it) => it.kind === 'cache-bloat' || it.kind === 'data-footprint');
  if (cacheBloatItems.length > 0) {
    const actionableCacheCnt = cacheBloatItems.filter((it) => it.severity === 'warn' || it.severity === 'error').length;
    issueCount += actionableCacheCnt;
    const cacheBadge = actionableCacheCnt > 0 ? c.yellow('[CACHE]') : c.cyan('[DATA]');
    const cacheHeader = actionableCacheCnt > 0
      ? `${cacheBloatItems.length} harness cache/footprint finding(s) (${actionableCacheCnt} actionable):`
      : `${cacheBloatItems.length} harness disk footprint notice(s):`;
    logWrapped(cacheHeader, { indent: 2, continuationIndent: detailIndent, prefix: `${c.bold(cacheBadge)}  ` });
    for (const it of cacheBloatItems) {
      const metric = it.subtitle ? cleanSingleLine(it.subtitle) : formatBytes(it.sizeBytes || 0);
      logWrapped(detailVerbatim(it), { prefix: `${c.bold(cleanSingleLine(it.title || 'Cache'))} (${metric}): ` });
      logPath('Path:', it.path);
      finishFinding(it);
    }
    console.log('');
  }

  // Expanded diagnostics: multi-GB harness state bloat (#157)
  const stateBloatItems = (diagnostics.items || []).filter((it) => it.kind === 'state-bloat');
  if (stateBloatItems.length > 0) {
    const actionableStateCnt = stateBloatItems.filter((it) => it.severity === 'warn' || it.severity === 'error').length;
    if (actionableStateCnt > 0) issueCount += actionableStateCnt;
    const hasHighBloat = stateBloatItems.some((it) => it.severity === 'error');
    const stateBadge = hasHighBloat ? c.red('[STATE]') : actionableStateCnt > 0 ? c.yellow('[STATE]') : c.cyan('[STATE]');
    logWrapped(`${stateBloatItems.length} harness state bloat/cap finding(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(stateBadge)}  `,
    });
    for (const it of stateBloatItems) {
      const metric = it.subtitle ? cleanSingleLine(it.subtitle) : formatBytes(it.sizeBytes || 0);
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'State'))} (${metric}): `,
      });
      logPath('Path:', it.path);
      finishFinding(it);
    }
    console.log('');
  }

  // Expanded diagnostics: stale lockfiles
  const staleLockItems = (diagnostics.items || []).filter((it) => it.kind === 'stale-lock');
  if (staleLockItems.length > 0) {
    issueCount += staleLockItems.length;
    console.log(`  ${c.bold(c.yellow('[LOCK]'))}   ${staleLockItems.length} stale lockfile(s) detected:`);
    for (const it of staleLockItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Lockfile'))} (${formatBytes(it.sizeBytes || 0)}): `,
      });
      logPath('Path:', it.path);
      finishFinding(it);
    }
    console.log('');
  }

  // Expanded diagnostics: auth override conflicts & custom provider env overrides
  const authIssueItems = (diagnostics.items || []).filter(
    (it) => it.kind === 'auth-conflict' || it.kind === 'auth-override'
  );
  if (authIssueItems.length > 0) {
    const warnAuthCnt = authIssueItems.filter((it) => it.severity === 'warn' || it.severity === 'error').length;
    if (warnAuthCnt > 0) issueCount += warnAuthCnt;
    logWrapped(`${authIssueItems.length} auth conflict/override notice(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(warnAuthCnt > 0 ? c.yellow('[AUTH]') : c.cyan('[AUTH]'))}   `,
    });
    for (const it of authIssueItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.gray(getFixTierBadge(getItemFixTier(it)))} ${c.bold(cleanSingleLine(it.title || 'Auth'))} — `,
      });
      finishFinding(it);
    }
    console.log('');
  }

  // Expanded diagnostics: overly open POSIX credential file permissions (#158)
  const authPermItems = (diagnostics.items || []).filter((it) => it.kind === 'auth-perms');
  if (authPermItems.length > 0) {
    issueCount += authPermItems.length;
    logWrapped(`${authPermItems.length} credential file(s) with overly open POSIX permissions:`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.yellow('[PERMS]'))}  `,
    });
    for (const it of authPermItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Permissions'))} — `,
      });
      logPath('File:', it.path);
      finishFinding(it);
    }
    console.log('');
  }
  return issueCount;
}

/** @param {DoctorText} output */
export function printRuntimeFindings(diagnostics, output) {
  const { cols, detailIndent, subIndent, logWrapped, logPath, finishFinding } = output;
  let issueCount = 0;
  for (const item of diagnostics.items || []) {
    if (!['knowledge-advisory', 'runtime-requirement', 'deprecated-config-key'].includes(item.kind)) continue;
    issueCount++;
    logWrapped(cleanSingleLine(item.title), { indent: 2, prefix: '[' + item.severity + '] ' });
    logWrapped(cleanSingleLine(item.subtitle + ' · ' + item.detail), { indent: detailIndent });
    finishFinding(item);
  }
  // Expanded diagnostics: shadowed hm installs on PATH & cloud-synced git checkouts (#256)
  const hmShadowedItems = (diagnostics.items || []).filter((it) => it.kind === 'hm-shadowed');
  if (hmShadowedItems.length > 0) {
    issueCount += hmShadowedItems.length;
    for (const it of hmShadowedItems) {
      const act = it.activeInstall || diagnostics.hmInstall?.active;
      const shList = Array.isArray(it.shadowedInstalls)
        ? it.shadowedInstalls
        : diagnostics.hmInstall?.shadowed || [];
      logWrapped(cleanSingleLine(it.title || 'Multiple hm installs detected on PATH'), {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.yellow('[HM PATH]'))} `,
      });
      if (act) {
        const ver = act.version ? `, v${cleanSingleLine(act.version)}` : '';
        const stale = act.stale ? ', stale' : '';
        logWrapped(`${asciiVerbatim(cleanSingleLine(act.execPath || ''))} (${cleanSingleLine(act.installType || 'manual')}${ver}${stale})`, {
          prefix: 'Active:   ',
          preserveWhitespace: true,
        });
      }
      for (const sh of shList) {
        const ver = sh.version ? `, v${cleanSingleLine(sh.version)}` : '';
        const stale = sh.stale ? ', stale' : '';
        logWrapped(`${asciiVerbatim(cleanSingleLine(sh.execPath || ''))} (${cleanSingleLine(sh.installType || 'manual')}${ver}${stale})`, {
          prefix: 'Shadowed: ',
          preserveWhitespace: true,
        });
      }
      if (it.shellPrecedenceNote) {
        logWrapped(cleanSingleLine(it.shellPrecedenceNote), {
          prefix: 'Shell:    ',
          style: c.yellow,
        });
      }
      const cmds = Array.isArray(it.cleanupCommands)
        ? it.cleanupCommands
        : diagnostics.hmInstall?.cleanupCommands || [];
      for (const cmd of cmds) {
        if (!cmd || (!cmd.command && !cmd.note)) continue;
        // Never rewrite an executable command during sanitization; withhold it if cleanSingleLine would alter it.
        const safeExecCmd = cmd.command && cleanSingleLine(cmd.command) === cmd.command ? cmd.command : null;
        if (safeExecCmd) {
          // A copyable removal command is user data: `--ascii` must not fold `tools—old` to `tools--old` (#331).
          const execCmdText = asciiVerbatim(safeExecCmd);
          const roleLabel = cmd.role === 'active' ? 'Remove active:   ' : 'Remove shadowed: ';
          // Keep executable cleanup commands on one physical line so copy-paste never splits quoted paths
          if (subIndent + roleLabel.length + visibleLength(safeExecCmd) > cols) {
            console.log(`${' '.repeat(subIndent)}${roleLabel.trimEnd()}`);
            console.log(`${' '.repeat(subIndent + 2)}${c.cyan(execCmdText)}`);
          } else {
            console.log(`${' '.repeat(subIndent)}${roleLabel}${c.cyan(execCmdText)}`);
          }
          if (cmd.note) {
            logWrapped(cleanSingleLine(cmd.note), {
              indent: subIndent + 2,
              continuationIndent: subIndent + 2,
              style: c.gray,
            });
          }
        } else if (cmd.note) {
          logWrapped(cleanSingleLine(cmd.note), {
            indent: subIndent,
            continuationIndent: subIndent + 2,
            prefix: 'Guidance:        ',
            style: c.gray,
          });
        }
      }
      logWrapped('Run hm doctor --fix hm-shadowed (or press [f] in Doctor tab)', {
        prefix: 'Resolve:  ',
      });
      finishFinding(it);
      console.log('');
    }
  }

  // WSL running the Windows-hosted hm (#683)
  for (const it of (diagnostics.items || []).filter((i) => i.kind === 'hm-wsl-interop')) {
    issueCount++;
    logWrapped(cleanSingleLine(it.title), {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.yellow('[HM PATH]'))} `,
    });
    logWrapped(detailVerbatim(it), { prefix: 'Detail: ' });
    logPath('Path:', it.path);
    finishFinding(it);
    console.log('');
  }

  const hmCloudGitItems = (diagnostics.items || []).filter((it) => it.kind === 'hm-cloud-git');
  if (hmCloudGitItems.length > 0) {
    issueCount += hmCloudGitItems.length;
    for (const it of hmCloudGitItems) {
      logWrapped(cleanSingleLine(it.title || 'Active hm git checkout is inside a cloud-synced folder'), {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.yellow('[HM GIT]'))} `,
      });
      logWrapped(detailVerbatim(it), {
        prefix: 'Detail: ',
      });
      logPath('Checkout:', it.path);
      finishFinding(it);
      console.log('');
    }
  }

  // Node.js EOL / behind Active LTS with the owning manager's upgrade path (#595)
  for (const it of (diagnostics.items || []).filter((x) => x.kind === 'node-eol' || x.kind === 'node-outdated' || x.kind === 'node-bundled')) {
    if (it.severity !== 'info') issueCount++;
    const rt = it.nodeRuntime || {};
    logWrapped(cleanSingleLine(it.title), {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(it.severity === 'info' ? c.cyan('[NODE]') : c.yellow('[NODE]'))} `,
    });
    logWrapped(`${cleanSingleLine(rt.manager?.label || 'unknown')}${rt.lts?.activeVersion ? ` · Active LTS v${cleanSingleLine(rt.lts.activeVersion)}` : ''}`, { prefix: 'Manager: ' });
    for (const cmd of rt.upgrade?.commands || []) logWrapped(c.cyan(asciiVerbatim(cleanSingleLine(cmd))), { prefix: 'Upgrade: ' });
    for (const note of rt.upgrade?.notes || []) logWrapped(cleanSingleLine(note), { prefix: 'Note:    ', style: c.gray });
    if (rt.reinstall?.notice) logWrapped(asciiVerbatim(cleanSingleLine(rt.reinstall.notice)), { prefix: 'Globals: ', style: c.yellow });
    logPath('Binary:', it.path);
    const resolveHint = rt.upgrade?.auto
      ? `Run hm doctor --fix ${it.kind} (or press [f] in Doctor tab)`
      : rt.upgrade?.commands?.length ? 'Run the upgrade commands above in your shell' : 'Follow the upgrade guidance above';
    logWrapped(resolveHint, { prefix: 'Resolve: ' });
    finishFinding(it);
    console.log('');
  }
  return issueCount;
}

/** @param {DoctorText} output */
export function printLiveProbes(diagnostics, output) {
  const { detailIndent, subIndent, logWrapped, logPath } = output;
  let issueCount = 0;
  // Opt-in live probes: [LIVE MCP] & [LIVE AUTH] (only rendered when --live was passed)
  if (diagnostics.liveProbes?.enabled) {
    const liveMcps = Array.isArray(diagnostics.liveProbes.mcpServers) ? diagnostics.liveProbes.mcpServers : [];
    const liveMcpSum = diagnostics.liveProbes.summary?.mcp || {};
    const mcpHasErr = liveMcps.some((s) => s.severity === 'error');
    const mcpHasWarn = liveMcps.some((s) => s.severity === 'warn');
    if (mcpHasErr || mcpHasWarn) {
      issueCount += liveMcps.filter((s) => s.severity === 'error' || s.severity === 'warn').length;
    }
    const liveMcpBadge = mcpHasErr
      ? c.red('[LIVE MCP]')
      : mcpHasWarn
        ? c.yellow('[LIVE MCP]')
        : c.green('[LIVE MCP]');
    const mcpHeaderSummary =
      liveMcps.length === 0
        ? 'No MCP servers discovered for live probing.'
        : `${Number(liveMcpSum.probed || 0)} probed (${Number(liveMcpSum.healthy || 0)} ok, ${Number(liveMcpSum.failed || 0)} failed, ${Number(liveMcpSum.timedOut || 0)} timeout, ${Number(liveMcpSum.skipped || 0)} skipped) · ${Number(liveMcpSum.totalTools || 0)} tools (~${Number(liveMcpSum.totalContextTokens || 0)} est. tokens)`;
    logWrapped(mcpHeaderSummary, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(liveMcpBadge)} `,
    });
    for (const s of liveMcps) {
      const statusText = cleanSingleLine(s.status || 'unknown');
      const statusStyled =
        s.severity === 'error'
          ? c.red(statusText)
          : s.severity === 'warn'
            ? c.yellow(statusText)
            : s.status === 'skipped'
              ? c.gray(statusText)
              : c.green(statusText);
      const scopeTag = s.workspaceScoped ? ` [${cleanSingleLine(s.scope || 'workspace')}]` : '';
      const metrics =
        s.toolCount !== null && s.toolCount !== undefined
          ? ` — ${s.toolCount} tools, ~${Number(s.contextTokens || 0)} tokens (${Number(s.latencyMs || 0)}ms)`
          : s.latencyMs
            ? ` (${Number(s.latencyMs)}ms)`
            : '';
      const detailTail = s.error
        ? ` — ${cleanSingleLine(s.error)}`
        : s.note
          ? ` — ${cleanSingleLine(s.note)}`
          : '';
      logWrapped(`${statusStyled}${metrics}${detailTail}`, {
        prefix: `${c.bold(cleanSingleLine(s.name || 'mcp'))} (${cleanSingleLine(s.harnessId || s.source || 'mcp')}${scopeTag}): `,
      });
      output.markLiveMcp(s);
      if (s.configPath) {
        logPath('Config:', s.configPath);
      }
    }
    console.log('');

    const liveAuth = Array.isArray(diagnostics.liveProbes.auth) ? diagnostics.liveProbes.auth : [];
    const authHasErr = liveAuth.some((a) => a.severity === 'error');
    const authHasWarn = liveAuth.some((a) => a.severity === 'warn');
    if (authHasErr || authHasWarn) {
      issueCount += liveAuth.filter((a) => a.severity === 'error' || a.severity === 'warn').length;
    }
    const liveAuthBadge = authHasErr
      ? c.red('[LIVE AUTH]')
      : authHasWarn
        ? c.yellow('[LIVE AUTH]')
        : c.green('[LIVE AUTH]');
    const liveAuthSum = diagnostics.liveProbes.summary?.auth || {};
    logWrapped(
      `Tier-1 read-only auth health (${Number(liveAuthSum.checked || liveAuth.length)} checked, ${Number(liveAuthSum.expired || 0)} expired, ${Number(liveAuthSum.conflicts || 0)} conflict(s)):`,
      {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(liveAuthBadge)} `,
      }
    );
    for (const a of liveAuth) {
      if (!a.installed && a.tokenStatus === 'missing' && (!a.conflicts || a.conflicts.length === 0)) {
        continue;
      }
      const tokStatus = cleanSingleLine(a.tokenStatus || 'missing');
      const tokStyled =
        tokStatus === 'expired'
          ? c.red(tokStatus)
          : tokStatus === 'expiring-soon' || tokStatus === 'unreadable'
            ? c.yellow(tokStatus)
            : tokStatus === 'valid'
              ? c.green(tokStatus)
              : c.gray(tokStatus);
      const parts = [tokStyled];
      if (a.expiryAge) parts.push(cleanSingleLine(a.expiryAge));
      if (a.cliStatus && a.cliStatus !== 'not-run' && a.cliStatus !== 'unavailable') {
        parts.push(`cli:${cleanSingleLine(a.cliStatus)}`);
      }
      if (Array.isArray(a.conflicts) && a.conflicts.length > 0) {
        parts.push(c.yellow(`conflict:${a.conflicts.map((cf) => cleanSingleLine(cf.envVar)).join(',')}`));
      }
      logWrapped(parts.join(' · '), {
        prefix: `${c.bold(cleanSingleLine(a.name || a.harnessId || 'harness'))}: `,
      });
      output.markLiveAuth(a);
      if (a.authPath) {
        logPath('Auth:  ', a.authPath);
      }
      for (const cf of a.conflicts || []) {
        logWrapped(cleanSingleLine(cf.message || ''), {
          indent: subIndent,
          continuationIndent: subIndent + 2,
          prefix: 'Warn:  ',
          style: c.yellow,
        });
      }
      if (a.cliDetail && (a.cliStatus === 'unauthenticated' || a.cliStatus === 'timeout' || a.cliStatus === 'error')) {
        logWrapped(cleanSingleLine(a.cliDetail), {
          indent: subIndent,
          continuationIndent: subIndent + 2,
          prefix: 'CLI:   ',
          style: c.yellow,
        });
      }
    }
    console.log('');
  }
  return issueCount;
}
