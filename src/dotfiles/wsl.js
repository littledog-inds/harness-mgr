import path from 'node:path';
import {
  PORTABLE_DIR_SPECS,
  PORTABLE_FILE_SPECS,
} from '../backup-policy.js';
import { computeLineDiff, renderUnifiedDiff } from '../diff.js';
import {
  WSL_HOST_TOTAL_BYTES,
  WSL_PROBE_STATUSES,
} from './constants.js';
import {
  isExcludedDotfilePath,
  isSafeRelativePath,
  isWithinHostRoots,
  sha256Hex,
} from './paths.js';
import {
  getApprovedReferentRoots,
  resolveApprovedReferent,
  resolveDotfilesEnv,
} from './state.js';
import {
  detectPlaintextSecrets,
  redactDotfileContent,
} from './redact.js';
import {
  readHostDotfile,
  readSafeTextFile,
  walkSafeDirectory,
} from './fs-inspect.js';
import { discoverHostDotfiles } from './discovery.js';
import {
  cleanWslError,
  listWslDistrosResolved,
  probeWslDistroDotfiles,
  writeWslDotfile,
} from './wsl-transport.js';

/** @typedef {import('./constants.js').DotfileEnv} DotfileEnv */

/**
 * Read the files of a (dry-run) link result from the source repository, keyed by `repoKey`, so a
 * `link --source --wsl --dry-run` preview can plan the WSL sync against the host contents the link
 * WOULD produce instead of the current host contents. Directory entries (skills) are walked, so a
 * new or replaced skill is previewed with the files of the proposed directory.
 *
 * @param {{ linked?: Array<Record<string, any>>, unchanged?: Array<Record<string, any>> } | null} linkResult
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, string | null>} `null`: a replacement that was not read (aggregate bound).
 */
export function collectProposedHostContents(linkResult, opts = {}) {
  const env = resolveDotfilesEnv(opts);
  /** @type {Record<string, string | null>} */
  const proposed = {};
  let total = 0;
  /** @param {string} repoKey @param {string} absPath */
  const add = (repoKey, absPath) => {
    // Over the bound the key is kept with `null`: the link still replaces this file, so the
    // comparison reports it as skipped instead of previewing the current host content.
    if (total > WSL_HOST_TOTAL_BYTES) {
      proposed[repoKey] = null;
      return;
    }
    const read = readSafeTextFile(absPath, { fsOps: env.fsOps, allowSymlink: false });
    if (read.ok === false) return;
    total += read.sizeBytes;
    proposed[repoKey] = total <= WSL_HOST_TOTAL_BYTES ? read.text : null;
  };
  for (const item of [...(linkResult?.linked || []), ...(linkResult?.unchanged || [])]) {
    if (!item || typeof item.sourcePath !== 'string' || typeof item.repoKey !== 'string') continue;
    if (item.kind === 'file') {
      add(item.repoKey, item.sourcePath);
    } else if (item.kind === 'dir') {
      // A skill directory: its complete proposed inventory, one entry per file (`<repoKey>/<relative path>`).
      const walked = walkSafeDirectory(item.sourcePath, { fsOps: env.fsOps, platform: env.platform });
      for (const f of walked.files) add(`${item.repoKey}/${f.relPath}`, f.absPath);
    }
  }
  return proposed;
}

/**
 * Prepare redacted host snapshot for allowlisted WSL-comparable files and directories.
 *
 * @param {DotfileEnv} env
 * @param {Record<string, any>} opts
 * @param {typeof PORTABLE_DIR_SPECS} dirSpecs
 */
function collectComparableHostFiles(env, opts, dirSpecs) {
  /** @type {Record<string, { hostPath: string, wslRel: string, sha256: string, text: string, redacted: boolean }>} */
  const hostFiles = {};
  const approvedRoots = getApprovedReferentRoots(env, opts);
  const proposed =
    opts.proposedHostFiles && typeof opts.proposedHostFiles === 'object' ? opts.proposedHostFiles : null;
  // The redacted host contents are kept in memory for every distro comparison: bound them in
  // aggregate (`WSL_HOST_TOTAL_BYTES`), as the probe bounds the WSL side. A file over the bound is
  // not retained and is reported in `hostSkipped`, never synced.
  let hostBytes = 0;
  // `maxHostTotalBytes` can only lower the bound.
  const hostCap = Number(opts.maxHostTotalBytes) > 0 ? Math.min(Number(opts.maxHostTotalBytes), WSL_HOST_TOTAL_BYTES) : WSL_HOST_TOTAL_BYTES;
  /** @type {Array<{ repoKey: string, wslRel: string, reason: string }>} */
  const hostSkipped = [];
  /** @param {string} repoKey @param {{ hostPath: string, wslRel: string, sha256: string, text: string, redacted: boolean }} rec */
  const retain = (repoKey, rec) => {
    const size = Buffer.byteLength(rec.text, 'utf8');
    if (hostBytes + size > hostCap) {
      hostSkipped.push({ repoKey, wslRel: rec.wslRel, reason: 'host-total-size-cap' });
      return;
    }
    hostBytes += size;
    hostFiles[repoKey] = rec;
  };
  for (const spec of PORTABLE_FILE_SPECS) {
    if (!spec.wslRel) continue;
    const hostPath = spec.resolveHostPath(env);
    if (!isWithinHostRoots(hostPath, env) || isExcludedDotfilePath(hostPath)) continue;
    let rawText;
    if (proposed && proposed[spec.repoRel] === null) {
      hostSkipped.push({ repoKey: spec.repoRel, wslRel: spec.wslRel, reason: 'proposed-total-size-cap' });
      continue;
    }
    if (proposed && typeof proposed[spec.repoRel] === 'string') {
      rawText = proposed[spec.repoRel];
    } else {
      const read = readHostDotfile(hostPath, env, approvedRoots);
      if (!read.ok) continue;
      rawText = read.text;
    }
    const { content, redacted, refused } = redactDotfileContent(rawText, spec.repoRel, { homeDir: env.homeDir });
    if (refused || detectPlaintextSecrets(content, spec.repoRel)) continue;
    retain(spec.repoRel, { hostPath, wslRel: spec.wslRel, sha256: sha256Hex(content), text: content, redacted: Boolean(redacted) });
  }

  // Files below the allowlisted directories (`PORTABLE_DIR_SPECS`: hooks, skills, themes, ...), one
  // entry per file under `<spec.repoRel>/<relative path>`, the key the WSL probe uses for the same file.
  /** @param {string} repoKey @param {string} hostPath @param {string} wslRel @param {string} rawText */
  const addHostFile = (repoKey, hostPath, wslRel, rawText) => {
    if (hostFiles[repoKey] || isExcludedDotfilePath(wslRel)) return;
    const { content, redacted, refused } = redactDotfileContent(rawText, repoKey, { homeDir: env.homeDir });
    if (refused || detectPlaintextSecrets(content, repoKey)) return;
    retain(repoKey, { hostPath, wslRel, sha256: sha256Hex(content), text: content, redacted: Boolean(redacted) });
  };
  const proposedKeys = Object.keys(proposed || {});
  for (const entry of discoverHostDotfiles(opts).entries) {
    if (!entry.wslRel || !dirSpecs.some((spec) => entry.repoKey.startsWith(`${spec.repoRel}/`))) continue;
    if (entry.kind === 'file') {
      if (proposed && Object.hasOwn(proposed, entry.repoKey)) continue; // added from `proposed` below
      const read = readHostDotfile(entry.hostPath, env, approvedRoots);
      if (read.ok) addHostFile(entry.repoKey, entry.hostPath, entry.wslRel, read.text);
      continue;
    }
    // The link would replace this directory: its proposed inventory (added below) is the whole
    // content, so files of the current host directory are not previewed.
    if (proposedKeys.some((k) => k.startsWith(`${entry.repoKey}/`))) continue;
    // A skill directory (possibly an hm-managed link): walk its verified physical referent.
    const referent = resolveApprovedReferent(entry.hostPath, env, approvedRoots);
    if (referent.ok === false) continue;
    const walked = walkSafeDirectory(referent.realPath, { fsOps: env.fsOps, platform: env.platform });
    for (const f of walked.files) {
      const read = readSafeTextFile(f.absPath, { fsOps: env.fsOps, allowSymlink: false });
      if (hostBytes >= hostCap) break;
      if (read.ok) {
        addHostFile(`${entry.repoKey}/${f.relPath}`, path.join(entry.hostPath, ...f.relPath.split('/')), `${entry.wslRel}/${f.relPath}`, read.text);
      }
    }
  }
  for (const [repoKey, rawText] of Object.entries(proposed || {})) {
    if ((typeof rawText !== 'string' && rawText !== null) || hostFiles[repoKey]) continue;
    const spec = dirSpecs.find((s) => repoKey.startsWith(`${s.repoRel}/`));
    if (!spec || !spec.wslRel) continue;
    const rel = repoKey.slice(spec.repoRel.length + 1);
    if (!isSafeRelativePath(rel) || rel.includes('\\')) continue;
    if (rawText === null) {
      hostSkipped.push({ repoKey, wslRel: `${spec.wslRel}/${rel}`, reason: 'proposed-total-size-cap' });
      continue;
    }
    const hostPath = path.join(spec.resolveHostDir(env), ...rel.split('/'));
    if (!isWithinHostRoots(hostPath, env) || isExcludedDotfilePath(hostPath)) continue;
    addHostFile(repoKey, hostPath, `${spec.wslRel}/${rel}`, rawText);
  }
  return { hostFiles, hostSkipped };
}

/**
 * Probe status of a path the host has and the probe returned no content for. A file below an
 * allowlisted directory is `missing` only when that directory walk was complete and no ancestor
 * was reported (symlink, unreadable, ...).
 *
 * @param {string} repoKey
 * @param {Record<string, string>} statuses
 * @param {Record<string, string>} dirStatuses
 * @param {typeof PORTABLE_DIR_SPECS} dirSpecs
 * @returns {string}
 */
function resolveWslProbeStatus(repoKey, statuses, dirStatuses, dirSpecs) {
  if (WSL_PROBE_STATUSES.has(statuses[repoKey])) return statuses[repoKey];
  const spec = dirSpecs.find((s) => repoKey.startsWith(`${s.repoRel}/`));
  if (!spec) return 'unknown';
  const dirStatus = dirStatuses[spec.repoRel];
  if (dirStatus === 'missing') return 'missing';
  if (dirStatus !== 'ok') return WSL_PROBE_STATUSES.has(dirStatus) ? dirStatus : 'unknown';
  const segs = repoKey.slice(spec.repoRel.length + 1).split('/');
  for (let i = 1; i < segs.length; i += 1) {
    const ancestor = statuses[`${spec.repoRel}/${segs.slice(0, i).join('/')}`];
    if (ancestor) return WSL_PROBE_STATUSES.has(ancestor) && ancestor !== 'ok' && ancestor !== 'missing' ? ancestor : 'unreadable';
  }
  return 'missing';
}

/**
 * Compare host redacted dotfiles against one probed WSL distro.
 *
 * @param {any} distro
 * @param {Record<string, { hostPath: string, wslRel: string, sha256: string, text: string, redacted: boolean }>} hostFiles
 * @param {any} probe
 * @param {typeof PORTABLE_DIR_SPECS} dirSpecs
 */
function compareDistroProbe(distro, hostFiles, probe, dirSpecs) {
  const wslFiles = probe.files || {};
  const statuses = probe.statuses || {};
  const allKeys = [...new Set([...Object.keys(hostFiles), ...Object.keys(wslFiles)])].sort();
  const entries = [];

  for (const repoKey of allKeys) {
    const h = hostFiles[repoKey] || null;
    const w = wslFiles[repoKey] || null;
    if (h && w) {
      const wHash = w.sha256;
      if (h.sha256 === wHash) {
        entries.push({
          repoKey,
          wslRel: h.wslRel,
          hostPath: h.hostPath,
          status: 'in-sync',
          wslStatus: 'ok',
          hostHash: h.sha256,
          wslHash: wHash,
          diffLines: [],
        });
      } else {
        const diffObj = computeLineDiff(w.text, h.text, {
          leftLabel: `wsl:${distro.name}:~/${h.wslRel}`,
          rightLabel: `host:${repoKey}`,
        });
        const diffLines = renderUnifiedDiff(diffObj, { color: false });
        entries.push({
          repoKey,
          wslRel: h.wslRel,
          hostPath: h.hostPath,
          status: 'different',
          wslStatus: 'ok',
          wslRawSha256: w.rawSha256 || null,
          hostHash: h.sha256,
          wslHash: wHash,
          diffLines,
        });
      }
    } else if (h && !w) {
      const wslStatus = resolveWslProbeStatus(repoKey, statuses, probe.dirs || {}, dirSpecs);
      entries.push({
        repoKey,
        wslRel: h.wslRel,
        hostPath: h.hostPath,
        // Creation is permitted ONLY when the probe positively reported ENOENT for this path.
        status: wslStatus === 'missing' ? 'host-only' : 'wsl-blocked',
        wslStatus,
        hostHash: h.sha256,
        wslHash: null,
        diffLines: [],
      });
    } else if (!h && w) {
      entries.push({
        repoKey,
        wslRel: w.wslRel,
        hostPath: null,
        status: 'wsl-only',
        wslStatus: 'ok',
        hostHash: null,
        wslHash: w.sha256,
        diffLines: [],
      });
    }
  }

  return {
    distro: distro.name,
    state: distro.state,
    version: distro.version || '',
    isDefault: Boolean(distro.isDefault),
    scanned: true,
    skippedReason: null,
    entries,
    summary: {
      inSync: entries.filter((e) => e.status === 'in-sync').length,
      hostOnly: entries.filter((e) => e.status === 'host-only').length,
      wslOnly: entries.filter((e) => e.status === 'wsl-only').length,
      different: entries.filter((e) => e.status === 'different').length,
      blocked: entries.filter((e) => e.status === 'wsl-blocked').length,
    },
  };
}

/**
 * Compare host allowlisted dotfiles against WSL distro `$HOME` dotfiles: the `PORTABLE_FILE_SPECS`
 * files and every file below the `PORTABLE_DIR_SPECS` directories (hooks, skills, themes, ...).
 * Strictly skips stopped WSL2 distros unless `opts.scan === true` (never wakes stopped VMs silently).
 *
 * A file that exists on the host only is `host-only` (creatable in WSL) ONLY when the probe reported
 * `missing` for it; any other probe status (`symlink`, `oversized`, `binary`, `unreadable`, unknown)
 * is reported as `wsl-blocked` and is never written.
 *
 * @param {{
 *   scan?: boolean,
 *   distro?: string | null,
 *   signal?: AbortSignal | null,
 *   proposedHostFiles?: Record<string, string | null> | null,
 *   wslAdapter?: {
 *     listDistros?: (opts?: any) => Promise<{ available: boolean, distros: Array<{ name: string, state: string, version?: string, isDefault?: boolean }>, error?: string | null }>,
 *     probeDistro?: (distroName: string, opts?: any) => Promise<any>,
 *     backupFile?: (distroName: string, wslRel: string, opts?: any) => Promise<{ ok: boolean, backupPath?: string, error?: string }>,
 *     writeFile?: (distroName: string, wslRel: string, content: string, opts?: any) => Promise<{ ok: boolean, error?: string }>,
 *   },
 * } & Record<string, any>} [opts]
 */
export async function compareWslDotfiles(opts = {}) {
  return (await compareWslDotfilesDetailed(opts)).comparison;
}

/**
 * `compareWslDotfiles` plus the redacted host contents the sync writes (kept out of the public result).
 *
 * @param {Record<string, any>} [opts]
 * @returns {Promise<{ comparison: Record<string, any>, hostFiles: Record<string, { hostPath: string, wslRel: string, sha256: string, text: string, redacted: boolean }> }>}
 */
async function compareWslDotfilesDetailed(opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const allowWake = Boolean(opts.scan);
  const filterDistro = typeof opts.distro === 'string' && opts.distro.trim() ? opts.distro.trim().toLowerCase() : null;

  const listFn =
    opts.wslAdapter && typeof opts.wslAdapter.listDistros === 'function'
      ? opts.wslAdapter.listDistros
      : (/** @type {any} */ listOpts) => listWslDistrosResolved({ ...opts, ...listOpts });

  if (!opts.wslAdapter && !env.isWin) {
    return {
      comparison: { available: false, reason: 'WSL dotfile parity requires a Windows host.', distros: [] },
      hostFiles: {},
    };
  }

  const listed = await listFn({ signal: opts.signal || null });
  if (!listed || !listed.available) {
    return {
      comparison: { available: false, reason: listed?.error || 'WSL unavailable', distros: [] },
      hostFiles: {},
    };
  }

  const dirSpecs = PORTABLE_DIR_SPECS.filter((spec) => Boolean(spec.wslRel));
  const { hostFiles, hostSkipped } = collectComparableHostFiles(env, opts, dirSpecs);
  const emptySummary = () => ({ inSync: 0, hostOnly: 0, wslOnly: 0, different: 0, blocked: 0 });
  const results = [];

  for (const d of listed.distros || []) {
    if (filterDistro && String(d.name || '').toLowerCase() !== filterDistro) continue;
    const isRunning = typeof d.running === 'boolean' ? d.running : String(d.state || '').toLowerCase() === 'running';
    if (!isRunning && !allowWake) {
      results.push({
        distro: d.name,
        state: d.state,
        version: d.version || '',
        isDefault: Boolean(d.isDefault),
        scanned: false,
        skippedReason: 'stopped',
        entries: [],
        summary: emptySummary(),
      });
      continue;
    }

    let probe;
    try {
      probe = await probeWslDistroDotfiles(d.name, opts);
    } catch (err) {
      probe = { ok: false, files: {}, statuses: {}, dirs: {}, error: cleanWslError(err?.message || err) };
    }
    if (!probe.ok) {
      results.push({
        distro: d.name,
        state: d.state,
        version: d.version || '',
        isDefault: Boolean(d.isDefault),
        scanned: false,
        skippedReason: 'probe-failed',
        error: probe.error || 'WSL probe failed',
        entries: [],
        summary: emptySummary(),
      });
      continue;
    }

    results.push(compareDistroProbe(d, hostFiles, probe, dirSpecs));
  }

  return {
    comparison: {
      available: true,
      reason: null,
      distros: results,
      hostSkipped,
    },
    hostFiles,
  };
}

/**
 * Sync allowlisted, redacted host dotfiles into running (or `--scan`) WSL distros.
 *
 * Host files are never mutated here, so the mandatory pre-mutation backup is taken where the
 * mutation happens: before a differing WSL file is overwritten, the ORIGINAL WSL content is copied
 * to `~/.local/state/harness-mgr/dotfiles-wsl-backups/<stamp>/` inside the distro and verified, and
 * the overwrite is refused when that backup fails. A probe failure on a running/selected distro is a
 * sync failure (`ok: false`); stopped distros stay skips.
 *
 * @param {{
 *   dryRun?: boolean,
 *   scan?: boolean,
 *   distro?: string | null,
 *   proposedHostFiles?: Record<string, string | null> | null,
 *   wslAdapter?: any,
 *   signal?: AbortSignal | null,
 * } & Record<string, any>} [opts]
 * @feature config-writes
 * @boundary Writes allowlisted, redacted host dotfiles into WSL distros, backing up replaced files inside the distro; never mutates host files.
 */
export async function syncWslDotfiles(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const { comparison, hostFiles } = await compareWslDotfilesDetailed(opts);

  if (!comparison.available) {
    return {
      ok: false,
      code: 'WSL_UNAVAILABLE',
      error: comparison.reason || 'WSL unavailable',
      dryRun,
      synced: [],
      skipped: [],
      skippedDistros: [],
      errors: [],
      wslBackups: [],
      backupSnapshotId: null,
    };
  }

  /** @type {Array<{ distro: string, repoKey?: string, error: string }>} */
  const errors = [];
  const skippedDistros = [];
  for (const d of comparison.distros) {
    if (d.scanned) continue;
    if (d.skippedReason === 'probe-failed') {
      errors.push({ distro: d.distro, error: `WSL probe failed: ${d.error || 'unknown error'}` });
    } else {
      skippedDistros.push({ distro: d.distro, state: d.state, reason: d.skippedReason });
    }
  }
  const selected = typeof opts.distro === 'string' && opts.distro.trim() ? opts.distro.trim() : null;
  if (selected && comparison.distros.length === 0) {
    errors.push({ distro: selected, error: 'Selected WSL distro was not found.' });
  }

  /** @type {Array<{ distro: string, repoKey: string, wslRel: string, action: 'create-in-wsl' | 'update-in-wsl', content: string, expectSha: string | null, diffLines: string[] }>} */
  const planned = [];
  const skipped = [];

  for (const d of comparison.distros) {
    if (!d.scanned) continue;
    for (const hs of comparison.hostSkipped || []) {
      skipped.push({ distro: d.distro, repoKey: hs.repoKey, wslRel: hs.wslRel, reason: hs.reason });
    }
    for (const e of d.entries) {
      if (e.status === 'wsl-blocked') {
        skipped.push({ distro: d.distro, repoKey: e.repoKey, wslRel: e.wslRel, reason: `wsl-${e.wslStatus}` });
        continue;
      }
      if (e.status !== 'host-only' && e.status !== 'different') continue;
      const host = hostFiles[e.repoKey];
      if (!host) continue;
      // Redaction changed the host content (`"[REDACTED]"` placeholders, `~` home paths): writing it
      // would replace a live WSL config with placeholders. The comparison still shows the diff.
      if (host.redacted) {
        skipped.push({ distro: d.distro, repoKey: e.repoKey, wslRel: e.wslRel, reason: 'host-redacted' });
        continue;
      }
      planned.push({
        distro: d.distro,
        repoKey: e.repoKey,
        wslRel: e.wslRel,
        action: e.status === 'host-only' ? 'create-in-wsl' : 'update-in-wsl',
        content: host.text,
        expectSha: e.wslRawSha256 || null,
        diffLines: e.diffLines || [],
      });
    }
  }

  const failure = () => ({
    ok: errors.length === 0,
    code: errors.length > 0 ? 'PARTIAL_FAILURE' : null,
    error: errors.length > 0 ? `${errors.length} WSL dotfile sync step(s) failed: ${errors[0].error}` : null,
  });

  if (dryRun) {
    return {
      ...failure(),
      dryRun: true,
      synced: planned.map((p) => ({
        distro: p.distro,
        repoKey: p.repoKey,
        wslRel: p.wslRel,
        action: p.action,
        diffLines: p.diffLines,
      })),
      skipped,
      skippedDistros,
      errors,
      wslBackups: [],
      backupSnapshotId: null,
    };
  }

  const synced = [];
  const wslBackups = [];
  const stamp = new Date().toISOString().replace(/[^0-9A-Za-z]/g, '-');
  const adapter = opts.wslAdapter && typeof opts.wslAdapter.writeFile === 'function' ? opts.wslAdapter : null;

  for (const item of planned) {
    if (!isSafeRelativePath(item.wslRel) || item.wslRel.includes('\\') || isExcludedDotfilePath(item.wslRel)) {
      errors.push({ distro: item.distro, repoKey: item.repoKey, error: 'Excluded or unsafe WSL path' });
      continue;
    }
    const isUpdate = item.action === 'update-in-wsl';
    let backupPath = null;
    let warning = null;
    let asidePath = null;

    if (adapter) {
      if (isUpdate) {
        // Refuse the overwrite unless the adapter confirms it captured the original WSL file first.
        const bk =
          typeof adapter.backupFile === 'function'
            ? await adapter.backupFile(item.distro, item.wslRel, { ...opts, stamp, expectedRawSha256: item.expectSha })
            : null;
        if (!bk || !bk.ok) {
          errors.push({
            distro: item.distro,
            repoKey: item.repoKey,
            error: `Refused to overwrite WSL file: backup of the original failed (${cleanWslError(bk?.error || 'no WSL backup available')})`,
          });
          continue;
        }
        backupPath = typeof bk.backupPath === 'string' ? bk.backupPath : null;
      }
      const wr = await adapter.writeFile(item.distro, item.wslRel, item.content, {
        ...opts,
        action: isUpdate ? 'update' : 'create',
        expectedRawSha256: item.expectSha,
      });
      if (!wr || !wr.ok) {
        errors.push({ distro: item.distro, repoKey: item.repoKey, error: cleanWslError(wr?.error || 'WSL write failed') });
        continue;
      }
      if (typeof wr.asidePath === 'string' && wr.asidePath) asidePath = wr.asidePath;
      if (typeof wr.warning === 'string' && wr.warning.trim()) warning = asidePath ? wr.warning : cleanWslError(wr.warning);
    } else {
      const wr = await writeWslDotfile(
        item.distro,
        { rel: item.wslRel, action: isUpdate ? 'update' : 'create', content: item.content, expectSha: item.expectSha, stamp },
        opts
      );
      if (!wr.ok) {
        errors.push({ distro: item.distro, repoKey: item.repoKey, error: wr.error || 'WSL write failed' });
        continue;
      }
      if (isUpdate && !wr.backupPath) {
        errors.push({ distro: item.distro, repoKey: item.repoKey, error: 'WSL writer did not confirm a backup of the original file.' });
        continue;
      }
      backupPath = wr.backupPath;
      if (wr.asidePath) asidePath = wr.asidePath;
      if (wr.warning) warning = wr.warning;
    }

    if (backupPath) wslBackups.push({ distro: item.distro, repoKey: item.repoKey, wslRel: item.wslRel, backupPath });
    synced.push({ distro: item.distro, repoKey: item.repoKey, wslRel: item.wslRel, action: item.action, wslBackupPath: backupPath, ...(warning ? { warning } : {}), ...(asidePath ? { asidePath } : {}) });
  }

  return {
    ...failure(),
    dryRun: false,
    synced,
    skipped,
    skippedDistros,
    errors,
    wslBackups,
    backupSnapshotId: null,
  };
}
