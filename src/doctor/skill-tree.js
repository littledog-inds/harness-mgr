// Shared skill-directory tree fingerprinting & duplicate classification used by BOTH
// Doctor detection (src/doctor/ecosystem-health.js) and the Tier 2 fixer (src/doctor-fixers.js)
// so detector and fixer can never disagree on CRLF/LF or companion-file equivalence (#919).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeFsPath } from '../platform.js';
import { isPathInsideDir, lstatSafe, realpathSafe } from '../fs-safe.js';
import { isReadOnlyPluginCachePath } from '../skill-roots.js';

export const MAX_SKILL_TREE_FILES = 2000;
export const MAX_SKILL_TREE_BYTES = 25 * 1024 * 1024;
export const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB

const WSL_UNC_RE = /^(?:\\\\|\/\/)(?:wsl\$|wsl\.localhost)(?:[\\/]|$)/i;

// Text/markdown/doc/data/config companion files whose CRLF vs LF line endings are semantically
// equivalent across Windows/macOS/Linux/WSL. Shell scripts, executables, and binaries are
// intentionally excluded so line-ending differences that affect runtime behavior are preserved.
const TEXT_NORMALIZE_EXTS = new Set([
  '.md',
  '.markdown',
  '.mdx',
  '.txt',
  '.rst',
  '.adoc',
  '.org',
  '.json',
  '.jsonc',
  '.jsonl',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.ini',
  '.cfg',
  '.conf',
  '.csv',
  '.tsv',
  '.html',
  '.htm',
  '.css',
  '.svg',
  '.prompt',
  '.tmpl',
  '.hbs',
  '.ejs',
  '.jinja',
  '.j2',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
]);

const TEXT_NORMALIZE_BASENAMES = new Set([
  'license',
  'notice',
  'readme',
  'changelog',
  'contributing',
  'authors',
]);

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

/**
 * @param {string} relPath POSIX-normalized relative path inside the skill directory
 * @param {Buffer} buf
 * @param {'0' | '1'} [execBit]
 * @returns {boolean}
 */
export function shouldNormalizeSkillFileLineEndings(relPath, buf, execBit = '0') {
  if (execBit === '1') return false;
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  // Never normalize POSIX shebang scripts (`#!`) where CRLF breaks interpreter execution.
  if (buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21) return false;
  // Never normalize binary files containing NUL bytes.
  if (buf.includes(0)) return false;
  const base = path.posix.basename(String(relPath || '')).toLowerCase();
  const ext = path.posix.extname(base);
  if (ext) return TEXT_NORMALIZE_EXTS.has(ext);
  return TEXT_NORMALIZE_BASENAMES.has(base);
}

/**
 * Hash a skill file's contents, normalizing CRLF/CR to LF for eligible non-binary UTF-8
 * text/markdown files and falling back to raw bytes for binaries, scripts, or invalid UTF-8.
 *
 * @param {string} relPath
 * @param {Buffer} buf
 * @param {string} rawSha256
 * @param {'0' | '1'} [execBit]
 * @returns {string}
 */
export function hashSkillFileContent(relPath, buf, rawSha256, execBit = '0') {
  if (!shouldNormalizeSkillFileLineEndings(relPath, buf, execBit)) {
    return rawSha256;
  }
  try {
    const text = UTF8_FATAL_DECODER.decode(buf);
    const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
  } catch {
    return rawSha256;
  }
}

/**
 * Single-FD bounded file read refusing symlinks (`O_NOFOLLOW` on POSIX; lstat+fstat identity
 * verification on platforms without `O_NOFOLLOW`).
 *
 * @param {string} targetPath
 * @param {number} [maxBytes]
 * @param {any} [fsOps]
 */
function readSkillFileSingleFd(targetPath, maxBytes = MAX_SKILL_FILE_BYTES, fsOps = fs) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    return { ok: false, error: 'Invalid file path' };
  }
  const trimmed = targetPath.trim();
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//') || WSL_UNC_RE.test(trimmed)) {
    return { ok: false, error: 'Refusing remote/UNC/WSL path' };
  }
  const resolved = path.resolve(trimmed);
  const noFollow = typeof fsOps.constants?.O_NOFOLLOW === 'number' ? fsOps.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsOps.constants?.O_NONBLOCK === 'number' ? fsOps.constants.O_NONBLOCK : 0;
  const flags = (fsOps.constants?.O_RDONLY ?? 0) | noFollow | nonBlock;

  let preLstat = null;
  if (noFollow === 0 && typeof fsOps.lstatSync === 'function') {
    try {
      preLstat = fsOps.lstatSync(resolved);
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
    if (preLstat.isSymbolicLink()) return { ok: false, error: 'Refusing symlink target' };
    if (!preLstat.isFile()) return { ok: false, error: 'Target is not a regular file' };
  }

  let fd;
  try {
    fd = fsOps.openSync(resolved, flags);
    const st = fsOps.fstatSync(fd);
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      return { ok: false, error: 'Refusing symlink target' };
    }
    if (!st.isFile()) return { ok: false, error: 'Target is not a regular file' };
    if (preLstat) {
      const sameIdentity =
        (preLstat.ino === 0 || (st.ino === preLstat.ino && st.dev === preLstat.dev)) &&
        st.size === preLstat.size;
      if (!sameIdentity) return { ok: false, error: 'Target changed concurrently while opening file' };
    }
    if (st.size > maxBytes) {
      return { ok: false, error: `File exceeds ${Math.round(maxBytes / (1024 * 1024))} MB safety limit` };
    }
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(16384);
    while (true) {
      const n = fsOps.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return { ok: false, error: `File exceeds ${Math.round(maxBytes / (1024 * 1024))} MB safety limit` };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return {
      ok: true,
      path: resolved,
      buf,
      mode: st.mode,
      stat: st,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  } catch (err) {
    if (err?.code === 'ELOOP') return { ok: false, error: 'Refusing symlink target' };
    return { ok: false, error: err?.message || String(err) };
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // Best-effort close; read outcome is already decided.
      }
    }
  }
}

/**
 * Compute a deterministic content fingerprint across an entire skill directory tree
 * (every relative path + exec bit + content SHA-256).
 *
 * Returns both:
 * - `treeHash`: normalizes CRLF/CR -> LF on eligible text/markdown files (aligned with `SKILL.md` scanning)
 * - `rawTreeHash`: raw byte hashes for strict same-directory TOCTOU detection
 *
 * @param {string} dirPath
 * @param {{ platform?: string, readFile?: (p: string, maxBytes: number) => any }} [opts]
 */
export function fingerprintSkillTree(dirPath, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const readFile = typeof opts.readFile === 'function' ? opts.readFile : readSkillFileSingleFd;
  const relEntries = [];
  const rawRelEntries = [];
  let totalBytes = 0;
  let totalFiles = 0;
  const stack = [dirPath];

  let totalEntries = 0;
  const maxEntries = MAX_SKILL_TREE_FILES * 2;

  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    let dirHandle;
    try {
      dirHandle = fs.opendirSync(cur);
    } catch (err) {
      return { ok: false, reason: 'read-error', error: `Unable to read skill directory ${cur}: ${err?.message || err}` };
    }
    try {
      let ent;
      while ((ent = dirHandle.readSync()) !== null) {
        totalEntries++;
        if (totalEntries > maxEntries) {
          return { ok: false, reason: 'size-cap', error: 'Skill directory exceeds safety cap for tree comparison' };
        }
        const full = path.join(cur, ent.name);
        const lst = lstatSafe(full);
        if (!lst) return { ok: false, reason: 'read-error', error: `Unable to stat ${full}` };
        if (lst.isSymbolicLink()) {
          return {
            ok: false,
            reason: 'internal-symlink',
            error: `Skill directory contains internal symlink (${full}); skipping automatic deduplication`,
          };
        }
        const rel = path.relative(dirPath, full).replace(/\\/g, '/');
        if (lst.isDirectory()) {
          relEntries.push(`D:${rel}`);
          rawRelEntries.push(`D:${rel}`);
          stack.push(full);
        } else if (lst.isFile()) {
          totalFiles++;
          totalBytes += lst.size;
          if (totalFiles > MAX_SKILL_TREE_FILES || totalBytes > MAX_SKILL_TREE_BYTES) {
            return { ok: false, reason: 'size-cap', error: 'Skill directory exceeds safety cap for tree comparison' };
          }
          const read = readFile(full, MAX_SKILL_FILE_BYTES);
          if (!read.ok) {
            return { ok: false, reason: 'read-error', error: `Cannot compare companion file ${rel}: ${read.error}` };
          }
          /** @type {'0' | '1'} */
          const execBit = platform === 'win32' ? '0' : (read.mode & 0o111) !== 0 ? '1' : '0';
          const contentHash = hashSkillFileContent(rel, read.buf, read.sha256, execBit);
          relEntries.push(`F:${rel}:${execBit}:${contentHash}`);
          rawRelEntries.push(`F:${rel}:${execBit}:${read.sha256}`);
        } else {
          return { ok: false, reason: 'unsupported-type', error: `Unsupported file type in skill directory (${rel})` };
        }
      }
    } catch (err) {
      return { ok: false, reason: 'read-error', error: `Unable to read skill directory ${cur}: ${err?.message || err}` };
    } finally {
      try {
        dirHandle.closeSync();
      } catch {
        // Best-effort close; directory scan result is already decided.
      }
    }
  }

  relEntries.sort();
  rawRelEntries.sort();
  const treeHash = crypto.createHash('sha256').update(relEntries.join('\n')).digest('hex');
  const rawTreeHash = crypto.createHash('sha256').update(rawRelEntries.join('\n')).digest('hex');
  return { ok: true, treeHash, rawTreeHash, bytes: totalBytes, files: totalFiles };
}

/**
 * Trusted global skill root specs used for validating skill deduplication targets.
 *
 * @param {{ platform?: string, homeDir?: string, localAppDataDir?: string, allowedSkillRoots?: string[] }} [opts]
 */
export function getAllowedSkillRootSpecs(opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const home = path.resolve(opts.homeDir || os.homedir());
  const specs = [
    { rootPath: path.join(home, '.agents', 'skills'), anchor: home },
    { rootPath: path.join(home, '.claude', 'skills'), anchor: home },
    { rootPath: path.join(home, '.codex', 'skills'), anchor: home },
    { rootPath: path.join(home, '.cursor', 'skills'), anchor: home },
    { rootPath: path.join(home, '.gemini', 'antigravity', 'skills'), anchor: home },
    { rootPath: path.join(home, '.hermes', 'skills'), anchor: home },
    { rootPath: path.join(home, '.config', 'opencode', 'skills'), anchor: home },
  ];
  if (isWin) {
    const localAppData = path.resolve(
      opts.localAppDataDir || process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    );
    const anchor = isPathInsideDir(localAppData, home, platform) ? home : localAppData;
    specs.push({ rootPath: path.join(localAppData, 'hermes', 'skills'), anchor });
  }
  if (Array.isArray(opts.allowedSkillRoots)) {
    for (const r of opts.allowedSkillRoots) {
      if (typeof r === 'string' && r.trim()) {
        const abs = path.resolve(r.trim());
        specs.push({ rootPath: abs, anchor: path.dirname(abs) });
      }
    }
  }
  return specs;
}

/**
 * @param {string} anchorDir
 * @param {string} targetPath
 * @param {string} [label]
 * @param {string} [platform]
 */
function checkNoSymlinkedAncestors(anchorDir, targetPath, label = 'target', platform = process.platform) {
  if (!anchorDir || !targetPath) return { ok: false, error: `Invalid ${label} path` };
  const absAnchor = path.resolve(anchorDir);
  const absTarget = path.resolve(targetPath);
  if (!isPathInsideDir(absTarget, absAnchor, platform)) {
    return { ok: false, error: `Refusing ${label} outside trusted root (${absAnchor})` };
  }
  const rel = path.relative(absAnchor, absTarget);
  const segs = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = absAnchor;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    const lst = lstatSafe(cur);
    if (!lst) return { ok: false, error: `${label} path not found on disk (${cur})` };
    if (lst.isSymbolicLink()) return { ok: false, error: `Refusing symlinked ${label} or ancestor (${cur})` };
  }
  const realAnchor = realpathSafe(absAnchor);
  const realTarget = realpathSafe(absTarget);
  if (!realAnchor || !realTarget || !isPathInsideDir(realTarget, realAnchor, platform)) {
    return { ok: false, error: `${label} realpath escapes trusted root` };
  }
  return { ok: true, realDir: realTarget, resolvedPath: absTarget };
}

/**
 * Validate that a skill directory sits inside an allowed root without symlinked ancestors
 * and contains a regular (non-symlink) `SKILL.md`.
 *
 * @param {string} skillDir
 * @param {Array<{ rootPath: string, anchor: string }>} rootSpecs
 * @param {string} [platform]
 * @param {(anchorDir: string, targetPath: string, label?: string, platform?: string) => any} [verifyAncestors]
 */
export function validateSkillDirInsideAllowedRoots(
  skillDir,
  rootSpecs,
  platform = process.platform,
  verifyAncestors = checkNoSymlinkedAncestors
) {
  const absDir = path.resolve(skillDir);
  let matched = null;
  for (const spec of rootSpecs) {
    const rootAbs = path.resolve(spec.rootPath);
    if (isPathInsideDir(absDir, rootAbs, platform) && normalizeFsPath(absDir) !== normalizeFsPath(rootAbs)) {
      matched = spec;
      break;
    }
  }
  if (!matched) {
    return { ok: false, error: `Refusing skill directory outside known skill roots (${absDir})` };
  }
  const anc = verifyAncestors(matched.anchor, absDir, 'skill directory', platform);
  if (!anc.ok) return anc;
  const skillMd = path.join(absDir, 'SKILL.md');
  const mdStat = lstatSafe(skillMd);
  if (!mdStat || mdStat.isSymbolicLink() || !mdStat.isFile()) {
    return { ok: false, error: `Missing regular SKILL.md inside ${absDir}` };
  }
  return { ok: true, dir: absDir, realDir: anc.realDir, skillMd };
}

/**
 * Collect normalized realpaths of every physical skill directory referenced by any active symlink.
 *
 * @param {any} sk
 * @returns {Set<string>}
 */
export function collectSymlinkReferencedSkillRealDirs(sk) {
  const protectedRealDirs = new Set();
  const addProtectedDir = (p) => {
    if (typeof p !== 'string' || !p.trim()) return;
    const abs = path.resolve(p.trim());
    const dir = path.basename(abs).toLowerCase() === 'skill.md' ? path.dirname(abs) : abs;
    const real = realpathSafe(dir) || dir;
    protectedRealDirs.add(normalizeFsPath(real));
  };
  for (const rec of Array.isArray(sk?.copyHashes) ? sk.copyHashes : []) {
    if (!rec || typeof rec !== 'object') continue;
    if (rec.referencedBySymlink) addProtectedDir(rec.realPath || rec.path);
    if (rec.isSymlink && !rec.isDanglingSymlink && rec.realPath) addProtectedDir(rec.realPath);
  }
  for (const loc of Array.isArray(sk?.locations) ? sk.locations : []) {
    if (!loc || typeof loc !== 'object') continue;
    if (loc.referencedBySymlink) addProtectedDir(loc.realPath || loc.path);
    if (loc.isSymlink && !loc.isDanglingSymlink && loc.realPath) addProtectedDir(loc.realPath);
  }
  return protectedRealDirs;
}

/**
 * Check if a physical skill directory sits under a `.agents/skills` shared store.
 *
 * @param {string} dirPath
 * @param {string | null} sharedAgentsRoot
 */
function isUnderSharedAgentsRoot(dirPath, sharedAgentsRoot) {
  const norm = normalizeFsPath(dirPath);
  if (sharedAgentsRoot) {
    return norm.startsWith(sharedAgentsRoot + path.sep);
  }
  const parentPosix = path.dirname(path.resolve(dirPath)).replace(/\\/g, '/').toLowerCase();
  return parentPosix.endsWith('/.agents/skills');
}

function collectPhysicalSkillDirs(rawPaths, symlinkReferencedRealDirs) {
  const physicalByReal = new Map();
  let existingPathCount = 0;

  for (const rawFile of rawPaths) {
    if (typeof rawFile !== 'string' || !rawFile.trim()) continue;
    const absFile = path.resolve(rawFile.trim());
    const skillDir = path.basename(absFile).toLowerCase() === 'skill.md' ? path.dirname(absFile) : absFile;
    const lst = lstatSafe(skillDir);
    if (!lst) continue;
    existingPathCount++;
    if (lst.isSymbolicLink()) {
      const targetReal = realpathSafe(skillDir);
      if (targetReal) symlinkReferencedRealDirs.add(normalizeFsPath(targetReal));
      continue;
    }
    if (!lst.isDirectory()) continue;
    const realDir = realpathSafe(skillDir);
    if (!realDir) continue;
    const normReal = normalizeFsPath(realDir);
    if (!physicalByReal.has(normReal)) {
      physicalByReal.set(normReal, { dir: skillDir, realDir, normReal, skillFile: absFile });
    }
  }
  return { physicalList: [...physicalByReal.values()], existingPathCount };
}

function hasUntrustedCompanionDiff(physicalList, fpOpts) {
  const firstFp = fingerprintSkillTree(physicalList[0].dir, fpOpts);
  if (!firstFp.ok) return false;
  for (const other of physicalList.slice(1)) {
    const otherFp = fingerprintSkillTree(other.dir, fpOpts);
    if (otherFp.ok && otherFp.treeHash !== firstFp.treeHash) return true;
  }
  return false;
}

function selectCanonicalSkillDir(trustedPhysical, symlinkReferencedRealDirs, sharedAgentsRoot, canonicalDirOpt) {
  if (typeof canonicalDirOpt === 'string' && canonicalDirOpt.trim()) {
    const normCanon = normalizeFsPath(path.resolve(canonicalDirOpt.trim()));
    const explicit = trustedPhysical.find((p) => normalizeFsPath(p.dir) === normCanon);
    if (explicit) return explicit;
  }
  return (
    trustedPhysical.find((p) => symlinkReferencedRealDirs.has(p.normReal)) ||
    trustedPhysical.find((p) => isUnderSharedAgentsRoot(p.dir, sharedAgentsRoot)) ||
    trustedPhysical[0]
  );
}

/**
 * Evaluate physical duplicate copies of a skill using the single canonical comparison pipeline
 * shared by `checkEcosystemHealth()` (detector) and `planSkillDuplicateFix()` (fixer).
 *
 * Verdicts:
 * - `'identical'`            — canonical + >=1 removable physical copy match full treeHash (fixable Tier 2)
 * - `'companion-diff'`       — SKILL.md matched, but companion files differ across copies (classify as `skill-override`)
 * - `'manual'`               — cannot auto-deduplicate (untrusted root, symlink-referenced, internal symlink, or cap)
 * - `'noop'`                 — on-disk locations already collapse to a single physical directory
 * - `'unverified-synthetic'` — none of the paths exist on disk (e.g. synthetic unit-test fixture)
 *
 * @param {any} sk
 * @param {{
 *   fallbackPath?: string | null,
 *   platform?: string,
 *   homeDir?: string,
 *   localAppDataDir?: string,
 *   allowedSkillRoots?: string[],
 *   canonicalDir?: string,
 *   requireTrustedRoots?: boolean,
 *   readFile?: (p: string, maxBytes: number) => any,
 *   verifyAncestors?: (anchorDir: string, targetPath: string, label?: string, platform?: string) => any,
 * }} [opts]
 */
export function evaluateSkillDuplicateCopies(sk, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const requireTrustedRoots = opts.requireTrustedRoots !== false;
  const rawPaths = Array.isArray(sk?.paths) && sk.paths.length > 0
    ? sk.paths
    : opts.fallbackPath
      ? [opts.fallbackPath]
      : [];
  const empty = {
    canonical: null,
    canonFp: null,
    duplicateDirs: [],
    skippedReasons: [],
    readOnlyPluginDirs: [],
    readOnlyPluginCache: false,
    editableCompanionDiffCount: 0,
    unverifiedPluginCompanion: false,
    totalBytes: 0,
  };

  if (rawPaths.length < 2) {
    return { ...empty, verdict: 'noop', reason: 'Fewer than 2 skill locations found' };
  }

  const symlinkReferencedRealDirs = collectSymlinkReferencedSkillRealDirs(sk);
  const { physicalList, existingPathCount } = collectPhysicalSkillDirs(rawPaths, symlinkReferencedRealDirs);
  if (physicalList.length < 2) {
    return existingPathCount === 0
      ? { ...empty, verdict: 'unverified-synthetic', reason: null }
      : { ...empty, verdict: 'noop', reason: 'Skill locations already share a single physical directory (symlinked)' };
  }

  const hasExplicitHome = typeof opts.homeDir === 'string' && opts.homeDir.trim().length > 0;
  const sharedAgentsRoot = requireTrustedRoots || hasExplicitHome
    ? normalizeFsPath(path.join(path.resolve(opts.homeDir || os.homedir()), '.agents', 'skills'))
    : null;
  const rootSpecs = requireTrustedRoots ? getAllowedSkillRootSpecs(opts) : null;
  const verifyAncestors = opts.verifyAncestors || checkNoSymlinkedAncestors;
  const fpOpts = { platform, ...(opts.readFile ? { readFile: opts.readFile } : {}) };

  const trustedPhysical = rootSpecs
    ? physicalList.filter((p) => validateSkillDirInsideAllowedRoots(p.dir, rootSpecs, platform, verifyAncestors).ok)
    : physicalList;

  if (rootSpecs && trustedPhysical.length === 0) {
    const readOnlyPluginDirs = physicalList.filter((p) => isReadOnlyPluginCachePath(p.dir)).map((p) => p.dir);
    const allPluginCache = readOnlyPluginDirs.length === physicalList.length;
    const verdict = hasUntrustedCompanionDiff(physicalList, fpOpts) ? 'companion-diff' : 'manual';
    return {
      ...empty,
      verdict,
      readOnlyPluginDirs,
      readOnlyPluginCache: allPluginCache,
      reason: allPluginCache
        ? 'Copies live in the read-only Claude plugin cache and are managed by plugin updates'
        : 'No skill copy resides in a trusted global skill root; skipping automatic deduplication',
    };
  }

  const canonical = selectCanonicalSkillDir(trustedPhysical, symlinkReferencedRealDirs, sharedAgentsRoot, opts.canonicalDir);
  if (rootSpecs) {
    const canonRootCheck = validateSkillDirInsideAllowedRoots(canonical.dir, rootSpecs, platform, verifyAncestors);
    if (!canonRootCheck.ok) {
      return { ...empty, verdict: 'failed', reason: canonRootCheck.error, canonical };
    }
  }

  const canonFp = fingerprintSkillTree(canonical.dir, fpOpts);
  if (!canonFp.ok) {
    return { ...empty, verdict: 'manual', reason: canonFp.error, canonical };
  }

  const duplicateDirs = [];
  const skippedReasons = [];
  const readOnlyPluginDirs = [];
  let totalBytes = 0;
  let companionDiffCount = 0;
  let editableCompanionDiffCount = 0;
  let unverifiedPluginCompanion = false;

  for (const cand of physicalList) {
    if (cand.normReal === canonical.normReal) continue;
    // NEVER remove or replace a physical copy that another symlink points to!
    if (symlinkReferencedRealDirs.has(cand.normReal)) {
      skippedReasons.push(`Preserved ${cand.dir} (referenced by existing symlink)`);
      continue;
    }
    let targetDir = cand.dir;
    if (rootSpecs) {
      const check = validateSkillDirInsideAllowedRoots(cand.dir, rootSpecs, platform, verifyAncestors);
      if (!check.ok) {
        const isPluginDir = isReadOnlyPluginCachePath(cand.dir);
        if (isPluginDir) {
          readOnlyPluginDirs.push(cand.dir);
          skippedReasons.push(
            `Skipped read-only Claude plugin cache copy (${cand.dir}); managed by Claude plugin updates`
          );
        } else {
          skippedReasons.push(check.error);
        }
        const untrustedFp = fingerprintSkillTree(cand.dir, fpOpts);
        if (!untrustedFp.ok) {
          if (isPluginDir) unverifiedPluginCompanion = true;
        } else if (untrustedFp.treeHash !== canonFp.treeHash) {
          companionDiffCount++;
        }
        continue;
      }
      targetDir = check.dir;
    }
    const dupFp = fingerprintSkillTree(targetDir, fpOpts);
    if (!dupFp.ok) {
      skippedReasons.push(`${targetDir}: ${dupFp.error}`);
      continue;
    }
    if (dupFp.treeHash !== canonFp.treeHash) {
      companionDiffCount++;
      editableCompanionDiffCount++;
      skippedReasons.push(`Companion files differ between ${canonical.dir} and ${targetDir}; review manually`);
      continue;
    }
    totalBytes += dupFp.bytes;
    duplicateDirs.push(targetDir);
  }

  const readOnlyPluginCache =
    duplicateDirs.length === 0 &&
    readOnlyPluginDirs.length > 0 &&
    readOnlyPluginDirs.length === skippedReasons.length;
  if (duplicateDirs.length > 0) {
    return {
      verdict: 'identical',
      reason: null,
      canonical,
      canonFp,
      duplicateDirs,
      skippedReasons,
      readOnlyPluginDirs,
      readOnlyPluginCache: false,
      editableCompanionDiffCount,
      unverifiedPluginCompanion,
      totalBytes,
    };
  }
  return {
    verdict: companionDiffCount > 0 ? 'companion-diff' : 'manual',
    reason: skippedReasons[0] || 'No identical removable physical duplicate skill directories found',
    canonical,
    canonFp,
    duplicateDirs,
    skippedReasons,
    readOnlyPluginDirs,
    readOnlyPluginCache,
    editableCompanionDiffCount,
    unverifiedPluginCompanion,
    totalBytes,
  };
}
