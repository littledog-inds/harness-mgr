import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fetchWithNetPolicy } from './net.js';
import { captureSubprocess } from './subprocess.js';
import { compareSemver } from './versions.js';
import { parseNodeVersion } from './node-runtime.js';
import { checkedTarballLocation, NodeTarballError } from './node-tarball-layout.js';

const TOOLS = ['npm', 'npx', 'corepack', 'node'];
const optionalStat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

async function download(url, limit, opts, consume) {
  const res = await fetchWithNetPolicy(url, { signal: opts.signal, redirect: 'error' }, {
    fetchFn: opts.fetchFn, maxRedirects: 0, maxBytes: limit, defaultTimeoutMs: 120000,
  });
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    throw new NodeTarballError('The Node.js release file is unavailable.');
  }
  const reader = res.body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new NodeTarballError('The Node.js release file exceeds the size limit.');
      consume(value);
    }
  } finally {
    await reader.cancel();
  }
}

// System directories are trusted here. A project-local tar on PATH must never extract the archive.
export function findSystemTar(fsOps = fs) {
  for (const candidate of ['/usr/bin/tar', '/bin/tar']) {
    try {
      if (fsOps.statSync(candidate).isFile()) {
        fsOps.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // Try the other system directory on hosts without a merged /usr.
    }
  }
  throw new NodeTarballError('Install the system tar utility before updating standalone Node.js.');
}

function checkApproval(opts) {
  if (opts.cancelIfChanged?.()) throw Object.assign(new Error('Node.js update approval expired.'), { code: 'APPROVAL_EXPIRED' });
}

async function extractRelease(stage, name, version, opts) {
  const tar = findSystemTar();
  const base = `https://nodejs.org/dist/v${version}/`;
  const archive = name + '.tar.gz';
  const chunks = [];
  await download(base + 'SHASUMS256.txt', 256 * 1024, opts, (chunk) => chunks.push(chunk));
  const hashes = Buffer.concat(chunks).toString('utf8').split(/\r?\n/)
    .map((line) => /^([a-f0-9]{64})  (\S+)$/.exec(line)).filter((m) => m && m[2] === archive);
  if (hashes.length !== 1) throw new NodeTarballError('The Node.js archive has no unique SHA-256 checksum.');
  const file = path.join(stage, archive);
  const fd = fs.openSync(file, 'wx', 0o600);
  const hash = createHash('sha256');
  try {
    await download(base + archive, 128 * 1024 * 1024, opts, (chunk) => {
      fs.writeFileSync(fd, chunk);
      hash.update(chunk);
    });
  } finally {
    fs.closeSync(fd);
  }
  if (hash.digest('hex') !== hashes[0][1]) throw new NodeTarballError('Node.js archive SHA-256 mismatch.');
  // Only the verified official archive reaches the system tar. Ignore ambient TAR_OPTIONS and PATH.
  checkApproval(opts);
  const res = await captureSubprocess(tar, ['-xzf', archive, '--no-same-owner', '--', name], {
    cwd: stage, env: { PATH: '/usr/bin:/bin' }, signal: opts.signal, timeoutMs: 120000,
  });
  if (!res.ok) throw new NodeTarballError('Could not extract the verified Node.js archive.');
}

function linkChanges(location, extracted, dest) {
  return TOOLS.map((tool) => {
    const link = path.join(location.bin, tool);
    const existing = optionalStat(link);
    if (existing) {
      const oldCommand = path.join(location.root, 'bin', tool);
      if (!existing.isSymbolicLink() || fs.realpathSync(link) !== fs.realpathSync(oldCommand)) {
        throw new NodeTarballError(`The existing ${tool} command belongs to a different install.`);
      }
    }
    const staged = path.join(extracted, 'bin', tool);
    let target = null;
    if (optionalStat(staged)) {
      const real = fs.realpathSync(staged);
      if (!real.startsWith(extracted + path.sep) || !fs.statSync(real).isFile()) throw new NodeTarballError('Unsafe archive command.');
      fs.accessSync(real, fs.constants.X_OK);
      target = path.join(dest, 'bin', tool);
    } else if (tool !== 'corepack') {
      throw new NodeTarballError(`The Node.js archive lacks ${tool}.`);
    }
    return { tool, link, target, before: existing ? fs.readlinkSync(link) : null };
  });
}

/**
 * @feature network
 * @boundary Downloads the exact official Node.js release archive and SHA-256 manifest over HTTPS without redirects. Extracts only after checksum verification.
 * @feature config-writes
 * @boundary Stages under the user's .local/share, preserves the old install, and replaces owned .local/bin symlinks by rename with rollback.
 */
export async function updateNodeTarball(activePath, version, opts = {}) {
  if (typeof version !== 'string' || parseNodeVersion(version)?.version !== version) throw new NodeTarballError('Invalid Node.js target version.');
  const loc = checkedTarballLocation(activePath, opts.homeDir);
  if (compareSemver(loc.version, version) !== -1) throw new NodeTarballError('The standalone Node.js is already at or above the target.');
  const name = `node-v${version}-${loc.platform}-${loc.arch}`;
  const dest = path.join(loc.share, name);
  const lock = path.join(loc.share, '.hm-node-update');
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
  } catch (err) {
    if (err.code === 'EEXIST') throw new NodeTarballError('Another update owns ~/.local/share/.hm-node-update. Check for an interrupted update before retrying.');
    throw err;
  }
  let backups;
  let published = false;
  let rollbackFailed = false;
  const changed = [];
  try {
    if (optionalStat(dest)) throw new NodeTarballError('The target release directory already exists.');
    await extractRelease(lock, name, version, opts);
    checkApproval(opts);
    opts.signal?.throwIfAborted();
    if (checkedTarballLocation(activePath, opts.homeDir).root !== loc.root) throw new NodeTarballError('The active Node.js install changed.');
    const extracted = path.join(lock, name);
    if (!fs.lstatSync(extracted).isDirectory()) throw new NodeTarballError('Invalid Node.js release directory.');
    const changes = linkChanges(loc, extracted, dest);
    backups = fs.mkdtempSync(path.join(loc.bin, '.hm-node-links-'));
    for (const change of changes) {
      if (change.before !== null) fs.symlinkSync(change.before, path.join(backups, change.tool + '.old'));
      if (change.target) fs.symlinkSync(change.target, path.join(backups, change.tool));
    }
    if (optionalStat(dest)) throw new NodeTarballError('The target release directory already exists.');
    fs.renameSync(extracted, dest);
    published = true;
    for (const change of changes) {
      if (change.target) fs.renameSync(path.join(backups, change.tool), change.link);
      else if (change.before !== null) fs.unlinkSync(change.link);
      else continue;
      changed.push(change);
    }
  } catch (err) {
    for (const change of changed.reverse()) {
      try {
        if (change.before !== null) fs.renameSync(path.join(backups, change.tool + '.old'), change.link);
        else fs.unlinkSync(change.link);
      } catch { rollbackFailed = true; }
    }
    if (rollbackFailed) throw new NodeTarballError('Rollback incomplete. Restore the saved links from ~/.local/bin/.hm-node-links-* before retrying.');
    if (published) fs.rmSync(dest, { recursive: true });
    throw err;
  } finally {
    if (backups && !rollbackFailed) fs.rmSync(backups, { recursive: true, force: true });
    fs.rmSync(lock, { recursive: true, force: true });
  }
}
