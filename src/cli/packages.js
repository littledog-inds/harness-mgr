import { c, cErr, padRight, visibleLength } from '../ansi.js';
import {
  resolveCliColumns,
  dividerLine,
  allocateColumnWidths,
  formatTableRow,
  truncateCell,
  wrapSegments,
  wrapIndentedText,
} from './layout.js';
import { HARNESS_CATALOG } from '../catalog.js';
import { loadConfig } from '../config.js';
import { IS_WSL, getPlatformLabel } from '../platform.js';
import {
  DEFAULT_REGISTRY_URL,
  cleanSingleLine,
  sanitizeCliErrorText,
  redactUrlForLog,
  redactUrlsInText,
  linkUrl,
  formatAgeMs,
  sanitizeRegistryStatusForOutput,
  findCommandSpec,
  CliError,
  throwMissingArgumentError,
  writePagedOutput,
  createAbortError,
  isAbortError,
  throwIfAborted,
  raceWithAbort,
  canPromptInteractively,
  promptConfirm,
} from './shared.js';
import { createCliProgress } from './progress.js';
import { isPlainMode, isQuietMode, writePlainRecords } from './plain.js';

export { sanitizeRegistryStatusForOutput };

export function resolveDiscoverWorksWith(item) {
  const worksWith = Array.isArray(item?.worksWith)
    ? item.worksWith.map((v) => cleanSingleLine(String(v || ''))).filter(Boolean)
    : [];
  const rawLabel =
    typeof item?.worksWithLabel === 'string' && item.worksWithLabel.trim()
      ? cleanSingleLine(item.worksWithLabel)
      : worksWith.length > 0
        ? worksWith.join(', ')
        : null;
  const isUniversal =
    !rawLabel ||
    Boolean(item?.worksWithInfo?.isUniversal) ||
    worksWith.some((v) => v === '*' || v.toLowerCase() === 'all' || v.toLowerCase() === 'any') ||
    /^(?:all|any|universal)(?:\s+harnesses)?$/i.test(rawLabel);
  return {
    worksWith,
    worksWithLabel: rawLabel,
    isUniversal,
  };
}

export async function runRegistryUpdate(ctx, { json = false } = {}) {
  const flags = ctx?.flags instanceof Set ? ctx.flags : new Set();
  const { debugLog = () => {}, signal = null } = ctx || {};
  const quiet = isQuietMode(ctx);
  throwIfAborted(signal);
  const cfg = loadConfig();
  const registryUrl = cfg.registryUrl || DEFAULT_REGISTRY_URL;
  debugLog('registry:update:start', { registryUrl: redactUrlForLog(registryUrl) });

  const progress = createCliProgress({
    flags,
    json: Boolean(json),
    plain: isPlainMode(ctx),
    quiet,
    signal,
    configNoColor: cfg.noColor === true,
    reducedMotion: Boolean(cfg.reducedMotion),
    iconMode: ctx.cliIconOverride || undefined,
  });

  let getRegistryStatus;
  let res;
  progress.start('Updating Discover catalog registry...');
  try {
    const mod = await import('../registry.js');
    getRegistryStatus = mod.getRegistryStatus;
    throwIfAborted(signal);
    res = await raceWithAbort(mod.refreshRemoteRegistry({ force: true, registryUrl, signal }), signal);
    throwIfAborted(signal);
  } catch (err) {
    if (!(err instanceof CliError) && !isAbortError(err) && !signal?.aborted) {
      progress.fail(err?.message || 'Registry update failed');
    }
    throw err;
  } finally {
    progress.stop();
  }
  const safeError = res.error ? redactUrlsInText(cleanSingleLine(res.error)) : null;
  debugLog('registry:update:done', {
    ok: Boolean(res.ok),
    cached: Boolean(res.cached),
    persisted: Boolean(res.status?.cacheFile),
    error: safeError,
  });

  if (!res.ok) {
    const status = sanitizeRegistryStatusForOutput(getRegistryStatus({ registryUrl }));
    throw new CliError(`Registry update failed: ${safeError || 'Unknown error'}`, {
      exitCode: 1,
      code: 'REGISTRY_UPDATE_FAILED',
      hint: `Using ${status.source} catalog (${status.counts.total} items).`,
      details: { status },
    });
  }

  const rawStatus = res.status || getRegistryStatus({ registryUrl });
  const status = sanitizeRegistryStatusForOutput(rawStatus);
  const diff = res.diff || null;
  if (!rawStatus?.cacheFile) {
    const targetCache = status?.targetCacheFile ? ` (${cleanSingleLine(status.targetCacheFile)})` : '';
    const errMsg = `Registry update fetched the catalog, but could not persist it to disk cache${targetCache}.`;
    throw new CliError(errMsg, {
      exitCode: 1,
      code: 'CACHE_WRITE_FAILED',
      details: { cached: Boolean(res.cached), status, diff },
    });
  }

  if (json) {
    console.log(JSON.stringify({ ok: true, cached: Boolean(res.cached), status, diff }, null, 2));
    return res;
  }
  if (isPlainMode(ctx)) {
    writePlainRecords([
      [
        'ok',
        status.source || null,
        status.updatedAt || null,
        String(diff?.added ?? 0),
        String(diff?.updated ?? 0),
        String(diff?.removed ?? 0),
        String(status.counts?.total ?? 0),
      ],
    ]);
    return res;
  }
  if (quiet) {
    return res;
  }

  const displayUrl = status.registryUrl ? linkUrl(status.registryUrl) : DEFAULT_REGISTRY_URL;
  console.log(`\n${c.bold(c.green('✓ Discover Registry Updated'))}`);
  console.log(`  URL:       ${c.gray(displayUrl)}`);
  console.log(`  Source:    ${c.green(status.source)}${status.updatedAt ? c.gray(` · updatedAt ${status.updatedAt}`) : ''}`);
  if (status.cacheFile) {
    console.log(`  Cache:     ${c.gray(status.cacheFile)}`);
  }

  if (diff && diff.changed) {
    console.log(
      `  Changes:   ${c.green(`+${diff.added} added`)} · ${c.yellow(`~${diff.updated} updated`)} · ${c.red(`-${diff.removed} removed`)}`
    );
    const categories = ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses'];
    for (const cat of categories) {
      const catDiff = diff.byCategory?.[cat];
      if (!catDiff || (!catDiff.addedCount && !catDiff.updatedCount && !catDiff.removedCount)) continue;
      const parts = [];
      if (catDiff.addedCount) {
        const sample = catDiff.added.slice(0, 6).join(', ') + (catDiff.added.length > 6 ? ', …' : '');
        parts.push(c.green(`+${catDiff.addedCount} (${sample})`));
      }
      if (catDiff.updatedCount) {
        const sample = catDiff.updated.slice(0, 6).join(', ') + (catDiff.updated.length > 6 ? ', …' : '');
        parts.push(c.yellow(`~${catDiff.updatedCount} (${sample})`));
      }
      if (catDiff.removedCount) {
        const sample = catDiff.removed.slice(0, 6).join(', ') + (catDiff.removed.length > 6 ? ', …' : '');
        parts.push(c.red(`-${catDiff.removedCount} (${sample})`));
      }
      console.log(`    ${padRight(c.cyan(cat), 12)} ${parts.join('  ')}`);
    }
  } else {
    console.log(`  Changes:   ${c.gray('No catalog changes detected (already up to date).')}`);
  }

  const cnt = status.counts;
  console.log(
    `  Catalog:   ${c.bold(`${cnt.total} total`)} ${c.gray(`(apps:${cnt.apps}, utilities:${cnt.utilities}, mcps:${cnt.mcps}, skills:${cnt.skills}, lsps:${cnt.lsps}, harnesses:${cnt.harnesses})`)}\n`
  );
  return res;
}

export async function cmdDiscover(ctx) {
  const { flags, positional, cliCategoryOverride, cliLimitOverride, signal } = ctx;
  throwIfAborted(signal);
  if (flags.has('--update')) {
    await runRegistryUpdate(ctx, { json: flags.has('--json') });
    return;
  }
  const [
    {
      buildDiscoverCatalog,
      applyDiscoverCategoryLimit,
      SKILL_CATEGORIES,
      normalizeSkillCategory,
      filterDiscoverBySkillCategory,
    },
    { scanHostHarnesses },
    { scanDesktopApps },
    { refreshRemoteRegistry },
    { checkLatestVersions, formatStars },
    { scanEcosystemAsync },
  ] = await Promise.all([
    import('../discover.js'),
    import('../scanner.js'),
    import('../desktop.js'),
    import('../registry.js'),
    import('../versions.js'),
    import('../ecosystem.js'),
  ]);

  const cfg = loadConfig();
  const kindFilter = positional[0]?.toLowerCase() || 'all';
  const aliasMap = {
    all: 'all',
    new: 'new',
    newest: 'new',
    cli: 'cli',
    tui: 'cli',
    app: 'app',
    apps: 'app',
    desktop: 'app',
    util: 'utility',
    utils: 'utility',
    utility: 'utility',
    utilities: 'utility',
    mcp: 'mcp',
    mcps: 'mcp',
    skill: 'skill',
    skills: 'skill',
    lsp: 'lsp',
    lsps: 'lsp',
  };
  const normFilter = aliasMap[kindFilter] || kindFilter;
  let skillCategoryFilter = null;
  if (flags.has('--category')) {
    const normalizedCat = normalizeSkillCategory(cliCategoryOverride);
    if (!normalizedCat) {
      const validSlugs = ['all', ...SKILL_CATEGORIES.map((s) => s.slug)].join(', ');
      throw new CliError(
        `Invalid --category "${cleanSingleLine(cliCategoryOverride || '')}". Valid skill categories: ${validSlugs}.`,
        {
          exitCode: 2,
          code: 'INVALID_ARG',
          hint: "Run 'hm discover --help' for valid categories.",
        }
      );
    }
    if (normFilter !== 'all' && normFilter !== 'skill') {
      throw new CliError('Option `--category` applies to Discover skills (`hm discover skills --category <slug>`).', {
        exitCode: 2,
        code: 'INVALID_ARG',
        hint: "Run 'hm discover skills --category <slug>'.",
      });
    }
    skillCategoryFilter = normalizedCat;
  }
  const effectiveFilter = skillCategoryFilter && normFilter === 'all' ? 'skill' : normFilter;
  const needsHarnesses = effectiveFilter === 'all' || effectiveFilter === 'cli' || effectiveFilter === 'new';
  const needsDesktop =
    (effectiveFilter === 'all' || effectiveFilter === 'app' || effectiveFilter === 'new') &&
    (flags.has('--desktop') || (!flags.has('--no-desktop') && cfg.detectDesktopApps));

  let limitPerCat = typeof cfg.discoverLimitPerCategory === 'number' ? cfg.discoverLimitPerCategory : 10;
  if (cliLimitOverride !== null) {
    if (cliLimitOverride.toLowerCase() === 'all' || cliLimitOverride === '0') {
      limitPerCat = 0;
    } else {
      const parsed = Number(cliLimitOverride);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new CliError(`Invalid --limit value "${cleanSingleLine(cliLimitOverride)}". Use a positive integer or "all".`, {
          exitCode: 2,
          code: 'INVALID_ARG',
          hint: "Example: 'hm discover --limit 10' or 'hm discover --limit all'.",
        });
      }
      limitPerCat = parsed;
    }
  }

  const isFresh = flags.has('--fresh');
  const progress = createCliProgress({
    flags,
    plain: isPlainMode(ctx),
    quiet: isQuietMode(ctx),
    signal,
    configNoColor: cfg.noColor === true,
    reducedMotion: Boolean(cfg.reducedMotion),
    iconMode: ctx.cliIconOverride || undefined,
  });

  let hostRes;
  let desktopInfo;
  let regRes;
  let harnesses;
  let ecosystem;
  progress.start(isFresh ? 'Refreshing Discover catalog and live versions...' : 'Loading Discover catalog...');
  try {
    [hostRes, desktopInfo, regRes] = await raceWithAbort(
      Promise.all([
        needsHarnesses ? scanHostHarnesses({ signal }) : Promise.resolve({ harnesses: [] }),
        needsDesktop
          ? scanDesktopApps({ signal })
          : Promise.resolve({ apps: [], installed: [], appxAvailable: false }),
        refreshRemoteRegistry({ force: isFresh, signal }).catch((err) => {
          if (signal?.aborted || isAbortError(err)) throw err;
          return null;
        }),
      ]),
      signal
    );
    throwIfAborted(signal);
    harnesses = hostRes.harnesses;
    if (needsHarnesses) {
      progress.update(isFresh ? 'Fetching latest versions and GitHub stars...' : 'Checking harness versions...');
      await raceWithAbort(
        checkLatestVersions(harnesses, { force: isFresh, includeStars: true, signal }),
        signal
      );
      throwIfAborted(signal);
    }
    progress.update('Scanning local ecosystem...');
    ecosystem = await scanEcosystemAsync({
      signal,
      ...(regRes?.registry ? { registry: regRes.registry } : {}),
    });
    throwIfAborted(signal);
  } catch (err) {
    if (!(err instanceof CliError) && !isAbortError(err) && !signal?.aborted) {
      progress.fail(err?.message || 'Discover scan failed');
    }
    throw err;
  } finally {
    progress.stop();
  }
  // Filter & sort the full catalog FIRST, then cap per category so `new` and filtered items aren't dropped early
  const onlyNewOrHot = flags.has('--new');
  const sortTrending = flags.has('--trending');
  const fullItems = buildDiscoverCatalog(
    { harnesses, desktopInfo, ecosystem },
    { registry: regRes?.registry, harnessesScanned: needsHarnesses }
  );
  let filtered =
    effectiveFilter === 'all'
      ? fullItems
      : effectiveFilter === 'new'
        ? fullItems.filter((it) => it.isNew).sort((a, b) => (b.addedAt || '').localeCompare(a.addedAt || ''))
        : effectiveFilter === 'cli'
          ? fullItems.filter((it) => it.discoverKind === 'cli' || it.discoverKind === 'tui')
          : fullItems.filter((it) => it.discoverKind === effectiveFilter);
  if (skillCategoryFilter && skillCategoryFilter !== 'all') {
    filtered = filterDiscoverBySkillCategory(filtered, skillCategoryFilter);
  }
  if (onlyNewOrHot) {
    filtered = filtered.filter((it) => (it.isNew || it.isTrending) && !it.archived);
  }
  if (sortTrending) {
    const momentum = (it) => (Number(it?.starDelta7d) || 0) * 4 + (Number(it?.starDelta30d) || 0);
    filtered = [...filtered].sort(
      (a, b) =>
        (a.archived ? 1 : 0) - (b.archived ? 1 : 0) ||
        momentum(b) - momentum(a) ||
        (b.isNew ? 1 : 0) - (a.isNew ? 1 : 0) ||
        (b.stars || 0) - (a.stars || 0) ||
        (a.popularRank ?? 99) - (b.popularRank ?? 99) ||
        String(a.name || '').localeCompare(String(b.name || ''))
    );
  }
  const items = applyDiscoverCategoryLimit(filtered, limitPerCat);

  if (flags.has('--json')) {
    const jsonItems = items.map((it) => {
      const compat = resolveDiscoverWorksWith(it);
      return {
        ...it,
        starDelta7d: it.starDelta7d ?? null,
        starDelta30d: it.starDelta30d ?? null,
        lastPushedAt: it.lastPushedAt ?? null,
        archived: Boolean(it.archived),
        isTrending: Boolean(it.isTrending),
        isStale: Boolean(it.isStale),
        velocityLabel: typeof it.velocityLabel === 'string' ? it.velocityLabel : '',
        worksWith: compat.worksWith,
        worksWithLabel: compat.worksWithLabel,
        platforms: Array.isArray(it.platforms) ? it.platforms : null,
        ...(it.discoverKind === 'skill'
          ? {
              skillCategory: it.skillCategory || null,
              skillCategoryLabel: it.skillCategoryLabel || null,
            }
          : {}),
      };
    });
    console.log(JSON.stringify(jsonItems, null, 2));
    return;
  }

  if (isPlainMode(ctx)) {
    writePlainRecords(
      items.map((h) => {
        const category =
          h.discoverKind === 'skill' ? h.skillCategory || h.category || null : h.category || null;
        const rawInstallLabel =
          typeof h.defaultInstall?.label === 'string' ? h.defaultInstall.label.trim() : '';
        const installCmdOrUrl =
          rawInstallLabel && rawInstallLabel.toLowerCase() !== 'manual'
            ? rawInstallLabel
            : h.homepage || rawInstallLabel || null;
        return [
          h.id || null,
          h.discoverKind || 'cli',
          h.name || null,
          category,
          h.alreadyInstalled ? 'true' : 'false',
          installCmdOrUrl,
        ];
      })
    );
    return;
  }

  const cols = resolveCliColumns();
  const discoverCols = allocateColumnWidths(
    cols,
    [
      { key: 'type', min: 4, max: 6, weight: 0.2 },
      { key: 'id', min: 10, max: 22, weight: 1 },
      { key: 'name', min: 10, max: 22, weight: 1 },
      { key: 'stars', min: 5, max: 7, weight: 0.2 },
      { key: 'description', min: 12, flex: true, weight: 2.5 },
    ],
    2,
    2
  );
  const subIndent = cols >= 90 ? 8 : 4;
  const maxWorksLen = Math.max(12, Math.min(36, Math.floor((cols - subIndent) * 0.45)));

  const modeNotes = [effectiveFilter];
  if (skillCategoryFilter && skillCategoryFilter !== 'all') modeNotes.push(`category:${skillCategoryFilter}`);
  if (onlyNewOrHot) modeNotes.push('new & trending');
  if (sortTrending) modeNotes.push('trending');
  const outLines = [''];
  outLines.push(
    ...wrapIndentedText(
      `Discover AI Harnesses, Apps, Utilities, MCPs & Skills (${modeNotes.join(' · ')})`,
      cols,
      { indent: 0, continuationIndent: 0, style: (s) => c.bold(c.cyan(s)) }
    )
  );
  outLines.push('');
  outLines.push(
    formatTableRow(
      [c.bold('TYPE'), c.bold('ID'), c.bold('NAME'), c.bold('STARS'), c.bold('DESCRIPTION')],
      discoverCols,
      2,
      2
    )
  );
  outLines.push(c.gray(dividerLine(cols)));

  if (items.length === 0) {
    const emptyMsg =
      effectiveFilter === 'app' && IS_WSL
        ? 'No desktop GUI apps are available natively inside WSL. Run `hm discover apps` on your Windows host.'
        : 'No matching Discover entries.';
    outLines.push(`  ${c.gray(emptyMsg)}`);
  }
  for (const h of items) {
    const kindStr = h.discoverKind === 'utility' ? 'UTIL' : (h.discoverKind || 'cli').toUpperCase();
    const velClean = !h.archived && h.velocityLabel ? cleanSingleLine(h.velocityLabel) : '';
    const newTag = !h.archived && h.isNew ? ` ${c.yellow('[NEW]')}` : '';
    const hotTag =
      !h.archived && h.isTrending
        ? ` ${c.green(velClean ? `[HOT ${velClean}]` : '[HOT]')}`
        : velClean
          ? ` ${c.gray(`[${velClean}]`)}`
          : '';
    const archivedTag = h.archived ? ` ${c.yellow('[ARCHIVED]')}` : '';
    const skillCatTag = h.discoverKind === 'skill' && h.skillCategoryShortLabel ? ` ${c.cyan(`[${h.skillCategoryShortLabel}]`)}` : '';
    const stateTag = h.alreadyInstalled ? ` ${c.green('[installed]')}` : '';
    const nameDisplay = h.homepage ? linkUrl(h.homepage, h.name) : h.name;
    const descRaw = cleanSingleLine(h.description || '');
    const tagsSuffix = `${skillCatTag}${newTag}${hotTag}${archivedTag}${stateTag}`;
    const descColWidth = discoverCols[4] || 0;
    const tagsW = visibleLength(tagsSuffix);
    const descDisplay =
      tagsW > 0 && descColWidth > tagsW + 4
        ? `${truncateCell(descRaw, descColWidth - tagsW)}${tagsSuffix}`
        : tagsW > 0 && descColWidth > 0 && visibleLength(descRaw) + tagsW > descColWidth
          ? truncateCell(`${tagsSuffix.trimStart()} ${descRaw}`, descColWidth)
          : `${descRaw}${tagsSuffix}`;
    outLines.push(
      formatTableRow(
        [
          c.yellow(kindStr),
          c.cyan(h.id),
          nameDisplay,
          h.stars ? c.yellow(formatStars(h.stars)) : c.gray('—'),
          descDisplay,
        ],
        discoverCols,
        2,
        2
      )
    );
    const rawInstallLabel = cleanSingleLine(h.defaultInstall?.label || 'Manual');
    const rawInstallLine = `Install: ${rawInstallLabel}`;
    const safeId = cleanSingleLine(h.id || '');
    const canUseHmInstall = Boolean(h.defaultInstall?.cmd) && /^[A-Za-z0-9._-]+$/.test(safeId);
    const shortCmd = canUseHmInstall ? `hm install ${safeId}` : rawInstallLabel;
    const installLine =
      subIndent + visibleLength(rawInstallLine) <= cols
        ? rawInstallLine
        : canUseHmInstall
          ? `Install: ${shortCmd}`
          : rawInstallLine;
    const compat = resolveDiscoverWorksWith(h);
    const showWorksHint =
      Boolean(compat.worksWithLabel) &&
      (!compat.isUniversal ||
        h.discoverKind === 'utility' ||
        h.discoverKind === 'skill' ||
        h.discoverKind === 'mcp' ||
        h.discoverKind === 'lsp');
    const extraSegments = [];
    if (showWorksHint) {
      const compactLabel = truncateCell(compat.worksWithLabel, maxWorksLen);
      extraSegments.push(c.cyan(`[works: ${compactLabel}]`));
    }
    if (h.homepage) {
      extraSegments.push(c.gray(linkUrl(h.homepage)));
    }
    if (subIndent + visibleLength(installLine) <= cols) {
      outLines.push(
        ...wrapSegments([c.gray(installLine), ...extraSegments], cols, {
          indent: subIndent,
          continuationIndent: subIndent,
          sep: '  ·  ',
        })
      );
    } else if (canUseHmInstall && 4 + visibleLength(shortCmd) <= cols) {
      outLines.push(`${' '.repeat(Math.min(2, subIndent))}${c.gray('Install:')}`);
      outLines.push(`    ${c.gray(shortCmd)}`);
      if (extraSegments.length > 0) {
        outLines.push(
          ...wrapSegments(extraSegments, cols, {
            indent: subIndent,
            continuationIndent: subIndent,
            sep: '  ·  ',
          })
        );
      }
    } else {
      // Keep non-installable manual instructions / commands intact on dedicated wrapped lines without truncation.
      outLines.push(
        ...wrapIndentedText(rawInstallLabel, cols, {
          indent: Math.min(2, subIndent),
          continuationIndent: subIndent,
          prefix: c.gray('Install: '),
          style: c.gray,
          preserveWhitespace: true,
        })
      );
      if (extraSegments.length > 0) {
        outLines.push(
          ...wrapSegments(extraSegments, cols, {
            indent: subIndent,
            continuationIndent: subIndent,
            sep: '  ·  ',
          })
        );
      }
    }
  }
  outLines.push('');
  outLines.push(
    ...wrapSegments(
      [
        `Filter: ${c.bold('hm discover [new|cli|apps|utils|mcp|skills|lsp]')}`,
        `Flags: ${c.bold('--new')} ${c.bold('--trending')}`,
        `Cap: ${c.bold(limitPerCat > 0 ? `top ${limitPerCat}/cat` : 'all')} (--limit <N|all>)`,
        `Refresh: ${c.bold('hm discover --update')}`,
        `Install: ${c.bold('hm install <id>')}`,
      ],
      cols,
      { indent: 2, continuationIndent: 4, sep: '  ·  ' }
    )
  );
  outLines.push('');
  await writePagedOutput(`${outLines.join('\n')}\n`, ctx);
}

export async function cmdUpdate(ctx, deps = null) {
  const { flags, positional, signal } = ctx;
  const quiet = isQuietMode(ctx);
  throwIfAborted(signal);
  const targetId = positional[0]?.toLowerCase();
  if (!flags.has('--all') && !targetId) {
    throwMissingArgumentError(findCommandSpec('update'), 'Missing required harness <id> (or pass --all).');
  }
  const [{ scanHostHarnesses }, { checkLatestVersions }, { updateHostHarness }] =
    deps?.scanner && deps?.versions && deps?.updater
      ? [deps.scanner, deps.versions, deps.updater]
      : await Promise.all([
          import('../scanner.js'),
          import('../versions.js'),
          import('../updater.js'),
        ]);
  throwIfAborted(signal);
  const { harnesses } = await raceWithAbort(scanHostHarnesses({ signal }), signal);
  throwIfAborted(signal);
  await raceWithAbort(checkLatestVersions(harnesses, { force: true, includeStars: false, signal }), signal);
  throwIfAborted(signal);
  const installed = harnesses.filter((h) => h.installed);

  const runUpdateWithQuietErrors = async (harness) => {
    let sawErr = false;
    const onLine = (line, isErr) => {
      if (isErr) {
        sawErr = true;
        console.error(cErr.red(line));
      } else if (!quiet) {
        console.log(line);
      }
    };
    const res = await updateHostHarness(harness, onLine, { signal });
    if (signal?.aborted || res?.cancelled) {
      throw createAbortError('Update aborted');
    }
    if (quiet && !res?.ok) {
      if (res?.skipped) {
        const reason = sanitizeCliErrorText(
          harness.updateAction?.label || 'No automated update command available.'
        );
        console.error(cErr.red(`[${cleanSingleLine(harness.name || harness.id)}] ${reason}`));
      } else if (!sawErr) {
        const exitCode = Number.isInteger(res?.code) ? res.code : 1;
        console.error(cErr.red(`${cleanSingleLine(harness.name || harness.id)}: update failed (exit ${exitCode})`));
      }
    }
    return res;
  };

  if (flags.has('--all')) {
    const targets = installed.filter((h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && h.updateAction?.cmd);
    const manualTargets = installed.filter((h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && !h.updateAction?.cmd);
    if (targets.length === 0 && manualTargets.length === 0) {
      if (!quiet) {
        console.log(c.green('All updatable harnesses are already up to date!'));
      }
      return;
    }
    let failed = 0;
    for (const h of targets) {
      throwIfAborted(signal);
      if (!quiet) {
        console.log(c.bold(c.cyan(`\n=== Updating ${h.name} (${h.installedVersion} -> ${h.latestVersion}) ===`)));
        if (h.updateAction?.note) {
          console.log(c.yellow(`Note: ${cleanSingleLine(h.updateAction.note)}`));
        }
      }
      const res = await runUpdateWithQuietErrors(h);
      if (!res.ok) failed++;
    }
    if (!quiet && manualTargets.length > 0) {
      console.log(c.bold(c.yellow(`\nManual update / migration required (${manualTargets.length}):`)));
      for (const h of manualTargets) {
        console.log(
          `  • ${c.bold(h.name)} (${cleanSingleLine(String(h.installedVersion || '—'))} -> ${cleanSingleLine(String(h.latestVersion || '—'))}): ${cleanSingleLine(h.updateAction?.label || 'Manual update required')}`
        );
        if (h.updateAction?.note) {
          console.log(`    ${c.yellow(`Note: ${cleanSingleLine(h.updateAction.note)}`)}`);
        }
      }
    }
    if (failed > 0) process.exitCode = 1;
    return;
  }

  const target = installed.find((h) => h.id === targetId || h.commands.includes(targetId));
  if (!target) {
    throw new CliError(`Harness "${cleanSingleLine(targetId)}" is not installed on ${getPlatformLabel()}.`, {
      exitCode: 1,
      code: 'NOT_INSTALLED',
      hint: "Run 'hm status' to see installed harnesses.",
    });
  }

  throwIfAborted(signal);
  if (!quiet) {
    console.log(c.bold(c.cyan(`Updating ${target.name}…`)));
    if (target.updateAction?.note) {
      console.log(c.yellow(`Note: ${cleanSingleLine(target.updateAction.note)}`));
    }
  }
  const res = await runUpdateWithQuietErrors(target);
  process.exitCode = res.ok ? 0 : 1;
}

const BUILTIN_HARNESS_ID_SET = new Set(HARNESS_CATALOG.map((h) => h.id.toLowerCase()));

export function resolveInstallCandidate(
  targetId,
  {
    harnesses = [],
    desktopInfo = null,
    ecosystem = null,
    registry = null,
    getActiveRegistry = null,
    buildDiscoverCatalog,
    isEntrySupportedInEnvironment,
    envOpts = {},
  }
) {
  const normTarget = String(targetId || '').toLowerCase();
  const effectiveRegistry = registry || (typeof getActiveRegistry === 'function' ? getActiveRegistry() : null);
  const discoverItems = buildDiscoverCatalog(
    { harnesses, desktopInfo, ecosystem },
    {
      includeInstalledApps: true,
      includeInstalledHarnesses: true,
      includeUnsupportedPlatforms: true,
      ...envOpts,
      ...(effectiveRegistry ? { registry: effectiveRegistry } : {}),
    }
  );
  const discoverMirrorById = new Map();
  for (const it of discoverItems) {
    if ((it.discoverKind === 'cli' || it.discoverKind === 'tui') && !it.fromRemoteRegistry) {
      discoverMirrorById.set(it.id.toLowerCase(), it);
    }
  }
  const regHarnessById = new Map(((effectiveRegistry?.harnesses) || []).map((rh) => [String(rh.id || '').toLowerCase(), rh]));
  const scannedCliIds = new Set();
  const allCandidates = [];
  for (const h of harnesses) {
    const key = h.id.toLowerCase();
    if (!scannedCliIds.has(key)) {
      scannedCliIds.add(key);
      const mirror = discoverMirrorById.get(key);
      const isUserCustom = h.custom === true || !BUILTIN_HARNESS_ID_SET.has(key);
      const regMeta = isUserCustom ? null : regHarnessById.get(key);
      const kind = h.category === 'Agent TUI' ? 'tui' : 'cli';
      const mergedPlatforms =
        (Array.isArray(mirror?.platforms) && mirror.platforms.length > 0 && mirror.platforms) ||
        (!isUserCustom && Array.isArray(regMeta?.platforms) && regMeta.platforms.length > 0 && regMeta.platforms) ||
        h.platforms;
      const cand = {
        ...(regMeta ? { installWin: regMeta.installWin, installMac: regMeta.installMac, installUnix: regMeta.installUnix, installLinux: regMeta.installLinux, install: regMeta.install } : {}),
        ...h,
        ...(mirror?.defaultInstall ? { defaultInstall: mirror.defaultInstall } : {}),
        ...(mergedPlatforms ? { platforms: mergedPlatforms } : {}),
        _kind: kind,
      };
      allCandidates.push(cand);
    }
  }
  for (const it of discoverItems) {
    const key = it.id.toLowerCase();
    // Only deduplicate the Discover mirror of an already-scanned local CLI harness;
    // preserve distinct items across categories so cross-category ID collisions are caught as ambiguous.
    const isScannedHarnessMirror =
      scannedCliIds.has(key) && (it.discoverKind === 'cli' || it.discoverKind === 'tui') && !it.fromRemoteRegistry;
    if (isScannedHarnessMirror) continue;
    allCandidates.push(it);
  }

  const isSupported = (cand) => isEntrySupportedInEnvironment(cand, cand.discoverKind || cand._kind || 'cli', envOpts);

  // 1. Prefer exact canonical ID match across the FULL catalog BEFORE platform filtering
  //    so an unsupported exact ID fails closed rather than falling through to a different item's alias.
  const exactMatches = allCandidates.filter((it) => it.id.toLowerCase() === normTarget);
  if (exactMatches.length === 1) {
    const match = exactMatches[0];
    if (!isSupported(match)) {
      return { target: null, exact: true, unsupported: match, ambiguous: null };
    }
    return { target: match, exact: true, unsupported: null, ambiguous: null };
  }
  if (exactMatches.length > 1) {
    return { target: null, exact: true, unsupported: null, ambiguous: exactMatches };
  }

  // 2. Fallback to short alias / command ONLY when unambiguous among supported items
  const matchesAlias = (it) =>
    it.id.toLowerCase().replace(/^(?:app|util|mcp|skill|lsp)-/, '') === normTarget ||
    (Array.isArray(it.commands) && it.commands.some((cmdName) => cmdName.toLowerCase() === normTarget)) ||
    (it.checkCmd && it.checkCmd.toLowerCase() === normTarget);

  const supportedCandidates = allCandidates.filter(isSupported);
  const aliasMatches = supportedCandidates.filter(matchesAlias);
  if (aliasMatches.length === 1) return { target: aliasMatches[0], exact: false, unsupported: null, ambiguous: null };
  if (aliasMatches.length > 1) return { target: null, exact: false, unsupported: null, ambiguous: aliasMatches };

  // If no supported item matched the alias, check if an unsupported item matched so we can explain why.
  const unsupportedAliasMatches = allCandidates.filter((it) => !isSupported(it) && matchesAlias(it));
  if (unsupportedAliasMatches.length === 1) {
    return { target: null, exact: false, unsupported: unsupportedAliasMatches[0], ambiguous: null };
  }
  if (unsupportedAliasMatches.length > 1) {
    return { target: null, exact: false, unsupported: null, ambiguous: unsupportedAliasMatches };
  }
  return { target: null, exact: false, unsupported: null, ambiguous: null };
}

export async function cmdInstall(ctx, deps = null) {
  const { flags, positional, signal } = ctx;
  throwIfAborted(signal);
  const targetId = positional[0]?.toLowerCase();
  if (!targetId) {
    throwMissingArgumentError(findCommandSpec('install'), 'Missing required item <id>.');
  }
  const [
    { scanHostHarnesses },
    { scanDesktopApps },
    { scanEcosystemAsync },
    { buildDiscoverCatalog, isEntrySupportedInEnvironment },
    { getActiveRegistry, refreshRemoteRegistry },
    { installDiscoverHarness },
  ] = await Promise.all([
    deps?.scanner ? Promise.resolve(deps.scanner) : import('../scanner.js'),
    deps?.desktop ? Promise.resolve(deps.desktop) : import('../desktop.js'),
    deps?.ecosystem ? Promise.resolve(deps.ecosystem) : import('../ecosystem.js'),
    deps?.discover ? Promise.resolve(deps.discover) : import('../discover.js'),
    deps?.registry ? Promise.resolve(deps.registry) : import('../registry.js'),
    deps?.updater ? Promise.resolve(deps.updater) : import('../updater.js'),
  ]);
  throwIfAborted(signal);
  const cfg = loadConfig();
  const detectDesktop = flags.has('--desktop') || (!flags.has('--no-desktop') && cfg.detectDesktopApps);
  const [{ harnesses }, desktopInfo] = await raceWithAbort(
    Promise.all([
      scanHostHarnesses({ signal }),
      detectDesktop
        ? scanDesktopApps({ signal })
        : Promise.resolve({ apps: [], installed: [], appxAvailable: false }),
    ]),
    signal
  );
  throwIfAborted(signal);
  const ecosystem = await scanEcosystemAsync({ signal });
  throwIfAborted(signal);

  const initialRegistry = getActiveRegistry();
  const resolveCandidates = (registryOverride = null) =>
    resolveInstallCandidate(targetId, {
      harnesses,
      desktopInfo,
      ecosystem,
      registry: registryOverride || initialRegistry,
      getActiveRegistry,
      buildDiscoverCatalog,
      isEntrySupportedInEnvironment,
    });

  let resolved = resolveCandidates();
  // Whenever there is no exact canonical ID locally (miss, alias-only, or ambiguous alias),
  // refresh the remote registry once so a fresh canonical remote ID wins before alias ambiguity.
  if (!resolved.exact) {
    const regRes = await raceWithAbort(
      refreshRemoteRegistry({ force: true, signal }).catch((err) => {
        if (signal?.aborted || isAbortError(err)) throw err;
        return null;
      }),
      signal
    );
    throwIfAborted(signal);
    if (regRes?.registry) {
      resolved = resolveCandidates(regRes.registry);
    }
  }
  if (resolved.unsupported) {
    throw new CliError(
      `Item "${cleanSingleLine(resolved.unsupported.id)}" (${cleanSingleLine(resolved.unsupported.name || resolved.unsupported.id)}) is not supported on ${getPlatformLabel()}.`,
      {
        exitCode: 1,
        code: 'UNSUPPORTED_PLATFORM',
        hint: "Run 'hm discover' to see items supported in this environment.",
      }
    );
  }
  if (resolved.ambiguous) {
    if (resolved.exact) {
      const details = resolved.ambiguous
        .map((m) => `${m.id} (${m.discoverKind || m._kind || 'item'}: ${m.name})`)
        .join(', ');
      throw new CliError(`Conflicting exact ID "${cleanSingleLine(targetId)}" across multiple items: ${details}.`, {
        exitCode: 1,
        code: 'AMBIGUOUS_ID',
        hint: 'Rename the custom entry or install via the TUI Discover tab.',
      });
    }
    throw new CliError(
      `Ambiguous ID "${cleanSingleLine(targetId)}". Specify one of: ${resolved.ambiguous.map((m) => m.id).join(', ')}`,
      {
        exitCode: 1,
        code: 'AMBIGUOUS_ID',
        hint: "Run 'hm discover' to inspect exact canonical IDs.",
      }
    );
  }
  const target = resolved.target;

  if (!target) {
    throw new CliError(`Unknown item "${cleanSingleLine(targetId)}".`, {
      exitCode: 1,
      code: 'NOT_FOUND',
      hint: "Run 'hm discover' to see available IDs.",
    });
  }
  if (target.alreadyInstalled && target.discoverKind === 'app') {
    if (!isQuietMode(ctx)) {
      console.log(c.green(`${target.name} is already installed on this machine.`));
    }
    return;
  }
  throwIfAborted(signal);
  const quiet = isQuietMode(ctx);
  if (!quiet) {
    console.log(c.bold(c.cyan(`Installing ${target.name}…`)));
  }
  let sawErr = false;
  const res = await installDiscoverHarness(
    target,
    (line, isErr) => {
      if (isErr) {
        sawErr = true;
        console.error(cErr.red(line));
      } else if (!quiet) {
        console.log(line);
      }
    },
    { signal }
  );
  if (signal?.aborted || res?.cancelled) {
    throw createAbortError('Install aborted');
  }
  if (quiet && !res?.ok) {
    if (res?.skipped) {
      const reason = sanitizeCliErrorText(
        target.defaultInstall?.label || 'No automated install command available.'
      );
      console.error(cErr.red(`[${cleanSingleLine(target.name || target.id)}] ${reason}`));
    } else if (!sawErr) {
      const exitCode = Number.isInteger(res?.code) ? res.code : 1;
      console.error(cErr.red(`${cleanSingleLine(target.name || target.id)}: install failed (exit ${exitCode})`));
    }
  }
  process.exitCode = res.ok ? 0 : 1;
}

export async function cmdSelfUpdate(ctx) {
  const { flags, signal } = ctx;
  throwIfAborted(signal);
  const { checkSelfUpdate, runSelfUpdate } = await import('../self-update.js');
  throwIfAborted(signal);
  const check = await raceWithAbort(checkSelfUpdate({ force: true, signal }), signal);
  throwIfAborted(signal);
  const isJson = flags.has('--json');
  const quiet = isQuietMode(ctx);
  const applyRequested = flags.has('--apply');
  // Preserve read-only behavior for `hm self-update --check` AND legacy `hm self-update --json`
  // (require explicit `--apply` to mutate the checkout when `--json` is used).
  if (flags.has('--check') || (isJson && !applyRequested)) {
    if (check.error) process.exitCode = 1;
    if (isJson) {
      console.log(JSON.stringify(check, null, 2));
      return;
    }
    if (check.error) {
      throw new CliError(`Could not check for updates: ${check.error}`, {
        exitCode: 1,
        code: 'SELF_UPDATE_CHECK_FAILED',
      });
    }
    if (quiet) {
      if (check.updateAvailable && check.latestVersion) {
        console.log(cleanSingleLine(check.latestVersion));
      }
      return;
    }
    if (check.updateAvailable) {
      console.log(
        c.yellow(`Update available: hm v${check.currentVersion} → v${check.latestVersion} (${linkUrl(check.releaseUrl)})`)
      );
      console.log(`Run ${c.bold('hm self-update')} to update.`);
    } else {
      console.log(c.green(`hm v${check.currentVersion} is up to date.`));
    }
    return;
  }

  if (check.error && !flags.has('--force')) {
    throw new CliError(`Could not verify latest release (${check.error}).`, {
      exitCode: 1,
      code: 'SELF_UPDATE_CHECK_FAILED',
      hint: 'Pass --force to attempt self-update anyway.',
      details: { check },
    });
  }

  const logs = [];
  const lastPartialIdx = { stdout: -1, stderr: -1 };
  let retainedLogBytes = 0;
  let logsTruncated = false;
  const MAX_JSON_LOG_BYTES = 64 * 1024;
  const MAX_JSON_LOG_ENTRIES = 500;
  const ENTRY_OVERHEAD_BYTES = 32;
  const canPromptCleanup = !isJson && !flags.has('--no-input') && canPromptInteractively(ctx);
  const assumeYes = flags.has('--yes') || flags.has('-y');
  const res = await runSelfUpdate(
    (line, isErr, meta) => {
      if (isJson) {
        const errFlag = Boolean(isErr);
        const streamKey = errFlag ? 'stderr' : 'stdout';
        const text = String(line ?? '');
        const isReplace = Boolean(meta && meta.replace === true);
        if (isReplace) {
          const targetIdx = lastPartialIdx[streamKey];
          if (targetIdx >= 0 && targetIdx < logs.length && logs[targetIdx].isErr === errFlag) {
            const prevBytes = Buffer.byteLength(logs[targetIdx].line, 'utf8');
            const nextBytes = Buffer.byteLength(text, 'utf8');
            if (retainedLogBytes - prevBytes + nextBytes <= MAX_JSON_LOG_BYTES) {
              logs[targetIdx].line = text;
              retainedLogBytes = retainedLogBytes - prevBytes + nextBytes;
              return;
            }
            logsTruncated = true;
            return;
          }
          if (logsTruncated) return;
        }
        const addBytes = Buffer.byteLength(text, 'utf8') + ENTRY_OVERHEAD_BYTES;
        if (logs.length >= MAX_JSON_LOG_ENTRIES || retainedLogBytes + addBytes > MAX_JSON_LOG_BYTES) {
          logsTruncated = true;
          lastPartialIdx[streamKey] = -1;
          return;
        }
        const idx = logs.length;
        logs.push({ line: text, isErr: errFlag });
        retainedLogBytes += addBytes;
        lastPartialIdx[streamKey] = idx;
      } else if (isErr) {
        console.error(cErr.red(line));
      } else if (!quiet) {
        console.log(line);
      }
    },
    {
      expectedVersion:
        check.updateAvailable
          ? check.latestVersion
          : check.installMode !== 'git' && !check.isGitCheckout
            ? check.latestVersion
            : null,
      force: flags.has('--force'),
      signal,
      confirmCleanup:
        canPromptCleanup || assumeYes
          ? async ({ path: collidingPath }) => {
              if (assumeYes) return true;
              return promptConfirm(
                `Remove verified standalone hm launcher at ${collidingPath} and retry npm update? [y/N]: `,
                { signal }
              );
            }
          : null,
    }
  );
  const completedAtomicSwap = Boolean(res?.updated || (res?.deferredCancel && !res?.cancelled));
  if (!completedAtomicSwap && (signal?.aborted || res?.cancelled)) {
    throw createAbortError('Self-update aborted');
  }
  process.exitCode = res.ok ? 0 : 1;
  if (isJson) {
    console.log(JSON.stringify({ ...res, check, logs, ...(logsTruncated ? { logsTruncated: true } : {}) }, null, 2));
  }
}

export async function cmdRegistry(ctx) {
  const { flags, positional, signal } = ctx;
  throwIfAborted(signal);
  const { getRegistryStatus } = await import('../registry.js');
  const action = positional[0]?.toLowerCase();
  const isJson = flags.has('--json');
  const quiet = isQuietMode(ctx);

  if (action === 'status') {
    const cfg = loadConfig();
    const status = sanitizeRegistryStatusForOutput(getRegistryStatus({ registryUrl: cfg.registryUrl || null }));
    if (isJson) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    const cnt = status.counts;
    if (!quiet) {
      console.log(`\n${c.bold(c.cyan('Discover Registry Status'))}\n`);
    }
    console.log(`  URL:         ${status.registryUrl ? c.cyan(linkUrl(status.registryUrl)) : c.red('(invalid URL)')}`);
    console.log(`  Source:      ${status.source === 'remote-cached' ? c.green('remote-cached') : c.yellow('bundled')}`);
    console.log(`  Schema:      v${status.version ?? '—'}`);
    console.log(`  Updated:     ${status.updatedAt || c.gray('—')}`);
    console.log(
      `  Cache age:   ${status.cacheAgeMs !== null ? c.cyan(formatAgeMs(status.cacheAgeMs)) : c.gray('not cached (using bundled baseline)')}`
    );
    console.log(
      `  Cache file:  ${status.cacheFile ? c.gray(status.cacheFile) : c.gray(`(none — target: ${status.targetCacheFile || 'n/a'})`)}`
    );
    console.log(
      `  Counts:      ${c.bold(`${cnt.total} total`)}  (apps: ${cnt.apps}, utilities: ${cnt.utilities}, mcps: ${cnt.mcps}, skills: ${cnt.skills}, lsps: ${cnt.lsps}, harnesses: ${cnt.harnesses})`
    );
    if (!quiet) {
      console.log(`\n  Refresh via ${c.bold('hm registry update')} (or ${c.bold('hm discover --update')}).\n`);
    }
    return;
  }

  if (action === 'update' || action === 'refresh') {
    await runRegistryUpdate(ctx, { json: isJson });
    return;
  }

  const spec = findCommandSpec('registry');
  if (!action) {
    throwMissingArgumentError(spec, 'Missing required action <status|update>.');
  }
  throw new CliError(`Unknown registry action "${cleanSingleLine(action)}".`, {
    exitCode: 2,
    code: 'INVALID_ARG',
    usage: spec?.usage || 'hm registry <status|update> [--json]',
    examples: spec?.examples?.slice(0, 2) || ['hm registry status', 'hm registry update'],
    hint: "Run 'hm registry --help' for details.",
  });
}
