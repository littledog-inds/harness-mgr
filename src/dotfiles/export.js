import path from 'node:path';
import {
  writeFileAtomic,
  readFileHash,
  lstatSafe,
} from '../fs-safe.js';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';
import {
  DOTFILES_MANIFEST_VERSION,
  MAX_EXPORT_DIR_BYTES,
} from './constants.js';
import {
  isPhysicallyInsideDir,
  isSamePhysicalFile,
  portableCopyMode,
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

/** @typedef {import('./constants.js').DotfileEnv} DotfileEnv */

/**
 * Export one allowlisted file entry into `absDest`.
 *
 * @param {any} entry
 * @param {{
 *   env: DotfileEnv,
 *   absDest: string,
 *   approvedRoots: string[],
 *   dryRun: boolean,
 *   planned: (p: string) => any,
 *   stageIndex: Map<any, any>,
 *   overwritePlan?: Map<string, string | null>,
 *   exported: any[],
 *   skipped: any[],
 * }} ctx
 */
function exportFileEntry(entry, ctx) {
  const { env, absDest, approvedRoots, dryRun, planned, stageIndex, overwritePlan, exported, skipped } = ctx;
  // Symlinks are resolved first; the physical referent must pass every exclusion check and stay in an approved root.
  const read = readHostDotfile(entry.hostPath, env, approvedRoots);
  if (read.ok === false) {
    skipped.push({ path: entry.hostPath, reason: read.reason });
    return;
  }
  const { content, redacted, refused } = redactDotfileContent(read.text, entry.repoKey, { homeDir: env.homeDir });
  if (refused) {
    skipped.push({ path: entry.hostPath, reason: refused });
    return;
  }
  // Final fail-closed defense: never write any plaintext secret to exported repo
  if (detectPlaintextSecrets(content, entry.repoKey)) {
    skipped.push({ path: entry.hostPath, reason: 'secret-content' });
    return;
  }
  const outPath = path.join(absDest, ...entry.repoKey.split('/'));
  if (!isPhysicallyInsideDir(outPath, absDest, env)) {
    skipped.push({ path: entry.hostPath, reason: 'export-path-escape' });
    return;
  }
  // The host path can be a link INTO this export directory (repo already linked): writing would
  // redact the live configuration in place, with no backup. Identical content needs no write.
  const inPlace = isSamePhysicalFile(entry.hostPath, outPath, env);
  if (inPlace && sha256Hex(content) !== read.sha256) {
    skipped.push({ path: entry.hostPath, reason: 'export-in-place' });
    return;
  }
  const expectedHash = dryRun || inPlace ? undefined : planned(outPath);
  const destExists = expectedHash === undefined ? Boolean(lstatSafe(outPath, env.fsOps)) : expectedHash !== null;
  const action = inPlace ? 'unchanged' : destExists ? 'overwrite' : 'create';
  if (dryRun && action === 'overwrite') overwritePlan?.set(outPath, readFileHash(outPath, env.fsOps));
  if (!dryRun && !inPlace) {
    writeFileAtomic(outPath, content, {
      expectedHash,
      mode: portableCopyMode(read.mode, env),
      tmpPrefix: '.dotfiles-export',
      stageIndex,
      fsOps: env.fsOps,
      platform: env.platform,
    });
  }
  exported.push({
    repoKey: entry.repoKey,
    category: entry.category,
    kind: 'file',
    sourcePath: entry.hostPath,
    destPath: outPath,
    action,
    redacted,
    sha256: sha256Hex(content),
  });
}

/**
 * Export one allowlisted directory entry into `absDest`. Returns an error response when a
 * nested file resolves outside `absDest` at write time, otherwise `null`.
 *
 * @param {any} entry
 * @param {{
 *   env: DotfileEnv,
 *   absDest: string,
 *   approvedRoots: string[],
 *   dryRun: boolean,
 *   maxDirBytes: number,
 *   planned: (p: string) => any,
 *   stageIndex: Map<any, any>,
 *   overwritePlan?: Map<string, string | null>,
 *   exported: any[],
 *   skipped: any[],
 * }} ctx
 * @returns {Record<string, any> | null}
 */
function exportDirEntry(entry, ctx) {
  const { env, absDest, approvedRoots, dryRun, maxDirBytes, planned, stageIndex, overwritePlan, exported, skipped } = ctx;
  const dirReferent = resolveApprovedReferent(entry.hostPath, env, approvedRoots);
  if (dirReferent.ok === false) {
    skipped.push({ path: entry.hostPath, reason: dirReferent.reason });
    return null;
  }
  const walked = walkSafeDirectory(dirReferent.realPath, { fsOps: env.fsOps, platform: env.platform });
  let dirHasSecretExclusion = false;
  let preparedBytes = 0;
  let oversized = false;
  const preparedFiles = [];
  for (const ex of walked.excluded) {
    skipped.push({ path: ex.path, reason: ex.reason });
    if (ex.reason === 'protected-auth' || ex.reason === 'sqlite-or-history') {
      dirHasSecretExclusion = true;
    }
  }
  for (const f of walked.files) {
    const read = readSafeTextFile(f.absPath, { fsOps: env.fsOps, allowSymlink: false });
    if (read.ok === false) {
      skipped.push({ path: f.absPath, reason: read.reason });
      continue;
    }
    const { content, redacted, refused } = redactDotfileContent(read.text, f.relPath, { homeDir: env.homeDir });
    if (refused) {
      skipped.push({ path: f.absPath, reason: refused });
      dirHasSecretExclusion = true;
      continue;
    }
    if (detectPlaintextSecrets(content, f.relPath)) {
      skipped.push({ path: f.absPath, reason: 'secret-content' });
      dirHasSecretExclusion = true;
      continue;
    }
    const destPath = path.join(absDest, ...entry.repoKey.split('/'), ...f.relPath.split('/'));
    // Every nested output (not only the entry root) must physically stay inside the export directory.
    if (!isPhysicallyInsideDir(destPath, absDest, env)) {
      skipped.push({ path: f.absPath, reason: 'export-path-escape' });
      continue;
    }
    const inPlace = isSamePhysicalFile(f.absPath, destPath, env);
    if (inPlace && sha256Hex(content) !== read.sha256) {
      skipped.push({ path: f.absPath, reason: 'export-in-place' });
      continue;
    }
    // Bound the redacted content buffered for one directory; an oversized tree is skipped whole.
    if (!inPlace) preparedBytes += Buffer.byteLength(content, 'utf8');
    if (preparedBytes > maxDirBytes) {
      skipped.push({ path: entry.hostPath, reason: 'exceeds-export-size-cap' });
      oversized = true;
      break;
    }
    preparedFiles.push({
      relPath: f.relPath,
      destPath,
      content: inPlace ? '' : content,
      expectedHash: dryRun || inPlace ? undefined : planned(destPath),
      inPlace,
      redacted,
      mode: portableCopyMode(read.mode, env),
    });
  }
  if (oversized || preparedFiles.length === 0) return null;
  const outDir = path.join(absDest, ...entry.repoKey.split('/'));
  if (!isPhysicallyInsideDir(outDir, absDest, env)) {
    skipped.push({ path: entry.hostPath, reason: 'export-path-escape' });
    return null;
  }
  const destExists = Boolean(lstatSafe(outDir, env.fsOps));
  const action = destExists ? 'overwrite' : 'create';
  if (dryRun) for (const pf of preparedFiles) if (!pf.inPlace && lstatSafe(pf.destPath, env.fsOps)) overwritePlan?.set(pf.destPath, readFileHash(pf.destPath, env.fsOps));
  if (!dryRun) {
    env.fsOps.mkdirSync(outDir, { recursive: true });
    for (const pf of preparedFiles) {
      if (pf.inPlace) continue;
      if (!isPhysicallyInsideDir(pf.destPath, absDest, env)) {
        return { ok: false, code: 'EACCES', error: `Refused export path outside the export directory: ${pf.destPath}` };
      }
      writeFileAtomic(pf.destPath, pf.content, {
        expectedHash: pf.expectedHash,
        mode: pf.mode,
        tmpPrefix: '.dotfiles-export',
        stageIndex,
        fsOps: env.fsOps,
        platform: env.platform,
      });
    }
  }
  exported.push({
    repoKey: entry.repoKey,
    category: entry.category,
    kind: 'dir',
    sourcePath: entry.hostPath,
    destPath: outDir,
    action,
    fileCount: preparedFiles.length,
    redacted: preparedFiles.some((pf) => pf.redacted) || dirHasSecretExclusion,
  });
  return null;
}

/**
 * Export allowlisted, secret-safe/redacted local agent dotfiles to `destDir` (`--source <dir>`).
 * Never exports protected auth/secret/credential/key/env/SQLite/history/binary files.
 *
 * @param {string} destDir
 * @param {{ dryRun?: boolean } & Record<string, any>} [opts]
 * @feature config-writes
 * @boundary Writes allowlisted, secret-redacted agent dotfiles into the chosen export directory.
 */
export function exportDotfiles(destDir, opts = {}) {
  try {
    return runDotfilesExport(destDir, opts);
  } catch (err) {
    if (err?.code !== 'ECONFLICT') throw err;
    return { ok: false, code: err.code, error: `Export stopped. ${err.message} Earlier files may already be exported.` };
  }
}

/**
 * @param {string} destDir
 * @param {Record<string, any>} opts
 */
function runDotfilesExport(destDir, opts) {
  const stageIndex = new Map();
  const env = resolveDotfilesEnv(opts);
  const dryRun = Boolean(opts.dryRun);

  if (typeof destDir !== 'string' || !destDir.trim()) return { ok: false, code: 'EINVAL', error: 'Export destination directory (`--source <dir>`) is required.' };
  if (isRemoteOrWslUncPath(destDir)) return { ok: false, code: 'EACCES', error: 'Refused remote SMB or WSL UNC path as dotfiles export directory.' };

  const absDest = path.resolve(destDir.trim());
  const existingDest = lstatSafe(absDest, env.fsOps);
  if (existingDest && (existingDest.isSymbolicLink() || !existingDest.isDirectory())) {
    return { ok: false, code: 'ENOTDIR', error: `Refused symlink or non-directory export target: ${absDest}` };
  }

  const manifestPath = path.join(absDest, 'hm-dotfiles.json');
  if (!dryRun && !isPhysicallyInsideDir(manifestPath, absDest, env)) {
    return { ok: false, code: 'EACCES', error: `Refused export manifest outside the export directory: ${manifestPath}` };
  }
  // #644: a run with `overwritePlan` (path -> hash, null = absent) replaces only what its dry run planned.
  const planned = (p) => (opts.overwritePlan ? (opts.overwritePlan.get(p) ?? null) : readFileHash(p, env.fsOps));
  if (dryRun) opts.overwritePlan?.set(manifestPath, readFileHash(manifestPath, env.fsOps));
  const manifestHash = dryRun ? undefined : planned(manifestPath);
  const discovered = discoverHostDotfiles(opts);
  const approvedRoots = getApprovedReferentRoots(env, opts);
  const maxDirBytes = Number(opts.maxExportDirBytes) > 0 ? Number(opts.maxExportDirBytes) : MAX_EXPORT_DIR_BYTES;
  const exported = [];
  const skipped = [...discovered.excluded];
  const ctx = {
    env,
    absDest,
    approvedRoots,
    dryRun,
    maxDirBytes,
    planned,
    stageIndex,
    overwritePlan: opts.overwritePlan,
    exported,
    skipped,
  };

  for (const entry of discovered.entries) {
    if (entry.kind === 'file') {
      exportFileEntry(entry, ctx);
    } else if (entry.kind === 'dir') {
      const abortErr = exportDirEntry(entry, ctx);
      if (abortErr) return abortErr;
    }
  }

  if (!dryRun && exported.length > 0 && !isPhysicallyInsideDir(manifestPath, absDest, env)) {
    return { ok: false, code: 'EACCES', error: `Refused export manifest outside the export directory: ${manifestPath}` };
  }
  if (!dryRun && exported.length > 0) {
    const manifest = {
      schemaVersion: DOTFILES_MANIFEST_VERSION,
      exportedAt: new Date().toISOString(),
      platform: env.platform,
      entries: exported.map((e) => ({
        repoKey: e.repoKey,
        category: e.category,
        kind: e.kind,
        redacted: Boolean(e.redacted),
      })),
    };
    writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n', {
      mode: 0o600,
      tmpPrefix: '.dotfiles-manifest',
      stageIndex,
      expectedHash: manifestHash,
      fsOps: env.fsOps,
      platform: env.platform,
    });
  }

  return {
    ok: true,
    dryRun,
    destDir: absDest,
    manifestPath: exported.length > 0 ? manifestPath : null,
    exported,
    skipped,
  };
}
