import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fetchWithNetPolicy } from './net.js';
import { loadBundledRegistry, readResponseBytesLimited } from './registry.js';
import { LEAN_SKILLS_CATALOG } from './lean-skills-catalog.js';
import { assertSafeProjectPath, writeManagedFileAtomic } from './sync/drift-store.js';

/**
 * @feature network
 * @boundary Downloads only files named in the shipped skill manifest from a pinned GitHub revision, through the offline-aware network policy. Checks every SHA-256 before installation.
 */
export async function fetchCatalogSkill(id, signal, fetchFn = undefined) {
  const pin = Object.hasOwn(LEAN_SKILLS_CATALOG, id) ? LEAN_SKILLS_CATALOG[id] : null;
  const verifiedInRegistry = pin
    ? loadBundledRegistry().skills.some((r) => r.id === id && r.skillRepo === pin.skillRepo && r.skillIds.includes(pin.name))
    : false;
  if (!pin || !verifiedInRegistry) throw new Error('Unknown catalog replacement.');
  const files = [];
  for (const { path: name, sha256, executable } of pin.files) {
    const url = `https://raw.githubusercontent.com/${pin.skillRepo}/${pin.revision}/${pin.directory}/${name}`;
    const response = await fetchWithNetPolicy(url, { redirect: 'error', signal }, {
      purpose: 'Catalog skill replacement', maxBytes: 512 * 1024, fetchFn,
    });
    if (!response.ok) throw new Error('Catalog download failed.');
    const body = await readResponseBytesLimited(response);
    if (!body.ok || createHash('sha256').update(body.bytes).digest('hex') !== sha256) {
      throw new Error('Catalog file failed its integrity check.');
    }
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body.bytes);
    } catch {
      throw new Error('Catalog replacement requires UTF-8 text files.');
    }
    files.push({ name, text, mode: executable ? 0o700 : 0o600 });
  }
  files.push({ name: '.hm-catalog.json', text: JSON.stringify({ id, revision: pin.revision }) + '\n', mode: 0o600 });
  return files;
}

// Reserve the directory exclusively. Publish SKILL.md last so a scan never sees
// an installation with missing companion files. Undo only entries we created.
export function installCatalogSkill(root, target, files) {
  if (!assertSafeProjectPath(root, target).ok || path.dirname(target) !== root) throw new Error('Unsafe catalog destination.');
  fs.mkdirSync(target, { mode: 0o700 });
  const written = [];
  const createdDirs = new Set([target]);
  const undo = () => {
    for (const entry of written.reverse()) {
      if (!assertSafeProjectPath(root, entry.path).ok) continue;
      const now = fs.lstatSync(entry.path, { bigint: true, throwIfNoEntry: false });
      if (now?.ino === entry.stat.ino && now?.dev === entry.stat.dev && now?.ctimeNs === entry.stat.ctimeNs) fs.unlinkSync(entry.path);
    }
    for (const dir of [...createdDirs].reverse()) {
      if (assertSafeProjectPath(root, dir).ok) {
        try { fs.rmdirSync(dir); } catch { /* Keep nonempty or concurrently changed directories. */ }
      }
    }
  };
  try {
    for (const file of [...files].sort((a, b) => Number(a.name === 'SKILL.md') - Number(b.name === 'SKILL.md'))) {
      const dest = path.join(target, file.name);
      if (!assertSafeProjectPath(target, dest).ok) throw new Error('Unsafe catalog file path.');
      let dir = target;
      for (const segment of file.name.split('/').slice(0, -1)) {
        dir = path.join(dir, segment);
        if (!createdDirs.has(dir)) {
          fs.mkdirSync(dir, { mode: 0o700 });
          createdDirs.add(dir);
        }
      }
      const result = writeManagedFileAtomic(target, dest, file.text, { expectedHash: null, mode: file.mode, preserveMode: false });
      if (!result.ok) throw new Error('Could not install the catalog skill.');
      written.push({ path: dest, stat: fs.lstatSync(dest, { bigint: true }) });
    }
    return undo;
  } catch (err) {
    undo();
    throw err;
  }
}
