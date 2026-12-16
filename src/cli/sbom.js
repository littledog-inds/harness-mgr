// @ts-check
// CLI handler for `hm sbom` — CycloneDX 1.6 SBOM generation, cached read, and diff (#1070).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { c } from '../ansi.js';
import { loadConfig } from '../config.js';
import { writeFileAtomic } from '../fs-safe.js';
import { loadInventoryCache } from '../inventory-cache.js';
import { isOfflineMode } from '../net.js';
import { getBackupSnapshot, getBackupStoreDir, resolveBackupSnapshotRef } from '../backup.js';
import {
  buildCycloneDxSbom,
  diffCycloneDxSboms,
  getComponentProperty,
} from '../repro/cyclonedx.js';
import {
  getLocalSbomPaths,
  maybeUpdateAutoSbom,
  readLocalSbomFile,
} from '../repro/auto-sbom.js';
import { readBackupSnapshotSbom } from '../repro/backup-sbom.js';
import { inspectReproBundle } from '../repro/inspect.js';
import { isUncPath } from '../repro/overlay.js';
import { anonymizeReproPath, assertNoSurvivingSecrets, createReproAnonymizer } from '../repro/redact.js';
import { CliError, cleanSingleLine, raceWithAbort, throwIfAborted } from './shared.js';

/**
 * Resolve a `--diff` baseline target: default `<configDir>/sbom.prev.cdx.json` (falling back to
 * `<configDir>/sbom.cdx.json`), a CycloneDX JSON file, a repro bundle (dir or `.hm-repro.json`),
 * or a backup snapshot ref (`latest`, `-1`, snapshot ID).
 *
 * @param {string | null} target
 * @param {{ configDir?: string }} [opts]
 * @returns {{ label: string, bom: Record<string, any> }}
 */
function resolveDiffBaseline(target, opts = {}) {
  const paths = getLocalSbomPaths(opts);

  if (!target) {
    const prev = readLocalSbomFile(paths.prevPath);
    if (prev.ok) return { label: paths.prevPath, bom: prev.bom };
    const curr = readLocalSbomFile(paths.currentPath);
    if (curr.ok) return { label: paths.currentPath, bom: curr.bom };
    throw new CliError('No previous local SBOM found to diff against.', {
      exitCode: 1,
      code: 'ENOENT',
      hint: 'Run `hm status` or `hm sbom --out <file>` first, or pass a path/snapshot to `hm sbom --diff <target>`.',
    });
  }

  if (target.includes('\0') || isUncPath(target)) {
    throw new CliError(`Invalid --diff target "${cleanSingleLine(target)}".`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
    });
  }

  const absTarget = path.resolve(target);
  let st = null;
  try {
    st = fs.lstatSync(absTarget);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw new CliError(`Cannot access diff target "${cleanSingleLine(target)}": ${err?.message || String(err)}`, {
        exitCode: 1,
        code: err?.code || 'EIO',
      });
    }
  }

  if (st) {
    if (st.isSymbolicLink()) {
      throw new CliError(`Refused symlinked --diff target "${cleanSingleLine(target)}".`, {
        exitCode: 1,
        code: 'EACCES',
      });
    }
    if (st.isDirectory()) {
      const hasIntegrityManifest = fs.existsSync(path.join(absTarget, 'integrity.json'));
      const insp = inspectReproBundle(absTarget);
      if (insp.ok && insp._bundle?.bom) return { label: absTarget, bom: insp._bundle.bom };
      if (hasIntegrityManifest) {
        throw new CliError(
          `Repro bundle "${cleanSingleLine(target)}" failed integrity verification: ${insp.errors.join('; ') || 'invalid bundle'}`,
          { exitCode: 1, code: 'ECORRUPT' }
        );
      }
      const innerBom = readLocalSbomFile(path.join(absTarget, 'bom.cdx.json'));
      if (innerBom.ok) return { label: path.join(absTarget, 'bom.cdx.json'), bom: innerBom.bom };
      throw new CliError(`Directory "${cleanSingleLine(target)}" does not contain a valid bom.cdx.json.`, {
        exitCode: 1,
        code: 'INVALID_SBOM',
      });
    }
    if (st.isFile()) {
      const direct = readLocalSbomFile(absTarget);
      if (direct.ok) return { label: absTarget, bom: direct.bom };
      const insp = inspectReproBundle(absTarget);
      if (insp.ok && insp._bundle?.bom) return { label: absTarget, bom: insp._bundle.bom };
      throw new CliError(`File "${cleanSingleLine(target)}" is not a valid CycloneDX SBOM or repro bundle.`, {
        exitCode: 1,
        code: 'INVALID_SBOM',
      });
    }
  }

  // Fallback: resolve as a backup snapshot reference (`latest`, `-1`, snapshot ID).
  const storeDir = getBackupStoreDir();
  const ref = resolveBackupSnapshotRef(target, { backupDir: storeDir });
  if (ref.ok && ref.id) {
    const snapMeta = getBackupSnapshot(ref.id, { backupDir: storeDir });
    const expectedSha = snapMeta?.ok ? snapMeta.snapshot?.sbom?.sha256 : null;
    if (!expectedSha || typeof expectedSha !== 'string') {
      throw new CliError(`Backup snapshot "${ref.id}" has no verified attached bom.cdx.json.`, {
        exitCode: 1,
        code: 'ENOENT',
        hint: 'Snapshots attach bom.cdx.json automatically when a local SBOM exists.',
      });
    }
    const snapSbom = readBackupSnapshotSbom(storeDir, ref.id);
    if (snapSbom.ok === false) {
      throw new CliError(`Backup snapshot "${ref.id}" attached bom.cdx.json is unreadable (${snapSbom.reason}).`, {
        exitCode: 1,
        code: 'ECORRUPT',
      });
    }
    if (snapSbom.sha256 !== expectedSha) {
      throw new CliError(`Backup snapshot "${ref.id}" attached bom.cdx.json failed SHA-256 verification.`, {
        exitCode: 1,
        code: 'ECORRUPT',
      });
    }
    return { label: `backup:${ref.id}`, bom: snapSbom.bom };
  }

  throw new CliError(`Diff target "${cleanSingleLine(target)}" was not found as a file, bundle, or backup snapshot.`, {
    exitCode: 1,
    code: 'ENOENT',
  });
}

/**
 * Scan local inventory for `hm sbom` (offline by default unless `--online` is passed).
 *
 * @param {any} ctx
 * @param {{ includeDesktop: boolean, includeMcp: boolean, includeSkills: boolean, online: boolean }} opts
 */
async function collectLiveInventoryForSbom(ctx, opts) {
  const { signal } = ctx;
  const offline = !opts.online;
  const [{ scanHostHarnesses }, { scanInstalledUtilitiesAsync }] = await Promise.all([
    import('../scanner.js'),
    import('../utilities.js'),
  ]);
  throwIfAborted(signal);

  const tasks = [
    scanHostHarnesses({ signal, offline, discoveryRoots: ctx.discoveryRoots, skipCacheWrite: true }),
    scanInstalledUtilitiesAsync({ probeVersions: true, signal, offline, skipCacheWrite: true }),
    opts.includeDesktop
      ? import('../desktop.js').then((m) => m.scanDesktopApps({ signal }))
      : Promise.resolve({ apps: [], installed: [] }),
    opts.includeMcp || opts.includeSkills
      ? import('../ecosystem.js').then((m) => m.scanEcosystemAsync({ signal, offline, skipCacheWrite: true }))
      : Promise.resolve(null),
  ];

  const [harnessRes, utilities, desktopApps, ecosystem] = await raceWithAbort(Promise.all(tasks), signal);
  const harnesses = Array.isArray(harnessRes?.harnesses) ? harnessRes.harnesses : [];

  if (opts.online) {
    const [{ checkLatestVersions }, { checkUtilityLatestVersions }] = await Promise.all([
      import('../versions.js'),
      import('../utilities.js'),
    ]);
    await raceWithAbort(
      Promise.all([
        checkLatestVersions(harnesses, { signal }).catch(() => {}),
        checkUtilityLatestVersions(Array.isArray(utilities) ? utilities : [], { signal }).catch(() => {}),
      ]),
      signal
    );
  }

  return {
    harnesses,
    utilities: Array.isArray(utilities) ? utilities : [],
    desktopApps,
    ecosystem,
  };
}

/**
 * Format a human-readable SBOM diff (every baseline/current field sanitized against terminal control chars).
 *
 * @param {string} baselineLabel
 * @param {ReturnType<typeof diffCycloneDxSboms>} diff
 */
function printHumanSbomDiff(baselineLabel, diff) {
  console.log(`${c.bold('SBOM Diff')} (vs ${cleanSingleLine(baselineLabel)})`);
  if (!diff.hasChanges) {
    console.log(`${c.green('No changes')} (${diff.unchangedCount} component(s) unchanged).`);
    return;
  }
  for (const item of diff.added) {
    const ver = item.version ? ` (${cleanSingleLine(item.version)})` : '';
    console.log(`  ${c.green('+')} ${cleanSingleLine(item.bomRef)}${ver}`);
  }
  for (const item of diff.removed) {
    const ver = item.version ? ` (${cleanSingleLine(item.version)})` : '';
    console.log(`  ${c.red('-')} ${cleanSingleLine(item.bomRef)}${ver}`);
  }
  for (const item of diff.changed) {
    const changes = item.changes.map((ch) => cleanSingleLine(ch)).join('; ');
    console.log(`  ${c.yellow('~')} ${cleanSingleLine(item.bomRef)} [${changes}]`);
  }
  console.log(
    `${c.gray(`Summary: +${diff.added.length} added, -${diff.removed.length} removed, ~${diff.changed.length} changed, ${diff.unchangedCount} unchanged`)}`
  );
}

/**
 * Filter a cached CycloneDX 1.6 SBOM by `--no-desktop`, `--no-mcp`, and `--no-skills`
 * without dropping unrelated component categories, keeping `dependencies[].dependsOn` consistent.
 *
 * @param {Record<string, any>} bom
 * @param {{ includeDesktop: boolean, includeMcp: boolean, includeSkills: boolean }} opts
 * @returns {Record<string, any>}
 */
function filterCachedSbom(bom, { includeDesktop, includeMcp, includeSkills }) {
  if (includeDesktop && includeMcp && includeSkills) return bom;
  const components = (Array.isArray(bom.components) ? bom.components : []).filter((comp) => {
    const kind = getComponentProperty(comp, 'hm:kind');
    if (kind === 'desktop' && !includeDesktop) return false;
    if (kind === 'mcp' && !includeMcp) return false;
    if (kind === 'skill' && !includeSkills) return false;
    return true;
  });
  const keepRefs = new Set(components.map((comp) => comp?.['bom-ref']).filter(Boolean));
  const dependencies = Array.isArray(bom.dependencies)
    ? bom.dependencies.map((dep) =>
        dep && Array.isArray(dep.dependsOn)
          ? { ...dep, dependsOn: dep.dependsOn.filter((ref) => keepRefs.has(ref)) }
          : dep
      )
    : [];
  return { ...bom, components, dependencies };
}

/**
 * Execute `hm sbom`.
 *
 * @param {any} ctx
 * @feature config-writes
 * @boundary Writes redacted CycloneDX 1.6 SBOM files atomically (0600) only after fail-closed secret scanning and symlink/UNC refusal.
 */
export async function cmdSbom(ctx) {
  const { flags, signal } = ctx;
  throwIfAborted(signal);

  const online = flags.has('--online');
  const cached = flags.has('--cached');
  const isDiff = flags.has('--diff');
  const isJson = flags.has('--json');
  const includeDesktop = !flags.has('--no-desktop');
  const includeMcp = !flags.has('--no-mcp');
  const includeSkills = !flags.has('--no-skills');
  const outPath = ctx.cliOutPath || ctx.cliSavePath || null;

  if (isDiff && outPath && outPath !== '-') {
    throw new CliError('Options `--diff` and `--out` cannot be combined on `hm sbom`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Redirect stdout (e.g. `hm sbom --diff --json > diff.json`) or omit `--diff` to write a CycloneDX SBOM to `--out`.',
    });
  }

  const cfg = loadConfig();
  if (
    online &&
    isOfflineMode({
      ...(flags.has('--offline') ? { offline: true } : {}),
      configOffline: cfg.offlineMode,
    })
  ) {
    throw new CliError('Options `--online` and `--offline` (or `HM_OFFLINE=1` / `config.offlineMode`) cannot be combined.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Remove `--online` for local-only SBOM generation, or disable offline mode.',
    });
  }

  // Resolve `--diff` baseline BEFORE any local auto-SBOM write so a first run never diffs against itself.
  const diffBaseline = isDiff ? resolveDiffBaseline(ctx.cliDiffTarget || null) : null;

  const ctxAnon = createReproAnonymizer({ env: process.env });
  let bom;

  if (cached) {
    const localPaths = getLocalSbomPaths();
    const local = readLocalSbomFile(localPaths.currentPath);
    if (local.ok) {
      bom = filterCachedSbom(local.bom, { includeDesktop, includeMcp, includeSkills });
    } else {
      const invCache = loadInventoryCache();
      if (!invCache || !invCache.buckets || Object.keys(invCache.buckets).length === 0) {
        throw new CliError('No cached SBOM or inventory cache found.', {
          exitCode: 1,
          code: 'CACHE_MISS',
          hint: 'Run `hm sbom` or `hm status` first to populate the local SBOM/inventory cache.',
        });
      }
      const buckets = invCache.buckets;
      const ecoCounts = buckets.ecosystem?.counts || {};
      const cachedHarnesses = Array.isArray(buckets.harnesses?.items) ? buckets.harnesses.items : [];
      const missingHarnessSlots = cachedHarnesses.some((h) => h?.installed && !Array.isArray(h.duplicates));
      const missingHarnesses = !buckets.harnesses || missingHarnessSlots;
      const missingUtilities = !buckets.utilities;
      const missingDesktop = includeDesktop && !buckets.desktopApps;
      const missingEcoBucket = (includeMcp || includeSkills) && !buckets.ecosystem;
      const missingRequestedEco =
        missingEcoBucket ||
        (includeMcp && Number(ecoCounts.mcpServers || 0) > 0) ||
        (includeSkills && Number(ecoCounts.skills || 0) > 0);
      if (missingHarnesses || missingUtilities || missingDesktop || missingRequestedEco) {
        throw new CliError('Cached inventory is incomplete for the requested SBOM categories (no local sbom.cdx.json present).', {
          exitCode: 1,
          code: 'CACHE_MISS',
          hint: 'Run `hm sbom` to generate a full local SBOM, or pass `--no-desktop --no-mcp --no-skills` if only cached harnesses/utilities are needed.',
        });
      }
      bom = buildCycloneDxSbom(
        {
          harnesses: buckets.harnesses?.items || [],
          utilities: buckets.utilities?.items || [],
          desktopApps: buckets.desktopApps?.items || [],
          ecosystem: null,
        },
        {
          ctx: ctxAnon,
          offline: true,
          includeDesktop,
          includeMcp,
          includeSkills,
        }
      );
    }
  } else {
    const inventory = await collectLiveInventoryForSbom(ctx, {
      includeDesktop,
      includeMcp,
      includeSkills,
      online,
    });
    bom = buildCycloneDxSbom(inventory, {
      ctx: ctxAnon,
      offline: !online,
      includeDesktop,
      includeMcp,
      includeSkills,
    });

    // Update change-only local auto-SBOM on full un-filtered runs (respects HM_NO_CACHE/sandbox/autoSbom:false).
    if (includeDesktop && includeMcp && includeSkills) {
      maybeUpdateAutoSbom(inventory, { config: cfg, offline: !online });
    }
  }

  const serialized = JSON.stringify(bom, null, 2) + '\n';
  try {
    assertNoSurvivingSecrets([{ label: 'bom.cdx.json', text: serialized }], { ctx: ctxAnon });
  } catch (err) {
    throw new CliError(err?.message || 'Secret scan blocked SBOM output.', {
      exitCode: 1,
      code: 'SECRET_LEAK_BLOCKED',
    });
  }

  if (isDiff && diffBaseline) {
    const filteredBaseline = filterCachedSbom(diffBaseline.bom, { includeDesktop, includeMcp, includeSkills });
    const diff = diffCycloneDxSboms(filteredBaseline, bom);
    const safeBaselineLabel = diffBaseline.label.startsWith('backup:')
      ? diffBaseline.label
      : anonymizeReproPath(diffBaseline.label, ctxAnon);
    const diffPayload = { ok: true, baseline: safeBaselineLabel, ...diff };
    const diffSerialized = JSON.stringify(diffPayload, null, 2);
    try {
      assertNoSurvivingSecrets([{ label: 'sbom-diff', text: diffSerialized }], { ctx: ctxAnon });
    } catch (err) {
      throw new CliError(err?.message || 'Secret scan blocked SBOM diff output.', {
        exitCode: 1,
        code: 'SECRET_LEAK_BLOCKED',
      });
    }
    if (isJson) {
      console.log(diffSerialized);
    } else {
      printHumanSbomDiff(safeBaselineLabel, diff);
    }
    return;
  }

  if (outPath && outPath !== '-') {
    if (outPath.includes('\0') || isUncPath(outPath)) {
      throw new CliError(`Invalid output path "${cleanSingleLine(outPath)}".`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
      });
    }
    const absOut = path.resolve(outPath);
    try {
      const st = fs.lstatSync(absOut);
      if (st.isSymbolicLink() || st.isDirectory()) {
        throw new CliError(`Refused to overwrite symlink or directory at "${cleanSingleLine(absOut)}".`, {
          exitCode: 1,
          code: 'EACCES',
        });
      }
    } catch (err) {
      if (err instanceof CliError) throw err;
      if (err?.code !== 'ENOENT') throw err;
    }
    fs.mkdirSync(path.dirname(absOut), { recursive: true, mode: 0o700 });
    writeFileAtomic(absOut, serialized, { mode: 0o600, tmpPrefix: '.hm-sbom' });
    const sha256 = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
    const componentCount = Array.isArray(bom.components) ? bom.components.length : 0;
    if (isJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            path: absOut,
            format: 'cyclonedx-1.6',
            componentCount,
            sha256,
          },
          null,
          2
        )
      );
    } else {
      console.log(`${c.green('Wrote CycloneDX 1.6 SBOM:')} ${absOut} (${componentCount} components, sha256:${sha256.slice(0, 12)})`);
    }
    return;
  }

  // Raw CycloneDX 1.6 JSON to stdout (both default and `--json` without `--out`).
  process.stdout.write(serialized);
}
