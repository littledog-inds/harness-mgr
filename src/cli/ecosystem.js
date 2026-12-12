import { asciiVerbatim, c, cErr, stripAnsi, visibleLength } from '../ansi.js';
import {
  canPromptInteractively,
  cleanSingleLine,
  sanitizeCliErrorText,
  CliError,
  isDryRun,
  promptConfirm,
  promptLine,
  withCliActivity,
  writePagedOutput,
} from './shared.js';
import { isPlainMode, isQuietMode, writePlainRecords } from './plain.js';
import {
  classifySkillLocations,
  formatSkillLocationBreakdown,
  isRemoteOrWslUncPath,
  resolveLocalPathSafe,
  resolveSafeDiffReadPath,
} from '../ecosystem/shared.js';
import {
  resolveCliColumns,
  dividerLine,
  allocateColumnWidths,
  formatTableRow,
  truncateCell,
  wrapSegments,
  wrapIndentedText,
} from './layout.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';

const URL_CREDENTIAL_RE = /\b(?:https?|wss?):\/\/[^\s"<>]+/gi;

function redactMcpCommandOrUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const urlsRedacted = value.replace(URL_CREDENTIAL_RE, (match) => {
    const cleanMatch = match.replace(/'+$/, '');
    try {
      const u = new URL(cleanMatch);
      if (u.origin && u.origin !== 'null') {
        return `${u.origin}${u.pathname}`;
      }
      return `${u.protocol}//<redacted>`;
    } catch {
      return '<invalid-url>';
    }
  });
  return sanitizeCliErrorText(urlsRedacted);
}

function resolveMcpPlainStatus(s) {
  const isDisabled = Boolean(s?.disabled === true || s?.enabled === false || s?.status === 'disabled');
  if (isDisabled) return 'disabled';
  if (s?.broken || s?.commandMissing || s?.urlMissing || s?.status === 'broken') return 'broken';
  return s?.status || 'ok';
}

function resolveLspPlainStatus(l) {
  const isWsRel = Boolean(l?.workspaceRelative || l?.status === 'workspace-relative');
  if (l?.broken) return 'broken';
  if (isWsRel) return 'workspace-relative';
  if (l?.inPath) return 'ok';
  if (l?.status && l.status !== 'ok') return l.status;
  return 'off-path';
}

function uniqueCsv(values) {
  const seen = new Set();
  const out = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.join(',');
}

export async function cmdEcosystem(ctx) {
  const { flags } = ctx;
  const [{ scanEcosystem, groupMcpServers, probeLspVersionsAsync }, { formatBytes }] = await Promise.all([
    import('../ecosystem.js'),
    import('../updater.js'),
  ]);
  const eco = scanEcosystem();
  await probeLspVersionsAsync(eco.lsps || []);
  if (flags.has('--json')) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...eco }, null, 2));
    return;
  }

  const mcpServers = eco.mcpServers || [];
  const mcpGroups = Array.isArray(eco.mcpGroups) ? eco.mcpGroups : groupMcpServers(mcpServers);
  const skills = eco.skills || [];
  const lsps = eco.lsps || [];
  const configs = eco.configs || [];
  const rules = eco.rules || [];
  // Statuslines have their own section (#667); the hooks scan still reports Claude's for `hm hooks`.
  const hooks = (eco.hooks || []).filter((h) => h.kind !== 'statusline');
  const statuslines = eco.statuslines || [];

  if (isPlainMode(ctx)) {
    const records = [];
    for (const s of mcpServers) {
      records.push([
        'mcp',
        s.name || 'unknown',
        s.harnessId || s.source || null,
        resolveMcpPlainStatus(s),
        redactMcpCommandOrUrl(s.target || s.url || s.command || '') || s.transport || null,
      ]);
    }
    for (const sk of skills) {
      const locInfo = classifySkillLocations(sk);
      const skStatus =
        locInfo.danglingCount > 0 && locInfo.physicalCopyCount === 0
          ? 'broken-symlink'
          : sk.duplicateStatus || 'unique';
      records.push([
        'skill',
        sk.name || sk.id || 'skill',
        uniqueCsv(sk.scopes || []),
        skStatus,
        sk.path || (sk.paths || [])[0] || null,
      ]);
    }
    for (const l of lsps) {
      records.push([
        'lsp',
        l.name || l.command || 'LSP',
        uniqueCsv(l.configuredIn || []),
        resolveLspPlainStatus(l),
        l.path || l.language || null,
      ]);
    }
    for (const cfg of configs.filter((item) => item.configured)) {
      const cfgFlags = [cfg.hasConfig ? 'config' : null, cfg.hasAuth ? 'auth' : null].filter(Boolean).join('+');
      records.push([
        'config',
        cfg.name || cfg.id || null,
        cfg.id || cfg.name || null,
        cfgFlags || 'configured',
        cfg.primaryPath || null,
      ]);
    }
    for (const r of rules) {
      records.push([
        'rule',
        r.fileName || 'rules',
        r.harnessId || r.harness || null,
        r.deprecated ? 'deprecated' : r.duplicateStatus || r.scope || 'ok',
        r.path || null,
      ]);
    }
    for (const h of hooks) {
      records.push([
        'hook',
        h.name || h.event || 'hook',
        h.harness || null,
        h.broken ? 'broken' : h.enabled === false ? 'disabled' : 'ok',
        h.path || h.event || null,
      ]);
    }
    for (const sl of statuslines) {
      records.push([
        'statusline',
        sl.key,
        sl.harness,
        sl.broken ? 'broken' : sl.configured ? (sl.enabled === false ? 'disabled' : 'ok') : 'default',
        sl.path || null,
      ]);
    }
    writePlainRecords(records);
    return;
  }

  const brokenMcps = mcpServers.filter((s) => s.broken).length;
  const mismatchGroups = mcpGroups.filter((g) => !g.brokenCount && g.hasIssues).length;
  const hasMcpMismatch = mcpGroups.some(
    (g) => g.transportMismatch || g.status === 'mismatch' || (!g.brokenCount && g.hasIssues)
  );
  const brokenLsps = lsps.filter((l) => l.broken).length;
  const offPathLsps = lsps.filter((l) => !l.broken && !l.inPath && !l.workspaceRelative && l.path).length;
  const onPathLsps = lsps.filter((l) => !l.broken && l.inPath).length;
  const brokenHooks = hooks.filter((h) => h.broken).length;
  const brokenStatuslines = statuslines.filter((sl) => sl.broken).length;
  const installedSkills = skills.filter((sk) => {
    const loc = classifySkillLocations(sk);
    return loc.validLocations.length > 0 || (loc.copyHashes.length === 0 && !sk.hasDanglingSymlink);
  });
  const danglingSymlinkCount = skills.reduce((sum, sk) => {
    const loc = classifySkillLocations(sk);
    return sum + (loc.danglingCount > 0 ? loc.danglingCount : sk.hasDanglingSymlink ? 1 : 0);
  }, 0);
  const configuredHarnesses = configs.filter((cfg) => cfg.configured);
  const authHarnesses = configs.filter((cfg) => cfg.hasAuth);
  const globalRules = rules.filter((r) => r.scope === 'global');
  const workspaceRules = rules.filter((r) => r.scope === 'workspace');
  const hasDoctorIssues =
    brokenMcps > 0 || brokenLsps > 0 || offPathLsps > 0 || brokenHooks > 0 || brokenStatuslines > 0 || danglingSymlinkCount > 0;
  const issuesCount =
    brokenMcps + mismatchGroups + brokenLsps + offPathLsps + brokenHooks + brokenStatuslines + danglingSymlinkCount;

  const cols = resolveCliColumns();
  console.log(`\n${c.bold(c.cyan('Ecosystem Summary'))}`);
  console.log(`${c.gray(dividerLine(cols))}\n`);

  // 1. MCP Servers
  const mcpStats = [
    `${mcpServers.length} entry(ies)`,
    `${mcpGroups.length} unique`,
    ...(brokenMcps > 0 ? [c.red(`${brokenMcps} broken`)] : []),
    ...(mismatchGroups > 0 ? [c.yellow(`${mismatchGroups} mismatch`)] : []),
  ].join(' · ');
  console.log(`  ${c.bold('MCP Servers')} ${c.gray(`(${mcpStats})`)}`);
  if (mcpGroups.length === 0) {
    console.log(`    ${c.gray('No MCP servers found in local harness configs.')}`);
  } else {
    const ecoMcpCols = allocateColumnWidths(
      cols,
      [
        { key: 'name', min: 10, max: 22, weight: 1 },
        { key: 'transport', min: 6, max: 9, weight: 0.2 },
        { key: 'status', min: 8, max: 11, weight: 0.3 },
        { key: 'harnesses', min: 10, flex: true, weight: 2 },
      ],
      4,
      1
    );
    for (const g of mcpGroups.slice(0, 12)) {
      const safeName = cleanSingleLine(g.displayName || g.canonicalName || 'unknown');
      const safeTransport = cleanSingleLine(g.transport || 'stdio');
      const harnessList = (g.harnesses || []).map((h) => cleanSingleLine(h)).join(', ') || '—';
      const missingCount = (g.missingHarnesses || []).length;
      const statusBadgeStr =
        g.status === 'broken'
          ? c.red('[broken]')
          : g.status === 'mismatch'
            ? c.yellow('[mismatch]')
            : c.green('[ok]');
      const missingNote = missingCount > 0 ? c.gray(` · missing in ${missingCount}`) : '';
      const nameStyled =
        g.status === 'broken' ? c.red(safeName) : g.status === 'mismatch' ? c.yellow(safeName) : c.cyan(safeName);
      const transportStyled = g.transportMismatch ? c.yellow(safeTransport) : c.gray(safeTransport);
      console.log(
        formatTableRow(
          [nameStyled, transportStyled, statusBadgeStr, `${harnessList}${missingNote}`],
          ecoMcpCols,
          4,
          1
        )
      );
    }
    if (mcpGroups.length > 12) {
      console.log(`    ${c.gray(`… and ${mcpGroups.length - 12} more (run \`hm mcp --grouped\`).`)}`);
    }
    if (hasMcpMismatch) {
      for (const line of wrapIndentedText(
        'Run hm mcp --grouped to inspect cross-harness MCP transport/config mismatches (sync matrix).',
        cols,
        { indent: 4, continuationIndent: 6, prefix: `${c.yellow('Tip:')} ` }
      )) {
        console.log(line);
      }
    }
  }
  console.log('');

  // 2. Skills
  const skillStats = [
    `${installedSkills.length} installed`,
    ...(danglingSymlinkCount > 0
      ? [c.red(`${danglingSymlinkCount} broken symlink${danglingSymlinkCount === 1 ? '' : 's'}`)]
      : []),
  ].join(' · ');
  console.log(`  ${c.bold('Skills')} ${c.gray(`(${skillStats})`)}`);
  if (skills.length === 0) {
    console.log(`    ${c.gray('No SKILL.md entries detected in local skill directories.')}`);
  } else {
    const scopeCounts = new Map();
    for (const sk of skills) {
      for (const sc of sk.scopes || []) {
        const cleanSc = cleanSingleLine(sc);
        scopeCounts.set(cleanSc, (scopeCounts.get(cleanSc) || 0) + 1);
      }
    }
    const scopeSegments = [...scopeCounts.entries()].map(([sc, count]) => c.gray(`${sc}: ${count}`));
    if (scopeSegments.length > 0) {
      for (const line of wrapSegments(scopeSegments, cols, { indent: 4, continuationIndent: 4, sep: ' · ' })) {
        console.log(line);
      }
    }
    const sampleSkills = skills.slice(0, 8).map((sk) => cleanSingleLine(sk.name || sk.id || 'skill'));
    if (skills.length > 8) {
      sampleSkills.push(c.gray(`(+${skills.length - 8} more)`));
    }
    for (const line of wrapSegments(sampleSkills, cols, { indent: 4, continuationIndent: 4, sep: ', ' })) {
      console.log(line);
    }
  }
  console.log('');

  // 3. LSP
  const lspStats = [
    `${lsps.length} detected`,
    `${onPathLsps} on PATH`,
    ...(offPathLsps > 0 ? [c.yellow(`${offPathLsps} off PATH`)] : []),
    ...(brokenLsps > 0 ? [c.red(`${brokenLsps} missing bin`)] : []),
  ].join(' · ');
  console.log(`  ${c.bold('LSP')} ${c.gray(`(${lspStats})`)}`);
  if (lsps.length === 0) {
    for (const line of wrapIndentedText('No Language Servers detected. Run `hm discover lsp` to install.', cols, {
      indent: 4,
      continuationIndent: 4,
      style: c.gray,
    })) {
      console.log(line);
    }
  } else {
    const ecoLspCols = allocateColumnWidths(
      cols,
      [
        { key: 'lang', min: 10, max: 16, weight: 0.6 },
        { key: 'name', min: 14, max: 32, flex: true, weight: 1.5 },
        { key: 'status', min: 10, max: 18, weight: 0.8 },
      ],
      4,
      1
    );
    for (const l of lsps.slice(0, 10)) {
      const safeLang = cleanSingleLine(l.language || 'LSP');
      const safeName = cleanSingleLine(l.name || 'LSP');
      const rawVer = typeof l.version === 'string' && l.version.trim() ? cleanSingleLine(l.version.trim()) : null;
      const verTag = rawVer ? ` ${c.cyan(/^\d/.test(rawVer) ? `v${rawVer}` : rawVer)}` : '';
      const st = l.broken
        ? c.red('missing bin')
        : l.workspaceRelative
          ? c.cyan('workspace-relative')
          : l.inPath
            ? c.green('on PATH')
            : c.yellow(cleanSingleLine(l.source || 'off PATH'));
      console.log(formatTableRow([c.cyan(safeLang), safeName + verTag, st], ecoLspCols, 4, 1));
    }
    if (lsps.length > 10) {
      console.log(`    ${c.gray(`… and ${lsps.length - 10} more (run \`hm lsp\`).`)}`);
    }
  }
  console.log('');

  // 4. Configs & Auth (presence-only boolean flags; never prints auth contents)
  console.log(
    `  ${c.bold('Configs & Auth')} ${c.gray(`(${configuredHarnesses.length}/${configs.length} configured · ${authHarnesses.length} with auth)`)}`
  );
  if (configuredHarnesses.length === 0) {
    console.log(`    ${c.gray('No local harness config or auth files detected.')}`);
  } else {
    const ecoCfgCols = allocateColumnWidths(
      cols,
      [
        { key: 'name', min: 10, max: 18, weight: 0.8 },
        { key: 'flags', min: 10, max: 16, weight: 0.5 },
        { key: 'path', min: 12, flex: true, weight: 2 },
      ],
      4,
      1
    );
    for (const cfg of configuredHarnesses) {
      const safeName = cleanSingleLine(cfg.name || cfg.id);
      const flagsList = [];
      if (cfg.hasConfig) flagsList.push(c.green('config'));
      if (cfg.hasAuth) flagsList.push(c.cyan('auth'));
      const pathDisplay = cfg.primaryPath ? c.gray(cleanSingleLine(cfg.primaryPath)) : '';
      console.log(formatTableRow([safeName, flagsList.join(' + ') || '—', pathDisplay], ecoCfgCols, 4, 1));
    }
  }
  console.log('');

  // 5. Rules & Instructions
  console.log(
    `  ${c.bold('Rules & Instructions')} ${c.gray(`(${rules.length} file(s) · ${globalRules.length} global · ${workspaceRules.length} workspace)`)}`
  );
  if (rules.length === 0) {
    console.log(`    ${c.gray('No global or workspace rules/instruction files detected.')}`);
  } else {
    const ecoRulesCols = allocateColumnWidths(
      cols,
      [
        { key: 'file', min: 10, max: 14, weight: 0.5 },
        { key: 'scope', min: 7, max: 10, weight: 0.3 },
        { key: 'harness', min: 10, max: 20, weight: 0.8 },
        { key: 'size', min: 6, max: 9, weight: 0.2 },
        { key: 'path', min: 10, flex: true, weight: 2 },
      ],
      4,
      1
    );
    for (const r of rules.slice(0, 10)) {
      const safeFile = cleanSingleLine(r.fileName || 'rules');
      const safeHarness = cleanSingleLine(r.harness || r.harnessId || '—');
      const scopeTag = r.scope === 'workspace' ? c.green('workspace') : c.cyan('global');
      const safePath = cleanSingleLine(r.path || '');
      console.log(
        formatTableRow(
          [c.cyan(safeFile), scopeTag, safeHarness, formatBytes(r.sizeBytes || 0), c.gray(safePath)],
          ecoRulesCols,
          4,
          1
        )
      );
    }
    if (rules.length > 10) {
      console.log(`    ${c.gray(`… and ${rules.length - 10} more (run \`hm rules\`).`)}`);
    }
  }
  console.log('');

  // 6. Hooks & Plugins
  const hookStats = [
    `${hooks.length} item(s)`,
    ...(brokenHooks > 0 ? [c.red(`${brokenHooks} broken`)] : []),
  ].join(' · ');
  console.log(`  ${c.bold('Hooks & Plugins')} ${c.gray(`(${hookStats})`)}`);
  if (hooks.length === 0) {
    for (const line of wrapIndentedText(
      'No harness hooks, plugins, custom commands, or agent configs detected.',
      cols,
      { indent: 4, continuationIndent: 4, style: c.gray }
    )) {
      console.log(line);
    }
  } else {
    const ecoHooksCols = allocateColumnWidths(
      cols,
      [
        { key: 'name', min: 10, max: 22, weight: 1 },
        { key: 'kind', min: 10, max: 20, weight: 1 },
        { key: 'harness', min: 8, max: 14, weight: 0.6 },
        { key: 'status', min: 8, max: 11, weight: 0.3 },
      ],
      4,
      1
    );
    for (const h of hooks.slice(0, 10)) {
      const safeName = cleanSingleLine(h.name || h.event || 'hook');
      const safeKind = cleanSingleLine(h.event && h.event !== h.kind ? `${h.kind || 'hook'}:${h.event}` : h.kind || 'hook');
      const safeHarness = cleanSingleLine(h.harness || '—');
      const st = h.broken ? c.red('[broken]') : h.enabled === false ? c.gray('[disabled]') : c.green('[ok]');
      console.log(formatTableRow([c.cyan(safeName), c.gray(safeKind), safeHarness, st], ecoHooksCols, 4, 1));
    }
    if (hooks.length > 10) {
      console.log(`    ${c.gray(`… and ${hooks.length - 10} more (run \`hm hooks\`).`)}`);
    }
  }
  console.log('');

  // 7. Statuslines (#667)
  const configuredSl = statuslines.filter((sl) => sl.configured);
  const slStats = [
    `${configuredSl.length} configured of ${statuslines.length}`,
    ...(brokenStatuslines > 0 ? [c.red(`${brokenStatuslines} broken`)] : []),
  ].join(' · ');
  console.log(`  ${c.bold('Statuslines')} ${c.gray(`(${slStats})`)}`);
  if (statuslines.length === 0) {
    console.log(`    ${c.gray('No harness statusline settings detected.')}`);
  } else {
    for (const sl of statuslines) {
      const st = sl.broken ? c.red('[broken]') : !sl.configured ? c.gray('[default]') : sl.enabled === false ? c.gray('[hidden]') : c.green('[ok]');
      const label = cleanSingleLine(`${sl.harnessLabel}${sl.scope === 'Workspace' ? ' (workspace)' : ''}`);
      console.log(`    ${st} ${c.cyan(label)} ${c.gray(cleanSingleLine(sl.broken ? sl.issue || sl.detail : sl.detail))}`);
    }
    console.log(`    ${c.gray('Run `hm statusline sync --dry-run` to standardize them.')}`);
  }
  console.log('');

  // Issues count footer
  if (issuesCount > 0) {
    const parts = [];
    if (brokenMcps > 0) parts.push(`${brokenMcps} broken MCP`);
    if (mismatchGroups > 0) parts.push(`${mismatchGroups} MCP mismatch`);
    if (brokenLsps > 0) parts.push(`${brokenLsps} broken LSP`);
    if (offPathLsps > 0) parts.push(`${offPathLsps} off-PATH LSP`);
    if (brokenHooks > 0) parts.push(`${brokenHooks} broken hook`);
    if (brokenStatuslines > 0) parts.push(`${brokenStatuslines} broken statusline`);
    if (danglingSymlinkCount > 0) {
      parts.push(`${danglingSymlinkCount} broken skill symlink${danglingSymlinkCount === 1 ? '' : 's'}`);
    }
    const guidance =
      hasDoctorIssues && hasMcpMismatch
        ? 'run hm doctor for broken items and hm mcp --grouped for MCP sync mismatches'
        : hasMcpMismatch
          ? 'run hm mcp --grouped to inspect cross-harness MCP sync mismatches'
          : 'run hm doctor for details';
    for (const line of wrapIndentedText(`(${parts.join(', ')}) — ${guidance}.`, cols, {
      indent: 2,
      continuationIndent: 4,
      prefix: `${c.bold(c.yellow(`Issues: ${issuesCount}`))} `,
    })) {
      console.log(line);
    }
    console.log('');
  } else {
    console.log(`  ${c.green('Issues: 0')} — ecosystem looks healthy.\n`);
  }
}

function resolveValidatedCliCwd(flags, cliCwd) {
  if (!flags.has('--cwd')) return null;
  const trimmed = typeof cliCwd === 'string' ? cliCwd.trim() : '';
  if (!trimmed || isRemoteOrWslUncPath(trimmed)) {
    throw new CliError(
      `Invalid \`--cwd\` path "${cleanSingleLine(cliCwd || '')}": ${trimmed ? 'remote/UNC/WSL paths are disallowed' : 'directory does not exist'}.`,
      {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Pass an existing local directory path to `--cwd`.',
      }
    );
  }
  const localRes = resolveLocalPathSafe(trimmed, { rejectProtectedAuth: false });
  if (!localRes.ok || !localRes.path || !localRes.isDirectory) {
    throw new CliError(`Invalid \`--cwd\` path "${cleanSingleLine(cliCwd || '')}": directory does not exist.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass an existing local directory path to `--cwd`.',
    });
  }
  return localRes.path;
}

const SYNC_ONLY_FLAGS = ['--on-drift', '--source', '--targets', '--prune', '--all', '--dry-run', '-n', '--yes', '-y'];

function assertNoSyncOnlyFlagsWithoutSync(flags, cmdName) {
  for (const f of SYNC_ONLY_FLAGS) {
    if (flags.has(f)) {
      throw new CliError(`Option \`${f}\` is only valid with \`hm ${cmdName} sync\`.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Run \`hm ${cmdName} sync ${f}\` or \`hm ${cmdName} --help\`.`,
      });
    }
  }
}

function formatDiffLineForTerminal(line) {
  const safe = cleanSingleLine(line);
  if (line.startsWith('+++') || line.startsWith('---')) return c.bold(safe);
  if (line.startsWith('@@')) return c.cyan(safe);
  if (line.startsWith('+')) return c.green(safe);
  if (line.startsWith('-')) return c.red(safe);
  return c.gray(safe);
}

export function createInteractiveSyncDriftResolver(ctx, parseInteractiveDriftAnswer) {
  // `--yes` / `-y` is a non-interactive contract: never prompt, so drift fails closed without `--on-drift`.
  const assumeYes = Boolean(ctx.flags?.has('--yes') || ctx.flags?.has('-y'));
  if (ctx.jsonMode || ctx.noInput || assumeYes || !canPromptInteractively(ctx)) {
    return null;
  }
  return async (item) => {
    process.stderr.write(
      `\n${cErr.yellow('Drift conflict:')} ${cleanSingleLine(item.relPath)} (${cleanSingleLine(item.reason)})\n`
    );
    if (item.diff && Array.isArray(item.diff.unifiedLines)) {
      for (const line of item.diff.unifiedLines.slice(0, 40)) {
        process.stderr.write(`  ${cleanSingleLine(line)}\n`);
      }
      if (item.diff.unifiedLines.length > 40) {
        process.stderr.write(`  ... (${item.diff.unifiedLines.length - 40} more diff lines omitted)\n`);
      }
      if (item.diff.truncated) {
        process.stderr.write(`  ${cErr.yellow('Warning:')} ${cleanSingleLine(item.diff.warning || 'This diff preview is truncated.')}\n`);
      }
    }
    const question =
      `Resolve drift in ${cleanSingleLine(item.relPath)} — [K]eep local / [P]ull back to canonical / [O]verwrite [K/p/o]: `;
    for (let attempt = 0; attempt < 3; attempt++) {
      const answer = await promptLine(question, { signal: ctx.signal || null });
      const parsed = parseInteractiveDriftAnswer(answer);
      if (parsed) return parsed;
      process.stderr.write(`  Please enter k (keep-local), p (pull), or o (overwrite).\n`);
    }
    return 'keep-local';
  };
}

function renderSyncOutcome(kind, result, ctx) {
  if (ctx.jsonMode || ctx.flags.has('--json')) {
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      process.exitCode = Number.isInteger(result.exitCode) ? result.exitCode : 1;
    }
    return;
  }

  const cols = resolveCliColumns();
  const isMcp = kind === 'mcp';
  const heading = isMcp
    ? result.dryRun
      ? 'MCP Cross-Format Sync (dry-run)'
      : 'MCP Cross-Format Sync'
    : result.dryRun
      ? 'Agent Rules Sync (dry-run)'
      : 'Agent Rules Sync';

  console.log(`\n${c.bold(c.cyan(heading))}`);
  console.log(c.gray(dividerLine(cols)));
  if (result.sourceRelPath) {
    console.log(`  ${c.bold('Source:')} ${cleanSingleLine(result.sourceRelPath)}`);
  }
  if (result.pulledFrom) {
    console.log(`  ${c.bold('Pulled from:')} ${c.cyan(cleanSingleLine(result.pulledFrom))}`);
  }
  if (isMcp && Array.isArray(result.syncedServers)) {
    const srvSummary =
      result.syncedServers.length > 0
        ? result.syncedServers.map((s) => cleanSingleLine(s)).join(', ')
        : 'none';
    console.log(`  ${c.bold('Safe servers:')} ${result.syncedServers.length} (${c.gray(srvSummary)})`);
  }
  console.log('');

  if (isMcp && Array.isArray(result.refusedServers) && result.refusedServers.length > 0) {
    for (const ref of result.refusedServers) {
      for (const line of wrapIndentedText(cleanSingleLine(ref.warning), cols, {
        indent: 2,
        continuationIndent: 4,
        prefix: `${c.bold(c.yellow('[SECRET REFUSED]'))} `,
      })) {
        console.log(line);
      }
    }
    console.log('');
  }

  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    for (const warn of result.warnings) {
      for (const line of wrapIndentedText(cleanSingleLine(warn), cols, {
        indent: 2,
        continuationIndent: 4,
        prefix: `${c.bold(c.yellow('[WARN]'))} `,
      })) {
        console.log(line);
      }
    }
    console.log('');
  }

  if (result.canonicalUpdated && result.canonicalDiff && Array.isArray(result.canonicalDiff.unifiedLines)) {
    const canonBadge = result.dryRun ? c.cyan('[would-pull-canonical]') : c.cyan('[pulled-canonical]');
    console.log(`  ${canonBadge} ${c.bold(cleanSingleLine(result.sourceRelPath || 'source'))}`);
    if (result.dryRun) {
      for (const diffLine of result.canonicalDiff.unifiedLines.slice(0, 60)) {
        console.log(`      ${formatDiffLineForTerminal(diffLine)}`);
      }
      if (result.canonicalDiff.truncated) {
        console.log(`      ${c.yellow(cleanSingleLine(result.canonicalDiff.warning || 'This diff preview is truncated.'))}`);
      }
    }
    console.log('');
  }

  if (Array.isArray(result.operations) && result.operations.length > 0) {
    for (const op of result.operations) {
      const actionLabel = op.appliedAction || op.status;
      let badge;
      if (actionLabel === 'created' || actionLabel === 'create') badge = c.green(`[${actionLabel}]`);
      else if (actionLabel === 'updated' || actionLabel === 'update') badge = c.cyan(`[${actionLabel}]`);
      else if (actionLabel === 'pulled') badge = c.cyan(`[${actionLabel}]`);
      else if (actionLabel === 'overwritten') badge = c.yellow(`[${actionLabel}]`);
      else if (actionLabel === 'kept-local') badge = c.yellow(`[${actionLabel}]`);
      else if (actionLabel === 'conflict') badge = c.red('[DRIFT CONFLICT]');
      else if (actionLabel === 'error') badge = c.red('[error]');
      else badge = c.gray(`[${actionLabel}]`);

      console.log(`  ${badge} ${c.bold(cleanSingleLine(op.relPath))} ${c.gray(`(${cleanSingleLine(op.label)})`)}`);

      const showDiff =
        op.diff &&
        Array.isArray(op.diff.unifiedLines) &&
        op.diff.unifiedLines.length > 0 &&
        (result.dryRun || op.status === 'conflict');
      if (showDiff) {
        for (const diffLine of op.diff.unifiedLines.slice(0, 60)) {
          console.log(`      ${formatDiffLineForTerminal(diffLine)}`);
        }
        if (op.diff.unifiedLines.length > 60) {
          console.log(`      ${c.gray(`... (${op.diff.unifiedLines.length - 60} more diff line(s))`)}`);
        }
        if (op.diff.truncated) {
          console.log(`      ${c.yellow(cleanSingleLine(op.diff.warning || 'This diff preview is truncated.'))}`);
        }
      }
    }
    console.log('');
  }

  if (!isMcp && Array.isArray(result.orphans) && result.orphans.length > 0) {
    for (const o of result.orphans) {
      const action = o.appliedAction || (result.prune && o.pruneAction === 'conflict' ? 'prune-conflict' : 'not-selected');
      const badge =
        action === 'prune-conflict' ? c.red(`[${action}]`) : action === 'not-selected' ? c.gray(`[${action}]`) : c.yellow(`[${action}]`);
      const why = o.error ? `: ${cleanSingleLine(o.error)}` : o.reason ? ` · ${cleanSingleLine(o.reason)}` : '';
      console.log(`  ${badge} ${c.bold(cleanSingleLine(o.relPath))} ${c.gray(`(${cleanSingleLine(o.label)}${why})`)}`);
    }
    console.log('');
  }

  if (!isMcp && Array.isArray(result.skippedTargets) && result.skippedTargets.length > 0) {
    const names = result.skippedTargets.map((s) => cleanSingleLine(s.targetId)).join(', ');
    for (const line of wrapIndentedText(`Skipped (harness not installed): ${names}. Pass --all or --targets <list> to include them.`, cols, {
      indent: 2,
      continuationIndent: 4,
    })) {
      console.log(c.gray(line));
    }
    console.log('');
  }

  if (!isMcp && Array.isArray(result.legacyFiles) && result.legacyFiles.length > 0) {
    for (const leg of result.legacyFiles) {
      for (const line of wrapIndentedText(cleanSingleLine(leg.message), cols, {
        indent: 2,
        continuationIndent: 4,
        prefix: `${c.bold(c.yellow('[LEGACY]'))} `,
      })) {
        console.log(line);
      }
    }
    console.log('');
  }

  if (result.backup && result.backup.snapshotId) {
    console.log(
      `  ${c.gray(`Backup snapshot: ${cleanSingleLine(result.backup.snapshotId)} (${result.backup.backedUpCount} file(s))`)}`
    );
  }
  if (result.dryRun) {
    console.log(`  ${c.gray('Dry-run only — no files were modified.')}\n`);
  } else {
    console.log('');
  }

  if (!result.ok) {
    const hint =
      result.code === 'DRIFT_CONFLICT'
        ? 'Re-run with `--on-drift keep-local`, `--on-drift pull`, or `--on-drift overwrite`.'
        : result.code === 'SOURCE_NOT_FOUND'
          ? isMcp
            ? 'Create `hm.mcp.json` or `.mcp.json`, or pass `--source <path>`.'
            : 'Create `AGENTS.md` in your project root or pass `--source <path>`.'
          : null;
    throw new CliError(result.error || `${heading} failed.`, {
      exitCode: Number.isInteger(result.exitCode) ? result.exitCode : 1,
      code: result.code || 'SYNC_FAILED',
      hint,
    });
  }
}

/**
 * @param {any} ctx
 * @param {{ scanInstalledRulesTargetIds?: (o: { signal?: AbortSignal | null }) => Promise<{ targetIds: string[], scanFailed: boolean }> }} [deps]
 */
export async function cmdRules(ctx, deps = {}) {
  const { flags, cliCwd, positional } = ctx;
  const subaction = typeof positional?.[0] === 'string' ? positional[0].toLowerCase() : null;
  const targetCwd = resolveValidatedCliCwd(flags, cliCwd);

  if (subaction === 'sync') {
    if (positional.length > 1) {
      const extra = cleanSingleLine(positional[1]);
      throw new CliError(`Unexpected positional argument "${extra}" for \`hm rules sync\`.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Use \`hm rules sync --targets ${extra}\` to select specific targets.`,
      });
    }
    if (flags.has('--plain')) {
      throw new CliError('Conflicting option `--plain` cannot be used with `hm rules sync`.', {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Run `hm rules --plain` to list records, or `hm rules sync --json` for machine-readable sync results.',
      });
    }
    if (flags.has('--budget')) {
      throw new CliError('Conflicting option `--budget` cannot be used with `hm rules sync`.', {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Run `hm rules --budget` to audit context budget, or `hm rules sync` to synchronize rules.',
      });
    }
    const wantsAll = flags.has('--all');
    if (wantsAll && ctx.cliTargets != null) {
      throw new CliError('Conflicting options `--all` and `--targets` cannot be used together.', {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Run `hm rules sync --all` for every target, or `hm rules sync --targets <list>` for specific ones.',
      });
    }
    // Harness discovery can miss an installed harness, so a delete never rests on it.
    if (flags.has('--prune') && !wantsAll && ctx.cliTargets == null) {
      throw new CliError('`--prune` needs `--targets <list>` or `--all`.', {
        exitCode: 2,
        code: 'PRUNE_REFUSED',
        hint: 'Run `hm rules sync --targets <list> --prune --dry-run` naming the harnesses to keep, or `hm rules sync --all --prune --dry-run`.',
      });
    }
    const { syncRules, parseInteractiveDriftAnswer, scanInstalledRulesTargetIds } = await import('../sync/index.js');
    const resolveDrift = createInteractiveSyncDriftResolver(ctx, parseInteractiveDriftAnswer);
    // #634: without `--targets`/`--all`, sync only the targets whose harness is installed.
    const scanInstalled = deps.scanInstalledRulesTargetIds || scanInstalledRulesTargetIds;
    const installed =
      wantsAll || ctx.cliTargets != null ? null : await scanInstalled({ signal: ctx.signal || null });
    const result = await syncRules({
      projectRoot: targetCwd || process.cwd(),
      sourcePath: ctx.cliSource || null,
      targets: wantsAll ? 'all' : (ctx.cliTargets ?? null),
      installedTargetIds: installed ? installed.targetIds : null,
      installedScanFailed: Boolean(installed?.scanFailed),
      prune: flags.has('--prune'),
      dryRun: isDryRun(ctx),
      onDrift: ctx.cliOnDrift || null,
      noInput: Boolean(ctx.noInput),
      diffWidth: resolveCliColumns(),
      ascii: Boolean(ctx.asciiMode),
      signal: ctx.signal || null,
      resolveDrift,
    });
    renderSyncOutcome('rules', result, ctx);
    return;
  }

  if (subaction) {
    throw new CliError(`Unknown \`hm rules\` subcommand "${cleanSingleLine(positional[0])}".`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Use `hm rules`, `hm rules --budget`, or `hm rules sync`.',
    });
  }

  assertNoSyncOnlyFlagsWithoutSync(flags, 'rules');

  if (flags.has('--budget') && flags.has('--effective')) {
    throw new CliError('Conflicting options `--budget` and `--effective` cannot be used together.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Run either `hm rules --budget` or `hm rules --effective`.',
    });
  }

  if (flags.has('--effective')) {
    const { resolveEffectiveRules } = await import('../rules-effective.js');
    const effective = resolveEffectiveRules(targetCwd ? { cwd: targetCwd } : {});
    if (flags.has('--json')) {
      console.log(JSON.stringify(effective, null, 2));
      return;
    }
    if (isPlainMode(ctx)) {
      const rows = [];
      for (const h of effective.harnesses || []) {
        for (const f of h.files || []) {
          rows.push([
            h.harnessId || h.harness || null,
            f.status || null,
            f.scope || null,
            f.bytes ?? 0,
            f.displayPath || f.relPath || null,
          ]);
        }
      }
      writePlainRecords(rows);
      return;
    }
    const cols = resolveCliColumns();
    console.log(`\n${c.bold(c.cyan('Effective Agent Instruction Precedence'))}\n`);
    for (const line of wrapIndentedText(cleanSingleLine(effective.cwd), cols, {
      indent: 2,
      continuationIndent: 4,
      prefix: `${c.gray('Target:')} `,
      preserveWhitespace: true,
    })) {
      console.log(line);
    }
    if (effective.gitRoot) {
      for (const line of wrapIndentedText(cleanSingleLine(effective.gitRoot), cols, {
        indent: 2,
        continuationIndent: 4,
        prefix: `${c.gray('Repo:  ')} `,
        preserveWhitespace: true,
      })) {
        console.log(line);
      }
    }
    console.log('');

    const effCols = allocateColumnWidths(
      cols,
      [
        { key: 'harness', min: 10, max: 18, weight: 0.7 },
        { key: 'status', min: 8, max: 12, weight: 0.4 },
        { key: 'scope', min: 8, max: 11, weight: 0.3 },
        { key: 'size', min: 9, max: 14, weight: 0.4 },
        { key: 'path', min: 14, flex: true, weight: 2.2 },
      ],
      2,
      1
    );
    console.log(
      formatTableRow(
        [c.bold('HARNESS'), c.bold('STATUS'), c.bold('SCOPE'), c.bold('SIZE'), c.bold('FILE')],
        effCols,
        2,
        1
      )
    );
    console.log(c.gray(dividerLine(cols)));
    for (const h of effective.harnesses) {
      if (!h.hasFiles) {
        console.log(
          formatTableRow(
            [c.gray(cleanSingleLine(h.harness)), c.gray('none'), c.gray('-'), c.gray('-'), c.gray('(no instruction files)')],
            effCols,
            2,
            1
          )
        );
        continue;
      }
      for (const f of h.files) {
        const isWin = f.status === 'winning';
        const isAdd = f.status === 'additive';
        const isCond = f.status === 'conditional';
        const statusCell = isWin
          ? c.green('winning')
          : isAdd
            ? c.cyan('additive')
            : isCond
              ? c.gray('conditional')
              : c.yellow('shadowed');
        const scopeCell = f.scope === 'global' ? c.cyan('global') : f.scope === 'cwd' ? c.green('cwd') : c.gray(f.scope);
        const sizeCell = `${f.lines}L/${f.chars}c`;
        const nameCell = isWin || isAdd ? c.cyan(cleanSingleLine(h.harness)) : c.gray(cleanSingleLine(h.harness));
        const pathCell = isWin || isAdd ? cleanSingleLine(f.displayPath) : c.gray(cleanSingleLine(f.displayPath));
        console.log(
          formatTableRow([nameCell, statusCell, scopeCell, c.gray(sizeCell), pathCell], effCols, 2, 1)
        );
        for (const rLine of wrapIndentedText(cleanSingleLine(f.reason), cols, {
          indent: 4,
          continuationIndent: 6,
          style: f.status === 'shadowed' ? c.yellow : c.gray,
        })) {
          console.log(rLine);
        }
      }
    }
    console.log('');
    for (const line of wrapSegments(
      [
        `${c.bold(`${effective.summary.harnessesWithFiles}/${effective.summary.harnessesChecked} harness(es)`)} active`,
        `${effective.summary.winningFiles} winning`,
        `${effective.summary.additiveFiles} additive`,
        `${effective.summary.conditionalFiles} conditional`,
        `${effective.summary.shadowedFiles} shadowed`,
      ],
      cols,
      { indent: 2, continuationIndent: 4, sep: ' · ' }
    )) {
      console.log(line);
    }
    console.log('');
    return;
  }

  if (flags.has('--budget')) {
    const [{ auditRulesBudget }, { formatBytes }] = await Promise.all([
      import('../ecosystem/rules.js'),
      import('../updater.js'),
    ]);
    const budget = auditRulesBudget(targetCwd ? { cwd: targetCwd } : {});
    if (flags.has('--json')) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...budget }, null, 2));
      return;
    }
    if (isPlainMode(ctx)) {
      writePlainRecords(
        (budget.harnesses || []).map((h) => [
          h.harness || null,
          h.totalFiles ?? 0,
          h.totalLines ?? 0,
          h.totalBytes ?? 0,
          h.estimatedTokens ?? 0,
          h.status || 'ok',
        ])
      );
      return;
    }
    const cols = resolveCliColumns();
    console.log(`\n${c.bold(c.cyan('Agent Rules Startup Context Budget'))}\n`);
    if (budget.harnesses.length === 0) {
      for (const line of wrapIndentedText(
        'No global or workspace startup rules/instruction files detected.',
        cols,
        { indent: 2, continuationIndent: 2, style: c.gray }
      )) {
        console.log(line);
      }
      console.log('');
      return;
    }

    const budgetCols = allocateColumnWidths(
      cols,
      [
        { key: 'harness', min: 10, max: 22, flex: true, weight: 1.5 },
        { key: 'files', min: 5, max: 6, weight: 0.2 },
        { key: 'lines', min: 5, max: 7, weight: 0.3 },
        { key: 'size', min: 6, max: 9, weight: 0.3 },
        { key: 'tokens', min: 7, max: 10, weight: 0.4 },
        { key: 'status', min: 6, max: 8, weight: 0.3 },
      ],
      2,
      1
    );
    console.log(
      formatTableRow(
        [c.bold('HARNESS'), c.bold('FILES'), c.bold('LINES'), c.bold('SIZE'), c.bold('~TOKENS'), c.bold('STATUS')],
        budgetCols,
        2,
        1
      )
    );
    console.log(c.gray(dividerLine(cols)));
    for (const h of budget.harnesses) {
      const statusCell =
        h.status === 'error'
          ? c.red('high')
          : h.status === 'warn'
            ? c.yellow('warn')
            : c.green('ok');
      console.log(
        formatTableRow(
          [
            c.cyan(cleanSingleLine(h.harness)),
            String(h.totalFiles),
            String(h.totalLines),
            formatBytes(h.totalBytes),
            `~${h.estimatedTokens}`,
            statusCell,
          ],
          budgetCols,
          2,
          1
        )
      );
      for (const f of h.files) {
        const tags = [];
        if (f.scope === 'global') tags.push('global');
        else if (f.scope === 'ancestor') tags.push('ancestor');
        else if (f.scope === 'import') tags.push(f.importedFrom ? `import<-${f.importedFrom}` : 'import');
        if (f.alwaysApply) tags.push('alwaysApply');
        if (f.deprecated) tags.push('deprecated');
        const tagStr = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
        const lineText = `${cleanSingleLine(f.fileName)}${tagStr} (${f.lines}L, ${formatBytes(f.bytes)}, ~${f.estimatedTokens} tok)`;
        for (const l of wrapIndentedText(lineText, cols, {
          indent: 4,
          continuationIndent: 6,
          style: f.deprecated ? c.yellow : c.gray,
        })) {
          console.log(l);
        }
      }
    }

    if (budget.deprecatedRules.length > 0) {
      console.log('');
      for (const dep of budget.deprecatedRules) {
        for (const l of wrapIndentedText(cleanSingleLine(`${dep.fileName}: ${dep.message}`), cols, {
          indent: 2,
          continuationIndent: 4,
          prefix: `${c.bold(c.yellow('[DEPRECATED]'))} `,
        })) {
          console.log(l);
        }
      }
    }

    if (budget.duplicateParagraphs.length > 0) {
      console.log('');
      for (const l of wrapIndentedText(
        `${budget.duplicateParagraphs.length} duplicated paragraph(s) across instruction files:`,
        cols,
        { indent: 2, continuationIndent: 4, prefix: `${c.bold(c.yellow('[DUPLICATES]'))} ` }
      )) {
        console.log(l);
      }
      for (const dup of budget.duplicateParagraphs.slice(0, 6)) {
        const scopeTag = dup.crossScope ? 'global/project' : 'multi-file';
        for (const l of wrapIndentedText(
          `~${dup.estimatedTokens} tok (${scopeTag}) in ${dup.files.length} files — "${cleanSingleLine(dup.preview)}"`,
          cols,
          { indent: 4, continuationIndent: 6, style: c.gray }
        )) {
          console.log(l);
        }
      }
    }

    console.log('');
    for (const line of wrapSegments(
      [
        `${c.bold(`${budget.totals.uniqueFiles} unique file(s)`)}`,
        `${budget.totals.totalLines} lines`,
        formatBytes(budget.totals.totalBytes),
        `peak ~${budget.totals.maxHarnessTokens} tok`,
        c.gray(`(warn >= ${budget.thresholds.warnTokens}, high >= ${budget.thresholds.errorTokens})`),
      ],
      cols,
      { indent: 2, continuationIndent: 4, sep: ' · ' }
    )) {
      console.log(line);
    }
    console.log('');
    return;
  }

  const [{ scanRulesFiles }, { formatBytes }] = await Promise.all([
    import('../ecosystem/rules.js'),
    import('../updater.js'),
  ]);
  const rules = scanRulesFiles(targetCwd ? { cwd: targetCwd } : {});
  if (flags.has('--json')) {
    console.log(JSON.stringify(rules, null, 2));
    return;
  }
  if (isPlainMode(ctx)) {
    writePlainRecords(
      rules.map((r) => [
        r.fileName || null,
        r.harnessId || r.harness || null,
        r.isLocal ? 'local' : r.scope || null,
        r.deprecated ? 'deprecated' : r.duplicateStatus || 'ok',
        r.path || null,
      ])
    );
    return;
  }
  const cols = resolveCliColumns();
  console.log(`\n${c.bold(c.cyan('Agent Rules & Instructions'))}\n`);
  if (rules.length === 0) {
    for (const line of wrapIndentedText(
      'No global or workspace rules/instruction files detected (CLAUDE.md, AGENTS.md, GEMINI.md, .cursor/rules/*.mdc, copilot-instructions.md, .windsurfrules, .clinerules, etc.).',
      cols,
      { indent: 2, continuationIndent: 2, style: c.gray }
    )) {
      console.log(line);
    }
    console.log('');
    return;
  }
  const rulesCols = allocateColumnWidths(
    cols,
    [
      { key: 'file', min: 10, max: 24, weight: 0.9 },
      { key: 'scope', min: 7, max: 10, weight: 0.3 },
      { key: 'harness', min: 10, max: 22, weight: 0.9 },
      { key: 'size', min: 6, max: 9, weight: 0.3 },
      { key: 'modified', min: 8, max: 11, weight: 0.3 },
      { key: 'path', min: 10, flex: true, weight: 2.2 },
    ],
    2,
    1
  );
  console.log(
    formatTableRow(
      [c.bold('FILE'), c.bold('SCOPE'), c.bold('HARNESS'), c.bold('SIZE'), c.bold('MODIFIED'), c.bold('PATH')],
      rulesCols,
      2,
      1
    )
  );
  console.log(c.gray(dividerLine(cols)));
  for (const r of rules) {
    const safeFile = cleanSingleLine(r.fileName || '—');
    const scopeStr = r.isLocal
      ? c.yellow('local')
      : r.scope === 'workspace'
        ? c.green('workspace')
        : c.cyan('global');
    const tags = [];
    if (r.deprecated) tags.push('deprecated');
    if (r.format === 'cursor-mdc') {
      if (r.alwaysApply) tags.push('always');
      else if (Array.isArray(r.globs) && r.globs.length > 0) tags.push(`globs:${r.globs.length}`);
    }
    const harnessBase = cleanSingleLine(r.harness || r.harnessId || '—');
    const harnessDisplay = tags.length > 0 ? `${harnessBase} [${tags.join(',')}]` : harnessBase;
    const sizeStr = formatBytes(r.sizeBytes || 0);
    const modDate = typeof r.modifiedAt === 'string' && r.modifiedAt.length >= 10 ? r.modifiedAt.slice(0, 10) : '—';
    const safePath = cleanSingleLine(r.path || '');
    console.log(
      formatTableRow(
        [
          r.deprecated ? c.yellow(safeFile) : c.cyan(safeFile),
          scopeStr,
          r.deprecated ? c.yellow(harnessDisplay) : harnessDisplay,
          sizeStr,
          c.gray(modDate),
          c.gray(safePath),
        ],
        rulesCols,
        2,
        1
      )
    );
  }
  const globalCount = rules.filter((r) => r.scope === 'global').length;
  const workspaceCount = rules.filter((r) => r.scope === 'workspace').length;
  const deprecatedCount = rules.filter((r) => r.deprecated).length;
  console.log('');
  for (const line of wrapSegments(
    [
      `${c.bold(`${rules.length} rule file(s)`)} detected (${globalCount} global, ${workspaceCount} workspace)`,
      ...(deprecatedCount > 0 ? [c.yellow(`${deprecatedCount} deprecated`)] : []),
      c.gray('(Run `hm rules --budget` for token budget or `hm rules --effective` for precedence.)'),
    ],
    cols,
    { indent: 2, continuationIndent: 4, sep: ' · ' }
  )) {
    console.log(line);
  }
  console.log('');
}

export async function cmdMcp(ctx) {
  const { flags, cliCwd, positional } = ctx;
  const subaction = typeof positional?.[0] === 'string' ? positional[0].toLowerCase() : null;

  if (subaction === 'sync') {
    if (positional.length > 1) {
      const extra = cleanSingleLine(positional[1]);
      throw new CliError(`Unexpected positional argument "${extra}" for \`hm mcp sync\`.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Use \`hm mcp sync --targets ${extra}\` to select specific targets.`,
      });
    }
    if (flags.has('--plain')) {
      throw new CliError('Conflicting option `--plain` cannot be used with `hm mcp sync`.', {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Run `hm mcp --plain` to list records, or `hm mcp sync --json` for machine-readable sync results.',
      });
    }
    if (flags.has('--grouped')) {
      throw new CliError('Conflicting option `--grouped` cannot be used with `hm mcp sync`.', {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Run `hm mcp --grouped` for the sync matrix, or `hm mcp sync` to synchronize MCP configs.',
      });
    }
    const targetCwd = resolveValidatedCliCwd(flags, cliCwd);
    const { syncMcpConfigs, parseInteractiveDriftAnswer } = await import('../sync/index.js');
    const resolveDrift = createInteractiveSyncDriftResolver(ctx, parseInteractiveDriftAnswer);
    const result = await syncMcpConfigs({
      projectRoot: targetCwd || process.cwd(),
      sourcePath: ctx.cliSource || null,
      targets: ctx.cliTargets ?? null,
      dryRun: isDryRun(ctx),
      onDrift: ctx.cliOnDrift || null,
      noInput: Boolean(ctx.noInput),
      diffWidth: resolveCliColumns(),
      ascii: Boolean(ctx.asciiMode),
      signal: ctx.signal || null,
      resolveDrift,
    });
    renderSyncOutcome('mcp', result, ctx);
    return;
  }

  if (subaction) {
    throw new CliError(`Unknown \`hm mcp\` subcommand "${cleanSingleLine(positional[0])}".`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Use `hm mcp`, `hm mcp --grouped`, or `hm mcp sync`.',
    });
  }

  assertNoSyncOnlyFlagsWithoutSync(flags, 'mcp');
  if (flags.has('--cwd')) {
    throw new CliError('Option `--cwd` is only valid with `hm mcp sync`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Run `hm mcp sync --cwd <dir>` to target a specific project directory.',
    });
  }

  const { scanHarnessConfigsAndMcps, groupMcpServers } = await import('../ecosystem/mcp.js');
  const { mcpServers, mcpGroups } = scanHarnessConfigsAndMcps();
  if (flags.has('--grouped')) {
    const groups = Array.isArray(mcpGroups) ? mcpGroups : groupMcpServers(mcpServers);
    if (flags.has('--json')) {
      console.log(JSON.stringify(groups, null, 2));
      return;
    }
    if (isPlainMode(ctx)) {
      writePlainRecords(
        groups.map((g) => {
          const entries = Array.isArray(g.entries) ? g.entries : [];
          return [
            g.displayName || g.canonicalName || 'unknown',
            g.transport || 'stdio',
            g.status || 'ok',
            uniqueCsv(g.harnesses || []),
            uniqueCsv(entries.map((e) => e.configPath || e.source)),
            uniqueCsv(entries.map((e) => redactMcpCommandOrUrl(e.target || e.url || e.command || ''))),
          ];
        })
      );
      return;
    }
    const cols = resolveCliColumns();
    console.log(`\n${c.bold(c.cyan('MCP Cross-Harness Sync Matrix'))}\n`);
    if (groups.length === 0) {
      for (const line of wrapIndentedText('No MCP servers found in local harness configs.', cols, {
        indent: 2,
        continuationIndent: 2,
        style: c.gray,
      })) {
        console.log(line);
      }
      console.log('');
      return;
    }
    const mcpGroupedCols = allocateColumnWidths(
      cols,
      [
        { key: 'server', min: 10, max: 22, weight: 1 },
        { key: 'transport', min: 6, max: 10, weight: 0.4 },
        { key: 'status', min: 6, max: 10, weight: 0.4 },
        { key: 'configured', min: 10, max: 28, flex: true, weight: 1.5 },
        { key: 'missing', min: 8, flex: true, weight: 1.2 },
      ],
      2,
      2
    );
    console.log(
      formatTableRow(
        [c.bold('SERVER'), c.bold('TRANSPORT'), c.bold('STATUS'), c.bold('CONFIGURED'), c.bold('MISSING')],
        mcpGroupedCols,
        2,
        2
      )
    );
    console.log(c.gray(dividerLine(cols)));
    for (const g of groups) {
      const safeName = cleanSingleLine(g.displayName || g.canonicalName || 'unknown');
      const safeTransport = cleanSingleLine(g.transport || 'stdio');
      const statusStr =
        g.status === 'broken'
          ? c.red('broken')
          : g.status === 'mismatch'
            ? c.yellow('mismatch')
            : g.status === 'disabled'
              ? c.gray('disabled')
              : c.green('ok');
      const configuredStr = (g.harnesses || []).map((h) => cleanSingleLine(h)).join(', ') || '—';
      const missingStr = (g.missingHarnesses || []).map((h) => cleanSingleLine(h)).join(', ') || '—';
      const nameCol =
        g.status === 'broken'
          ? c.red(safeName)
          : g.status === 'mismatch'
            ? c.yellow(safeName)
            : g.status === 'disabled'
              ? c.gray(safeName)
              : c.cyan(safeName);
      console.log(
        formatTableRow(
          [
            nameCol,
            safeTransport,
            statusStr,
            configuredStr,
            missingStr === '—' ? c.gray('—') : c.yellow(missingStr),
          ],
          mcpGroupedCols,
          2,
          2
        )
      );
    }
    const issueGroups = groups.filter((g) => g.hasIssues).length;
    console.log('');
    for (const line of wrapSegments(
      [
        `${c.bold(`${groups.length} canonical MCP server(s)`)} (${mcpServers.length} total config entries)`,
        ...(issueGroups > 0 ? [c.yellow(`${issueGroups} with issue(s)`)] : []),
      ],
      cols,
      { indent: 2, continuationIndent: 4, sep: ' · ' }
    )) {
      console.log(line);
    }
    console.log('');
    return;
  }

  if (flags.has('--json')) {
    console.log(JSON.stringify(mcpServers, null, 2));
    return;
  }
  if (isPlainMode(ctx)) {
    writePlainRecords(
      mcpServers.map((s) => [
        s.name || 'unknown',
        s.transport || 'stdio',
        resolveMcpPlainStatus(s),
        s.harnessId || s.source || null,
        s.configPath || s.source || null,
        redactMcpCommandOrUrl(s.target || s.url || s.command || ''),
      ])
    );
    return;
  }
  const cols = resolveCliColumns();
  console.log(`\n${c.bold(c.cyan('Configured MCP Servers'))}\n`);
  if (mcpServers.length === 0) {
    for (const line of wrapIndentedText('No MCP servers found in local harness configs.', cols, {
      indent: 2,
      continuationIndent: 2,
      style: c.gray,
    })) {
      console.log(line);
    }
    console.log('');
    return;
  }
  const mcpCols = allocateColumnWidths(
    cols,
    [
      { key: 'server', min: 10, max: 22, weight: 1 },
      { key: 'tool', min: 8, max: 16, weight: 0.7 },
      { key: 'type', min: 6, max: 9, weight: 0.3 },
      { key: 'target', min: 14, flex: true, weight: 2.5 },
    ],
    2,
    2
  );
  console.log(
    formatTableRow([c.bold('SERVER'), c.bold('TOOL'), c.bold('TYPE'), c.bold('TARGET')], mcpCols, 2, 2)
  );
  console.log(c.gray(dividerLine(cols)));
  for (const s of mcpServers) {
    const safeName = cleanSingleLine(s.name || 'unknown');
    const safeSource = cleanSingleLine(s.source || '—');
    const safeTransport = cleanSingleLine(s.transport || 'stdio');
    const safeTarget = cleanSingleLine(s.target || '—');
    const isDisabled = Boolean(s.disabled === true || s.enabled === false || s.status === 'disabled');
    const nameCol = s.broken ? c.red(safeName) : isDisabled ? c.gray(safeName) : c.cyan(safeName);
    const brokenLabel = s.urlMissing ? ' [missing url]' : ' [missing bin]';
    const sharedNote = s.sharedCount > 1 ? c.gray(` (${s.sharedCount}x)`) : '';
    const note = s.broken
      ? c.red(brokenLabel)
      : isDisabled
        ? `${c.gray(' [disabled]')}${sharedNote}`
        : sharedNote;
    const targetColWidth = mcpCols[3] || 0;
    const noteW = visibleLength(note);
    const fitsInline = noteW === 0 || targetColWidth > noteW + 4;
    const targetCell =
      noteW > 0 && fitsInline
        ? `${c.gray(truncateCell(safeTarget, targetColWidth - noteW))}${note}`
        : c.gray(safeTarget);
    console.log(
      formatTableRow([nameCol, safeSource, safeTransport, targetCell], mcpCols, 2, 2)
    );
    if (!fitsInline && note.trim()) {
      console.log(`    ${truncateCell(note.trim(), Math.max(1, cols - 4))}`);
    }
  }
  console.log('');
  for (const line of wrapSegments(
    [
      `${c.bold(`${mcpServers.length} MCP server entry(ies)`)} across local configs.`,
      c.gray(`(Run ${c.bold('hm mcp --grouped')} for cross-harness sync matrix.)`),
    ],
    cols,
    { indent: 2, continuationIndent: 4, sep: ' ' }
  )) {
    console.log(line);
  }
  console.log('');
}

export async function cmdHooks(ctx) {
  const { flags } = ctx;
  const { scanHooksAndPlugins } = await import('../ecosystem/hooks.js');
  const hooks = scanHooksAndPlugins();
  if (flags.has('--json')) {
    console.log(JSON.stringify(hooks, null, 2));
    return;
  }
  if (isPlainMode(ctx)) {
    writePlainRecords(
      hooks.map((h) => [
        h.name || h.event || h.kind || null,
        h.event && h.event !== h.kind ? `${h.kind || 'hook'}:${h.event}` : h.kind || h.event || null,
        h.harness || null,
        h.scope || 'Global',
        h.broken ? 'broken' : h.enabled === false ? 'disabled' : 'ok',
        h.issue || h.command || h.path || null,
      ])
    );
    return;
  }
  const cols = resolveCliColumns();
  console.log(`\n${c.bold(c.cyan('Harness Hooks, Plugins & Custom Commands'))}\n`);
  if (hooks.length === 0) {
    for (const line of wrapIndentedText(
      'No hooks, plugins, custom commands, or agent configs detected across Claude, Antigravity, OpenCode, Codex, Cursor, Hermes, or Gemini.',
      cols,
      { indent: 2, continuationIndent: 2, style: c.gray }
    )) {
      console.log(line);
    }
    console.log('');
    return;
  }
  const hooksCols = allocateColumnWidths(
    cols,
    [
      { key: 'name', min: 10, max: 24, weight: 1.2 },
      { key: 'kind', min: 10, max: 20, weight: 1 },
      { key: 'harness', min: 8, max: 14, weight: 0.6 },
      { key: 'scope', min: 7, max: 10, weight: 0.3 },
      { key: 'status', min: 6, max: 10, weight: 0.3 },
      { key: 'target', min: 10, flex: true, weight: 2 },
    ],
    2,
    1
  );
  console.log(
    formatTableRow(
      [
        c.bold('NAME'),
        c.bold('KIND / EVENT'),
        c.bold('HARNESS'),
        c.bold('SCOPE'),
        c.bold('STATUS'),
        c.bold('TARGET / PATH'),
      ],
      hooksCols,
      2,
      1
    )
  );
  console.log(c.gray(dividerLine(cols)));
  let brokenCount = 0;
  for (const h of hooks) {
    if (h.broken) brokenCount++;
    const safeName = cleanSingleLine(h.name || h.event || 'hook');
    const safeKind = cleanSingleLine(h.event && h.event !== h.kind ? `${h.kind || 'hook'} · ${h.event}` : h.kind || 'hook');
    const safeHarness = cleanSingleLine(h.harness || '—');
    const safeScope = cleanSingleLine(h.scope || 'Global');
    const statusCell = h.broken
      ? c.red('broken')
      : h.enabled === false
        ? c.gray('disabled')
        : c.green('ok');
    const target = cleanSingleLine(h.issue || h.command || h.path || '—');
    console.log(
      formatTableRow(
        [
          h.broken ? c.red(safeName) : c.cyan(safeName),
          c.gray(safeKind),
          safeHarness,
          safeScope === 'Workspace' ? c.green(safeScope) : c.cyan(safeScope),
          statusCell,
          h.broken ? c.red(target) : c.gray(target),
        ],
        hooksCols,
        2,
        1
      )
    );
  }
  console.log(
    `\n  ${c.bold(`${hooks.length} item(s)`)} detected` +
      (brokenCount > 0 ? ` (${c.red(`${brokenCount} broken`)})` : '') +
      '.\n'
  );
}

/**
 * Resolve one skill by name or query, or throw `AMBIGUOUS_SKILL` / `NOT_FOUND` (exit 1).
 *
 * @param {any[]} skills
 * @param {string} query
 * @param {(skills: any[], query: string) => any} resolveSkillByQuery
 */
function resolveSkillOrThrow(skills, query, resolveSkillByQuery) {
  const resolved = resolveSkillByQuery(skills, query);
  if (resolved.ok) return resolved.skill;
  if (resolved.ambiguous) {
    const candidates = resolved.matches.map((sk) => sk.name || sk.id).filter(Boolean);
    const safeCandidates = candidates.map((name) => cleanSingleLine(name)).join(', ');
    throw new CliError(
      `Skill query "${cleanSingleLine(query)}" is ambiguous (${candidates.length} matches): ${safeCandidates}.`,
      {
        exitCode: 1,
        code: 'AMBIGUOUS_SKILL',
        hint: 'Specify an exact skill name.',
        details: { ambiguous: true, query, candidates, skill: null },
      }
    );
  }
  throw new CliError(`Skill "${cleanSingleLine(query)}" not found.`, {
    exitCode: 1,
    code: 'NOT_FOUND',
    hint: "Run 'hm skills' to list installed skills.",
    details: { skill: null },
  });
}

const SKILLS_SYNC_ONLY_FLAGS = ['--all', '--strategy', '--source', '--dry-run', '-n', '--yes', '-y'];

/** Statuses that leave a requested skill drifted and make `hm skills sync` exit 1. */
const SKILL_SYNC_INCOMPLETE = new Set(['failed', 'partial', 'needs-source']);

/**
 * Validate `hm skills sync` arguments; returns the skill query (or null for `--all`).
 *
 * @param {any} ctx
 * @returns {string | null}
 */
function validateSkillsSyncArgs(ctx) {
  const { flags, positional } = ctx;
  for (const f of ['--plain', '--diff', '--budget', '--strict', '--cwd']) {
    if (flags.has(f)) {
      throw new CliError(`Conflicting option \`${f}\` cannot be used with \`hm skills sync\`.`, {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Run `hm skills sync <name> --dry-run` to preview, or `hm skills sync --all --json` for machine-readable results.',
      });
    }
  }
  if (positional.length > 2) {
    throw new CliError(`Unexpected argument "${cleanSingleLine(positional[2])}": \`hm skills sync\` takes one skill name.`, {
      exitCode: 2,
      code: 'UNEXPECTED_ARG',
      hint: 'Run `hm skills sync <name>` for one skill, or `hm skills sync --all` for every drifted skill.',
    });
  }
  const name = typeof positional[1] === 'string' && positional[1].trim() ? positional[1].trim() : null;
  const all = flags.has('--all');
  if (name && all) {
    throw new CliError('Conflicting arguments: pass a skill name or `--all`, not both.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: `Run \`hm skills sync ${cleanSingleLine(name)}\` or \`hm skills sync --all\`.`,
    });
  }
  if (!name && !all) {
    throw new CliError('`hm skills sync` needs a skill name or `--all`.', {
      exitCode: 2,
      code: 'MISSING_ARG',
      hint: 'Run `hm skills sync <name>` for one skill, or `hm skills sync --all --dry-run` to preview every drifted skill.',
    });
  }
  return name;
}

/**
 * The JSON/text record for one skill in `hm skills sync`.
 *
 * @param {string} name
 * @param {string} status
 * @param {any} [plan]
 * @param {{ reason?: string | null, error?: string | null, hint?: string | null, includeDiff?: boolean }} [extra]
 */
function skillSyncRecord(name, status, plan = null, extra = {}) {
  const targets = Array.isArray(plan?.targets)
    ? plan.targets.map((t) => ({
        path: t.path,
        scope: t.scope,
        scopeId: t.scopeId,
        version: t.version ?? null,
        identical: Boolean(t.identical),
        olderVersion: Boolean(t.olderVersion),
      }))
    : [];
  const reason = extra.reason ?? plan?.reason ?? null;
  const error = extra.error ?? plan?.error ?? null;
  return {
    name,
    status,
    canonical: plan?.canonical || null,
    targets,
    copies: Array.isArray(plan?.copies) ? plan.copies : [],
    ...(reason ? { reason } : {}),
    ...(error ? { error } : {}),
    ...(plan?.code && status === 'failed' ? { code: plan.code } : {}),
    ...(extra.hint ? { hint: extra.hint } : {}),
    ...(Array.isArray(plan?.warnings) && plan.warnings.length ? { warnings: plan.warnings } : {}),
    ...(extra.includeDiff && plan?.diffText ? { diffText: plan.diffText } : {}),
    // Text-mode only; stripped from JSON.
    _plan: plan,
  };
}

function needsSourceHint(name, plan) {
  const scopes = [...new Set((plan?.copies || []).filter((cp) => cp.trusted).map((cp) => cp.scopeId).filter(Boolean))];
  const safe = /^[A-Za-z0-9._-]+$/.test(name) ? name : '<name>';
  return `Re-run with \`hm skills sync ${safe} --source <scope>\`${scopes.length ? ` (scopes: ${scopes.join(', ')})` : ''}.`;
}

const SKILL_SYNC_BADGES = {
  planned: (t) => c.cyan(t),
  applied: (t) => c.green(t),
  noop: (t) => c.gray(t),
  pinned: (t) => c.gray(t),
  skipped: (t) => c.yellow(t),
  'needs-source': (t) => c.yellow(t),
  partial: (t) => c.red(t),
  failed: (t) => c.red(t),
};

/**
 * Print a plan's preview and diff lines (stdout, or stderr for prompts).
 *
 * @param {any} plan
 * @param {(line: string) => void} write
 */
function writeSkillPlanPreview(plan, write) {
  for (const line of plan?.previewLines || []) write(`      ${c.gray(cleanSingleLine(line))}`);
  const diffLines = Array.isArray(plan?.diffLines) ? plan.diffLines : [];
  for (const line of diffLines.slice(0, 80)) write(`      ${formatDiffLineForTerminal(line)}`);
  if (diffLines.length > 80) write(`      ${c.gray(`... (${diffLines.length - 80} more diff line(s))`)}`);
}

function renderSkillSyncText(payload, cols) {
  console.log(`\n${c.bold(c.cyan(payload.dryRun ? 'Skill Sync (dry-run)' : 'Skill Sync'))}`);
  console.log(c.gray(dividerLine(cols)));
  console.log(`  ${c.bold('Strategy:')} ${payload.strategy}`);
  console.log('');
  if (payload.skills.length === 0) {
    console.log(`  ${c.gray('No drifted skills found. Nothing to sync.')}\n`);
    return;
  }
  for (const rec of payload.skills) {
    const badge = (SKILL_SYNC_BADGES[rec.status] || ((t) => t))(`[${rec.status}]`);
    console.log(`  ${badge} ${c.bold(cleanSingleLine(rec.name))}`);
    const plan = rec._plan;
    const detail = rec.error || (rec.status === 'applied' || rec.status === 'planned' ? plan?.summary : rec.reason);
    if (detail) {
      for (const line of wrapIndentedText(cleanSingleLine(detail), cols, { indent: 6, continuationIndent: 6, style: c.gray })) {
        console.log(line);
      }
    }
    if (payload.dryRun && (rec.status === 'planned' || rec.status === 'needs-source')) {
      writeSkillPlanPreview(plan, (line) => console.log(line));
    }
    for (const w of rec.warnings || []) {
      console.log(`      ${c.yellow('[WARN]')} ${cleanSingleLine(w)}`);
    }
    if (rec.hint && !String(detail || '').includes('--source')) console.log(`      ${c.yellow('Hint:')} ${cleanSingleLine(rec.hint)}`);
  }
  console.log('');
  if (payload.backupId) console.log(`  ${c.gray(`Backup snapshot: ${cleanSingleLine(payload.backupId)}`)}`);
  if (payload.dryRun) console.log(`  ${c.gray('Dry-run only: no files were modified.')}`);
  console.log('');
}

/**
 * `hm skills sync [<name>|--all]`: replace drifted skill copies with a link to, or a copy of,
 * the canonical copy behind one batch backup snapshot (#583).
 *
 * @param {any} ctx
 */
async function cmdSkillsSync(ctx) {
  const { flags } = ctx;
  const name = validateSkillsSyncArgs(ctx);
  const strategy = String(ctx.cliStrategy || 'link').trim().toLowerCase() === 'copy' ? 'copy' : 'link';
  const source = typeof ctx.cliSource === 'string' && ctx.cliSource.trim() ? ctx.cliSource.trim() : null;
  const dryRun = isDryRun(ctx);
  const jsonMode = Boolean(ctx.jsonMode || flags.has('--json'));
  const autoYes = flags.has('--yes') || flags.has('-y');
  const noInput = Boolean(ctx.noInput || flags.has('--no-input') || flags.has('--ci'));
  const interactive = !jsonMode && !noInput && canPromptInteractively(ctx);

  return withCliActivity(ctx, { action: 'skills-sync', targets: name ? [name] : [] }, async (tracker) => {
    const [{ scanSkills, resolveSkillByQuery }, { planSkillDriftResolution, applySkillDriftResolutions }, { loadSkillOverridePins, evaluateSkillOverridePin }] =
      await Promise.all([import('../ecosystem/skills.js'), import('../doctor-fixers.js'), import('../skill-drift.js')]);
    const skills = scanSkills();
    const plan = (sk, extra = {}) =>
      planSkillDriftResolution({ kind: 'skill-override', key: `skill-override:${sk.name}`, skill: sk }, { strategy, ...(source ? { source } : {}), ...extra });

    /** @type {any[]} */
    const records = [];
    /** @type {Array<{ sk: any, plan: any, index: number }>} */
    const ambiguous = [];
    /** @type {Array<{ plan: any, index: number }>} */
    const planned = [];
    const addPlan = (sk) => {
      const p = plan(sk);
      const index = records.length;
      if (p.status === 'planned') {
        planned.push({ plan: p, index });
        records.push(skillSyncRecord(sk.name, 'planned', p, { includeDiff: dryRun }));
      } else if (p.status === 'skipped' && 'needsSource' in p && p.needsSource) {
        ambiguous.push({ sk, plan: p, index });
        records.push(skillSyncRecord(sk.name, 'needs-source', p, { includeDiff: dryRun, hint: needsSourceHint(sk.name, p) }));
      } else {
        records.push(skillSyncRecord(sk.name, p.status === 'failed' ? 'failed' : p.status === 'noop' ? 'noop' : 'skipped', p));
      }
    };

    if (name) {
      const sk = resolveSkillOrThrow(skills, name, resolveSkillByQuery);
      if (sk.duplicateStatus !== 'override') {
        records.push(
          skillSyncRecord(sk.name, 'noop', null, {
            reason: `Skill ${sk.name} has no drifted copies (${sk.duplicateStatus || 'single copy'}); nothing to sync.`,
          })
        );
      } else {
        addPlan(sk);
      }
    } else {
      const pins = loadSkillOverridePins();
      for (const sk of skills) {
        if (sk?.duplicateStatus !== 'override') continue;
        const pinState = evaluateSkillOverridePin(sk, pins);
        if (pinState.suppressed) {
          records.push(
            skillSyncRecord(sk.name, 'pinned', null, {
              reason: 'Kept separate by `pinnedSkillOverrides`; sync it by name to override the pin.',
            })
          );
          continue;
        }
        addPlan(sk);
      }
    }

    let backupId = null;
    if (!dryRun) {
      // Normal plans need --yes or one interactive confirmation for the whole batch.
      if (planned.length > 0 && !autoYes) {
        if (!interactive) {
          const reason = noInput ? 'Interactive input disabled (`--no-input`)' : 'Non-interactive terminal detected';
          throw new CliError(
            `${reason}; re-run with \`--yes\` (-y) to confirm or \`--dry-run\` (-n) to preview.`,
            {
              exitCode: 2,
              code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
              hint: 'Pass --yes (-y) to confirm non-interactively, or --dry-run (-n) to preview.',
            }
          );
        }
        const err = (line) => process.stderr.write(`${line}\n`);
        err('');
        for (const { plan: p } of planned) {
          err(`  ${c.bold(cleanSingleLine(p.skillName))}`);
          writeSkillPlanPreview(p, err);
        }
        const ok = await promptConfirm(`Sync ${planned.length} skill${planned.length === 1 ? '' : 's'} (${strategy})? [y/N] `, {
          input: ctx?.stdin || process.stdin,
          output: ctx?.stderr || process.stderr,
          signal: ctx?.signal || null,
        });
        if (!ok) {
          for (const { index } of planned) {
            records[index] = { ...records[index], status: 'skipped', reason: 'Declined at the prompt' };
          }
          planned.length = 0;
        }
      }

      // Equal or unknown versions: never resolved by --yes alone. Interactive users see the diff
      // and confirm each skill; everyone else gets `needs-source`.
      if (interactive) {
        for (const amb of ambiguous) {
          const err = (line) => process.stderr.write(`${line}\n`);
          err('');
          err(`  ${c.yellow('Equal or unknown versions:')} ${c.bold(cleanSingleLine(amb.sk.name))}`);
          writeSkillPlanPreview(amb.plan, err);
          const ok = await promptConfirm(
            `Make ${cleanSingleLine(amb.plan.canonical?.path || 'the first copy')} the canonical copy of ${cleanSingleLine(amb.sk.name)}? [y/N] `,
            { input: ctx?.stdin || process.stdin, output: ctx?.stderr || process.stderr, signal: ctx?.signal || null }
          );
          if (!ok) {
            records[amb.index] = { ...records[amb.index], status: 'skipped', reason: 'Declined at the prompt' };
            delete records[amb.index].hint;
            continue;
          }
          // Apply exactly the plan whose diff the user saw: apply re-checks its tree hashes.
          const confirmed = amb.plan.canonicalTreeHash
            ? { ...amb.plan, status: 'planned', needsSource: false }
            : plan(amb.sk, { confirmAmbiguous: true });
          if (confirmed.status === 'planned') {
            planned.push({ plan: confirmed, index: amb.index });
            records[amb.index] = skillSyncRecord(amb.sk.name, 'planned', confirmed);
          } else {
            records[amb.index] = skillSyncRecord(amb.sk.name, confirmed.status === 'failed' ? 'failed' : 'skipped', confirmed);
          }
        }
      }

      if (planned.length > 0) {
        // One call: one pre-mutation snapshot for the whole batch.
        const applied = await applySkillDriftResolutions(
          planned.map((p) => p.plan),
          { action: 'skills-sync' }
        );
        backupId = applied.backupId || null;
        applied.results.forEach((res, i) => {
          const { index } = planned[i];
          const status = res?.status === 'applied' || res?.status === 'partial' ? res.status : 'failed';
          records[index] = skillSyncRecord(records[index].name, status, res, { error: res?.error || null });
        });
      }
    }

    const ok = !records.some((r) => (dryRun ? r.status === 'failed' : SKILL_SYNC_INCOMPLETE.has(r.status)));
    const payload = {
      schemaVersion: JSON_SCHEMA_VERSION,
      ok,
      dryRun,
      strategy,
      backupId,
      skills: records,
    };
    const appliedNames = records.filter((r) => r.status === 'applied' || r.status === 'partial').map((r) => r.name);
    tracker.set({
      outcome: ok ? 'ok' : 'failed',
      summary: `hm skills sync: ${appliedNames.length} skill(s) synced${backupId ? ` (backup ${backupId})` : ''}`,
      targets: appliedNames,
    });

    if (jsonMode) {
      console.log(
        JSON.stringify({ ...payload, skills: records.map(({ _plan, ...rest }) => rest) }, null, 2)
      );
      if (!ok) process.exitCode = 1;
      return;
    }
    if (!isQuietMode(ctx)) renderSkillSyncText(payload, resolveCliColumns());
    if (!ok) {
      const bad = records.filter((r) => (dryRun ? r.status === 'failed' : SKILL_SYNC_INCOMPLETE.has(r.status)));
      const onlySource = bad.every((r) => r.status === 'needs-source');
      throw new CliError(`${bad.length} skill(s) were not synced: ${bad.map((r) => cleanSingleLine(r.name)).join(', ')}.`, {
        exitCode: 1,
        ...(onlySource
          ? { code: 'NEEDS_SOURCE', hint: 'Pick the winning copy with `--source <scope>`, or run in a terminal to confirm each diff.' }
          : { code: 'SYNC_FAILED', hint: 'Fix the errors above, then re-run `hm skills sync`.' }),
      });
    }
  });
}

export async function cmdSkills(ctx) {
  const { flags, positional, cliDiffTarget } = ctx;
  if (typeof positional?.[0] === 'string' && positional[0].toLowerCase() === 'sync') {
    return cmdSkillsSync(ctx);
  }
  for (const f of SKILLS_SYNC_ONLY_FLAGS) {
    if (flags.has(f)) {
      throw new CliError(`Option \`${f}\` is only valid with \`hm skills sync\`.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Run \`hm skills sync ${f === '--all' ? '' : '<name> '}${f}\` or \`hm skills --help\`.`,
      });
    }
  }
  const sub = typeof positional?.[0] === 'string' ? positional[0].toLowerCase() : '';
  const isLint = sub === 'lint';
  if (flags.has('--strict') && !isLint) {
    throw new CliError('Option `--strict` is only valid with `hm skills lint`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Run `hm skills lint --strict`.',
    });
  }
  if (flags.has('--budget') && (isLint || flags.has('--diff'))) {
    throw new CliError(`Option \`--budget\` cannot be combined with ${isLint ? '`hm skills lint`' : '`--diff`'}.`, {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Run `hm skills --budget` or `hm skills lint` separately.',
    });
  }
  if (flags.has('--cwd') && !isLint && !flags.has('--budget')) {
    throw new CliError('Option `--cwd` is only valid with `hm skills --budget` or `hm skills lint`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Run `hm skills lint --cwd <dir>` or `hm skills --budget --cwd <dir>`.',
    });
  }
  if (isLint || flags.has('--budget')) {
    const targetCwd = resolveValidatedCliCwd(flags, ctx.cliCwd);
    const { cmdSkillsBudget, cmdSkillsLint } = await import('./skills-budget.js');
    return isLint ? cmdSkillsLint(ctx, targetCwd) : cmdSkillsBudget(ctx, targetCwd);
  }
  const { scanSkills, resolveSkillByQuery } = await import('../ecosystem/skills.js');
  const skills = scanSkills();
  if (flags.has('--diff')) {
    const [{ compareFilesRedacted, renderUnifiedDiff }, { redactSecretsText }] = await Promise.all([
      import('../diff.js'),
      import('../redaction.js'),
    ]);
    const query = String(cliDiffTarget || positional[0] || '').trim();
    const skill = resolveSkillOrThrow(skills, query, resolveSkillByQuery);
    const copyRecords =
      Array.isArray(skill.copyHashes) && skill.copyHashes.length > 0
        ? skill.copyHashes.filter((rec) => typeof rec?.path === 'string' && rec.path.trim() && !rec.isDanglingSymlink)
        : (Array.isArray(skill.paths) ? skill.paths.filter(Boolean) : []).map((p, idx) => ({
            path: p,
            scope: (skill.scopes || [])[idx] || null,
          }));
    const paths = copyRecords.map((r) => r.path);
    const scopes = copyRecords.map((r, idx) => r.scope || (idx === 0 ? 'Primary' : `Copy ${idx + 1}`));
    if (paths.length < 2) {
      throw new CliError(`Skill "${cleanSingleLine(skill.name)}" exists in only ${paths.length} location; nothing to diff.`, {
        exitCode: 1,
        code: 'NOTHING_TO_DIFF',
        details: { skill: skill.name, paths },
      });
    }

    const pairResults = [];
    for (let i = 1; i < copyRecords.length; i++) {
      // A diff header names real files: `--ascii` must not fold a path glyph (#331).
      const leftLabel = `${scopes[0]} (${asciiVerbatim(paths[0])})`;
      const rightLabel = `${scopes[i]} (${asciiVerbatim(paths[i])})`;
      const leftSafe = resolveSafeDiffReadPath(copyRecords[0].path, copyRecords[0].realPath);
      const rightSafe = resolveSafeDiffReadPath(copyRecords[i].path, copyRecords[i].realPath);
      const diff =
        leftSafe.ok && rightSafe.ok
          ? compareFilesRedacted(leftSafe.readPath, rightSafe.readPath, {
              leftDisplayPath: paths[0],
              rightDisplayPath: paths[i],
              leftIdentity: leftSafe.identity,
              rightIdentity: rightSafe.identity,
              redactFn: redactSecretsText,
            })
          : {
              identical: false,
              redactedIdentical: false,
              differsOnlyInRedacted: false,
              hasConfirmedDiff: false,
              duplicateStatus: 'unverified',
              eofNewlineDiff: false,
              truncated: false,
              ok: false,
              stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
              ops: [],
              hunks: [],
              leftPath: paths[0],
              rightPath: paths[i],
              leftOk: leftSafe.ok,
              rightOk: rightSafe.ok,
              leftError: leftSafe.error,
              rightError: rightSafe.error,
            };
      const unifiedLines = renderUnifiedDiff(diff, { leftLabel, rightLabel, changesOnly: true });
      const plainUnified = redactSecretsText(unifiedLines.map((l) => stripAnsi(l)).join('\n'));
      pairResults.push({
        index: i,
        left: { scope: scopes[0], path: paths[0] },
        right: { scope: scopes[i], path: paths[i] },
        diff,
        unifiedLines,
        plainUnified,
      });
    }

    const allOk = pairResults.every((pr) => pr.diff.ok);
    const anyTruncated = pairResults.some((pr) => pr.diff.truncated);
    const allIdentical = allOk && !anyTruncated && pairResults.every((pr) => pr.diff.identical && !pr.diff.differsOnlyInRedacted);
    const allDiffsRedactedOnly =
      allOk &&
      !anyTruncated &&
      !allIdentical &&
      pairResults.some((pr) => pr.diff.differsOnlyInRedacted) &&
      pairResults.every((pr) => pr.diff.identical || pr.diff.differsOnlyInRedacted);
    const anyConfirmedDiff = pairResults.some((pr) => pr.diff.ok && Boolean(pr.diff.hasConfirmedDiff));
    const computedDupStatus = allIdentical ? 'identical' : anyConfirmedDiff ? 'override' : 'unverified';
    const firstPair = pairResults[0];

    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: JSON_SCHEMA_VERSION,
            ok: allOk,
            skill: skill.name,
            duplicateStatus: computedDupStatus,
            identical: allIdentical,
            differsOnlyInRedacted: allDiffsRedactedOnly,
            truncated: anyTruncated,
            stats: firstPair.diff.stats,
            left: firstPair.left,
            right: firstPair.right,
            unifiedDiff: firstPair.plainUnified,
            pairs: pairResults.map((pr) => ({
              left: pr.left,
              right: pr.right,
              ok: pr.diff.ok,
              identical: pr.diff.identical,
              differsOnlyInRedacted: pr.diff.differsOnlyInRedacted,
              hasConfirmedDiff: Boolean(pr.diff.hasConfirmedDiff),
              truncated: pr.diff.truncated,
              stats: pr.diff.stats,
              unifiedDiff: pr.plainUnified,
            })),
          },
          null,
          2
        )
      );
      process.exitCode = allOk ? 0 : 1;
      return;
    }

    if (!allOk) {
      const failed = pairResults.find((pr) => !pr.diff.ok);
      throw new CliError(
        `Failed to read skill files for "${cleanSingleLine(skill.name)}": ${failed?.diff.leftError || failed?.diff.rightError}`,
        { exitCode: 1, code: 'DIFF_READ_FAILED' }
      );
    }
    if (isPlainMode(ctx)) {
      writePlainRecords(
        pairResults.map((pr) => {
          const pairStatus = pr.diff.differsOnlyInRedacted
            ? 'redacted-only'
            : pr.diff.truncated && !pr.diff.hasConfirmedDiff
              ? 'unverified'
              : pr.diff.identical
                ? 'identical'
                : 'diff';
          return [
            pairStatus,
            skill.name || null,
            pr.left.scope || null,
            pr.left.path || null,
            pr.right.scope || null,
            pr.right.path || null,
            String(pr.diff.stats?.added ?? 0),
            String(pr.diff.stats?.removed ?? 0),
            String(pr.diff.stats?.modified ?? 0),
          ];
        })
      );
      return;
    }
    if (allIdentical) {
      console.log(
        `\n  ${c.green('Matching SKILL.md')} across ${paths.length} locations (${scopes.join(', ')}) — check companion files before deduplicating.\n`
      );
      return;
    }
    const diffOutLines = [''];
    for (const pr of pairResults) {
      if (pairResults.length > 1) {
        diffOutLines.push(c.bold(`  === Pair ${pr.index}/${pairResults.length}: ${pr.left.scope} vs ${pr.right.scope} ===`));
      }
      if (pr.diff.differsOnlyInRedacted) {
        diffOutLines.push(c.yellow('  Files differ only in redacted credentials/tokens (values hidden).'));
      } else if (pr.diff.identical) {
        diffOutLines.push(c.gray('  (This pair has matching SKILL.md content.)'));
      } else {
        for (const line of pr.unifiedLines) {
          diffOutLines.push(line);
        }
      }
      diffOutLines.push('');
    }
    await writePagedOutput(`${diffOutLines.join('\n')}\n`, ctx);
    return;
  }

  if (flags.has('--json')) {
    console.log(JSON.stringify(skills, null, 2));
    return;
  }
  if (isPlainMode(ctx)) {
    writePlainRecords(
      skills.map((sk) => {
        const locInfo = classifySkillLocations(sk);
        const status =
          locInfo.danglingCount > 0 && locInfo.physicalCopyCount === 0
            ? 'broken-symlink'
            : sk.duplicateStatus || 'unique';
        return [
          sk.name || sk.id || null,
          sk.version || sk.installedVersion || null,
          status,
          uniqueCsv(sk.scopes || []),
          sk.path || (sk.paths || [])[0] || null,
        ];
      })
    );
    return;
  }
  const cols = resolveCliColumns();
  console.log(`\n${c.bold(c.cyan('Installed Agent Skills'))}\n`);
  if (skills.length === 0) {
    for (const line of wrapIndentedText(
      'No SKILL.md entries found in ~/.agents/skills, ~/.claude/skills, or Antigravity.',
      cols,
      { indent: 2, continuationIndent: 2, style: c.gray }
    )) {
      console.log(line);
    }
    console.log('');
    return;
  }
  const skillsCols = allocateColumnWidths(
    cols,
    [
      { key: 'skill', min: 12, max: 28, weight: 1.2 },
      { key: 'version', min: 7, max: 10, weight: 0.3 },
      { key: 'scopes', min: 12, max: 26, weight: 1 },
      { key: 'description', min: 12, flex: true, weight: 2.5 },
    ],
    2,
    2
  );
  console.log(
    formatTableRow(
      [c.bold('SKILL'), c.bold('VERSION'), c.bold('STATUS / SCOPES'), c.bold('DESCRIPTION')],
      skillsCols,
      2,
      2
    )
  );
  console.log(c.gray(dividerLine(cols)));
  for (const sk of skills) {
    const rawVer = sk.version || sk.installedVersion || null;
    // Only numeric versions take a `v` prefix; revisions (`@sha`, `git:sha`, `#hash`) print as-is.
    const verText = !rawVer ? '—' : /^v?\d/i.test(rawVer) ? `v${String(rawVer).replace(/^v/i, '')}` : String(rawVer);
    const locInfo = classifySkillLocations(sk);
    const breakdown = formatSkillLocationBreakdown(sk);
    const scopeStr = (sk.scopes || []).join(', ');
    let statusCell;
    if (locInfo.danglingCount > 0 && locInfo.physicalCopyCount === 0) {
      statusCell = c.red(`broken symlink (${locInfo.danglingCount})`);
    } else if (sk.duplicateStatus === 'identical' || sk.duplicateStatus === 'override') {
      const dupBadge = sk.duplicateStatus === 'identical' ? c.yellow('identical') : c.cyan('override');
      if (locInfo.symlinkCount > 0 || locInfo.danglingCount > 0) {
        const metaParts = [
          `${locInfo.physicalCopyCount} ${locInfo.physicalCopyCount === 1 ? 'copy' : 'copies'}`,
          ...(locInfo.symlinkCount > 0
            ? [`+${locInfo.symlinkCount} symlink${locInfo.symlinkCount === 1 ? '' : 's'}`]
            : []),
          ...(locInfo.danglingCount > 0 ? [`${locInfo.danglingCount} broken`] : []),
        ];
        statusCell = `${dupBadge} ${c.gray(`(${metaParts.join(', ')})`)}`;
      } else {
        statusCell = `${dupBadge} ${c.gray(`(${scopeStr})`)}`;
      }
    } else if (locInfo.symlinkCount > 0) {
      const copyPart =
        locInfo.physicalLocations.length > 0
          ? `${locInfo.physicalLocations.length} ${locInfo.physicalLocations.length === 1 ? 'copy' : 'copies'} + `
          : '';
      const symPart = `${locInfo.symlinkCount} symlink${locInfo.symlinkCount === 1 ? '' : 's'}`;
      const brokenSuffix = locInfo.danglingCount > 0 ? ` ${c.red(`[${locInfo.danglingCount} broken]`)}` : '';
      statusCell = `${c.green(copyPart + symPart)}${brokenSuffix}`;
    } else if (locInfo.danglingCount > 0) {
      const physScope = breakdown.copyLabels.join(', ') || scopeStr || 'Universal';
      statusCell = `${c.gray(physScope)} ${c.red(`[${locInfo.danglingCount} broken symlink]`)}`;
    } else {
      statusCell = c.gray(scopeStr || 'Universal');
    }
    const nameStyled =
      locInfo.danglingCount > 0 && locInfo.physicalCopyCount === 0
        ? c.red(cleanSingleLine(sk.name))
        : c.cyan(cleanSingleLine(sk.name));
    console.log(
      formatTableRow(
        [
          nameStyled,
          rawVer ? c.cyan(cleanSingleLine(verText)) : c.gray('—'),
          statusCell,
          cleanSingleLine(sk.description || (locInfo.danglingCount > 0 && locInfo.physicalCopyCount === 0 ? 'Dangling symlink (target missing)' : '—')),
        ],
        skillsCols,
        2,
        2
      )
    );
    if (locInfo.symlinkCount > 0 || locInfo.danglingCount > 0) {
      if (breakdown.text) {
        for (const line of wrapIndentedText(cleanSingleLine(breakdown.text), cols, {
          indent: 4,
          continuationIndent: 6,
          style: c.gray,
        })) {
          console.log(line);
        }
      }
      for (const dl of locInfo.danglingLocations) {
        const targetPart = dl.symlinkTarget ? ` -> ${dl.symlinkTarget}` : '';
        const brokenLine = `[broken symlink] ${dl.scope || 'Skill'}: ${dl.path}${targetPart}`;
        for (const line of wrapIndentedText(cleanSingleLine(brokenLine), cols, {
          indent: 4,
          continuationIndent: 6,
          style: c.red,
        })) {
          console.log(line);
        }
      }
    }
  }
  console.log('');
  const installedCount = skills.filter((sk) => {
    const loc = classifySkillLocations(sk);
    return loc.validLocations.length > 0 || (loc.copyHashes.length === 0 && !sk.hasDanglingSymlink);
  }).length;
  const totalDanglingLinks = skills.reduce((sum, sk) => {
    const loc = classifySkillLocations(sk);
    return sum + (loc.danglingCount > 0 ? loc.danglingCount : sk.hasDanglingSymlink ? 1 : 0);
  }, 0);
  for (const line of wrapSegments(
    [
      `${c.bold(`${installedCount} skill(s)`)} detected${totalDanglingLinks > 0 ? ` · ${c.red(`${totalDanglingLinks} broken symlink${totalDanglingLinks === 1 ? '' : 's'}`)}` : ''}.`,
      ...(skills.some((sk) => (sk.physicalCopyCount ?? (sk.paths || []).length) > 1)
        ? [c.gray('(Run `hm skills --diff <name>` to diff multi-copy skills.)')]
        : []),
    ],
    cols,
    { indent: 2, continuationIndent: 4, sep: ' ' }
  )) {
    console.log(line);
  }
  console.log('');
}

export async function cmdLsp(ctx) {
  const { flags } = ctx;
  const { scanLsps, probeLspVersionsAsync } = await import('../ecosystem/lsps.js');
  const lsps = scanLsps();
  await probeLspVersionsAsync(lsps);
  if (flags.has('--json')) {
    console.log(JSON.stringify(lsps, null, 2));
    return;
  }
  if (isPlainMode(ctx)) {
    writePlainRecords(
      lsps.map((l) => [
        l.name || l.command || 'LSP',
        l.language || null,
        resolveLspPlainStatus(l),
        typeof l.version === 'string' && l.version.trim() ? l.version.trim() : null,
        uniqueCsv(l.configuredIn || []),
        l.path || null,
      ])
    );
    return;
  }
  const cols = resolveCliColumns();
  console.log(`\n${c.bold(c.cyan('Installed & Configured Language Servers (LSPs)'))}\n`);
  if (lsps.length === 0) {
    for (const line of wrapIndentedText(
      'No LSP servers detected. Run `hm discover lsp` to install language servers.',
      cols,
      { indent: 2, continuationIndent: 2, style: c.gray }
    )) {
      console.log(line);
    }
    console.log('');
    return;
  }
  const lspCols = allocateColumnWidths(
    cols,
    [
      { key: 'language', min: 8, max: 16, weight: 0.7 },
      { key: 'server', min: 10, max: 22, weight: 1 },
      { key: 'version', min: 7, max: 12, weight: 0.4 },
      { key: 'status', min: 8, max: 16, weight: 0.6 },
      { key: 'path', min: 10, flex: true, weight: 2.5 },
    ],
    2,
    2
  );
  console.log(
    formatTableRow(
      [c.bold('LANGUAGE'), c.bold('SERVER'), c.bold('VERSION'), c.bold('STATUS'), c.bold('PATH')],
      lspCols,
      2,
      2
    )
  );
  console.log(c.gray(dividerLine(cols)));
  for (const l of lsps) {
    const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
    const st = l.broken
      ? c.red('missing bin')
      : isWsRel
        ? c.cyan('workspace')
        : l.inPath
          ? c.green('on PATH')
          : c.yellow(cleanSingleLine(l.source || 'off PATH'));
    const rawVer = typeof l.version === 'string' && l.version.trim() ? cleanSingleLine(l.version.trim()) : null;
    const verCell = rawVer
      ? c.cyan(/^\d/.test(rawVer) ? `v${rawVer}` : rawVer)
      : c.gray('—');
    const pathText = l.path ? cleanSingleLine(l.path) : isWsRel ? '(workspace-relative)' : '—';
    console.log(
      formatTableRow(
        [
          c.cyan(cleanSingleLine(l.language || 'LSP')),
          cleanSingleLine(l.name || 'LSP'),
          verCell,
          st,
          c.gray(pathText),
        ],
        lspCols,
        2,
        2
      )
    );
  }
  console.log('');
  for (const line of wrapIndentedText(
    'Install more LSPs via hm discover lsp or press [2] -> LSP in hm.',
    cols,
    { indent: 2, continuationIndent: 2 }
  )) {
    console.log(line);
  }
  console.log('');
}

export async function cmdMcpServer(ctx) {
  const { positional, signal, appVersion, debugLog, flags } = ctx;
  if (Array.isArray(positional) && positional.length > 0) {
    throw new CliError(`Unexpected positional argument "${cleanSingleLine(positional[0])}" for \`hm mcp-server\`.`, {
      exitCode: 2,
      code: 'INVALID_ARG',
      usage: 'hm mcp-server [--allow-write]',
      examples: ['hm mcp-server', 'hm mcp-server --allow-write'],
      hint: "Run 'hm mcp-server --help' for usage.",
    });
  }
  const { runStdioMcpServer } = await import('../mcp-server.js');
  const { forcedShutdown } = await runStdioMcpServer({
    input: process.stdin,
    output: process.stdout,
    stderr: process.stderr,
    signal,
    appVersion,
    debugLog,
    guardConsole: true,
    // Write tools exist only when the flag is passed explicitly; no config key or env var enables them.
    allowWrite: Boolean(flags?.has?.('--allow-write')),
  });
  // The client stopped reading stdout: the blocked pipe write would keep this process alive.
  // Deferred one turn so the caller sets the signal exit code first.
  if (forcedShutdown) {
    setTimeout(() => process.exit(typeof process.exitCode === 'number' ? process.exitCode : 0), 0);
  }
}

function formatUsageTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(n);
  const units = /** @type {[number, string][]} */ ([[1e3, 'K'], [1e6, 'M'], [1e9, 'B']]);
  for (let i = 0; i < units.length; i++) {
    const v = n / units[i][0];
    const text = v >= 100 ? String(Math.round(v)) : v.toFixed(1);
    // Pick the unit after rounding so 999,600 renders as 1.0M, never 1000K.
    if (Number(text) < 1000 || i === units.length - 1) return `${text}${units[i][1]}`;
  }
  return String(n);
}

function formatUsageCost(cost, tokens) {
  const unpricedTokens = cost.unpriced ? tokens.total : cost.unpricedTokens || 0;
  if (unpricedTokens > 0 && unpricedTokens >= tokens.total) return 'unpriced';
  const usd = cost.usd || 0;
  const text = `~$${usd > 0 && usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;
  return unpricedTokens > 0 ? `${text}+` : text;
}

/**
 * `hm usage` / `hm sessions --usage`: offline, read-only daily/weekly token usage and estimated
 * cost summary aggregated from local session logs (#299).
 */
export async function cmdUsage(ctx) {
  const { flags, positional } = ctx;
  const { collectSessionUsage, parseUsageDays, DEFAULT_USAGE_DAYS, MAX_USAGE_DAYS, USAGE_HARNESSES } = await import(
    '../session-usage.js'
  );
  let days = DEFAULT_USAGE_DAYS;
  if (flags.has('--days')) {
    const parsed = parseUsageDays(ctx.cliDays);
    if (parsed === null) {
      throw new CliError(`Invalid \`--days\` value "${cleanSingleLine(String(ctx.cliDays ?? ''))}".`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Use a whole number from 1 to ${MAX_USAGE_DAYS} (e.g. \`hm usage --days 14\`).`,
      });
    }
    days = parsed;
  }
  const harnessId = positional[0] ? String(positional[0]).toLowerCase() : null;
  if (harnessId && !USAGE_HARNESSES.some((h) => h.id === harnessId)) {
    throw new CliError(`Unknown harness "${cleanSingleLine(harnessId)}" for usage summary.`, {
      exitCode: 2,
      code: 'INVALID_ARGUMENT',
      hint: `Use one of: ${USAGE_HARNESSES.map((h) => h.id).join(', ')}.`,
    });
  }

  const usage = collectSessionUsage({ days, harnessId });
  if (flags.has('--json')) {
    console.log(JSON.stringify(usage, null, 2));
    return;
  }
  if (isPlainMode(ctx)) {
    const records = [];
    for (const bucket of usage.daily) {
      for (const h of bucket.harnesses) {
        records.push([
          bucket.date,
          h.harnessId || h.harnessName,
          String(h.tokens.input),
          String(h.tokens.output),
          String(h.tokens.cacheRead),
          String(h.tokens.cacheWrite),
          String(h.tokens.total),
          formatUsageCost(h.cost, h.tokens),
        ]);
      }
    }
    writePlainRecords(records);
    return;
  }

  const dash = ctx.asciiMode ? '-' : '—';
  const cols = resolveCliColumns();
  const widths = [10, 12, 7, 7, 7, 7, 7, 10];
  const head = ['HARNESS', 'INPUT', 'OUTPUT', 'CACHE R', 'CACHE W', 'TOTAL', 'EST. COST'];
  const row = (cells, paint = (s, _i) => s) =>
    `  ${cells.map((cell, i) => paint(i < 2 ? String(cell).padEnd(widths[i]) : String(cell).padStart(widths[i]), i)).join('  ')}`;
  const tokenCells = (t) => [t.input, t.output, t.cacheRead, t.cacheWrite, t.total].map(formatUsageTokens);
  const ruleWidth = Math.max(10, Math.min(cols, 82) - 2);
  const divider = c.gray(ctx.asciiMode ? `  ${'-'.repeat(ruleWidth)}` : dividerLine(Math.min(cols, 82)));
  const paintRow = (s, i) => (i === 0 ? c.bold(s) : i === 1 ? c.cyan(s) : i === 7 ? c.yellow(s) : s);
  const dayLabel = `last ${usage.window.days} day${usage.window.days === 1 ? '' : 's'}`;

  const printBuckets = (title, label, buckets, keyOf) => {
    console.log(c.bold(title));
    console.log(row([label, ...head], (s) => c.bold(s)));
    console.log(divider);
    for (const b of buckets) {
      if (b.harnesses.length === 0) {
        console.log(row([keyOf(b), dash], (s, i) => (i === 1 ? c.gray(s) : s)));
        continue;
      }
      b.harnesses.forEach((h, idx) => {
        const name = h.harnessName.length > widths[1] ? h.harnessName.slice(0, widths[1]) : h.harnessName;
        console.log(row([idx === 0 ? keyOf(b) : '', name, ...tokenCells(h.tokens), formatUsageCost(h.cost, h.tokens)], paintRow));
      });
    }
    console.log('');
  };

  console.log(`\n${c.bold(c.cyan('Local Usage Summary'))} ${c.gray('(estimated costs, local session logs only)')}\n`);
  if (usage.totals.tokens.total === 0 && usage.weekly.every((w) => w.tokens.total === 0)) {
    console.log(`  ${c.gray('No local token usage found in the selected window.')}\n`);
  } else {
    printBuckets(`Daily ${dash} ${dayLabel}`, 'DATE', usage.daily, (b) => b.date);
    printBuckets(`Weekly ${dash} last ${usage.window.weeks} weeks (week of Monday)`, 'WEEK OF', usage.weekly, (b) => b.weekStart);
    if (usage.totals.harnesses.length > 0) {
      console.log(c.bold(`By model ${dash} ${dayLabel}`));
      for (const h of usage.totals.harnesses) {
        for (const m of h.models) {
          const cost = m.cost.unpriced ? c.gray('unpriced') : c.yellow(formatUsageCost(m.cost, m.tokens));
          console.log(`  ${c.cyan(h.harnessName)}  ${cleanSingleLine(m.model)}  ${formatUsageTokens(m.tokens.total)} tokens  ${cost}`);
        }
      }
      console.log('');
    }
  }

  const noteLines = [
    `Estimated: costs use a static list-price table (${usage.rates.unit}, as of ${usage.rates.asOf}), not billing data.`,
  ];
  if (usage.rates.unpricedModels.length > 0) {
    noteLines.push(
      `Unpriced models (tokens counted, cost excluded; "+" marks a partial total): ${usage.rates.unpricedModels.join(', ')}.`
    );
  }
  const unsupported = usage.sources.filter((s) => s.status === 'unsupported').map((s) => s.harnessName);
  if (unsupported.length > 0) noteLines.push(`No token metadata in local logs for: ${unsupported.join(', ')}.`);
  const partial = usage.sources.filter((s) => s.truncated).map((s) => s.harnessName);
  if (partial.length > 0) noteLines.push(`Some logs exceeded read bounds; totals are partial for: ${partial.join(', ')}.`);
  noteLines.push('Read-only and offline: no network requests or credential reads. Use --json for per-model detail.');
  for (const note of noteLines) {
    for (const line of wrapIndentedText(note, cols, { indent: 2, continuationIndent: 2 })) console.log(c.gray(line));
  }
  console.log('');
}
