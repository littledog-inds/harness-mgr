// @ts-check
// Staged execution engine for `hm clone` (#664):
// Stage 0: Pre-clone #259 CAS backup -> Stage 1: Tools install (#628 verify) -> Stage 2: Skills (#617)
// -> Stage 3: MCP (#613) & LSP (#631) -> Stage 4: Configs/Rules/Hooks/Settings/Statuslines/Shells -> Stage 5: Doctor & Checklist.

import fs from 'node:fs';
import path from 'node:path';
import { snapshotBeforeMutation } from '../auto-backup.js';
import { validateAncestorsNoSymlinkEscape } from '../backup-export-helpers.js';
import { isProtectedBackupAuthPath } from '../backup-path-rules.js';
import { saveConfigSafe } from '../config.js';
import { verifyInstalledTarget } from '../cli/install-verify.js';
import { runDoctorDiagnostics } from '../doctor/diagnostics.js';
import { writeFileAtomic } from '../fs-safe.js';
import { installDiscoverHarness } from '../updater.js';
import {
  HARNESS_STATUSLINE_TARGETS,
  applyCloneLsps,
  applyCloneMcps,
  applyCloneSkills,
  applyCloneStatuslinePatches,
  buildPostCloneChecklist,
} from './apply-helpers.js';
import { resolveLogicalPath } from './paths.js';
import { findCatalogEntryForTool } from './translate.js';

/**
 * Collect all existing target paths that `applyClonePlan` may modify so Stage 0 takes one #259 backup.
 * Covers files, MCP configs, statusline targets, skills lock/custom files, and `config.json`.
 *
 * @param {any} plan
 * @returns {string[]}
 */
export function collectPreCloneBackupTargets(plan) {
  const targets = new Set();
  const addIfExists = (p) => {
    if (p && !isProtectedBackupAuthPath(p) && fs.existsSync(p)) {
      targets.add(path.resolve(p));
    }
  };
  for (const f of plan.files || []) {
    if (f.selected && f.targetPath) addIfExists(f.targetPath);
  }
  const roots = plan.target?.roots;
  if (roots) {
    if ((plan.mcps || []).some((m) => m.selected)) {
      for (const p of [
        path.join(roots.homeDir, '.claude.json'),
        path.join(roots.codexHome, 'config.toml'),
        path.join(roots.homeDir, '.gemini', 'settings.json'),
        path.join(roots.homeDir, '.cursor', 'mcp.json'),
        path.join(roots.xdgConfigHome, 'opencode', 'opencode.json'),
      ]) {
        addIfExists(p);
      }
      for (const m of plan.mcps || []) {
        if (m.selected && m.configLogicalPath) {
          const r = resolveLogicalPath(m.configLogicalPath, roots);
          if (r.ok) addIfExists(r.targetPath);
        }
      }
    }
    if ((plan.statuslines || []).some((s) => s.selected)) {
      for (const st of plan.statuslines || []) {
        if (!st.selected) continue;
        if (st.scope && String(st.scope).toLowerCase() !== 'global') continue;
        const harnessKey = String(st.harness || '').toLowerCase();
        const fixedLogical = HARNESS_STATUSLINE_TARGETS[/** @type {keyof typeof HARNESS_STATUSLINE_TARGETS} */ (harnessKey)];
        for (const lp of [st.configLogicalPath, fixedLogical]) {
          if (!lp) continue;
          const r = resolveLogicalPath(lp, roots);
          if (r.ok) addIfExists(r.targetPath);
        }
      }
    }
    if ((plan.selectedCategories || []).includes('skills') && plan.skills) {
      addIfExists(path.join(roots.homeDir, '.agents', '.skill-lock.json'));
      for (const sk of plan.skills.custom || []) {
        if (!sk?.name || /[\\/]|\.\./.test(sk.name)) continue;
        const skDir = path.join(roots.homeDir, '.agents', 'skills', sk.name);
        for (const sf of sk.files || []) {
          if (typeof sf?.relPath === 'string' && !sf.relPath.includes('..')) {
            addIfExists(path.join(skDir, ...sf.relPath.split('/')));
          }
        }
      }
    }
    if ((plan.selectedCategories || []).includes('settings') && plan.hmSettings) {
      addIfExists(path.join(roots.configDir, 'config.json'));
    }
  }
  return [...targets];
}

/**
 * Write a single planned file atomically (0o600, or 0o700 for scripts) after verifying
 * no protected auth path and no symlinked ancestor escape.
 *
 * @param {any} fileItem
 * @feature config-writes
 * @boundary Atomically restores a rebased setup file after checking auth exclusions and verifying no symlinked ancestor escape.
 */
function writePlannedFileSafe(fileItem) {
  if (isProtectedBackupAuthPath(fileItem.targetPath)) {
    return { ok: false, status: 'auth-blocked', error: 'Protected auth path refused.' };
  }
  fs.mkdirSync(fileItem.rootDir, { recursive: true });
  const realRoot = fs.realpathSync(fileItem.rootDir);
  const relFromRoot = path.relative(path.resolve(fileItem.rootDir), path.resolve(fileItem.targetPath));
  if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    return { ok: false, status: 'blocked', error: 'Target path escapes root directory.' };
  }
  const resolvedTargetPath = path.join(realRoot, relFromRoot);
  const anc = validateAncestorsNoSymlinkEscape(path.dirname(resolvedTargetPath), realRoot);
  if (!anc.ok) {
    return { ok: false, status: 'blocked', error: anc.error };
  }
  if (fileItem.symlinkOverride) {
    try {
      if (fs.lstatSync(resolvedTargetPath).isSymbolicLink()) {
        fs.unlinkSync(resolvedTargetPath);
      }
    } catch {
      // Missing target is safe for create-only write below.
    }
  }
  const isPosixStatuslineScript =
    fileItem.category === 'statuslines' &&
    process.platform !== 'win32' &&
    /\.(?:sh|bash|zsh|fish)$/i.test(fileItem.relPath || '');
  const mode = isPosixStatuslineScript ? 0o700 : 0o600;
  writeFileAtomic(resolvedTargetPath, fileItem.content, {
    expectedHash: fileItem.symlinkOverride ? null : (fileItem.existingSha256 ?? null),
    mode,
    mkdir: true,
    fsync: true,
    tmpPrefix: '.hm-clone-file',
  });
  return { ok: true, status: fileItem.status === 'create' ? 'created' : 'updated' };
}

function applyPlannedFilesAndSettings(plan, { dryRun, roots }) {
  const fileResults = [];
  for (const f of plan.files || []) {
    if (!f.selected || (f.status !== 'create' && f.status !== 'update')) continue;
    if (dryRun) {
      fileResults.push({ logicalPath: f.logicalPath, targetPath: f.targetPath, category: f.category, ok: true, status: 'planned' });
      continue;
    }
    let writeOutcome;
    try {
      writeOutcome = writePlannedFileSafe(f);
    } catch (err) {
      writeOutcome = { ok: false, status: 'error', error: err?.message || String(err) };
    }
    fileResults.push({ logicalPath: f.logicalPath, targetPath: f.targetPath, category: f.category, ...writeOutcome });
  }

  const selectedSet = new Set(plan.selectedCategories || []);
  if (!dryRun && selectedSet.has('settings') && plan.hmSettings && typeof plan.hmSettings === 'object') {
    const portablePatch = {};
    for (const key of ['theme', 'density', 'icons', 'detectDesktopApps', 'autoBackupEnabled']) {
      if (plan.hmSettings[key] !== undefined) portablePatch[key] = plan.hmSettings[key];
    }
    if (Object.keys(portablePatch).length > 0) {
      const cfgSave = saveConfigSafe(portablePatch, { configDir: roots.configDir });
      const errMsg = !cfgSave.ok ? ('error' in cfgSave ? cfgSave.error : null) || 'Failed to merge portable hm settings.' : null;
      fileResults.push({
        logicalPath: '$HM_CONFIG/config.json',
        targetPath: cfgSave.path || path.join(roots.configDir, 'config.json'),
        category: 'settings',
        ok: Boolean(cfgSave.ok),
        status: cfgSave.ok ? 'merged' : 'error',
        ...(errMsg ? { error: errMsg } : {}),
      });
    }
  }

  const statuslinePatches =
    selectedSet.has('statuslines') && !selectedSet.has('configs')
      ? applyCloneStatuslinePatches(plan, { dryRun })
      : [];
  return { fileResults, statuslinePatches };
}

async function runPostCloneDoctorStep({ dryRun, skipDoctor, runDoctorFn, signal, onProgress }) {
  if (dryRun || skipDoctor) return { ok: true, skipped: true, errorCount: 0, warnCount: 0, issues: [] };
  onProgress('Running post-clone hm doctor verification...');
  try {
    const doctorFn = typeof runDoctorFn === 'function' ? runDoctorFn : runDoctorDiagnostics;
    const diag = await Promise.resolve(doctorFn({ offline: true, signal }));
    const rawIssues = Array.isArray(diag?.items) ? diag.items : Array.isArray(diag?.issues) ? diag.issues : [];
    const errors = rawIssues.filter((i) => i?.severity === 'error');
    const warns = rawIssues.filter((i) => i?.severity === 'warn' || i?.severity === 'warning');
    return {
      ok: errors.length === 0,
      skipped: false,
      errorCount: errors.length,
      warnCount: warns.length,
      issues: [...errors, ...warns].slice(0, 20).map((i) => ({
        severity: i.severity,
        code: i.code || i.id || 'issue',
        title: i.title || i.message || '',
      })),
    };
  } catch (err) {
    return { ok: false, skipped: false, errorCount: 1, warnCount: 0, issues: [{ severity: 'error', code: 'DOCTOR_FAILED', title: err?.message || String(err) }] };
  }
}

/**
 * Execute a staged Gold Setup clone plan.
 *
 * @param {any} plan
 * @param {{
 *   dryRun?: boolean,
 *   force?: boolean,
 *   strategy?: string | null,
 *   offline?: boolean,
 *   skipDoctor?: boolean,
 *   signal?: AbortSignal | null,
 *   onProgress?: (msg: string) => void,
 *   createBackupFn?: (action: string, targets: string[], opts?: any) => Promise<{ ok: boolean, backupId?: string | null, error?: string }>,
 *   installToolFn?: (target: any, onLine: Function, opts?: any) => Promise<any>,
 *   verifyToolFn?: (target: any, opts?: any) => Promise<any>,
 *   runDoctorFn?: (opts?: any) => any,
 * }} [opts]
 * @returns {Promise<Record<string, any>>}
 * @feature backup-store
 * @feature config-writes
 * @boundary Executes staged setup clone after taking a mandatory #259 pre-clone CAS backup and running post-clone hm doctor verification.
 */
export async function applyClonePlan(plan, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const roots = plan.target.roots;
  const offline = Boolean(opts.offline);

  const createBackupFn =
    typeof opts.createBackupFn === 'function'
      ? opts.createBackupFn
      : (action, targets, bOpts = {}) => snapshotBeforeMutation(action, targets, bOpts);

  let backupId = null;
  const backupTargets = collectPreCloneBackupTargets(plan);
  if (!dryRun && backupTargets.length > 0) {
    onProgress(`Taking pre-clone backup of ${backupTargets.length} existing file(s)...`);
    const snap = await createBackupFn('clone', backupTargets, {
      homeDir: roots.homeDir,
      configDir: roots.configDir,
      extraAllowedRoots: [roots.codexHome, roots.xdgConfigHome, roots.appData, roots.localAppData, roots.documentsDir].filter(Boolean),
      allowSkipped: true,
      signal: opts.signal,
    });
    if (!snap?.ok) {
      if (!opts.force) {
        return {
          ok: false,
          code: 'PRE_BACKUP_FAILED',
          error: `Aborting clone: pre-clone backup failed (${snap?.error || 'unknown error'}). Pass --force to proceed without backup.`,
          backupId: null,
        };
      }
    } else {
      backupId = snap.backupId || null;
    }
  }

  const backedUpSet = new Set(backupTargets.map((p) => path.resolve(p)));
  const snapshotHelper = async (paths) => {
    if (!paths || paths.length === 0) return backupId;
    const unbacked = [...new Set(paths.map((p) => path.resolve(p)).filter((p) => fs.existsSync(p) && !backedUpSet.has(p)))];
    if (unbacked.length === 0) return backupId;
    const snap = await createBackupFn('clone', unbacked, {
      homeDir: roots.homeDir,
      configDir: roots.configDir,
      extraAllowedRoots: [roots.codexHome, roots.xdgConfigHome, roots.appData, roots.localAppData, roots.documentsDir].filter(Boolean),
      allowSkipped: true,
      signal: opts.signal,
    });
    if (!snap?.ok && !opts.force) {
      throw Object.assign(new Error(`Pre-clone backup failed: ${snap?.error || 'unknown error'}`), {
        code: 'PRE_BACKUP_FAILED',
      });
    }
    for (const p of unbacked) backedUpSet.add(p);
    if (!backupId && snap?.backupId) backupId = snap.backupId;
    return snap?.backupId || backupId;
  };

  // Stage 1: Install missing tools (harnesses, utilities, LSPs, apps)
  const installFn = typeof opts.installToolFn === 'function' ? opts.installToolFn : installDiscoverHarness;
  const verifyFn = typeof opts.verifyToolFn === 'function' ? opts.verifyToolFn : verifyInstalledTarget;
  const installedTools = [];
  const failedTools = [];
  const manualFallbackTools = new Set();

  for (const tool of [...(plan.harnesses || []), ...(plan.utilities || []), ...(plan.lsps || []), ...(plan.apps || [])]) {
    if (!tool.selected || tool.status !== 'install') continue;
    if (dryRun) {
      installedTools.push({ id: tool.id, kind: tool.kind, status: 'planned', manager: tool.translation?.targetManager });
      continue;
    }
    const action = tool.translation?.installAction;
    if (!action?.cmd) {
      manualFallbackTools.add(tool.id);
      continue;
    }
    if (offline && typeof opts.installToolFn !== 'function') {
      manualFallbackTools.add(tool.id);
      failedTools.push({ id: tool.id, kind: tool.kind, error: 'Skipped in --offline mode', offline: true });
      continue;
    }
    onProgress(`Installing ${tool.name} via ${tool.translation?.targetManager}...`);
    const catEntry = findCatalogEntryForTool(tool.id, tool.kind) || {};
    const targetObj = {
      ...catEntry,
      id: tool.id,
      name: tool.name,
      discoverKind: tool.kind === 'harness' ? 'cli' : tool.kind,
      defaultInstall: action,
    };
    try {
      const res = await installFn(targetObj, () => {}, { signal: opts.signal, offline });
      if (res?.ok) {
        const verification = await verifyFn(targetObj, { homeDir: roots.homeDir, platform: roots.platform, signal: opts.signal });
        tool.installedNow = true;
        installedTools.push({
          id: tool.id,
          kind: tool.kind,
          status: 'installed',
          manager: tool.translation?.targetManager,
          verified: verification?.verified ?? null,
        });
      } else {
        failedTools.push({ id: tool.id, kind: tool.kind, error: res?.error || 'install failed' });
      }
    } catch (err) {
      failedTools.push({ id: tool.id, kind: tool.kind, error: err?.message || String(err) });
    }
  }

  // Stage 2: Restore rebased configs, rules, hooks, settings, statuslines, and shell profiles
  // (runs before MCP/LSP wiring so Stage 3 merges into live configs rather than being overwritten)
  const { fileResults, statuslinePatches } = applyPlannedFilesAndSettings(plan, { dryRun, roots });

  // Stage 3: Skills restore & harness linking (#617), then MCP (#613) & LSP (#631) wiring
  let skillsRes = { restoredCustom: [], linkedResults: [], missingCatalogSkills: [] };
  let mcpRes = [];
  let lspRes = [];
  let midBackupError = null;
  const skillBackupAdapter = async (_action, paths) => {
    const id = await snapshotHelper(Array.isArray(paths) ? paths : []);
    return { ok: true, backupId: id };
  };
  try {
    skillsRes = (plan.selectedCategories || []).includes('skills')
      ? await applyCloneSkills(plan, {
          dryRun,
          force: Boolean(opts.force),
          strategy: opts.strategy || null,
          createBackupFn: skillBackupAdapter,
        })
      : { restoredCustom: [], linkedResults: [], missingCatalogSkills: [] };
    mcpRes = (plan.selectedCategories || []).includes('mcps')
      ? await applyCloneMcps(plan, { dryRun, force: Boolean(opts.force), snapshotFn: snapshotHelper })
      : [];
    lspRes = (plan.selectedCategories || []).includes('lsps')
      ? await applyCloneLsps(plan, { dryRun, force: Boolean(opts.force), snapshotFn: snapshotHelper })
      : [];
  } catch (err) {
    midBackupError = { code: err?.code || 'CLONE_STAGE_FAILED', error: err?.message || String(err) };
  }

  // Stage 4: Post-clone `hm doctor` verification
  const doctor = await runPostCloneDoctorStep({
    dryRun,
    skipDoctor: Boolean(opts.skipDoctor),
    runDoctorFn: opts.runDoctorFn,
    signal: opts.signal,
    onProgress,
  });

  const checklist = buildPostCloneChecklist(plan, {
    backupId,
    doctor,
    manualFallbackTools,
    missingCatalogSkills: skillsRes.missingCatalogSkills || [],
  });
  const anyFileFailed = fileResults.some((r) => !r.ok);
  const anyMcpFailed = mcpRes.some((r) => !r.ok);
  const anyLspFailed = lspRes.some((r) => !r.ok);
  const anySkillFailed = (skillsRes.linkedResults || []).some((r) => !r.ok);
  const anyStatuslineFailed = statuslinePatches.some((r) => !r.ok);
  const ok =
    !midBackupError &&
    !anyFileFailed &&
    !anyMcpFailed &&
    !anyLspFailed &&
    !anySkillFailed &&
    !anyStatuslineFailed &&
    failedTools.every((t) => t.offline);

  return {
    ok,
    ...midBackupError,
    dryRun,
    profile: plan.profile,
    backupId,
    installedTools,
    failedTools,
    skills: skillsRes,
    mcps: mcpRes,
    lsps: lspRes,
    files: fileResults,
    statuslinePatches,
    checklist,
  };
}
