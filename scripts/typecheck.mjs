#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildExternalEnv,
  isInsideDir,
  resolveExternalNodeTool,
} from './external-tool.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_TYPECHECK_PROJECT = 'jsconfig.typecheck.json';
const TSC_INSTALL_HINT = "install with 'npm i -g typescript'";

/**
 * @param {string} absPath
 * @param {string} repoRoot
 * @returns {string}
 */
function toRepoRel(absPath, repoRoot) {
  return path.relative(repoRoot, absPath).split(path.sep).join('/');
}

/**
 * @param {any} res
 * @returns {string}
 */
function formatSpawnFailure(res) {
  const output = (res.stderr || res.stdout || '').trim();
  if (res.error) {
    const code = res.error.code ? `[${res.error.code}] ` : '';
    return output ? `${code}${res.error.message}: ${output}` : `${code}${res.error.message}`;
  }
  if (res.signal) {
    return output ? `terminated by signal ${res.signal}: ${output}` : `terminated by signal ${res.signal}`;
  }
  return output || `exit ${res.status}`;
}

/**
 * @param {any} res
 * @returns {string}
 */
function formatTscFailure(res) {
  const raw = [res.stdout || '', res.stderr || '']
    .map((s) => s.trim())
    .filter(Boolean)
    .join('\n');
  if (!raw) return formatSpawnFailure(res);
  const lines = raw.split(/\r?\n/);
  const maxLines = 40;
  if (lines.length <= maxLines) return raw;
  return `${lines.slice(0, maxLines).join('\n')}\n... (${lines.length - maxLines} more lines truncated)`;
}

/**
 * Resolve an external `tsc` executable on PATH outside the repository root.
 *
 * @param {string} [repoRoot]
 * @param {Record<string, any>} [options]
 */
export function resolveTscCommand(repoRoot = REPO_ROOT, options = {}) {
  return resolveExternalNodeTool('tsc', repoRoot, options);
}

/**
 * @returns {string}
 */
export function formatTypecheckHelp() {
  return [
    'Usage:',
    '  node scripts/typecheck.mjs [options]',
    '',
    'Options:',
    '  -h, --help            Show this help message',
    '  --require-tsc         Fail if tsc is not installed on PATH',
    '  --skip-tsc            Skip TypeScript checkJs verification',
    `  -p, --project <path>  Config file inside repo (default: ${DEFAULT_TYPECHECK_PROJECT})`,
    '',
    'Environment:',
    '  HM_REQUIRE_TSC=1      Equivalent to --require-tsc',
    '  SKIP_TSC=1            Equivalent to --skip-tsc',
    '',
    'Examples:',
    '  npm run typecheck',
    '  HM_REQUIRE_TSC=1 npm run typecheck',
    '  node scripts/typecheck.mjs --require-tsc',
  ].join('\n');
}

/**
 * @param {string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 */
export function parseTypecheckArgs(argv = process.argv.slice(2), env = process.env) {
  let help = false;
  let requireFlag = false;
  let skipFlag = false;
  let project = DEFAULT_TYPECHECK_PROJECT;
  let stopFlags = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!stopFlags && arg === '--') {
      stopFlags = true;
      continue;
    }
    if (!stopFlags && (arg === '-h' || arg === '--help')) {
      help = true;
      continue;
    }
    if (!stopFlags && arg === '--require-tsc') {
      requireFlag = true;
      continue;
    }
    if (!stopFlags && arg === '--skip-tsc') {
      skipFlag = true;
      continue;
    }
    if (!stopFlags && (arg === '-p' || arg === '--project')) {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        return {
          help: false,
          requireTsc: false,
          skipTsc: false,
          project: DEFAULT_TYPECHECK_PROJECT,
          error: `Option "${arg}" requires a path to a jsconfig/tsconfig file.`,
        };
      }
      project = next;
      i++;
      continue;
    }
    if (!stopFlags && arg.startsWith('--project=')) {
      const val = arg.slice('--project='.length).trim();
      if (!val) {
        return {
          help: false,
          requireTsc: false,
          skipTsc: false,
          project: DEFAULT_TYPECHECK_PROJECT,
          error: 'Option "--project=" requires a path to a jsconfig/tsconfig file.',
        };
      }
      project = val;
      continue;
    }
    return {
      help: false,
      requireTsc: false,
      skipTsc: false,
      project: DEFAULT_TYPECHECK_PROJECT,
      error: `Unknown argument "${arg}". Run "node scripts/typecheck.mjs --help" for usage.`,
    };
  }

  if (help) {
    return { help: true, requireTsc: false, skipTsc: false, project, error: null };
  }

  if (requireFlag && skipFlag) {
    return {
      help: false,
      requireTsc: false,
      skipTsc: false,
      project,
      error: 'Conflicting flags: --require-tsc and --skip-tsc cannot be used together. Run "node scripts/typecheck.mjs --help" for usage.',
    };
  }

  const envRequire = env?.HM_REQUIRE_TSC === '1';
  const envSkip = env?.SKIP_TSC === '1';

  if (!requireFlag && !skipFlag && envRequire && envSkip) {
    return {
      help: false,
      requireTsc: false,
      skipTsc: false,
      project,
      error: 'Conflicting environment variables: HM_REQUIRE_TSC=1 and SKIP_TSC=1 cannot both be set.',
    };
  }

  const requireTsc = requireFlag ? true : skipFlag ? false : envRequire;
  const skipTsc = skipFlag ? true : requireFlag ? false : envSkip;

  return { help: false, requireTsc, skipTsc, project, error: null };
}

/**
 * Run TypeScript `checkJs` verification against the configured project file using an external `tsc`.
 *
 * @param {{
 *   repoRoot?: string,
 *   project?: string,
 *   requireTsc?: boolean,
 *   skipTsc?: boolean,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 */
export function runTypecheck(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const projectArg = options.project || DEFAULT_TYPECHECK_PROJECT;
  const requireTsc = Boolean(options.requireTsc);
  const skipTsc = Boolean(options.skipTsc);
  const env = options.env || process.env;

  let realRepoRoot = repoRoot;
  try {
    realRepoRoot = fs.realpathSync.native(repoRoot);
  } catch {
    realRepoRoot = repoRoot;
  }

  const absProject = path.resolve(repoRoot, projectArg);
  if (!isInsideDir(absProject, repoRoot)) {
    return {
      ok: false,
      skipped: false,
      skipReason: null,
      version: null,
      project: projectArg,
      errors: [`typecheck config (${projectArg}): path must resolve inside repository root`],
    };
  }

  let realProject;
  try {
    realProject = fs.realpathSync.native(absProject);
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      skipReason: null,
      version: null,
      project: toRepoRel(absProject, repoRoot),
      errors: [`typecheck config (${projectArg}): failed to locate file (${err.message})`],
    };
  }

  if (!isInsideDir(realProject, realRepoRoot)) {
    return {
      ok: false,
      skipped: false,
      skipReason: null,
      version: null,
      project: projectArg,
      errors: [`typecheck config (${projectArg}): resolved path escapes repository root`],
    };
  }

  let projStat;
  try {
    projStat = fs.statSync(realProject);
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      skipReason: null,
      version: null,
      project: toRepoRel(absProject, repoRoot),
      errors: [`typecheck config (${projectArg}): failed to stat file (${err.message})`],
    };
  }
  if (!projStat.isFile()) {
    return {
      ok: false,
      skipped: false,
      skipReason: null,
      version: null,
      project: toRepoRel(absProject, repoRoot),
      errors: [`typecheck config (${projectArg}): path exists but is not a regular file`],
    };
  }

  const relProject = toRepoRel(absProject, repoRoot);

  if (skipTsc) {
    return {
      ok: true,
      skipped: true,
      skipReason: 'disabled',
      version: null,
      project: relProject,
      errors: [],
    };
  }

  const tscTool = resolveTscCommand(repoRoot, { env });
  if (!tscTool.found) {
    if (requireTsc) {
      return {
        ok: false,
        skipped: false,
        skipReason: null,
        version: null,
        project: relProject,
        errors: [
          `tsc not found on PATH (required by --require-tsc / HM_REQUIRE_TSC=1; ${TSC_INSTALL_HINT})`,
        ],
      };
    }
    return {
      ok: true,
      skipped: true,
      skipReason: 'not-found',
      version: null,
      project: relProject,
      errors: [],
    };
  }

  const safeEnv = buildExternalEnv(repoRoot, env);
  const ver = spawnSync(tscTool.command, [...tscTool.prefixArgs, '--version'], {
    cwd: os.tmpdir(),
    env: safeEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });

  if (ver.error?.code === 'ENOENT') {
    if (requireTsc) {
      return {
        ok: false,
        skipped: false,
        skipReason: null,
        version: null,
        project: relProject,
        errors: [`tsc executable disappeared from PATH (${tscTool.displayPath}; ${TSC_INSTALL_HINT})`],
      };
    }
    return {
      ok: true,
      skipped: true,
      skipReason: 'not-found',
      version: null,
      project: relProject,
      errors: [],
    };
  }

  if (ver.error || ver.signal || ver.status !== 0) {
    return {
      ok: false,
      skipped: false,
      skipReason: null,
      version: 'version probe failed',
      project: relProject,
      errors: [`tsc --version (${tscTool.displayPath}): ${formatSpawnFailure(ver)}`],
    };
  }

  const rawVersion = (ver.stdout || ver.stderr || '').trim().split(/\r?\n/)[0] || 'installed';
  const version = rawVersion.replace(/^Version\s+/i, 'v');

  const res = spawnSync(
    tscTool.command,
    [...tscTool.prefixArgs, '-p', relProject, '--noEmit', '--pretty', 'false'],
    {
      cwd: repoRoot,
      env: safeEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    }
  );

  if (res.error || res.signal || res.status !== 0) {
    return {
      ok: false,
      skipped: false,
      skipReason: null,
      version,
      project: relProject,
      errors: [`tsc (${relProject}): ${formatTscFailure(res)}`],
    };
  }

  return {
    ok: true,
    skipped: false,
    skipReason: null,
    version,
    project: relProject,
    errors: [],
  };
}

function main() {
  const cli = parseTypecheckArgs(process.argv.slice(2), process.env);
  if (cli.error) {
    console.error(`[typecheck] Error: ${cli.error}`);
    process.exit(2);
  }
  if (cli.help) {
    console.log(formatTypecheckHelp());
    process.exit(0);
  }

  const res = runTypecheck({
    project: cli.project,
    requireTsc: cli.requireTsc,
    skipTsc: cli.skipTsc,
  });

  if (res.skipped) {
    if (res.skipReason === 'disabled') {
      console.log('[typecheck] tsc: SKIP (disabled via --skip-tsc / SKIP_TSC=1)');
    } else {
      console.log(`[typecheck] tsc: SKIP (tsc not found on PATH; ${TSC_INSTALL_HINT})`);
    }
    return;
  }

  const detail = res.version ? `${res.version}; ${res.project}` : res.project;
  console.log(`[typecheck] tsc: ${res.ok ? 'OK' : 'FAIL'} (${detail})`);

  if (!res.ok) {
    console.error(`\n[typecheck] Failed with ${res.errors.length} error(s):`);
    for (const err of res.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectExecution()) {
  main();
}
