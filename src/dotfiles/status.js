import path from 'node:path';
import {
  isPathInsideDir,
  lstatSafe,
  realpathSafe,
} from '../fs-safe.js';
import {
  exactPathKey,
  resolvePhysicalPath,
} from './paths.js';
import {
  loadDotfilesState,
  resolveDotfilesEnv,
} from './state.js';
import { inspectTargetLinkState } from './fs-inspect.js';
import {
  discoverHostDotfiles,
  discoverSourceDotfiles,
} from './discovery.js';
import { compareWslDotfiles } from './wsl.js';

/**
 * Inspect portable dotfiles link/drift status against `sourceDir`, plus optional Windows <-> WSL parity.
 *
 * @param {{
 *   sourceDir?: string | null,
 *   wsl?: boolean,
 *   scan?: boolean,
 *   wslAdapter?: any,
 *   signal?: AbortSignal | null,
 * } & Record<string, any>} [opts]
 */
export async function getDotfilesStatus(opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const state = loadDotfilesState(opts);
  if (state.error) {
    // An unusable state file must not read as "nothing is managed".
    return {
      ok: false,
      code: 'ESTATE',
      error: state.error,
      sourceDir: null,
      items: [],
      excluded: [],
      summary: { total: 0, linked: 0, drifted: 0, missingTarget: 0, conflict: 0, brokenLink: 0, excluded: 0 },
      wsl: null,
    };
  }
  const effectiveSource =
    typeof opts.sourceDir === 'string' && opts.sourceDir.trim()
      ? path.resolve(opts.sourceDir.trim())
      : state.sourceDir
        ? path.resolve(state.sourceDir)
        : null;

  let sourceInfo = null;
  /** @type {Array<Record<string, any>>} */
  const items = [];
  /** @type {Array<Record<string, any>>} */
  const excluded = [];

  if (effectiveSource) {
    sourceInfo = discoverSourceDotfiles(effectiveSource, opts);
    if (!sourceInfo.ok) {
      return {
        ok: false,
        code: sourceInfo.code || 'ENOENT',
        error: sourceInfo.error || 'Unable to inspect dotfiles source directory.',
        sourceDir: effectiveSource,
        items: [],
        excluded: [],
        summary: { total: 0, linked: 0, drifted: 0, missingTarget: 0, conflict: 0, brokenLink: 0, excluded: 0 },
        wsl: null,
      };
    }

    for (const ex of sourceInfo.excluded) {
      excluded.push(ex);
    }

    for (const entry of sourceInfo.entries) {
      const tracked = state.entries[entry.repoKey] || null;
      const inspected = inspectTargetLinkState(entry, tracked, env);
      items.push({
        repoKey: entry.repoKey,
        sourceRel: entry.sourceRel,
        sourcePath: entry.sourcePath,
        targetPath: entry.targetPath,
        category: entry.category,
        kind: entry.kind,
        status: inspected.status,
        method: inspected.method,
        driftKind: inspected.driftKind,
        sourceHash: entry.sha256,
        targetHash: inspected.targetHash,
      });
    }

    // Union with tracked state: an entry whose source was deleted, renamed or is no longer linkable
    // is not discovered above, but its host link still exists and must be reported.
    const discoveredKeys = new Set(sourceInfo.entries.map((e) => e.repoKey));
    const realEffectiveSource = realpathSafe(effectiveSource, env.fsOps) || effectiveSource;
    // A harness that writes a token through a linked path lands it in the source tree: name that state.
    const secretSourceKeys = new Set(
      sourceInfo.excluded
        .filter((ex) => ex.reason === 'secret-content')
        .flatMap((ex) => [exactPathKey(ex.path, env), exactPathKey(path.join(effectiveSource, ...String(ex.relPath).split('/')), env)])
    );
    for (const [repoKey, rec] of Object.entries(state.entries || {})) {
      if (discoveredKeys.has(repoKey)) continue;
      if (!rec || typeof rec !== 'object' || typeof rec.targetPath !== 'string') continue;
      const recSource = typeof rec.sourcePath === 'string' && rec.sourcePath ? rec.sourcePath : null;
      if (recSource) {
        const physRecSource = resolvePhysicalPath(recSource, env.fsOps) || path.resolve(recSource);
        if (
          !isPathInsideDir(physRecSource, realEffectiveSource, env.platform) &&
          !isPathInsideDir(path.resolve(recSource), effectiveSource, env.platform)
        ) {
          continue;
        }
      }
      const targetLst = lstatSafe(rec.targetPath, env.fsOps);
      const sourceExists = Boolean(recSource && lstatSafe(recSource, env.fsOps));
      items.push({
        repoKey,
        sourceRel: repoKey,
        sourcePath: recSource,
        targetPath: rec.targetPath,
        category: rec.category || null,
        kind: rec.kind || null,
        status: !targetLst
          ? 'missing-target'
          : sourceExists && recSource && secretSourceKeys.has(exactPathKey(recSource, env))
            ? 'secret-content'
            : sourceExists
              ? 'conflict'
              : 'broken-link',
        method: rec.method || null,
        driftKind: null,
        sourceHash: rec.sourceHash || null,
        targetHash: null,
        sourceMissing: !sourceExists,
      });
    }
    items.sort((a, b) => String(a.repoKey).localeCompare(String(b.repoKey)));
  } else {
    // No sourceDir configured yet: report currently tracked state entries and host discoverable dotfiles
    const hostDisc = discoverHostDotfiles(opts);
    for (const ex of hostDisc.excluded) {
      excluded.push({ path: ex.path, relPath: path.basename(ex.path), reason: ex.reason });
    }
    for (const entry of hostDisc.entries) {
      const tracked = state.entries[entry.repoKey] || null;
      items.push({
        repoKey: entry.repoKey,
        sourceRel: entry.repoKey,
        sourcePath: tracked?.sourcePath || null,
        targetPath: entry.hostPath,
        category: entry.category,
        kind: entry.kind,
        status: tracked ? 'linked' : 'unlinked',
        method: tracked?.method || null,
        driftKind: null,
        sourceHash: tracked?.sourceHash || null,
        targetHash: entry.sha256,
      });
    }
  }

  // Files in the source tree that hold plaintext secrets: never commit them (`hm dotfiles protect`).
  const secretContent = effectiveSource
    ? excluded.filter((ex) => ex.reason === 'secret-content').map((ex) => ({ relPath: ex.relPath, path: ex.path }))
    : [];
  const summary = {
    total: items.length,
    linked: items.filter((i) => i.status === 'linked').length,
    drifted: items.filter((i) => i.status === 'drifted').length,
    missingTarget: items.filter((i) => i.status === 'missing-target').length,
    conflict: items.filter((i) => i.status === 'conflict').length,
    brokenLink: items.filter((i) => i.status === 'broken-link').length,
    unlinked: items.filter((i) => i.status === 'unlinked').length,
    excluded: excluded.length,
    secretContent: secretContent.length,
  };

  let wslParity = null;
  if (opts.wsl) {
    wslParity = await compareWslDotfiles({
      ...opts,
      scan: Boolean(opts.scan),
      signal: opts.signal || null,
    });
  }

  return {
    ok: true,
    sourceDir: effectiveSource,
    platform: env.platform,
    items,
    excluded,
    secretContent,
    summary,
    wsl: wslParity,
  };
}
