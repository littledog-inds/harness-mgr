// @ts-check
// Inventory & redacted file-capture helpers for `hm setup export` (#664).

import fs from 'node:fs';
import path from 'node:path';
import { isBinaryBuffer } from '../backup.js';
import { classifyBackupEntryCategory } from '../backup-catalog-helpers.js';
import { redactExportBuffer } from '../backup-export-helpers.js';
import { excludedBackupPathReason, isProtectedBackupAuthPath } from '../backup-path-rules.js';
import { readRegularFileNoFollowSafe } from '../fs-safe.js';
import { redactSecretsText } from '../redaction.js';
import { maskShellSecrets } from '../shell-profiles/mask.js';
import { readShellProfileBytes, scanShellProfiles } from '../shell-profiles/scan.js';
import { isSecretKeyName, parseServersFromTarget } from '../sync/mcp-sync.js';
import { inferStructuredFormat, maskStructuredSecrets } from '../structured-redaction.js';
import { sha256Hex } from './bundle.js';
import { templatizeLogicalPaths, toLogicalPath } from './paths.js';

export const MAX_SETUP_FILE_BYTES = 512 * 1024;
export const MAX_REDACT_SAFE_BYTES = 256 * 1024;
export const MAX_CUSTOM_SKILL_FILES = 64;
export const MAX_CUSTOM_SKILL_BYTES = 512 * 1024;

/**
 * Strip `githubToken` and redact sensitive tokens/home paths from `hm` config.json before export.
 *
 * @param {string} rawText
 * @param {{ redacted: boolean, homeDir: string }} opts
 * @returns {string}
 */
export function sanitizeHmConfigForExport(rawText, { redacted, homeDir }) {
  if (!redacted) return rawText;
  try {
    const obj = JSON.parse(rawText);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      if (Object.hasOwn(obj, 'githubToken') && obj.githubToken) {
        obj.githubToken = null;
      }
      if (obj.githubAuth && typeof obj.githubAuth === 'object') {
        obj.githubAuth = { ...obj.githubAuth, token: '[REDACTED]' };
      }
      return redactSecretsText(`${JSON.stringify(obj, null, 2)}\n`, { homeDir });
    }
  } catch {
    // Fall through to structured/regex redaction if config.json is non-standard.
  }
  return redactSecretsText(rawText, { homeDir });
}

/**
 * Map backup discovery category to setup clone category.
 *
 * @param {string} backupCategory
 * @param {string} filePath
 * @returns {'settings' | 'configs' | 'rules' | 'hooks' | 'statuslines' | 'shell-profiles' | 'skills'}
 */
export function mapBackupCategoryToCloneCategory(backupCategory, filePath) {
  if (backupCategory === 'hm-config' || backupCategory === 'hm-themes') return 'settings';
  if (backupCategory === 'rules') return 'rules';
  if (backupCategory === 'hooks') return 'hooks';
  if (backupCategory === 'statusline') return 'statuslines';
  if (backupCategory === 'shell-profile') return 'shell-profiles';
  if (backupCategory === 'skills') return 'skills';
  const inferred = classifyBackupEntryCategory(filePath);
  if (inferred === 'rules') return 'rules';
  if (inferred === 'hooks') return 'hooks';
  if (inferred === 'statusline') return 'statuslines';
  if (inferred === 'shell-profile') return 'shell-profiles';
  if (inferred === 'hm-config') return 'settings';
  return 'configs';
}

/**
 * Redact a captured file buffer according to its category and path.
 *
 * @param {Buffer} buf
 * @param {string} absPath
 * @param {string} cloneCategory
 * @param {{ redacted: boolean, homeDir: string, roots?: import('./paths.js').HostRoots }} opts
 * @returns {{ ok: true, content: string, wasRedacted: boolean } | { ok: false, reason: string }}
 * @feature secret-redaction
 * @boundary Redacts secrets and home paths from exported setup files, failing closed on unredactable binary or oversized inputs.
 */
export function prepareExportFileContent(buf, absPath, cloneCategory, { redacted, homeDir, roots }) {
  if (isBinaryBuffer(buf)) return { ok: false, reason: 'binary-file' };
  const raw = buf.toString('utf8');
  if (!redacted) return { ok: true, content: raw, wasRedacted: false };
  if (Buffer.byteLength(raw, 'utf8') > MAX_REDACT_SAFE_BYTES) {
    return { ok: false, reason: 'too-large-to-redact' };
  }

  if (cloneCategory === 'shell-profiles' || /\.(?:sh|bash|zsh|fish|ps1|psm1|psd1)$/i.test(absPath)) {
    const masked = maskShellSecrets(raw);
    const scrubbed = redactSecretsText(masked, { homeDir });
    return { ok: true, content: scrubbed, wasRedacted: scrubbed !== raw };
  }

  const templatized = templatizeLogicalPaths(raw, absPath, roots || { homeDir });
  if (cloneCategory === 'settings' && path.basename(absPath).toLowerCase() === 'config.json') {
    const clean = sanitizeHmConfigForExport(templatized, { redacted: true, homeDir });
    return { ok: true, content: clean, wasRedacted: clean !== raw };
  }

  const templatizedBuf = Buffer.from(templatized, 'utf8');
  const res = redactExportBuffer(templatizedBuf, absPath, homeDir, isBinaryBuffer);
  if (res.ok === false) return { ok: false, reason: res.reason };
  const outText = res.buffer.toString('utf8');
  return { ok: true, content: outText, wasRedacted: res.redacted || outText !== raw };
}

/**
 * Read skill lockfiles (`.skill-lock.json` / `.skills-lock.json` / `skills-lock.json`) under `~/.agents`.
 *
 * @param {string} homeDir
 * @returns {Array<{ name: string, source: string | null, sourceUrl: string | null, repo: string | null, version: string | null, rawEntry: any }>}
 */
export function collectSkillLockEntries(homeDir) {
  /** @type {Array<{ name: string, source: string | null, sourceUrl: string | null, repo: string | null, version: string | null, rawEntry: any }>} */
  const out = [];
  const seen = new Set();
  for (const file of ['.skill-lock.json', '.skills-lock.json', 'skills-lock.json']) {
    const abs = path.join(homeDir, '.agents', file);
    const read = readRegularFileNoFollowSafe(abs, { maxBytes: MAX_SETUP_FILE_BYTES });
    if (read.status !== 'ok' || read.truncated) continue;
    let parsed;
    try {
      parsed = JSON.parse(read.raw);
    } catch {
      continue;
    }
    const container = parsed?.skills && typeof parsed.skills === 'object' ? parsed.skills : null;
    if (!container) continue;
    const entries = Array.isArray(container)
      ? container.map((v) => /** @type {[string, any]} */ ([String(v?.name || ''), v]))
      : Object.entries(container);
    for (const [name, val] of entries) {
      if (!name || !val || typeof val !== 'object') continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        name,
        source: typeof val.source === 'string' ? val.source : null,
        sourceUrl: typeof val.sourceUrl === 'string' ? val.sourceUrl : null,
        repo: typeof val.repo === 'string' ? val.repo : null,
        version: typeof val.version === 'string' ? val.version : null,
        rawEntry: val,
      });
    }
  }
  return out;
}

/**
 * Walk a local custom skill directory safely (no symlinks, no `.git`/`node_modules`/binaries/auth files).
 *
 * @param {string} skillDir
 * @param {string} homeDir
 * @param {boolean} redacted
 * @returns {Array<{ relPath: string, content: string, sha256: string, mode: number }>}
 */
function readCustomSkillFiles(skillDir, homeDir, redacted) {
  /** @type {Array<{ relPath: string, content: string, sha256: string, mode: number }>} */
  const files = [];
  let totalBytes = 0;
  const walk = (curDir, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (files.length >= MAX_CUSTOM_SKILL_FILES || totalBytes >= MAX_CUSTOM_SKILL_BYTES) break;
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.isSymbolicLink()) continue;
      const abs = path.join(curDir, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (isProtectedBackupAuthPath(abs) || excludedBackupPathReason(abs)) continue;
      if (ent.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (!ent.isFile()) continue;
      const read = readRegularFileNoFollowSafe(abs, { maxBytes: MAX_SETUP_FILE_BYTES });
      if (read.status !== 'ok' || read.truncated) continue;
      const buf = Buffer.from(read.raw, 'utf8');
      if (isBinaryBuffer(buf)) continue;
      if (redacted && Buffer.byteLength(read.raw, 'utf8') > MAX_REDACT_SAFE_BYTES) continue;
      const content = redacted ? redactSecretsText(read.raw, { homeDir }) : read.raw;
      totalBytes += Buffer.byteLength(content, 'utf8');
      if (totalBytes > MAX_CUSTOM_SKILL_BYTES) break;
      let sfMode = 0o600;
      try {
        const st = fs.lstatSync(abs);
        if ((st.mode & 0o100) !== 0) sfMode = 0o700;
      } catch {
        // Default to 0600 if lstat fails.
      }
      files.push({ relPath: rel, content, sha256: sha256Hex(content), mode: sfMode });
    }
  };
  walk(skillDir, '');
  return files;
}

/**
 * Capture skills inventory: lockfile entries, custom local skill directories, link strategy, and linked harnesses.
 *
 * @param {any[]} scannedSkills
 * @param {string} homeDir
 * @param {boolean} redacted
 * @returns {{ lockEntries: any[], catalogIds: string[], custom: any[], linkedHarnesses: Record<string, { strategy: 'link' | 'copy', harnesses: string[] }> }}
 */
export function captureSkillsInventory(scannedSkills, homeDir, redacted) {
  const lockEntries = collectSkillLockEntries(homeDir);
  const lockedNames = new Set(lockEntries.map((e) => e.name.toLowerCase()));
  /** @type {any[]} */
  const custom = [];
  /** @type {Record<string, { strategy: 'link' | 'copy', harnesses: string[] }>} */
  const linkedHarnesses = {};
  const seenCustom = new Set();

  for (const sk of Array.isArray(scannedSkills) ? scannedSkills : []) {
    const name = String(sk?.name || sk?.id || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const scopes = Array.isArray(sk?.scopes) ? sk.scopes : [];
    const copyHashes = Array.isArray(sk?.copyHashes) ? sk.copyHashes : [];
    const hasLink = copyHashes.some((c) => Boolean(c?.isSymlink || c?.isJunction));
    const harnesses = scopes
      .map((s) => String(s || '').toLowerCase())
      .filter((s) => ['claude', 'codex', 'antigravity', 'agy', 'cursor', 'opencode', 'hermes'].includes(s))
      .map((s) => (s === 'agy' ? 'antigravity' : s));
    linkedHarnesses[name] = {
      strategy: hasLink ? 'link' : 'copy',
      harnesses: [...new Set(harnesses)],
    };

    if (!lockedNames.has(key) && !seenCustom.has(key)) {
      const canonDir = path.join(homeDir, '.agents', 'skills', name);
      const sourceDir = fs.existsSync(canonDir) ? canonDir : sk?.dir;
      if (typeof sourceDir === 'string' && sourceDir && fs.existsSync(sourceDir)) {
        try {
          const lst = fs.lstatSync(sourceDir);
          if (lst.isDirectory() && !lst.isSymbolicLink()) {
            const files = readCustomSkillFiles(sourceDir, homeDir, redacted);
            if (files.length > 0) {
              seenCustom.add(key);
              custom.push({
                name,
                version: sk?.version || sk?.installedVersion || null,
                source: sk?.source || 'local',
                files,
              });
            }
          }
        } catch {
          // Skip inaccessible skill directory during capture.
        }
      }
    }
  }

  return {
    lockEntries,
    catalogIds: lockEntries.map((e) => e.name),
    custom,
    linkedHarnesses,
  };
}

/**
 * Redact an MCP server definition for `--redacted` export while keeping `${VAR}` placeholders
 * and recording required env-var names.
 *
 * @param {any} srv
 * @param {string} homeDir
 * @returns {{ server: any, requiredEnvVars: string[] }}
 */
export function sanitizeMcpServerForExport(srv, homeDir, redacted) {
  const requiredEnvVars = [];
  const envOut = srv.env && typeof srv.env === 'object' ? { ...srv.env } : undefined;
  if (envOut) {
    for (const [k, v] of Object.entries(envOut)) {
      const str = String(v ?? '');
      const envRefMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(str.trim());
      if (envRefMatch) {
        requiredEnvVars.push(envRefMatch[1]);
      } else if (redacted && (isSecretKeyName(k) || str.length > 0)) {
        requiredEnvVars.push(k);
        envOut[k] = `\${${k}}`;
      }
    }
  }

  if (!redacted) {
    return {
      server: { ...srv, ...(envOut ? { env: envOut } : {}) },
      requiredEnvVars: [...new Set(requiredEnvVars)],
    };
  }

  const scrubStr = (s) => redactSecretsText(templatizeLogicalPaths(String(s), '', { homeDir }), { homeDir });
  const cleanArgs = Array.isArray(srv.args)
    ? srv.args.map((a) => scrubStr(a))
    : undefined;
  const headersOut = srv.headers && typeof srv.headers === 'object' ? { ...srv.headers } : undefined;
  if (headersOut) {
    const srvTag = String(srv.name || 'SERVER').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'SERVER';
    for (const [hk, hv] of Object.entries(headersOut)) {
      const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(String(hv ?? '').trim());
      if (m) {
        requiredEnvVars.push(m[1]);
      } else {
        const hdrTag = String(hk).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'HEADER';
        const placeholderName = `MCP_${srvTag}_${hdrTag}`;
        headersOut[hk] = `\${${placeholderName}}`;
        requiredEnvVars.push(placeholderName);
      }
    }
  }
  return {
    server: {
      ...srv,
      command: typeof srv.command === 'string' ? scrubStr(srv.command) : srv.command,
      ...(cleanArgs ? { args: cleanArgs } : {}),
      ...(typeof srv.url === 'string' ? { url: redactSecretsText(srv.url, { homeDir }) } : {}),
      ...(envOut ? { env: envOut } : {}),
      ...(headersOut ? { headers: headersOut } : {}),
    },
    requiredEnvVars: [...new Set(requiredEnvVars)],
  };
}

/**
 * Extract full MCP server definitions (including custom servers + env keys) from harness config files.
 *
 * @param {import('./paths.js').HostRoots} roots
 * @param {boolean} redacted
 * @returns {Array<{ name: string, harnessId: string, configLogicalPath: string, format: string, server: any, requiredEnvVars: string[] }>}
 */
export function collectDetailedMcpDefinitions(roots, redacted) {
  const targets = [
    { id: 'claude', label: 'Claude Code', format: 'claude-json', absPath: path.join(roots.homeDir, '.claude.json') },
    { id: 'codex', label: 'Codex CLI', format: 'codex-toml', absPath: path.join(roots.codexHome, 'config.toml') },
    { id: 'gemini', label: 'Gemini CLI', format: 'gemini-json', absPath: path.join(roots.homeDir, '.gemini', 'settings.json') },
    { id: 'cursor', label: 'Cursor', format: 'cursor-json', absPath: path.join(roots.homeDir, '.cursor', 'mcp.json') },
    { id: 'opencode', label: 'OpenCode', format: 'opencode-json', absPath: path.join(roots.xdgConfigHome, 'opencode', 'opencode.json') },
  ];
  /** @type {Array<{ name: string, harnessId: string, configLogicalPath: string, format: string, server: any, requiredEnvVars: string[] }>} */
  const out = [];
  for (const t of targets) {
    const read = readRegularFileNoFollowSafe(t.absPath, { maxBytes: MAX_SETUP_FILE_BYTES });
    if (read.status !== 'ok' || read.truncated || !read.raw.trim()) continue;
    const parsed = parseServersFromTarget(
      /** @type {any} */ ({ id: t.id, label: t.label, format: t.format, relPath: t.absPath }),
      read.raw
    );
    if (!parsed.ok) continue;
    const logical = toLogicalPath(t.absPath, roots);
    for (const srv of parsed.servers) {
      const sanitized = sanitizeMcpServerForExport(srv, roots.homeDir, redacted);
      out.push({
        name: srv.name,
        harnessId: t.id,
        configLogicalPath: logical?.logicalPath || `$HOME/${path.basename(t.absPath)}`,
        format: t.format,
        server: sanitized.server,
        requiredEnvVars: sanitized.requiredEnvVars,
      });
    }
  }
  return out;
}

/**
 * Capture shell profile files (OS-aware) with strict secret masking when `redacted` is true.
 *
 * @param {import('./paths.js').HostRoots} roots
 * @param {Record<string, string | undefined>} env
 * @param {boolean} redacted
 */
export function captureShellProfileFiles(roots, env, redacted) {
  const scanned = scanShellProfiles({
    home: roots.homeDir,
    platform: roots.platform,
    env,
    xdgConfigHome: roots.xdgConfigHome,
    documentsDir: roots.documentsDir,
    oneDriveDir: env?.OneDrive,
  });
  const profilesMeta = [];
  const files = [];
  for (const prof of scanned) {
    if (!prof.exists) continue;
    const logical = toLogicalPath(prof.path, roots);
    if (!logical) continue;
    const read = readShellProfileBytes(prof.path, { maxBytes: MAX_SETUP_FILE_BYTES });
    if (!read.ok || !read.buffer) continue;
    const prep = prepareExportFileContent(read.buffer, prof.path, 'shell-profiles', {
      redacted,
      homeDir: roots.homeDir,
    });
    if (!prep.ok) continue;
    profilesMeta.push({
      id: prof.id,
      name: prof.name,
      shell: prof.shell,
      logicalPath: logical.logicalPath,
      aiEnvNames: Array.isArray(prof.aiEnvNames) ? prof.aiEnvNames : [],
      sensitiveEnvNames: Array.isArray(prof.sensitiveEnvNames) ? prof.sensitiveEnvNames : [],
      redacted: prep.wasRedacted,
    });
    files.push({
      logicalPath: logical.logicalPath,
      logicalRoot: logical.logicalRoot,
      relPath: logical.relPath,
      category: 'shell-profiles',
      shell: prof.shell,
      mode: 0o600,
      content: prep.content,
      sha256: sha256Hex(prep.content),
      redacted: prep.wasRedacted,
    });
  }
  return { profilesMeta, files };
}

/**
 * Scan statuslines + referenced local scripts.
 *
 * @param {any[]} statuslineRecords
 * @param {import('./paths.js').HostRoots} roots
 * @param {boolean} redacted
 */
export function captureStatuslineItems(statuslineRecords, roots, redacted) {
  const items = [];
  for (const rec of Array.isArray(statuslineRecords) ? statuslineRecords : []) {
    if (!rec?.configured) continue;
    const logical = rec.path ? toLogicalPath(rec.path, roots) : null;
    const scriptLogical = rec.scriptPath ? toLogicalPath(rec.scriptPath, roots) : null;
    const cmd = typeof rec.command === 'string' && redacted
      ? redactSecretsText(templatizeLogicalPaths(rec.command, rec.path || '', roots), { homeDir: roots.homeDir })
      : rec.command || null;
    items.push({
      harness: rec.harness,
      scope: rec.scope || 'Global',
      key: rec.key,
      format: rec.format,
      configLogicalPath: logical?.logicalPath || null,
      command: cmd,
      items: Array.isArray(rec.items) ? rec.items : null,
      segments: Array.isArray(rec.segments) ? rec.segments : [],
      enabled: rec.enabled !== false,
      managed: Boolean(rec.managed),
      scriptLogicalPath: scriptLogical?.logicalPath || null,
      provider: rec.provider || null,
    });
  }
  return items;
}

/**
 * Redact arbitrary structured/text metadata field when exporting in `--redacted` mode.
 *
 * @param {string} text
 * @param {string} filePath
 * @returns {string}
 */
export function redactStatuslineScript(text, filePath, homeDir) {
  const fmt = inferStructuredFormat(filePath, text);
  if (fmt) {
    const masked = maskStructuredSecrets(text, { format: fmt });
    return redactSecretsText(masked.text, { homeDir });
  }
  return redactSecretsText(maskShellSecrets(text), { homeDir });
}
