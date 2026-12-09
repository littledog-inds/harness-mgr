// Doctor submodule: instruction-imports.js

import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { isPathInsideDir, lstatSafe } from '../fs-safe.js';
import { resolveLocalPathSafe } from '../ecosystem/shared.js';
import { isRemoteOrWslUncPathLocal } from './helpers.js';
import { MAX_IMPORT_VISITS_PER_ROOT, CLAUDE_IMPORT_MAX_HOPS, MAX_IMPORT_PROBES } from './constants.js';

const TRAILING_IMPORT_PUNCT = new Set(['.', ',', ':', ';', '!', '?']);

function stripTrailingImportPunct(rawToken) {
  let end = rawToken.length;
  while (end > 0 && TRAILING_IMPORT_PUNCT.has(rawToken[end - 1])) {
    end--;
  }
  return rawToken.slice(0, end);
}

/**
 * Strip CommonMark inline code spans of any backtick-run length (`...`, ``...``, ```...```)
 * in linear time so documentation examples inside code spans are never parsed as @imports.
 */
function stripInlineCodeSpans(line) {
  if (typeof line !== 'string' || !line.includes('`')) return line;
  let out = '';
  let i = 0;
  const len = line.length;
  while (i < len) {
    if (line[i] !== '`') {
      out += line[i++];
      continue;
    }
    const openStart = i;
    while (i < len && line[i] === '`') i++;
    const tickLen = i - openStart;
    let closeStart = -1;
    let j = i;
    while (j < len) {
      if (line[j] !== '`') {
        j++;
        continue;
      }
      const runStart = j;
      while (j < len && line[j] === '`') j++;
      if (j - runStart === tickLen) {
        closeStart = runStart;
        break;
      }
    }
    if (closeStart !== -1) {
      const closeEnd = closeStart + tickLen;
      out += ' '.repeat(closeEnd - openStart);
      i = closeEnd;
    } else {
      out += line.slice(openStart, i);
    }
  }
  return out;
}

function isLikelyFileImportSpec(spec) {
  if (!spec || spec === '.' || spec === '..') return false;
  if (
    spec.startsWith('./') ||
    spec.startsWith('../') ||
    spec.startsWith('~/') ||
    spec.startsWith('/') ||
    spec.startsWith('\\\\') ||
    /^[A-Za-z]:[\\/]/.test(spec)
  ) {
    return true;
  }
  // Bare relative file with extension (e.g. @AGENTS.md, @docs/guide.md)
  if (/\.[A-Za-z0-9]{1,10}$/.test(spec)) return true;
  // Multi-segment relative path with >= 2 slashes (e.g. @path/to/file), excluding 1-slash @scope/pkg npm scopes
  if (spec.split('/').length >= 3) return true;
  return false;
}

export function extractAtImportsFromMarkdown(text) {
  if (typeof text !== 'string' || !text) return [];
  const lines = text.split(/\r?\n/);
  const imports = [];
  let fenceChar = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (fenceChar) {
      const closeRe = fenceChar === '`' ? /^[ \t]{0,3}(`{3,})[ \t]*$/ : /^[ \t]{0,3}(~{3,})[ \t]*$/;
      const cm = rawLine.match(closeRe);
      if (cm && cm[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const openM = rawLine.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (openM) {
      fenceChar = openM[1][0];
      fenceLen = openM[1].length;
      continue;
    }

    const cleaned = stripInlineCodeSpans(rawLine);
    const re = /(?:^|[\s([{"'])@([^\s)\]},;'"`<>]+)/g;
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      const spec = stripTrailingImportPunct(m[1]);
      if (!isLikelyFileImportSpec(spec)) continue;
      imports.push({ raw: `@${spec}`, spec, line: i + 1 });
    }
  }
  return imports;
}

/**
 * Join a base directory and relative spec WITHOUT collapsing `..` lexically,
 * so component-wise symlink resolution evaluates `symlink/..` in true OS order.
 */
function joinPreservingDotDot(baseDir, rawRel) {
  const cleanBase = baseDir.replace(/[\\/]+$/, '');
  const segs = rawRel.split(/[\\/]+/).filter(Boolean);
  if (segs.length === 0) return baseDir;
  return `${cleanBase}${path.sep}${segs.join(path.sep)}`;
}

export function resolveImportCandidatePath(spec, sourcePath, homeDir) {
  if (isRemoteOrWslUncPathLocal(spec)) {
    return {
      ok: false,
      reason: 'remote-unc',
      targetPath: null,
      rawTargetPath: null,
      baseDir: null,
      relSpec: null,
      homeScoped: false,
      isAbsolute: false,
    };
  }
  if (spec.startsWith('~/')) {
    if (!homeDir) {
      return {
        ok: false,
        reason: 'no-home',
        targetPath: null,
        rawTargetPath: null,
        baseDir: null,
        relSpec: null,
        homeScoped: true,
        isAbsolute: false,
      };
    }
    const baseDir = path.resolve(homeDir);
    const rel = spec.slice(2);
    const rawTargetPath = joinPreservingDotDot(baseDir, rel);
    const targetPath = path.resolve(baseDir, rel);
    if (isRemoteOrWslUncPathLocal(rawTargetPath) || isRemoteOrWslUncPathLocal(targetPath)) {
      return {
        ok: false,
        reason: 'remote-unc',
        targetPath: null,
        rawTargetPath: null,
        baseDir: null,
        relSpec: null,
        homeScoped: true,
        isAbsolute: false,
      };
    }
    return { ok: true, targetPath, rawTargetPath, baseDir, relSpec: rel, homeScoped: true, isAbsolute: false };
  }
  if (path.isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec)) {
    const targetPath = path.resolve(spec);
    if (isRemoteOrWslUncPathLocal(spec) || isRemoteOrWslUncPathLocal(targetPath)) {
      return {
        ok: false,
        reason: 'remote-unc',
        targetPath: null,
        rawTargetPath: null,
        baseDir: null,
        relSpec: null,
        homeScoped: false,
        isAbsolute: true,
      };
    }
    return { ok: true, targetPath, rawTargetPath: spec, baseDir: null, relSpec: null, homeScoped: false, isAbsolute: true };
  }
  const sourceDir = path.dirname(path.resolve(sourcePath));
  const rawTargetPath = joinPreservingDotDot(sourceDir, spec);
  const targetPath = path.resolve(sourceDir, spec);
  if (isRemoteOrWslUncPathLocal(rawTargetPath) || isRemoteOrWslUncPathLocal(targetPath)) {
    return {
      ok: false,
      reason: 'remote-unc',
      targetPath: null,
      rawTargetPath: null,
      baseDir: null,
      relSpec: null,
      homeScoped: false,
      isAbsolute: false,
    };
  }
  return { ok: true, targetPath, rawTargetPath, baseDir: sourceDir, relSpec: spec, homeScoped: false, isAbsolute: false };
}

export function isWithinAnyRoot(targetPath, roots) {
  if (!targetPath || !Array.isArray(roots) || roots.length === 0) return false;
  if (isRemoteOrWslUncPathLocal(targetPath)) return false;
  const normTarget = normalizeFsPath(path.resolve(targetPath));
  if (!normTarget) return false;
  for (const r of roots) {
    if (!r) continue;
    const normRoot = normalizeFsPath(path.resolve(r));
    if (normTarget === normRoot || isPathInsideDir(targetPath, r)) return true;
  }
  return false;
}

export function probeSafeLocalLeaf(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || isRemoteOrWslUncPathLocal(filePath)) return null;
  const parentRes = resolveLocalPathSafe(path.dirname(filePath), { rejectProtectedAuth: false });
  if (!parentRes.ok || !parentRes.isDirectory || !parentRes.path) return null;
  const leafPath = path.join(parentRes.path, path.basename(filePath));
  const lst = lstatSafe(leafPath);
  if (!lst) return null;
  return { parentPath: parentRes.path, leafPath, lst };
}

function mapResolveFailureToImportStatus(reason, lexicalInside) {
  if (reason === 'remote-unc') return { status: 'remote-unc', realPath: null };
  if (reason === 'protected-auth') return { status: 'symlink-escape', realPath: null };
  if (reason === 'broken-symlink' || reason === 'loop') return { status: 'dangling', realPath: null };
  if (reason === 'not-found') return { status: lexicalInside ? 'missing' : 'escape', realPath: null };
  return { status: 'inaccessible', realPath: null };
}

export function resolveContainedImportTarget(
  rawTargetPath,
  effectiveRoots,
  lexicalTargetPath = null,
  isAbsolute = false,
  baseDir = null,
  relSpec = null
) {
  if (!rawTargetPath || isRemoteOrWslUncPathLocal(rawTargetPath)) {
    return { status: 'remote-unc', realPath: null };
  }
  const lexical = lexicalTargetPath || path.resolve(rawTargetPath);
  const lexicalInside = isWithinAnyRoot(lexical, effectiveRoots);
  // Reject absolute paths outside allowed roots immediately with zero FS probes
  if (isAbsolute && !lexicalInside) {
    return { status: 'escape', realPath: null };
  }

  let leafRes;
  if (!isAbsolute && baseDir && typeof relSpec === 'string') {
    // Walk relative segments one-by-one so `symlink/..` expands symlinks BEFORE applying `..` on all platforms
    const baseRes = resolveLocalPathSafe(baseDir, { rejectProtectedAuth: false });
    if (!baseRes.ok || !baseRes.isDirectory || !baseRes.path) {
      return mapResolveFailureToImportStatus(baseRes.reason, lexicalInside);
    }
    const segs = relSpec.split(/[\\/]+/).filter((s) => s && s !== '.');
    let cur = baseRes.path;
    let lastRes = baseRes;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const isLast = i === segs.length - 1;
      if (seg === '..') {
        cur = path.dirname(cur);
        lastRes = resolveLocalPathSafe(cur, { rejectProtectedAuth: false });
        if (!lastRes.ok || !lastRes.path) {
          return mapResolveFailureToImportStatus(lastRes.reason, lexicalInside);
        }
        cur = lastRes.path;
        continue;
      }
      lastRes = resolveLocalPathSafe(path.join(cur, seg), { rejectProtectedAuth: isLast });
      if (!lastRes.ok || !lastRes.path) {
        return mapResolveFailureToImportStatus(lastRes.reason, lexicalInside);
      }
      if (!isLast && !lastRes.isDirectory) {
        return { status: lexicalInside ? 'missing' : 'escape', realPath: null };
      }
      cur = lastRes.path;
    }
    leafRes = lastRes;
  } else {
    leafRes = resolveLocalPathSafe(rawTargetPath, { rejectProtectedAuth: true });
    if (!leafRes.ok) {
      return mapResolveFailureToImportStatus(leafRes.reason, lexicalInside);
    }
  }

  if (!isWithinAnyRoot(leafRes.path, effectiveRoots)) {
    return { status: lexicalInside ? 'symlink-escape' : 'escape', realPath: null };
  }
  if (!leafRes.isFile) {
    return { status: 'nonfile', realPath: leafRes.path };
  }
  return { status: 'ok', realPath: leafRes.path };
}

export function filesShareCanonicalTarget(fileA, fileB) {
  if (isRemoteOrWslUncPathLocal(fileA) || isRemoteOrWslUncPathLocal(fileB)) return false;
  const resA = resolveLocalPathSafe(fileA, { rejectProtectedAuth: false });
  if (!resA.ok || !resA.path) return false;
  const resB = resolveLocalPathSafe(fileB, { rejectProtectedAuth: false });
  if (!resB.ok || !resB.path) return false;
  return normalizeFsPath(resA.path) === normalizeFsPath(resB.path);
}

export function formatRelativeImportHint(fromFilePath, targetFilePath) {
  const rel = path.relative(path.dirname(fromFilePath), targetFilePath).split(path.sep).join('/');
  if (!rel || rel === 'AGENTS.md') {
    return '`@AGENTS.md` (or `@./AGENTS.md`)';
  }
  return `\`@${rel}\``;
}

export function claudeInstructionChainReachesTarget(
  startFiles,
  targetPath,
  { homeDir, allowedRoots, homeOnlyRoots, readFile }
) {
  if (!Array.isArray(startFiles) || startFiles.length === 0 || !targetPath) {
    return { reached: false, uncertain: false };
  }
  const targetRes = resolveLocalPathSafe(targetPath, { rejectProtectedAuth: false });
  if (!targetRes.ok || !targetRes.path) {
    return { reached: false, uncertain: false };
  }
  const normTarget = normalizeFsPath(path.resolve(targetPath));
  const normRealTarget = normalizeFsPath(targetRes.path);
  const matchesTarget = (p) => {
    const normP = normalizeFsPath(path.resolve(p));
    return normP === normTarget || normP === normRealTarget;
  };

  let visits = 0;
  let probes = 0;
  let sawTruncated = false;
  const probeCache = new Map();
  const queue = [];
  const seen = new Set();

  for (const rawStart of startFiles) {
    const sf = typeof rawStart === 'string' ? rawStart : rawStart?.filePath;
    const itemRoots =
      typeof rawStart === 'object' && Array.isArray(rawStart?.allowedRoots) && rawStart.allowedRoots.length > 0
        ? rawStart.allowedRoots
        : allowedRoots;
    if (!sf || isRemoteOrWslUncPathLocal(sf)) continue;
    const sfRes = resolveLocalPathSafe(sf, { rejectProtectedAuth: true });
    if (!sfRes.ok || !sfRes.isFile || !sfRes.path) continue;
    if (matchesTarget(sfRes.path)) return { reached: true, uncertain: false };
    // Enforce containment on resolved root target before queueing/reading (blocks symlink escape roots)
    if (!isWithinAnyRoot(sfRes.path, itemRoots)) continue;
    const key = normalizeFsPath(sfRes.path);
    if (!seen.has(key)) {
      seen.add(key);
      queue.push({ filePath: sfRes.path, depth: 0, itemRoots });
    }
  }

  while (queue.length > 0) {
    if (visits >= MAX_IMPORT_VISITS_PER_ROOT) {
      return { reached: false, uncertain: true };
    }
    const { filePath, depth, itemRoots } = queue.shift();
    if (depth >= CLAUDE_IMPORT_MAX_HOPS) continue;
    visits++;
    const rr = readFile(filePath, itemRoots);
    if (!rr) continue;
    if (rr.status === 'exceeds-hard-limit') {
      sawTruncated = true;
      continue;
    }
    if (rr.status !== 'ok' || rr.hasNul) continue;
    if (rr.truncatedRead) sawTruncated = true;
    const sourceDirNorm = normalizeFsPath(path.dirname(filePath));
    for (const imp of extractAtImportsFromMarkdown(rr.text)) {
      const resolved = resolveImportCandidatePath(imp.spec, filePath, homeDir);
      if (!resolved.ok || !resolved.rawTargetPath || isRemoteOrWslUncPathLocal(resolved.rawTargetPath)) continue;
      const effectiveRoots = resolved.homeScoped ? homeOnlyRoots : itemRoots;
      const cacheKey = `${sourceDirNorm}\0${imp.spec}`;
      let contained;
      if (probeCache.has(cacheKey)) {
        contained = probeCache.get(cacheKey);
      } else {
        if (probes >= MAX_IMPORT_PROBES) {
          return { reached: false, uncertain: true };
        }
        probes++;
        contained = resolveContainedImportTarget(
          resolved.rawTargetPath,
          effectiveRoots,
          resolved.targetPath,
          resolved.isAbsolute,
          resolved.baseDir,
          resolved.relSpec
        );
        probeCache.set(cacheKey, contained);
      }
      if (contained.status !== 'ok' || !contained.realPath) continue;
      if (matchesTarget(contained.realPath)) return { reached: true, uncertain: false };
      const nextKey = normalizeFsPath(contained.realPath);
      if (!seen.has(nextKey) && depth + 1 < CLAUDE_IMPORT_MAX_HOPS) {
        seen.add(nextKey);
        queue.push({ filePath: contained.realPath, depth: depth + 1, itemRoots });
      }
    }
  }
  return { reached: false, uncertain: sawTruncated };
}
