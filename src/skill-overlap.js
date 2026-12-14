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

let catalog;
let registrySkills;
export const leanCatalog = () => catalog ??= JSON.parse(fs.readFileSync(new URL('../catalog/lean-skills.json', import.meta.url), 'utf8'));
const ignored = new Set('a an and the to for of with using use when this that skill skills code safe best practices help your'.split(' '));

function words(text) {
  return new Set(String(text || '').slice(0, 2048).replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !ignored.has(w))
    .map((w) => w.replace(/(?:ing|ed|s)$/, '')));
}

function shared(a, b) {
  return [...a].filter((word) => b.has(word)).length;
}

export function footprintLabel(fp) {
  return `${fp.lines}${fp.capped ? '+' : ''} lines · ${fp.bytes} bytes · ~${fp.tokens} tokens · ${fp.provenance}`;
}

// A keep applies to one physical SKILL.md and its links, including after a restart.
export function keptFile(home, realFile) {
  const key = createHash('sha256').update(normalizeFsPath(realFile)).digest('hex');
  return path.join(home, '.agents', '.hm-kept-skills', key);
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
    const selector = id + '@' + createHash('sha256').update(key).digest('hex').slice(0, 16);
    largeCopies.push({ id, selector, dir, name: meta.name || id, description: meta.description || '',
      scope: copy.scope, path: copy.path, lockSource: copy.lockSource, skillCategory: meta.skillCategory,
      contentHash: copy.hash, copyHashes: [copy], footprint: copy.footprint });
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
      if (other === sk || !isSafeSkillName(other.id) || !fp || fp.capped || fp.bloated || !leaner(fp.lines, fp.bytes)) continue;
      const hits = shared(desc, words(other.description));
      if (!shared(name, words(other.name)) && (hits < 2 || hits < desc.size / 3)) continue;
      options.push({ kind: 'installed', id: other.id, name: other.id, lines: fp.lines, bytes: fp.bytes });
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
    const file = keptFile(home, sk.copyHashes[0].realPath);
    sk.keptLarge = readRegularFileNoFollowSafe(file, { maxBytes: 16 }).raw === 'keep\n';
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
  const safe = isSafeSkillName(sk.id);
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
  const counted = readRes.truncated ? readInstructionFileNoFollowSafe(resolvedRealPath, { countExactLines: true }) : null;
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
