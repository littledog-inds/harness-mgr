import { HM_WINGET_UPGRADE_HINT } from '../app-version.js';
import { brokenWarnings } from '../knowledge-consumers.js';
import { asciiVerbatim, asciiVerbatimData, c, cErr, padRight, visibleLength } from '../ansi.js';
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
import { isOfflineMode } from '../net.js';
import { createFailureReasonCollector } from './install-failure-reason.js';
import { IS_WSL, getPlatformLabel } from '../platform.js';
import {
  DEFAULT_REGISTRY_URL,
  canPromptInteractively,
  promptConfirm,
  cleanSingleLine,
  sanitizeCliErrorText,
  redactUrlForLog,
  redactUrlsInText,
  linkUrl,
  formatAgeMs,
  sanitizeRegistryStatusForOutput,
  findCommandSpec,
  isDryRun,
  CliError,
  throwMissingArgumentError,
  writePagedOutput,
  streamLineVerbatim,
  createAbortError,
  isAbortError,
  throwIfAborted,
  raceWithAbort,
  validateLimitValue,
  withCliActivity,
} from './shared.js';
import { createCliProgress } from './progress.js';
import { isPlainMode, isQuietMode, writePlainRecords } from './plain.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { hmConfigTargets } from '../auto-backup.js';
import { guardHarnessMutation, guardPreMutation, guardReinstall } from './pre-mutation.js';
import { captureSkillSnapshot, reportPostSkillUpdate } from './skill-update-hints.js';
import { runReviewedNpmScripts } from '../local-npm-update.js';
import { formatUpdateResultRecord } from './update-plan.js';
import {
  DISCOVER_KIND_ALIASES,
  formatDiscoverCliWhyTag,
  formatDiscoverJsonItem,
  selectDiscoverCliItems,
} from './discover-format.js';

import { dataStatus } from '../data-status.js';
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
  const pairsWith = Array.isArray(item?.pairsWith) ? item.pairsWith.map((v) => cleanSingleLine(String(v || ''))).filter(Boolean) : [];
  const pairsWithLabel = typeof item?.pairsWithLabel === 'string' && item.pairsWithLabel.trim() ? cleanSingleLine(item.pairsWithLabel) : pairsWith.length > 0 ? pairsWith.join(', ') : null;
  return { worksWith, worksWithLabel: rawLabel, isUniversal, pairsWith, pairsWithLabel };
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
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ok: true, cached: Boolean(res.cached), status, diff }, null, 2));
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

  if (res.updateNotice) console.log(res.updateNotice);
  const displayUrl = status.registryUrl ? linkUrl(status.registryUrl) : DEFAULT_REGISTRY_URL;
  console.log(`\n${c.bold(c.green('✓ Discover Registry Updated'))}`);
  console.log(`  URL:       ${c.gray(displayUrl)}`);
  console.log(`  Source:    ${c.green(status.source)}${status.updatedAt ? c.gray(` · updatedAt ${status.updatedAt}`) : ''}`);
  if (status.cacheFile) {
    console.log(`  Cache:     ${c.gray(asciiVerbatim(status.cacheFile))}`);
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
        const sample = catDiff.added.slice(0, 6).map(asciiVerbatim).join(', ') + (catDiff.added.length > 6 ? ', …' : '');
        parts.push(c.green(`+${catDiff.addedCount} (${sample})`));
      }
      if (catDiff.updatedCount) {
        const sample = catDiff.updated.slice(0, 6).map(asciiVerbatim).join(', ') + (catDiff.updated.length > 6 ? ', …' : '');
        parts.push(c.yellow(`~${catDiff.updatedCount} (${sample})`));
      }
      if (catDiff.removedCount) {
        const sample = catDiff.removed.slice(0, 6).map(asciiVerbatim).join(', ') + (catDiff.removed.length > 6 ? ', …' : '');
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
  const { flags, positional, cliCategoryOverride, cliLimitOverride, cliCwd, cliFeed, signal } = ctx;
  throwIfAborted(signal);
  if (positional[0]?.toLowerCase() === 'feeds') {
    return (await import('./discover-feeds.js')).cmdDiscoverFeeds(ctx);
  }
  if (flags.has('--update')) {
    await runRegistryUpdate(ctx, { json: flags.has('--json') });
    return;
  }
  const [
    {
      buildDiscoverCatalog,
      detectWorkspaceRepoSignals,
      ALL_SUB_CATEGORIES,
      getSubCategoriesForKind,
      resolveSubCategoryKind,
      normalizeSubCategory,
    },
    { scanHostHarnesses },
    { scanDesktopApps },
    { getActiveRegistry, refreshRemoteRegistry },
    { checkLatestVersions, formatStars },
    { scanEcosystemAsync },
    feedCli,
    feedMod,
    feedCfgMod,
  ] = await Promise.all([
    import('../discover.js'), import('../scanner.js'), import('../desktop.js'),
    import('../registry.js'), import('../versions.js'), import('../ecosystem.js'),
    import('./discover-feeds.js'), import('../discover-subscriptions.js'), import('../discover-feeds-config.js'),
  ]);

  const cfg = loadConfig();
  const kindFilter = positional[0]?.toLowerCase() || 'all';
  const normFilter = DISCOVER_KIND_ALIASES[kindFilter] || kindFilter;
  const isFeedLens = normFilter === 'essential' || normFilter === 'for-you';
  let subCategoryFilter = null;
  let inferredKindFromCategory = null;
  if (flags.has('--category')) {
    const scopedKind = normFilter !== 'all' && normFilter !== 'new' && !isFeedLens ? normFilter : null;
    const normalizedCat = normalizeSubCategory(cliCategoryOverride, scopedKind);
    if (!normalizedCat) {
      const allowedList = scopedKind ? getSubCategoriesForKind(scopedKind) : ALL_SUB_CATEGORIES;
      const validSlugs = ['all', ...allowedList.map((s) => s.slug)].join(', ');
      const scopeLabel = scopedKind ? `${scopedKind} ` : '';
      throw new CliError(
        `Invalid --category "${cleanSingleLine(cliCategoryOverride || '')}". Valid ${scopeLabel}categories: ${validSlugs}.`,
        {
          exitCode: 2,
          code: 'INVALID_ARG',
          hint: "Run 'hm discover --help' for valid categories.",
        }
      );
    }
    subCategoryFilter = normalizedCat;
    if (normalizedCat !== 'all' && normFilter === 'all') {
      inferredKindFromCategory = resolveSubCategoryKind(normalizedCat);
    }
  }
  const feedFilter = flags.has('--feed') ? String(cliFeed || '').trim().toLowerCase() : null;
  if (feedFilter && feedFilter !== 'all' && !feedCfgMod.findConfiguredFeed(cfg, feedFilter)) {
    throw new CliError(`Invalid --feed "${cleanSingleLine(cliFeed || '')}".`, { exitCode: 2, code: 'INVALID_ARG', hint: "Run 'hm discover feeds list' for feed IDs." });
  }
  const effectiveFilter = inferredKindFromCategory || normFilter;
  const effectiveIsFeedLens = effectiveFilter === 'essential' || effectiveFilter === 'for-you';
  const needsHarnesses = effectiveFilter === 'all' || effectiveFilter === 'cli' || effectiveFilter === 'new' || effectiveIsFeedLens;
  const forYouActive = feedFilter === 'for-you' || (!feedFilter && feedCfgMod.getSubscribedFeeds(cfg).some((f) => f.id === 'for-you'));
  const needsHarnessesForCompat = needsHarnesses || forYouActive;
  const desktopEnabled = flags.has('--desktop') || (!flags.has('--no-desktop') && cfg.detectDesktopApps);
  const needsDesktop = desktopEnabled && ['all', 'app', 'new', 'for-you'].includes(effectiveFilter);

  let limitPerCat = typeof cfg.discoverLimitPerCategory === 'number' ? cfg.discoverLimitPerCategory : 10;
  if (cliLimitOverride !== null) {
    const limRes = validateLimitValue(cliLimitOverride, 'hm discover');
    if (!limRes.ok) throw limRes.error;
    limitPerCat = limRes.limit;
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
        needsHarnessesForCompat ? scanHostHarnesses({ signal }) : Promise.resolve({ harnesses: [] }),
        needsDesktop
          ? scanDesktopApps({ signal })
          : Promise.resolve({ apps: [], installed: [], appxAvailable: false }),
        effectiveIsFeedLens && !isFresh
          ? Promise.resolve({ registry: getActiveRegistry({ registryUrl: cfg.registryUrl || DEFAULT_REGISTRY_URL, readOnly: true }) })
          : refreshRemoteRegistry({ force: isFresh, signal }).catch((err) => {
              if (signal?.aborted || isAbortError(err)) throw err;
              return null;
            }),
      ]),
      signal
    );
    throwIfAborted(signal);
    harnesses = hostRes.harnesses;
    if (needsHarnesses && (!effectiveIsFeedLens || isFresh)) {
      progress.update(isFresh ? 'Fetching latest versions and GitHub stars...' : 'Checking harness versions...');
      await raceWithAbort(
        checkLatestVersions(harnesses, { force: isFresh, includeStars: true, signal }),
        signal
      );
      throwIfAborted(signal);
    }
    progress.update('Scanning local ecosystem...');
    ecosystem = await scanEcosystemAsync({ signal, ...(regRes?.registry ? { registry: regRes.registry } : {}) });
    throwIfAborted(signal);
  } catch (err) {
    if (!(err instanceof CliError) && !isAbortError(err) && !signal?.aborted) progress.fail(err?.message || 'Discover scan failed');
    throw err;
  } finally {
    progress.stop();
  }
  if (regRes?.updateNotice && !flags.has('--json') && !isPlainMode(ctx) && !isQuietMode(ctx)) console.log(regRes.updateNotice);
  const feedSnapshots = isFresh
    ? (await feedMod.refreshSubscribedFeeds(cfg, { force: true, signal }).catch(() => null))?.snapshots || feedMod.loadCachedSubscribedFeedSnapshots(cfg)
    : feedMod.loadCachedSubscribedFeedSnapshots(cfg);
  // Filter & sort the full catalog FIRST, then cap per category so `new`, `essential`, and `for-you` aren't dropped early
  const onlyNewOrHot = flags.has('--new');
  const sortTrending = flags.has('--trending');
  const repoSnapshot = effectiveIsFeedLens ? detectWorkspaceRepoSignals(cliCwd || process.cwd()) : null;
  const fullItems = buildDiscoverCatalog(
    { harnesses, desktopInfo, ecosystem },
    { registry: regRes?.registry, harnessesScanned: needsHarnessesForCompat, includeFeeds: true, config: cfg, feedSnapshots, ascii: ctx.asciiMode }
  );
  const items = selectDiscoverCliItems(feedMod.filterDiscoverByFeed(fullItems, feedFilter || 'all'), effectiveFilter, {
    subCategoryFilter,
    onlyNewOrHot,
    sortTrending,
    limitPerCat,
    harnesses,
    desktopInfo,
    repoSnapshot,
  });

  if (flags.has('--json')) {
    console.log(JSON.stringify(items.map((it) => ({
      ...formatDiscoverJsonItem(it, resolveDiscoverWorksWith),
      ...(!desktopEnabled && it.discoverKind === 'app' ? { detectDesktopApps: false } : {}),
      ...feedCli.serializeDiscoverJsonItemFeedFields(it),
    })), null, 2));
    return;
  }

  if (isPlainMode(ctx)) {
    writePlainRecords(
      items.map((h) => {
        const category = h.discoverKind === 'skill' ? h.skillCategory || h.category || null : h.category || null;
        const rawInstallLabel = typeof h.defaultInstall?.label === 'string' ? h.defaultInstall.label.trim() : '';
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
  if (feedFilter && feedFilter !== 'all') modeNotes.push(`feed:${feedFilter}`);
  if (subCategoryFilter && subCategoryFilter !== 'all') modeNotes.push(`category:${subCategoryFilter}`);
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
  if (!desktopEnabled && !IS_WSL && (effectiveFilter === 'app' || items.some(it => it.discoverKind === 'app'))) {
    outLines.push(...wrapIndentedText('Desktop app detection is OFF. Run hm discover apps --desktop to check installed apps.', cols, { style: c.yellow }));
  }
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
        : effectiveFilter === 'for-you'
          ? 'No tailored recommendations right now — your essentials and detected repo stack look covered.'
          : 'No matching Discover entries.';
    outLines.push(`  ${c.gray(emptyMsg)}`);
  }
  for (const h of items) {
    const kindStr = h.discoverKind === 'utility' ? 'UTIL' : (h.discoverKind || 'cli').toUpperCase();
    const whyTag = formatDiscoverCliWhyTag(h, c);
    const velClean = !h.archived && h.velocityLabel ? cleanSingleLine(h.velocityLabel) : '';
    const newTag = !h.archived && h.isNew ? ` ${c.yellow('[NEW]')}` : '';
    const hotTag =
      !h.archived && h.isTrending
        ? ` ${c.green(velClean ? `[HOT ${velClean}]` : '[HOT]')}`
        : velClean
          ? ` ${c.gray(`[${velClean}]`)}`
          : '';
    const archivedTag = h.archived ? ` ${c.yellow('[ARCHIVED]')}` : '';
    const hmCoreTag = h.discoverKind === 'utility' && h.hmCore === true ? ` ${c.cyan('[HM Core]')}` : '';
    const subCatShort = h.subCategoryShortLabel || (h.discoverKind === 'skill' ? h.skillCategoryShortLabel : '');
    const subCatTag = subCatShort ? ` ${c.cyan(`[${subCatShort}]`)}` : '';
    const stateTag = h.alreadyInstalled ? ` ${c.green('[installed]')}` : '';
    const feedBadges = feedCli.formatDiscoverItemCliBadges(h, c);
    const nameDisplay = h.homepage ? linkUrl(h.homepage, h.name) : h.name;
    const descRaw = cleanSingleLine(h.description || '');
    const tagsSuffix = `${whyTag}${hmCoreTag}${subCatTag}${newTag}${hotTag}${archivedTag}${stateTag}${feedBadges}`;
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
        discoverCols, 2, 2
      )
    );
    for (const notice of h.deprecations || []) outLines.push(c.yellow(cleanSingleLine(notice)));
    const isUnvetted = feedMod.isUnvettedDiscoverItem(h);
    const rawInstallLabel = isUnvetted ? 'Unvetted feed item (inspect/open repo only)' : cleanSingleLine(h.defaultInstall?.label || 'Manual');
    const rawInstallLine = isUnvetted ? rawInstallLabel : `Install: ${rawInstallLabel}`;
    const safeId = cleanSingleLine(h.id || '');
    const canUseHmInstall = !isUnvetted && Boolean(h.defaultInstall?.cmd) && /^[A-Za-z0-9._-]+$/.test(safeId);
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
        `Filter: ${c.bold('hm discover [essential|for-you|new|cli|apps|utils|mcp|skills|lsp]')}`,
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

/**
 * Surface npm 11.20+ `allowScripts` blocked lifecycle scripts after an exit-0 update/install.
 * Never auto-approves (even if `--yes`/`-y` is passed); requires explicit interactive `[y/N]`
 * confirmation or prints exact two-step `npm --prefix ...` approve + rebuild commands.
 *
 * @param {any} res
 * @param {any} ctx
 * @param {{
 *   targetName?: string,
 *   canPrompt?: (ctx: any) => boolean,
 *   promptConfirmFn?: typeof promptConfirm,
 *   approveAndRebuildFn?: Function,
 *   spawnFn?: Function | null,
 *   log?: (msg: string) => void, errorLog?: (msg: string) => void, useStderr?: boolean,
 * }} [opts]
 */
export async function handleBlockedInstallScriptsCli(res, ctx = {}, opts = {}) {
  const blocked = Array.isArray(res?.blockedInstallScripts) ? res.blockedInstallScripts : [];
  const remediation = res?.allowScriptsRemediation || null;
  const remediationCommands = Array.isArray(remediation?.commands) ? remediation.commands : [];
  const blockedUpdate = res?.failureReason === 'npm-scripts-blocked';
  const rebuild = blockedUpdate && remediation?.includeRebuild === true;
  if ((!res?.ok && !blockedUpdate) || blocked.length === 0) {
    return {
      hasBlocked: false,
      approved: false,
      ok: Boolean(res?.ok),
      blockedInstallScripts: blocked,
      remediationCommands,
    };
  }

  const flags = ctx?.flags instanceof Set ? ctx.flags : new Set();
  const isJson = Boolean(ctx?.jsonMode || flags.has('--json'));
  if (isJson) {
    return {
      hasBlocked: true,
      approved: false,
      ok: Boolean(res.ok),
      blockedInstallScripts: blocked,
      remediationCommands,
    };
  }

  const log = typeof opts.log === 'function' ? opts.log : console.log;
  const errorLog = typeof opts.errorLog === 'function' ? opts.errorLog : console.error;
  const col = opts.useStderr || opts.log === console.error ? cErr : c;
  const targetLabel = opts.targetName ? ` for ${cleanSingleLine(opts.targetName)}` : '';
  const pkgCountLabel = blocked.length === 1 ? '1 package' : `${blocked.length} packages`;

  log('');
  if (blockedUpdate) log(col.bold(col.yellow(`npm blocked install scripts${targetLabel} (${pkgCountLabel}, exit 0):`)));
  else log(col.bold(col.yellow(`⚠ Warning: npm reported unreviewed install scripts not yet covered by allowScripts${targetLabel} (${pkgCountLabel}, exit 0):`)));
  for (const entry of blocked) {
    log(`  • ${col.bold(cleanSingleLine(entry.spec))} ${col.yellow(`(${cleanSingleLine(entry.scripts)})`)}`);
  }
  if (res?.blockedInstallScriptsIncomplete || blocked.some((b) => b?.incomplete)) {
    log(col.yellow('  Note: npm\'s warning was cut off mid-entry, so the script list above may be incomplete; check the npm output.'));
  }
  if (blockedUpdate) log(col.gray('  Review these scripts. Rebuild only if you trust them.'));
  else log(col.gray('  Review the script(s) above and update allowScripts policy if trusted (if scripts were blocked under strict mode, run `npm rebuild` afterward).'));

  const noInput = Boolean(ctx?.noInput || flags.has('--no-input'));
  const interactive =
    !noInput &&
    (typeof opts.canPrompt === 'function' ? opts.canPrompt(ctx) : canPromptInteractively(ctx));
  const pkgNames = Array.isArray(remediation?.pkgNames) ? remediation.pkgNames : [];
  const specs = Array.isArray(remediation?.specs) && remediation.specs.length > 0
    ? remediation.specs
    : blocked.map((b) => b.spec).filter(Boolean);

  const printManualRemediation = () => {
    if (remediation?.withheldReason) {
      log(col.yellow(`  ${cleanSingleLine(remediation.withheldReason)}`));
    }
    if (remediationCommands.length > 0) {
      log(
        col.yellow(
          remediation?.isGlobal
            ? '  For global npm installs, inspect existing user-level allow-scripts before updating (do not clobber unrelated approvals):'
            : rebuild ? '  To approve and rebuild after review, run:' : '  To record policy approval manually, run:'
        )
      );
      for (const cmdLine of remediationCommands) {
        log(`    ${col.cyan(cleanSingleLine(cmdLine))}`);
      }
    }
    if (!remediation?.isGlobal) {
      log(col.gray('  Or run `hm doctor --fix npm-allow-scripts` interactively.'));
    }
  };

  // Security: NEVER auto-approve postinstall scripts under generic `-y`/`--yes` or non-interactive mode.
  if (!interactive || !remediation?.canRunInPrefix || pkgNames.length === 0) {
    printManualRemediation();
    return {
      hasBlocked: true,
      approved: false,
      ok: Boolean(res.ok),
      blockedInstallScripts: blocked,
      remediationCommands,
    };
  }

  if (remediation.prefixDir) {
    log(col.gray(`  Prefix: ${cleanSingleLine(remediation.prefixDir)}`));
  }
  const promptFn = typeof opts.promptConfirmFn === 'function' ? opts.promptConfirmFn : promptConfirm;
  const specList = (specs.length > 0 ? specs : pkgNames).join(', ');
  const approved = await promptFn(
    rebuild
      ? `Approve and run install scripts for ${specList} with npm rebuild now? [y/N] `
      : `Record allowScripts policy approval for ${specList} now? [y/N] `,
    {
      input: ctx?.input || process.stdin,
      output: ctx?.output || process.stderr,
      signal: ctx?.signal || null,
    }
  );
  throwIfAborted(ctx?.signal);

  if (!approved) {
    log(col.yellow('  Skipped script approval.'));
    printManualRemediation();
    return {
      hasBlocked: true,
      approved: false,
      ok: Boolean(res.ok),
      blockedInstallScripts: blocked,
      remediationCommands,
    };
  }

  let approveAndRebuild = opts.approveAndRebuildFn;
  if (typeof approveAndRebuild !== 'function') {
    // Guarded: snapshots the prefix's package.json policy before the approval rewrites it.
    const [updater, { createGuardedMutators }] = await Promise.all([import('../updater.js'), import('../auto-backup.js')]);
    ({ approveAndRebuildNpmScripts: approveAndRebuild } = createGuardedMutators(updater, null));
  }
  const onLine = (line, isErr, meta) => {
    const text = streamLineVerbatim(line, meta);
    (isErr ? errorLog : log)(isErr ? cErr.red(text) : text);
  };
  const rebuildRes = await runReviewedNpmScripts(approveAndRebuild, remediation, {
    pkgNames,
    specs,
    prefixDir: remediation.prefixDir,
    onLine,
    signal: ctx?.signal || null,
    ...(typeof opts.spawnFn === 'function' ? { spawnFn: opts.spawnFn } : {}),
  });
  if (ctx?.signal?.aborted || rebuildRes?.cancelled) {
    throw createAbortError('Script approval aborted');
  }
  if (!rebuildRes?.ok) {
    errorLog(
      cErr.red(
        `✗ Failed while ${rebuild ? 'approving, rebuilding or checking the CLI' : 'recording allowScripts policy approval'} (${cleanSingleLine(rebuildRes?.error || 'unknown error')}).`
      )
    );
    return {
      hasBlocked: true,
      approved: true,
      ok: false,
      blockedInstallScripts: blocked,
      remediationCommands,
      rebuildResult: rebuildRes,
    };
  }
  if (rebuild) log(col.green(`✓ Rebuilt ${specList}. Live version: ${rebuildRes.afterVersion}.`));
  else log(col.green(`✓ Recorded allowScripts policy approval for ${specList}.`));
  return {
    hasBlocked: true,
    approved: true,
    ok: true,
    blockedInstallScripts: [],
    remediationCommands: [],
    rebuildResult: rebuildRes,
  };
}

function requireOnlinePackageCommand(command) {
  if (!isOfflineMode()) return;
  throw new CliError(`Cannot run \`hm ${command}\` while offline mode is active.`, {
    exitCode: 1,
    code: 'OFFLINE_MODE',
    hint: 'Disable offline mode (omit --offline, unset HM_OFFLINE, or run `hm config offline off`) and retry.',
  });
}

export async function cmdUpdate(ctx, deps = null) {
  const targetId = ctx.positional[0]?.toLowerCase();
  const targets = ctx.flags.has('--all') ? ['all'] : targetId ? [targetId] : [];
  return withCliActivity(ctx, { action: 'update', targets }, () => runUpdateCommand(ctx, deps));
}

async function runUpdateCommand(ctx, deps = null) {
  const { flags, positional, signal } = ctx;
  const quiet = isQuietMode(ctx);
  throwIfAborted(signal);
  const isJson = Boolean(ctx?.jsonMode || flags.has('--json'));
  const isDry = isDryRun(ctx);
  const isCheck = flags.has('--check');
  const isPreview = isDry || isCheck;
  const { isNodeUtilityTarget, parseUpdateTargetId } = await import('../update-target-id.js');
  const parsedTarget = parseUpdateTargetId(positional[0]);
  const targetId = parsedTarget.id;
  if (!flags.has('--all') && !targetId) {
    throwMissingArgumentError(findCommandSpec('update'), 'Missing required <id> (or pass --all).');
  }
  if (isNodeUtilityTarget(positional[0])) {
    if (!isDry) requireOnlinePackageCommand('update');
    const { updateNodeFromCli } = await import('./update-node.js');
    return updateNodeFromCli(ctx, { fromUpdateTarget: true });
  }
  requireOnlinePackageCommand('update');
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

  // Under -q the blocked-install-scripts warning must stay visible without polluting stdout.
  const blockedLogOpts = quiet ? { log: (msg) => console.error(msg), useStderr: true } : {};
  const runUpdateWithQuietErrors = async (harness, { snapshotTaken = false } = {}) => {
    let sawErr = false;
    const failureReason = createFailureReasonCollector();
    const onLine = (line, isErr, meta) => {
      if (isJson || meta?.isFailureHint) return;
      const text = streamLineVerbatim(line, meta);
      if (isErr) {
        sawErr = true;
        console.error(cErr.red(text));
      } else if (!quiet) {
        console.log(text);
      }
    };
    // Injected `deps` (tests) opt in with `deps.preMutation`; real runs always snapshot first.
    // No update command means nothing changes: don't spend a retention slot on it.
    if (!snapshotTaken && (harness.kind || 'harness') === 'harness' && harness.updateAction?.cmd && (!deps || deps.preMutation)) {
      await (deps?.preMutation || guardHarnessMutation)(ctx, 'update', [harness.id]);
    }
    let runTarget = harness;
    let runEnv = null;
    if ((harness.kind || 'harness') !== 'harness' && !(harness.kind === 'utility' && harness.id === 'util-node') && harness.updateAction?.cmd) {
      // Utilities, servers and apps (#632): run the manager found outside the current project checkout.
      const [{ resolveUpdateTargetOutsideCheckout }, resolveOutside] = await Promise.all([
        import('../update-targets.js'),
        deps?.resolveOutsideCheckout
          ? Promise.resolve(deps.resolveOutsideCheckout)
          : import('../utilities.js').then((m) => m.resolveInstallItemOutsideCheckout),
      ]);
      const safe = resolveUpdateTargetOutsideCheckout(harness, resolveOutside);
      if (safe.ok === false) {
        if (!isJson) console.error(cErr.red(`${cleanSingleLine(harness.name || harness.id)}: ${sanitizeCliErrorText(safe.error)}`));
        return { ok: false, code: null, error: safe.error };
      }
      runTarget = safe.target;
      runEnv = safe.env || null;
    }
    const rawRes = await updateHostHarness(runTarget, failureReason.tap(onLine), { signal, ...(runEnv ? { env: runEnv } : {}) });
    if (signal?.aborted || rawRes?.cancelled) {
      throw createAbortError('Update aborted');
    }
    const reasonCode = rawRes?.ok || rawRes?.skipped ? '' : rawRes?.failureReason || failureReason.reason();
    const failureHint =
      rawRes?.ok || rawRes?.skipped
        ? null
        : rawRes?.failureHint || failureReason.hint({ retriedWithSystemCerts: Boolean(rawRes?.retriedWithSystemCerts) });
    const res =
      reasonCode || failureHint
        ? { ...rawRes, ...(reasonCode ? { failureReason: reasonCode } : {}), ...(failureHint ? { failureHint } : {}) }
        : rawRes;
    if (quiet && !isJson && !res?.ok) {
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
    if (failureHint && !isJson) console.error(cErr.yellow(failureHint));
    return res;
  };

  const extraMod = await import('../update-target-scan.js');
  const loadExtraTargets = async (kinds, checkLatest = true) =>
    extraMod.normalizeExtraScan(
      await (deps
        ? Promise.resolve(typeof deps.extraTargets === 'function' ? deps.extraTargets({ kinds, signal, checkLatest }) : [])
        : extraMod.scanExtraUpdateTargets({ kinds, signal, checkLatest }))
    );

  if (flags.has('--all')) {
    const scanRes = await raceWithAbort(loadExtraTargets(), signal);
    throwIfAborted(signal);
    const { targets: extras } = scanRes;
    // Kinds whose scan or version check failed were not checked: report them, never "all up to date".
    const failedKinds = [...new Set([...scanRes.failedKinds, ...scanRes.uncheckedKinds])];
    if (failedKinds.length > 0 && !isJson) {
      console.error(cErr.yellow(`Warning: could not check all updates for ${failedKinds.join(', ')}.`));
    }
    const harnessTargets = installed.filter((h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && h.updateAction?.cmd);
    const targets = extraMod.uniqueBatchUpdates([...harnessTargets, ...extras.filter(extraMod.isAutoUpdatable)]);
    const manualTargets = [
      ...installed.filter((h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && !h.updateAction?.cmd),
      ...extras.filter(extraMod.isManualUpdate),
    ];
    // A kind whose scan failed was not checked: the batch is incomplete, so it never reports success.
    const scanFields = failedKinds.length > 0 ? { incomplete: true, failedKinds } : {};
    if (isPreview) {
      const { buildAllUpdatePreview, emitUpdatePreview } = await import('./update-plan.js');
      emitUpdatePreview(ctx, buildAllUpdatePreview({ installed, extras, plannedTargets: targets, manualTargets, failedKinds, checkOnly: isCheck && !isDry }), { isJson, quiet });
      return;
    }
    if (!isJson && !quiet) for (const row of installed) for (const w of brokenWarnings(row)) console.log(c.yellow(cleanSingleLine(w)));
    if (targets.length === 0 && manualTargets.length === 0) {
      ctx.activity?.skip();
      if (isJson) {
        console.log(JSON.stringify({ ok: failedKinds.length === 0, results: [], manualTargets: [], ...scanFields }, null, 2));
      } else if (!quiet && failedKinds.length === 0) {
        console.log(c.green('Everything hm can update is already up to date!'));
      }
      if (failedKinds.length > 0) process.exitCode = 1;
      return;
    }
    let failed = 0;
    const jsonResults = [];
    // One snapshot for the whole batch, so `--all` spends one retention slot, not one per harness.
    // Utilities, servers, and apps change no harness config, so only harness ids take a snapshot.
    if (harnessTargets.length > 0 && (!deps || deps.preMutation)) {
      await (deps?.preMutation || guardHarnessMutation)(ctx, 'update', harnessTargets.map((h) => h.id));
    }
    for (const h of targets) {
      throwIfAborted(signal);
      if (!isJson && !quiet) {
        console.log(
          c.bold(c.cyan(`\n=== Updating ${cleanSingleLine(String(h.name || h.id))} (${cleanSingleLine(String(h.installedVersion ?? '—'))} -> ${cleanSingleLine(String(h.latestVersion ?? '—'))}) ===`))
        );
        if (h.updateAction?.note) {
          console.log(c.yellow(`Note: ${asciiVerbatimData(cleanSingleLine(h.updateAction.note))}`));
        }
      }
      const res = await runUpdateWithQuietErrors(h, { snapshotTaken: true });
      const blockedOutcome = await handleBlockedInstallScriptsCli(res, ctx, { targetName: h.name, ...blockedLogOpts });
      const itemOk = blockedOutcome.ok;
      if (!itemOk) failed++;
      jsonResults.push(formatUpdateResultRecord(h, res, itemOk));
    }
    if (isJson) {
      console.log(
        JSON.stringify(
          {
            ok: failed === 0 && failedKinds.length === 0,
            ...scanFields,
            results: jsonResults,
            manualTargets: manualTargets.map((h) => ({
              id: h.id,
              kind: h.kind || 'harness',
              name: h.name,
              installedVersion: h.installedVersion ?? null,
              latestVersion: h.latestVersion ?? null,
              label: h.updateAction?.label || h.updateGuidance || 'Manual update required',
            })),
          },
          null,
          2
        )
      );
      if (failed > 0 || failedKinds.length > 0) process.exitCode = 1;
      return;
    }
    if (!quiet && manualTargets.length > 0) {
      console.log(c.bold(c.yellow(`\nManual update / migration required (${manualTargets.length}):`)));
      for (const h of manualTargets) {
        console.log(
          `  • ${c.bold(h.name)} (${cleanSingleLine(String(h.installedVersion || '—'))} -> ${cleanSingleLine(String(h.latestVersion || '—'))}): ${asciiVerbatim(cleanSingleLine(h.updateAction?.label || h.updateGuidance || 'Manual update required'))}`
        );
        if (h.updateAction?.note) {
          console.log(`    ${c.yellow(`Note: ${asciiVerbatimData(cleanSingleLine(h.updateAction.note))}`)}`);
        }
      }
    }
    if (failed > 0 || failedKinds.length > 0) process.exitCode = 1;
    return;
  }

  let target =
    parsedTarget.kind && parsedTarget.kind !== 'harness'
      ? null
      : installed.find((h) => h.id === targetId || h.commands.includes(targetId));
  if (!target && parsedTarget.kind !== 'harness') {
    const kinds = parsedTarget.kind ? [parsedTarget.kind] : undefined;
    const [scan, { selectExtraUpdateTarget }] = await Promise.all([
      raceWithAbort(loadExtraTargets(kinds, isPreview), signal),
      import('./update-plan.js'),
    ]);
    throwIfAborted(signal);
    const matches = extraMod.matchExtraUpdateTargets(scan.targets, parsedTarget);
    target = await selectExtraUpdateTarget(matches, scan.failedKinds, parsedTarget);
  }
  if (!target) {
    throw new CliError(`No harness, utility, language server, npm or uv MCP server, or app named "${cleanSingleLine(targetId)}": it is not installed on ${getPlatformLabel()}.`, {
      exitCode: 1,
      code: 'NOT_INSTALLED',
      hint: "Run 'hm status' to see installed harnesses, or 'hm ecosystem' for language servers.",
    });
  }
  if (isPreview) {
    const { buildSingleUpdatePreview, emitUpdatePreview } = await import('./update-plan.js');
    emitUpdatePreview(ctx, buildSingleUpdatePreview(target, { checkOnly: isCheck && !isDry }), { isJson, quiet });
    return;
  }

  throwIfAborted(signal);
  if (!isJson && !quiet) {
    console.log(c.bold(c.cyan(`Updating ${cleanSingleLine(String(target.name || target.id))}…`)));
    for (const w of brokenWarnings(target)) console.log(c.yellow(cleanSingleLine(w)));
    if (target.updateAction?.note) {
      console.log(c.yellow(`Note: ${asciiVerbatimData(cleanSingleLine(target.updateAction.note))}`));
    }
  }
  const res = await runUpdateWithQuietErrors(target);
  const blockedOutcome = await handleBlockedInstallScriptsCli(res, ctx, { targetName: target.name, ...blockedLogOpts });
  const ok = blockedOutcome.ok;
  if (isJson) {
    console.log(JSON.stringify(formatUpdateResultRecord(target, res, ok), null, 2));
  }
  process.exitCode = ok ? 0 : 1;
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
      includeArchived: true,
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
    (it.checkCmd && it.checkCmd.toLowerCase() === normTarget) ||
    (Array.isArray(it.altCmds) && it.altCmds.some((cmdName) => cmdName.toLowerCase() === normTarget));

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

// Package-index refresh commands (dnf/yum refresh stale metadata automatically; pacman needs a full -Syu, never a bare -Sy).
const NATIVE_REFRESH_COMMANDS = Object.freeze({
  apt: '`sudo apt-get update`',
  zypper: '`sudo zypper refresh`',
  pacman: '`sudo pacman -Syu` (this upgrades the whole system)',
  apk: '`sudo apk update`',
});

/**
 * Hint for a failed native Linux package-manager install (#639). hm runs `sudo -n` with stdin closed, so a
 * sudo password prompt fails instead of waiting; the user can run the interactive command themselves.
 */
export function nativeInstallFailureHint(action) {
  if (typeof action?.nativePackageManager !== 'string' || typeof action.manualHint !== 'string') return null;
  const refreshCmd = NATIVE_REFRESH_COMMANDS[action.nativePackageManager];
  const refresh = refreshCmd ? ` If the package is not found, run ${refreshCmd} first.` : '';
  return `Run \`${cleanSingleLine(action.manualHint)}\` in a terminal, then run hm again.${refresh}`;
}

export async function runInstallWithPrerequisiteCheck(target, ctx, deps = {}) {
  const { flags = new Set(), signal = null } = ctx || {};
  const isJson = Boolean(ctx?.jsonMode || flags.has('--json'));
  const isNoInput = Boolean(ctx?.noInput || flags.has('--no-input'));
  const assumeYes = flags.has('--yes') || flags.has('-y');
  const planMod = await import('../install-plan.js');
  const installFn = guardReinstall(ctx, typeof deps.installDiscoverHarness === 'function'
    ? deps.installDiscoverHarness
    : (await import('../updater.js')).installDiscoverHarness, deps.preMutation); // a reinstall backs up first (#644)
  const isInteractiveFn =
    typeof deps.canPromptInteractively === 'function'
      ? deps.canPromptInteractively
      : () => canPromptInteractively(ctx);
  const promptConfirmFn =
    typeof deps.promptConfirm === 'function'
      ? deps.promptConfirm
      : (q) =>
          promptConfirm(q, {
            input: ctx?.stdin || process.stdin,
            output: ctx?.stderr || process.stderr,
            signal,
            defaultYes: true,
          });
  const quiet = isQuietMode(ctx);
  let sawErr = false;
  const baseOnLine =
    typeof deps.onLine === 'function'
      ? deps.onLine
      : (line, isErr, meta) => {
          if (isJson) return;
          const text = streamLineVerbatim(line, meta);
          if (isErr) console.error(cErr.red(text));
          else if (!quiet) console.log(text);
        };
  const onLine = (line, isErr, meta) => {
    if (meta?.isFailureHint) return;
    if (isErr) sawErr = true;
    baseOnLine(line, isErr, meta);
  };

  // #681: resolve the full ordered chain of missing prerequisites before anything runs.
  const plan = planMod.buildInstallPlan(target, {
    registry: deps.registry,
    platform: deps.platform,
    brewCmd: deps.brewCmd,
    hasBrew: deps.hasBrew,
    nativePackageManager: deps.nativePackageManager,
    isCommandAvailable: deps.isCommandAvailable,
    ...(typeof deps.detectMissingInstallPrerequisite === 'function' ? { detect: deps.detectMissingInstallPrerequisite } : {}),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(typeof deps.isWin === 'boolean' ? { isWin: deps.isWin } : {}),
    ...(deps.fs ? { fs: deps.fs } : {}),
  });
  const prereqs = plan.prereqs;

  const resolveOutsideCheckout = async (item, env) => {
    const { resolveInstallItemOutsideCheckout } = await import('../utilities.js');
    return resolveInstallItemOutsideCheckout(item, {
      ...(typeof deps.resolveStandaloneInstallerCommand === 'function'
        ? { resolver: deps.resolveStandaloneInstallerCommand }
        : {}),
      ...(env !== undefined ? { env } : {}),
      ...(typeof deps.platform === 'string' ? { platform: deps.platform } : {}),
      ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
    });
  };
  let step2Target = target;
  let step2Env = deps.env;

  let pendingShellDirs = [];
  if (prereqs.length > 0) {
    // The direct prerequisite is the last one in the plan; a blocked one names its own dependent.
    const direct = prereqs[prereqs.length - 1];
    const culprit = plan.blocked || direct;
    const toMissing = (p) => ({
      tool: p.tool,
      catalogId: p.catalogId,
      name: p.name,
      installCommand: p.installAction?.label || null,
      installHint: p.installHint,
    });
    const missingPrerequisite = toMissing(culprit);
    const installPlan = planMod.serializeInstallPlan(plan);
    const dependent = culprit === direct ? target.name : planMod.getPlanDependent(plan, culprit);
    const missingMsg = `${dependent} requires ${culprit.tool} (\`${culprit.catalogId}\`), which is not installed.`;
    const hint = `Install prerequisite first: hm install ${culprit.catalogId}`;
    const details = { missingPrerequisite, installPlan };

    if (isJson && !(assumeYes && !plan.blocked)) {
      console.log(
        JSON.stringify({ ok: false, code: 'MISSING_PREREQUISITE', error: missingMsg, hint, missingPrerequisite, installPlan }, null, 2)
      );
      process.exitCode = 1;
      return { ok: false, missingPrerequisite, installPlan };
    }
    if (plan.blocked) {
      throw new CliError(missingMsg, { exitCode: 1, code: 'MISSING_PREREQUISITE', hint, details });
    }

    const planLines = planMod.formatInstallPlan(plan, { clean: cleanSingleLine });
    let proceed = assumeYes;
    if (!proceed && !isNoInput && !isJson && isInteractiveFn()) {
      for (const line of planLines) console.error(line);
      proceed = await promptConfirmFn('Install all in order? [Y/n] ');
    }
    if (!proceed) {
      // Show the whole chain, not only the nearest prerequisite, when no prompt could run.
      if (isNoInput || !isInteractiveFn()) for (const line of planLines) console.error(line);
      throw new CliError(missingMsg, { exitCode: 1, code: 'MISSING_PREREQUISITE', hint, details });
    }
    if (assumeYes && !isJson && !quiet) for (const line of planLines) console.log(line);

    throwIfAborted(signal);
    let prereqFailureReason = createFailureReasonCollector();
    const run = await planMod.runInstallPlanPrerequisites(plan, {
      // Only the child steps get the new dirs: hm's own PATH stays as the shell has it, so the
      // #628 check below still reports a target that is off the user's PATH.
      env: deps.env !== undefined ? deps.env : process.env,
      signal,
      ...(typeof deps.isWin === 'boolean' ? { isWin: deps.isWin } : {}),
      onLine: (line, isErr) => {
        if (isJson || quiet) return;
        if (isErr) console.error(cErr.red(line));
        else console.log(c.bold(c.cyan(line)));
      },
      resolveOpts: {
        ...(deps.fs ? { fs: deps.fs } : {}),
        ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
        ...(Array.isArray(deps.searchDirs) ? { searchDirs: deps.searchDirs } : {}),
        ...(Array.isArray(deps.extraDirs) ? { extraDirs: deps.extraDirs } : {}),
        ...(typeof deps.resolvePrerequisiteExecutable === 'function'
          ? { resolveExecutable: deps.resolvePrerequisiteExecutable }
          : {}),
        ...(typeof deps.readWindowsRegistryPath === 'boolean'
          ? { readWindowsRegistryPath: deps.readWindowsRegistryPath }
          : {}),
      },
      ...(typeof deps.resolveInstalledPrerequisiteTarget === 'function'
        ? { resolveTarget: deps.resolveInstalledPrerequisiteTarget }
        : {}),
      // Resolve each prerequisite installer (cargo/brew/winget/…) outside the active checkout before it runs.
      runStep: async (item, { env: stepEnv, step }) => {
        const env = stepEnv === process.env && deps.env === undefined ? undefined : stepEnv;
        const safe = await resolveOutsideCheckout(item, env);
        if (safe.ok === false) {
          throw new CliError(`Refused to install prerequisite ${step.name} (${step.id}): ${safe.error}`, {
            exitCode: 1,
            code: 'PREREQUISITE_INSTALL_FAILED',
            hint,
            details,
          });
        }
        prereqFailureReason = createFailureReasonCollector();
        return installFn(safe.item, prereqFailureReason.tap(onLine), {
          signal,
          ...(safe.env ? { env: safe.env } : env !== undefined ? { env } : {}),
          ...(safe.cwd ? { cwd: safe.cwd } : {}),
        });
      },
    });
    if (run.cancelled || signal?.aborted) {
      throw createAbortError('Prerequisite install aborted');
    }
    if (run.code === 'PREREQUISITE_INSTALL_FAILED') {
      const failed = run.failedStep;
      throw new CliError(`Failed to install prerequisite ${failed.name} (${failed.id}). ${run.message}`, {
        exitCode: 1,
        code: 'PREREQUISITE_INSTALL_FAILED',
        hint:
          prereqFailureReason.hint() ||
          nativeInstallFailureHint(failed.installAction) ||
          `Fix the error above, then run 'hm install ${failed.id}' and retry 'hm install ${target.id}'.`,
        details: { ...details, failedStep: failed.id, installedPrerequisites: run.installed },
      });
    }
    if (!run.ok) {
      const restartMsg = run.message;
      if (isJson) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              code: 'PREREQUISITE_RESTART_REQUIRED',
              id: target.id,
              name: target.name,
              installedPrerequisite: run.failedStep?.id || direct.catalogId,
              installedPrerequisites: run.installed,
              installPlan,
              restartRequired: true,
              error: restartMsg,
              hint: `Restart your terminal and run 'hm install ${target.id}'.`,
            },
            null,
            2
          )
        );
      } else {
        (quiet ? console.error : console.log)((quiet ? cErr : c).yellow(restartMsg));
      }
      process.exitCode = 1;
      return {
        ok: false,
        code: 'PREREQUISITE_RESTART_REQUIRED',
        installedPrerequisite: run.failedStep?.id || direct.catalogId,
        restartRequired: true,
        message: restartMsg,
      };
    }
    step2Target = run.target || target;
    step2Env = run.env;
    pendingShellDirs = run.pendingShellDirs;
  }

  throwIfAborted(signal);
  if (!isJson && !quiet) {
    const n = plan.steps.length;
    console.log(c.bold(c.cyan(n > 1 ? `=== Step ${n}/${n}: Installing ${target.name} ===` : `Installing ${target.name}…`)));
  }
  // Always resolve the installer and its child environment outside the active checkout, with or without a
  // prerequisite step: a checkout-local `cargo`/`npm`/… first on PATH satisfies prerequisite detection, so
  // it must never be the binary that runs.
  let step2RunOpts = step2Env ? { env: step2Env } : {};
  let step2Refusal = null;
  {
    const safeStep2 = await resolveOutsideCheckout(step2Target, step2Env !== undefined ? step2Env : deps.env);
    if (safeStep2.ok === false) {
      step2Refusal = `Refused to install ${target.name}: ${safeStep2.error}`;
      onLine(step2Refusal, true);
    } else {
      step2Target = safeStep2.item;
      step2RunOpts = {
        ...(safeStep2.env ? { env: safeStep2.env } : step2RunOpts),
        ...(safeStep2.cwd ? { cwd: safeStep2.cwd } : {}),
      };
    }
  }
  // #584: snapshot canonical skill versions so newly drifted harness copies can be reported.
  const skillSnapshot = step2Refusal ? null : await captureSkillSnapshot(target, deps.skillDrift || {});
  const failureReason = createFailureReasonCollector();
  const res = step2Refusal
    ? { ok: false, code: 1, error: step2Refusal }
    : await installFn(step2Target, failureReason.tap(onLine), { signal, ...step2RunOpts });
  if (signal?.aborted || res?.cancelled) throw createAbortError('Install aborted');
  if (quiet && !isJson && !res?.ok) {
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
  const failureHint =
    res?.ok || res?.skipped
      ? null
      : res?.failureHint || failureReason.hint() || nativeInstallFailureHint(target.defaultInstall);
  if (failureHint && !isJson) console.error(cErr.yellow(failureHint));
  let ok = Boolean(res?.ok);
  const blockedOutcome = await handleBlockedInstallScriptsCli(res, ctx, {
    targetName: target.name,
    // Under -q the blocked-install-scripts warning must stay visible without polluting stdout.
    ...(quiet ? { log: (msg) => console.error(msg), useStderr: true } : {}),
  });
  if (blockedOutcome.hasBlocked && blockedOutcome.approved && !blockedOutcome.ok) {
    ok = false;
  }
  // Exit 0 is not proof: verify executables, MCP commands, and skill folders after install (#628/#698).
  const { verification, verifyError } =
    ok && deps.verifyInstall !== false
      ? await verifyPostInstall(target, deps, { isJson, quiet, signal })
      : { verification: null, verifyError: null };
  if (verifyError) ok = false;
  // #613/#617/#631: register an MCP server or LSP, or link the skills, only after the package installed.
  // Skill links come before the #584 drift check, so it reports only the drift that is left.
  const after = ok && typeof deps.afterInstall === 'function' ? await deps.afterInstall() : null;
  const skillDrift = ok ? await reportPostSkillUpdate(skillSnapshot, { isJson, quiet, ...deps.skillDrift }) : null;
  if (after && !after.ok) ok = false;
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok,
          id: target.id,
          name: target.name,
          code: res?.code ?? null,
          command: target.defaultInstall?.label || null,
          hasBlockedInstallScripts: Boolean(res?.hasBlockedInstallScripts),
          blockedInstallScripts: Array.isArray(res?.blockedInstallScripts) ? res.blockedInstallScripts : [],
          remediationCommands: res?.allowScriptsRemediation?.commands || [],
          ...(res?.allowScriptsRemediation?.withheldReason
            ? { remediationWithheldReason: res.allowScriptsRemediation.withheldReason }
            : {}),
          ...(prereqs.length > 0
            ? {
                installedPrerequisite: prereqs[prereqs.length - 1].catalogId,
                installedPrerequisites: prereqs.map((p) => p.catalogId),
                ...(pendingShellDirs.length > 0 ? { pathPendingRestart: pendingShellDirs } : {}),
              }
            : {}),
          ...(skillDrift ? { skillDrift } : {}),
          ...(verification
            ? {
                verified: verification.verified,
                binaryPath: verification.binaryPath,
                binDir: verification.binDir,
                version: verification.version,
                onPath: verification.onPath,
                ...(verification.pathRemediation ? { pathRemediation: verification.pathRemediation } : {}),
                ...(verification.missingSkills?.length ? { missingSkills: verification.missingSkills } : {}),
              }
            : {}),
          ...(verifyError ? { code: 'INSTALL_VERIFICATION_FAILED' } : {}),
          ...(after ? { [after.key || 'mcp']: after.value } : {}),
          ...(ok
            ? {}
            : {
                error:
                  verifyError ||
                  (after && !after.ok
                    ? after.error || `Package installed, but a harness ${after.key === 'lsp' ? 'LSP' : 'MCP'} config was not updated`
                    : res?.error || failureReason.message(res?.code)),
                ...(failureHint ? { hint: failureHint } : {}),
              }),
        },
        null,
        2
      )
    );
  }
  // #681: hm put the new toolchain dirs on this run's PATH; the user's shell still needs them.
  if (!isJson && pendingShellDirs.length > 0) {
    for (const line of planMod.formatPendingShellPathHints(pendingShellDirs, deps.isWin)) console.error(cErr.yellow(line));
  }
  process.exitCode = ok ? 0 : 1;
  return verification || verifyError ? { ...res, ok, verification } : res;
}

async function verifyPostInstall(target, deps, { isJson, quiet, signal }) {
  const { verifyInstalledTarget, canVerifyPostInstall, formatInstallVerificationError, formatInstallVerificationLines } =
    await import('./install-verify.js');
  // No abort check here: the install already happened, so its result must still be reported.
  if (canVerifyPostInstall(target)) {
    const verifyHome = deps.skillInstall?.homeDir || deps.homeDir;
    const verification = await verifyInstalledTarget(target, {
      ...(deps.env !== undefined ? { env: deps.env } : {}),
      ...(verifyHome ? { homeDir: verifyHome } : {}),
      ...(typeof deps.isWin === 'boolean' ? { isWin: deps.isWin } : {}),
      ...(deps.fs ? { fs: deps.fs } : {}),
      ...(Array.isArray(deps.verifySearchDirs) ? { searchDirs: deps.verifySearchDirs } : {}),
      ...(deps.probeInstalledVersion !== undefined ? { probeVersion: deps.probeInstalledVersion } : {}),
      signal,
    });
    if (!isJson) reportInstallVerification(formatInstallVerificationLines(target, verification, { clean: cleanSingleLine, quiet }));
    return {
      verification,
      verifyError: verification.verified === false ? formatInstallVerificationError(verification, cleanSingleLine) : null,
    };
  }
  if (target.discoverKind === 'app' && typeof deps.scanDesktopApps === 'function') {
    // #637: rescan for the app; a miss only warns, since app install layouts vary.
    const appCli = await import('./app-install.js');
    const v = await appCli.verifyDesktopAppInstall(target, deps.scanDesktopApps);
    appCli.reportDesktopAppVerification(target, v, { isJson, quiet });
    return {
      verification: { verified: v.verified, binaryPath: v.installPath, binDir: null, version: v.version, onPath: null },
      verifyError: null,
    };
  }
  return { verification: null, verifyError: null };
}

function reportInstallVerification(lines) {
  for (const line of lines) {
    const paint = line.stream === 'err' ? cErr : c;
    (line.stream === 'err' ? console.error : console.log)(paint[line.color](line.text));
  }
}

export async function cmdInstall(ctx, deps = null) {
  const fromSnap = Boolean(ctx?.flags?.has('--from-snapshot'));
  const targetId = fromSnap ? (ctx.cliFromSnapshot ? `snapshot:${ctx.cliFromSnapshot}` : 'snapshot') : ctx.positional[0]?.toLowerCase();
  return withCliActivity(ctx, { action: 'install', targets: targetId ? [targetId] : [] }, async () =>
    fromSnap ? (await import('./install-from-snapshot.js')).runInstallFromSnapshot(ctx, { runInstallWithPrerequisiteCheck, ...deps }) : runInstallCommand(ctx, deps)
  );
}

async function runInstallCommand(ctx, deps = null) {
  const { flags, positional, signal } = ctx;
  throwIfAborted(signal);
  const targetId = positional[0]?.toLowerCase();
  if (!targetId) {
    throwMissingArgumentError(findCommandSpec('install'), 'Missing required item <id>.');
  }
  if (targetId === 'mcp-hm') return (await import('./mcp-hm.js')).cmdHmRegistration(ctx, 'install');
  const dryRun = isDryRun(ctx);
  if (!dryRun) requireOnlinePackageCommand('install');
  const [
    { scanHostHarnesses }, { scanDesktopApps }, { scanEcosystemAsync },
    { buildDiscoverCatalog, isEntrySupportedInEnvironment, detectMissingInstallPrerequisite, resolveInstalledPrerequisiteTarget },
    { getActiveRegistry, refreshRemoteRegistry }, { installDiscoverHarness }, { assertInstallableVettedTarget },
  ] = await Promise.all([
    deps?.scanner ? Promise.resolve(deps.scanner) : import('../scanner.js'),
    deps?.desktop ? Promise.resolve(deps.desktop) : import('../desktop.js'),
    deps?.ecosystem ? Promise.resolve(deps.ecosystem) : import('../ecosystem.js'),
    deps?.discover ? Promise.resolve(deps.discover) : import('../discover.js'),
    deps?.registry ? Promise.resolve(deps.registry) : import('../registry.js'),
    deps?.updater ? Promise.resolve(deps.updater) : import('../updater.js'),
    import('./discover-feeds.js'),
  ]);
  throwIfAborted(signal);
  const cfg = loadConfig();
  const detectDesktop = flags.has('--desktop') || (!flags.has('--no-desktop') && cfg.detectDesktopApps);
  const [{ harnesses }, desktopInfo] = await raceWithAbort(Promise.all([
    scanHostHarnesses({ signal }),
    detectDesktop ? scanDesktopApps({ signal }) : Promise.resolve({ apps: [], installed: [], appxAvailable: false }),
  ]), signal);
  throwIfAborted(signal);
  const ecosystem = await scanEcosystemAsync({ signal });
  throwIfAborted(signal);

  let activeRegistry = getActiveRegistry();
  const resolveCandidates = (registryOverride = null) =>
    resolveInstallCandidate(targetId, {
      harnesses,
      desktopInfo,
      ecosystem,
      registry: registryOverride || activeRegistry,
      getActiveRegistry,
      buildDiscoverCatalog,
      isEntrySupportedInEnvironment,
    });

  let resolved = resolveCandidates();
  // Whenever there is no exact canonical ID locally (miss, alias-only, or ambiguous alias),
  // refresh the remote registry once so a fresh canonical remote ID wins before alias ambiguity.
  if (!resolved.exact && !isOfflineMode()) {
    const regRes = await raceWithAbort(
      refreshRemoteRegistry({ force: true, signal }).catch((err) => {
        if (signal?.aborted || isAbortError(err)) throw err;
        return null;
      }),
      signal
    );
    throwIfAborted(signal);
    if (regRes?.registry) {
      activeRegistry = regRes.registry;
      resolved = resolveCandidates(regRes.registry);
    }
  }
  assertInstallableVettedTarget(targetId, resolved, cfg);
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
  // #637: an app is checked with a fresh desktop scan, also when desktop detection is off.
  const appCli = target.discoverKind === 'app' ? await import('./app-install.js') : null;
  // A fresh scan with the registry that resolved the target, which may be newer than the early scan.
  const scanApps = () => scanDesktopApps({ signal, cliCompanions: false, registryApps: activeRegistry?.apps || [] });
  if (appCli) target.alreadyInstalled = Boolean(await appCli.findInstalledDesktopApp(target, scanApps));
  if (target.id === 'util-rex-server' && !target.alreadyInstalled) {
    const { verifyInstalledTarget } = await import('./install-verify.js');
    target.alreadyInstalled = Boolean((await verifyInstalledTarget(target, { ...(deps?.env !== undefined ? { env: deps.env } : {}), signal }))?.verified);
  }
  const isJson = Boolean(ctx?.jsonMode || flags.has('--json'));
  const quiet = isQuietMode(ctx);
  const mcpCli = deps?.mcpInstallCli || (await import('./mcp-install.js'));
  const skillCli = deps?.skillInstallCli || (await import('./skill-install.js'));
  mcpCli.checkMcpInstallFlags(ctx, target);
  skillCli.checkSkillInstallFlags(ctx, target);
  const mcpDeps = { installedHarnessIds: harnesses.filter((h) => h?.installed).map((h) => h.id), dryRun, ...(deps?.env !== undefined ? { env: deps.env } : {}), ...deps?.mcpInstall };
  const mcpSelection = mcpCli.isMcpInstallTarget(target) ? await mcpCli.selectMcpHarnesses(ctx, target, mcpDeps) : null;
  // #617: a skill item links the installed skills into the selected harness skill roots.
  const skillDeps = { installedHarnessIds: mcpDeps.installedHarnessIds, dryRun, ...deps?.skillInstall };
  const skillSelection = skillCli.isSkillInstallTarget(target) ? await skillCli.selectSkillHarnesses(ctx, target, skillDeps) : null;
  // #631: wire a language server into OpenCode / Claude Code after it installs.
  const lspCli = deps?.lspInstallCli || (await import('./lsp-install.js'));
  const lspDeps = { installedHarnessIds: mcpDeps.installedHarnessIds, dryRun, ...deps?.lspInstall };
  const lspSelection = lspCli.isLspInstallTarget(target) ? await lspCli.selectLspHarnesses(ctx, target, lspDeps) : null;
  if (dryRun) {
    // #681: the dry run shows the same ordered plan that a real install would run.
    const { buildInstallPlan, formatInstallPlan, serializeInstallPlan } = await import('../install-plan.js');
    const plan = buildInstallPlan(target, {
      registry: activeRegistry,
      ...(typeof detectMissingInstallPrerequisite === 'function' ? { detect: detectMissingInstallPrerequisite } : {}),
      ...deps?.prereqOpts,
    });
    const prereq = plan.prereqs.length > 0 ? plan.prereqs[plan.prereqs.length - 1] : null;
    const commandLabel = target.defaultInstall?.label || null;
    const skillPreview = skillSelection && isJson ? await skillCli.previewSkillInstall(ctx, target, skillSelection, skillDeps) : null;
    if (isJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            dryRun: true,
            id: target.id,
            name: target.name,
            kind: target.discoverKind || target._kind || 'harness',
            alreadyInstalled: Boolean(target.alreadyInstalled || (target.installed === true && !target.shimOnly)),
            command: commandLabel,
            missingPrerequisite: prereq
              ? {
                  id: prereq.catalogId,
                  name: prereq.name,
                  tool: prereq.tool,
                  command: prereq.installAction?.label || null,
                }
              : null,
            ...(prereq ? { installPlan: serializeInstallPlan(plan) } : {}),
            ...(mcpSelection ? { mcp: mcpCli.previewMcpInstall(ctx, target, mcpSelection, mcpDeps) } : {}),
            ...(skillPreview ? { skillLinks: skillPreview } : {}),
            ...(lspSelection ? { lsp: lspCli.previewLspInstall(ctx, target, lspSelection, lspDeps) } : {}),
          },
          null,
          2
        )
      );
      return;
    }
    if (!quiet) {
      console.log(c.bold('Dry-run preview (no changes will be made):'));
      console.log(`  Item:    ${c.cyan(target.name)} (${target.id})`);
      if (target.alreadyInstalled || (target.installed === true && !target.shimOnly)) {
        console.log(`  Status:  ${c.green('Already installed')}`);
      }
      if (prereq) {
        for (const line of formatInstallPlan(plan, { clean: (v) => asciiVerbatim(cleanSingleLine(v)) })) console.log(`  ${line}`);
      }
      console.log(`  Command: ${c.cyan(asciiVerbatim(commandLabel || 'No automated install command available'))}`);
    }
    if (mcpSelection) mcpCli.previewMcpInstall(ctx, target, mcpSelection, mcpDeps);
    if (skillSelection) await skillCli.previewSkillInstall(ctx, target, skillSelection, skillDeps);
    if (lspSelection) lspCli.previewLspInstall(ctx, target, lspSelection, lspDeps);
    return;
  }
  const force = flags.has('--force') || flags.has('-f');
  const { isVerifiableInstallKind, verifyInstalledTarget } = await import('./install-verify.js');
  const skipKind = target.discoverKind === 'app' || isVerifiableInstallKind(target);
  // Scanned harness candidates carry `installed`; Discover items carry `alreadyInstalled` (#628).
  const listedInstalled = !force && skipKind && (target.alreadyInstalled || (target.installed === true && !target.shimOnly));
  // Report what is already there: the scan's own path/version, else a fresh lookup + version probe.
  let found = null;
  if (listedInstalled && target.discoverKind !== 'app') {
    found = target.activePath
      ? { binaryPath: target.activePath, version: target.installedVersion || null, onPath: target.inPath !== false }
      : await verifyInstalledTarget(target, {
          ...(deps?.env !== undefined ? { env: deps.env } : {}),
          ...(Array.isArray(deps?.verifySearchDirs) ? { searchDirs: deps.verifySearchDirs } : {}),
          ...(deps?.probeInstalledVersion !== undefined ? { probeVersion: deps.probeInstalledVersion } : {}),
          signal,
        });
  }
  // A package record without a working executable (a partial or broken install, #630) is not
  // installed: run the installer again instead of reporting a skip as success.
  if (listedInstalled && found?.verified !== false) {
    ctx.activity?.skip();
    const manager = target.packageManager || target.source || null;
    const version = found?.version && found.version !== 'unknown' ? found.version : null;
    if (!isJson && !quiet) {
      const details = [found?.binaryPath, manager, version ? `v${version}` : null]
        .filter(Boolean)
        .map((s) => cleanSingleLine(String(s)))
        .join(', ');
      console.log(
        c.green(`${cleanSingleLine(target.name || target.id)} is already installed${details ? ` (${details})` : ''}.`)
      );
      console.log(`Skipped. Run ${c.bold(`hm install ${cleanSingleLine(target.id)} --force`)} to reinstall.`);
    }
    // #631: an installed language server is still wired into harnesses that miss it.
    const lspAfter = lspSelection ? await lspCli.configureLspAfterInstall(ctx, target, lspSelection, lspDeps) : null;
    if (lspAfter && !lspAfter.ok) process.exitCode = 1;
    if (isJson) {
      console.log(
        JSON.stringify(
          {
            ok: lspAfter ? lspAfter.ok : true,
            id: target.id,
            name: target.name,
            alreadyInstalled: true,
            skipped: true,
            ...(found ? { binaryPath: found.binaryPath || null, version, onPath: found.onPath ?? null } : {}),
            ...(manager ? { manager } : {}),
            hint: 'Pass --force to reinstall.',
            hasBlockedInstallScripts: false,
            blockedInstallScripts: [],
            remediationCommands: [],
            ...(lspAfter ? { lsp: lspAfter.value } : {}),
            ...(lspAfter && !lspAfter.ok ? { error: 'Server is installed, but a harness LSP config was not updated' } : {}),
          },
          null,
          2
        )
      );
    }
    return;
  }
  if (appCli && !target.defaultInstall?.cmd) {
    // #637: no installer to run here; point at the download and rescan after the manual install.
    await appCli.runManualAppInstall(ctx, target, { scan: scanApps, isJson, quiet, ...deps?.appInstall });
    return;
  }
  await runInstallWithPrerequisiteCheck(target, ctx, {
    detectMissingInstallPrerequisite,
    resolveInstalledPrerequisiteTarget,
    installDiscoverHarness, preMutation: deps ? deps.preMutation : guardHarnessMutation,
    ...(appCli ? { scanDesktopApps: scanApps } : {}),
    ...deps,
    ...(mcpSelection ? { afterInstall: () => mcpCli.configureMcpAfterInstall(ctx, target, mcpSelection, mcpDeps) } : {}),
    ...(skillSelection ? { afterInstall: () => skillCli.linkSkillsAfterInstall(ctx, target, skillSelection, skillDeps) } : {}),
    ...(lspSelection
      ? { afterInstall: async () => ({ ...(await lspCli.configureLspAfterInstall(ctx, target, lspSelection, lspDeps)), key: 'lsp' }) }
      : {}),
    registry: activeRegistry,
  });
}

export async function cmdSelfUpdate(ctx) {
  return withCliActivity(ctx, { action: 'self-update', targets: ['hm'] }, () => runSelfUpdateCommand(ctx));
}

async function runSelfUpdateCommand(ctx) {
  const { flags, signal } = ctx;
  throwIfAborted(signal);
  const { checkSelfUpdate, runSelfUpdate } = await import('../self-update.js');
  throwIfAborted(signal);
  const check = await raceWithAbort(checkSelfUpdate({ force: true, signal }), signal);
  throwIfAborted(signal);
  const isJson = flags.has('--json');
  const quiet = isQuietMode(ctx);
  const applyRequested = flags.has('--apply');
  const forceFlag = flags.has('--force') || flags.has('-f');
  if (isDryRun(flags)) {
    const { buildSelfUpdatePreview, emitUpdatePreview } = await import('./update-plan.js');
    if (check.error && !isJson) {
      ctx.activity?.skip();
      throw new CliError(`Could not check for updates: ${check.error}`, { exitCode: 1, code: 'SELF_UPDATE_CHECK_FAILED' });
    }
    emitUpdatePreview(ctx, buildSelfUpdatePreview(check, { force: forceFlag }), { isJson, quiet });
    return;
  }
  // Preserve read-only behavior for `hm update --check` AND `hm update --json`
  // (require explicit `--apply` to mutate the checkout when `--json` is used).
  if (flags.has('--check') || (isJson && !applyRequested)) {
    ctx.activity?.skip();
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
      console.log(check.installMode === 'winget' ? HM_WINGET_UPGRADE_HINT : `Run ${c.bold('hm update')} to update.`);
    } else {
      console.log(c.green(`hm v${check.currentVersion} is up to date.`));
    }
    return;
  }

  if (check.offline) {
    throw new CliError('Cannot run `hm update` while offline mode is active.', {
      exitCode: 1,
      code: 'OFFLINE_MODE',
      hint: 'Disable offline mode (omit --offline, unset HM_OFFLINE, or run `hm config offline off`) and retry.',
      details: { check },
    });
  }

  if (check.error && !forceFlag) {
    throw new CliError(`Could not verify latest release (${check.error}).`, {
      exitCode: 1,
      code: 'SELF_UPDATE_CHECK_FAILED',
      hint: 'Pass --force (-f) to attempt self-update anyway.',
      details: { check },
    });
  }

  // Load the post-update PATH check now: after the update, an import would mix new files with loaded old modules.
  let pathCheck = null;
  if (process.env.HM_NO_PATH_CHECK !== '1') {
    try {
      // Includes every module the hm-shadowed fixer loads lazily.
      [pathCheck] = await Promise.all([
        import('./path-check.js'),
        import('../doctor-fixers.js'),
        import('../doctor.js'),
        import('../utilities.js'),
        import('../updater.js'),
      ]);
    } catch { /* best-effort module preload; real imports retry on demand */ }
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
  // Snapshot only once the update knows it will change something: "already up to date" takes none.
  const beforeChange = async () => {
    await guardPreMutation(ctx, 'self-update', hmConfigTargets());
    return true;
  };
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
        console.error(cErr.red(streamLineVerbatim(line, meta)));
      } else if (!quiet) {
        console.log(streamLineVerbatim(line, meta));
      }
    },
    {
      expectedVersion:
        check.updateAvailable
          ? check.latestVersion
          : check.installMode !== 'git' && !check.isGitCheckout
            ? check.latestVersion
            : null,
      force: forceFlag,
      signal,
      beforeChange,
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
  let pathShadow = null;
  if (res.ok && pathCheck) {
    try {
      pathShadow = await pathCheck.checkPostUpdatePathShadow(ctx, { updated: completedAtomicSwap });
    } catch (err) {
      if (isAbortError(err)) throw err; // anything else is advisory: keep the update result
    }
  }
  if (isJson) {
    console.log(JSON.stringify({ ...res, check, logs, ...(logsTruncated ? { logsTruncated: true } : {}), ...(pathShadow ? { pathShadow } : {}) }, null, 2));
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
    const raw = getRegistryStatus({ registryUrl: cfg.registryUrl || null });
    const status = { ...sanitizeRegistryStatusForOutput(raw), ...await dataStatus(raw, 'registry', signal) };
    throwIfAborted(signal);
    if (status.source === 'remote-cached') status.source = 'remote-cache';
    if (isJson) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    const cnt = status.counts;
    if (!quiet) {
      console.log(`\n${c.bold(c.cyan('Discover Registry Status'))}\n`);
    }
    console.log(`  URL:         ${status.registryUrl ? c.cyan(linkUrl(status.registryUrl)) : c.red('(invalid URL)')}`);
    console.log(`  Source:      ${status.source === 'remote-cache' ? c.green('remote-cache') : c.yellow('bundled')}`);
    console.log(`  Data version: ${status.dataVersion || 'unversioned'}`);
    if (status.notice) console.log(status.notice);
    console.log(`  Schema:      v${status.version ?? '—'}`);
    console.log(`  Updated:     ${status.updatedAt || c.gray('—')}`);
    console.log(
      `  Cache age:   ${status.cacheAgeMs !== null ? c.cyan(formatAgeMs(status.cacheAgeMs)) : c.gray('not cached (using bundled baseline)')}`
    );
    console.log(
      `  Cache file:  ${status.cacheFile ? c.gray(asciiVerbatim(status.cacheFile)) : c.gray(`(none — target: ${asciiVerbatim(status.targetCacheFile || 'n/a')})`)}`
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
