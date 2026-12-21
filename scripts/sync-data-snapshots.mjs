import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { getRepoRoot } from '../src/app-version.js';
import { DATA_ROOT } from '../src/data-urls.js';
import { dataVersion, newerVersion } from '../src/data-version.js';
import { BUILTIN_FEED_IDS, MAX_FEED_BYTES, validateIsoUtcTimestamp } from '../src/feed-schema.js';
import { MAX_KNOWLEDGE_BYTES } from '../src/knowledge-schema.js';
import { MAX_REGISTRY_BYTES, readResponseBytesLimited } from '../src/registry.js';
import { readRegularFileNoFollowSafe, writeFileAtomic } from '../src/fs-safe.js';
import { checkDiscoveryFeeds, checkKnowledgeCatalog, checkRegistryCatalog } from './lint.mjs';

const API = 'https://api.github.com/repos/littledog-inds/harness-mgr-data/commits/main';
const SHA = /^[0-9a-f]{40}$/;
const LIMIT = 64 * 1024;
const limits = new Map([
  ['knowledge.json', MAX_KNOWLEDGE_BYTES], ['registry.json', MAX_REGISTRY_BYTES], ['history.json', 512 * 1024],
  ...BUILTIN_FEED_IDS.map(id => [`feeds/${id}.json`, MAX_FEED_BYTES]),
]);
const local = name => name.startsWith('feeds/') ? name : `catalog/${name}`;
// Require the snapshot from 3.1 onward, including release candidates. Check any earlier backport too.
export function needsSnapshot(root, version) {
  const [major, minor] = String(version).split('.').map(Number);
  const legacy = major < 3 || (major === 3 && minor === 0);
  return !legacy || !!fs.lstatSync(path.join(root, 'catalog/manifest.json'), { throwIfNoEntry: false });
}
export const snapshotFiles = [...limits.keys()].map(local).concat('catalog/manifest.json');
const parse = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function checkDirectories(root) {
  for (const dir of ['catalog', 'feeds']) {
    const folder = path.join(root, dir);
    if (!fs.lstatSync(folder).isDirectory()) throw new Error(`Invalid ${dir} directory`);
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.name.endsWith('.json') && (!entry.isFile() || !snapshotFiles.includes(`${dir}/${entry.name}`)))
        throw new Error(`Unexpected ${dir} snapshot file`);
    }
  }
}

function read(root, file, maxBytes) {
  const result = readRegularFileNoFollowSafe(path.join(root, file), { maxBytes, skipTruncated: true });
  if (result.status !== 'ok' || result.truncated) throw new Error(`Missing or invalid ${file}`);
  return result.bytes;
}

function checkHistory(doc) {
  if (doc.schemaVersion !== 1 || !Array.isArray(doc.snapshots) || !validateIsoUtcTimestamp(doc.updatedAt))
    throw new Error('Invalid history.json');
  for (const { date, stars } of doc.snapshots) {
    if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date) || !dataVersion(date.replaceAll('-', '.'))
      || !stars || typeof stars !== 'object' || Array.isArray(stars) ||
      Object.entries(stars).some(([id, count]) => !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(id) || !Number.isSafeInteger(count) || count < 0))
      throw new Error('Invalid history snapshot');
  }
}

export function verifySnapshot(root) {
  checkDirectories(root);
  const manifest = parse(read(root, 'catalog/manifest.json', LIMIT));
  const { files, sourceCommit } = manifest;
  if (manifest.schemaVersion !== 1 || typeof sourceCommit !== 'string' || !SHA.test(sourceCommit)
    || !dataVersion(manifest.dataVersion) || !validateIsoUtcTimestamp(manifest.updatedAt)
    || !files || Object.keys(files).length !== limits.size) throw new Error('Invalid snapshot manifest');
  let newest = null;
  for (const [name, limit] of limits) {
    const bytes = read(root, local(name), limit);
    const meta = files[name];
    if (!meta || meta.bytes !== bytes.length || meta.sha256 !== digest(bytes)) throw new Error(`Digest mismatch for ${name}`);
    const doc = parse(bytes);
    // Feed schema 1 can carry its revision only in the signed-off manifest.
    const version = name.startsWith('feeds/') && !Object.hasOwn(doc, 'dataVersion') ? meta.dataVersion : doc.dataVersion;
    if (!dataVersion(version) || version !== meta.dataVersion ||
        doc.schemaVersion !== meta.schemaVersion || doc.updatedAt !== meta.updatedAt)
      throw new Error(`Metadata mismatch for ${name}`);
    if (!newest || newerVersion(version, newest)) newest = version;
    if (name === 'history.json') checkHistory(doc);
    if (name === 'registry.json' && (typeof doc.updatedAt !== 'string' || !dataVersion(doc.updatedAt.replaceAll('-', '.'))))
      throw new Error('Invalid registry date');
  }
  if (manifest.dataVersion !== newest) throw new Error('Stale snapshot version');
  if (checkKnowledgeCatalog(root).length || !checkRegistryCatalog(root).ok || !checkDiscoveryFeeds(root).ok)
    throw new Error('Snapshot failed catalog or feed validation');
  return manifest;
}

async function download(fetchFn, url, limit) {
  const res = await fetchFn(url, { headers: { Accept: url === API ? 'application/vnd.github.sha' : 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (res.status !== 200 || !res.body?.getReader) throw new Error(`Snapshot fetch failed (HTTP ${res.status})`);
  const result = await readResponseBytesLimited(res, limit);
  if (!result.ok) throw new Error('Snapshot download exceeded size limit');
  return Buffer.from(result.bytes);
}

export async function syncSnapshot({ root = getRepoRoot(), ref, pinned = false, fetchFn = fetch } = {}) {
  if (pinned && ref !== undefined) throw new Error('Use --ref or --pinned');
  checkDirectories(root);
  const existing = pinned ? verifySnapshot(root) : null;
  const sha = existing?.sourceCommit ?? ref ?? (await download(fetchFn, API, LIMIT)).toString('utf8').trim();
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new Error('Expected a full commit SHA');
  const base = DATA_ROOT.replace(/main$/, sha);
  const remote = parse(await download(fetchFn, `${base}/manifest.json`, LIMIT));
  const manifest = { ...remote, sourceCommit: sha };
  if (existing && !isDeepStrictEqual(existing, manifest)) throw new Error('Pinned manifest differs from source');
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-snapshot-'));
  try {
    const files = new Map();
    for (const [name, limit] of limits) {
      const bytes = await download(fetchFn, `${base}/${name}`, limit);
      if (remote.files?.[name]?.sha256 !== digest(bytes)) throw new Error(`Digest mismatch for ${name}`);
      files.set(local(name), bytes);
    }
    files.set('catalog/manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
    for (const [file, bytes] of files) writeFileAtomic(path.join(stage, file), bytes, { mode: 0o600 });
    verifySnapshot(stage);
    if (pinned) return existing; // The tagged files already match. Do not rewrite or consult main.
    checkDirectories(root);
    for (const [file, bytes] of files) writeFileAtomic(path.join(root, file), bytes, { mode: 0o600, mkdir: false });
    return verifySnapshot(root);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { ref: { type: 'string' }, pinned: { type: 'boolean' } } });
    const result = await syncSnapshot(values);
    console.log(`Verified data ${result.dataVersion} at ${result.sourceCommit}`);
  } catch (err) {
    console.error(`Snapshot failed: ${err.message}`);
    process.exitCode = 1;
  }
}
