#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { getAppVersion, getMinimalUserAgent, getRepoRoot } from '../src/app-version.js';
import { readRegularFileNoFollowSafe, writeFileAtomic } from '../src/fs-safe.js';
import { compatible, MAX_KNOWLEDGE_BYTES, validateKnowledgePack } from '../src/knowledge-schema.js';
import { DEFAULT_KNOWLEDGE_URL } from '../src/knowledge-url.js';
import { isOfflineMode } from '../src/net.js';
import { getGithubApiAuthHeaders } from '../src/versions.js';
import { readResponseBytesLimited } from '../src/registry.js';
import { verifySnapshot } from './sync-data-snapshots.mjs';

const CONTENTS_URL = 'https://api.github.com/repos/littledog-inds/harness-mgr-data/contents/knowledge.json?ref=';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
class SnapshotError extends Error {}
class OfflineError extends SnapshotError {}

function validate(bytes, version, source) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const pack = validateKnowledgePack(JSON.parse(text));
    if (compatible(pack, version)) return;
  } catch { /* Do not print parser errors containing untrusted data. */ }
  throw new SnapshotError(`Invalid or incompatible ${source} knowledge snapshot`);
}

async function download(url, fetchFn, env) {
  if (!url.startsWith('https://')) throw new SnapshotError('Knowledge source must use HTTPS');
  const headers = { ...getGithubApiAuthHeaders(url, env), 'User-Agent': getMinimalUserAgent(), Accept: 'application/vnd.github.raw+json' };
  try {
    const res = await fetchFn(url, { redirect: 'manual', headers, signal: AbortSignal.timeout(10000) });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new SnapshotError(`Knowledge download failed (HTTP ${res.status})`);
    }
    const result = await readResponseBytesLimited(res, MAX_KNOWLEDGE_BYTES);
    if (!result.ok) throw new SnapshotError('Knowledge snapshot exceeds 512 KiB');
    return result.bytes;
  } catch (err) {
    if (err.name === 'TimeoutError' || ['ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT',
      'ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']
      .includes(err.code ?? err.cause?.code)) throw new OfflineError('Knowledge source unreachable');
    throw err;
  }
}

function catalogIdentity(dir) {
  const st = lstatSync(dir, { bigint: true });
  if (!st.isDirectory()) throw new SnapshotError('Expected a regular catalog directory');
  return `${st.dev}:${st.ino}`;
}

/** Only the release check can skip a network comparison. Sync and --check always need upstream. */
export async function syncKnowledgeSnapshot({
  repoRoot = getRepoRoot(), version = getAppVersion(), env = process.env, fetchFn = fetch, mode = 'sync',
} = {}) {
  if (!['sync', 'check', 'dry-run', 'release'].includes(mode)) throw new SnapshotError('Unknown sync mode');
  const dir = path.join(repoRoot, 'catalog');
  const file = path.join(dir, 'knowledge.json');
  const identity = catalogIdentity(dir);
  const local = readRegularFileNoFollowSafe(file, { maxBytes: MAX_KNOWLEDGE_BYTES, skipTruncated: true });
  if (local.status !== 'missing' && (local.status !== 'ok' || local.truncated || local.st.size !== local.bytes.length)) {
    throw new SnapshotError('Cannot safely read catalog/knowledge.json');
  }
  const expectedHash = local.status === 'missing' ? null : sha256(local.bytes);
  if (mode === 'release' || mode === 'check') validate(local.bytes, version, 'bundled');

  // A tagged release must never select newer data on a rerun.
  const hasManifest = () => !!lstatSync(path.join(dir, 'manifest.json'), { throwIfNoEntry: false });
  const pinned = hasManifest();
  const ref = mode === 'release' && pinned ? verifySnapshot(repoRoot).sourceCommit : 'main';
  let bytes, digest;
  try {
    if (isOfflineMode({ env })) throw new OfflineError('Offline mode');
    // The data repo publishes no checksum sidecar. Compare the exact raw bytes
    // against a separate GitHub Contents API read, including whitespace and unknown fields.
    bytes = await download(DEFAULT_KNOWLEDGE_URL.replace('/main/', `/${ref}/`), fetchFn, env);
    validate(bytes, version, 'published');
    digest = sha256(bytes);
    const reference = await download(CONTENTS_URL + ref, fetchFn, env);
    if (digest !== sha256(reference)) throw new SnapshotError('Knowledge SHA-256 mismatch between GitHub endpoints');
  } catch (err) {
    if (mode === 'release' && err instanceof OfflineError) return 'offline';
    throw err;
  }
  if (catalogIdentity(dir) !== identity) throw new SnapshotError('Catalog directory changed during sync');
  if (digest === expectedHash) return 'current';
  if (pinned || hasManifest()) throw new SnapshotError('Snapshot drift. Update the complete pin with npm run data:snapshot');
  if (mode === 'dry-run') return 'would update';
  if (mode !== 'sync') throw new SnapshotError('Snapshot drift. Run node scripts/sync-knowledge-snapshot.mjs');
  writeFileAtomic(file, bytes, { mode: 0o600, mkdir: false, expectedHash });
  return 'updated';
}

export function snapshotErrorMessage(err) {
  return err instanceof SnapshotError ? err.message : 'Knowledge snapshot check or write failed';
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && !['--check', '--dry-run'].includes(args[0]))) {
    console.error('Usage: node scripts/sync-knowledge-snapshot.mjs [--check | --dry-run]');
    process.exitCode = 2;
  } else {
    try {
      const mode = args[0]?.slice(2) ?? 'sync';
      console.log('catalog/knowledge.json:', await syncKnowledgeSnapshot({ mode }));
    } catch (err) {
      console.error(snapshotErrorMessage(err));
      process.exitCode = 1;
    }
  }
}
