// Doctor: `hm rules sync` managed-file drift and dangling top-level instruction symlinks (#634).

import path from 'node:path';
import { fixableInstructionLink } from './dangling-links.js';
import { getCodexHome, normalizeFsPath } from '../platform.js';
import { lstatSafe, realpathSafe } from '../fs-safe.js';
import { resolveLocalPathSafe } from '../ecosystem/shared.js';
import { isRemoteOrWslUncPathLocal, resolveEnvOverrideDir } from './helpers.js';
import { RULES_SYNC_TARGETS, renderRulesTargetContent } from '../sync/rules-sync.js';
import { inspectManagedRulesDrift } from '../sync/rules-managed.js';

const TOP_LEVEL_INSTRUCTION_NAMES = Object.freeze(['CLAUDE.md', 'AGENTS.md', 'GEMINI.md']);

const HARNESS_BY_NAME = Object.freeze({ 'CLAUDE.md': 'claude', 'AGENTS.md': 'codex', 'GEMINI.md': 'gemini' });

/**
 * True when `p` is a symlink whose target is missing, loops, or crosses a non-directory. The chain is
 * walked with readlink, never stat, so a hop to an SMB/WSL share is not followed (it is not
 * reported either). A target that exists but cannot be read (`EACCES`, `EPERM`) is not broken.
 */
function isDanglingSymlink(p) {
  if (isRemoteOrWslUncPathLocal(p)) return false;
  // lstat follows parent junctions: resolve the parent locally first, so a parent redirected to a
  // share is refused before the leaf is touched.
  const parent = resolveLocalPathSafe(path.dirname(p), { rejectProtectedAuth: false });
  if (!parent.ok || !parent.isDirectory || !parent.path) return false;
  const leaf = path.join(parent.path, path.basename(p));
  const lst = lstatSafe(leaf);
  if (!lst || !lst.isSymbolicLink()) return false;
  const res = resolveLocalPathSafe(leaf, { rejectProtectedAuth: false });
  return !res.ok && (res.reason === 'broken-symlink' || res.reason === 'loop');
}

/**
 * Home-level instruction files each harness loads at startup. Codex reads `AGENTS.md` from
 * `CODEX_HOME` when it is set.
 *
 * @param {any} opts
 * @param {string | null} homeDir
 */
function homeInstructionFiles(opts, homeDir) {
  /** @type {Array<{ filePath: string, harness: string }>} */
  const out = [];
  if (homeDir) out.push({ filePath: path.join(homeDir, '.claude', 'CLAUDE.md'), harness: 'claude' });
  // Workspace-only mode (no homeDir, not the default home) never falls back to ambient CODEX_HOME.
  const codexEnvOpts = !homeDir && !opts?._isDefaultHomeDir ? { ...opts, homeDir: null } : opts;
  const rawCodexHome = resolveEnvOverrideDir(opts?.codexHome, 'CODEX_HOME', codexEnvOpts, '');
  // Same resolution as Codex itself (`~/` expands against the home dir).
  const codexHome = homeDir || rawCodexHome ? getCodexHome(homeDir, { CODEX_HOME: rawCodexHome || '' }) : null;
  if (codexHome && !isRemoteOrWslUncPathLocal(codexHome)) out.push({ filePath: path.join(codexHome, 'AGENTS.md'), harness: 'codex' });
  if (homeDir) out.push({ filePath: path.join(homeDir, '.gemini', 'GEMINI.md'), harness: 'gemini' });
  return out;
}

/**
 * Repair advice for a dangling link. A workspace `AGENTS.md` is the default `hm rules sync` source, so
 * sync cannot recreate it: the canonical file itself must come back.
 *
 * @param {{ workspace: boolean }} cand
 * @param {string} name
 * @param {{ arg: string, note: string }} [cwdHint]
 */
function danglingRepair(cand, name, cwdHint = { arg: '', note: '' }) {
  if (cand.workspace && name === 'AGENTS.md') {
    return `It is the canonical rules source, so \`hm rules sync\` cannot recreate it: restore the file or relink it to the existing canonical file. To sync from another file instead, remove the link and run \`hm rules sync${cwdHint.arg} --source <path>\`.${cwdHint.note}`;
  }
  const tip = 'Remove it or relink it to the canonical file (for example `AGENTS.md`).';
  return cand.workspace
    ? `${tip} To have hm write a managed copy instead, remove the link first, then run \`hm rules sync${cwdHint.arg}\`.${cwdHint.note}`
    : tip;
}

/**
 * Flag dangling top-level `CLAUDE.md`, `AGENTS.md`, and `GEMINI.md` symlinks in the workspace and
 * the home-level copies (`~/.claude/CLAUDE.md`, `$CODEX_HOME/AGENTS.md` or `~/.codex/AGENTS.md`,
 * `~/.gemini/GEMINI.md`). The harness silently loads no instructions from a broken link. Never
 * reads the link target.
 *
 * @param {{ pushItem: (item: any) => void, cwd: string | null, homeDir: string | null, opts?: any }} c
 */
export function checkDanglingTopLevelInstructionSymlinks(c) {
  const { pushItem, cwd, homeDir } = c;
  const cwdHint = buildCwdRepairHint(cwd, c.opts?.processCwd);
  /** @type {Array<{ filePath: string, harness: string, workspace: boolean }>} */
  const candidates = [];
  if (cwd) {
    for (const name of TOP_LEVEL_INSTRUCTION_NAMES) {
      candidates.push({ filePath: path.join(cwd, name), harness: HARNESS_BY_NAME[name], workspace: true });
    }
  }
  for (const f of homeInstructionFiles(c.opts || {}, homeDir)) candidates.push({ ...f, workspace: false });
  for (const cand of candidates) {
    if (!isDanglingSymlink(cand.filePath)) continue;
    const realParent = realpathSafe(path.dirname(cand.filePath));
    const canonicalLinkPath = realParent ? path.join(realParent, path.basename(cand.filePath)) : cand.filePath;
    const name = path.basename(cand.filePath);
    pushItem({
      key: `instruction-hygiene:dangling-symlink:${normalizeFsPath(canonicalLinkPath)}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `Dangling instruction symlink: ${name}`,
      subtitle: 'broken symlink',
      // `hm rules sync` refuses to write through a symlink, so it is only a next step once the link is gone.
      detail: `${cand.filePath} is a dangling symlink whose target no longer exists, so the harness loads no instructions from it. ${danglingRepair(cand, name, cwdHint)}`,
      harness: cand.harness,
      path: cand.filePath,
      danglingInstructionLink: cand.workspace && fixableInstructionLink(cand.filePath, { cwd, homeDir }),
      sizeBytes: 0,
      actions: ['open-config'],
    });
  }
}

/**
 * A source path that is safe to paste unquoted into POSIX shells, PowerShell, and cmd.exe. Anything
 * else is shown as data, and the command gets a `<path>` placeholder instead.
 */
function isShellSafePath(value) {
  return /^[A-Za-z0-9._/-]+$/.test(value) && !value.startsWith('-');
}

/**
 * Build a shell-safe `--cwd` argument (or `<dir>` placeholder + unquoted data note) when Doctor
 * inspects a workspace other than the current working directory (#747).
 *
 * @param {string | null} cwd
 * @param {string | null | undefined} [processCwd]
 * @returns {{ arg: string, note: string }}
 */
function buildCwdRepairHint(cwd, processCwd) {
  if (!cwd) return { arg: '', note: '' };
  let curDir = typeof processCwd === 'string' && processCwd.trim() ? processCwd : null;
  if (!curDir) {
    try {
      curDir = process.cwd();
    } catch {
      curDir = null;
    }
  }
  const resolvedCwd = path.resolve(cwd);
  const realCwd = realpathSafe(resolvedCwd) || resolvedCwd;
  let realCur = null;
  if (curDir) {
    const resolvedCur = path.resolve(curDir);
    realCur = realpathSafe(resolvedCur) || resolvedCur;
    if (normalizeFsPath(realCwd) === normalizeFsPath(realCur)) {
      return { arg: '', note: '' };
    }
  }
  // Prefer the absolute path when shell-safe so the command works from any terminal or bug report.
  if (isShellSafePath(resolvedCwd)) {
    return { arg: ` --cwd ${resolvedCwd}`, note: '' };
  }
  if (realCur) {
    const rel = path.relative(realCur, realCwd);
    const relPosix = path.sep === '\\' ? rel.split('\\').join('/') : rel;
    if (
      relPosix &&
      !path.isAbsolute(rel) &&
      !rel.includes(':') &&
      !/^(?:\.\.\/){3,}/.test(relPosix) &&
      isShellSafePath(relPosix)
    ) {
      return { arg: ` --cwd ${relPosix}`, note: '' };
    }
  }
  const cleanCwd = resolvedCwd.replace(/[\u0000-\u001f\u007f]/g, '');
  return {
    arg: ' --cwd <dir>',
    note: ` <dir> is the inspected workspace, shown unquoted; quote it for your shell: ${cleanCwd}`,
  };
}

const HARNESS_BY_TARGET = Object.freeze({
  claude: 'claude',
  gemini: 'gemini',
  codex: 'codex',
  opencode: 'opencode',
  copilot: 'copilot',
  cursor: 'cursor',
});

/**
 * Report workspace rules files written by `hm rules sync` that drifted from their recorded
 * baseline, went missing, or fell behind the canonical source.
 *
 * @param {{ pushItem: (item: any) => void, cwd: string | null, opts?: any }} c
 * @param {{ syncBaselinesPath?: string, syncConfigDir?: string, processCwd?: string }} [opts]
 */
export function checkManagedRulesDrift(c, opts = {}) {
  const { pushItem, cwd } = c;
  if (!cwd) return;
  // An isolated (non-default) home must not read the ambient HM_CONFIG_DIR / home baseline store.
  const isolated = Boolean(c.opts && c.opts.homeDir !== undefined && !c.opts._isDefaultHomeDir);
  if (isolated && !opts.syncBaselinesPath && !opts.syncConfigDir) return;
  let records;
  try {
    records = inspectManagedRulesDrift({
      projectRoot: cwd,
      knownTargets: RULES_SYNC_TARGETS,
      render: renderRulesTargetContent,
      baselinesPath: opts.syncBaselinesPath,
      configDir: opts.syncConfigDir,
    });
  } catch {
    return;
  }
  const cwdHint = buildCwdRepairHint(cwd, opts.processCwd ?? c.opts?.processCwd);
  for (const r of records) {
    const source = r.sourceRelPath || 'the canonical source';
    // Repair commands name the inspected workspace (when non-current), the recorded source, and
    // the exact target, so a pull/overwrite never lands in the wrong project or default AGENTS.md.
    const customSource = Boolean(r.sourceRelPath && r.sourceRelPath !== 'AGENTS.md');
    const safeSource = customSource && isShellSafePath(/** @type {string} */ (r.sourceRelPath));
    const sourceArg = customSource ? ` --source ${safeSource ? r.sourceRelPath : '<path>'}` : '';
    // The real path is data, never a pre-quoted argument: shells expand `$VAR` even inside quotes.
    const sourceNote =
      customSource && !safeSource
        ? ` <path> is the recorded source file, shown unquoted; quote it for your shell: ${String(r.sourceRelPath).replace(/[\u0000-\u001f\u007f]/g, '')}`
        : '';
    const notes = `${cwdHint.note}${sourceNote}`;
    const cmd = (extra) => `\`hm rules sync${cwdHint.arg}${sourceArg} --targets ${r.targetId}${extra}\``;
    const base = {
      key: `instruction-hygiene:rules-sync-${r.state}:${normalizeFsPath(r.absPath)}`,
      kind: 'instruction-hygiene',
      harness: HARNESS_BY_TARGET[r.targetId] || null,
      path: r.absPath,
      sizeBytes: 0,
      actions: r.state === 'missing' ? ['open-config'] : ['preview', 'open-config'],
    };
    if (r.state === 'drift') {
      pushItem({
        ...base,
        severity: 'warn',
        title: `Managed rule file drifted: ${r.relPath}`,
        subtitle: 'edited since last sync',
        detail: r.sourceRelPath
          ? `${r.absPath} (${r.label}) was edited after the last \`hm rules sync\` from ${source}, so the next sync stops with a drift conflict. Run ${cmd(' --dry-run')} to review it, then ${cmd(' --on-drift pull')} to keep the edit in ${source}, ${cmd(' --on-drift overwrite')} to restore the managed copy, or ${cmd(' --on-drift keep-local')}.${notes}`
          : `${r.absPath} (${r.label}) was edited after the last \`hm rules sync\`, and its recorded source is outside this project. Review the edit, then re-run \`hm rules sync${cwdHint.arg} --source <path> --targets ${r.targetId} --dry-run\` with the source you synced from.${cwdHint.note}`,
      });
    } else if (r.state === 'missing') {
      pushItem({
        ...base,
        severity: 'warn',
        title: `Managed rule file missing: ${r.relPath}`,
        subtitle: 'deleted since last sync',
        detail: `${r.absPath} (${r.label}) was written by \`hm rules sync\` from ${source} but no longer exists. Run ${cmd('')} to recreate it. If you no longer use ${r.label}, run \`hm rules sync${cwdHint.arg}${sourceArg} --prune --targets <list>\` naming only the harnesses you keep, so hm stops managing it.${notes}`,
      });
    } else {
      pushItem({
        ...base,
        severity: 'info',
        title: `Managed rule file out of date: ${r.relPath}`,
        subtitle: 'source changed',
        detail: `${source} changed after the last \`hm rules sync\`, so ${r.absPath} (${r.label}) no longer matches it. Run ${cmd('')} to update it.${notes}`,
      });
    }
  }
}
