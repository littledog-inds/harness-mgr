// @ts-check
// Staged apply helpers for skills (#617), MCP (#613), LSP (#631), statuslines, and post-clone checklist (#664).

import fs from 'node:fs';
import path from 'node:path';
import { validateAncestorsNoSymlinkEscape } from '../backup-export-helpers.js';
import { isProtectedBackupAuthPath } from '../backup-path-rules.js';
import { isPathInsideDir, readRegularFileNoFollowSafe, writeFileAtomic } from '../fs-safe.js';
import { planLspInstall, applyLspInstallPlan } from '../lsp-install.js';
import { applyMcpInstallPlan, planMcpInstall } from '../mcp-install.js';
import { getActiveRegistry } from '../registry.js';
import { applySkillHarnessLinks, planSkillHarnessLinks } from '../skill-install.js';
import { setCodexTomlStatusline, setHermesYamlStatusline, setJsonPath } from '../statusline/native.js';
import { readFileUtf8Safe, writeManagedFileAtomic } from '../sync/drift-store.js';
import { renderMcpTargetContent } from '../sync/mcp-sync.js';
import { sha256Hex } from './bundle.js';
import { rebaseContentPaths, resolveLogicalPath } from './paths.js';

const SAFE_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const HARNESS_MCP_TARGETS = Object.freeze({
  claude: { logicalPath: '$HOME/.claude.json', format: 'claude-json' },
  codex: { logicalPath: '$CODEX_HOME/config.toml', format: 'codex-toml' },
  gemini: { logicalPath: '$HOME/.gemini/settings.json', format: 'gemini-json' },
  cursor: { logicalPath: '$HOME/.cursor/mcp.json', format: 'cursor-json' },
  opencode: { logicalPath: '$XDG_CONFIG/opencode/opencode.json', format: 'opencode-json' },
});

export const HARNESS_STATUSLINE_TARGETS = Object.freeze({
  claude: '$HOME/.claude/settings.json',
  codex: '$CODEX_HOME/config.toml',
  gemini: '$HOME/.gemini/settings.json',
  opencode: '$XDG_CONFIG/opencode/opencode.json',
  hermes: '$HOME/.hermes/config.yaml',
});

const HARNESS_LOGIN_HINTS = Object.freeze({
  claude: 'Run `claude` or `claude login` to authenticate Claude Code.',
  codex: 'Run `codex login` (or set `OPENAI_API_KEY`) to authenticate Codex CLI.',
  gemini: 'Run `gemini` to complete Google OAuth login for Gemini CLI.',
  opencode: 'Run `opencode auth login` to configure provider credentials.',
  hermes: 'Run `hermes auth` to configure Hermes Agent credentials.',
  cursor: 'Sign in inside Cursor IDE / `agent login`.',
  agy: 'Sign in inside Antigravity to authenticate.',
  copilot: 'Run `gh auth login` / `copilot` to authenticate GitHub Copilot CLI.',
});

function mergeSkillLockEntries(homeDir, presentLockEntries) {
  if (presentLockEntries.length === 0) return { updated: false, skipped: false };
  const lockPath = path.join(homeDir, '.agents', '.skill-lock.json');
  const prev = readRegularFileNoFollowSafe(lockPath, { maxBytes: 1024 * 1024 });
  if (prev.status === 'invalid' || prev.status === 'error') {
    return { updated: false, skipped: true, reason: `lock-${prev.status}` };
  }
  if (prev.status === 'ok' && prev.truncated) {
    return { updated: false, skipped: true, reason: 'lock-too-large' };
  }
  let lockObj = { version: 1, skills: /** @type {any} */ ({}) };
  let expectedHash = null;
  if (prev.status === 'ok') {
    expectedHash = sha256Hex(prev.bytes || prev.raw);
    try {
      const parsed = JSON.parse(prev.raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { updated: false, skipped: true, reason: 'lock-invalid-root' };
      }
      lockObj = Array.isArray(parsed.skills)
        ? { ...parsed, skills: [...parsed.skills] }
        : { ...parsed, skills: parsed.skills && typeof parsed.skills === 'object' ? { ...parsed.skills } : {} };
    } catch {
      return { updated: false, skipped: true, reason: 'lock-corrupt-json' };
    }
  }
  if (Array.isArray(lockObj.skills)) {
    const existingNames = new Set(lockObj.skills.map((s) => String(s?.name || '').toLowerCase()).filter(Boolean));
    for (const entry of presentLockEntries) {
      if (!existingNames.has(entry.name.toLowerCase()) && entry.rawEntry && typeof entry.rawEntry === 'object') {
        existingNames.add(entry.name.toLowerCase());
        lockObj.skills.push({ name: entry.name, ...entry.rawEntry });
      }
    }
  } else {
    for (const entry of presentLockEntries) {
      if (!Object.hasOwn(lockObj.skills, entry.name) && entry.rawEntry && typeof entry.rawEntry === 'object') {
        lockObj.skills[entry.name] = entry.rawEntry;
      }
    }
  }
  writeFileAtomic(lockPath, `${JSON.stringify(lockObj, null, 2)}\n`, {
    expectedHash,
    mode: 0o600,
    mkdir: true,
    fsync: true,
    tmpPrefix: '.hm-skill-lock',
  });
  return { updated: true, skipped: false };
}

/**
 * Restore custom local skills into `~/.agents/skills/<name>`, merge `.skill-lock.json`,
 * and link catalog + custom skills into target harnesses (#617).
 *
 * @param {any} plan
 * @param {{ dryRun?: boolean, force?: boolean, strategy?: string | null, createBackupFn?: Function }} opts
 * @feature config-writes
 * @boundary Restores custom local skills into ~/.agents/skills and merges .skill-lock.json atomically (0600) before linking skills into harnesses (#617).
 */
export async function applyCloneSkills(plan, opts = {}) {
  const roots = plan.target.roots;
  const skillsState = plan.skills || {};
  const customSkills = Array.isArray(skillsState.custom) ? skillsState.custom : [];
  const lockEntries = Array.isArray(skillsState.lockEntries) ? skillsState.lockEntries : [];
  const linkedMap = skillsState.linkedHarnesses || {};
  const overrideStrategy = opts.strategy === 'copy' || opts.strategy === 'link' ? opts.strategy : null;
  const restoredCustom = [];
  const linkedResults = [];
  const agentsSkillsRoot = path.join(roots.homeDir, '.agents', 'skills');
  let realSkillsRoot = null;
  if (!opts.dryRun) {
    fs.mkdirSync(agentsSkillsRoot, { recursive: true });
    realSkillsRoot = fs.realpathSync(agentsSkillsRoot);
  }

  for (const sk of customSkills) {
    if (!sk?.selected) continue;
    const name = String(sk.name || '').trim();
    if (!SAFE_SKILL_NAME_RE.test(name) || name.includes('..')) continue;
    const skillDir = path.join(agentsSkillsRoot, name);
    if (!isPathInsideDir(skillDir, agentsSkillsRoot)) continue;
    try {
      if (fs.lstatSync(skillDir).isSymbolicLink()) {
        restoredCustom.push({ name, filesWritten: 0, skipped: 'symlink-dir' });
        continue;
      }
    } catch {
      // Directory does not exist yet; safe to create below.
    }

    let filesWritten = 0;
    let writeErrors = 0;
    for (const sf of Array.isArray(sk.files) ? sk.files : []) {
      const relParts = String(sf.relPath || '').split('/').filter(Boolean);
      if (relParts.length === 0 || relParts.some((p) => p === '.' || p === '..' || p.includes('\\'))) continue;
      const destFile = path.resolve(skillDir, ...relParts);
      if (!isPathInsideDir(destFile, skillDir) || isProtectedBackupAuthPath(destFile)) continue;
      if (!opts.dryRun && realSkillsRoot) {
        const relFromSkills = path.relative(path.resolve(agentsSkillsRoot), destFile);
        const realDest = path.join(realSkillsRoot, relFromSkills);
        const anc = validateAncestorsNoSymlinkEscape(path.dirname(realDest), realSkillsRoot);
        if (!anc.ok) continue;
        const skillFileMode =
          process.platform !== 'win32' &&
          (Number(sf.mode) & 0o100) !== 0 &&
          /\.(?:sh|bash|zsh|fish|py)$/i.test(sf.relPath || '')
            ? 0o700
            : 0o600;
        try {
          writeFileAtomic(realDest, sf.content, { mode: skillFileMode, mkdir: true, fsync: true, tmpPrefix: '.hm-skill' });
        } catch {
          writeErrors++;
          continue;
        }
      }
      filesWritten++;
    }
    restoredCustom.push({ name, filesWritten, ...(writeErrors > 0 ? { writeErrors } : {}) });
  }

  const hasCanonicalSkill = (skillName) => {
    if (!skillName || !SAFE_SKILL_NAME_RE.test(skillName)) return false;
    const skDir = path.join(agentsSkillsRoot, skillName);
    const skMd = path.join(skDir, 'SKILL.md');
    try {
      return !fs.lstatSync(skDir).isSymbolicLink() && fs.lstatSync(skMd).isFile();
    } catch {
      return false;
    }
  };
  const presentLockEntries = [];
  const missingCatalogSkills = [];
  for (const entry of lockEntries) {
    if (!entry?.name || !SAFE_SKILL_NAME_RE.test(entry.name)) continue;
    if (hasCanonicalSkill(entry.name)) {
      presentLockEntries.push(entry);
    } else {
      missingCatalogSkills.push({
        id: entry.name,
        name: entry.name,
        source: entry.source || null,
        repo: entry.repo || null,
      });
    }
  }

  // Merge .skill-lock.json ONLY for skills whose canonical copy is present on disk and target lockfile is readable/missing
  const lockStatus = !opts.dryRun
    ? mergeSkillLockEntries(roots.homeDir, presentLockEntries)
    : { updated: false, skipped: false };

  // Link only skills that have a verified canonical copy in `~/.agents/skills/<name>`
  const allSkillNames = [...new Set([...customSkills.map((s) => s.name), ...presentLockEntries.map((e) => e.name)])].filter(
    (n) => typeof n === 'string' && SAFE_SKILL_NAME_RE.test(n) && hasCanonicalSkill(n)
  );
  for (const skillName of allSkillNames) {
    const linkCfg = linkedMap[skillName];
    const targetHarnesses = Array.isArray(linkCfg?.harnesses) && linkCfg.harnesses.length > 0
      ? linkCfg.harnesses
      : [];
    if (targetHarnesses.length === 0 || opts.dryRun) continue;
    const strategy = overrideStrategy || (linkCfg?.strategy === 'copy' ? 'copy' : 'link');
    const linkPlan = await planSkillHarnessLinks([skillName], targetHarnesses, {
      homeDir: roots.homeDir,
      platform: roots.platform,
      strategy,
    });
    const applied = await applySkillHarnessLinks(linkPlan, {
      force: Boolean(opts.force),
      configDir: roots.configDir,
      ...(opts.createBackupFn ? { createBackup: opts.createBackupFn } : {}),
    });
    linkedResults.push({ name: skillName, ok: applied.ok, targets: applied.skills?.[0]?.targets || [] });
  }

  return { restoredCustom, linkedResults, missingCatalogSkills, lockStatus };
}

/**
 * Wire planned MCP servers into target harness configs (#613) while preserving `${VAR}` placeholders.
 *
 * @param {any} plan
 * @param {{ dryRun?: boolean, force?: boolean, snapshotFn: (paths: string[]) => Promise<string | null> }} opts
 * @feature config-writes
 * @boundary Wires catalog and custom MCP server definitions into user-level harness configs atomically (0600) while preserving ${VAR} env placeholders (#613).
 */
export async function applyCloneMcps(plan, opts) {
  const roots = plan.target.roots;
  const reg = getActiveRegistry({ readOnly: true });
  const catalogMcps = Array.isArray(reg?.mcps) ? reg.mcps : [];
  const results = [];

  for (const mcp of plan.mcps || []) {
    if (!mcp?.selected) continue;
    const catMatch = catalogMcps.find(
      (c) => String(c?.mcpConfig?.serverName || '').toLowerCase() === String(mcp.name || '').toLowerCase()
    );
    if (catMatch && ['claude', 'codex', 'gemini', 'cursor', 'opencode'].includes(mcp.harnessId)) {
      const mcpPlan = planMcpInstall(catMatch, {
        harnessIds: [mcp.harnessId],
        homeDir: roots.homeDir,
        env: { CODEX_HOME: roots.codexHome, XDG_CONFIG_HOME: roots.xdgConfigHome },
        force: Boolean(opts.force),
        platform: roots.platform,
      });
      if (mcpPlan.ok && !opts.dryRun) {
        const applied = await applyMcpInstallPlan(mcpPlan, {
          snapshot: opts.snapshotFn,
          homeDir: roots.homeDir,
          codexHome: roots.codexHome,
          xdgConfigHome: roots.xdgConfigHome,
        });
        results.push({ name: mcp.name, harnessId: mcp.harnessId, ok: applied.ok, status: applied.targets?.[0]?.status || 'added' });
        continue;
      }
    }

    // Custom / non-catalog MCP server definition: always derive path & format from fixed harness map
    const harnessKey = String(mcp.harnessId || '').toLowerCase();
    const fixedTarget = HARNESS_MCP_TARGETS[/** @type {keyof typeof HARNESS_MCP_TARGETS} */ (harnessKey)];
    if (!fixedTarget) {
      results.push({ name: mcp.name, harnessId: mcp.harnessId, ok: false, status: 'blocked' });
      continue;
    }
    const resolved = resolveLogicalPath(fixedTarget.logicalPath, roots);
    if (!resolved.ok || isProtectedBackupAuthPath(resolved.targetPath)) {
      results.push({ name: mcp.name, harnessId: mcp.harnessId, ok: false, status: 'blocked' });
      continue;
    }
    if (opts.dryRun) {
      results.push({ name: mcp.name, harnessId: mcp.harnessId, ok: true, status: 'planned' });
      continue;
    }
    const read = readFileUtf8Safe(resolved.targetPath, { allowSymlink: false });
    if (!read.ok) {
      results.push({ name: mcp.name, harnessId: mcp.harnessId, ok: false, status: 'error', reason: read.error });
      continue;
    }
    const rebasedServer = {
      ...mcp.server,
      ...(typeof mcp.server?.command === 'string'
        ? { command: rebaseContentPaths(mcp.server.command, '', plan.source?.roots, roots) }
        : {}),
      ...(Array.isArray(mcp.server?.args)
        ? {
            args: mcp.server.args.map((a) =>
              typeof a === 'string' ? rebaseContentPaths(a, '', plan.source?.roots, roots) : a
            ),
          }
        : {}),
    };
    const rendered = renderMcpTargetContent(
      /** @type {any} */ ({ id: harnessKey, label: harnessKey, format: fixedTarget.format, relPath: resolved.relPath }),
      read.exists ? read.content : null,
      [rebasedServer]
    );
    if (!rendered.ok || rendered.content === null) {
      results.push({ name: mcp.name, harnessId: mcp.harnessId, ok: false, status: 'error', reason: rendered.error });
      continue;
    }
    const writeRes = writeManagedFileAtomic(resolved.rootDir, resolved.targetPath, rendered.content, {
      expectedHash: read.exists ? read.sha256 : null,
      mode: 0o600,
      tmpPrefix: '.hm-clone-mcp',
    });
    results.push({ name: mcp.name, harnessId: mcp.harnessId, ok: writeRes.ok, status: writeRes.ok ? 'added' : 'error' });
  }
  return results;
}

/**
 * Wire installed/cloned LSPs into target harnesses (#631).
 *
 * @param {any} plan
 * @param {{ dryRun?: boolean, force?: boolean, snapshotFn: (paths: string[]) => Promise<string | null> }} opts
 */
export async function applyCloneLsps(plan, opts) {
  const roots = plan.target.roots;
  const reg = getActiveRegistry({ readOnly: true });
  const catalogLsps = Array.isArray(reg?.lsps) ? reg.lsps : [];
  const results = [];

  for (const lsp of plan.lsps || []) {
    if (lsp.status !== 'present' && !lsp.installedNow) continue;
    const catLsp = catalogLsps.find((c) => String(c?.id || '').toLowerCase() === String(lsp.id || '').toLowerCase());
    if (!catLsp) continue;
    const targets = (Array.isArray(lsp.configuredIn) ? lsp.configuredIn : [])
      .map((s) => String(s || '').toLowerCase().includes('claude') ? 'claude' : String(s || '').toLowerCase().includes('opencode') ? 'opencode' : null)
      .filter(Boolean);
    const harnessIds = [...new Set(targets)];
    if (harnessIds.length === 0 || opts.dryRun) continue;
    const lspPlan = planLspInstall(catLsp, {
      harnessIds,
      homeDir: roots.homeDir,
      platform: roots.platform,
      force: Boolean(opts.force),
    });
    if (lspPlan.ok) {
      const applied = await applyLspInstallPlan(lspPlan, { snapshot: opts.snapshotFn });
      results.push({ id: lsp.id, ok: applied.ok });
    }
  }
  return results;
}

/**
 * Patch harness statusline fields when `--only statuslines` runs without overwriting full harness configs.
 *
 * @param {any} plan
 * @param {{ dryRun?: boolean }} opts
 * @feature config-writes
 * @boundary Patches native statusline keys in harness configs atomically (0600) when --only statuslines runs without overwriting unrelated settings.
 */
export function applyCloneStatuslinePatches(plan, opts = {}) {
  const roots = plan.target.roots;
  const results = [];
  for (const st of plan.statuslines || []) {
    if (!st?.selected) continue;
    if (st.scope && String(st.scope).toLowerCase() !== 'global') continue;
    const harnessKey = String(st.harness || '').toLowerCase();
    const fixedLogical = HARNESS_STATUSLINE_TARGETS[/** @type {keyof typeof HARNESS_STATUSLINE_TARGETS} */ (harnessKey)];
    if (!fixedLogical) continue;
    const resolved = resolveLogicalPath(fixedLogical, roots);
    if (!resolved.ok || isProtectedBackupAuthPath(resolved.targetPath)) continue;
    if (opts.dryRun) {
      results.push({ harness: st.harness, path: resolved.targetPath, ok: true, status: 'planned' });
      continue;
    }
    const read = readFileUtf8Safe(resolved.targetPath, { allowSymlink: false });
    if (!read.ok) continue;
    let nextContent = null;
    const existing = read.exists ? read.content : '';
    if (harnessKey === 'claude' && st.command) {
      const cmd = rebaseContentPaths(st.command, '', plan.source?.roots, roots);
      const patched = setJsonPath(existing || '{}', ['statusLine'], { type: 'command', command: cmd });
      if (patched.ok && typeof patched.content === 'string') nextContent = patched.content;
    } else if (harnessKey === 'codex' && Array.isArray(st.items)) {
      const patched = setCodexTomlStatusline(existing, st.items);
      if (patched.ok && typeof patched.content === 'string') nextContent = patched.content;
    } else if (harnessKey === 'gemini' && Array.isArray(st.items)) {
      const patched = setJsonPath(existing || '{}', ['ui', 'footer', 'items'], st.items);
      if (patched.ok && typeof patched.content === 'string') nextContent = patched.content;
    } else if (harnessKey === 'opencode') {
      const patched = setJsonPath(existing || '{}', ['mini', 'footer'], st.enabled === false ? 'hide' : 'show');
      if (patched.ok && typeof patched.content === 'string') nextContent = patched.content;
    } else if (harnessKey === 'hermes' && Array.isArray(st.items)) {
      const patched = setHermesYamlStatusline(existing, st.items);
      if (patched.ok && typeof patched.content === 'string') nextContent = patched.content;
    }
    if (nextContent !== null) {
      const w = writeManagedFileAtomic(resolved.rootDir, resolved.targetPath, nextContent, {
        expectedHash: read.exists ? read.sha256 : null,
        mode: 0o600,
        tmpPrefix: '.hm-clone-sl',
      });
      results.push({ harness: st.harness, path: resolved.targetPath, ok: w.ok, status: w.ok ? 'patched' : 'error' });
    }
  }
  return results;
}

/**
 * Build the structured Post-Clone Checklist (auth logins, manual desktop apps, MCP env vars, shell notes, doctor, rollback).
 *
 * @param {any} plan
 * @param {any} state
 */
export function buildPostCloneChecklist(plan, state) {
  const existingAuth = new Set(plan.target?.existingAuthHarnesses || []);
  const authLogins = [];
  for (const h of plan.harnesses || []) {
    const id = String(h.id || '').toLowerCase();
    if (!h.selected && h.status !== 'present') continue;
    if (existingAuth.has(id)) continue;
    const hint = HARNESS_LOGIN_HINTS[id];
    if (hint) {
      authLogins.push({ harnessId: id, name: h.name, instruction: hint });
    }
  }

  const manualDesktopApps = [];
  for (const app of [...(plan.apps || []), ...(plan.harnesses || []), ...(plan.utilities || []), ...(plan.lsps || [])]) {
    if (app.status === 'manual' || state.manualFallbackTools?.has(app.id)) {
      manualDesktopApps.push({
        id: app.id,
        name: app.name,
        kind: app.kind,
        reason: app.translation?.manualReason || 'Manual installation required on target OS.',
        homepage: app.translation?.homepage || null,
      });
    }
  }
  for (const sk of state.missingCatalogSkills || []) {
    const installHint = sk.repo ? `npx skills add ${sk.repo}` : `npx skills add ${sk.name}`;
    manualDesktopApps.push({
      id: sk.id,
      name: sk.name,
      kind: 'skill',
      reason: `Catalog skill has no local canonical copy yet; install via \`${installHint}\` then run \`hm skills link\`.`,
      homepage: null,
    });
  }

  /** @type {Map<string, { name: string, servers: Set<string> }>} */
  const envMap = new Map();
  for (const mcp of plan.mcps || []) {
    for (const v of mcp.missingEnvVars || []) {
      if (!envMap.has(v)) envMap.set(v, { name: v, servers: new Set() });
      envMap.get(v).servers.add(mcp.name);
    }
  }
  const requiredMcpEnvVars = [...envMap.values()]
    .map((e) => ({ name: e.name, servers: [...e.servers].sort() }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const shellProfileNotes = [];
  for (const f of plan.files || []) {
    if (f.status === 'os-skipped') {
      shellProfileNotes.push({ type: 'os-skipped', logicalPath: f.logicalPath, note: f.reason });
    } else if (f.status === 'needs-review') {
      shellProfileNotes.push({
        type: 'redacted-review-required',
        logicalPath: f.logicalPath,
        note: f.reason || 'Contains [REDACTED] placeholders; skipped updating existing target file.',
      });
    } else if (
      (f.category === 'shell-profiles' || f.category === 'configs') &&
      plan.redacted &&
      String(f.content || '').includes('[REDACTED]')
    ) {
      shellProfileNotes.push({
        type: 'redacted-secrets',
        logicalPath: f.logicalPath,
        note: 'Contains [REDACTED] placeholders from --redacted export; restore secret env values locally.',
      });
    }
  }

  return {
    authLogins,
    manualDesktopApps,
    requiredMcpEnvVars,
    shellProfileNotes,
    doctor: state.doctor || { ok: true, skipped: true, errorCount: 0, warnCount: 0, issues: [] },
    rollback: {
      backupId: state.backupId || null,
      command: state.backupId ? `hm backup restore ${state.backupId}` : null,
      undoCommand: state.backupId ? 'hm undo' : null,
    },
  };
}
