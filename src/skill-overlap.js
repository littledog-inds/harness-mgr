// Offline suggestions use only installed records and the registry shipped with hm.
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { isSafeSkillName, normalizeSkillSource } from './skill-uninstall.js';
import { IS_WIN, normalizeFsPath } from './platform.js';
import { formatSymlinkTargetDisplay } from './ecosystem/shared.js';
import { readRegularFileNoFollowSafe } from './fs-safe.js';

import { countTextLines, inspectSkillFrontmatter, readInstructionFileNoFollowSafe } from './doctor/instruction-files.js';
import { SKILL_MD_BODY_MAX_LINES } from './doctor/constants.js';
import { LEAN_SKILLS_CATALOG } from './lean-skills-catalog.js';

let registrySkills;
export const leanCatalog = () => LEAN_SKILLS_CATALOG;
const ignored = new Set(
  (
    'a an and the to for of with using use used when this that skill skills code safe best practices help your ' +
    'in or on at by as is it be do if no so up am are was were been being has have had does did can could may ' +
    'might must shall should will would from into onto over under about above after before between through during ' +
    'without within against across along around below also only just more most some any all each every both few many ' +
    'other such than then them they their there these those what which while where who whom whose why how not but ' +
    'nor yet its our you via per out off own same too very us we me my he she him her his'
  ).split(' ')
);

function stem(w) {
  if (w.length >= 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length >= 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length >= 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

function words(text) {
  return new Set(
    String(text || '').slice(0, 2048).replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase().split(/[^a-z0-9]+/)
      .filter((w) => w.length > 1 && !ignored.has(w))
      .map(stem)
      .filter((w) => w.length > 1 && !ignored.has(w))
  );
}

function shared(a, b) {
  return [...a].filter((word) => b.has(word)).length;
}

export function footprintLabel(fp) {
  return `${fp.lines}${fp.capped ? '+' : ''} lines · ${fp.bytes} bytes · ~${fp.tokens} tokens · ${fp.provenance}`;
}

// A keep applies to one physical SKILL.md installation (bound to its path, inode, and content).
export function keptFile(home, realFile) {
  const key = createHash('sha256').update(normalizeFsPath(realFile)).digest('hex');
  return path.join(home, '.agents', '.hm-kept-skills', key);
}

function contentDigestNoFollow(realFile) {
  let fd = null;
  try {
    fd = fs.openSync(realFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    const limit = 16 * 1024 * 1024;
    if (!st.isFile() || st.size > limit) return null;
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(65536);
    let total = 0;
    while (total <= limit) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, limit - total + 1), null);
      if (n <= 0) break;
      total += n;
      if (total > limit) return null;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
    return total === st.size ? `${st.size}:${hash.digest('hex')}` : null;
  } catch {
    // Missing, non-regular, or unreadable file returns null so keep verification fails closed.
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors on a read-only descriptor.
      }
    }
  }
}

export function keepRecordContent(realFile, sk) {
  // Bind to content hash (streaming when scanSkills truncated) so same-size edits invalidate
  // suppression while restoring a backed-up skill + keep record preserves `keptLarge: true`.
  const digest = sk?.contentHash || contentDigestNoFollow(realFile);
  if (!digest) return null;
  const id = createHash('sha256')
    .update(normalizeFsPath(realFile))
    .update('\0')
    .update(String(digest))
    .update('\0')
    .update(`${sk?.footprint?.bytes ?? ''}:${sk?.footprint?.lines ?? ''}`)
    .digest('hex');
  return `keep:${id}\n`;
}

export function skillCopySelector(id, realPath) {
  return id + '@' + createHash('sha256').update(normalizeFsPath(realPath)).digest('hex').slice(0, 16);
}

// An override can be large even when the primary copy is lean. Its selector
// identifies that physical file without exposing a home or workspace path.
export function additionalLargeCopies(copies, metadata) {
  const seen = new Set([normalizeFsPath(copies[0]?.realPath)]);
  const largeCopies = [];
  for (const copy of copies.slice(1)) {
    const key = normalizeFsPath(copy.realPath);
    if (!copy.footprint?.bloated || seen.has(key)) continue;
    seen.add(key);
    const dir = path.dirname(copy.path);
    const id = path.basename(dir);
    const meta = metadata.get(copy)?.meta || {};
    const selector = skillCopySelector(id, key);
    const matching = copies.filter((c) => normalizeFsPath(c.realPath) === key);
    largeCopies.push({ id, selector, dir, name: meta.name || id, description: meta.description || '',
      scope: copy.scope, path: copy.path, lockSource: copy.lockSource, skillCategory: meta.skillCategory,
      contentHash: copy.hash, copyHashes: [copy, ...matching.filter((c) => c !== copy)], footprint: copy.footprint });
  }
  return largeCopies.length ? { largeCopies } : {};
}

export const largeInstallations = (skill) => [
  ...(skill?.footprint?.bloated ? [skill] : []), ...(skill?.largeCopies || []),
];

export function annotateSkillOverlap(skills, home) {
  const large = skills.flatMap(largeInstallations);
  if (!large.length) return skills;
  const registry = registrySkills ??= JSON.parse(fs.readFileSync(new URL('../catalog/registry.json', import.meta.url), 'utf8')).skills;
  const pins = leanCatalog();
  const installedNames = new Set(skills.map((sk) => sk.id.toLowerCase()));
  for (const sk of large) {
    const name = words(sk.name);
    const desc = words(sk.description);
    const leaner = (lines, bytes) => lines < sk.footprint.lines && bytes < sk.footprint.bytes;
    const options = [];
    for (const other of skills) {
      const fp = other.footprint;
      const otherName = other.dir ? path.basename(other.dir) : other.id;
      if (other === sk || !isSafeSkillName(otherName) || !fp || fp.capped || fp.bloated || !leaner(fp.lines, fp.bytes)) continue;
      const hits = shared(desc, words(other.description));
      if (!shared(name, words(other.name)) && (hits < 2 || hits < desc.size / 3)) continue;
      options.push({ kind: 'installed', id: other.selector || other.id, name: otherName, lines: fp.lines, bytes: fp.bytes });
    }
    const repo = normalizeSkillSource(sk.lockSource || sk.source);
    const pack = registry.find((r) => repo && r.skillRepo.toLowerCase() === repo) ||
      registry.find((r) => r.skillIds.includes(sk.id));
    for (const r of registry) {
      const p = pins[r.id];
      if (!p || r.skillCategory !== (pack?.skillCategory || sk.skillCategory) || installedNames.has(p.name) || !leaner(p.lines, p.bytes)) continue;
      options.push({ kind: 'catalog', id: r.id, name: p.name, lines: p.lines, bytes: p.bytes });
    }
    sk.alternatives = options.sort((a, b) => a.bytes - b.bytes || a.id.localeCompare(b.id));
    const realFile = sk.copyHashes[0].realPath;
    const file = keptFile(home, realFile);
    const rawKeep = readRegularFileNoFollowSafe(file, { maxBytes: 256 }).raw;
    const expectedKeep = typeof rawKeep === 'string' && rawKeep.startsWith('keep:') ? keepRecordContent(realFile, sk) : null;
    sk.keptLarge = Boolean(expectedKeep && rawKeep === expectedKeep);
  }
  return skills;
}

function linkedScopesNote(sk, realPath, homeDir) {
  if (typeof realPath !== 'string' || !realPath) return '';
  const normReal = normalizeFsPath(realPath);
  const normAlias = (d) => (IS_WIN ? d.replace(/\\/g, '/').toLowerCase() : d);
  const canonDir = formatSymlinkTargetDisplay(path.dirname(realPath), homeDir);
  const canonKey = canonDir ? normAlias(canonDir) : '';
  const seen = new Set(canonKey ? [canonKey] : []);
  const aliases = [];
  for (const c of Array.isArray(sk.copyHashes) ? sk.copyHashes : []) {
    if (!c?.isSymlink || c.isDanglingSymlink || !c.path || normalizeFsPath(c.realPath) !== normReal) continue;
    const display = formatSymlinkTargetDisplay(path.dirname(c.path), homeDir);
    const key = display ? normAlias(display) : '';
    if (!display || !key || seen.has(key)) continue;
    seen.add(key);
    aliases.push(display);
  }
  if (!aliases.length) return '';
  const shown = aliases.slice(0, 6);
  const tail = aliases.length > shown.length ? `, +${aliases.length - shown.length} more` : '';
  return `Also linked from: ${shown.join(', ')}${tail}.`;
}

export function largeSkillFinding(sk, homeDir = null) {
  if (!sk.footprint?.bloated || sk.keptLarge) return null;
  const alternatives = sk.alternatives || [];
  const kind = alternatives.length ? 'skill-overlap' : 'skill-size';
  const safe = isSafeSkillName(sk.dir ? path.basename(sk.dir) : sk.id);
  const selector = sk.selector || sk.id;
  const realPath = sk.copyHashes?.[0]?.realPath || sk.path;
  const hints = alternatives.map((a) => `${a.kind} ${a.id} (${a.lines} lines, ${a.bytes} bytes)`);
  if (safe) hints.push(`Preview: hm skills remove ${selector} --dry-run. Keep: hm skills keep ${selector}.`);
  if (safe && alternatives.length) hints.push(`Replace: hm skills replace ${selector} ${alternatives[0].id} --dry-run.`);
  const linked = linkedScopesNote(sk, realPath, homeDir);
  if (linked) hints.push(linked);
  return {
    key: `${kind}:${normalizeFsPath(realPath)}`, kind, severity: 'warn',
    title: `Large SKILL.md (${sk.id})`, subtitle: footprintLabel(sk.footprint),
    detail: hints.join(' · '), sizeBytes: sk.footprint.bytes, path: realPath, skill: sk,
    largeSkill: true, harness: null, actions: ['preview', 'keep-skill', 'remove-skill', ...(alternatives.length ? ['replace-skill'] : [])],
  };
}

export function measureSkillFootprint(resolvedRealPath, readRes, provenance) {
  const counted = readRes.truncated ? readInstructionFileNoFollowSafe(resolvedRealPath, { hardMaxBytes: null, countExactLines: true }) : null;
  const lines = counted?.lineCount || countTextLines(readRes.text);
  const fm = inspectSkillFrontmatter(counted?.text || readRes.text, {
    truncatedRead: Boolean(counted?.truncatedRead || readRes.truncated), totalFileLines: lines,
  });
  const bytes = readRes.sizeBytes;
  return { lines, bytes, tokens: Math.ceil(bytes / 4), provenance,
    capped: Boolean(counted?.lineCountCapped || (readRes.truncated && counted?.status !== 'ok')),
    bloated: !fm.missingClosing && !fm.truncatedFrontmatter && fm.bodyLines > SKILL_MD_BODY_MAX_LINES };
}

export function largeSkillFindings(sk, homeDir = null) {
  return largeInstallations(sk).map((copy) => largeSkillFinding(copy, homeDir)).filter(Boolean);
}
