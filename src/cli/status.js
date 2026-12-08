import { setMaxListeners } from 'node:events';
import {
  c,
  statusBadge,
  icons,
  getIconMode,
  visibleLength,
} from '../ansi.js';
import {
  resolveCliColumns,
  dividerLine,
  allocateColumnWidths,
  formatTableRow,
  wrapSegments,
  wrapIndentedText,
} from './layout.js';
import { loadConfig } from '../config.js';
import { IS_WIN, getPlatformLabel } from '../platform.js';
import {
  DEFAULT_REGISTRY_URL,
  getAppVersion,
  cleanSingleLine,
  redactUrlForLog,
  redactUrlsInText,
  linkUrl,
  sanitizeRegistryStatusForOutput,
  countHarnessUpdates,
  findCommandSpec,
  CliError,
  throwMissingArgumentError,
  writePagedOutput,
  isAbortError,
  throwIfAborted,
  raceWithAbort,
} from './shared.js';
import { createCliProgress } from './progress.js';

export async function cmdRefresh(ctx) {
  const { flags, debugLog, signal } = ctx;
  throwIfAborted(signal);
  const cfg = loadConfig();
  const registryUrl = cfg.registryUrl || DEFAULT_REGISTRY_URL;
  const safeRegistryUrl = redactUrlForLog(registryUrl);
  const isJson = flags.has('--json');
  debugLog('refresh:start', { registryUrl: safeRegistryUrl });

  const progress = createCliProgress({
    flags,
    json: isJson,
    signal,
    reducedMotion: Boolean(cfg.reducedMotion),
    iconMode: ctx.cliIconOverride || undefined,
  });

  let compareSemver;
  let getRegistryStatus;
  let readCachedRemoteRegistry;
  let harnesses;
  let registryRes;
  let selfUpdateRes;

  progress.start('Refreshing harnesses, catalog, and CLI status...');
  try {
    const [
      { scanHostHarnesses },
      { checkLatestVersions, compareSemver: cmpSemver },
      {
        getRegistryStatus: getRegStatus,
        readCachedRemoteRegistry: readCachedReg,
        refreshRemoteRegistry,
      },
      { checkSelfUpdate },
    ] = await Promise.all([
      import('../scanner.js'),
      import('../versions.js'),
      import('../registry.js'),
      import('../self-update.js'),
    ]);
    compareSemver = cmpSemver;
    getRegistryStatus = getRegStatus;
    readCachedRemoteRegistry = readCachedReg;
    throwIfAborted(signal);

    [harnesses, registryRes, selfUpdateRes] = await raceWithAbort(
      Promise.all([
        (async () => {
          throwIfAborted(signal);
          const { harnesses: scanned } = await raceWithAbort(scanHostHarnesses({ signal }), signal);
          throwIfAborted(signal);
          await raceWithAbort(checkLatestVersions(scanned, { force: true, includeStars: false, signal }), signal);
          return scanned;
        })(),
        refreshRemoteRegistry({ force: true, registryUrl, signal }).catch((err) => {
          if (signal?.aborted || isAbortError(err)) throw err;
          return {
            ok: false,
            error: err?.message || 'Registry refresh failed',
          };
        }),
        checkSelfUpdate({ force: true, signal }).catch((err) => {
          if (signal?.aborted || isAbortError(err)) throw err;
          return {
            currentVersion: getAppVersion(),
            latestVersion: null,
            updateAvailable: false,
            error: err?.message || 'Self-update check failed',
          };
        }),
      ]),
      signal
    );
    throwIfAborted(signal);
  } catch (err) {
    if (!(err instanceof CliError) && !isAbortError(err) && !signal?.aborted) {
      progress.fail(err?.message || 'Refresh failed');
    }
    throw err;
  } finally {
    progress.stop();
  }

  const installed = harnesses.filter((h) => h.installed);
  const { outdated, manualOutdated, skippedOutdated } = countHarnessUpdates(installed, compareSemver);
  const unverifiedInstalled = installed.filter((h) => h.updateStatus === 'unknown').length;
  const needsRepairInstalled = installed.filter((h) => h.health === 'needs-repair').length;
  const allVerifiedCurrent = installed.every(
    (h) => h.updateStatus === 'up-to-date' || h.updateStatus === 'ahead' || h.updateStatus === 'managed'
  );
  const onlineChecked = harnesses.filter((h) => h.latestSource && h.latestSource.type !== 'none');
  const freshVersionChecks = onlineChecked.filter((h) => h.latestCheckStatus === 'fresh').length;
  const cachedFallbackChecks = onlineChecked.filter(
    (h) => h.latestCheckFailed && h.latestCheckStatus === 'cached'
  ).length;
  const failedVersionChecks = onlineChecked.filter(
    (h) => h.latestCheckStatus === 'failed' || h.latestCheckFailed
  ).length;
  const versionCachePersisted = harnesses.versionCachePersisted !== false;
  const versionChecksOk = failedVersionChecks === 0 && versionCachePersisted;

  const regFetched = Boolean(registryRes?.ok);
  const rawStatus = registryRes?.status || getRegistryStatus({ registryUrl });
  const status = sanitizeRegistryStatusForOutput(rawStatus);
  const regPersisted = regFetched && (registryRes?.persisted === true || (registryRes?.persisted === undefined && Boolean(registryRes?.status?.cacheFile)));
  const regCachedAvailable = Boolean(regPersisted || readCachedRemoteRegistry(registryUrl)?.data);
  const regOk = regFetched && regPersisted;
  const regSource = status?.source || registryRes?.registry?.source || 'bundled';
  const regUpdatedAt = status?.updatedAt || registryRes?.registry?.updatedAt || null;
  let regError = null;
  if (!regFetched) {
    const rawRegErr = String(registryRes?.error || 'Registry refresh failed');
    const withoutConfiguredUrl =
      registryUrl && safeRegistryUrl ? rawRegErr.replaceAll(registryUrl, safeRegistryUrl) : rawRegErr;
    regError = redactUrlsInText(cleanSingleLine(withoutConfiguredUrl));
  } else if (!regPersisted) {
    const targetCache = status?.targetCacheFile ? ` (${status.targetCacheFile})` : '';
    regError = `Registry update fetched the catalog, but could not persist it to disk cache${targetCache}.`;
  }

  const currentVersion = selfUpdateRes?.currentVersion || getAppVersion();
  const latestVersion = selfUpdateRes?.latestVersion || null;
  const updateAvailable = Boolean(selfUpdateRes?.updateAvailable);
  const selfUpdateError = selfUpdateRes?.error
    ? redactUrlsInText(cleanSingleLine(selfUpdateRes.error))
    : null;
  const selfUpdateVerified = Boolean(!selfUpdateError && latestVersion);
  const selfUpdatePersisted = selfUpdateVerified && selfUpdateRes?.persisted !== false;

  const ok = Boolean(regOk && selfUpdateVerified && selfUpdatePersisted && versionChecksOk);
  const refreshedAt = new Date().toISOString();
  process.exitCode = ok ? 0 : 1;

  debugLog('refresh:done', {
    ok,
    installed: installed.length,
    actionableUpdates: outdated.length,
    manualUpdates: manualOutdated.length,
    skippedUpdates: skippedOutdated.length,
    unverified: unverifiedInstalled,
    needsRepair: needsRepairInstalled,
    freshVersionChecks,
    cachedFallbackChecks,
    failedVersionChecks,
    versionCachePersisted,
    registryOk: regOk,
    registryPersisted: regPersisted,
    registryCachedAvailable: regCachedAvailable,
    selfUpdateVerified,
    selfUpdatePersisted,
    selfUpdateError,
  });

  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok,
          refreshedAt,
          harnesses: {
            installed: installed.length,
            actionableUpdates: outdated.length,
            manualUpdates: manualOutdated.length,
            skippedUpdates: skippedOutdated.length,
            unverified: unverifiedInstalled,
            needsRepair: needsRepairInstalled,
            freshChecks: freshVersionChecks,
            cachedFallbacks: cachedFallbackChecks,
            failedChecks: failedVersionChecks,
            cachePersisted: versionCachePersisted,
          },
          registry: {
            ok: regOk,
            persisted: regPersisted,
            cachedAvailable: regCachedAvailable,
            source: regSource,
            updatedAt: regUpdatedAt,
            error: regError,
          },
          selfUpdate: {
            currentVersion,
            latestVersion,
            updateAvailable,
            verified: selfUpdateVerified,
            persisted: selfUpdatePersisted,
            error: selfUpdateError,
          },
        },
        null,
        2
      )
    );
    return;
  }

  console.log(`\n${c.bold(c.cyan('Harness Manager Refresh'))}\n`);
  const summaryParts = [];
  if (outdated.length > 0) summaryParts.push(c.yellow(`${outdated.length} actionable update(s)`));
  if (manualOutdated.length > 0) summaryParts.push(c.yellow(`${manualOutdated.length} manual update(s)`));
  if (needsRepairInstalled > 0) summaryParts.push(c.red(`${needsRepairInstalled} needs repair`));
  if (failedVersionChecks > 0) {
    const cachedNote = cachedFallbackChecks > 0 ? ` (${cachedFallbackChecks} cached fallback)` : '';
    summaryParts.push(c.red(`${failedVersionChecks} version check(s) failed${cachedNote}`));
  }
  if (!versionCachePersisted) {
    summaryParts.push(c.red('version cache write failed'));
  }
  if (unverifiedInstalled > 0) {
    summaryParts.push(c.gray(`${unverifiedInstalled} unverified`));
  }
  if (summaryParts.length === 0) {
    if (skippedOutdated.length > 0) {
      summaryParts.push(c.gray(`0 actionable updates (${skippedOutdated.length} ignored/pinned)`));
    } else if (allVerifiedCurrent) {
      summaryParts.push(c.green('all up to date'));
    } else {
      summaryParts.push(c.gray('no actionable updates'));
    }
  } else if (skippedOutdated.length > 0) {
    summaryParts.push(c.gray(`${skippedOutdated.length} ignored/pinned`));
  }
  console.log(`  Harnesses:  ${c.bold(`${installed.length} installed`)} · ${summaryParts.join(' · ')}`);

  if (regOk) {
    const updatedPart = regUpdatedAt ? c.gray(` · updatedAt ${regUpdatedAt}`) : '';
    const urlPart = safeRegistryUrl ? c.gray(` (${safeRegistryUrl})`) : '';
    console.log(`  Catalog:    ${c.green(regSource)}${updatedPart}${urlPart}`);
  } else {
    const urlPart = safeRegistryUrl ? c.gray(` (${safeRegistryUrl})`) : '';
    console.log(
      `  Catalog:    ${c.yellow(`fallback (${regSource})`)} · ${c.red(regError || 'refresh failed')}${urlPart}`
    );
  }

  if (selfUpdateError) {
    console.log(`  hm CLI:     v${currentVersion} · ${c.yellow(`check failed: ${selfUpdateError}`)}`);
  } else if (!latestVersion) {
    console.log(`  hm CLI:     v${currentVersion} · ${c.yellow('unverified (could not parse latest release version)')}`);
  } else if (!selfUpdatePersisted) {
    console.log(`  hm CLI:     v${currentVersion} -> v${latestVersion} · ${c.red('self-update cache write failed')}`);
  } else if (updateAvailable) {
    console.log(
      `  hm CLI:     ${c.yellow(`v${currentVersion} -> v${latestVersion} available`)} ${c.gray('(run `hm self-update`)')}`
    );
  } else {
    console.log(`  hm CLI:     ${c.green(`v${currentVersion} (up to date)`)}`);
  }
  console.log('');
}

export async function cmdStatus(ctx, force = false) {
  const { flags, signal } = ctx;
  throwIfAborted(signal);
  const cfg = loadConfig();
  const detectDesktop = flags.has('--desktop')
    ? true
    : flags.has('--no-desktop')
      ? false
      : Boolean(cfg.detectDesktopApps);

  const progress = createCliProgress({
    flags,
    signal,
    reducedMotion: Boolean(cfg.reducedMotion),
    iconMode: ctx.cliIconOverride || undefined,
  });

  let scanController = null;
  let onParentAbort = null;
  let attachDesktopApps;
  let compareSemver;
  let getHostArch;
  let formatBytes;
  let hostRes;
  let desktopInfo;
  let installedUtilities;
  let ecosystem;

  progress.start(force ? 'Checking installed harnesses and latest versions...' : 'Scanning installed harnesses...');
  try {
    const [
      { scanHostHarnesses },
      { scanDesktopApps, attachDesktopApps: attachDesktop },
      { getInstalledUtilitiesAsync, checkUtilityLatestVersions },
      { scanEcosystemAsync },
      { checkLatestVersions, compareSemver: cmpSemver },
      { getHostArch: hostArchFn },
      { formatBytes: fmtBytes },
    ] = await Promise.all([
      import('../scanner.js'),
      import('../desktop.js'),
      import('../utilities.js'),
      import('../ecosystem.js'),
      import('../versions.js'),
      import('../arch.js'),
      import('../updater.js'),
    ]);
    attachDesktopApps = attachDesktop;
    compareSemver = cmpSemver;
    getHostArch = hostArchFn;
    formatBytes = fmtBytes;
    throwIfAborted(signal);

    // Offload ecosystem scan to worker thread and overlap desktop/utility scans with host
    // scanning + network version checks so filesystem traversal never blocks version checks (#177).
    scanController = new AbortController();
    try {
      setMaxListeners(0, scanController.signal);
    } catch {}
    onParentAbort = () => scanController.abort();
    if (signal) {
      if (signal.aborted) {
        scanController.abort();
        throwIfAborted(signal);
      }
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    const hostBranch = raceWithAbort(
      scanHostHarnesses({ signal: scanController.signal }).then(async (res) => {
        if (scanController.signal.aborted) return res;
        await raceWithAbort(
          checkLatestVersions(res.harnesses, {
            force,
            includeStars: false,
            signal: scanController.signal,
          }),
          scanController.signal
        );
        return res;
      }),
      scanController.signal
    );
    const desktopBranch = detectDesktop
      ? scanDesktopApps({ signal: scanController.signal })
      : Promise.resolve(null);
    const utilitiesBranch = getInstalledUtilitiesAsync({
      probeVersions: true,
      signal: scanController.signal,
    }).then(async (utils) => {
      if (scanController.signal.aborted) return utils;
      await raceWithAbort(
        checkUtilityLatestVersions(utils, {
          force,
          cacheOnly: !force,
          signal: scanController.signal,
        }),
        scanController.signal
      );
      return utils;
    });
    const ecosystemBranch = scanEcosystemAsync({ signal: scanController.signal });

    [hostRes, desktopInfo, installedUtilities, ecosystem] = await Promise.all([
      hostBranch,
      desktopBranch,
      utilitiesBranch,
      ecosystemBranch,
    ]);
    throwIfAborted(signal);
  } catch (err) {
    scanController?.abort();
    if (!(err instanceof CliError) && !isAbortError(err) && !signal?.aborted) {
      progress.fail(err?.message || (force ? 'Version check failed' : 'Status scan failed'));
    }
    throw err;
  } finally {
    progress.stop();
    if (onParentAbort) {
      signal?.removeEventListener('abort', onParentAbort);
    }
  }
  const { harnesses, artifacts } = hostRes;
  if (desktopInfo) attachDesktopApps(harnesses, desktopInfo);

  if (flags.has('--json')) {
    console.log(
      JSON.stringify(
        {
          harnesses,
          artifacts,
          desktopApps: desktopInfo?.installed || [],
          utilities: installedUtilities,
          ecosystemSummary: {
            mcps: ecosystem.mcpGroups?.length || ecosystem.mcpServers?.length || 0,
            skills: ecosystem.skills?.length || 0,
            lsps: ecosystem.lsps?.length || 0,
            hooks: ecosystem.hooks?.length || 0,
          },
        },
        null,
        2
      )
    );
    return;
  }

  const cols = resolveCliColumns();
  const statusCols = allocateColumnWidths(
    cols,
    [
      { key: 'id', min: 7, max: 11, weight: 0.5 },
      { key: 'harness', min: 10, max: 18, weight: 1 },
      { key: 'installed', min: 8, max: 12, weight: 0.6 },
      { key: 'latest', min: 8, max: 12, weight: 0.6 },
      { key: 'status', min: 8, max: 10, weight: 0.4 },
      { key: 'source', min: 8, max: 24, weight: 1.5 },
      { key: 'notes', min: 6, flex: true, weight: 2 },
    ],
    2,
    1
  );
  const installed = harnesses.filter((h) => h.installed);
  console.log('');
  console.log(
    formatTableRow(
      [
        c.bold('ID'),
        c.bold('HARNESS'),
        c.bold('INSTALLED'),
        c.bold('LATEST'),
        c.bold('STATUS'),
        c.bold('SOURCE'),
        c.bold('NOTES'),
      ],
      statusCols,
      2,
      1
    )
  );
  console.log(c.gray(dividerLine(cols)));

  for (const h of installed) {
    const notes = [];
    if (h.ignored) notes.push(c.gray('ignored'));
    if (h.pinnedVersion) notes.push(c.cyan(`pinned:${cleanSingleLine(String(h.pinnedVersion))}`));
    if (!h.inPath) notes.push(c.yellow('off PATH'));
    if (h.archMismatch) {
      notes.push(
        h.archStatus === 'incompatible'
          ? c.red(`${h.arch} incompatible`)
          : c.yellow(`${h.arch}≠${h.hostArch}`)
      );
    }
    if (h.duplicates?.length) notes.push(c.yellow(`${h.duplicates.length} dup`));
    if (detectDesktop && h.desktopApp) notes.push(c.cyan(`app:${h.desktopApp.version || 'yes'}`));
    if (h.healthNote && h.health !== 'not-in-path') notes.push(c.red(cleanSingleLine(h.healthNote)));
    const latestCol = h.latestVersion || (h.updateStatus === 'managed' ? c.gray('via app') : '—');
    console.log(
      formatTableRow(
        [
          c.cyan(h.id),
          h.name,
          h.installedVersion || '—',
          latestCol,
          statusBadge(h.updateStatus),
          h.source || '—',
          notes.join(' · '),
        ],
        statusCols,
        2,
        1
      )
    );
  }

  const { outdated, manualOutdated, skippedOutdated } = countHarnessUpdates(installed, compareSemver);
  const dups = installed.reduce((n, h) => n + (h.duplicates?.length || 0), 0);
  const broken = installed.filter((h) => h.health === 'needs-repair').length;
  const incompatibleArch = installed.filter((h) => h.archMismatch && h.archStatus === 'incompatible').length;
  const emulated = installed.filter((h) => h.archMismatch && h.archStatus !== 'incompatible').length;
  const totalArtBytes = artifacts.reduce((n, a) => n + (a.sizeBytes || 0), 0);

  const statusUpdateParts = [];
  if (outdated.length) statusUpdateParts.push(c.yellow(`${outdated.length} update(s) available`));
  if (manualOutdated.length) statusUpdateParts.push(c.yellow(`${manualOutdated.length} manual update(s)`));
  if (statusUpdateParts.length === 0) {
    statusUpdateParts.push(
      skippedOutdated.length
        ? c.gray(`no actionable updates (${skippedOutdated.length} ignored/pinned)`)
        : c.green('all checked up to date')
    );
  } else if (skippedOutdated.length) {
    statusUpdateParts.push(c.gray(`${skippedOutdated.length} ignored/pinned`));
  }

  const summarySegments = [
    `${c.bold(`${installed.length} installed`)} ${c.gray(`(${getPlatformLabel()} ${getHostArch()})`)}`,
    ...statusUpdateParts,
    ...(dups ? [c.yellow(`${dups} duplicate(s)`)] : []),
    ...(emulated ? [c.yellow(`${emulated} emulated`)] : []),
    ...(incompatibleArch ? [c.red(`${incompatibleArch} incompatible arch`)] : []),
    ...(broken ? [c.red(`${broken} needs repair`)] : []),
    ...(artifacts.length ? [c.cyan(`${artifacts.length} leftover artifact(s) (${formatBytes(totalArtBytes)})`)] : []),
  ];

  console.log('');
  for (const line of wrapSegments(summarySegments, cols, { indent: 2, continuationIndent: 4, sep: ' · ' })) {
    console.log(line);
  }
  if (desktopInfo && desktopInfo.installed.length > 0) {
    const appNames = desktopInfo.installed.map((a) => c.gray(a.name));
    appNames.push(`(${c.bold('hm desktop')} for details)`);
    for (const line of wrapSegments(appNames, cols, {
      indent: 2,
      continuationIndent: 4,
      sep: ', ',
      prefix: `${c.bold(`${desktopInfo.installed.length} desktop app(s):`)} `,
    })) {
      console.log(line);
    }
  }
  if (installedUtilities.length > 0) {
    const utilItems = installedUtilities
      .slice(0, 6)
      .map((u) => c.gray(u.version ? `${u.name} (v${u.version})` : u.name));
    if (installedUtilities.length > 6) {
      utilItems.push(c.gray(`+${installedUtilities.length - 6} more`));
    }
    for (const line of wrapSegments(utilItems, cols, {
      indent: 2,
      continuationIndent: 4,
      sep: ', ',
      prefix: `${c.bold(`${installedUtilities.length} utility(ies):`)} `,
    })) {
      console.log(line);
    }
  }
  const mcpCnt = ecosystem.mcpGroups?.length || ecosystem.mcpServers?.length || 0;
  const skillCnt = ecosystem.skills?.length || 0;
  const lspCnt = ecosystem.lsps?.length || 0;
  if (mcpCnt > 0 || skillCnt > 0 || lspCnt > 0) {
    for (const line of wrapSegments(
      [
        c.gray(`${mcpCnt} MCP · ${skillCnt} skill(s) · ${lspCnt} LSP`),
        `(${c.bold('hm ecosystem')} for details)`,
      ],
      cols,
      { indent: 2, continuationIndent: 4, sep: '  ', prefix: `${c.bold('Ecosystem:')} ` }
    )) {
      console.log(line);
    }
  }
  if (outdated.length) {
    for (const line of wrapIndentedText('Run hm update --all or open hm TUI to update.', cols, { indent: 2 })) {
      console.log(line);
    }
  }
  if (dups || broken || artifacts.length) {
    for (const line of wrapIndentedText('Run hm doctor for duplicate/cleanup details.', cols, { indent: 2 })) {
      console.log(line);
    }
  }
  console.log('');
}

export async function cmdDesktop(ctx) {
  const { flags, signal } = ctx;
  throwIfAborted(signal);
  const [{ scanHostHarnesses }, { scanDesktopApps }] = await Promise.all([
    import('../scanner.js'),
    import('../desktop.js'),
  ]);
  throwIfAborted(signal);
  const cfg = loadConfig();
  const [{ harnesses }, desktopInfo] = await raceWithAbort(
    Promise.all([
      scanHostHarnesses({ signal }),
      scanDesktopApps({ signal }),
    ]),
    signal
  );
  throwIfAborted(signal);

  if (flags.has('--json')) {
    console.log(JSON.stringify({ enabled: cfg.detectDesktopApps, ...desktopInfo }, null, 2));
    return;
  }

  console.log(`\n${c.bold(c.cyan('Companion AI Desktop Apps'))}\n`);
  if (desktopInfo.installed.length === 0) {
    console.log(`  ${c.gray('No companion AI desktop apps detected.')}\n`);
    return;
  }

  const cols = resolveCliColumns();
  const desktopCols = allocateColumnWidths(
    cols,
    [
      { key: 'app', min: 10, max: 20, weight: 1 },
      { key: 'version', min: 8, max: 17, weight: 0.6 },
      { key: 'arch', min: 6, max: 9, weight: 0.3 },
      { key: 'source', min: 7, max: 14, weight: 0.6 },
      { key: 'cli', min: 10, max: 18, weight: 1 },
      { key: 'path', min: 10, flex: true, weight: 2.5 },
    ],
    2,
    1
  );
  console.log(
    formatTableRow(
      [
        c.bold('APP'),
        c.bold('VERSION'),
        c.bold('ARCH'),
        c.bold('SOURCE'),
        c.bold('LINKED CLI'),
        c.bold('PATH'),
      ],
      desktopCols,
      2,
      1
    )
  );
  console.log(c.gray(dividerLine(cols)));

  for (const app of desktopInfo.installed) {
    const linked = app.harnessId ? harnesses.find((h) => h.id === app.harnessId) : null;
    const archCol = app.archMismatch
      ? app.archStatus === 'incompatible'
        ? c.red(`${icons.error} ${app.arch}`)
        : c.yellow(`${icons.warn} ${app.arch}`)
      : app.arch
        ? c.green(app.arch)
        : c.gray('—');
    const cliCol = linked
      ? linked.installed
        ? c.green(`${icons.cli} ${linked.id} ${linked.installedVersion || ''}`.trim())
        : c.gray(`${icons.avail} ${linked.id} (off)`)
      : c.gray('—');
    console.log(
      formatTableRow(
        [
          c.bold(app.name),
          app.version || '—',
          archCol,
          app.source || '—',
          cliCol,
          c.gray(app.installPath || '—'),
        ],
        desktopCols,
        2,
        1
      )
    );
  }

  console.log('');
  for (const line of wrapSegments(
    [
      c.bold(`${desktopInfo.installed.length} detected`),
      `Auto-detect in TUI/status: ${cfg.detectDesktopApps ? c.green('ON') : c.yellow('OFF')}`,
      c.gray(`(toggle via \`hm config desktop ${cfg.detectDesktopApps ? 'off' : 'on'}\` or [a] in Installed tab)`),
    ],
    cols,
    { indent: 2, continuationIndent: 4, sep: ' · ' }
  )) {
    console.log(line);
  }
  if (!desktopInfo.appxAvailable) {
    for (const line of wrapIndentedText(
      'MSIX Store package query was unavailable in this shell (showing direct .exe installs only).',
      cols,
      { indent: 2, continuationIndent: 4, prefix: `${c.yellow('Note:')} ` }
    )) {
      console.log(line);
    }
  }
  console.log('');
}

export async function cmdPs(ctx) {
  const { flags, signal } = ctx;
  throwIfAborted(signal);
  const [{ scanRunningProcesses }, { formatBytes }] = await Promise.all([
    import('../processes.js'),
    import('../updater.js'),
  ]);
  throwIfAborted(signal);
  const procInfo = await scanRunningProcesses({ signal });
  throwIfAborted(signal);
  if (flags.has('--json')) {
    console.log(JSON.stringify({
      available: procInfo.available,
      wslVm: procInfo.wslVm,
      totalAiRamBytes: procInfo.totalAiRamBytes,
      activeProcesses: procInfo.activeProcesses,
    }, null, 2));
    return;
  }

  console.log(`\n${c.bold(c.cyan('Live AI Processes & RAM'))}\n`);
  if (procInfo.wslVm.running) {
    console.log(`  ${c.bold('WSL2 VM (vmmemWSL):')} ${c.yellow(formatBytes(procInfo.wslVm.ramBytes))}\n`);
  } else if (IS_WIN) {
    console.log(`  ${c.gray('WSL2 VM (vmmemWSL): stopped (0 B)')}\n`);
  }

  if (procInfo.activeProcesses.length === 0) {
    console.log(`  ${c.gray('No tracked AI harnesses or companion apps detected in process list.')}\n`);
    return;
  }

  const cols = resolveCliColumns();
  const psCols = allocateColumnWidths(
    cols,
    [
      { key: 'process', min: 14, max: 32, flex: true, weight: 2 },
      { key: 'count', min: 6, max: 8 },
      { key: 'ram', min: 8, max: 16, weight: 0.5 },
    ],
    2,
    2
  );
  console.log(formatTableRow([c.bold('PROCESS'), c.bold('COUNT'), c.bold('RAM')], psCols, 2, 2));
  console.log(c.gray(dividerLine(cols)));
  for (const p of procInfo.activeProcesses) {
    console.log(
      formatTableRow([c.cyan(p.name), String(p.pidCount), c.bold(formatBytes(p.ramBytes))], psCols, 2, 2)
    );
  }
  console.log(`\n  ${c.bold('Total tracked AI RAM:')} ${c.cyan(formatBytes(procInfo.totalAiRamBytes))}\n`);
}

export async function cmdSessions(ctx) {
  const { flags, positional } = ctx;
  const [{ scanRecentSessions }, { formatRelativeAge }] = await Promise.all([
    import('../sessions.js'),
    import('../wsl.js'),
  ]);
  const filterId = positional[0]?.toLowerCase() || null;
  const sessions = scanRecentSessions(20, filterId);
  if (flags.has('--json')) {
    console.log(JSON.stringify(sessions, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Recent AI Coding Sessions'))}\n`);
  if (sessions.length === 0) {
    console.log(`  ${c.gray('No recent local sessions found.')}\n`);
    return;
  }
  const cols = resolveCliColumns();
  const sessionCols = allocateColumnWidths(
    cols,
    [
      { key: 'harness', min: 10, max: 16, weight: 0.6 },
      { key: 'age', min: 6, max: 9, weight: 0.2 },
      { key: 'title', min: 14, max: 42, flex: true, weight: 1.5 },
      { key: 'resume', min: 14, flex: true, weight: 1.5 },
    ],
    2,
    2
  );
  console.log(
    formatTableRow(
      [c.bold('HARNESS'), c.bold('AGE'), c.bold('TITLE / PROJECT'), c.bold('RESUME COMMAND')],
      sessionCols,
      2,
      2
    )
  );
  console.log(c.gray(dividerLine(cols)));
  for (const s of sessions) {
    const resumeText = cleanSingleLine(s.resumeLabel || '');
    const resumeFits = visibleLength(resumeText) <= (sessionCols[3] || 0);
    console.log(
      formatTableRow(
        [
          c.cyan(s.harnessName),
          c.gray(formatRelativeAge(s.mtimeMs)),
          s.title,
          resumeFits ? c.gray(resumeText) : c.gray('(below)'),
        ],
        sessionCols,
        2,
        2
      )
    );
    if (!resumeFits && resumeText) {
      // Print full copyable resume command intact on its own line rather than truncating UUIDs.
      console.log(`    ${c.gray(resumeText)}`);
    }
  }
  console.log('');
}

export async function cmdChangelog(ctx) {
  const { flags, positional, signal } = ctx;
  throwIfAborted(signal);
  const targetId = positional[0]?.toLowerCase();
  if (!targetId) {
    throwMissingArgumentError(findCommandSpec('changelog'), 'Missing required harness <id>.');
  }
  const [{ scanHostHarnesses }, { fetchReleaseNotes }] = await Promise.all([
    import('../scanner.js'),
    import('../versions.js'),
  ]);
  throwIfAborted(signal);
  const { harnesses } = await raceWithAbort(scanHostHarnesses({ signal }), signal);
  throwIfAborted(signal);
  const target = harnesses.find((h) => h.id === targetId || h.commands.includes(targetId));
  if (!target) {
    throw new CliError(`Unknown harness "${cleanSingleLine(targetId)}".`, {
      exitCode: 1,
      code: 'NOT_FOUND',
      hint: "Run 'hm status' to see known harnesses.",
    });
  }
  const notes = await raceWithAbort(fetchReleaseNotes(target, { force: flags.has('--fresh'), signal }), signal);
  throwIfAborted(signal);
  if (flags.has('--json')) {
    console.log(JSON.stringify(notes, null, 2));
    return;
  }
  const outLines = [
    `\n${c.bold(c.cyan(`${target.name} — Release Notes (${notes.version})`))}`,
    `  ${c.gray(`Source: ${notes.source}${notes.publishedAt ? ` · ${notes.publishedAt}` : ''}`)}`,
  ];
  if (notes.url) outLines.push(`  ${c.gray(`URL:    ${linkUrl(notes.url)}`)}`);
  outLines.push('');
  outLines.push(String(notes.body ?? ''));
  outLines.push('');
  await writePagedOutput(`${outLines.join('\n')}\n`, ctx);
}

export async function cmdWsl(ctx) {
  const { flags, positional, signal } = ctx;
  throwIfAborted(signal);
  const isJson = flags.has('--json');
  if (!IS_WIN) {
    if (isJson) {
      console.log(
        JSON.stringify(
          { available: false, error: `Running natively on ${getPlatformLabel()}`, distros: [] },
          null,
          2
        )
      );
      return;
    }
    console.log(
      c.gray(`Running natively on ${getPlatformLabel()} — use \`hm status\` or \`hm\` directly to manage native Linux harnesses.`)
    );
    return;
  }
  const { listWslDistros, scanWslDistro, loadWslCache, formatRelativeAge, terminateWslDistro, shutdownWsl } =
    await import('../wsl.js');
  throwIfAborted(signal);
  if (flags.has('--shutdown')) {
    const res = await raceWithAbort(shutdownWsl({ signal }), signal);
    throwIfAborted(signal);
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.ok ? c.green('WSL2 shut down — RAM freed.') : c.red(`Failed: ${res.error}`));
    }
    process.exitCode = res.ok ? 0 : 1;
    return;
  }
  if (flags.has('--stop')) {
    const targetDistro = positional[0];
    const res = await raceWithAbort(
      targetDistro ? terminateWslDistro(targetDistro, { signal }) : shutdownWsl({ signal }),
      signal
    );
    throwIfAborted(signal);
    if (isJson) {
      console.log(JSON.stringify({ ...res, ...(targetDistro ? { distro: targetDistro } : {}) }, null, 2));
    } else {
      console.log(
        res.ok
          ? c.green(targetDistro ? `Stopped WSL distro "${targetDistro}".` : 'WSL2 shut down — RAM freed.')
          : c.red(`Failed: ${res.error}`)
      );
    }
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  const cfg = loadConfig();
  const forceScan = flags.has('--scan');
  const progress = createCliProgress({
    flags,
    json: isJson,
    signal,
    reducedMotion: Boolean(cfg.reducedMotion),
    iconMode: ctx.cliIconOverride || undefined,
  });

  let info;
  const results = [];

  progress.start(forceScan ? 'Scanning WSL distributions...' : 'Inspecting WSL distributions...');
  try {
    info = await raceWithAbort(listWslDistros({ signal }), signal);
    throwIfAborted(signal);
    if (info.available) {
      const cache = loadWslCache();
      for (const d of info.distros) {
        throwIfAborted(signal);
        // Preserve RAM-safe WSL2 invariant: NEVER wake stopped distros unless --scan is explicitly passed.
        if (d.state === 'Running' || forceScan) {
          progress.update(`Scanning WSL distro ${d.name}...`);
          const scan = await raceWithAbort(scanWslDistro(d.name, { signal }), signal);
          throwIfAborted(signal);
          results.push({
            ...d,
            scanned: Boolean(scan.scanned),
            cached: false,
            scannedAt: scan.scannedAt || null,
            error: scan.error || null,
            harnesses: Array.isArray(scan.harnesses) ? scan.harnesses : [],
            lsps: Array.isArray(scan.lsps) ? scan.lsps : [],
            lspsScanned: Boolean(scan.scanned) && scan.lspsScanned !== false,
          });
        } else if (cache[d.name]?.scanned) {
          const cached = cache[d.name];
          results.push({
            ...d,
            scanned: true,
            cached: true,
            scannedAt: cached.scannedAt || null,
            error: null,
            harnesses: Array.isArray(cached.harnesses) ? cached.harnesses : [],
            lsps: Array.isArray(cached.lsps) ? cached.lsps : [],
            lspsScanned: cached.lspsScanned !== false,
          });
        } else {
          results.push({
            ...d,
            scanned: false,
            cached: false,
            scannedAt: null,
            error: null,
            harnesses: [],
            lsps: [],
            lspsScanned: false,
          });
        }
      }
    }
  } catch (err) {
    if (!(err instanceof CliError) && !isAbortError(err) && !signal?.aborted) {
      progress.fail(err?.message || 'WSL scan failed');
    }
    throw err;
  } finally {
    progress.stop();
  }

  if (!info.available) {
    if (isJson) {
      console.log(JSON.stringify({ available: false, error: info.error, distros: [] }, null, 2));
      return;
    }
    console.log(c.gray(`WSL unavailable: ${info.error}`));
    return;
  }

  if (isJson) {
    console.log(JSON.stringify({ available: true, error: null, distros: results }, null, 2));
    return;
  }

  console.log(`\n${c.bold(c.cyan('WSL Distributions'))}\n`);
  for (const entry of results) {
    const st = entry.state === 'Running' ? c.green('Running') : c.gray('Stopped');
    console.log(`  ${c.bold(entry.name)} (${st}, WSL${entry.version})`);
    if (entry.error) {
      console.log(`    ${c.red(entry.error)}`);
      continue;
    }
    if (!entry.scanned) {
      console.log(`    ${c.gray('Skipped (stopped to save RAM). Run `hm wsl --scan` to wake & inspect.')}`);
      continue;
    }
    if (entry.cached) {
      const age = entry.scannedAt ? formatRelativeAge(entry.scannedAt) : '';
      console.log(`    ${c.gray(`Cached (${age || 'saved'}, distro stopped to save RAM):`)}`);
    }
    const wslCols = resolveCliColumns();
    const wslHarnessCols = allocateColumnWidths(
      wslCols,
      [
        { key: 'name', min: 12, max: 21, weight: 1 },
        { key: 'ver', min: 8, max: 12, weight: 0.4 },
        { key: 'path', min: 12, flex: true, weight: 2.5 },
      ],
      4,
      1
    );
    const branchGlyph = getIconMode() === 'ascii' ? '+-' : '└─';
    if (entry.harnesses.length > 0) {
      for (const h of entry.harnesses) {
        console.log(
          formatTableRow(
            [`${branchGlyph} ${h.name}`, h.installedVersion || '—', c.gray(h.activePath || '—')],
            wslHarnessCols,
            4,
            1
          )
        );
      }
    } else {
      console.log(
        `    ${c.gray(entry.cached ? 'No native Linux harnesses found in last scan.' : 'No native Linux harnesses found.')}`
      );
    }

    const lsps = entry.lsps || [];
    if (lsps.length > 0) {
      const wslLspCols = allocateColumnWidths(
        wslCols,
        [
          { key: 'name', min: 12, max: 28, weight: 1.2 },
          { key: 'lang', min: 8, max: 14, weight: 0.6 },
          { key: 'status', min: 10, max: 18, weight: 0.8 },
          { key: 'loc', min: 10, flex: true, weight: 2 },
        ],
        4,
        1
      );
      console.log(`    ${c.bold(c.cyan(`LSPs (${lsps.length}):`))}`);
      for (const l of lsps) {
        const pathStatus = l.workspaceRelative
          ? l.opencodeDisabled
            ? c.gray('workspace-relative')
            : c.cyan('workspace-relative')
          : l.installed === false
            ? l.opencodeDisabled
              ? c.gray('not installed')
              : c.red('missing bin')
            : l.onPath
              ? c.green('on PATH')
              : c.yellow('off PATH');
        const ocTag = l.opencodeConfigured
          ? l.opencodeDisabled
            ? c.gray('[OpenCode (disabled)]')
            : c.cyan('[OpenCode]')
          : l.opencodeDisabled
            ? c.gray('(disabled)')
            : '';
        const safeName = cleanSingleLine(l.name || 'LSP');
        const safeLang = cleanSingleLine(l.language || 'LSP');
        const safePath = l.path ? cleanSingleLine(l.path) : '';
        const detail = [ocTag, safePath ? c.gray(safePath) : ''].filter(Boolean).join(' ');
        console.log(
          formatTableRow(
            [`${branchGlyph} ${safeName}`, c.cyan(safeLang), pathStatus, detail],
            wslLspCols,
            4,
            1
          )
        );
      }
    } else if (entry.lspsScanned === false) {
      console.log(`    ${c.gray('LSPs: not scanned yet (run hm wsl --scan)')}`);
    } else {
      console.log(`    ${c.gray('LSPs: none detected.')}`);
    }
  }
  console.log('');
}
