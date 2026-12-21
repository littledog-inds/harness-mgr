// Shared checks for the CLI matrix and the two offline E2E suites.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRegularFileNoFollowSafe } from '../../src/fs-safe.js';
import { getConfigPath } from '../../src/config.js';
import { getCacheDir } from '../../src/platform-dirs.js';
import { GENERIC_ACCOUNTS } from './bug-filer.mjs';

// Names in the fixture paths, layouts and harness output cannot on their own identify a user.
// Explicit user fields and real home paths are still checked for these accounts.
const FIXTURE_WORDS = new Set(['matrix', 'work', 'home', 'local', 'claude', 'codex', 'gemini', 'hermes', 'sentinel']);

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * Claude Code rewrites ~/.claude.json while it runs (startup counters, project stats), so only its
 * MCP sections are compared: the top-level `mcpServers` and each project's `mcpServers`.
 */
function claudeMcpFingerprint(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return sha256(text);
  }
  const projects = parsed?.projects && typeof parsed.projects === 'object' ? parsed.projects : {};
  const perProject = Object.keys(projects).sort().map((k) => [k, projects[k]?.mcpServers ?? null]);
  return sha256(JSON.stringify([parsed?.mcpServers ?? null, perProject]));
}

/** Fingerprint host files the suite must never touch (content hash + mtime; paths never printed). */
export function hostFingerprint(home = os.homedir()) {
  const files = [['.claude.json'], ['.claude', 'settings.json'], ['.codex', 'config.toml'], ['.gemini', 'settings.json'], ['.agents', '.skill-lock.json'], ['.npmrc']];
  const dirs = [['.agents', 'skills'], ['.claude', 'skills'], ['.codex', 'skills'], ['.gemini', 'antigravity', 'skills']];
  const out = {};
  for (const rel of files) {
    const f = path.join(home, ...rel);
    const key = `~/${rel.join('/')}`;
    const file = readRegularFileNoFollowSafe(f, { maxBytes: 4 * 1024 * 1024, skipTruncated: true });
    if (file.status !== 'ok') out[key] = file.status;
    else if (file.truncated) out[key] = [file.st.ino, file.st.size, file.st.mtimeMs].join(':');
    else if (rel[0] === '.claude.json') out[key] = claudeMcpFingerprint(file.raw);
    else out[key] = file.st.mtimeMs + ':' + sha256(file.bytes);
  }
  for (const rel of dirs) {
    const key = `~/${rel.join('/')}/`;
    try {
      out[key] = fs.readdirSync(path.join(home, ...rel)).sort().join('\n');
    } catch {
      out[key] = 'absent';
    }
  }
  // Check file identities and times without reading host journals, backups or telemetry.
  const config = path.dirname(getConfigPath());
  const backup = process.env.HM_BACKUP_DIR || path.join(config, 'backups');
  const state = {
    config: path.join(config, 'config.json'), journal: path.join(config, 'errors.jsonl'),
    log: path.join(config, 'activity.jsonl'), metrics: path.join(getCacheDir(), 'usage-stats.json'),
    snapshots: path.join(backup, 'snapshots'), remotes: path.join(backup, 'remotes.json'),
    shell: process.platform === 'win32' ? path.join(home, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1') : path.join(home, '.zshrc'),
    rules: path.join(home, 'AGENTS.md'),
  };
  for (const [key, file] of Object.entries(state)) {
    try {
      const st = fs.lstatSync(file);
      out[key] = [st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
    } catch {
      out[key] = 'absent';
    }
  }
  return out;
}

function safeUserName() {
  try {
    return os.userInfo().username;
  } catch {
    return '';
  }
}

/**
 * Names of the host identity values that appear in `text`: the real home directory, user name, and
 * hostname, plus the planted secret. The Node install and this checkout are expected paths (they
 * often sit under the real home) and are masked first.
 */
export function findIdentityLeaks(text, { home = os.homedir(), user = safeUserName(), hostname = os.hostname(), secret = null, expectedDirs = [] } = {}) {
  const literal = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // JSON output escapes backslashes, so check both spellings.
  const spellings = (v) => [...new Set([v, JSON.stringify(v).slice(1, -1)])].map((s) => s.toLowerCase());
  let lower = String(text).toLowerCase();
  for (const dir of expectedDirs) {
    for (const s of spellings(dir)) lower = lower.replace(new RegExp(`${literal(s)}(?![\\w.-])`, 'g'), '<expected>');
  }
  const leaks = [];
  const trimmedHome = home ? String(home).replace(/[\\/]+$/, '') : '';
  if (trimmedHome && path.parse(home).root !== home && spellings(trimmedHome).some((s) => new RegExp(`${literal(s)}(?![\\w.-])`).test(lower))) leaks.push('home directory');
  const u = String(user || '').toLowerCase();
  // Generic CI/container account names (e.g. `runner`, `node`, `ubuntu`) occur in ordinary catalog prose;
  // real leaks under their home directories (e.g. `/home/runner/...`) are still caught by the home check above.
  if (u.length >= 4 && !GENERIC_ACCOUNTS.has(u)) {
    const prefix = FIXTURE_WORDS.has(u) ? String.raw`\b(?:user(?:name)?|logname)["']?\s*[:=]\s*["']?` : '(?<![a-z0-9_-])';
    if (new RegExp(`${prefix}${literal(u)}(?![a-z0-9_-])`).test(lower)) leaks.push('user name');
  }
  const host = String(hostname || '').toLowerCase();
  if (host.length >= 8 && !host.startsWith('localhost') && new RegExp(`(?<![a-z0-9-])${literal(host)}(?![a-z0-9-])`).test(lower)) leaks.push('hostname');
  if (secret && lower.includes(secret.toLowerCase())) leaks.push('planted secret');
  return leaks;
}
