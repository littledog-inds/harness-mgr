import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { expandTsconfigPattern, typecheckedFiles } from '../helpers/typecheck-coverage.js';
import { measureSource } from '../../scripts/lib/size-ratchet.mjs';
import { extractCliMetadataFromSource } from '../../scripts/cli-matrix.mjs';

import * as shared from '../../src/cli/shared.js';
import { DEFAULT_REPO_ROOT } from '../../src/cli/shared/constants.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

// Exact public API of the #871 facade, including the v3 additions (#525).
const EXPECTED_SHARED_EXPORTS = [
  'COMMAND_SPECS',
  'CliError',
  'DEFAULT_REGISTRY_URL',
  'DUMB_TERMINAL_FALLBACK_HINT',
  'FLAG_DESCRIPTIONS',
  'GLOBAL_FLAGS',
  'GLOBAL_FLAG_SET',
  'HM_DOCS_URL',
  'HM_GITHUB_REPO',
  'HM_ISSUES_URL',
  'INTERRUPT_NOTICE',
  'KNOWN_SHORT_FLAGS',
  'RETIRED_COMMAND_ALIASES',
  'ROOT_ALLOWED_FLAGS',
  'ROOT_FLAG_DESCRIPTIONS',
  'VALUE_FLAGS',
  'VALUE_FLAG_MAP',
  'applyCliAsciiTextMode',
  'applyNetworkStartupPolicy',
  'beginProtectedSwap',
  'buildBugReportUrl',
  'canPromptInteractively',
  'cleanSingleLine',
  'countHarnessUpdates',
  'createAbortError',
  'createCliContext',
  'createDebugLogger',
  'createUnknownCommandError',
  'damerauLevenshtein',
  'findCommandSpec',
  'findConflictingFlags',
  'formatAgeMs',
  'formatCliError',
  'getAppVersion',
  'hasActiveProtectedSwap',
  'installCliSignalHandlers',
  'isAbortError',
  'isCiEnv',
  'isDebugEnabled',
  'isDryRun',
  'isDumbTerminal',
  'isExplicitAsciiRequest',
  'isInteractiveTerminal',
  'isNoInputMode',
  'linkUrl',
  'parseCliArgs',
  'printCommandHelp',
  'printHelp',
  'promptConfirm',
  'promptLine',
  'raceWithAbort',
  'recordCliFailure',
  'redactMultilineText',
  'redactUrlForLog',
  'redactUrlsInText',
  'registerForceExitHook',
  'renderCliError',
  'resolvePagerCommand',
  'resolveRootUpdateAlias',
  'runForceExitHooks',
  'sanitizeCliErrorText',
  'sanitizeRegistryStatusForOutput',
  'setNoInputMode',
  'streamLineVerbatim',
  'suggestCommand',
  'suggestFlag',
  'throwIfAborted',
  'throwMissingArgumentError',
  'validateFlagsForSpec',
  'validateLimitValue',
  'validatePositionalsForSpec',
  'validateStartupOptions',
  'withCliActivity',
  'writePagedOutput',
];

const SUBMODULE_HOME = {
  GLOBAL_FLAGS: 'constants.js',
  VALUE_FLAGS: 'constants.js',
  FLAG_DESCRIPTIONS: 'constants.js',
  ROOT_ALLOWED_FLAGS: 'constants.js',
  COMMAND_SPECS: 'commands.js',
  findCommandSpec: 'commands.js',
  resolveRootUpdateAlias: 'commands.js',
  applyCliAsciiTextMode: 'format.js',
  isExplicitAsciiRequest: 'format.js',
  cleanSingleLine: 'format.js',
  redactMultilineText: 'format.js',
  sanitizeCliErrorText: 'format.js',
  CliError: 'errors.js',
  formatCliError: 'errors.js',
  renderCliError: 'errors.js',
  throwMissingArgumentError: 'errors.js',
  createAbortError: 'signals.js',
  isAbortError: 'signals.js',
  throwIfAborted: 'signals.js',
  raceWithAbort: 'signals.js',
  installCliSignalHandlers: 'signals.js',
  setNoInputMode: 'prompts.js',
  isNoInputMode: 'prompts.js',
  isDryRun: 'prompts.js',
  isInteractiveTerminal: 'prompts.js',
  canPromptInteractively: 'prompts.js',
  promptLine: 'prompts.js',
  promptConfirm: 'prompts.js',
  parseCliArgs: 'args.js',
  validateLimitValue: 'args.js',
  findConflictingFlags: 'args.js',
  validateStartupOptions: 'args.js',
  damerauLevenshtein: 'args.js',
  suggestCommand: 'args.js',
  suggestFlag: 'args.js',
  createUnknownCommandError: 'args.js',
  validateFlagsForSpec: 'args.js',
  validatePositionalsForSpec: 'args.js',
  applyNetworkStartupPolicy: 'context.js',
  createDebugLogger: 'context.js',
  isDebugEnabled: 'context.js',
  createCliContext: 'context.js',
  recordCliFailure: 'context.js',
  withCliActivity: 'context.js',
  resolvePagerCommand: 'pager.js',
  writePagedOutput: 'pager.js',
  printCommandHelp: 'help.js',
  printHelp: 'help.js',
  buildBugReportUrl: 'help.js',
};

function listJs(relDir) {
  return fs
    .readdirSync(path.join(REPO_ROOT, relDir))
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => `${relDir}/${name}`);
}

function readRel(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function findImportCycles(files) {
  const fileSet = new Set(files);
  const graph = new Map();
  for (const rel of files) {
    const abs = path.join(REPO_ROOT, rel);
    const deps = new Set();
    const re = /(?:(?:import|export)\s+[^'"]*?from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(readRel(rel))) !== null) {
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs), m[1])).replace(/\\/g, '/');
      if (fileSet.has(target)) deps.add(target);
    }
    graph.set(rel, [...deps]);
  }
  const visiting = new Set();
  const visited = new Set();
  const cycles = [];
  const dfs = (node, stack) => {
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (visiting.has(dep)) cycles.push([...stack, dep].join(' -> '));
      else if (!visited.has(dep)) dfs(dep, [...stack, dep]);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const rel of files) if (!visited.has(rel)) dfs(rel, [rel]);
  return cycles;
}

test('#871: src/cli/shared.js is a thin facade with the exact public API', async () => {
  assert.deepEqual(Object.keys(shared).sort(), [...EXPECTED_SHARED_EXPORTS].sort());

  const facadeSrc = readRel('src/cli/shared.js');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'facade must not define functions');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?class\s/m, 'facade must not define classes');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'facade must not define bindings');
  assert.ok(measureSource(facadeSrc).lines <= 200, 'facade stays thin');

  for (const [name, file] of Object.entries(SUBMODULE_HOME)) {
    const mod = await import(`../../src/cli/shared/${file}`);
    assert.ok(name in mod, `src/cli/shared/${file} must export ${name}`);
    assert.strictEqual(shared[name], mod[name], `shared.${name} must be the src/cli/shared/${file} implementation`);
  }
});

test('#871: every module under src/cli/shared/ and the facade is <= 1,000 LOC with functions <= 200 LOC and zero cycles', () => {
  const submodules = listJs('src/cli/shared');
  assert.ok(submodules.length >= 6, 'src/cli/shared/ is split into focused submodules');

  const allFiles = ['src/cli/shared.js', ...submodules];
  for (const rel of allFiles) {
    const metrics = measureSource(readRel(rel));
    assert.ok(metrics.lines <= 1000, `${rel} has ${metrics.lines} lines (cap 1000)`);
    for (const fn of metrics.functions) {
      assert.ok(fn.lines <= 200, `${rel}::${fn.name} has ${fn.lines} lines (cap 200)`);
    }
  }

  assert.deepEqual(findImportCycles(allFiles), []);

  // Submodules must not import sibling src/cli/*.js modules (except declarative command-specs.js) or heavy runtime modules.
  const heavyModules = [
    'tui.js', 'scanner.js', 'ecosystem.js', 'doctor.js', 'discover.js',
    'desktop.js', 'processes.js', 'utilities.js', 'wsl.js', 'sessions.js',
    'updater.js', 'versions.js', 'registry.js', 'self-update.js', 'diff.js', 'arch.js',
  ];
  for (const rel of submodules) {
    const src = readRel(rel);
    assert.doesNotMatch(
      src,
      /from\s+['"]\.\.\/(?!\.\.\/)(?!command-specs\.js['"])[^'"]+\.js['"]/,
      `${rel} must not import sibling src/cli/* modules (other than command-specs.js)`
    );
    for (const heavy of heavyModules) {
      assert.equal(src.includes(`../../${heavy}`), false, `${rel} must not import heavy module ../../${heavy}`);
    }
  }
});

test('#871: jsconfig.typecheck.json covers src/cli/shared.js and every src/cli/shared/ submodule', () => {
  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  for (const rel of ['src/cli/shared.js', ...listJs('src/cli/shared')]) {
    assert.ok(checked.has(rel), `jsconfig.typecheck.json must include ${rel}`);
  }
  for (const rel of tcConfig.include) {
    assert.ok(expandTsconfigPattern(REPO_ROOT, rel).length > 0, `jsconfig.typecheck.json includes missing file ${rel}`);
  }
});

test('#871: DEFAULT_REPO_ROOT resolves accurately to the repository root from src/cli/shared/constants.js', () => {
  assert.equal(path.resolve(DEFAULT_REPO_ROOT), REPO_ROOT);
  assert.ok(fs.existsSync(path.join(DEFAULT_REPO_ROOT, 'package.json')));
});

test('#871: decomposed parseCliArgs preserves custom, generic, optional, and error edge cases', () => {
  // Custom flags: space and equals forms, signed numbers, whitespace preservation in --cwd=
  const p1 = shared.parseCliArgs([
    'doctor',
    '--cwd=/tmp/dir with space ',
    '--limit', '-5',
    '--timeout=15s',
    '--days', '-1',
    '--scope=FOCUSED',
    '--output', '-',
    '-yn',
  ]);
  assert.equal(p1.cmd, 'doctor');
  assert.equal(p1.cliCwd, '/tmp/dir with space ');
  assert.equal(p1.cliLimitOverride, '-5');
  assert.equal(p1.cliTimeoutOverride, '15s');
  assert.equal(p1.cliDays, '-1');
  assert.equal(p1.cliScope, 'focused');
  assert.equal(p1.cliSavePath, '-');
  assert.equal(p1.cliOutPath, '-');
  assert.equal(p1.flags.has('-y'), true);
  assert.equal(p1.flags.has('-n'), true);
  assert.equal(p1.cliArgError, null);

  // --diff is optional on `hm shell`, required on `hm skills`
  const shellDiff = shared.parseCliArgs(['shell', '--diff']);
  assert.equal(shellDiff.cliArgError, null);
  assert.equal(shellDiff.cliDiffTarget, null);
  const skillsDiff = shared.parseCliArgs(['skills', '--diff']);
  assert.match(skillsDiff.cliArgError || '', /Option `--diff` requires a skill name/);

  // Preserve the launch command after legacy --session so validation can suggest --new-session.
  const launchBefore = shared.parseCliArgs(['--session', 'launch', 'claude']);
  assert.equal(launchBefore.cmd, 'launch');
  assert.deepEqual(launchBefore.positional, ['claude']);
  assert.equal(launchBefore.cliSessionFile, null);
  assert.equal(launchBefore.cliArgError, null);
  assert.throws(
    () => shared.validateFlagsForSpec(shared.findCommandSpec('launch'), launchBefore.flags, launchBefore.positional),
    { code: 'UNKNOWN_OPTION', exitCode: 2, message: /renamed to `--new-session`/ }
  );

  const launchEq = shared.parseCliArgs(['launch', 'claude', '--session=/tmp/s.json']);
  assert.equal(launchEq.cliSessionFile, null);
  assert.match(launchEq.cliArgError || '', /`--session` on `hm launch` was renamed to `--new-session`/);

  // --text preserves whitespace and allows dash values without swallowing --help
  const waitText = shared.parseCliArgs(['remote', 'wait', '--text', '--ready']);
  assert.equal(waitText.cliWaitText, '--ready');
  assert.equal(waitText.cliArgError, null);

  const waitTextHelp = shared.parseCliArgs(['remote', 'wait', '--text', '--help']);
  assert.equal(waitTextHelp.cliWaitText, null);
  assert.equal(waitTextHelp.flags.has('--help'), true);
  assert.match(waitTextHelp.cliArgError || '', /Option `--text` requires a value/);

  const waitTextEq = shared.parseCliArgs(['remote', 'wait', '--text=  spaced  ']);
  assert.equal(waitTextEq.cliWaitText, '  spaced  ');

  // --source populates both cliSource and cliSourceDir; --save only populates cliSavePath
  const srcParsed = shared.parseCliArgs(['dotfiles', 'status', '--source', '/repo', '--save=/out.md']);
  assert.equal(srcParsed.cliSource, '/repo');
  assert.equal(srcParsed.cliSourceDir, '/repo');
  assert.equal(srcParsed.cliSavePath, '/out.md');
  assert.equal(srcParsed.cliOutPath, null);

  // Double-dash terminates flag parsing
  const dd = shared.parseCliArgs(['status', '--', '--json', '-y']);
  assert.equal(dd.flags.has('--json'), false);
  assert.deepEqual(dd.positional, ['--json', '-y']);

  // Negative numeric offsets for sbom --diff and backup/undo positionals
  const sbomDiffSpace = shared.parseCliArgs(['sbom', '--diff', '-1']);
  assert.equal(sbomDiffSpace.cliDiffTarget, '-1');
  assert.equal(sbomDiffSpace.cliArgError, null);

  const sbomDiffEq = shared.parseCliArgs(['sbom', '--diff=-2']);
  assert.equal(sbomDiffEq.cliDiffTarget, '-2');
  assert.equal(sbomDiffEq.cliArgError, null);

  const backupNeg = shared.parseCliArgs(['backup', 'diff', '-1']);
  assert.deepEqual(backupNeg.positional, ['diff', '-1']);
  assert.equal(backupNeg.cliArgError, null);

  // --path= preserves leading/trailing spaces while rejecting blank values; --scope accepts non-empty values
  const pathEq = shared.parseCliArgs(['undo', '--path= /tmp/dir ', '--scope=project']);
  assert.equal(pathEq.cliPath, ' /tmp/dir ');
  assert.equal(pathEq.cliScope, 'project');
  assert.equal(pathEq.cliArgError, null);

  // Space-separated repro paths reject whitespace-only values while preserving spaces in valid paths
  const blankDir = shared.parseCliArgs(['repro', 'apply', '--dir', '   ', 'bundle.json']);
  assert.equal(blankDir.cliDir, null);
  assert.match(blankDir.cliArgError || '', /Option `--dir` requires a value/);

  const blankEmit = shared.parseCliArgs(['repro', 'apply', '--emit-script', '  ', 'bundle.json']);
  assert.equal(blankEmit.cliEmitScript, null);
  assert.match(blankEmit.cliArgError || '', /Option `--emit-script` requires a value/);

  const spacedRepro = shared.parseCliArgs(['repro', 'apply', '--dir', '/tmp/my dir ', '--emit-script=/tmp/out script.sh']);
  assert.equal(spacedRepro.cliDir, '/tmp/my dir ');
  assert.equal(spacedRepro.cliEmitScript, '/tmp/out script.sh');
  assert.equal(spacedRepro.cliArgError, null);

  const ctx = shared.createCliContext(pathEq);
  assert.equal(ctx.cliPath, ' /tmp/dir ');

  // CliError supports journal: false
  const quietErr = new shared.CliError('skip journal', { journal: false });
  assert.equal(quietErr.journal, false);
  assert.equal(new shared.CliError('default journal').journal, true);
});

test('#871: decomposed writePagedOutput handles bypass, fallback, success, and abort cleanly', async () => {
  const longText = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

  // Non-TTY bypass
  let written = '';
  const nonTty = { isTTY: false, rows: 24, columns: 80, write: (c) => { written += c; } };
  const bypassRes = await shared.writePagedOutput(longText, null, { stdout: nonTty, env: {} });
  assert.deepEqual(bypassRes, { paged: false, fallback: false });
  assert.equal(written, longText);

  // Use the host's path and permission rules for the real cwd check. Only the pager is fake.
  const safeCwdCandidates = [path.parse(REPO_ROOT).root];
  const tty = { isTTY: true, rows: 10, columns: 80, write: (c) => { written += c; } };
  let piped = '';
  const pagedRes = await shared.writePagedOutput(longText, null, {
    stdout: tty,
    env: { PAGER: '/usr/bin/less -FIRX' },
    safeCwdCandidates,
    resolvePagerFn: () => ({ command: '/usr/bin/less', args: ['-FIRX'] }),
    spawnFn: () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 4242,
        stdin: Object.assign(new EventEmitter(), {
          end(chunk) { piped += chunk; },
        }),
        kill() {},
      });
      queueMicrotask(() => {
        child.emit('spawn');
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      });
      return child;
    },
  });
  assert.deepEqual(pagedRes, { paged: true, fallback: false, command: '/usr/bin/less' });
  assert.equal(piped, longText);

  // Pre-spawn error falls back once to direct stdout
  let fallbackWritten = '';
  let spawnAttempts = 0;
  const ttyFallback = { isTTY: true, rows: 10, columns: 80, write: (c) => { fallbackWritten += c; } };
  const fallbackRes = await shared.writePagedOutput(longText, null, {
    stdout: ttyFallback,
    env: { PAGER: '/usr/bin/missing-pager' },
    safeCwdCandidates,
    resolvePagerFn: () => ({ command: '/usr/bin/missing-pager', args: [] }),
    spawnFn: () => {
      spawnAttempts++;
      const child = Object.assign(new EventEmitter(), { stdin: null, kill() {} });
      queueMicrotask(() => child.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })));
      return child;
    },
  });
  assert.equal(spawnAttempts, 1);
  assert.deepEqual(fallbackRes, { paged: false, fallback: true });
  assert.equal(fallbackWritten, longText);

  // Pre-aborted signal rejects with AbortError without spawning pager
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => shared.writePagedOutput(longText, { signal: aborted.signal }, { stdout: ttyFallback, env: {} }),
    (err) => shared.isAbortError(err)
  );

  // Cross-platform: win32 returns null default pager when PAGER is unset
  assert.equal(shared.resolvePagerCommand({}, { platform: 'win32' }), null);
});

test('#871: cli-matrix metadata extraction supports modularized src/cli/shared/', () => {
  const meta = extractCliMetadataFromSource(REPO_ROOT);
  assert.deepEqual(meta.inputErrors, []);
  assert.equal(meta.commandSpecs.length, shared.COMMAND_SPECS.length);
  assert.equal(meta.globalFlags.length, shared.GLOBAL_FLAGS.length);
  assert.ok(meta.valueFlags.has('--theme'));
  assert.ok(meta.valueFlags.has('--segments'));
  assert.ok(meta.flagDescriptions.has('--json'));
});
