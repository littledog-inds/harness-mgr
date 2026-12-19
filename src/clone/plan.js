// @ts-check
// Target inspection & cross-OS clone planning (`hm clone`) (#664).

import fs from 'node:fs';
import { classifyBackupEntryCategory, isShellProfilePath } from '../backup-catalog-helpers.js';
import { excludedBackupPathReason, isProtectedBackupAuthPath } from '../backup-path-rules.js';
import { scanDesktopApps } from '../desktop.js';
import { scanEcosystemAsync } from '../ecosystem.js';
import { readRegularFileNoFollowSafe } from '../fs-safe.js';
import { IS_WSL } from '../platform.js';
import { getActiveRegistry } from '../registry.js';
import { scanHostHarnesses } from '../scanner.js';
import { scanInstalledUtilitiesAsync } from '../utilities.js';
import { sha256Hex } from './bundle.js';
import { parseCloneCategoryFilter } from './categories.js';
import {
  buildHostRoots,
  isShellProfileCompatibleWithOs,
  rebaseContentPaths,
  resolveLogicalPath,
} from './paths.js';
import { translateToolForTarget } from './translate.js';

const MAX_TARGET_FILE_BYTES = 1024 * 1024;
const ALLOWED_FILE_CATEGORIES = new Set(['configs', 'rules', 'hooks', 'settings', 'statuslines', 'shell-profiles']);

function isConcreteHarnessPath(logicalRoot, relPath) {
  const r = String(relPath || '').toLowerCase();
  if (logicalRoot === '$HM_CONFIG') {
    return r === 'statusline.json' || /^themes\/[a-z0-9._-]+\.json$/.test(r);
  }
  if (logicalRoot === '$CODEX_HOME') return true;
  if (logicalRoot === '$XDG_CONFIG') return r === 'opencode' || r.startsWith('opencode/');
  if (logicalRoot === '$APPDATA') return r === 'claude' || r.startsWith('claude/');
  if (logicalRoot === '$LOCALAPPDATA') return r === 'hermes' || r.startsWith('hermes/');
  if (logicalRoot === '$HOME') {
    return (
      r.startsWith('.claude/') ||
      r.startsWith('.codex/') ||
      r.startsWith('.gemini/') ||
      r.startsWith('.cursor/') ||
      r.startsWith('.hermes/') ||
      r.startsWith('.antigravity/') ||
      r.startsWith('.config/opencode/')
    );
  }
  return false;
}

/**
 * Derive/verify that a bundle file entry targets an allowed concrete harness/$HM_CONFIG location for its category.
 * Prevents untrusted bundles from planting arbitrary files or hiding autoloaded scripts outside harness roots.
 */
function checkCloneFileCategorySafety(declaredCategory, resolved, allowedStatuslinePaths) {
  if (!ALLOWED_FILE_CATEGORIES.has(declaredCategory)) {
    return { ok: false, reason: `Unsupported file category "${declaredCategory}".` };
  }
  const excludedReason = excludedBackupPathReason(resolved.targetPath);
  if (excludedReason) {
    return { ok: false, reason: `Excluded backup/clone path (${excludedReason}).` };
  }
  const relLower = String(resolved.relPath || '').toLowerCase();
  if (relLower === 'backups' || relLower.startsWith('backups/')) {
    return { ok: false, reason: 'Backup store paths may never be overwritten by clone.' };
  }
  const isShell = isShellProfilePath(resolved.targetPath) || isShellProfilePath(relLower);
  if (isShell && declaredCategory !== 'shell-profiles') {
    return { ok: false, reason: `Category mismatch: shell profile cannot be restored under "${declaredCategory}".` };
  }
  if (declaredCategory === 'shell-profiles') {
    if (!isShell) {
      return { ok: false, reason: 'Path is not a recognized shell profile under `shell-profiles`.' };
    }
    const validShellRoot =
      resolved.logicalRoot === '$HOME' || resolved.logicalRoot === '$XDG_CONFIG' || resolved.logicalRoot === '$DOCUMENTS';
    return validShellRoot ? { ok: true } : { ok: false, reason: 'Shell profile must target a standard home/config/documents root.' };
  }
  if (!isConcreteHarnessPath(resolved.logicalRoot, resolved.relPath)) {
    return { ok: false, reason: 'Target path is outside allowed harness and hm config directory prefixes.' };
  }
  if (declaredCategory === 'settings') {
    if (resolved.logicalRoot !== '$HM_CONFIG') {
      return { ok: false, reason: 'Category "settings" may only target files under $HM_CONFIG.' };
    }
    return /^themes\/[a-z0-9._-]+\.json$/.test(relLower)
      ? { ok: true }
      : { ok: false, reason: 'Only custom theme JSON files under $HM_CONFIG/themes/ are restored directly.' };
  }

  const inferred = classifyBackupEntryCategory(resolved.targetPath);
  if (declaredCategory === 'rules') {
    if (inferred !== 'rules') {
      return { ok: false, reason: `Path does not match category "rules" (classified as ${inferred}).` };
    }
    return { ok: true };
  }
  if (declaredCategory === 'hooks') {
    if (inferred !== 'hooks') {
      return { ok: false, reason: `Path does not match category "hooks" (classified as ${inferred}).` };
    }
    return { ok: true };
  }
  if (declaredCategory === 'statuslines') {
    const isHmSl = resolved.logicalRoot === '$HM_CONFIG' && relLower === 'statusline.json';
    const isDeclaredScript =
      allowedStatuslinePaths.has(resolved.logicalPathCandidate || '') &&
      /\.(?:sh|bash|zsh|fish|ps1|py|js|mjs|ts)$/i.test(relLower);
    const isSlInHarness = inferred === 'statusline' || isHmSl || isDeclaredScript;
    return isSlInHarness ? { ok: true } : { ok: false, reason: 'Path is not a recognized statusline config or script.' };
  }

  // configs
  if (resolved.logicalRoot === '$HM_CONFIG') {
    return { ok: false, reason: 'Only themes/*.json (settings) and statusline.json (statuslines) are allowed under $HM_CONFIG.' };
  }
  if (resolved.logicalRoot === '$HOME' && relLower === '.claude.json') {
    return { ok: false, reason: '.claude.json is merged via MCP wiring rather than overwritten wholesale.' };
  }
  if (inferred === 'hooks' || inferred === 'rules') {
    return { ok: false, reason: `Path belongs to "${inferred}", not "configs".` };
  }
  return { ok: true };
}

function planToolList(items, kind, installedMap, categoryName, selected, translateCtx) {
  if (!selected.has(categoryName)) return [];
  return (Array.isArray(items) ? items : []).map((item) => {
    const idKey = String(item?.id || '').toLowerCase();
    const existing = installedMap.get(idKey);
    let translation = translateToolForTarget(item, kind, translateCtx);
    if (/** @type {any} */ (translation).nonCatalogNpm && !translateCtx.allowUnverifiedNpm) {
      translation = {
        ...translation,
        manualRequired: true,
        manualReason: `Non-catalog npm package (${translation.installAction?.label || 'npm'}); install manually to verify package origin.`,
      };
    }
    const status = existing ? 'present' : translation.manualRequired ? 'manual' : 'install';
    return {
      id: item.id,
      name: item.name || translation.name,
      kind,
      category: categoryName,
      sourceVersion: item.version || null,
      targetVersion: existing?.installedVersion || existing?.version || null,
      status,
      selected: status === 'install',
      translation,
    };
  });
}

function planTargetFiles(rawFiles, selected, targetPlatform, sourceRoots, targetRoots, opts = {}) {
  const force = Boolean(opts.force);
  const redactedBundle = Boolean(opts.redacted);
  const allowedStatuslinePaths = opts.allowedStatuslinePaths instanceof Set ? opts.allowedStatuslinePaths : new Set();
  /** @type {any[]} */
  const files = [];
  for (const f of Array.isArray(rawFiles) ? rawFiles : []) {
    const cat = String(f.category || 'configs');
    const isShellFile = isShellProfilePath(f.logicalPath || '');
    if (isShellFile && cat !== 'shell-profiles') {
      files.push({
        logicalPath: f.logicalPath,
        targetPath: null,
        category: cat,
        status: 'blocked',
        reason: `Category mismatch: shell profile cannot be restored under "${cat}".`,
        selected: false,
      });
      continue;
    }
    if (!selected.has(cat)) continue;

    if (cat === 'shell-profiles' && !isShellProfileCompatibleWithOs(f, targetPlatform)) {
      files.push({
        logicalPath: f.logicalPath,
        targetPath: null,
        category: cat,
        shell: f.shell || null,
        status: 'os-skipped',
        reason: `Shell profile (${f.shell || 'other'}) skipped on ${targetPlatform}.`,
        selected: false,
      });
      continue;
    }

    const resolved = resolveLogicalPath(f.logicalPath, targetRoots);
    if (!resolved.ok) {
      files.push({ logicalPath: f.logicalPath, targetPath: null, category: cat, status: 'blocked', reason: resolved.error, selected: false });
      continue;
    }

    const catSafety = checkCloneFileCategorySafety(
      cat,
      { ...resolved, logicalPathCandidate: f.logicalPath },
      allowedStatuslinePaths
    );
    if (!catSafety.ok) {
      files.push({
        logicalPath: f.logicalPath,
        targetPath: resolved.targetPath,
        category: cat,
        status: 'blocked',
        reason: catSafety.reason,
        selected: false,
      });
      continue;
    }

    if (isProtectedBackupAuthPath(resolved.targetPath)) {
      files.push({
        logicalPath: f.logicalPath,
        targetPath: resolved.targetPath,
        category: cat,
        status: 'auth-blocked',
        reason: 'Protected credential/auth path is never overwritten by clone.',
        selected: false,
      });
      continue;
    }

    const rebasedContent = rebaseContentPaths(f.content, resolved.relPath, sourceRoots, targetRoots);
    const desiredSha = sha256Hex(rebasedContent);
    const existingRead = readRegularFileNoFollowSafe(resolved.targetPath, { maxBytes: MAX_TARGET_FILE_BYTES });
    if (existingRead.status === 'ok' && existingRead.truncated) {
      files.push({
        logicalPath: f.logicalPath,
        logicalRoot: resolved.logicalRoot,
        rootDir: resolved.rootDir,
        relPath: resolved.relPath,
        targetPath: resolved.targetPath,
        category: cat,
        shell: f.shell || null,
        mode: 0o600,
        content: rebasedContent,
        sha256: desiredSha,
        existingSha256: null,
        symlinkOverride: false,
        status: 'blocked',
        reason: 'Existing target file exceeds 1 MiB safety limit.',
        selected: false,
      });
      continue;
    }
    let isSymlink = false;
    if (existingRead.status === 'invalid') {
      try {
        isSymlink = fs.lstatSync(resolved.targetPath).isSymbolicLink();
      } catch {
        isSymlink = false;
      }
      if (!force) {
        files.push({
          logicalPath: f.logicalPath,
          logicalRoot: resolved.logicalRoot,
          rootDir: resolved.rootDir,
          relPath: resolved.relPath,
          targetPath: resolved.targetPath,
          category: cat,
          shell: f.shell || null,
          mode: Number(f.mode) || 0o600,
          content: rebasedContent,
          sha256: desiredSha,
          existingSha256: null,
          status: isSymlink ? 'symlink-blocked' : 'blocked',
          reason: isSymlink ? 'Target path is a symlink (pass --force to replace).' : 'Target path is not a regular file.',
          selected: false,
        });
        continue;
      }
    }
    const exists = existingRead.status === 'ok';
    const currentSha = exists ? sha256Hex(existingRead.raw) : null;
    let status = isSymlink ? 'update' : !exists ? 'create' : currentSha === desiredSha ? 'identical' : 'update';
    let selectedFile = status === 'create' || status === 'update';
    let fileReason = null;
    if (redactedBundle && status === 'update' && !force && rebasedContent.includes('[REDACTED]')) {
      status = 'needs-review';
      selectedFile = false;
      fileReason = 'Contains [REDACTED] placeholders; skipped updating existing file to preserve local credentials (pass --force or merge manually).';
    }

    // Derive file permissions safely on the target side rather than trusting bundle-supplied mode bits.
    const isPosixStatuslineScript =
      cat === 'statuslines' &&
      targetPlatform !== 'win32' &&
      /\.(?:sh|bash|zsh|fish)$/i.test(resolved.relPath);
    const derivedMode = isPosixStatuslineScript ? 0o700 : 0o600;

    files.push({
      logicalPath: f.logicalPath,
      logicalRoot: resolved.logicalRoot,
      rootDir: resolved.rootDir,
      relPath: resolved.relPath,
      targetPath: resolved.targetPath,
      category: cat,
      shell: f.shell || null,
      mode: derivedMode,
      content: rebasedContent,
      sha256: desiredSha,
      existingSha256: currentSha,
      symlinkOverride: Boolean(isSymlink),
      status,
      ...(fileReason ? { reason: fileReason } : {}),
      selected: selectedFile,
    });
  }
  return files;
}

function planMcpAndSkills(payload, ecoRes, selected, env) {
  const existingMcps = new Set(
    (Array.isArray(ecoRes?.mcpServers) ? ecoRes.mcpServers : []).map(
      (m) => `${String(m.harnessId || '').toLowerCase()}:${String(m.name || '').toLowerCase()}`
    )
  );
  const mcps = selected.has('mcps')
    ? (Array.isArray(payload.inventory?.mcps?.definitions) ? payload.inventory.mcps.definitions : []).map((def) => {
        const key = `${String(def.harnessId || '').toLowerCase()}:${String(def.name || '').toLowerCase()}`;
        const present = existingMcps.has(key);
        const missingEnvVars = (Array.isArray(def.requiredEnvVars) ? def.requiredEnvVars : []).filter(
          (v) => !(typeof env?.[v] === 'string' && env[v].trim() !== '')
        );
        return {
          name: def.name,
          harnessId: def.harnessId,
          format: def.format,
          configLogicalPath: def.configLogicalPath,
          server: def.server,
          requiredEnvVars: def.requiredEnvVars || [],
          missingEnvVars,
          status: present ? 'present' : 'add',
          selected: !present,
        };
      })
    : [];

  const installedSkillNames = new Set(
    (Array.isArray(ecoRes?.skills) ? ecoRes.skills : []).map((s) => String(s?.name || '').toLowerCase())
  );
  const skillsInv = payload.inventory?.skills || {};
  const skills = selected.has('skills')
    ? {
        lockEntries: Array.isArray(skillsInv.lockEntries) ? skillsInv.lockEntries : [],
        custom: (Array.isArray(skillsInv.custom) ? skillsInv.custom : []).map((sk) => ({
          ...sk,
          status: installedSkillNames.has(String(sk.name || '').toLowerCase()) ? 'update' : 'install',
          selected: true,
        })),
        linkedHarnesses: skillsInv.linkedHarnesses && typeof skillsInv.linkedHarnesses === 'object' ? skillsInv.linkedHarnesses : {},
        selected: true,
      }
    : { lockEntries: [], custom: [], linkedHarnesses: {}, selected: false };

  return { mcps, skills };
}

/**
 * Inspect what is already installed on the target machine and build a staged clone plan.
 *
 * @param {Record<string, any>} payload Decoded setup bundle payload
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function planCloneFromBundle(payload, opts = {}) {
  const targetPlatform = opts.platform || process.platform;
  const targetIsWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  const env = opts.env || process.env;
  const targetRoots = buildHostRoots({ platform: targetPlatform, isWsl: targetIsWsl, homeDir: opts.homeDir, configDir: opts.configDir, env });

  const filter = parseCloneCategoryFilter({ only: opts.only, exclude: opts.exclude });
  if (!filter.ok) throw Object.assign(new Error(filter.error), { code: 'INVALID_OPTION' });
  const selected = filter.set;

  const reg = getActiveRegistry({ readOnly: true });
  const offline = opts.offline !== false;
  const scanHarnessesFn = opts.scanHarnessesFn || scanHostHarnesses;
  const scanUtilitiesFn = opts.scanUtilitiesFn || scanInstalledUtilitiesAsync;
  const scanDesktopFn = opts.scanDesktopFn || scanDesktopApps;
  const scanEcosystemFn = opts.scanEcosystemFn || scanEcosystemAsync;

  const [harnessRes, utilitiesRes, desktopRes, ecoRes] = await Promise.all([
    selected.has('harnesses') ? scanHarnessesFn({ signal: opts.signal, offline, skipCacheWrite: true }) : Promise.resolve({ harnesses: [] }),
    selected.has('utilities') ? scanUtilitiesFn({ probeVersions: false, signal: opts.signal, offline, skipCacheWrite: true, registry: reg }) : Promise.resolve([]),
    selected.has('apps') ? scanDesktopFn({ signal: opts.signal, registryApps: reg?.apps || reg?.desktopApps }) : Promise.resolve({ apps: [], installed: [] }),
    selected.has('mcps') || selected.has('skills') || selected.has('lsps') || selected.has('harnesses')
      ? scanEcosystemFn({ signal: opts.signal, offline, skipCacheWrite: true, homeDir: targetRoots.homeDir, env })
      : Promise.resolve({ mcpServers: [], skills: [], lsps: [], configs: [] }),
  ]);

  const installedHarnesses = new Map((Array.isArray(harnessRes?.harnesses) ? harnessRes.harnesses : []).filter((h) => h?.installed).map((h) => [String(h.id || '').toLowerCase(), h]));
  const installedUtilities = new Map((Array.isArray(utilitiesRes) ? utilitiesRes : []).filter((u) => u?.installed).map((u) => [String(u.id || '').toLowerCase(), u]));
  const installedLsps = new Map((Array.isArray(ecoRes?.lsps) ? ecoRes.lsps : []).filter((l) => l?.installed).map((l) => [String(l.id || '').toLowerCase(), l]));
  const rawApps = Array.isArray(desktopRes?.installed) ? desktopRes.installed : Array.isArray(desktopRes?.apps) ? desktopRes.apps.filter((a) => a?.installed) : [];
  const installedApps = new Map(rawApps.map((a) => [String(a.id || '').toLowerCase(), a]));

  const translateCtx = {
    platform: targetPlatform, isWsl: targetIsWsl, brewCmd: opts.brewCmd, hasBrew: opts.hasBrew,
    nativePackageManager: opts.nativePackageManager, env, registry: reg,
    allowUnverifiedNpm: Boolean(opts.allowUnverifiedNpm),
  };
  const harnesses = planToolList(payload.inventory?.harnesses, 'harness', installedHarnesses, 'harnesses', selected, translateCtx);
  const utilities = planToolList(payload.inventory?.utilities, 'utility', installedUtilities, 'utilities', selected, translateCtx);
  const lsps = planToolList(payload.inventory?.lsps, 'lsp', installedLsps, 'lsps', selected, translateCtx).map((l, idx) => ({
    ...l,
    configuredIn: Array.isArray(payload.inventory?.lsps?.[idx]?.configuredIn) ? payload.inventory.lsps[idx].configuredIn : [],
  }));
  const apps = planToolList(payload.inventory?.apps, 'app', installedApps, 'apps', selected, translateCtx);

  const { mcps, skills } = planMcpAndSkills(payload, ecoRes, selected, env);
  const allowedStatuslinePaths = new Set(
    (Array.isArray(payload.inventory?.statuslines) ? payload.inventory.statuslines : [])
      .map((st) => st?.scriptLogicalPath)
      .filter((s) => typeof s === 'string' && s.length > 0)
  );
  const files = planTargetFiles(payload.files, selected, targetPlatform, payload.source?.roots || {}, targetRoots, {
    force: Boolean(opts.force),
    redacted: Boolean(payload.redacted),
    allowedStatuslinePaths,
  });
  const statuslines = selected.has('statuslines')
    ? (Array.isArray(payload.inventory?.statuslines) ? payload.inventory.statuslines : []).map((st) => ({ ...st, selected: true }))
    : [];
  const hmSettings = selected.has('settings') ? payload.inventory?.hmSettings || null : null;
  const existingAuthHarnesses = (Array.isArray(ecoRes?.configs) ? ecoRes.configs : [])
    .filter((c) => c?.hasAuth)
    .map((c) => String(c.id || '').toLowerCase());

  const summary = {
    sourcePlatform: payload.source?.platform || 'unknown',
    targetPlatform,
    targetIsWsl,
    profile: payload.profile || 'gold',
    redacted: Boolean(payload.redacted),
    selectedCategories: filter.selected,
    toolsToInstall: [...harnesses, ...utilities, ...lsps, ...apps].filter((x) => x.status === 'install').length,
    manualTools: [...harnesses, ...utilities, ...lsps, ...apps].filter((x) => x.status === 'manual').length,
    mcpsToWire: mcps.filter((m) => m.status === 'add').length,
    customSkills: skills.custom.length,
    filesToWrite: files.filter((f) => f.status === 'create' || f.status === 'update').length,
    filesIdentical: files.filter((f) => f.status === 'identical').length,
    filesSkippedOs: files.filter((f) => f.status === 'os-skipped').length,
    statuslines: statuslines.length,
  };

  return {
    profile: payload.profile || 'gold',
    redacted: Boolean(payload.redacted),
    source: payload.source || {},
    target: { platform: targetPlatform, isWsl: targetIsWsl, roots: targetRoots, existingAuthHarnesses: [...new Set(existingAuthHarnesses)] },
    selectedCategories: filter.selected,
    harnesses, utilities, lsps, apps, mcps, skills, statuslines, hmSettings, files, summary,
  };
}
