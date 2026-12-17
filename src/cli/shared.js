import fs from 'node:fs';
import { IS_WSL } from '../platform.js';
import { isWslInteropDir } from '../inventory-cache.js';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { spawn } from 'node:child_process';
import { setMaxListeners } from 'node:events';
import { fileURLToPath } from 'node:url';
import {
  c,
  cErr,
  padRight,
  sanitizeText,
  visibleLength,
  isColorEnabled,
  isStderrColorEnabled,
  formatOsc8Link,
  isCiEnv,
  asciiSafe,
  asciiVerbatim,
  sanitizeTextKeepVerbatim,
  asciiFold,
  asciiFinalFor,
  isAsciiMode,
  setAsciiMode,
  setAsciiLiterals,
  installAsciiOutputFilter,
} from '../ansi.js';
import { terminateChildProcess } from '../subprocess.js';
import { damerauLevenshtein } from '../edit-distance.js';
import {
  KNOWN_SHORT_FLAGS, GLOBAL_FLAGS, GLOBAL_FLAG_SET, VALUE_FLAG_MAP, FLAG_DESCRIPTIONS, COMMAND_SPECS, RETIRED_COMMAND_ALIASES,
} from './command-specs.js';
export {
  KNOWN_SHORT_FLAGS, GLOBAL_FLAGS, GLOBAL_FLAG_SET, VALUE_FLAGS, VALUE_FLAG_MAP, FLAG_DESCRIPTIONS, COMMAND_SPECS, RETIRED_COMMAND_ALIASES,
} from './command-specs.js';
import {
  setConfigNetworkTimeoutMs,
  setCliOfflineMode,
  setConfigOfflineMode,
  setConfigUseGithubToken,
  setCliTraceNet,
  setNetworkDebugLogger,
} from '../net.js';
import { createActivityTracker } from '../activity-log.js';
import { recordError } from '../error-journal.js';
import { stripAnsi } from '../text.js';
import { isPathInsideDir } from '../fs-safe.js';
import { redactJsonSecretValues, redactPemBlocks } from '../redaction.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { HM_GITHUB_REPO, getAppVersion } from '../app-version.js';
import {
  DUMB_TERMINAL_FALLBACK_HINT,
  isDumbTerminal,
  beginProtectedSwap,
  hasActiveProtectedSwap,
  registerForceExitHook,
  runForceExitHooks,
} from '../runtime-lifecycle.js';

export {
  isCiEnv,
  HM_GITHUB_REPO,
  getAppVersion,
  DUMB_TERMINAL_FALLBACK_HINT,
  isDumbTerminal,
  beginProtectedSwap,
  hasActiveProtectedSwap,
  registerForceExitHook,
  runForceExitHooks,
};

/**
 * Explicit ASCII request (`--ascii`, `HM_ICONS=ascii`, or `hm config icons ascii`): swap `SYM` and
 * fold every remaining Unicode glyph on stdout/stderr to 7-bit ASCII (#331). The caller passes
 * `false` for machine-readable output (its data stays verbatim: folding `“` to `"` inside a
 * `JSON.stringify()` line would produce invalid JSON) and for the TUI, which manages its own
 * cell-accurate rendering.
 *
 * @param {boolean} enabled
 */
function enableAsciiTextMode(enabled) {
  if (!enabled) return;
  setAsciiMode(true);
  // Literal paths are user data: a folded `—` would name a directory that does not exist.
  const envDirs = [process.env.HM_CONFIG_DIR, process.env.HM_CACHE_DIR]
    .map((dir) => (typeof dir === 'string' ? dir.trim() : ''))
    .filter(Boolean);
  setAsciiLiterals([...envDirs, ...envDirs.map((dir) => path.resolve(dir)), os.homedir(), os.tmpdir(), process.cwd()]);
  installAsciiOutputFilter();
}

/**
 * Apply CLI stdout/stderr ASCII folding when explicitly requested and output is human-readable (#331).
 *
 * @param {boolean} explicitAscii
 * @param {{ flags: Set<string>, positional: string[], resolvedCmdName: string | null | undefined, isMetaHelpOrVersion: boolean, isMachineFormat: boolean, willLaunchTui: boolean }} opts
 */
export function applyCliAsciiTextMode(explicitAscii, opts) {
  const { flags, positional, resolvedCmdName, isMetaHelpOrVersion, isMachineFormat, willLaunchTui } = opts;
  const remoteSub = resolvedCmdName === "remote" && !isMetaHelpOrVersion ? String(positional[0] ?? "").toLowerCase() : "";
  const isJsonlStreamCommand = remoteSub === "watch";
  const isForegroundRemoteTui = remoteSub === "spawn" && flags.has("--foreground");
  enableAsciiTextMode(
    explicitAscii &&
      !(flags.has("--json") || isMachineFormat || isJsonlStreamCommand || willLaunchTui || isForegroundRemoteTui)
  );
}

/**
 * True when the effective icon setting is an explicit `ascii`, with the precedence of `resolveIconMode`
 * (CLI override, then `HM_ICONS`, then saved config). It needs no font detection, so the help/version
 * fast path can honor `--ascii` without loading `src/fonts.js` (#269, #331).
 *
 * @param {string | null | undefined} cliIconOverride
 * @param {string | null | undefined} configIcons
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function isExplicitAsciiRequest(cliIconOverride, configIcons, env = process.env) {
  const envRaw = String(env?.HM_ICONS || '').trim().toLowerCase();
  const envSetting = ['nerd', 'unicode', 'ascii', 'auto'].includes(envRaw) ? envRaw : null;
  return (cliIconOverride || envSetting || configIcons) === 'ascii';
}

const SHARED_FILENAME = fileURLToPath(import.meta.url);
const SHARED_DIRNAME = path.dirname(SHARED_FILENAME);
const DEFAULT_REPO_ROOT = path.resolve(SHARED_DIRNAME, '..', '..');

export const HM_DOCS_URL = `https://github.com/${HM_GITHUB_REPO}#readme`;
export const HM_ISSUES_URL = `https://github.com/${HM_GITHUB_REPO}/issues`;
const HELP_COMMAND_GROUPS = Object.freeze(['Core', 'Maintenance', 'Ecosystem', 'Config & Tools']);
export const DEFAULT_REGISTRY_URL = `https://raw.githubusercontent.com/${HM_GITHUB_REPO}/main/catalog/registry.json`;
export const INTERRUPT_NOTICE =
  'Interrupted — cancelling in-flight operations... (press Ctrl+C again to force exit)\n';

const COMMAND_SPEC_MAP = new Map();
for (const spec of COMMAND_SPECS) {
  COMMAND_SPEC_MAP.set(spec.name, spec);
  for (const alias of spec.aliases) {
    COMMAND_SPEC_MAP.set(alias, spec);
  }
}

/** Root-only meanings for flags whose scoped description (FLAG_DESCRIPTIONS) differs, e.g. `hm --update` vs `hm discover --update`. */
export const ROOT_FLAG_DESCRIPTIONS = {
  '--update': 'Shorthand for hm update, which updates hm itself (accepts --check, --dry-run|-n, --apply, --force|-f, --yes|-y, --json)',
  '-U': 'Shorthand for hm update, which updates hm itself (alias for --update)',
};

const describeRootFlag = (flag) => ROOT_FLAG_DESCRIPTIONS[flag] || FLAG_DESCRIPTIONS[flag] || '';

/**
 * Resolve the root `hm --update` / `-U` shorthand (#254): with no subcommand it dispatches to `update`
 * and the alias flag is consumed. The caller adds the `self` target, so only self-update flags pass.
 *
 * @param {string | null | undefined} cmd
 * @param {Set<string>} flags
 * @returns {string | null | undefined}
 */
export function resolveRootUpdateAlias(cmd, flags) {
  if (cmd || !(flags.has('--update') || flags.has('-U'))) return cmd;
  flags.delete('--update');
  flags.delete('-U');
  return 'update';
}

export const ROOT_ALLOWED_FLAGS = new Set([
  ...GLOBAL_FLAGS,
  '-v', '-V', '--version', '--update', '-U',
  '--fresh',
  '--desktop',
  '--no-desktop',
  '--plain',
  '--json',
  '--format',
  '--remote-control',
  '--remote-http',
  '--remote-lan',
  '--remote-listen',
  '--remote-readonly',
  '--remote-allow-mutations',
  '--remote-allow-insecure-lan',
  '--remote-tls-cert',
  '--remote-tls-key',
  '--remote-ttl',
]);

export function findCommandSpec(name) {
  if (!name) return null;
  return COMMAND_SPEC_MAP.get(String(name).toLowerCase()) || null;
}

/** @returns {Record<string, string | null>} */
function createExtraFlagValues() {
  return {
    '--remote-listen': null, '--remote-tls-cert': null, '--remote-tls-key': null, '--remote-ttl': null,
    '--url': null, '--token-file': null, '--ca': null, '--pid': null, '--session': null, '--session-file': null,
    '--cols': null, '--rows': null, '--out': null, '--actions': null, '--thresholds': null, '--scenario': null,
    '--tab': null, '--modal': null, '--text': null, '--on-drift': null, '--strategy': null, '--source': null,
    '--repo': null, '--targets': null, '--harnesses': null, '--harness': null, '--path': null, '--trigger': null,
    '--show': null, '--preset': null, '--segments': null, '--globs': null, '--paths': null, '--dir': null,
    '--emit-script': null, '--repro-bundle': null, '--group': null, '--from-snapshot': null, '--passphrase-file': null, '--key-file': null, '--recovery-key-file': null, '--rclone-path': null, '--grace-days': null, '--machine': null, '--snapshot': null, '--feed': null,
  };
}

/** @param {Record<string, string | null>} extraVals */
function mapExtraFlagValues(extraVals) {
  return {
    cliShow: extraVals['--show'], cliRemoteListen: extraVals['--remote-listen'], cliRemoteTlsCert: extraVals['--remote-tls-cert'],
    cliRemoteTlsKey: extraVals['--remote-tls-key'], cliRemoteTtl: extraVals['--remote-ttl'], cliRemoteUrl: extraVals['--url'],
    cliTokenFile: extraVals['--token-file'], cliCaFile: extraVals['--ca'], cliPid: extraVals['--pid'], cliSessionFile: extraVals['--session-file'],
    cliCols: extraVals['--cols'], cliOutPath: extraVals['--out'], cliSoakActions: extraVals['--actions'], cliThresholdsPath: extraVals['--thresholds'],
    cliScenario: extraVals['--scenario'], cliRows: extraVals['--rows'], cliWaitTab: extraVals['--tab'], cliWaitModal: extraVals['--modal'],
    cliWaitText: extraVals['--text'], cliOnDrift: extraVals['--on-drift'], cliStrategy: extraVals['--strategy'], cliSource: extraVals['--source'],
    cliSourceDir: extraVals['--repo'], cliTargets: extraVals['--targets'], cliHarnesses: extraVals['--harnesses'], cliHarness: extraVals['--harness'],
    cliPath: extraVals['--path'], cliTrigger: extraVals['--trigger'], cliPreset: extraVals['--preset'], cliSegments: extraVals['--segments'],
    cliGlobs: extraVals['--globs'], cliPaths: extraVals['--paths'], cliDir: extraVals['--dir'],
    cliEmitScript: extraVals['--emit-script'], cliReproBundle: extraVals['--repro-bundle'], cliGroup: extraVals['--group'], cliFromSnapshot: extraVals['--from-snapshot'], cliPassphraseFile: extraVals['--passphrase-file'], cliKeyFile: extraVals['--key-file'], cliRecoveryKeyFile: extraVals['--recovery-key-file'], cliRclonePath: extraVals['--rclone-path'], cliGraceDays: extraVals['--grace-days'], cliMachine: extraVals['--machine'], cliSnapshot: extraVals['--snapshot'], cliFeed: extraVals['--feed'],
  };
}

/**
 * Parse raw CLI arguments into normalized flags, subcommand, positionals, and overrides.
 *
 * @param {string[]} argv
 * @returns {import('../types.js').ParsedCliArgs & { cliNote: string | null, cliTimeoutOverride: string | null, cliCwd: string | null, cliFormat: string | null }}
 */
export function parseCliArgs(argv) {
  const rawArgs = Array.isArray(argv) ? [...argv] : [];
  const flags = new Set();
  const nonFlags = [];
  let cliThemeOverride = null;
  let cliLimitOverride = null;
  let cliTimeoutOverride = null;
  let cliDiffTarget = null;
  let diffMissingValue = false;
  let cliCategoryOverride = null;
  let cliNote = null;
  let cliAction = null;
  let cliCwd = null;
  let cliDays = null;
  let cliFormat = null, cliScope = null, cliTitle = null, cliDescription = null, cliSavePath = null;
  const extraVals = createExtraFlagValues();
  let sessionEqualsForm = false;
  let cliArgError = null;
  let afterDoubleDash = false;

  const isSignedNumeric = (tok) => typeof tok === 'string' && /^-\d/.test(tok);
  const isLaunchAhead = (fromIdx) => {
    for (let j = fromIdx + 1; j < rawArgs.length; j++) {
      const tok = rawArgs[j];
      if (tok === '--') return false;
      if (!tok.startsWith('-')) return tok.toLowerCase() === 'launch';
      if (!tok.includes('=') && tok !== '--session' && VALUE_FLAG_MAP.has(tok)) j++;
    }
    return false;
  };

  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (afterDoubleDash) {
      nonFlags.push(a);
      continue;
    }
    if (a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (a === '--theme') {
      flags.add('--theme');
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--theme` requires a theme id (run `hm config theme list` to see available themes).';
        }
        continue;
      }
      cliThemeOverride = rawArgs[++i];
    } else if (a.startsWith('--theme=')) {
      flags.add('--theme');
      const val = a.slice('--theme='.length).trim();
      if (!val || val.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--theme` requires a non-empty theme id (run `hm config theme list`).';
        }
        continue;
      }
      cliThemeOverride = val;
    } else if (a === '--limit') {
      flags.add('--limit');
      const next = rawArgs[i + 1];
      if (!next || (next.startsWith('-') && !isSignedNumeric(next))) {
        if (!cliArgError) {
          cliArgError = 'Option `--limit` requires a number or `all` (e.g. `--limit 10` or `--limit all`).';
        }
        continue;
      }
      cliLimitOverride = rawArgs[++i];
    } else if (a.startsWith('--limit=')) {
      flags.add('--limit');
      const val = a.slice('--limit='.length).trim();
      if (!val || (val.startsWith('-') && !isSignedNumeric(val))) {
        if (!cliArgError) {
          cliArgError = 'Option `--limit` requires a number or `all`.';
        }
        continue;
      }
      cliLimitOverride = val;
    } else if (a === '--timeout') {
      flags.add('--timeout');
      const next = rawArgs[i + 1];
      if (!next || (next.startsWith('-') && !/^-\d/.test(next))) {
        if (!cliArgError) {
          cliArgError = 'Option `--timeout` requires a positive duration (e.g. `--timeout 10s`, `--timeout 500ms`, or `--timeout 2m`).';
        }
        continue;
      }
      cliTimeoutOverride = rawArgs[++i];
    } else if (a.startsWith('--timeout=')) {
      flags.add('--timeout');
      const val = a.slice('--timeout='.length).trim();
      if (!val) {
        if (!cliArgError) {
          cliArgError = 'Option `--timeout` requires a positive duration (e.g. `--timeout=10s`, `--timeout=500ms`, or `--timeout=2m`).';
        }
        continue;
      }
      cliTimeoutOverride = val;
    } else if (a === '--diff') {
      flags.add('--diff');
      const next = rawArgs[i + 1];
      const allowNegOffset = typeof next === 'string' && /^-\d+$/.test(next) && nonFlags[0]?.toLowerCase() === 'sbom';
      if (!next || (next.startsWith('-') && !allowNegOffset)) { diffMissingValue = true; continue; }
      cliDiffTarget = rawArgs[++i];
    } else if (a.startsWith('--diff=')) {
      flags.add('--diff');
      const val = a.slice('--diff='.length).trim();
      const allowNegOffset = /^-\d+$/.test(val) && nonFlags[0]?.toLowerCase() === 'sbom';
      if (!val || (val.startsWith('-') && !allowNegOffset)) {
        if (!cliArgError) {
          cliArgError = 'Option `--diff` requires a non-empty target (e.g. `hm skills --diff <name>` or `hm sbom --diff -1`).';
        }
        continue;
      }
      cliDiffTarget = val;
    } else if (a === '--category') {
      flags.add('--category');
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--category` requires a Discover sub-category slug or alias (e.g. orchestrators, sandboxes, ai-ide, docs-search, writing, python, cli-agent).';
        }
        continue;
      }
      cliCategoryOverride = rawArgs[++i];
    } else if (a.startsWith('--category=')) {
      flags.add('--category');
      const val = a.slice('--category='.length).trim();
      if (!val || val.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--category` requires a non-empty Discover sub-category slug or alias (e.g. orchestrators, sandboxes, ai-ide, docs-search, writing, python, cli-agent).';
        }
        continue;
      }
      cliCategoryOverride = val;
    } else if (a === '--note') {
      flags.add('--note');
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--note` requires a non-empty note string (e.g. `--note "before edit"`).';
        }
        continue;
      }
      cliNote = rawArgs[++i];
    } else if (a.startsWith('--note=')) {
      flags.add('--note');
      const val = a.slice('--note='.length).trim();
      if (!val) {
        if (!cliArgError) {
          cliArgError = 'Option `--note` requires a non-empty note string (e.g. `--note="before edit"`).';
        }
        continue;
      }
      cliNote = val;
    } else if (a === '--days') {
      flags.add('--days');
      const next = rawArgs[i + 1];
      if (!next || (next.startsWith('-') && !isSignedNumeric(next))) {
        if (!cliArgError) {
          cliArgError = 'Option `--days` requires a number of days (e.g. `--days 14`).';
        }
        continue;
      }
      cliDays = rawArgs[++i];
    } else if (a.startsWith('--days=')) {
      flags.add('--days');
      const val = a.slice('--days='.length).trim();
      if (!val) {
        if (!cliArgError) {
          cliArgError = 'Option `--days` requires a number of days (e.g. `--days=14`).';
        }
        continue;
      }
      cliDays = val;
    } else if (a === '--action') {
      flags.add('--action');
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--action` requires an action type (e.g. `hm log --action update`).';
        }
        continue;
      }
      cliAction = rawArgs[++i];
    } else if (a.startsWith('--action=')) {
      flags.add('--action');
      const val = a.slice('--action='.length).trim();
      if (!val || val.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--action` requires a non-empty action type (e.g. `hm log --action=update`).';
        }
        continue;
      }
      cliAction = val;
    } else if (a === '--cwd') {
      flags.add('--cwd');
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--cwd` requires a directory path (e.g. `--cwd ./my-repo`).';
        }
        continue;
      }
      cliCwd = rawArgs[++i];
    } else if (a.startsWith('--cwd=')) {
      flags.add('--cwd');
      // Exact value (trim only detects empty input): a directory name can end in a space
      const val = a.slice('--cwd='.length);
      if (!val.trim()) {
        if (!cliArgError) {
          cliArgError = 'Option `--cwd` requires a non-empty directory path (e.g. `--cwd=./my-repo`).';
        }
        continue;
      }
      cliCwd = val;
    } else if (a === '--format') {
      flags.add('--format');
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        if (!cliArgError) cliArgError = 'Option `--format` requires a format name (`text`, `json`, `plain`, or `github`).';
        continue;
      }
      cliFormat = rawArgs[++i];
    } else if (a.startsWith('--format=')) {
      flags.add('--format');
      const val = a.slice('--format='.length).trim();
      if (!val || val.startsWith('-')) {
        if (!cliArgError) cliArgError = 'Option `--format` requires a format name (`text`, `json`, `plain`, or `github`).';
        continue;
      }
      cliFormat = val;
    } else if (a === '--scope' || a.startsWith('--scope=')) {
      flags.add('--scope');
      const next = rawArgs[i + 1];
      const val = a === '--scope' ? (next && !next.startsWith('-') ? rawArgs[++i] : '') : a.slice('--scope='.length);
      cliScope = val.trim().toLowerCase();
      if (!cliScope && !cliArgError) cliArgError = 'Option `--scope` requires a value.';
    } else if (a === '--title') {
      flags.add('--title');
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--title` requires a non-empty issue title string (e.g. `--title "Doctor warning"`).';
        }
        continue;
      }
      cliTitle = rawArgs[++i];
    } else if (a.startsWith('--title=')) {
      flags.add('--title');
      const val = a.slice('--title='.length).trim();
      if (!val) {
        if (!cliArgError) {
          cliArgError = 'Option `--title` requires a non-empty issue title string.';
        }
        continue;
      }
      cliTitle = val;
    } else if (a === '--description') {
      flags.add('--description');
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--description` requires a non-empty description string.';
        }
        continue;
      }
      cliDescription = rawArgs[++i];
    } else if (a.startsWith('--description=')) {
      flags.add('--description');
      const val = a.slice('--description='.length).trim();
      if (!val) {
        if (!cliArgError) {
          cliArgError = 'Option `--description` requires a non-empty description string.';
        }
        continue;
      }
      cliDescription = val;
    } else if (a === '--save' || a === '--output' || a === '-o') {
      flags.add(a);
      const next = rawArgs[i + 1];
      if (!next || (next.startsWith('-') && next !== '-')) {
        if (!cliArgError) {
          cliArgError = `Option \`${a}\` requires an output file path (e.g. \`${a} ./hm-diagnostics.md\` or \`${a} -\`).`;
        }
        continue;
      }
      const val = rawArgs[++i];
      if (a === '--save') {
        cliSavePath = val;
      } else {
        cliSavePath = val;
        extraVals['--out'] = val;
      }
    } else if (a.startsWith('--save=') || a.startsWith('--output=') || a.startsWith('-o=')) {
      const eq = a.indexOf('=');
      const keyName = a.slice(0, eq);
      flags.add(keyName);
      const val = a.slice(eq + 1).trim();
      if (!val) {
        if (!cliArgError) {
          cliArgError = `Option \`${keyName}\` requires an output file path (e.g. \`${keyName}=./hm-diagnostics.md\`).`;
        }
        continue;
      }
      if (keyName === '--save') {
        cliSavePath = val;
      } else {
        cliSavePath = val;
        extraVals['--out'] = val;
      }
    } else if (a === '--session' && (nonFlags[0]?.toLowerCase() === 'launch' || (nonFlags.length === 0 && isLaunchAhead(i)))) {
      flags.add('--session');
    } else if (Object.hasOwn(extraVals, a)) {
      flags.add(a);
      const next = rawArgs[i + 1];
      const flagMeta = VALUE_FLAG_MAP.get(a);
      // `--text` accepts dash-prefixed values, but never swallows a help flag (#522).
      const allowsNext =
        Boolean(next) &&
        (!next.startsWith('-') ||
          (Boolean(flagMeta?.allowAnyValue) && next !== '-h' && next !== '--help') ||
          (Boolean(flagMeta?.allowDash) && next === '-') ||
          (Boolean(flagMeta?.signedNumber) && isSignedNumeric(next)));
      if (!allowsNext) {
        if (!cliArgError) cliArgError = `Option \`${a}\` requires a value.`;
        continue;
      }
      const val = rawArgs[++i];
      extraVals[a] = val;
      if (a === '--source') extraVals['--repo'] = val;
      else if (a === '--session' || a === '--session-file') extraVals['--session-file'] = val;
    } else if (a.includes('=') && Object.hasOwn(extraVals, a.slice(0, a.indexOf('=')))) {
      const eq = a.indexOf('=');
      const keyName = a.slice(0, eq);
      const rawVal = a.slice(eq + 1);
      const val = keyName === '--text' || keyName === '--path' || keyName === '--emit-script' ? rawVal : rawVal.trim();
      flags.add(keyName);
      if (keyName === '--session') sessionEqualsForm = true;
      const isBlank = keyName === '--text' ? val.length === 0 : val.trim().length === 0;
      if (isBlank) {
        if (!cliArgError) cliArgError = `Option \`${keyName}\` requires a non-empty value.`;
        continue;
      }
      extraVals[keyName] = val;
      if (keyName === '--source') extraVals['--repo'] = val;
      else if (keyName === '--session' || keyName === '--session-file') extraVals['--session-file'] = val;
    } else if (/^-\d+$/.test(a) && ['backup', 'backups', 'undo'].includes(nonFlags[0]?.toLowerCase() || '')) {
      nonFlags.push(a);
    } else if (a.startsWith('-') && a.length > 2 && !a.startsWith('--')) {
      const chars = a.slice(1).split('');
      if (chars.every((ch) => KNOWN_SHORT_FLAGS.has(ch))) {
        for (const ch of chars) flags.add(`-${ch}`);
      } else {
        flags.add(a);
      }
    } else if (a.startsWith('-') && a.length > 1) {
      flags.add(a);
    } else {
      nonFlags.push(a);
    }
  }

  const cmd = nonFlags[0] ? nonFlags[0].toLowerCase() : null;
  const positional = nonFlags.slice(1);
  // `--session` on `hm launch` was renamed to `--new-session` in v3.0.0.
  if (cmd === 'launch' && sessionEqualsForm) {
    extraVals['--session-file'] = null;
    if (!cliArgError) cliArgError = 'Option `--session` on `hm launch` was renamed to `--new-session` in v3.0.0.';
  }
  if (diffMissingValue && !['shell', 'sbom', 'remote'].includes(findCommandSpec(cmd)?.name || '') && !cliArgError) {
    cliArgError = 'Option `--diff` requires a skill name (e.g. `hm skills --diff <name>`).';
  }
  const cliViewModeOverride = flags.has('--simple') ? 'simple' : flags.has('--full') ? 'full' : null;
  const cliIconOverride = flags.has('--ascii')
    ? 'ascii'
    : flags.has('--nerd')
      ? 'nerd'
      : flags.has('--no-nerd') || flags.has('--unicode')
        ? 'unicode'
        : null;
  const cliMouseOverride = flags.has('--mouse') ? true : flags.has('--no-mouse') ? false : null;

  return /** @type {import('../types.js').ParsedCliArgs & { cliNote: string | null, cliTimeoutOverride: string | null, cliCwd: string | null, cliFormat: string | null }} */ ({
    rawArgs,
    flags,
    nonFlags,
    cmd,
    positional,
    cliThemeOverride,
    cliLimitOverride,
    cliTimeoutOverride,
    cliDiffTarget,
    cliCategoryOverride,
    cliNote,
    cliAction,
    cliCwd,
    cliDays,
    cliFormat,
    cliScope,
    cliTitle,
    cliDescription,
    cliSavePath,
    ...mapExtraFlagValues(extraVals),
    cliViewModeOverride,
    cliIconOverride,
    cliMouseOverride,
    cliArgError,
  });
}

const REMOTE_SELECTOR_FLAGS = ['--url', '--pid', '--session', '--session-file'];

/**
 * Detect mutually exclusive CLI flag combinations (`--foo` + `--no-foo`, `--plain` + `--json`,
 * `--simple` + `--full`, `-v`/`--verbose` + `-q`/`--quiet`, `--online` + `--offline`,
 * conflicting icon mode flags, readonly + allow-mutations, and conflicting remote selectors).
 *
 * @param {Set<string>} flags
 * @returns {{ pair: [string, string], message: string, hint: string } | null}
 */
export function findConflictingFlags(flags) {
  if (!(flags instanceof Set)) return null;
  const pairErr = (a, b, hint) => ({ pair: /** @type {[string, string]} */ ([a, b]), message: `Conflicting options \`${a}\` and \`${b}\` cannot be used together.`, hint });
  if (flags.has('--plain') && flags.has('--json')) return pairErr('--plain', '--json', 'Pass either `--plain` (tab-separated records) or `--json` (JSON), not both.');
  if (flags.has('--simple') && flags.has('--full')) return pairErr('--simple', '--full', 'Pass either `--simple` or `--full`, not both.');
  for (const f of flags) {
    if (f.startsWith('--no-') && f.length > 5 && flags.has(`--${f.slice(5)}`)) {
      const pos = `--${f.slice(5)}`;
      return pairErr(pos, f, `Pass either \`${pos}\` or \`${f}\`, not both.`);
    }
  }
  const iconModes = [
    ...(flags.has('--ascii') ? ['--ascii'] : []),
    ...(flags.has('--nerd') ? ['--nerd'] : []),
    ...(flags.has('--unicode') ? ['--unicode'] : flags.has('--no-nerd') ? ['--no-nerd'] : []),
  ];
  if (iconModes.length >= 2) return pairErr(iconModes[0], iconModes[1], 'Pass only one icon mode option (`--ascii`, `--nerd`, `--unicode`, or `--no-nerd`).');
  if (flags.has('--online') && flags.has('--offline')) return pairErr('--online', '--offline', 'Pass either `--online` or `--offline`, not both.');
  const vFlag = flags.has('--verbose') ? '--verbose' : flags.has('-v') ? '-v' : null;
  const qFlag = flags.has('--quiet') ? '--quiet' : flags.has('-q') ? '-q' : null;
  if (vFlag && qFlag) return pairErr(vFlag, qFlag, 'Pass either `--verbose` (`-v`) or `--quiet` (`-q`), not both.');
  const roFlag = flags.has('--remote-readonly') ? '--remote-readonly' : flags.has('--readonly') ? '--readonly' : null;
  if (roFlag && flags.has('--remote-allow-mutations')) return pairErr(roFlag, '--remote-allow-mutations', 'Pass either read-only mode or `--remote-allow-mutations`, not both.');
  const remoteSel = REMOTE_SELECTOR_FLAGS.filter((f) => flags.has(f));
  if (remoteSel.length > 1) {
    return {
      pair: /** @type {[string, string]} */ ([remoteSel[0], remoteSel[1]]),
      message: `Conflicting remote target options \`${remoteSel[0]}\` and \`${remoteSel[1]}\` cannot be used together.`,
      hint: 'Pass at most one remote target selector (`--url`, `--pid`, `--session`, or `--session-file`).',
    };
  }
  return null;
}

/**
 * Validate a `--limit <N|all>` value, rejecting retired `--limit 0` with a v3.0.0 migration hint.
 *
 * @param {string} rawLimit
 * @param {string} [exampleCmd]
 * @returns {{ ok: boolean, all?: boolean, limit?: number, error?: CliError }}
 */
export function validateLimitValue(rawLimit, exampleCmd = 'hm discover') {
  const trimmed = String(rawLimit ?? '').trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'all') return { ok: true, all: true, limit: 0 };
  if (/^[+-]?0+$/.test(lower)) {
    return {
      ok: false,
      error: new CliError('Option `--limit 0` was removed in v3.0.0; use `--limit all` instead.', {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Replace \`--limit 0\` with \`--limit all\` (e.g. \`${exampleCmd} --limit all\`).`,
      }),
    };
  }
  const n = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isInteger(n) || n < 1) {
    return {
      ok: false,
      error: new CliError(`Invalid \`--limit\` value "${cleanSingleLine(rawLimit)}". Use a positive integer or \`all\`.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Example: \`${exampleCmd} --limit 10\` or \`${exampleCmd} --limit all\`.`,
      }),
    };
  }
  return { ok: true, all: false, limit: n };
}

/**
 * Validate parsed startup options (`cliArgError`, conflicting flags, and `--limit`) before loading config.
 *
 * @param {ReturnType<typeof parseCliArgs>} parsed
 * @returns {CliError | null}
 */
export function validateStartupOptions(parsed) {
  const { flags, cmd } = parsed;
  if (parsed.cliArgError) {
    return new CliError(parsed.cliArgError, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: cmd && findCommandSpec(cmd) ? `Run 'hm ${findCommandSpec(cmd).name} --help' for details.` : "Run 'hm --help' for usage.",
    });
  }
  const conflict = findConflictingFlags(flags);
  if (conflict) {
    return new CliError(conflict.message, {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: conflict.hint,
    });
  }
  if (parsed.cliLimitOverride !== null) {
    const limRes = validateLimitValue(parsed.cliLimitOverride);
    if (!limRes.ok) return limRes.error;
  }
  const enumChecks = [
    ['--on-drift', /** @type {any} */ (parsed).cliOnDrift, ['keep-local', 'pull', 'overwrite'], 'Example: `hm rules sync --on-drift keep-local` or `hm mcp sync --on-drift overwrite`.'],
    ['--preset', /** @type {any} */ (parsed).cliPreset, ['minimal', 'standard', 'full'], 'Example: `hm statusline sync --preset standard --dry-run`.'],
    ['--strategy', /** @type {any} */ (parsed).cliStrategy, ['link', 'copy'], 'Example: `hm skills sync --all --strategy copy`.'],
  ];
  for (const [flagName, rawVal, validList, hint] of enumChecks) {
    if (rawVal === null || rawVal === undefined) continue;
    const norm = String(rawVal).trim().toLowerCase();
    if (!/** @type {string[]} */ (validList).includes(norm)) {
      const list = /** @type {string[]} */ (validList);
      const expected = list.length === 2 ? `\`${list[0]}\` or \`${list[1]}\`` : `${list.slice(0, -1).map((v) => `\`${v}\``).join(', ')}, or \`${list[list.length - 1]}\``;
      return new CliError(`Invalid \`${flagName}\` value "${cleanSingleLine(rawVal)}". Expected ${expected}.`, { exitCode: 2, code: 'INVALID_OPTION', hint: String(hint) });
    }
  }
  return null;
}

/**
 * Apply CLI and config-level network policies (`networkTimeout`, `--offline`/`offlineMode`,
 * `--trace-net`, `useGithubToken`, and `--debug` network logger) once at CLI startup.
 *
 * @param {ReturnType<typeof parseCliArgs>} parsed
 * @param {Record<string, any>} config
 * @param {{ debugEnabled?: boolean, debugLog?: ((msg: string, details?: unknown) => void) | null }} [opts]
 */
export function applyNetworkStartupPolicy(parsed, config, { debugEnabled = false, debugLog = null } = {}) {
  setConfigNetworkTimeoutMs(config?.networkTimeout ?? null);
  setCliOfflineMode(parsed?.flags?.has('--offline') ? true : null);
  setConfigOfflineMode(config?.offlineMode === true);
  setConfigUseGithubToken(config?.useGithubToken !== false);
  setCliTraceNet(Boolean(parsed?.flags?.has('--trace-net')));
  setNetworkDebugLogger(debugEnabled && typeof debugLog === 'function' ? debugLog : null);
}

export function createDebugLogger(enabled) {
  return function debugLog(message, details = null) {
    if (!enabled) return;
    const ts = new Date().toISOString();
    const safeMsg = sanitizeCliErrorText(message);
    let suffix = '';
    if (details !== null && details !== undefined) {
      let serialized = '';
      if (typeof details === 'string') {
        serialized = sanitizeCliErrorText(details);
      } else {
        try {
          serialized = JSON.stringify(details, (key, value) => {
            if (key && SECRET_OBJECT_KEY_RE.test(key) && value !== null && value !== undefined) {
              return '[REDACTED]';
            }
            if (typeof value === 'string') {
              return sanitizeCliErrorText(value);
            }
            return value;
          });
        } catch {
          serialized = sanitizeCliErrorText(String(details));
        }
      }
      const safeDetails = sanitizeCliErrorText(serialized);
      if (safeDetails) suffix = ` ${safeDetails}`;
    }
    process.stderr.write(`${cErr.dim(`[hm:debug ${ts}]`)} ${safeMsg}${suffix}\n`);
  };
}

/**
 * Build the shared CLI execution context passed to all subcommand handlers.
 *
 * @param {import('../types.js').ParsedCliArgs} parsed
 * @param {{ debugEnabled?: boolean, appVersion?: string, signal?: AbortSignal | null }} [opts]
 * @returns {import('../types.js').CliContext & { cliNote: string | null, cliTimeoutOverride: string | null, cliCwd: string | null, cliFormat: string | null, noInput: boolean, dryRun: boolean, signal: AbortSignal | null }}
 */
export function createCliContext(
  parsed,
  { debugEnabled = false, appVersion = getAppVersion(), signal = null } = {}
) {
  const verboseMode = parsed.flags.has('-v') || parsed.flags.has('--verbose');
  const debugLog = createDebugLogger(Boolean(debugEnabled || verboseMode));
  const ciMode = parsed.flags.has('--ci');
  const formatLower = typeof (/** @type {any} */ (parsed).cliFormat) === 'string'
    ? /** @type {any} */ (parsed).cliFormat.trim().toLowerCase()
    : null;
  const plainMode = parsed.flags.has('--plain') || formatLower === 'plain';
  const quietMode = parsed.flags.has('-q') || parsed.flags.has('--quiet');
  const rawJsonMode = parsed.flags.has('--json') || formatLower === 'json';
  const hasPlainJsonConflict = plainMode && rawJsonMode;
  return /** @type {import('../types.js').CliContext & { cliNote: string | null, cliTimeoutOverride: string | null, cliCwd: string | null, cliFormat: string | null, noInput: boolean, dryRun: boolean, signal: AbortSignal | null }} */ ({
    rawArgs: parsed.rawArgs,
    flags: parsed.flags,
    cmd: parsed.cmd,
    positional: parsed.positional,
    jsonMode: !hasPlainJsonConflict && rawJsonMode,
    plainMode,
    quietMode,
    verboseMode,
    debugMode: Boolean(debugEnabled),
    offlineMode: parsed.flags.has('--offline'),
    traceNet: parsed.flags.has('--trace-net'),
    noPager: parsed.flags.has('--no-pager') || ciMode || plainMode || quietMode,
    noInput: parsed.flags.has('--no-input') || ciMode,
    dryRun: parsed.flags.has('--dry-run') || parsed.flags.has('-n'),
    noColor: parsed.flags.has('--no-color'),
    forceColor: parsed.flags.has('--color'),
    asciiMode: parsed.flags.has('--ascii'),
    simpleMode: parsed.flags.has('--simple'),
    fullMode: parsed.flags.has('--full'),
    cliThemeOverride: parsed.cliThemeOverride,
    cliLimitOverride: parsed.cliLimitOverride,
    cliTimeoutOverride: /** @type {any} */ (parsed).cliTimeoutOverride ?? null,
    cliDiffTarget: parsed.cliDiffTarget,
    cliShow: /** @type {any} */ (parsed).cliShow ?? null,
    cliCategoryOverride: parsed.cliCategoryOverride,
    cliNote: /** @type {any} */ (parsed).cliNote ?? null,
    cliAction: /** @type {any} */ (parsed).cliAction ?? null,
    cliCwd: /** @type {any} */ (parsed).cliCwd ?? null,
    cliDays: /** @type {any} */ (parsed).cliDays ?? null,
    cliFormat: /** @type {any} */ (parsed).cliFormat ?? null,
    cliScope: /** @type {any} */ (parsed).cliScope ?? null,
    cliTitle: /** @type {any} */ (parsed).cliTitle ?? null,
    cliDescription: /** @type {any} */ (parsed).cliDescription ?? null,
    cliSavePath: /** @type {any} */ (parsed).cliSavePath ?? null,
    cliRemoteListen: /** @type {any} */ (parsed).cliRemoteListen ?? null,
    cliRemoteTlsCert: /** @type {any} */ (parsed).cliRemoteTlsCert ?? null,
    cliRemoteTlsKey: /** @type {any} */ (parsed).cliRemoteTlsKey ?? null,
    cliRemoteTtl: /** @type {any} */ (parsed).cliRemoteTtl ?? null,
    cliRemoteUrl: /** @type {any} */ (parsed).cliRemoteUrl ?? null,
    cliTokenFile: /** @type {any} */ (parsed).cliTokenFile ?? null,
    cliCaFile: /** @type {any} */ (parsed).cliCaFile ?? null,
    cliPid: /** @type {any} */ (parsed).cliPid ?? null,
    cliSessionFile: /** @type {any} */ (parsed).cliSessionFile ?? null,
    cliOutPath: /** @type {any} */ (parsed).cliOutPath ?? null,
    cliSoakActions: /** @type {any} */ (parsed).cliSoakActions ?? null,
    cliThresholdsPath: /** @type {any} */ (parsed).cliThresholdsPath ?? null,
    cliScenario: /** @type {any} */ (parsed).cliScenario ?? null,
    cliCols: /** @type {any} */ (parsed).cliCols ?? null,
    cliRows: /** @type {any} */ (parsed).cliRows ?? null,
    cliWaitTab: /** @type {any} */ (parsed).cliWaitTab ?? null,
    cliWaitModal: /** @type {any} */ (parsed).cliWaitModal ?? null,
    cliWaitText: /** @type {any} */ (parsed).cliWaitText ?? null,
    cliOnDrift: /** @type {any} */ (parsed).cliOnDrift ?? null,
    cliStrategy: /** @type {any} */ (parsed).cliStrategy ?? null,
    cliSource: /** @type {any} */ (parsed).cliSource ?? null,
    cliSourceDir: /** @type {any} */ (parsed).cliSourceDir ?? null,
    cliDir: /** @type {any} */ (parsed).cliDir ?? null,
    cliEmitScript: /** @type {any} */ (parsed).cliEmitScript ?? null,
    cliReproBundle: /** @type {any} */ (parsed).cliReproBundle ?? null,
    cliGroup: /** @type {any} */ (parsed).cliGroup ?? null,
    cliTargets: /** @type {any} */ (parsed).cliTargets ?? null,
    cliHarnesses: /** @type {any} */ (parsed).cliHarnesses ?? null,
    cliHarness: /** @type {any} */ (parsed).cliHarness ?? null,
    cliPath: /** @type {any} */ (parsed).cliPath ?? null,
    cliTrigger: /** @type {any} */ (parsed).cliTrigger ?? null,
    cliPreset: /** @type {any} */ (parsed).cliPreset ?? null,
    cliSegments: /** @type {any} */ (parsed).cliSegments ?? null,
    cliGlobs: /** @type {any} */ (parsed).cliGlobs ?? null,
    cliPaths: /** @type {any} */ (parsed).cliPaths ?? null,
    cliFromSnapshot: /** @type {any} */ (parsed).cliFromSnapshot ?? null, cliPassphraseFile: /** @type {any} */ (parsed).cliPassphraseFile ?? null, cliKeyFile: /** @type {any} */ (parsed).cliKeyFile ?? null, cliRecoveryKeyFile: /** @type {any} */ (parsed).cliRecoveryKeyFile ?? null, cliRclonePath: /** @type {any} */ (parsed).cliRclonePath ?? null, cliGraceDays: /** @type {any} */ (parsed).cliGraceDays ?? null, cliMachine: /** @type {any} */ (parsed).cliMachine ?? null, cliSnapshot: /** @type {any} */ (parsed).cliSnapshot ?? null, cliFeed: /** @type {any} */ (parsed).cliFeed ?? null,
    cliViewModeOverride: parsed.cliViewModeOverride,
    cliIconOverride: parsed.cliIconOverride,
    cliMouseOverride: parsed.cliMouseOverride,
    signal: signal || null,
    appVersion,
    debugLog,
    c,
  });
}

const ERROR_KIND_BY_ACTION = new Set(['install', 'update', 'self-update', 'uninstall', 'repair', 'dedupe', 'clean']);
// Failures that describe the user's input or environment, not an hm defect; filing them would only add noise.
const NON_DEFECT_ERROR_CODES = new Set([
  'NOT_FOUND',
  'OFFLINE', 'OFFLINE_MODE', 'ERR_HM_OFFLINE',
  'BUG_REPORT_DISABLED',
  'GH_UNAVAILABLE',
  'INTERACTION_DISABLED',
  'CONFIRMATION_REQUIRED',
  'MISSING_PREREQUISITE',
]);

/**
 * Record a failed CLI command in the local error journal (#675). Never throws.
 *
 * @param {unknown} err
 * @param {string | null} subcommand
 * @param {any} [ctx]
 * @param {string | null} [kind] Overrides the kind derived from the subcommand.
 */
export function recordCliFailure(err, subcommand, ctx = null, kind = null) {
  try {
    if (err && typeof err === 'object' && /** @type {any} */ (err).journal === false) return;
    const code = /** @type {any} */ (err)?.code;
    if (typeof code === 'string' && NON_DEFECT_ERROR_CODES.has(code)) return;
    recordError(err, {
      kind: kind || (subcommand && ERROR_KIND_BY_ACTION.has(subcommand) ? 'installer' : 'cli-failure'),
      source: 'cli',
      subcommand,
      appVersion: typeof ctx?.appVersion === 'string' ? ctx.appVersion : null,
    });
  } catch {} // Keep the original CLI failure if the journal is unavailable.
}

/**
 * @param {unknown} res
 * @returns {string | null}
 */
function failureTextFromResult(res) {
  if (!res || typeof res !== 'object' || /** @type {any} */ (res).ok !== false) return null;
  const r = /** @type {any} */ (res);
  for (const v of [r.error, r.message, r.reason]) {
    if (typeof v === 'string' && v.trim()) return v;
    if (v && typeof v === 'object' && typeof v.message === 'string' && v.message.trim()) return v.message;
  }
  return null;
}

/**
 * Watch `process.stderr` while a command runs and remember its last non-empty line. Output is passed through unchanged.
 *
 * @returns {{ lastLine: () => string | null, restore: () => void }}
 */
function tapStderrTail() {
  const stream = process.stderr;
  const original = stream.write;
  let tail = '';
  const patched = function (chunk, ...rest) {
    try {
      const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
      if (text) tail = (tail + text).slice(-4096);
    } catch {} // Forward the original stderr chunk even when capture fails.
    return original.call(this, chunk, ...rest);
  };
  stream.write = /** @type {any} */ (patched);
  return {
    lastLine() {
      const lines = stripAnsi(tail)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      return lines.length ? lines[lines.length - 1] : null;
    },
    restore() {
      if (stream.write === patched) stream.write = original;
    },
  };
}

/**
 * Run one mutating CLI command and append exactly one redacted activity-log record for it (#255).
 * The handler may refine the record through `ctx.activity` (`set({ outcome, summary, targets })`)
 * or call `ctx.activity.skip()` on a read-only path. Usage errors (exit code 2) and `--dry-run` previews are never recorded.
 *
 * @template T
 * @param {any} ctx
 * @param {{ action: string, targets?: string[], summary?: string }} meta
 * @param {(tracker: import('../types.js').ActivityTracker) => Promise<T> | T} fn
 * @returns {Promise<T>}
 * @feature config-writes
 * @boundary Wraps mutating CLI commands so each appends one secret-redacted record to activity.jsonl; an append failure never changes the command result or exit code.
 */
export async function withCliActivity(ctx, meta, fn) {
  // Previews change nothing, so they leave no activity record (#522).
  const preview = isDryRun(ctx);
  const targets = Array.isArray(meta?.targets) ? meta.targets.filter(Boolean) : [];
  const tracker = createActivityTracker({
    source: 'cli',
    summary: `hm ${meta.action}`,
    ...(Array.isArray(ctx?.rawArgs) ? { command: `hm ${ctx.rawArgs.join(' ')}` } : {}),
    ...meta,
    targets,
  });
  const hadActivity = Boolean(ctx && Object.hasOwn(ctx, 'activity'));
  const prevActivity = ctx?.activity;
  if (ctx && typeof ctx === 'object') ctx.activity = tracker;
  const finish = (defaults) => {
    if (preview) return;
    try {
      tracker.finish(defaults);
    } catch {}
  };
  // A handler that fails by setting `process.exitCode` usually explains why on stderr; keep that line (#675).
  const stderrTail = preview ? null : tapStderrTail();
  try {
    const res = await fn(tracker);
    const code = process.exitCode;
    const failed = typeof code === 'number' && code !== 0;
    const outcome =
      ctx?.signal?.aborted || code === 130 ? 'cancelled' : failed ? 'failed' : 'ok';
    let error = null;
    if (outcome === 'failed' && !preview) {
      // Exit 2 is a usage error: it gets an activity error text but is never recorded as a defect.
      const recorded = tracker.get?.('error');
      error =
        (typeof recorded === 'string' && recorded.trim() ? recorded : null) ||
        failureTextFromResult(res) ||
        stderrTail?.lastLine() ||
        `hm ${meta.action} failed (exit code ${code})`;
      if (code !== 2) recordCliFailure({ message: error, code: `EXIT_${code}` }, meta.action, ctx);
    }
    finish(error ? { outcome, error } : { outcome });
    return res;
  } catch (err) {
    if (err instanceof CliError && err.exitCode === 2) {
      tracker.skip();
    } else {
      const cancelled = isAbortError(err) || ctx?.signal?.aborted;
      tracker.set({
        outcome: cancelled ? 'cancelled' : 'failed',
        error: err?.message || String(err),
      });
      if (!cancelled && !preview) recordCliFailure(err, meta.action, ctx);
    }
    finish({});
    throw err;
  } finally {
    stderrTail?.restore();
    if (ctx && typeof ctx === 'object') {
      if (hadActivity) ctx.activity = prevActivity;
      else delete ctx.activity;
    }
  }
}

/**
 * Create a standard AbortError instance compatible with Node.js 20+.
 *
 * @param {string} [message]
 * @returns {Error}
 */
export function createAbortError(message = 'Operation aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

/**
 * Return true when an error represents an AbortSignal cancellation.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isAbortError(err) {
  if (!err || typeof err !== 'object') return false;
  const e = /** @type {{ name?: unknown, code?: unknown }} */ (err);
  return e.name === 'AbortError' || e.code === 'ABORT_ERR';
}

/**
 * Throw an AbortError immediately if `signal` is already aborted.
 *
 * @param {AbortSignal | null | undefined} signal
 */
export function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError('Operation aborted');
  }
}

/**
 * Race a promise against an optional AbortSignal so non-abort-aware async operations
 * settle promptly with AbortError on cancellation without leaking abort listeners or
 * causing unhandled rejections from late-settling work.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<T>}
 */
export function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(createAbortError('Operation aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(createAbortError('Operation aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Install uniform SIGINT/SIGTERM/SIGHUP cancellation handlers for signal-aware non-TUI CLI commands.
 * 1st SIGINT (exit 130), SIGTERM (exit 143), or SIGHUP (exit 129, POSIX only) prints a concise stderr
 * notice and aborts `controller`. SIGHUP is not trapped on Windows, where Node raises it for a closed
 * console window and the OS ends the process regardless.
 * Any subsequent SIGINT/SIGTERM/SIGHUP while cancellation is already in progress skips remaining cleanup,
 * invokes registered force-exit hooks (e.g. SIGKILLing active streaming process groups), and exits immediately
 * unless a protected atomic swap is active (in which case force-exit is deferred until the swap finishes).
 *
 * @param {AbortController} controller
 * @param {{
 *   signalTarget?: { on: Function, off?: Function, removeListener?: Function },
 *   stderr?: { write: (chunk: string) => unknown },
 *   exitFn?: (code: number) => unknown,
 *   onForceExit?: () => unknown,
 *   runGlobalHooks?: boolean,
 *   platform?: string,
 * }} [opts]
 * @returns {{
 *   getCancelExitCode: () => number | null,
 *   getCancelSignal: () => string | null,
 *   cleanup: () => void,
 * }}
 */
export function installCliSignalHandlers(controller, opts = {}) {
  const signalTarget = opts.signalTarget || process;
  const stderr = opts.stderr || process.stderr;
  const exitFn = typeof opts.exitFn === 'function' ? opts.exitFn : (code) => process.exit(code);

  try {
    if (controller?.signal) {
      setMaxListeners(0, controller.signal);
    }
  } catch {}

  let cancelling = false;
  let protectedSwapWarnings = 0;
  let cancelExitCode = null;
  let cancelSignal = null;

  const triggerForceExit = (code) => {
    try {
      if (typeof opts.onForceExit === 'function') opts.onForceExit();
    } catch {}
    if (opts.runGlobalHooks !== false) {
      runForceExitHooks();
    }
    exitFn(code);
  };

  const handleSignal = (sigName, exitCode) => {
    if (cancelling) {
      if (hasActiveProtectedSwap() && protectedSwapWarnings === 0) {
        protectedSwapWarnings += 1;
        try {
          stderr.write(
            'Self-update swap in progress — waiting for swap to finish (press Ctrl+C again to force exit anyway)\n'
          );
        } catch {}
        return;
      }
      triggerForceExit(exitCode);
      return;
    }
    cancelling = true;
    cancelExitCode = exitCode;
    cancelSignal = sigName;
    if (!opts.signalTarget) {
      process.exitCode = exitCode;
    }
    try {
      stderr.write(INTERRUPT_NOTICE);
    } catch {}
    if (!controller.signal.aborted) {
      controller.abort(
        createAbortError(
          sigName === 'SIGINT'
            ? 'Interrupted by SIGINT'
            : sigName === 'SIGHUP'
              ? 'Hung up by SIGHUP'
              : 'Terminated by SIGTERM'
        )
      );
    }
  };

  const onSigint = () => handleSignal('SIGINT', 130);
  const onSigterm = () => handleSignal('SIGTERM', 143);
  const onSighup = () => handleSignal('SIGHUP', 129);
  const trapSighup = (opts.platform || process.platform) !== 'win32';

  signalTarget.on('SIGINT', onSigint);
  signalTarget.on('SIGTERM', onSigterm);
  if (trapSighup) signalTarget.on('SIGHUP', onSighup);

  const detach = (ev, fn) => {
    if (typeof signalTarget.off === 'function') {
      signalTarget.off(ev, fn);
    } else if (typeof signalTarget.removeListener === 'function') {
      signalTarget.removeListener(ev, fn);
    }
  };

  return {
    getCancelExitCode: () => cancelExitCode,
    getCancelSignal: () => cancelSignal,
    cleanup: () => {
      detach('SIGINT', onSigint);
      detach('SIGTERM', onSigterm);
      if (trapSighup) detach('SIGHUP', onSighup);
    },
  };
}

let noInputModeEnabled = false;

/**
 * Enable or disable process-wide `--no-input` mode (invoked by `bin/hm.js` on startup).
 *
 * @param {boolean} enabled
 */
export function setNoInputMode(enabled) {
  noInputModeEnabled = Boolean(enabled);
}

/**
 * Return true when process-wide `--no-input` mode has been enabled.
 *
 * @returns {boolean}
 */
export function isNoInputMode() {
  return noInputModeEnabled;
}

/**
 * Return true when `--dry-run` or its `-n` short alias is active in a context or flag set.
 *
 * @param {Set<string> | { dryRun?: boolean, flags?: Set<string> } | null | undefined} ctxOrFlags
 * @returns {boolean}
 */
export function isDryRun(ctxOrFlags) {
  if (!ctxOrFlags) return false;
  if (ctxOrFlags instanceof Set) {
    return ctxOrFlags.has('--dry-run') || ctxOrFlags.has('-n');
  }
  if (typeof ctxOrFlags === 'object') {
    if (ctxOrFlags.dryRun === true) return true;
    const f = ctxOrFlags.flags;
    if (f instanceof Set) return f.has('--dry-run') || f.has('-n');
  }
  return false;
}

/**
 * Return true when interactive terminal prompting is permitted.
 * `--no-input` always forces `false`, even on a real TTY with `CI` unset.
 *
 * @param {{
 *   noInput?: boolean,
 *   flags?: Set<string> | string[],
 *   stdin?: { isTTY?: boolean },
 *   stdout?: { isTTY?: boolean },
 *   stderr?: { isTTY?: boolean },
 *   env?: Record<string, string | undefined>,
 * } | null} [ctxOrOpts]
 * @returns {boolean}
 */
export function isInteractiveTerminal(ctxOrOpts = null) {
  const opts = ctxOrOpts && typeof ctxOrOpts === 'object' ? ctxOrOpts : null;
  const flags = opts?.flags;
  const hasNoInputFlag =
    flags instanceof Set
      ? flags.has('--no-input')
      : Array.isArray(flags)
        ? flags.includes('--no-input')
        : false;
  if (hasNoInputFlag) return false;
  if (opts && Object.prototype.hasOwnProperty.call(opts, 'noInput') && opts.noInput !== undefined) {
    if (opts.noInput) return false;
  } else if (noInputModeEnabled) {
    return false;
  }
  const stdin = opts?.stdin ?? process.stdin;
  const stdout = opts?.stdout ?? process.stdout;
  const env = opts?.env ?? process.env;
  if (opts && Object.prototype.hasOwnProperty.call(opts, 'stderr') && opts.stderr !== undefined) {
    return Boolean(stdin?.isTTY && stdout?.isTTY && opts.stderr?.isTTY && !isCiEnv(env));
  }
  return Boolean(stdin?.isTTY && stdout?.isTTY && !isCiEnv(env));
}

/**
 * Return true when interactive prompting on the prompt output stream (`stderr` by default)
 * is visible to the user (both `stdin`/`stdout` and `stderr` are TTYs, `CI` is unset, and `--no-input` is off).
 * Prevents blind blocking when e.g. `2>errors.log` redirects stderr away from the terminal.
 *
 * @param {{
 *   noInput?: boolean,
 *   flags?: Set<string> | string[],
 *   stdin?: { isTTY?: boolean },
 *   stdout?: { isTTY?: boolean },
 *   stderr?: { isTTY?: boolean },
 *   env?: Record<string, string | undefined>,
 * } | null} [ctxOrOpts]
 * @returns {boolean}
 */
export function canPromptInteractively(ctxOrOpts = null) {
  const opts = ctxOrOpts && typeof ctxOrOpts === 'object' ? ctxOrOpts : null;
  const stderr = opts?.stderr ?? process.stderr;
  return isInteractiveTerminal(ctxOrOpts) && Boolean(stderr?.isTTY);
}

/**
 * Prompt for a single line of input on `output` (default: `stderr`) reading from `input` (default: `stdin`).
 * Returns `null` on EOF without a newline, throws an `AbortError` (`exitCode = 130`) on Ctrl+C (`SIGINT`),
 * and cleanly releases any parent `AbortSignal` listener when finished.
 *
 * @param {string} question
 * @param {{
 *   input?: any,
 *   output?: any,
 *   signal?: AbortSignal | null,
 * }} [opts]
 * @returns {Promise<string | null>}
 */
export async function promptLine(
  question,
  { input = process.stdin, output = process.stderr, signal = null } = {}
) {
  throwIfAborted(signal);
  const rl = readline.createInterface({ input, output });
  const localController = new AbortController();
  const onParentAbort = () => {
    if (!localController.signal.aborted) {
      localController.abort(createAbortError('Prompt aborted'));
    }
  };
  if (signal) {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      const onSigint = () => {
        if (settled) return;
        settled = true;
        rl.off('close', onClose);
        const err = createAbortError('Interrupted by SIGINT');
        /** @type {any} */ (err).exitCode = 130;
        if (!localController.signal.aborted) {
          localController.abort(err);
        }
        rl.close();
        reject(err);
      };
      const onClose = () => {
        queueMicrotask(() => {
          if (settled) return;
          settled = true;
          rl.off('SIGINT', onSigint);
          if (signal?.aborted) {
            reject(createAbortError('Prompt aborted'));
          } else {
            resolve(null);
          }
        });
      };
      rl.once('SIGINT', onSigint);
      rl.once('close', onClose);
      rl.question(question, { signal: localController.signal }).then(
        (ans) => {
          if (settled) return;
          settled = true;
          rl.off('SIGINT', onSigint);
          rl.off('close', onClose);
          resolve(ans);
        },
        (err) => {
          if (settled) return;
          settled = true;
          rl.off('SIGINT', onSigint);
          rl.off('close', onClose);
          reject(err);
        }
      );
    });
  } catch (err) {
    if (signal?.aborted || /** @type {any} */ (err)?.exitCode === 130) {
      throw err;
    }
    if (
      isAbortError(err) ||
      err?.code === 'ERR_USE_AFTER_CLOSE' ||
      /closed/i.test(String(err?.message || ''))
    ) {
      return null;
    }
    throw err;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onParentAbort);
    }
    if (!localController.signal.aborted) {
      localController.abort();
    }
    rl.close();
  }
}

/**
 * Prompt for a `[y/N]` confirmation on `output` (default: `stderr`) reading from `input` (default: `stdin`).
 * Defaults safely to `false` on empty input or EOF, and throws `AbortError` (`exitCode = 130`) on Ctrl+C or abort.
 *
 * @param {string} question
 * @param {{
 *   input?: any,
 *   output?: any,
 *   signal?: AbortSignal | null,
 *   defaultYes?: boolean,
 * }} [opts] `defaultYes` makes an empty answer (Enter) confirm; EOF/abort still declines.
 * @returns {Promise<boolean>}
 */
export async function promptConfirm(
  question,
  { input = process.stdin, output = process.stderr, signal = null, defaultYes = false } = {}
) {
  const answer = await promptLine(question, { input, output, signal });
  // EOF or abort never confirms, even for a `[Y/n]` prompt.
  if (answer === null) return false;
  const normalized = String(answer).trim().toLowerCase();
  if (defaultYes && normalized === '') return true;
  return normalized === 'y' || normalized === 'yes';
}

/**
 * A streamed installer/updater line for printing under `--ascii`: the echoed command, the child
 * process output, and the paths in hm's own progress lines are data and stay verbatim (#331).
 * Lines the runner marks `stream: 'meta'` are hm chrome and stay foldable, except the command
 * echo (`isCommandEcho`), which the runner also sends as meta.
 * @param {unknown} line
 * @param {{ stream?: string, isCommandEcho?: boolean } | null} [meta]
 * @returns {string}
 */
export function streamLineVerbatim(line, meta = null) {
  const text = String(line ?? '');
  return meta?.stream === 'meta' && !meta.isCommandEcho ? text : asciiVerbatim(text);
}

export function cleanSingleLine(val) {
  return sanitizeText(val).replace(/[\r\n\x80-\x9f]+/g, ' ').trim();
}

export function redactUrlForLog(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(rawUrl);
    if (u.origin && u.origin !== 'null') {
      return `${u.origin}${u.pathname}`;
    }
    return `${u.protocol}//<redacted>`;
  } catch {
    return '<invalid-url>';
  }
}

export function redactUrlsInText(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(/https?:\/\/[^\s"<>]+/gi, (match) => redactUrlForLog(match.replace(/'+$/, '')));
}

export function linkUrl(url, label = url, stream = process.stdout) {
  if (!url) return '';
  const streamColorEnabled = stream === process.stderr ? isStderrColorEnabled() : isColorEnabled();
  return formatOsc8Link(label, url, { enabled: streamColorEnabled && Boolean(stream?.isTTY) });
}

export function formatAgeMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 'n/a';
  if (ms < 1000) return 'just now';
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`;
  return `${Math.round(ms / 86_400_000)}d ago`;
}

export function sanitizeRegistryStatusForOutput(status) {
  if (!status || typeof status !== 'object') return status;
  return {
    ...status,
    registryUrl: status.registryUrl ? redactUrlForLog(status.registryUrl) : status.registryUrl,
  };
}

export function countHarnessUpdates(installed, compareSemver) {
  const outdated = installed.filter(
    (h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && Boolean(h.updateAction?.cmd)
  );
  const manualOutdated = installed.filter(
    (h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && !h.updateAction?.cmd
  );
  const skippedOutdated = installed.filter((h) => {
    if (!h.ignored && !h.pinnedVersion) return false;
    if (h.updateStatus === 'outdated') return true;
    if (h.pinnedVersion && h.installedVersion && h.latestVersion) {
      const cmp = compareSemver(h.installedVersion, h.latestVersion);
      return cmp !== null && cmp < 0;
    }
    return false;
  });
  return { outdated, manualOutdated, skippedOutdated };
}

const CTRL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const AUTH_SCHEME_SECRET_RE = /\b(Bearer|Basic|Token)[ \t]+[A-Za-z0-9._~+/=-]{6,}/gi;
const AUTH_HEADER_SECRET_RE =
  /(\b(?:Proxy-)?Authorization[ \t]*:[ \t]*)(?![ \t]*(?:Bearer|Basic|Token)[ \t]+\[REDACTED\])[^\r\n]{4,}/gi;
const COOKIE_HEADER_SECRET_RE = /(\b(?:Set-)?Cookie[ \t]*:[ \t]*)[^\r\n]+/gi;
const SECRET_KEY_CORE =
  '(?:api[_-]?keys?|access[_-]?tokens?|refresh[_-]?tokens?|auth[_-]?tokens?|id[_-]?tokens?|session[_-]?tokens?|security[_-]?tokens?|secret[_-]?access[_-]?keys?|access[_-]?keys?(?:[_-]?id)?|secret[_-]?keys?|client[_-]?secrets?|private[_-]?keys?|signing[_-]?keys?|signing[_-]?secrets?|webhook[_-]?secrets?|passwords?|passwd|pwd|tokens?|secrets?|credentials?|authorization|auth|set[_-]?cookie|cookies?)';
const SECRET_OBJECT_KEY_RE = new RegExp(`^(?:[A-Za-z0-9_.-]{0,48}[_.-])?${SECRET_KEY_CORE}$`, 'i');
const KV_SECRET_RE = new RegExp(
  `((?:^|[\\s,;({\\[:'"])(?:[A-Za-z0-9_.-]{0,48}[_.-])?${SECRET_KEY_CORE}[ \\t]*[:=][ \\t]*)(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s"',;}{)\\]\\r\\n]+)`,
  'gi'
);
const TOKEN_PREFIX_SECRET_RE =
  /\b(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xai-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[0-9A-Za-z-]{10,})\b/g;

function stripTerminalEscapesPreserveNewlines(str) {
  return String(str ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
}

function redactSecretsRaw(raw) {
  const stripped = stripTerminalEscapesPreserveNewlines(raw);
  const afterPemAndUrl = redactUrlsInText(redactPemBlocks(stripped));
  return redactJsonSecretValues(afterPemAndUrl, { strictMultilineQuoted: true })
    .replace(AUTH_SCHEME_SECRET_RE, '$1 [REDACTED]')
    .replace(AUTH_HEADER_SECRET_RE, '$1[REDACTED]')
    .replace(COOKIE_HEADER_SECRET_RE, '$1[REDACTED]')
    .replace(KV_SECRET_RE, '$1[REDACTED]')
    .replace(TOKEN_PREFIX_SECRET_RE, '[REDACTED]');
}

/**
 * Sanitize and redact multiline diagnostic text (e.g. stack traces) while preserving line breaks.
 * Strips terminal escapes and applies multiline-aware PEM & secret scrubbing BEFORE splitting lines.
 *
 * @param {unknown} val
 * @returns {string}
 */
export function redactMultilineText(val) {
  const raw = String(val ?? '');
  if (!raw) return '';
  const redacted = redactSecretsRaw(raw);
  return redacted
    .split(/\r?\n/)
    .map((line) => sanitizeText(line).replace(/[\x80-\x9f]+/g, ''))
    .join('\n');
}

/**
 * Sanitize and redact untrusted error text into a safe single line free of
 * terminal escapes, control characters, URL credentials/query params, and common secrets.
 *
 * @param {unknown} val
 * @returns {string}
 */
export function sanitizeCliErrorText(val) {
  const raw = String(val ?? '');
  if (!raw) return '';
  const redacted = redactSecretsRaw(raw);
  // Redaction removes terminal escapes, and with them the `asciiVerbatim()` markers on a path.
  // When nothing was redacted, clean the original text and keep its markers instead (#331).
  if (isAsciiMode() && redacted === stripTerminalEscapesPreserveNewlines(raw)) {
    return sanitizeTextKeepVerbatim(raw)
      .replace(/[\r\n\x80-\x9f]+/g, ' ')
      .trim();
  }
  return cleanSingleLine(redacted);
}

function sanitizeErrorDetailsValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeCliErrorText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return sanitizeCliErrorText(String(value));
  if (depth >= 8) return '[TRUNCATED]';
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeErrorDetailsValue(item, depth + 1, seen));
    }
    const entries = [];
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const safeVal =
        k && SECRET_OBJECT_KEY_RE.test(k) && v !== null && v !== undefined
          ? '[REDACTED]'
          : sanitizeErrorDetailsValue(v, depth + 1, seen);
      entries.push([k, safeVal]);
    }
    return Object.fromEntries(entries);
  } finally {
    seen.delete(value);
  }
}

/**
 * Structured expected CLI error routed through the centralized error renderer and exit-code mapper.
 */
export class CliError extends Error {
  /**
   * @param {string} message
   * @param {{
   *   exitCode?: number,
   *   hint?: string | null,
   *   code?: string | null,
   *   details?: Record<string, unknown> | null,
   *   usage?: string | null,
   *   examples?: string[] | null,
   *   journal?: boolean,
   * }} [options]
   */
  constructor(
    message,
    { exitCode = 1, hint = null, code = null, details = null, usage = null, examples = null, journal = true } = {}
  ) {
    super(String(message ?? 'Command failed'));
    this.name = 'CliError';
    this.exitCode = Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? exitCode : 1;
    this.hint = typeof hint === 'string' && hint.trim() ? hint.trim() : null;
    this.code = typeof code === 'string' && code.trim() ? code.trim() : null;
    this.details = details && typeof details === 'object' && !Array.isArray(details) ? details : null;
    this.usage = typeof usage === 'string' && usage.trim() ? usage.trim() : null;
    this.examples = Array.isArray(examples)
      ? examples.map((e) => String(e ?? '').trim()).filter(Boolean)
      : null;
    this.journal = journal !== false;
  }
}

/**
 * Format a CliError (or generic Error) for either structured JSON or human-readable stderr output.
 *
 * @param {unknown} err
 * @param {{ jsonMode?: boolean, color?: boolean }} [options]
 * @returns {string}
 */
export function formatCliError(err, { jsonMode = false, color = isStderrColorEnabled() } = {}) {
  const isCli = err instanceof CliError;
  const rawMessage =
    err && typeof err === 'object' && 'message' in err && /** @type {{ message?: unknown }} */ (err).message
      ? /** @type {{ message?: unknown }} */ (err).message
      : String(err ?? 'Command failed');
  const safeMsg = sanitizeCliErrorText(rawMessage) || 'Command failed';
  const safeCode = isCli && err.code ? cleanSingleLine(err.code) : null;
  const safeHint = isCli && err.hint ? sanitizeCliErrorText(err.hint) : null;

  if (jsonMode) {
    /** @type {Array<[string, unknown]>} */
    const payloadEntries = [
      ['schemaVersion', JSON_SCHEMA_VERSION],
      ['ok', false],
      ['error', safeMsg],
      ...(safeCode ? [/** @type {[string, unknown]} */ (['code', safeCode])] : []),
      ...(safeHint ? [/** @type {[string, unknown]} */ (['hint', safeHint])] : []),
    ];
    if (isCli && err.details) {
      const sanitizedDetails = /** @type {Record<string, unknown>} */ (sanitizeErrorDetailsValue(err.details));
      for (const [key, value] of Object.entries(sanitizedDetails)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (key === 'schemaVersion' || key === 'ok' || key === 'error') continue;
        if (key === 'code' && safeCode) continue;
        if (key === 'hint' && safeHint) continue;
        payloadEntries.push([key, value]);
      }
    }
    return JSON.stringify(Object.fromEntries(payloadEntries), null, 2);
  }

  const useColor = Boolean(color);
  const styleErrorLabel = (s) => (useColor ? `\x1b[1m\x1b[31m${s}\x1b[39m\x1b[22m` : s);
  const styleErrorText = (s) => (useColor ? `\x1b[31m${s}\x1b[39m` : s);
  const styleHeading = (s) => (useColor ? `\x1b[1m${s}\x1b[22m` : s);
  const styleDim = (s) => (useColor ? `\x1b[90m${s}\x1b[39m` : s);

  const lines = [`${styleErrorLabel('Error:')} ${styleErrorText(safeMsg)}`];
  const usageLines =
    isCli && err.usage
      ? err.usage
          .split(/\r?\n/)
          .map((line) => sanitizeCliErrorText(line.replace(/^Usage:\s*/i, '')))
          .filter(Boolean)
      : [];
  const exampleLines =
    isCli && Array.isArray(err.examples)
      ? err.examples.map((ex) => sanitizeCliErrorText(ex)).filter(Boolean)
      : [];

  if (usageLines.length > 0) {
    lines.push('');
    lines.push(styleHeading('Usage:'));
    for (const uLine of usageLines) {
      lines.push(`  ${uLine}`);
    }
  }
  if (exampleLines.length > 0) {
    lines.push('');
    lines.push(styleHeading('Examples:'));
    for (const ex of exampleLines) {
      lines.push(`  ${ex}`);
    }
  }
  if (safeHint) {
    if (usageLines.length > 0 || exampleLines.length > 0) {
      lines.push('');
    }
    lines.push(styleDim(`Try: ${safeHint}`));
  }
  // The stable code that `--json` reports as "code", so scripts and bug reports can cite one identifier.
  if (safeCode) {
    lines.push(styleDim(`Code: ${safeCode}`));
  }
  return lines.join('\n');
}

/**
 * Render a CliError to stdout (JSON mode) or stderr (human mode) and return its mapped exit code.
 *
 * @param {unknown} err
 * @param {{ jsonMode?: boolean, flags?: Set<string> } | null} [ctx]
 * @param {{
 *   jsonMode?: boolean,
 *   color?: boolean,
 *   stdout?: { write: (chunk: string) => unknown },
 *   stderr?: { write: (chunk: string) => unknown },
 * }} [opts]
 * @returns {number}
 */
export function renderCliError(err, ctx = null, opts = {}) {
  const hasPlainJsonConflict = Boolean(ctx?.flags?.has?.('--plain') && ctx?.flags?.has?.('--json'));
  const jsonMode = Boolean(
    opts.jsonMode !== undefined
      ? opts.jsonMode
      : !hasPlainJsonConflict && (ctx?.jsonMode ?? ctx?.flags?.has?.('--json'))
  );
  const stdout = opts.stdout || process.stdout;
  const stderr = opts.stderr || process.stderr;
  const color = opts.color !== undefined ? Boolean(opts.color) : !jsonMode && isStderrColorEnabled();
  const formatted = formatCliError(err, { jsonMode, color });
  const exitCode = err instanceof CliError ? err.exitCode : 1;
  if (jsonMode) {
    stdout.write(`${formatted}\n`);
  } else {
    stderr.write(`${formatted}\n`);
  }
  return exitCode;
}

/**
 * Throw a standardized exit-2 CliError with concise subcommand Usage, Examples, and --help hint.
 *
 * @param {import('../types.js').CliCommandSpec | { name?: string, usage?: string, examples?: string[] } | string | null | undefined} spec
 * @param {string} message
 * @returns {never}
 */
export function throwMissingArgumentError(spec, message) {
  const resolved = typeof spec === 'string' ? findCommandSpec(spec) : spec;
  const cmdName = resolved && typeof resolved.name === 'string' && resolved.name.trim() ? resolved.name.trim() : null;
  const usage = resolved && typeof resolved.usage === 'string' ? resolved.usage : null;
  const examples =
    resolved && Array.isArray(resolved.examples)
      ? resolved.examples.filter((ex) => typeof ex === 'string' && ex.trim()).slice(0, 2)
      : [];
  const hint = cmdName ? `Run 'hm ${cmdName} --help' for details.` : "Run 'hm --help' for details.";
  throw new CliError(message, {
    exitCode: 2,
    code: 'MISSING_ARG',
    usage,
    examples,
    hint,
  });
}

function wildcardMatchesCandidate(pattern, candidate) {
  if (!pattern.includes('*')) {
    return pattern === candidate;
  }
  const parts = pattern.split('*');
  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (i === 0) {
      if (!candidate.startsWith(seg)) return false;
      pos = seg.length;
    } else if (i === parts.length - 1) {
      if (!candidate.endsWith(seg) || candidate.length - seg.length < pos) return false;
    } else {
      const idx = candidate.indexOf(seg, pos);
      if (idx === -1) return false;
      pos = idx + seg.length;
    }
  }
  return true;
}

const DEBUG_TARGET_NAMESPACES = ['hm', 'hm:cli', 'harness-mgr', 'harness-mgr:cli'];

function matchesDebugNamespaceToken(rawToken) {
  const tok = rawToken.toLowerCase();
  if (!tok) return false;
  if (tok === '*' || tok === '1' || tok === 'true') return true;
  if (tok === '0' || tok === 'false') return false;
  if (
    tok === 'hm' ||
    tok === 'harness-mgr' ||
    (tok.startsWith('hm:') && tok.length > 3) ||
    (tok.startsWith('harness-mgr:') && tok.length > 12)
  ) {
    return true;
  }
  if (tok.includes('*')) {
    return DEBUG_TARGET_NAMESPACES.some((ns) => wildcardMatchesCandidate(tok, ns));
  }
  return false;
}

function isGlobalDebugNegation(negPattern) {
  return (
    negPattern === '*' ||
    negPattern === 'hm' ||
    negPattern === 'hm:*' ||
    negPattern === 'harness-mgr' ||
    negPattern === 'harness-mgr:*'
  );
}

function isPositiveTokenExcluded(posToken, negPatterns) {
  const pos = posToken.toLowerCase();
  for (const neg of negPatterns) {
    if (neg === pos) return true;
    if (neg.includes('*') && wildcardMatchesCandidate(neg, pos)) return true;
    if (pos.startsWith('hm:') && (neg === 'hm' || neg === 'hm:*')) return true;
    if (pos.startsWith('harness-mgr:') && (neg === 'harness-mgr' || neg === 'harness-mgr:*')) return true;
  }
  return false;
}

/**
 * Return true when diagnostic logging is enabled via `--debug`, `HM_DEBUG`, or standard `DEBUG`.
 *
 * @param {Set<string> | string[] | null | undefined} flags
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function isDebugEnabled(flags, env = process.env) {
  if (flags instanceof Set && (flags.has('--debug') || flags.has('-d'))) return true;
  if (Array.isArray(flags) && (flags.includes('--debug') || flags.includes('-d'))) return true;

  const hmDebug = String(env?.HM_DEBUG ?? '').trim();
  if (hmDebug && hmDebug !== '0' && hmDebug.toLowerCase() !== 'false') {
    return true;
  }

  const rawDebug = String(env?.DEBUG ?? '').trim();
  if (!rawDebug) return false;

  const tokens = rawDebug.split(/[\s,]+/).filter(Boolean);
  const positives = [];
  const negatives = [];
  for (const token of tokens) {
    if (token.startsWith('-')) {
      const negPattern = token.slice(1).toLowerCase();
      if (negPattern) negatives.push(negPattern);
    } else {
      positives.push(token.toLowerCase());
    }
  }

  if (negatives.some(isGlobalDebugNegation)) {
    return false;
  }

  for (const pos of positives) {
    if (!matchesDebugNamespaceToken(pos)) continue;
    if (!isPositiveTokenExcluded(pos, negatives)) {
      return true;
    }
  }
  return false;
}

function getEnvPathString(env, platform) {
  if (!env || typeof env !== 'object') return '';
  if (platform !== 'win32') return String(env.PATH || '');
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  return key ? String(env[key] || '') : '';
}

function splitPagerCommandString(raw) {
  if (typeof raw !== 'string') return null;
  if (CTRL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const tokens = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) return null;
  if (hasToken) tokens.push(current);
  if (tokens.length === 0 || !tokens[0]) return null;
  if (tokens.some((t) => CTRL_CHAR_RE.test(t))) return null;
  return tokens;
}

const DISALLOWED_WIN_PAGER_EXT_RE = /\.(?:cmd|bat|ps1|vbs|js|mjs|cjs)$/i;

function isPathInsideAnyRoot(candidatePath, roots, platform) {
  for (const root of roots) {
    if (!root) continue;
    if (isPathInsideDir(candidatePath, root, platform)) return true;
  }
  return false;
}

function safeRealpath(targetPath) {
  try {
    return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(targetPath) : fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function getPathIdentityKey(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return null;
  try {
    const st = fs.statSync(targetPath, { bigint: true });
    if (st && typeof st.dev === 'bigint' && typeof st.ino === 'bigint' && st.ino !== 0n) {
      return `${st.dev}:${st.ino}`;
    }
  } catch {}
  return null;
}

function isPathInsideBlockedRoots(candidatePath, blocked, platform) {
  if (!candidatePath || !blocked) return false;
  if (isPathInsideAnyRoot(candidatePath, blocked.roots, platform)) return true;
  if (!blocked.identities || blocked.identities.size === 0) return false;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  let cur = candidatePath;
  const seenAncestors = new Set();
  while (!seenAncestors.has(cur)) {
    seenAncestors.add(cur);
    const idKey = getPathIdentityKey(cur);
    if (idKey && blocked.identities.has(idKey)) return true;
    const parent = pathMod.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return false;
}

function findEnclosingGitRoots(startDir, maxDepth = 4096) {
  if (!startDir || typeof startDir !== 'string') return { roots: [], incomplete: false };
  const found = [];
  const visited = new Set();
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < maxDepth; depth++) {
    if (visited.has(cur)) {
      return { roots: found, incomplete: true };
    }
    visited.add(cur);
    const gitMarker = path.join(cur, '.git');
    try {
      const st = fs.lstatSync(gitMarker);
      if (!st.isSymbolicLink() && (st.isDirectory() || st.isFile())) {
        found.push(cur);
      }
    } catch {}
    const parent = path.dirname(cur);
    if (!parent || parent === cur) {
      return { roots: found, incomplete: false };
    }
    cur = parent;
  }
  return { roots: found, incomplete: true };
}

function getBlockedPagerRoots(cwd, repoRoot, maxGitDepth = 4096) {
  const roots = new Set();
  const identities = new Set();
  let incomplete = false;
  const addWithReal = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    const abs = path.resolve(raw);
    roots.add(abs);
    const absId = getPathIdentityKey(abs);
    if (absId) identities.add(absId);
    const real = safeRealpath(abs);
    if (real) {
      roots.add(real);
      const realId = getPathIdentityKey(real);
      if (realId) identities.add(realId);
    }
  };
  for (const raw of [cwd, repoRoot]) {
    if (!raw || typeof raw !== 'string') continue;
    const abs = path.resolve(raw);
    addWithReal(abs);
    const lexWalk = findEnclosingGitRoots(abs, maxGitDepth);
    if (lexWalk.incomplete) incomplete = true;
    for (const gitRoot of lexWalk.roots) {
      addWithReal(gitRoot);
    }
    const real = safeRealpath(abs);
    if (real && real !== abs) {
      const realWalk = findEnclosingGitRoots(real, maxGitDepth);
      if (realWalk.incomplete) incomplete = true;
      for (const gitRoot of realWalk.roots) {
        addWithReal(gitRoot);
      }
    }
  }
  return { roots: [...roots], identities, incomplete };
}

function buildSanitizedPagerEnv(env, blocked, platform) {
  const safeEnv = { ...env };
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const pathDelim = platform === 'win32' ? ';' : ':';
  const pathKeys =
    platform === 'win32'
      ? Object.keys(safeEnv).filter((k) => k.toLowerCase() === 'path')
      : Object.prototype.hasOwnProperty.call(safeEnv, 'PATH')
        ? ['PATH']
        : [];

  for (const key of pathKeys) {
    const rawPath = String(safeEnv[key] || '');
    const kept = [];
    for (const entry of rawPath.split(pathDelim)) {
      const cleaned = entry.trim().replace(/^"(.*)"$/, '$1');
      if (!cleaned) continue;
      if (!pathMod.isAbsolute(cleaned)) continue;
      if (isPathInsideBlockedRoots(cleaned, blocked, platform)) continue;
      const realDir = safeRealpath(cleaned);
      if (realDir && isPathInsideBlockedRoots(realDir, blocked, platform)) continue;
      kept.push(cleaned);
    }
    safeEnv[key] = kept.join(pathDelim);
  }
  return safeEnv;
}

function resolveSafePagerCwd(blocked, platform, candidates = null, env = process.env) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  /** @type {string[]} */
  let list;
  if (Array.isArray(candidates)) {
    list = candidates;
  } else if (platform === 'win32') {
    const sysRoot = env?.SystemRoot || process.env.SystemRoot || '';
    const homeDir = os.homedir();
    const driveRoot = pathMod.parse(homeDir || sysRoot || 'C:\\').root;
    list = [homeDir, sysRoot, driveRoot].filter(Boolean);
  } else {
    list = [os.homedir(), '/'].filter(Boolean);
  }
  for (const cand of list) {
    if (!cand || typeof cand !== 'string' || CTRL_CHAR_RE.test(cand)) continue;
    if (!pathMod.isAbsolute(cand)) continue;
    if (isPathInsideBlockedRoots(cand, blocked, platform)) continue;
    const real = safeRealpath(cand);
    if (real && isPathInsideBlockedRoots(real, blocked, platform)) continue;
    try {
      const st = fs.statSync(cand);
      if (!st.isDirectory()) continue;
      // On POSIX, never use world-writable directories (such as /tmp or /var/tmp) as pager cwd
      if (platform !== 'win32' && (st.mode & 0o002) !== 0) continue;
      return cand;
    } catch {}
  }
  return null;
}

function isExecutableFileOutsideRoots(candidatePath, blocked, platform) {
  if (!candidatePath || CTRL_CHAR_RE.test(candidatePath)) return false;
  if (isPathInsideBlockedRoots(candidatePath, blocked, platform)) return false;
  if (platform === 'win32' && DISALLOWED_WIN_PAGER_EXT_RE.test(candidatePath)) return false;

  let st;
  try {
    st = fs.statSync(candidatePath);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;
  if (platform !== 'win32' && (st.mode & 0o111) === 0) return false;

  const real = safeRealpath(candidatePath);
  if (real && isPathInsideBlockedRoots(real, blocked, platform)) return false;
  if (platform === 'win32' && real && DISALLOWED_WIN_PAGER_EXT_RE.test(real)) return false;

  return true;
}

function resolveSafePagerExecutable(rawCmd, env, { platform, cwd, repoRoot, resolveBinary, maxGitDepth, isWsl = IS_WSL }) {
  if (!rawCmd || typeof rawCmd !== 'string' || CTRL_CHAR_RE.test(rawCmd)) return null;
  if (
    rawCmd === '.' ||
    rawCmd === '..' ||
    rawCmd.startsWith('./') ||
    rawCmd.startsWith('.\\') ||
    rawCmd.startsWith('../') ||
    rawCmd.startsWith('..\\')
  ) {
    return null;
  }

  const blocked = getBlockedPagerRoots(cwd, repoRoot, maxGitDepth);
  if (blocked.incomplete) return null;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const hasSep = rawCmd.includes('/') || rawCmd.includes('\\');

  if (hasSep) {
    if (!pathMod.isAbsolute(rawCmd)) return null;
    if (typeof resolveBinary === 'function') {
      const resolved = resolveBinary(rawCmd, env, { platform, cwd, repoRoot });
      if (!resolved || typeof resolved !== 'string' || CTRL_CHAR_RE.test(resolved)) return null;
      if (isPathInsideBlockedRoots(resolved, blocked, platform)) return null;
      return resolved;
    }
    return isExecutableFileOutsideRoots(rawCmd, blocked, platform) ? rawCmd : null;
  }

  if (rawCmd.startsWith('.')) return null;

  if (typeof resolveBinary === 'function') {
    const resolved = resolveBinary(rawCmd, env, { platform, cwd, repoRoot });
    if (!resolved || typeof resolved !== 'string' || CTRL_CHAR_RE.test(resolved)) return null;
    if (isPathInsideBlockedRoots(resolved, blocked, platform)) return null;
    return resolved;
  }

  const pathEnv = getEnvPathString(env, platform);
  const pathDelim = platform === 'win32' ? ';' : ':';
  const dirs = pathEnv
    .split(pathDelim)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d && !(platform !== 'win32' && isWslInteropDir(d, { isWsl })));

  const candidateNames =
    platform === 'win32'
      ? /\.(?:exe|com)$/i.test(rawCmd)
        ? [rawCmd]
        : [`${rawCmd}.exe`, `${rawCmd}.com`]
      : [rawCmd];

  for (const dir of dirs) {
    if (!pathMod.isAbsolute(dir)) continue;
    if (isPathInsideBlockedRoots(dir, blocked, platform)) continue;
    const realDir = safeRealpath(dir);
    if (realDir && isPathInsideBlockedRoots(realDir, blocked, platform)) continue;
    for (const name of candidateNames) {
      const fullPath = pathMod.join(dir, name);
      if (isExecutableFileOutsideRoots(fullPath, blocked, platform)) {
        return fullPath;
      }
    }
  }
  return null;
}

/**
 * Safely parse and resolve a TTY pager command from `PAGER` (or default `less -FIRX` on POSIX).
 * Rejects empty `PAGER`, control characters, unclosed quotes, and checkout-local executables.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{
 *   platform?: string,
 *   isWsl?: boolean,
 *   cwd?: string,
 *   repoRoot?: string,
 *   maxGitDepth?: number,
 *   resolveBinary?: ((cmd: string, env: Record<string, string | undefined>, ctx: Record<string, unknown>) => string | null) | null,
 * }} [opts]
 * @returns {{ command: string, args: string[] } | null}
 */
export function resolvePagerCommand(env = process.env, opts = {}) {
  const platform = opts.platform || process.platform;
  const cwd = opts.cwd || process.cwd();
  const repoRoot = opts.repoRoot || DEFAULT_REPO_ROOT;
  const maxGitDepth = typeof opts.maxGitDepth === 'number' && opts.maxGitDepth > 0 ? opts.maxGitDepth : 4096;
  const resolveBinary = typeof opts.resolveBinary === 'function' ? opts.resolveBinary : null;

  const hasExplicitPager = Boolean(env && Object.prototype.hasOwnProperty.call(env, 'PAGER') && env.PAGER !== undefined);
  if (hasExplicitPager) {
    const rawPager = String(env.PAGER);
    if (rawPager.trim() === '') return null;
    const tokens = splitPagerCommandString(rawPager);
    if (!tokens) return null;
    const resolvedCmd = resolveSafePagerExecutable(tokens[0], env, { platform, cwd, repoRoot, resolveBinary, maxGitDepth, isWsl: opts.isWsl });
    if (!resolvedCmd) return null;
    return { command: resolvedCmd, args: tokens.slice(1) };
  }

  if (platform === 'win32') return null;
  const defaultLess = resolveSafePagerExecutable('less', env, { platform, cwd, repoRoot, resolveBinary, maxGitDepth, isWsl: opts.isWsl });
  return defaultLess ? { command: defaultLess, args: ['-FIRX'] } : null;
}

function exceedsDisplayedRowThreshold(text, columns = 80, threshold = 22) {
  if (!text) return false;
  let end = text.length;
  if (end > 0 && text.charCodeAt(end - 1) === 0x0a) {
    end -= 1;
    if (end > 0 && text.charCodeAt(end - 1) === 0x0d) {
      end -= 1;
    }
  }
  if (end === 0) return 1 > threshold;
  const width = typeof columns === 'number' && Number.isFinite(columns) && columns > 0 ? Math.floor(columns) : 80;
  let totalRows = 0;
  let pos = 0;
  while (true) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1 || nl > end) nl = end;
    const lineEnd = nl > pos && text.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
    const line = text.slice(pos, lineEnd);
    const vis = visibleLength(line);
    totalRows += vis > width ? Math.ceil(vis / width) : 1;
    if (totalRows > threshold) return true;
    if (nl >= end) break;
    pos = nl + 1;
  }
  return false;
}

/**
 * @feature subprocess
 * @boundary Runs System32 taskkill.exe with shell: false to terminate a pager process tree on Windows.
 */
function killWindowsProcessTree(pid, env) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const sysRoot = env?.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
  const taskkillExe = path.win32.join(sysRoot, 'System32', 'taskkill.exe');
  terminateChildProcess({ pid }, { isWin: true, sync: true, timeoutMs: 3000, resolveWindowsTaskkillExe: () => taskkillExe });
}

/**
 * Emit potentially long human-readable text to stdout, optionally paging via a safe async TTY pager
 * (`PAGER` or POSIX `less -FIRX`) with `shell: false`, scrubbed `PATH`/trusted non-world-writable `cwd`,
 * AbortSignal + temporary SIGINT/SIGTERM + force-exit-hook cancellation, and single-shot fallback
 * to direct stdout only on launch failure.
 *
 * @param {string} text
 * @param {{ jsonMode?: boolean, plainMode?: boolean, quietMode?: boolean, noPager?: boolean, noInput?: boolean, flags?: Set<string>, signal?: AbortSignal | null, debugLog?: Function } | null} [ctx]
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   stdout?: { isTTY?: boolean, rows?: number, columns?: number, write: (chunk: string) => unknown },
 *   platform?: string,
 *   isWsl?: boolean,
 *   cwd?: string,
 *   repoRoot?: string,
 *   maxGitDepth?: number,
 *   safeCwdCandidates?: string[],
 *   signalTarget?: { on: Function, off?: Function, removeListener?: Function },
 *   resolvePagerFn?: typeof resolvePagerCommand,
 *   spawnFn?: typeof spawn,
 *   killTreeFn?: ((pid: number, env: Record<string, string | undefined>) => unknown) | null,
 * }} [opts]
 * @returns {Promise<{ paged: boolean, fallback: boolean, command?: string }>}
 * @feature subprocess
 * @boundary Spawns the user pager (PAGER or a default) with shell: false and pipes human-readable output to it.
 */
export async function writePagedOutput(text, ctx = null, opts = {}) {
  // Fold before measuring rows or piping to a pager child: its stdin bypasses the stdout filter (#331).
  const output = asciiSafe(String(text ?? ''));
  const env = opts.env || process.env;
  const stdout = opts.stdout || process.stdout;
  // A stream without the ASCII output filter (an injected `opts.stdout`) gets final text: no verbatim markers.
  const directOutput = asciiFinalFor(stdout, output);
  const signal = ctx?.signal || null;
  const jsonMode = Boolean(ctx?.jsonMode || ctx?.flags?.has?.('--json'));
  const plainMode = Boolean(ctx?.plainMode || ctx?.flags?.has?.('--plain'));
  const quietMode = Boolean(ctx?.quietMode || ctx?.flags?.has?.('-q') || ctx?.flags?.has?.('--quiet'));
  const noPager = Boolean(ctx?.noPager || ctx?.flags?.has?.('--no-pager'));
  const noInput = Boolean(ctx?.noInput || ctx?.flags?.has?.('--no-input') || noInputModeEnabled);
  const explicitEmptyPager = Boolean(
    env && Object.prototype.hasOwnProperty.call(env, 'PAGER') && env.PAGER !== undefined && String(env.PAGER).trim() === ''
  );

  // Fast-path eligibility gate BEFORE measuring wrapped rows
  if (!stdout?.isTTY || jsonMode || plainMode || quietMode || noPager || noInput || isDumbTerminal(env, stdout) || explicitEmptyPager) {
    stdout.write(directOutput);
    return { paged: false, fallback: false };
  }

  const rows = typeof stdout?.rows === 'number' && Number.isFinite(stdout.rows) && stdout.rows > 0 ? stdout.rows : 24;
  const columns =
    typeof stdout?.columns === 'number' && Number.isFinite(stdout.columns) && stdout.columns > 0 ? stdout.columns : 80;
  const threshold = Math.max(1, rows - 2);
  if (!exceedsDisplayedRowThreshold(output, columns, threshold)) {
    stdout.write(directOutput);
    return { paged: false, fallback: false };
  }

  throwIfAborted(signal);

  const platform = opts.platform || process.platform;
  const cwd = opts.cwd || process.cwd();
  const repoRoot = opts.repoRoot || DEFAULT_REPO_ROOT;
  const maxGitDepth = typeof opts.maxGitDepth === 'number' && opts.maxGitDepth > 0 ? opts.maxGitDepth : 4096;
  const blocked = getBlockedPagerRoots(cwd, repoRoot, maxGitDepth);
  if (blocked.incomplete) {
    ctx?.debugLog?.('pager:fallback', { error: 'incomplete git-root walk; failing closed to stdout' });
    stdout.write(directOutput);
    return { paged: false, fallback: true };
  }

  const resolvePagerFn = typeof opts.resolvePagerFn === 'function' ? opts.resolvePagerFn : resolvePagerCommand;
  const pager = resolvePagerFn(env, { platform, cwd, repoRoot, maxGitDepth, ...(typeof opts.isWsl === 'boolean' ? { isWsl: opts.isWsl } : {}) });
  if (!pager) {
    stdout.write(directOutput);
    return { paged: false, fallback: true };
  }

  const safeCwd = resolveSafePagerCwd(blocked, platform, opts.safeCwdCandidates || null, env);
  if (!safeCwd) {
    ctx?.debugLog?.('pager:fallback', { command: pager.command, error: 'no safe non-checkout cwd' });
    stdout.write(directOutput);
    return { paged: false, fallback: true };
  }

  const safeEnv = buildSanitizedPagerEnv(env, blocked, platform);
  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : spawn;
  const useRealSpawn = spawnFn === spawn;
  const killTreeFn =
    typeof opts.killTreeFn === 'function'
      ? opts.killTreeFn
      : useRealSpawn && platform === 'win32'
        ? killWindowsProcessTree
        : null;
  const signalTarget = opts.signalTarget || process;

  return new Promise((resolve, reject) => {
    let settled = false;
    let spawned = false;
    let childExited = false;
    let localCancelled = false;
    /** @type {number | null} */
    let localCancelExitCode = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let killTimer = null;
    /** @type {(() => void) | null} */
    let unregisterForceExit = null;
    /** @type {any} */
    let child = null;

    const detachTarget = (ev, fn) => {
      if (!signalTarget || !fn) return;
      if (typeof signalTarget.off === 'function') {
        signalTarget.off(ev, fn);
      } else if (typeof signalTarget.removeListener === 'function') {
        signalTarget.removeListener(ev, fn);
      }
    };

    const terminateChild = (force = false) => {
      if (!child || childExited) return;
      if (killTreeFn && Number.isInteger(child.pid) && child.pid > 0) {
        try {
          killTreeFn(child.pid, safeEnv);
        } catch {}
      }
      try {
        child.kill(force ? 'SIGKILL' : 'SIGTERM');
      } catch {
        try {
          child.kill();
        } catch {}
      }
      if (!force && !killTimer) {
        killTimer = setTimeout(() => {
          terminateChild(true);
        }, 500);
        if (typeof killTimer.unref === 'function') killTimer.unref();
      }
    };

    const onAbort = () => {
      terminateChild(false);
    };

    const onLocalSigint = () => {
      localCancelled = true;
      localCancelExitCode = 130;
      if (!opts.signalTarget) process.exitCode = 130;
      terminateChild(false);
    };

    const onLocalSigterm = () => {
      localCancelled = true;
      localCancelExitCode = 143;
      if (!opts.signalTarget) process.exitCode = 143;
      terminateChild(false);
    };

    const cleanup = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      } else {
        detachTarget('SIGINT', onLocalSigint);
        detachTarget('SIGTERM', onLocalSigterm);
      }
      if (unregisterForceExit) {
        unregisterForceExit();
        unregisterForceExit = null;
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const fallbackToStdout = () => {
      if (settled) return;
      settled = true;
      cleanup();
      stdout.write(directOutput);
      resolve({ paged: false, fallback: true });
    };

    const failAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const abortErr = createAbortError(
        localCancelExitCode === 143 ? 'Pager terminated by SIGTERM' : 'Pager aborted'
      );
      if (localCancelExitCode !== null) {
        /** @type {any} */ (abortErr).exitCode = localCancelExitCode;
      }
      reject(abortErr);
    };

    const failError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    try {
      child = spawnFn(pager.command, pager.args, {
        cwd: safeCwd,
        env: safeEnv,
        stdio: ['pipe', 'inherit', 'inherit'],
        shell: false,
        windowsHide: false,
      });
    } catch (err) {
      ctx?.debugLog?.('pager:fallback', { command: pager.command, error: err?.code || err?.message });
      fallbackToStdout();
      return;
    }

    unregisterForceExit = registerForceExitHook(() => {
      terminateChild(true);
    });

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    } else if (signalTarget && typeof signalTarget.on === 'function') {
      signalTarget.on('SIGINT', onLocalSigint);
      signalTarget.on('SIGTERM', onLocalSigterm);
    }

    child.once('spawn', () => {
      spawned = true;
    });

    child.once('exit', () => {
      childExited = true;
    });

    if (child.stdin) {
      child.stdin.on('error', (err) => {
        const code = err?.code;
        if (code === 'EPIPE' || code === 'EOF' || code === 'ERR_STREAM_DESTROYED' || code === 'ECONNRESET') {
          return;
        }
        ctx?.debugLog?.('pager:stdin-error', { command: pager.command, error: code || err?.message });
      });
    }

    child.once('error', (err) => {
      childExited = true;
      ctx?.debugLog?.('pager:fallback', { command: pager.command, error: err?.code || err?.message });
      if (signal?.aborted || localCancelled) {
        failAbort();
        return;
      }
      if (!spawned) {
        fallbackToStdout();
        return;
      }
      failError(
        new CliError(`Pager "${cleanSingleLine(path.basename(pager.command))}" failed: ${err?.message || 'unknown error'}`, {
          exitCode: 1,
          code: 'PAGER_FAILED',
          hint: 'Check your PAGER setting or re-run with --no-pager.',
        })
      );
    });

    child.once('close', (code, sig) => {
      childExited = true;
      if (settled) return;
      if (signal?.aborted || localCancelled) {
        failAbort();
        return;
      }
      if (code === 0 || sig === 'SIGPIPE' || sig === 'SIGINT' || sig === 'SIGTERM') {
        finish({ paged: true, fallback: false, command: pager.command });
        return;
      }
      if (!spawned) {
        ctx?.debugLog?.('pager:fallback', { command: pager.command, status: code, signal: sig });
        fallbackToStdout();
        return;
      }
      failError(
        new CliError(
          `Pager "${cleanSingleLine(path.basename(pager.command))}" exited with status ${code ?? sig ?? 'unknown'}.`,
          {
            exitCode: 1,
            code: 'PAGER_FAILED',
            hint: 'Check your PAGER setting or re-run with --no-pager.',
          }
        )
      );
    });

    if (child.stdin) {
      try {
        // The child's stdin bypasses the stdout filter, so remove the verbatim markers here.
        child.stdin.end(isAsciiMode() ? asciiFold(output) : output);
      } catch {}
    }
  });
}

/**
 * Compute optimal string alignment (restricted Damerau-Levenshtein) edit distance between two strings,
 * treating adjacent character transpositions (e.g. `stauts` -> `status`) as edit distance 1.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export { damerauLevenshtein };

/**
 * Suggest the closest known CLI command (preferring canonical names over aliases) for a typo,
 * or return `null` when no sufficiently close match exists.
 *
 * @param {string} rawCmd
 * @returns {string | null}
 */
export function suggestCommand(rawCmd) {
  const input = String(rawCmd ?? '').trim().toLowerCase();
  if (!input || input.length > 64) return null;

  const maxDist = input.length <= 2 ? 1 : input.length <= 5 ? 2 : 3;
  /** @type {Array<{ token: string, canonical: string, isCanonical: boolean }>} */
  const candidates = [];
  for (const spec of COMMAND_SPECS) {
    candidates.push({ token: spec.name, canonical: spec.name, isCanonical: true });
    for (const alias of spec.aliases) {
      candidates.push({ token: alias, canonical: spec.name, isCanonical: false });
    }
  }

  let bestMatch = null;
  let bestDist = Infinity;
  let bestIsCanonical = false;
  let bestRatio = Infinity;

  for (const cand of candidates) {
    const target = cand.token.toLowerCase();
    if (Math.abs(input.length - target.length) > maxDist) continue;
    const dist = damerauLevenshtein(input, target);
    if (dist === 0 || dist > maxDist) continue;
    const maxLen = Math.max(input.length, target.length);
    const ratio = dist / maxLen;
    if (ratio > 0.5) continue;
    if (
      dist < bestDist ||
      (dist === bestDist && cand.isCanonical && !bestIsCanonical) ||
      (dist === bestDist && cand.isCanonical === bestIsCanonical && ratio < bestRatio)
    ) {
      bestDist = dist;
      bestIsCanonical = cand.isCanonical;
      bestRatio = ratio;
      bestMatch = cand.canonical;
    }
  }
  return bestMatch;
}

/**
 * Suggest the closest valid flag for a given command spec (or root invocation),
 * or return `null` when no sufficiently close match exists.
 *
 * @param {string} rawFlag
 * @param {import('../types.js').CliCommandSpec | null} [spec]
 * @returns {string | null}
 */
export function suggestFlag(rawFlag, spec = null) {
  const trimmed = String(rawFlag ?? '').trim();
  if (!trimmed || !trimmed.startsWith('-') || trimmed.length > 64) return null;
  const flagPart = trimmed.includes('=') ? trimmed.slice(0, trimmed.indexOf('=')) : trimmed;
  const allowed = spec ? [...new Set([...GLOBAL_FLAGS, ...spec.allowedFlags])] : [...ROOT_ALLOWED_FLAGS];

  // Single-character short flag typo: only suggest a case-insensitive exact match (e.g. -Q -> -q, -H -> -h)
  if (/^-[^-]$/.test(flagPart)) {
    const lower = flagPart.toLowerCase();
    const caseMatch = allowed.find((f) => f.length === 2 && f.toLowerCase() === lower && f !== flagPart);
    return caseMatch || null;
  }

  const inputCore = flagPart.replace(/^-+/, '').toLowerCase();
  if (!inputCore) return null;

  // 1-2 char double-dash typos like `--h` -> `-h` or `--q` -> `-q`
  if (inputCore.length <= 2) {
    const exactCore = allowed.find((f) => f.replace(/^-+/, '').toLowerCase() === inputCore);
    return exactCore || null;
  }

  const maxCoreDist = inputCore.length <= 4 ? 1 : inputCore.length <= 7 ? 2 : 3;
  let bestFlag = null;
  let bestDist = Infinity;
  let bestFullDist = Infinity;

  for (const cand of allowed) {
    const candCore = cand.replace(/^-+/, '').toLowerCase();
    if (candCore.length < 2) continue;
    if (Math.abs(inputCore.length - candCore.length) > maxCoreDist) continue;
    const coreDist = damerauLevenshtein(inputCore, candCore);
    if (coreDist > maxCoreDist) continue;
    const maxLen = Math.max(inputCore.length, candCore.length);
    if (coreDist / maxLen > 0.45) continue;
    const fullDist = damerauLevenshtein(flagPart.toLowerCase(), cand.toLowerCase());
    if (coreDist < bestDist || (coreDist === bestDist && fullDist < bestFullDist)) {
      bestDist = coreDist;
      bestFullDist = fullDist;
      bestFlag = cand;
    }
  }
  return bestFlag;
}

/**
 * Create a standardized exit-2 UNKNOWN_COMMAND CliError with an optional edit-distance suggestion.
 *
 * @param {string} rawCmd
 * @returns {CliError}
 */
export function createUnknownCommandError(rawCmd) {
  const safeCmd = cleanSingleLine(rawCmd);
  const retired = RETIRED_COMMAND_ALIASES[safeCmd.toLowerCase()];
  if (retired) {
    return new CliError(`Command alias \`hm ${safeCmd}\` was removed in v3.0.0.`, {
      exitCode: 2,
      code: 'UNKNOWN_COMMAND',
      hint: retired.hint,
      details: { removedAlias: safeCmd.toLowerCase(), replacement: retired.replacement },
    });
  }
  const suggestion = suggestCommand(safeCmd);
  const message = suggestion
    ? `Unknown command: ${safeCmd}. Did you mean \`hm ${suggestion}\`?`
    : `Unknown command: ${safeCmd}.`;
  return new CliError(message, {
    exitCode: 2,
    code: 'UNKNOWN_COMMAND',
    hint: "Run 'hm --help' to see available commands.",
    ...(suggestion ? { details: { suggestion: `hm ${suggestion}` } } : {}),
  });
}

export function validateFlagsForSpec(spec, flags, positional = null) {
  const allowed = spec ? new Set([...GLOBAL_FLAGS, ...spec.allowedFlags]) : ROOT_ALLOWED_FLAGS;
  for (const f of flags) {
    if (!allowed.has(f)) {
      const safeFlag = cleanSingleLine(f);
      if (spec && (f === '--update' || f === '-U')) {
        throw new CliError(`Option "${f}" cannot be combined with \`hm ${spec.name}\`.`, {
          exitCode: 2,
          code: 'ROOT_UPDATE_WITH_COMMAND',
          hint: "Run 'hm --update' (shorthand for 'hm update') on its own to update hm, or 'hm discover --update' to refresh the Discover registry.",
        });
      }
      if (spec?.name === 'launch' && f === '--session') {
        throw new CliError('Option `--session` on `hm launch` was renamed to `--new-session` in v3.0.0.', {
          exitCode: 2,
          code: 'UNKNOWN_OPTION',
          hint: "Use 'hm launch <agent> --new-session' instead.",
          details: { suggestion: '--new-session' },
        });
      }
      const suggestion = suggestFlag(safeFlag, spec);
      const baseMsg = spec
        ? `Unknown or unsupported option "${safeFlag}" for \`hm ${spec.name}\`.`
        : `Unknown option "${safeFlag}".`;
      const message = suggestion ? `${baseMsg} Did you mean \`${suggestion}\`?` : baseMsg;
      throw new CliError(message, {
        exitCode: 2,
        code: 'UNKNOWN_OPTION',
        hint: spec
          ? `Run 'hm ${spec.name} --help' for valid options.`
          : "Run 'hm --help' for valid options.",
        ...(suggestion ? { details: { suggestion } } : {}),
      });
    }
  }
  if (positional) validatePositionalsForSpec(spec, positional);
  return true;
}

/**
 * Reject stray positional arguments for commands whose spec declares `maxPositionals` (exit 2).
 * Specs without the field keep validating their own positionals.
 *
 * @param {import('../types.js').CliCommandSpec | null | undefined} spec
 * @param {string[]} positional
 * @returns {true}
 */
export function validatePositionalsForSpec(spec, positional) {
  const max = spec?.maxPositionals;
  const args = Array.isArray(positional) ? positional : [];
  if (!Number.isInteger(max) || args.length <= max) return true;
  const stray = cleanSingleLine(args[max]);
  const extraCount = args.length - max - 1;
  const more = extraCount > 0 ? ` (and ${extraCount} more)` : '';
  const takes = max === 0 ? 'takes no positional arguments' : `takes at most ${max} positional argument${max === 1 ? '' : 's'}`;
  throw new CliError(`Unexpected argument "${stray}"${more}: \`hm ${spec.name}\` ${takes}.`, {
    exitCode: 2,
    code: 'UNEXPECTED_ARG',
    usage: spec.usage,
    hint: `Run 'hm ${spec.name} --help' for details.`,
  });
}

function formatHelpOptions(flags, describe = (flag) => FLAG_DESCRIPTIONS[flag] || '') {
  const width = Math.max(16, ...flags.map((flag) => visibleLength(flag)));
  return flags.map((flag) =>
    `  ${padRight(c.cyan(flag), width)} ${describe(flag)}`
  ).join('\n');
}

export function printCommandHelp(spec) {
  console.log(`\n${c.bold(c.cyan(`hm ${spec.name}`))} — ${spec.summary}\n`);
  console.log(`${c.bold('Usage:')}\n  ${spec.usage}`);
  if (spec.aliases.length > 0) {
    console.log(`\n${c.bold('Aliases:')}\n  ${spec.aliases.join(', ')}`);
  }
  if (spec.allowedFlags.length > 0) {
    console.log(`\n${c.bold('Options:')}`);
    console.log(formatHelpOptions(spec.allowedFlags));
  }
  console.log(`\n${c.bold('Global Options:')}\n${formatHelpOptions(GLOBAL_FLAGS)}`);
  if (spec.examples.length > 0) {
    console.log(`\n${c.bold('Examples:')}`);
    for (const ex of spec.examples) {
      console.log(`  ${ex}`);
    }
  }
  console.log(`\n${c.bold('Docs & Issues:')}`);
  console.log(`  Docs:   ${linkUrl(HM_DOCS_URL, HM_DOCS_URL, process.stdout)}`);
  console.log(`  Issues: ${linkUrl(HM_ISSUES_URL, HM_ISSUES_URL, process.stdout)}`);
  console.log('');
}

const HELP_COMMAND_SIGNATURES = {
  status: 'hm status [--fresh] [--plain|--json]',
  check: 'hm check [--plain|--json]',
  refresh: 'hm refresh [id] [--local|--versions|--all] [-q] [--json]',
  update: 'hm update [id|--all] [-n|--check] [-q]',
  'update-node': 'hm update-node [-n|--check] [--relaunch] [-y] [--json]',
  install: 'hm install <id> [-n] [-q]',
  uninstall: 'hm uninstall <id> [-n] [-y]',
  launch: 'hm launch <agent> [--split|--window|--new-session]',
  workspace: 'hm workspace <list|up [name]> [--dry-run|-n]',
  discover: 'hm discover [kind] [--plain|--json]',
  changelog: 'hm changelog <id> [--fresh]',
  doctor: 'hm doctor [id|fix [kind]|--live|--project|--report]',
  repair: 'hm repair <id|--all> [-n] [-y] [-q]',
  dedupe: 'hm dedupe [id] [-n] [-y] [--json]',
  clean: 'hm clean [--all|--purge] [-n] [-y] [--json]',
  backup: 'hm backup <create|list|show|diff|restore|rollback|pin|unpin|delete|prune|export|import>',
  undo: 'hm undo [--harness <id>] [--action <type>] [--path <path>] [-n] [-y]',
  'self-update': 'hm self-update [--check|-n|--apply] [-f]',
  ecosystem: 'hm ecosystem [--plain|--json]',
  mcp: 'hm mcp [sync] [--grouped] [--plain|--json]',
  'mcp-server': 'hm mcp-server [--allow-write] [--session <dir>] | hm mcp-server install|uninstall|verify [--harnesses <list>|--all-harnesses] [--json|--format <text|json>] [--dry-run] [--force] [--allow-write]',
  skills: 'hm skills [sync] [--diff <name>] [--json]',
  lsp: 'hm lsp [--plain|--json]',
  rules: 'hm rules [sync] [--budget] [--cwd <dir>] [--plain|--json]',
  hooks: 'hm hooks [--plain|--json]',
  statusline: 'hm statusline [sync|render] [--preset <name>] [--dry-run|-n]',
  desktop: 'hm desktop [--plain|--json]',
  ps: 'hm ps [--plain|--json]',
  sessions: 'hm sessions [id] [--usage] [--plain|--json]',
  usage: 'hm usage [id] [--days <N>] [--plain|--json]',
  shell: 'hm shell [--show <name|path>] [--diff [name|path]]',
  dotfiles: 'hm dotfiles <status|link|unlink|export|protect>',
  wsl: 'hm wsl [stop <distro>|shutdown|--scan]',
  config: 'hm config [key [value]]',
  registry: 'hm registry <status|update>',
  log: 'hm log [clear] [--limit <N|all>]',
  errors: 'hm errors [list|upload|dismiss|clear]',
  'bug-report': 'hm bug-report [--open|--gh|-o <path>]',
  'troubleshoot-report': 'hm troubleshoot-report <bug|fix|recheck> [--json-stdin] [--session <dir>]',
  remote: 'hm remote <sessions|spawn|info|screen|state|...>',
  completion: 'hm completion <pwsh|bash|zsh|fish>',
  help: 'hm help [subcommand]',
  version: 'hm version',
};

export function printHelp() {
  const groupBlocks = [];
  for (const groupName of HELP_COMMAND_GROUPS) {
    const specs = COMMAND_SPECS.filter((s) => (s.group || 'Config & Tools') === groupName);
    if (specs.length === 0) continue;
    const rows = specs.map((spec) => {
      const sig = HELP_COMMAND_SIGNATURES[spec.name] || `hm ${spec.name}`;
      const aliasSuffix = spec.aliases.length > 0 ? ` (alias: ${spec.aliases.join(', ')})` : '';
      return `    ${padRight(c.cyan(sig), 44)} ${spec.summary}${aliasSuffix}`;
    });
    groupBlocks.push(`  ${c.bold(groupName)}:\n${rows.join('\n')}`);
  }

  console.log(`
${c.bold(c.cyan(`harness-mgr (hm) v${getAppVersion()}`))} — Inspect, update, deduplicate & discover AI coding harnesses

${c.bold('Usage:')}
  hm [global-options]                  Launch interactive Terminal TUI (or plain status on non-TTY/TERM=dumb)
  hm <command> [options] [args...]     Run a CLI subcommand
  hm help [subcommand]                 Show general help or scoped help for any subcommand (\`<cmd> --help\`)
  hm version                           Show installed hm version
  hm update [--check|-n|--apply]       Update hm itself
  hm --update, -U                      Shorthand for \`hm update\`

${c.bold('Examples:')}
  hm                                   # Open interactive Terminal TUI
  hm status --fresh                    # Live-check installed harnesses and latest versions
  hm status --plain                    # Tab-separated output (1 record/line) for awk/cut/grep
  hm doctor fix --dry-run              # Preview automated fixes without modifying files
  hm update                            # Update hm itself
  hm update --all -q                   # Quietly update all outdated harnesses
  hm discover --new --trending         # Browse new & trending AI harnesses, MCPs & skills
  hm registry update                   # Refresh Discover catalog registry and show diff
  hm discover --help                   # Show scoped help and examples for a subcommand

${c.bold('Commands:')}
${groupBlocks.join('\n\n')}

${c.bold('Global Options:')}
${formatHelpOptions(GLOBAL_FLAGS)}

${c.bold('Root Options:')}
${formatHelpOptions([...ROOT_ALLOWED_FLAGS].filter((flag) => !GLOBAL_FLAG_SET.has(flag)), describeRootFlag)}

${c.bold('Environment:')}
  NO_COLOR / HM_NO_COLOR        Disable ANSI colors and terminal links when non-empty
  FORCE_COLOR                   Force ANSI colors when non-zero (overridden by --json, --plain, --no-color, NO_COLOR, HM_NO_COLOR, or TERM=dumb)
  TERM=dumb                     Disable ANSI colors and fall back from interactive TUI to plain \`hm status\` output
  DEBUG                         Standard debug filter (\`1\`, \`*\`, \`hm\`, \`hm:*\`, \`harness-mgr\`, with \`-hm\` negation)
  HM_DEBUG=1                    Emit timestamped diagnostic details to stderr
  HM_OFFLINE=1                  Block all outbound HTTP(S) network requests (overrides \`hm config offline\`; overridden by \`--offline\`)
  HM_DEBUG_NET=1                Print every redacted outbound HTTP(S) request URL and purpose to stderr (same as \`--trace-net\`)
  HM_NO_GITHUB_AUTH=1           Do not attach ambient \`GITHUB_TOKEN\`/\`GH_TOKEN\` to \`api.github.com\` requests
  HM_TIMEOUT=<duration>         Default timeout for network requests and \`hm doctor --live\` probes (overridden by \`--timeout\`)
  HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY  Standard corporate HTTP(S) proxy & bypass rules
  PAGER                         Override TTY pager for long outputs (default: \`less -FIRX\` on POSIX; set \`PAGER=""\` to disable)
  HM_THEME=<id>                 Override the default TUI color theme
  HM_OSC_PROGRESS=0|1           Force OSC 9;4 taskbar/tab progress off (0) or on (1) (overrides \`hm config osc-progress\`)

${c.bold('Docs & Issues:')}
  Docs:   ${linkUrl(HM_DOCS_URL, HM_DOCS_URL, process.stdout)}
  Issues: ${linkUrl(HM_ISSUES_URL, HM_ISSUES_URL, process.stdout)}
`);
}

export function buildBugReportUrl(err, cmd = null) {
  const ver = getAppVersion();
  const errName = cleanSingleLine(err?.name || 'Error').slice(0, 40) || 'Error';
  const errCode = typeof err?.code === 'string' && /^[A-Z0-9_-]{1,24}$/i.test(err.code) ? ` (${err.code})` : '';
  const knownSpec = findCommandSpec(cmd);
  const safeCmd = knownSpec ? `hm ${knownSpec.name}` : cmd ? 'hm <custom>' : 'hm';
  const title = `Bug report: hm v${ver} crash (${errName}${errCode})`;
  const body = [
    `**hm version:** v${ver}`,
    `**Node.js:** v${process.versions.node}`,
    `**OS / Arch:** ${process.platform} (${process.arch})`,
    `**Command:** \`${safeCmd}\``,
    '',
    '### Steps to reproduce',
    '<!-- Describe what you ran and paste the error output (redact any private paths or tokens). -->',
  ].join('\n');
  return `https://github.com/${HM_GITHUB_REPO}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
}
