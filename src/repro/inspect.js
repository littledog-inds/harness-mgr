// @ts-check
// Strictly read-only repro bundle inspector, shared config-path policy, and integrity validator (#1070).
// Validates directory bundles and `--single-file` `.hm-repro.json` bundles against
// integrity.json SHA-256 hashes (single-read, no TOCTOU), schema versions, total memory bounds,
// symlink/UNC/.. path traversal, and secret hygiene.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideDir, readRegularFileNoFollowSafe } from '../fs-safe.js';
import { redactSensitiveOutput } from '../redaction.js';
import { isUncPath } from './overlay.js';
import { scanForSurvivingSecrets, sanitizeWslDistros } from './redact.js';

export const REPRO_BUNDLE_FORMAT = 'hm-repro-bundle';
export const REPRO_ENV_SCHEMA_VERSION = 1;
export const REPRO_INTEGRITY_SCHEMA_VERSION = 1;
export const MAX_SINGLE_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_BUNDLE_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_BUNDLE_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_BUNDLE_FILES = 500;
const MAX_TRAVERSAL_ENTRIES = 2000;
const MAX_JSON_DEPTH = 32;
const SHA256_RE = /^[a-f0-9]{64}$/;

/**
 * Iteratively check whether a parsed JSON value exceeds `maxDepth` (guards against deeply nested stack/expansion bombs).
 *
 * @param {unknown} root
 * @param {number} [maxDepth]
 * @returns {boolean}
 */
function exceedsMaxJsonDepth(root, maxDepth = MAX_JSON_DEPTH) {
  /** @type {Array<{ val: unknown, depth: number }>} */
  const stack = [{ val: root, depth: 0 }];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item || item.val === null || typeof item.val !== 'object') continue;
    if (item.depth > maxDepth) return true;
    if (Array.isArray(item.val)) {
      for (let i = 0; i < item.val.length; i++) stack.push({ val: item.val[i], depth: item.depth + 1 });
    } else {
      for (const v of Object.values(item.val)) stack.push({ val: v, depth: item.depth + 1 });
    }
  }
  return false;
}

const ALLOWED_HOME_CONFIG_DIRS = new Set([
  '.claude', '.codex', '.gemini', '.cursor', '.opencode', '.hermes', '.agents', '.antigravity',
  '.pi', '.cline', '.crush', '.kilocode', '.droid', '.herdr', '.aider', '.goose', '.amp',
  '.grok', '.copilot', '.windsurf', '.continue', '.roo', 'AppData',
]);
const ALLOWED_HOME_DOT_CONFIG_SUBDIRS = new Set([
  'harness-mgr', 'opencode', 'claude', 'Claude', 'codex', 'gemini', 'cursor', 'goose', 'amp', 'aider', 'hermes', 'pi', 'grok', 'github-copilot',
]);
const ALLOWED_MAC_APP_SUPPORT_DIRS = new Set([
  'Claude', 'Cursor', 'Code', 'Code - Insiders', 'Zed', 'Windsurf', 'OpenCode', 'Antigravity', 'harness-mgr',
]);
const ALLOWED_HOME_ROOT_FILES = new Set([
  '.claude.json', '.aider.conf.yml', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'CODEX.md', 'hm.json',
]);
const BLOCKED_SHELL_OR_EXEC_NAMES = new Set([
  '.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.profile',
  '.zshrc', '.zprofile', '.zshenv', '.zlogin', '.zlogout',
  '.cshrc', '.tcshrc', '.kshrc', '.env', '.envrc', '.npmrc', '.gitconfig',
  'config.fish', 'microsoft.powershell_profile.ps1', 'profile.ps1',
]);
const BLOCKED_EXECUTABLE_EXT_RE = /\.(?:exe|cmd|bat|com|ps1|psm1|psd1|vbs|vbe|js|mjs|cjs|jse|wsf|wsh|sh|bash|zsh|fish|py|rb|pl|dll|so|dylib|scr|pif|hta|msi|msc)$/i;
const BLOCKED_PERSONAL_MEMORY_FILES = new Set([
  'memory.md', 'user.md', 'soul.md', 'notes.md', 'scratchpad.md', 'journal.md',
]);
const BLOCKED_PERSONAL_MEMORY_DIRS = new Set(['memory', 'memories']);

/**
 * Validate a relative path inside a repro bundle (rejecting absolute paths, drive letters, UNC, `..`, null bytes).
 *
 * @param {unknown} relPath
 * @returns {boolean}
 */
export function isSafeBundleRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.length > 2048 || relPath.includes('\0')) return false;
  if (relPath.startsWith('/') || relPath.startsWith('\\') || isUncPath(relPath) || /^[A-Za-z]:/.test(relPath)) {
    return false;
  }
  const segs = relPath.split(/[\\/]+/);
  return segs.length >= 1 && segs.every((seg) => Boolean(seg) && seg !== '.' && seg !== '..');
}

/**
 * Shared allowlist policy for `configs/...` entries used by BOTH capture and sandbox restore (#1070).
 * Ensures every file captured by `hm repro capture` is restorable by `hm repro apply --sandbox`,
 * while rejecting shell startup files and arbitrary home dotfiles.
 *
 * @param {string} relPath
 * @returns {{ ok: true, bucket: 'config' | 'home', inner: string[] } | { ok: false, reason: string }}
 */
export function classifyReproConfigRelPath(relPath) {
  if (!isSafeBundleRelPath(relPath) || !relPath.startsWith('configs/')) {
    return { ok: false, reason: 'unsafe-rel-path' };
  }
  const rest = relPath.slice('configs/'.length);
  const segs = rest.split('/').filter(Boolean);
  if (segs.length < 2) return { ok: false, reason: 'incomplete-rel-path' };
  const bucket = segs[0];
  const inner = segs.slice(1);
  if (inner.some((s) => s === '.' || s === '..' || s.includes('\0') || s.includes('\\'))) {
    return { ok: false, reason: 'traversal-segment' };
  }
  const leafLower = inner[inner.length - 1].toLowerCase();
  if (BLOCKED_SHELL_OR_EXEC_NAMES.has(leafLower)) {
    return { ok: false, reason: 'blocked-shell-startup-file' };
  }
  if (BLOCKED_EXECUTABLE_EXT_RE.test(leafLower)) {
    return { ok: false, reason: 'blocked-executable-file' };
  }
  if (BLOCKED_PERSONAL_MEMORY_FILES.has(leafLower) || inner.slice(0, -1).some((seg) => BLOCKED_PERSONAL_MEMORY_DIRS.has(seg.toLowerCase()))) {
    return { ok: false, reason: 'blocked-personal-memory' };
  }
  if (bucket === 'config') {
    return { ok: true, bucket: 'config', inner };
  }
  if (bucket === 'home') {
    const top = inner[0];
    if (inner.length === 1 && ALLOWED_HOME_ROOT_FILES.has(top)) {
      return { ok: true, bucket: 'home', inner };
    }
    if (top === '.config' && inner.length >= 2 && ALLOWED_HOME_DOT_CONFIG_SUBDIRS.has(inner[1])) {
      return { ok: true, bucket: 'home', inner };
    }
    if (top === 'Library' && inner[1] === 'Application Support' && inner.length >= 3 && ALLOWED_MAC_APP_SUPPORT_DIRS.has(inner[2])) {
      return { ok: true, bucket: 'home', inner };
    }
    if (inner.length >= 2 && ALLOWED_HOME_CONFIG_DIRS.has(top)) {
      return { ok: true, bucket: 'home', inner };
    }
  }
  return { ok: false, reason: 'disallowed-config-root' };
}

/**
 * @param {Buffer | string} data
 * @returns {string}
 */
function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Walk a bundle directory strictly without following symlinks, collecting regular files up to `MAX_BUNDLE_FILES`.
 *
 * @param {string} rootDir
 * @param {string} currentDir
 * @param {string} relPrefix
 * @param {Map<string, string>} filesOut
 * @param {string[]} errors
 */
function walkBundleDirNoFollow(rootDir, currentDir, relPrefix, filesOut, errors, state = { visited: 0, limitHit: false }) {
  if (state.limitHit) return;
  let dir;
  try {
    dir = fs.opendirSync(currentDir);
  } catch (err) {
    errors.push(`Cannot read bundle directory "${relPrefix || '.'}": ${err?.message || String(err)}`);
    return;
  }
  try {
    let ent;
    while ((ent = dir.readSync()) !== null) {
      if (state.limitHit) return;
      state.visited += 1;
      if (state.visited > MAX_TRAVERSAL_ENTRIES) {
        state.limitHit = true;
        errors.push(`Repro bundle exceeds maximum directory entry traversal budget (${MAX_TRAVERSAL_ENTRIES}).`);
        return;
      }
      if (filesOut.size >= MAX_BUNDLE_FILES) {
        state.limitHit = true;
        errors.push(`Repro bundle exceeds maximum file count (${MAX_BUNDLE_FILES}).`);
        return;
      }
      const full = path.join(currentDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      let st;
      try {
        st = fs.lstatSync(full);
      } catch (err) {
        errors.push(`Cannot stat bundle entry "${rel}": ${err?.message || String(err)}`);
        continue;
      }
      if (st.isSymbolicLink()) {
        errors.push(`Refused symlink inside repro bundle: "${rel}"`);
        continue;
      }
      if (!isPathInsideDir(full, rootDir)) {
        errors.push(`Path traversal blocked inside repro bundle: "${rel}"`);
        continue;
      }
      if (st.isDirectory()) {
        walkBundleDirNoFollow(rootDir, full, rel, filesOut, errors, state);
      } else if (st.isFile()) {
        filesOut.set(rel, full);
      } else {
        errors.push(`Refused non-regular entry inside repro bundle: "${rel}"`);
      }
    }
  } finally {
    try { dir.closeSync(); } catch { /* Best-effort directory handle close after bounded traversal. */ }
  }
}

/**
 * Validate parsed `bom` and `env` schemas and collect summary stats + warnings.
 *
 * @param {any} bom
 * @param {any} env
 * @param {string[]} errors
 * @param {string[]} warnings
 */
function validateSchemas(bom, env, errors, warnings) {
  if (!bom || typeof bom !== 'object' || Array.isArray(bom)) {
    errors.push('Missing or invalid CycloneDX SBOM object.');
  } else {
    if (bom.bomFormat !== 'CycloneDX') errors.push(`Unsupported bomFormat "${String(bom.bomFormat ?? '')}" (expected "CycloneDX").`);
    if (bom.specVersion !== '1.6') errors.push(`Unsupported CycloneDX specVersion "${String(bom.specVersion ?? '')}" (expected "1.6").`);
    if (!Array.isArray(bom.components)) errors.push('CycloneDX SBOM is missing components array.');
  }

  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    errors.push('Missing or invalid env.json object.');
  } else {
    if (env.schemaVersion !== REPRO_ENV_SCHEMA_VERSION) {
      errors.push(`Unsupported env.json schemaVersion "${String(env.schemaVersion ?? '')}" (expected ${REPRO_ENV_SCHEMA_VERSION}).`);
    }
    if (!env.host || typeof env.host !== 'object') {
      errors.push('env.json is missing host metadata.');
    }
    if (Array.isArray(env.configs?.files)) {
      for (const cf of env.configs.files) {
        if (!isSafeBundleRelPath(cf?.relPath)) {
          errors.push(`Unsafe config relative path in env.json: "${String(cf?.relPath ?? '')}"`);
        }
      }
    }
    if (env.host?.platform && env.host.platform !== process.platform) {
      warnings.push(`Bundle captured on ${env.host.platform}/${env.host.arch || 'unknown'} (current host is ${process.platform}/${process.arch}); --simulate-host will auto-enable.`);
    }
  }
}

/**
 * Inspect a single-file `.hm-repro.json` bundle strictly read-only.
 *
 * @param {string} absPath
 * @returns {Record<string, any>}
 */
function inspectSingleFileBundle(absPath) {
  /** @type {string[]} */ const errors = [];
  /** @type {string[]} */ const warnings = [];

  const read = readRegularFileNoFollowSafe(absPath, { maxBytes: MAX_SINGLE_FILE_BYTES, skipTruncated: true });
  if (read.status !== 'ok') {
    return {
      ok: false, format: 'single-file', path: absPath, integrityOk: false, secretScanClean: false,
      errors: [`Cannot read repro bundle (${read.status}).`], warnings,
    };
  }
  if (read.truncated || typeof read.raw !== 'string') {
    return {
      ok: false, format: 'single-file', path: absPath, integrityOk: false, secretScanClean: false,
      errors: [read.truncated ? 'Single-file repro bundle exceeds 16 MiB limit.' : 'Cannot read repro bundle.'], warnings,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(read.raw);
  } catch (err) {
    return {
      ok: false, format: 'single-file', path: absPath, integrityOk: false, secretScanClean: false,
      errors: [`Invalid JSON in repro bundle: ${err?.message || String(err)}`], warnings,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    errors.push('Single-file repro bundle root must be a JSON object.');
  } else {
    if (parsed.format !== REPRO_BUNDLE_FORMAT) {
      errors.push(`Unsupported single-file bundle format "${String(parsed.format ?? '')}" (expected "${REPRO_BUNDLE_FORMAT}").`);
    }
    if (parsed.schemaVersion !== REPRO_INTEGRITY_SCHEMA_VERSION) {
      errors.push(`Unsupported single-file schemaVersion "${String(parsed.schemaVersion ?? '')}" (expected ${REPRO_INTEGRITY_SCHEMA_VERSION}).`);
    }
  }

  const bom = parsed?.bom ?? null;
  const env = parsed?.env ?? null;
  const configs = parsed?.configs && typeof parsed.configs === 'object' && !Array.isArray(parsed.configs) ? parsed.configs : {};
  const integrity = parsed?.integrity;

  validateSchemas(bom, env, errors, warnings);

  let integrityOk = true;
  let canonicalBomText = '';
  let canonicalEnvText = '';
  if (
    !integrity ||
    typeof integrity !== 'object' ||
    integrity.schemaVersion !== REPRO_INTEGRITY_SCHEMA_VERSION ||
    integrity.algorithm !== 'sha256' ||
    !integrity.files ||
    typeof integrity.files !== 'object'
  ) {
    integrityOk = false;
    errors.push('Missing or invalid integrity section in single-file bundle (expected schemaVersion=1, algorithm="sha256", files map).');
  } else if (exceedsMaxJsonDepth(bom) || exceedsMaxJsonDepth(env)) {
    integrityOk = false;
    errors.push(`Single-file bundle exceeds maximum JSON nesting depth (${MAX_JSON_DEPTH}).`);
  } else {
    try {
      canonicalBomText = JSON.stringify(bom, null, 2) + '\n';
      canonicalEnvText = JSON.stringify(env, null, 2) + '\n';
    } catch (err) {
      integrityOk = false;
      errors.push(`Single-file bundle failed canonical serialization: ${err?.message || String(err)}`);
    }
    if (integrityOk && (Buffer.byteLength(canonicalBomText, 'utf8') > MAX_BUNDLE_FILE_BYTES || Buffer.byteLength(canonicalEnvText, 'utf8') > MAX_BUNDLE_FILE_BYTES)) {
      integrityOk = false;
      errors.push(`Single-file bundle bom/env exceeds maximum serialized artifact size (${MAX_BUNDLE_FILE_BYTES} bytes).`);
    }
    /** @type {Record<string, string>} */
    const actualMap = integrityOk
      ? {
          'bom.cdx.json': sha256Hex(canonicalBomText),
          'env.json': sha256Hex(canonicalEnvText),
        }
      : {};
    const cfgEntries = integrityOk ? Object.entries(configs) : [];
    if (cfgEntries.length > MAX_BUNDLE_FILES) {
      integrityOk = false;
      errors.push(`Single-file bundle exceeds maximum config entry count (${MAX_BUNDLE_FILES}).`);
    }
    for (const [relPath, content] of cfgEntries) {
      if (!isSafeBundleRelPath(relPath) || !relPath.startsWith('configs/')) {
        integrityOk = false;
        errors.push(`Unsafe config path in single-file bundle: "${relPath}"`);
        continue;
      }
      if (typeof content !== 'string') {
        integrityOk = false;
        errors.push(`Non-string config content for "${relPath}"`);
        continue;
      }
      actualMap[relPath] = sha256Hex(content);
    }

    for (const [relPath, expectedHash] of Object.entries(integrity.files)) {
      if (!isSafeBundleRelPath(relPath)) {
        integrityOk = false;
        errors.push(`Unsafe path in integrity manifest: "${relPath}"`);
        continue;
      }
      if (typeof expectedHash !== 'string' || !SHA256_RE.test(expectedHash)) {
        integrityOk = false;
        errors.push(`Malformed SHA-256 hash in integrity manifest for "${relPath}"`);
        continue;
      }
      if (!Object.hasOwn(actualMap, relPath)) {
        integrityOk = false;
        errors.push(`Integrity manifest references missing file "${relPath}"`);
      } else if (actualMap[relPath] !== expectedHash) {
        integrityOk = false;
        errors.push(`SHA-256 mismatch for "${relPath}"`);
      }
    }
    for (const relPath of Object.keys(actualMap)) {
      if (!Object.hasOwn(integrity.files, relPath)) {
        integrityOk = false;
        errors.push(`Unindexed bundle entry not covered by integrity manifest: "${relPath}"`);
      }
    }
  }

  const secretCheck = scanForSurvivingSecrets(read.raw, { label: path.basename(absPath) });
  let secretScanClean = secretCheck.ok;
  if (!secretCheck.ok) {
    warnings.push(`Secret scanner flagged potential sensitive pattern(s): ${secretCheck.findings.map((f) => f.kind).join(', ')}`);
  }
  for (const [label, decoded] of /** @type {Array<[string, string]>} */ ([['bom.cdx.json', canonicalBomText], ['env.json', canonicalEnvText]])) {
    if (!decoded) continue;
    const decCheck = scanForSurvivingSecrets(decoded, { label });
    if (!decCheck.ok) {
      secretScanClean = false;
      warnings.push(`Secret scanner flagged decoded "${label}": ${decCheck.findings.map((f) => f.kind).join(', ')}`);
    }
  }
  for (const [relPath, content] of Object.entries(configs)) {
    if (typeof content !== 'string') continue;
    const cfgCheck = scanForSurvivingSecrets(content, { label: relPath });
    if (!cfgCheck.ok) {
      secretScanClean = false;
      warnings.push(`Secret scanner flagged decoded "${relPath}": ${cfgCheck.findings.map((f) => f.kind).join(', ')}`);
    }
  }

  const rawBuf = Buffer.isBuffer(read.bytes) ? read.bytes : Buffer.from(read.raw, 'utf8');
  const fileSha256 = sha256Hex(rawBuf);

  return buildInspectionResult({
    format: 'single-file', bundlePath: absPath, bom, env, configs, integrityOk, secretScanClean, errors, warnings, fileSha256,
  });
}

/**
 * Inspect a directory repro bundle strictly read-only.
 * Reads every indexed file ONCE, checks total byte budget (`MAX_BUNDLE_TOTAL_BYTES`),
 * verifies its exact buffer SHA-256 against `integrity.json`, and parses `bom`/`env` from
 * those exact verified buffers (eliminating TOCTOU between hash verification and parsing).
 *
 * @param {string} absDir
 * @returns {Record<string, any>}
 */
function inspectDirectoryBundle(absDir) {
  /** @type {string[]} */ const errors = [];
  /** @type {string[]} */ const warnings = [];

  let rootSt;
  try {
    rootSt = fs.lstatSync(absDir);
  } catch (err) {
    return {
      ok: false, format: 'directory', path: absDir, integrityOk: false, secretScanClean: false,
      errors: [`Cannot inspect bundle path: ${err?.message || String(err)}`], warnings,
    };
  }
  if (rootSt.isSymbolicLink()) {
    return {
      ok: false, format: 'directory', path: absDir, integrityOk: false, secretScanClean: false,
      errors: ['Refused symlinked repro bundle directory.'], warnings,
    };
  }

  /** @type {Map<string, string>} */
  const diskFiles = new Map();
  walkBundleDirNoFollow(absDir, absDir, '', diskFiles, errors);

  let totalBytesRead = 0;
  /** @type {Map<string, { raw: string, bytes: Buffer }>} */
  const cachedReads = new Map();

  const readBundleOnce = (/** @type {string} */ rel) => {
    const existing = cachedReads.get(rel);
    if (existing) return { ok: true, raw: existing.raw, bytes: existing.bytes };
    const absFile = diskFiles.get(rel);
    if (!absFile) return { ok: false, error: `Missing required file "${rel}"` };
    const remaining = MAX_BUNDLE_TOTAL_BYTES - totalBytesRead;
    if (remaining <= 0) return { ok: false, error: `Repro bundle exceeds maximum total size (${MAX_BUNDLE_TOTAL_BYTES} bytes).` };
    const maxForFile = Math.min(MAX_BUNDLE_FILE_BYTES, remaining);
    const r = readRegularFileNoFollowSafe(absFile, { maxBytes: maxForFile, skipTruncated: true });
    if (r.status !== 'ok') return { ok: false, error: `Cannot safely read "${rel}" (${r.status})` };
    if (r.truncated || typeof r.raw !== 'string') {
      return { ok: false, error: `Cannot safely read "${rel}" (${r.truncated ? 'exceeds-size-limit' : 'unreadable'})` };
    }
    const bytes = Buffer.isBuffer(r.bytes) ? r.bytes : Buffer.from(r.raw, 'utf8');
    totalBytesRead += bytes.length;
    cachedReads.set(rel, { raw: r.raw, bytes });
    return { ok: true, raw: r.raw, bytes };
  };

  const integrityRes = readBundleOnce('integrity.json');
  let integrity = null;
  if (!integrityRes.ok) {
    errors.push(integrityRes.error);
  } else {
    try {
      integrity = JSON.parse(integrityRes.raw);
    } catch (err) {
      errors.push(`Invalid integrity.json: ${err?.message || String(err)}`);
    }
  }

  let integrityOk = true;
  /** @type {Record<string, string>} */
  const configs = {};
  let secretScanClean = true;

  if (integrityRes.ok) {
    const intSec = scanForSurvivingSecrets(integrityRes.raw, { label: 'integrity.json' });
    if (!intSec.ok) {
      secretScanClean = false;
      warnings.push(`Secret scanner flagged "integrity.json": ${intSec.findings.map((f) => f.kind).join(', ')}`);
    }
  }

  if (
    !integrity ||
    typeof integrity !== 'object' ||
    integrity.schemaVersion !== REPRO_INTEGRITY_SCHEMA_VERSION ||
    integrity.algorithm !== 'sha256' ||
    !integrity.files ||
    typeof integrity.files !== 'object'
  ) {
    integrityOk = false;
    errors.push('integrity.json is missing required schemaVersion=1, algorithm="sha256", or files map.');
  } else {
    const expectedEntries = Object.entries(integrity.files);
    if (expectedEntries.length > MAX_BUNDLE_FILES) {
      integrityOk = false;
      errors.push(`integrity.json exceeds maximum file entry count (${MAX_BUNDLE_FILES}).`);
    } else {
      for (const [relPath, expectedHash] of expectedEntries) {
        if (!isSafeBundleRelPath(relPath)) {
          integrityOk = false;
          errors.push(`Unsafe relative path in integrity.json: "${relPath}"`);
          continue;
        }
        if (typeof expectedHash !== 'string' || !SHA256_RE.test(expectedHash)) {
          integrityOk = false;
          errors.push(`Malformed SHA-256 digest for "${relPath}" in integrity.json`);
          continue;
        }
        const r = readBundleOnce(relPath);
        if (!r.ok) {
          integrityOk = false;
          errors.push(`Integrity check failed: ${r.error}`);
          continue;
        }
        if (sha256Hex(r.bytes) !== expectedHash) {
          integrityOk = false;
          errors.push(`SHA-256 mismatch for "${relPath}"`);
        }
        if (relPath.startsWith('configs/')) {
          configs[relPath] = r.raw;
        }
        const sec = scanForSurvivingSecrets(r.raw, { label: relPath });
        if (!sec.ok) {
          secretScanClean = false;
          warnings.push(`Secret scanner flagged "${relPath}": ${sec.findings.map((f) => f.kind).join(', ')}`);
        }
      }

      for (const relPath of diskFiles.keys()) {
        if (relPath === 'integrity.json') continue;
        if (!Object.hasOwn(integrity.files, relPath)) {
          integrityOk = false;
          errors.push(`Unindexed file present in repro bundle: "${relPath}"`);
        }
      }
    }
  }

  // Parse bom.cdx.json and env.json from the EXACT single-read verified buffers above.
  const bomBuf = cachedReads.get('bom.cdx.json') || (() => { const r = readBundleOnce('bom.cdx.json'); return r.ok ? r : null; })();
  const envBuf = cachedReads.get('env.json') || (() => { const r = readBundleOnce('env.json'); return r.ok ? r : null; })();
  let bom = null;
  let env = null;
  if (!bomBuf) errors.push('Missing required file "bom.cdx.json"');
  else {
    try { bom = JSON.parse(bomBuf.raw); } catch (err) { errors.push(`Invalid bom.cdx.json: ${err?.message || String(err)}`); }
  }
  if (!envBuf) errors.push('Missing required file "env.json"');
  else {
    try { env = JSON.parse(envBuf.raw); } catch (err) { errors.push(`Invalid env.json: ${err?.message || String(err)}`); }
  }

  validateSchemas(bom, env, errors, warnings);

  return buildInspectionResult({
    format: 'directory', bundlePath: absDir, bom, env, configs, integrityOk, secretScanClean, errors, warnings,
  });
}

/** @param {unknown} val */
function sanitizeInspectString(val) {
  if (typeof val !== 'string' || !val) return null;
  return redactSensitiveOutput(val, { homeDir: '' });
}

/** @param {any} rawHost */
function sanitizeInspectHost(rawHost) {
  if (!rawHost || typeof rawHost !== 'object' || Array.isArray(rawHost)) return null;
  return {
    platform: sanitizeInspectString(rawHost.platform),
    arch: sanitizeInspectString(rawHost.arch),
    release: sanitizeInspectString(rawHost.release),
    nodeVersion: sanitizeInspectString(rawHost.nodeVersion),
    isWsl: Boolean(rawHost.isWsl),
    shell: sanitizeInspectString(rawHost.shell),
    wslDistros: sanitizeWslDistros(rawHost.wslDistros),
  };
}

/** @param {any} rawTls */
function sanitizeInspectNetworkTls(rawTls) {
  if (!rawTls || typeof rawTls !== 'object' || Array.isArray(rawTls)) return null;
  return {
    hasHttpProxy: Boolean(rawTls.hasHttpProxy),
    hasHttpsProxy: Boolean(rawTls.hasHttpsProxy),
    hasAllProxy: Boolean(rawTls.hasAllProxy),
    hasNoProxy: Boolean(rawTls.hasNoProxy),
    hasNodeExtraCaCerts: Boolean(rawTls.hasNodeExtraCaCerts),
    hasSslCertFile: Boolean(rawTls.hasSslCertFile),
    hasSslCertDir: Boolean(rawTls.hasSslCertDir),
    hasTlsRejectUnauthorizedZero: Boolean(rawTls.hasTlsRejectUnauthorizedZero),
    offlineMode: Boolean(rawTls.offlineMode),
  };
}

/**
 * Assemble normalized inspection summary.
 *
 * @param {{
 *   format: 'directory' | 'single-file',
 *   bundlePath: string,
 *   bom: any,
 *   env: any,
 *   configs: Record<string, string>,
 *   integrityOk: boolean,
 *   secretScanClean: boolean,
 *   errors: string[],
 *   warnings: string[],
 *   fileSha256?: string | null,
 * }} info
 */
function buildInspectionResult(info) {
  const { format, bundlePath, bom, env, configs, integrityOk, secretScanClean, errors, warnings, fileSha256 = null } = info;
  const components = Array.isArray(bom?.components) ? bom.components : [];
  const configKeys = Object.keys(configs);
  return {
    ok: errors.length === 0 && integrityOk,
    format,
    path: bundlePath,
    ...(fileSha256 ? { fileSha256 } : {}),
    integrityOk,
    secretScanClean,
    schemaVersion: typeof env?.schemaVersion === 'number' ? env.schemaVersion : null,
    bomSpecVersion: sanitizeInspectString(bom?.specVersion),
    capturedAt: sanitizeInspectString(env?.capturedAt ?? bom?.metadata?.timestamp),
    hmVersion: sanitizeInspectString(env?.hmVersion),
    host: sanitizeInspectHost(env?.host),
    componentCount: components.length,
    configCount: configKeys.length,
    skippedSensitiveCount: Number(env?.configs?.skippedSensitiveCount ?? 0),
    shadowCount: Array.isArray(env?.shadows) ? env.shadows.length : 0,
    probeCount: Array.isArray(env?.probes) ? env.probes.length : 0,
    diagnostics: env?.diagnostics ? {
      included: Boolean(env.diagnostics.included),
      failed: Boolean(env.diagnostics.failed),
      errorCount: Number(env.diagnostics.errorCount ?? 0),
      warnCount: Number(env.diagnostics.warnCount ?? 0),
      issueCount: Array.isArray(env.diagnostics.issues) ? env.diagnostics.issues.length : 0,
    } : null,
    networkTlsSignals: sanitizeInspectNetworkTls(env?.networkTlsSignals),
    errors,
    warnings,
    _bundle: errors.length === 0 && integrityOk ? { bom, env, configs } : null,
  };
}

/**
 * Inspect and validate a directory or single-file repro bundle strictly read-only.
 * Rejects UNC paths, null bytes, symlinks, `..` traversal, bad schemas, oversized bundles, and SHA-256 tampering.
 *
 * @param {string} rawBundlePath
 * @returns {Record<string, any>}
 * @feature backup-store
 * @boundary Strictly read-only repro bundle validator verifying integrity.json SHA-256 hashes on single-read buffers, schema versions, memory bounds, and symlink/UNC/path-traversal safety.
 */
export function inspectReproBundle(rawBundlePath) {
  const raw = typeof rawBundlePath === 'string' ? rawBundlePath.trim() : '';
  if (!raw || raw.includes('\0')) {
    return { ok: false, format: 'unknown', path: '', integrityOk: false, secretScanClean: false, errors: ['Bundle path is empty or contains invalid characters.'], warnings: [] };
  }
  if (isUncPath(raw)) {
    return { ok: false, format: 'unknown', path: raw, integrityOk: false, secretScanClean: false, errors: ['Refused UNC network path for repro bundle.'], warnings: [] };
  }
  const absPath = path.resolve(raw);
  let st;
  try {
    st = fs.lstatSync(absPath);
  } catch (err) {
    return {
      ok: false, format: 'unknown', path: absPath, integrityOk: false, secretScanClean: false,
      errors: [err?.code === 'ENOENT' ? `Repro bundle not found: ${absPath}` : `Cannot access repro bundle: ${err?.message || String(err)}`], warnings: [],
    };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, format: 'unknown', path: absPath, integrityOk: false, secretScanClean: false, errors: ['Refused symlinked repro bundle path.'], warnings: [] };
  }
  if (st.isDirectory()) return inspectDirectoryBundle(absPath);
  if (st.isFile()) return inspectSingleFileBundle(absPath);
  return { ok: false, format: 'unknown', path: absPath, integrityOk: false, secretScanClean: false, errors: ['Repro bundle path must be a regular directory or .hm-repro.json file.'], warnings: [] };
}
