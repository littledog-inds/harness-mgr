// All physical paths are derived locally. No absolute path is accepted from the wire.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfigPath } from '../config.js';
import { getCodexHome, getLegacyConfigDir, IS_WSL } from '../platform.js';
import { isPathInsideDir, readRegularFileNoFollowSafe, writeFileAtomic } from '../fs-safe.js';
import { createdFileId } from '../backup-created-file.js';
import { isProtectedBackupAuthPath } from '../backup-policy.js';
import { MAX_CLAUDE_JSON_READ_BYTES } from '../probes/constants.js';
import { sha256Hex } from '../clone/bundle.js';
import { detectPlaintextSecrets } from '../dotfiles/redact.js';

export const MAX_BYTES = 512 * 1024;
export const json = (value) => JSON.stringify(value, null, 2) + '\n';

export function pushRoots(opts = {}) {
  const home = opts.homeDir || os.homedir();
  const env = opts.env || process.env;
  return {
    $HOME: home,
    $HM_CONFIG: opts.configDir || path.dirname(getConfigPath({ env })),
    legacyDir: opts.configDir || env.HM_CONFIG_DIR?.trim() ? null : getLegacyConfigDir({ env }),
    $CODEX_HOME: getCodexHome(home, opts.env),
    platform: opts.platform || process.platform,
    isWsl: opts.isWsl ?? IS_WSL,
  };
}

export function requireSafe(condition) {
  if (!condition) throw new Error('Invalid or unsafe artifact.');
}

export function checkText(text, file) {
  requireSafe(typeof text === 'string' && !text.includes('\0') && Buffer.byteLength(text) <= MAX_BYTES);
  if (detectPlaintextSecrets(text, file)) throw Object.assign(new Error('Plaintext secret refused.'), { code: 'ESECRET' });
}

export function checkSegment(part) {
  requireSafe(typeof part === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,119}$/.test(part)
    && !part.endsWith('.') && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)
    && !['__proto__', 'prototype', 'constructor'].includes(part));
}

export function artifactPath(roots, logical) {
  const [root, ...parts] = logical.split('/');
  requireSafe(['$HOME', '$HM_CONFIG', '$CODEX_HOME'].includes(root) && parts.length > 0 && parts.length <= 16);
  for (const [i, part] of parts.entries()) {
    if (i === 0 && root === '$HOME' && ['.agents', '.claude', '.gemini', '.claude.json'].includes(part)) continue;
    checkSegment(part);
  }
  const base = path.resolve(roots[root]);
  const file = path.resolve(base, ...parts);
  requireSafe(isPathInsideDir(file, base) && !isProtectedBackupAuthPath(file));
  return file;
}

// Start above the configured root too. On macOS /var and /tmp can be system links,
// so permit only their standard system destinations.
export function checkParents(file, create = false) {
  const parent = path.dirname(file);
  const root = path.parse(parent).root;
  let dir = root;
  for (const part of path.relative(root, parent).split(path.sep)) {
    dir = path.join(dir, part);
    if (process.platform === 'darwin' && ['/tmp', '/var'].includes(dir) && fs.realpathSync(dir) === '/private' + dir) continue;
    let st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st && create) {
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
      st = fs.lstatSync(dir);
    }
    if (!st && !create) return;
    requireSafe(st?.isDirectory() && !st.isSymbolicLink());
  }
}

export function readArtifact(file) {
  const maxBytes = path.basename(file) === '.claude.json' ? MAX_CLAUDE_JSON_READ_BYTES : MAX_BYTES;
  checkParents(file);
  const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!st) return { raw: null, hash: null, id: null, mode: 0o600 };
  requireSafe(st.isFile() && st.nlink === 1n && st.size <= BigInt(maxBytes));
  const read = readRegularFileNoFollowSafe(file, { maxBytes });
  if (read.status !== 'ok') throw new Error('Cannot read a regular artifact file.');
  requireSafe(Number(st.ino) === read.st.ino && !read.truncated && read.bytes.length === read.st.size && !read.raw.includes('\0')
    && sha256Hex(read.raw) === sha256Hex(read.bytes));
  checkParents(file);
  const after = fs.lstatSync(file, { bigint: true });
  requireSafe(st.dev === after.dev && st.ino === after.ino && st.ctimeNs === after.ctimeNs && after.nlink === 1n);
  return { raw: read.raw, hash: sha256Hex(read.bytes), id: createdFileId(read.st), mode: st.mode & 0o100n ? 0o700 : 0o600 };
}

/**
 * @feature config-writes
 * @boundary Checks parent directories and the remote policy before atomic publication with an expected hash and owner-only permissions.
 */
export function writeArtifact(item, guard) {
  guard();
  checkParents(item.file, true);
  writeFileAtomic(item.file, item.content, {
    mode: item.mode, expectedHash: item.hash, mkdir: false,
    beforePublish() {
      guard();
      checkParents(item.file);
    },
  });
}

export function skillFiles(roots, name) {
  const files = [];
  let bytes = 0;
  let entries = 0;
  function visit(rel) {
    requireSafe(++entries <= 256);
    const logical = `$HOME/.agents/skills/${name}${rel ? '/' + rel : ''}`;
    const file = artifactPath(roots, logical);
    checkParents(file);
    const st = fs.lstatSync(file);
    if (st.isDirectory()) {
      for (const entry of fs.readdirSync(file).sort()) visit(rel ? rel + '/' + entry : entry);
      return;
    }
    const { raw, hash, mode } = readArtifact(file);
    requireSafe(raw !== null && files.length < 64);
    bytes += Buffer.byteLength(raw);
    requireSafe(bytes <= MAX_BYTES);
    checkText(raw, rel);
    files.push({ relPath: rel, content: raw, sha256: hash, mode });
  }
  visit('');
  requireSafe(files.some((f) => f.relPath === 'SKILL.md'));
  return files;
}
