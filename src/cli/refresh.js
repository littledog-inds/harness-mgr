// Tiered `hm refresh` scopes (#266): `<id>` (one install), `--local` (host only, zero network),
// `--versions` (upstream only, zero host scan) and `--all` (bypass every cache). The default smart
// refresh and `--versions` / `--all` share the summary pipeline in `status.js`.
import path from 'node:path';
import { c, cErr } from '../ansi.js';
import { loadConfig } from '../config.js';
import { readCacheWipeMarker } from '../fs-safe.js';
import { isOfflineMode } from '../net.js';
import { CliError, cleanSingleLine, findCommandSpec, raceWithAbort, throwIfAborted } from './shared.js';
import { isQuietMode } from './plain.js';

function conflict(message, hint) {
  return new CliError(message, {
    exitCode: 2,
    code: 'CONFLICTING_OPTIONS',
    usage: findCommandSpec('refresh')?.usage,
    hint,
  });
}

/**
 * Resolve the refresh scope from flags and positionals. Scopes are orthogonal; contradictory
 * combinations fail with a usage error (exit 2) before any scan or network call runs.
 *
 * @param {Set<string>} flags
 * @param {string[]} [positional]
 * @returns {{ scope: 'smart' | 'item' | 'local' | 'versions' | 'all', id: string | null, local: boolean, versions: boolean, wsl: boolean }}
 */
export function resolveRefreshScope(flags, positional = []) {
  const all = flags.has('--all') || flags.has('--fresh');
  const local = flags.has('--local');
  const versions = flags.has('--versions');
  const wsl = flags.has('--wsl');
  const ids = (Array.isArray(positional) ? positional : []).filter((p) => typeof p === 'string' && p.trim());
  if (ids.length > 1) {
    throw conflict(
      '`hm refresh` takes at most one <id>.',
      "Run 'hm refresh' to refresh every install, or 'hm refresh <id>' for one."
    );
  }
  const id = ids.length === 1 ? ids[0].trim().toLowerCase() : null;
  if (local && versions) {
    throw conflict(
      'Options `--local` and `--versions` cannot be combined on `hm refresh`.',
      "Run 'hm refresh' without either flag to refresh the local host and upstream versions together."
    );
  }
  if (all && (local || versions || id)) {
    const other = id ? '<id>' : local ? '--local' : '--versions';
    throw conflict(
      `Option \`--all\` (\`--fresh\`) cannot be combined with \`${other}\` on \`hm refresh\`.`,
      "Run 'hm refresh --all' on its own to bypass every cache."
    );
  }
  if (wsl && !all) {
    throw conflict(
      'Option `--wsl` needs `--all` on `hm refresh`.',
      "Run 'hm refresh --all --wsl' to also scan WSL distros (this can start stopped distros)."
    );
  }
  const scope = id ? 'item' : all ? 'all' : local ? 'local' : versions ? 'versions' : 'smart';
  return { scope, id, local, versions, wsl };
}

/**
 * Rebuild harness rows from the catalog and `version-cache.json` only: no PATH walk, no disk stat, no
 * `--version` probe. `installed` reflects the last host scan that the cache recorded.
 */
export function buildCachedHarnessRows(catalog, versionCache) {
  const byId = versionCache?.installedById && typeof versionCache.installedById === 'object' ? versionCache.installedById : {};
  return (Array.isArray(catalog) ? catalog : []).map((h) => {
    const entry = Object.hasOwn(byId, h.id) ? byId[h.id] : null;
    const installedVersion = typeof entry?.installedVersion === 'string' && entry.installedVersion ? entry.installedVersion : null;
    const cachedKey = typeof entry?.latestSourceKey === 'string' ? entry.latestSourceKey : '';
    const latestSource = cachedKey.startsWith('npm:') ? { type: 'npm', pkg: cachedKey.slice(4) } : h.latestSource;
    return {
      id: h.id,
      name: h.name,
      commands: h.commands,
      githubRepo: h.githubRepo || null,
      latestSource,
      installed: Boolean(installedVersion),
      installedVersion,
      health: 'ok',
      fromVersionCache: true,
    };
  });
}

/** Scan WSL distros for `hm refresh --all --wsl`. Only called on explicit opt-in: a scan starts a stopped distro. */
export async function scanWslForRefresh(signal) {
  const { listWslDistros, scanWslDistro } = await import('../wsl.js');
  const info = await listWslDistros({ signal });
  if (!info?.available) {
    return { requested: true, available: false, error: info?.error || null, distros: [] };
  }
  const distros = [];
  for (const d of info.distros || []) {
    throwIfAborted(signal);
    const res = await scanWslDistro(d.name, { signal });
    distros.push({
      name: d.name,
      state: d.state || null,
      scanned: Boolean(res?.scanned),
      harnesses: Array.isArray(res?.harnesses) ? res.harnesses.filter((h) => h?.installed !== false).length : 0,
      error: res?.error ? cleanSingleLine(res.error) : null,
    });
  }
  return { requested: true, available: true, error: null, distros };
}

function summarizeLocal(harnesses, utilities) {
  const installed = harnesses.filter((h) => h.installed);
  return {
    harnesses: {
      installed: installed.length,
      needsRepair: installed.filter((h) => h.health === 'needs-repair').length,
      notInPath: installed.filter((h) => h.inPath === false).length,
      withDuplicates: installed.filter((h) => Array.isArray(h.duplicates) && h.duplicates.length > 0).length,
      archMismatch: installed.filter((h) => h.archMismatch).length,
    },
    utilities: { installed: utilities.filter((u) => u?.installed).length },
  };
}

async function runLocalRefresh(ctx) {
  const { signal } = ctx;
  const [{ scanHostHarnesses }, { hydrateHarnessesFromVersionCache }, { scanInstalledUtilitiesAsync, checkUtilityLatestVersions }] =
    await Promise.all([import('../scanner.js'), import('../versions.js'), import('../utilities.js')]);
  throwIfAborted(signal);
  const [{ harnesses }, utilities] = await raceWithAbort(
    Promise.all([
      scanHostHarnesses({ signal, discoveryRoots: ctx.discoveryRoots }),
      scanInstalledUtilitiesAsync({ probeVersions: true, signal }),
    ]),
    signal
  );
  throwIfAborted(signal);
  // Upstream versions come from the on-disk cache only: this scope never opens a socket.
  hydrateHarnessesFromVersionCache(harnesses);
  await checkUtilityLatestVersions(utilities, { cacheOnly: true });
  const summary = summarizeLocal(harnesses, Array.isArray(utilities) ? utilities : []);
  return {
    ok: true,
    scope: 'local',
    refreshedAt: new Date().toISOString(),
    network: false,
    ...summary,
  };
}

function describeItemRow(row, kind) {
  const version = kind === 'utility' ? row.version : row.installedVersion;
  return {
    id: row.id,
    kind,
    name: row.name || row.id,
    installed: Boolean(row.installed),
    installedVersion: version || null,
    latestVersion: row.latestVersion || null,
    updateStatus: row.updateStatus || null,
    health: row.health || null,
    healthNote: row.healthNote ? cleanSingleLine(row.healthNote) : null,
    activePath: row.activePath || null,
    inPath: row.inPath ?? null,
    source: row.source || null,
    arch: row.arch || null,
    archStatus: row.archStatus || null,
    duplicates: Array.isArray(row.duplicates) ? row.duplicates.map((d) => d?.path).filter(Boolean) : [],
    latestCheckStatus: row.latestCheckStatus || null,
    latestCheckError: row.latestCheckError ? cleanSingleLine(row.latestCheckError) : null,
  };
}

async function runItemRefresh(ctx, scope) {
  const { signal } = ctx;
  const cfg = loadConfig();
  const [{ getEffectiveCatalog }, { getActiveRegistry }] = await Promise.all([
    import('../catalog.js'),
    import('../registry.js'),
  ]);
  const id = scope.id;
  const harness = getEffectiveCatalog(cfg.customHarnesses).find(
    (h) => String(h.id).toLowerCase() === id || (h.commands || []).some((cmd) => String(cmd).toLowerCase() === id)
  );
  const registry = harness ? null : getActiveRegistry();
  const utility = harness
    ? null
    : (registry?.utilities || []).find((u) => {
        const uid = String(u?.id || '').toLowerCase();
        return uid === id || uid === `util-${id}` || String(u?.checkCmd || '').toLowerCase() === id;
      });
  if (!harness && !utility) {
    throw new CliError(`Unknown harness or utility "${cleanSingleLine(scope.id)}".`, {
      exitCode: 2,
      code: 'UNKNOWN_ID',
      hint: "Run 'hm status' to list harness IDs, or 'hm discover utility' to list utility IDs.",
    });
  }
  throwIfAborted(signal);

  const probe = !scope.versions; // `<id> --versions` skips the host probe
  const online = !scope.local; // `<id> --local` skips the network
  let row;
  if (harness) {
    const [{ scanHostHarnesses }, versionsMod] = await Promise.all([import('../scanner.js'), import('../versions.js')]);
    const versionCacheDir =
      typeof versionsMod.getVersionCachePath === 'function' ? path.dirname(versionsMod.getVersionCachePath()) : null;
    const versionStartWipeMarker = versionCacheDir ? readCacheWipeMarker(versionCacheDir) : undefined;
    if (probe) {
      const res = await raceWithAbort(
        scanHostHarnesses({ signal, discoveryRoots: ctx.discoveryRoots, onlyIds: [harness.id], bypassVersionCache: true }),
        signal
      );
      row = res.harnesses.find((h) => h.id === harness.id) || null;
    } else {
      [row] = buildCachedHarnessRows([harness], versionsMod.readVersionCache());
    }
    throwIfAborted(signal);
    if (row && online) {
      await raceWithAbort(
        versionsMod.checkLatestVersions([row], {
          force: true,
          includeStars: false,
          signal,
          ...(versionStartWipeMarker !== undefined ? { expectedWipeMarker: versionStartWipeMarker } : {}),
        }),
        signal
      );
    } else if (row) {
      versionsMod.hydrateHarnessesFromVersionCache([row]);
    }
  } else {
    const { scanInstalledUtilitiesAsync, checkUtilityLatestVersions } = await import('../utilities.js');
    const list = await raceWithAbort(
      scanInstalledUtilitiesAsync({
        registry,
        onlyIds: [utility.id],
        probeVersions: probe,
        useVersionCache: false,
        signal,
      }),
      signal
    );
    row = (Array.isArray(list) ? list : []).find((u) => u?.id === utility.id) || null;
    throwIfAborted(signal);
    if (row) await raceWithAbort(checkUtilityLatestVersions([row], online ? { force: true, signal } : { cacheOnly: true }), signal);
  }
  throwIfAborted(signal);

  const kind = harness ? 'harness' : 'utility';
  const item = describeItemRow(row || { id: (harness || utility).id, name: (harness || utility).name, installed: false }, kind);
  const offlineActive = isOfflineMode();
  const offlineSkipped = online && (offlineActive || row?.latestCheckStatus === 'offline');
  const checkFailed = online && item.installed && (Boolean(row?.latestCheckFailed) || row?.latestCheckStatus === 'offline');
  return {
    ok: !checkFailed,
    scope: 'item',
    refreshedAt: new Date().toISOString(),
    network: online && !offlineSkipped,
    ...(offlineSkipped ? { offline: true } : {}),
    hostProbe: probe,
    item,
  };
}

function printLocal(result) {
  const h = result.harnesses;
  const parts = [c.bold(`${h.installed} installed`)];
  if (h.needsRepair > 0) parts.push(c.red(`${h.needsRepair} needs repair`));
  if (h.notInPath > 0) parts.push(c.yellow(`${h.notInPath} not on PATH`));
  if (h.withDuplicates > 0) parts.push(c.yellow(`${h.withDuplicates} with duplicates`));
  if (h.archMismatch > 0) parts.push(c.yellow(`${h.archMismatch} arch mismatch`));
  console.log(`\n${c.bold(c.cyan('Harness Manager Refresh'))} ${c.gray('(local host only, no network)')}\n`);
  console.log(`  Harnesses: ${parts.join(' · ')}`);
  console.log(`  Utilities: ${c.bold(`${result.utilities.installed} installed`)}`);
  console.log(`  ${c.gray("Upstream versions were not checked. Run 'hm refresh --versions' for those.")}\n`);
}

function printItem(result) {
  const it = result.item;
  console.log(`\n${c.bold(c.cyan('Harness Manager Refresh'))} ${c.gray(`(${it.kind} ${it.id})`)}\n`);
  if (!it.installed) {
    console.log(`  ${c.bold(it.name)}: ${c.gray('not installed')}${it.latestVersion ? c.gray(` · latest v${it.latestVersion}`) : ''}\n`);
    return;
  }
  const installed = it.installedVersion ? `v${it.installedVersion}` : 'version unknown';
  const latest =
    it.latestCheckStatus === 'offline'
      ? c.yellow(it.latestVersion ? `offline (cached v${it.latestVersion})` : 'offline (not checked)')
      : it.latestCheckError
        ? c.yellow(`check failed: ${it.latestCheckError}`)
        : it.latestVersion
          ? it.updateStatus === 'outdated'
            ? c.yellow(`v${it.latestVersion} available`)
            : c.green(`latest v${it.latestVersion}`)
          : c.gray(result.network ? 'latest unknown' : 'latest not checked');
  console.log(`  ${c.bold(it.name)}: ${installed} · ${latest}`);
  if (it.activePath) {
    const pathNote = it.inPath === false ? c.yellow(' (not on PATH)') : '';
    console.log(`  Path:   ${it.activePath}${pathNote}`);
  }
  const facts = [];
  if (it.health) facts.push(it.health === 'ok' ? c.green('health ok') : c.yellow(`health ${it.health}`));
  if (it.arch) facts.push(`arch ${it.arch}${it.archStatus ? ` (${it.archStatus})` : ''}`);
  if (it.source) facts.push(`source ${it.source}`);
  if (facts.length > 0) console.log(`  Status: ${facts.join(' · ')}`);
  if (it.healthNote) console.log(`  Note:   ${c.yellow(it.healthNote)}`);
  if (it.duplicates.length > 0) {
    console.log(`  Duplicates: ${c.yellow(String(it.duplicates.length))}`);
    for (const dup of it.duplicates) console.log(`    ${dup}`);
  }
  console.log('');
}

/**
 * Run `hm refresh <id>` or `hm refresh --local`.
 *
 * @feature network
 * @boundary `hm refresh <id>` fetches that one install's latest upstream version; `hm refresh --local` and `hm refresh <id> --local` open no socket.
 */
export async function runScopedRefresh(ctx, scope) {
  const { flags, debugLog, signal } = ctx;
  throwIfAborted(signal);
  const isJson = flags.has('--json');
  const quiet = isQuietMode(ctx);
  debugLog('refresh:start', { scope: scope.scope, id: scope.id, local: scope.local, versions: scope.versions });
  const { createCliProgress } = await import('./progress.js');
  const cfg = loadConfig();
  const progress = createCliProgress({
    flags,
    json: isJson,
    quiet,
    signal,
    configNoColor: cfg.noColor === true,
    reducedMotion: Boolean(cfg.reducedMotion),
    iconMode: ctx.cliIconOverride || undefined,
  });
  let result;
  progress.start(scope.scope === 'item' ? `Refreshing ${cleanSingleLine(scope.id)}...` : 'Scanning local host...');
  try {
    result = scope.scope === 'item' ? await runItemRefresh(ctx, scope) : await runLocalRefresh(ctx);
  } finally {
    progress.stop();
  }
  process.exitCode = result.ok ? 0 : 1;
  debugLog('refresh:done', { scope: result.scope, ok: result.ok });
  if (isJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (quiet) {
    if (!result.ok) {
      console.error(cErr.red(`Refresh failed: ${result.item?.latestCheckError || 'version check failed'}`));
    }
    return;
  }
  if (result.scope === 'item') printItem(result);
  else printLocal(result);
}
