import { c } from '../ansi.js';
import { loadConfig, saveConfigSafe } from '../config.js';
import {
  BUILTIN_DISCOVER_FEED_MAP,
  findConfiguredFeed,
  listConfiguredFeeds,
  normalizeDiscoverConfig,
} from '../discover-feeds-config.js';
import {
  extractCanonicalGithubRepo,
  findUnvettedFeedItemById,
  isUnvettedDiscoverItem,
  readCachedFeed,
  refreshSubscribedFeeds,
  removeCachedFeed,
  validateAndAddCustomFeed,
} from '../discover-subscriptions.js';
import { resolveCliColumns, allocateColumnWidths, formatTableRow, dividerLine, truncateCell } from './layout.js';
import { isPlainMode, isQuietMode, writePlainRecords } from './plain.js';
import {
  CliError,
  cleanSingleLine,
  findCommandSpec,
  formatAgeMs,
  throwIfAborted,
  throwMissingArgumentError,
} from './shared.js';

const VALID_FEED_SUBACTIONS = new Set(['list', 'enable', 'disable', 'add', 'remove', 'refresh']);

function resolveFeedCacheSummary(feed, cacheDir = null) {
  if (!feed.remote || !feed.url) {
    return { cached: false, fresh: false, itemCount: null, fetchedAt: null, ageLabel: 'built-in local' };
  }
  const snap = readCachedFeed(feed.id, feed.url, { cacheDir });
  if (!snap) {
    return { cached: false, fresh: false, itemCount: 0, fetchedAt: null, ageLabel: 'not cached' };
  }
  return {
    cached: true,
    fresh: Boolean(snap.fresh),
    itemCount: Array.isArray(snap.feed?.items) ? snap.feed.items.length : 0,
    fetchedAt: snap.fetchedAt,
    ageLabel: `${formatAgeMs(snap.ageMs)}${snap.fresh ? '' : ' (stale)'}`,
  };
}

function formatFeedsListRows(cfg, cacheDir = null) {
  return listConfiguredFeeds(cfg).map((f) => {
    const cache = resolveFeedCacheSummary(f, cacheDir);
    return {
      id: f.id,
      kind: f.kind,
      builtin: f.builtin,
      remote: f.remote,
      enabled: f.enabled,
      defaultEnabled: f.defaultEnabled,
      label: f.label,
      url: f.url,
      cached: cache.cached,
      fresh: cache.fresh,
      itemCount: cache.itemCount,
      fetchedAt: cache.fetchedAt,
      cacheStatus: cache.ageLabel,
    };
  });
}

function toggleFeedSubscription(cfg, rawId, enabled, opts = {}) {
  const idInput = typeof rawId === 'string' ? rawId.trim() : '';
  if (!idInput) {
    throwMissingArgumentError(findCommandSpec('discover'), 'Missing feed <id>. Usage: hm discover feeds enable|disable <id>');
  }
  const target = findConfiguredFeed(cfg, idInput);
  if (!target) {
    const validIds = listConfiguredFeeds(cfg).map((f) => f.id).join(', ');
    throw new CliError(`Unknown discovery feed "${cleanSingleLine(idInput)}".`, {
      exitCode: 2,
      code: 'UNKNOWN_FEED',
      hint: `Available feeds: ${validIds}`,
    });
  }
  let patch;
  if (target.builtin) {
    patch = { discover: { feeds: { [target.id]: enabled } } };
  } else {
    const norm = normalizeDiscoverConfig(cfg?.discover);
    const nextCustom = (norm.feeds.custom || []).map((entry) =>
      entry.id === target.id ? { ...entry, enabled } : entry
    );
    patch = { discover: { feeds: { custom: nextCustom } } };
  }
  const saved = saveConfigSafe(patch, {
    ...(opts.configDir ? { configDir: opts.configDir } : {}),
    expectedFields: { discover: cfg.discover },
  });
  if (!saved.ok) {
    const errObj = /** @type {{ code?: string, error?: string }} */ (saved);
    throw new CliError(`Failed to save feed subscription: ${errObj.error || 'write failed'}`, {
      exitCode: 1,
      code: errObj.code || 'CONFIG_WRITE_FAILED',
    });
  }
  return { feed: { ...target, enabled }, config: saved.config };
}

function removeCustomFeedSubscription(cfg, rawTarget, opts = {}) {
  const targetArg = typeof rawTarget === 'string' ? rawTarget.trim() : '';
  if (!targetArg) {
    throwMissingArgumentError(findCommandSpec('discover'), 'Missing feed <id|url>. Usage: hm discover feeds remove <id|url>');
  }
  const target = findConfiguredFeed(cfg, targetArg);
  if (!target) {
    throw new CliError(`Custom feed "${cleanSingleLine(targetArg)}" not found.`, {
      exitCode: 1,
      code: 'NOT_FOUND',
      hint: "Run 'hm discover feeds list' to view subscribed feeds.",
    });
  }
  if (target.builtin || BUILTIN_DISCOVER_FEED_MAP.has(target.id)) {
    throw new CliError(`Cannot remove built-in feed "${target.id}".`, {
      exitCode: 2,
      code: 'INVALID_ARG',
      hint: `Use 'hm discover feeds disable ${target.id}' to turn it off.`,
    });
  }
  const norm = normalizeDiscoverConfig(cfg?.discover);
  const nextCustom = (norm.feeds.custom || []).filter((entry) => entry.id !== target.id);
  const saved = saveConfigSafe(
    { discover: { feeds: { custom: nextCustom } } },
    { ...(opts.configDir ? { configDir: opts.configDir } : {}), expectedFields: { discover: cfg.discover } }
  );
  if (!saved.ok) {
    const errObj = /** @type {{ code?: string, error?: string }} */ (saved);
    throw new CliError(`Failed to remove custom feed: ${errObj.error || 'write failed'}`, {
      exitCode: 1,
      code: errObj.code || 'CONFIG_WRITE_FAILED',
    });
  }
  if (target.url) {
    removeCachedFeed(target.id, target.url, opts.cacheDir);
  }
  return { removed: target, config: saved.config };
}

function printFeedsList(rows, ctx) {
  if (ctx.flags.has('--json')) {
    console.log(JSON.stringify({ ok: true, feeds: rows }, null, 2));
    return;
  }
  if (isPlainMode(ctx)) {
    writePlainRecords(
      rows.map((r) => [r.id, r.kind, r.enabled ? 'enabled' : 'disabled', r.cacheStatus, r.url || '-'])
    );
    return;
  }
  const cols = resolveCliColumns();
  const widths = allocateColumnWidths(
    cols,
    [
      { key: 'id', min: 14, max: 24, weight: 1 },
      { key: 'state', min: 5, max: 6, weight: 0.2 },
      { key: 'kind', min: 8, max: 14, weight: 0.5 },
      { key: 'cache', min: 12, max: 20, weight: 0.8 },
      { key: 'source', min: 12, flex: true, weight: 2 },
    ],
    2,
    2
  );
  console.log('');
  console.log(c.bold(c.cyan('Discover Feed Subscriptions')));
  console.log('');
  console.log(
    formatTableRow(
      [c.bold('ID'), c.bold('STATE'), c.bold('KIND'), c.bold('CACHE'), c.bold('SOURCE')],
      widths,
      2,
      2
    )
  );
  console.log(c.gray(dividerLine(cols)));
  for (const r of rows) {
    const stateStr = r.enabled ? c.green('on') : c.gray('off');
    const kindStr = r.builtin ? (r.remote ? 'remote' : 'local') : 'custom';
    const countPart = r.remote && r.cached && r.itemCount !== null ? ` (${r.itemCount})` : '';
    const cacheStr = `${r.cacheStatus}${countPart}`;
    const srcStr = r.url || r.label;
    console.log(
      formatTableRow(
        [
          c.cyan(truncateCell(r.id, widths[0])),
          stateStr,
          c.gray(kindStr),
          r.cached ? c.yellow(truncateCell(cacheStr, widths[3])) : c.gray(truncateCell(cacheStr, widths[3])),
          c.gray(truncateCell(srcStr, widths[4])),
        ],
        widths,
        2,
        2
      )
    );
  }
  console.log('');
  console.log(
    `  ${c.gray('Commands:')} ${c.bold('hm discover feeds enable|disable <id>')}  ·  ${c.bold('hm discover feeds add <url>')}  ·  ${c.bold('hm discover feeds refresh')}`
  );
  console.log('');
}

/**
 * Handle `hm discover feeds <list|enable|disable|add|remove|refresh>`.
 *
 * @param {Record<string, any>} ctx
 * @param {Record<string, any> | null} [deps]
 */
export async function cmdDiscoverFeeds(ctx, deps = null) {
  const { flags, positional, signal, cliTitle } = ctx;
  throwIfAborted(signal);
  const sub = String(positional[1] || 'list').trim().toLowerCase();
  const isJson = flags.has('--json');
  const plain = isPlainMode(ctx);
  const quiet = isQuietMode(ctx);
  const cfgOpts = deps?.configDir ? { configDir: deps.configDir } : {};
  const cacheDir = deps?.cacheDir ?? null;
  const fetchFn = deps?.fetchFn ?? null;
  const allowLoopback = Boolean(deps?.allowLoopback);

  if (!VALID_FEED_SUBACTIONS.has(sub)) {
    throw new CliError(`Unknown feeds subcommand "${cleanSingleLine(sub)}".`, {
      exitCode: 2,
      code: 'INVALID_ARG',
      hint: 'Valid subcommands: list, enable, disable, add, remove, refresh.',
    });
  }
  const cfg = (deps?.loadConfig || loadConfig)(cfgOpts);

  if (sub === 'list') {
    printFeedsList(formatFeedsListRows(cfg, cacheDir), ctx);
    return;
  }

  if (sub === 'enable' || sub === 'disable') {
    const enabled = sub === 'enable';
    const res = toggleFeedSubscription(cfg, positional[2], enabled, cfgOpts);
    if (isJson) {
      console.log(JSON.stringify({ ok: true, action: sub, feed: res.feed }, null, 2));
    } else if (plain) {
      writePlainRecords([[sub, res.feed.id]]);
    } else if (!quiet) {
      console.log(
        `${enabled ? c.green('Enabled') : c.yellow('Disabled')} discovery feed ${c.cyan(res.feed.id)} (${res.feed.label}).`
      );
    }
    return;
  }

  if (sub === 'add') {
    const urlArg = positional[2];
    if (!urlArg) {
      throwMissingArgumentError(findCommandSpec('discover'), 'Missing HTTPS feed <url>. Usage: hm discover feeds add <url> [id]');
    }
    const res = await validateAndAddCustomFeed(urlArg, {
      id: positional[3] || null,
      label: cliTitle || null,
      config: cfg,
      ...cfgOpts,
      cacheDir,
      fetchFn,
      allowLoopback,
      signal,
    });
    if (!res.ok) {
      throw new CliError(res.error || 'Failed to add custom feed.', {
        exitCode: res.code === 'INVALID_FEED_URL' || res.code === 'INVALID_FEED_ID' ? 2 : 1,
        code: res.code || 'INVALID_FEED_PAYLOAD',
        hint: 'Custom feeds must serve valid Feed JSON v1 over HTTPS.',
      });
    }
    if (isJson) {
      console.log(
        JSON.stringify({ ok: true, action: 'add', feed: res.feed, itemCount: res.itemCount }, null, 2)
      );
    } else if (plain) {
      writePlainRecords([[sub, res.feed.id, res.itemCount]]);
    } else if (!quiet) {
      console.log(
        `${c.green('Added')} custom feed ${c.cyan(res.feed.id)} (${res.itemCount} item(s)) from ${c.gray(res.feed.url)}`
      );
    }
    return;
  }

  if (sub === 'remove') {
    const res = removeCustomFeedSubscription(cfg, positional[2], { ...cfgOpts, cacheDir });
    if (isJson) {
      console.log(JSON.stringify({ ok: true, action: 'remove', removed: res.removed }, null, 2));
    } else if (plain) {
      writePlainRecords([[sub, res.removed.id]]);
    } else if (!quiet) {
      console.log(`${c.yellow('Removed')} custom feed ${c.cyan(res.removed.id)}.`);
    }
    return;
  }

  // sub === 'refresh'
  const targetFeedId = positional[2] || null;
  const force = flags.has('--fresh');
  const refreshRes = await refreshSubscribedFeeds(cfg, {
    feedId: targetFeedId,
    force,
    cacheDir,
    fetchFn,
    allowLoopback,
    signal,
  });
  if (refreshRes.code === 'NOT_FOUND' || refreshRes.code === 'FEED_DISABLED') {
    throw new CliError(refreshRes.error, {
      exitCode: refreshRes.code === 'NOT_FOUND' ? 2 : 1,
      code: refreshRes.code,
    });
  }
  const normalized = refreshRes.results.map((r) => {
    const persistFailed = Boolean(r.ok && !r.cached && !r.local && r.persisted === false);
    return {
      ...r,
      ok: Boolean(r.ok) && !persistFailed,
      itemCount: Array.isArray(r.feed?.items) ? r.feed.items.length : 0,
      persisted: Boolean(r.persisted),
      error: r.error || (persistFailed ? 'Failed to write feed cache snapshot to disk.' : null),
    };
  });
  const hasAnyError = normalized.some((r) => !r.ok);
  // An offline batch can still serve cached data even though no refresh succeeded.
  const offlineFallback = normalized.every((r) => r.offline) && normalized.some((r) => r.cached);
  if (hasAnyError && !offlineFallback) process.exitCode = 1;
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok: !hasAnyError,
          offline: refreshRes.offline,
          results: normalized.map((r) => ({
            feedId: r.feedId,
            ok: r.ok,
            cached: Boolean(r.cached),
            stale: Boolean(r.stale),
            offline: Boolean(r.offline),
            persisted: r.persisted,
            itemCount: r.itemCount,
            ...(r.error ? { error: r.error } : {}),
          })),
        },
        null,
        2
      )
    );
  } else if (plain) {
    writePlainRecords(normalized.map((r) => [
      sub, r.feedId, r.ok ? 'ok' : 'error', r.itemCount, Boolean(r.cached), Boolean(r.offline),
    ]));
  } else if (!quiet) {
    if (normalized.length === 0) {
      console.log(c.gray('No subscribed remote discovery feeds to refresh.'));
    } else {
      for (const r of normalized) {
        const cnt = r.itemCount;
        const status = r.ok
          ? c.green(r.cached ? `cached (${cnt})` : `refreshed (${cnt})`)
          : r.cached
            ? c.yellow(`fallback cached (${cnt}) — ${cleanSingleLine(r.error || 'error')}`)
            : c.red(`failed — ${cleanSingleLine(r.error || 'error')}`);
        console.log(`  ${c.cyan(r.feedId)}: ${status}`);
      }
    }
  }
}

/**
 * Render feed trust and source signal badges for a Discover CLI table row.
 *
 * @param {Record<string, any>} item
 * @param {typeof c} colors
 * @returns {string}
 */
export function formatDiscoverItemCliBadges(item, colors = c) {
  const parts = [];
  if (isUnvettedDiscoverItem(item)) {
    const badge = cleanSingleLine(item.unvettedBadge || `[feed:${item.sourceFeedId || 'custom'} · unvetted]`);
    parts.push(colors.yellow(badge));
  }
  const signals = Array.isArray(item?.signalBadges) ? item.signalBadges.slice(0, 2) : [];
  for (const sig of signals) {
    const clean = cleanSingleLine(sig);
    if (clean) parts.push(colors.cyan(clean));
  }
  return parts.length > 0 ? ' ' + parts.join(' ') : '';
}

/**
 * Return feed & trust-boundary fields included in `hm discover --json`.
 *
 * @param {Record<string, any>} item
 */
export function serializeDiscoverJsonItemFeedFields(item) {
  const unvetted = isUnvettedDiscoverItem(item);
  return {
    vetted: !unvetted,
    unvetted,
    trustTier: unvetted ? 'unvetted' : 'vetted',
    sourceFeedId: item?.sourceFeedId || null,
    feedIds: Array.isArray(item?.feedIds) ? item.feedIds : [],
    signalBadges: Array.isArray(item?.signalBadges) ? item.signalBadges : [],
    ...(unvetted ? { unvettedBadge: item.unvettedBadge || null, proposeUrl: item.proposeUrl || null } : {}),
  };
}

/**
 * Enforce the strict vetted-vs-unvetted install guard before `hm install` executes anything.
 *
 * @param {string} targetId
 * @param {{ target?: Record<string, any> | null, unvetted?: Record<string, any> | null, exact?: boolean }} resolved
 * @param {Record<string, any> | null | undefined} cfg
 * @param {{ cacheDir?: string | null }} [opts]
 */
export function assertInstallableVettedTarget(targetId, resolved, cfg, opts = {}) {
  const wantId = String(targetId || '').trim().toLowerCase();
  const resolvedTarget = resolved?.target || null;
  const resolvedId = String(resolvedTarget?.id || '').trim().toLowerCase();
  const isVettedResolved = Boolean(resolvedTarget && !isUnvettedDiscoverItem(resolvedTarget));
  const isExactVettedTarget = isVettedResolved && (resolved?.exact === true || (Boolean(wantId) && resolvedId === wantId));
  let hit = resolved?.unvetted || (resolvedTarget && isUnvettedDiscoverItem(resolvedTarget) ? resolvedTarget : null);
  if (!hit && !isExactVettedTarget) {
    const candidate = findUnvettedFeedItemById(targetId, cfg, opts);
    if (candidate) {
      const candVettedId = typeof candidate.vettedCatalogId === 'string' ? candidate.vettedCatalogId.trim().toLowerCase() : '';
      const candRepo = extractCanonicalGithubRepo(candidate.repoUrl || candidate.url);
      const targetRepo = resolvedTarget
        ? extractCanonicalGithubRepo(resolvedTarget.homepage) ||
          (typeof resolvedTarget.skillRepo === 'string' ? resolvedTarget.skillRepo.split('@')[0].toLowerCase() : null)
        : null;
      const matchesVettedTarget =
        isVettedResolved && ((candVettedId && candVettedId === resolvedId) || (candRepo && targetRepo && candRepo === targetRepo));
      if (!matchesVettedTarget) hit = candidate;
    }
  }
  if (!hit) return;
  const feedLabel = cleanSingleLine(hit.sourceFeedId || 'custom');
  throw new CliError(
    `Refusing to install unvetted feed item "${cleanSingleLine(hit.id || targetId)}" from [feed:${feedLabel} · unvetted].`,
    {
      exitCode: 1,
      code: 'UNVETTED_FEED_ITEM',
      hint: `Inspect or open ${cleanSingleLine(hit.url || hit.homepage || 'its repository')} instead, or propose it to the vetted catalog.`,
    }
  );
}
