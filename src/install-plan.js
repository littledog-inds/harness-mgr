// Ordered prerequisite install plans (#681), shared by `hm install` and the TUI Discover tab:
// resolve the full cycle-safe chain of missing toolchain prerequisites up front, show it as one
// numbered plan, then run the steps in order. Each finished prerequisite is checked on disk and its
// bin directory goes on the PATH of every later step, so step 2 needs no shell restart.

import path from 'node:path';
import { IS_WIN } from './platform.js';
import {
  collectMissingInstallPrerequisites,
  getPathEnvKey,
  getPathEnvValue,
  normalizeInstallCommandName,
  parsePathDirs,
  prependDirToEnvPath,
  resolveInstalledPrerequisiteTarget,
} from './discover.js';

export { listInstallRequirements, formatRequirementStatus } from './discover.js';
import { formatPathRemediation } from './cli/install-verify.js';

/**
 * @typedef {{ role: 'prereq'|'target', id: string, name: string, tool: string|null, installAction: any, item: any, prereq: any|null }} InstallPlanStep
 * @typedef {{ target: any, steps: InstallPlanStep[], prereqs: any[], blocked: any|null }} InstallPlan
 */

function detectOpts(opts) {
  return {
    ...(opts.registry ? { registry: opts.registry } : {}),
    ...(typeof opts.platform === 'string' ? { platform: opts.platform } : {}),
    ...(opts.brewCmd !== undefined ? { brewCmd: opts.brewCmd } : {}),
    ...(opts.hasBrew !== undefined ? { hasBrew: opts.hasBrew } : {}),
    ...(opts.nativePackageManager !== undefined ? { nativePackageManager: opts.nativePackageManager } : {}),
    ...(typeof opts.isCommandAvailable === 'function' ? { isCommandAvailable: opts.isCommandAvailable } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(typeof opts.isWin === 'boolean' ? { isWin: opts.isWin } : {}),
    ...(opts.fs ? { fs: opts.fs } : {}),
    ...(typeof opts.detect === 'function' ? { detect: opts.detect } : {}),
  };
}

/**
 * Plan an install of `target`: every missing prerequisite in dependency order (deepest first),
 * then the target. `blocked` is the first prerequisite hm cannot install automatically.
 * @param {any} target Discover item with `defaultInstall`
 * @param {any} [opts] registry/platform/brewCmd/hasBrew/isCommandAvailable/env/isWin/fs/detect
 * @returns {InstallPlan}
 */
export function buildInstallPlan(target, opts = {}) {
  const prereqs = collectMissingInstallPrerequisites(target?.defaultInstall, {
    ...detectOpts(opts),
    targetId: target?.id,
  });
  const blocked = prereqs.find((p) => !p.canAutoInstall || !p.installAction?.cmd) || null;
  /** @type {InstallPlanStep[]} */
  const steps = prereqs.map((p) => ({
    role: 'prereq',
    id: p.catalogId,
    name: p.name,
    tool: p.tool,
    installAction: p.installAction,
    item: { ...(p.entry || { id: p.catalogId, name: p.name }), discoverKind: 'utility', defaultInstall: p.installAction },
    prereq: p,
  }));
  steps.push({
    role: 'target',
    id: String(target?.id || ''),
    name: String(target?.name || target?.id || ''),
    tool: normalizeInstallCommandName(target?.defaultInstall?.cmd) || null,
    installAction: target?.defaultInstall || null,
    item: target,
    prereq: null,
  });
  return { target, steps, prereqs, blocked };
}

/**
 * Name of the plan step that needs `prereq` directly (the next step: a prerequisite or the target).
 * @param {InstallPlan} plan
 * @param {any} prereq a `plan.prereqs` entry
 */
export function getPlanDependent(plan, prereq) {
  const i = plan.prereqs.indexOf(prereq);
  const next = plan.steps[i + 1];
  return next ? next.name : String(plan.target?.name || plan.target?.id || '');
}

/**
 * Numbered plan lines. `clean` sanitizes catalog text for the terminal.
 * @param {InstallPlan} plan
 * @param {{ clean?: (v: any) => string }} [opts]
 */
export function formatInstallPlan(plan, { clean = (v) => String(v ?? '') } = {}) {
  const n = plan.steps.length;
  const labels = plan.steps.map((s) => `${clean(s.name)} (${clean(s.id)})`);
  const width = Math.max(...labels.map((l) => l.length));
  return [
    `Install plan (${n} step${n === 1 ? '' : 's'}):`,
    ...plan.steps.map(
      (s, i) =>
        `  ${i + 1}. [${s.role}] ${labels[i].padEnd(width)}  via ${clean(s.installAction?.label || s.installAction?.cmd || 'manual install')}`
    ),
  ];
}

/** Plan as JSON-safe data for `--json` output. */
export function serializeInstallPlan(plan) {
  return plan.steps.map((s, i) => ({
    step: i + 1,
    role: s.role,
    id: s.id,
    name: s.name,
    command: s.installAction?.label || null,
  }));
}

function sameDir(a, b, isWin) {
  const norm = (d) => (isWin ? String(d).replace(/[\\/]+$/, '').toLowerCase() : String(d).replace(/\/+$/, ''));
  return norm(a) === norm(b);
}

function dirOf(exe) {
  return exe.includes('\\') && !exe.includes('/') ? path.win32.dirname(exe) : path.dirname(exe);
}

/**
 * Run the prerequisite steps of `plan` in order, then prepare the target for its own step.
 * After each step the prerequisite's executable must exist on disk (#628 check); its bin directory
 * goes on the PATH of every later step and a bare `cargo`/`go`/… command becomes the resolved path.
 * A failed, cancelled, or unverifiable step stops the plan before the next step starts.
 * @param {InstallPlan} plan
 * @param {{
 *   runStep: (item: any, ctx: { env: any, step: InstallPlanStep, index: number, total: number }) => Promise<any>,
 *   onLine?: (line: string, isErr?: boolean) => void,
 *   env?: Record<string, string|undefined>,
 *   signal?: AbortSignal|null,
 *   isWin?: boolean,
 *   resolveOpts?: object,
 *   resolveTarget?: typeof resolveInstalledPrerequisiteTarget,
 *   persistPath?: boolean,
 * }} opts `persistPath` also prepends the new bin dirs to `env` itself (the hm process PATH).
 */
export async function runInstallPlanPrerequisites(plan, opts) {
  const { runStep, onLine = () => {}, signal = null, resolveOpts = {} } = opts;
  const resolveTarget = typeof opts.resolveTarget === 'function' ? opts.resolveTarget : resolveInstalledPrerequisiteTarget;
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const baseEnv = opts.env || process.env;
  const steps = plan.steps.filter((s) => s.role === 'prereq');
  const total = plan.steps.length;
  const installed = [];
  const pendingShellDirs = [];
  const targetId = String(plan.target?.id || plan.target?.name || 'target');
  if (steps.length === 0) return { ok: true, target: plan.target, env: undefined, installed, pendingShellDirs };

  const originalDirs = parsePathDirs(getPathEnvValue(baseEnv, isWin), isWin);
  let runEnv = baseEnv;
  let item = steps[0].item;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    onLine(`=== Step ${i + 1}/${total}: Installing prerequisite ${step.name} (${step.id}) ===`, false);
    const res = await runStep(item, { env: runEnv, step, index: i, total });
    if (signal?.aborted || res?.cancelled) return { ok: false, cancelled: true, installed, result: res };
    if (!res?.ok) {
      return {
        ok: false,
        code: 'PREREQUISITE_INSTALL_FAILED',
        failedStep: step,
        stepIndex: i,
        result: res,
        installed,
        message: `Step ${i + 1}/${total} failed: prerequisite ${step.name} (${step.id}) did not install. The remaining steps did not run.`,
      };
    }
    const isLast = i === steps.length - 1;
    const nextItem = isLast ? plan.target : steps[i + 1].item;
    const prepared = resolveTarget(nextItem, step.prereq, { ...resolveOpts, env: runEnv, isWin });
    if (!prepared?.resolved) {
      return {
        ok: false,
        code: 'PREREQUISITE_RESTART_REQUIRED',
        restartRequired: true,
        failedStep: step,
        // The step's installer did run; only its executable is not visible yet.
        installed: [...installed, step.id],
        message:
          (isLast && prepared?.message) ||
          `Installed prerequisite ${step.name}, but '${step.tool}' is not yet visible in this shell's PATH. Restart your terminal and run 'hm install ${targetId}'.`,
      };
    }
    installed.push(step.id);
    item = prepared.target || nextItem;
    if (prepared.env) runEnv = prepared.env;
    const binDir = prepared.binDir || (prepared.executablePath ? dirOf(prepared.executablePath) : null);
    if (binDir && !originalDirs.some((d) => sameDir(d, binDir, isWin)) && !pendingShellDirs.some((d) => sameDir(d, binDir, isWin))) {
      pendingShellDirs.push(binDir);
      onLine(`Added ${binDir} to PATH for the next steps.`, false);
    }
  }
  if (opts.persistPath) {
    const key = getPathEnvKey(baseEnv, isWin);
    for (const dir of pendingShellDirs) baseEnv[key] = prependDirToEnvPath(baseEnv, dir, isWin)[key];
  }
  return { ok: true, target: item, env: runEnv, installed, pendingShellDirs };
}

/**
 * Hint lines for bin dirs that hm added to this install's PATH but the user's shell does not have yet.
 * @param {string[]} dirs
 * @param {boolean} [isWin]
 */
export function formatPendingShellPathHints(dirs, isWin = IS_WIN) {
  return (dirs || []).map(
    (dir) => `${dir} is not on your shell's PATH yet (hm added it for this install only). ${formatPathRemediation(dir, isWin)}`
  );
}
