import { damerauLevenshtein } from '../../edit-distance.js';
import {
  GLOBAL_FLAGS,
  KNOWN_SHORT_FLAGS,
  ROOT_ALLOWED_FLAGS,
  VALUE_FLAG_MAP,
} from './constants.js';
import { REMOVED_COMMANDS, RETIRED_COMMAND_ALIASES } from '../command-specs.js';
import { resolveWslOptionAfterParse } from '../wsl-args.js';
import { findCommandSpec, COMMAND_SPECS } from './commands.js';
import { cleanSingleLine } from './format.js';
import { CliError } from './errors.js';

export { damerauLevenshtein };

const isSignedNumeric = (tok) => typeof tok === 'string' && /^-\d/.test(tok);

/**
 * @param {string[]} rawArgs
 * @param {number} fromIdx
 * @returns {boolean}
 */
function isLaunchSubcommandAhead(rawArgs, fromIdx) {
  for (let j = fromIdx + 1; j < rawArgs.length; j++) {
    const tok = rawArgs[j];
    if (tok === '--') return false;
    if (tok.startsWith('-')) {
      const eq = tok.indexOf('=');
      if (eq === -1) {
        const meta = VALUE_FLAG_MAP.get(tok);
        if (meta && tok !== '--session' && tok !== '--wsl') j += 1;
      }
      continue;
    }
    return tok.toLowerCase() === 'launch';
  }
  return false;
}

const CUSTOM_VALUE_FLAG_RULES = new Map([
  [
    '--theme',
    {
      field: 'cliThemeOverride',
      spaceErr: 'Option `--theme` requires a theme id (run `hm config theme list` to see available themes).',
      eqErr: 'Option `--theme` requires a non-empty theme id (run `hm config theme list`).',
      eqRejectDash: true,
    },
  ],
  [
    '--limit',
    {
      field: 'cliLimitOverride',
      spaceErr: 'Option `--limit` requires a number or `all` (e.g. `--limit 10` or `--limit all`).',
      eqErr: 'Option `--limit` requires a number or `all`.',
      allowSignedSpace: true,
      allowSignedEq: true,
      eqRejectDash: true,
    },
  ],
  [
    '--timeout',
    {
      field: 'cliTimeoutOverride',
      spaceErr: 'Option `--timeout` requires a positive duration (e.g. `--timeout 10s`, `--timeout 500ms`, or `--timeout 2m`).',
      eqErr: 'Option `--timeout` requires a positive duration (e.g. `--timeout=10s`, `--timeout=500ms`, or `--timeout=2m`).',
      allowSignedSpace: true,
    },
  ],
  [
    '--diff',
    {
      field: 'cliDiffTarget',
      optionalSpace: true,
      eqErr: 'Option `--diff` requires a non-empty target (e.g. `hm skills --diff <name>` or `hm sbom --diff -1`).',
      eqRejectDash: true,
    },
  ],
  [
    '--category',
    {
      field: 'cliCategoryOverride',
      spaceErr: 'Option `--category` requires a Discover sub-category slug or alias (e.g. orchestrators, sandboxes, ai-ide, docs-search, writing, python, cli-agent).',
      eqErr: 'Option `--category` requires a non-empty Discover sub-category slug or alias (e.g. orchestrators, sandboxes, ai-ide, docs-search, writing, python, cli-agent).',
      eqRejectDash: true,
    },
  ],
  [
    '--note',
    {
      field: 'cliNote',
      spaceErr: 'Option `--note` requires a non-empty note string (e.g. `--note "before edit"`).',
      eqErr: 'Option `--note` requires a non-empty note string (e.g. `--note="before edit"`).',
    },
  ],
  [
    '--days',
    {
      field: 'cliDays',
      spaceErr: 'Option `--days` requires a number of days (e.g. `--days 14`).',
      eqErr: 'Option `--days` requires a number of days (e.g. `--days=14`).',
      allowSignedSpace: true,
    },
  ],
  [
    '--action',
    {
      field: 'cliAction',
      spaceErr: 'Option `--action` requires an action type (e.g. `hm log --action update`).',
      eqErr: 'Option `--action` requires a non-empty action type (e.g. `hm log --action=update`).',
      eqRejectDash: true,
    },
  ],
  [
    '--cwd',
    {
      field: 'cliCwd',
      spaceErr: 'Option `--cwd` requires a directory path (e.g. `--cwd ./my-repo`).',
      eqErr: 'Option `--cwd` requires a non-empty directory path (e.g. `--cwd=./my-repo`).',
      // Exact value (trim only detects empty input): a directory name can end in a space
      preserveEqWhitespace: true,
    },
  ],
  [
    '--format',
    {
      field: 'cliFormat',
      spaceErr: 'Option `--format` requires a format name (`text`, `json`, `plain`, or `github`).',
      eqErr: 'Option `--format` requires a format name (`text`, `json`, `plain`, or `github`).',
      eqRejectDash: true,
    },
  ],
  [
    '--title',
    {
      field: 'cliTitle',
      spaceErr: 'Option `--title` requires a non-empty issue title string (e.g. `--title "Doctor warning"`).',
      eqErr: 'Option `--title` requires a non-empty issue title string.',
    },
  ],
  [
    '--description',
    {
      field: 'cliDescription',
      spaceErr: 'Option `--description` requires a non-empty description string.',
      eqErr: 'Option `--description` requires a non-empty description string.',
    },
  ],
]);

const GENERIC_VALUE_FLAG_FIELD_MAP = new Map([
  ['--remote-listen', 'cliRemoteListen'],
  ['--remote-tls-cert', 'cliRemoteTlsCert'],
  ['--remote-tls-key', 'cliRemoteTlsKey'],
  ['--remote-ttl', 'cliRemoteTtl'],
  ['--url', 'cliRemoteUrl'],
  ['--token-file', 'cliTokenFile'],
  ['--token-env', 'cliTokenEnv'],
  ['--ca', 'cliCaFile'],
  ['--pid', 'cliPid'],
  ['--session', 'cliSessionFile'],
  ['--session-file', 'cliSessionFile'],
  ['--cols', 'cliCols'],
  ['--rows', 'cliRows'],
  ['--out', 'cliOutPath'],
  ['--actions', 'cliSoakActions'],
  ['--thresholds', 'cliThresholdsPath'],
  ['--scenario', 'cliScenario'],
  ['--tab', 'cliWaitTab'],
  ['--modal', 'cliWaitModal'],
  ['--text', 'cliWaitText'],
  ['--on-drift', 'cliOnDrift'],
  ['--strategy', 'cliStrategy'],
  ['--feed', 'cliFeed'],
  ['--source', 'cliSource'],
  ['--repo', 'cliSourceDir'],
  ['--targets', 'cliTargets'],
  ['--harnesses', 'cliHarnesses'],
  ['--harness', 'cliHarness'],
  ['--path', 'cliPath'],
  ['--trigger', 'cliTrigger'],
  ['--show', 'cliShow'],
  ['--preset', 'cliPreset'],
  ['--segments', 'cliSegments'],
  ['--globs', 'cliGlobs'],
  ['--paths', 'cliPaths'],
  ['--dir', 'cliDir'],
  ['--emit-script', 'cliEmitScript'],
  ['--repro-bundle', 'cliReproBundle'],
  ['--group', 'cliGroup'],
  ['--from-snapshot', 'cliFromSnapshot'],
  ['--passphrase-file', 'cliPassphraseFile'],
  ['--key-file', 'cliKeyFile'],
  ['--recovery-key-file', 'cliRecoveryKeyFile'],
  ['--rclone-path', 'cliRclonePath'],
  ['--grace-days', 'cliGraceDays'],
  ['--machine', 'cliMachine'],
  ['--snapshot', 'cliSnapshot'],
]);

function createInitialParseState() {
  return {
    cliThemeOverride: null,
    cliLimitOverride: null,
    cliTimeoutOverride: null,
    cliDiffTarget: null,
    diffMissingValue: false,
    cliShow: null,
    cliCategoryOverride: null,
    cliNote: null,
    cliAction: null,
    cliCwd: null,
    cliDays: null,
    cliFormat: null,
    cliScope: null,
    cliTitle: null,
    cliDescription: null,
    cliSavePath: null,
    cliRemoteListen: null,
    cliRemoteTlsCert: null,
    cliRemoteTlsKey: null,
    cliRemoteTtl: null,
    cliRemoteUrl: null,
    cliTokenFile: null,
    cliTokenEnv: null,
    cliCaFile: null,
    cliPid: null,
    cliSessionFile: null,
    sessionEqualsForm: false,
    cliCols: null,
    cliOutPath: null,
    cliSoakActions: null,
    cliThresholdsPath: null,
    cliScenario: null,
    cliRows: null,
    cliWaitTab: null,
    cliWaitModal: null,
    cliWaitText: null,
    cliOnDrift: null,
    cliStrategy: null,
    cliFeed: null,
    cliSource: null,
    cliSourceDir: null,
    cliTargets: null,
    cliHarnesses: null,
    cliHarness: null,
    cliPath: null,
    cliTrigger: null,
    cliPreset: null,
    cliSegments: null,
    cliGlobs: null,
    cliPaths: null,
    cliDir: null,
    cliEmitScript: null,
    cliReproBundle: null,
    cliGroup: null,
    cliFromSnapshot: null,
    cliPassphraseFile: null,
    cliKeyFile: null,
    cliRecoveryKeyFile: null,
    cliRclonePath: null,
    cliGraceDays: null,
    cliMachine: null,
    cliSnapshot: null,
    cliArgError: null,
  };
}

function assignGenericValueFlag(keyName, val, state) {
  if (keyName === '--source') {
    state.cliSource = val;
    state.cliSourceDir = val;
    return;
  }
  const field = GENERIC_VALUE_FLAG_FIELD_MAP.get(keyName);
  if (field) state[field] = val;
}

/**
 * Parse one custom or output-path value flag token. Returns updated index, or `-1` when not matched.
 *
 * @param {string} a
 * @param {string[]} rawArgs
 * @param {number} i
 * @param {Set<string>} flags
 * @param {string[]} nonFlags
 * @param {ReturnType<typeof createInitialParseState>} state
 * @returns {number}
 */
function parseCustomValueFlag(a, rawArgs, i, flags, nonFlags, state) {
  const eq = a.indexOf('=');
  if (a === '--scope' || a.startsWith('--scope=')) {
    flags.add('--scope');
    const next = rawArgs[i + 1];
    let nextIdx = i;
    const val = a === '--scope' ? (next && !next.startsWith('-') ? rawArgs[++nextIdx] : '') : a.slice('--scope='.length);
    state.cliScope = val.trim().toLowerCase();
    if (!state.cliScope && !state.cliArgError) {
      state.cliArgError = 'Option `--scope` requires a value.';
    }
    return nextIdx;
  }

  if (a === '--save' || a === '--output' || a === '-o') {
    flags.add(a);
    const next = rawArgs[i + 1];
    if (!next || (next.startsWith('-') && next !== '-')) {
      if (!state.cliArgError) {
        state.cliArgError = `Option \`${a}\` requires an output file path (e.g. \`${a} ./hm-diagnostics.md\` or \`${a} -\`).`;
      }
      return i;
    }
    const val = rawArgs[i + 1];
    state.cliSavePath = val;
    if (a !== '--save') state.cliOutPath = val;
    return i + 1;
  }

  if (a.startsWith('--save=') || a.startsWith('--output=') || a.startsWith('-o=')) {
    const keyName = a.slice(0, eq);
    flags.add(keyName);
    const val = a.slice(eq + 1).trim();
    if (!val) {
      if (!state.cliArgError) {
        state.cliArgError = `Option \`${keyName}\` requires an output file path (e.g. \`${keyName}=./hm-diagnostics.md\`).`;
      }
      return i;
    }
    state.cliSavePath = val;
    if (keyName !== '--save') state.cliOutPath = val;
    return i;
  }

  if (eq === -1) {
    const rule = CUSTOM_VALUE_FLAG_RULES.get(a);
    if (!rule) return -1;
    flags.add(a);
    const next = rawArgs[i + 1];
    const allowNegDiffOffset =
      a === '--diff' && typeof next === 'string' && /^-\d+$/.test(next) && nonFlags[0]?.toLowerCase() === 'sbom';
    const invalidNext =
      !next || (next.startsWith('-') && !(rule.allowSignedSpace && isSignedNumeric(next)) && !allowNegDiffOffset);
    if (invalidNext) {
      if (rule.optionalSpace) state.diffMissingValue = true;
      else if (!state.cliArgError) state.cliArgError = rule.spaceErr;
      return i;
    }
    state[rule.field] = rawArgs[i + 1];
    return i + 1;
  }

  const keyName = a.slice(0, eq);
  const rule = CUSTOM_VALUE_FLAG_RULES.get(keyName);
  if (!rule) return -1;
  flags.add(keyName);
  const rawVal = a.slice(eq + 1);
  const val = rule.preserveEqWhitespace ? rawVal : rawVal.trim();
  const isEmpty = rule.preserveEqWhitespace ? !val.trim() : !val;
  const allowNegDiffOffset =
    keyName === '--diff' && /^-\d+$/.test(val) && nonFlags[0]?.toLowerCase() === 'sbom';
  const rejectedDash =
    Boolean(rule.eqRejectDash) &&
    val.startsWith('-') &&
    !(rule.allowSignedEq && isSignedNumeric(val)) &&
    !allowNegDiffOffset;
  if (isEmpty || rejectedDash) {
    if (!state.cliArgError) state.cliArgError = rule.eqErr;
    return i;
  }
  state[rule.field] = val;
  return i;
}

/**
 * Parse one generic value flag token (space or `=` form). Returns updated index, or `-1` when not matched.
 *
 * @param {string} a
 * @param {string[]} rawArgs
 * @param {number} i
 * @param {Set<string>} flags
 * @param {string[]} nonFlags
 * @param {ReturnType<typeof createInitialParseState>} state
 * @returns {number}
 */
function parseGenericValueFlag(a, rawArgs, i, flags, nonFlags, state) {
  if (
    a === '--session' &&
    (nonFlags[0]?.toLowerCase() === 'launch' || (nonFlags.length === 0 && isLaunchSubcommandAhead(rawArgs, i)))
  ) {
    flags.add('--session');
    return i;
  }

  if (GENERIC_VALUE_FLAG_FIELD_MAP.has(a)) {
    flags.add(a);
    const next = rawArgs[i + 1];
    const flagMeta = VALUE_FLAG_MAP.get(a);
    // `--text` accepts dash-prefixed values, but never swallows a help flag (#522).
    const nonEmptyNext = typeof next === 'string' && (a === '--text' ? next.length > 0 : next.trim().length > 0);
    const allowsNext =
      nonEmptyNext &&
      (!next.startsWith('-') ||
        (Boolean(flagMeta?.allowAnyValue) && next !== '-h' && next !== '--help') ||
        (Boolean(flagMeta?.allowDash) && next === '-') ||
        (Boolean(flagMeta?.signedNumber) && isSignedNumeric(next)));
    if (!allowsNext) {
      if (!state.cliArgError) state.cliArgError = `Option \`${a}\` requires a value.`;
      return i;
    }
    assignGenericValueFlag(a, rawArgs[i + 1], state);
    return i + 1;
  }

  const eq = a.indexOf('=');
  if (eq === -1) return -1;
  const keyName = a.slice(0, eq);
  if (!GENERIC_VALUE_FLAG_FIELD_MAP.has(keyName)) return -1;

  const rawVal = a.slice(eq + 1);
  const val =
    keyName === '--text' || keyName === '--path' || keyName === '--dir' || keyName === '--emit-script'
      ? rawVal
      : rawVal.trim();
  flags.add(keyName);
  if (keyName === '--session') state.sessionEqualsForm = true;
  const isBlank = keyName === '--text' ? val.length === 0 : val.trim().length === 0;
  if (isBlank) {
    if (!state.cliArgError) state.cliArgError = `Option \`${keyName}\` requires a non-empty value.`;
    return i;
  }
  assignGenericValueFlag(keyName, val, state);
  return i;
}

/**
 * Parse raw CLI arguments into normalized flags, subcommand, positionals, and overrides.
 *
 * @param {string[]} argv
 * @returns {import('../../types.js').ParsedCliArgs & { cliNote: string | null, cliTimeoutOverride: string | null, cliCwd: string | null, cliFormat: string | null }}
 */
export function parseCliArgs(argv) {
  const rawArgs = Array.isArray(argv) ? [...argv] : [];
  const flags = new Set();
  const nonFlags = [];
  const nonFlagRawIndices = [];
  const wslEntries = [];
  const state = createInitialParseState();
  let afterDoubleDash = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (afterDoubleDash) {
      nonFlags.push(a);
      nonFlagRawIndices.push(i);
      continue;
    }
    if (a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (a === '--wsl') {
      flags.add('--wsl');
      const next = rawArgs[i + 1];
      wslEntries.push({ rawIdx: i, equalsValue: null, nextNonFlagIdx: next !== undefined && !next.startsWith('-') && next !== '--' ? nonFlags.length : null });
      continue;
    } else if (a.startsWith('--wsl=')) {
      flags.add('--wsl');
      const val = a.slice('--wsl='.length).trim();
      if ((!val || val.startsWith('-')) && !state.cliArgError) {
        state.cliArgError = 'Option `--wsl` requires a non-empty WSL distro name when given with `=` (e.g. `--wsl=Ubuntu`).';
      }
      wslEntries.push({ rawIdx: i, equalsValue: val && !val.startsWith('-') ? val : '', nextNonFlagIdx: null });
      continue;
    }
    const customNext = parseCustomValueFlag(a, rawArgs, i, flags, nonFlags, state);
    if (customNext !== -1) {
      i = customNext;
      continue;
    }
    const genericNext = parseGenericValueFlag(a, rawArgs, i, flags, nonFlags, state);
    if (genericNext !== -1) {
      i = genericNext;
      continue;
    }
    if (/^-\d+$/.test(a) && ['backup', 'backups', 'undo'].includes(nonFlags[0]?.toLowerCase() || '')) {
      nonFlags.push(a);
      nonFlagRawIndices.push(i);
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
      nonFlagRawIndices.push(i);
    }
  }

  const wslResolved = resolveWslOptionAfterParse({
    rawArgs, flags, nonFlags, nonFlagRawIndices, wslEntries, cliArgError: state.cliArgError, findCommandSpec,
  });
  const { cmd, positional, cliWslDistro, cliWslForwardArgs } = wslResolved;
  state.cliArgError = wslResolved.cliArgError;
  // `--session` on `hm launch` was renamed to `--new-session` in v3.0.0.
  if (cmd === 'launch' && state.sessionEqualsForm) {
    state.cliSessionFile = null;
    if (!state.cliArgError) {
      state.cliArgError = 'Option `--session` on `hm launch` was renamed to `--new-session` in v3.0.0.';
    }
  }
  if (state.diffMissingValue && !['shell', 'sbom', 'remote'].includes(findCommandSpec(cmd)?.name || '') && !state.cliArgError) {
    state.cliArgError = 'Option `--diff` requires a skill name (e.g. `hm skills --diff <name>`).';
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

  const { diffMissingValue: _diffMissingValue, sessionEqualsForm: _sessionEqualsForm, ...parsedFields } = state;
  return /** @type {import('../../types.js').ParsedCliArgs & { cliNote: string | null, cliTimeoutOverride: string | null, cliCwd: string | null, cliFormat: string | null }} */ ({
    rawArgs,
    flags,
    nonFlags,
    cmd,
    positional,
    ...parsedFields,
    cliWslDistro,
    cliWslForwardArgs,
    cliViewModeOverride,
    cliIconOverride,
    cliMouseOverride,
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
  const rawOnDrift = /** @type {any} */ (parsed).cliOnDrift;
  if (rawOnDrift !== null && rawOnDrift !== undefined) {
    const normDrift = String(rawOnDrift).trim().toLowerCase();
    if (normDrift !== 'keep-local' && normDrift !== 'pull' && normDrift !== 'overwrite') {
      const safeDrift = cleanSingleLine(rawOnDrift);
      return new CliError(
        `Invalid \`--on-drift\` value "${safeDrift}". Expected \`keep-local\`, \`pull\`, or \`overwrite\`.`,
        {
          exitCode: 2,
          code: 'INVALID_OPTION',
          hint: 'Example: `hm rules sync --on-drift keep-local` or `hm mcp sync --on-drift overwrite`.',
        }
      );
    }
  }
  const rawPreset = /** @type {any} */ (parsed).cliPreset;
  if (rawPreset !== null && rawPreset !== undefined) {
    const normPreset = String(rawPreset).trim().toLowerCase();
    if (normPreset !== 'minimal' && normPreset !== 'standard' && normPreset !== 'full') {
      return new CliError(`Invalid \`--preset\` value "${cleanSingleLine(rawPreset)}". Expected \`minimal\`, \`standard\`, or \`full\`.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Example: `hm statusline sync --preset standard --dry-run`.',
      });
    }
  }
  const rawStrategy = /** @type {any} */ (parsed).cliStrategy;
  if (rawStrategy !== null && rawStrategy !== undefined) {
    const normStrategy = String(rawStrategy).trim().toLowerCase();
    if (normStrategy !== 'link' && normStrategy !== 'copy') {
      return new CliError(`Invalid \`--strategy\` value "${cleanSingleLine(rawStrategy)}". Expected \`link\` or \`copy\`.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Example: `hm skills sync --all --strategy copy`.',
      });
    }
  }
  return null;
}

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
 * @param {import('../../types.js').CliCommandSpec | null} [spec]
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
  const lowerCmd = safeCmd.toLowerCase();
  if (Object.hasOwn(REMOVED_COMMANDS, lowerCmd)) {
    const removed = REMOVED_COMMANDS[lowerCmd];
    return new CliError(
      `Unknown command: ${safeCmd}. \`hm ${lowerCmd}\` was removed in ${removed.removedIn}; use \`${removed.replacement}\` instead.`,
      {
        exitCode: 2,
        code: 'UNKNOWN_COMMAND',
        hint: removed.hint,
        details: { suggestion: removed.replacement, removedIn: removed.removedIn },
      },
    );
  }
  if (Object.hasOwn(RETIRED_COMMAND_ALIASES, lowerCmd)) {
    const retired = RETIRED_COMMAND_ALIASES[lowerCmd];
    return new CliError(`Command alias \`hm ${safeCmd}\` was removed in v3.0.0.`, {
      exitCode: 2,
      code: 'UNKNOWN_COMMAND',
      hint: retired.hint,
      details: { removedAlias: lowerCmd, replacement: retired.replacement },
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
      if (spec?.name === 'launch' && f === '--session') {
        throw new CliError('Option `--session` on `hm launch` was renamed to `--new-session` in v3.0.0.', {
          exitCode: 2,
          code: 'UNKNOWN_OPTION',
          hint: "Use 'hm launch <agent> --new-session' instead.",
          details: { suggestion: '--new-session' },
        });
      }
      const safeFlag = cleanSingleLine(f);
      if (spec && (f === '--update' || f === '-U')) {
        throw new CliError(`Option "${f}" cannot be combined with \`hm ${spec.name}\`.`, {
          exitCode: 2,
          code: 'ROOT_UPDATE_WITH_COMMAND',
          hint: "Run 'hm --update' (shorthand for 'hm update') on its own to update hm, or 'hm discover --update' to refresh the Discover registry.",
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
 * @param {import('../../types.js').CliCommandSpec | null | undefined} spec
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
