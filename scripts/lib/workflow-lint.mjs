// GitHub Actions workflow lint for scripts/lint.mjs: actionlint + zizmor --offline.
// Both tools are optional unless --require-workflow-lint / HM_REQUIRE_WORKFLOW_LINT=1.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { buildExternalEnv, resolveExternalTool } from '../external-tool.mjs';

export const WORKFLOW_DIR = path.join('.github', 'workflows');
export const WORKFLOW_LINT_INSTALL_HINT =
  "install with 'brew install actionlint zizmor', 'go install github.com/rhysd/actionlint/cmd/actionlint@latest', or 'pipx install zizmor'";

/**
 * @typedef {{ status: number | null, signal?: string | null, stdout?: string, stderr?: string, error?: Error & { code?: string } }} SpawnLike
 * @typedef {(command: string, args: string[], options: Record<string, unknown>) => SpawnLike} SpawnFn
 * @typedef {{ name: string, ok: boolean, skipped: boolean, skipReason: 'disabled' | 'not-found' | 'no-workflows' | null, version: string | null, errors: string[] }} ToolResult
 */

/**
 * Each tool: version probe args, lint args (given the absolute workflow dir), and spawn cwd.
 * actionlint runs from the repo root so it finds `.github/actionlint.yaml`.
 */
const TOOLS = [
  {
    name: 'actionlint',
    versionArgs: ['-version'],
    lintArgs: () => ['-no-color'],
    cwd: (/** @type {string} */ repoRoot) => repoRoot,
  },
  {
    name: 'zizmor',
    versionArgs: ['--version'],
    lintArgs: (/** @type {string} */ workflowDir) => ['--offline', '--no-progress', '--color', 'never', workflowDir],
    cwd: () => os.tmpdir(),
  },
];

/**
 * @param {SpawnLike} res
 * @returns {string}
 */
export function formatToolFailure(res) {
  const combined = [res.stdout, res.stderr]
    .filter((chunk) => typeof chunk === 'string' && chunk.trim())
    .map((chunk) => chunk.trim())
    .join('\n');
  if (res.error) {
    const code = res.error.code ? `[${res.error.code}] ` : '';
    return combined ? `${code}${res.error.message}: ${combined}` : `${code}${res.error.message}`;
  }
  if (res.signal) {
    return combined ? `terminated by signal ${res.signal}: ${combined}` : `terminated by signal ${res.signal}`;
  }
  return combined || `exit ${res.status}`;
}

/**
 * Whether `.github/workflows/` holds any *.yml / *.yaml file. A missing directory means no
 * workflows; any other read error is returned so it fails lint instead of skipping it.
 *
 * @param {string} repoRoot
 * @returns {{ found: boolean, error: string | null }}
 */
function findWorkflowFiles(repoRoot) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(repoRoot, WORKFLOW_DIR), { withFileTypes: true });
  } catch (err) {
    const code = /** @type {{ code?: string }} */ (err)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { found: false, error: null };
    return { found: false, error: `${WORKFLOW_DIR.split(path.sep).join('/')}: cannot read directory (${/** @type {Error} */ (err).message})` };
  }
  return { found: entries.some((e) => e.isFile() && /\.ya?ml$/i.test(e.name)), error: null };
}

/**
 * @param {string} name
 * @param {Partial<ToolResult>} fields
 * @returns {ToolResult}
 */
function toolResult(name, fields) {
  return { name, ok: true, skipped: false, skipReason: null, version: null, errors: [], ...fields };
}

/**
 * Run actionlint and zizmor --offline against .github/workflows/.
 *
 * @param {{
 *   repoRoot: string,
 *   env?: Record<string, string | undefined>,
 *   requireWorkflowLint?: boolean,
 *   skipWorkflowLint?: boolean,
 *   resolveTool?: (name: string, repoRoot: string, options: { env: Record<string, string | undefined> }) => { found: boolean, path: string | null },
 *   spawn?: SpawnFn,
 * }} options
 * @returns {{ ok: boolean, tools: ToolResult[], errors: string[] }}
 */
export function checkWorkflowLint(options) {
  const repoRoot = options.repoRoot;
  const env = options.env ?? process.env;
  const requireLint = Boolean(options.requireWorkflowLint);
  const resolveTool = options.resolveTool ?? resolveExternalTool;
  const spawn = options.spawn ?? /** @type {SpawnFn} */ (/** @type {unknown} */ (spawnSync));

  /** @type {ToolResult[]} */
  let tools;
  const workflows = options.skipWorkflowLint ? { found: false, error: null } : findWorkflowFiles(repoRoot);
  if (options.skipWorkflowLint) {
    tools = TOOLS.map((t) => toolResult(t.name, { skipped: true, skipReason: 'disabled' }));
  } else if (workflows.error) {
    tools = TOOLS.map((t) => toolResult(t.name, { ok: false, errors: [`${t.name}: ${workflows.error}`] }));
  } else if (!workflows.found) {
    tools = TOOLS.map((t) => toolResult(t.name, { skipped: true, skipReason: 'no-workflows' }));
  } else {
    const safeEnv = buildExternalEnv(repoRoot, env);
    const workflowDir = path.join(repoRoot, WORKFLOW_DIR);
    tools = TOOLS.map((tool) => {
      const notFound = (/** @type {string} */ detail) =>
        requireLint
          ? toolResult(tool.name, {
              ok: false,
              errors: [`${tool.name} ${detail} (required by --require-workflow-lint / HM_REQUIRE_WORKFLOW_LINT=1; ${WORKFLOW_LINT_INSTALL_HINT})`],
            })
          : toolResult(tool.name, { skipped: true, skipReason: 'not-found' });

      const resolved = resolveTool(tool.name, repoRoot, { env });
      if (!resolved.found || !resolved.path) return notFound('not found on PATH');

      const spawnOpts = { cwd: tool.cwd(repoRoot), env: safeEnv, encoding: 'utf8', shell: false, windowsHide: true };
      const ver = spawn(resolved.path, tool.versionArgs, spawnOpts);
      if (ver.error?.code === 'ENOENT') return notFound(`executable disappeared from PATH (${resolved.path})`);
      if (ver.error || ver.signal || ver.status !== 0) {
        return toolResult(tool.name, {
          ok: false,
          version: 'version probe failed',
          errors: [`${tool.name} ${tool.versionArgs.join(' ')} (${resolved.path}): ${formatToolFailure(ver)}`],
        });
      }
      const version = (ver.stdout || ver.stderr || '').trim().split(/\r?\n/)[0] || 'installed';

      const res = spawn(resolved.path, tool.lintArgs(workflowDir), spawnOpts);
      if (res.error || res.signal || res.status !== 0) {
        return toolResult(tool.name, { ok: false, version, errors: [`${tool.name}: ${formatToolFailure(res)}`] });
      }
      return toolResult(tool.name, { version });
    });
  }

  const errors = tools.flatMap((t) => t.errors);
  return { ok: errors.length === 0, tools, errors };
}

/**
 * One `[lint]` status line per tool.
 *
 * @param {ToolResult} tool
 * @returns {string}
 */
export function formatWorkflowToolStatus(tool) {
  const label = `[lint] ${`${tool.name}:`.padEnd(11)}`;
  if (tool.skipped) {
    if (tool.skipReason === 'disabled') {
      return `${label} SKIP (disabled via --skip-workflow-lint / SKIP_WORKFLOW_LINT=1)`;
    }
    if (tool.skipReason === 'no-workflows') return `${label} SKIP (no ${WORKFLOW_DIR.split(path.sep).join('/')}/*.yml files)`;
    return `${label} SKIP (${tool.name} not found on PATH; ${WORKFLOW_LINT_INSTALL_HINT})`;
  }
  const detail = tool.version ? `${tool.version}; .github/workflows` : '.github/workflows';
  return `${label} ${tool.ok ? 'OK' : 'FAIL'} (${detail})`;
}
