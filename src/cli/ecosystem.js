import { c, BOX, padRight, stripAnsi } from '../ansi.js';
import { cleanSingleLine } from './shared.js';

export async function cmdEcosystem(ctx) {
  const { flags } = ctx;
  const [{ scanEcosystem, groupMcpServers, probeLspVersionsAsync }, { formatBytes }] = await Promise.all([
    import('../ecosystem.js'),
    import('../updater.js'),
  ]);
  const eco = scanEcosystem();
  await probeLspVersionsAsync(eco.lsps || []);
  if (flags.has('--json')) {
    console.log(JSON.stringify(eco, null, 2));
    return;
  }

  const mcpServers = eco.mcpServers || [];
  const mcpGroups = Array.isArray(eco.mcpGroups) ? eco.mcpGroups : groupMcpServers(mcpServers);
  const skills = eco.skills || [];
  const lsps = eco.lsps || [];
  const configs = eco.configs || [];
  const rules = eco.rules || [];
  const hooks = eco.hooks || [];

  const brokenMcps = mcpServers.filter((s) => s.broken).length;
  const mismatchGroups = mcpGroups.filter((g) => !g.brokenCount && g.hasIssues).length;
  const hasMcpMismatch = mcpGroups.some(
    (g) => g.transportMismatch || g.status === 'mismatch' || (!g.brokenCount && g.hasIssues)
  );
  const brokenLsps = lsps.filter((l) => l.broken).length;
  const offPathLsps = lsps.filter((l) => !l.broken && !l.inPath && !l.workspaceRelative && l.path).length;
  const onPathLsps = lsps.filter((l) => !l.broken && l.inPath).length;
  const brokenHooks = hooks.filter((h) => h.broken).length;
  const configuredHarnesses = configs.filter((cfg) => cfg.configured);
  const authHarnesses = configs.filter((cfg) => cfg.hasAuth);
  const globalRules = rules.filter((r) => r.scope === 'global');
  const workspaceRules = rules.filter((r) => r.scope === 'workspace');
  const hasDoctorIssues = brokenMcps > 0 || brokenLsps > 0 || offPathLsps > 0 || brokenHooks > 0;
  const issuesCount = brokenMcps + mismatchGroups + brokenLsps + offPathLsps + brokenHooks;

  console.log(`\n${c.bold(c.cyan('Ecosystem Summary'))}\n`);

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
        `    ${padRight(nameStyled, 22)} ` +
          `${padRight(transportStyled, 9)} ${padRight(statusBadgeStr, 11)} ${harnessList}${missingNote}`
      );
    }
    if (mcpGroups.length > 12) {
      console.log(`    ${c.gray(`… and ${mcpGroups.length - 12} more (run \`hm mcp --grouped\`).`)}`);
    }
    if (hasMcpMismatch) {
      console.log(
        `    ${c.yellow('Tip:')} Run ${c.bold('hm mcp --grouped')} to inspect cross-harness MCP transport/config mismatches (sync matrix).`
      );
    }
  }
  console.log('');

  // 2. Skills
  console.log(`  ${c.bold('Skills')} ${c.gray(`(${skills.length} installed)`)}`);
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
    const scopeSummary = [...scopeCounts.entries()].map(([sc, count]) => `${sc}: ${count}`).join(' · ');
    if (scopeSummary) {
      console.log(`    ${c.gray(scopeSummary)}`);
    }
    const sampleSkills = skills.slice(0, 8).map((sk) => cleanSingleLine(sk.name || sk.id || 'skill'));
    const moreSkills = skills.length > 8 ? ` (+${skills.length - 8} more)` : '';
    console.log(`    ${sampleSkills.join(', ')}${moreSkills ? c.gray(moreSkills) : ''}`);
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
    console.log(`    ${c.gray('No Language Servers detected. Run `hm discover lsp` to install.')}`);
  } else {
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
      console.log(`    ${padRight(c.cyan(safeLang), 16)} ${padRight(safeName + verTag, 32)} ${st}`);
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
    for (const cfg of configuredHarnesses) {
      const safeName = cleanSingleLine(cfg.name || cfg.id);
      const flagsList = [];
      if (cfg.hasConfig) flagsList.push(c.green('config'));
      if (cfg.hasAuth) flagsList.push(c.cyan('auth'));
      const pathDisplay = cfg.primaryPath ? c.gray(cleanSingleLine(cfg.primaryPath)) : '';
      console.log(`    ${padRight(safeName, 18)} ${padRight(flagsList.join(' + ') || '—', 16)} ${pathDisplay}`);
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
    for (const r of rules.slice(0, 10)) {
      const safeFile = cleanSingleLine(r.fileName || 'rules');
      const safeHarness = cleanSingleLine(r.harness || r.harnessId || '—');
      const scopeTag = r.scope === 'workspace' ? c.green('workspace') : c.cyan('global');
      const safePath = cleanSingleLine(r.path || '');
      console.log(
        `    ${padRight(c.cyan(safeFile), 14)} ${padRight(scopeTag, 11)} ${padRight(safeHarness, 20)} ${padRight(formatBytes(r.sizeBytes || 0), 9)} ${c.gray(safePath)}`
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
    console.log(`    ${c.gray('No harness hooks, plugins, custom commands, or agent configs detected.')}`);
  } else {
    for (const h of hooks.slice(0, 10)) {
      const safeName = cleanSingleLine(h.name || h.event || 'hook');
      const safeKind = cleanSingleLine(h.event && h.event !== h.kind ? `${h.kind || 'hook'}:${h.event}` : h.kind || 'hook');
      const safeHarness = cleanSingleLine(h.harness || '—');
      const st = h.broken ? c.red('[broken]') : h.enabled === false ? c.gray('[disabled]') : c.green('[ok]');
      console.log(`    ${padRight(c.cyan(safeName), 22)} ${padRight(c.gray(safeKind), 20)} ${padRight(safeHarness, 12)} ${st}`);
    }
    if (hooks.length > 10) {
      console.log(`    ${c.gray(`… and ${hooks.length - 10} more (run \`hm hooks\`).`)}`);
    }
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
    const guidance =
      hasDoctorIssues && hasMcpMismatch
        ? `run ${c.bold('hm doctor')} for broken items and ${c.bold('hm mcp --grouped')} for MCP sync mismatches`
        : hasMcpMismatch
          ? `run ${c.bold('hm mcp --grouped')} to inspect cross-harness MCP sync mismatches`
          : `run ${c.bold('hm doctor')} for details`;
    console.log(
      `  ${c.bold(c.yellow(`Issues: ${issuesCount}`))} ${c.gray(`(${parts.join(', ')})`)} — ${guidance}.\n`
    );
  } else {
    console.log(`  ${c.green('Issues: 0')} — ecosystem looks healthy.\n`);
  }
}

export async function cmdRules(ctx) {
  const { flags } = ctx;
  const [{ scanRulesFiles }, { formatBytes }] = await Promise.all([
    import('../ecosystem.js'),
    import('../updater.js'),
  ]);
  const rules = scanRulesFiles();
  if (flags.has('--json')) {
    console.log(JSON.stringify(rules, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Agent Rules & Instructions'))}\n`);
  if (rules.length === 0) {
    console.log(
      `  ${c.gray('No global or workspace rules/instruction files detected (CLAUDE.md, AGENTS.md, GEMINI.md, SOUL.md, etc.).')}\n`
    );
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('FILE'), 14) +
      padRight(c.bold('SCOPE'), 11) +
      padRight(c.bold('HARNESS'), 22) +
      padRight(c.bold('SIZE'), 10) +
      padRight(c.bold('MODIFIED'), 12) +
      c.bold('PATH')
  );
  console.log('  ' + c.gray(BOX.h.repeat(106)));
  for (const r of rules) {
    const safeFile = cleanSingleLine(r.fileName || '—');
    const scopeStr = r.scope === 'workspace' ? c.green('workspace') : c.cyan('global');
    const safeHarness = cleanSingleLine(r.harness || r.harnessId || '—');
    const sizeStr = formatBytes(r.sizeBytes || 0);
    const modDate = typeof r.modifiedAt === 'string' && r.modifiedAt.length >= 10 ? r.modifiedAt.slice(0, 10) : '—';
    const safePath = cleanSingleLine(r.path || '');
    console.log(
      '  ' +
        padRight(c.cyan(safeFile), 14) +
        padRight(scopeStr, 11) +
        padRight(safeHarness, 22) +
        padRight(sizeStr, 10) +
        padRight(c.gray(modDate), 12) +
        c.gray(safePath)
    );
  }
  const globalCount = rules.filter((r) => r.scope === 'global').length;
  const workspaceCount = rules.filter((r) => r.scope === 'workspace').length;
  console.log(
    `\n  ${c.bold(`${rules.length} rule file(s)`)} detected (${globalCount} global, ${workspaceCount} workspace).\n`
  );
}

export async function cmdMcp(ctx) {
  const { flags } = ctx;
  const { scanEcosystem, groupMcpServers } = await import('../ecosystem.js');
  const eco = scanEcosystem();
  if (flags.has('--grouped')) {
    const groups = Array.isArray(eco.mcpGroups) ? eco.mcpGroups : groupMcpServers(eco.mcpServers);
    if (flags.has('--json')) {
      console.log(JSON.stringify(groups, null, 2));
      return;
    }
    console.log(`\n${c.bold(c.cyan('MCP Cross-Harness Sync Matrix'))}\n`);
    if (groups.length === 0) {
      console.log(`  ${c.gray('No MCP servers found in local harness configs.')}\n`);
      return;
    }
    console.log(
      '  ' +
        padRight(c.bold('SERVER'), 22) +
        padRight(c.bold('TRANSPORT'), 11) +
        padRight(c.bold('STATUS'), 11) +
        padRight(c.bold('CONFIGURED'), 28) +
        c.bold('MISSING')
    );
    console.log('  ' + c.gray(BOX.h.repeat(104)));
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
        '  ' +
          padRight(nameCol, 22) +
          padRight(safeTransport, 11) +
          padRight(statusStr, 11) +
          padRight(configuredStr, 28) +
          (missingStr === '—' ? c.gray('—') : c.yellow(missingStr))
      );
    }
    const issueGroups = groups.filter((g) => g.hasIssues).length;
    const issueSuffix = issueGroups > 0 ? ` · ${c.yellow(`${issueGroups} with issue(s)`)}` : '';
    console.log(
      `\n  ${c.bold(`${groups.length} canonical MCP server(s)`)} (${eco.mcpServers.length} total config entries)${issueSuffix}.\n`
    );
    return;
  }

  if (flags.has('--json')) {
    console.log(JSON.stringify(eco.mcpServers, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Configured MCP Servers'))}\n`);
  if (eco.mcpServers.length === 0) {
    console.log(`  ${c.gray('No MCP servers found in local harness configs.')}\n`);
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('SERVER'), 22) +
      padRight(c.bold('TOOL'), 16) +
      padRight(c.bold('TYPE'), 10) +
      c.bold('TARGET')
  );
  console.log('  ' + c.gray(BOX.h.repeat(92)));
  for (const s of eco.mcpServers) {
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
    console.log(
      '  ' +
        padRight(nameCol, 22) +
        padRight(safeSource, 16) +
        padRight(safeTransport, 10) +
        c.gray(safeTarget) +
        note
    );
  }
  console.log(
    `\n  ${c.bold(`${eco.mcpServers.length} MCP server entry(ies)`)} across local configs. ` +
      c.gray(`(Run ${c.bold('hm mcp --grouped')} for cross-harness sync matrix.)\n`)
  );
}

export async function cmdHooks(ctx) {
  const { flags } = ctx;
  const { scanHooksAndPlugins } = await import('../ecosystem.js');
  const hooks = scanHooksAndPlugins();
  if (flags.has('--json')) {
    console.log(JSON.stringify(hooks, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Harness Hooks, Plugins & Custom Commands'))}\n`);
  if (hooks.length === 0) {
    console.log(
      `  ${c.gray('No hooks, plugins, custom commands, or agent configs detected across Claude, Antigravity, OpenCode, Codex, Cursor, Hermes, or Gemini.')}\n`
    );
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('NAME'), 24) +
      padRight(c.bold('KIND / EVENT'), 20) +
      padRight(c.bold('HARNESS'), 14) +
      padRight(c.bold('SCOPE'), 11) +
      padRight(c.bold('STATUS'), 12) +
      c.bold('TARGET / PATH')
  );
  console.log('  ' + c.gray(BOX.h.repeat(114)));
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
      '  ' +
        padRight(h.broken ? c.red(safeName) : c.cyan(safeName), 24) +
        padRight(c.gray(safeKind), 20) +
        padRight(safeHarness, 14) +
        padRight(safeScope === 'Workspace' ? c.green(safeScope) : c.cyan(safeScope), 11) +
        padRight(statusCell, 12) +
        (h.broken ? c.red(target) : c.gray(target))
    );
  }
  console.log(
    `\n  ${c.bold(`${hooks.length} item(s)`)} detected` +
      (brokenCount > 0 ? ` (${c.red(`${brokenCount} broken`)})` : '') +
      '.\n'
  );
}

export async function cmdSkills(ctx) {
  const { flags, positional, cliDiffTarget } = ctx;
  const { scanEcosystem, resolveSkillByQuery, resolveSafeDiffReadPath } = await import('../ecosystem.js');
  const eco = scanEcosystem();
  if (flags.has('--diff')) {
    const [{ compareFilesRedacted, renderUnifiedDiff, redactSecretsText }, { redactSensitiveOutput }] = await Promise.all([
      import('../diff.js'),
      import('../tui/troubleshoot.js'),
    ]);
    const query = String(cliDiffTarget || positional[0] || '').trim();
    const resolved = resolveSkillByQuery(eco.skills, query);
    if (!resolved.ok) {
      if (resolved.ambiguous) {
        const candidates = resolved.matches.map((sk) => sk.name || sk.id).filter(Boolean);
        if (flags.has('--json')) {
          console.log(
            JSON.stringify(
              {
                ok: false,
                ambiguous: true,
                error: `Skill query "${query}" is ambiguous; matched ${candidates.length} skills`,
                query,
                candidates,
                skill: null,
              },
              null,
              2
            )
          );
        } else {
          const safeCandidates = candidates.map((name) => cleanSingleLine(name)).join(', ');
          console.error(
            c.red(
              `Skill query "${cleanSingleLine(query)}" is ambiguous (${candidates.length} matches): ${safeCandidates}. Specify an exact skill name.`
            )
          );
        }
        process.exitCode = 1;
        return;
      }
      if (flags.has('--json')) {
        console.log(JSON.stringify({ ok: false, error: `Skill "${query}" not found`, skill: null }, null, 2));
      } else {
        console.error(c.red(`Skill "${cleanSingleLine(query)}" not found. Run \`hm skills\` to list installed skills.`));
      }
      process.exitCode = 1;
      return;
    }
    const skill = resolved.skill;
    const copyRecords =
      Array.isArray(skill.copyHashes) && skill.copyHashes.length > 0
        ? skill.copyHashes.filter((rec) => typeof rec?.path === 'string' && rec.path.trim())
        : (Array.isArray(skill.paths) ? skill.paths.filter(Boolean) : []).map((p, idx) => ({
            path: p,
            scope: (skill.scopes || [])[idx] || null,
          }));
    const paths = copyRecords.map((r) => r.path);
    const scopes = copyRecords.map((r, idx) => r.scope || (idx === 0 ? 'Primary' : `Copy ${idx + 1}`));
    if (paths.length < 2) {
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              error: `Skill "${skill.name}" exists in only ${paths.length} location; nothing to diff.`,
              skill: skill.name,
              paths,
            },
            null,
            2
          )
        );
      } else {
        console.error(
          c.yellow(`Skill "${cleanSingleLine(skill.name)}" exists in only ${paths.length} location — nothing to diff.`)
        );
      }
      process.exitCode = 1;
      return;
    }

    const pairResults = [];
    for (let i = 1; i < copyRecords.length; i++) {
      const leftLabel = `${scopes[0]} (${paths[0]})`;
      const rightLabel = `${scopes[i]} (${paths[i]})`;
      const leftSafe = resolveSafeDiffReadPath(copyRecords[0].path, copyRecords[0].realPath);
      const rightSafe = resolveSafeDiffReadPath(copyRecords[i].path, copyRecords[i].realPath);
      const diff =
        leftSafe.ok && rightSafe.ok
          ? compareFilesRedacted(leftSafe.readPath, rightSafe.readPath, {
              leftDisplayPath: paths[0],
              rightDisplayPath: paths[i],
              leftIdentity: leftSafe.identity,
              rightIdentity: rightSafe.identity,
              redactFn: (text) => redactSensitiveOutput(redactSecretsText(text)),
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
      const plainUnified = redactSensitiveOutput(redactSecretsText(unifiedLines.map((l) => stripAnsi(l)).join('\n')));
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
      console.error(
        c.red(`Failed to read skill files for "${cleanSingleLine(skill.name)}": ${failed?.diff.leftError || failed?.diff.rightError}`)
      );
      process.exitCode = 1;
      return;
    }
    if (allIdentical) {
      console.log(
        `\n  ${c.green('Matching SKILL.md')} across ${paths.length} locations (${scopes.join(', ')}) — check companion files before deduplicating.\n`
      );
      return;
    }
    console.log('');
    for (const pr of pairResults) {
      if (pairResults.length > 1) {
        console.log(c.bold(`  === Pair ${pr.index}/${pairResults.length}: ${pr.left.scope} vs ${pr.right.scope} ===`));
      }
      if (pr.diff.differsOnlyInRedacted) {
        console.log(c.yellow('  Files differ only in redacted credentials/tokens (values hidden).'));
      } else if (pr.diff.identical) {
        console.log(c.gray('  (This pair has matching SKILL.md content.)'));
      } else {
        for (const line of pr.unifiedLines) {
          console.log(line);
        }
      }
      console.log('');
    }
    return;
  }

  if (flags.has('--json')) {
    console.log(JSON.stringify(eco.skills, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Installed Agent Skills'))}\n`);
  if (eco.skills.length === 0) {
    console.log(`  ${c.gray('No SKILL.md entries found in ~/.agents/skills, ~/.claude/skills, or Antigravity.')}\n`);
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('SKILL'), 30) +
      padRight(c.bold('VERSION'), 11) +
      padRight(c.bold('STATUS / SCOPES'), 26) +
      c.bold('DESCRIPTION')
  );
  console.log('  ' + c.gray(BOX.h.repeat(112)));
  for (const sk of eco.skills) {
    const rawVer = sk.version || sk.installedVersion || null;
    const verText = rawVer ? `v${String(rawVer).replace(/^v/i, '')}` : '—';
    const dupBadge =
      sk.duplicateStatus === 'identical'
        ? c.yellow('identical')
        : sk.duplicateStatus === 'override'
          ? c.cyan('override')
          : null;
    const scopeStr = (sk.scopes || []).join(', ');
    const statusCell = dupBadge ? `${dupBadge} ${c.gray(`(${scopeStr})`)}` : c.gray(scopeStr || 'Universal');
    console.log(
      '  ' +
        padRight(c.cyan(cleanSingleLine(sk.name)), 30) +
        padRight(rawVer ? c.cyan(cleanSingleLine(verText)) : c.gray('—'), 11) +
        padRight(statusCell, 26) +
        cleanSingleLine(sk.description || '—').slice(0, 45)
    );
  }
  console.log(
    `\n  ${c.bold(`${eco.skills.length} skill(s)`)} detected.` +
      (eco.skills.some((sk) => (sk.paths || []).length > 1)
        ? ` ${c.gray('(Run `hm skills --diff <name>` to diff multi-copy skills.)')}`
        : '') +
      '\n'
  );
}

export async function cmdLsp(ctx) {
  const { flags } = ctx;
  const { scanEcosystem, probeLspVersionsAsync } = await import('../ecosystem.js');
  const eco = scanEcosystem();
  const lsps = eco.lsps || [];
  await probeLspVersionsAsync(lsps);
  if (flags.has('--json')) {
    console.log(JSON.stringify(lsps, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Installed & Configured Language Servers (LSPs)'))}\n`);
  if (lsps.length === 0) {
    console.log(`  ${c.gray('No LSP servers detected. Run `hm discover lsp` to install language servers.')}\n`);
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('LANGUAGE'), 18) +
      padRight(c.bold('SERVER'), 24) +
      padRight(c.bold('VERSION'), 14) +
      padRight(c.bold('STATUS'), 18) +
      c.bold('PATH')
  );
  console.log('  ' + c.gray(BOX.h.repeat(114)));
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
      '  ' +
        padRight(c.cyan(cleanSingleLine(l.language || 'LSP')), 18) +
        padRight(cleanSingleLine(l.name || 'LSP'), 24) +
        padRight(verCell, 14) +
        padRight(st, 18) +
        c.gray(pathText)
    );
  }
  console.log(`\n  Install more LSPs via ${c.bold('hm discover lsp')} or press ${c.bold('[2]')} → ${c.bold('LSP')} in ${c.bold('hm')}.\n`);
}
